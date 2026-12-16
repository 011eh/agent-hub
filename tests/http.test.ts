import { test } from "node:test";
import assert from "node:assert/strict";
import { networkInterfaces, tmpdir } from "node:os";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fixture, meta, message, config, readFrames } from "./helpers.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { HubStore } from "../src/core/store.ts";
import { createServer, request } from "node:http";

test("read-only routes filter sessions, validate paging, and serve placeholder", async () => {
  const hub = await fixture();
  try {
    assert.equal((await fetch(`${hub.url}/api/health`)).status, 200);
    assert.equal((await fetch(`${hub.url}/api/sessions?status=running`).then(response => response.json()) as unknown[]).length, 0);
    assert.equal((await fetch(`${hub.url}/api/sessions?machine=local&kind=fake`).then(response => response.json()) as unknown[]).length, 1);
    assert.equal((await fetch(`${hub.url}/api/sessions/missing`)).status, 404);
    assert.equal((await fetch(`${hub.url}/api/sessions/${hub.id}/events?since=-1`)).status, 400);
    assert.equal((await fetch(`${hub.url}/api/sessions`, { method: "POST" })).status, 405);
    assert.match(await fetch(hub.url).then(response => response.text()), /AgentHub/);
  } finally { await hub.close(); }
});

test("session snapshots return local rows during a pending peer refresh", async t => {
  const hub = await fixture();
  const gate = Promise.withResolvers<void>();
  const refresh = t.mock.method(hub.server.peers, "refresh", () => gate.promise);
  try {
    void hub.server.peers.refresh();
    const response = await fetch(`${hub.url}/api/sessions`, { signal: AbortSignal.timeout(2000) });
    assert.deepEqual((await response.json()).map((row: { sessionId: string }) => row.sessionId), [hub.id]);
    assert.equal(refresh.mock.callCount(), 1);
  } finally { gate.resolve(); await hub.close(); }
});

test("authenticated LAN health and system diagnostics match the local listener", async () => {
  const directoryFilters = { collapse: ["**/tools"], hide: ["**/private"] };
  const hub = await fixture({ directoryFilters, lan: { listen: "127.0.0.1:0", token: "test" } });
  try {
    const lanUrl = `http://127.0.0.1:${hub.lanPort}`;
    const headers = { authorization: "Bearer test" };
    const health = await fetch(`${hub.url}/api/health`).then(response => response.json());
    assert.deepEqual(health.directoryFilters, directoryFilters);
    const lan = await fetch(`${lanUrl}/api/health`, { headers }).then(response => response.json());
    for (const field of ["directoryFilters", "peers", "codexAppServer", "codex", "claude", "controlAllowed"]) assert.deepEqual(lan[field], health[field], field);
    for (const path of ["/api/system/mcp", "/api/system/mcp/calls", "/api/system/mcp/sessions", "/api/system/logs"]) {
      assert.equal((await fetch(lanUrl + path)).status, 401, path);
      assert.equal((await fetch(lanUrl + path, { headers: { authorization: "Bearer wrong" } })).status, 401, path);
      const result = await fetch(lanUrl + path, { headers });
      assert.equal(result.status, 200, path);
      const data = await result.json();
      const local = await fetch(hub.url + path).then(response => response.json());
      if (path === "/api/system/mcp") {
        assert.deepEqual(data.tools, local.tools);
        assert.equal(data.url, lanUrl + "/mcp");
        assert.equal(data.requiresToken, true);
      } else assert.deepEqual(data, local, path);
    }
  } finally { await hub.close(); }
});

function probe(url: string, headers: Record<string, string> = {}) {
  const mcp = new URL(url).pathname === "/mcp";
  return new Promise<{ status: number; body: string; contentType?: string }>((resolve, reject) => {
    const req = request(url, { method: mcp ? "POST" : "GET", headers: {
      ...(mcp ? { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } : {}), ...headers,
    } }, res => {
      let body = "";
      const result = () => resolve({ status: res.statusCode!, body, contentType: res.headers["content-type"] });
      if (res.headers["content-type"]?.includes("text/event-stream")) { result(); res.destroy(); return; }
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("end", result);
    });
    req.on("error", reject);
    req.end(mcp ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "security-test", version: "1.0" } } }) : undefined);
  });
}

