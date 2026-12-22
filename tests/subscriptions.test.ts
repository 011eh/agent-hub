import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HubStore } from "../src/core/store.ts";
import { TaskSubscriptions } from "../src/core/subscriptions.ts";
import { CodexResultNotices } from "../src/core/codex-results.ts";
import { HubAggregator } from "../src/core/aggregator.ts";
import { HubTools } from "../src/mcp/tools.ts";
import type { Job, SessionMeta } from "../src/model/index.ts";
import { meta } from "./helpers.ts";

const START = Date.now(), MINUTE = 60_000;
const subscriber = "local:claude:subscriber", target = "local:codex:target", parent = "local:codex:parent";

function open(t: TestContext, database = ":memory:") {
  const store = new HubStore(database);
  const clock = { now: START };
  const sent: Record<string, unknown>[] = [];
  const runner = { directReportMinutes: 30, dispatch: (input: unknown) => {
    const body = input as { sessionId: string; prompt: string; clientRequestId: string };
    sent.push(body);
    const job: Job = { id: `report-${sent.length}`, kind: "claude", state: "queued", attempts: 0, createdAt: new Date(clock.now).toISOString(), ...body };
    store.saveJob(job);
    return job;
  } };
  const session = (sessionId: string, changes: Partial<SessionMeta> = {}) => {
    const [machine, kind, nativeId] = sessionId.split(":") as [string, string, string];
    store.upsertSession({ ...meta(machine, nativeId), sessionId, kind, nativeId, status: "idle", updatedAt: new Date(clock.now).toISOString(), ...changes });
  };
  const job = (changes: Partial<Job> = {}) => {
    const value: Job = { id: "job-1", kind: "codex", state: "running", prompt: "long work", sessionId: target, attempts: 1, createdAt: new Date(START - 60 * MINUTE).toISOString(), ...changes };
    store.saveJob(value);
    return value;
  };
  const finish = (changes: Partial<Job> = {}) => job({ state: "completed", exitCode: 0, finalText: "all done", endedAt: new Date(clock.now).toISOString(), ...changes });
  const subscriptions = new TaskSubscriptions(store, runner, "local", () => clock.now);
  const notices = new CodexResultNotices(store, "local", join(tmpdir(), "agenthub-no-such-jobs"), () => clock.now);
  const shown = async () => { await notices.refresh(); return store.sessions.get(subscriber)?.uncollectedCodexResults ?? []; };
  session(subscriber);
  session(target, { status: "running", title: "Long task" });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await subscriptions.stop(); await notices.stop(); store.close(); };
  t.after(close);
  return { close, store, clock, sent, runner, session, job, finish, subscriptions, notices, shown };
}

test("a job finishing within 30 minutes of the subscription is sent once, however old the job is", async t => {
  const f = open(t);
  f.job({ parentSessionId: parent, parentReportState: undefined });
  const { subscription } = f.subscriptions.subscribe(subscriber, "job-1");
  await f.subscriptions.refresh();
  assert.equal(f.sent.length, 0);
  f.clock.now += 29 * MINUTE;
  f.finish({ parentSessionId: parent, parentReportState: "dismissed" });
  await f.subscriptions.refresh();
  await f.subscriptions.refresh();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.sessionId, subscriber);
  assert.match(f.sent[0]!.prompt as string, /all done[\s\S]*get_job with id job-1/);
  assert.equal(f.store.getSubscription(subscription!.id)?.state, "direct");
  assert.equal(f.store.getJob("job-1")?.parentReportState, "dismissed", "the parent's own state is untouched");
  assert.equal(f.store.getJob("job-1")?.parentSessionId, parent);
  assert.equal(f.store.sessions.get(target)?.parentSessionId, undefined, "subscribing does not link the sessions");
});

test("later results become a reminder with working Continue and Dismiss", async t => {
  const f = open(t);
  for (const action of ["continue", "dismiss"] as const) {
    f.job();
    const { subscription } = f.subscriptions.subscribe(subscriber, "job-1");
    f.clock.now += 31 * MINUTE;
    f.finish();
    await f.subscriptions.refresh();
    assert.equal(f.sent.length, 0);
    const [result] = await f.shown();
    assert.deepEqual({ ...result, finished: 0 }, { job: subscription!.id, code: 0, finished: 0, source: "subscription", state: "completed", sessionId: target, nativeId: "target", tag: "Long task" });
    const prompts: string[] = [];
    await f.notices.act(subscriber, action, { jobs: [subscription!.id] }, {
      dispatchCodexResultContinuation: async () => { throw new Error("not a wrapper job"); },
      dispatchChecked: async body => { prompts.push((body as { prompt: string }).prompt); return f.job({ id: "continue", sessionId: subscriber }); },
    });
    assert.deepEqual(prompts.map(prompt => /get_job with id "job-1"/.test(prompt)), action === "continue" ? [true] : []);
    assert.equal(f.store.getSubscription(subscription!.id)?.state, action === "continue" ? "handled" : "dismissed");
    assert.deepEqual(await f.shown(), []);
  }
});

