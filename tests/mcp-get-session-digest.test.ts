import { test } from "node:test";
import assert from "node:assert/strict";
import type { HubEvent, SessionMeta, Page } from "../src/model/index.ts";
import type { HubAggregator } from "../src/core/aggregator.ts";
import { HubTools } from "../src/mcp/tools.ts";

const sessionId = "local:fake:digest";
const ts = (seq: number) => `2026-12-19T00:00:${String(seq).padStart(2, "0")}.000Z`;

function makeEvents(events: HubEvent[]) {
  const meta: SessionMeta = {
    sessionId, machine: "local", nativeId: "digest", kind: "fake", status: "unknown",
    capabilities: { liveDelta: true, status: true, control: false },
  };
  const read = (params: URLSearchParams): Page<HubEvent> => {
    const requested = Math.max(1, Number(params.get("limit") ?? 100));
    const since = params.has("since") ? Number(params.get("since")) : undefined;
    const before = params.has("before") ? Number(params.get("before")) : undefined;
    let selected = since !== undefined
      ? events.filter(event => event.seq > since)
      : before !== undefined
        ? events.filter(event => event.seq < before).slice(-requested - 1)
        : events.slice(-requested - 1);
    const hasMore = selected.length > requested;
    if (hasMore) selected = since !== undefined ? selected.slice(0, requested) : selected.slice(-requested);
    return {
      items: selected,
      nextCursor: selected.at(-1)?.seq ?? since ?? before ?? 0,
      hasMore,
    };
  };
  const hub = {
    resolveSessionId: async (id: string) => id,
    session: async () => meta,
    sessions: async () => [meta],
    events: async (_id: string, params: URLSearchParams) => read(params),
    limits: async () => [],
  } as unknown as HubAggregator;
  return new HubTools(hub);
}

function event(sessionSeq: number, body: Record<string, unknown>): HubEvent {
  return { sessionId, seq: sessionSeq, ts: ts(sessionSeq), ...body } as HubEvent;
}

async function get(tools: HubTools, options: Record<string, unknown> = {}) {
  const getSession = tools.getSession.bind(tools) as unknown as (id: string, options?: Record<string, unknown>) => Promise<string>;
  return JSON.parse(await getSession(sessionId, options)) as { events: Record<string, unknown>[]; [key: string]: unknown };
}

test("get_session returns 15 digest records by default and keeps raw pages at 30", async () => {
  const tools = makeEvents(Array.from({ length: 32 }, (_, index) =>
    event(index + 1, { type: "message", role: "assistant", text: "ok", itemId: `reply-${index + 1}` })));
  const digest = await get(tools);
  assert.equal(digest.events.length, 15);
  assert.deepEqual([digest.nextCursor, digest.olderBefore, digest.hasOlder], [32, 18, true]);
  assert.deepEqual(digest.events[0], { seq: 18, type: "message", role: "assistant", text: "ok" });
  assert.equal(digest.note, undefined);
  const forward = await get(tools, { since: 0 });
  assert.deepEqual([forward.events.length, forward.nextCursor, forward.hasMore], [15, 15, true]);
  const raw = await get(tools, { view: "raw" });
  assert.equal(raw.events.length, 30);
  assert.deepEqual([raw.nextCursor, raw.olderBefore, raw.hasOlder], [32, 3, true]);
  assert.equal(raw.events[0]!.ts, ts(3));
  assert.equal(raw.events[0]!.itemId, "reply-3");
  assert.match(String(raw.note), /get_resume_context/);
});

