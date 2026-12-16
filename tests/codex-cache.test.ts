import "./codex-env.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import fs, { appendFile, mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodexSource } from "../src/sources/codex/index.ts";
import { CursorIndex } from "../src/sources/codex/cursors.ts";
import { ByteTail, summarize, SUMMARY_FORMAT_VERSION } from "../src/sources/codex/rollout.ts";
import type { HubEvent, SessionMeta } from "../src/model/index.ts";

const at = (second: number) => new Date(Date.UTC(2026, 10, 28, 0, 0, second)).toISOString();
const line = (second: number, type: string, payload: unknown) => JSON.stringify({ timestamp: at(second), type, payload }) + "\n";
const meta = (id = "main") => line(0, "session_meta", { id, cwd: "/work", model_provider: "test" });
const prompt = (text: string) => line(3, "response_item", { type: "message", id: "prompt", role: "user", content: [{ type: "input_text", text }] });

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-cache-"));
  const sessionsDir = join(root, "sessions");
  const path = join(sessionsDir, "rollout-cache.jsonl");
  const statePath = join(root, "state.sqlite");
  await mkdir(sessionsDir);
  const source = new CodexSource("test", { homeDir: root, sessionsDir, statePath, spoolPath: join(root, "codex-hooks.jsonl"), appServerUrls: [], pollMs: 60_000, terminalPlatform: "darwin" });
  t.after(async () => {
    await source.stop();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const emitted: HubEvent[] = [];
  async function start(): Promise<SessionMeta> {
    await source.start(event => emitted.push(event));
    const sessions = await source.listSessions();
    assert.equal(sessions.length, 1);
    return sessions[0]!;
  }
  function summary() {
    const index = new CursorIndex(statePath);
    try { return index.loadSummary(path)?.summary; } finally { index.close(); }
  }
  async function assertFresh() {
    // SQLite stores JSON, which omits undefined object properties.
    assert.deepEqual(summary(), JSON.parse(JSON.stringify(await summarize(path))));
  }
  return { source, path, statePath, start, emitted, summary, assertFresh };
}

test("Codex unchanged rollouts refresh shared session metadata once per discovery", async t => {
  const { source, path } = await workspace(t);
  const second = join(dirname(path), "rollout-second.jsonl");
  await writeFile(path, meta() + prompt("First rollout"));
  await writeFile(second, meta() + prompt("Second rollout"));
  await source.start(() => {});

  const internal = source as unknown as {
    refreshMeta(id: string, changed?: boolean): void;
    queueRefresh(): void;
    pending: Promise<unknown>;
  };
  const original = internal.refreshMeta.bind(source);
  const refreshed: string[] = [];
  internal.refreshMeta = (id, changed) => { refreshed.push(id); original(id, changed); };
  internal.queueRefresh();
  await internal.pending;

  assert.deepEqual(refreshed, ["main"]);
});

test("Codex warm discovery reuses summaries without opening rollouts or writing cache rows", async t => {
  const { source, path, statePath, start } = await workspace(t);
  await writeFile(path, meta() + prompt("Cached title"));
  const cold = await start();
  assert.equal(cold.title, "Cached title");
  await source.stop();
  const db = new DatabaseSync(statePath);
  try {
    db.exec(`CREATE TRIGGER reject_summary_update BEFORE UPDATE ON rollout_summaries
             BEGIN SELECT RAISE(ABORT, 'unexpected summary write'); END`);
  } finally { db.close(); }
  const open = fs.open;
  const mock = t.mock.method(fs, "open", (...args: Parameters<typeof fs.open>) => {
    assert.notEqual(args[0], path, "warm discovery opened the rollout");
    return open(...args);
  });
  syncBuiltinESMExports();
  try { assert.deepEqual(await start(), cold); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("indexed history pages stay responsive while Codex discovery work is queued", async t => {
  const { source, path, start } = await workspace(t);
  await writeFile(path, meta() + prompt("Cached title"));
  await start();
  assert.equal((await source.readEvents("main", 0, 100)).items.length, 1);

  const background = Promise.withResolvers<void>();
  Object.defineProperty(source, "pending", { configurable: true, writable: true, value: background.promise });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const page = await Promise.race([
      source.readEvents("main", 0, 100),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Indexed history waited behind the source queue")), 1000); }),
    ]);
    assert.equal(page.items.length, 1);
    const tail = await source.readBefore("main", Number.MAX_SAFE_INTEGER, 100);
    assert.equal(tail.items.length, 1);
  } finally {
    if (timer) clearTimeout(timer);
    background.resolve();
  }
});

test("Codex extends cached summaries across a partial record and preserves history and live offsets", async t => {
  const { source, path, start, emitted, summary, assertFresh } = await workspace(t);
  const initial = line(0, "session_meta", { id: "main", source: { subagent: { thread_spawn: { parent_thread_id: "parent", agent_role: "worker" } } } }) +
    line(1, "event_msg", { type: "task_started", turn_id: "turn" }) +
    line(2, "turn_context", { model: "old-model", effort: "high", turn_id: "turn" }) +
    line(2, "noise", { text: "x".repeat(350_000) });
  const firstPrompt = Buffer.from(prompt("First café prompt"));
  const split = firstPrompt.indexOf(Buffer.from("é")) + 1;
  await writeFile(path, Buffer.concat([Buffer.from(initial), firstPrompt.subarray(0, split)]));
  const frozen = new Date(Math.floor(Date.now() / 1000) * 1000);
  await utimes(path, frozen, frozen);
  assert.equal((await start()).title, undefined);
  assert.equal(summary()?.completeEnd, Buffer.byteLength(initial));
  await source.stop();

  await appendFile(path, firstPrompt.subarray(split));
  await appendFile(path, line(4, "event_msg", { type: "item_completed", item: {
    type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed", receiverThreadIds: ["child"],
  } }) + line(5, "event_msg", { type: "token_count", info: {
    last_token_usage: { input_tokens: 1_000, output_tokens: 20 }, model_context_window: 8_000,
  }, rate_limits: { primary: { used_percent: 15, window_minutes: 300 } } }) +
    line(6, "event_msg", { type: "task_complete", turn_id: "turn", status: "failed", error: "Synthetic failure" }) +
    "invalid JSON\n");
  await utimes(path, frozen, frozen);
  const drain = ByteTail.prototype.drainFile;
  const starts: number[] = [];
  const mock = t.mock.method(ByteTail.prototype, "drainFile", function (this: ByteTail, ...args: Parameters<typeof drain>) {
    starts.push(this.readOffset);
    return drain.apply(this, args);
  });
  const warm = await start();
  mock.mock.restore();
  assert.deepEqual(starts, [Buffer.byteLength(initial)]);
  assert.equal(warm.title, "First café prompt");
  assert.equal(warm.status, "error");
  assert.equal(warm.lastError?.message, "Synthetic failure");
  assert.equal(warm.updatedAt, at(6));
  assert.equal(warm.lastPromptAt, at(3));
  assert.equal(warm.empty, false);
  assert.equal(warm.details?.durationMs, 5000);
  assert.equal(warm.context?.used, 1020);
  assert.ok(warm.context?.messageTokens);
  assert.equal(warm.tasks?.[0]?.id, "child");
  assert.equal(warm.parentSessionId, "test:codex:parent");
  assert.equal(source.accountLimits()?.primary?.usedPercent, 15);
  await assertFresh();
  const history = await source.readEvents("main", 0, 500);
  assert.ok(history.items.some(event => event.type === "message" && event.text === "First café prompt"));
  assert.equal(emitted.length, 0);

  const next = line(7, "event_msg", { type: "turn_aborted", turn_id: "next" });
  await appendFile(path, next.slice(0, -1));
  await utimes(path, frozen, frozen);
  await source.readEvents("main", history.nextCursor);
  assert.equal(summary()?.size, (await stat(path)).size);
  assert.equal(summary()?.marker, "task_complete");
  await appendFile(path, "\n");
  await utimes(path, frozen, frozen);
  const live = await source.readEvents("main", history.nextCursor);
  assert.equal(live.items.length, 1);
  assert.equal(live.nextCursor, history.nextCursor + 1);
  assert.deepEqual(emitted, live.items);
  assert.equal(summary()?.marker, "turn_aborted");
  await assertFresh();
});

test("Codex rebuilds after truncation, same-size rewrite, and replacement at the same path", async t => {
  const { source, path, start, assertFresh } = await workspace(t);
  await writeFile(path, meta() + prompt("Original longer title"));
  assert.equal((await start()).title, "Original longer title");
  await source.stop();

  await writeFile(path, meta() + prompt("Short"));
  assert.equal((await start()).title, "Short");
  await assertFresh();
  await source.stop();

  const before = await stat(path);
  await writeFile(path, meta() + prompt("Fresh"));
  const touched = new Date(before.mtimeMs + 2000);
  await utimes(path, touched, touched);
  assert.equal((await stat(path)).size, before.size);
  assert.equal((await start()).title, "Fresh");
  await assertFresh();
  await source.stop();

  // Growth alone cannot distinguish an append from an in-place rewrite.
  await writeFile(path, meta() + prompt("Rewritten with a longer title"));
  assert.equal((await start()).title, "Rewritten with a longer title");
  await assertFresh();
  await source.stop();

  const replacement = join(dirname(path), "replacement.jsonl");
  await writeFile(replacement, meta("different") + prompt("Replacement with another longer title"));
  await rename(replacement, path);
  const replaced = await start();
  assert.equal(replaced.nativeId, "different");
  assert.equal(replaced.title, "Replacement with another longer title");
  await assertFresh();
});

test("Codex rebuilds an obsolete or corrupt summary", async t => {
  const { source, path, statePath, start, assertFresh } = await workspace(t);
  await writeFile(path, meta() + prompt("Title from rollout"));
  await start();
  await source.stop();
  const db = new DatabaseSync(statePath);
  try {
    db.prepare("UPDATE rollout_summaries SET format_version=?").run(SUMMARY_FORMAT_VERSION + 1);
    assert.equal((await start()).title, "Title from rollout");
    assert.equal(db.prepare("SELECT format_version FROM rollout_summaries").get()?.format_version, SUMMARY_FORMAT_VERSION);
    await source.stop();
    db.prepare("UPDATE rollout_summaries SET summary=?").run('{"nativeId":"corrupt"}');
    assert.equal((await start()).title, "Title from rollout");
    await assertFresh();
  } finally { db.close(); }
});
