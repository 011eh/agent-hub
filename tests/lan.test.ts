import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { config, fixture, meta, message } from "./helpers.ts";
import { readSseFrames } from "../src/http/sse.ts";
import type { Job, SessionMeta } from "../src/model/index.ts";

function lanAddress(t: TestContext): string {
  const address = Object.values(networkInterfaces()).flat().find(item => item && !item.internal && item.family === "IPv4")?.address;
  if (!address) t.diagnostic("No non-internal IPv4 interface found. Testing the LAN listener on 127.0.0.1.");
  return address ?? "127.0.0.1";
}

async function until(condition: () => boolean, timeout = 4000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "Condition did not become true before the deadline");
    await delay(10);
  }
}

test("LAN SSE sends headers within one second with Bearer and query credentials", async t => {
  const address = lanAddress(t);
  const hub = await fixture({ lan: { listen: `${address}:0`, token: "lan-secret" } });
  try {
    for (const path of ["/api/sessions/stream?local=1", "/api/stream?local=1"]) {
      for (const queryToken of [false, true]) {
        await t.test(`${path} using ${queryToken ? "query token" : "Bearer token"}`, async () => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(new Error("LAN SSE headers exceeded one second")), 1000);
          const started = performance.now();
          try {
            const response = await fetch(`http://${address}:${hub.lanPort}${path}${queryToken ? "&token=lan-secret" : ""}`, {
              headers: queryToken ? {} : { Authorization: "Bearer lan-secret" }, signal: controller.signal,
            });
            assert.ok(performance.now() - started < 1000);
            assert.equal(response.status, 200);
            assert.match(response.headers.get("content-type")!, /^text\/event-stream\b/);
            await response.body?.cancel();
          } finally { clearTimeout(timeout); controller.abort(); }
        });
      }
    }
  } finally { await hub.close(); }
});

test("idle SSE sends an initial comment within one second on local and LAN listeners", async t => {
  const address = lanAddress(t);
  const hub = await fixture({ lan: { listen: `${address}:0`, token: "lan-secret" } });
  try {
    for (const url of [hub.url, `http://${address}:${hub.lanPort}`]) {
      for (const path of ["/api/sessions/stream?local=1", "/api/stream?local=1"]) {
        await t.test(url + path, async () => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(new Error("SSE opening comment exceeded one second")), 1000);
          try {
            const response = await fetch(url + path, { headers: { Authorization: "Bearer lan-secret" }, signal: controller.signal });
            const reader = response.body!.getReader();
            const first = await reader.read();
            assert.equal(first.done, false);
            assert.match(new TextDecoder().decode(first.value), /^: [^\n]+\n\n/);
            await reader.cancel();
          } finally { clearTimeout(timeout); controller.abort(); }
        });
      }
    }
  } finally { await hub.close(); }
});

test("a hub aggregates a LAN peer's sessions, online state and live streams", async t => {
  const address = lanAddress(t);
  const peer = await fixture({ machine: "lan-peer", lan: { listen: `${address}:0`, token: "peer-secret" } });
  let hub: Awaited<ReturnType<typeof fixture>> | undefined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("LAN peer aggregation exceeded five seconds")), 5000);
  const readers: Promise<void>[] = [];
  try {
    const subscriptions = t.mock.method(peer.store, "subscribeSessions");
    const eventSubscriptions = t.mock.method(peer.store, "subscribe");
    hub = await fixture({ peers: [{ name: "lan-peer", url: `http://${address}:${peer.lanPort}`, token: "peer-secret" }] });
    const sessions = await fetch(`${hub.url}/api/sessions`, { signal: controller.signal }).then(response => response.json()) as SessionMeta[];
    assert.ok(sessions.some(session => session.sessionId === peer.id));
    const machines = await fetch(`${hub.url}/api/machines`, { signal: controller.signal }).then(response => response.json()) as { name: string; online: boolean }[];
    assert.equal(machines.find(machine => machine.name === "lan-peer")?.online, true);
    let renamed = false;
    let liveEvent = false;
    for (const path of ["/api/sessions/stream", "/api/stream"]) {
      const response = await fetch(hub.url + path, { signal: controller.signal });
      readers.push(readSseFrames(response.body!, (type, value) => {
        const data = value as { sessionId?: string; title?: string; text?: string };
        if (type === "session" && data.sessionId === peer.id && data.title === "LAN rename") renamed = true;
        if (type === "message" && data.sessionId === peer.id && data.text === "LAN live event") liveEvent = true;
      }).catch(error => { if (!controller.signal.aborted) throw error; }));
    }
    await until(() => subscriptions.mock.callCount() > 0 && eventSubscriptions.mock.callCount() > 0);
    peer.store.upsertSession({ ...peer.store.sessions.get(peer.id)!, title: "LAN rename" });
    peer.store.append(message(peer.id, 1, "LAN live event"));
    await until(() => renamed && liveEvent);
    assert.equal(hub.server.peers.machines()[0]?.online, true);
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await Promise.allSettled(readers);
    await hub?.close();
    await peer.close();
  }
});

