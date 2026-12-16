import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import type { LifecycleController } from "../src/core/lifecycle.ts";
import { isProcessAlive } from "../src/runtime-file.ts";
import { config } from "./helpers.ts";

async function withTimeout<T>(promise: Promise<T>, milliseconds = 15000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out waiting for hub lifecycle")), milliseconds);
    })]);
  } finally { clearTimeout(timer!); }
}

function lanHost(): string {
  return Object.values(networkInterfaces()).flat().find(item => item?.family === "IPv4" && !item.internal)?.address ?? "127.0.0.1";
}

async function freePort(host = "127.0.0.1"): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, host, resolve); });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

async function temporaryHub(t: TestContext, lifecycle?: LifecycleController) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-lifecycle-http-"));
  const host = lanHost();
  const options = config({ database: join(root, "hub.sqlite"), lan: { listen: `${host}:0`, token: "test-token" }, control: { lan: false } });
  const store = new HubStore(options.database);
  const server = new HubHttpServer(store, options, undefined, undefined, lifecycle);
  const address = await server.listen();
  t.after(async () => { await server.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { server, store, url: `http://127.0.0.1:${address.port}`, lanUrl: `http://${host}:${address.lanPort}` };
}

test("authenticated LAN lifecycle requests run on the hub and reject cross-origin writes", async t => {
  let executions = 0;
  let requested = false;
  const lifecycle = {
    restartAvailable: true,
    request: (action: "restart" | "shutdown") => {
      if (requested) return undefined;
      requested = true;
      return { state: action === "restart" ? "restarting" as const : "shutting-down" as const, logs: { stdout: "out", stderr: "err" } };
    },
    execute: async () => { executions++; },
  } as unknown as LifecycleController;
  const hub = await temporaryHub(t, lifecycle);

  const get = await fetch(`${hub.url}/api/system/restart`);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");

  const crossOrigin = await fetch(`${hub.url}/api/system/restart`, { method: "POST", headers: { origin: "https://attacker.invalid" } });
  assert.equal(crossOrigin.status, 403);

  const headers = { authorization: "Bearer test-token" };
  for (const action of ["restart", "shutdown"]) {
    const url = `${hub.lanUrl}/api/system/${action}`;
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await fetch(url + "?token=test-token", { method: "POST" })).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: { ...headers, origin: "https://attacker.invalid" } })).status, 403);
  }
  assert.equal(requested, false);
  const accepted = await fetch(`${hub.lanUrl}/api/system/restart`, { method: "POST", headers: { ...headers, origin: hub.lanUrl } });
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { state: "restarting", logs: { stdout: "out", stderr: "err" } });
  const duplicate = await fetch(`${hub.url}/api/system/shutdown`, { method: "POST" });
  assert.equal(duplicate.status, 409);
  requested = false;
  const shutdown = await fetch(`${hub.lanUrl}/api/system/shutdown`, { method: "POST", headers });
  assert.equal(shutdown.status, 202);
  assert.equal((await shutdown.json()).state, "shutting-down");
  await withTimeout((async () => { while (executions !== 2) await delay(5); })());
});

test("embedded hubs report lifecycle as unavailable and do not forward it to peers", async t => {
  let peerLifecycleRequests = 0;
  const peer = createHttpServer((req, res) => {
    if (req.url === "/api/system/restart" || req.url === "/api/system/shutdown") peerLifecycleRequests++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve, reject) => { peer.once("error", reject); peer.listen(0, "127.0.0.1", resolve); });
  const peerPort = (peer.address() as { port: number }).port;
  const root = await mkdtemp(join(tmpdir(), "agenthub-lifecycle-peer-"));
  const options = config({ database: join(root, "hub.sqlite"), peers: [{ name: "peer", url: `http://127.0.0.1:${peerPort}`, token: "secret" }] });
  const store = new HubStore(options.database);
  const server = new HubHttpServer(store, options);
  const { port } = await server.listen();
  t.after(async () => {
    await server.close();
    store.close();
    peer.closeAllConnections();
    await new Promise<void>(resolve => peer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${port}/api/system/restart`, { method: "POST" });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "unavailable");
  assert.equal(peerLifecycleRequests, 0);
});

interface StartedHub {
  child: ChildProcess;
  output: () => string;
  exited: Promise<number | null>;
  ready(): Promise<{ pid: number; startedAt: string }>;
}

function launchHub(t: TestContext, env: NodeJS.ProcessEnv): StartedHub {
  const child = spawn(process.execPath, ["src/main.ts"], { cwd: process.cwd(), env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", chunk => { output += String(chunk); });
  child.stderr!.on("data", chunk => { output += String(chunk); });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  t.after(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(child.pid, "SIGTERM"); } catch { /* The test process may already have exited. */ }
      await Promise.race([exited, delay(3000)]);
      if (child.exitCode === null && child.signalCode === null) {
        try { process.kill(child.pid, "SIGKILL"); } catch { /* The test process may already have exited. */ }
        await Promise.race([exited, delay(3000)]);
      }
    }
  });
  return {
    child,
    output: () => output,
    exited,
    async ready() {
      return withTimeout((async () => {
        for (;;) {
          const response = await fetch(`http://127.0.0.1:${portFromEnv(env)}/api/health`).catch(() => undefined);
          if (response?.ok) return await response.json() as { pid: number; startedAt: string };
          if (child.exitCode !== null || child.signalCode !== null) throw new Error(output);
          await delay(25);
        }
      })());
    },
  };
}

