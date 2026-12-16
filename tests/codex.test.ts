import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, copyFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CodexSource, createSource } from "../src/sources/codex/index.ts";
import { ByteTail, summarize } from "../src/sources/codex/rollout.ts";
import { mapRecord, MAX_TEXT, title } from "../src/sources/codex/mapping.ts";
import type { HubEvent } from "../src/model/index.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";

const fixture = new URL("./fixtures/codex/rollout-basic.jsonl", import.meta.url);
const line = (payload: unknown, type = "response_item") => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n";
const metadata = (id: string) => line({ id, cwd: "C:/synthetic/project" }, "session_meta");

async function workspace(): Promise<{ root: string; sessions: string; statePath: string }> {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-test-"));
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  return { root, sessions, statePath: join(root, "cursors.sqlite") };
}

test("codex discovery reads recent rollouts, maps records, deduplicates and pages across restart", async t => {
  const { root, sessions, statePath } = await workspace();
  const file = join(sessions, "rollout-basic.jsonl");
  await copyFile(fixture, file);
  const recent = new Date();
  await utimes(file, recent, recent);
  await writeFile(join(sessions, "rollout-old.jsonl"), metadata("old-session"));
  const old = new Date(Date.now() - 8 * 86_400_000);
  await utimes(join(sessions, "rollout-old.jsonl"), old, old);
  const emitted: HubEvent[] = [];
  let source = new CodexSource("test", { sessionsDir: sessions, appServerUrls: [], statePath, pollMs: 20 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => emitted.push(event));
  const metas = await source.listSessions();
  assert.equal(metas.length, 1);
  assert.equal(metas[0]?.nativeId, "synthetic-session");
  assert.equal(metas[0]?.cwd, "C:/synthetic/project");
  assert.equal(metas[0]?.title, "Inspect the synthetic project. Then report its status.");
  assert.equal(metas[0]?.status, "idle");
  assert.equal(metas[0]?.capabilities.liveDelta, false);
  const all: HubEvent[] = [];
  let cursor = 0;
  for (;;) {
    const page = await source.readEvents("synthetic-session", cursor, 2);
    assert.ok(page.items.every(event => event.seq > cursor));
    all.push(...page.items); cursor = page.nextCursor;
    if (!page.hasMore) break;
  }
  assert.equal(all.length, 12);
  assert.equal(new Set(all.map(event => event.seq)).size, all.length);
  assert.equal(all.filter(event => event.type === "message" && event.role === "assistant").length, 1);
  assert.equal(all.filter(event => event.type === "reasoning").length, 1);
  assert.equal(all.filter(event => event.type === "tool_call").length, 3);
  assert.equal(all.filter(event => event.type === "tool_call_update").length, 3);
  assert.equal(all.filter(event => event.type === "plan").length, 1);
  assert.equal(emitted.length, 0);
  await source.stop();
  source = new CodexSource("test", { sessionsDir: sessions, appServerUrls: [], statePath, pollMs: 20 });
  await source.start(event => emitted.push(event));
  assert.deepEqual((await source.readEvents("synthetic-session", 0, 500)).items, all);
  await appendFile(file, line({ type: "message", id: "next-answer", role: "assistant", content: [{ text: "A second synthetic answer." }] }));
  const next = await waitFor(async () => (await source.readEvents("synthetic-session", cursor)).items.find(event => event.type === "message"));
  assert.equal(next.seq, cursor + 1);
  assert.deepEqual(await source.readEvents("missing", 7), { items: [], hasMore: false, nextCursor: 7 });
  await assert.rejects(source.readEvents("synthetic-session", -1));
  await assert.rejects(source.readEvents("synthetic-session", 0, 0));
});

test("codex byte tail buffers partial JSON and UTF-8 bytes until newline", async t => {
  const { root, sessions } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(sessions, "rollout-partial.jsonl");
  const first = Buffer.from(metadata("partial-session"));
  const second = Buffer.from(line({ type: "message", id: "utf8", role: "assistant", content: [{ text: "合成测试 🧪" }] }));
  const split = second.indexOf(Buffer.from("测")) + 1;
  await writeFile(file, Buffer.concat([first, second.subarray(0, split)]));
  const tail = new ByteTail();
  const seen: string[] = [];
  await tail.drain(file, (await stat(file)).size, value => seen.push(String(value.record.type)));
  assert.deepEqual(seen, ["session_meta"]);
  assert.equal(tail.completeOffset, first.length);
  await appendFile(file, second.subarray(split, second.length - 1));
  await tail.drain(file, (await stat(file)).size, value => seen.push(String(value.record.type)));
  assert.equal(seen.length, 1);
  await appendFile(file, "\n");
  await assert.rejects(tail.drainBatches(file, (await stat(file)).size, () => { throw new Error("Index write failed"); }), /Index write failed/);
  assert.equal(tail.completeOffset, first.length);
  await tail.drain(file, (await stat(file)).size, value => {
    const body = mapRecord(value.record)[0]?.body;
    assert.equal(body?.type === "message" ? body.text : "", "合成测试 🧪"); seen.push(String(value.record.type));
  });
  assert.deepEqual(seen, ["session_meta", "response_item"]);
  assert.equal(tail.completeOffset, first.length + second.length);
});

test("codex discovers new files, tails partial lines and applies stale rollout status", async t => {
  const { root, sessions, statePath } = await workspace();
  const events: HubEvent[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, appServerUrls: [], statePath, pollMs: 15, runningWindowMs: 30 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  const file = join(sessions, "rollout-new.jsonl");
  await writeFile(file, metadata("new-session") + line({ type: "task_started" }, "event_msg"));
  await waitFor(() => events.find(event => event.type === "status_changed"));
  const pending = line({ type: "message", id: "partial-message", role: "user", content: [{ text: "Synthetic partial prompt." }] });
  await appendFile(file, pending.slice(0, -1));
  await delay(60);
  assert.equal(events.filter(event => event.type === "message").length, 0);
  await appendFile(file, "\n");
  await waitFor(() => events.find(event => event.type === "message"));
  await delay(50);
  assert.equal((await source.listSessions())[0]?.status, "unknown");
  await appendFile(file, line({ type: "task_complete" }, "event_msg"));
  await waitFor(async () => (await source.listSessions())[0]?.status === "idle");
  assert.equal(events.filter(event => event.type === "message").length, 1);
});

test("codex treats aborted turns as idle and uses the newest continuation rollout", async t => {
  const { root, sessions, statePath } = await workspace();
  const id = "continued-session";
  const first = join(sessions, "rollout-first.jsonl");
  const second = join(sessions, "rollout-second.jsonl");
  const oldActivity = new Date(Date.now() - 60_000).toISOString();
  await writeFile(first, metadata(id) + JSON.stringify({ timestamp: oldActivity, type: "event_msg", payload: { type: "task_started" } }) + "\n");
  await writeFile(second, metadata(id) + line({ type: "task_started" }, "event_msg") + line({ type: "turn_aborted" }, "event_msg"));
  const newestActivity = (await summarize(second))!.updatedAt;
  // Touching an older continuation must not make it the active file.
  const touched = new Date(Date.now() + 60_000);
  await utimes(first, touched, touched);
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 15 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === id)?.status, "idle");
  assert.equal((await source.listSessions())[0]?.updatedAt, newestActivity);
  await source.readEvents(id);
  assert.equal((await source.listSessions())[0]?.updatedAt, newestActivity);
  assert.equal((await source.listSessions())[0]?.status, "idle");
});

