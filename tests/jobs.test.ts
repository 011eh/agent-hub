import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HubStore } from "../src/core/store.ts";
import { JobRunner, continuationPrompt } from "../src/core/jobs.ts";
import { ControlError, type AgentSource, type ControlStartRequest, type ForwardedInput, type Job, type SourceControl, type TurnHandle, type TurnPolicy, type TurnResult } from "../src/model/index.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { AgyDriver, agyEnvironment } from "../src/core/agy.ts";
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

function fixture(t: TestContext, maxConcurrent = 1, retry = 3, retryDelays = [0, 0, 0], kind = "codex", directReportMinutes = 30) {
  const source = new ControlledSource();
  source.kind = kind;
  const store = new HubStore(":memory:", [source]);
  const runner = new JobRunner(store, { machine: "local", dispatch: { maxConcurrent, retry, directReportMinutes } }, { retryDelays });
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

async function waitForCondition(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error("Condition did not become true");
    await delay(5);
  }
}

const request = (prompt: string) => ({ kind: "codex", cwd: process.cwd(), prompt });

for (const kind of ["codex", "claude"] as const) for (const external of [false, true]) test(
  `${kind} forwards unchanged effective UI settings in ${external ? "external" : "owned default"} turns`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0], kind);
    const effective = kind === "codex" ? { model: "fixture", approvalPolicy: "on-request" as const, sandbox: "read-only" as const }
      : { model: "claude-opus-5-5", permissionMode: "default" as const };
    source.control.defaults = async () => effective;
    const inputs: string[] = [];
    source.control.steer = async (_id, text) => { inputs.push(text); return { uuid: text }; };
    const nativeId = external ? "session:external" : "session:1";
    const sessionId = `local:${kind}:${nativeId}`;
    if (!external) {
      const initial = runner.dispatch({ ...request("initial with native defaults"), kind });
      await waitJob(store, initial.id, job => !!job.sessionId);
      assert.equal(runner.get(initial.id).model, undefined);
    }
    store.upsertSession({ sessionId, machine: "local", kind, nativeId, status: "running", capabilities: source.capabilities });
    const followup = await runner.dispatchChecked({ sessionId, prompt: "unchanged UI policy", ...effective });
    await waitJob(store, followup.id, job => !!job.forwardedInput);
    assert.deepEqual(inputs, ["unchanged UI policy"]);
    assert.deepEqual(source.sends, []);
    assert.equal(runner.get(followup.id).model, effective.model);
    const reset = await runner.dispatchChecked({ sessionId, prompt: "explicit reset", model: null });
    assert.equal(runner.get(reset.id).state, "queued");
    const inherited = await runner.dispatchChecked({ sessionId, prompt: "inherit queued reset" });
    assert.equal(runner.get(inherited.id).state, "queued");
    assert.equal(runner.get(inherited.id).model, null);
    assert.deepEqual(inputs, ["unchanged UI policy"]);
  },
);

for (const kind of ["codex", "claude"] as const) test(`${kind} effective comparison preserves actual queued policy barriers`, async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0], kind);
  const effective = kind === "codex" ? { model: "fixture", approvalPolicy: "on-request" as const, sandbox: "read-only" as const }
    : { model: "claude-opus-5-5", permissionMode: "default" as const };
  source.control.defaults = async () => effective;
  const inputs: string[] = [];
  source.control.steer = async (_id, text) => { inputs.push(text); return { uuid: text }; };
  const sessionId = `local:${kind}:session:external`;
  store.upsertSession({ sessionId, machine: "local", kind, nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const changed = await runner.dispatchChecked({ sessionId, prompt: "change actual policy", ...effective,
    ...(kind === "codex" ? { sandbox: "workspace-write" } : { permissionMode: "plan" }) });
  assert.equal(runner.get(changed.id).state, "queued");
  const inherited = await runner.dispatchChecked({ sessionId, prompt: "inherit changed policy" });
  assert.equal(runner.get(inherited.id).state, "queued");
  assert.deepEqual(inputs, []);
  assert.equal(store.sessions.get(sessionId)!.controlSettings?.[kind === "codex" ? "sandbox" : "permissionMode"],
    kind === "codex" ? "workspace-write" : "plan");
  assert.equal(runner.get(inherited.id)[kind === "codex" ? "sandbox" : "permissionMode"], kind === "codex" ? "workspace-write" : "plan");
});

test("Codex native queue admission compares UI defaults without adopting a queued model override", async t => {
  const { source, store, runner } = fixture(t);
  source.control.defaults = async () => ({ model: "fixture", approvalPolicy: "on-request", sandbox: "read-only" });
  const submissions: string[] = [];
  source.control.queueInput = async (_id, text, _items, clientId) => {
    submissions.push(text);
    return { nativeQueue: true, clientId, uuid: clientId, priority: "later", done: new Promise(() => {}) };
  };
  const initial = runner.dispatch(request("initial default turn"));
  const sessionId = (await waitJob(store, initial.id, job => !!job.sessionId)).sessionId!;
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:1", status: "running", capabilities: source.capabilities });
  const native = await runner.dispatchChecked({ sessionId, prompt: "native UI follow-up", model: "fixture", approvalPolicy: "on-request", sandbox: "read-only" });
  await waitJob(store, native.id, job => !!job.forwardedInput);
  const barrier = await runner.dispatchChecked({ sessionId, prompt: "different model", model: "different" });
  const after = await runner.dispatchChecked({ sessionId, prompt: "inherit different model" });
  assert.equal(runner.get(barrier.id).state, "queued");
  assert.equal(runner.get(after.id).state, "queued");
  assert.deepEqual(submissions, ["native UI follow-up"]);
});

test("synchronous follow-ups resolve native effective defaults before handoff", async t => {
  const { source, store, runner } = fixture(t);
  const ready = Promise.withResolvers<{ model: string }>();
  source.control.defaults = () => ready.promise;
  const inputs: string[] = [];
  source.control.steer = async (_id, text) => { inputs.push(text); return { uuid: text }; };
  const sessionId = "local:codex:session:external";
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const followup = runner.dispatch({ sessionId, prompt: "synchronous defaults", model: "fixture" });
  assert.equal(runner.get(followup.id).state, "queued");
  ready.resolve({ model: "fixture" });
  await waitJob(store, followup.id, job => !!job.forwardedInput);
  assert.deepEqual(inputs, ["synchronous defaults"]);
});

for (const kind of ["codex", "claude"] as const) test(`${kind} native observed settings win over defaults for external admission`, async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0], kind);
  source.control.defaults = async () => ({ model: "configured-default" });
  const inputs: string[] = [];
  source.control.steer = async (_id, text) => { inputs.push(text); return { uuid: text }; };
  const sessionId = `local:${kind}:session:external`;
  store.upsertSession({ sessionId, machine: "local", kind, nativeId: "session:external", status: "running", capabilities: source.capabilities,
    details: { updatedAt: new Date().toISOString(), model: { id: "native-current" }, ...(kind === "codex" ? { approvalPolicy: "never", sandbox: "workspace-write" }
      : { permissionMode: "acceptEdits" }) } });
  const followup = await runner.dispatchChecked({ sessionId, prompt: "observed UI settings", model: "native-current",
    ...(kind === "codex" ? { approvalPolicy: "never", sandbox: "workspace-write" } : { permissionMode: "acceptEdits" }) });
  await waitJob(store, followup.id, job => !!job.forwardedInput);
  assert.deepEqual(inputs, ["observed UI settings"]);
  const change = await runner.dispatchChecked({ sessionId, prompt: "switch to configured default", model: "configured-default" });
  assert.equal(runner.get(change.id).state, "queued");
  assert.deepEqual(inputs, ["observed UI settings"]);
});

for (const kind of ["codex", "claude"] as const) test(`${kind} concrete native defaults match an active explicit default reset`, async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0], kind);
  source.control.defaults = async () => ({ model: "native-default" });
  source.control.steer = async () => ({ uuid: "followup" });
  const initial = runner.dispatch({ ...request("default reset turn"), kind, model: null });
  const sessionId = (await waitJob(store, initial.id, job => !!job.sessionId)).sessionId!;
  store.upsertSession({ sessionId, machine: "local", kind, nativeId: "session:1", status: "running", capabilities: source.capabilities });
  const next = await runner.dispatchChecked({ sessionId, prompt: "same concrete default", model: "native-default" });
  await waitJob(store, next.id, job => !!job.forwardedInput);
  assert.equal(runner.get(next.id).state, "running");
});

for (const external of [false, true]) for (const withDraft of [false, true]) test(
  `Codex durable input promotes pending admission in FIFO order with ${external ? "external" : "owned"} turns ${withDraft ? "and a draft" : "without a draft"}`,
  async t => {
    const { source, store, runner } = fixture(t);
    const nativeId = external ? "session:external" : "session:1";
    const sessionId = `local:codex:${nativeId}`;
    const entered = Promise.withResolvers<void>(), admitted = Promise.withResolvers<void>();
    const results = new Map<string, PromiseWithResolvers<TurnResult>>();
    const submissions: string[] = [], promotions: string[] = [];
    source.control.queueInput = async (_id, text, items, clientId) => {
      submissions.push(text);
      if (text === "pending admission") { entered.resolve(); await admitted.promise; }
      if (text === "draft") assert.deepEqual(items, [{ type: "image", path: "C:\\draft.png" }]);
      const result = Promise.withResolvers<TurnResult>();
      results.set(text, result);
      return { nativeQueue: true, clientId, uuid: text, priority: "later", done: result.promise };
    };
    source.control.promoteInput = async (_id, uuid) => {
      promotions.push(uuid);
      return uuid === "already consumed" ? { status: "consumed" } : { status: "promoted", uuid };
    };
    let leader: Job | undefined;
    if (!external) {
      leader = runner.dispatch(request("initial"));
      await waitJob(store, leader.id, job => !!job.sessionId);
    }
    store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId, status: "running", capabilities: source.capabilities });
    const consumed = runner.dispatch({ sessionId, prompt: "already consumed" });
    await waitJob(store, consumed.id, job => !!job.forwardedInput);
    const pending = runner.dispatch({ sessionId, prompt: "pending admission" });
    await entered.promise;
    const promote = withDraft
      ? runner.dispatchChecked({ sessionId, prompt: "draft", items: [{ type: "image", path: "C:\\draft.png" }], interrupt: true })
      : runner.interrupt(sessionId, true);
    await delay(0);
    assert.deepEqual(promotions, []);
    admitted.resolve();
    await promote;
    assert.deepEqual(submissions, ["already consumed", "pending admission", ...(withDraft ? ["draft"] : [])]);
    assert.deepEqual(promotions, ["already consumed", "pending admission"]);
    assert.equal(runner.get(consumed.id).forwardedInput?.consumed, true);
    assert.equal(runner.get(pending.id).forwardedInput?.priority, "now");
    assert.equal(runner.get(pending.id).mergedInto, undefined);
    if (leader) {
      source.complete(nativeId, { outcome: "interrupted", finalText: "old result" });
      await waitJob(store, leader.id);
    }
    assert.equal(runner.get(pending.id).state, "running");
    for (const [text, result] of results) result.resolve({ outcome: "completed", finalText: `own ${text}` });
    assert.equal((await waitJob(store, pending.id)).finalText, "own pending admission");
    assert.equal((await waitJob(store, consumed.id)).finalText, "own already consumed");
    assert.deepEqual(source.sends, []);
    assert.deepEqual(source.interrupts, []);
  },
);

test("Codex native input survives Esc and restart, and restoration never resubmits its prompt", async t => {
  const { source, store, runner } = fixture(t);
  const sessionId = "local:codex:session:external";
  const handed = Promise.withResolvers<TurnResult>(), restored = Promise.withResolvers<TurnResult>();
  let submissions = 0;
  source.control.queueInput = async (_id, _text, _items, clientId) => {
    submissions++;
    return { nativeQueue: true, clientId, uuid: "native", priority: "later", done: handed.promise };
  };
  source.control.interrupt = async id => { source.interrupts.push(id); };
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const job = runner.dispatch({ sessionId, prompt: "preserve exactly once" });
  await waitJob(store, job.id, job => !!job.forwardedInput);
  await runner.interrupt(sessionId);
  assert.equal(runner.get(job.id).state, "running");
  await runner.stop();
  source.control.resumeInput = async (_id, saved) => {
    assert.equal(saved.clientId, job.id);
    assert.equal(saved.uuid, "native");
    return { ...saved, done: restored.promise };
  };
  const next = new JobRunner(store, { machine: "local", dispatch: { maxConcurrent: 1 } });
  t.after(() => next.stop());
  next.start();
  restored.resolve({ outcome: "completed", finalText: "restored native result" });
  assert.equal((await waitJob(store, job.id)).finalText, "restored native result");
  assert.equal(submissions, 1);
});

test("Codex restart reconciles admission recorded before the native acknowledgement", async t => {
  const { source, store, runner } = fixture(t);
  await runner.stop();
  const sessionId = "local:codex:session:external";
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const job: Job = { id: "admission", kind: "codex", state: "running", prompt: "unknown acknowledgement", sessionId,
    attempts: 1, createdAt: new Date().toISOString(), nativeAdmission: { clientId: "admission" } };
  store.saveJob(job);
  let reconciled = false;
  source.control.resumeInput = async (_id, saved) => {
    reconciled = true;
    assert.equal(saved.clientId, "admission");
    return { nativeQueue: true, clientId: "admission", uuid: "native", priority: "later",
      done: Promise.resolve({ outcome: "completed", finalText: "native response" }) };
  };
  const next = new JobRunner(store, { machine: "local", dispatch: { maxConcurrent: 1 } });
  t.after(() => next.stop());
  next.start();
  assert.equal((await waitJob(store, job.id)).finalText, "native response");
  assert.equal(reconciled, true);
  assert.equal(store.getJob(job.id)!.nativeAdmission, undefined);
  assert.deepEqual(source.sends, []);
});