test("a session target waits for its turns, jobs and children, and ignores short gaps", async t => {
  const f = open(t);
  f.subscriptions.subscribe(subscriber, target);
  const step = async () => { f.clock.now += 5000; await f.subscriptions.refresh(); };
  f.session(target);
  await step();
  f.session(target, { status: "running" });
  await step();
  f.session(target);
  f.job({ id: "child", sessionId: "local:codex:child", parentSessionId: target });
  await step(); await step();
  assert.equal(f.sent.length, 0);
  f.finish({ id: "child", sessionId: "local:codex:child", parentSessionId: target, parentReportState: "read" });
  f.store.append({ sessionId: target, seq: 1, ts: new Date(f.clock.now).toISOString(), type: "message", role: "assistant", text: "final words" });
  await step(); await step();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.prompt as string, /final words[\s\S]*get_resume_context with id local:codex:target/);
});

test("invalid and finished targets are not recorded, and subscribing again restarts the window", t => {
  const f = open(t);
  assert.throws(() => f.subscriptions.subscribe(subscriber, "missing"), /No local job or session/);
  assert.throws(() => f.subscriptions.subscribe(target, target), /itself/);
  assert.throws(() => f.subscriptions.subscribe("local:claude:unknown", target), /subscriber/);
  const first = f.subscriptions.subscribe(subscriber, target).subscription!;
  f.clock.now += MINUTE;
  const second = f.subscriptions.subscribe(subscriber, target).subscription!;
  assert.equal(second.id, first.id);
  assert.notEqual(second.createdAt, first.createdAt);
  assert.equal(f.store.subscriptions("pending").length, 1);
  f.finish();
  assert.deepEqual(f.subscriptions.subscribe(subscriber, "job-1"), { targetKind: "job", state: "completed" });
});

test("an open terminal defers the report until it closes, and get_job counts as delivery", async t => {
  const f = open(t);
  f.session(subscriber, { terminal: { state: "open" } });
  f.job();
  f.subscriptions.subscribe(subscriber, "job-1");
  f.finish();
  await f.subscriptions.refresh();
  assert.equal(f.sent.length, 0);
  assert.equal((await f.shown()).length, 1);
  f.session(subscriber, { terminal: { state: "closed" } });
  await f.subscriptions.refresh();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(await f.shown(), []);

  f.job();
  const { subscription } = f.subscriptions.subscribe(subscriber, "job-1");
  f.finish();
  f.store.append({ sessionId: subscriber, seq: 1, ts: new Date(f.clock.now + 1).toISOString(), type: "tool_call", callId: "read", name: "mcp__agent-hub__get_job", input: { id: "job-1" } });
  await f.subscriptions.refresh();
  assert.equal(f.store.getSubscription(subscription!.id)?.state, "read");
  assert.equal(f.sent.length, 1);
});

test("a parent subscribed to its own child hears about it once", async t => {
  for (const [parentReportState, reports] of [["direct", 0], ["reminder", 1]] as const) {
    const f = open(t);
    f.job({ parentSessionId: subscriber });
    f.subscriptions.subscribe(subscriber, "job-1");
    f.finish({ parentSessionId: subscriber, parentReportState });
    await f.subscriptions.refresh();
    assert.equal(f.sent.length, reports);
    assert.deepEqual(await f.shown(), []);
  }
});

test("a pending subscription survives a restart without a duplicate report", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-subscriptions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, "hub.sqlite");
  const f = open(t, database);
  f.job();
  const { subscription } = f.subscriptions.subscribe(subscriber, "job-1");
  f.finish();
  await f.subscriptions.refresh();
  // The report was queued, but the hub stopped before the subscription was marked.
  f.store.saveSubscription(subscription!);
  await f.close();
  const store = new HubStore(database);
  const restarted = new TaskSubscriptions(store, f.runner, "local", () => f.clock.now);
  try {
    assert.deepEqual(store.subscriptions("pending").map(item => item.id), [subscription!.id]);
    await restarted.refresh();
    assert.equal(f.sent.length, 1);
    assert.equal(store.getSubscription(subscription!.id)?.reportJobId, "report-1");
  } finally { await restarted.stop(); store.close(); }
});

test("MCP subscribe uses the calling session and accepts a bare session id", async t => {
  const f = open(t);
  const peers = { owns: (id: string) => id.startsWith("peer:"), ownsJob: () => false, refresh: async () => {}, sessions: () => [] };
  const hub = Object.assign(Object.create(HubAggregator.prototype), { store: f.store, jobs: f.runner, subscriptions: f.subscriptions, machine: "local", peers }) as HubAggregator;
  const tools = new HubTools(hub);
  await assert.rejects(tools.subscribe("target"), /subscriberId/);
  await assert.rejects(tools.subscribe("peer:codex:x", subscriber), /this machine/);
  assert.deepEqual(JSON.parse(await tools.subscribe("target", "subscriber")), { subscribed: true, sessionId: target, state: "running", directReportMinutes: 30 });
  f.session(parent, { status: "running" });
  await tools.subscribe(parent, undefined, { codexThreadId: "target" });
  assert.deepEqual(f.store.subscriptions("pending").map(item => [item.subscriberId, item.targetId]), [[subscriber, target], [target, parent]]);
});
