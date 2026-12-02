import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HubStore } from "../src/core/store.ts";
import { JobRunner, continuationPrompt } from "../src/core/jobs.ts";
import { ControlError, type AgentSource, type ControlStartRequest, type Job, type SourceControl, type TurnHandle, type TurnPolicy, type TurnResult } from "../src/model/index.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { AgyDriver } from "../src/core/agy.ts";
import { setTimeout as delay } from "node:timers/promises";

class ControlledSource implements AgentSource {
  kind = "codex";
  capabilities = { liveDelta: true, status: true, control: true };
  starts: ControlStartRequest[] = [];
  sends: { nativeId: string; text: string; policy?: TurnPolicy }[] = [];
  interrupts: string[] = [];
  turns = new Map<string, (result: TurnResult) => void>();
  control: SourceControl = {
    start: async request => {
      this.starts.push(request);
      return this.turn(`session:${this.starts.length}`);
    },
    send: async (nativeId, text, policy) => { this.sends.push({ nativeId, text, ...(policy ? { policy } : {}) }); return this.turn(nativeId); },
    interrupt: async nativeId => { this.interrupts.push(nativeId); this.complete(nativeId, { outcome: "interrupted" }); },
    respond: async () => {},
    controllable: nativeId => nativeId.startsWith("session:"),
  };
  private turn(nativeId: string): TurnHandle {
    const done = new Promise<TurnResult>(resolve => { this.turns.set(nativeId, resolve); });
    return { nativeId, done };
  }
  complete(nativeId: string, result: TurnResult): void { this.turns.get(nativeId)!(result); this.turns.delete(nativeId); }
  async start() {}
  async stop() {}
  async listSessions() { return []; }
  async readEvents() { return { items: [], nextCursor: 0, hasMore: false }; }
}

function fixture(t: TestContext, maxConcurrent = 1, retry = 3) {
  const source = new ControlledSource();
  const store = new HubStore(":memory:", [source]);
  const runner = new JobRunner(store, { machine: "local", dispatch: { maxConcurrent, retry } }, { retryDelays: [0, 0, 0] });
  runner.start();
  t.after(async () => { await runner.stop(); store.close(); });
  return { source, store, runner };
}

function waitJob(store: HubStore, id: string, ready: (job: Job) => boolean = job => ["completed", "failed", "cancelled"].includes(job.state)): Promise<Job> {
  const job = store.getJob(id)!;
  if (ready(job)) return Promise.resolve(job);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error(`Job did not reach expected state: ${id}`)); }, 5000);
    const unsubscribe = store.subscribeJobs(next => {
      if (next.id !== id || !ready(next)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(next);
    });
  });
}

const request = (prompt: string) => ({ kind: "codex", cwd: process.cwd(), prompt });

test("follow-ups wait in session order while other sessions can start", async t => {
  const { source, store, runner } = fixture(t, 2);
  const initial = runner.dispatch(request("initial turn"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const otherId = "local:codex:session:other";
  store.upsertSession({ sessionId: otherId, machine: "local", kind: "codex", nativeId: "session:other", status: "idle", capabilities: source.capabilities });
  const first = await runner.dispatchChecked({ sessionId, prompt: "first" });
  const second = await runner.dispatchChecked({ sessionId, prompt: "second" });
  assert.equal(first.state, "queued");
  assert.equal(second.state, "queued");
  assert.ok(first.queueOrder! < second.queueOrder!);
  assert.equal(source.sends.length, 0);
  const other = runner.dispatch({ sessionId: otherId, prompt: "independent" });
  assert.equal(other.state, "running");
  assert.deepEqual(source.sends.map(call => call.text), ["independent"]);

  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, first.id, job => job.state === "running");
  assert.equal(runner.get(second.id).state, "queued");
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, second.id, job => job.state === "running");
  assert.deepEqual(source.sends.map(call => call.text), ["independent", "first", "second"]);
});

