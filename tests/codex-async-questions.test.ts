import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, appendFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { approvalQuestions, questionTool } from "../src/model/questions.ts";
import { hasSessionContent } from "../src/model/session.ts";
import { mapItem, mapRecord } from "../src/sources/codex/mapping.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { HubStore } from "../src/core/store.ts";
import type { SessionMeta } from "../src/model/index.ts";
import { waitFor } from "./codex-support.ts";

const questions = [
  { title: "你想了解哪部分？", options: ["Hook 的区别", "App Server 的功能"] },
  { title: "还想了解什么？", options: null },
];
const normalized = [
  { question: "你想了解哪部分？", options: [{ label: "Hook 的区别" }, { label: "App Server 的功能" }] },
  { question: "还想了解什么？", options: [] },
];

test("Codex async question-only messages survive App Server mapping", () => {
  const [mapped] = mapItem({ type: "agentMessage", id: "question", text: "", delivery: "async", questions }, true);
  assert.ok(mapped);
  assert.deepEqual(mapped.body, { type: "message", role: "assistant", text: "", itemId: "question", questions: normalized, delivery: "async" });
  assert.equal(hasSessionContent(mapped.body), true);
  assert.deepEqual(mapped.aliases, ["message:question"]);
});

test("Codex rollout questions retain options and text without requiring async delivery metadata", () => {
  const [mapped] = mapRecord({ type: "response_item", payload: {
    type: "message", id: "rollout-question", role: "assistant", content: [{ type: "output_text", text: "请选择" }], questions,
  } });
  assert.ok(mapped);
  assert.deepEqual(mapped.body, { type: "message", role: "assistant", text: "请选择", itemId: "rollout-question", questions: normalized });
});

test("Codex completed rollout items preserve the native async question message", () => {
  const [mapped] = mapRecord({ type: "event_msg", payload: {
    type: "item_completed", turn_id: "turn", item: {
      type: "AgentMessage", id: "async-call", content: [{ type: "Text", text: "请选择\n- Hook 的区别\n- App Server 的功能" }],
      phase: "final_answer", delivery: "async", questions,
    },
  } });
  assert.ok(mapped);
  assert.equal(mapped.body.type, "message");
  assert.deepEqual(mapped.body.type === "message" && mapped.body.questions, normalized);
  assert.equal(mapped.body.type === "message" && mapped.body.delivery, "async");
});

test("namespaced async question tools retain their structured question payload", () => {
  assert.equal(questionTool("functions.request_user_input_async"), true);
  assert.equal(questionTool("functions.request_user_input_async_extra"), false);
  const [mapped] = mapRecord({ type: "response_item", payload: {
    type: "function_call", call_id: "async-tool", name: "functions.request_user_input_async", arguments: JSON.stringify({ questions }),
  } });
  assert.equal(mapped?.body.type, "tool_call");
  assert.deepEqual(mapped?.body.type === "tool_call" && mapped.body.questions, normalized);
});

test("Codex question copies preserve native IDs when the wording and item IDs differ", () => {
  const toolQuestions = [{ id: "database", title: "Which database?", options: ["Postgres", "SQLite"] }];
  const messageQuestions = [{ id: "database", question: "Which database should we use?", options: [{ label: "Postgres" }, { label: "SQLite" }] }];
  const [tool] = mapRecord({ type: "response_item", payload: {
    type: "function_call", call_id: "call-question", name: "functions.request_user_input_async", arguments: JSON.stringify({ questions: toolQuestions }),
  } });
  const [message] = mapItem({ type: "agentMessage", id: "message-question", text: "", delivery: "async", questions: messageQuestions }, true);
  assert.equal(tool?.body.type, "tool_call");
  assert.equal(message?.body.type, "message");
  assert.equal(tool?.body.type === "tool_call" && tool.body.callId, "call-question");
  assert.equal(message?.body.type === "message" && message.body.itemId, "message-question");
  assert.equal(tool?.body.type === "tool_call" && tool.body.questions?.[0]?.id, "database");
  assert.equal(message?.body.type === "message" && message.body.questions?.[0]?.id, "database");
});

test("question normalization preserves synchronous metadata and skips invalid entries", () => {
  const synchronous = { id: "format", header: "Format", question: "Choose formats", multiSelect: true,
    options: [{ label: "JSON", description: "Structured data" }, { label: "CSV" }] };
  assert.deepEqual(approvalQuestions({ questions: [null, { title: " " }, { title: 42 }, synchronous] }), [synchronous]);
  assert.equal(approvalQuestions({ questions: [{ title: "" }] }), undefined);
  assert.equal(questionTool("AskUserQuestion"), true);
  assert.equal(questionTool("functions.request_user_input"), true);
  assert.deepEqual(mapItem({ type: "agentMessage", id: "empty", text: "", questions: null }, true), []);
});