test("codex does not treat a touched stale open turn as recent activity", async t => {
  const { root, sessions, statePath } = await workspace();
  const file = join(sessions, "rollout-touched.jsonl");
  const timestamp = new Date(Date.now() - 60_000).toISOString();
  await writeFile(file, metadata("touched") + JSON.stringify({ timestamp, type: "event_msg", payload: { type: "task_started" } }) + "\n");
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.status, "unknown");
  assert.equal((await source.listSessions())[0]?.updatedAt, timestamp);
  await source.readEvents("touched");
  assert.equal((await source.listSessions())[0]?.status, "unknown");
  assert.equal((await source.listSessions())[0]?.updatedAt, timestamp);
});

test("codex finds turn state beyond head and tail windows and handles late output after an abort", async t => {
  const { root, sessions, statePath } = await workspace();
  const file = join(sessions, "rollout-middle.jsonl");
  const padding = line({ type: "reasoning", summary: [{ text: "x".repeat(40_000) }] });
  await writeFile(file, metadata("middle") + line({ type: "task_complete" }, "event_msg") + padding.repeat(8) + line({ type: "task_started" }, "event_msg") + padding.repeat(4));
  assert.equal((await summarize(file))?.marker, "task_started");
  await appendFile(file, line({ type: "turn_aborted" }, "event_msg") + padding.repeat(4));
  assert.equal((await summarize(file))?.marker, "turn_aborted");
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.status, "idle");
  await source.readEvents("middle");
  assert.equal((await source.listSessions())[0]?.status, "idle");
});

test("codex uses advancing record timestamps when Windows leaves an open rollout mtime unchanged", async t => {
  const { root, sessions, statePath } = await workspace();
  const file = join(sessions, "rollout-open.jsonl");
  const stale = new Date(Date.now() - 60_000);
  const record = (type: string, payload: unknown) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n";
  await writeFile(file, metadata("open") + record("turn_context", { turn_id: "turn" }) + record("response_item", { type: "reasoning", summary: [] }));
  await utimes(file, stale, stale);
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 15 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.status, "running");
  const activity = (await summarize(file))!.updatedAt;
  assert.equal((await source.listSessions())[0]?.updatedAt, activity);
  assert.notEqual(activity, stale.toISOString());
  await source.readEvents("open");
  assert.equal((await source.listSessions())[0]?.status, "running");
  assert.equal((await source.listSessions())[0]?.updatedAt, activity);
  await appendFile(file, record("event_msg", { type: "turn_aborted" }));
  await waitFor(async () => (await source.listSessions())[0]?.status === "idle");
  await source.stop();
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.status, "idle");
});