test("closing a running session cancels its queued follow-ups and running job before releasing control", async t => {
  const { source, store, runner } = fixture(t, 2);
  const first = runner.dispatch(request("hold"));
  const { sessionId } = await waitJob(store, first.id, job => !!job.sessionId);
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "running", loaded: true, capabilities: source.capabilities });
  const queued = [runner.dispatch({ sessionId, prompt: "first follow-up" }), runner.dispatch({ sessionId, prompt: "second follow-up" })];
  const closes: string[] = [];
  source.control.close = async nativeId => {
    closes.push(nativeId);
    assert.throws(() => runner.dispatch({ sessionId, prompt: "concurrent follow-up" }), { code: "busy" });
    assert.equal(runner.get(first.id).state, "cancelled");
    for (const job of queued) assert.equal(runner.get(job.id).state, "cancelled");
    store.upsertSession({ ...store.sessions.get(sessionId!)!, status: "idle", loaded: false });
    await Promise.resolve();
    assert.equal(source.sends.length, 0);
  };
  await Promise.all([runner.close(sessionId!), runner.close(sessionId!)]);
  assert.deepEqual(closes, ["session:1"]);
  assert.deepEqual(source.interrupts, ["session:1"]);
  assert.equal(runner.get(first.id).exitCode, 130);
  for (const job of queued) assert.equal(runner.get(job.id).exitCode, 130);
  assert.equal(store.sessions.has(sessionId!), true);
  const next = runner.dispatch({ sessionId, prompt: "resume later" });
  await waitJob(store, next.id, job => job.state === "running");
  assert.equal(source.sends.at(-1)?.text, "resume later");
});

test("external turns hold follow-ups until the store reports idle or error", async t => {
  const { source, store, runner } = fixture(t, 2);
  const sessionId = "local:codex:session:external";
  const meta = { sessionId, machine: "local", kind: "codex", nativeId: "session:external", status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  const first = runner.dispatch({ sessionId, prompt: "first" });
  store.upsertSession({ ...meta, status: "waiting_approval" });
  const second = runner.dispatch({ sessionId, prompt: "second" });
  assert.equal(first.state, "queued");
  assert.equal(second.state, "queued");
  assert.equal(source.sends.length, 0);

  store.append({ sessionId, seq: 1, ts: new Date().toISOString(), type: "status_changed", status: "idle" });
  await waitJob(store, first.id, job => job.state === "running");
  store.upsertSession({ ...meta, status: "running" });
  source.complete(meta.nativeId, { outcome: "completed" });
  await waitJob(store, first.id);
  assert.equal(runner.get(second.id).state, "queued");
  store.upsertSession({ ...meta, status: "error" });
  await waitJob(store, second.id, job => job.state === "running");
  assert.deepEqual(source.sends.map(call => call.text), ["first", "second"]);
});

test("new Codex jobs persist the effective policy at dispatch and explicit values win", async t => {
  const { source, runner, store } = fixture(t);
  const first = runner.dispatch(request("no default"));
  assert.equal(Object.hasOwn(source.starts[0]!, "approvalPolicy"), false);
  assert.equal(runner.get(first.id).approvalPolicy, undefined);
  runner.configure({ maxConcurrent: 1, codex: { approvalPolicy: "untrusted" } });
  const inherited = runner.dispatch(request("inherit at dispatch"));
  const explicit = runner.dispatch({ ...request("explicit"), approvalPolicy: "never" });
  assert.equal(inherited.approvalPolicy, "untrusted");
  assert.equal(runner.get(inherited.id).approvalPolicy, "untrusted");
  runner.configure({ maxConcurrent: 1, codex: { approvalPolicy: "on-request" } });
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, inherited.id, job => !!job.sessionId);
  assert.equal(source.starts[1]?.approvalPolicy, "untrusted");
  assert.equal(store.getJob(inherited.id)?.approvalPolicy, "untrusted");
  source.complete("session:2", { outcome: "completed" });
  await waitJob(store, explicit.id, job => !!job.sessionId);
  assert.equal(source.starts[2]?.approvalPolicy, "never");
  assert.equal(runner.get(explicit.id).approvalPolicy, "never");
  runner.configure({ maxConcurrent: 1 });
  const cleared = runner.dispatch(request("default removed"));
  source.complete("session:3", { outcome: "completed" });
  await waitJob(store, cleared.id, job => !!job.sessionId);
  assert.equal(Object.hasOwn(source.starts[3]!, "approvalPolicy"), false);
});

