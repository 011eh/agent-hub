import "./codex-env.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import fs, { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { PathLike } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configFromFile, loadConfig, type HubConfig } from "../src/config.ts";
import { saveSettings } from "../src/core/settings.ts";
import type { ClientSettings, SettingsView } from "../src/core/settings.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { buildSources } from "../src/sources/index.ts";
import { categorizeError, PeerManager } from "../src/lan/peers.ts";
import type { AgentSource, SourceControl, SourceSettings } from "../src/model/index.ts";
import type { PeerTestResult } from "../src/model/system.ts";
import type { MachineMeta } from "../src/model/index.ts";

const LAN_TOKEN = "lan-secret-7f3a9c";
const PEER_TOKEN = "peer-secret-2b8d41";
const original = {
  machine: "local",
  port: 4711,
  database: ":memory:",
  sources: {},
  fake: false,
  lan: { listen: "127.0.0.1:0", token: LAN_TOKEN },
  peers: [{ name: "peer-a", url: "http://127.0.0.1:9/?token=url-secret", token: PEER_TOKEN }],
  directoryFilters: { collapse: [], hide: ["**/private/**"], note: "kept" },
  customKey: { nested: [1, "two", null], flag: true },
  webRoot: "tests/no-web-build",
};
const originalText = JSON.stringify(original, null, 4);

class SpySource implements AgentSource {
  readonly kind = "spy";
  readonly capabilities = { liveDelta: false, status: true, control: false };
  settings: SourceSettings[] = [];
  control?: SourceControl;
  async start() {}
  async stop() {}
  async listSessions() { return []; }
  async readEvents() { return { items: [], nextCursor: 0, hasMore: false }; }
  configure(settings: SourceSettings) { this.settings.push(settings); }
}