test("codex rollout timeout adds two polling intervals of hysteresis only while already running", async t => {
  const { root, sessions, statePath } = await workspace();
  const file = join(sessions, "rollout-timeout.jsonl");
  await writeFile(file, metadata("timeout") + line({ type: "task_started" }, "event_msg"));
  const activity = (await summarize(file))!.activityMs;
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 2_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const clock = t.mock.method(Date, "now", () => activity + 33_999);
  assert.equal((await source.listSessions())[0]?.status, "running");
  clock.mock.mockImplementation(() => activity + 34_001);
  assert.equal((await source.listSessions())[0]?.status, "unknown");
  clock.mock.mockImplementation(() => activity + 32_000);
  assert.equal((await source.listSessions())[0]?.status, "unknown");
});

test("Codex context updates only from appended lines with frozen mtime and does not rescan old metadata", async t => {
  const { root, sessions, statePath } = await workspace();
  const file = join(sessions, "rollout-context.jsonl");
  const token = (input: number, output: number, at: string) => JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: input, cached_input_tokens: input / 2, output_tokens: output, reasoning_output_tokens: output, total_tokens: input + output }, model_context_window: 475000 } } }) + "\n";
  const at = new Date(Date.now() - 2000).toISOString();
  const initial = metadata("context") + line({ type: "task_started" }, "event_msg") + token(100000, 2000, at);
  await writeFile(file, initial);
  const frozen = (await stat(file)).mtime;
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 15 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.context?.used, 102000);
  // Corrupt only the already-discovered metadata, preserving the byte length.
  // A head rescan on append would lose this session and fail the update.
  const handle = await import("node:fs/promises").then(fs => fs.open(file, "r+"));
  try {
    await handle.write(Buffer.from("!"), 0, 1, 0);
    // A backward marker scan would now see an abort. The in-memory marker
    // must only change when a new task marker is appended.
    await handle.write(Buffer.from("turn_aborted"), 0, 12, Buffer.byteLength(initial.slice(0, initial.indexOf("task_started"))));
  } finally { await handle.close(); }
  const next = new Date().toISOString();
  await appendFile(file, token(10000, 100, next));
  await utimes(file, frozen, frozen);
  await waitFor(async () => (await source.listSessions())[0]?.context?.used === 10100);
  assert.equal((await source.listSessions())[0]?.updatedAt, next);
  assert.equal((await source.listSessions())[0]?.status, "running");
  await appendFile(file, line({ type: "task_complete" }, "event_msg"));
  await waitFor(async () => (await source.listSessions())[0]?.status === "idle");
  await appendFile(file, line({ type: "task_started" }, "event_msg"));
  await waitFor(async () => (await source.listSessions())[0]?.status === "running");
  await appendFile(file, line({ type: "token_count", info: null }, "event_msg"));
  await delay(40);
  assert.equal((await source.listSessions())[0]?.context?.used, 10100);
});

test("Codex detects a ten-minute silent open turn as possibly stalled", async t => {
  const { root, sessions, statePath } = await workspace();
  const file = join(sessions, "rollout-stalled.jsonl");
  const timestamp = new Date().toISOString();
  await writeFile(file, metadata("stalled") + JSON.stringify({ timestamp, type: "event_msg", payload: { type: "task_started" } }) + "\n");
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 60000, runningWindowMs: 60 * 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const clock = t.mock.method(Date, "now", () => Date.parse(timestamp) + 599999);
  assert.equal((await source.listSessions())[0]?.status, "running");
  clock.mock.mockImplementation(() => Date.parse(timestamp) + 600001);
  assert.equal((await source.listSessions())[0]?.status, "unknown");
  assert.equal((await source.listSessions())[0]?.stale, true);
  assert.equal((await source.listSessions())[0]?.updatedAt, timestamp);
  await appendFile(file, JSON.stringify({ timestamp: new Date(Date.parse(timestamp) + 600002).toISOString(), type: "event_msg", payload: { type: "token_count", info: null } }) + "\n");
  await source.readEvents("stalled");
  assert.equal((await source.listSessions())[0]?.stale, false);
  assert.equal((await source.listSessions())[0]?.status, "running");
});

