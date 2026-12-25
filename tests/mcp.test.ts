import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getEventListeners } from "node:events";
import { hostname } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { fixture, meta, message } from "./helpers.ts";
import { HubTools, truncate, MAX_TEXT } from "../src/mcp/tools.ts";
import { HubAggregator } from "../src/core/aggregator.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import { config } from "./helpers.ts";
import { mcpCaller } from "../src/mcp/server.ts";
import { McpCallLog, McpSessionUsage, RingLogger } from "../src/core/observability.ts";

async function connect(t: TestContext, url: string, headers?: Record<string, string>) {
  const client = new Client({ name: "hub-http-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", url), { requestInit: { headers } });
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(transport.sessionId, undefined);
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, JSON.stringify(result));
  const text = (result.content as { type: string; text: string }[]).filter(item => item.type === "text").map(item => item.text).join("");
  assert.ok(text.length <= MAX_TEXT, `${name} exceeded the serialized text budget`);
  return text;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  return JSON.parse(await callText(client, name, args));
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail("Condition did not become true");
}

test("MCP labels Claude server/discover HTTP 400 probes as unsupported information", () => {
  const logger = new RingLogger();
  const calls = new McpCallLog(10, logger);
  calls.start({ method: "server/discover", client: "claude-code/2.1.335 (sdk-cli)" })( { ok: false, error: "HTTP 400", responseBytes: 671 });
  const entry = calls.list()[0]!;
  assert.equal(entry.ok, false);
  assert.equal(entry.error, "HTTP 400");
  assert.equal(logger.list()[0]!.level, "info");
  assert.match(logger.list()[0]!.message, /server\/discover · unsupported/);
});

test("MCP HTTP initializes, lists and executes all tools with paging and bounded escaped text", async t => {
  const hub = await fixture({ machineLabel: "Local workstation" });
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["cancel_job", "close_session", "dispatch", "get_job", "get_resume_context", "get_session", "get_session_tree", "list_sessions", "subscribe", "tail_output", "wait_for"]);
  const instructions = client.getInstructions() ?? "";
  assert.ok(Buffer.byteLength(instructions) <= 2560);
  for (const usage of ["get_resume_context", "get_session_tree", "dispatch", "get_job", "wait_for", "hub-dispatch.mjs", "Use your judgment whether to set interrupt:true"]) assert.ok(instructions.includes(usage), `instructions mention ${usage}`);
  for (const [name, options] of Object.entries({
    list_sessions: ["includeEmpty", "compact", "includeCwd", "includeMachines"],
    get_session: ["includeDetails", "includeIds", "includeTimestamps"],
    get_job: ["maxChars"],
    get_resume_context: ["sinceSeq", "includeTimestamps", "includeToolDetails", "includeReasoning", "includeStatusEvents", "includeNote"],
  })) {
    const properties = tools.find(tool => tool.name === name)!.inputSchema.properties;
    for (const option of options) assert.ok(properties?.[option], `${name} accepts ${option}`);
  }
  for (let seq = 1; seq <= 600; seq++) hub.store.append(message(hub.id, seq, `line ${seq}`));
  const listed = await call(client, "list_sessions", { kind: "fake", machine: "local", status: "unknown", limit: 1 });
  assert.equal(listed.nextOffset, 1);
  assert.equal(listed.hasMore, false);
  assert.equal(listed.total, 1);
  assert.equal(listed.sessions[0].cwd, undefined);
  assert.equal(listed.sessions[0].machine, undefined);
  assert.equal(listed.sessions[0].stale, undefined);
  assert.equal(listed.machines, undefined);
  const expanded = await call(client, "list_sessions", { compact: false, includeMachines: true, includeCwd: true });
  assert.equal(expanded.sessions[0].cwd, hub.source.meta.cwd);
  assert.equal(expanded.sessions[0].machine, "local");
  assert.equal(expanded.machines.length, 1);
  const [machine] = expanded.machines;
  assert.deepEqual({ name: machine.name, label: machine.label, hostname: machine.hostname, online: machine.online }, {
    name: "local", label: "Local workstation", hostname: hostname(), online: true,
  });
  hub.store.upsertSession(meta("local", "second"));
  const next = await call(client, "list_sessions", { offset: listed.nextOffset, limit: 1 });
  assert.equal(next.sessions[0].id, "local:fake:second");
  const first = await call(client, "get_session", { id: hub.id, since: 598, limit: 1 });
  assert.equal(first.nextCursor, 599);
  assert.equal(first.hasMore, true);
  const second = await call(client, "get_session", { id: hub.id, since: first.nextCursor, limit: 1 });
  assert.equal(second.events[0].seq, 600);
  assert.equal(second.hasMore, false);
  const tree = await call(client, "get_session_tree", { rootId: hub.id, tasks: "all", format: "json", preview: 0 });
  assert.equal(tree.sessions[0].machine, undefined);
  assert.equal(tree.sessions[0].stale, undefined);
  assert.equal(tree.sessions[0].tasks, undefined);
  const resume = await call(client, "get_resume_context", { id: hub.id, limit: 0 });
  assert.equal(resume.session.machine, undefined);
  assert.equal(resume.session.stale, undefined);
  const tail = await call(client, "tail_output", { id: hub.id, lines: 3 });
  assert.equal(tail.output, "line 598\nline 599\nline 600");
  assert.equal(tail.nextCursor, 600);
  assert.equal(tail.olderEventsOmitted, true);
  hub.store.append(message(hub.id, 601, "\u0001".repeat(50000)));
  assert.match((await call(client, "tail_output", { id: hub.id, lines: 1 })).output, /truncated/);
  const timeout = await call(client, "wait_for", { id: hub.id, status: "idle", timeoutSec: 0.02 });
  assert.equal(timeout.matched, false);
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.session.status, "unknown");
  assert.deepEqual(Object.keys(timeout.session).sort(), ["id", "status"]);
  const read = t.mock.method(HubAggregator.prototype, "session");
  const waiting = call(client, "wait_for", { id: hub.id, status: "idle", timeoutSec: 2 });
  await until(() => read.mock.callCount() > 0);
  hub.store.upsertSession({ ...hub.store.sessions.get(hub.id)!, status: "idle" });
  assert.equal((await waiting).matched, true);
  assert.equal(truncate("short"), "short");
});

