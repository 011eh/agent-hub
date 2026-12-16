import "./codex-env.ts";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CodexSource } from "../src/sources/codex/index.ts";
import { chunkLockPaths, codexTerminals, lockStates } from "../src/sources/terminal.ts";

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-terminal-locks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, lockDir: join(root, "thread-writer-locks") };
}

test("Codex lists locks once and probes only existing files among 300 sessions", async t => {
  const { root, lockDir } = await workspace(t);
  await mkdir(lockDir);
  const ids = Array.from({ length: 300 }, (_, index) => `session-${index}`);
  const lockedIds = [ids[1]!, ids[40]!, ids[150]!, ids[250]!, ids[299]!];
  await Promise.all([...lockedIds, "unrelated"].map(id => writeFile(join(lockDir, `${id}.lock`), "")));
  const paths = lockedIds.map(id => join(lockDir, `${id}.lock`));
  const batches: string[][] = [];
  const readdir = fs.readdir;
  const directories: unknown[] = [];
  const mock = t.mock.method(fs, "readdir", (...args: unknown[]) => {
    directories.push(args[0]);
    return Reflect.apply(readdir, fs, args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });

  const result = await codexTerminals(root, ids, new Set([lockedIds[1]!]), async batch => {
    batches.push(batch);
    return { [paths[0]!]: "held", [paths[1]!]: "held", [paths[2]!]: "free", [paths[3]!]: "unknown" };
  }, "win32");

  assert.deepEqual(directories, [lockDir]);
  assert.deepEqual(batches, [paths]);
  assert.equal(result.size, ids.length);
  assert.deepEqual(result.get(lockedIds[0]!), { state: "open", holder: "other" });
  assert.deepEqual(result.get(lockedIds[1]!), { state: "closed", holder: "app-server" });
  assert.deepEqual(result.get(lockedIds[2]!), { state: "closed" });
  assert.deepEqual(result.get(lockedIds[3]!), { state: "unknown" });
  assert.deepEqual(result.get(lockedIds[4]!), { state: "unknown" });
  for (const id of ids.filter(id => !lockedIds.includes(id))) assert.deepEqual(result.get(id), { state: "closed" });
});

test("Codex skips probing when the lock directory is missing or has no matching files", async t => {
  const { root, lockDir } = await workspace(t);
  const ids = ["missing", "another"];
  const probe = async () => { assert.fail("No lock files should be probed"); };
  const expected = new Map(ids.map(id => [id, { state: "closed" }]));
  assert.deepEqual(await codexTerminals(root, ids, new Set(), probe, "win32"), expected);
  await mkdir(lockDir);
  await writeFile(join(lockDir, "missing.lock.bak"), "");
  await writeFile(join(lockDir, "unrelated.lock"), "");
  assert.deepEqual(await codexTerminals(root, ids, new Set(), probe, "win32"), expected);
});

test("Codex reports unknown when listing locks fails for reasons other than ENOENT", async t => {
  const { root, lockDir } = await workspace(t);
  await writeFile(lockDir, "not a directory");
  const result = await codexTerminals(root, ["session"], new Set(), async () => {
    assert.fail("An unreadable lock directory should not be probed");
  }, "win32");
  assert.deepEqual(result.get("session"), { state: "unknown" });
});

test("a failed Codex probe leaves missing locks closed and existing locks unknown", async t => {
  const { root, lockDir } = await workspace(t);
  await mkdir(lockDir);
  await writeFile(join(lockDir, "present.lock"), "");
  const result = await codexTerminals(root, ["present", "missing"], new Set(), async paths => {
    assert.deepEqual(paths, [join(lockDir, "present.lock")]);
    throw new Error("probe failed");
  }, "win32");
  assert.deepEqual(result.get("present"), { state: "unknown" });
  assert.deepEqual(result.get("missing"), { state: "closed" });
});

test("Codex protects held locks when app-server ownership is unavailable", async t => {
  const { root, lockDir } = await workspace(t);
  await mkdir(lockDir);
  await Promise.all(["held", "free"].map(id => writeFile(join(lockDir, `${id}.lock`), "")));
  const result = await codexTerminals(root, ["held", "free", "missing"], undefined, async () => ({
    [join(lockDir, "held.lock")]: "held",
    [join(lockDir, "free.lock")]: "free",
  }), "win32");
  assert.deepEqual(result.get("held"), { state: "open", holder: "other" });
  assert.deepEqual(result.get("free"), { state: "closed" });
  assert.deepEqual(result.get("missing"), { state: "closed" });
});

test("Codex identifies external writer locks and clears an open hint after the session ages out", async t => {
  const { root, lockDir } = await workspace(t);
  const sessionsDir = join(root, "sessions");
  await Promise.all([mkdir(sessionsDir), mkdir(lockDir)]);
  const timestamp = new Date().toISOString();
  const sources = {
    parent: "cli", terminal: "cli", batch: "exec", resumed: "cli", unknown: "vscode",
    child: { subagent: { thread_spawn: { parent_thread_id: "parent" } } },
  };
  for (const [id, source] of Object.entries(sources)) {
    await writeFile(join(sessionsDir, `rollout-${id}.jsonl`), JSON.stringify({ timestamp, type: "session_meta", payload: { id, source } }) + "\n");
    if (id !== "parent") await writeFile(join(lockDir, `${id}.lock`), "");
  }
  let held = true;
  const source = new CodexSource("test", {
    homeDir: root, sessionsDir, appServerUrls: [], statePath: ":memory:", terminalPlatform: "win32", pollMs: 60_000,
    lockStates: async paths => Object.fromEntries(paths.map(path => [path, held ? "held" : "free"])),
    lockProcesses: async paths => Object.fromEntries(paths.flatMap(path => {
      if (basename(path) === "unknown.lock") return [[path, { pid: 42 }]];
      if (basename(path) === "resumed.lock") return [[path, { pid: 43, source: "exec" as const }]];
      return [];
    })),
  });
  t.after(() => source.stop());
  await source.start(() => {});
  const sessions = new Map((await source.listSessions()).map(meta => [meta.nativeId, meta]));
  assert.deepEqual(sessions.get("terminal")?.terminal, { state: "open", holder: "other", codexSource: "cli" });
  assert.deepEqual(sessions.get("batch")?.terminal, { state: "open", holder: "other", codexSource: "exec" });
  assert.deepEqual(sessions.get("resumed")?.terminal, { state: "open", holder: "other", codexSource: "exec", pid: 43, busy: true });
  assert.deepEqual(sessions.get("unknown")?.terminal, { state: "open", holder: "other", pid: 42 });
  assert.deepEqual(sessions.get("child")?.terminal, { state: "open", holder: "other", codexSource: "subagent", busy: true });
  assert.equal(sessions.get("child")?.parentSessionId, "test:codex:parent");
  held = false;
  t.mock.method(Date, "now", () => Date.parse(timestamp) + 8 * 86_400_000);
  for (const meta of await source.listSessions()) assert.deepEqual(meta.terminal, { state: "closed" });
});

test("Codex preserves the injected non-Windows platform behavior", async t => {
  const { root } = await workspace(t);
  const result = await codexTerminals(root, ["session"], new Set(), async () => {
    assert.fail("Non-Windows terminals should not be probed");
  }, "linux");
  assert.deepEqual(result.get("session"), { state: "unknown" });
});

test("Codex history stays available while a terminal lock probe is pending", async t => {
  const { root, lockDir } = await workspace(t);
  const sessionsDir = join(root, "sessions");
  await Promise.all([mkdir(sessionsDir), mkdir(lockDir)]);
  const timestamp = new Date().toISOString();
  const record = (type: string, payload: object) => JSON.stringify({ timestamp, type, payload }) + "\n";
  await writeFile(join(sessionsDir, "rollout-history.jsonl"),
    record("session_meta", { id: "history" }) +
    record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] }));
  const lock = join(lockDir, "history.lock");
  await writeFile(lock, "");
  const probeStarted = Promise.withResolvers<void>();
  const releaseProbe = Promise.withResolvers<void>();
  const source = new CodexSource("test", {
    homeDir: root, sessionsDir, appServerUrls: [], statePath: ":memory:", terminalPlatform: "win32", pollMs: 60_000,
    lockStates: async () => {
      probeStarted.resolve();
      await releaseProbe.promise;
      return { [lock]: "free" };
    },
  });
  t.after(() => source.stop());
  await source.start(() => {});
  const listing = source.listSessions();
  try {
    await probeStarted.promise;
    const pages = await Promise.race([
      Promise.all([source.readBefore("history", Number.MAX_SAFE_INTEGER), source.readEvents("history")]),
      delay(1_500, undefined, { ref: false }),
    ]);
    assert.ok(pages, "history waited for the terminal probe");
    for (const page of pages) {
      assert.equal(page.items.length, 1);
      assert.equal(page.items[0]?.type, "message");
    }
  } finally {
    releaseProbe.resolve();
    assert.deepEqual((await listing)[0]?.terminal, { state: "closed" });
  }
});