async function hub(t: import("node:test").TestContext, sources: AgentSource[] = [], text: string | null = originalText) {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-settings-"));
  const path = join(dir, "settings.json");
  if (text !== null) await writeFile(path, text);
  const config: HubConfig = text === null
    ? { machine: "local", port: 0, database: ":memory:", ringSize: 20, fake: false, sources: {}, peers: [], webRoot: "tests/no-web-build", configPath: path, envOverrides: {} }
    : await loadConfig({ AGENTHUB_CONFIG: path, AGENTHUB_PORT: "0" });
  const store = new HubStore(":memory:", sources);
  const server = new HubHttpServer(store, config);
  const { port, lanPort } = await server.listen();
  t.after(async () => { await server.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${port}`;
  const put = (body: unknown) => fetch(`${url}/api/system/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { dir, path, url, lanUrl: `http://127.0.0.1:${lanPort}`, put, server, store };
}

function assertNoSecrets(text: string) {
  for (const secret of [LAN_TOKEN, PEER_TOKEN, "url-secret"]) assert.ok(!text.includes(secret), "response must not contain a token");
}

/** Reads metadata frames until predicate matches every wanted type. */
async function metadataFrames(url: string, types: string[], action: () => Promise<unknown>, headers?: Record<string, string>) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const response = await fetch(`${url}/api/sessions/stream`, { headers, signal: controller.signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: { type: string; data: any }[] = [];
  let buffer = "";
  try {
    await reader.read();
    await action();
    while (!types.every(type => frames.some(frame => frame.type === type))) {
      const next = await reader.read();
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const lines = buffer.slice(0, boundary).split("\n");
        buffer = buffer.slice(boundary + 2);
        const type = lines.find(line => line.startsWith("event: "))?.slice(7);
        const data = lines.find(line => line.startsWith("data: "))?.slice(6);
        if (type && data) frames.push({ type, data: JSON.parse(data) });
      }
    }
    return frames;
  } finally { clearTimeout(timeout); controller.abort(); await reader.cancel().catch(() => {}); }
}

test("GET /api/system/settings returns editable, read-only and environment fields without tokens", async t => {
  const { url, path } = await hub(t);
  const response = await fetch(`${url}/api/system/settings`);
  assert.equal(response.status, 200);
  const text = await response.text();
  assertNoSecrets(text);
  const view = JSON.parse(text) as SettingsView;
  assert.equal(view.path, path);
  assert.equal(view.writable, true);
  assert.deepEqual(view.editable, {
    machineLabel: "", machineColor: "", machineIcon: "", peers: [{ name: "peer-a", label: "", color: "", icon: "", enabled: true }], contextWindows: {},
    codexStalledMinutes: 10, codexSpinAction: "flag", recentWindowHours: 24, directoryFilters: { collapse: [], hide: ["**/private/**"] },
    olderAfterDays: 7, directorySessionLimit: 3, collapseInactiveDirectories: true,
    dispatch: { maxConcurrent: 0, retry: 3, claudeIdleMinutes: 30, directReportMinutes: 30, codexResultCommand: 'node "$HOME/.claude/skills/cli-agents/scripts/codex-run.mjs" --wait', codex: {} },
  });
  assert.ok(["desktop", "portable", "server"].includes(view.readOnly.device));
  assert.equal(view.readOnly.lan?.tokenSet, true);
  assert.equal(view.readOnly.lan?.listen, "127.0.0.1:0");
  assert.equal(view.readOnly.port, 0);
  assert.equal(view.readOnly.logRetention, 1000);
  assert.equal(view.readOnly.mcpCallRetention, 20000);
  assert.deepEqual(view.readOnly.peers.map(peer => peer.name), ["peer-a"]);
  assert.deepEqual(view.envOverrides, { port: "AGENTHUB_PORT" });
  assert.ok(view.restartRequired.includes("ringSize") && view.restartRequired.includes("port"));
});

test("encoded credential query keys are redacted in settings responses and machine SSE", async t => {
  const peerUrl = `http://127.0.0.1:9/token=url-secret?%74oken=${PEER_TOKEN}&api%5Fkey=${LAN_TOKEN}&%74oken=url-secret&safe=visible#secret=${LAN_TOKEN}`;
  const text = JSON.stringify({ ...original, peers: [{ ...original.peers[0], url: peerUrl }] });
  const { url, path, put } = await hub(t, [], text);
  const get = await fetch(`${url}/api/system/settings`);
  assert.equal(get.status, 200);
  const getText = await get.text();
  assertNoSecrets(getText);
  const view = JSON.parse(getText) as SettingsView;
  const query = new URL(view.readOnly.peers[0]!.url).searchParams;
  assert.equal(query.get("token"), "[redacted]");
  assert.equal(query.get("api_key"), "[redacted]");
  assert.equal(query.get("safe"), "visible");

  let response!: Response;
  const frames = await metadataFrames(url, ["machine", "settings"], async () => {
    response = await put({ peers: [{ name: "peer-a", label: "Remote workstation" }] });
  });
  assert.equal(response.status, 200);
  assertNoSecrets(await response.text());
  assertNoSecrets(JSON.stringify(frames));
  assert.ok(frames.some(frame => frame.type === "machine" && frame.data.name === "peer-a" && frame.data.label === "Remote workstation"));
  assertNoSecrets(await (await fetch(`${url}/api/machines`)).text());
  assert.equal(JSON.parse(await readFile(path, "utf8")).peers[0].url, peerUrl);
});

test("configuration parse errors return safe field errors without file excerpts", async t => {
  const { put, path } = await hub(t);
  const malformed = `{"lan":{"token":${LAN_TOKEN}}}`;
  await writeFile(path, malformed);
  const response = await put({ machineLabel: "Desk" });
  assert.equal(response.status, 400);
  const text = await response.text();
  assertNoSecrets(text);
  assert.deepEqual(JSON.parse(text), {
    error: "configuration file contains invalid JSON",
    fields: { file: "configuration file contains invalid JSON" },
  });
  assert.equal(await readFile(path, "utf8"), malformed);
  await assert.rejects(stat(`${path}.bak`), { code: "ENOENT" });
});

test("a failed backup copy preserves the previous backup and cleans partial files", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-settings-backup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  const backup = "previous known-good backup";
  await writeFile(path, originalText);
  await writeFile(`${path}.bak`, backup);
  const copyFile = fs.copyFile;
  const copy = t.mock.method(fs, "copyFile", async (source: PathLike, destination: PathLike, flags?: number) => {
    if (source !== path) return copyFile(source, destination, flags);
    await writeFile(destination, "partial backup");
    throw Object.assign(new Error("simulated backup copy failure"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(saveSettings(path, { machineLabel: "Desk" }, {}, {}), { code: "ENOSPC" });
  } finally {
    copy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(path, "utf8"), originalText);
  assert.equal(await readFile(`${path}.bak`, "utf8"), backup);
  assert.deepEqual((await readdir(dir)).sort(), ["settings.json", "settings.json.bak"]);
  await saveSettings(path, { machineLabel: "Desk" }, {}, {});
  assert.equal(JSON.parse(await readFile(path, "utf8")).machineLabel, "Desk");
  assert.equal(await readFile(`${path}.bak`, "utf8"), originalText);
  assert.deepEqual((await readdir(dir)).sort(), ["settings.json", "settings.json.bak"]);
});

test("peers clear a removed machine label after refreshing LAN health", async t => {
  const { put, lanUrl } = await hub(t, [], JSON.stringify({ ...original, peers: [], machineLabel: "Desk" }));
  const peers = new PeerManager([{ name: "local", url: lanUrl, token: LAN_TOKEN }]);
  await peers.refresh();
  assert.equal(peers.machines()[0]?.label, "Desk");
  const labels: (string | undefined)[] = [];
  t.after(peers.subscribe(() => {}, machine => labels.push(machine.label)));
  const response = await put({ machineLabel: "" });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  await peers.refresh();
  assert.equal(peers.machines()[0]?.label, undefined);
  assert.deepEqual(labels, [undefined]);
});

test("LAN settings require a Bearer token, persist edits and broadcast them to the browser", async t => {
  const { lanUrl, url, path } = await hub(t);
  const settings = `${lanUrl}/api/system/settings`;
  const headers = { authorization: `Bearer ${LAN_TOKEN}` };
  const localSettings = await (await fetch(`${url}/api/system/settings`)).json();
  const get = await fetch(settings, { headers });
  const raw = await get.text();
  assertNoSecrets(raw);
  assert.deepEqual(JSON.parse(raw), localSettings);
  const put = (authorization: string) => fetch(settings, { method: "PUT", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify({ machineLabel: "Team hub", recentWindowHours: 48 }) });
  assert.equal((await fetch(settings)).status, 401);
  assert.equal((await put("Bearer wrong")).status, 401);
  assert.equal(await readFile(path, "utf8"), originalText);
  const frames = await metadataFrames(lanUrl, ["settings", "machine"], async () => {
    const saved = await put(headers.authorization);
    assert.equal(saved.status, 200);
    assertNoSecrets(await saved.text());
  }, headers);
  assertNoSecrets(JSON.stringify(frames));
  assert.equal(frames.find(frame => frame.type === "settings")?.data.recentWindowHours, 48);
  assert.ok(frames.some(frame => frame.type === "machine" && frame.data.label === "Team hub"));
  assert.equal(JSON.parse(await readFile(path, "utf8")).machineLabel, "Team hub");
});

test("peer settings use the configured token and modify the target hub only", async t => {
  const target = await hub(t, [], JSON.stringify({
    ...original, machine: "remote-host", machineLabel: "Remote label", lan: { ...original.lan, token: PEER_TOKEN }, control: { lan: false },
  }));
  const local = await hub(t, [], JSON.stringify({
    ...original, machineLabel: "Local label",
    peers: [{ name: "remote-alias", url: target.lanUrl, token: PEER_TOKEN }],
  }));
  const remote = `${local.lanUrl}/api/machines/remote-alias/settings`;
  const settings = "/api/system/settings";
  const headers = { authorization: `Bearer ${LAN_TOKEN}` };
  assert.equal((await fetch(`${target.lanUrl}${settings}?token=${PEER_TOKEN}`)).status, 401);
  assert.equal((await fetch(`${target.lanUrl}${settings}`, { headers })).status, 401);
  assert.equal((await fetch(`${remote}?token=${LAN_TOKEN}`)).status, 401);
  const before = await readFile(local.path, "utf8");
  const read = await fetch(remote, { headers });
  assert.equal(read.status, 200);
  const raw = await read.text();
  assertNoSecrets(raw);
  assert.equal((JSON.parse(raw) as SettingsView).readOnly.machine, "remote-host");
  const put = (body: unknown) => fetch(remote, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  const invalid = await put({ port: 1234 });
  assert.equal(invalid.status, 400);
  assert.ok((await invalid.json()).fields.port);
  const saved = await put({ machineLabel: "Changed remotely", machineColor: "teal", machineIcon: "portable", dispatch: { maxConcurrent: 2 } });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json() as SettingsView).editable.dispatch.maxConcurrent, 2);
  const persisted = JSON.parse(await readFile(target.path, "utf8"));
  assert.equal(persisted.machineLabel, "Changed remotely");
  assert.equal(await readFile(local.path, "utf8"), before);
  const machine = (await machinesOf(local.url)).find(item => item.name === "remote-alias");
  assert.equal(machine?.label, "Changed remotely");
  assert.equal(machine?.color, "teal");
  assert.equal(machine?.icon, "portable");
  const probe = await fetch(`${remote}/peers/test`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ url: local.lanUrl, token: LAN_TOKEN }) });
  assert.deepEqual(await probe.json(), { ok: true, category: "ok", machine: "local" });
  assert.equal((await fetch(`${local.url}/api/machines/remote-alias/settings`)).status, 200);
});

