import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { request } from "node:http";

// These scripts also run as standalone copies in the runtime bin directory.
function readEnv(name) {
  return process.env[`AGENTHUB_${name}`] ?? process.env[`WHEELHOUSE_${name}`] ?? process.env[`AGENT_HUB_${name}`];
}
function agenthubHome() {
  const override = readEnv("HOME");
  if (override !== undefined) return override;
  const home = join(homedir(), ".agenthub");
  return [home, join(homedir(), ".wheelhouse"), join(homedir(), ".agent-hub")].find(existsSync) ?? home;
}


// Opt-in integration check against this machine's configured, read-only sources.
// Keeps its config, runtime file, databases, logs and report in a temporary folder.
const root = await mkdtemp(join(tmpdir(), "agenthub-t9-"));
const config = JSON.parse((await readFile(resolve(readEnv("CONFIG") ?? (["agenthub.config.json", "wheelhouse.config.json", "agent-hub.config.json"].find(existsSync) ?? "agenthub.config.json")), "utf8")).replace(/^\uFEFF/, ""));
delete config.lan;
config.port = 0;
config.database = join(root, "data", "agenthub.sqlite");
await mkdir(join(root, "data"));
// A fresh empty file avoids adopting a legacy global Codex cursor database.
await writeFile(join(root, "data", "codex.sqlite"), "");
for (const [kind, options] of Object.entries(config.sources)) {
  if (!options) continue;
  const isolated = options === true ? {} : { ...options };
  if (kind === "claude") {
    const spool = isolated.spoolPath ?? join(agenthubHome(), "spool", "claude-hooks.jsonl");
    const snapshot = join(root, "claude-hooks.jsonl");
    try { await copyFile(spool, snapshot); } catch (error) { if (error.code !== "ENOENT") throw error; }
    Object.assign(isolated, { dataDir: join(root, "data"), spoolPath: snapshot });
  }
  if (kind === "codex") {
    isolated.statePath = join(root, "data", "codex.sqlite");
    isolated.appServer = { ...isolated.appServer, autoStart: false };
  }
  config.sources[kind] = isolated;
}
const configPath = join(root, "config.json");
await writeFile(configPath, JSON.stringify(config, null, 2));
const hubLog = join(root, "hub.log");
const log = createWriteStream(hubLog);
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("AGENTHUB_") || key.startsWith("WHEELHOUSE_") || key.startsWith("AGENT_HUB_")) delete env[key];
Object.assign(env, { AGENTHUB_CONFIG: configPath, AGENTHUB_HOME: join(root, "runtime") });
const child = spawn(process.execPath, ["src/main.ts"], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
child.stdout.pipe(log, { end: false });
child.stderr.pipe(log, { end: false });
let childExit;
const exited = new Promise(resolve => child.once("exit", (code, signal) => { childExit = { code, signal }; resolve(); }));
console.error(JSON.stringify({ root, hubLog, pid: child.pid }));
let client;
let transport;
const report = { root, hubLog, pid: child.pid, url: "", sampledSessions: [], counts: {}, leftovers: [], mcp: [], mcpHttpStatuses: [], security: [] };

async function get(path) {
  const response = await fetch(new URL(path, report.url), { signal: AbortSignal.timeout(120000) });
  assert.equal(response.status, 200, path);
  return response.json();
}
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
  assert.ok(!result.isError, JSON.stringify(result));
  const content = result.content.filter(item => item.type === "text").map(item => item.text).join("");
  assert.ok(content.length <= 24000, `${name} exceeded serialized text budget`);
  const data = JSON.parse(content);
  const fields = name === "get_session" ? data.events.map(event => event.text ?? event.output ?? event.input ?? "").join("") : data.output ?? "";
  const measurement = { tool: name, args, characters: content.length, bytes: Buffer.byteLength(content), truncated: fields.includes("[truncated]") };
  if (data.events) Object.assign(measurement, { events: data.events.length, nextCursor: data.nextCursor, hasMore: data.hasMore });
  if (data.sessions) Object.assign(measurement, { sessions: data.sessions.length, total: data.total, nextOffset: data.nextOffset, hasMore: data.hasMore });
  if (name === "tail_output") Object.assign(measurement, { nextCursor: data.nextCursor, olderEventsOmitted: data.olderEventsOmitted, lines: data.output.split("\n").length });
  if (name === "wait_for") Object.assign(measurement, { matched: data.matched, timedOut: data.timedOut });
  report.mcp.push(measurement);
  return data;
}

