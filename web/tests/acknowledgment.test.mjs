import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexSource } from "../../src/sources/codex/index.ts";
import { CursorIndex } from "../../src/sources/codex/cursors.ts";
import { acknowledgmentStore } from "../src/acknowledgmentStore.ts";

const early = "2026-12-01T00:00:00.000Z", late = "2026-12-02T00:00:00.000Z";

test("legacy rollout acknowledgment survives observer timestamp migration and keeps a new failure visible", async t => {
  const root = await mkdtemp(join(tmpdir(), "ack-upgrade-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const file = join(sessionsDir, "rollout-upgrade.jsonl"), statePath = join(root, "state.sqlite");
  const at = offset => new Date(Date.now() - 60000 + offset * 1000).toISOString();
  const promptAt = at(0), rolloutAt = at(1), observerAt = at(2), nextAt = at(4);
  const record = (timestamp, payload) => JSON.stringify({ type: "event_msg", timestamp, payload }) + "\n";
  await writeFile(file, JSON.stringify({ type: "session_meta", timestamp: promptAt, payload: { id: "upgrade", cwd: root } }) + "\n" +
    record(promptAt, { type: "task_started", turn_id: "old-turn" }) +
    record(rolloutAt, { type: "task_complete", turn_id: "old-turn", error: { message: "Same failure" } }));
  const index = new CursorIndex(statePath);
  index.append("upgrade", "test:codex:upgrade", observerAt, { body: { type: "status_changed", status: "error", marker: "error", error: "Same failure", turnId: "old-turn" }, aliases: [] }, "legacy-observer-error");
  index.close();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map([["hub.dismissedErrors", JSON.stringify({ "test:codex:upgrade": rolloutAt })]]);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    get length() { return values.size; }, key: i => [...values.keys()][i] ?? null,
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key),
  } });
  const source = new CodexSource("test", { sessionsDir, statePath, configPath: join(root, "config.toml"), appServerUrls: [], pollMs: 60000 });
  t.after(async () => {
    await source.stop(); await rm(root, { recursive: true, force: true });
    if (original) Object.defineProperty(globalThis, "localStorage", original); else delete globalThis.localStorage;
  });
  const ack = await import("../src/errorAcknowledgment.ts?legacy-upgrade");
  await source.start(() => {});
  const session = async () => (await source.listSessions()).find(meta => meta.nativeId === "upgrade");
  const migrated = await session();
  assert.equal(migrated.lastError.at, observerAt);
  assert.equal(ack.errorTimestamp(migrated), rolloutAt);
  assert.equal(ack.effectiveStatus(migrated), "idle");
  ack.inheritErrorAcknowledgment(migrated);
  assert.equal(ack.effectiveStatus(migrated), "idle");
  assert.equal(ack.isErrorDismissed(migrated.sessionId, observerAt), true);
  await appendFile(file, record(nextAt, { type: "task_started", turn_id: "new-turn" }) +
    record(nextAt, { type: "task_complete", turn_id: "new-turn", error: { message: "Same failure" } }));
  await source.readEvents("upgrade");
  const next = await session();
  ack.inheritErrorAcknowledgment(next);
  assert.equal(next.lastError.message, migrated.lastError.message);
  assert.equal(ack.effectiveStatus(next), "error");
});

for (const name of ["dismissedErrors", "seenCompletions"]) test(`${name} survives stale tabs, reload, migration and more than 10000 sessions`, t => {
  const values = new Map([[`hub.${name}`, JSON.stringify({ legacy: early })]]);
  const storage = {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); },
    removeItem(key) { values.delete(key); },
  };
  const originals = new Map(["localStorage", "window"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  const handlers = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: { addEventListener(type, handler) { if (type === "storage") handlers.push(handler); } } });
  const first = acknowledgmentStore(name), stale = acknowledgmentStore(name);
  first.mark([{ sessionId: "one", ts: late }]);
  stale.mark([{ sessionId: "two", ts: early }, { sessionId: "one", ts: early }]);
  first.mark(Array.from({ length: 10002 }, (_, i) => ({ sessionId: `session-${i}`, ts: early })));
  // Simulate an older tab overwriting the former whole-map preference.
  values.set(`hub.${name}`, JSON.stringify({ other: late }));
  const reloaded = acknowledgmentStore(name);
  assert.equal(reloaded.snapshot().one, late);
  assert.equal(reloaded.snapshot().two, early);
  assert.equal(reloaded.snapshot().legacy, early);
  assert.equal(reloaded.snapshot()["session-0"], early);
  assert.equal(reloaded.snapshot()["session-10001"], early);
  const record = [...values].find(([key]) => key.includes(encodeURIComponent("one")) && key.endsWith(String(Date.parse(late))));
  for (const handler of handlers) handler({ key: record[0], newValue: record[1] });
  assert.equal(stale.snapshot().one, late);
  // A newer acknowledgment replaces the previous storage entry, so storage does not grow with every turn.
  stale.mark([{ sessionId: "one", ts: "2026-12-03T00:00:00.000Z" }]);
  acknowledgmentStore(name);
  assert.equal([...values.keys()].filter(key => key.startsWith(`hub.${name}.one.`)).length, 1);
});

test("error callers retain another tab's dismissal after reload and distinguish the next failure", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    get length() { return values.size; }, key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.get(key) ?? null; }, setItem(key, value) { values.set(key, value); },
  } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "localStorage", original); else delete globalThis.localStorage; });
  const first = await import("../src/errorAcknowledgment.ts?first-tab");
  const stale = await import("../src/errorAcknowledgment.ts?stale-tab");
  first.dismissErrors([{ sessionId: "one", ts: early }]);
  stale.dismissErrors([{ sessionId: "two", ts: early }]);
  const reloaded = await import("../src/errorAcknowledgment.ts?reloaded-tab");
  const failed = { sessionId: "one", status: "error", startedAt: early, updatedAt: late, lastError: { at: early, message: "Synthetic failure" } };
  const partial = { ...failed, lastError: undefined, startedAt: late, lastPromptAt: late, lastTurnMarker: "completed", lastTurnMarkerAt: late };
  assert.equal(reloaded.errorTimestamp(partial), undefined);
  assert.equal(reloaded.effectiveStatus(partial), "idle");
  assert.equal(reloaded.effectiveStatus({ ...partial, lastTurnMarker: "error" }), "error");
  assert.equal(reloaded.effectiveStatus(failed, {}, false), "idle");
  assert.equal(reloaded.effectiveStatus({ ...failed, staleReason: "cached" }, {}), "idle");
  assert.equal(reloaded.effectiveStatus(failed), "idle");
  assert.equal(reloaded.effectiveStatus({ ...failed, lastError: undefined }), "idle");
  assert.equal(reloaded.effectiveStatus({ ...failed, lastError: { at: early, message: "More detail for the same failure" } }), "idle");
  assert.equal(reloaded.effectiveStatus({ ...failed, lastError: { at: late, message: "Synthetic failure" } }), "error");
  const originalTurn = { ...failed, lastTurnStartedAt: early };
  const refined = { ...originalTurn, lastError: { at: late, message: "Synthetic failure" } };
  reloaded.inheritErrorAcknowledgment(refined, originalTurn);
  assert.equal(reloaded.effectiveStatus(refined), "idle");
  const next = { ...refined, lastTurnStartedAt: late, lastError: { ...refined.lastError, at: "2026-12-02T00:00:01Z" } };
  reloaded.inheritErrorAcknowledgment(next, refined);
  assert.equal(reloaded.effectiveStatus(next), "error");
});