test("invalid settings return field errors and leave the file untouched", async t => {
  const { put, path } = await hub(t);
  const response = await put({ machineLabel: "a\nb", contextWindows: { model: -1 }, codexStalledMinutes: 0, recentWindowHours: 721, peers: [{ name: "peer-a", label: "x".repeat(101) }] });
  assert.equal(response.status, 400);
  const body = await response.json() as { fields: Record<string, string> };
  for (const field of ["machineLabel", "contextWindows", "codexStalledMinutes", "recentWindowHours", "peers.peer-a.label"]) assert.ok(body.fields[field], field);
  const unknown = await put({ port: 1, codexStalledMinutes: 2.5 });
  assert.equal(unknown.status, 400);
  const unknownBody = await unknown.json() as { fields: Record<string, string> };
  assert.ok(unknownBody.fields.port && unknownBody.fields.codexStalledMinutes);
  for (const [olderAfterDays, directorySessionLimit, collapseInactiveDirectories] of [[0, 51, "false"], [366, 0, null], [1.5, 2.5, 1], ["7", "3", {}]]) {
    const invalid = await put({ olderAfterDays, directorySessionLimit, collapseInactiveDirectories });
    assert.equal(invalid.status, 400);
    const { fields } = await invalid.json() as { fields: Record<string, string> };
    assert.deepEqual(Object.keys(fields).sort(), ["collapseInactiveDirectories", "directorySessionLimit", "olderAfterDays"]);
  }
  assert.equal((await put({ peers: [{ name: "missing", label: "x" }] })).status, 400);
  assert.equal(await readFile(path, "utf8"), originalText);
  await assert.rejects(stat(`${path}.bak`), { code: "ENOENT" });
});

test("Codex spin action validates, persists and applies live", async t => {
  const spy = new SpySource();
  const { put, path } = await hub(t, [spy]);
  assert.equal(spy.settings.at(-1)?.codexSpinAction, "flag");
  for (const codexSpinAction of [null, true, 1, [], {}, "", "cancel", "interrupt ", "FLAG"]) {
    const response = await put({ codexSpinAction });
    assert.equal(response.status, 400);
    assert.ok((await response.json()).fields.codexSpinAction);
    assert.equal(await readFile(path, "utf8"), originalText);
    assert.equal(spy.settings.at(-1)?.codexSpinAction, "flag");
  }
  for (const codexSpinAction of ["interrupt", "flag"] as const) {
    const response = await put({ codexSpinAction });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as SettingsView).editable.codexSpinAction, codexSpinAction);
    assert.equal(JSON.parse(await readFile(path, "utf8")).codexSpinAction, codexSpinAction);
    assert.equal((await loadConfig({ AGENTHUB_CONFIG: path })).codexSpinAction, codexSpinAction);
    assert.equal(spy.settings.at(-1)?.codexSpinAction, codexSpinAction);
    assert.equal((await put({ machineLabel: "Updated" })).status, 200);
    assert.equal(JSON.parse(await readFile(path, "utf8")).codexSpinAction, codexSpinAction);
    assert.equal(spy.settings.at(-1)?.codexSpinAction, codexSpinAction);
  }
});