test("get_session digest handles ids and timestamps independently and preserves field cuts", async () => {
  const tools = makeEvents([
    event(1, { type: "message", role: "user", itemId: "prompt", text: "p".repeat(1600) }),
    event(2, { type: "tool_call", name: "shell", callId: "cmd", input: { command: "x".repeat(500) } }),
    event(3, { type: "tool_call_update", callId: "cmd", status: "completed", output: "y".repeat(500), exitCode: 0 }),
    event(4, { type: "message_delta", itemId: "stream", text: "pending" }),
  ]);
  const compact = await get(tools, { includeToolDetails: true });
  assert.equal((compact.events[0]!.text as string).length, 1500);
  assert.equal((compact.events[1]!.input as string).length, 400);
  assert.equal((compact.events[1]!.output as string).length, 400);
  assert.equal(compact.events[2]!.streaming, true);
  for (const entry of compact.events) {
    for (const field of ["ts", "itemId", "callId"]) assert.ok(!(field in entry));
  }
  for (const options of [{ includeIds: true }, { includeTimestamps: true }, { includeDetails: true }]) {
    const result = await get(tools, options);
    const ids = result.events.map(entry => entry.itemId ?? entry.callId);
    const times = result.events.map(entry => entry.ts);
    assert.deepEqual(ids, options.includeIds || options.includeDetails ? ["prompt", "cmd", "stream"] : [undefined, undefined, undefined]);
    assert.deepEqual(times, options.includeTimestamps || options.includeDetails ? [ts(1), ts(3), ts(4)] : [undefined, undefined, undefined]);
    if (options.includeDetails) assert.match(String(result.note), /get_resume_context/);
    else assert.equal(result.note, undefined);
  }
});

test("get_resume_context omits the last assistant and message deltas from recent events", async () => {
  const tools = makeEvents([
    event(1, { type: "message", role: "user", text: "question" }),
    event(2, { type: "message_delta", itemId: "reply", text: "old" }),
    event(3, { type: "message", role: "assistant", itemId: "reply", text: "old reply" }),
    event(4, { type: "message", role: "assistant", text: "latest reply" }),
    event(5, { type: "message_delta", itemId: "next", text: "streaming" }),
  ]);
  const context = JSON.parse(await tools.getResumeContext(sessionId, { includeReasoning: true, includeStatusEvents: true }));
  assert.deepEqual(context.recentEvents, [{ type: "message", role: "assistant", seq: 3, text: "old reply" }]);
  assert.equal(context.lastAssistantMessage.seq, 4);
  assert.equal(context.nextCursor, 5);
});

test("get_resume_context skips tool details in brief mode and reports gaps only after the refresh cursor", async () => {
  const tools = makeEvents([
    ...Array.from({ length: 500 }, (_, index) => event(index + 1, { type: "message", role: "user", text: "old" })),
    event(501, { type: "tool_call", callId: "cmd", name: "shell", input: { toJSON() { throw new Error("unexpected tool formatting"); } } }),
    event(502, { type: "message", role: "assistant", text: "done" }),
  ]);
  const brief = JSON.parse(await tools.getResumeContext(sessionId, { limit: 0, includeToolDetails: true, includeNote: true }));
  assert.deepEqual(Object.keys(brief).sort(), ["lastAssistantMessage", "lastUserMessage", "session"]);
  const unchanged = JSON.parse(await tools.getResumeContext(sessionId, { sinceSeq: 502 }));
  assert.equal(unchanged.olderEventsOmitted, false);
  assert.deepEqual(unchanged.recentEvents, []);
  assert.equal(unchanged.nextCursor, 502);
});

test("get_session digest drops deltas after the complete message and preserves message-less records", async () => {
  const tools = makeEvents([
    event(1, { type: "message_delta", itemId: "reply-1", text: "hel" }),
    event(2, { type: "message_delta", itemId: "reply-1", text: "lo" }),
    event(3, { type: "message", role: "assistant", itemId: "reply-1", text: "hello" }),
    event(4, { type: "message", role: "user", text: "next" }),
  ]);
  const result = await get(tools);
  assert.deepEqual(result.events.map(entry => entry.type), ["message", "message"]);
  assert.equal(result.events[0]!.text, "hello");
  assert.equal(result.events[0]!.seq, 3);
  assert.equal(result.events[1]!.text, "next");
});

test("get_session digest resolves a page-edge delta group with a bounded forward lookup", async () => {
  const tools = makeEvents([
    event(1, { type: "message_delta", itemId: "reply-2", text: "part " }),
    event(2, { type: "message_delta", itemId: "reply-2", text: "one" }),
    event(4, { type: "message", role: "assistant", itemId: "reply-2", text: "part one" }),
  ]);
  const result = await get(tools, { before: 4, limit: 2 });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]!.type, "message");
  assert.equal(result.events[0]!.text, "part one");
  assert.equal(result.events[0]!.seq, 4);
});