test("Codex real open rollout reports record activity and latest context using shared read access", async t => {
  const file = "C:/Users/13956/.codex/sessions/2026/11/28/rollout-2026-11-28T07-48-09-01a21f68-c5b6-7632-929b-575182dde8c7.jsonl";
  const info = await stat(file).catch(() => undefined);
  if (!info) { t.skip("Real rollout is absent on this machine"); return; }
  const summary = await summarize(file);
  assert.ok(summary);
  assert.ok(summary.activityMs > Date.parse("2026-11-27T23:48:09.916Z"));
  assert.equal(summary.updatedAt, new Date(summary.activityMs).toISOString());
  assert.ok(summary.marker === "task_started" || summary.marker === "task_complete" || summary.marker === "turn_aborted");
  assert.ok(summary.context && summary.context.used > 0);
  // This fixed-date fixture ages past the production discovery window.
  const discoveryWindowDays = Math.max(7, Math.ceil((Date.now() - info.mtimeMs) / 86_400_000) + 1);
  const source = new CodexSource("test", { sessionsDir: dirname(file), statePath: ":memory:", appServerUrls: [], discoveryWindowDays });
  t.after(() => source.stop());
  await source.start(() => {});
  const meta = (await source.listSessions()).find(value => value.nativeId === summary.nativeId);
  assert.ok(meta?.updatedAt && Date.parse(meta.updatedAt) >= summary.activityMs);
  // This real rollout's last turn ended with task_complete carrying an error (session_turn_limit_exceeded).
  if (summary.marker === "task_complete" || summary.marker === "turn_aborted") {
    assert.equal(meta.status, summary.lastError ? "error" : "idle");
    assert.equal(meta.lastError?.message, summary.lastError?.message);
  }
  else if (Date.now() - Date.parse(meta.updatedAt) < 30000) assert.equal(meta.status, "running");
});

test("codex truncates large payloads and ignores noise and developer instructions", () => {
  const body = mapRecord({ type: "response_item", payload: { type: "function_call", call_id: "large", name: "tool", arguments: "x".repeat(100_000) } })[0]?.body;
  assert.ok(JSON.stringify(body).length < 5_000);
  const message = mapRecord({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ text: "a".repeat(100_000) }] } })[0]?.body;
  assert.ok(message?.type === "message" && message.text.length <= MAX_TEXT + 12);
  assert.deepEqual(mapRecord({ type: "event_msg", payload: { type: "token_count", info: { tokens: 42 } } }), []);
  assert.deepEqual(mapRecord({ type: "response_item", payload: { type: "message", role: "developer", content: [{ text: "Synthetic instructions" }] } }), []);
  assert.equal(createSource({ machine: "test", options: { appServerUrls: [] } }).kind, "codex");
});

test("codex image prompts drop <image> wrappers and share an alias with the UserMessage item", () => {
  const turn = "turn-img", path = "C:\\uploads\\a.png", text = "look at this";
  const response = mapRecord({ type: "response_item", payload: { type: "message", id: "msg_1", role: "user", internal_chat_message_metadata_passthrough: { turn_id: turn },
    content: [{ type: "input_text", text }, { type: "input_text", text: `<image name=[Image #1] path="${path}">` }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }, { type: "input_text", text: "</image>" }] } });
  const item = mapRecord({ type: "event_msg", payload: { type: "item_completed", turn_id: turn, item: { type: "UserMessage", id: "um_1",
    content: [{ type: "text", text, text_elements: [] }, { type: "local_image", path }] } } });
  assert.equal(response.length, 1); assert.equal(item.length, 1);
  const body = response[0]!.body;
  assert.ok(body.type === "message" && body.text === text && body.images?.length === 1);
  const shared = response[0]!.aliases.filter(alias => item[0]!.aliases.includes(alias));
  assert.ok(shared.some(alias => alias.startsWith(`message:user:${turn}:`)));
});

test("codex correlates user IDs within a turn and preserves repeated prompts in later turns", async t => {
  const { root, sessions, statePath } = await workspace();
  const user = { type: "message", role: "user", id: "response-user-1", content: [{ text: "Repeat the synthetic prompt." }], internal_chat_message_metadata_passthrough: { turn_id: "turn-one" } };
  await writeFile(join(sessions, "rollout-correlated.jsonl"), metadata("correlated") + line(user) + line({ type: "item_completed", turn_id: "turn-one", item: { type: "UserMessage", id: "normalized-user-1", content: [{ text: "Repeat the synthetic prompt." }] } }, "event_msg") + line({ ...user, id: "response-user-2", internal_chat_message_metadata_passthrough: { turn_id: "turn-two" } }));
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [] });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const messages = (await source.readEvents("correlated", 0, 100)).items;
  assert.equal(messages.length, 2);
  assert.ok(messages.every(event => event.type === "message" && event.role === "user"));
});