test("lock path batches preserve every path across batch boundaries", () => {
  for (const count of [0, 1, 39, 40, 41, 80, 81, 300]) {
    const paths = Array.from({ length: count }, (_, index) => `session-${index}.lock`);
    const original = [...paths];
    const batches = chunkLockPaths(paths);
    assert.equal(batches.length, Math.ceil(count / 40));
    assert.ok(batches.every(batch => batch.length > 0 && batch.length <= 40));
    assert.deepEqual(batches.flat(), original);
    assert.deepEqual(paths, original);
  }
});

test("lockStates merges batches and isolates a failed PowerShell invocation", { skip: process.platform !== "win32" }, async t => {
  const paths = Array.from({ length: 300 }, (_, index) => join("C:\\synthetic", "thread-writer-locks", `session-${index}.lock`));
  const batches: string[][] = [];
  const mock = t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
    assert.equal(args[0], "powershell.exe");
    const command = args[1] as string[];
    const script = Buffer.from(command[command.indexOf("-EncodedCommand") + 1]!, "base64").toString("utf16le");
    const encoded = /FromBase64String\('([^']+)'\)/.exec(script)?.[1];
    assert.ok(encoded);
    const batch = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as string[];
    batches.push(batch);
    const callback = args[3] as (error: Error | null, stdout: string) => void;
    if (batches.length === 2) callback(Object.assign(new Error("spawn failed"), { code: "ENAMETOOLONG" }), "");
    else callback(null, JSON.stringify(Object.fromEntries(batch.map(path => [path, path === paths[0] ? "held" : "free"]))));
    return {} as childProcess.ChildProcess;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });

  const states = await lockStates(paths);
  assert.deepEqual(batches, chunkLockPaths(paths));
  assert.equal(Object.keys(states).length, paths.length);
  for (let index = 0; index < paths.length; index++) {
    const expected = index >= 40 && index < 80 ? "unknown" : index === 0 ? "held" : "free";
    assert.equal(states[paths[index]!], expected);
  }
});