test("job approval policies reject other kinds and invalid shapes", t => {
  const { runner, store, source } = fixture(t);
  const sessionId = "local:codex:session:existing";
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:existing", status: "idle", capabilities: source.capabilities });
  for (const input of [
    { ...request("claude"), kind: "claude", approvalPolicy: "never" },
    { ...request("agy"), kind: "agy", approvalPolicy: "never" },
    ...[false, "on-failure", {}, { granular: { rules: true } }].map(approvalPolicy => ({ ...request("invalid"), approvalPolicy })),
  ]) assert.throws(() => runner.dispatch(input), { code: "invalid" });
  assert.equal(runner.list().length, 0);
});

test("Codex jobs store sandbox defaults at dispatch, preserve overrides and omit absent modes", async t => {
  const { source, runner, store } = fixture(t);
  const first = runner.dispatch(request("no sandbox default"));
  assert.equal(Object.hasOwn(source.starts[0]!, "sandbox"), false);
  assert.equal(runner.get(first.id).sandbox, undefined);
  runner.configure({ maxConcurrent: 1, codex: { sandbox: "workspace-write", approvalPolicy: "on-request" } });
  const inherited = runner.dispatch(request("inherit sandbox"));
  const explicit = runner.dispatch({ ...request("explicit sandbox"), sandbox: "read-only" });
  assert.equal(inherited.sandbox, "workspace-write");
  assert.equal(runner.get(inherited.id).sandbox, "workspace-write");
  assert.equal(explicit.sandbox, "read-only");
  assert.equal(explicit.approvalPolicy, "on-request");
  runner.configure({ maxConcurrent: 1, codex: { sandbox: "danger-full-access" } });
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, inherited.id, job => !!job.sessionId);
  assert.equal(source.starts[1]?.sandbox, "workspace-write");
  assert.equal(store.getJob(inherited.id)?.sandbox, "workspace-write");
  source.complete("session:2", { outcome: "completed" });
  await waitJob(store, explicit.id, job => !!job.sessionId);
  assert.equal(source.starts[2]?.sandbox, "read-only");
  runner.configure({ maxConcurrent: 1 });
  const cleared = runner.dispatch(request("removed sandbox default"));
  source.complete("session:3", { outcome: "completed" });
  await waitJob(store, cleared.id, job => !!job.sessionId);
  assert.equal(Object.hasOwn(source.starts[3]!, "sandbox"), false);
});

test("sandbox modes reject other job kinds and invalid values", t => {
  const { runner, store, source } = fixture(t);
  const sessionId = "local:codex:session:existing";
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:existing", status: "idle", capabilities: source.capabilities });
  for (const input of [
    { ...request("claude"), kind: "claude", sandbox: "workspace-write" },
    { ...request("agy"), kind: "agy", sandbox: "workspace-write" },
    ...[false, "workspaceWrite", "", 1, {}, []].map(sandbox => ({ ...request("invalid"), sandbox })),
  ]) assert.throws(() => runner.dispatch(input), { code: "invalid" });
  assert.equal(runner.list().length, 0);
});

test("transient retries recheck terminal busy state even after consent", async t => {
  const { source, store, runner } = fixture(t);
  let busy = false;
  let checks = 0;
  (source as AgentSource).refreshTerminal = async () => { checks++; return { state: "open", busy }; };
  const sessionId = "local:codex:session:existing";
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:existing", status: "idle", capabilities: source.capabilities });
  const job = await runner.dispatchChecked({ sessionId, prompt: "first", confirmTerminal: true });
  await waitJob(store, job.id, () => source.sends.length === 1);
  busy = true;
  source.complete("session:existing", { outcome: "failed", transient: true, error: "disconnected" });
  const failed = await waitJob(store, job.id);
  assert.equal(failed.state, "failed");
  assert.match(failed.error!, /Terminal turn is already running/);
  assert.equal(source.sends.length, 1);
  assert.equal(checks, 3);
});

