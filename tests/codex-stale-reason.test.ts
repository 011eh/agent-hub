import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexSource, type CodexSourceOptions } from "../src/sources/codex/index.ts";
import { NO_PROGRESS_RUN_LIMIT } from "../src/sources/codex/rollout.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";

const id = "stale-reason";
const stalledMs = 10 * 60_000;
const line = (at: number, type: string, payload: unknown) => JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload }) + "\n";
const started = (at: number) => line(at, "session_meta", { id, cwd: "/work" }) + line(at, "event_msg", { type: "task_started", turn_id: "turn" });
const emptyReasoning = (at: number) => line(at, "response_item", { type: "reasoning", summary: [], content: null });

async function workspace(t: TestContext, content: string, options: Partial<CodexSourceOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-stale-reason-"));
  const sessionsDir = join(root, "sessions");
  const path = join(sessionsDir, "rollout-stale.jsonl");
  await mkdir(sessionsDir);
  await writeFile(path, content);
  const source = new CodexSource("test", {
    homeDir: root, sessionsDir, statePath: join(root, "state.sqlite"), appServerUrls: [],
    terminalPlatform: "linux", pollMs: 60_000, runningWindowMs: 60 * 60_000, ...options,
  });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const meta = async () => (await source.listSessions()).find(session => session.nativeId === id)!;
  const append = async (record: string) => { await appendFile(path, record); await source.readEvents(id); };
  return { source, meta, append };
}

test("Codex staleReason reports inactivity and clears when visible progress resumes", async t => {
  const { meta, append } = await workspace(t, started(Date.now() - stalledMs - 60_000));
  assert.equal((await meta()).status, "unknown");
  assert.equal((await meta()).stale, true);
  assert.equal((await meta()).staleReason, "inactive");

  await append(line(Date.now(), "response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Progress resumed" }] }));
  assert.equal((await meta()).status, "running");
  assert.equal((await meta()).stale, false);
  assert.equal((await meta()).staleReason, undefined);
});

test("Codex staleReason reports a full spinning run despite fresh activity and clears on progress", async t => {
  const now = Date.now();
  const { meta, append } = await workspace(t, started(now - stalledMs - 60_000) + emptyReasoning(now).repeat(NO_PROGRESS_RUN_LIMIT - 1));
  assert.equal((await meta()).status, "running");
  assert.equal((await meta()).stale, false);
  assert.equal((await meta()).staleReason, undefined);

  await append(emptyReasoning(Date.now()));
  assert.equal((await meta()).status, "unknown");
  assert.equal((await meta()).stale, true);
  assert.equal((await meta()).staleReason, "spinning");

  await append(line(Date.now(), "response_item", { type: "reasoning", summary: [{ type: "summary_text", text: "Visible reasoning progress" }] }));
  assert.equal((await meta()).status, "running");
  assert.equal((await meta()).stale, false);
  assert.equal((await meta()).staleReason, undefined);
});

test("Codex prefers spinning when also inactive and clears staleReason for terminal turns", async t => {
  const old = Date.now() - stalledMs - 60_000;
  const { meta, append } = await workspace(t, started(old - 1) + emptyReasoning(old).repeat(NO_PROGRESS_RUN_LIMIT));
  assert.equal((await meta()).staleReason, "spinning");
  await append(line(Date.now(), "event_msg", { type: "task_complete", turn_id: "turn" }));
  assert.equal((await meta()).status, "idle");
  assert.equal((await meta()).stale, false);
  assert.equal((await meta()).staleReason, undefined);
});

test("Codex waiting approval suppresses staleReason for an otherwise spinning turn", async t => {
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id, status: { type: "active", activeFlags: ["waitingOnApproval"] } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id, status: { type: "active", activeFlags: ["waitingOnApproval"] } } } });
  });
  await server.start();
  t.after(() => server.stop());
  const old = Date.now() - stalledMs - 60_000;
  const { meta } = await workspace(t, started(old - 1) + emptyReasoning(old).repeat(NO_PROGRESS_RUN_LIMIT), {
    appServerUrls: [server.url], appServer: { autoStart: false },
  });
  await waitFor(async () => (await meta()).status === "waiting_approval");
  assert.equal((await meta()).stale, false);
  assert.equal((await meta()).staleReason, undefined);
});
