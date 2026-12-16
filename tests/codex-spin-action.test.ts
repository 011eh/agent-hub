import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { configFromFile } from "../src/config.ts";
import { hubLogger } from "../src/core/observability.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { NO_PROGRESS_RUN_LIMIT } from "../src/sources/codex/rollout.ts";
import { buildSources } from "../src/sources/index.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";

const stalledMs = 10 * 60_000;
const line = (at: number, type: string, payload: unknown) => JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload }) + "\n";
const emptyReasoning = (at: number) => line(at, "response_item", { type: "reasoning", summary: [], content: null });

async function setup(t: TestContext, options: {
  action?: "flag" | "interrupt";
  inactive?: boolean;
  waitingApproval?: boolean;
  offline?: boolean;
  readTurnId?: string;
  approvalOnRead?: boolean;
  waitingOnRead?: boolean;
  failInterrupt?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-spin-action-"));
  const id = basename(root);
  const sessionsDir = join(root, "sessions");
  const path = join(sessionsDir, "rollout-spin.jsonl");
  const old = Date.now() - stalledMs - 60_000;
  await mkdir(sessionsDir);
  await writeFile(path, line(old, "session_meta", { id, cwd: root })
    + line(old, "event_msg", { type: "task_started", turn_id: "turn-1" })
    + (options.inactive ? "" : emptyReasoning(Date.now()).repeat(NO_PROGRESS_RUN_LIMIT - 1)));
  let turnId = options.readTurnId ?? "turn-1";
  const status = options.waitingApproval ? { type: "active", activeFlags: ["waitingOnApproval"] } : { type: "active" };
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id, status }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id, status } } });
    if (message.method === "thread/loaded/list") peer.send({ id: message.id, result: { data: [id], nextCursor: null } });
    if (message.method === "thread/read") {
      if (options.approvalOnRead) peer.send({ id: "approval", method: "item/commandExecution/requestApproval", params: { threadId: id, turnId, itemId: "command", command: "echo test" } });
      const readStatus = options.waitingOnRead ? { type: "active", activeFlags: ["waitingOnApproval"] } : status;
      peer.send({ id: message.id, result: { thread: { id, status: readStatus, turns: [{ id: turnId, status: "inProgress" }] } } });
    }
    if (message.method === "turn/interrupt") {
      if (options.failInterrupt) peer.send({ id: message.id, error: { message: "Interrupt rejected" } });
      else peer.send({ id: message.id, result: {} });
    }
  });
  await server.start();
  const [source] = await buildSources(configFromFile({
    machine: "test", database: ":memory:", codexSpinAction: options.action,
    sources: { codex: {
      homeDir: root, sessionsDir, statePath: ":memory:", terminalPlatform: "linux",
      appServerUrls: options.offline ? [] : [server.url], appServer: { autoStart: false },
      pollMs: 60_000, runningWindowMs: 60 * 60_000, spinAction: "flag", debug: () => {},
    } },
  }, {}));
  assert.ok(source instanceof CodexSource);
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const meta = async () => (await source.listSessions()).find(session => session.nativeId === id)!;
  if (!options.offline) await waitFor(async () => (await meta()).capabilities.liveDelta);
  const append = async (records: string) => { await appendFile(path, records); await source.readEvents(id); };
  const spin = () => append(emptyReasoning(Date.now()));
  const interrupts = () => server.peers.flatMap(peer => peer.received).filter(message => message.method === "turn/interrupt");
  const logs = () => hubLogger.list().filter(entry => entry.component === "codex" && entry.message.includes(`test:codex:${id}`));
  const poll = async () => {
    await Promise.all(Array.from({ length: 5 }, () => source.listSessions()));
    // This round trip also drains earlier outgoing requests on the same connection.
    if (!options.offline) await source.control!.loadedThreads();
  };
  return { id, source, server, meta, append, spin, interrupts, logs, poll, setTurnId: (value: string) => { turnId = value; } };
}

