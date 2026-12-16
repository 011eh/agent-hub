import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HubEvent } from "../src/model/index.ts";
import { CursorIndex } from "../src/sources/codex/cursors.ts";
import { mapItem, mapRecord, object, type MappedEvent } from "../src/sources/codex/mapping.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";

// Derived from a native ~/.codex/sessions rollout. Identities and text sanitized.
const records = JSON.parse(await readFile(new URL("./fixtures/codex/compaction.json", import.meta.url), "utf8")) as Record<string, unknown>[];
const boundary = records[0]!;
const completed = records[2]!;
const call = (event: HubEvent): event is Extract<HubEvent, { type: "tool_call" }> => event.type === "tool_call" && event.name === "context_compaction";
const result = (event: HubEvent): event is Extract<HubEvent, { type: "tool_call_update" }> => event.type === "tool_call_update";

function append(index: CursorIndex, mapped: MappedEvent[], key: string, at = "2026-11-22T02:43:38.434Z"): HubEvent[] {
  return mapped.flatMap((value, slot) => index.append("compaction-session", "test:codex:compaction-session", at, value, `${key}:${slot}`) ?? []);
}
function events(index: CursorIndex): HubEvent[] { return index.rows("compaction-session", 0, 500).map(row => JSON.parse(row.body) as HubEvent); }

test("Codex compaction maps public facts and never copies replacement history or the zero reset", () => {
  const mapped = mapRecord(boundary);
  assert.equal(mapped.length, 2);
  assert.equal(mapped[0]!.body.type, "tool_call");
  const body = mapped[0]!.body;
  assert.ok(body.type === "tool_call");
  assert.equal(body.name, "context_compaction");
  assert.equal(body.compaction?.beforeTokens, 246914);
  assert.equal(body.compaction?.afterTokens, undefined);
  assert.match(body.compaction?.summary ?? "", /Verify the remaining checks/);
  assert.equal(JSON.stringify(mapped).includes("PRIVATE_REPLACEMENT_HISTORY"), false);
  assert.equal(JSON.stringify(mapped).includes("replacement_history"), false);
  assert.deepEqual(mapRecord(records[1]), []);
  const item = mapRecord(completed)[1]!.body;
  assert.ok(item.type === "tool_call_update");
  assert.equal(item.status, "completed");
  assert.equal(item.compaction?.durationMs, 20021);
  const bounded = mapRecord({ ...boundary, payload: { ...object(boundary.payload), message: "x".repeat(30000) } });
  assert.ok(JSON.stringify(bounded).length < 35000);
});

for (const order of ["boundary-first", "item-first"] as const) test(`Codex compaction links dual history records and live events (${order})`, () => {
  const index = new CursorIndex(":memory:");
  try {
    const started = mapItem({ type: "contextCompaction", id: "compaction-item-1", startedAtMs: 1795315398413 }, false);
    append(index, started, "live-start");
    const before = events(index).at(-1)!.seq;
    const batches = order === "boundary-first" ? [boundary, completed] : [completed, boundary];
    const emitted = batches.flatMap((record, i) => append(index, mapRecord(record), `record-${i}`));
    assert.ok(emitted.every(event => event.seq > before));
    const stored = events(index);
    assert.equal(stored.filter(call).length, 1);
    assert.equal(new Set(stored.filter(result).map(event => event.callId)).size, 1);
    assert.equal(stored.filter(result).at(-1)?.status, "completed");
    const facts = Object.assign({}, ...stored.filter(result).map(event => event.compaction));
    assert.equal(facts.beforeTokens, 246914);
    assert.equal(facts.durationMs, 20021);
    assert.match(facts.summary ?? "", /Verify/);
    const cursor = stored.at(-1)!.seq;
    assert.deepEqual(append(index, mapRecord(boundary), "record-replay"), []);
    assert.deepEqual(append(index, mapRecord(completed), "item-replay"), []);
    assert.equal(events(index).at(-1)!.seq, cursor);
  } finally { index.close(); }
});