test("MCP large pages remain bounded and advance cursors", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  for (let index = 0; index < 100; index++) hub.store.upsertSession({ ...meta("local", `large-${index}`), title: "\u0001".repeat(50000), cwd: "\u0002".repeat(50000) });
  const list = await call(client, "list_sessions", { limit: 100 });
  assert.ok(list.hasMore && list.nextOffset > 0 && list.nextOffset < 100);
  const next = await call(client, "list_sessions", { limit: 100, offset: list.nextOffset });
  assert.notEqual(next.sessions[0].id, list.sessions[0].id);
  for (let seq = 1; seq <= 100; seq++) hub.store.append(message(hub.id, seq, "\u0001".repeat(50000)));
  const detail = await call(client, "get_session", { id: hub.id, since: 0, limit: 100 });
  assert.ok(detail.hasMore && detail.nextCursor > 0 && detail.nextCursor < 100);
  const more = await call(client, "get_session", { id: hub.id, since: detail.nextCursor, limit: 100 });
  assert.equal(more.events[0].seq, detail.nextCursor + 1);
});

test("MCP wait_for returns a compact status for matches and timeouts", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  const current = hub.store.sessions.get(hub.id)!;
  hub.store.upsertSession({
    ...current,
    status: "error",
    title: "large title ".repeat(500),
    cwd: "D:/large/path/".repeat(300),
    tasks: Array.from({ length: 20 }, (_, index) => ({
      id: `task-${index}`, kind: "shell" as const, status: "completed" as const,
      label: "large task label ".repeat(100), background: true, startedAt: new Date().toISOString(),
    })),
    lastError: { message: "error detail ".repeat(500), at: new Date().toISOString(), kind: "context_overflow" },
    pendingApprovals: [{ requestId: "approval-1", text: "Approve this action?", options: ["accept"], at: new Date().toISOString() }],
    pendingAsyncQuestion: { turnActive: false, questions: [{ id: "question-1", question: "Which option? ".repeat(100), options: [] }] },
  });

  for (const args of [
    { id: hub.id, status: "error", timeoutSec: 0 },
    { id: hub.id, status: "idle", timeoutSec: 0 },
  ]) {
    const text = await callText(client, "wait_for", args);
    const output = JSON.parse(text);
    assert.ok(Buffer.byteLength(text) < 1600, `wait_for output was ${Buffer.byteLength(text)} bytes`);
    assert.deepEqual(Object.keys(output.session).sort(), ["id", "lastError", "pendingApproval", "pendingQuestion", "status"]);
    assert.equal(output.session.pendingApproval, true);
    assert.equal(output.session.pendingQuestion, true);
    assert.equal(output.session.lastError.kind, "context_overflow");
    assert.match(output.session.lastError.message, /\[truncated\]$/);
    assert.equal(output.session.title, undefined);
    assert.equal(output.session.tasks, undefined);
  }
});

test("MCP resolves a bare native id and kind:nativeId to the full session id", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  hub.store.upsertSession(meta("local", "native-abc"));
  hub.store.append(message("local:fake:native-abc", 1, "hello"));
  for (const id of ["native-abc", "fake:native-abc", "local:fake:native-abc"]) {
    const detail = await call(client, "get_session", { id });
    assert.equal(detail.session.id, "local:fake:native-abc", id);
    assert.equal(detail.events[0].text, "hello");
  }
  assert.equal((await call(client, "tail_output", { id: "native-abc", lines: 1 })).output, "hello");
  assert.equal((await call(client, "wait_for", { id: "native-abc", status: "unknown", timeoutSec: 0 })).matched, true);
  const missing = await client.callTool({ name: "get_session", arguments: { id: "does-not-exist" } });
  assert.equal(missing.isError, true);
});

