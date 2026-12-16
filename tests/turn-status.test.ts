import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CodexSource } from "../src/sources/codex/index.ts";
import { summarize } from "../src/sources/codex/rollout.ts";
import { mapRecord, turnStatus } from "../src/sources/codex/mapping.ts";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import type { HubEvent } from "../src/model/index.ts";
import { fixture } from "./helpers.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";

const base = Date.now() - 60_000;
const at = (offset: number) => new Date(base + offset * 1000).toISOString();
const record = (offset: number, type: string, payload: unknown) => JSON.stringify({ timestamp: at(offset), type, payload }) + "\n";
const prompt = (offset: number, text: string) => record(offset, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
const answer = (offset: number, text: string) => record(offset, "response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const started = (offset: number) => record(offset, "event_msg", { type: "task_started", turn_id: `turn-${offset}` });
const complete = (offset: number, error?: string) => record(offset, "event_msg", { type: "task_complete", turn_id: `turn-${offset}`, last_agent_message: null, ...(error ? { error: { message: error, codex_error_info: "other" } } : {}) });
const aborted = (offset: number) => record(offset, "event_msg", { type: "turn_aborted", turn_id: `turn-${offset}`, reason: "interrupted" });

async function codexRollout(name: string, body: string) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-turn-status-"));
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const file = join(sessions, `rollout-${name}.jsonl`);
  await writeFile(file, record(0, "session_meta", { id: name, cwd: "C:/synthetic/project" }) + body);
  return { root, sessions, file, statePath: join(root, "cursors.sqlite") };
}

async function codexState(t: test.TestContext, name: string, body: string) {
  const w = await codexRollout(name, body);
  let source = new CodexSource("test", { sessionsDir: w.sessions, statePath: w.statePath, appServerUrls: [], pollMs: 20 });
  t.after(async () => { await source.stop(); await rm(w.root, { recursive: true, force: true }); });
  await source.start(() => {});
  const events = (await source.readEvents(name, 0, 500)).items;
  const live = (await source.listSessions()).find(meta => meta.nativeId === name)!;
  await source.stop();
  // Startup path: a fresh source reuses the persisted cursor index and the backward summary scan.
  source = new CodexSource("test", { sessionsDir: w.sessions, statePath: w.statePath, appServerUrls: [], pollMs: 20 });
  await source.start(() => {});
  const restarted = (await source.listSessions()).find(meta => meta.nativeId === name)!;
  const summary = (await summarize(w.file))!;
  return { events, live, restarted, summary, file: w.file, source };
}

const markers = (events: HubEvent[]) => events.flatMap(event => event.type === "status_changed" ? [`${event.status}:${event.marker ?? ""}`] : []);

test("Codex task_complete with an error ends in error with lastError on live and startup paths", async t => {
  const message = "rate limit exceeded: synthetic";
  const state = await codexState(t, "codex-error", prompt(1, "Synthetic prompt") + started(2) + complete(3, message));
  assert.equal(state.live.status, "error");
  assert.equal(state.live.lastError?.message, message);
  assert.equal(state.restarted.status, "error");
  assert.deepEqual(state.restarted.lastError, state.live.lastError);
  assert.equal(state.summary.lastError?.message, message);
  assert.deepEqual(markers(state.events), ["running:", "error:error"]);
  const terminal = state.events.findLast(event => event.type === "status_changed");
  assert.equal(terminal?.type === "status_changed" && terminal.error, message);
});

test("Codex error followed by a successful turn ends idle and clears lastError", async t => {
  const body = prompt(1, "First") + started(2) + complete(3, "synthetic upstream error") + prompt(4, "Retry") + started(5) + answer(6, "Done.") + complete(7);
  const state = await codexState(t, "codex-recovered", body);
  assert.equal(state.live.status, "idle");
  assert.equal(state.live.lastError, undefined);
  assert.equal(state.restarted.status, "idle");
  assert.equal(state.restarted.lastError, undefined);
  assert.equal(state.summary.lastError, undefined);
  assert.deepEqual(markers(state.events), ["running:", "error:error", "running:", "idle:completed"]);
  // The incremental tail path agrees with a full parse when a new failing turn is appended.
  await appendFile(state.file, prompt(8, "Again") + started(9) + complete(10, "second synthetic error"));
  await state.source.readEvents("codex-recovered", 0, 1);
  const after = (await state.source.listSessions()).find(meta => meta.nativeId === "codex-recovered")!;
  assert.equal(after.status, "error");
  assert.equal(after.lastError?.message, "second synthetic error");
});

test("Codex turn_aborted ends idle with a distinct interrupted marker", async t => {
  const state = await codexState(t, "codex-aborted", prompt(1, "Synthetic prompt") + started(2) + aborted(3));
  assert.equal(state.live.status, "idle");
  assert.equal(state.restarted.status, "idle");
  assert.equal(state.live.lastError, undefined);
  assert.deepEqual(markers(state.events), ["running:", "idle:interrupted"]);
});

test("Codex turn mapping agrees between rollout records and app-server turn/completed", () => {
  const mapped = (payload: unknown) => mapRecord({ type: "event_msg", payload })[0]?.body;
  assert.deepEqual(mapped({ type: "task_complete", error: null }), { type: "status_changed", status: "idle", marker: "completed" });
  assert.deepEqual(mapped({ type: "turn_aborted" }), { type: "status_changed", status: "idle", marker: "interrupted" });
  assert.deepEqual(mapped({ type: "task_complete", error: { message: "boom" } }), { type: "status_changed", status: "error", marker: "error", error: "boom" });
  assert.deepEqual(turnStatus({ status: "completed" }), { type: "status_changed", status: "idle", marker: "completed" });
  assert.deepEqual(turnStatus({ status: "interrupted" }), { type: "status_changed", status: "idle", marker: "interrupted" });
  assert.deepEqual(turnStatus({ status: "failed", error: { message: "boom" } }), { type: "status_changed", status: "error", marker: "error", error: "boom" });
  assert.equal(turnStatus({ status: "failed" }).error, "Turn failed");
  assert.equal(turnStatus({ status: "completed", error: { message: "Previous attempt" } }).marker, "completed");
});

test("live Codex terminal state wins over delayed active reports and clears on the next turn", async t => {
  const id = "live-turn-table";
  const w = await codexRollout(id, started(1));
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id, status: { type: "idle" } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id, status: { type: "active", activeFlags: [] } } } });
  });
  await server.start();
  const source = new CodexSource("test", { sessionsDir: w.sessions, statePath: w.statePath, appServerUrls: [server.url],
    appServer: { autoStart: false }, stalledMinutes: 0.05, pollMs: 60_000 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(w.root, { recursive: true, force: true }); });
  await source.start(() => {});
  await waitFor(() => source.diagnostics()[0]?.connected);
  const peer = server.peers[0]!;
  const meta = async () => (await source.listSessions()).find(session => session.nativeId === id)!;
  for (const [outcome, status, marker] of [
    ["completed", "idle", "completed"], ["failed", "error", "error"], ["interrupted", "idle", "interrupted"], ["completed", "idle", "completed"],
  ] as const) {
    const turnId = `${outcome}-${Date.now()}`;
    peer.send({ method: "turn/started", params: { threadId: id, turn: { id: turnId } } });
    await waitFor(async () => { const current = await meta(); return current.status === "running" && !current.lastTurnMarker && !current.lastError; });
    peer.send({ method: "turn/completed", params: { threadId: id, turn: { id: turnId, status: outcome, ...(outcome === "failed" ? { error: { message: "Synthetic failure" } } : {}) } } });
    peer.send({ method: "thread/status/changed", params: { threadId: id, status: { type: outcome === "failed" ? "active" : "systemError", activeFlags: [] } } });
    await waitFor(async () => { const current = await meta(); return current.status === status && current.lastTurnMarker === marker && !current.stale; });
    assert.equal((await meta()).lastError?.message, outcome === "failed" ? "Synthetic failure" : undefined);
  }
  // The rollout's event time can be earlier than the observer's receipt time for the very same turn.
  const rolloutId = "rollout-delivered";
  peer.send({ method: "turn/started", params: { threadId: id, turn: { id: rolloutId } } });
  await waitFor(async () => !(await meta()).lastTurnMarker);
  await appendFile(w.file, record(5, "event_msg", { type: "task_complete", turn_id: rolloutId }));
  await source.readEvents(id);
  await waitFor(async () => { const current = await meta(); return current.status === "idle" && current.lastTurnMarker === "completed"; });
});