test("Codex async questions appear in durable session metadata and clear on a real answer", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-question-meta-"));
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const path = join(sessions, "rollout-question.jsonl");
  const at = new Date().toISOString();
  const record = (payload: unknown, type = "response_item") => JSON.stringify({ timestamp: at, type, payload }) + "\n";
  const question = { question: "Which format?", options: [{ label: "JSON" }] };
  await writeFile(path, record({ id: "thread-question", cwd: root }, "session_meta") +
    record({ type: "task_started", turn_id: "turn-1" }, "event_msg") +
    record({ type: "message", id: "question-1", role: "assistant", content: [{ type: "output_text", text: "" }], delivery: "async", questions: [question] }));
  const makeSource = () => new CodexSource("test", { sessionsDir: sessions, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 20 });
  const database = join(root, "hub.sqlite");
  let source = makeSource();
  let store = new HubStore(database, [source]);
  t.after(async () => { await source.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  const start = () => source.start(event => { store.append(event); }, meta => store.upsertSession(meta));
  await start();
  const waiting = await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "thread-question"));
  assert.equal(waiting.status, "waiting_approval");
  assert.deepEqual(waiting.pendingAsyncQuestion?.questions, [question]);
  assert.deepEqual(store.sessions.get(waiting.sessionId)?.pendingAsyncQuestion?.questions, [question]);
  await source.stop();
  store.close();
  source = makeSource();
  store = new HubStore(database, [source]);
  const snapshots: SessionMeta[] = [];
  store.subscribeSessions(meta => { if (meta.sessionId === waiting.sessionId) snapshots.push(meta); });
  await start();
  assert.deepEqual(store.sessions.get(waiting.sessionId)?.pendingAsyncQuestion?.questions, [question]);
  await appendFile(path, record({ type: "message", id: "answer-1", role: "user", content: [{ type: "input_text", text: "JSON" }] }));
  await waitFor(async () => {
    const meta = (await source.listSessions()).find(value => value.nativeId === "thread-question");
    return meta?.pendingAsyncQuestion === undefined ? meta : undefined;
  });
  assert.equal(store.sessions.get(waiting.sessionId)?.pendingAsyncQuestion, undefined);
  assert.equal(snapshots.at(-1)?.pendingAsyncQuestion, undefined);
  assert.equal(snapshots.at(-1)?.status, "running");
  await source.stop();
  store.close();
  store = new HubStore(database);
  assert.equal(store.sessions.get(waiting.sessionId)?.pendingAsyncQuestion, undefined);
});

test("cancelling an idle Codex async question records a durable resolution without creating a user message", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-question-cancel-"));
  const sessions = join(root, "sessions"); await mkdir(sessions);
  const path = join(sessions, "rollout-cancel.jsonl");
  const at = new Date().toISOString();
  const record = (timestamp: string, type: string, payload: unknown) => JSON.stringify({ timestamp, type, payload }) + "\n";
  const question = { question: "Which format?", options: [{ label: "JSON" }] };
  await writeFile(path, record(at, "session_meta", { id: "thread-cancel", cwd: root }) +
    record(at, "event_msg", { type: "task_started", turn_id: "turn-1" }) +
    record(at, "response_item", { type: "message", id: "question-1", role: "assistant", content: [], delivery: "async", questions: [question] }) +
    record(at, "event_msg", { type: "task_complete", turn_id: "turn-1" }));
  const makeSource = () => new CodexSource("test", { sessionsDir: sessions, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 20 });
  let source = makeSource();
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const waiting = await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "thread-cancel" && meta.pendingAsyncQuestion));
  assert.equal(waiting.pendingAsyncQuestion?.requestId, "m:question-1");
  assert.equal(waiting.pendingAsyncQuestion?.turnActive, false);

  await source.cancelAsyncQuestion("thread-cancel", "m:question-1");
  const cancelled = await waitFor(async () => {
    const meta = (await source.listSessions()).find(value => value.nativeId === "thread-cancel");
    return meta?.pendingAsyncQuestion === undefined ? meta : undefined;
  });
  assert.equal(cancelled.status, "idle");
  let events = await source.readEvents("thread-cancel", 0, 100);
  const resolution = events.items.at(-1);
  assert.equal(resolution?.type, "async_question_resolved");
  if (resolution?.type === "async_question_resolved") assert.equal(resolution.decision, "cancel");
  assert.equal(events.items.filter(event => event.type === "message" && event.role === "user").length, 0);

  await source.stop();
  source = makeSource();
  await source.start(() => {});
  const restored = (await source.listSessions()).find(value => value.nativeId === "thread-cancel");
  assert.equal(restored?.pendingAsyncQuestion, undefined);
  events = await source.readEvents("thread-cancel", 0, 100);
  assert.equal(events.items.at(-1)?.type, "async_question_resolved");
});

