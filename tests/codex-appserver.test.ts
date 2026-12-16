import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, createServer } from "node:net";
import { CodexSource } from "../src/sources/codex/index.ts";
import { waitFor } from "./codex-support.ts";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function fakeCommand(root: string): Promise<string> {
  const script = join(root, "fake-app-server.mjs");
  await writeFile(script, `
import { createServer } from "node:http";
import { createHash } from "node:crypto";
const url = new URL(process.argv[2]);
const marker = process.argv[3];
await import("node:fs/promises").then(fs => fs.appendFile(marker, "spawn\\n"));
const server = createServer();
server.on("upgrade", (request, socket) => {
  const accept = createHash("sha1").update(String(request.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  socket.on("data", data => {
    let length = data[1] & 127;
    let start = 2;
    if (length === 126) { length = data.readUInt16BE(2); start = 4; }
    const mask = data.subarray(start, start + 4);
    start += 4;
    const payload = Buffer.from(data.subarray(start, start + length));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    let message;
    try { message = JSON.parse(payload.toString("utf8")); } catch { return; }
    const id = message.id;
    if (id === undefined) return;
    const body = message.method === "thread/list" ? JSON.stringify({ id, result: { data: [], nextCursor: null } }) : JSON.stringify({ id, result: {} });
    const bytes = Buffer.from(body);
    socket.write(Buffer.concat([Buffer.from([0x81, bytes.length]), bytes]));
  });
});
server.listen(Number(url.port), url.hostname);
`);
  return script;
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-appserver-"));
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const marker = join(root, "spawned.log");
  const script = await fakeCommand(root);
  const port = await freePort();
  return { root, sessions, marker, script, url: `ws://127.0.0.1:${port}` };
}

test("Codex source auto-starts a detached app-server and reports its pid", async t => {
  const f = await setup();
  const logs: string[] = [];
  const source = new CodexSource("test", { sessionsDir: f.sessions, statePath: join(f.root, "codex.sqlite"), appServerUrls: [f.url], appServer: { command: process.execPath, args: [f.script, f.url, f.marker] }, reconnectMs: 20, debug: message => logs.push(message) });
  t.after(async () => { await source.stop(); await rm(f.root, { recursive: true, force: true }); });
  await source.start(() => {});
  await waitFor(() => source.diagnostics()[0]?.connected === true);
  const health = source.diagnostics()[0]!;
  assert.equal(health.managed, true);
  assert.ok(health.pid);
  assert.equal((await readFile(f.marker, "utf8")).trim(), "spawn");
  assert.equal(logs.filter(line => line.includes("unavailable")).length, 1);
  assert.equal(logs.filter(line => line.includes("connected")).length, 1);
});

test("stopping the source closes the entire managed app-server tree", async t => {
  const f = await setup();
  const wrapper = join(f.root, "wrapper.mjs");
  await writeFile(wrapper, `
    import { spawn } from "node:child_process";
    const child = spawn(process.execPath, process.argv.slice(2), { stdio: "ignore", windowsHide: true });
    child.once("exit", code => process.exit(code ?? 1));
  `);
  const source = new CodexSource("test", { sessionsDir: f.sessions, statePath: join(f.root, "codex.sqlite"), appServerUrls: [f.url],
    appServer: { command: process.execPath, args: [wrapper, f.script, f.url, f.marker] }, reconnectMs: 20, debug: () => {} });
  t.after(async () => { await source.stop(); await rm(f.root, { recursive: true, force: true }); });
  await source.start(() => {});
  await waitFor(() => source.diagnostics()[0]?.connected);
  await source.stop();
  const url = new URL(f.url);
  await waitFor(() => new Promise<boolean>(resolve => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    socket.once("connect", () => { socket.destroy(); resolve(false); });
    socket.once("error", () => resolve(true));
  }));
  assert.equal(source.diagnostics()[0]?.pid, undefined);
});

test("Codex source does not spawn when autoStart is disabled", async t => {
  const f = await setup();
  const source = new CodexSource("test", { sessionsDir: f.sessions, statePath: ":memory:", appServerUrls: [f.url], appServer: { autoStart: false, command: process.execPath, args: [f.script, f.url, f.marker] }, reconnectMs: 10, debug: () => {} });
  t.after(async () => { await source.stop(); await rm(f.root, { recursive: true, force: true }); });
  await source.start(() => {});
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(source.diagnostics()[0]?.managed, false);
  await assert.rejects(readFile(f.marker, "utf8"));
});

test("Codex source rechecks a listening port before spawning", async t => {
  const f = await setup();
  const listener = createServer(socket => socket.resume());
  await new Promise<void>(resolve => listener.listen(Number(new URL(f.url).port), "127.0.0.1", resolve));
  const source = new CodexSource("test", { sessionsDir: f.sessions, statePath: ":memory:", appServerUrls: [f.url], appServer: { command: process.execPath, args: [f.script, f.url, f.marker] }, reconnectMs: 10, debug: () => {} });
  t.after(async () => { await source.stop(); await new Promise<void>(resolve => listener.close(() => resolve())); await rm(f.root, { recursive: true, force: true }); });
  await source.start(() => {});
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(source.diagnostics()[0]?.managed, false);
  await assert.rejects(readFile(f.marker, "utf8"));
});