test("get_session digest marks an unresolved newest delta group as streaming", async () => {
  const tools = makeEvents([
    event(1, { type: "message_delta", itemId: "reply-3", text: "hel" }),
    event(2, { type: "message_delta", itemId: "reply-3", text: "lo" }),
  ]);
  const result = await get(tools);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]!.type, "message");
  assert.equal(result.events[0]!.text, "hello");
  assert.equal(result.events[0]!.streaming, true);
});

test("get_session digest merges a tool call with its updates and removes duplicate status changes", async () => {
  const tools = makeEvents([
    event(1, { type: "tool_call", callId: "call-1", name: "shell", input: { command: "echo hi" } }),
    event(2, { type: "tool_call_update", callId: "call-1", status: "running", outputDelta: "hi" }),
    event(3, { type: "tool_call_update", callId: "call-1", status: "completed", output: "hi", exitCode: 0 }),
    event(4, { type: "status_changed", status: "idle" }),
    event(5, { type: "status_changed", status: "idle" }),
    event(6, { type: "status_changed", status: "error", error: "failed" }),
  ]);
  const result = await get(tools, { includeToolDetails: true });
  const call = result.events.find(entry => entry.type === "tool_call")!;
  assert.equal(call.callId, undefined);
  assert.equal(call.name, "shell");
  assert.equal(call.status, "completed");
  assert.equal(call.output, "hi");
  assert.equal(call.exitCode, 0);
  assert.equal(result.events.filter(entry => entry.type === "tool_call_update").length, 0);
  assert.deepEqual(result.events.filter(entry => entry.type === "status_changed").map(entry => entry.status), ["idle", "error"]);
  assert.equal(result.events.find(entry => entry.status === "error")!.error, "failed");
});

test("get_session shows one line per tool call, keeps failures and expands one record by seq", async () => {
  const long = "x".repeat(3000);
  const tools = makeEvents([
    event(1, { type: "tool_call", callId: "a", name: "PowerShell", input: { command: "git status", description: "Check the tree" } }),
    event(2, { type: "tool_call", callId: "b", name: "command", input: { command: "D:\\Program Files\\PowerShell\\7\\pwsh.exe\n-Command\nnpm   test" } }),
    event(3, { type: "message", role: "assistant", itemId: "note", text: "between" }),
    event(4, { type: "tool_call_update", callId: "b", status: "failed", output: "1 failed", exitCode: 1 }),
    event(5, { type: "tool_call_update", callId: "a", status: "running", outputDelta: "part" }),
    event(6, { type: "tool_call_update", callId: "a", status: "completed", output: long, exitCode: 0 }),
    event(7, { type: "tool_call", callId: "c", name: "exec", input: "const r = await tools.run();\n" + long }),
    event(8, { type: "tool_call_update", callId: "gone", status: "completed", output: long }),
  ]);
  const digest = await get(tools, { maxFieldChars: 1500 });
  assert.deepEqual(digest.events.filter(entry => entry.type !== "message").map(entry => ({ ...entry, summary: String(entry.summary).slice(0, 28) })), [
    { seq: 4, type: "tool_call", name: "command", status: "failed", output: "1 failed", exitCode: 1, summary: "npm test" },
    { seq: 6, type: "tool_call", name: "PowerShell", status: "completed", summary: "Check the tree" },
    { seq: 7, type: "tool_call", name: "exec", summary: "const r = await tools.run();" },
    { seq: 8, type: "tool_call_update", status: "completed", summary: "undefined" },
  ]);
  assert.equal(String(digest.events.find(entry => entry.seq === 7)!.summary).length, 160);
  // Any seq of an interleaved call expands that call, not its neighbours.
  for (const seq of [1, 5, 6]) {
    const { event: record } = await get(tools, { seq }) as unknown as { event: Record<string, unknown> };
    assert.equal(record.name, "PowerShell");
    assert.match(String(record.input), /git status/);
    assert.equal(record.output, long);
  }
  assert.equal(String(((await get(tools, { seq: 6, maxFieldChars: 200 })) as unknown as { event: { output: string } }).event.output).length, 200);
  assert.equal(((await get(tools, { seq: 3 })) as unknown as { event: { text: string } }).event.text, "between");
  await assert.rejects(get(tools, { seq: 99 }), /No event with seq 99/);
});