test("MCP get_resume_context returns a compact continuation handoff", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  hub.store.upsertSession({ ...hub.store.sessions.get(hub.id)!, status: "idle", title: "Inspect the failing" });
  hub.store.append({ sessionId: hub.id, seq: 1, ts: "2026-12-09T10:00:00.000Z", type: "message", role: "user", text: "Inspect the failing test", itemId: "prompt" });
  hub.store.append({ sessionId: hub.id, seq: 2, ts: "2026-12-09T10:00:01.000Z", type: "tool_call", callId: "call-1", name: "command", title: "Run tests", input: { command: "npm test", cwd: "D:/repo" } });
  hub.store.append({ sessionId: hub.id, seq: 3, ts: "2026-12-09T10:00:02.000Z", type: "tool_call_update", callId: "call-1", status: "failed", output: "1 failed", exitCode: 1 });
  hub.store.append({ sessionId: hub.id, seq: 4, ts: "2026-12-09T10:00:03.000Z", type: "message", role: "assistant", text: "The test fails in the parser." });
  hub.store.append({ sessionId: hub.id, seq: 5, ts: "2026-12-09T10:00:04.000Z", type: "message", role: "user",
    text: "A delegated hub job finished. Job id: child-1. State: completed. finalText: result\nCall get_job with id child-1 for the full result. This agy job has no child session context.",
    injected: { kind: "delegated_report", label: "任务回报" } });
  const context = await call(client, "get_resume_context", { id: hub.id });
  assert.equal(context.session.id, hub.id);
  assert.equal(context.session.title, undefined);
  assert.equal(context.session.cwd, hub.source.meta.cwd);
  assert.deepEqual(context.lastUserMessage, { seq: 1, role: "user", text: "Inspect the failing test" });
  assert.deepEqual(context.lastAssistantMessage, { seq: 4, role: "assistant", text: "The test fails in the parser." });
  assert.deepEqual(context.recentEvents.map((event: { type: string }) => event.type), ["tool_call", "message"]);
  assert.deepEqual(context.recentEvents[0], { type: "tool_call", name: "command", status: "failed", output: "1 failed", exitCode: 1 });
  assert.equal(context.recentEvents[1].seq, 5);
  assert.equal(context.recentEvents[1].ts, undefined);
  assert.equal(context.note, undefined);
  assert.equal(context.nextCursor, 5);
  assert.equal(context.olderEventsOmitted, false);
  const digest = await call(client, "get_session", { id: hub.id });
  assert.equal(digest.note, undefined);
  assert.equal(digest.events[0].itemId, undefined);
  assert.equal(digest.events[1].callId, undefined);
  const ids = await call(client, "get_session", { id: hub.id, includeIds: true });
  assert.equal(ids.events[0].itemId, "prompt");
  assert.equal(ids.events[1].callId, "call-1");
  assert.equal(ids.events[1].ts, undefined);
  const timed = await call(client, "get_session", { id: hub.id, includeTimestamps: true });
  assert.equal(Date.parse(timed.events[1].ts), Date.parse("2026-12-09T10:00:02.000Z"));
  assert.equal(timed.events[1].callId, undefined);
});

test("MCP get_resume_context restores tool details, times, reasoning, status and notes independently", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  const base = { sessionId: hub.id, ts: "2026-12-09T10:00:00.000Z" };
  hub.store.append({ ...base, seq: 1, type: "message", role: "user", text: "Check the build." });
  hub.store.append({ ...base, seq: 2, type: "reasoning", text: "Read the script." });
  hub.store.append({ ...base, seq: 3, type: "status_changed", status: "running" });
  hub.store.append({ ...base, seq: 4, type: "status_changed", status: "running" });
  hub.store.append({ ...base, seq: 5, type: "tool_call", callId: "check", name: "shell", title: "Check", input: { command: "npm run build" } });
  hub.store.append({ ...base, seq: 6, type: "tool_call_update", callId: "check", status: "running", outputDelta: "starting" });
  hub.store.append({ ...base, seq: 7, type: "tool_call_update", callId: "check", status: "completed", output: "ok".repeat(300), exitCode: 0 });
  hub.store.append({ ...base, seq: 8, type: "tool_call", callId: "poll", name: "wait" });
  hub.store.append({ ...base, seq: 9, type: "tool_call_update", callId: "poll", status: "completed", output: "" });
  hub.store.append({ ...base, seq: 10, type: "message", role: "assistant", text: "Built." });
  hub.store.append({ ...base, seq: 11, type: "status_changed", status: "idle" });
  const read = (options = {}) => call(client, "get_resume_context", { id: hub.id, ...options });
  const compact = await read();
  assert.equal(compact.session.title, hub.source.meta.title);
  assert.deepEqual(compact.recentEvents, [
    { type: "tool_call", name: "shell", status: "completed", output: truncate("ok".repeat(300), 200), exitCode: 0 },
  ]);
  const detailed = await read({ includeToolDetails: true });
  const tool = detailed.recentEvents[0];
  assert.equal(tool.callId, "check");
  assert.equal(tool.title, "Check");
  assert.match(JSON.stringify(tool.input), /npm run build/);
  assert.equal(tool.output, truncate("ok".repeat(300), 500));
  assert.equal(tool.ts, undefined);
  const timed = await read({ includeTimestamps: true });
  for (const entry of [timed.lastUserMessage, timed.lastAssistantMessage, ...timed.recentEvents]) {
    assert.equal(Date.parse(entry.ts), Date.parse(base.ts));
  }
  assert.equal(timed.recentEvents[0].callId, undefined);
  const reasoning = await read({ includeReasoning: true });
  assert.deepEqual(reasoning.recentEvents.map((entry: { type: string }) => entry.type), ["reasoning", "tool_call"]);
  assert.equal(reasoning.recentEvents[0].text, "Read the script.");
  const statuses = await read({ includeStatusEvents: true });
  assert.deepEqual(statuses.recentEvents.map((entry: { status: string }) => entry.status), ["running", "completed", "idle"]);
  assert.match((await read({ includeNote: true })).note, /get_session/);
});