test("Codex compaction deduplicates completed-only replay in either order and preserves separate compactions in one turn", () => {
  for (const reverse of [false, true]) {
    const index = new CursorIndex(":memory:");
    try {
      for (let n = 0; n < 2; n++) {
        const at = "2026-11-22T02:43:38.413Z";
        const nextBoundary = { ...boundary, timestamp: at, payload: { ...object(boundary.payload), window_id: `window-${n}` } };
        const nextItem = { ...completed, payload: { ...object(completed.payload), item: { type: "ContextCompaction", id: `item-${n}` } } };
        for (const [i, record] of (reverse ? [nextItem, nextBoundary] : [nextBoundary, nextItem]).entries()) append(index, mapRecord(record), `${n}:${i}`);
      }
      assert.equal(events(index).filter(call).length, 2);
      assert.equal(new Set(events(index).filter(result).map(event => event.callId)).size, 2);
    } finally { index.close(); }
  }
});

test("Codex compaction correlates delayed live delivery with the boundary inside its running interval", () => {
  const index = new CursorIndex(":memory:");
  try {
    append(index, mapItem({ type: "contextCompaction", id: "compaction-item-1", startedAtMs: 1795315398413 }, false), "start");
    const live = mapItem({ type: "contextCompaction", id: "compaction-item-1", startedAtMs: 1795315398413, completedAtMs: 1795315448434 }, true);
    append(index, live, "delayed-completion");
    append(index, mapRecord(boundary), "boundary");
    append(index, mapRecord(completed), "native-item");
    assert.equal(events(index).filter(call).length, 1);
    assert.equal(new Set(events(index).filter(result).map(event => event.callId)).size, 1);
    assert.equal(events(index).filter(result).at(-1)?.compaction?.durationMs, 20021);
  } finally { index.close(); }
});

test("Codex delayed starts link the earliest matching boundary in a turn", () => {
  const index = new CursorIndex(":memory:");
  const base = Date.parse("2026-11-22T02:43:00Z");
  try {
    for (const [id, seconds] of [["first", 20], ["second", 80]] as const) {
      append(index, mapRecord({ ...boundary, timestamp: new Date(base + seconds * 1000).toISOString(),
        payload: { ...object(boundary.payload), window_id: id } }), `boundary-${id}`);
    }
    for (const [id, start, end] of [["first", 0, 20], ["second", 60, 80]] as const) {
      append(index, mapItem({ type: "contextCompaction", id, startedAtMs: base + start * 1000 }, false), `start-${id}`);
      append(index, mapItem({ type: "contextCompaction", id, startedAtMs: base + start * 1000, completedAtMs: base + end * 1000 }, true), `end-${id}`);
    }
    assert.equal(events(index).filter(call).length, 2);
    const stored = events(index).filter(result);
    assert.equal(new Set(stored.map(event => event.callId)).size, 2);
    assert.equal(stored.filter(event => event.callId === "compaction:first").at(-1)?.compaction?.durationMs, 20000);
  } finally { index.close(); }
});

test("Codex native timing converges already-published provisional identities with a new SSE cursor", () => {
  const index = new CursorIndex(":memory:");
  try {
    const nativeEnd = 1795315418434;
    append(index, mapItem({ type: "contextCompaction", id: "compaction-item-1", startedAtMs: nativeEnd + 5000 }, false), "late-start");
    append(index, mapRecord(boundary), "boundary");
    assert.equal(new Set(events(index).filter(call).map(event => event.callId)).size, 2);
    const previousCursor = events(index).at(-1)!.seq;
    const merged = append(index, mapRecord(completed), "native-completion");
    assert.ok(merged.every(event => event.seq > previousCursor));
    assert.ok(merged.some(event => result(event) && event.compaction?.mergedCallIds?.includes("compaction:window-1")));
    assert.equal(new Set(events(index).filter(call).map(event => event.callId)).size, 1);
    assert.equal(new Set(events(index).filter(result).map(event => event.callId)).size, 1);
    assert.deepEqual(append(index, mapRecord(boundary), "boundary"), []);
    assert.deepEqual(append(index, mapRecord(completed), "native-completion"), []);
  } finally { index.close(); }
});

