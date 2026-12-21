import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubStore } from "../src/core/store.ts";
import { fixture, meta } from "./helpers.ts";

test("favorites persist outside session metadata and retain a title after source removal", async () => {
  const root = await mkdtemp(join(tmpdir(), "hub-favorite-"));
  const database = join(root, "events.sqlite");
  const session = { ...meta("local", "favorite-session"), title: "Original title" };
  let store = new HubStore(database);
  try {
    store.upsertSession(session);
    const changes: { sessionId: string; favorite?: boolean; sourceMissing?: boolean }[] = [];
    store.subscribeSessions(value => changes.push(value));
    store.setFavorite(session.sessionId, true);
    assert.equal(store.isFavorite(session.sessionId), true);
    assert.equal(changes.at(-1)?.favorite, true);
    const saved = store["db"].prepare("SELECT meta FROM sessions WHERE id=?").get(session.sessionId) as { meta: string };
    assert.equal(Object.hasOwn(JSON.parse(saved.meta), "favorite"), false);
    store.upsertSession({ ...session, title: "Latest title" });
    assert.equal(store.favorites()[0]?.title, "Latest title");
  } finally { store.close(); }

  store = new HubStore(database);
  try {
    assert.equal(store.sessions.get(session.sessionId)?.favorite, true);
    assert.equal(store.isFavorite(session.sessionId), true);
    const removals: string[] = [];
    store.subscribeSessionRemovals(id => removals.push(id));
    store.reconcileSource("fake", new Set());
    const missing = store.favoriteSession(session.sessionId);
    assert.equal(missing?.sourceMissing, true);
    assert.equal(missing?.title, "Latest title");
    assert.equal(missing?.favorite, true);
    assert.deepEqual(removals, []);
    store.setFavorite(session.sessionId, false);
    assert.deepEqual(removals, [session.sessionId]);
    assert.equal(store.favoriteSession(session.sessionId), undefined);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("favorite API toggles session metadata and publishes changes to the session SSE stream", async () => {
  const hub = await fixture();
  const controller = new AbortController();
  try {
    const before = await fetch(`${hub.url}/api/sessions`).then(response => response.json()) as { sessionId: string; favorite?: boolean }[];
    assert.equal(before.find(row => row.sessionId === hub.id)?.favorite, false);

    const stream = await fetch(`${hub.url}/api/sessions/stream`, { signal: controller.signal });
    assert.equal(stream.status, 200);
    assert.ok(stream.body);
    const reader = stream.body.getReader();
    const nextSession = async () => {
      let pending = "";
      for (;;) {
        const result = await reader.read();
        if (result.done) throw new Error("Session SSE stream closed before favorite update");
        pending += new TextDecoder().decode(result.value);
        let boundary: number;
        while ((boundary = pending.indexOf("\n\n")) >= 0) {
          const block = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          if (!block.includes("event: session\n")) continue;
          const data = block.split("\n").find(line => line.startsWith("data: "))?.slice(6);
          if (data) return JSON.parse(data) as { sessionId: string; favorite?: boolean };
        }
      }
    };
    const added = await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/favorite`, { method: "PUT" });
    assert.equal(added.status, 200);
    assert.deepEqual(await added.json(), { sessionId: hub.id, favorite: true });
    const event = await Promise.race([
      nextSession(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for favorite SSE update")), 3000)),
    ]);
    assert.equal(event.sessionId, hub.id);
    assert.equal(event.favorite, true);
    assert.equal((await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}`).then(response => response.json()) as { favorite: boolean }).favorite, true);
    assert.equal((await fetch(`${hub.url}/api/sessions`).then(response => response.json() as Promise<{ sessionId: string; favorite: boolean }[]>)).find(row => row.sessionId === hub.id)?.favorite, true);

    const removed = await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/favorite`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { sessionId: hub.id, favorite: false });
    assert.equal((await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}`).then(response => response.json()) as { favorite: boolean }).favorite, false);
    assert.equal((await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/favorite`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${hub.url}/api/sessions/missing:fake:id/favorite`, { method: "PUT" })).status, 404);
    await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/favorite`, { method: "PUT" });
    const title = (await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}`).then(response => response.json()) as { title: string }).title;
    hub.store.reconcileSource("fake", new Set());
    const missing = (await fetch(`${hub.url}/api/sessions`).then(response => response.json()) as { sessionId: string; favorite: boolean; sourceMissing?: boolean; title?: string }[]).find(row => row.sessionId === hub.id);
    assert.equal(missing?.favorite, true);
    assert.equal(missing?.sourceMissing, true);
    assert.equal(missing?.title, title);
    const missingDetail = await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}`).then(response => response.json()) as { sourceMissing?: boolean };
    assert.equal(missingDetail.sourceMissing, true);
    assert.equal((await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/favorite`, { method: "DELETE" })).status, 200);
    assert.equal(await fetch(`${hub.url}/api/sessions`).then(response => response.json()).then((rows: { sessionId: string }[]) => rows.some(row => row.sessionId === hub.id)), false);
    await reader.cancel();
  } finally { controller.abort(); await hub.close(); }
});

test("favorite action for a peer session is stored by its owning hub", async () => {
  const owner = await fixture({ lan: { listen: "127.0.0.1:0", token: "peer-token" } });
  const hub = await fixture({ peers: [{ name: "owner", url: `http://127.0.0.1:${owner.lanPort}`, token: "peer-token" }] });
  const publicId = `owner:${owner.id.slice(owner.id.indexOf(":") + 1)}`;
  const controller = new AbortController();
  try {
    const response = await fetch(`${hub.url}/api/sessions/stream`, { signal: controller.signal });
    assert.ok(response.body);
    const reader = response.body.getReader();
    const favoriteEvent = (async () => {
      let pending = "";
      for (;;) {
        const result = await reader.read();
        if (result.done) throw new Error("Peer session SSE stream closed before favorite update");
        pending += new TextDecoder().decode(result.value);
        let boundary: number;
        while ((boundary = pending.indexOf("\n\n")) >= 0) {
          const block = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          if (!block.includes("event: session\n")) continue;
          const data = block.split("\n").find(line => line.startsWith("data: "))?.slice(6);
          if (data) {
            const session = JSON.parse(data) as { sessionId: string; favorite?: boolean };
            if (session.sessionId === publicId && session.favorite) return session;
          }
        }
      }
    })();
    assert.equal((await fetch(`${hub.url}/api/sessions/${encodeURIComponent(publicId)}/favorite`, { method: "PUT" })).status, 200);
    assert.equal(owner.store.isFavorite(owner.id), true);
    const event = await Promise.race([
      favoriteEvent,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for peer favorite SSE update")), 3000)),
    ]);
    assert.equal(event.favorite, true);
    const remote = (await fetch(`${hub.url}/api/sessions`).then(response => response.json()) as { sessionId: string; favorite?: boolean }[]).find(row => row.sessionId === publicId);
    assert.equal(remote?.favorite, true);
    assert.equal((await fetch(`${hub.url}/api/sessions/${encodeURIComponent(publicId)}/favorite`, { method: "DELETE" })).status, 200);
    assert.equal(owner.store.isFavorite(owner.id), false);
    await reader.cancel();
  } finally { controller.abort(); await hub.close(); await owner.close(); }
});