test("authenticated LAN metadata streams include peer jobs and machines only in the aggregate view", async t => {
  const address = lanAddress(t);
  const peer = await fixture({ machine: "leaf", lan: { listen: `${address}:0`, token: "leaf-token" } });
  const options = config({ machine: "bridge", lan: { listen: `${address}:0`, token: "bridge-token" },
    peers: [{ name: "leaf", url: `http://${address}:${peer.lanPort}`, token: "leaf-token" }] });
  const hub = await fixture(options);
  const controller = new AbortController();
  const readers: Promise<void>[] = [];
  async function subscribe(query: string) {
    const frames = new Set<string>();
    const response = await fetch(`http://${address}:${hub.lanPort}/api/sessions/stream${query}`, {
      headers: { authorization: "Bearer bridge-token" }, signal: controller.signal,
    });
    assert.equal(response.status, 200);
    readers.push(readSseFrames(response.body!, (type, data) => {
      const value = data as { id?: string; name?: string; recentWindowHours?: number };
      if (type === "job") frames.add(`job:${value.id}`);
      if (type === "machine") frames.add(`machine:${value.name}`);
      if (type === "settings") frames.add(`settings:${value.recentWindowHours}`);
    }).catch(error => { if (!controller.signal.aborted) throw error; }));
    return frames;
  }
  try {
    const aggregate = await subscribe("");
    const local = await subscribe("?local=1");
    const job: Job = { id: "remote", kind: "codex", state: "completed", prompt: "finished", createdAt: new Date().toISOString(), attempts: 1 };
    peer.store.saveJob(job);
    await hub.server.peers.refresh();
    hub.server.applySettings({ ...options, recentWindowHours: 48 });
    hub.store.saveJob({ ...job, id: "local" });
    await until(() => [aggregate, local].every(frames => frames.has("job:local")));
    for (const frame of ["machine:bridge", "settings:48"]) {
      assert.ok(aggregate.has(frame), frame);
      assert.ok(local.has(frame), frame);
    }
    for (const frame of ["job:leaf:job:remote", "machine:leaf"]) {
      assert.ok(aggregate.has(frame), frame);
      assert.ok(!local.has(frame), frame);
    }
  } finally {
    controller.abort();
    await Promise.allSettled(readers);
    await hub.close();
    await peer.close();
  }
});