test("MCP get_resume_context brief mode preserves child sessions and sinceSeq skips already seen messages", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  hub.store.upsertSession({ ...meta("local", "child"), parentSessionId: hub.id, status: "running" });
  hub.store.upsertSession({ ...meta("local", "grandchild"), parentSessionId: "local:fake:child" });
  const base = { sessionId: hub.id, ts: "2026-12-09T10:00:00.000Z" };
  hub.store.append({ ...base, seq: 1, type: "message", role: "user", text: "Run the build." });
  hub.store.append(message(hub.id, 2, "Checking."));
  hub.store.append({ ...base, seq: 3, type: "tool_call", name: "shell", callId: "cmd" });
  hub.store.append({ ...base, seq: 4, type: "tool_call_update", callId: "cmd", output: "done", exitCode: 0, status: "completed" });
  hub.store.append(message(hub.id, 5, "Build complete."));
  const brief = await call(client, "get_resume_context", { id: hub.id, limit: 0 });
  assert.deepEqual(Object.keys(brief).sort(), ["childSessions", "lastAssistantMessage", "lastUserMessage", "session"]);
  assert.equal(brief.session.id, hub.id);
  assert.deepEqual(brief.childSessions, ["fake:child running"]);
  assert.equal(brief.lastUserMessage.seq, 1);
  assert.equal(brief.lastAssistantMessage.seq, 5);
  const refresh = await call(client, "get_resume_context", { id: hub.id, sinceSeq: 2 });
  assert.equal(refresh.lastUserMessage, undefined);
  assert.equal(refresh.lastAssistantMessage.seq, 5);
  assert.deepEqual(refresh.recentEvents, [{ type: "tool_call", name: "shell", status: "completed", output: "done", exitCode: 0 }]);
  assert.equal(refresh.nextCursor, 5);
  assert.equal(refresh.childNote, undefined);
  const unchanged = await call(client, "get_resume_context", { id: hub.id, sinceSeq: refresh.nextCursor });
  assert.equal(unchanged.lastUserMessage, undefined);
  assert.equal(unchanged.lastAssistantMessage, undefined);
  assert.deepEqual(unchanged.recentEvents, []);
  assert.equal(unchanged.nextCursor, refresh.nextCursor);
  assert.equal(unchanged.olderEventsOmitted, false);
  const notes = await call(client, "get_resume_context", { id: hub.id, includeNote: true });
  assert.match(notes.childNote, /get_session_tree/);
});

test("MCP get_resume_context refresh merges a new tool update without replaying prior output", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  const base = { sessionId: hub.id, ts: "2026-12-09T10:00:00.000Z" };
  hub.store.append({ ...base, seq: 1, type: "tool_call", callId: "call-1", name: "shell" });
  hub.store.append({ ...base, seq: 2, type: "tool_call_update", callId: "call-1", status: "running", outputDelta: "old output" });
  hub.store.append({ ...base, seq: 3, type: "tool_call_update", callId: "call-1", status: "completed", exitCode: 0, output: "new output" });
  const refresh = await call(client, "get_resume_context", { id: hub.id, sinceSeq: 2 });
  assert.deepEqual(refresh.recentEvents, [{
    type: "tool_call", name: "shell", status: "completed", exitCode: 0, output: "new output",
  }]);
  assert.equal(refresh.nextCursor, 3);
});

test("MCP compact context keeps newest events within the escaped text budget", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  hub.store.append({ sessionId: hub.id, seq: 1, ts: "2026-12-09T10:00:00.000Z", type: "message", role: "user", text: "\u0001".repeat(50000) });
  for (let seq = 2; seq <= 22; seq++) hub.store.append(message(hub.id, seq, "\u0002".repeat(50000)));
  hub.store.append({ sessionId: hub.id, seq: 23, ts: "2026-12-09T10:00:00.000Z", type: "status_changed", status: "idle" });
  const context = await call(client, "get_resume_context", { id: hub.id, limit: 20, includeStatusEvents: true });
  assert.equal(context.lastUserMessage.seq, 1);
  assert.equal(context.lastAssistantMessage.seq, 22);
  assert.equal(context.recentEvents.at(-1).seq, undefined);
  assert.equal(context.recentEvents.at(-1).status, "idle");
  assert.equal(context.nextCursor, 23);
  assert.equal(context.olderEventsOmitted, true);
  assert.ok(context.recentEvents.length > 0 && context.recentEvents.length < 20);
  const limited = await call(client, "get_resume_context", { id: hub.id, limit: 1 });
  assert.deepEqual(limited.recentEvents.map((event: { seq: number }) => event.seq), [21]);
  assert.equal(limited.olderEventsOmitted, true);
});

test("MCP includes peer sessions and offline machine state", async t => {
  const peer = await fixture({ machine: "peer", machineLabel: "Remote workstation" });
  t.after(() => peer.close());
  peer.store.append(message(peer.id, 1, "peer output"));
  const hub = await fixture({ peers: [
    { name: "peer", url: peer.url, token: "test" },
    { name: "offline", url: "http://127.0.0.1:1", token: "test" },
  ] });
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  const listed = await call(client, "list_sessions", {});
  const http = await fetch(`${hub.url}/api/sessions`).then(response => response.json());
  assert.deepEqual(listed.sessions.map((session: { id: string }) => session.id).sort(), http.map((session: { sessionId: string }) => session.sessionId).sort());
  assert.ok(listed.machines.find((machine: { name: string; label: string; online: boolean }) => machine.name === "peer" && machine.label === "Remote workstation" && machine.online));
  assert.ok(listed.machines.find((machine: { name: string; online: boolean; lastError?: string }) => machine.name === "offline" && !machine.online && machine.lastError));
  assert.equal((await call(client, "get_session", { id: peer.id })).events[0].text, "peer output");
  assert.equal((await call(client, "tail_output", { id: peer.id, lines: 1 })).output, "peer output");
  assert.equal((await call(client, "wait_for", { id: peer.id, status: "unknown" })).matched, true);
  await peer.server.close();
  await hub.server.peers.refresh();
  const cached = await call(client, "list_sessions", {});
  assert.ok(cached.sessions.some((session: { id: string }) => session.id === peer.id));
  assert.equal(cached.machines.find((machine: { name: string }) => machine.name === "peer").online, false);
});