test("Codex compaction identities survive restart and upgrade checkpoints replay without renumbering", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-compaction-history-"));
  const sessions = join(root, "sessions"), statePath = join(root, "cursor.sqlite");
  await mkdir(sessions);
  const path = join(sessions, "rollout-compaction.jsonl");
  const metadata = { timestamp: "2026-11-22T02:40:00.000Z", type: "session_meta", payload: { id: "compaction-session" } };
  const message = { timestamp: "2026-11-22T02:40:01.000Z", type: "response_item", payload: { type: "message", id: "user-1", role: "user", content: [{ type: "input_text", text: "Verify the fixture" }] } };
  await writeFile(path, [metadata, message, ...records].map(record => JSON.stringify(record) + "\n").join(""));
  let source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 60000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const original = await source.readEvents("compaction-session", 0, 500);
  await source.stop();
  const db = new DatabaseSync(statePath);
  // Simulate the previously shipped cursor database, whose checkpoint passed the
  // boundary without storing it. The unrelated user event keeps its sequence.
  db.exec("DELETE FROM events WHERE seq>1; DELETE FROM aliases WHERE seq>1; DROP TABLE compactions; DROP TABLE migrations;");
  db.close();
  source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 60000 });
  await source.start(() => {});
  const upgraded = await source.readEvents("compaction-session", 0, 500);
  assert.deepEqual(upgraded.items[0], original.items[0]);
  assert.equal(upgraded.items.filter(call).length, 1);
  const facts = Object.assign({}, ...upgraded.items.filter(result).map(event => event.compaction));
  assert.equal(facts.durationMs, 20021);
  assert.equal(facts.beforeTokens, 246914);
  await source.stop();
  source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 60000 });
  await source.start(() => {});
  assert.deepEqual(await source.readEvents("compaction-session", 0, 500), upgraded);
  await appendFile(path, JSON.stringify(completed) + "\n");
  assert.deepEqual((await source.readEvents("compaction-session", upgraded.nextCursor, 500)).items, []);
});

for (const ending of ["failed", "interrupted", "closed"] as const) test(`Codex native compaction streams progress and settles ${ending} once`, async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-compaction-live-"));
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "compaction-session", status: { type: "active", activeFlags: [] } }], nextCursor: null } });
    else if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: "compaction-session", status: { type: "active", activeFlags: [] } } } });
    else if (message.id !== undefined) peer.send({ id: message.id, result: {} });
  });
  await server.start();
  const emitted: HubEvent[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, statePath: ":memory:", appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 60000 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => emitted.push(event));
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "compaction-session")?.capabilities.liveDelta);
  const peer = server.peers[0]!;
  peer.send({ method: "item/started", params: { threadId: "compaction-session", turnId: "turn-1", item: { type: "contextCompaction", id: "successful-compact" } } });
  peer.send({ method: "item/completed", params: { threadId: "compaction-session", turnId: "turn-1", item: { type: "contextCompaction", id: "successful-compact" } } });
  await waitFor(() => emitted.find(event => result(event) && event.callId === "compaction:successful-compact" && event.status === "completed"));
  peer.send({ method: "item/started", params: { threadId: "compaction-session", turnId: "turn-1", item: { type: "contextCompaction", id: "failed-compact" } } });
  await waitFor(() => emitted.find(event => call(event) && event.callId === "compaction:failed-compact"));
  assert.equal(emitted.find(call)?.compaction?.durationMs, undefined);
  if (ending === "failed") {
    peer.send({ method: "error", params: { threadId: "compaction-session", turnId: "turn-1", willRetry: false, error: { message: "Compaction upstream request failed" } } });
    peer.send({ method: "turn/completed", params: { threadId: "compaction-session", turn: { id: "turn-1", status: "failed", items: [{ type: "contextCompaction", id: "successful-compact" }] } } });
  } else if (ending === "interrupted") {
    peer.send({ method: "turn/completed", params: { threadId: "compaction-session", turn: { id: "turn-1", status: "interrupted", items: [{ type: "contextCompaction", id: "failed-compact" }] } } });
  } else peer.send({ method: "thread/closed", params: { threadId: "compaction-session" } });
  const status = ending === "failed" ? "failed" : "killed";
  await waitFor(() => emitted.find(event => result(event) && event.status === status));
  const failed = emitted.filter(result).filter(event => event.status === status);
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.output, ending === "failed" ? "Compaction upstream request failed" : ending === "closed" ? "Codex thread closed during context compaction" : "");
  assert.ok(failed[0]!.compaction!.durationMs! >= 0);
  assert.equal(emitted.filter(call).length, 2);
  assert.equal(emitted.filter(result).filter(event => event.callId === "compaction:successful-compact").at(-1)?.status, "completed");
});
