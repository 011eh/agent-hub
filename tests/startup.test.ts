import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createServer, type Server } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "./helpers.ts";
import { ListenerError, describeListenerError } from "../src/http/listen-error.ts";
import { isProcessAlive, readRuntimeFile, runtimeFilePath, writeRuntimeFile, type HubRuntimeInfo } from "../src/runtime-file.ts";

async function within<T>(promise: Promise<T>, timeout = 12000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Hub test timed out")), timeout);
    })]);
  } finally { clearTimeout(timer!); }
}

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "hub-startup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const path = join(root, "config.json");
  await writeFile(path, JSON.stringify(config({ fake: false, machine: "startup-test" })));
  return { root, home, path, env: { AGENTHUB_HOME: home } };
}

function launch(t: TestContext, path: string, home: string, overrides: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:AGENTHUB|WHEELHOUSE|AGENT_HUB)_/.test(key)) delete env[key];
  Object.assign(env, { AGENTHUB_CONFIG: path, AGENTHUB_HOME: home }, overrides);
  // IPC invokes the real entrypoint's signal handler on Windows, where kill() terminates immediately.
  const script = `process.on("message", () => { process.disconnect(); process.emit("SIGTERM"); });
    process.channel.unref(); await import("./src/main.ts");`;
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], {
    cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  let closed = false;
  child.stdout!.on("data", chunk => { stdout += String(chunk); });
  child.stderr!.on("data", chunk => { stderr += String(chunk); });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => { closed = true; resolve(code); });
  });
  t.after(async () => {
    if (!closed) {
      child.kill();
      await within(exited);
    }
  });
  return {
    child, exited, get stdout() { return stdout; }, get stderr() { return stderr; },
    async ready() {
      await within((async () => {
        while (!stdout.includes("AgentHub listening at")) {
          assert.equal(closed, false, stdout + stderr);
          await delay(10);
        }
      })());
      return (await readRuntimeFile({ AGENTHUB_HOME: home }))!;
    },
    async stop() { child.send("stop"); return within(exited); },
  };
}