test("get_session digest keeps backward and forward cursors continuous across mixed records", async () => {
  const tools = makeEvents([
    event(1, { type: "message", role: "user", text: "first" }),
    event(2, { type: "message", role: "assistant", text: "ok" }),
    event(3, { type: "status_changed", status: "running" }),
    event(4, { type: "status_changed", status: "running" }),
    event(5, { type: "message", role: "assistant", text: "last" }),
  ]);
  const newer = await get(tools, { before: 6, limit: 3 });
  assert.deepEqual(newer.events.map(entry => entry.text ?? entry.status), ["ok", "running", "last"]);
  assert.deepEqual(newer.events.map(entry => entry.seq), [2, 3, 5]);
  assert.equal(newer.hasOlder, true);
  const olderBefore = newer.olderBefore as number;
  assert.equal(olderBefore, 2);
  const older = await get(tools, { before: olderBefore, limit: 3 });
  assert.deepEqual(older.events.map(entry => entry.text ?? entry.status), ["first"]);
  assert.equal(older.hasOlder, false);
  const forward = await get(tools, { since: older.nextCursor as number, limit: 10 });
  assert.deepEqual(forward.events.map(entry => entry.text ?? entry.status), ["ok", "running", "last"]);
  assert.deepEqual(forward.events.map(entry => entry.seq), [2, 3, 5]);
});

test("get_session view raw preserves message deltas, tool updates, and duplicate status events", async () => {
  const tools = makeEvents([
    event(1, { type: "message_delta", itemId: "reply-5", text: "x" }),
    event(2, { type: "message", role: "assistant", itemId: "reply-5", text: "x" }),
    event(3, { type: "tool_call", callId: "call-2", name: "shell", input: { command: "true" } }),
    event(4, { type: "tool_call_update", callId: "call-2", status: "completed", output: "", exitCode: 0 }),
    event(5, { type: "status_changed", status: "idle" }),
    event(6, { type: "status_changed", status: "idle" }),
  ]);
  const result = await get(tools, { view: "raw" });
  assert.deepEqual(result.events.map(entry => entry.type), [
    "message_delta", "message", "tool_call", "tool_call_update", "status_changed", "status_changed",
  ]);
  assert.equal(result.events[0]!.text, "x");
  assert.equal(result.events[0]!.itemId, "reply-5");
  assert.equal(result.events[2]!.callId, "call-2");
  assert.equal(result.events[3]!.ts, ts(4));
  assert.equal(result.events[3]!.output, "");
});

test("get_session digest does not split a delta group across backward pages", async () => {
  const tools = makeEvents([
    ...Array.from({ length: 40 }, (_, index) => event(index + 1, { type: "message_delta", itemId: "reply-long", text: "x" })),
    event(41, { type: "message", role: "assistant", itemId: "reply-long", text: "x".repeat(40) }),
  ]);
  const tail = await get(tools, { limit: 1 });
  assert.equal(tail.events[0]!.seq, 41);
  assert.equal(tail.events[0]!.firstSeq, 1);
  const older = await get(tools, { before: tail.olderBefore, limit: 1 });
  assert.equal(older.events.length, 0);
});

test("get_session digest carries status de-duplication across forward pages", async () => {
  const tools = makeEvents([
    event(1, { type: "status_changed", status: "running" }),
    event(2, { type: "status_changed", status: "running" }),
    event(3, { type: "message", role: "assistant", text: "done" }),
  ]);
  const first = await get(tools, { since: 0, limit: 1 });
  assert.deepEqual(first.events.map(entry => entry.seq), [1]);
  const second = await get(tools, { since: first.nextCursor, limit: 1 });
  assert.deepEqual(second.events.map(entry => entry.seq), [3]);
});

test("get_session digest advances through a long delta stream to its final message", async () => {
  const tools = makeEvents([
    ...Array.from({ length: 400 }, (_, index) => event(index + 1, { type: "message_delta", itemId: "reply-stream", text: "x" })),
    event(401, { type: "message", role: "assistant", itemId: "reply-stream", text: "x".repeat(400) }),
  ]);
  const result = await get(tools, { since: 0, limit: 1 });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]!.seq, 401);
  assert.equal(result.events[0]!.firstSeq, 1);
  assert.equal(result.events[0]!.text, "x".repeat(400));
});