test("Codex preserves earlier unconfirmed input ahead of later queued jobs and resumes forwarding after reconciliation", async t => {
  const { source, store, runner } = fixture(t);
  const sessionId = "local:codex:session:external";
  const submitted: string[] = [];
  const result = Promise.withResolvers<TurnResult>();
  const stateListener = Promise.withResolvers<(state: ForwardedInput) => void>();
  source.control.queueInput = async (_id, text, _items, clientId) => {
    submitted.push(text);
    return text === "older prompt" ? { nativeQueue: true, clientId, uncertain: true, done: result.promise,
      onState: listener => stateListener.resolve(listener) }
      : { nativeQueue: true, clientId, uuid: clientId, priority: "later", done: result.promise };
  };
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const older = runner.dispatch({ sessionId, prompt: "older prompt" });
  await waitJob(store, older.id, job => !!job.forwardedInput?.uncertain);
  const newer = runner.dispatch({ sessionId, prompt: "newer prompt" });
  await assert.rejects(runner.interrupt(sessionId, true), { code: "unavailable" });
  assert.deepEqual(submitted, ["older prompt"]);
  assert.equal(runner.get(older.id).state, "running");
  assert.equal(runner.get(newer.id).state, "queued");
  const updated = await stateListener.promise;
  updated({ nativeQueue: true, clientId: older.id, uuid: "older-native-id", priority: "later" });
  assert.equal((await waitJob(store, newer.id, job => !!job.forwardedInput?.uuid)).state, "running");
  assert.deepEqual(submitted, ["older prompt", "newer prompt"]);
  assert.deepEqual(source.sends, []);
  assert.deepEqual(source.interrupts, []);
  result.resolve({ outcome: "completed" });
  await Promise.all([waitJob(store, older.id), waitJob(store, newer.id)]);
});

for (const [kind, command] of [["codex", "subagent status"], ["claude", "delegate fallback ask"]] as const) test(
  `${kind} native hook commands retain their full prompt between queued ordinary messages`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0], kind);
    const sessionId = `local:${kind}:session:existing`;
    store.upsertSession({ sessionId, machine: "local", kind, nativeId: "session:existing", status: "idle", capabilities: source.capabilities });
    const first = runner.dispatch({ sessionId, prompt: "ordinary before" }, false);
    const hook = runner.dispatch({ sessionId, prompt: command }, false);
    const last = runner.dispatch({ sessionId, prompt: "ordinary after" }, false);
    runner.configure({ maxConcurrent: 1 });
    await waitJob(store, first.id, job => job.state === "running");
    assert.deepEqual(source.sends.map(call => call.text), ["ordinary before"]);
    source.complete("session:existing", { outcome: "completed" });
    await waitJob(store, hook.id, job => job.state === "running");
    assert.deepEqual(source.sends.map(call => call.text), ["ordinary before", command]);
    source.complete("session:existing", { outcome: "completed", finalText: "native hook feedback" });
    await waitJob(store, last.id, job => job.state === "running");
    assert.equal(runner.get(hook.id).finalText, "native hook feedback");
    assert.deepEqual(source.sends.map(call => call.text), ["ordinary before", command, "ordinary after"]);
  },
);

test("Codex hands hook commands early to separate native queue items", async t => {
  const { source, store, runner } = fixture(t);
  const sessionId = "local:codex:session:external";
  const inputs: string[] = [];
  source.control.queueInput = async (_id, text, _items, clientId) => {
    inputs.push(text);
    return { nativeQueue: true, clientId, uuid: clientId, priority: "later", done: new Promise(() => {}) };
  };
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "subagent status" });
  const second = runner.dispatch({ sessionId, prompt: "ordinary input" });
  const last = runner.dispatch({ sessionId, prompt: "subagent codex" });
  await waitJob(store, last.id, job => !!job.forwardedInput);
  assert.deepEqual(inputs, ["subagent status", "ordinary input", "subagent codex"]);
  for (const job of [first, second, last]) assert.equal(runner.get(job.id).mergedInto, undefined);
});

test("Codex durable inputs share a session slot and release it after their own result", async t => {
  const { source, store, runner } = fixture(t);
  const sessionId = "local:codex:session:external";
  const result = Promise.withResolvers<TurnResult>();
  source.control.queueInput = async (_id, _text, _items, clientId) => ({ nativeQueue: true, clientId, uuid: clientId, priority: "later", done: result.promise });
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "first native" });
  const second = runner.dispatch({ sessionId, prompt: "second native" });
  await waitJob(store, second.id, job => !!job.forwardedInput);
  const other = runner.dispatch(request("other session"));
  assert.equal(runner.get(other.id).state, "queued");
  result.resolve({ outcome: "completed" });
  await waitJob(store, first.id);
  await waitJob(store, other.id, job => !!job.sessionId);
  assert.equal(source.starts.length, 1);
});

test("cancelling a Codex durable job withdraws exactly its pending native input", async t => {
  const { source, store, runner } = fixture(t);
  const sessionId = "local:codex:session:external";
  const result = Promise.withResolvers<TurnResult>();
  const cancelled: string[] = [];
  source.control.queueInput = async (_id, _text, _items, clientId) => ({ nativeQueue: true, clientId, uuid: "native", priority: "later", done: result.promise });
  source.control.cancelInput = async (_id, uuid) => { cancelled.push(uuid); result.resolve({ outcome: "interrupted" }); return true; };
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const job = runner.dispatch({ sessionId, prompt: "cancel pending" });
  await waitJob(store, job.id, job => !!job.forwardedInput);
  assert.equal((await runner.cancel(job.id)).state, "cancelled");
  assert.deepEqual(cancelled, ["native"]);
  assert.deepEqual(source.interrupts, []);
});

test("Stop on a consumed Codex native job addresses its accepted turn", async t => {
  const { source, store, runner } = fixture(t);
  const sessionId = "local:codex:session:external", result = Promise.withResolvers<TurnResult>();
  source.control.queueInput = async (_id, _text, _items, clientId) => ({ nativeQueue: true, clientId, uuid: "native", consumed: true,
    turnId: "accepted-turn", priority: "now", done: result.promise });
  const stops: unknown[] = [];
  source.control.stopInput = async (_id, input) => { stops.push(input); result.resolve({ outcome: "interrupted" }); };
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const job = runner.dispatch({ sessionId, prompt: "stop my accepted turn" });
  await waitJob(store, job.id, job => !!job.forwardedInput);
  await runner.cancel(job.id);
  assert.equal((await waitJob(store, job.id)).state, "cancelled");
  assert.equal((stops[0] as { turnId: string }).turnId, "accepted-turn");
  assert.deepEqual(source.interrupts, []);
});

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
  await waitJob(store, second.id, job => job.state === "running");
  assert.equal(runner.get(second.id).mergedInto, first.id);
  assert.deepEqual(source.sends.map(call => call.text), ["independent", "first\n\nsecond"]);
});

for (const kind of ["codex", "claude"]) {
  test(`${kind}: busy sessions forward without a hub-owned turn and finish from source status`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    const sessionId = `local:${kind}:session:external`;
    const inputs: { text: string; priority: unknown }[] = [];
    source.control.steer = async (_id, text, _items, _turn, priority) => {
      inputs.push({ text, priority });
      return { uuid: `native-${inputs.length}` };
    };
    store.upsertSession({ sessionId, machine: "local", kind, nativeId: "session:external", status: "running", capabilities: source.capabilities });
    const first = await runner.dispatchChecked({ sessionId, prompt: "first" });
    const next = await runner.dispatchChecked({ sessionId, prompt: "second" });
    await waitJob(store, next.id, job => !!job.forwardedInput);
    assert.deepEqual(inputs, [{ text: "first", priority: kind === "claude" ? "later" : undefined },
      { text: "second", priority: kind === "claude" ? "later" : undefined }]);
    assert.equal(runner.get(first.id).forwardedInput?.uuid, "native-1");
    assert.deepEqual(source.sends, []);
    store.upsertSession({ ...store.sessions.get(sessionId)!, status: "idle", lastTurnMarker: "completed" });
    for (const job of [first, next]) assert.equal((await waitJob(store, job.id)).state, "completed");
  });

  test(`${kind}: externally forwarded jobs share the accepting turn's native result`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    const sessionId = `local:${kind}:session:external`;
    const result = Promise.withResolvers<TurnResult>();
    const admissions: Array<{ expected?: string; track?: boolean }> = [];
    source.control.steer = async (_id, _text, _items, expected, _priority, track) => {
      admissions.push({ expected, track });
      return { uuid: kind === "claude" ? `input-${admissions.length}` : undefined, turnId: "accepted-turn", done: result.promise };
    };
    store.upsertSession({ sessionId, machine: "local", kind, nativeId: "session:external", status: "running", capabilities: source.capabilities });
    const first = await runner.dispatchChecked({ sessionId, prompt: "first" });
    const second = await runner.dispatchChecked({ sessionId, prompt: "second" });
    await waitJob(store, second.id, job => !!job.forwardedInput);
    assert.deepEqual(admissions, [{ expected: undefined, track: true }, { expected: "accepted-turn", track: undefined }]);
    store.upsertSession({ ...store.sessions.get(sessionId)!, status: "idle", lastTurnMarker: "completed" });
    await delay(0);
    assert.equal(runner.get(first.id).state, "running");
    result.resolve({ outcome: "failed", finalText: "partial reply from accepted turn", error: "turn failed" });
    for (const job of [first, second]) {
      const finished = await waitJob(store, job.id);
      assert.equal(finished.state, "failed");
      assert.equal(finished.finalText, "partial reply from accepted turn");
      assert.equal(finished.error, "turn failed");
    }
  });

  for (const code of ["busy", "not_found"] as const) test(`${kind}: externally rejected ${code} input waits in the hub queue`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    const sessionId = `local:${kind}:session:external`;
    let admissions = 0;
    source.control.steer = async () => { admissions++; throw new ControlError(code, "No accepting turn"); };
    store.upsertSession({ sessionId, machine: "local", kind, nativeId: "session:external", status: "running", capabilities: source.capabilities });
    const first = await runner.dispatchChecked({ sessionId, prompt: "first" });
    await waitJob(store, first.id, job => job.state === "queued");
    const next = runner.dispatch({ sessionId, prompt: "second" });
    await delay(0);
    assert.equal(admissions, 1);
    assert.equal(runner.get(next.id).state, "queued");
    store.upsertSession({ ...store.sessions.get(sessionId)!, status: "idle" });
    await waitJob(store, first.id, job => job.state === "running");
    assert.deepEqual(source.sends.map(send => send.text), ["first\n\nsecond"]);
  });

  for (const prompt of ["/compact", "! echo hello"]) test(`${kind}: external command ${prompt} stays behind the running turn`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    const sessionId = `local:${kind}:session:external`;
    let admissions = 0;
    source.control.steer = async () => { admissions++; };
    store.upsertSession({ sessionId, machine: "local", kind, nativeId: "session:external", status: "running", capabilities: source.capabilities });
    const command = runner.dispatch({ sessionId, prompt });
    const next = runner.dispatch({ sessionId, prompt: "after command" });
    assert.equal(command.state, "queued");
    assert.equal(next.state, "queued");
    assert.equal(admissions, 0);
  });

  for (const immediate of [false, true]) test(`${kind}: external setting changes stay queued${immediate ? " when sending immediately" : ""}`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    const sessionId = `local:${kind}:session:external`;
    let admissions = 0;
    source.control.steer = async () => { admissions++; };
    source.control.interrupt = async () => { source.interrupts.push("session:external"); };
    store.upsertSession({ sessionId, machine: "local", kind, nativeId: "session:external", status: "running",
      capabilities: source.capabilities, controlSettings: { model: "original" } });
    const changed = await runner.dispatchChecked({ sessionId, prompt: "new model", model: "different", ...(immediate ? { interrupt: true } : {}) });
    const next = runner.dispatch({ sessionId, prompt: "after new model" });
    assert.equal(runner.get(changed.id).state, "queued");
    assert.equal(next.state, "queued");
    assert.equal(admissions, 0);
    assert.equal(source.interrupts.length, immediate ? 1 : 0);
  });

  test(`${kind}: native queued input reaches the active turn and shares its result within one slot`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    const steered: { text: string; items: unknown }[] = [];
    source.control.steer = async (_nativeId, text, items) => { steered.push({ text, items }); };
    const initial = runner.dispatch({ ...request("initial"), kind });
    const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
    store.upsertSession({ sessionId: sessionId!, machine: "local", kind, nativeId: "session:1", status: "running", capabilities: source.capabilities });
    const items = [{ type: "file" as const, name: "input.ts", path: join(process.cwd(), "input.ts") }];
    const first = await runner.dispatchChecked({ sessionId, prompt: "first", items });
    const second = await runner.dispatchChecked({ sessionId, prompt: "second" });
    await waitJob(store, second.id, job => job.state === "running");
    assert.deepEqual(steered, [{ text: "first", items }, { text: "second", items: [] }]);
    assert.equal(runner.get(first.id).mergedInto, initial.id);
    assert.equal(runner.get(second.id).mergedInto, initial.id);
    assert.deepEqual(source.sends, []);
    assert.deepEqual(source.interrupts, []);
    source.complete("session:1", { outcome: "completed", finalText: "all input handled" });
    for (const job of [initial, first, second]) assert.equal((await waitJob(store, job.id)).finalText, "all input handled");
  });

  test(`${kind}: native admission preserves command and settings barriers`, async t => {
    for (const barrier of [{ prompt: "/compact" }, { prompt: "new model", model: "different" }]) {
      await t.test(barrier.prompt, async t => {
        const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
        const steered: string[] = [];
        source.control.steer = async (_id, text) => { steered.push(text); };
        const initial = runner.dispatch({ ...request("initial"), kind });
        const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
        store.upsertSession({ sessionId: sessionId!, machine: "local", kind, nativeId: "session:1", status: "running", capabilities: source.capabilities });
        const command = runner.dispatch({ sessionId, ...barrier });
        const next = runner.dispatch({ sessionId, prompt: "after barrier" });
        assert.equal(command.state, "queued");
        assert.equal(next.state, "queued");
        assert.deepEqual(steered, []);
      });
    }
  });

  test(`${kind}: rejected native input stays queued until the active turn ends`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    let admissions = 0;
    source.control.steer = async () => { admissions++; throw new ControlError("busy", "Turn changed"); };
    const initial = runner.dispatch({ ...request("initial"), kind });
    const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
    store.upsertSession({ sessionId: sessionId!, machine: "local", kind, nativeId: "session:1", status: "running", capabilities: source.capabilities });
    const next = runner.dispatch({ sessionId, prompt: "follow-up" });
    await waitJob(store, next.id, job => job.state === "queued");
    const later = runner.dispatch({ sessionId, prompt: "later" });
    assert.equal(admissions, 1);
    assert.equal(runner.get(next.id).mergedInto, undefined);
    store.upsertSession({ ...store.sessions.get(sessionId!)!, status: "idle" });
    source.complete("session:1", { outcome: "completed" });
    await waitJob(store, later.id, job => job.state === "running");
    assert.deepEqual(source.sends.map(call => call.text), ["follow-up\n\nlater"]);
  });

  test(`${kind}: rejected native admission preserves older queued work on other sessions`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    const admission = Promise.withResolvers<void>();
    source.control.steer = async () => admission.promise;
    const initial = runner.dispatch({ ...request("initial"), kind });
    const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
    store.upsertSession({ sessionId: sessionId!, machine: "local", kind, nativeId: "session:1", status: "running", capabilities: source.capabilities });
    const otherId = `local:${kind}:session:other`;
    store.upsertSession({ sessionId: otherId, machine: "local", kind, nativeId: "session:other", status: "idle", capabilities: source.capabilities });
    const older = runner.dispatch({ sessionId: otherId, prompt: "older work" });
    const next = runner.dispatch({ sessionId, prompt: "newer input" });
    store.upsertSession({ ...store.sessions.get(sessionId!)!, status: "idle" });
    source.complete("session:1", { outcome: "completed" });
    admission.reject(new ControlError("busy", "Turn finished"));
    await waitJob(store, older.id, job => job.state === "running");
    assert.equal(runner.get(next.id).state, "queued");
    assert.deepEqual(source.sends.map(call => call.text), ["older work"]);
  });

  test(`${kind}: native admission failures fail only the submitted input`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    source.control.steer = async () => { throw new ControlError("invalid", "Unsupported input"); };
    const initial = runner.dispatch({ ...request("initial"), kind });
    const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
    store.upsertSession({ sessionId: sessionId!, machine: "local", kind, nativeId: "session:1", status: "running", capabilities: source.capabilities });
    const next = runner.dispatch({ sessionId, prompt: "follow-up" });
    assert.equal((await waitJob(store, next.id)).error, "Unsupported input");
    assert.equal(runner.get(initial.id).state, "running");
    source.complete("session:1", { outcome: "completed" });
    assert.equal((await waitJob(store, initial.id)).state, "completed");
  });

  test(`${kind}: completion waits for native input admission`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    const admitted = Promise.withResolvers<void>();
    source.control.steer = async () => admitted.promise;
    const initial = runner.dispatch({ ...request("initial"), kind });
    const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
    store.upsertSession({ sessionId: sessionId!, machine: "local", kind, nativeId: "session:1", status: "running", capabilities: source.capabilities });
    const next = runner.dispatch({ sessionId, prompt: "follow-up" });
    source.complete("session:1", { outcome: "completed", finalText: "done" });
    await Promise.resolve();
    assert.equal(runner.get(initial.id).state, "running");
    admitted.resolve();
    assert.equal((await waitJob(store, next.id)).finalText, "done");
    assert.equal((await waitJob(store, initial.id)).state, "completed");
  });

  test(`${kind}: cancelling native input interrupts its active turn and every accepted member`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    source.control.steer = async () => {};
    const initial = runner.dispatch({ ...request("initial"), kind });
    const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
    store.upsertSession({ sessionId: sessionId!, machine: "local", kind, nativeId: "session:1", status: "running", capabilities: source.capabilities });
    const next = runner.dispatch({ sessionId, prompt: "follow-up" });
    await runner.cancel(next.id);
    assert.deepEqual(source.interrupts, ["session:1"]);
    for (const job of [initial, next]) assert.equal(runner.get(job.id).state, "cancelled");
  });

  test(`${kind}: approval resolution forwards waiting input through the active native turn`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], kind);
    const steered: string[] = [];
    source.control.steer = async (_id, text) => { steered.push(text); };
    const initial = runner.dispatch({ ...request("initial"), kind });
    const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
    store.upsertSession({ sessionId: sessionId!, machine: "local", kind, nativeId: "session:1", status: "waiting_approval", capabilities: source.capabilities });
    const next = runner.dispatch({ sessionId, prompt: "follow-up" });
    assert.equal(next.state, "queued");
    store.upsertSession({ ...store.sessions.get(sessionId!)!, status: "running" });
    await waitJob(store, next.id, job => job.state === "running");
    assert.deepEqual(steered, ["follow-up"]);
  });
}