test("MCP wait_for defaults to 30 seconds and clamps larger requests to 50 seconds", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  const original = HubAggregator.prototype.session;
  let reads = 0;
  t.mock.method(HubAggregator.prototype, "session", function (this: HubAggregator, ...args: Parameters<typeof original>) {
    reads++;
    return original.apply(this, args);
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    for (const [timeoutSec, milliseconds] of [[1000, 50000], [undefined, 30000]] as const) {
      reads = 0;
      let settled = false;
      const waiting = call(client, "wait_for", { id: hub.id, status: "idle", ...(timeoutSec === undefined ? {} : { timeoutSec }) }).then(result => { settled = true; return result; });
      await until(() => reads > 0);
      t.mock.timers.tick(milliseconds - 1);
      await until(() => reads > 1);
      assert.equal(settled, false);
      t.mock.timers.tick(1);
      const result = await waiting;
      assert.equal(result.matched, false);
      assert.equal(result.timedOut, true);
      assert.equal(result.session.status, "unknown");
    }
  } finally { t.mock.timers.reset(); }
});

test("aborting an SDK HTTP wait releases polling and signal listeners", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  const original = HubTools.prototype.waitFor;
  let active = 0;
  let signal: AbortSignal | undefined;
  t.mock.method(HubTools.prototype, "waitFor", async function (this: HubTools, ...args: Parameters<typeof original>) {
    active++;
    signal = args[3];
    try { return await original.apply(this, args); }
    finally { active--; }
  });
  const read = t.mock.method(HubAggregator.prototype, "session");
  const waiting = client.callTool({ name: "wait_for", arguments: { id: hub.id, status: "idle", timeoutSec: 50 } });
  const rejected = assert.rejects(waiting);
  await until(() => active === 1 && Boolean(signal && getEventListeners(signal, "abort").length));
  await client.close();
  await rejected;
  await until(() => active === 0);
  assert.equal(signal!.aborted, true);
  assert.equal(getEventListeners(signal!, "abort").length, 0);
  const reads = read.mock.callCount();
  await delay(600);
  assert.equal(read.mock.callCount(), reads);
  const reconnected = await connect(t, hub.url);
  assert.equal((await call(reconnected, "list_sessions", {})).sessions[0].id, hub.id);
});

test("MCP requires POST and authenticates LAN clients before dispatch", async t => {
  const hub = await fixture({ lan: { listen: "0.0.0.0:0", token: "secret" } });
  t.after(() => hub.close());
  const lan = `http://127.0.0.1:${hub.lanPort}`;
  const headers = { authorization: "Bearer secret" };
  for (const method of ["GET", "DELETE"]) {
    for (const url of [hub.url, lan]) {
      const response = await fetch(`${url}/mcp`, { method, headers });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "POST");
    }
  }
  for (const token of ["", "?token=secret"]) {
    for (const method of ["GET", "POST", "DELETE"]) {
      const response = await fetch(`${lan}/mcp${token}`, { method });
      assert.equal(response.status, 401);
    }
  }
  assert.equal((await fetch(`${lan}/mcp`, { method: "POST", headers: { authorization: "Bearer wrong" } })).status, 401);
  const client = await connect(t, lan, headers);
  assert.equal((await call(client, "list_sessions", {})).sessions[0].id, hub.id);
});

