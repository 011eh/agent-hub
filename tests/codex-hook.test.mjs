import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import { appendPayload, disabledSpool, HOOK_EVENTS, run, spoolPath } from "../scripts/codex-hook.mjs";

const reporter = fileURLToPath(new URL("../scripts/codex-hook.mjs", import.meta.url));
const payload = { session_id: "thr-1", hook_event_name: "UserPromptSubmit", prompt: "检查中文 🧪", nested: { ok: true } };

async function temporaryDirectory(t) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-hook-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function records(path) {
  return (await readFile(path, "utf8")).trim().split("\n").map(JSON.parse);
}

function input(value) { return Readable.from([JSON.stringify(value)]); }

function invoke(args, data, keepOpen = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [reporter, ...args], { windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.stdin.on("error", () => {});
    child.on("close", code => resolve({ code, stdout, stderr }));
    if (keepOpen) child.stdin.write(data);
    else child.stdin.end(data);
  });
}

test("appends payload and metadata without losing Unicode or hook fields", async t => {
  const root = await temporaryDirectory(t);
  const path = join(root, "nested", "events.jsonl");
  assert.equal(await appendPayload(payload, path), true);
  const [record] = await records(path);
  const { agenthub_received_at, agenthub_event_id, ...original } = record;
  assert.deepEqual(original, payload);
  assert.equal(new Date(agenthub_received_at).toISOString(), agenthub_received_at);
  assert.match(agenthub_event_id, /^[0-9a-f-]{36}$/);
});

test("rejects malformed payloads and input above one MiB", async t => {
  const root = await temporaryDirectory(t);
  const path = join(root, "events.jsonl");
  for (const value of [null, [], {}, 1, { session_id: "x", hook_event_name: "Unknown" },
    { session_id: " ", hook_event_name: "Stop" }, { session_id: "bad\n", hook_event_name: "Stop" }]) {
    assert.equal(await run({ args: ["--spool", path], stream: input(value) }), false);
  }
  const result = await invoke(["--spool", path], "x".repeat(1024 * 1024 + 1));
  assert.deepEqual(result, { code: 0, stdout: "", stderr: "" });
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("accepts disabled sinks without creating output", async t => {
  const root = await temporaryDirectory(t);
  assert.equal(disabledSpool("/dev/null"), true);
  assert.equal(await appendPayload(payload, "/dev/null"), false);
  if (process.platform === "win32") {
    assert.equal(disabledSpool("NuL"), true);
    assert.equal(await appendPayload(payload, "NuL"), false);
  }
  assert.equal(await run({ args: ["--spool"], stream: input(payload) }), false);
  assert.ok(root);
});

test("swallows IO errors and always exits quietly", async t => {
  const root = await temporaryDirectory(t);
  const blocker = join(root, "file");
  await writeFile(blocker, "not a directory");
  const path = join(blocker, "events.jsonl");
  assert.equal(await run({ args: ["--spool", path], stream: input(payload) }), false);
  assert.deepEqual(await invoke(["--spool", path], JSON.stringify(payload)), { code: 0, stdout: "", stderr: "" });
  assert.deepEqual(await invoke(["--spool", path], "{invalid"), { code: 0, stdout: "", stderr: "" });
});

test("argument, current environment and legacy environment precedence", async t => {
  const root = await temporaryDirectory(t);
  const names = ["AGENTHUB_CODEX_SPOOL", "WHEELHOUSE_CODEX_SPOOL", "AGENT_HUB_CODEX_SPOOL", "AGENTHUB_HOME", "WHEELHOUSE_HOME", "AGENT_HUB_HOME"];
  const previous = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, index) => {
    if (previous[index] === undefined) delete process.env[name];
    else process.env[name] = previous[index];
  }));
  for (const name of names) delete process.env[name];
  process.env.AGENT_HUB_CODEX_SPOOL = join(root, "legacy.jsonl");
  assert.equal(spoolPath([]), process.env.AGENT_HUB_CODEX_SPOOL);
  process.env.WHEELHOUSE_CODEX_SPOOL = join(root, "wheelhouse.jsonl");
  assert.equal(spoolPath([]), process.env.WHEELHOUSE_CODEX_SPOOL);
  process.env.AGENTHUB_CODEX_SPOOL = join(root, "env.jsonl");
  assert.equal(spoolPath([]), process.env.AGENTHUB_CODEX_SPOOL);
  const explicit = join(root, "arg.jsonl");
  assert.equal(spoolPath(["--spool", explicit]), explicit);
  assert.equal(await run({ args: ["--spool", explicit], stream: input(payload) }), true);
  assert.equal((await records(explicit)).length, 1);
  process.env.AGENTHUB_CODEX_SPOOL = "";
  assert.equal(spoolPath([]), "");
  for (const name of names.slice(0, 3)) delete process.env[name];
  process.env.AGENT_HUB_HOME = join(root, "legacy-home");
  assert.equal(spoolPath([]), join(root, "legacy-home", "spool", "codex-hooks.jsonl"));
  process.env.WHEELHOUSE_HOME = join(root, "wheelhouse-home");
  process.env.AGENTHUB_HOME = join(root, "current-home");
  assert.equal(spoolPath([]), join(root, "current-home", "spool", "codex-hooks.jsonl"));
});

test("concurrent standalone hooks append complete JSON lines", async t => {
  const root = await temporaryDirectory(t);
  const path = join(root, "events.jsonl");
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => invoke(["--spool", path],
    JSON.stringify({ ...payload, session_id: `thr-${index}`, prompt: "中文".repeat(1000) }))));
  assert.ok(results.every(result => result.code === 0 && result.stdout === "" && result.stderr === ""));
  const values = await records(path);
  assert.equal(values.length, 12);
  assert.equal(new Set(values.map(value => value.agenthub_event_id)).size, 12);
  assert.equal(new Set(values.map(value => value.session_id)).size, 12);
});

test("exits on the deadline when stdin stays open", { timeout: 5000 }, async t => {
  const root = await temporaryDirectory(t);
  const path = join(root, "events.jsonl");
  const started = Date.now();
  const result = await invoke(["--spool", path], "{", true);
  assert.deepEqual(result, { code: 0, stdout: "", stderr: "" });
  assert.ok(Date.now() - started < 2500);
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("registers every event with separate reporter and preserves guard", async () => {
  const config = JSON.parse(await readFile(new URL("../codex/hooks.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(config.hooks).sort(), [...HOOK_EVENTS].sort());
  for (const event of HOOK_EVENTS) {
    const reporters = config.hooks[event].flatMap(entry => entry.hooks).filter(hook => hook.command.includes("--agenthub-codex-hook"));
    assert.deepEqual(reporters, [{ type: "command", command: 'node "%USERPROFILE%/.agenthub/bin/codex-hook.mjs" --agenthub-codex-hook', async: event !== "SessionEnd", timeout: 2 }]);
  }
});