test("an active Codex async question cannot be cancelled as an idle question", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-question-active-cancel-"));
  const sessions = join(root, "sessions"); await mkdir(sessions);
  const path = join(sessions, "rollout-active-cancel.jsonl");
  const at = new Date().toISOString();
  const record = (timestamp: string, type: string, payload: unknown) => JSON.stringify({ timestamp, type, payload }) + "\n";
  const question = { question: "Which format?", options: [{ label: "JSON" }] };
  await writeFile(path, record(at, "session_meta", { id: "thread-active-cancel", cwd: root }) +
    record(at, "event_msg", { type: "task_started", turn_id: "turn-1" }) +
    record(at, "response_item", { type: "message", id: "question-active", role: "assistant", content: [], delivery: "async", questions: [question] }));
  const source = new CodexSource("test", { sessionsDir: sessions, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 20, debug: () => {} });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const waiting = await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "thread-active-cancel" && meta.pendingAsyncQuestion));
  assert.equal(waiting.pendingAsyncQuestion?.turnActive, true);
  await assert.rejects(source.cancelAsyncQuestion("thread-active-cancel", "m:question-active"), { code: "busy" });
  assert.equal((await source.readEvents("thread-active-cancel", 0, 100)).items.some(event => event.type === "async_question_resolved"), false);
});

test("unanswered questions expire by their own age, except while a turn is active", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-question-expiry-"));
  const sessions = join(root, "sessions"); await mkdir(sessions);
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const question = { question: "Which format?", options: [{ label: "JSON" }] };
  const rollout = (id: string, at: string, source: string, ended: boolean) => {
    const record = (timestamp: string, type: string, payload: unknown) => JSON.stringify({ timestamp, type, payload }) + "\n";
    return writeFile(join(sessions, `rollout-${id}.jsonl`), record(at, "session_meta", { id, cwd: root, source }) +
      record(at, "event_msg", { type: "task_started", turn_id: "turn-1" }) +
      record(at, "response_item", { type: "message", id: "question", role: "assistant", content: [], delivery: "async", questions: [question] }) +
      (ended ? record(at, "event_msg", { type: "task_complete", turn_id: "turn-1" }) : ""));
  };
  await rollout("recent", now, "cli", true);
  await rollout("expired", old, "cli", true);
  await rollout("exec-ended", now, "exec", true);
  await rollout("exec-open", now, "exec", false);
  const source = new CodexSource("test", { sessionsDir: sessions, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 20, recentWindowHours: 1 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const waiting = async () => (await source.listSessions()).filter(meta => meta.pendingAsyncQuestion).map(meta => meta.nativeId).sort();
  assert.deepEqual(await waiting(), ["exec-open", "recent"]);
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === "expired")?.status, "idle");
  source.configure({ contextWindows: {}, codexStalledMinutes: 10, recentWindowHours: 3 });
  await waitFor(async () => (await waiting()).includes("expired"));
});

test("a newer observer answer wins over a stale rollout summary", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-question-order-"));
  const sessions = join(root, "sessions"); await mkdir(sessions);
  const path = join(sessions, "rollout-order.jsonl");
  const questionAt = new Date(Date.now() - 120_000).toISOString();
  const answerAt = new Date(Date.now() - 60_000).toISOString();
  const record = (timestamp: string, payload: unknown, type = "response_item") => JSON.stringify({ timestamp, type, payload }) + "\n";
  const question = { question: "Which format?", options: [{ label: "JSON" }] };
  await writeFile(path, record(questionAt, { id: "thread-order", cwd: root }, "session_meta") + record(questionAt, { type: "message", id: "question", role: "assistant", content: [{ type: "output_text", text: "" }], delivery: "async", questions: [question] }));
  const source = new CodexSource("test", { sessionsDir: sessions, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 20 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const meta = (await source.listSessions()).find(value => value.nativeId === "thread-order")!;
  assert.equal(meta.status, "waiting_approval");
  await appendFile(path, record(answerAt, { type: "message", id: "answer", role: "user", content: [{ type: "input_text", text: "JSON" }] }));
  await waitFor(async () => (await source.listSessions()).find(value => value.nativeId === "thread-order")?.pendingAsyncQuestion === undefined);
});

test("restart does not restore a question after an answer was written while the hub was down", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-question-restart-"));
  const sessions = join(root, "sessions"); await mkdir(sessions);
  const path = join(sessions, "rollout-restart.jsonl");
  const questionAt = new Date(Date.now() - 120_000).toISOString();
  const answerAt = new Date(Date.now() - 60_000).toISOString();
  const record = (timestamp: string, payload: unknown, type = "response_item") => JSON.stringify({ timestamp, type, payload }) + "\n";
  const question = { question: "Which format?", options: [{ label: "JSON" }] };
  await writeFile(path, record(questionAt, { id: "thread-restart", cwd: root }, "session_meta") + record(questionAt, { type: "message", id: "question", role: "assistant", content: [{ type: "output_text", text: "" }], delivery: "async", questions: [question] }));
  let source = new CodexSource("test", { sessionsDir: sessions, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 20 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {}); await source.stop();
  await appendFile(path, record(answerAt, { type: "message", id: "answer", role: "user", content: [{ type: "input_text", text: "JSON" }] }));
  source = new CodexSource("test", { sessionsDir: sessions, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 20 });
  await source.start(() => {});
  assert.equal((await source.listSessions()).find(value => value.nativeId === "thread-restart")?.pendingAsyncQuestion, undefined);
});