test("local Host and Origin checks protect static, API, SSE and MCP routes at the bound port", async () => {
  const hub = await fixture({ allowedOrigins: ["http://localhost:5173"] });
  try {
    for (const path of ["/", "/app.js", "/api/health", "/api/sessions/stream", "/api/stream", "/mcp"]) {
      for (const Host of ["evil.example", "127.0.0.1:1", `127.0.0.1:${hub.port}.evil.example`, "localhost"]) {
        const bad = await probe(hub.url + path, { Host });
        assert.equal(bad.status, 403, `${path} Host ${Host}`);
        assert.match(bad.body, /Host/);
        assert.match(bad.contentType!, /text\/plain/);
      }
      for (const Origin of ["http://evil.example", "null", "", "http://localhost:1", hub.url + "/", "https://localhost:" + hub.port]) {
        assert.equal((await probe(hub.url + path, { Origin })).status, 403, `${path} Origin ${Origin}`);
      }
      for (const hostname of ["127.0.0.1", "localhost", "[::1]"]) {
        assert.equal((await probe(hub.url + path, { Host: `${hostname}:${hub.port}`, Origin: `http://${hostname}:${hub.port}` })).status, 200, `${path} ${hostname}`);
      }
      assert.equal((await probe(hub.url + path)).status, 200, path);
      assert.equal((await probe(hub.url + path, { Origin: "http://localhost:5173" })).status, 200, path);
      assert.equal((await probe(hub.url + path, { Host: "localhost:5173", Origin: "http://localhost:5173" })).status, 403, path);
    }
  } finally { await hub.close(); }
});

test("LAN supplied Origin must match the listener's own origin even with credentials", async () => {
  const address = Object.values(networkInterfaces()).flat().find(item => item && !item.internal && item.family === "IPv4")!.address;
  const hub = await fixture({ lan: { listen: "0.0.0.0:0", token: "secret" }, allowedOrigins: ["http://localhost:5173"] });
  try {
    const lan = `http://${address}:${hub.lanPort}`;
    for (const path of ["/", "/api/health", "/api/sessions/stream", "/mcp"]) {
      assert.equal((await probe(lan + path, { Authorization: "Bearer secret", Origin: lan })).status, 200);
      assert.equal((await probe(lan + path, { Authorization: "Bearer secret" })).status, 200);
      for (const Origin of ["http://evil.example", "http://localhost:5173", hub.url]) {
        assert.equal((await probe(lan + path, { Authorization: "Bearer secret", Origin })).status, 403);
      }
      assert.equal((await probe(lan + path, { Host: "evil.example", Origin: "http://evil.example", Authorization: "Bearer secret" })).status, 403);
    }
    assert.equal((await probe(lan + "/mcp")).status, 401);
  } finally { await hub.close(); }
});

test("SSE resumes more than one page and retains independent session cursors", async () => {
  const hub = await fixture({ ringSize: 600 });
  const second = meta("local", "second");
  hub.store.upsertSession(second);
  try {
    for (let seq = 1; seq <= 505; seq++) hub.store.append(message(hub.id, seq));
    hub.store.append(message(second.sessionId, 1));
    const frames = await readFrames(`${hub.url}/api/stream`, 506, { "Last-Event-ID": Buffer.from("{}").toString("base64url") });
    assert.equal(frames.length, 506);
    hub.store.append(message(hub.id, 506));
    hub.store.append(message(second.sessionId, 2));
    const resumed = await readFrames(`${hub.url}/api/stream`, 2, { "Last-Event-ID": frames.at(-1)!.id });
    assert.deepEqual(resumed.map(frame => [frame.event.sessionId, frame.event.seq]), [[hub.id, 506], [second.sessionId, 2]]);
    const filtered = await readFrames(`${hub.url}/api/stream?session=${hub.id}`, 1, { "Last-Event-ID": "505" });
    assert.equal(filtered[0]?.event.seq, 506);
  } finally { await hub.close(); }
});