test("Codex error snapshots keep original timestamps after restart and later failures stay distinct", async t => {
  const { root, sessions, statePath } = await workspace();
  const at = new Date(Date.now() - 120_000).toISOString();
  const error = "Synthetic persistent failure";
  const record = (type: string, payload: unknown) => JSON.stringify({ timestamp: at, type, payload }) + "\n";
  await writeFile(join(sessions, "rollout-error-snapshot.jsonl"), record("session_meta", { id: "error-snapshot", cwd: "C:/synthetic" }) +
    record("event_msg", { type: "task_complete", error: { message: error } }));
  const updatedAt = Math.floor(Date.parse(at) / 1000);
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [
      { id: "error-snapshot", updatedAt, status: { type: "systemError", error } },
      { id: "snapshot-only", updatedAt, status: { type: "systemError", error } },
    ], nextCursor: null } });
    else if (message.method === "thread/loaded/list") peer.send({ id: message.id, result: { data: [] } });
    else if (message.id !== undefined) peer.send({ id: message.id, result: {} });
  });
  await server.start();
  let source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 60_000 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  const errorTimes: string[][] = [];
  for (let cycle = 0; cycle < 2; cycle++) {
    await source.start(() => {});
    await waitFor(() => server.peers[cycle]?.received.some(message => message.method === "thread/list"));
    await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "snapshot-only")?.lastError);
    const metas = await source.listSessions();
    errorTimes.push([metas.find(meta => meta.nativeId === "error-snapshot")!.lastError!.at, metas.find(meta => meta.nativeId === "snapshot-only")!.lastError!.at]);
    if (cycle === 0) {
      await source.stop();
      source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 60_000 });
    }
  }
  assert.deepEqual(errorTimes[0], [at, new Date(updatedAt * 1000).toISOString()]);
  assert.deepEqual(errorTimes[1], errorTimes[0]);
  const peer = server.peers.at(-1)!;
  peer.send({ method: "thread/status/changed", params: { threadId: "error-snapshot", status: { type: "notLoaded" } } });
  peer.send({ method: "thread/status/changed", params: { threadId: "error-snapshot", status: { type: "systemError", error: JSON.stringify({ error: { message: error } }) } } });
  await waitFor(async () => (await source.readEvents("error-snapshot", 0, 500)).items.some(event => event.type === "status_changed" && event.status === "error" && event.seq > 1));
  const repeated = (await source.readEvents("error-snapshot", 0, 500)).items.filter(event => event.type === "status_changed" && event.status === "error");
  assert.ok(repeated.every(event => event.ts === at), "rediscovery must not create a newly timed error notice");
  peer.send({ method: "turn/started", params: { threadId: "error-snapshot", turn: { id: "new-turn" } } });
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "error-snapshot")?.status === "running");
  peer.send({ method: "turn/completed", params: { threadId: "error-snapshot", turn: { id: "new-turn", status: "failed", error: { message: error } } } });
  await waitFor(async () => Date.parse((await source.listSessions()).find(meta => meta.nativeId === "error-snapshot")?.lastError?.at ?? "") > Date.parse(at));
});