try {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    assert.equal(childExit, undefined, `Hub exited. Read ${hubLog}`);
    try {
      const runtime = JSON.parse(await readFile(join(root, "runtime", "hub.json"), "utf8"));
      report.url = `http://127.0.0.1:${runtime.port}`;
      const health = await get("/api/health");
      if (health.sources.every(source => source.state === "ready")) break;
      assert.ok(!health.sources.some(source => source.state === "error"), JSON.stringify(health));
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof TypeError)) throw error;
    }
    await delay(250);
  }
  const health = await get("/api/health");
  assert.ok(health.sources.every(source => source.state === "ready"), JSON.stringify(health));
  report.health = health;
  const sessions = await get("/api/sessions");
  const newest = sessions.filter(session => ["claude", "codex"].includes(session.kind))
    .sort((a, b) => Date.parse(b.updatedAt || b.startedAt || "") - Date.parse(a.updatedAt || a.startedAt || "")).slice(0, 50);
  const sampled = new Map();
  for (const session of newest) {
    const path = `/api/sessions/${encodeURIComponent(session.sessionId)}/events`;
    const tail = await get(`${path}?tail=1&limit=1`);
    const lastSeq = tail.items.at(-1)?.seq ?? 0;
    const counts = report.counts[session.kind] ??= { sessions: 0, userMessages: 0, injected: {}, remainingPrefix: 0 };
    counts.sessions++;
    let cursor = 0;
    let eventCount = 0;
    let longSeq;
    while (cursor < lastSeq) {
      const page = await get(`${path}?since=${cursor}&limit=500`);
      assert.ok(page.items.length && page.nextCursor > cursor, "History cursor stalled");
      for (const event of page.items.filter(event => event.seq <= lastSeq)) {
        eventCount++;
        if (longSeq === undefined && (event.text?.length > 1500 || event.output?.length > 1500)) longSeq = cursor;
        if (event.type !== "message" || event.role !== "user") continue;
        counts.userMessages++;
        if (event.injected) counts.injected[event.injected.kind] = (counts.injected[event.injected.kind] ?? 0) + 1;
        else if (/^[<#]/.test(event.text.trimStart())) {
          counts.remainingPrefix++;
          report.leftovers.push({ kind: session.kind, id: session.sessionId, seq: event.seq, first60: event.text.trimStart().slice(0, 60) });
        }
      }
      cursor = page.nextCursor;
    }
    const sample = { id: session.sessionId, kind: session.kind, status: session.status, events: eventCount, lastSeq, longSeq };
    sampled.set(session.sessionId, sample);
    report.sampledSessions.push(sample);
    console.error(`Scanned ${report.sampledSessions.length}/50 ${session.kind} ${eventCount} events`);
  }
  report.leftoverCount = report.leftovers.length;
  report.leftovers = report.leftovers.slice(0, 10);
  client = new Client({ name: "agenthub-real-data-check", version: "1.0.0" });
  transport = new StreamableHTTPClientTransport(new URL("/mcp", report.url), {
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      report.mcpHttpStatuses.push({ method: init?.method ?? "GET", status: response.status });
      return response;
    },
  });
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ["get_session", "list_sessions", "tail_output", "wait_for"]);
  for (const kind of ["claude", "codex"]) {
    const candidates = [...sampled.values()].filter(session => session.kind === kind && session.id.startsWith(`${config.machine}:`));
    assert.ok(candidates.length, `No real ${kind} session in newest 50`);
    const chosen = candidates.sort((a, b) => b.lastSeq - a.lastSeq)[0];
    const filters = { kind, machine: config.machine, limit: 2 };
    const listed = await call("list_sessions", filters);
    assert.ok(listed.sessions.every(session => session.kind === kind && session.machine === config.machine));
    const nextList = await call("list_sessions", { ...filters, offset: listed.nextOffset });
    assert.ok(nextList.sessions.every(session => !listed.sessions.some(previous => previous.id === session.id)));
    const status = await call("list_sessions", { ...filters, status: chosen.status });
    assert.ok(status.sessions.every(session => session.status === chosen.status));
    const first = await call("get_session", { id: chosen.id, since: 0, limit: 100 });
    assert.ok(first.events.length && first.hasMore && first.nextCursor > 0);
    const second = await call("get_session", { id: chosen.id, since: first.nextCursor, limit: 3 });
    assert.ok(second.events.length <= 3 && second.events.every(event => event.seq > first.nextCursor));
    const httpFirst = await get(`/api/sessions/${encodeURIComponent(chosen.id)}/events?since=0&limit=100`);
    assert.deepEqual(first.events.map(event => event.seq), httpFirst.items.slice(0, first.events.length).map(event => event.seq));
    const httpSecond = await get(`/api/sessions/${encodeURIComponent(chosen.id)}/events?since=${first.nextCursor}&limit=3`);
    assert.deepEqual(second.events.map(event => event.seq), httpSecond.items.map(event => event.seq));
    const long = candidates.find(session => session.longSeq !== undefined);
    if (long) {
      await call("get_session", { id: long.id, since: long.longSeq, limit: 100 });
      assert.equal(report.mcp.at(-1).truncated, true, "Long fields need a visible truncation marker");
    }
    const tail = await call("tail_output", { id: chosen.id, lines: 3 });
    assert.ok(tail.output.split("\n").length <= 3);
    assert.ok(tail.nextCursor >= chosen.lastSeq);
    await call("tail_output", { id: chosen.id, lines: 200 });
    assert.equal((await call("wait_for", { id: chosen.id, status: "waiting_approval", timeoutSec: 0.2 })).timedOut, true);
    await call("wait_for", { id: chosen.id, status: (await get(`/api/sessions/${encodeURIComponent(chosen.id)}`)).status, timeoutSec: 0.2 });
  }
  const listedAll = await call("list_sessions", { limit: 100 });
  assert.equal(listedAll.total, (await get("/api/sessions")).length);
  report.machines = listedAll.machines;
  for (const headers of [{ Host: "evil.example" }, { Origin: "http://evil.example" }, { Host: "evil.example", Origin: "http://evil.example" }]) {
    const probe = await new Promise((resolve, reject) => {
      const req = request(new URL("/api/health", report.url), { headers }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ headers, status: res.statusCode, body }));
      });
      req.on("error", reject);
      req.end();
    });
    report.security.push(probe);
    assert.equal(probe.status, 403);
  }
  report.issues = [];
} finally {
  await client?.close();
  await transport?.close();
  child.kill("SIGTERM");
  const shutdownTimeout = new AbortController();
  await Promise.race([exited, delay(10000, undefined, { signal: shutdownTimeout.signal })]);
  shutdownTimeout.abort();
  if (childExit === undefined) { child.kill(); await exited; }
  log.end();
  await writeFile(join(root, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ reportPath: join(root, "report.json"), ...report }, null, 2));
}