test("LAN listener requires config token and enforces credentials for non-loopback clients", async () => {
  const store = new HubStore(":memory:");
  try { assert.throws(() => new HubHttpServer(store, config({ lan: { listen: "0.0.0.0:0", token: "" } })), /requires.*token/); }
  finally { store.close(); }
  const address = Object.values(networkInterfaces()).flat().find(item => item && !item.internal && item.family === "IPv4")?.address;
  assert.ok(address, "A LAN interface is required for this integration test");
  const hub = await fixture({ lan: { listen: "0.0.0.0:0", token: "test-secret" } });
  try {
    const lan = `http://${address}:${hub.lanPort}`;
    assert.equal((await fetch(`${lan}/api/health`)).status, 401);
    assert.equal((await fetch(`${lan}/api/health?token=wrong`)).status, 401);
    assert.equal((await fetch(`${lan}/api/health?token=test-secret`)).status, 200);
    assert.equal((await fetch(`${lan}/api/health?token=test-secret`, { headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await fetch(`${lan}/api/health`, { headers: { Authorization: "Bearer test-secret" } })).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${hub.lanPort}/api/health`)).status, 401);
  } finally { await hub.close(); }
});

test("static assets and SPA fallback are served from the configured build directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "hub-web-"));
  await writeFile(join(root, "index.html"), "<title>Test SPA</title>");
  await writeFile(join(root, "app.js"), "export const ready = true");
  const hub = await fixture({ webRoot: root });
  try { assert.match(await fetch(`${hub.url}/app.js`).then(response => response.text()), /ready/); assert.match(await fetch(`${hub.url}/session/demo`).then(response => response.text()), /Test SPA/); }
  finally { await hub.close(); await rm(root, { recursive: true, force: true }); }
});

test("peer sessions and event pages are aggregated while an unavailable peer stays offline", async () => {
  const peerSession = meta("peer-one", "remote-1");
  const peerEvent = message(peerSession.sessionId, 4, "from peer");
  const peerServer = createServer((req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    assert.ok(!req.url!.includes("viewer-token"));
    assert.equal(req.headers.authorization, "Bearer peer-token");
    if (path === "/api/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`id: 1\nevent: message\ndata: ${JSON.stringify(peerEvent)}\n\n`);
      return;
    }
    if (path.endsWith("/events")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ items: [peerEvent], nextCursor: 4, hasMore: false })); return; }
    if (path.startsWith("/api/sessions/")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(peerSession)); return; }
    if (req.url?.startsWith("/api/sessions")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify([peerSession])); return; }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>(resolve => peerServer.listen(0, "127.0.0.1", () => resolve()));
  const peerPort = (peerServer.address() as { port: number }).port;
  const hub = await fixture({ lan: { listen: "127.0.0.1:0", token: "viewer-token" }, peers: [{ name: "peer-one", url: `http://127.0.0.1:${peerPort}`, token: "peer-token" }, { name: "offline", url: "http://127.0.0.1:1", token: "offline-token" }] });
  try {
    const sessions = await fetch(`${hub.url}/api/sessions`).then(response => response.json()) as { sessionId: string }[];
    assert.ok(sessions.some(item => item.sessionId === peerSession.sessionId));
    const events = await fetch(`http://127.0.0.1:${hub.lanPort}/api/sessions/${encodeURIComponent(peerSession.sessionId)}/events?token=viewer-token`).then(response => response.json()) as { items: { seq: number }[] };
    assert.equal(events.items[0]?.seq, 4);
    const stream = await readFrames(`${hub.url}/api/stream?session=${encodeURIComponent(peerSession.sessionId)}`, 1);
    assert.equal(stream[0]?.event.sessionId, peerSession.sessionId);
    const machines = await fetch(`${hub.url}/api/machines`).then(response => response.json()) as { name: string; online: boolean }[];
    assert.equal(machines.find(item => item.name === "peer-one")?.online, true);
    assert.equal(machines.find(item => item.name === "offline")?.online, false);
  } finally { await hub.close(); await new Promise<void>(resolve => peerServer.close(() => resolve())); }
});