test("cleared follow-up policies resolve to the current hub defaults", async t => {
  const { source, store, runner } = fixture(t);
  runner.configure({ codex: { approvalPolicy: "on-request", sandbox: "workspace-write" } });
  const sessionId = "local:codex:session:existing";
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:existing", status: "idle", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "override", approvalPolicy: "never", sandbox: "danger-full-access" });
  source.complete("session:existing", { outcome: "completed" });
  await waitJob(store, first.id);
  const cleared = runner.dispatch({ sessionId, prompt: "defaults", approvalPolicy: null, sandbox: null });
  assert.equal(cleared.approvalPolicy, "on-request");
  assert.equal(cleared.sandbox, "workspace-write");
  await waitJob(store, cleared.id, job => job.state === "running");
  assert.deepEqual(source.sends.at(-1)?.policy, { approvalPolicy: "on-request", sandbox: "workspace-write" });
  source.complete("session:existing", { outcome: "completed" });
  await waitJob(store, cleared.id);
});

test("queue enforces the cap across kinds and starts queued work in FIFO order", async t => {
  const { source, store, runner } = fixture(t);
  const first = runner.dispatch(request("first"));
  const second = runner.dispatch(request("second"));
  const third = runner.dispatch(request("third"));
  assert.equal(first.state, "running");
  assert.equal(second.state, "queued");
  assert.equal(third.state, "queued");
  assert.deepEqual(source.starts.map(value => value.prompt), ["first"]);
  source.complete("session:1", { outcome: "completed", finalText: "one" });
  await waitJob(store, second.id, value => !!value.sessionId);
  assert.deepEqual(source.starts.map(value => value.prompt), ["first", "second"]);
  source.complete("session:2", { outcome: "completed" });
  await waitJob(store, third.id, value => !!value.sessionId);
  assert.deepEqual(source.starts.map(value => value.prompt), ["first", "second", "third"]);
  source.complete("session:3", { outcome: "completed" });
  assert.equal((await waitJob(store, third.id)).exitCode, 0);
  assert.equal(runner.get(first.id).finalText, "one");
  assert.deepEqual(runner.list().map(value => value.id), [third.id, second.id, first.id]);
});

test("zero concurrency is unlimited and increasing the cap applies to queued jobs", async t => {
  const { source, runner } = fixture(t);
  runner.dispatch(request("one"));
  runner.dispatch(request("two"));
  runner.dispatch(request("three"));
  assert.equal(source.starts.length, 1);
  runner.configure({ maxConcurrent: 2 });
  assert.equal(source.starts.length, 2);
  runner.configure({ maxConcurrent: 0 });
  assert.equal(source.starts.length, 3);
});

test("transient errors retry with a continuation on the same session and then succeed", async t => {
  const { source, runner, store } = fixture(t);
  const job = runner.dispatch(request("original task"));
  const retried = new Promise<void>(resolve => {
    const send = source.control.send;
    t.mock.method(source.control, "send", async (...args: Parameters<typeof send>) => { const handle = await send(...args); resolve(); return handle; });
  });
  source.complete("session:1", { outcome: "failed", transient: true, error: "429" });
  await retried;
  assert.equal(source.starts.length, 1);
  assert.deepEqual(source.sends, [{ nativeId: "session:1", text: continuationPrompt }]);
  source.complete("session:1", { outcome: "completed", finalText: "finished" });
  const result = await waitJob(store, job.id);
  assert.equal(result.attempts, 2);
  assert.equal(result.finalText, "finished");
  assert.equal(result.error, undefined);
  assert.equal(result.exitCode, 0);
});