for (const external of [false, true]) for (const cancelled of [false, true]) {
  test(`Claude recall ${cancelled ? "withdraws" : "reports consumed"} ${external ? "external" : "hub-owned"} native input`, async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
    let sessionId = "local:claude:session:external";
    let initial: Job | undefined;
    if (!external) {
      initial = runner.dispatch({ ...request("initial"), kind: "claude" });
      sessionId = (await waitJob(store, initial.id, job => !!job.sessionId)).sessionId!;
    }
    const nativeId = external ? "session:external" : "session:1";
    const priorities: unknown[] = [];
    source.control.steer = async (_id, _text, _items, _turn, priority) => { priorities.push(priority); return { uuid: "native-queued" }; };
    const recalls: string[] = [];
    source.control.cancelInput = async (_id, uuid) => { recalls.push(uuid); return cancelled; };
    store.upsertSession({ sessionId, machine: "local", kind: "claude", nativeId, status: "running", capabilities: source.capabilities });
    const next = await runner.dispatchChecked({ sessionId, prompt: "recall this" });
    await waitJob(store, next.id, job => !!job.forwardedInput?.uuid);
    if (cancelled) {
      const recalled = await runner.unqueue(next.id);
      assert.equal(recalled.prompt, "recall this");
      assert.equal(recalled.state, "cancelled");
    } else {
      await assert.rejects(runner.unqueue(next.id), { code: "input_consumed" });
      assert.equal(runner.get(next.id).forwardedInput?.consumed, true);
      await assert.rejects(runner.unqueue(next.id), { code: "input_consumed" });
    }
    assert.deepEqual(priorities, ["later"]);
    assert.deepEqual(recalls, ["native-queued"]);
    assert.deepEqual(source.interrupts, []);
    store.upsertSession({ ...store.sessions.get(sessionId)!, status: "idle" });
    if (initial) source.complete(nativeId, { outcome: "completed" });
    await delay(0);
    assert.equal(runner.get(next.id).state, cancelled ? "cancelled" : "completed");
    if (initial) assert.equal((await waitJob(store, initial.id)).state, "completed");
  });
}

test("Codex forwarded input cannot be recalled and queued fallback input remains recallable", async t => {
  const { source, store, runner } = fixture(t);
  source.control.steer = async () => {};
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => !!job.sessionId);
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "running", capabilities: source.capabilities });
  const next = await runner.dispatchChecked({ sessionId, prompt: "steer this" });
  await waitJob(store, next.id, job => !!job.forwardedInput);
  await assert.rejects(runner.unqueue(next.id), { code: "input_not_cancellable" });
  assert.deepEqual(source.interrupts, []);
  const command = runner.dispatch({ sessionId, prompt: "/compact" });
  assert.equal((await runner.unqueue(command.id)).state, "cancelled");
});

test("recalling the first externally forwarded Claude input keeps subsequent inputs tracked", async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
  const sessionId = "local:claude:session:external";
  let uuid = 0;
  source.control.steer = async () => ({ uuid: `native-${++uuid}` });
  source.control.cancelInput = async () => true;
  store.upsertSession({ sessionId, machine: "local", kind: "claude", nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const first = await runner.dispatchChecked({ sessionId, prompt: "first" });
  const second = await runner.dispatchChecked({ sessionId, prompt: "second" });
  await waitJob(store, second.id, job => !!job.forwardedInput);
  assert.equal((await runner.unqueue(first.id)).state, "cancelled");
  assert.equal(runner.get(second.id).mergedInto, undefined);
  const third = await runner.dispatchChecked({ sessionId, prompt: "third" });
  await waitJob(store, third.id, job => !!job.forwardedInput);
  assert.equal(runner.get(third.id).mergedInto, second.id);
  assert.deepEqual(source.interrupts, []);
  store.upsertSession({ ...store.sessions.get(sessionId)!, status: "idle" });
  for (const job of [second, third]) assert.equal((await waitJob(store, job.id)).state, "completed");
  assert.equal(runner.get(first.id).state, "cancelled");
});

test("concurrent native recalls serialize each cancellation", async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
  const initial = runner.dispatch({ ...request("initial"), kind: "claude" });
  const { sessionId } = await waitJob(store, initial.id, job => !!job.sessionId);
  let uuid = 0;
  source.control.steer = async () => ({ uuid: `native-${++uuid}` });
  let concurrent = 0;
  let maxConcurrent = 0;
  source.control.cancelInput = async () => {
    maxConcurrent = Math.max(maxConcurrent, ++concurrent);
    await delay(0);
    concurrent--;
    return true;
  };
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "claude", nativeId: "session:1", status: "running", capabilities: source.capabilities });
  const jobs = [];
  for (const prompt of ["first", "second", "third"]) {
    const job = await runner.dispatchChecked({ sessionId, prompt });
    await waitJob(store, job.id, job => !!job.forwardedInput);
    jobs.push(job);
  }
  const recalled = await Promise.all(jobs.map(job => runner.unqueue(job.id)));
  assert.equal(maxConcurrent, 1);
  assert.ok(recalled.every(job => job.state === "cancelled"));
  assert.deepEqual(source.interrupts, []);
  source.complete("session:1", { outcome: "completed" });
  assert.equal((await waitJob(store, initial.id)).state, "completed");
});

test("Claude immediate input reaches an external turn with now priority", async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
  const sessionId = "local:claude:session:external";
  const priorities: unknown[] = [];
  source.control.steer = async (_id, _text, _items, _turn, priority) => { priorities.push(priority); return { uuid: "native-now" }; };
  store.upsertSession({ sessionId, machine: "local", kind: "claude", nativeId: "session:external", status: "running", capabilities: source.capabilities });
  const job = await runner.dispatchChecked({ sessionId, prompt: "now", interrupt: true });
  assert.equal(job.state, "running");
  assert.deepEqual(priorities, ["now"]);
  assert.deepEqual(source.interrupts, []);
  store.upsertSession({ ...store.sessions.get(sessionId)!, status: "idle" });
  assert.equal((await waitJob(store, job.id)).state, "completed");
});

for (const external of [false, true]) test(`queue-only promotion expedites pending Claude inputs in an ${external ? "external" : "owned"} turn`, async t => {
  const { source, runner, store } = fixture(t, 1, 3, [0], "claude");
  const nativeId = external ? "session:external" : "session:1";
  const sessionId = `local:claude:${nativeId}`;
  const entered = Promise.withResolvers<void>(), admitted = Promise.withResolvers<void>();
  const result = Promise.withResolvers<TurnResult>();
  const submissions: string[] = [], promotions: string[] = [];
  source.control.steer = async (_id, text, _items, _turn, priority, trackTurn) => {
    submissions.push(`${priority}:${text}`);
    if (text === "pending admission") { entered.resolve(); await admitted.promise; }
    return { uuid: text, ...(trackTurn ? { turnId: "external", done: result.promise } : {}) };
  };
  source.control.promoteInput = async (_id, uuid) => {
    promotions.push(uuid);
    return uuid === "consumed" ? { status: "consumed" } : { status: "promoted", uuid: `${uuid}-now` };
  };
  if (!external) {
    const leader = runner.dispatch({ ...request("initial"), kind: "claude" });
    await waitJob(store, leader.id, job => !!job.sessionId);
  }
  store.upsertSession({ sessionId, machine: "local", kind: "claude", nativeId, status: "running", capabilities: source.capabilities });
  const earlier = await runner.dispatchChecked({ sessionId, prompt: "earlier" });
  const consumed = await runner.dispatchChecked({ sessionId, prompt: "consumed" });
  await waitJob(store, consumed.id, job => !!job.forwardedInput);
  const now = await runner.dispatchChecked({ sessionId, prompt: "already immediate", interrupt: true });
  await runner.interrupt(sessionId, true);
  assert.deepEqual(promotions, ["earlier", "consumed"]);
  const pending = runner.dispatch({ sessionId, prompt: "pending admission" });
  await entered.promise;
  const local = runner.dispatch({ sessionId, prompt: "hub queue" }, false);
  const flushes = [runner.interrupt(sessionId, true), runner.interrupt(sessionId, true)];
  admitted.resolve();
  await Promise.all(flushes);
  await runner.interrupt(sessionId, true);
  assert.deepEqual(promotions, ["earlier", "consumed", "pending admission"]);
  assert.deepEqual(submissions, ["later:earlier", "later:consumed", "now:already immediate", "later:pending admission", "now:hub queue"]);
  assert.equal(runner.get(earlier.id).forwardedInput?.uuid, "earlier-now");
  assert.equal(runner.get(consumed.id).forwardedInput?.consumed, true);
  for (const job of [earlier, now, pending, local]) assert.equal(runner.get(job.id).forwardedInput?.priority, "now");
  assert.deepEqual(source.interrupts, []);
  store.upsertSession({ ...store.sessions.get(sessionId)!, status: "idle" });
  const final = { outcome: "completed" as const, finalText: "expedited inputs handled" };
  if (external) result.resolve(final);
  else source.complete(nativeId, final);
  for (const job of [earlier, consumed, now, pending, local]) assert.equal((await waitJob(store, job.id)).finalText, final.finalText);
});

