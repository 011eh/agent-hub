import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubStore } from "../src/core/store.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import { SourceRuntime } from "../src/core/runtime.ts";
import { meta, message } from "./helpers.ts";
import type { AgentSource } from "../src/model/index.ts";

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