test("Codex interrupts a spinning turn once, logs why, and handles a subsequent turn", async t => {
  const f = await setup(t, { action: "interrupt" });
  f.server.peers[0]!.send({ method: "turn/started", params: { threadId: f.id, turn: { id: "turn-1", status: "inProgress" } } });
  await waitFor(async () => (await f.meta()).lastPromptAt);
  await f.spin();
  await waitFor(() => f.interrupts().length === 1 && f.logs().some(entry => entry.message.includes("Automatically interrupted")));
  assert.deepEqual(f.interrupts()[0]!.params, { threadId: f.id, turnId: "turn-1" });
  assert.match(f.logs()[0]!.message, /spinning without visible progress/);
  await f.poll();
  assert.equal(f.interrupts().length, 1);

  const old = Date.now() - stalledMs - 60_000;
  await f.append(line(old, "response_item", { type: "reasoning", summary: [{ type: "summary_text", text: "Progress" }] }));
  assert.equal((await f.meta()).staleReason, undefined);
  await f.append(emptyReasoning(Date.now()).repeat(NO_PROGRESS_RUN_LIMIT));
  assert.equal((await f.meta()).staleReason, "spinning");
  await f.poll();
  assert.equal(f.interrupts().length, 1);

  f.setTurnId("turn-2");
  f.server.peers[0]!.send({ method: "turn/started", params: { threadId: f.id, turn: { id: "turn-2", status: "inProgress" } } });
  await f.append(line(old, "event_msg", { type: "task_started", turn_id: "turn-2" }) + emptyReasoning(Date.now()).repeat(NO_PROGRESS_RUN_LIMIT));
  await waitFor(() => f.interrupts().length === 2);
  assert.deepEqual(f.interrupts()[1]!.params, { threadId: f.id, turnId: "turn-2" });
  await f.poll();
  assert.equal(f.interrupts().length, 2);
});

test("Codex flag action preserves spinning flags without interrupting", async t => {
  const f = await setup(t, { action: "flag" });
  await f.spin();
  assert.equal((await f.meta()).staleReason, "spinning");
  await f.poll();
  assert.equal(f.interrupts().length, 0);
  assert.equal(f.logs().length, 0);
});

test("Codex defaults to flag and applies interrupt live without changing the stalled threshold", async t => {
  const f = await setup(t);
  await f.spin();
  await f.poll();
  assert.equal(f.interrupts().length, 0);
  f.source.configure({ contextWindows: {}, codexStalledMinutes: 10, codexSpinAction: "interrupt" });
  await waitFor(() => f.interrupts().length === 1);
  await f.poll();
  assert.equal(f.interrupts().length, 1);
});

test("Codex interrupt action leaves inactive turns flagged", async t => {
  const f = await setup(t, { action: "interrupt", inactive: true });
  const realNow = Date.now.bind(Date);
  t.mock.method(Date, "now", () => realNow() + stalledMs + 60_000);
  assert.equal((await f.meta()).staleReason, "inactive");
  await f.poll();
  assert.equal(f.interrupts().length, 0);
  assert.equal(f.logs().length, 0);
});

test("Codex interrupt action leaves approval-waiting turns alone", async t => {
  const f = await setup(t, { action: "interrupt", waitingApproval: true });
  await waitFor(async () => (await f.meta()).status === "waiting_approval");
  await f.spin();
  assert.equal((await f.meta()).staleReason, undefined);
  await f.poll();
  assert.equal(f.interrupts().length, 0);
  assert.equal(f.logs().length, 0);
});

test("Codex interrupt action leaves uncontrollable spinning turns flagged", async t => {
  const f = await setup(t, { action: "interrupt", offline: true });
  await f.spin();
  assert.equal((await f.meta()).staleReason, "spinning");
  assert.equal((await f.meta()).capabilities.control, false);
  await f.poll();
  assert.equal(f.interrupts().length, 0);
  assert.equal(f.logs().length, 0);
});

test("Codex automatic interrupt checks the open turn ID", async t => {
  const f = await setup(t, { action: "interrupt", readTurnId: "different-turn" });
  await f.spin();
  await waitFor(() => f.logs().some(entry => entry.message.includes("running turn changed")));
  await f.poll();
  assert.equal(f.interrupts().length, 0);
});

test("Codex automatic interrupt checks approvals that arrive during turn lookup", async t => {
  const f = await setup(t, { action: "interrupt", approvalOnRead: true });
  await f.spin();
  await waitFor(() => f.source.control!.pendingApprovals(f.id).length === 1);
  await f.poll();
  assert.equal(f.interrupts().length, 0);
});

test("Codex automatic interrupt checks native approval status even for an observed turn", async t => {
  const f = await setup(t, { action: "interrupt", waitingOnRead: true });
  f.server.peers[0]!.send({ method: "turn/started", params: { threadId: f.id, turn: { id: "turn-1", status: "inProgress" } } });
  await waitFor(async () => (await f.meta()).lastPromptAt);
  await f.spin();
  await waitFor(() => f.logs().some(entry => entry.message.includes("waiting for approval")));
  await f.poll();
  assert.equal(f.interrupts().length, 0);
});

test("Codex records a rejected automatic interrupt once per turn", async t => {
  const f = await setup(t, { action: "interrupt", failInterrupt: true });
  await f.spin();
  await waitFor(() => f.logs().some(entry => entry.message.includes("Interrupt rejected")));
  await f.poll();
  assert.equal(f.interrupts().length, 1);
  assert.equal(f.logs().length, 1);
  assert.equal((await f.meta()).staleReason, "spinning");
});