test("codex passive observer resumes active threads, maps deltas, ignores approval requests, deduplicates and reconnects", async t => {
  const { root, sessions, statePath } = await workspace();
  const file = join(sessions, "rollout-live.jsonl");
  await writeFile(file, metadata("active-thread"));
  await writeFile(join(sessions, "rollout-unloaded.jsonl"), metadata("completed-unloaded") + line({ type: "task_complete" }, "event_msg"));
  let listingCount = 0;
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: { userAgent: "synthetic" } });
    if (message.method === "thread/list") {
      listingCount++;
      peer.send({ id: message.id, result: { data: [
        { id: "active-thread", cwd: "C:/synthetic/project", status: { type: "active", activeFlags: [] } },
        { id: "idle-thread", status: { type: "idle" } },
        { id: "not-loaded", status: { type: "notLoaded" } },
        { id: "completed-unloaded", status: { type: "notLoaded" } },
      ], nextCursor: null } });
    }
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: message.params?.threadId, status: { type: "active", activeFlags: [] } } } });
    if (message.method === "thread/unsubscribe") peer.send({ id: message.id, result: { status: "unsubscribed" } });
  });
  await server.start();
  const events: HubEvent[] = [];
  let source = new CodexSource("test", { sessionsDir: sessions, appServerUrls: [server.url], appServer: { autoStart: false }, statePath, pollMs: 20, reconnectMs: 20 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "active-thread")?.capabilities.liveDelta);
  const peer = server.peers[0]!;
  assert.deepEqual(peer.received.filter(message => message.method === "thread/resume").map(message => message.params?.threadId), ["active-thread"]);
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === "not-loaded")?.status, "unknown");
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === "completed-unloaded")?.status, "idle");
  const send = (method: string, params: Record<string, unknown>) => peer.send({ method, params: { threadId: "active-thread", turnId: "turn-live", ...params } });
  send("thread/tokenUsage/updated", { tokenUsage: { total: {}, last: { inputTokens: 5000, outputTokens: 1000, totalTokens: 6000 }, modelContextWindow: 475000 } });
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "active-thread")?.context?.used === 6000);
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === "active-thread")?.context?.source, "codex_app_server");
  send("item/started", { item: { type: "agentMessage", id: "live-answer", text: "" } });
  send("item/agentMessage/delta", { itemId: "live-answer", delta: "Synthetic " });
  send("item/agentMessage/delta", { itemId: "live-answer", delta: "answer." });
  send("item/started", { item: { type: "commandExecution", id: "live-command", command: "node --version", cwd: "C:/synthetic/project" } });
  send("item/commandExecution/outputDelta", { itemId: "live-command", delta: "v24.synthetic" });
  send("item/reasoning/summaryTextDelta", { itemId: "live-reason", summaryIndex: 0, delta: "Checking " });
  send("item/reasoning/summaryTextDelta", { itemId: "live-reason", summaryIndex: 0, delta: "synthetic output." });
  send("turn/plan/updated", { plan: [{ step: "Report synthetic output", status: "inProgress" }] });
  const requestId = peer.received.find(message => message.method === "thread/resume")!.id;
  peer.send({ id: requestId, method: "item/commandExecution/requestApproval", params: { threadId: "active-thread", itemId: "live-command", command: "synthetic approval" } });
  await waitFor(() => events.find(event => event.type === "approval_request"));
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "active-thread")?.status === "waiting_approval");
  await appendFile(file, line({ type: "task_complete" }, "event_msg"));
  await delay(60);
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === "active-thread")?.status, "waiting_approval");
  assert.equal(peer.received.filter(message => !message.method).length, 0);
  peer.send({ id: "unknown-server-request", method: "unknown/futureRequest", params: { threadId: "active-thread" } });
  send("serverRequest/resolved", { requestId });
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "active-thread")?.status === "running");
  send("item/completed", { item: { type: "agentMessage", id: "live-answer", text: "Synthetic answer." } });
  send("item/completed", { item: { type: "commandExecution", id: "live-command", command: "node --version", status: "completed", aggregatedOutput: "v24.synthetic", exitCode: 0 } });
  await waitFor(() => events.find(event => event.type === "message" && event.itemId === "live-answer"));
  await appendFile(file, line({ type: "message", id: "live-answer", role: "assistant", content: [{ text: "Synthetic answer." }] }) + line({ type: "item_completed", item: { type: "CommandExecution", id: "live-command", command: "node --version", status: "completed", aggregated_output: "v24.synthetic", exit_code: 0 } }, "event_msg"));
  await waitFor(() => events.find(event => event.type === "tool_call_update" && event.status === "completed"));
  await delay(100);
  assert.equal(events.filter(event => event.type === "message" && event.itemId === "live-answer").length, 1);
  assert.equal(events.filter(event => event.type === "tool_call" && event.callId === "live-command").length, 1);
  assert.equal(events.filter(event => event.type === "tool_call_update" && event.status === "completed").length, 1);
  send("item/agentMessage/delta", { itemId: "live-answer", delta: "late duplicate" });
  send("item/commandExecution/outputDelta", { itemId: "live-command", delta: "late duplicate" });
  await delay(30);
  assert.equal(events.filter(event => event.type === "message_delta").map(event => event.text).join(""), "Synthetic answer.");
  assert.equal(events.filter(event => event.type === "tool_call_update" && event.outputDelta === "late duplicate").length, 0);
  assert.ok(events.some(event => event.type === "reasoning" && event.text === "Checking synthetic output."));
  assert.ok(events.some(event => event.type === "tool_call_update" && event.outputDelta === "v24.synthetic"));
  assert.ok(events.some(event => event.type === "plan" && event.entries[0]?.status === "in_progress"));
  const activeEvents = events.filter(event => event.sessionId === "test:codex:active-thread");
  assert.ok(activeEvents.every((event, index) => !index || event.seq > activeEvents[index - 1]!.seq));
  const history = await source.readEvents("active-thread", 0, 500);
  assert.equal(history.items.filter(event => event.type === "message" && event.itemId === "live-answer").length, 1);
  send("turn/completed", { turn: { status: "completed", items: [] } });
  await waitFor(() => peer.received.find(message => message.method === "thread/unsubscribe"));
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === "active-thread")?.capabilities.liveDelta, false);
  peer.close();
  await waitFor(() => listingCount >= 2);
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "active-thread")?.capabilities.liveDelta);
  assert.ok(server.peers[1]?.received.some(message => message.method === "thread/resume"));
  assert.equal(server.peers.flatMap(peer => peer.received).filter(message => !message.method).length, 0);
  const cursor = (await source.readEvents("active-thread", 0, 500)).nextCursor;
  await source.stop();
  source = new CodexSource("test", { sessionsDir: sessions, appServerUrls: [], statePath, pollMs: 20 });
  await source.start(() => {});
  assert.equal((await source.readEvents("active-thread", history.items[0]!.seq, 500)).nextCursor, cursor);
});

test("codex merges shared threads from multiple observers and changes stream owner on disconnect", async t => {
  const { root, sessions, statePath } = await workspace();
  const servers = [0, 1].map(() => new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "shared", status: { type: "active", activeFlags: [] } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: "shared", status: { type: "active", activeFlags: [] } } } });
  }));
  for (const server of servers) await server.start();
  const events: HubEvent[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: servers.map(server => server.url), appServer: { autoStart: false }, reconnectMs: 1_000 });
  t.after(async () => { await source.stop(); for (const server of servers) await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  await waitFor(() => servers.every(server => server.peers[0]?.received.some(message => message.method === "thread/resume")));
  await delay(30);
  for (const [index, server] of servers.entries()) server.peers[0]!.send({ method: "item/agentMessage/delta", params: { threadId: "shared", turnId: "turn", itemId: "shared-item", delta: `Fragment from ${index}` } });
  await waitFor(() => events.some(event => event.type === "message_delta"));
  await delay(30);
  assert.equal(events.filter(event => event.type === "message_delta").length, 1);
  const delta = events.find(event => event.type === "message_delta");
  const owner = delta?.type === "message_delta" && delta.text === "Fragment from 0" ? 0 : 1;
  servers[owner]!.peers[0]!.close();
  await delay(30);
  assert.equal((await source.listSessions())[0]?.capabilities.liveDelta, true);
  servers[1 - owner]!.peers[0]!.send({ method: "item/agentMessage/delta", params: { threadId: "shared", turnId: "turn", itemId: "shared-item", delta: "Second fragment." } });
  await waitFor(() => events.filter(event => event.type === "message_delta").length === 2);
  for (const server of servers) server.peers.at(-1)!.close();
  await waitFor(async () => (await source.listSessions())[0]?.capabilities.liveDelta === false);
});