test("machine appearance validates, persists, and reaches health, machines, and settings frames", async t => {
  const { put, url, path } = await hub(t);
  const invalid = await put({ machineColor: "not-a-color", machineIcon: "router", peers: [{ name: "peer-a", color: "#12345", icon: "router" }] });
  assert.equal(invalid.status, 400);
  const fields = (await invalid.json() as { fields: Record<string, string> }).fields;
  for (const field of ["machineColor", "machineIcon", "peers.peer-a.color", "peers.peer-a.icon"]) assert.ok(fields[field], field);
  const frames = await metadataFrames(url, ["machine", "settings"], async () => {
    const response = await put({ machineColor: "blue", machineIcon: "portable", peers: [{ name: "peer-a", color: "#123456", icon: "cloud" }] });
    assert.equal(response.status, 200);
  });
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.machineColor, "blue");
  assert.equal(saved.machineIcon, "portable");
  assert.equal(saved.peers[0].color, "#123456");
  assert.equal(saved.peers[0].icon, "cloud");
  const health = await (await fetch(`${url}/api/health`)).json() as { machineColor?: string; machineIcon?: string };
  assert.deepEqual({ color: health.machineColor, icon: health.machineIcon }, { color: "blue", icon: "portable" });
  const machines = await (await fetch(`${url}/api/machines`)).json() as MachineMeta[];
  assert.equal(machines.find(machine => machine.name === "local")?.color, "blue");
  assert.equal(machines.find(machine => machine.name === "local")?.icon, "portable");
  assert.equal(machines.find(machine => machine.name === "peer-a")?.color, "#123456");
  assert.equal(machines.find(machine => machine.name === "peer-a")?.icon, "cloud");
  assert.equal(frames.findLast(frame => frame.type === "machine" && frame.data.name === "local")?.data.color, "blue");
});

test("custom machine icons trim and persist through settings", async t => {
  const { put, path } = await hub(t);
  assert.equal((await put({ machineIcon: "  🖥️  " })).status, 200);
  assert.equal(JSON.parse(await readFile(path, "utf8")).machineIcon, "🖥️");
  assert.equal((await put({ machineIcon: "😀😀😀😀😀" })).status, 400);
});

test("PUT merges editable fields, keeps other keys and tokens, backs up and applies live", async t => {
  const spy = new SpySource();
  const { put, path, url } = await hub(t, [spy]);
  const sidebar = { olderAfterDays: 365, directorySessionLimit: 1, collapseInactiveDirectories: false };
  const body = {
    machineLabel: " Desk ", peers: [{ name: "peer-a", label: "Remote workstation" }],
    directoryFilters: { collapse: ["**/tmp/**", " ", "**/tmp/**"], hide: [] },
    contextWindows: { "claude-test": 200000 }, codexStalledMinutes: 5, recentWindowHours: 48,
    ...sidebar,
  };
  let response!: Response;
  const frames = await metadataFrames(url, ["machine", "settings"], async () => { response = await put(body); });
  assert.equal(response.status, 200);
  const text = await response.text();
  assertNoSecrets(text);
  const view = JSON.parse(text) as SettingsView;
  assert.equal(view.editable.machineLabel, "Desk");
  assert.deepEqual(view.editable.directoryFilters, { collapse: ["**/tmp/**"], hide: [] });
  for (const [field, value] of Object.entries(sidebar)) assert.equal(view.editable[field as keyof typeof sidebar], value);

  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved, {
    ...original, machineLabel: "Desk",
    peers: [{ ...original.peers[0], label: "Remote workstation" }],
    directoryFilters: { collapse: ["**/tmp/**"], hide: [], note: "kept" },
    contextWindows: { "claude-test": 200000 }, codexStalledMinutes: 5, recentWindowHours: 48,
    ...sidebar,
  });
  assert.equal(await readFile(`${path}.bak`, "utf8"), originalText);

  const machines = await (await fetch(`${url}/api/machines`)).json() as { name: string; label?: string }[];
  assert.equal(machines.find(machine => machine.name === "local")?.label, "Desk");
  assert.equal(machines.find(machine => machine.name === "peer-a")?.label, "Remote workstation");
  const health = await (await fetch(`${url}/api/health`)).json() as ClientSettings & { machineLabel?: string };
  assert.equal(health.machineLabel, "Desk");
  assert.equal(health.recentWindowHours, 48);
  assert.deepEqual(health.directoryFilters, { collapse: ["**/tmp/**"], hide: [] });
  for (const [field, value] of Object.entries(sidebar)) assert.equal(health[field as keyof typeof sidebar], value);
  assert.deepEqual(spy.settings.at(-1), { contextWindows: { "claude-test": 200000 }, codexStalledMinutes: 5, codexSpinAction: "flag", recentWindowHours: 48, claudeIdleMinutes: 30 });
  assert.equal(frames.find(frame => frame.type === "machine" && frame.data.name === "local")?.data.label, "Desk");
  assert.deepEqual(frames.find(frame => frame.type === "settings")?.data, { directoryFilters: { collapse: ["**/tmp/**"], hide: [] }, recentWindowHours: 48, ...sidebar });

  // A second save keeps exactly one backup: the previous file.
  const previous = await readFile(path, "utf8");
  assert.equal((await put({ machineLabel: "" })).status, 200);
  assert.equal(await readFile(`${path}.bak`, "utf8"), previous);
  assert.equal("machineLabel" in JSON.parse(await readFile(path, "utf8")), false);
});

test("PUT creates a missing configuration file", async t => {
  const { put, path } = await hub(t, [], null);
  assert.equal((await put({ recentWindowHours: 12 })).status, 200);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { recentWindowHours: 12 });
  await assert.rejects(stat(`${path}.bak`), { code: "ENOENT" });
});

