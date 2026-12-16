import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configFromFile, loadConfig } from "../src/config.ts";
import { readEnv } from "../src/env.ts";
import { agenthubHome } from "../src/home.ts";
import { runtimeFilePath } from "../src/runtime-file.ts";
import { defaultSessionLinksPath } from "../src/core/session-links.ts";
import { hubLogger, McpSessionUsage } from "../src/core/observability.ts";

const execute = promisify(execFile);

test("AgentHub environment overrides prefer the new prefix and report the name used", () => {
  const legacy = {
    AGENT_HUB_MACHINE: "legacy", AGENT_HUB_PORT: "1234", AGENT_HUB_DATABASE: ":memory:", AGENT_HUB_RING_SIZE: "5",
    AGENT_HUB_FAKE: "true", AGENT_HUB_SOURCES: '{"claude":false}', AGENT_HUB_PEERS: "[]", AGENT_HUB_WEB_ROOT: "legacy-web",
    AGENT_HUB_LAN_LISTEN: "127.0.0.1:5000", AGENT_HUB_LAN_TOKEN: "legacy-token",
  };
  const old = configFromFile({}, legacy);
  assert.equal(old.machine, "legacy");
  assert.equal(old.port, 1234);
  assert.equal(old.database, ":memory:");
  assert.equal(old.ringSize, 5);
  assert.equal(old.fake, true);
  assert.deepEqual(old.sources, { claude: false });
  assert.deepEqual(old.peers, []);
  assert.equal(old.webRoot, "legacy-web");
  assert.deepEqual(old.lan, { listen: "127.0.0.1:5000", token: "legacy-token" });
  assert.deepEqual(Object.values(old.envOverrides!).sort(), Object.keys(legacy).sort());
  const modern = Object.fromEntries(Object.entries(legacy).map(([key, value]) => [key.replace("AGENT_HUB_", "WHEELHOUSE_"), value]));
  Object.assign(modern, { WHEELHOUSE_MACHINE: "new", WHEELHOUSE_PORT: "4567", WHEELHOUSE_FAKE: "false", WHEELHOUSE_WEB_ROOT: "" });
  const current = configFromFile({}, { ...legacy, ...modern });
  assert.equal(current.machine, "new");
  assert.equal(current.port, 4567);
  assert.equal(current.fake, false);
  assert.equal(current.webRoot, "");
  assert.deepEqual(Object.values(current.envOverrides!).sort(), Object.keys(modern).sort());
  const primary = Object.fromEntries(Object.entries(modern).map(([key, value]) => [key.replace("WHEELHOUSE_", "AGENTHUB_"), value]));
  Object.assign(primary, { AGENTHUB_MACHINE: "primary", AGENTHUB_PORT: "5678" });
  const preferred = configFromFile({}, { ...legacy, ...modern, ...primary });
  assert.equal(preferred.machine, "primary");
  assert.equal(preferred.port, 5678);
  assert.deepEqual(Object.values(preferred.envOverrides!).sort(), Object.keys(primary).sort());
  assert.deepEqual(readEnv("AGENTHUB_PORT", { WHEELHOUSE_PORT: "", AGENT_HUB_PORT: "1234" }), { name: "WHEELHOUSE_PORT", value: "" });
  assert.throws(() => configFromFile({}, { AGENT_HUB_FAKE: "invalid" }), /AGENT_HUB_FAKE/);
});

test("environment precedence is AGENTHUB_X, WHEELHOUSE_X, then AGENT_HUB_X, including empty values", () => {
  const env: NodeJS.ProcessEnv = { AGENTHUB_X: "primary", WHEELHOUSE_X: "previous", AGENT_HUB_X: "legacy" };
  assert.deepEqual(readEnv("AGENTHUB_X", env), { name: "AGENTHUB_X", value: "primary" });
  env.AGENTHUB_X = "";
  assert.deepEqual(readEnv("AGENTHUB_X", env), { name: "AGENTHUB_X", value: "" });
  delete env.AGENTHUB_X;
  assert.deepEqual(readEnv("AGENTHUB_X", env), { name: "WHEELHOUSE_X", value: "previous" });
  env.WHEELHOUSE_X = "";
  assert.deepEqual(readEnv("AGENTHUB_X", env), { name: "WHEELHOUSE_X", value: "" });
  delete env.WHEELHOUSE_X;
  assert.deepEqual(readEnv("AGENTHUB_X", env), { name: "AGENT_HUB_X", value: "legacy" });
  env.AGENT_HUB_X = "";
  assert.deepEqual(readEnv("AGENTHUB_X", env), { name: "AGENT_HUB_X", value: "" });
  assert.deepEqual(readEnv("AGENTHUB_X", {}), { name: "AGENTHUB_X", value: undefined });
});

