import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeTerminals, codexTerminals } from "../src/sources/terminal.ts";
import { ClaudeSource } from "../src/sources/claude/index.ts";

const filetime = (ms: number) => String(BigInt(ms) * 10_000n + 116_444_736_000_000_000n);

test("Claude terminal detection batches liveness and creation-time checks, excludes children and accepts a one-second tolerance", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-terminal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "sessions"));
  const start = Date.now() - 10_000;
  const rows = [
    { pid: 11, sessionId: "open", procStart: filetime(start), status: "busy", kind: "terminal" },
    { pid: 12, sessionId: "reused", procStart: filetime(start), status: "idle", kind: "terminal" },
    { pid: 13, sessionId: "dead", procStart: filetime(start), status: "idle", kind: "terminal" },
    { pid: 14, sessionId: "child", procStart: filetime(start), status: "idle", kind: "terminal" },
    { pid: 15, sessionId: "ended", procStart: filetime(start), status: "idle", kind: "terminal" },
  ];
  for (const row of rows) await writeFile(join(root, "sessions", `${row.pid}.json`), JSON.stringify(row));
  const batches: number[][] = [];
  const check = new ClaudeTerminals({ homeDir: root, processStarts: async pids => {
    batches.push(pids);
    return { 11: filetime(start + 1000), 12: filetime(start + 1001), 14: filetime(start), 15: filetime(start) };
  } });
  const states = await check.check(rows.map(row => row.sessionId), new Map([["ended", Date.now()]]), [14]);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [11, 12, 13, 15]);
  assert.deepEqual(states.get("open"), { state: "open", pid: 11, busy: true, holder: "terminal" });
  for (const id of ["reused", "dead", "child", "ended"]) assert.equal(states.get(id)?.state, "closed");
  await writeFile(join(root, "sessions", "14.json"), "{");
  assert.equal((await check.check(["child"], new Map(), [14])).get("child")?.state, "closed");
  await writeFile(join(root, "sessions", "broken.json"), "{");
  assert.equal((await check.check(["missing"])).get("missing")?.state, "unknown");
  const unavailable = new ClaudeTerminals({ homeDir: root, processStarts: async () => { throw new Error("probe unavailable"); } });
  assert.equal((await unavailable.check(["open"])).get("open")?.state, "unknown");
});

test("Codex terminal detection batches lock probes and identifies the configured app-server holder", async () => {
  const paths: string[][] = [];
  const states = await codexTerminals("C:/fake-codex", ["terminal", "server", "free", "unknown"], new Set(["server"]), async batch => {
    paths.push(batch);
    return { [batch[0]!]: "held", [batch[1]!]: "held", [batch[2]!]: "free" };
  }, "win32");
  assert.equal(paths.length, 1);
  assert.deepEqual(states.get("terminal"), { state: "open", holder: "other" });
  assert.deepEqual(states.get("server"), { state: "closed", holder: "app-server" });
  assert.deepEqual(states.get("free"), { state: "closed" });
  assert.deepEqual(states.get("unknown"), { state: "unknown" });
  const linux = await codexTerminals("/fake", ["id"], new Set(), async () => { throw new Error("must not probe"); }, "linux");
  assert.deepEqual(linux.get("id"), { state: "unknown" });
  const failed = await codexTerminals("C:/fake", ["id"], undefined, async batch => ({ [batch[0]!]: "held" }), "win32");
  assert.deepEqual(failed.get("id"), { state: "unknown" });
});

test("Claude source polls only recent sessions every five seconds and SessionEnd closes a matching live process", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-terminal-source-"));
  const now = Date.now();
  const projects = join(root, "projects", "fake");
  await mkdir(projects, { recursive: true });
  await mkdir(join(root, "sessions"));
  let queried = 0;
  const source = new ClaudeSource("test", { homeDir: root, dataDir: join(root, "data"), spoolPath: join(root, "hooks.jsonl"), initialWindowDays: 30, processStarts: async pids => { queried++; assert.deepEqual(pids, [21]); return { 21: filetime(now - 10_000) }; }, pollIntervalMs: 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  for (const [id, at, pid] of [["recent", now, 21], ["old", now - 8 * 86400_000, 22]] as const) {
    await writeFile(join(projects, `${id}.jsonl`), JSON.stringify({ type: "user", sessionId: id, uuid: id, timestamp: new Date(at).toISOString(), cwd: root, message: { content: "hello" } }) + "\n");
    await writeFile(join(root, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: id, procStart: filetime(now - 10_000), status: "idle", kind: "terminal" }));
  }
  await source.start(() => {});
  const first = await source.listSessions();
  assert.equal(queried, 1);
  assert.equal(first.find(meta => meta.nativeId === "recent")?.terminal?.state, "open");
  assert.equal(first.find(meta => meta.nativeId === "old")?.terminal, undefined);
  await source.listSessions();
  assert.equal(queried, 1);
  // The first poll can run well after `now` under suite load; jump far enough past one interval.
  t.mock.method(Date, "now", () => now + 10_000);
  await source.listSessions();
  assert.equal(queried, 2);
  await appendFile(join(root, "hooks.jsonl"), JSON.stringify({ session_id: "recent", hook_event_name: "SessionEnd", agenthub_received_at: new Date(now + 6000).toISOString() }) + "\n");
  await source.refresh();
  assert.equal((await source.refreshTerminal("recent"))?.state, "closed");
  await appendFile(join(root, "hooks.jsonl"), JSON.stringify({ session_id: "recent", hook_event_name: "SessionStart", agenthub_received_at: new Date(now + 7000).toISOString() }) + "\n");
  await source.refresh();
  assert.equal((await source.refreshTerminal("recent"))?.state, "open");
});
