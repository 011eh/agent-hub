import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubStore } from "../src/core/store.ts";
import { JobRunner } from "../src/core/jobs.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import { SourceRuntime } from "../src/core/runtime.ts";
import { meta, message } from "./helpers.ts";
import type { AgentSource, Job } from "../src/model/index.ts";

test("only a successful parent cancel_job event suppresses a cancelled child report", () => {
  const store = new HubStore(":memory:");
  const parentSessionId = meta("local", "parent").sessionId;
  store.upsertSession(meta("local", "parent"));
  let seq = 0;
  const save = (id: string, endedAt: string) => store.saveJob({ id, kind: "claude", state: "cancelled", prompt: "child", attempts: 1,
    createdAt: endedAt, endedAt, parentSessionId });
  const event = (id: string, callId: string, ts: string, type: "tool_call" | "tool_call_update", status?: "completed" | "failed") =>
    store.append({ sessionId: parentSessionId, seq: ++seq, ts, type,
      ...(type === "tool_call" ? { callId, name: "mcp__agenthub__cancel_job", server: "agenthub", input: { id } } : { callId, status }) } as never);
  try {
    const end = new Date().toISOString();
    save("ok", end); save("denied", end);
    event("ok", "call-ok", end, "tool_call");
    event("ok", "call-ok", new Date(Date.now() + 1).toISOString(), "tool_call_update", "completed");
    event("denied", "call-denied", end, "tool_call");
    event("denied", "call-denied", new Date(Date.now() + 1).toISOString(), "tool_call_update", "failed");
    assert.equal(store.parentCancelledJob("ok", parentSessionId, end), true);
    assert.equal(store.parentCancelledJob("denied", parentSessionId, end), false);
    assert.equal(store.parentCancelledJob("ok", "other-parent", end), false);
  } finally { store.close(); }
});

test("store pages ring and sqlite with exclusive cursors and monotonic sequences", async () => {
  const session = meta("local", "native:with:colons");
  const store = new HubStore(":memory:", [], 2);
  try {
    store.upsertSession(session);
    for (let seq = 1; seq <= 6; seq++) store.append(message(session.sessionId, 1));
    const first = await store.readEvents(session.sessionId, 0, 2);
    assert.deepEqual(first.items.map(event => event.seq), [1, 2]);
    assert.equal(first.hasMore, true);
    const second = await store.readEvents(session.sessionId, first.nextCursor, 2);
    assert.deepEqual(second.items.map(event => event.seq), [3, 4]);
    const last = await store.readEvents(session.sessionId, second.nextCursor, 2);
    assert.deepEqual(last.items.map(event => event.seq), [5, 6]);
    assert.equal(last.hasMore, false);
    assert.equal((await store.readEvents(session.sessionId, 6)).nextCursor, 6);
    await assert.rejects(store.readEvents(session.sessionId, -1), /since/);
    await assert.rejects(store.readEvents(session.sessionId, 0, 0), /limit/);
  } finally { store.close(); }
});

test("job lookups by parent, session and report use expression indexes", () => {
  const store = new HubStore(":memory:");
  try {
    for (const [field, index] of [["parentSessionId", "job_parent_session"], ["sessionId", "job_session"], ["reportForJobId", "job_report_for"]] as const) {
      const plan = store["db"].prepare(`EXPLAIN QUERY PLAN SELECT rowid, body FROM jobs WHERE json_extract(body, '$.${field}')=? ORDER BY rowid DESC`).all("session");
      assert.match(plan.map(row => String(row.detail)).join(" "), new RegExp(index));
    }
    for (let i = 0; i < 100; i++) store.saveJob({ id: `child-${i}`, kind: "codex", state: "completed", prompt: "", parentSessionId: i % 10 ? "other" : "parent", sessionId: `session-${i % 7}` } as Job);
    assert.equal(store.listChildJobs("parent").length, 10);
    assert.equal(store.listSessionJobs("session-1").length, 15);
    store.saveJob({ id: "report", kind: "codex", state: "queued", prompt: "", reportForJobId: "child-0" } as Job);
    assert.equal(store.jobReportFor("child-0")?.id, "report");
  } finally { store.close(); }
});