test("top-level source settings win at startup, live apply and restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-settings-codex-"));
  const sessions = join(dir, "sessions");
  await (await import("node:fs/promises")).mkdir(sessions);
  const timestamp = new Date().toISOString();
  const record = (type: string, payload: unknown) => JSON.stringify({ timestamp, type, payload }) + "\n";
  await writeFile(join(sessions, "rollout-stalled.jsonl"), record("session_meta", { id: "stalled", cwd: "C:/synthetic" }) + record("event_msg", { type: "task_started" }));
  const file = {
    machine: "local",
    contextWindows: { "claude-test": 200000 },
    codexStalledMinutes: 10,
    sources: {
      codex: { sessionsDir: sessions, configPath: join(dir, "missing-codex.toml"), statePath: join(dir, "cursors.sqlite"), appServerUrls: [], pollMs: 60000, runningWindowMs: 60 * 60_000, stalledMinutes: 1 },
      claude: { contextWindows: { "claude-test": 100000 } },
    },
  };
  const sources = await buildSources(configFromFile(file, {}));
  const codex = sources.find(source => source instanceof CodexSource)!;
  const claude = sources.find(source => source instanceof ClaudeSource)!;
  assert.deepEqual(claude.options.contextWindows, file.contextWindows);
  t.after(async () => { await codex.stop(); await rm(dir, { recursive: true, force: true }); });
  await codex.start(() => {});
  const { put, path } = await hub(t, sources, JSON.stringify(file));
  const at = (minutes: number) => t.mock.method(Date, "now", () => Date.parse(timestamp) + minutes * 60_000 + 1);
  let clock = at(5);
  assert.equal((await codex.listSessions())[0]?.stale, false);
  clock.mock.restore();
  const response = await put({ codexStalledMinutes: 5, contextWindows: { "claude-test": 300000 } });
  assert.equal(response.status, 200);
  const view = await response.json() as SettingsView;
  assert.equal(view.editable.codexStalledMinutes, 5);
  assert.deepEqual(view.editable.contextWindows, { "claude-test": 300000 });
  assert.deepEqual(claude.options.contextWindows, view.editable.contextWindows);
  clock = at(5);
  const meta = (await codex.listSessions())[0];
  clock.mock.restore();
  assert.equal(meta?.stale, true);
  assert.equal(meta?.status, "unknown");
  await codex.stop();
  const restarted = await buildSources(await loadConfig({ AGENTHUB_CONFIG: path, AGENTHUB_PORT: "0" }));
  const restartedCodex = restarted.find(source => source instanceof CodexSource)!;
  const restartedClaude = restarted.find(source => source instanceof ClaudeSource)!;
  t.after(() => restartedCodex.stop());
  await restartedCodex.start(() => {});
  assert.deepEqual(restartedClaude.options.contextWindows, view.editable.contextWindows);
  clock = at(2);
  assert.equal((await restartedCodex.listSessions())[0]?.stale, false);
  clock.mock.restore();
  clock = at(5);
  assert.equal((await restartedCodex.listSessions())[0]?.stale, true);
  clock.mock.restore();
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).sources, file.sources);
  await restartedCodex.stop();

  const defaults = await buildSources(configFromFile({ machine: "local", sources: file.sources }, {}));
  const defaultCodex = defaults.find(source => source instanceof CodexSource)!;
  const defaultClaude = defaults.find(source => source instanceof ClaudeSource)!;
  t.after(() => defaultCodex.stop());
  assert.deepEqual(defaultClaude.options.contextWindows, {});
  await defaultCodex.start(() => {});
  clock = at(5);
  assert.equal((await defaultCodex.listSessions())[0]?.stale, false);
  clock.mock.restore();
  await defaultCodex.stop();
});

test("numeric and sidebar settings are validated when the configuration loads", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-settings-load-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "config.json");
  for (const [key, value] of [
    ["codexStalledMinutes", 0], ["codexStalledMinutes", 1441], ["recentWindowHours", 721], ["logRetention", 0], ["mcpCallRetention", 1.5],
    ["olderAfterDays", 0], ["olderAfterDays", 366], ["olderAfterDays", 1.5], ["directorySessionLimit", 0], ["directorySessionLimit", 51], ["directorySessionLimit", 2.5], ["collapseInactiveDirectories", "true"],
  ] as const) {
    await writeFile(path, JSON.stringify({ [key]: value }));
    await assert.rejects(loadConfig({ AGENTHUB_CONFIG: path }), new RegExp(key));
  }
  await writeFile(path, JSON.stringify({ codexStalledMinutes: 1440, recentWindowHours: 720, logRetention: 50, mcpCallRetention: 100, olderAfterDays: 1, directorySessionLimit: 50, collapseInactiveDirectories: true }));
  const config = await loadConfig({ AGENTHUB_CONFIG: path });
  assert.equal(config.configPath, path);
  assert.equal(config.logRetention, 50);
  assert.equal(config.olderAfterDays, 1);
  assert.equal(config.directorySessionLimit, 50);
  assert.equal(config.collapseInactiveDirectories, true);
});