test("MCP dispatch, get_job and cancel_job use the shared job runner", async t => {
  const source = new FakeSource("local", 10, false, "codex");
  const actions: unknown[] = [];
  Object.assign(source.control, { action: async (nativeId: string, action: string, args: unknown) => {
    actions.push({ nativeId, action, args });
    return {};
  } });
  const store = new HubStore(":memory:", [source]);
  for (const meta of await source.listSessions()) store.upsertSession(meta);
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  const server = new HubHttpServer(store, config({ fake: false }));
  const { port } = await server.listen();
  const url = `http://127.0.0.1:${port}`;
  t.after(async () => { await server.close(); await source.stop(); store.close(); });
  const client = await connect(t, url);
  const approvalPolicy = { granular: { sandbox_approval: false, rules: true, mcp_elicitations: true, request_permissions: false, skill_approval: false } };
  const job = await call(client, "dispatch", { kind: "codex", cwd: process.cwd(), prompt: "[approval] task", tag: "mcp", approvalPolicy, sandbox: "workspace-write" });
  assert.deepEqual(Object.keys(job).sort(), ["id", "state"]);
  assert.equal(server.jobs.get(job.id)?.kind, "codex");
  assert.equal(server.jobs.get(job.id)?.tag, "mcp");
  assert.deepEqual(server.jobs.get(job.id)?.approvalPolicy, approvalPolicy);
  assert.equal(server.jobs.get(job.id)?.sandbox, "workspace-write");
  for (const input of [
    { kind: "claude", cwd: process.cwd(), prompt: "invalid", approvalPolicy: "never" },
    { kind: "codex", cwd: process.cwd(), prompt: "invalid", approvalPolicy: { granular: { rules: true } } },
    { kind: "claude", cwd: process.cwd(), prompt: "invalid", sandbox: "workspace-write" },
    { kind: "codex", cwd: process.cwd(), prompt: "invalid", sandbox: "workspaceWrite" },
  ]) assert.equal((await client.callTool({ name: "dispatch", arguments: input })).isError, true);
  const found = await call(client, "get_job", { id: job.id });
  assert.ok(found.sessionId);
  assert.equal(found.state, "running");
  const override = await call(client, "dispatch", { sessionId: found.sessionId, prompt: "override", sandbox: "read-only", model: "example", effort: "high", approvalPolicy: "never" });
  assert.equal(server.jobs.get(override.id)?.sandbox, "read-only");
  assert.equal(server.jobs.get(override.id)?.model, "example");
  assert.equal(server.jobs.get(override.id)?.effort, "high");
  assert.equal(server.jobs.get(override.id)?.approvalPolicy, "never");
  const followup = await call(client, "dispatch", { sessionId: found.sessionId, prompt: "next" });
  assert.equal(followup.sessionId, found.sessionId);
  assert.equal(followup.state, "queued");
  const items = [{ type: "file", path: join(process.cwd(), "source.ts"), name: "source.ts", excerpt: { start: 2, end: 3, text: "two\nthree" } }];
  const excerpt = await call(client, "dispatch", { sessionId: found.sessionId, prompt: "excerpt", items });
  assert.deepEqual(server.jobs.get(excerpt.id)?.items, items);
  const cancelled = await call(client, "cancel_job", { id: job.id });
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.exitCode, 130);
  const http = await (await fetch(`${url}/api/jobs/${job.id}`)).json();
  const viaMcp = await call(client, "get_job", { id: job.id });
  assert.deepEqual(Object.keys(viaMcp).sort(), ["exitCode", "id", "sessionId", "state"]);
  assert.equal(viaMcp.id, http.id);
  assert.equal(viaMcp.sessionId, http.sessionId);
  assert.equal(viaMcp.state, http.state);
  assert.equal(viaMcp.exitCode, http.exitCode);
  const rename = await call(client, "dispatch", { sessionId: found.sessionId, prompt: "/rename MCP title" });
  await until(() => server.jobs.get(rename.id).state === "completed");
  assert.deepEqual(actions, [{ nativeId: found.sessionId.slice("local:codex:".length), action: "rename", args: "MCP title" }]);
  const missing = await client.callTool({ name: "get_job", arguments: { id: "missing" } });
  assert.equal(missing.isError, true);
  store.saveJob({ ...server.jobs.get(job.id), finalText: "x".repeat(50000), prompt: "private prompt echo ".repeat(1000) });
  const compactText = await callText(client, "get_job", { id: job.id });
  const compact = JSON.parse(compactText);
  assert.ok(Buffer.byteLength(compactText) < 4500, `get_job output was ${Buffer.byteLength(compactText)} bytes`);
  assert.equal(compact.finalText.length, 4000);
  assert.match(compact.finalText, /\[truncated\]$/);
  assert.equal(compact.prompt, undefined);
  const expanded = await call(client, "get_job", { id: job.id, maxChars: 9000 });
  assert.equal(expanded.finalText.length, 9000);
  assert.equal(store.getJob(job.id)?.finalText?.length, 50000);
});

test("MCP dispatch links concurrent similar prompts after late truncated Claude events", async () => {
  const usage = new McpSessionUsage();
  const parentA = "local:claude:parent-a";
  const parentB = "local:claude:parent-b";
  const store = { mcpUsage: usage, sessions: new Map([[parentA, { sessionId: parentA }], [parentB, { sessionId: parentB }]]) };
  const dispatchedInputs: Record<string, unknown>[] = [];
  let dispatchedCount = 0;
  const jobs = { dispatchChecked: async (input: unknown) => {
    dispatchedInputs.push(input as Record<string, unknown>);
    return { id: `job-${++dispatchedCount}`, state: "queued" };
  } };
  const hub = Object.assign(Object.create(HubAggregator.prototype), { store, jobs }) as HubAggregator;
  const tools = new HubTools(hub);
  const sharedPrefix = "p".repeat(600);
  const prompts = Array.from({ length: 4 }, (_, index) => `${sharedPrefix}TASK-${index} ${"x".repeat(900)}`);
  const ambiguousPrompt = `Ambiguous call. ${"y".repeat(900)}`;
  const output = Promise.all([...prompts, ambiguousPrompt].map(prompt => tools.dispatch({ kind: "claude", cwd: "D:/repo", prompt })));
  const observe = (sessionId: string, seq: number, prompt: string) => usage.observe({
    type: "tool_call", sessionId, seq, ts: new Date().toISOString(), callId: `call-${sessionId}-${seq}`,
    name: "mcp__agenthub__dispatch", input: { truncated: true, json: JSON.stringify({ prompt }).slice(0, 620) },
  });
  await delay(1_650);
  prompts.forEach((prompt, index) => observe(parentA, index + 1, prompt));
  observe(parentA, 5, ambiguousPrompt);
  setTimeout(() => observe(parentB, 1, ambiguousPrompt), 100);

  const results = await output;
  assert.deepEqual(results.map(result => JSON.parse(result).state), Array(5).fill("queued"));
  for (const prompt of prompts) assert.equal(dispatchedInputs.find(job => job.prompt === prompt)?.parentSessionId, parentA);
  assert.equal(dispatchedInputs.find(job => job.prompt === ambiguousPrompt)?.parentSessionId, undefined);
});