async function claudeSetup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-status-"));
  const projectsRoot = join(root, "projects");
  await mkdir(join(projectsRoot, "synthetic"), { recursive: true });
  const options = { projectsRoot, dataDir: join(root, "data"), spoolPath: join(root, "spool", "hooks.jsonl"), pollIntervalMs: 60_000 };
  const sources: ClaudeSource[] = [];
  t.after(async () => { for (const source of sources) await source.stop(); await rm(root, { recursive: true, force: true }); });
  const make = () => { const source = new ClaudeSource("test", options); sources.push(source); return source; };
  const path = join(projectsRoot, "synthetic", "main.jsonl");
  const append = async (file: string, rows: Record<string, unknown>[]) => { await mkdir(dirname(file), { recursive: true }); await appendFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n"); };
  return { options, make, path, append };
}

const apiErrorRow = (uuid: string, offset: number, text: string) => ({ type: "assistant", uuid, sessionId: "main", timestamp: at(offset), isApiErrorMessage: true, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "stop_sequence" } });
const userRow = (uuid: string, offset: number, text: string) => ({ type: "user", uuid, sessionId: "main", timestamp: at(offset), cwd: "D:/synthetic", message: { role: "user", content: text } });
const doneRow = (uuid: string, offset: number, text: string) => ({ type: "assistant", uuid, sessionId: "main", timestamp: at(offset), message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });

test("Claude transcript ending with isApiErrorMessage is an error until a later prompt, also after restart", async t => {
  const f = await claudeSetup(t);
  const message = "API Error: 529 Overloaded (synthetic)";
  await f.append(f.path, [userRow("u1", 1, "Synthetic prompt"), apiErrorRow("e1", 2, message)]);
  const source = f.make();
  await source.start(() => {});
  let meta = (await source.listSessions())[0]!;
  assert.equal(meta.status, "error");
  assert.equal(meta.lastError?.message, message);
  const events = (await source.readEvents("main", 0, 500)).items;
  const terminal = events.findLast(event => event.type === "status_changed");
  assert.equal(terminal?.type === "status_changed" && `${terminal.status}:${terminal.marker}:${terminal.error}`, `error:error:${message}`);
  assert.equal(events.some(event => event.type === "message" && event.text === message), false);
  await source.stop();
  const restarted = f.make();
  await restarted.start(() => {});
  meta = (await restarted.listSessions())[0]!;
  assert.equal(meta.status, "error");
  assert.equal(meta.lastError?.message, message);
  await f.append(f.path, [userRow("u2", 3, "Try again"), doneRow("a2", 4, "Recovered.")]);
  await restarted.refresh();
  meta = (await restarted.listSessions())[0]!;
  assert.equal(meta.status, "idle");
  assert.equal(meta.lastError, undefined);
  assert.equal(meta.lastTurnMarker, "completed");
  await f.append(f.path, [userRow("u3", 5, "Start another turn"), userRow("cancelled", 6, "[Request interrupted by user]")]);
  await restarted.refresh();
  meta = (await restarted.listSessions())[0]!;
  assert.equal(meta.status, "idle");
  assert.equal(meta.lastTurnMarker, "interrupted");
  assert.equal(meta.lastError, undefined);
  await f.append(f.path, [userRow("u4", 7, "Continue"), doneRow("a4", 8, "Done.")]);
  await restarted.refresh();
  assert.equal((await restarted.listSessions())[0]!.lastTurnMarker, "completed");
});