test("quota and exhausted retries return 75, other failures return 1", async t => {
  for (const [result, exitCode] of [
    [{ outcome: "failed", quota: true, transient: true, error: "usage limit" }, 75],
    [{ outcome: "failed", transient: true, error: "offline" }, 75],
    [{ outcome: "failed", error: "bad request" }, 1],
  ] as const) {
    const { source, runner, store } = fixture(t, 1, 0);
    const job = runner.dispatch(request("task"));
    source.complete("session:1", result);
    assert.equal((await waitJob(store, job.id)).exitCode, exitCode);
    assert.equal(source.sends.length, 0);
  }
});

test("three retries keep the same session and exhaust with exitCode 75", async t => {
  const { source, runner, store } = fixture(t);
  const job = runner.dispatch(request("task"));
  for (let attempt = 1; attempt <= 4; attempt++) {
    await waitJob(store, job.id, value => value.attempts === attempt);
    source.complete("session:1", { outcome: "failed", transient: true, error: "temporary" });
  }
  const result = await waitJob(store, job.id);
  assert.equal(result.state, "failed");
  assert.equal(result.attempts, 4);
  assert.equal(result.exitCode, 75);
  assert.equal(source.starts.length, 1);
  assert.equal(source.sends.length, 3);
});

test("the concurrency cap and FIFO order are shared by agent and agy jobs", async t => {
  const source = new ControlledSource();
  const store = new HubStore(":memory:", [source]);
  const runner = new JobRunner(store, { machine: "local", dispatch: { maxConcurrent: 1 } }, { agy: source.control });
  runner.start();
  t.after(async () => { await runner.stop(); store.close(); });
  const first = runner.dispatch(request("agent"));
  const second = runner.dispatch({ kind: "agy", cwd: process.cwd(), prompt: "agy" });
  const third = runner.dispatch(request("agent two"));
  assert.equal(second.state, "queued");
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, second.id, value => value.attempts === 1);
  source.complete("session:2", { outcome: "completed" });
  await waitJob(store, third.id, value => value.attempts === 1);
  assert.equal(runner.get(first.id).state, "completed");
  assert.equal(runner.get(second.id).sessionId, undefined);
  assert.deepEqual(source.starts.map(value => value.prompt), ["agent", "agy", "agent two"]);
});

test("queued and running jobs cancel, including cancellation before start returns its handle", async t => {
  const { source, runner, store } = fixture(t);
  const running = runner.dispatch(request("running"));
  const queued = runner.dispatch(request("queued"));
  assert.equal((await runner.cancel(queued.id)).state, "cancelled");
  assert.equal((await runner.cancel(running.id)).exitCode, 130);
  assert.deepEqual(source.interrupts, ["session:1"]);
  assert.equal(source.starts.length, 1);
  assert.equal((await runner.cancel(running.id)).state, "cancelled");
  assert.equal(store.getJob(queued.id)?.exitCode, 130);
});

test("interrupt and follow-ups wait for a reconnecting control backend instead of failing as not controllable", async t => {
  const { source, store, runner } = fixture(t);
  const job = runner.dispatch(request("running"));
  const { sessionId } = await waitJob(store, job.id, value => Boolean(value.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "running", capabilities: source.capabilities });
  let connected = false;
  t.mock.method(source.control, "controllable", (nativeId: string) => connected && nativeId.startsWith("session:"));
  source.control.ready = async () => { await delay(20); connected = true; };
  await runner.interrupt(sessionId!);
  assert.deepEqual(source.interrupts, ["session:1"]);
  connected = false;
  source.control.ready = async () => {};
  await assert.rejects(runner.interrupt(sessionId!), { code: "not_controllable" });
});

