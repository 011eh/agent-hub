import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexResultNotices, defaultCodexJobsDirectory } from "../src/core/codex-results.ts";
import { SessionLinkReader } from "../src/core/session-links.ts";
import { HubStore } from "../src/core/store.ts";
import { JobRunner } from "../src/core/jobs.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import { ControlError, type AgentSource, type Job, type SessionMeta } from "../src/model/index.ts";
import { config, meta } from "./helpers.ts";
import { configFromFile, validateConfig } from "../src/config.ts";

const NOW = 1_800_000_000_000;
const FINISHED = NOW - 60_000;
const at = (time: number) => new Date(time).toISOString();
const parent = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  ...meta("local", "parent"), sessionId: "local:claude:parent", kind: "claude", status: "idle", ...overrides,
});
const acceptedJob = (sessionId: string): Job => ({ id: "accepted", sessionId, kind: "claude", state: "queued", prompt: "collect", attempts: 0, createdAt: at(NOW) });

async function fixture(t: TestContext, persist = false) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-results-"));
  const directory = join(root, "jobs");
  const database = persist ? join(root, "hub.sqlite") : ":memory:";
  const store = new HubStore(database);
  store.upsertSession(parent());
  const notices = new CodexResultNotices(store, "local", directory, () => NOW);
  const result = async (job = "job-one", value: unknown = { code: 0, finished: FINISHED }) => {
    await mkdir(join(directory, job), { recursive: true });
    await writeFile(join(directory, job, "result.json"), JSON.stringify(value));
  };
  const link = (job = "job-one", parentId = "local:claude:parent", tag?: string) => store.recordCodexResultLink(job, parentId, tag);
  const shown = () => store.sessions.get("local:claude:parent")?.uncollectedCodexResults ?? [];
  t.after(async () => { await notices.stop(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, directory, database, store, notices, result, link, shown };
}

test("Codex result detection requires an uncancelled valid result older than 30 seconds", async t => {
  const f = await fixture(t);
  f.link();
  for (const value of [undefined, null, {}, { code: "0", finished: FINISHED }, { code: 0, finished: "yesterday" }, { code: 0, finished: -1 }, { code: 130, finished: FINISHED }, { code: 0, finished: NOW - 30_000 }, { code: 0, finished: NOW + 1 }]) {
    if (value !== undefined) await f.result("job-one", value);
    await f.notices.refresh();
    assert.deepEqual(f.shown(), [], JSON.stringify(value));
  }
  await writeFile(join(f.directory, "job-one", "result.json"), "{broken");
  await f.notices.refresh();
  assert.deepEqual(f.shown(), []);
  await f.result();
  await f.notices.refresh();
  assert.deepEqual(f.shown(), [{ job: "job-one", code: 0, finished: FINISHED }]);
  await f.result("job-one", { code: 7, finished: FINISHED });
  await f.notices.refresh();
  assert.equal(f.shown()[0]?.code, 7);
});

test("Codex results require a known local Claude parent and hide for all busy statuses", async t => {
  const f = await fixture(t);
  await f.result();
  for (const parentId of ["local:claude:missing", "peer:claude:parent", "local:codex:parent"]) {
    f.link("job-one", parentId);
    if (!parentId.endsWith("missing")) f.store.upsertSession(parent({ sessionId: parentId, machine: parentId.split(":")[0]!, kind: parentId.split(":")[1]! }));
    await f.notices.refresh();
    assert.deepEqual([...f.store.sessions.values()].flatMap(session => session.uncollectedCodexResults ?? []), []);
  }
  f.link();
  for (const status of ["running", "compacting", "waiting_approval"] as const) {
    f.store.upsertSession(parent({ status }));
    await f.notices.refresh();
    assert.deepEqual(f.shown(), []);
  }
  await f.notices.start();
  f.store.upsertSession(parent({ status: "idle" }));
  await Promise.resolve();
  assert.equal(f.shown().length, 1);
  f.store.upsertSession(parent({ status: "running" }));
  await Promise.resolve();
  assert.deepEqual(f.shown(), []);
});

test("only a turn started strictly after completion suppresses a Codex result", async t => {
  const f = await fixture(t);
  f.link(); await f.result();
  f.store.upsertSession(parent({ lastTurnStartedAt: at(FINISHED - 1), lastPromptAt: at(FINISHED - 1), updatedAt: at(NOW), lastTurnMarkerAt: at(NOW), lastTurnMarker: "completed" }));
  await f.notices.refresh();
  assert.equal(f.shown().length, 1, "turn ending after the result must still show");
  f.store.upsertSession(parent({ lastTurnStartedAt: at(FINISHED), lastPromptAt: at(FINISHED) }));
  await f.notices.refresh();
  assert.equal(f.shown().length, 1, "equal timestamp is not later");
  f.store.upsertSession(parent({ lastTurnStartedAt: at(FINISHED + 1) }));
  await f.notices.refresh();
  assert.deepEqual(f.shown(), [], "autonomous turn starts count");
  f.store.upsertSession(parent());
  assert.equal(f.store.sessions.get("local:claude:parent")?.lastTurnStartedAt, at(FINISHED + 1), "source refresh cannot erase the latest start");
});

test("latest real user prompt also suppresses a result from legacy session metadata", async t => {
  const f = await fixture(t);
  f.link(); await f.result();
  f.store.upsertSession(parent({ lastPromptAt: at(FINISHED + 1) }));
  await f.notices.refresh();
  assert.deepEqual(f.shown(), []);
});

test("session links keep resumed jobs independently and ignore legacy, malformed and unknown data", async t => {
  const f = await fixture(t);
  const path = join(f.root, "links.jsonl");
  const reader = new SessionLinkReader(f.store, "local", path);
  t.after(() => reader.stop());
  await reader.refresh();
  await f.notices.refresh();
  const record = (extra: object = {}) => JSON.stringify({ parent: { kind: "claude", nativeId: "parent" }, child: { kind: "codex", nativeId: "same-child" }, ...extra });
  await writeFile(path, [record(), "{bad", record({ job: "../unsafe" }), record({ job: "job-one", tag: "review" }), record({ job: "job-two" })].join("\n") + "\n");
  await f.result(); await f.result("job-two", { code: 2, finished: FINISHED }); await f.result("unlinked-job");
  await reader.refresh(); await f.notices.refresh();
  assert.deepEqual(f.shown().map(result => [result.job, result.tag, result.nativeId]), [
    ["job-one", "review", "same-child"], ["job-two", undefined, "same-child"],
  ]);
  assert.equal(f.store.knownCodexResultLinks().length, 2);
  await appendFile(path, record({ job: "job-two" }) + "\n");
  await reader.refresh();
  assert.equal(f.store.knownCodexResultLinks().length, 2);
  const before = await readFile(join(f.directory, "job-one", "result.json"), "utf8");
  await rm(join(f.directory, "job-two"), { recursive: true });
  await f.notices.refresh();
  assert.deepEqual(f.shown().map(result => result.job), ["job-one"]);
  assert.equal(await readFile(join(f.directory, "job-one", "result.json"), "utf8"), before);
});

test("Continue sends all selected jobs once across simultaneous and repeated clicks", async t => {
  const f = await fixture(t);
  f.link("job-one", undefined, "review"); f.link("job-two");
  await f.result(); await f.result("job-two", { code: 1, finished: FINISHED });
  const sends: unknown[] = [];
  const runner = { dispatchCodexResultContinuation: async (body: unknown, jobs: string[]) => {
    sends.push(body);
    await Promise.resolve();
    const job = acceptedJob("local:claude:parent");
    f.store.saveJob(job, jobs);
    f.store.acceptCodexResultContinuation(job.id);
    return job;
  } };
  const body = { jobs: ["job-one", "job-two"] };
  await Promise.all([f.notices.act("local:claude:parent", "continue", body, runner), f.notices.act("local:claude:parent", "continue", body, runner)]);
  await f.notices.act("local:claude:parent", "continue", body, runner);
  assert.equal(sends.length, 1);
  const sent = sends[0] as { prompt: string; sessionId: string };
  assert.equal(sent.sessionId, "local:claude:parent");
  assert.match(sent.prompt, /job-one.*success/);
  assert.doesNotMatch(sent.prompt, /review/);
  assert.match(sent.prompt, /job-two.*failure, exit code 1/);
  for (const job of body.jobs) assert.ok(sent.prompt.includes(`node "$HOME/.claude/skills/cli-agents/scripts/codex-run.mjs" --wait ${job}`));
  assert.match(sent.prompt, /continue the original task/);
  assert.deepEqual(f.shown(), []);
});

test("over-window hub results appear as reminders and Continue asks for AgentHub get_job", async t => {
  const f = await fixture(t);
  const id = "hub-child-job-1";
  f.store.saveJob({ id, kind: "claude", state: "failed", prompt: "child work", sessionId: "local:claude:child",
    parentSessionId: "local:claude:parent", attempts: 1, createdAt: at(FINISHED - 60_000), endedAt: at(FINISHED),
    finalText: "child failure details", exitCode: 1, parentReportState: "reminder" });
  await f.notices.refresh();
  assert.deepEqual(f.shown(), [{ job: id, code: 1, finished: FINISHED, source: "hub", state: "failed", sessionId: "local:claude:child" }]);
  let prompt = "";
  const continueParent = async (body: unknown) => {
    prompt = (body as { prompt: string }).prompt;
    return acceptedJob("local:claude:parent");
  };
  const runner = { dispatchCodexResultContinuation: continueParent, dispatchChecked: continueParent };
  await f.notices.act("local:claude:parent", "continue", { jobs: [id] }, runner);
  assert.match(prompt, new RegExp(`AgentHub get_job.*${id}`));
  assert.match(prompt, /child session local:claude:child/);
  assert.doesNotMatch(prompt, /codex-run\.mjs/);
  assert.equal(f.store.getJob(id)?.parentReportState, "handled");
  assert.deepEqual(f.shown(), []);

  const dismissedId = "hub-child-job-2";
  f.store.saveJob({ id: dismissedId, kind: "codex", state: "completed", prompt: "other child", sessionId: "local:codex:child-2",
    parentSessionId: "local:claude:parent", attempts: 1, createdAt: at(FINISHED - 60_000), endedAt: at(FINISHED),
    finalText: "done", exitCode: 0, parentReportState: "reminder" });
  await f.notices.refresh();
  await f.notices.act("local:claude:parent", "dismiss", { jobs: [dismissedId] }, runner);
  assert.equal(f.store.getJob(dismissedId)?.parentReportState, "dismissed");
  assert.deepEqual(f.shown(), []);
});

test("wrapper Continue uses the configured result command", async t => {
  const f = await fixture(t);
  f.link(); await f.result();
  const notices = new CodexResultNotices(f.store, "local", f.directory, () => NOW, "node custom-wrapper.mjs --wait");
  t.after(() => notices.stop());
  await notices.refresh();
  let prompt = "";
  const runner = { dispatchCodexResultContinuation: async (body: unknown) => {
    prompt = (body as { prompt: string }).prompt;
    return acceptedJob("local:claude:parent");
  } };
  await notices.act("local:claude:parent", "continue", { jobs: ["job-one"] }, runner);
  assert.match(prompt, /node custom-wrapper\.mjs --wait job-one/);
});

test("hub reminders support a local Codex parent and child jobs without a session id", async t => {
  const f = await fixture(t);
  const parentId = "local:codex:parent-codex";
  f.store.upsertSession(parent({ sessionId: parentId, nativeId: "parent-codex", kind: "codex" }));
  const id = "hub-agy-child";
  f.store.saveJob({ id, kind: "agy", state: "completed", prompt: "child work", parentSessionId: parentId,
    attempts: 1, createdAt: at(FINISHED - 60_000), endedAt: at(FINISHED), finalText: "agy result", exitCode: 0, parentReportState: "reminder" });
  await f.notices.refresh();
  assert.deepEqual(f.store.sessions.get(parentId)?.uncollectedCodexResults?.map(result => [result.job, result.source, result.sessionId]), [[id, "hub", undefined]]);
  let prompt = "";
  const runner = {
    dispatchCodexResultContinuation: async () => { throw new Error("wrapper continuation should not be used"); },
    dispatchChecked: async (body: unknown) => {
      prompt = (body as { prompt: string }).prompt;
      return acceptedJob(parentId);
    },
  };
  await f.notices.act(parentId, "continue", { jobs: [id] }, runner);
  assert.match(prompt, /get_job.*hub-agy-child/);
  assert.doesNotMatch(prompt, /get_resume_context/);
});

test("rejected Continue retains notice and terminal confirmation is explicitly forwarded", async t => {
  const f = await fixture(t);
  f.link(); await f.result(); await f.notices.refresh();
  let sends = 0;
  const runner = { dispatchCodexResultContinuation: async (body: unknown, jobs: string[]) => {
    sends++;
    if (!(body as { confirmTerminal?: boolean }).confirmTerminal) throw new ControlError("terminal_open", "Terminal still holds this session");
    const job = acceptedJob("local:claude:parent");
    f.store.saveJob(job, jobs);
    f.store.acceptCodexResultContinuation(job.id);
    return job;
  } };
  await assert.rejects(f.notices.act("local:claude:parent", "continue", { jobs: ["job-one"] }, runner), (error: unknown) => error instanceof ControlError && error.code === "terminal_open");
  assert.equal(f.shown().length, 1);
  assert.equal(f.store.codexResultHandled("job-one"), false);
  await f.notices.act("local:claude:parent", "continue", { jobs: ["job-one"], confirmTerminal: true }, runner);
  assert.equal(sends, 2);
  assert.deepEqual(f.shown(), []);
});

test("Dismiss persists without sending, and unhandled jobs finishing during downtime appear on restart", async t => {
  const f = await fixture(t, true);
  f.link(); await f.result();
  const runner = { dispatchCodexResultContinuation: async () => { throw new Error("Dismiss must not dispatch"); } };
  await f.notices.act("local:claude:parent", "dismiss", { jobs: ["job-one"] }, runner);
  assert.deepEqual(f.shown(), []);
  const restarted = new HubStore(f.database);
  const notices = new CodexResultNotices(restarted, "local", f.directory, () => NOW);
  try {
    restarted.recordCodexResultLink("job-one", "local:claude:parent");
    restarted.recordCodexResultLink("job-two", "local:claude:parent");
    await f.result("job-two");
    await notices.refresh();
    assert.deepEqual(restarted.sessions.get("local:claude:parent")?.uncollectedCodexResults?.map(result => result.job), ["job-two"]);
    await notices.act("local:claude:parent", "continue", { jobs: ["job-two"] }, {
      dispatchCodexResultContinuation: async (_, jobs) => {
        const job = acceptedJob("local:claude:parent");
        restarted.saveJob(job, jobs);
        restarted.acceptCodexResultContinuation(job.id);
        return job;
      },
    });
  } finally { await notices.stop(); restarted.close(); }
  const again = new HubStore(f.database);
  try {
    assert.equal(again.codexResultHandled("job-one"), true);
    assert.equal(again.codexResultHandled("job-two"), true);
  } finally { again.close(); }
});

test("durable source reconstruction retains persisted turn start timestamps", async t => {
  const f = await fixture(t, true);
  f.store.upsertSession(parent({ lastTurnStartedAt: at(NOW) }));
  const restarted = new HubStore(f.database, [{ kind: "claude", durableHistory: true } as AgentSource]);
  try {
    assert.equal(restarted.sessions.get("local:claude:parent")?.staleReason, "cached");
    restarted.upsertSession(parent());
    assert.equal(restarted.sessions.get("local:claude:parent")?.lastTurnStartedAt, at(NOW));
  } finally { restarted.close(); }
});

test("queued Continue survives restart and a rejected delivery restores the notice", async t => {
  const f = await fixture(t, true);
  const source = new FakeSource("local", 100, false, "claude");
  source.control.controllable = id => id === "parent";
  const sessionId = "local:claude:parent";
  const body = { jobs: ["job-one"] };
  f.link();
  await f.result();
  const first = new HubStore(f.database, [source]);
  const firstNotices = new CodexResultNotices(first, "local", f.directory, () => NOW);
  const firstRunner = new JobRunner(first, config());
  let queuedId = "";
  try {
    first.recordCodexResultLink("job-one", sessionId);
    const queued = await firstNotices.act(sessionId, "continue", body, firstRunner);
    assert.ok("id" in queued);
    assert.equal(queued.state, "queued");
    queuedId = queued.id;
  } finally { await firstNotices.stop(); await firstRunner.stop(); first.close(); }

  const restarted = new HubStore(f.database, [source]);
  const notices = new CodexResultNotices(restarted, "local", f.directory, () => NOW);
  const runner = new JobRunner(restarted, config());
  try {
    restarted.recordCodexResultLink("job-one", sessionId);
    await notices.refresh();
    assert.equal(restarted.sessions.get(sessionId)?.uncollectedCodexResults, undefined);
    assert.deepEqual(await notices.act(sessionId, "continue", body, runner), { handled: true });
    assert.deepEqual(runner.list().map(job => job.id), [queuedId]);

    source.control.send = async () => { throw new ControlError("unavailable", "Rejected before delivery"); };
    const { promise, resolve } = Promise.withResolvers<void>();
    const unsubscribe = restarted.subscribeJobs(job => {
      if (job.id === queuedId && job.state === "failed") resolve();
    });
    runner.start();
    await promise;
    unsubscribe();
    await notices.refresh();
    assert.equal(restarted.sessions.get(sessionId)?.uncollectedCodexResults?.[0]?.job, "job-one");

    source.control.send = async nativeId => ({ nativeId, done: Promise.resolve({ outcome: "failed", error: "Failed after delivery" }) });
    const accepted = await notices.act(sessionId, "continue", body, runner);
    assert.ok("id" in accepted);
    assert.notEqual(accepted.id, queuedId);
    await notices.refresh();
    assert.equal(runner.get(accepted.id).state, "failed");
    assert.equal(restarted.sessions.get(sessionId)?.uncollectedCodexResults, undefined);
    assert.equal(restarted.codexResultHandled("job-one"), true);
  } finally { await notices.stop(); await runner.stop(); restarted.close(); }
});

test("jobs directory supports isolated configuration and environment overrides", () => {
  assert.equal(configFromFile({}, {}).codexJobsDirectory, defaultCodexJobsDirectory());
  assert.equal(configFromFile({ codexJobsDirectory: "file-jobs" }, {}).codexJobsDirectory, "file-jobs");
  assert.equal(configFromFile({ codexJobsDirectory: "file-jobs" }, { AGENTHUB_CODEX_JOBS_DIRECTORY: "env-jobs" }).codexJobsDirectory, "env-jobs");
  for (const value of [null, "", 42]) assert.throws(() => validateConfig(configFromFile({ codexJobsDirectory: value } as never, {})), /codexJobsDirectory/);
});

test("peer notices forward authenticated Continue and Dismiss and retain rejected sends", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-results-peer-"));
  const directory = join(root, "jobs");
  const finished = Date.now() - 60_000;
  const parentId = "remote:claude:parent";
  const aliasId = "peer-alias:claude:parent";
  const source = new FakeSource("remote", 100, false, "claude");
  source.control.controllable = id => id === "parent";
  let reject = true;
  let attempts = 0;
  source.control.send = async nativeId => {
    attempts++;
    if (reject) throw new ControlError("not_controllable", "Claude refused the follow-up");
    return { nativeId, done: Promise.resolve({ outcome: "completed" }) };
  };
  const terminal = { state: "open", busy: false } as const;
  const remoteStore = new HubStore(":memory:", [source]);
  remoteStore.upsertSession(parent({ sessionId: parentId, machine: "remote", terminal }));
  for (const job of ["continue-me", "dismiss-me"]) {
    await mkdir(join(directory, job), { recursive: true });
    await writeFile(join(directory, job, "result.json"), JSON.stringify({ code: 0, finished }));
    remoteStore.recordCodexResultLink(job, parentId, job);
  }
  const remoteConfig = config({ machine: "remote", codexJobsDirectory: directory, lan: { listen: "127.0.0.1:0", token: "secret" } });
  const remote = new HubHttpServer(remoteStore, remoteConfig);
  const { lanPort } = await remote.listen();
  const localStore = new HubStore(":memory:");
  const local = new HubHttpServer(localStore, config({ codexJobsDirectory: join(root, "local-jobs"),
    peers: [{ name: "peer-alias", url: `http://127.0.0.1:${lanPort}`, token: "secret" }] }));
  const { port } = await local.listen();
  t.after(async () => { await local.close(); await remote.close(); localStore.close(); remoteStore.close(); await rm(root, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(aliasId)}`;
  const act = (action: "continue" | "dismiss", job: string, confirmTerminal?: boolean) => fetch(`${url}/codex-results/${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jobs: [job], confirmTerminal }),
  });
  const shown = async () => (await (await fetch(url)).json() as SessionMeta).uncollectedCodexResults?.map(result => result.job) ?? [];
  assert.deepEqual(await shown(), ["continue-me", "dismiss-me"]);
  for (const action of ["continue", "dismiss"]) {
    const path = `http://127.0.0.1:${lanPort}/api/sessions/${encodeURIComponent(parentId)}/codex-results/${action}`;
    const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer invalid" }, body: JSON.stringify({ jobs: [`${action}-me`], confirmTerminal: true }) });
    assert.equal(response.status, 401);
  }
  assert.equal(attempts, 0);

  const needsConfirmation = await act("continue", "continue-me");
  assert.equal(needsConfirmation.status, 409);
  assert.equal((await needsConfirmation.json()).code, "terminal_open");
  assert.equal(attempts, 0);
  const rejected = await act("continue", "continue-me", true);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, "not_controllable");
  assert.equal(attempts, 1);
  assert.deepEqual(await shown(), ["continue-me", "dismiss-me"]);
  reject = false;
  const continued = await act("continue", "continue-me", true);
  assert.equal(continued.status, 201);
  assert.equal((await continued.json() as Job).sessionId, aliasId);
  assert.equal((await act("continue", "continue-me", true)).status, 200);
  assert.equal(attempts, 2);
  assert.equal((await act("dismiss", "dismiss-me")).status, 200);
  assert.deepEqual(await shown(), []);
});