async function listen(t: TestContext, server: Server, host = "127.0.0.1", port = 0): Promise<number> {
  const sockets = new Set<import("node:net").Socket>();
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return (server.address() as { port: number }).port;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

function noStackTrace(output: string): void {
  assert.doesNotMatch(output, /\n\s+at |node:internal|throw er;|Unhandled 'error'/);
}

test("foreign TCP listener exits 1, identifies the port, and never starts sources", { timeout: 20000 }, async t => {
  const f = await workspace(t);
  const sourceDir = join(f.root, "source-data");
  await writeFile(f.path, JSON.stringify(config({ fake: false, sources: { claude: { projectsRoot: join(f.root, "projects"), dataDir: sourceDir } } })));
  const port = await listen(t, createServer());
  const hub = launch(t, f.path, f.home, { AGENTHUB_PORT: String(port) });
  assert.equal(await within(hub.exited), 1, hub.stdout + hub.stderr);
  assert.match(hub.stderr, new RegExp(`127\\.0\\.0\\.1:${port}.*already in use`));
  assert.match(hub.stderr, /"port" in agenthub.config.json or AGENTHUB_PORT/);
  if (process.platform === "win32") assert.match(hub.stderr, new RegExp(`pid ${process.pid} \\(node\\)`));
  noStackTrace(hub.stderr);
  assert.equal(await stat(sourceDir).catch(() => undefined), undefined);
  assert.equal(await readRuntimeFile(f.env), undefined);
});

test("a second hub exits 0 with health machine and pid and preserves the first runtime file", { timeout: 20000 }, async t => {
  const f = await workspace(t);
  const first = launch(t, f.path, f.home);
  const info = await first.ready();
  const dashboard = `http://localhost:${info.port}`;
  assert.ok(first.stdout.includes(`AgentHub listening at ${dashboard}`), first.stdout);
  const second = launch(t, f.path, f.home, { AGENTHUB_PORT: String(info.port) });
  assert.equal(await within(second.exited), 0, second.stderr);
  assert.equal(second.stdout.trim(), `AgentHub is already running at ${dashboard} (machine startup-test, pid ${first.child.pid})`);
  assert.equal(second.stderr, "");
  assert.equal((await readRuntimeFile(f.env))?.pid, first.child.pid);
  const health = await fetch(`${dashboard}/api/health`).then(response => response.json());
  assert.equal(health.pid, first.child.pid);
  assert.equal(await first.stop(), 0);
});

test("a second hub on the same database leaves running jobs alone", { timeout: 20000 }, async t => {
  const f = await workspace(t);
  await writeFile(f.path, JSON.stringify(config({ fake: false, machine: "startup-test", database: join(f.root, "hub.sqlite") })));
  const first = launch(t, f.path, f.home);
  const info = await first.ready();
  const db = new DatabaseSync(join(f.root, "hub.sqlite"));
  const body = { id: "probe-job", kind: "codex", state: "running", prompt: "p", attempts: 1, createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
  db.prepare("insert into jobs (id, state, body) values (?, ?, ?)").run(body.id, body.state, JSON.stringify(body));
  const second = launch(t, f.path, f.home, { AGENTHUB_PORT: String(info.port) });
  assert.equal(await within(second.exited), 0, second.stderr);
  const row = db.prepare("select state, body from jobs where id = ?").get(body.id) as { state: string; body: string };
  db.close();
  assert.equal(row.state, "running");
  assert.equal(JSON.parse(row.body).error, undefined);
  assert.equal(await first.stop(), 0);
});
test("a foreign HTTP health shape is rejected", { timeout: 20000 }, async t => {
  const f = await workspace(t);
  const port = await listen(t, createHttpServer((_req, res) => res.end(JSON.stringify({ ok: true, machine: "foreign", sources: {} }))));
  const hub = launch(t, f.path, f.home, { AGENTHUB_PORT: String(port) });
  assert.equal(await within(hub.exited), 1);
  assert.match(hub.stderr, /already in use/);
  assert.doesNotMatch(hub.stdout, /already running/);
  noStackTrace(hub.stderr);
});

test("LAN conflict exits 1, closes the local listener, and never starts sources", { timeout: 20000 }, async t => {
  const f = await workspace(t);
  const port = await freePort();
  const lanPort = await listen(t, createServer(), "0.0.0.0");
  const sourceDir = join(f.root, "source-data");
  await writeFile(f.path, JSON.stringify(config({ fake: false, port, lan: { listen: `0.0.0.0:${lanPort}`, token: "secret" }, sources: {
    claude: { projectsRoot: join(f.root, "projects"), dataDir: sourceDir },
  } })));
  const hub = launch(t, f.path, f.home);
  assert.equal(await within(hub.exited), 1, hub.stdout + hub.stderr);
  assert.match(hub.stderr, new RegExp(`LAN listener at 0\\.0\\.0\\.0:${lanPort}`));
  assert.match(hub.stderr, /"lan.listen" in agenthub.config.json or AGENTHUB_LAN_LISTEN/);
  noStackTrace(hub.stderr);
  assert.equal(await readRuntimeFile(f.env), undefined);
  assert.equal(await stat(sourceDir).catch(() => undefined), undefined);
  await listen(t, createServer(), "127.0.0.1", port);
});

test("LAN conflict with an existing hub still exits 1 and closes the local listener", { timeout: 20000 }, async t => {
  const f = await workspace(t);
  const first = launch(t, f.path, f.home);
  const info = await first.ready();
  const port = await freePort();
  const second = launch(t, f.path, f.home, { AGENTHUB_PORT: String(port), AGENTHUB_LAN_LISTEN: `127.0.0.1:${info.port}`, AGENTHUB_LAN_TOKEN: "secret" });
  assert.equal(await within(second.exited), 1);
  assert.match(second.stderr, /LAN listener.*AgentHub is already running/);
  await listen(t, createServer(), "127.0.0.1", port);
  assert.equal((await readRuntimeFile(f.env))?.pid, first.child.pid);
  assert.equal(await first.stop(), 0);
});

test("EACCES diagnostics explain system reservations for both listeners", async () => {
  for (const lan of [false, true]) {
    const error = new ListenerError(Object.assign(new Error("listen EACCES"), { code: "EACCES" }), "127.0.0.1", 12345, lan);
    const result = await describeListenerError(error);
    assert.equal(result.exitCode, 1);
    assert.match(result.message, /127.0.0.1:12345.*reserved by the system/);
    assert.match(result.message, /netsh int ipv4 show excludedportrange protocol=tcp/);
    assert.match(result.message, lan ? /lan.listen.*AGENTHUB_LAN_LISTEN/ : /"port".*AGENTHUB_PORT/);
    noStackTrace(result.message);
  }
});

test("runtime file replaces stale data, records actual ports, and is removed on graceful shutdown", { timeout: 20000 }, async t => {
  const f = await workspace(t);
  const dead = spawn(process.execPath, ["-e", ""], { windowsHide: true });
  const deadPid = dead.pid!;
  await new Promise<void>(resolve => dead.once("close", () => resolve()));
  assert.equal(isProcessAlive(deadPid), false);
  const stale: HubRuntimeInfo = { pid: deadPid, port: 12345, machine: "old", startedAt: new Date(0).toISOString(), version: "0.0.0" };
  await writeRuntimeFile(stale, f.env);
  const hub = launch(t, f.path, f.home, { AGENTHUB_LAN_LISTEN: "0.0.0.0:0", AGENTHUB_LAN_TOKEN: "secret" });
  const info = await hub.ready();
  assert.equal(info.pid, hub.child.pid);
  assert.ok(info.port > 0);
  assert.match(info.lanListen!, /^0\.0\.0\.0:[1-9]\d*$/);
  assert.equal(info.machine, "startup-test");
  assert.ok(Number.isFinite(Date.parse(info.startedAt)));
  assert.equal(info.version, JSON.parse(await readFile("package.json", "utf8")).version);
  assert.deepEqual(await readdir(f.home), ["hub.json"]);
  assert.equal(await hub.stop(), 0);
  assert.equal(await stat(runtimeFilePath(f.env)).catch(() => undefined), undefined);
});

test("graceful shutdown preserves runtime metadata replaced by another pid", { timeout: 20000 }, async t => {
  const f = await workspace(t);
  const hub = launch(t, f.path, f.home);
  const info = await hub.ready();
  const replacement = { ...info, pid: process.pid, machine: "replacement" };
  await writeRuntimeFile(replacement, f.env);
  assert.equal(await hub.stop(), 0);
  assert.deepEqual(await readRuntimeFile(f.env), replacement);
});

test("runtime file write failure closes the listener and leaves sources stopped", { timeout: 20000 }, async t => {
  const f = await workspace(t);
  await mkdir(f.home);
  await mkdir(join(f.home, "hub.json"));
  const port = await freePort();
  const hub = launch(t, f.path, f.home, { AGENTHUB_PORT: String(port) });
  assert.equal(await within(hub.exited), 1);
  assert.match(hub.stderr, /AgentHub failed to start/);
  noStackTrace(hub.stderr);
  assert.deepEqual(await readdir(f.home), ["hub.json"]);
  await listen(t, createServer(), "127.0.0.1", port);
});

test("runtime file rejects malformed content and invalid process IDs", async t => {
  const f = await workspace(t);
  await mkdir(f.home);
  await writeFile(runtimeFilePath(f.env), "invalid");
  assert.equal(await readRuntimeFile(f.env), undefined);
  for (const pid of [0, -1, 1.5]) assert.equal(isProcessAlive(pid), false);
});