test("queue-only sending completes when an in-flight external admission rejects", async t => {
  const { source, runner, store } = fixture(t, 1, 3, [0], "claude");
  const nativeId = "session:external", sessionId = `local:claude:${nativeId}`;
  const meta = { sessionId, machine: "local", kind: "claude", nativeId, status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  const admission = Promise.withResolvers<void>();
  source.control.steer = async () => { await admission.promise; throw new ControlError("busy", "native queue closed"); };
  source.control.interrupt = async id => { source.interrupts.push(id); store.upsertSession({ ...meta, status: "idle" }); };
  const queued = runner.dispatch({ sessionId, prompt: "deliver once" });
  const flush = runner.interrupt(sessionId, true);
  // Let the queue-only request begin waiting for the native admission.
  await delay(0);
  admission.resolve();
  await flush;
  await waitJob(store, queued.id, job => job.state === "running");
  assert.deepEqual(source.interrupts, [nativeId]);
  assert.deepEqual(source.sends.map(job => job.text), ["deliver once"]);
});

for (const withFollower of [false, true]) test(`queue-only promotion restores a withdrawn external leader ${withFollower ? "with" : "without"} followers`, async t => {
  const { source, runner, store } = fixture(t, 1, 3, [0], "claude");
  const nativeId = "session:external", sessionId = `local:claude:${nativeId}`;
  const done = Promise.withResolvers<TurnResult>();
  source.control.steer = async (_id, text) => ({ uuid: text, turnId: "external", done: done.promise });
  source.control.promoteInput = async () => ({ status: "withdrawn", reason: "turn changed before the replacement write" });
  store.upsertSession({ sessionId, machine: "local", kind: "claude", nativeId, status: "running", capabilities: source.capabilities });
  const leader = await runner.dispatchChecked({ sessionId, prompt: "restore me" });
  const follower = withFollower ? await runner.dispatchChecked({ sessionId, prompt: "native follow-up" }) : undefined;
  await waitJob(store, (follower ?? leader).id, job => !!job.forwardedInput);
  await assert.rejects(runner.interrupt(sessionId, true), /turn changed/);
  const waiting = runner.get(leader.id);
  assert.equal(waiting.state, "queued");
  assert.equal(waiting.forwardedInput, undefined);
  if (follower) assert.equal(runner.get(follower.id).mergedInto, undefined);
  done.resolve({ outcome: "completed", finalText: "old result" });
  store.upsertSession({ ...store.sessions.get(sessionId)!, status: "idle" });
  if (follower) assert.equal((await waitJob(store, follower.id)).finalText, "old result");
  await waitJob(store, leader.id, job => job.state === "running");
  assert.deepEqual(source.sends.map(send => send.text), ["restore me"]);
  source.complete(nativeId, { outcome: "completed", finalText: "new result" });
  assert.equal((await waitJob(store, leader.id)).finalText, "new result");
  assert.deepEqual(source.interrupts, []);
});

test("queue-only promotion leaves unknown cancellations pending and never replays unconfirmed replacements", async t => {
  const { source, runner, store } = fixture(t, 1, 3, [0], "claude");
  const leader = runner.dispatch({ ...request("initial"), kind: "claude" });
  const sessionId = (await waitJob(store, leader.id, job => !!job.sessionId)).sessionId!;
  source.control.steer = async () => ({ uuid: "later" });
  source.control.promoteInput = async () => { throw new ControlError("unavailable", "no cancellation reply"); };
  store.upsertSession({ sessionId, machine: "local", kind: "claude", nativeId: "session:1", status: "running", capabilities: source.capabilities });
  const job = runner.dispatch({ sessionId, prompt: "deferred" });
  await waitJob(store, job.id, value => !!value.forwardedInput);
  await assert.rejects(runner.interrupt(sessionId, true), /no cancellation reply/);
  assert.deepEqual(runner.get(job.id).forwardedInput, { uuid: "later", priority: "later" });
  source.control.promoteInput = async () => ({ status: "unconfirmed", reason: "replacement delivery unknown" });
  await assert.rejects(runner.interrupt(sessionId, true), /delivery unknown/);
  assert.equal(runner.get(job.id).state, "failed");
  await runner.interrupt(sessionId, true);
  source.complete("session:1", { outcome: "completed" });
  assert.equal((await waitJob(store, leader.id)).state, "completed");
  assert.equal(runner.get(job.id).error, "replacement delivery unknown");
  assert.deepEqual(source.sends, []);
  assert.deepEqual(source.interrupts, []);
});

for (const barrier of [{ prompt: "/compact" }, { prompt: "change settings", model: "another" }]) test(`queue-only promotion restores deferred Claude inputs ahead of ${barrier.prompt}`, async t => {
  const { source, runner, store } = fixture(t, 1, 3, [0], "claude");
  const leader = runner.dispatch({ ...request("initial"), kind: "claude" });
  const sessionId = (await waitJob(store, leader.id, job => !!job.sessionId)).sessionId!;
  const meta = { sessionId, machine: "local", kind: "claude", nativeId: "session:1", status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  const recalls: string[] = [];
  source.control.steer = async (_id, text) => ({ uuid: text });
  source.control.cancelInput = async (_id, uuid) => { recalls.push(uuid); return true; };
  source.control.interrupt = async id => { source.interrupts.push(id); store.upsertSession({ ...meta, status: "idle" }); source.complete(id, { outcome: "interrupted" }); };
  const old = runner.dispatch({ sessionId, prompt: "older input" });
  await waitJob(store, old.id, job => !!job.forwardedInput);
  const queued = runner.dispatch({ sessionId, ...barrier });
  await runner.interrupt(sessionId, true);
  await waitJob(store, old.id, job => job.state === "running");
  assert.deepEqual(recalls, ["older input"]);
  assert.deepEqual(source.interrupts, ["session:1"]);
  if (barrier.model) {
    assert.deepEqual(source.sends, [{ nativeId: "session:1", text: "older input\n\nchange settings", policy: { model: "another" } }]);
    assert.equal(runner.get(queued.id).mergedInto, old.id);
  } else {
    assert.deepEqual(source.sends.map(send => send.text), ["older input"]);
    assert.equal(runner.get(queued.id).state, "queued");
  }
});

for (const withDraft of [false, true]) test(`Claude native now sends the ordered queue ${withDraft ? "with a draft" : "without a draft"} in the active job`, async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
  const steered: { text: string; items: unknown; priority: unknown }[] = [];
  source.control.steer = async (_id, text, items, _turnId, priority) => { steered.push({ text, items, priority }); };
  const initial = runner.dispatch({ kind: "claude", cwd: process.cwd(), prompt: "initial" });
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "claude", nativeId: "session:1", status: "running", capabilities: source.capabilities });
  const items = [{ type: "file" as const, name: "input.ts", path: join(process.cwd(), "input.ts") }];
  const first = runner.dispatch({ sessionId, prompt: "first", items }, false);
  const second = runner.dispatch({ sessionId, prompt: "second" }, false);
  const last = withDraft ? await runner.dispatchChecked({ sessionId, prompt: "draft", interrupt: true }) : second;
  if (!withDraft) await runner.interrupt(sessionId!, true);
  assert.deepEqual(steered, [{ text: withDraft ? "first\n\nsecond\n\ndraft" : "first\n\nsecond", items, priority: "now" }]);
  assert.deepEqual(source.interrupts, []);
  assert.deepEqual(source.sends, []);
  for (const job of [initial, first, second, last]) assert.equal(runner.get(job.id).state, "running");
  source.complete("session:1", { outcome: "completed", finalText: "native now done" });
  for (const job of [initial, first, second, last]) assert.equal((await waitJob(store, job.id)).finalText, "native now done");
});

test("Claude native now merges two already forwarded queued messages with the draft", async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
  const steered: { text: string; priority: unknown }[] = [];
  const cancelled: string[] = [];
  source.control.steer = async (_id, text, _items, _turnId, priority) => { steered.push({ text, priority }); return { uuid: `${priority}:${text}` }; };
  source.control.cancelInput = async (_id, uuid) => { cancelled.push(uuid); return true; };
  const initial = runner.dispatch({ kind: "claude", cwd: process.cwd(), prompt: "initial" });
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "claude", nativeId: "session:1", status: "running", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "q1" });
  await waitJob(store, first.id, job => !!job.forwardedInput);
  const second = runner.dispatch({ sessionId, prompt: "q2" });
  await waitJob(store, second.id, job => !!job.forwardedInput);
  const draft = await runner.dispatchChecked({ sessionId, prompt: "draft", interrupt: true });
  assert.deepEqual(cancelled, ["later:q1", "later:q2"]);
  assert.deepEqual(steered, [{ text: "q1", priority: "later" }, { text: "q2", priority: "later" }, { text: "q1\n\nq2\n\ndraft", priority: "now" }]);
  assert.deepEqual(source.interrupts, []);
  for (const job of [first, second, draft]) assert.equal(runner.get(job.id).forwardedInput?.priority, "now");
});

test("Claude concurrent native-now messages serialize admission without interrupting accepted input", async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
  const entered = Promise.withResolvers<void>(), admitted = Promise.withResolvers<void>();
  const steered: { text: string; priority: unknown }[] = [];
  source.control.steer = async (_id, text, _items, _turnId, priority) => {
    steered.push({ text, priority }); entered.resolve(); await admitted.promise;
  };
  const initial = runner.dispatch({ kind: "claude", cwd: process.cwd(), prompt: "initial" });
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "claude", nativeId: "session:1", status: "running", capabilities: source.capabilities });
  const first = runner.dispatchChecked({ sessionId, prompt: "first", interrupt: true });
  await entered.promise;
  const second = runner.dispatchChecked({ sessionId, prompt: "second", interrupt: true });
  admitted.resolve();
  const accepted = await Promise.all([first, second]);
  assert.deepEqual(steered, [{ text: "first", priority: "now" }, { text: "second", priority: "now" }]);
  assert.deepEqual(source.interrupts, []);
  assert.deepEqual(source.sends, []);
  for (const job of accepted) assert.equal(runner.get(job.id).mergedInto, initial.id);
});

test("Claude command, shell, skill and permission-mode barriers preserve the session queue", async t => {
  const barriers = [
    { prompt: "/compact focus on implementation" }, { prompt: "/review" }, { prompt: "! echo inspect" },
    { prompt: "inspect", items: [{ type: "command", name: "inspect" }] },
    { prompt: "inspect", items: [{ type: "skill", name: "inspect", path: join(process.cwd(), "SKILL.md") }] },
    { prompt: "new permissions", permissionMode: "plan" },
  ];
  for (const barrier of barriers) await t.test(JSON.stringify(barrier), async t => {
    const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
    const steered: string[] = [];
    source.control.steer = async (_id, text) => { steered.push(text); };
    const initial = runner.dispatch({ kind: "claude", cwd: process.cwd(), prompt: "initial" });
    const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
    store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "claude", nativeId: "session:1", status: "running", capabilities: source.capabilities });
    const command = runner.dispatch({ sessionId, ...barrier });
    const next = runner.dispatch({ sessionId, prompt: "after barrier" });
    assert.equal(command.state, "queued");
    assert.equal(next.state, "queued");
    assert.deepEqual(steered, []);
  });
});

for (const barrier of [{ prompt: "/compact" }, { prompt: "new model", model: "different" }]) test(`Claude native now falls back before the ${barrier.prompt} barrier`, async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
  const steered: string[] = [];
  source.control.steer = async (_id, text) => { steered.push(text); };
  const initial = runner.dispatch({ kind: "claude", cwd: process.cwd(), prompt: "initial" });
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  const meta = { sessionId: sessionId!, machine: "local", kind: "claude", nativeId: "session:1", status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  source.control.interrupt = async id => { source.interrupts.push(id); store.upsertSession({ ...meta, status: "idle" }); source.complete(id, { outcome: "interrupted" }); };
  const before = runner.dispatch({ sessionId, prompt: "before" }, false);
  const blocked = runner.dispatch({ sessionId, ...barrier }, false);
  const immediate = runner.dispatch({ sessionId, prompt: "send now" }, false);
  await runner.interrupt(sessionId!, true);
  await waitJob(store, before.id, job => job.state === "running");
  assert.deepEqual(steered, []);
  assert.deepEqual(source.interrupts, ["session:1"]);
  assert.equal(runner.get(initial.id).state, "cancelled");
  if (barrier.prompt === "/compact") {
    assert.deepEqual(source.sends.map(call => call.text), ["before"]);
    assert.equal(runner.get(blocked.id).state, "queued");
    assert.equal(runner.get(immediate.id).state, "queued");
  } else assert.deepEqual(source.sends.map(call => call.text), ["before\n\nnew model\n\nsend now"]);
});

for (const rejected of ["busy", "invalid"] as const) test(`Claude native now handles ${rejected} admission without duplicate input`, async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
  let admissions = 0;
  source.control.steer = async () => { admissions++; throw new ControlError(rejected, "Native admission rejected"); };
  const initial = runner.dispatch({ kind: "claude", cwd: process.cwd(), prompt: "initial" });
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  const meta = { sessionId: sessionId!, machine: "local", kind: "claude", nativeId: "session:1", status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  source.control.interrupt = async id => { source.interrupts.push(id); store.upsertSession({ ...meta, status: "idle" }); source.complete(id, { outcome: "interrupted" }); };
  const next = await runner.dispatchChecked({ sessionId, prompt: "follow-up", interrupt: true });
  assert.equal(admissions, 1);
  if (rejected === "busy") {
    await waitJob(store, next.id, job => job.state === "running");
    assert.deepEqual(source.interrupts, ["session:1"]);
    assert.deepEqual(source.sends.map(call => call.text), ["follow-up"]);
  } else {
    assert.equal(next.state, "failed");
    assert.equal(runner.get(initial.id).state, "running");
    assert.deepEqual(source.interrupts, []);
    assert.deepEqual(source.sends, []);
  }
});

