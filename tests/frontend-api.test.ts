import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fixture, meta, message } from "./helpers.ts";
import { HubStore } from "../src/core/store.ts";

async function openStream(url: string) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  let buffer = "";
  const decoder = new TextDecoder();
  return {
    async next(): Promise<{ type: string; data: Record<string, unknown> }> {
      while (true) {
        while (!buffer.includes("\n\n")) {
          const chunk = await reader.read();
          assert.equal(chunk.done, false, "client stream remains open");
          buffer += decoder.decode(chunk.value, { stream: true });
        }
        const boundary = buffer.indexOf("\n\n");
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const eventLine = frame.split("\n").find(line => line.startsWith("event:"));
        if (!eventLine) continue;
        const type = eventLine.slice(6).trim();
        const data = JSON.parse(frame.split("\n").find(line => line.startsWith("data:"))!.slice(5)) as Record<string, unknown>;
        return { type, data };
      }
    },
    async close() { controller.abort(); await reader.cancel().catch(() => {}); },
  };
}

test("session notifications include new metadata, title, status and event timestamps without replay", async () => {
  const hub = await fixture();
  const stream = await openStream(`${hub.url}/api/sessions/stream`);
  try {
    const session = { ...meta("local", "new"), title: "New title" };
    hub.store.upsertSession(session);
    assert.deepEqual(await stream.next(), { type: "session", data: session });
    hub.store.upsertSession({ ...session, title: "Renamed" });
    assert.equal((await stream.next()).data.title, "Renamed");
    hub.store.append({ ...message(session.sessionId, 1), type: "status_changed", status: "waiting_approval" });
    const changed = await stream.next();
    assert.equal(changed.data.status, "waiting_approval");
    assert.ok(changed.data.updatedAt);
    hub.store.upsertSession({ ...session, title: "Title without timestamp" });
    assert.equal((await stream.next()).data.title, "Title without timestamp");
  } finally { await stream.close(); await hub.close(); }
});

test("unfiltered stream starts now while filtered streams keep initial replay", async () => {
  const hub = await fixture();
  hub.store.append(message(hub.id, 1, "old"));
  const stream = await openStream(`${hub.url}/api/stream`);
  const filtered = await openStream(`${hub.url}/api/stream?session=${hub.id}`);
  try {
    hub.store.append(message(hub.id, 2, "live"));
    assert.equal((await stream.next()).data.seq, 2);
    assert.equal((await filtered.next()).data.seq, 1);
  } finally { await stream.close(); await filtered.close(); await hub.close(); }
});

test("backward pages are exclusive, chronological and report older history including adapter history", async () => {
  const hub = await fixture({ ringSize: 2 });
  try {
    for (let seq = 1; seq <= 7; seq++) hub.store.append(message(hub.id, seq));
    const page = await fetch(`${hub.url}/api/sessions/${hub.id}/events?before=6&limit=3`).then(response => response.json());
    assert.deepEqual(page.items.map((event: { seq: number }) => event.seq), [3, 4, 5]);
    assert.equal(page.hasMore, true);
    const first = await hub.store.readBefore(hub.id, 3, 3);
    assert.deepEqual(first.items.map(event => event.seq), [1, 2]);
    assert.equal(first.hasMore, false);
    assert.equal((await fetch(`${hub.url}/api/sessions/${hub.id}/events?before=-1`)).status, 400);
    assert.deepEqual((await hub.store.readTail(hub.id, 2)).items.map(event => event.seq), [6, 7]);
  } finally { await hub.close(); }
  const source = { kind: "fake", capabilities: { liveDelta: false, status: false, control: false }, async start() {}, async stop() {}, async listSessions() { return []; },
    async readEvents(_id: string, since = 0, limit = 100) {
      const items = Array.from({ length: 1200 }, (_, i) => message("local:fake:history", i + 1)).filter(event => event.seq > since).slice(0, limit);
      return { items, nextCursor: items.at(-1)?.seq ?? since, hasMore: (items.at(-1)?.seq ?? since) < 1200 };
    } };
  const store = new HubStore(":memory:", [source]);
  try {
    store.upsertSession(meta("local", "history"));
    assert.deepEqual((await store.readBefore("local:fake:history", 1100, 2)).items.map(event => event.seq), [1098, 1099]);
    store.append(message("local:fake:history", 1201));
    assert.deepEqual((await store.readBefore("local:fake:history", 1202, 2)).items.map(event => event.seq), [1200, 1201]);
    assert.equal((await store.readTail("local:fake:history", 2)).hasMore, true);
  } finally { store.close(); }
});

test("peer paging and metadata aggregate, offline cache survives and local SSE continues across peer failures", async () => {
  const remote = meta("peer", "demo");
  let failing = false;
  let seenBefore = "";
  let metadataResponse: import("node:http").ServerResponse | undefined;
  const peer = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (failing) { res.writeHead(503); res.end(); return; }
    if (url.pathname === "/api/sessions/stream") {
      metadataResponse = res;
      res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders(); return;
    }
    if (url.pathname === "/api/stream") { res.writeHead(503); res.end(); return; }
    res.setHeader("content-type", "application/json");
    if (url.pathname.endsWith("/events")) {
      seenBefore = url.searchParams.get("before") ?? "";
      res.end(JSON.stringify({ items: [message(remote.sessionId, 3)], nextCursor: 3, hasMore: true }));
    } else res.end(JSON.stringify([remote]));
  });
  await new Promise<void>(resolve => peer.listen(0, "127.0.0.1", resolve));
  const port = (peer.address() as { port: number }).port;
  const hub = await fixture({ peers: [{ name: "peer", url: `http://127.0.0.1:${port}`, token: "token" }] });
  const metadata = await openStream(`${hub.url}/api/sessions/stream`);
  const events = await openStream(`${hub.url}/api/stream`);
  try {
    await fetch(`${hub.url}/api/sessions/${remote.sessionId}/events?before=4&limit=1`);
    assert.equal(seenBefore, "4");
    // Await the metadata peer connection without relying on a fixed startup delay.
    for (let i = 0; !metadataResponse && i < 30; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(metadataResponse);
    metadataResponse.write(`event: session\ndata: ${JSON.stringify({ ...remote, title: "Peer renamed" })}\n\n`);
    let frame = await metadata.next();
    while (frame.type !== "session") frame = await metadata.next();
    assert.equal(frame.data.title, "Peer renamed");
    failing = true;
    metadataResponse.end();
    do { frame = await metadata.next(); } while (frame.type !== "machine" || frame.data.online !== false);
    assert.equal(frame.data.name, "peer");
    assert.ok(hub.server.peers.sessions().some(session => session.sessionId === remote.sessionId));
    await new Promise(resolve => setTimeout(resolve, 1100));
    hub.store.append(message(hub.id, 1, "local survives"));
    assert.equal((await events.next()).data.text, "local survives");
  } finally {
    await metadata.close(); await events.close(); await hub.close();
    peer.closeAllConnections(); await new Promise<void>(resolve => peer.close(() => resolve()));
  }
});