test("dispatch settings apply to sources and the queue while legacy control updates round-trip", async t => {
  const spy = new SpySource();
  const idleSettings: number[] = [];
  spy.control = {
    start: async () => { throw new Error("unused"); }, send: async () => { throw new Error("unused"); },
    interrupt: async () => {}, respond: async () => {}, controllable: () => false,
    configure: settings => { idleSettings.push(settings.idleMinutes); },
  };
  const { put, path, server } = await hub(t, [spy], JSON.stringify({ ...original,
    dispatch: { maxConcurrent: 1, retry: 2, claudeIdleMinutes: 15, directReportMinutes: 45, codexResultCommand: "node old-wrapper.mjs --wait", note: "kept" }, control: { lan: false, note: "kept" } }));
  const response = await put({ dispatch: { maxConcurrent: 2, claudeIdleMinutes: 5, directReportMinutes: 60, codexResultCommand: "node custom-wrapper.mjs --wait" }, control: { lan: true } });
  assert.equal(response.status, 200);
  const view = await response.json() as SettingsView;
  assert.equal(view.editable.dispatch.maxConcurrent, 2);
  assert.equal(view.editable.dispatch.retry, 2);
  assert.equal(view.editable.dispatch.claudeIdleMinutes, 5);
  assert.equal(view.editable.dispatch.directReportMinutes, 60);
  assert.equal(view.editable.dispatch.codexResultCommand, "node custom-wrapper.mjs --wait");
  assert.equal(Object.hasOwn(view.editable, "control"), false);
  assert.equal(spy.settings.at(-1)?.claudeIdleMinutes, 5);
  assert.deepEqual(idleSettings, [15, 5]);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved.dispatch, { maxConcurrent: 2, retry: 2, claudeIdleMinutes: 5, directReportMinutes: 60, codexResultCommand: "node custom-wrapper.mjs --wait", note: "kept" });
  assert.deepEqual(saved.control, { lan: true, note: "kept" });
  const prior = await readFile(path, "utf8");
  for (const body of [{ dispatch: { maxConcurrent: -1 } }, { dispatch: { retry: 0.5 } }, { dispatch: { claudeIdleMinutes: 0 } }, { dispatch: { directReportMinutes: 0 } }, { dispatch: { directReportMinutes: 1.5 } }, { dispatch: { codexResultCommand: "line one\nline two" } }, { control: { lan: "yes" } }, { dispatch: { extra: 1 } }, { control: { extra: true } }]) {
    const invalid = await put(body);
    assert.equal(invalid.status, 400);
    assert.equal(await readFile(path, "utf8"), prior);
  }
  assert.equal((await put({ dispatch: { retry: 0 } })).status, 200);
  assert.equal((await loadConfig({ AGENTHUB_CONFIG: path })).dispatch?.retry, 0);
  assert.ok(server.jobs);
});

test("Codex approval defaults can be edited, preserved and cleared at runtime", async t => {
  const { put, path } = await hub(t);
  const approvalPolicy = { granular: { sandbox_approval: false, rules: true, mcp_elicitations: true, request_permissions: false, skill_approval: false } };
  const saved = await put({ dispatch: { codex: { approvalPolicy } } });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json() as SettingsView).editable.dispatch.codex.approvalPolicy, approvalPolicy);
  assert.deepEqual((await loadConfig({ AGENTHUB_CONFIG: path })).dispatch?.codex?.approvalPolicy, approvalPolicy);
  const preserved = await put({ dispatch: { retry: 0 } });
  assert.equal(preserved.status, 200);
  assert.deepEqual((await preserved.json() as SettingsView).editable.dispatch.codex.approvalPolicy, approvalPolicy);
  const prior = await readFile(path, "utf8");
  for (const codex of [null, [], { approvalPolicy: "ask-rules" }, { approvalPolicy: { granular: { rules: true } } }, { approvalPolicy: { ...approvalPolicy, extra: true } }, { extra: true }]) {
    assert.equal((await put({ dispatch: { codex } })).status, 400);
    assert.equal(await readFile(path, "utf8"), prior);
  }
  const cleared = await put({ dispatch: { codex: {} } });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json() as SettingsView).editable.dispatch.codex.approvalPolicy, undefined);
  assert.equal((await loadConfig({ AGENTHUB_CONFIG: path })).dispatch?.codex?.approvalPolicy, undefined);
});

test("Codex sandbox and approval defaults can be edited independently and cleared together", async t => {
  const { put, path } = await hub(t);
  const saved = await put({ dispatch: { codex: { sandbox: "workspace-write", approvalPolicy: "on-request" } } });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json() as SettingsView).editable.dispatch.codex, { sandbox: "workspace-write", approvalPolicy: "on-request" });
  assert.equal((await loadConfig({ AGENTHUB_CONFIG: path })).dispatch?.codex?.sandbox, "workspace-write");
  const changed = await put({ dispatch: { codex: { sandbox: "read-only" } } });
  assert.equal(changed.status, 200);
  assert.deepEqual((await changed.json() as SettingsView).editable.dispatch.codex, { sandbox: "read-only", approvalPolicy: "on-request" });
  const approval = await put({ dispatch: { codex: { approvalPolicy: "never" } } });
  assert.equal(approval.status, 200);
  assert.deepEqual((await approval.json() as SettingsView).editable.dispatch.codex, { sandbox: "read-only", approvalPolicy: "never" });
  const preserved = await put({ dispatch: { retry: 0 } });
  assert.equal(preserved.status, 200);
  assert.equal((await preserved.json() as SettingsView).editable.dispatch.codex.sandbox, "read-only");
  const prior = await readFile(path, "utf8");
  for (const sandbox of [null, [], {}, "workspaceWrite", "workspace-write ", true]) {
    const invalid = await put({ dispatch: { codex: { sandbox } } });
    assert.equal(invalid.status, 400);
    assert.ok((await invalid.json() as { fields: Record<string, string> }).fields["dispatch.codex.sandbox"]);
    assert.equal(await readFile(path, "utf8"), prior);
  }
  const cleared = await put({ dispatch: { codex: {} } });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await cleared.json() as SettingsView).editable.dispatch.codex, {});
  assert.deepEqual((await loadConfig({ AGENTHUB_CONFIG: path })).dispatch?.codex, {});
});

const NEW_TOKEN = "new-peer-secret-91c0de";
const ROTATED_TOKEN = "rotated-peer-secret-55aa10";

/** A minimal peer hub: answers health and sessions for one token and records every request. */
async function stubPeer(t: import("node:test").TestContext, token: string) {
  const requests: { path: string; token: string }[] = [];
  const streams = new Set<ServerResponse>();
  const state = { token };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const seen = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    requests.push({ path: req.url ?? "", token: seen });
    if (seen !== state.token) { res.writeHead(401, { "content-type": "application/json" }); res.end('{"error":"unauthorized"}'); return; }
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/api/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, machine: "stub", hostname: "stub-host", os: "linux", device: "portable" })); return; }
    if (path === "/api/sessions") { res.writeHead(200, { "content-type": "application/json" }); res.end("[]"); return; }
    if (path === "/api/sessions/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": open\n\n");
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { for (const res of streams) res.destroy(); server.closeAllConnections(); server.close(() => done()); }));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests, streams, state };
}