test("immediate follow-ups interrupt the active turn and include earlier queued messages", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "queued", model: "old" });
  const items = [{ type: "command" as const, name: "inspect" }];
  const immediate = await runner.dispatchChecked({ sessionId, prompt: "send now", interrupt: true, items, model: "new" });
  await waitJob(store, immediate.id, job => job.state === "running");
  assert.deepEqual(source.interrupts, ["session:1"]);
  assert.equal(runner.get(initial.id).state, "cancelled");
  assert.equal(runner.get(immediate.id).mergedInto, first.id);
  assert.deepEqual(source.sends, [{ nativeId: "session:1", text: "queued\n\nsend now", policy: { model: "new", items } }]);
});

test("an immediate follow-up on an idle session starts without interrupting", async t => {
  const { source, store, runner } = fixture(t);
  const sessionId = "local:codex:session:idle";
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:idle", status: "idle", capabilities: source.capabilities });
  const job = await runner.dispatchChecked({ sessionId, prompt: "send now", interrupt: true });
  assert.equal(job.state, "running");
  assert.deepEqual(source.interrupts, []);
  assert.deepEqual(source.sends, [{ nativeId: "session:idle", text: "send now" }]);
});

test("immediate sending preserves the order of queued prompts around a session action", async t => {
  const { source, store, runner } = fixture(t);
  const nativeId = "session:idle";
  const sessionId = `local:codex:${nativeId}`;
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId, status: "idle", capabilities: source.capabilities });
  const compact = Promise.withResolvers<TurnResult>();
  const actions: string[] = [];
  source.control.action = async (_id, action) => { actions.push(action); return { done: compact.promise }; };
  const blocker = runner.dispatch(request("occupy the only slot"));
  const first = runner.dispatch({ sessionId, prompt: "Before compaction" });
  const action = runner.dispatch({ sessionId, prompt: "/compact" });
  const last = await runner.dispatchChecked({ sessionId, prompt: "After compaction", interrupt: true });
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, blocker.id);
  await waitJob(store, first.id, value => value.state === "running");
  assert.deepEqual(source.sends.map(call => call.text), ["Before compaction"]);
  assert.equal(runner.get(action.id).state, "queued");
  assert.equal(runner.get(last.id).state, "queued");
  source.complete(nativeId, { outcome: "completed" });
  await waitJob(store, action.id, value => value.state === "running");
  assert.deepEqual(actions, ["compact"]);
  assert.equal(runner.get(last.id).state, "queued");
  compact.resolve({ outcome: "failed", transient: true, error: "Compaction failed" });
  assert.equal((await waitJob(store, action.id)).error, "Compaction failed");
  await waitJob(store, last.id, value => value.state === "running");
  assert.deepEqual(source.sends.map(call => call.text), ["Before compaction", "After compaction"]);
  assert.equal(runner.get(action.id).attempts, 1);
});

test("busy session commands remain editable and recallable and execute alone in queue order", async t => {
  const { source, store, runner } = fixture(t);
  const nativeId = "session:busy";
  const sessionId = `local:codex:${nativeId}`;
  const meta = { sessionId, machine: "local", kind: "codex", nativeId, status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  const calls: string[] = [];
  const actionDone = Promise.withResolvers<TurnResult>();
  source.control.action = async (_id, action, args) => { calls.push(`${action}:${args}`); return { done: actionDone.promise }; };
  const first = await runner.dispatchChecked({ sessionId, prompt: "Before" });
  const compact = await runner.dispatchChecked({ sessionId, prompt: "/compact" });
  const recalled = await runner.dispatchChecked({ sessionId, prompt: "/undo" });
  assert.equal((await runner.unqueue(recalled.id)).prompt, "/undo");
  const deleted = await runner.dispatchChecked({ sessionId, prompt: "/fork" });
  await runner.cancel(deleted.id);
  const edited = runner.edit(compact.id, { prompt: "/rename New name" });
  assert.equal(edited.action, "rename");
  assert.equal(edited.actionArgs, "New name");
  const last = await runner.dispatchChecked({ sessionId, prompt: "After" });
  for (const job of [first, compact, last]) assert.equal(runner.get(job.id).state, "queued");
  assert.equal(source.sends.length, 0);
  assert.deepEqual(calls, []);
  store.upsertSession({ ...meta, status: "idle" });
  await waitJob(store, first.id, job => job.state === "running");
  source.complete(nativeId, { outcome: "completed" });
  await waitJob(store, compact.id, job => job.state === "running");
  assert.deepEqual(calls, ["rename:New name"]);
  assert.deepEqual(source.sends.map(call => call.text), ["Before"]);
  assert.equal(runner.get(last.id).state, "queued");
  actionDone.resolve({ outcome: "completed" });
  await waitJob(store, last.id, job => job.state === "running");
  assert.deepEqual(source.sends.map(call => call.text), ["Before", "After"]);
  assert.equal(runner.get(compact.id).mergedInto, undefined);
  assert.equal(runner.get(recalled.id).state, "cancelled");
  assert.equal(runner.get(deleted.id).state, "cancelled");
});

test("Ctrl+Enter session commands interrupt the current turn and stay separate from queued prompts", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const actions: string[] = [];
  source.control.action = async (_id, action) => { actions.push(action); return {}; };
  const before = runner.dispatch({ sessionId, prompt: "Before command" });
  const command = await runner.dispatchChecked({ sessionId, prompt: "/compact", interrupt: true });
  await waitJob(store, before.id, job => job.state === "running");
  assert.deepEqual(source.interrupts, ["session:1"]);
  assert.deepEqual(actions, []);
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, command.id);
  assert.deepEqual(source.sends.map(call => call.text), ["Before command"]);
  assert.deepEqual(actions, ["compact"]);
  assert.equal(runner.get(command.id).mergedInto, undefined);
});

test("Claude compact commands form a queue barrier when Ctrl+Enter releases a backlog", async t => {
  const source = new ControlledSource();
  source.kind = "claude";
  const store = new HubStore(":memory:", [source]);
  const runner = new JobRunner(store, { machine: "local" });
  t.after(async () => { await runner.stop(); store.close(); });
  const nativeId = "session:claude";
  const sessionId = `local:claude:${nativeId}`;
  store.upsertSession({ sessionId, machine: "local", kind: "claude", nativeId, status: "idle", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "Before compact" });
  const compact = runner.dispatch({ sessionId, prompt: "/compact" });
  const last = await runner.dispatchChecked({ sessionId, prompt: "After compact", interrupt: true });
  runner.start();
  await waitJob(store, first.id, job => job.state === "running");
  source.complete(nativeId, { outcome: "completed" });
  await waitJob(store, compact.id, job => job.state === "running");
  assert.equal(runner.get(last.id).state, "queued");
  source.complete(nativeId, { outcome: "completed" });
  await waitJob(store, last.id, job => job.state === "running");
  assert.deepEqual(source.sends.map(call => call.text), ["Before compact", "/compact", "After compact"]);
});

test("immediate sending merges an idle session's backlog when capacity becomes available", async t => {
  for (const withDraft of [false, true]) {
    await t.test(withDraft ? "with a new draft" : "with queued messages only", async t => {
      const { source, store, runner } = fixture(t);
      const blocker = runner.dispatch(request("occupy the only slot"));
      const sessionId = "local:codex:session:idle";
      const nativeId = "session:idle";
      store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId, status: "idle", capabilities: source.capabilities });
      const first = runner.dispatch({ sessionId, prompt: "first" });
      const second = runner.dispatch({ sessionId, prompt: "second" });
      let last = second;
      if (withDraft) last = await runner.dispatchChecked({ sessionId, prompt: "new draft", interrupt: true });
      else await runner.interrupt(sessionId, true);
      assert.equal(last.state, "queued");
      assert.deepEqual(source.sends, []);

      source.complete("session:1", { outcome: "completed" });
      await waitJob(store, blocker.id);
      await waitJob(store, last.id, job => job.state === "running");
      assert.deepEqual(source.interrupts, []);
      assert.deepEqual(source.sends, [{ nativeId, text: withDraft ? "first\n\nsecond\n\nnew draft" : "first\n\nsecond" }]);
      assert.equal(runner.get(last.id).mergedInto, first.id);
    });
  }
});

test("Codex send-now withdraws two native queued inputs and batches them before the new message", async t => {
  const { source, store, runner } = fixture(t);
  const submissions: string[] = [], cancelled: string[] = [];
  const nativeDone = new Map<string, PromiseWithResolvers<TurnResult>>();
  source.control.queueInput = async (_nativeId, text, _items, clientId) => {
    submissions.push(text);
    const result = Promise.withResolvers<TurnResult>();
    nativeDone.set(text, result);
    return { nativeQueue: true, clientId, uuid: text, priority: "later", done: result.promise };
  };
  source.control.cancelInput = async (_nativeId, uuid) => { cancelled.push(uuid); nativeDone.get(uuid)!.resolve({ outcome: "interrupted" }); return true; };
  const initial = runner.dispatch(request("initial"));
  const sessionId = (await waitJob(store, initial.id, job => !!job.sessionId)).sessionId!;
  const meta = { sessionId, machine: "local", kind: "codex" as const, nativeId: "session:1", status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  source.control.interrupt = async nativeId => { source.interrupts.push(nativeId); store.upsertSession({ ...meta, status: "idle" }); source.complete(nativeId, { outcome: "interrupted" }); };
  const first = runner.dispatch({ sessionId, prompt: "q1" });
  await waitJob(store, first.id, job => !!job.forwardedInput);
  const second = runner.dispatch({ sessionId, prompt: "q2" });
  await waitJob(store, second.id, job => !!job.forwardedInput);
  const immediate = await runner.dispatchChecked({ sessionId, prompt: "new", interrupt: true });
  await waitForCondition(() => source.sends.some(call => call.text === "q1\n\nq2\n\nnew"));
  assert.deepEqual(submissions, ["q1", "q2"]);
  assert.deepEqual(cancelled, ["q1", "q2"]);
  assert.equal(runner.get(immediate.id).mergedInto, first.id);
  assert.equal(runner.get(second.id).mergedInto, first.id);
  assert.deepEqual(source.sends.map(call => call.text), ["q1\n\nq2\n\nnew"]);
  source.complete("session:1", { outcome: "completed" });
  for (const job of [initial, first, second, immediate]) await waitJob(store, job.id);
});

test("send-now with an empty queue keeps the new message as the only prompt", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const sessionId = (await waitJob(store, initial.id, job => !!job.sessionId)).sessionId!;
  const meta = { sessionId, machine: "local", kind: "codex" as const, nativeId: "session:1", status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  source.control.interrupt = async nativeId => { source.interrupts.push(nativeId); store.upsertSession({ ...meta, status: "idle" }); source.complete(nativeId, { outcome: "interrupted" }); };
  const immediate = await runner.dispatchChecked({ sessionId, prompt: "new", interrupt: true });
  await waitForCondition(() => source.sends.length === 1);
  assert.deepEqual(source.sends.map(call => call.text), ["new"]);
  assert.equal(runner.get(immediate.id).state, "running");
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, immediate.id);
});