test("codex catches up a complete large record split over byte batches and a missing sessions directory", async t => {
  const { root, sessions, statePath } = await workspace();
  await rm(sessions, { recursive: true });
  const events: HubEvent[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 15 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  await mkdir(sessions);
  await writeFile(join(sessions, "rollout-large.jsonl"), metadata("large") + line({ type: "message", role: "assistant", id: "large-answer", content: [{ text: "a".repeat(600_000) }] }));
  await waitFor(() => events.some(event => event.type === "message"));
  const page = await source.readEvents("large", 0, 2);
  assert.equal(page.items.length, 1);
  assert.equal(page.hasMore, false);
  assert.ok(JSON.stringify(page).length < 17_000);
  assert.equal((await source.listSessions())[0]?.capabilities.liveDelta, false);
});

test("codex lists all pages and unsubscribes if an active resume races an idle notification", async t => {
  const { root, sessions, statePath } = await workspace();
  const cursors: unknown[] = [];
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") {
      cursors.push(message.params?.cursor);
      const second = message.params?.cursor === "next-page";
      peer.send({ id: message.id, result: { data: [{ id: second ? "racy" : "idle", status: { type: second ? "active" : "idle", activeFlags: [] } }], nextCursor: second ? null : "next-page" } });
    }
    if (message.method === "thread/resume") {
      peer.send({ method: "thread/status/changed", params: { threadId: "racy", status: { type: "idle" } } });
      peer.send({ id: message.id, result: { thread: { id: "racy", status: { type: "idle" } } } });
    }
  });
  await server.start();
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [server.url], appServer: { autoStart: false } });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  await waitFor(() => server.peers[0]?.received.some(message => message.method === "thread/unsubscribe"));
  assert.deepEqual(cursors, [undefined, "next-page"]);
  assert.deepEqual(server.peers[0]!.received.filter(message => message.method === "thread/resume").map(message => message.params?.threadId), ["racy"]);
  const meta = (await source.listSessions()).find(meta => meta.nativeId === "racy");
  assert.equal(meta?.capabilities.liveDelta, false);
  assert.equal(meta?.status, "idle");
});

test("codex treats a missing app-server as normal and logs once while retrying", async t => {
  const { root, sessions, statePath } = await workspace();
  const server = new FakeAppServer(() => {});
  await server.start();
  const url = server.url;
  await server.stop();
  const logs: string[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [url], appServer: { autoStart: false }, reconnectMs: 10, debug: message => logs.push(message) });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  await waitFor(() => logs.length > 0);
  await delay(150);
  assert.equal(logs.length, 1);
  assert.deepEqual(await source.listSessions(), []);
});

test("codex discovers metadata that extends beyond the normal head window", async t => {
  const { root, sessions, statePath } = await workspace();
  await writeFile(join(sessions, "rollout-large-meta.jsonl"), line({ id: "large-meta", cwd: "C:/synthetic", instructions: "x".repeat(300_000) }, "session_meta") + line({ type: "message", role: "user", id: "large-meta-user", content: [{ text: "Synthetic prompt after metadata." }] }));
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [] });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.nativeId, "large-meta");
  assert.equal((await source.readEvents("large-meta")).items.length, 1);
});