test("MCP dispatch identifies Claude by tool use id and Codex by thread, and defaults cwd to the caller's", async () => {
  const usage = new McpSessionUsage();
  const claude = "local:claude:caller", codex = "local:codex:thread-1", child = "local:codex:child";
  const store = { mcpUsage: usage, sessions: new Map([[claude, { sessionId: claude, cwd: "D:/claude" }], [codex, { sessionId: codex, cwd: "D:/codex" }],
    [child, { sessionId: child, parentSessionId: "local:claude:other" }]]) };
  const inputs: Record<string, unknown>[] = [];
  const jobs = { dispatchChecked: async (input: unknown) => { inputs.push(input as Record<string, unknown>); return { id: "job", state: "queued" }; } };
  const hub = Object.assign(Object.create(HubAggregator.prototype), { store, jobs, machine: "local", peers: { owns: () => false } }) as HubAggregator;
  const tools = new HubTools(hub);
  // claude-code 2.1.354 和 codex 0.178.0 发送的元数据。
  const fromClaude = mcpCaller({ "claudecode/toolUseId": "toolu_1", progressToken: 2 });
  const fromCodex = mcpCaller({ callId: "exec-1", threadId: "thread-1", "x-codex-turn-metadata": { session_id: "root", thread_id: "thread-1" } });
  assert.deepEqual(fromCodex, { codexThreadId: "thread-1", claudeToolUseId: undefined });
  assert.deepEqual(mcpCaller({ threadId: "unrelated" }), { codexThreadId: undefined, claudeToolUseId: undefined });

  const waiting = tools.dispatch({ kind: "codex", prompt: "same prompt" }, fromClaude);
  const observe = (sessionId: string, callId: string) => usage.observe({ type: "tool_call", sessionId, seq: 1, ts: new Date().toISOString(), callId, name: "mcp__agent-hub__dispatch", input: { prompt: "same prompt" } });
  observe("local:claude:lookalike", "toolu_2");
  observe(claude, "toolu_1");
  assert.deepEqual(JSON.parse(await waiting), { id: "job", state: "queued", cwd: "D:/claude" });
  assert.deepEqual(inputs.at(-1), { kind: "codex", prompt: "same prompt", parentSessionId: claude, cwd: "D:/claude" });

  assert.equal(JSON.parse(await tools.dispatch({ kind: "claude", prompt: "x", cwd: "D:/elsewhere" }, fromCodex)).cwd, undefined);
  assert.deepEqual(inputs.at(-1), { kind: "claude", prompt: "x", cwd: "D:/elsewhere", parentSessionId: codex });
  await tools.dispatch({ kind: "claude", prompt: "x", parentSessionId: claude }, fromCodex);
  assert.deepEqual([inputs.at(-1)!.parentSessionId, inputs.at(-1)!.cwd], [claude, "D:/codex"]);
  await tools.dispatch({ sessionId: child, prompt: "next" }, fromCodex);
  assert.deepEqual(inputs.at(-1), { sessionId: child, prompt: "next" });
  await tools.dispatch({ sessionId: codex, prompt: "self" }, fromCodex);
  assert.equal(inputs.at(-1)!.parentSessionId, undefined);
  await assert.rejects(tools.dispatch({ kind: "claude", prompt: "x" }, { codexThreadId: "unknown" }), /cwd is required/);
});

test("MCP dispatch forwards interrupt to the job runner and rejects it without a sessionId", async t => {
  const source = new FakeSource("local", 10, false, "codex");
  const store = new HubStore(":memory:", [source]);
  for (const meta of await source.listSessions()) store.upsertSession(meta);
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  const server = new HubHttpServer(store, config({ fake: false }));
  const { port } = await server.listen();
  t.after(async () => { await server.close(); await source.stop(); store.close(); });
  const client = await connect(t, `http://127.0.0.1:${port}`);
  const first = await call(client, "dispatch", { kind: "codex", cwd: process.cwd(), prompt: "[approval] hold" });
  await until(() => !!store.getJob(first.id)?.sessionId);
  const sessionId = store.getJob(first.id)!.sessionId!;
  const rejected = await client.callTool({ name: "dispatch", arguments: { kind: "codex", cwd: process.cwd(), prompt: "immediate", interrupt: true } });
  assert.equal(rejected.isError, true);
  assert.match((rejected.content as { type: string; text: string }[]).map(item => item.text).join(""), /interrupt requires a sessionId/);
  const calls: Record<string, unknown>[] = [];
  const original = server.jobs.dispatchChecked.bind(server.jobs);
  t.mock.method(server.jobs, "dispatchChecked", async (input: Parameters<typeof original>[0], action?: Parameters<typeof original>[1]) => {
    calls.push(input as Record<string, unknown>);
    return server.jobs.get(first.id);
  });
  await call(client, "dispatch", { sessionId, prompt: "send now", interrupt: true });
  assert.equal(calls.at(-1)!.sessionId, sessionId);
  assert.equal(calls.at(-1)!.interrupt, true);
  await call(client, "dispatch", { sessionId, prompt: "queue later" });
  assert.equal(calls.at(-1)!.sessionId, sessionId);
  assert.ok(calls.at(-1)!.interrupt === undefined || calls.at(-1)!.interrupt === false);
});

