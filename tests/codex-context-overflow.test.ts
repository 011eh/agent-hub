import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexSource } from "../src/sources/codex/index.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";

const id = "context-overflow";
const timestamp = new Date(Date.now() - 60_000).toISOString();
const record = (type: string, payload: unknown, at = timestamp) => JSON.stringify({ timestamp: at, type, payload }) + "\n";
const rollout = (error?: string) => record("session_meta", { id, cwd: "/work" }) +
  record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] }) +
  record("event_msg", { type: "task_started", turn_id: "rollout-turn" }) +
  record("event_msg", { type: "task_complete", turn_id: "rollout-turn", error: error ? { message: error } : undefined });

async function sourceWorkspace(t: TestContext, content: string, appServerUrls: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-context-overflow-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const path = join(sessionsDir, "rollout-context-overflow.jsonl");
  await writeFile(path, content);
  const source = new CodexSource("test", {
    sessionsDir, statePath: join(root, "state.sqlite"), appServerUrls,
    appServer: { autoStart: false }, pollMs: 20,
  });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  return { source, path, meta: async () => (await source.listSessions()).find(value => value.nativeId === id)! };
}

test("Codex nested task_complete context overflow survives cached restart and clears on a new turn", async t => {
  const message = JSON.stringify({ error: { code: "context_too_large", message: "context_length_exceeded" } });
  const { source, path, meta } = await sourceWorkspace(t, rollout(message));
  const current = await meta();
  assert.equal(current.status, "error");
  assert.equal(current.lastError?.kind, "context_overflow");
  assert.equal(current.lastError?.message, message);
  await source.stop();
  await source.start(() => {});
  assert.deepEqual((await meta()).lastError, current.lastError);
  await appendFile(path, record("event_msg", { type: "task_started", turn_id: "next-turn" }, new Date().toISOString()));
  await source.readEvents(id);
  assert.equal((await meta()).status, "running");
  assert.equal((await meta()).lastError, undefined);
});

test("Codex turn/completed context overflow is a typed terminal failure", async t => {
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id, status: { type: "idle" } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id, status: { type: "idle" } } } });
  });
  await server.start();
  t.after(() => server.stop());
  const { source, meta } = await sourceWorkspace(t, rollout(), [server.url]);
  await waitFor(() => source.diagnostics()[0]?.connected);
  const peer = server.peers[0]!;
  peer.send({ method: "turn/started", params: { threadId: id, turn: { id: "live-turn" } } });
  await waitFor(async () => (await meta()).status === "running");
  peer.send({ method: "turn/completed", params: { threadId: id, turn: { id: "live-turn", status: "failed", error: { message: "context_too_large" } } } });
  await waitFor(async () => (await meta()).lastError?.kind === "context_overflow");
  const current = await meta();
  assert.equal(current.status, "error");
  assert.equal(current.lastError?.message, "context_too_large");
  peer.send({ method: "turn/started", params: { threadId: id, turn: { id: "next-live-turn" } } });
  await waitFor(async () => (await meta()).status === "running");
  assert.equal((await meta()).lastError, undefined);
});