test("session export uses LAN history permissions and resolves peer aliases", async t => {
  const address = lanAddress(t);
  const peer = await fixture({ machine: "export-host", lan: { listen: `${address}:0`, token: "export-secret" } });
  t.after(() => peer.close());
  const peerUrl = `http://${address}:${peer.lanPort}`;
  const hub = await fixture({ peers: [{ name: "export-peer", url: peerUrl, token: "export-secret" }] });
  t.after(() => hub.close());
  peer.store.append(message(peer.id, 1, "First peer export message"));
  peer.store.append(message(peer.id, 2, "Last peer export message"));
  peer.store.append({ sessionId: peer.id, seq: 3, ts: new Date().toISOString(), type: "reasoning", text: "Private peer reasoning" });

  const path = (id: string) => `/api/sessions/${encodeURIComponent(id)}/export`;
  const denied = await fetch(peerUrl + path(peer.id));
  assert.equal(denied.status, 401);
  await denied.text();
  const headers = { Authorization: "Bearer export-secret" };
  const health = await fetch(`${peerUrl}/api/health?local=1`, { headers }).then(response => response.json()) as { controlAllowed: boolean };
  assert.equal(health.controlAllowed, true);
  const direct = await fetch(peerUrl + path(peer.id), { headers });
  const viaHub = await fetch(hub.url + path("export-peer:fake:scripted"));
  assert.equal(direct.status, 200);
  assert.equal(viaHub.status, 200);
  assert.match(viaHub.headers.get("content-type")!, /^text\/markdown\b/);
  assert.match(viaHub.headers.get("content-disposition")!, /\.md\b/);
  assert.equal(viaHub.headers.get("cache-control"), "no-store");
  const markdown = await viaHub.text();
  assert.equal(markdown, await direct.text());
  assert.match(markdown, /First peer export message[\s\S]*Last peer export message/);
  assert.match(markdown, /Private peer reasoning/);
  const directMessages = await fetch(peerUrl + path(peer.id) + "?content=messages", { headers });
  const viaMessages = await fetch(hub.url + path("export-peer:fake:scripted") + "?content=messages");
  assert.equal(viaMessages.status, 200);
  assert.equal(directMessages.headers.get("x-agenthub-export-content"), "messages");
  assert.equal(viaMessages.headers.get("x-agenthub-export-content"), "messages");
  assert.match(viaMessages.headers.get("content-disposition")!, /-messages\.md"$/);
  const conversation = await viaMessages.text();
  assert.equal(conversation, await directMessages.text());
  assert.match(conversation, /First peer export message[\s\S]*Last peer export message/);
  assert.doesNotMatch(conversation, /Private peer reasoning/);
  const localOnly = await fetch(hub.url + path("export-peer:fake:scripted") + "?local=1");
  assert.equal(localOnly.status, 404);
  await localOnly.text();
});

for (const failure of ["no headers", "HTTP 503"]) {
  test(`REST polling keeps a peer online when both streams fail with ${failure}`, { timeout: 12000 }, async () => {
    let remote = meta("peer", "rest-only");
    let closedStreams = 0;
    const peer = createServer((req, res) => {
      assert.equal(req.headers.authorization, "Bearer peer-token");
      if (new URL(req.url!, "http://localhost").pathname.endsWith("/stream")) {
        res.once("close", () => { closedStreams++; });
        if (failure === "HTTP 503") { res.writeHead(503); res.end(); }
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify([remote]));
    });
    await new Promise<void>(resolve => peer.listen(0, "127.0.0.1", resolve));
    let hub: Awaited<ReturnType<typeof fixture>> | undefined;
    const controller = new AbortController();
    try {
      hub = await fixture({ peers: [{ name: "peer", url: `http://127.0.0.1:${(peer.address() as { port: number }).port}`, token: "peer-token" }] });
      const streams = [false, true].map(metadata => hub!.server.peers.stream(undefined, {}, () => {}, controller.signal, metadata, false));
      await until(() => closedStreams >= 2, 5000);
      remote = { ...remote, title: "Updated through REST" };
      await hub.server.peers.refresh();
      const sessions = await fetch(`${hub.url}/api/sessions`).then(response => response.json()) as SessionMeta[];
      assert.equal(sessions.find(session => session.sessionId === remote.sessionId)?.title, remote.title);
      const machines = await fetch(`${hub.url}/api/machines`).then(response => response.json()) as { name: string; online: boolean }[];
      assert.equal(machines.find(machine => machine.name === "peer")?.online, true);
      await until(() => closedStreams >= 4, 5000);
      await hub.server.peers.refresh();
      assert.equal(hub.server.peers.machines()[0]?.online, true);
      controller.abort();
      await Promise.all(streams);
    } finally {
      controller.abort();
      await hub?.close();
      peer.closeAllConnections();
      await new Promise<void>(resolve => peer.close(() => resolve()));
    }
  });
}

test("session export rejects older peers that ignore messages content without blocking full exports", async t => {
  const remote = meta("old-host");
  const requests: URL[] = [];
  const peer = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer old-token");
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname.endsWith("/export")) {
      requests.push(url);
      res.writeHead(200, { "content-type": "text/markdown", "content-disposition": 'attachment; filename="old-full.md"' });
      res.end("# Old full record\\n\\nPrivate reasoning");
    } else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(url.pathname.endsWith("/health") ? { machine: remote.machine } : url.pathname.endsWith("/sessions") ? [remote] : []));
    }
  });
  await new Promise<void>(resolve => peer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => peer.close(() => resolve())));
  const hub = await fixture({ peers: [{ name: "old-peer", url: `http://127.0.0.1:${(peer.address() as { port: number }).port}`, token: "old-token" }] });
  t.after(() => hub.close());
  const path = `${hub.url}/api/sessions/${encodeURIComponent("old-peer:fake:scripted")}/export`;
  for (const method of ["GET", "HEAD"]) {
    const messages = await fetch(path + "?content=messages", { method });
    assert.equal(messages.status, 502);
    if (method === "GET") assert.match(await messages.text(), /does not support conversation-only export/);
    assert.equal(requests.at(-1)?.searchParams.get("content"), "messages");
    assert.equal(requests.at(-1)?.searchParams.get("local"), "1");
  }
  const full = await fetch(path);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-disposition"), 'attachment; filename="old-full.md"');
  assert.match(await full.text(), /Private reasoning/);
  assert.equal(requests.at(-1)?.searchParams.get("content"), null);
  assert.equal(hub.server.peers.machines()[0]?.online, true);
});
