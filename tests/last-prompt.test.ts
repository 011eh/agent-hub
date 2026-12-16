import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { HubTools } from "../src/mcp/tools.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 10, 28, 10, minute)).toISOString();
const lines = (records: unknown[]) => records.map(record => JSON.stringify(record)).join("\n") + "\n";

test("Claude lastPromptAt skips tool results and injected/meta/sidechain users, survives replay and hooks", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-prompt-claude-"));
  const projectsRoot = join(root, "projects");
  await mkdir(projectsRoot);
  const path = join(projectsRoot, "main.jsonl");
  const options = { projectsRoot, dataDir: join(root, "data"), spoolPath: join(root, "hooks.jsonl"), pollIntervalMs: 60_000 };
  const user = (minute: number, content: unknown, extra = {}) => ({ type: "user", uuid: String(minute), timestamp: at(minute), message: { content }, ...extra });
  await writeFile(path, lines([
    user(0, "First prompt"), user(1, "Latest real prompt"),
    user(2, [{ type: "tool_result", tool_use_id: "call", content: "output" }]),
    user(3, "<environment_context>\ncontext\n</environment_context>"),
    user(4, "summary", { isCompactSummary: true }), user(5, "metadata", { isMeta: true }), user(6, "sidechain", { isSidechain: true }),
    { type: "assistant", timestamp: at(7), message: { content: "x".repeat(600_000), stop_reason: "end_turn" } },
  ]));
  let source = new ClaudeSource("test", options);
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]!.lastPromptAt, at(1));
  await source.readEvents("main", 0, 500);
  assert.equal((await source.listSessions())[0]!.lastPromptAt, at(1));
  await appendFile(options.spoolPath, lines([{ hook_event_name: "UserPromptSubmit", session_id: "main", agenthub_received_at: at(8) }, { hook_event_name: "PostToolUse", session_id: "main", agenthub_received_at: at(9) }]));
  await delay(120);
  assert.equal((await source.listSessions())[0]!.lastPromptAt, at(8));
  await source.stop();
  source = new ClaudeSource("test", options);
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]!.lastPromptAt, at(8));
  await appendFile(path, lines([user(10, "A new user turn")]));
  await source.refresh();
  assert.equal((await source.listSessions())[0]!.lastPromptAt, at(10));
});

test("Codex lastPromptAt derives latest prompts and task starts across large logs, updates and restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-prompt-codex-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const path = join(sessionsDir, "rollout-prompts.jsonl");
  const record = (minute: number, payload: unknown, type = "response_item") => ({ timestamp: at(minute), type, payload });
  const user = (minute: number, text: string) => record(minute, { type: "message", role: "user", content: [{ type: "input_text", text }] });
  await writeFile(path, lines([
    record(0, { id: "main", cwd: "/work/project" }, "session_meta"), user(1, "First prompt"),
    record(2, { type: "task_started" }, "event_msg"), user(3, "Latest prompt"),
    user(4, "<environment_context>\ncontext\n</environment_context>"),
    record(5, { type: "function_call_output", call_id: "call", output: "output" }),
    record(6, { type: "message", role: "assistant", content: [{ text: "x".repeat(600_000) }] }),
    record(7, { type: "task_complete" }, "event_msg"),
  ]));
  const options = { sessionsDir, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 20 };
  let source = new CodexSource("test", options);
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]!.lastPromptAt, at(3));
  await source.readEvents("main", 0, 500);
  await appendFile(path, lines([record(8, { type: "task_started" }, "event_msg")]));
  await delay(100);
  assert.equal((await source.listSessions())[0]!.lastPromptAt, at(8));
  await source.stop();
  source = new CodexSource("test", options);
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]!.lastPromptAt, at(8));
  const meta = (await source.listSessions())[0]!;
  const store = new HubStore(":memory:", []);
  store.upsertSession(meta);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const address = await server.listen();
  try {
    const sessions = await (await fetch(`http://127.0.0.1:${address.port}/api/sessions`)).json();
    assert.equal(sessions[0].lastPromptAt, at(8));
    const output = JSON.parse(await new HubTools({ sessions: async () => [meta], machines: async () => [] } as never).listSessions());
    assert.equal(output.sessions[0].lastPromptAt, at(8));
  } finally { await server.close(); store.close(); }
});

test("Codex app-server prompt time advances once per user turn and ignores injected users and output", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-prompt-live-"));
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "live", status: { type: "active", activeFlags: [] } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: "live", status: { type: "active", activeFlags: [] } } } });
  });
  await server.start();
  const source = new CodexSource("test", { sessionsDir: join(root, "sessions"), statePath: join(root, "state.sqlite"), appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 60_000 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  await waitFor(async () => (await source.listSessions())[0]?.capabilities.liveDelta);
  const send = (method: string, params: Record<string, unknown>) => server.peers[0]!.send({ method, params: { threadId: "live", turnId: "turn-1", ...params } });
  send("item/completed", { item: { type: "userMessage", id: "injected", content: [{ type: "text", text: "<environment_context>\ncontext\n</environment_context>" }] } });
  send("item/completed", { item: { type: "agentMessage", id: "answer", text: "Output" } });
  await waitFor(async () => (await source.readEvents("live", 0, 50)).items.length > 0);
  assert.equal((await source.listSessions())[0]?.lastPromptAt, undefined);
  send("turn/started", { turn: { id: "turn-1" } });
  const first = await waitFor(async () => (await source.listSessions())[0]?.lastPromptAt);
  send("item/completed", { item: { type: "userMessage", id: "prompt", content: [{ type: "text", text: "Real prompt" }] } });
  send("item/completed", { item: { type: "agentMessage", id: "answer-2", text: "More output" } });
  await waitFor(async () => (await source.readEvents("live", 0, 50)).items.some(item => item.type === "message" && item.text === "More output"));
  assert.equal((await source.listSessions())[0]?.lastPromptAt, first);
  send("turn/started", { turn: { id: "turn-2" } });
  await waitFor(async () => (await source.listSessions())[0]?.lastPromptAt !== first);
});