test("send-now does not replay a native input consumed during withdrawal", async t => {
  const { source, store, runner } = fixture(t);
  const done = new Map<string, PromiseWithResolvers<TurnResult>>();
  const submissions: string[] = [], cancelled: string[] = [];
  source.control.queueInput = async (_nativeId, text, _items, clientId) => {
    submissions.push(text);
    const result = Promise.withResolvers<TurnResult>();
    done.set(text, result);
    return { nativeQueue: true, clientId, uuid: text, priority: "later", done: result.promise };
  };
  source.control.cancelInput = async (_nativeId, uuid) => { cancelled.push(uuid); return uuid !== "q1"; };
  const initial = runner.dispatch(request("initial"));
  const sessionId = (await waitJob(store, initial.id, job => !!job.sessionId)).sessionId!;
  const meta = { sessionId, machine: "local", kind: "codex" as const, nativeId: "session:1", status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  source.control.interrupt = async nativeId => { source.interrupts.push(nativeId); store.upsertSession({ ...meta, status: "idle" }); source.complete(nativeId, { outcome: "interrupted" }); };
  const consumed = runner.dispatch({ sessionId, prompt: "q1" });
  await waitJob(store, consumed.id, job => !!job.forwardedInput);
  const queued = runner.dispatch({ sessionId, prompt: "q2" });
  await waitJob(store, queued.id, job => !!job.forwardedInput);
  const immediate = await runner.dispatchChecked({ sessionId, prompt: "new", interrupt: true });
  done.get("q1")!.resolve({ outcome: "completed" });
  await waitForCondition(() => source.sends.some(call => call.text === "q2\n\nnew"));
  assert.deepEqual(cancelled, ["q1", "q2"]);
  assert.equal(runner.get(consumed.id).forwardedInput?.consumed, true);
  assert.deepEqual(source.sends.map(call => call.text), ["q2\n\nnew"]);
  source.complete("session:1", { outcome: "completed" });
  for (const job of [initial, consumed, queued, immediate]) await waitJob(store, job.id);
  assert.deepEqual(submissions, ["q1", "q2"]);
});

test("send-now keeps a command barrier ahead of the new message", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const sessionId = (await waitJob(store, initial.id, job => !!job.sessionId)).sessionId!;
  const meta = { sessionId, machine: "local", kind: "codex" as const, nativeId: "session:1", status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  source.control.interrupt = async nativeId => { source.interrupts.push(nativeId); store.upsertSession({ ...meta, status: "idle" }); source.complete(nativeId, { outcome: "interrupted" }); };
  const actionDone = Promise.withResolvers<TurnResult>();
  const actions: string[] = [];
  source.control.action = async (_nativeId, action) => { actions.push(action); return { nativeId: "session:1", done: actionDone.promise }; };
  const command = runner.dispatch({ sessionId, prompt: "/compact" });
  const immediate = await runner.dispatchChecked({ sessionId, prompt: "new", interrupt: true });
  await waitJob(store, command.id, job => job.state === "running");
  assert.ok(runner.get(command.id).queueOrder! < runner.get(immediate.id).queueOrder!);
  assert.equal(runner.get(immediate.id).state, "queued");
  assert.deepEqual(actions, ["compact"]);
  actionDone.resolve({ outcome: "completed" });
  await waitJob(store, immediate.id, job => job.state === "running");
  assert.deepEqual(source.sends.map(call => call.text), ["new"]);
});

test("send-now leaves a settings change out of the active native queue and sends it in order on a fresh turn", async t => {
  const { source, store, runner } = fixture(t);
  const nativeInputs: string[] = [], cancelled: string[] = [];
  source.control.defaults = async () => ({ model: "base" });
  source.control.queueInput = async (_nativeId, text, _items, clientId) => {
    nativeInputs.push(text);
    return { nativeQueue: true, clientId, uuid: text, priority: "later", done: new Promise<TurnResult>(() => {}) };
  };
  source.control.cancelInput = async (_nativeId, uuid) => { cancelled.push(uuid); return true; };
  const sessionId = "local:codex:session:settings-barrier";
  const meta = { sessionId, machine: "local", kind: "codex" as const, nativeId: "session:settings-barrier", status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  source.control.interrupt = async () => { source.interrupts.push(meta.nativeId); store.upsertSession({ ...meta, status: "idle" }); };
  const first = runner.dispatch({ sessionId, prompt: "q1" });
  await waitJob(store, first.id, job => !!job.forwardedInput);
  const changed = runner.dispatch({ sessionId, prompt: "q2", model: "new-model" });
  const immediate = await runner.dispatchChecked({ sessionId, prompt: "new", interrupt: true });
  assert.deepEqual(nativeInputs, ["q1"]);
  assert.deepEqual(cancelled, ["q1"]);
  assert.equal(runner.get(changed.id).forwardedInput, undefined);
  await waitForCondition(() => source.sends.some(call => call.text === "q1\n\nq2\n\nnew"));
  assert.deepEqual(source.sends, [{ nativeId: meta.nativeId, text: "q1\n\nq2\n\nnew", policy: { model: "new-model" } }]);
  assert.equal(runner.get(changed.id).mergedInto, first.id);
  assert.equal(runner.get(immediate.id).mergedInto, first.id);
  source.complete(meta.nativeId, { outcome: "completed" });
  await waitJob(store, first.id);
  await waitJob(store, changed.id);
  await waitJob(store, immediate.id);
});

test("queue-only sending interrupts a running turn while messages are still queued", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  await runner.interrupt(sessionId!, true);
  assert.deepEqual(source.interrupts, []);

  const first = runner.dispatch({ sessionId, prompt: "first" });
  const second = runner.dispatch({ sessionId, prompt: "second" });
  await runner.interrupt(sessionId!, true);
  await waitJob(store, second.id, job => job.state === "running");
  await runner.interrupt(sessionId!, true);
  assert.deepEqual(source.interrupts, ["session:1"]);
  assert.deepEqual(source.sends, [{ nativeId: "session:1", text: "first\n\nsecond" }]);
  assert.equal(runner.get(second.id).mergedInto, first.id);
});

test("follow-ups skip retry backoff and go out together in FIFO order after the continuation", async t => {
  const { source, store, runner } = fixture(t, 1, 3, [30_000]);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const earlier = runner.dispatch({ sessionId, prompt: "already queued" });
  source.complete("session:1", { outcome: "failed", transient: true, error: "temporary" });
  const { retry } = await waitJob(store, initial.id, job => !!job.retry);
  assert.deepEqual(retry, { attempt: 1, maxAttempts: 3, nextRetryAt: retry!.nextRetryAt, lastError: "temporary" });
  assert.ok(Date.parse(retry!.nextRetryAt) > Date.now() + 20_000);
  const offline = t.mock.method(source.control, "controllable", () => false);
  const [message, immediate] = await Promise.all([
    runner.dispatchChecked({ sessionId, prompt: "send" }),
    runner.dispatchChecked({ sessionId, prompt: "send now", interrupt: true }),
  ]);
  offline.mock.restore();
  const continuing = await waitJob(store, initial.id, job => job.attempts === 2);
  assert.equal(continuing.retry, undefined);
  assert.deepEqual(source.sends.map(call => call.text), [continuationPrompt]);
  assert.deepEqual(source.interrupts, []);
  for (const job of [earlier, message, immediate]) assert.equal(runner.get(job.id).state, "queued");
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, immediate.id, value => value.state === "running");
  source.complete("session:1", { outcome: "completed" });
  for (const job of [earlier, message, immediate]) assert.equal((await waitJob(store, job.id)).state, "completed");
  assert.deepEqual(source.sends.map(call => call.text), [continuationPrompt, "already queued\n\nsend\n\nsend now"]);
});

test("interrupting a retry countdown cancels it without calling the driver", async t => {
  const { source, store, runner } = fixture(t, 1, 3, [30_000]);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  source.complete("session:1", { outcome: "failed", transient: true, error: "temporary" });
  await waitJob(store, initial.id, job => !!job.retry);
  await runner.interrupt(sessionId!);
  assert.equal(runner.get(initial.id).state, "cancelled");
  assert.equal(runner.get(initial.id).retry, undefined);
  assert.deepEqual(source.sends, []);
  assert.deepEqual(source.interrupts, []);
});

test("a failed immediate interrupt cancels the new message and preserves the earlier queue", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const queued = runner.dispatch({ sessionId, prompt: "queued" });
  t.mock.method(source.control, "interrupt", async () => { throw new ControlError("unavailable", "offline"); });
  await assert.rejects(runner.dispatchChecked({ sessionId, prompt: "send now", interrupt: true }), /offline/);
  assert.equal(runner.get(initial.id).state, "running");
  assert.equal(runner.get(queued.id).state, "queued");
  assert.equal(runner.list().find(job => job.prompt === "send now")?.state, "cancelled");
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, queued.id, job => job.state === "running");
  assert.deepEqual(source.sends.map(call => call.text), ["queued"]);
});

test("concurrent immediate messages interrupt once and share the next turn", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const jobs = await Promise.all([
    runner.dispatchChecked({ sessionId, prompt: "first immediate", interrupt: true }),
    runner.dispatchChecked({ sessionId, prompt: "second immediate", interrupt: true }),
  ]);
  await waitJob(store, jobs[1]!.id, job => job.state === "running");
  assert.deepEqual(source.interrupts, ["session:1"]);
  assert.deepEqual(source.sends, [{ nativeId: "session:1", text: "first immediate\n\nsecond immediate" }]);
});

test("an interrupt error after the old turn finishes does not dispatch the failed immediate message", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const queued = runner.dispatch({ sessionId, prompt: "queued" });
  t.mock.method(source.control, "interrupt", async () => {
    source.complete("session:1", { outcome: "completed" });
    throw new ControlError("unavailable", "interrupt failed");
  });
  await assert.rejects(runner.dispatchChecked({ sessionId, prompt: "send now", interrupt: true }), /interrupt failed/);
  await waitJob(store, queued.id, job => job.state === "running");
  assert.equal(runner.list().find(job => job.prompt === "send now")?.state, "cancelled");
  assert.deepEqual(source.sends.map(call => call.text), ["queued"]);
});

test("invalid immediate requests are rejected before dispatch or interruption", async t => {
  const { source, runner } = fixture(t);
  await assert.rejects(runner.dispatchChecked({ ...request("invalid"), interrupt: "true" }), { code: "invalid" });
  await assert.rejects(runner.dispatchChecked({ ...request("invalid"), interrupt: true }), { code: "invalid" });
  assert.deepEqual(source.interrupts, []);
  assert.deepEqual(runner.list(), []);
});

test("interrupt merges queued prompts, attachments and latest settings into one turn", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const firstItems = [{ type: "image" as const, path: join(process.cwd(), "first.png") }];
  const lastItems = [{ type: "command" as const, name: "inspect" }];
  const first = runner.dispatch({ sessionId, prompt: "first\nkeep this line", items: firstItems, model: "old", effort: "low", sandbox: "read-only" });
  const second = runner.dispatch({ sessionId, prompt: "second", approvalPolicy: "on-request" });
  const third = runner.dispatch({ sessionId, prompt: "third", items: lastItems, model: "new", effort: "high", sandbox: "workspace-write" });

  await Promise.all([runner.interrupt(sessionId!), runner.interrupt(sessionId!)]);
  await waitJob(store, third.id, job => job.state === "running");
  assert.deepEqual(source.interrupts, ["session:1"]);
  assert.deepEqual(source.sends, [{ nativeId: "session:1", text: "first\nkeep this line\n\nsecond\n\nthird", policy: {
    model: "new", effort: "high", sandbox: "workspace-write", approvalPolicy: "on-request", items: [...firstItems, ...lastItems],
  } }]);
  assert.equal(runner.get(first.id).mergedInto, undefined);
  assert.equal(runner.get(second.id).mergedInto, first.id);
  assert.equal(runner.get(third.id).mergedInto, first.id);
  assert.equal(runner.get(first.id).prompt, "first\nkeep this line");
  assert.deepEqual(runner.get(first.id).items, firstItems);
  assert.equal(runner.get(first.id).model, "old");
  assert.equal(runner.get(initial.id).state, "cancelled");
  source.complete("session:1", { outcome: "completed", finalText: "combined answer" });
  for (const queued of [first, second, third]) {
    const finished = await waitJob(store, queued.id);
    assert.equal(finished.state, "completed");
    assert.equal(finished.finalText, "combined answer");
    assert.equal(finished.attempts, 1);
    assert.equal(finished.exitCode, 0);
  }
  assert.equal(source.sends.length, 1);
});

test("queued edits and removals during interrupt are applied before merging", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "removed" });
  const second = runner.dispatch({ sessionId, prompt: "original" });
  const third = runner.dispatch({ sessionId, prompt: "cancelled" });
  const release = Promise.withResolvers<void>();
  t.mock.method(source.control, "interrupt", async (nativeId: string) => {
    source.complete(nativeId, { outcome: "interrupted" });
    await release.promise;
  });
  const interruption = runner.interrupt(sessionId!);
  await waitJob(store, initial.id);
  await runner.unqueue(first.id);
  runner.edit(second.id, { prompt: "edited", items: [{ type: "command", name: "check" }] });
  await runner.cancel(third.id);
  const fourth = runner.dispatch({ sessionId, prompt: "added during interruption" });
  assert.equal(source.sends.length, 0);
  release.resolve();
  await interruption;
  await waitJob(store, fourth.id, job => job.state === "running");
  assert.deepEqual(source.sends, [{ nativeId: "session:1", text: "edited\n\nadded during interruption", policy: { items: [{ type: "command", name: "check" }] } }]);
  assert.equal(runner.get(fourth.id).mergedInto, second.id);
  assert.equal(runner.get(first.id).state, "cancelled");
  assert.equal(runner.get(third.id).state, "cancelled");
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, fourth.id);
});

test("failed merged turns preserve the same error and partial output for every job", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "first" });
  const second = runner.dispatch({ sessionId, prompt: "second" });
  await runner.interrupt(sessionId!);
  await waitJob(store, second.id, job => job.state === "running");
  source.complete("session:1", { outcome: "failed", error: "invalid request", finalText: "partial output" });
  for (const queued of [first, second]) {
    const failed = await waitJob(store, queued.id);
    assert.equal(failed.state, "failed");
    assert.equal(failed.error, "invalid request");
    assert.equal(failed.finalText, "partial output");
    assert.equal(failed.exitCode, 1);
  }
  assert.equal(source.sends.length, 1);
});

test("interrupting an external turn merges its queued follow-ups once it becomes idle", async t => {
  const { source, store, runner } = fixture(t);
  const sessionId = "local:codex:session:external";
  const meta = { sessionId, machine: "local", kind: "codex", nativeId: "session:external", status: "running" as const, capabilities: source.capabilities };
  store.upsertSession(meta);
  const first = runner.dispatch({ sessionId, prompt: "first" });
  const second = runner.dispatch({ sessionId, prompt: "second" });
  t.mock.method(source.control, "interrupt", async () => {
    store.upsertSession({ ...meta, status: "idle" });
    await Promise.resolve();
    assert.equal(source.sends.length, 0);
  });
  await runner.interrupt(sessionId);
  await waitJob(store, second.id, job => job.state === "running");
  assert.deepEqual(source.sends, [{ nativeId: meta.nativeId, text: "first\n\nsecond" }]);
  assert.equal(runner.get(second.id).mergedInto, first.id);
  source.complete(meta.nativeId, { outcome: "completed" });
  await waitJob(store, second.id);
});

test("merged jobs share retry attempts and the final outcome", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "first" });
  const second = runner.dispatch({ sessionId, prompt: "second" });
  await runner.interrupt(sessionId!);
  await waitJob(store, second.id, job => job.state === "running");
  source.complete("session:1", { outcome: "failed", error: "temporary", transient: true });
  await waitJob(store, second.id, job => job.attempts === 2);
  assert.deepEqual(source.sends.map(call => call.text), ["first\n\nsecond", continuationPrompt]);
  source.complete("session:1", { outcome: "completed", finalText: "retried result" });
  for (const queued of [first, second]) {
    const finished = await waitJob(store, queued.id);
    assert.equal(finished.state, "completed");
    assert.equal(finished.attempts, 2);
    assert.equal(finished.finalText, "retried result");
    assert.equal(finished.error, undefined);
  }
});

test("cancelling any running member cancels the entire merged turn", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "first" });
  const second = runner.dispatch({ sessionId, prompt: "second" });
  await runner.interrupt(sessionId!);
  await waitJob(store, second.id, job => job.state === "running" && job.attempts === 1);
  const cancelled = await runner.cancel(second.id);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.exitCode, 130);
  assert.equal(runner.get(first.id).state, "cancelled");
  assert.deepEqual(source.interrupts, ["session:1", "session:1"]);
});