test("a failed interrupt preserves the running job and permits cancellation to be retried", async t => {
  const { source, runner } = fixture(t);
  const job = runner.dispatch(request("running"));
  const mock = t.mock.method(source.control, "interrupt", async () => { throw new ControlError("unavailable", "offline"); });
  await assert.rejects(runner.cancel(job.id), /offline/);
  assert.equal(runner.get(job.id).state, "running");
  const queued = runner.dispatch(request("queued"));
  assert.equal(queued.state, "queued");
  mock.mock.restore();
  assert.equal((await runner.cancel(job.id)).state, "cancelled");
  assert.equal(source.interrupts.length, 1);
});

test("cancellation waits for a pending start handle and interrupts the new native session", async t => {
  const { source, runner } = fixture(t);
  const started = Promise.withResolvers<TurnHandle>();
  const start = source.control.start;
  t.mock.method(source.control, "start", () => started.promise);
  const job = runner.dispatch(request("starting"));
  const cancellation = runner.cancel(job.id);
  const handle = await start({ cwd: process.cwd(), prompt: "starting" });
  started.resolve(handle);
  assert.equal((await cancellation).exitCode, 130);
  assert.deepEqual(source.interrupts, [handle.nativeId]);
});

test("cancelling a delayed retry prevents continuation and releases its queue slot", async t => {
  const { source, store, runner } = fixture(t);
  await runner.stop();
  const retryRunner = new JobRunner(store, { machine: "local", dispatch: { maxConcurrent: 1 } }, { retryDelays: [60_000] });
  retryRunner.start();
  t.after(() => retryRunner.stop());
  const job = retryRunner.dispatch(request("retry"));
  const waiting = waitJob(store, job.id, value => value.error === "temporary");
  source.complete("session:1", { outcome: "failed", transient: true, error: "temporary" });
  await waiting;
  assert.equal((await retryRunner.cancel(job.id)).state, "cancelled");
  assert.equal(source.sends.length, 0);
});

test("a follow-up resolves the source and opaque native ID and applies the parent link", async t => {
  const { source, runner, store } = fixture(t);
  const sessionId = "local:codex:session:existing";
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:existing", status: "idle", capabilities: source.capabilities });
  const job = runner.dispatch({ sessionId, prompt: "follow up", parentSessionId: "local:claude:parent" });
  assert.deepEqual(source.sends, [{ nativeId: "session:existing", text: "follow up" }]);
  assert.equal(store.sessions.get(sessionId)?.parentSessionId, "local:claude:parent");
  source.complete("session:existing", { outcome: "completed" });
  assert.equal((await waitJob(store, job.id)).sessionId, sessionId);
  const child = runner.dispatch({ ...request("child"), parentSessionId: sessionId });
  await waitJob(store, child.id, value => !!value.sessionId);
  store.upsertSession({ sessionId: "local:codex:session:1", machine: "local", kind: "codex", nativeId: "session:1", status: "running", capabilities: source.capabilities });
  assert.equal(store.sessions.get("local:codex:session:1")?.parentSessionId, sessionId);
});

test("restart fails running jobs, preserves the FIFO queue, and restores recorded parents", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-jobs-"));
  const database = join(dir, "hub.sqlite");
  let store = new HubStore(database);
  const base = { kind: "codex" as const, prompt: "task", cwd: process.cwd(), attempts: 0, createdAt: new Date().toISOString() };
  store.saveJob({ ...base, id: "running", state: "running", sessionId: "local:codex:child", parentSessionId: "local:claude:parent" });
  store.saveJob({ ...base, id: "queued-1", state: "queued", sandbox: "workspace-write", approvalPolicy: "on-request" });
  store.saveJob({ ...base, id: "queued-2", state: "queued" });
  store.close();
  const source = new ControlledSource();
  store = new HubStore(database, [source]);
  const runner = new JobRunner(store, { machine: "local", dispatch: { maxConcurrent: 1 } });
  t.after(async () => { await runner.stop(); store.close(); await rm(dir, { recursive: true, force: true }); });
  assert.equal(runner.get("running").state, "failed");
  assert.equal(runner.get("running").error, "hub restarted");
  assert.equal(runner.get("queued-1").sandbox, "workspace-write");
  assert.equal(runner.get("queued-1").approvalPolicy, "on-request");
  store.upsertSession({ sessionId: "local:codex:child", machine: "local", kind: "codex", nativeId: "child", status: "idle", capabilities: source.capabilities });
  assert.equal(store.sessions.get("local:codex:child")?.parentSessionId, "local:claude:parent");
  runner.start();
  assert.equal(runner.get("queued-1").state, "running");
  assert.equal(runner.get("queued-2").state, "queued");
  assert.equal(source.starts[0]?.sandbox, "workspace-write");
  assert.equal(source.starts[0]?.approvalPolicy, "on-request");
});