test("MCP close_session cancels work and releases control while retaining session history", async t => {
  const source = new FakeSource("local", 10, false, "codex");
  const store = new HubStore(":memory:", [source]);
  for (const meta of await source.listSessions()) store.upsertSession(meta);
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  const closed: string[] = [];
  Object.assign(source.control, { close: async (nativeId: string) => { closed.push(nativeId); } });
  const server = new HubHttpServer(store, config({ fake: false, peers: [{ name: "remote", url: "http://127.0.0.1:9", token: "secret", enabled: false }] }));
  const { port } = await server.listen();
  t.after(async () => { await server.close(); await source.stop(); store.close(); });
  const client = await connect(t, `http://127.0.0.1:${port}`);
  const job = await call(client, "dispatch", { kind: "codex", cwd: process.cwd(), prompt: "[approval] hold" });
  await until(() => !!store.getJob(job.id)?.sessionId);
  const sessionId = store.getJob(job.id)!.sessionId!;
  const queued = await call(client, "dispatch", { sessionId, prompt: "queued" });
  const before = await store.readEvents(sessionId);
  assert.deepEqual(await call(client, "close_session", { sessionId }), { sessionId, closed: true });
  assert.deepEqual(closed, [store.sessions.get(sessionId)!.nativeId]);
  for (const id of [job.id, queued.id]) assert.equal(store.getJob(id)!.state, "cancelled");
  assert.ok((await store.readEvents(sessionId)).items.length >= before.items.length);
  for (const id of ["remote:codex:session", "missing"]) assert.equal((await client.callTool({ name: "close_session", arguments: { sessionId: id } })).isError, true);
});

test("MCP Claude follow-ups accept permission modes, model, effort and structured items with terminal confirmation", async t => {
  const source = new FakeSource("local", 10, false, "claude");
  const store = new HubStore(":memory:", [source]);
  for (const meta of await source.listSessions()) store.upsertSession(meta);
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  const server = new HubHttpServer(store, config({ fake: false }));
  const { port } = await server.listen();
  t.after(async () => { await server.close(); await source.stop(); store.close(); });
  const client = await connect(t, `http://127.0.0.1:${port}`);
  const first = await call(client, "dispatch", { kind: "claude", cwd: process.cwd(), prompt: "[approval] first", permissionMode: "plan", profile: "deepseek" });
  await until(() => !!store.getJob(first.id)?.sessionId);
  const sessionId = store.getJob(first.id)!.sessionId!;
  assert.equal(store.getJob(first.id)?.profile, "deepseek");
  Object.assign(source, { refreshTerminal: async () => ({ state: "open", holder: "terminal" }) });
  const blocked = await client.callTool({ name: "dispatch", arguments: { sessionId, prompt: "next" } });
  assert.equal(blocked.isError, true);
  const next = await call(client, "dispatch", { sessionId, prompt: "", permissionMode: "acceptEdits", model: "sonnet", effort: "high", confirmTerminal: true, items: [{ type: "command", name: "inspect" }] });
  assert.equal(next.state, "queued");
  assert.equal(store.getJob(next.id)?.permissionMode, "acceptEdits");
  assert.equal(store.getJob(next.id)?.profile, "deepseek");
  assert.equal(store.getJob(next.id)?.model, "sonnet");
  assert.equal(store.getJob(next.id)?.effort, "high");
  assert.equal(store.getJob(next.id)?.confirmTerminal, true);
  assert.deepEqual(store.getJob(next.id)?.items, [{ type: "command", name: "inspect" }]);
});

test("MCP orders and searches sessions, omits finished tasks and reads the newest events first", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const client = await connect(t, hub.url);
  const at = "2026-01-01T00:00:00.000Z";
  const task = (id: string, status: "running" | "completed") => ({ id, kind: "shell" as const, status, label: id, background: true, startedAt: at });
  hub.store.upsertSession({ ...meta("local", "older"), title: "Invoice export", updatedAt: "2090-01-01T00:00:00.000Z" });
  hub.store.upsertSession({ ...meta("local", "newer"), updatedAt: "2091-01-01T00:00:00.000Z", tasks: [task("done", "completed"), task("busy", "running")] });
  const listed = await call(client, "list_sessions", { limit: 500 });
  assert.deepEqual(listed.sessions.slice(0, 2).map((session: { id: string }) => session.id), ["local:fake:newer", "local:fake:older"]);
  assert.equal(listed.sessions[0].runningTasks, 1);
  assert.equal(listed.sessions[0].tasks, undefined);
  assert.deepEqual((await call(client, "list_sessions", { query: "INVOICE" })).sessions.map((session: { id: string }) => session.id), ["local:fake:older"]);

  for (let seq = 1; seq <= 5; seq++) hub.store.append(message("local:fake:newer", seq, `${seq} ${"x".repeat(2000)}`));
  const latest = await call(client, "get_session", { id: "newer", limit: 2 });
  assert.deepEqual(latest.events.map((event: { seq: number }) => event.seq), [4, 5]);
  assert.deepEqual([latest.hasOlder, latest.olderBefore, latest.nextCursor], [true, 4, 5]);
  assert.deepEqual(latest.session.tasks.map((value: { id: string }) => value.id), ["busy"]);
  assert.equal(latest.limits, undefined);
  const older = await call(client, "get_session", { id: "newer", before: latest.olderBefore, limit: 100 });
  assert.deepEqual(older.events.map((event: { seq: number }) => event.seq), [1, 2, 3]);
  assert.equal(older.hasOlder, false);
  const full = await call(client, "get_session", { id: "newer", since: 4, limit: 1, maxFieldChars: 8000, includeDetails: true });
  assert.equal(full.events[0].text.length, 2002);
  assert.equal(full.session.tasks.length, 2);
});