test("retains the latest turn marker through metadata refresh and restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "hub-turn-marker-"));
  const database = join(root, "events.sqlite");
  const session = meta();
  let store = new HubStore(database);
  try {
    store.upsertSession(session);
    store.append({ sessionId: session.sessionId, seq: 1, ts: "2026-01-01T00:00:00.000Z", type: "status_changed", status: "idle", marker: "completed" });
    assert.equal(store.sessions.get(session.sessionId)?.lastTurnMarker, "completed");

    store.upsertSession({ ...session, status: "idle", updatedAt: "2026-01-01T00:00:01.000Z" });
    assert.equal(store.sessions.get(session.sessionId)?.lastTurnMarker, "completed");
    store.close();
    store = new HubStore(database);
    assert.equal(store.sessions.get(session.sessionId)?.lastTurnMarker, "completed");

    store.append({ sessionId: session.sessionId, seq: 2, ts: "2026-01-01T00:00:02.000Z", type: "status_changed", status: "running" });
    assert.equal(store.sessions.get(session.sessionId)?.lastTurnMarker, undefined);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("restores durable source turn markers from hub metadata after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "hub-durable-turn-marker-"));
  const database = join(root, "events.sqlite");
  const session = { ...meta(), sessionId: "local:codex:scripted", kind: "codex", capabilities: { liveDelta: true, status: true, control: true } };
  let available: typeof session[] = [session];
  const source: AgentSource = {
    kind: session.kind,
    capabilities: session.capabilities,
    durableHistory: true,
    async start() {},
    async stop() {},
    async listSessions() { return available; },
    async readEvents(_id, since = 0) { return { items: [], nextCursor: since, hasMore: false }; },
  };
  let store = new HubStore(database, [source]);
  let runtime: SourceRuntime | undefined;
  try {
    store.upsertSession(session);
    store.append({ sessionId: session.sessionId, seq: 1, ts: "2026-01-01T00:00:00.000Z", type: "status_changed", status: "idle", marker: "completed" });
    store.close();

    store = new HubStore(database, [source]);
    const cached = store.sessions.get(session.sessionId)!;
    assert.equal(cached.stale, true);
    assert.equal(cached.capabilities.control, false);
    assert.equal(cached.staleReason, "cached");
    const jobs = new JobRunner(store, { machine: "local", fake: false });
    await assert.rejects(jobs.dispatchChecked({ sessionId: session.sessionId, prompt: "must wait for confirmation" }), /has not confirmed/);
    runtime = new SourceRuntime([source], store);
    await runtime.start();
    assert.equal(store.sessions.get(session.sessionId)?.staleReason, undefined);
    assert.ok(!store.sessions.get(session.sessionId)?.stale);
    assert.equal(store.sessions.get(session.sessionId)?.capabilities.control, true);
    assert.equal(store.sessions.get(session.sessionId)?.lastTurnMarker, "completed");

    store.append({ sessionId: session.sessionId, seq: 2, ts: "2026-01-01T00:00:02.000Z", type: "status_changed", status: "running" });
    assert.equal(store.sessions.get(session.sessionId)?.lastTurnMarker, undefined);
    assert.equal(store.sessions.get(session.sessionId)?.lastTurnMarkerAt, undefined);
    await runtime.stop();
    runtime = undefined;
    store.close();

    available = [];
    store = new HubStore(database, [source]);
    const removed: string[] = [];
    store.subscribeSessionRemovals(id => removed.push(id));
    runtime = new SourceRuntime([source], store);
    await runtime.start();
    assert.equal(store.sessions.has(session.sessionId), false);
    assert.deepEqual(removed, [session.sessionId]);
    await runtime.stop();
    runtime = undefined;
    store.close();
    store = new HubStore(database, [source]);
    assert.equal(store.sessions.size, 0);
  } finally {
    await runtime?.stop();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("compacts durable deltas, keeps live deltas, persists metadata and resumes after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "hub-store-"));
  const database = join(root, "events.sqlite");
  const session = meta();
  let store = new HubStore(database, [], 3);
  try {
    store.upsertSession(session);
    const live: string[] = [];
    store.subscribe(event => live.push(event.type));
    for (let seq = 1; seq <= 25; seq++) store.append({ sessionId: session.sessionId, seq, ts: new Date().toISOString(), type: "message_delta", itemId: "answer", text: "x" });
    assert.equal(live.length, 25);
    assert.equal((await store.readEvents(session.sessionId, 23)).items[0]?.type, "message_delta");
    const history = await store.readEvents(session.sessionId, 0);
    assert.equal(history.items.length, 1);
    const snapshot = history.items[0]!;
    assert.equal(snapshot.type, "message");
    if (snapshot.type === "message") assert.equal(snapshot.text, "x".repeat(25));
    store.close();
    store = new HubStore(database);
    assert.equal(store.sessions.get(session.sessionId)?.nativeId, "scripted");
    assert.equal((await store.readEvents(session.sessionId)).nextCursor, 25);
    const final = { ...message(session.sessionId, 1, "complete"), itemId: "answer" };
    assert.equal(store.append(final).seq, 26);
    store.append({ sessionId: session.sessionId, seq: 27, ts: new Date().toISOString(), type: "status_changed", status: "idle" });
    store.close();
    store = new HubStore(database);
    assert.equal(store.sessions.get(session.sessionId)?.status, "idle");
    assert.deepEqual((await store.readEvents(session.sessionId)).items.map(event => event.seq), [26, 27]);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("empty cache delegates history to the adapter using the intact native ID", async () => {
  const source = new FakeSource("local");
  source.meta.nativeId = "opaque:identifier";
  source.meta.sessionId = "local:fake:opaque:identifier";
  source.events.push(message(source.meta.sessionId, 8));
  const store = new HubStore(":memory:", [source]);
  try { store.upsertSession(source.meta); const page = await store.readEvents(source.meta.sessionId); assert.equal(page.items[0]?.seq, 8); }
  finally { store.close(); }
});

test("durable adapter sequences stay identical in live delivery and history across core restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "hub-source-seq-"));
  const database = join(root, "hub.sqlite");
  const session = meta();
  const history = [message(session.sessionId, 8), message(session.sessionId, 9)];
  const source: AgentSource = {
    kind: "fake", capabilities: session.capabilities, durableHistory: true,
    async start() {}, async stop() {}, async listSessions() { return [session]; },
    async readEvents(_id, since = 0) {
      const items = history.filter(event => event.seq > since);
      return { items, nextCursor: items.at(-1)?.seq ?? since, hasMore: false };
    },
  };
  let store = new HubStore(database, [source]);
  try {
    store.upsertSession(session);
    assert.equal(store.append(history[1]!).seq, 9);
    assert.deepEqual((await store.readEvents(session.sessionId)).items, history);
    store.close();
    store = new HubStore(database, [source]);
    store.upsertSession(session);
    assert.equal(store.append(history[1]!).seq, 9);
    assert.deepEqual((await store.readEvents(session.sessionId)).items, history);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("runtime publishes discoveries and per-source health before the initial scan finishes", async () => {
  const session = meta();
  let finishScan!: () => void;
  const gate = new Promise<void>(resolve => { finishScan = resolve; });
  const source: AgentSource = {
    kind: "fake", capabilities: session.capabilities,
    async start(_emit, upsert) { upsert?.(session); await gate; },
    async stop() {}, async listSessions() { return [session]; },
    async readEvents() { return { items: [], nextCursor: 0, hasMore: false }; },
  };
  const broken: AgentSource = { ...source, kind: "broken", async start() { throw new Error("scan failed"); } };
  const errors: unknown[] = [];
  const store = new HubStore(":memory:", [source, broken]);
  const runtime = new SourceRuntime([source, broken], store, error => errors.push(error));
  const discovered: string[] = [];
  store.subscribeSessions(value => discovered.push(value.sessionId));
  const starting = runtime.start();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(discovered, [session.sessionId]);
    assert.deepEqual(runtime.health(), [
      { kind: "fake", state: "starting", sessions: 1 },
      { kind: "broken", state: "error", sessions: 0, error: "scan failed" },
    ]);
    finishScan();
    await starting;
    assert.equal(runtime.health()[0]!.state, "ready");
    assert.equal(errors.length, 1);
  } finally { finishScan(); await runtime.stop(); store.close(); }
});

test("FakeSource runs the scripted session through SourceRuntime", { timeout: 5000 }, async () => {
  const source = new FakeSource("local", 2);
  const store = new HubStore(":memory:", [source]);
  const runtime = new SourceRuntime([source], store);
  const completed = new Promise<void>(resolve => store.subscribe(event => { if (event.type === "status_changed" && event.status === "idle") resolve(); }));
  try { await runtime.start(); await completed; assert.equal(store.sessions.get(source.meta.sessionId)?.status, "idle"); const page = await store.readEvents(source.meta.sessionId); assert.ok(page.items.some(event => event.type === "tool_call")); assert.ok(page.items.some(event => event.type === "message_delta")); }
  finally { await runtime.stop(); store.close(); }
});