function portFromEnv(env: NodeJS.ProcessEnv): number {
  return Number(env.AGENTHUB_PORT);
}

async function eventuallyHealth(port: number, previousPid?: number) {
  return withTimeout((async () => {
    for (;;) {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => undefined);
      if (response?.ok) {
        const health = await response.json() as { pid: number; startedAt: string };
        if (previousPid === undefined || health.pid !== previousPid) return health;
      }
      await delay(50);
    }
  })(), 30000);
}

test("a managed hub restarts and reconnects through the same authenticated LAN address before shutting down", { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-lifecycle-process-"));
  const ownedPids = new Set<number>();
  t.after(async () => {
    for (const pid of ownedPids) {
      if (!isProcessAlive(pid)) continue;
      try { process.kill(pid, "SIGTERM"); } catch { /* The test process may already have exited. */ }
      for (let attempt = 0; attempt < 50 && isProcessAlive(pid); attempt++) await delay(50);
      if (isProcessAlive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* The test process may already have exited. */ }
        for (let attempt = 0; attempt < 50 && isProcessAlive(pid); attempt++) await delay(50);
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  const port = await freePort();
  const host = lanHost();
  const lan = { listen: `${host}:${await freePort(host)}`, token: "managed-test-token" };
  const lanUrl = `http://${lan.listen}`;
  const headers = { authorization: `Bearer ${lan.token}` };
  const database = join(root, "database", "hub.sqlite");
  const home = join(root, "home");
  const configPath = join(root, "config.json");
  await writeFile(configPath, JSON.stringify(config({ machine: "lifecycle-test", port, lan, database, fake: false, sources: {} })));
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(?:AGENTHUB|WHEELHOUSE|AGENT_HUB)_/.test(name)) delete env[name];
  Object.assign(env, { AGENTHUB_CONFIG: configPath, AGENTHUB_HOME: home, AGENTHUB_PORT: String(port) });

  const first = launchHub(t, env);
  if (first.child.pid) ownedPids.add(first.child.pid);
  const initial = await first.ready();
  assert.equal(initial.pid, first.child.pid);
  const restart = await fetch(`${lanUrl}/api/system/restart`, { method: "POST", headers });
  assert.equal(restart.status, 202, first.output());
  const accepted = await restart.json() as { logs: { stdout: string; stderr: string } };
  assert.match(accepted.logs.stdout, /hub\.out\.log$/);
  assert.match(accepted.logs.stderr, /hub\.err\.log$/);
  assert.equal(await withTimeout(first.exited), 0, first.output());

  const replacement = await eventuallyHealth(port, initial.pid);
  ownedPids.add(replacement.pid);
  assert.equal((await fetch(`${lanUrl}/api/health`)).status, 401);
  const reconnected = await fetch(`${lanUrl}/api/health`, { headers }).then(response => response.json());
  assert.equal(reconnected.pid, replacement.pid);
  assert.notEqual(replacement.startedAt, initial.startedAt);
  const shutdown = await fetch(`${lanUrl}/api/system/shutdown`, { method: "POST", headers });
  assert.equal(shutdown.status, 202);
  const result = await shutdown.json() as { state: string };
  assert.equal(result.state, "shutting-down");
  await withTimeout((async () => {
    while (await fetch(`http://127.0.0.1:${port}/api/health`).then(response => response.ok).catch(() => false)) await delay(50);
  })());
  await withTimeout((async () => { while (isProcessAlive(replacement.pid)) await delay(50); })());
});