test("Claude StopFailure hook sets error with its message and UserPromptSubmit clears it", async t => {
  const f = await claudeSetup(t);
  const source = f.make();
  await source.start(() => {});
  let tick = Date.now() + 60_000;
  const hook = async (hook_event_name: string, extra: Record<string, unknown> = {}) => {
    await f.append(f.options.spoolPath, [{ session_id: "main", hook_event_name, cwd: "D:/synthetic", agenthub_received_at: new Date(tick++).toISOString(), ...extra }]);
    await source.refresh();
  };
  await hook("UserPromptSubmit", { prompt: "Synthetic prompt" });
  assert.equal((await source.listSessions())[0]!.status, "running");
  await hook("StopFailure", { error: "rate_limit", error_details: "429 synthetic", last_assistant_message: "API Error: Rate limit reached (synthetic)" });
  let meta = (await source.listSessions())[0]!;
  assert.equal(meta.status, "error");
  assert.equal(meta.lastError?.message, "API Error: Rate limit reached (synthetic)");
  const marker = (await source.readEvents("main", 0, 500)).items.findLast(event => event.type === "status_changed");
  assert.equal(marker?.type === "status_changed" && marker.marker, "error");
  const originalAt = meta.lastError!.at;
  await hook("StopFailure", { error: "rate_limit", last_assistant_message: "API Error: Rate limit reached (synthetic), additional detail" });
  meta = (await source.listSessions())[0]!;
  assert.equal(meta.lastError!.at, originalAt);
  assert.equal(meta.lastTurnMarkerAt, originalAt);
  const errorEvents = (await source.readEvents("main", 0, 500)).items.filter(event => event.type === "status_changed" && event.status === "error");
  assert.ok(errorEvents.every(event => event.ts === originalAt));
  await hook("UserPromptSubmit", { prompt: "Retry" });
  meta = (await source.listSessions())[0]!;
  assert.equal(meta.status, "running");
  assert.equal(meta.lastError, undefined);
  await hook("Stop");
  assert.equal((await source.listSessions())[0]!.lastTurnMarker, "completed");
});

test("MCP list_sessions and get_session include lastError for error sessions", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  hub.store.append({ sessionId: hub.id, seq: 1, ts: new Date().toISOString(), type: "status_changed", status: "error", marker: "error", error: "Synthetic turn failure" });
  const client = new Client({ name: "turn-status-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", hub.url)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse((result.content as { type: string; text: string }[]).map(item => item.text).join(""));
  };
  const listed = await call("list_sessions", { status: "error" });
  assert.equal(listed.sessions[0].id, hub.id);
  assert.equal(listed.sessions[0].lastError.message, "Synthetic turn failure");
  const detail = await call("get_session", { id: hub.id });
  assert.equal(detail.session.status, "error");
  assert.equal(detail.session.lastError.message, "Synthetic turn failure");
  assert.equal(detail.events.at(-1).error, "Synthetic turn failure");
  hub.store.append({ sessionId: hub.id, seq: 2, ts: new Date().toISOString(), type: "status_changed", status: "running" });
  assert.equal((await call("get_session", { id: hub.id })).session.lastError, undefined);
});

for (const status of ["failed", "completed"]) test(`Codex ${status} turn keeps its first timestamp across replay and restart`, async t => {
  const id = "terminal-replay";
  const w = await codexRollout(id, started(1));
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id, status: { type: "idle" } }], nextCursor: null } });
    if (message.method === "thread/loaded/list") peer.send({ id: message.id, result: { data: [] } });
  });
  await server.start();
  const options = { sessionsDir: w.sessions, statePath: w.statePath, appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 60_000 };
  let source = new CodexSource("test", options);
  t.after(async () => { await source.stop(); await server.stop(); await rm(w.root, { recursive: true, force: true }); });
  await source.start(() => {});
  await waitFor(() => source.diagnostics()[0]?.connected);
  const params = { threadId: id, turn: { id: "stable-turn", status, ...(status === "failed" ? { error: { message: "Synthetic failure" } } : {}) } };
  server.peers[0]!.send({ method: "turn/completed", params });
  const meta = async () => (await source.listSessions()).find(session => session.nativeId === id)!;
  await waitFor(async () => (await meta()).lastTurnMarker);
  const firstAt = (await meta()).lastTurnMarkerAt;
  // The transcript arrives later with a different clock from the live receipt time.
  await appendFile(w.file, record(5, "event_msg", { type: "task_complete", turn_id: "stable-turn", ...(status === "failed" ? { error: { message: "Synthetic failure" } } : {}) }));
  await source.readEvents(id);
  server.peers[0]!.send({ method: "turn/completed", params });
  await source.listSessions();
  assert.equal((await meta()).lastTurnMarkerAt, firstAt);
  await source.stop();
  source = new CodexSource("test", options);
  await source.start(() => {});
  assert.equal((await meta()).lastTurnMarkerAt, firstAt);
  if (status === "failed") assert.equal((await meta()).lastError?.at, firstAt);
});
