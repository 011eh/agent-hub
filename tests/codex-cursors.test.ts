import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CursorIndex } from "../src/sources/codex/cursors.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import type { HubEvent } from "../src/model/index.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";

const nativeId = "reasoning-thread";
const sessionId = `test:codex:${nativeId}`;
const at = "2026-12-08T01:00:00.000Z";

test("codex reasoning replaces stored snapshots while advancing durable cursors", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-cursors-"));
  const path = join(root, "index.sqlite");
  let index = new CursorIndex(path);
  t.after(async () => { index.close(); await rm(root, { recursive: true, force: true }); });
  const append = (text: string, key: string, aliases: string[] = []) => index.append(nativeId, sessionId, at, {
    body: { type: "reasoning", itemId: "item", text }, aliases,
  }, key);
  const first = append("Checking", "live-1")!;
  const second = append("Checking the result", "live-2")!;
  assert.ok(second.seq > first.seq);
  assert.deepEqual(index.rows(nativeId, first.seq, 10).map(row => JSON.parse(row.body)), [second]);
  assert.equal(append(second.type === "reasoning" ? second.text : "", "rollout", ["reasoning:item"]), undefined);
  index.close();
  index = new CursorIndex(path);
  const third = append("Checking the result again", "live-3")!;
  assert.ok(third.seq > second.seq);
  assert.deepEqual(index.rows(nativeId, 0, 10).map(row => JSON.parse(row.body)), [third]);
  assert.deepEqual(index.rows(nativeId, second.seq, 10).map(row => JSON.parse(row.body)), [third]);
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare("SELECT COUNT(*) count FROM events WHERE native_id=?").get(nativeId)?.count, 1);
    assert.equal(db.prepare("SELECT seq FROM aliases WHERE native_id=? AND alias='reasoning:item'").get(nativeId)?.seq, third.seq);
  } finally { db.close(); }
});

test("codex legacy reasoning collapses before forward and backward pagination", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-legacy-"));
  const path = join(root, "index.sqlite");
  const index = new CursorIndex(path);
  t.after(async () => { index.close(); await rm(root, { recursive: true, force: true }); });
  const db = new DatabaseSync(path);
  const bodies = [
    { type: "reasoning", itemId: "item", text: "A" },
    { type: "message", role: "user", text: "Prompt" },
    { type: "reasoning", itemId: "item", text: "AB" },
    { type: "reasoning", itemId: "other", text: "Other" },
    { type: "reasoning", itemId: "item", text: "ABC" },
    { type: "reasoning", text: "Anonymous" },
    { type: "reasoning", text: "Anonymous again" },
  ];
  try {
    bodies.forEach((body, i) => db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL)")
      .run(nativeId, i + 1, `legacy-${i}`, JSON.stringify({ ...body, seq: i + 1, sessionId, ts: at })));
  } finally { db.close(); }
  assert.deepEqual(index.rows(nativeId, 0, 2).map(row => row.seq), [2, 4]);
  assert.deepEqual(index.rows(nativeId, 4, 2).map(row => row.seq), [5, 6]);
  assert.deepEqual(index.before(nativeId, 8, 2).map(row => row.seq), [7, 6]);
  assert.deepEqual(index.before(nativeId, 6, 2).map(row => row.seq), [5, 4]);
  assert.deepEqual(index.before(nativeId, 4, 2).map(row => row.seq), [2]);
});

test("codex observer streams progressive reasoning and deduplicates its rollout copy", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-reasoning-"));
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const file = join(sessions, "rollout.jsonl");
  const metadata = JSON.stringify({ type: "session_meta", payload: { id: nativeId } }) + "\n";
  await writeFile(file, metadata);
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize" || message.method === "hooks/list") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: nativeId, status: { type: "active", activeFlags: [] } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: nativeId, status: { type: "active", activeFlags: [] } } } });
  });
  await server.start();
  const statePath = join(root, "cursors.sqlite");
  let source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 20 });
  const events: HubEvent[] = [];
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === nativeId)?.capabilities.liveDelta);
  const peer = server.peers[0]!;
  const send = (delta: string) => peer.send({ method: "item/reasoning/summaryTextDelta", params: { threadId: nativeId, turnId: "turn", itemId: "item", summaryIndex: 0, delta } });
  send("Checking ");
  const first = await waitFor(() => events.find(event => event.type === "reasoning"));
  send("the result.");
  const latest = await waitFor(() => events.find(event => event.type === "reasoning" && event.text === "Checking the result."));
  assert.ok(latest.seq > first.seq);
  assert.equal(events.filter(event => event.type === "reasoning").length, 2);
  assert.deepEqual((await source.readEvents(nativeId, first.seq)).items.filter(event => event.type === "reasoning"), [latest]);
  await writeFile(file, metadata + JSON.stringify({ timestamp: at, type: "response_item", payload: { type: "reasoning", id: "item", summary: [{ text: "Checking the result." }] } }) + "\n");
  assert.deepEqual((await source.readEvents(nativeId)).items.filter(event => event.type === "reasoning"), [latest]);
  assert.equal(events.filter(event => event.type === "reasoning").length, 2);
  await source.stop();
  source = new CodexSource("test", { sessionsDir: sessions, statePath, appServerUrls: [], pollMs: 20 });
  await source.start(() => {});
  assert.deepEqual((await source.readEvents(nativeId)).items.filter(event => event.type === "reasoning"), [latest]);
});