test("a failed session interrupt keeps the queue, which goes out together after completion", async t => {
  const { source, store, runner } = fixture(t);
  const initial = runner.dispatch(request("initial"));
  const { sessionId } = await waitJob(store, initial.id, job => Boolean(job.sessionId));
  store.upsertSession({ sessionId: sessionId!, machine: "local", kind: "codex", nativeId: "session:1", status: "idle", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "first" });
  const second = runner.dispatch({ sessionId, prompt: "second" });
  t.mock.method(source.control, "interrupt", async () => { throw new ControlError("unavailable", "offline"); });
  await assert.rejects(runner.interrupt(sessionId!), /offline/);
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, second.id, job => job.state === "running");
  assert.equal(runner.get(second.id).mergedInto, first.id);
  assert.deepEqual(source.sends.map(call => call.text), ["first\n\nsecond"]);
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
  assert.equal(runner.get(second.id).mergedInto, first.id);
  store.upsertSession({ ...meta, status: "running" });
  const third = runner.dispatch({ sessionId, prompt: "third" });
  source.complete(meta.nativeId, { outcome: "completed" });
  await waitJob(store, first.id);
  assert.equal(runner.get(third.id).state, "queued");
  store.upsertSession({ ...meta, status: "error" });
  await waitJob(store, third.id, job => job.state === "running");
  assert.deepEqual(source.sends.map(call => call.text), ["first\n\nsecond", "third"]);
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

test("Claude profile is rejected for Codex jobs", t => {
  const { runner } = fixture(t);
  assert.throws(() => runner.dispatch({ ...request("invalid profile"), profile: "deepseek" }), { code: "invalid" });
});

test("DeepSeek effort accepts supported levels for new and existing Claude jobs", t => {
  const { runner, source, store } = fixture(t, 1, 3, [0], "claude");
  for (const effort of ["minimal", "ultra", "", 1, {}, []]) {
    assert.throws(() => runner.dispatch({ ...request("invalid DeepSeek effort"), kind: "claude", profile: "deepseek", effort }, false), { code: "invalid" });
  }
  const accepted = runner.dispatch({ ...request("valid DeepSeek effort"), kind: "claude", profile: "deepseek", effort: "max" }, false);
  assert.equal(accepted.effort, "max");

  const sessionId = "local:claude:session:deepseek";
  store.upsertSession({ sessionId, machine: "local", kind: "claude", nativeId: "session:deepseek", status: "idle",
    controlSettings: { profile: "deepseek" }, capabilities: source.capabilities });
  assert.throws(() => runner.dispatch({ sessionId, prompt: "invalid follow-up effort", effort: "minimal" }, false), { code: "invalid" });

  const plainClaude = runner.dispatch({ ...request("plain Claude effort"), kind: "claude", effort: "ultra" }, false);
  assert.equal(plainClaude.effort, "ultra");
  assert.equal(runner.list().length, 2);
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

test("cleared follow-up policies remain null so Codex resolves its own configuration", async t => {
  const { source, store, runner } = fixture(t);
  runner.configure({ codex: { approvalPolicy: "on-request", sandbox: "workspace-write" } });
  const sessionId = "local:codex:session:existing";
  store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: "session:existing", status: "idle", capabilities: source.capabilities });
  const first = runner.dispatch({ sessionId, prompt: "override", approvalPolicy: "never", sandbox: "danger-full-access" });
  source.complete("session:existing", { outcome: "completed" });
  await waitJob(store, first.id);
  const cleared = runner.dispatch({ sessionId, prompt: "defaults", approvalPolicy: null, sandbox: null });
  assert.equal(cleared.approvalPolicy, null);
  assert.equal(cleared.sandbox, null);
  await waitJob(store, cleared.id, job => job.state === "running");
  assert.deepEqual(source.sends.at(-1)?.policy, { approvalPolicy: null, sandbox: null });
  source.complete("session:existing", { outcome: "completed" });
  await waitJob(store, cleared.id);
  const inheritedClear = runner.dispatch({ sessionId, prompt: "keep cleared settings" });
  assert.equal(inheritedClear.approvalPolicy, null);
  assert.equal(inheritedClear.sandbox, null);
  await waitJob(store, inheritedClear.id, job => job.state === "running");
  assert.deepEqual(source.sends.at(-1)?.policy, { approvalPolicy: null, sandbox: null });
  source.complete("session:existing", { outcome: "completed" });
  await waitJob(store, inheritedClear.id);
});

test("explicit null on a new Codex job clears hub defaults", async t => {
  const { source, store, runner } = fixture(t);
  runner.configure({ codex: { approvalPolicy: "on-request", sandbox: "workspace-write" } });
  const job = runner.dispatch({ ...request("use Codex config"), approvalPolicy: null, sandbox: null });
  await waitJob(store, job.id, value => !!value.sessionId);
  assert.equal(runner.get(job.id).approvalPolicy, null);
  assert.equal(runner.get(job.id).sandbox, null);
  assert.equal(source.starts[0]?.approvalPolicy, null);
  assert.equal(source.starts[0]?.sandbox, null);
  source.complete("session:1", { outcome: "completed" });
  await waitJob(store, job.id);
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

test("a finished child job reports its result directly to an idle parent session", async t => {
  const { source, store, runner } = fixture(t);
  const parentId = "local:codex:session:parent";
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: "session:parent", status: "idle", capabilities: source.capabilities });
  const child = runner.dispatch({ ...request("child work"), parentSessionId: parentId });
  await waitJob(store, child.id, job => !!job.sessionId);
  source.complete(runner.get(child.id).sessionId!.slice("local:codex:".length), { outcome: "completed", finalText: "child result" });
  await waitJob(store, child.id);
  const completed = store.getJob(child.id)!;
  assert.equal(completed.parentReportState, "direct");
  const report = store.getJob(completed.parentReportJobId!)!;
  assert.equal(report.reportForJobId, child.id);
  assert.equal(report.sessionId, parentId);
  assert.match(report.prompt, /child result/);
  assert.match(report.prompt, new RegExp(`get_job.*${child.id}`));
  assert.match(report.prompt, new RegExp(`get_resume_context.*${completed.sessionId}`));
  await waitForCondition(() => source.sends.some(call => call.nativeId === "session:parent"));
  assert.deepEqual(source.sends.at(-1), { nativeId: "session:parent", text: report.prompt });
  source.complete("session:parent", { outcome: "completed" });
  await waitJob(store, report.id);
});

function lateDispatch(store: HubStore, parentId: string, callId: string, jobId: string, status: "completed" | "failed" = "completed", escaped = false) {
  const ts = new Date().toISOString();
  const text = JSON.stringify({ id: jobId, state: "running" });
  store.append({ sessionId: parentId, seq: 1, ts, type: "tool_call", callId, name: "mcp__agenthub__dispatch", input: { prompt: "child work" } });
  store.append({ sessionId: parentId, seq: 2, ts, type: "tool_call_update", callId, status, output: escaped ? JSON.stringify({ content: [{ type: "text", text }] }) : text });
}

test("a dispatch result links a running job to its caller and its completion is reported", async t => {
  const { source, store, runner } = fixture(t);
  const parentId = "local:codex:session:late-caller";
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: "session:late-caller", status: "idle", capabilities: source.capabilities });
  const child = runner.dispatch(request("child work"));
  const childId = (await waitJob(store, child.id, job => !!job.sessionId)).sessionId!;
  store.upsertSession({ sessionId: childId, machine: "local", kind: "codex", nativeId: childId.slice("local:codex:".length), status: "running", capabilities: source.capabilities });
  lateDispatch(store, parentId, "denied", child.id, "failed");
  assert.equal(store.getJob(child.id)?.parentSessionId, undefined);
  lateDispatch(store, parentId, "call", child.id, "completed", true);
  assert.equal(store.getJob(child.id)?.parentSessionId, parentId);
  assert.equal(store.sessions.get(childId)?.parentSessionId, parentId);
  lateDispatch(store, "local:codex:session:late-caller", "again", child.id);
  source.complete(childId.slice("local:codex:".length), { outcome: "completed", finalText: "late child result" });
  const completed = await waitJob(store, child.id);
  assert.equal(completed.parentSessionId, parentId);
  assert.equal(store.getJob(child.id)?.parentReportState, "direct");
  assert.equal(store.listJobs().filter(job => job.reportForJobId === child.id).length, 1);
});

test("a dispatch result links finished jobs, reports only recent ones and keeps an existing parent", async t => {
  const { source, store } = fixture(t);
  const parentId = "local:codex:session:late-finished";
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: "session:late-finished", status: "idle", capabilities: source.capabilities });
  const save = (id: string, age: number, parentSessionId?: string) => {
    const at = new Date(Date.now() - age).toISOString();
    store.saveJob({ id, kind: "codex", state: "completed", prompt: "child work", cwd: process.cwd(), attempts: 1, createdAt: at, endedAt: at,
      exitCode: 0, finalText: "done", sessionId: `local:codex:${id}`, ...(parentSessionId ? { parentSessionId } : {}) });
  };
  const [recent, old, owned] = [1, 2, 3].map(n => `00000000-0000-4000-8000-00000000000${n}`) as [string, string, string];
  save(recent, 1000); save(old, 24 * 60 * 60_000); save(owned, 1000, "local:codex:other");
  for (const id of [recent, old, owned]) lateDispatch(store, parentId, id, id);
  await waitForCondition(() => store.getJob(recent)?.parentReportState === "direct");
  assert.equal(store.getJob(old)?.parentSessionId, parentId);
  assert.equal(store.getJob(old)?.parentReportState, undefined);
  assert.equal(store.getJob(owned)?.parentSessionId, "local:codex:other");
});

test("a finished child job waits in the parent's queue while the parent is busy", async t => {
  const { source, store, runner } = fixture(t);
  const parentId = "local:codex:session:busy-parent";
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: "session:busy-parent", status: "running", capabilities: source.capabilities });
  const child = runner.dispatch({ ...request("child work"), parentSessionId: parentId });
  await waitJob(store, child.id, job => !!job.sessionId);
  source.complete(runner.get(child.id).sessionId!.slice("local:codex:".length), { outcome: "failed", error: "failed child", finalText: "failure details" });
  await waitJob(store, child.id);
  const completed = store.getJob(child.id)!;
  const report = store.getJob(completed.parentReportJobId!)!;
  assert.equal(completed.parentReportState, "direct");
  assert.equal(report.state, "queued");
  assert.deepEqual(source.sends, []);
  store.upsertSession({ ...store.sessions.get(parentId)!, status: "idle" });
  await waitJob(store, report.id, job => job.state === "running");
  const sentAfterIdle = source.sends as Array<{ nativeId: string; text: string; policy?: TurnPolicy }>;
  assert.equal(sentAfterIdle[0]?.nativeId, "session:busy-parent");
  source.complete("session:busy-parent", { outcome: "completed" });
  await waitJob(store, report.id);
});

test("reading a queued automatic report withdraws it from a busy parent", async t => {
  const { source, store, runner } = fixture(t);
  const parentId = "local:codex:session:read-busy-parent";
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: "session:read-busy-parent", status: "running", capabilities: source.capabilities });
  const child = runner.dispatch({ ...request("child work"), parentSessionId: parentId });
  await waitJob(store, child.id, job => !!job.sessionId);
  source.complete(runner.get(child.id).sessionId!.slice("local:codex:".length), { outcome: "completed", finalText: "child result" });
  await waitJob(store, child.id);
  const finished = store.getJob(child.id)!;
  const report = store.getJob(finished.parentReportJobId!)!;
  assert.equal(report.state, "queued");
  store.markJobReport(child.id, "read");
  await waitJob(store, report.id);
  assert.equal(store.getJob(report.id)?.state, "cancelled");
  assert.deepEqual(source.sends, []);
});

test("get_job read recalls an already forwarded report from a busy Claude parent", async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
  const parentId = "local:claude:session:forwarded-report-parent";
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "claude", nativeId: "session:forwarded-report-parent", status: "running", capabilities: source.capabilities });
  const endedAt = new Date().toISOString();
  const child: Job = { id: "reported-child", kind: "claude", state: "completed", prompt: "child", attempts: 1,
    createdAt: endedAt, endedAt, parentSessionId: parentId, parentReportState: "direct", parentReportJobId: "report-job" };
  const report: Job = { id: "report-job", kind: "claude", state: "running", prompt: "A delegated hub job finished", attempts: 1,
    createdAt: endedAt, startedAt: endedAt, sessionId: parentId, reportForJobId: child.id,
    forwardedInput: { uuid: "native-report-input", priority: "later" } };
  store.saveJob(child); store.saveJob(report);
  let recallCount = 0;
  let release!: (withdrawn: boolean) => void;
  const gate = new Promise<boolean>(resolve => { release = resolve; });
  source.control.cancelInput = async (_nativeId, uuid) => { assert.equal(uuid, "native-report-input"); recallCount++; return gate; };
  store.append({ sessionId: parentId, seq: 1, ts: new Date(Date.now() + 1000).toISOString(), type: "tool_call", callId: "parent-get-child",
    name: "mcp__agenthub__get_job", server: "agenthub", input: { id: child.id } });
  await waitForCondition(() => recallCount === 1);
  for (let seq = 2; seq <= 4; seq++) store.upsertSession({ ...store.sessions.get(parentId)!, updatedAt: new Date(Date.now() + seq).toISOString() });
  await delay(0);
  assert.equal(recallCount, 1);
  release(true);
  await waitJob(store, report.id);
  assert.equal(store.getJob(report.id)?.state, "cancelled");
  assert.equal(store.getJob(child.id)?.parentReportState, "read");
});