test("home selection uses explicit variables, existing legacy home, and then the new home", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-home-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, ".agent-hub");
  const previous = join(root, ".wheelhouse");
  const home = join(root, ".agenthub");
  assert.equal(agenthubHome({}, root), home);
  await mkdir(legacy);
  assert.equal(agenthubHome({}, root), legacy);
  await mkdir(previous);
  assert.equal(agenthubHome({}, root), previous);
  await mkdir(home);
  assert.equal(agenthubHome({}, root), home);
  const env = { AGENT_HUB_HOME: join(root, "old-override") };
  assert.equal(agenthubHome(env, root), env.AGENT_HUB_HOME);
  assert.equal(runtimeFilePath(env), join(env.AGENT_HUB_HOME, "hub.json"));
  assert.equal(defaultSessionLinksPath(env), join(env.AGENT_HUB_HOME, "session-links.jsonl"));
  assert.equal(configFromFile({}, env).sessionLinksPath, defaultSessionLinksPath(env));
  assert.equal(agenthubHome({ ...env, WHEELHOUSE_HOME: home }, root), home);
  assert.equal(agenthubHome({ ...env, WHEELHOUSE_HOME: previous, AGENTHUB_HOME: home }, root), home);
  assert.equal(agenthubHome({ ...env, WHEELHOUSE_HOME: previous, AGENTHUB_HOME: "" }, root), "");
});

test("default configuration falls back to the legacy file with one migration warning", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, "agent-hub.config.json");
  const previous = join(root, "wheelhouse.config.json");
  const modern = join(root, "agenthub.config.json");
  await writeFile(legacy, JSON.stringify({ machine: "legacy-config" }));
  const warn = t.mock.method(console, "warn", () => {});
  const before = hubLogger.list().length;
  const config = await loadConfig({}, root);
  assert.equal(config.machine, "legacy-config");
  assert.equal(config.configPath, legacy);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(hubLogger.list().length, before + 1);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /migrate-to-agenthub\.mjs/);
  await writeFile(previous, JSON.stringify({ machine: "previous-config" }));
  assert.equal((await loadConfig({}, root)).machine, "previous-config");
  assert.equal(warn.mock.callCount(), 2);
  assert.match(String(warn.mock.calls[1]!.arguments[0]), /wheelhouse\.config\.json/);
  await writeFile(modern, JSON.stringify({ machine: "new-config" }));
  assert.equal((await loadConfig({}, root)).machine, "new-config");
  assert.equal((await loadConfig({ AGENT_HUB_CONFIG: legacy }, root)).machine, "legacy-config");
  assert.equal((await loadConfig({ AGENT_HUB_CONFIG: legacy, WHEELHOUSE_CONFIG: modern }, root)).machine, "new-config");
  assert.equal((await loadConfig({ AGENT_HUB_CONFIG: legacy, WHEELHOUSE_CONFIG: previous, AGENTHUB_CONFIG: modern }, root)).machine, "new-config");
  assert.equal(warn.mock.callCount(), 2);
  await assert.rejects(loadConfig({ AGENT_HUB_CONFIG: join(root, "missing") }, root), /ENOENT/);
});