async function until(predicate: () => boolean | Promise<boolean>, message: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!await predicate()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise(done => setTimeout(done, 25));
  }
}

const machinesOf = async (url: string) => await (await fetch(`${url}/api/machines`)).json() as MachineMeta[];

test("peers can be added, edited, disabled and deleted without returning tokens", async t => {
  const { put, path, url } = await hub(t);
  const add = await put({ peers: [{ _action: "add", name: "peer-b", url: "http://127.0.0.1:9/", token: NEW_TOKEN, label: "Build box" }] });
  assert.equal(add.status, 200);
  const addText = await add.text();
  assertNoSecrets(addText);
  assert.ok(!addText.includes(NEW_TOKEN));
  const view = JSON.parse(addText) as SettingsView;
  assert.deepEqual(view.peers.find(peer => peer.name === "peer-b"), { name: "peer-b", label: "Build box", color: "", icon: "", url: "http://127.0.0.1:9/", tokenSet: true, enabled: true, envOverridden: false });
  assert.equal((await machinesOf(url)).find(machine => machine.name === "peer-b")?.color, "purple");
  let saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved.peers[1], { name: "peer-b", url: "http://127.0.0.1:9/", token: NEW_TOKEN, label: "Build box" });

  // An empty token keeps the stored one; URL and label change.
  const edit = await put({ peers: [{ name: "peer-b", url: "http://127.0.0.1:10/", token: "", label: "" }] });
  assert.equal(edit.status, 200);
  assert.ok(!(await edit.text()).includes(NEW_TOKEN));
  saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved.peers[1], { name: "peer-b", url: "http://127.0.0.1:10/", token: NEW_TOKEN });
  assert.equal((await put({ peers: [{ name: "peer-b", token: ROTATED_TOKEN }] })).status, 200);
  assert.equal(JSON.parse(await readFile(path, "utf8")).peers[1].token, ROTATED_TOKEN);

  const disable = await put({ peers: [{ name: "peer-b", enabled: false }] });
  assert.equal(disable.status, 200);
  assert.equal((await disable.json() as SettingsView).peers[1]?.enabled, false);
  assert.equal(JSON.parse(await readFile(path, "utf8")).peers[1].enabled, false);
  const disabled = (await machinesOf(url)).find(machine => machine.name === "peer-b");
  assert.equal(disabled?.disabled, true);
  assert.equal(disabled?.error, undefined);
  assert.equal((await put({ peers: [{ name: "peer-b", enabled: true }] })).status, 200);
  assert.equal("enabled" in JSON.parse(await readFile(path, "utf8")).peers[1], false);

  let response!: Response;
  const frames = await metadataFrames(url, ["machine_removed"], async () => { response = await put({ peers: [{ _action: "delete", name: "peer-b" }] }); });
  assert.equal(response.status, 200);
  assertNoSecrets(JSON.stringify(frames));
  assert.deepEqual(frames.find(frame => frame.type === "machine_removed")?.data, { name: "peer-b" });
  saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved.peers, original.peers);
  assert.deepEqual(saved.customKey, original.customKey);
  assert.equal((await machinesOf(url)).some(machine => machine.name === "peer-b"), false);
  for (const text of [await (await fetch(`${url}/api/system/settings`)).text(), JSON.stringify(await machinesOf(url))]) {
    assertNoSecrets(text);
    assert.ok(!text.includes(NEW_TOKEN) && !text.includes(ROTATED_TOKEN));
  }
});

test("invalid peer additions return field errors and leave the file untouched", async t => {
  const { put, path } = await hub(t);
  const cases: [Record<string, unknown>, string[]][] = [
    [{ _action: "add", name: "peer-a", url: "http://127.0.0.1:9/", token: "x" }, ["peers.peer-a.name"]],
    [{ _action: "add", name: "local", url: "http://127.0.0.1:9/", token: "x" }, ["peers.local.name"]],
    [{ _action: "add", name: "bad:name", url: "ftp://host/", token: "" }, ["peers.bad:name.name", "peers.bad:name.url", "peers.bad:name.token"]],
    [{ _action: "add", name: "creds", url: `http://user:${NEW_TOKEN}@127.0.0.1:9/`, token: "x" }, ["peers.creds.url"]],
    [{ _action: "add", name: "", url: "nope", token: "x" }, ["peers..url"]],
    [{ name: "peer-a", url: "not a url" }, ["peers.peer-a.url"]],
    [{ name: "peer-a", rename: "other" }, ["peers.peer-a"]],
  ];
  for (const [peer, fields] of cases) {
    const response = await put({ peers: [peer] });
    assert.equal(response.status, 400, JSON.stringify(peer));
    const text = await response.text();
    assert.ok(!text.includes(NEW_TOKEN), "errors must not echo a token");
    const body = JSON.parse(text) as { fields: Record<string, string> };
    for (const field of fields) assert.ok(body.fields[field], `${field} in ${JSON.stringify(body.fields)}`);
  }
  assert.equal(await readFile(path, "utf8"), originalText);
});

test("a peer added without a name is named after its URL host, suffixed when taken", async t => {
  const { put, path } = await hub(t);
  for (const port of [9, 10]) assert.equal((await put({ peers: [{ _action: "add", name: "", url: `http://127.0.0.1:${port}/`, token: "x" }] })).status, 200);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved.peers.slice(1).map((peer: { name: string }) => peer.name), ["127.0.0.1", "127.0.0.1-2"]);
});