test("codex titles skip injected wrappers and keep the first real prompt through discovery and restart", async t => {
  const { root, sessions, statePath } = await workspace();
  const file = join(sessions, "rollout-wrappers.jsonl");
  const prompts = ["# AGENTS.md instructions for C:/repo\n<INSTRUCTIONS>Rules</INSTRUCTIONS>", "<environment_context>cwd</environment_context>", "<user_instructions>rules</user_instructions>", "<INSTRUCTIONS>rules</INSTRUCTIONS>", "Filesystem sandboxing defines access", "# Fix the actual bug", "Later prompt"];
  await writeFile(file, metadata("wrappers") + prompts.map((prompt, index) => line({ type: "message", id: `user-${index}`, role: "user", content: [{ text: prompt }] })).join(""));
  const modified = new Date(Date.now() - 3600_000);
  await utimes(file, modified, modified);
  const source = new CodexSource("test", { sessionsDir: sessions, appServerUrls: [], statePath, pollMs: 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  const events: HubEvent[] = [];
  await source.start(event => events.push(event));
  assert.equal((await source.listSessions())[0]!.title, "Fix the actual bug");
  const activity = (await summarize(file))!.updatedAt;
  assert.equal((await source.listSessions())[0]!.updatedAt, activity);
  assert.notEqual(activity, modified.toISOString());
  assert.equal(events.length, 0);
  const first = await source.readBefore("wrappers", Number.MAX_SAFE_INTEGER, 3);
  assert.equal(first.items.length, 3);
  assert.equal((await source.listSessions())[0]!.updatedAt, activity);
  await source.stop();
  await source.start(event => events.push(event));
  assert.deepEqual(await source.readBefore("wrappers", Number.MAX_SAFE_INTEGER, 3), first);
  assert.equal((await source.listSessions())[0]!.updatedAt, activity);
  assert.equal(events.length, 0);
  assert.equal(title('<image name="attachment"></image> Explain this image'), "Explain this image");
  assert.equal(title('<component name="config">'), 'component name="config">');
});

test("observer backfill preserves all backward cursors and terminal turn identity across restart", async t => {
  const { root, sessions, statePath } = await workspace();
  const id = "backfill";
  const file = join(sessions, "rollout-backfill.jsonl");
  const at = new Date().toISOString();
  const record = (type: string, payload: unknown) => JSON.stringify({ timestamp: at, type, payload }) + "\n";
  await writeFile(file, metadata(id) + record("event_msg", { type: "task_started", turn_id: "first" }) +
    Array.from({ length: 750 }, (_, index) => record("response_item", { type: "reasoning", id: `reason-${index}`, summary: [{ text: "Hidden reasoning" }] })).join(""));
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id, status: { type: "active", activeFlags: [] } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id, status: { type: "active", activeFlags: [] } } } });
    if (message.method === "thread/unsubscribe") peer.send({ id: message.id, result: {} });
  });
  await server.start();
  const emitted: HubEvent[] = [];
  let source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 60_000 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => emitted.push(event));
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === id)?.capabilities.liveDelta);
  const peer = server.peers[0]!;
  peer.send({ method: "item/agentMessage/delta", params: { threadId: id, turnId: "first", itemId: "reply", delta: "Live reply" } });
  await waitFor(() => emitted.some(event => event.type === "message_delta"));
  assert.equal(emitted.some(event => event.type === "reasoning"), false);
  await appendFile(file, record("event_msg", { type: "task_complete", turn_id: "first", error: { message: "Failure detail" } }));
  peer.send({ method: "turn/completed", params: { threadId: id, turn: { id: "first", status: "failed", error: { message: "Failure detail" } } } });
  await waitFor(() => emitted.some(event => event.type === "status_changed" && event.status === "error"));
  const all: HubEvent[] = [];
  let before = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const page = await source.readBefore(id, before, 137);
    assert.ok(page.items.every(event => event.seq < before));
    all.unshift(...page.items);
    if (!page.hasMore) break;
    assert.ok(page.nextCursor < before);
    before = page.nextCursor;
  }
  assert.equal(all.filter(event => event.type === "reasoning").length, 750);
  assert.equal(new Set(all.map(event => event.seq)).size, all.length);
  const failures = all.filter(event => event.type === "status_changed" && event.status === "error");
  assert.ok(failures.length > 0);
  assert.ok(failures.every(event => event.type === "status_changed" && event.turnId === "first"));
  await source.stop();
  source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 60_000 });
  await source.start(() => {});
  const tail = await source.readBefore(id, Number.MAX_SAFE_INTEGER, 137);
  assert.deepEqual(tail.items, all.slice(-137));
});

test("Codex cached history remaps a renamed machine and records the previous acknowledgment identity", async t => {
  const { root, sessions, statePath } = await workspace();
  await writeFile(join(sessions, "rollout-rename.jsonl"), metadata("renamed") + line({ type: "message", role: "user", content: [{ text: "Synthetic prompt" }] }) + line({ type: "task_complete", error: { message: "Synthetic failure" } }, "event_msg"));
  let source = new CodexSource("old-host", { sessionsDir: sessions, statePath, appServerUrls: [] });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const before = (await source.readEvents("renamed", 0, 500)).items;
  const failure = (await source.listSessions()).find(meta => meta.nativeId === "renamed")!.lastError;
  await source.stop();
  source = new CodexSource("new-host", { sessionsDir: sessions, statePath, appServerUrls: [] });
  await source.start(() => {});
  const meta = (await source.listSessions()).find(meta => meta.nativeId === "renamed")!;
  assert.equal(meta.previousSessionId, "old-host:codex:renamed");
  assert.deepEqual(meta.lastError, failure);
  const after = (await source.readEvents("renamed", 0, 500)).items;
  assert.deepEqual(after, before.map(event => ({ ...event, sessionId: "new-host:codex:renamed" })));
  assert.deepEqual((await source.readBefore("renamed", after.at(-1)!.seq + 1, 500)).items, after);
});
