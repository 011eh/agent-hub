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
  const result = await get(tools);
  const call = result.events.find(entry => entry.type === "tool_call")!;
  assert.equal(call.callId, "call-1");
  assert.equal(call.name, "shell");
  assert.equal(call.status, "completed");
  assert.equal(call.output, "hi");
  assert.equal(call.exitCode, 0);
  assert.equal(result.events.filter(entry => entry.type === "tool_call_update").length, 0);
  assert.deepEqual(result.events.filter(entry => entry.type === "status_changed").map(entry => entry.status), ["idle", "error"]);
  assert.equal(result.events.find(entry => entry.status === "error")!.error, "failed");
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