test("get_job read quietly leaves an already-consumed forwarded report alone", async t => {
  const { source, store, runner } = fixture(t, 1, 3, [0, 0, 0], "claude");
  const parentId = "local:claude:session:consumed-report-parent";
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "claude", nativeId: "session:consumed-report-parent", status: "running", capabilities: source.capabilities });
  const endedAt = new Date().toISOString();
  const child: Job = { id: "consumed-child", kind: "claude", state: "completed", prompt: "child", attempts: 1,
    createdAt: endedAt, endedAt, parentSessionId: parentId, parentReportState: "direct", parentReportJobId: "consumed-report" };
  const report: Job = { id: "consumed-report", kind: "claude", state: "running", prompt: "A delegated hub job finished", attempts: 1,
    createdAt: endedAt, startedAt: endedAt, sessionId: parentId, reportForJobId: child.id,
    forwardedInput: { uuid: "consumed-input", priority: "later", consumed: true } };
  store.saveJob(child); store.saveJob(report);
  let recallCount = 0;
  source.control.cancelInput = async () => { recallCount++; return true; };
  store.append({ sessionId: parentId, seq: 1, ts: new Date(Date.now() + 1000).toISOString(), type: "tool_call", callId: "parent-get-consumed-child",
    name: "mcp__agenthub__get_job", server: "agenthub", input: { id: child.id } });
  await delay(0);
  assert.equal(recallCount, 0);
  assert.equal(store.getJob(report.id)?.state, "running");
  await runner.stop();
});

test("automatic completion reports allow a closed parent terminal", async t => {
  const { source, store, runner } = fixture(t);
  const parentId = "local:codex:session:closed-terminal-parent";
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: "session:closed-terminal-parent", status: "idle", terminal: { state: "closed" }, capabilities: source.capabilities });
  const child = runner.dispatch({ ...request("child work"), parentSessionId: parentId });
  await waitJob(store, child.id, job => !!job.sessionId);
  source.complete(runner.get(child.id).sessionId!.slice("local:codex:".length), { outcome: "completed", finalText: "closed terminal result" });
  await waitJob(store, child.id);
  assert.equal(store.getJob(child.id)?.parentReportState, "direct");
  assert.equal(store.getJob(store.getJob(child.id)!.parentReportJobId!)?.sessionId, parentId);
});

for (const terminal of [{ state: "open" as const }, { state: "open" as const, busy: true }]) {
  test(`automatic reports use a web reminder for an open ${terminal.busy ? "busy" : "idle"} parent terminal`, async t => {
    const { source, store, runner } = fixture(t);
    const parentId = `local:codex:session:open-terminal-${terminal.busy ? "busy" : "idle"}`;
    store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: parentId.slice("local:codex:".length), status: "idle", terminal, capabilities: source.capabilities });
    const child = runner.dispatch({ ...request("child work"), parentSessionId: parentId });
    await waitJob(store, child.id, job => !!job.sessionId);
    source.complete(runner.get(child.id).sessionId!.slice("local:codex:".length), { outcome: "completed", finalText: "terminal-held result" });
    await waitJob(store, child.id);
    assert.equal(store.getJob(child.id)?.parentReportState, "reminder");
    assert.equal(store.getJob(child.id)?.parentReportJobId, undefined);
    assert.deepEqual(source.sends, []);

    store.upsertSession({ ...store.sessions.get(parentId)!, terminal: { state: "closed" } });
    await waitForCondition(() => store.getJob(child.id)?.parentReportState === "direct");
    const report = store.getJob(store.getJob(child.id)!.parentReportJobId!)!;
    assert.equal(report.sessionId, parentId);
  });
}

test("parent get_job reads mark a completed child result handled before recovery reports it", async t => {
  const source = new ControlledSource();
  const store = new HubStore(":memory:", [source]);
  const parentId = "local:codex:session:reader";
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: "session:reader", status: "idle", capabilities: source.capabilities });
  const endedAt = new Date(Date.now() - 1000).toISOString();
  store.saveJob({ id: "already-read", kind: "codex", state: "completed", prompt: "child", cwd: process.cwd(), attempts: 1,
    createdAt: new Date(Date.now() - 2000).toISOString(), endedAt, exitCode: 0, finalText: "read result", sessionId: "local:codex:child",
    parentSessionId: parentId });
  store.append({ sessionId: parentId, seq: 1, ts: new Date(Date.now()).toISOString(), type: "tool_call", callId: "read-job",
    name: "mcp__agenthub__get_job", server: "agenthub", input: { id: "already-read" } });
  assert.equal(store.getJob("already-read")?.parentReportState, "read");
  const runner = new JobRunner(store, { machine: "local", dispatch: { directReportMinutes: 30 } });
  t.after(async () => { await runner.stop(); store.close(); });
  runner.start();
  assert.equal(store.listJobs().some(job => job.reportForJobId === "already-read"), false);
});

test("over-window child completions are persisted as web reminders instead of parent inputs", async t => {
  const source = new ControlledSource();
  const store = new HubStore(":memory:", [source]);
  const runner = new JobRunner(store, { machine: "local", dispatch: { directReportMinutes: 30 } });
  const parentId = "local:codex:session:late-parent";
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: "session:late-parent", status: "idle", capabilities: source.capabilities });
  store.saveJob({ id: "slow-child", kind: "codex", state: "completed", prompt: "slow child", cwd: process.cwd(), attempts: 1,
    createdAt: new Date(Date.now() - 31 * 60_000).toISOString(), endedAt: new Date().toISOString(), exitCode: 0,
    finalText: "late result", sessionId: "local:codex:session:child", parentSessionId: parentId, parentReportState: "pending" });
  t.after(async () => { await runner.stop(); store.close(); });
  runner.start();
  await waitForCondition(() => store.getJob("slow-child")?.parentReportState === "reminder");
  const completed = store.getJob("slow-child")!;
  assert.equal(completed.parentReportState, "reminder");
  assert.equal(completed.parentReportJobId, undefined);
  assert.deepEqual(source.sends, []);
});

test("restarting after a direct report does not create a duplicate parent follow-up", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-parent-report-"));
  const database = join(dir, "hub.sqlite");
  const parentId = "local:codex:session:parent-restart";
  const source = new ControlledSource();
  let store = new HubStore(database, [source]);
  let runner = new JobRunner(store, { machine: "local", dispatch: { directReportMinutes: 30 } });
  t.after(async () => { await runner.stop(); store.close(); await rm(dir, { recursive: true, force: true }); });
  store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: "session:parent-restart", status: "idle", capabilities: source.capabilities });
  runner.start();
  const child = runner.dispatch({ ...request("restart child"), parentSessionId: parentId });
  await waitJob(store, child.id, job => !!job.sessionId);
  source.complete(runner.get(child.id).sessionId!.slice("local:codex:".length), { outcome: "completed", finalText: "restart result" });
  await waitJob(store, child.id);
  const reportId = store.getJob(child.id)?.parentReportJobId;
  assert.ok(reportId);
  await waitJob(store, reportId, job => job.state === "running");
  assert.equal(store.listJobs().filter(job => job.reportForJobId === child.id).length, 1);
  await runner.stop();
  store.close();

  const restartedSource = new ControlledSource();
  store = new HubStore(database, [restartedSource]);
  runner = new JobRunner(store, { machine: "local", dispatch: { directReportMinutes: 30 } });
  runner.start();
  assert.equal(store.getJob(child.id)?.parentReportState, "direct");
  assert.equal(store.listJobs().filter(job => job.reportForJobId === child.id).length, 1);
  assert.deepEqual(restartedSource.sends, []);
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

test("a persisted retry keeps its deadline and runs before queued messages after restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-retry-"));
  const database = join(dir, "hub.sqlite");
  const source = new ControlledSource();
  let store = new HubStore(database, [source]);
  const settings = { machine: "local", dispatch: { maxConcurrent: 1, retry: 3 } };
  let runner = new JobRunner(store, settings, { retryDelays: [60_000] });
  t.after(async () => { await runner.stop(); store.close(); await rm(dir, { recursive: true, force: true }); });
  runner.start();
  const sessionId = "local:codex:session:1";
  const meta = { sessionId, machine: "local", kind: "codex", nativeId: "session:1", status: "idle" as const, capabilities: source.capabilities };
  const original = runner.dispatch(request("original task"));
  await waitJob(store, original.id, job => job.sessionId === sessionId);
  store.upsertSession(meta);
  const first = runner.dispatch({ sessionId, prompt: "first" });
  const second = runner.dispatch({ sessionId, prompt: "second", items: [{ type: "command", name: "inspect" }] });
  await runner.interrupt(sessionId);
  await waitJob(store, second.id, job => job.state === "running");
  const next = runner.dispatch({ sessionId, prompt: "next" });
  source.complete(meta.nativeId, { outcome: "failed", transient: true, error: "temporary" });
  const before = await waitJob(store, second.id, job => !!job.retry);
  await runner.stop();
  store.close();

  store = new HubStore(database, [source]);
  runner = new JobRunner(store, settings);
  store.upsertSession(meta);
  runner.start();
  assert.deepEqual(runner.get(second.id).retry, before.retry);
  assert.equal(runner.get(next.id).state, "queued");
  assert.deepEqual(source.sends.map(call => call.text), ["first\n\nsecond"]);
  runner.retry(second.id);
  runner.retry(first.id);
  await waitJob(store, second.id, job => job.attempts === 2 && source.sends.length === 2);
  assert.deepEqual(source.sends.at(-1), { nativeId: meta.nativeId, text: continuationPrompt, policy: { items: [{ type: "command", name: "inspect" }] } });
  source.complete(meta.nativeId, { outcome: "completed" });
  assert.equal((await waitJob(store, second.id)).state, "completed");
  await waitJob(store, next.id, job => job.state === "running");
  source.complete(meta.nativeId, { outcome: "completed" });
  assert.equal((await waitJob(store, next.id)).state, "completed");
  assert.deepEqual(source.sends.map(call => call.text), ["first\n\nsecond", continuationPrompt, "next"]);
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
  assert.deepEqual(source.sends, [{ nativeId: meta.nativeId, text: "edited\n\nsecond", policy: { items } }]);
  assert.equal(runner.get(second.id).mergedInto, first.id);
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
    const driver = new AgyDriver({ env: { AGY_HTTP_PROXY: "http://proxy.example:8080" } });
    const prompt = 'line one\nquotes " & | $() %PATH%';
    const handle = await driver.start({ cwd: process.cwd(), prompt });
    assert.deepEqual(await handle.done, { outcome: "completed", finalText: prompt });
    assert.equal(calls[0]![0], "agy");
    assert.deepEqual(calls[0]![1], ["-p", prompt]);
    const options = calls[0]![2] as childProcess.SpawnOptions;
    assert.equal(options.cwd, process.cwd());
    assert.equal(options.shell, undefined);
    assert.equal(options.env?.HTTP_PROXY, "http://proxy.example:8080");
    assert.equal(options.env?.HTTPS_PROXY, "http://proxy.example:8080");
    mock.mock.mockImplementation((_command: string, _args: readonly string[], options: childProcess.SpawnOptionsWithoutStdio) => spawn(process.execPath, ["-e", "process.stderr.write('failure'); process.exitCode = 2;"], options));
    const failed = await driver.start({ cwd: process.cwd(), prompt: "fail" });
    assert.equal((await failed.done).error, "failure");
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("agy inherits proxy settings and uses the Windows CLI proxy when available", async () => {
  const configured = await agyEnvironment({ AGY_HTTP_PROXY: "http://proxy.example:8080" }, "win32", async () => false);
  assert.equal(configured.HTTP_PROXY, "http://proxy.example:8080");
  assert.equal(configured.HTTPS_PROXY, "http://proxy.example:8080");

  const inherited = await agyEnvironment({ HTTP_PROXY: "http://proxy.example:8080" }, "win32", async () => false);
  assert.equal(inherited.HTTP_PROXY, "http://proxy.example:8080");
  assert.equal(inherited.HTTPS_PROXY, "http://proxy.example:8080");

  const local = await agyEnvironment({}, "win32", async () => true);
  assert.equal(local.HTTP_PROXY, "http://127.0.0.1:7897");
  assert.equal(local.HTTPS_PROXY, "http://127.0.0.1:7897");
  assert.equal(local.NO_PROXY, "localhost,127.0.0.1");

  const direct = await agyEnvironment({}, "win32", async () => false);
  assert.equal(direct.HTTP_PROXY, undefined);
  assert.equal(direct.HTTPS_PROXY, undefined);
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

for (const byParent of [true, false]) {
  test(`an interrupting follow-up ${byParent ? "from the parent silences" : "from elsewhere keeps"} the cancelled job report`, async t => {
    const { source, store, runner } = fixture(t, 2);
    const parentId = "local:codex:session:interrupting-parent";
    store.upsertSession({ sessionId: parentId, machine: "local", kind: "codex", nativeId: "session:interrupting-parent", status: "running", capabilities: source.capabilities });
    const child = runner.dispatch({ ...request("child work"), parentSessionId: parentId });
    await waitJob(store, child.id, job => job.state === "running" && !!job.sessionId);
    const sessionId = runner.get(child.id).sessionId!;
    store.upsertSession({ sessionId, machine: "local", kind: "codex", nativeId: sessionId.slice("local:codex:".length), status: "running", capabilities: source.capabilities });
    const next = await runner.dispatchChecked({ sessionId, prompt: "correction", interrupt: true, ...(byParent ? { parentSessionId: parentId } : {}) });
    await waitJob(store, child.id);
    assert.equal(store.getJob(child.id)?.state, "cancelled");
    assert.equal(store.getJob(child.id)?.parentReportState, byParent ? "handled" : "direct");
    store.upsertSession({ ...store.sessions.get(sessionId)!, status: "idle" });
    await waitJob(store, next.id, job => job.state === "running");
    source.complete(sessionId.slice("local:codex:".length), { outcome: "completed", finalText: "corrected" });
    await waitJob(store, next.id);
    assert.equal(store.getJob(next.id)?.parentReportState, byParent ? "direct" : undefined);
  });
}
