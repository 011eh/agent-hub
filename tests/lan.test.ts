import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, meta, message } from "./helpers.ts";
import { readSseFrames } from "../src/http/sse.ts";
import type { SessionMeta } from "../src/model/index.ts";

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