test("queued follow-ups and their edits survive restart in session order", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-follow-ups-"));
  const database = join(dir, "hub.sqlite");
  const source = new ControlledSource();
  let store = new HubStore(database, [source]);
  let runner = new JobRunner(store, { machine: "local", dispatch: { maxConcurrent: 2 } });
  t.after(async () => { await runner.stop(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const sessionId = "local:codex:session:existing";
  const meta = { sessionId, machine: "local", kind: "codex", nativeId: "session:existing", status: "running" as const, capabilities: source.capabilities };
  runner.start();
  store.upsertSession(meta);
  const first = runner.dispatch({ sessionId, prompt: "original" });
  const second = runner.dispatch({ sessionId, prompt: "second" });
  const items = [{ type: "command", name: "inspect" }];
  runner.edit(first.id, { prompt: "edited", items });
  await runner.stop();
  store.close();

  store = new HubStore(database, [source]);
  runner = new JobRunner(store, { machine: "local", dispatch: { maxConcurrent: 2 } });
  runner.start();
  assert.deepEqual(runner.list("queued").map(job => [job.id, job.queueOrder]), [[second.id, second.queueOrder], [first.id, first.queueOrder]]);
  assert.equal(source.sends.length, 0);
  store.upsertSession({ ...meta, status: "idle" });
  await waitJob(store, first.id, job => job.state === "running");
  assert.deepEqual(source.sends, [{ nativeId: meta.nativeId, text: "edited", policy: { items } }]);
  assert.equal(runner.get(second.id).state, "queued");
  source.complete(meta.nativeId, { outcome: "completed" });
  await waitJob(store, second.id, job => job.state === "running");
  assert.deepEqual(source.sends.map(call => call.text), ["edited", "second"]);
});

test("FakeControl produces prompts, approvals, completions and interruptions without real agents", async t => {
  const source = new FakeSource("local", 10, false, "codex");
  const store = new HubStore(":memory:", [source]);
  for (const meta of await source.listSessions()) store.upsertSession(meta);
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  const runner = new JobRunner(store, { machine: "local" });
  runner.start();
  t.after(async () => { await runner.stop(); await source.stop(); store.close(); });
  const job = runner.dispatch(request("[approval] execute"));
  const running = await waitJob(store, job.id, value => !!value.sessionId);
  const meta = store.sessions.get(running.sessionId!)!;
  assert.equal(meta.status, "waiting_approval");
  assert.equal(meta.capabilities.control, true);
  await runner.respond(meta.sessionId, meta.pendingApprovals![0]!.requestId, "accept");
  assert.equal((await waitJob(store, job.id)).exitCode, 0);
  const next = runner.dispatch({ sessionId: meta.sessionId, prompt: "[approval] pause" });
  await waitJob(store, next.id, value => !!value.sessionId && value.attempts === 1);
  assert.equal((await runner.cancel(next.id)).exitCode, 130);
  const events = await store.readEvents(meta.sessionId);
  assert.ok(events.items.some(event => event.type === "approval_request" && event.requestId));
});

test("agy preserves prompt arguments and returns stdout or a process error", async t => {
  const spawn = childProcess.spawn;
  const calls: unknown[][] = [];
  const mock = t.mock.method(childProcess, "spawn", (command: string, args: readonly string[], options: childProcess.SpawnOptionsWithoutStdio) => {
    calls.push([command, args, options]);
    return spawn(process.execPath, ["-e", "process.stdout.write(process.argv[1]);", args[1]!], options);
  });
  syncBuiltinESMExports();
  try {
    const driver = new AgyDriver();
    const prompt = 'line one\nquotes " & | $() %PATH%';
    const handle = await driver.start({ cwd: process.cwd(), prompt });
    assert.deepEqual(await handle.done, { outcome: "completed", finalText: prompt });
    assert.equal(calls[0]![0], "agy");
    assert.deepEqual(calls[0]![1], ["-p", prompt]);
    const options = calls[0]![2] as childProcess.SpawnOptions;
    assert.equal(options.cwd, process.cwd());
    assert.equal(options.shell, undefined);
    mock.mock.mockImplementation((_command: string, _args: readonly string[], options: childProcess.SpawnOptionsWithoutStdio) => spawn(process.execPath, ["-e", "process.stderr.write('failure'); process.exitCode = 2;"], options));
    const failed = await driver.start({ cwd: process.cwd(), prompt: "fail" });
    assert.equal((await failed.done).error, "failure");
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("agy cancellation kills its process tree", { timeout: 10000 }, async t => {
  const spawn = childProcess.spawn;
  let child: childProcess.ChildProcess | undefined;
  let descendant: number | undefined;
  const mock = t.mock.method(childProcess, "spawn", (command: string, args: readonly string[], options: childProcess.SpawnOptionsWithoutStdio) => {
    if (command !== "agy") return spawn(command, args, options);
    child = spawn(process.execPath, ["-e", "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); console.log(child.pid); setInterval(()=>{},1000);"], options);
    child.stdout!.once("data", chunk => { descendant = Number(String(chunk).trim()); });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const driver = new AgyDriver();
    const handle = await driver.start({ cwd: process.cwd(), prompt: "hold" });
    for (let count = 0; !descendant && count < 100; count++) await delay(10);
    assert.ok(descendant);
    await driver.interrupt(handle.nativeId);
    assert.notEqual((await handle.done).outcome, "completed");
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let count = 0; alive(descendant!) && count < 100; count++) await delay(10);
    assert.equal(alive(child!.pid!), false);
    assert.equal(alive(descendant!), false);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    try { if (child?.pid) process.kill(child.pid, "SIGKILL"); } catch {}
    try { if (descendant) process.kill(descendant, "SIGKILL"); } catch {}
  }
});

test("follow-ups reapply the session's approval policy and sandbox after a hub restart", async t => {
  const { source, store, runner } = fixture(t);
  const first = runner.dispatch({ ...request("guarded"), approvalPolicy: "on-request", sandbox: "workspace-write" });
  source.complete("session:1", { outcome: "completed" });
  const sessionId = (await waitJob(store, first.id)).sessionId!;
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  await runner.stop();
  // A new runner over the same store stands in for a restarted hub: nothing is held in memory.
  const restarted = new JobRunner(store, { machine: "local", dispatch: { maxConcurrent: 1 } }, { retryDelays: [0] });
  restarted.start();
  t.after(() => restarted.stop());
  const followUp = restarted.dispatch({ sessionId, prompt: "continue" });
  assert.deepEqual(source.sends.at(-1), { nativeId: "session:1", text: "continue", policy: { approvalPolicy: "on-request", sandbox: "workspace-write" } });
  assert.equal(followUp.approvalPolicy, "on-request");
  assert.equal(followUp.sandbox, "workspace-write");
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, followUp.id);
  const plain = "local:codex:session:plain";
  store.upsertSession({ sessionId: plain, machine: "local", kind: "codex", nativeId: "session:plain", status: "idle", capabilities: source.capabilities });
  const sends = source.sends.length;
  restarted.dispatch({ sessionId: plain, prompt: "no settings" });
  for (let wait = 0; source.sends.length === sends && wait < 100; wait++) await delay(10);
  assert.deepEqual(source.sends.at(-1), { nativeId: "session:plain", text: "no settings" });
});
