import "./codex-env.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubStore } from "../src/core/store.ts";
import type { HubEvent } from "../src/model/index.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { CursorIndex } from "../src/sources/codex/cursors.ts";
import { mapItem, mapRecord, storedEvent } from "../src/sources/codex/mapping.ts";
import { codexTurnResult } from "../src/sources/codex/control.ts";

const envelope = (type = "MESSAGE", body = "Worker result\n\nMore detail") => `Message Type: ${type}\nTask name: /root\nSender: /root/worker\nPayload:\n${body}`;

for (const messageType of ["MESSAGE", "FINAL_ANSWER"]) test(`Codex maps ${messageType} routing and payload without producing an assistant reply`, () => {
  const text = envelope(messageType);
  const item = { type: "agent_message", id: "worker-message", author: "/root/worker", recipient: "/root", text };
  const [mapped] = mapRecord({ type: "response_item", payload: item });
  assert.deepEqual(mapped?.body, { type: "subagent_message", sender: "/root/worker", recipient: "/root", messageType, text: "Worker result\n\nMore detail", itemId: item.id });
  assert.deepEqual(mapped?.aliases, ["message:worker-message"]);
  assert.equal(codexTurnResult({ status: "completed", error: null, items: [
    { type: "agentMessage", text: "Main agent reply" },
    { ...item, type: "agentMessage" },
  ] }, "fallback").finalText, "Main agent reply");
  assert.deepEqual(mapItem({ ...item, author: undefined, recipient: undefined }, true)[0]?.body, { type: "message", role: "assistant", text, itemId: item.id });
});

test("Codex preserves malformed collaboration envelopes and ordinary agent messages", () => {
  const text = "Message Type: MESSAGE\nTask name: /root\nSender: /root/worker\nMissing payload header";
  const item = { type: "agent_message", author: "/root/worker", recipient: "/root", text };
  assert.deepEqual(mapItem(item, true)[0]?.body, { type: "subagent_message", sender: item.author, recipient: item.recipient, text });
  const original: HubEvent = { type: "message", role: "assistant", text, sessionId: "test:codex:parent", seq: 1, ts: "2026-12-04T00:00:00Z" };
  assert.deepEqual(storedEvent(original), original);
  for (const routing of [{}, { author: item.author }, { recipient: item.recipient }]) {
    assert.deepEqual(mapItem({ type: "agent_message", ...routing, text: "Ordinary reply" }, true)[0]?.body, { type: "message", role: "assistant", text: "Ordinary reply" });
  }
  const crlf = mapItem({ ...item, text: envelope("MESSAGE").replaceAll("\n", "\r\n") }, true)[0]?.body;
  assert.equal(crlf?.type === "subagent_message" && crlf.text, "Worker result\r\n\r\nMore detail");
});

test("persisted Codex cursor history converts old envelopes on forward, backward and restart reads without rewriting rows", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-subagent-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const statePath = join(root, "codex.sqlite");
  await writeFile(join(sessionsDir, "rollout-parent.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "parent" } }) + "\n");
  const index = new CursorIndex(statePath);
  const original = index.append("parent", "test:codex:parent", "2026-12-04T00:00:00Z", { body: { type: "message", role: "assistant", text: envelope("FINAL_ANSWER") }, aliases: [] }, "legacy")!;
  const before = index.rows("parent", 0, 10);
  index.close();
  let source = new CodexSource("test", { sessionsDir, statePath, appServerUrls: [], pollMs: 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  for (let restart = 0; restart < 2; restart++) {
    await source.start(() => {});
    const page = await source.readEvents("parent");
    assert.equal(page.items[0]?.type, "subagent_message");
    assert.equal(page.items[0]?.type === "subagent_message" && page.items[0].text, "Worker result\n\nMore detail");
    assert.equal(page.items[0]?.seq, original.seq);
    assert.equal(page.items[0]?.ts, original.ts);
    assert.deepEqual((await source.readBefore("parent", 2)).items, page.items);
    assert.equal((await source.listSessions())[0]?.title, undefined);
    await source.stop();
    source = new CodexSource("test", { sessionsDir, statePath, appServerUrls: [], pollMs: 60_000 });
  }
  const reopened = new CursorIndex(statePath);
  try { assert.deepEqual(reopened.rows("parent", 0, 10), before); } finally { reopened.close(); }
});

test("hub database history and public events convert legacy Codex envelopes while preserving stored text", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-subagent-store-"));
  const path = join(root, "hub.sqlite");
  let store = new HubStore(path, []);
  const sessionId = "test:codex:parent";
  store.upsertSession({ sessionId, machine: "test", kind: "codex", nativeId: "parent", status: "idle", capabilities: { control: false, status: true, liveDelta: false } });
  const original = store.append({ sessionId, seq: 0, ts: "2026-12-04T00:00:00Z", type: "message", role: "assistant", text: envelope() });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal((await store.readEvents(sessionId)).items[0]?.type, "subagent_message");
  assert.equal(store.publicEvent(original).type, "subagent_message");
  assert.equal(original.type === "message" && original.text, envelope());
  store.close();
  store = new HubStore(path, []);
  assert.equal((await store.readEvents(sessionId)).items[0]?.type, "subagent_message");
  assert.equal((await store.readTail(sessionId)).items[0]?.type, "subagent_message");
  assert.equal((await store.readBefore(sessionId, 2, 1)).items[0]?.type, "subagent_message");
  assert.equal(store.sessions.get(sessionId)?.title, undefined);
});
