import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseSessionLink, SessionLinkReader } from "../src/core/session-links.ts";
import { HubStore } from "../src/core/store.ts";
import type { SessionMeta } from "../src/model/index.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { HubTools } from "../src/mcp/tools.ts";
import { HubAggregator } from "../src/core/aggregator.ts";
import { config } from "./helpers.ts";

const meta = (kind: string, id: string): SessionMeta => ({
  sessionId: `desktop:${kind}:${id}`, machine: "desktop", kind, nativeId: id,
  status: "idle", capabilities: { liveDelta: false, status: true, control: false },
});
const link = (parent: string, child: string) => JSON.stringify({ ts: new Date().toISOString(), parent: { kind: "claude", nativeId: parent }, child: { kind: "codex", nativeId: child } });

test("session link parser accepts exact references and ignores malformed or self links", () => {
  assert.deepEqual(parseSessionLink(link("p", "c")), { parent: { kind: "claude", nativeId: "p" }, child: { kind: "codex", nativeId: "c" } });
  for (const line of ["", "{}", "{bad", JSON.stringify({ parent: { kind: "claude" }, child: { kind: "codex", nativeId: "c" } }), JSON.stringify({ parent: { kind: "claude", nativeId: "x" }, child: { kind: "claude", nativeId: "x" } })]) assert.equal(parseSessionLink(line), undefined);
});

test("reader tolerates missing files, partial appends, duplicates, malformed lines and links before discovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-links-"));
  const path = join(dir, "links.jsonl");
  const store = new HubStore(":memory:", []);
  const reader = new SessionLinkReader(store, "desktop", path);
  await reader.start();
  store.upsertSession(meta("codex", "child"));
  await writeFile(path, `${link("parent", "child").slice(0, 40)}`);
  await reader.refresh();
  assert.equal(store.sessions.get("desktop:codex:child")?.parentSessionId, undefined);
  await appendFile(path, `${link("parent", "child").slice(40)}\nnot-json\n${link("parent", "child")}\n`);
  await reader.refresh();
  assert.equal(store.sessions.get("desktop:codex:child")?.parentSessionId, "desktop:claude:parent");
  store.upsertSession(meta("claude", "parent"));
  assert.equal(store.sessions.get("desktop:codex:child")?.parentSessionId, "desktop:claude:parent");
  await reader.stop();
  store.close();
});

test("unknown parent remains an explicit link for flat fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-links-"));
  const path = join(dir, "links.jsonl");
  await writeFile(path, `${link("missing", "child")}\n`);
  const store = new HubStore(":memory:", []);
  const reader = new SessionLinkReader(store, "desktop", path);
  await reader.start();
  store.upsertSession(meta("codex", "child"));
  assert.equal(store.sessions.get("desktop:codex:child")?.parentSessionId, "desktop:claude:missing");
  await reader.stop();
  store.close();
});

test("parent, child and link discovery orders all preserve the relationship through source refreshes", async t => {
  for (const order of ["pcl", "plc", "cpl", "clp", "lpc", "lcp"]) await t.test(order, () => {
    const store = new HubStore(":memory:", []);
    const notifications: SessionMeta[] = [];
    store.subscribeSessions(meta => notifications.push(meta));
    for (const step of order) {
      if (step === "l") store.setSessionParent("desktop:codex:c", "desktop:claude:p");
      else store.upsertSession(meta(step === "p" ? "claude" : "codex", step));
    }
    assert.equal(store.sessions.get("desktop:codex:c")?.parentSessionId, "desktop:claude:p");
    const count = notifications.length;
    store.setSessionParent("desktop:codex:c", "desktop:claude:p");
    store.upsertSession(meta("codex", "c"));
    assert.equal(notifications.length, count);
    assert.equal(notifications.at(-1)?.parentSessionId ?? notifications.find(item => item.parentSessionId)?.parentSessionId, "desktop:claude:p");
    store.close();
  });
});

test("reader follows polling appends and file replacement, rejects cycles and skips oversized lines", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-links-"));
  const path = join(dir, "links.jsonl");
  const store = new HubStore(":memory:", []);
  const reader = new SessionLinkReader(store, "desktop", path);
  t.after(async () => { await reader.stop(); store.close(); });
  store.upsertSession(meta("codex", "child"));
  await reader.start();
  const detected = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("poll did not detect link")), 4000);
    const unsubscribe = store.subscribeSessions(child => {
      if (child.parentSessionId === "desktop:claude:p") { clearTimeout(timeout); unsubscribe(); resolve(); }
    });
    t.after(() => { clearTimeout(timeout); unsubscribe(); });
  });
  await writeFile(path, `${"x".repeat(100_000)}\n${link("p", "child")}\n`);
  await detected;
  assert.equal(store.sessions.get("desktop:codex:child")?.parentSessionId, "desktop:claude:p");
  store.setSessionParent("desktop:claude:p", "desktop:codex:child");
  store.upsertSession(meta("claude", "p"));
  assert.equal(store.sessions.get("desktop:claude:p")?.parentSessionId, undefined);
  await writeFile(path, `${link("replacement", "child")}\n`);
  await reader.refresh();
  assert.equal(store.sessions.get("desktop:codex:child")?.parentSessionId, "desktop:claude:replacement");
});

test("HTTP, metadata SSE, MCP and peer aggregation expose the recorded parent unchanged", async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, config({ machine: "desktop", fake: false }));
  const { port } = await server.listen();
  t.after(async () => { await server.close(); store.close(); });
  store.upsertSession(meta("codex", "child"));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(`http://127.0.0.1:${port}/api/sessions/stream`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
  const reader = stream.body!.getReader();
  store.setSessionParent("desktop:codex:child", "desktop:claude:parent");
  let frames = "";
  while (!frames.includes('"parentSessionId"')) frames += new TextDecoder().decode((await reader.read()).value);
  assert.match(frames, /event: session\ndata: .*"parentSessionId":"desktop:claude:parent"/);
  controller.abort();
  await reader.cancel().catch(() => {});
  const sessions = await fetch(`http://127.0.0.1:${port}/api/sessions`).then(response => response.json()) as SessionMeta[];
  assert.equal(sessions[0]!.parentSessionId, "desktop:claude:parent");
  const aggregator = new HubAggregator(store, server.peers, "desktop");
  const tools = new HubTools(aggregator);
  assert.equal(JSON.parse(await tools.listSessions()).sessions[0].parentSessionId, "desktop:claude:parent");
  assert.equal(JSON.parse(await tools.getSession("desktop:codex:child")).session.parentSessionId, "desktop:claude:parent");

  const peerStore = new HubStore(":memory:", []);
  const peer = new HubHttpServer(peerStore, config({ machine: "other", peers: [{ name: "desktop", url: `http://127.0.0.1:${port}`, token: "test" }] }));
  await peer.listen();
  t.after(async () => { await peer.close(); peerStore.close(); });
  const peerAggregator = new HubAggregator(peerStore, peer.peers, "other");
  assert.equal((await peerAggregator.sessions())[0]!.parentSessionId, "desktop:claude:parent");
  assert.equal(JSON.parse(await new HubTools(peerAggregator).getSession("desktop:codex:child")).session.parentSessionId, "desktop:claude:parent");
});