test("standalone hook accepts all three spool variables and prefers the AgentHub destination", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-hook-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = join(root, "legacy.jsonl");
  const modern = join(root, "new.jsonl");
  const primary = join(root, "primary.jsonl");
  const script = resolve("scripts/claude-hook.mjs");
  const run = (env: NodeJS.ProcessEnv) => execute(process.execPath, [script], { env: { ...process.env, AGENTHUB_CLAUDE_SPOOL: undefined, WHEELHOUSE_CLAUDE_SPOOL: undefined, AGENT_HUB_CLAUDE_SPOOL: undefined, ...env }, windowsHide: true });
  // execFile closes stdin only when explicitly ended.
  async function hook(env: NodeJS.ProcessEnv) {
    const result = run(env);
    result.child.stdin!.end('{"session_id":"env-compat"}');
    assert.deepEqual(await result, { stdout: "", stderr: "" });
  }
  await hook({ AGENT_HUB_CLAUDE_SPOOL: legacy, WHEELHOUSE_CLAUDE_SPOOL: undefined });
  const first = await readFile(legacy, "utf8");
  assert.ok(JSON.parse(first).agenthub_received_at);
  await hook({ AGENT_HUB_CLAUDE_SPOOL: legacy, WHEELHOUSE_CLAUDE_SPOOL: modern });
  assert.equal(await readFile(legacy, "utf8"), first);
  assert.ok(JSON.parse(await readFile(modern, "utf8")).agenthub_received_at);
  const previous = await readFile(modern, "utf8");
  await hook({ AGENT_HUB_CLAUDE_SPOOL: legacy, WHEELHOUSE_CLAUDE_SPOOL: modern, AGENTHUB_CLAUDE_SPOOL: primary });
  assert.equal(await readFile(legacy, "utf8"), first);
  assert.equal(await readFile(modern, "utf8"), previous);
  assert.ok(JSON.parse(await readFile(primary, "utf8")).agenthub_received_at);
});

test("MCP usage accepts the new and legacy server names and tool prefixes", () => {
  const usage = new McpSessionUsage();
  for (const [index, fields] of [
    { name: "mcp__agenthub__list_sessions" }, { name: "mcp__wheelhouse__list_sessions" }, { name: "mcp__agent-hub__list_sessions" },
    { name: "list_sessions", server: "agenthub" }, { name: "list_sessions", server: "wheelhouse" }, { name: "list_sessions", server: "agent-hub" },
  ].entries()) {
    usage.observe({ type: "tool_call", sessionId: "test:claude:compat", seq: index + 1, ts: new Date().toISOString(), callId: `call-${index}`, ...fields });
  }
  assert.equal(usage.get("test:claude:compat")?.count, 6);
});

test("MCP dispatch calls identify their caller by prompt, including truncated inputs", () => {
  const usage = new McpSessionUsage();
  const ts = new Date().toISOString();
  usage.observe({ type: "tool_call", sessionId: "test:claude:a", seq: 1, ts, callId: "1", name: "mcp__agent-hub__dispatch", input: { prompt: "do \"A\"\nnow", kind: "codex" } });
  usage.observe({ type: "tool_call", sessionId: "test:codex:b", seq: 1, ts, callId: "2", name: "dispatch", server: "agent-hub", input: { truncated: true, json: `{"prompt":"long task ` + "x".repeat(50) + `\\` } });
  usage.observe({ type: "tool_call", sessionId: "test:claude:c", seq: 1, ts, callId: "3", name: "mcp__agent-hub__list_sessions", input: { prompt: "do \"A\"\nnow" } });
  assert.deepEqual(usage.findDispatchers("do \"A\"\nnow"), ["test:claude:a"]);
  assert.deepEqual(usage.findDispatchers("long task " + "x".repeat(50) + " and more"), ["test:codex:b"]);
  assert.deepEqual(usage.findDispatchers("unrelated"), []);
  assert.deepEqual(usage.findDispatchers("do \"A\"\nnow", Date.now() + 10 * 60_000), []);
});

test("dispatchParent resolves a unique caller and skips ambiguous matches and already-parented targets", async () => {
  const { HubAggregator } = await import("../src/core/aggregator.ts");
  const usage = new McpSessionUsage();
  const ts = new Date().toISOString();
  const call = (sessionId: string, prompt: string, callId: string) => usage.observe({ type: "tool_call", sessionId, seq: 1, ts, callId, name: "mcp__agent-hub__dispatch", input: { prompt } });
  call("m:claude:a", "unique task", "1");
  call("m:claude:a", "shared task", "2");
  call("m:codex:b", "shared task", "3");
  const store = { mcpUsage: usage, sessions: new Map([["m:claude:a", {}], ["m:codex:b", {}], ["m:codex:child", { parentSessionId: "m:claude:x" }]]) };
  const hub = Object.assign(Object.create(HubAggregator.prototype), { store }) as InstanceType<typeof HubAggregator>;
  assert.equal(await hub.dispatchParent("unique task"), "m:claude:a");
  assert.equal(await hub.dispatchParent("unique task", "m:claude:a"), undefined);
  assert.equal(await hub.dispatchParent("shared task"), undefined);
  assert.equal(await hub.dispatchParent("unique task", "m:codex:child"), undefined);
});