test("peer polling starts, follows token changes and stops live", async t => {
  const stub = await stubPeer(t, NEW_TOKEN);
  const { put, url, server } = await hub(t, [], JSON.stringify({ ...original, peers: [] }));
  // An open metadata stream starts following a peer added after it connected.
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(`${url}/api/sessions/stream`, { signal: controller.signal });
  assert.equal(stream.status, 200);

  assert.equal((await put({ peers: [{ _action: "add", name: "stub", url: stub.url, token: NEW_TOKEN }] })).status, 200);
  await until(async () => (await machinesOf(url)).find(machine => machine.name === "stub")?.online === true, "added peer is polled");
  await until(() => stub.streams.size === 1, "open streams follow the added peer");
  const stubMachine = (await machinesOf(url)).find(machine => machine.name === "stub");
  assert.deepEqual({ hostname: stubMachine?.hostname, os: stubMachine?.os, device: stubMachine?.device, icon: stubMachine?.icon }, { hostname: "stub-host", os: "linux", device: "portable", icon: "portable" });

  stub.state.token = ROTATED_TOKEN;
  assert.equal((await put({ peers: [{ name: "stub", token: ROTATED_TOKEN }] })).status, 200);
  stub.requests.length = 0;
  await server.peers.refresh();
  assert.ok(stub.requests.length > 0 && stub.requests.every(request => request.token === ROTATED_TOKEN), "new token is used without a restart");
  await until(() => stub.streams.size === 1 && stub.requests.some(request => request.path.startsWith("/api/sessions/stream")), "stream reconnects with the new token");

  assert.equal((await put({ peers: [{ name: "stub", enabled: false }] })).status, 200);
  await until(() => stub.streams.size === 0, "disabling closes the stream");
  stub.requests.length = 0;
  await server.peers.refresh();
  await new Promise(done => setTimeout(done, 100));
  assert.deepEqual(stub.requests, [], "disabled peers are not polled");
  const disabled = (await machinesOf(url)).find(machine => machine.name === "stub");
  assert.equal(disabled?.disabled, true);
  assert.equal(disabled?.online, false);

  assert.equal((await put({ peers: [{ name: "stub", enabled: true }] })).status, 200);
  await until(() => stub.streams.size === 1, "re-enabling resumes following");
  assert.equal((await put({ peers: [{ _action: "delete", name: "stub" }] })).status, 200);
  await until(() => stub.streams.size === 0, "deleting stops following");
  stub.requests.length = 0;
  await server.peers.refresh();
  assert.deepEqual(stub.requests, []);
});

test("peer errors carry a category for localized display", async t => {
  const closed = createServer();
  await new Promise<void>(done => closed.listen(0, "127.0.0.1", done));
  const port = (closed.address() as { port: number }).port;
  await new Promise<void>(done => closed.close(() => done()));
  const stub = await stubPeer(t, NEW_TOKEN);
  const peers = new PeerManager([{ name: "gone", url: `http://127.0.0.1:${port}/`, token: NEW_TOKEN }, { name: "wrong", url: stub.url, token: ROTATED_TOKEN }]);
  await peers.refresh();
  const [gone, wrong] = peers.machines();
  assert.equal(gone?.errorCategory, "refused");
  assert.equal(wrong?.errorCategory, "unauthorized");
  assert.ok(!JSON.stringify(peers.machines()).includes(NEW_TOKEN) && !JSON.stringify(peers.machines()).includes(ROTATED_TOKEN));
  assert.equal(categorizeError(new DOMException("The operation was aborted due to timeout", "TimeoutError")), "timeout");
  assert.equal(categorizeError(new Error("Unexpected token < in JSON")), "bad_response");
});

test("test-connection endpoint authenticates LAN clients, uses the stored token and never returns it", async t => {
  const stub = await stubPeer(t, PEER_TOKEN);
  const { url, lanUrl } = await hub(t, [], JSON.stringify({ ...original, peers: [{ name: "peer-a", url: stub.url, token: PEER_TOKEN }] }));
  const probe = async (base: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/api/system/peers/test`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const text = await response.text();
    assertNoSecrets(text);
    assert.ok(!text.includes(NEW_TOKEN));
    return { status: response.status, body: JSON.parse(text) as PeerTestResult & { error?: string } };
  };
  const stored = await probe(url, { url: stub.url, token: "", name: "peer-a" });
  assert.equal(stored.status, 200);
  assert.deepEqual({ ok: stored.body.ok, category: stored.body.category }, { ok: true, category: "ok" });
  assert.equal(stub.requests.at(-1)?.token, PEER_TOKEN);
  const wrong = await probe(url, { url: stub.url, token: NEW_TOKEN });
  assert.deepEqual({ ok: wrong.body.ok, category: wrong.body.category }, { ok: false, category: "unauthorized" });
  const missing = await probe(url, { url: stub.url, token: "" });
  assert.equal(missing.body.category, "unauthorized");
  const closed = await probe(url, { url: "http://127.0.0.1:9/", token: NEW_TOKEN });
  assert.equal(closed.body.ok, false);
  assert.ok(["refused", "timeout"].includes(closed.body.category));
  assert.equal((await probe(url, { url: `http://u:${NEW_TOKEN}@127.0.0.1:9/`, token: "x" })).status, 400);
  const before = stub.requests.length;
  assert.equal((await probe(lanUrl, { url: stub.url, token: "", name: "peer-a" })).status, 401);
  assert.equal(stub.requests.length, before);
  const lan = await probe(lanUrl, { url: stub.url, token: "", name: "peer-a" }, { authorization: `Bearer ${LAN_TOKEN}` });
  assert.equal(lan.status, 200);
  assert.equal(lan.body.ok, true);
  assert.equal(stub.requests.at(-1)?.token, PEER_TOKEN);
});
