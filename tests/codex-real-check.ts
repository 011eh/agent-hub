// Manual verification only. Starts an isolated server on 4520 and stops its tree.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createServer } from "node:net";
import { CodexSource } from "../src/sources/codex/index.ts";
import type { HubEvent } from "../src/model/index.ts";
import { waitFor, type RpcMessage } from "./codex-support.ts";

const url = "ws://127.0.0.1:4520";
const portProbe = createServer();
await new Promise<void>((resolve, reject) => {
  portProbe.once("error", reject);
  portProbe.listen(4520, "127.0.0.1", resolve);
});
await new Promise<void>((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()));
const root = await mkdtemp(join(tmpdir(), "agenthub-codex-real-"));
// Keep the real app-server exercise isolated from the user's normal Codex home.
// The installed app-server did not send observer messages for an ephemeral thread.
// Use a private CODEX_HOME to retain the complete observer/rollout checks.
const codexHome = join(root, ".codex");
await mkdir(codexHome);
for (const name of ["config.toml", "auth.json"]) {
  try { await copyFile(join(homedir(), ".codex", name), join(codexHome, name)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
const sessionsDir = join(codexHome, "sessions");
const server = spawn("pwsh.exe", ["-NoProfile", "-Command", "codex app-server --listen ws://127.0.0.1:4520 -c model_reasoning_effort=low"], { cwd: root, env: { ...process.env, CODEX_HOME: codexHome }, windowsHide: true });
let output = "";
server.stdout.on("data", chunk => { output += String(chunk); });
server.stderr.on("data", chunk => { output += String(chunk); });
const events: HubEvent[] = [];
const source = new CodexSource("real-check", { sessionsDir, statePath: join(root, "cursors.sqlite"), appServerUrls: [url], reconnectMs: 100 });
let socket: WebSocket | undefined;
const replies = new Map<number, RpcMessage>();
const notifications: RpcMessage[] = [];
let nextId = 1;
let serverExited = false;
let createdThreadId: string | undefined;
server.once("exit", () => { serverExited = true; });

async function request(method: string, params: unknown): Promise<Record<string, any>> {
  const id = nextId++;
  socket!.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  const reply = await waitFor(() => replies.get(id), 30_000);
  if (reply.error) throw new Error(JSON.stringify(reply.error));
  return reply.result as Record<string, any>;
}

try {
  await waitFor(() => output.includes("4520") || serverExited, 15_000);
  assert.equal(serverExited, false, output);
  await source.start(event => events.push(event));
  socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    socket!.addEventListener("open", () => resolve(), { once: true });
    socket!.addEventListener("error", reject, { once: true });
  });
  socket.addEventListener("message", event => {
    const message = JSON.parse(String(event.data)) as RpcMessage;
    if (message.method) notifications.push(message);
    else if (typeof message.id === "number") replies.set(message.id, message);
  });
  await request("initialize", { clientInfo: { name: "agenthub_real_check_owner", version: "1" }, capabilities: { experimentalApi: true } });
  socket.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
  const thread = await request("thread/start", { cwd: root, approvalPolicy: "never", sandbox: "read-only" });
  const threadId = String(thread.thread.id);
  createdThreadId = threadId;
  const start = performance.now();
  await request("turn/start", { threadId, effort: "low", input: [{ type: "text", text: "Reply with exactly OK.", text_elements: [] }] });
  await waitFor(() => notifications.find(event => event.method === "turn/completed" && event.params?.threadId === threadId), 180_000);
  await waitFor(() => events.find(event => event.type === "message" && event.sessionId.endsWith(threadId)), 10_000);
  const observed = events.filter(event => event.sessionId.endsWith(threadId));
  const summary = {
    url, root, threadId, elapsedMs: +(performance.now() - start).toFixed(1),
    counts: observed.reduce<Record<string, number>>((counts, event) => { counts[event.type] = (counts[event.type] ?? 0) + 1; return counts; }, {}),
    final: observed.filter(event => event.type === "message" && event.role === "assistant"),
    meta: (await source.listSessions()).find(meta => meta.nativeId === threadId),
  };
  assert.ok(observed.some(event => event.type === "message_delta"));
  assert.ok(observed.some(event => event.type === "message" && event.role === "assistant" && event.text.trim() === "OK"));
  const page = await source.readEvents(threadId, 0, 500);
  assert.equal(page.items.filter(event => event.type === "message" && event.role === "assistant" && event.text.trim() === "OK").length, 1);
  assert.equal(page.items.filter(event => event.type === "message" && event.role === "user" && event.text === "Reply with exactly OK.").length, 1);
  await writeFile(join(root, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  socket?.close();
  try {
    await source.stop();
    await writeFile(join(root, "app-server.log"), output);
  } finally {
    try {
      if (server.pid && !serverExited) {
        const kill = spawn("taskkill.exe", ["/PID", String(server.pid), "/T", "/F"], { windowsHide: true });
        await new Promise<void>(resolve => kill.once("exit", () => resolve()));
        await waitFor(() => serverExited, 5_000);
      }
    } finally {
      await Promise.all([
        rm(join(codexHome, "auth.json"), { force: true }),
        rm(join(codexHome, "config.toml"), { force: true }),
      ]);
    }
  }
}

// The real rollout directory is opened read-only. Only aggregate counts are printed.
const history = new CodexSource("real-check-history", { sessionsDir: join(homedir(), ".codex", "sessions"), appServerUrls: [], statePath: join(root, "real-history.sqlite") });
const discoveryStart = performance.now();
try {
  await history.start(() => {});
  const realSessions = await history.listSessions();
  assert.equal(realSessions.some(meta => meta.nativeId === createdThreadId), false, "The check must not persist its thread in the user's sessions directory");
  console.log(JSON.stringify({ realSessionCount: realSessions.length, initialDiscoveryMs: +(performance.now() - discoveryStart).toFixed(1) }));
} finally { await history.stop(); }
