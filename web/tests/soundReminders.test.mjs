import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { SessionSoundReminders } from "../src/soundReminders.ts";

const at = milliseconds => new Date(milliseconds).toISOString();
const meta = (id, extra = {}) => ({
  sessionId: `test:codex:${id}`, nativeId: id, machine: "test", kind: "codex", title: id,
  status: "running", capabilities: { liveDelta: true, status: true, control: false }, ...extra,
});
const approval = (requestId, time) => ({ requestId, at: at(time), text: "Allow?", options: ["accept", "decline"] });

test("sound transitions distinguish approvals, async questions and new request IDs", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const sounds = new SessionSoundReminders();
  sounds.snapshot([meta("s")]);
  const wait = meta("s", { status: "waiting_approval", updatedAt: at(1100), pendingApprovals: [approval("a", 1100)] });
  assert.equal(sounds.observe(wait), true);
  assert.equal(sounds.observe(wait), false);
  assert.equal(sounds.observe({ ...wait, title: "New title", updatedAt: at(1200) }), false);
  assert.equal(sounds.observe({ ...wait, pendingApprovals: [approval("a", 1100), approval("b", 1200)] }), true);
  assert.equal(sounds.observe({ ...wait, pendingApprovals: [] }), false);
  assert.equal(sounds.observe(wait), false);

  const question = meta("q", { status: "waiting_approval", updatedAt: at(1100), pendingAsyncQuestion: { questions: [], turnActive: true } });
  assert.equal(sounds.observe(question), false);
  assert.equal(sounds.observe({ ...question, pendingAsyncQuestion: { questions: [], turnActive: false } }), false);
  assert.equal(sounds.observe({ ...question, pendingApprovals: [approval("real", 1200)] }), true);
  const asked = { ...approval("ask", 1100), questions: [{ question: "Which file?", options: [] }] };
  const syncQuestion = meta("sync", { status: "waiting_approval", updatedAt: at(1100), pendingApprovals: [asked] });
  assert.equal(sounds.observe(syncQuestion), false);
  assert.equal(sounds.observe({ ...syncQuestion, pendingApprovals: [asked, approval("permit", 1200)] }), true);
  assert.equal(sounds.observe({ ...syncQuestion, pendingApprovals: [approval("permit", 1200), { ...asked, requestId: "ask-again" }] }), false);
  assert.equal(sounds.observe({ ...syncQuestion, pendingApprovals: [] }), false);

  const anonymous = meta("anonymous", { status: "waiting_approval", updatedAt: at(1100) });
  assert.equal(sounds.observe(anonymous), true);
  assert.equal(sounds.observe({ ...anonymous, title: "Enriched", pendingApprovals: [approval("enriched", 1100)] }), false);
  assert.equal(sounds.observe({ ...anonymous, pendingApprovals: [approval("later", 1300)] }), true);

  const pending = meta("staged", { pendingApprovals: [approval("before-status", 1150)], updatedAt: at(1200) });
  assert.equal(sounds.observeKind(pending), "approval");
  assert.equal(sounds.observe(pending), false);
  assert.equal(sounds.observe({ ...pending, status: "waiting_approval" }), false);
});

test("sound completion requires a fresh successful marker and deduplicates restamps", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const sounds = new SessionSoundReminders();
  sounds.snapshot([meta("s", { lastPromptAt: at(900) })]);
  assert.equal(sounds.observe(meta("s", { status: "idle", lastPromptAt: at(900) })), false);
  const done = meta("s", { status: "idle", lastPromptAt: at(900), lastTurnMarker: "completed", lastTurnMarkerAt: at(1100) });
  assert.equal(sounds.observe(done), true);
  assert.equal(sounds.observe(done), false);
  assert.equal(sounds.observe({ ...done, title: "Enriched", lastTurnMarkerAt: at(1200) }), false);
  assert.equal(sounds.observe(meta("s", { lastPromptAt: at(1300) })), false);
  assert.equal(sounds.observe({ ...done, lastPromptAt: at(1300), lastTurnMarkerAt: at(1400) }), true);
  for (const marker of ["error", "interrupted", undefined]) {
    assert.equal(sounds.observe(meta(marker ?? "idle", { status: marker === "error" ? "error" : "idle", lastTurnMarker: marker, lastTurnMarkerAt: at(1500) })), false);
  }
  assert.equal(sounds.observe({ ...done, sessionId: "invalid", lastPromptAt: at(1500), lastTurnMarkerAt: at(1400) }), false);
  assert.equal(sounds.observe({ ...done, sessionId: "old", lastTurnMarkerAt: at(500) }), false);
  assert.equal(sounds.observe({ ...done, sessionId: "question", status: "waiting_approval", pendingAsyncQuestion: { questions: [], turnActive: false } }), true);
});

test("a completed parent waits for its last active descendant, then chimes once", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const sounds = new SessionSoundReminders();
  const parent = meta("delegating-parent", { lastTurnStartedAt: at(900), updatedAt: at(950) });
  const firstChild = meta("delegated-first", { parentSessionId: parent.sessionId, lastTurnStartedAt: at(920), updatedAt: at(960) });
  const lastChild = meta("delegated-last", { parentSessionId: parent.sessionId, lastTurnStartedAt: at(930), updatedAt: at(970) });
  sounds.snapshot([parent, firstChild, lastChild]);

  const completedParent = {
    ...parent, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1100), updatedAt: at(1100),
  };
  assert.equal(sounds.observeKind(completedParent), false, "the parent's own turn is complete while children are active");
  assert.equal(sounds.observeKind({ ...completedParent, title: "Enriched" }), false);
  assert.equal(sounds.observeKind({ ...completedParent, lastTurnMarkerAt: at(1150) }), false);
  assert.equal(sounds.updateJobs([]), 0);

  const completedFirst = {
    ...firstChild, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1200), updatedAt: at(1200),
  };
  assert.equal(sounds.observeKind(completedFirst), false, "a child completion stays silent while another child runs");

  const completedLast = {
    ...lastChild, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1300), updatedAt: at(1300),
  };
  assert.equal(sounds.observeKind(completedLast), "completion", "the last child update releases one parent reminder");
  assert.equal(sounds.observeKind(completedLast), false, "the parent reminder is deduplicated");
  assert.equal(sounds.observeKind({ ...completedParent, lastTurnMarkerAt: at(1400) }), false);
  assert.equal(sounds.updateJobs([]), 0);
});

test("a nested approval blocks its parent until it becomes stale, without a child sound", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const sounds = new SessionSoundReminders();
  const parent = meta("parent");
  const child = meta("child", { parentSessionId: parent.sessionId, status: "idle" });
  const worker = meta("worker", { parentSessionId: child.sessionId });
  sounds.snapshot([parent, child, worker]);
  const waiting = { ...worker, status: "waiting_approval", pendingApprovals: [approval("request", 1050)] };
  assert.equal(sounds.observeKind(waiting), false);
  assert.equal(sounds.observeKind({ ...parent, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1100) }), false);
  assert.equal(sounds.observeKind({ ...waiting, stale: true }), "completion");
  assert.equal(sounds.observeKind({ ...worker, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1200) }), false);
});

test("a delegated completion waits for a successful hub job in either finish order", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const parent = meta("parent");
  const child = meta("child", { parentSessionId: parent.sessionId });
  const job = { id: "job", sessionId: parent.sessionId, state: "running" };
  const finished = { ...child, status: "idle" };
  for (const order of ["child-first", "job-first", "job-failed"]) {
    const sounds = new SessionSoundReminders();
    sounds.snapshot([parent, child], [], [job]);
    assert.equal(sounds.observeKind({ ...parent, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1100) }), false);
    if (order === "child-first") assert.equal(sounds.observeKind(finished), false);
    const jobs = [{ ...job, state: order === "job-failed" ? "failed" : "completed" }];
    assert.equal(sounds.updateJobs(jobs), order === "child-first" ? 1 : 0);
    assert.equal(sounds.observeKind(finished), order === "job-first" ? "completion" : false);
    assert.equal(sounds.updateJobs(jobs), 0);
  }
});

test("recovered parent markers and child finishes cannot replay a delegated completion", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const parent = meta("parent", { updatedAt: at(900) });
  const child = meta("child", { parentSessionId: parent.sessionId, updatedAt: at(950) });
  const done = { ...parent, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1100) };
  const finished = { ...child, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1200) };
  for (const recovery of ["snapshot", "reconnect", "peer"]) {
    t.mock.timers.setTime(1000);
    const sounds = new SessionSoundReminders();
    sounds.snapshot([parent, child]);
    if (recovery === "peer") {
      sounds.observeMachine(parent.machine, false);
      sounds.observeMachine(parent.machine, true);
    }
    assert.equal(sounds.observeKind(done), false);
    if (recovery === "snapshot") sounds.snapshot([done, child]);
    if (recovery === "reconnect") {
      t.mock.timers.tick(1000);
      sounds.subscribed(true);
    }
    assert.equal(sounds.observeKind(finished), false, recovery);
    assert.equal(sounds.updateJobs([]), 0, recovery);
    assert.equal(sounds.observeKind(done), false, recovery);
  }
});

test("sound ignores main markers that precede background task completion", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const sounds = new SessionSoundReminders();
  sounds.snapshot([meta("s", { lastPromptAt: at(900) })]);
  const early = meta("s", {
    status: "idle", lastPromptAt: at(900), lastTurnStartedAt: at(950),
    lastTurnMarker: "completed", lastTurnMarkerAt: at(1100),
    tasks: [{ id: "shell", kind: "shell", label: "background command", background: true, status: "running", startedAt: at(1000) }],
  });
  assert.equal(sounds.observeKind(early), false);
  const taskEnded = { ...early, tasks: [{ ...early.tasks[0], status: "completed", endedAt: at(1200) }] };
  assert.equal(sounds.observeKind(taskEnded), false, "a late task finish cannot re-announce the old marker");

  const nextTurn = { ...taskEnded, status: "running", lastTurnMarker: undefined, lastTurnStartedAt: at(1300), lastPromptAt: at(1300), tasks: [] };
  assert.equal(sounds.observeKind(nextTurn), false);
  const final = { ...nextTurn, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1400), updatedAt: at(1400) };
  assert.equal(sounds.observeKind(final), "completion");
});

test("a restored row and a snapshot during an active job cannot queue historical sounds", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const sounds = new SessionSoundReminders();
  const running = meta("s", { lastTurnStartedAt: at(900) });
  const job = { id: "job", sessionId: running.sessionId, state: "running" };
  const done = { ...running, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1200) };
  sounds.snapshot([{ ...running, stale: true, staleReason: "cached" }], [], [job]);
  assert.equal(sounds.observeKind(done), false);
  assert.equal(sounds.updateJobs([{ ...job, state: "completed" }]), 0);
  sounds.snapshot([running], [], [job]);
  sounds.snapshot([{ ...done, lastTurnStartedAt: at(1300), lastTurnMarkerAt: at(1400) }], [], [job]);
  assert.equal(sounds.updateJobs([{ ...job, state: "completed" }]), 0);
});

test("sound completion waits for its active hub job to succeed", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const sounds = new SessionSoundReminders();
  const running = meta("s", { lastPromptAt: at(900), lastTurnStartedAt: at(950) });
  sounds.snapshot([running], [], []);
  const job = { id: "job", sessionId: running.sessionId, state: "running", createdAt: at(960) };
  sounds.updateJobs([job]);
  const done = { ...running, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(1100), updatedAt: at(1100) };
  assert.equal(sounds.observeKind(done), false);
  assert.equal(sounds.updateJobs([{ ...job, state: "completed" }]), 1);
  assert.equal(sounds.updateJobs([{ ...job, state: "completed" }]), 0);

  const next = new SessionSoundReminders();
  next.snapshot([running], [], []);
  next.updateJobs([job]);
  assert.equal(next.observeKind(done), false);
  assert.equal(next.updateJobs([{ ...job, state: "failed" }]), 0);
});

test("sound snapshots, reconnect history, child sessions and stale markers are silent", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const sounds = new SessionSoundReminders();
  const done = meta("s", { status: "idle", lastPromptAt: at(800), lastTurnMarker: "completed", lastTurnMarkerAt: at(900) });
  sounds.snapshot([done]);
  assert.equal(sounds.observe(done), false);
  t.mock.timers.tick(1000);
  sounds.subscribed(true);
  assert.equal(sounds.observe({ ...done, sessionId: "gap", lastTurnMarkerAt: at(1500) }), false);
  const wait = meta("wait", { status: "waiting_approval", updatedAt: at(1900), pendingApprovals: [approval("old", 1900)] });
  assert.equal(sounds.observe(wait), false);
  assert.equal(sounds.observe({ ...wait, updatedAt: at(2100) }), false);
  sounds.snapshot([{ ...done, lastTurnMarkerAt: at(2100) }]);
  assert.equal(sounds.observe({ ...done, lastTurnMarkerAt: at(2200) }), false);
  for (const extra of [{ parentSessionId: "parent" }, { subagentOf: "parent" }, { stale: true }]) {
    assert.equal(sounds.observe({ ...done, sessionId: JSON.stringify(extra), lastTurnMarkerAt: at(2100), ...extra }), false);
    assert.equal(sounds.observe({ ...wait, sessionId: JSON.stringify(extra), pendingApprovals: [approval("new", 2100)], ...extra }), false);
  }
  sounds.snapshot([meta("stale", { status: "unknown", stale: true, updatedAt: at(1950) })]);
  assert.equal(sounds.observe({ ...done, sessionId: "test:codex:stale", lastTurnMarkerAt: at(1900) }), false);
});

test("sound reminders follow live progress on a peer with a slower clock", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 20_000 });
  const sounds = new SessionSoundReminders();
  const running = meta("remote", { lastTurnStartedAt: at(8000), updatedAt: at(9000) });
  sounds.snapshot([running]);
  sounds.subscribed(false);
  const wait = { ...running, status: "waiting_approval", updatedAt: at(9500), pendingApprovals: [approval("p", 9500)] };
  assert.equal(sounds.observe(wait), true);
  assert.equal(sounds.observe(wait), false);
  const done = { ...running, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(10_000), updatedAt: at(10_000) };
  assert.equal(sounds.observe(done), true);
  assert.equal(sounds.observe(done), false);

  const next = { ...running, lastTurnStartedAt: at(11_000), updatedAt: at(11_000) };
  assert.equal(sounds.observe(next), false);
  sounds.subscribed(true);
  const missed = { ...done, lastTurnStartedAt: at(11_000), lastTurnMarkerAt: at(12_000), updatedAt: at(12_000) };
  assert.equal(sounds.observe(missed), false);
  const stalled = { ...running, lastTurnStartedAt: at(13_000), status: "unknown", stale: true, updatedAt: at(14_000) };
  sounds.snapshot([stalled]);
  const recovered = { ...done, lastTurnStartedAt: at(13_000), lastTurnMarkerAt: at(15_000), updatedAt: at(15_000) };
  assert.equal(sounds.observe(recovered), true);
  assert.equal(sounds.observe(recovered), false);
});

test("peer recovery baselines approvals and completions, then alerts on a new approval", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 20_000 });
  const sounds = new SessionSoundReminders();
  const approvalSession = meta("peer-approval", {
    machine: "peer", sessionId: "peer:codex:approval", updatedAt: at(9000),
  });
  const completionSession = meta("peer-completion", {
    machine: "peer", sessionId: "peer:codex:completion", updatedAt: at(9000), lastPromptAt: at(8000),
  });
  sounds.snapshot([approvalSession, completionSession], [{ name: "peer", online: false }]);
  sounds.observeMachine("peer", true);

  const recoveredApproval = {
    ...approvalSession, status: "waiting_approval", updatedAt: at(10_000),
    pendingApprovals: [approval("recovered", 10_000)],
  };
  assert.equal(sounds.observe(recoveredApproval), false);
  const recoveredCompletion = {
    ...completionSession, status: "idle", updatedAt: at(11_000),
    lastTurnMarker: "completed", lastTurnMarkerAt: at(11_000),
  };
  assert.equal(sounds.observe(recoveredCompletion), false);

  const nextApproval = {
    ...recoveredApproval, updatedAt: at(12_000),
    pendingApprovals: [approval("recovered", 10_000), approval("new", 12_000)],
  };
  assert.equal(sounds.observe(nextApproval), true);
});

test("new peer session after reconnect can alert on its first approval", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 20_000 });
  const sounds = new SessionSoundReminders();
  sounds.snapshot([], [{ name: "peer", online: false }]);
  sounds.observeMachine("peer", true);

  const firstApproval = meta("new-peer-session", {
    machine: "peer", sessionId: "peer:codex:new", status: "waiting_approval",
    updatedAt: at(20_000), pendingApprovals: [approval("first", 20_000)],
  });
  assert.equal(sounds.observe(firstApproval), true);
});

test("an old peer session can alert after the reconnect recovery window", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 20_000 });
  const sounds = new SessionSoundReminders();
  const running = meta("old-peer-session", {
    machine: "peer", sessionId: "peer:codex:old", updatedAt: at(9000),
  });
  sounds.snapshot([running], [{ name: "peer", online: false }]);
  sounds.observeMachine("peer", true);
  t.mock.timers.tick(60 * 60 * 1000);

  const laterApproval = {
    ...running, status: "waiting_approval", updatedAt: at(Date.now()),
    pendingApprovals: [approval("hours-later", Date.now())],
  };
  assert.equal(sounds.observe(laterApproval), true);
});

async function browserFixture(t, { locale = "en-US", optedIn = false, unavailable = false } = {}) {
  const store = new HubStore(":memory:", []);
  const old = Date.now() - 60_000;
  store.upsertSession(meta("historical", { status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at(old), updatedAt: at(old) }));
  store.upsertSession(meta("waiting", { status: "waiting_approval", pendingApprovals: [approval("startup", old)], updatedAt: at(old) }));
  store.upsertSession(meta("live", { updatedAt: at(old) }));
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, webRoot: resolve("dist"), sources: {}, peers: [] });
  const { port } = await server.listen();
  t.after(async () => { await server.close(); store.close(); });
  const endpoint = process.env.HUB_BROWSER_CDP;
  const browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale, viewport: { width: 1440, height: 900 } });
  t.after(async () => {
    await context.close();
    if (endpoint) await browser._channel.close({ reason: "Sound reminder test disconnect" });
    else await browser.close();
  });
  await context.addInitScript(({ optedIn, unavailable }) => {
    if (optedIn && localStorage.getItem("hub.soundReminders") === null) localStorage.setItem("hub.soundReminders", "true");
    window.soundTest = { contexts: 0, starts: [], gains: [], resumes: 0 };
    if (unavailable) { window.AudioContext = undefined; return; }
    window.AudioContext = class {
      constructor() { this.state = "suspended"; window.soundTest.contexts++; }
      get currentTime() { return performance.now() / 1000; }
      async resume() { this.state = "running"; window.soundTest.resumes++; }
      createOscillator() {
        let frequency;
        return { frequency: { setValueAtTime(value) { frequency = value; } }, connect() {}, disconnect() {},
          start(time) { window.soundTest.starts.push({ frequency, time }); }, stop() {} };
      }
      createGain() {
        return { gain: { setValueAtTime() {}, linearRampToValueAtTime(value) { window.soundTest.gains.push(value); }, exponentialRampToValueAtTime() {} }, connect() {}, disconnect() {} };
      }
    };
  }, { optedIn, unavailable });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const url = `http://127.0.0.1:${port}`;
  let snapshots = 0;
  const caughtUp = new Promise(resolve => page.on("response", response => {
    if (new URL(response.url()).pathname === "/api/sessions" && ++snapshots === 2)
      void response.finished().then(resolve);
  }));
  await page.goto(`${url}/#/system/settings`);
  await page.locator("#settings-sound-reminders").waitFor();
  await caughtUp;
  // An active catalog row is visible under the default filter and marks batch delivery.
  let barrier = 0;
  async function flush() {
    const value = `sound-barrier-${++barrier}`;
    server.streams.broadcast("session", meta("barrier", { title: value, updatedAt: at(Date.now()) }));
    await page.getByText(value, { exact: true }).waitFor({ state: "attached" });
  }
  async function send(value) { store.upsertSession(value); await flush(); }
  const starts = () => page.evaluate(() => window.soundTest.starts.length);
  return { page, store, server, url, send, flush, starts };
}

test("sound browser settings default off, preview independently, persist and handle unavailable audio", { timeout: 60000 }, async t => {
  const f = await browserFixture(t);
  await f.page.setViewportSize({ width: 390, height: 840 });
  const checkbox = f.page.getByRole("checkbox", { name: "Sound reminders", exact: true });
  assert.equal(await checkbox.isChecked(), false);
  await f.send(meta("live", { status: "waiting_approval", updatedAt: at(Date.now()) }));
  assert.equal(await f.starts(), 0);
  assert.equal(await f.page.evaluate(() => window.soundTest.contexts), 0);
  await f.page.getByRole("button", { name: "Preview completion sound", exact: true }).click();
  await f.page.waitForFunction(() => window.soundTest.starts.length === 2);
  assert.equal(await checkbox.isChecked(), false);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.starts.map(note => note.frequency)), [523.25, 659.25]);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.gains), [0.5, 0.5]);
  await f.page.getByRole("button", { name: "Preview approval sound", exact: true }).click();
  await f.page.waitForFunction(() => window.soundTest.starts.length === 4);
  assert.equal(await checkbox.isChecked(), false);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.starts.map(note => note.frequency)), [523.25, 659.25, 784, 988]);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.gains), [0.5, 0.5, 1, 1]);
  await checkbox.check();
  assert.equal(await f.page.evaluate(() => localStorage.getItem("hub.soundReminders")), "true");
  await f.page.reload();
  await checkbox.waitFor();
  assert.equal(await checkbox.isChecked(), true);
  assert.equal(await f.page.evaluate(() => window.soundTest.contexts), 0);
  await checkbox.uncheck();
  assert.equal(await f.page.evaluate(() => localStorage.getItem("hub.soundReminders")), "false");
  await f.page.reload();
  await checkbox.waitFor();
  assert.equal(await checkbox.isChecked(), false);
  assert.equal(await f.page.locator(".settings-local-preference-row").evaluateAll(rows => rows.some(row => row.scrollWidth > row.clientWidth)), false);
});

test("sound live catalog activates on a gesture, ignores filters, deduplicates and suppresses reconnect snapshots", { timeout: 60000 }, async t => {
  const f = await browserFixture(t, { optedIn: true });
  assert.equal(await f.starts(), 0);
  await f.send(meta("live", { status: "waiting_approval", pendingApprovals: [approval("before-gesture", Date.now())], updatedAt: at(Date.now()) }));
  assert.equal(await f.starts(), 0);
  // Any ordinary key gesture activates a persisted preference, without replaying the wait.
  await f.page.keyboard.press("Shift");
  assert.equal(await f.page.evaluate(() => window.soundTest.contexts), 1);
  assert.equal(await f.starts(), 0);
  // Keep the catalog barrier visible while excluding the session under test.
  await f.page.getByRole("searchbox").fill("sound-barrier");
  // Control requests can arrive before the session's waiting status.
  const wait = meta("live", { pendingApprovals: [approval("next", Date.now())], updatedAt: at(Date.now()) });
  await f.send(wait);
  assert.equal(await f.starts(), 2);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.starts.map(note => note.frequency)), [784, 988]);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.gains), [1, 1]);
  await f.send({ ...wait, status: "waiting_approval", title: "Metadata only" });
  assert.equal(await f.starts(), 2);
  const start = at(Date.now());
  await f.send(meta("live", { lastPromptAt: start, updatedAt: start }));
  // Let the short chime finish before the next independent transition.
  await f.page.waitForTimeout(450);
  const done = meta("live", { status: "idle", lastPromptAt: start, lastTurnMarker: "completed", lastTurnMarkerAt: at(Date.now()), updatedAt: at(Date.now()) });
  await f.send(done);
  assert.equal(await f.starts(), 4);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.starts.map(note => note.frequency)), [784, 988, 523.25, 659.25]);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.gains), [1, 1, 0.5, 0.5]);
  await f.send({ ...done, title: "More metadata", lastTurnMarkerAt: at(Date.now() + 5) });
  await f.send(meta("error", { status: "error", lastTurnMarker: "error", lastTurnMarkerAt: at(Date.now()) }));
  await f.send(meta("interrupted", { status: "idle", lastTurnMarker: "interrupted", lastTurnMarkerAt: at(Date.now()) }));
  await f.send(meta("idle", { status: "idle", updatedAt: at(Date.now()) }));
  await f.send(meta("question", { status: "waiting_approval", pendingAsyncQuestion: { questions: [], turnActive: false }, updatedAt: at(Date.now()) }));
  await f.send(meta("child", { parentSessionId: "parent", status: "waiting_approval", updatedAt: at(Date.now()) }));
  assert.equal(await f.starts(), 4);
  await f.page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await f.page.waitForTimeout(450);
  f.store.upsertSession(meta("gap", { status: "waiting_approval", pendingApprovals: [approval("gap", Date.now())], updatedAt: at(Date.now()) }));
  const refreshed = f.page.waitForResponse(response => new URL(response.url()).pathname === "/api/sessions");
  await f.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await refreshed;
  await f.flush();
  assert.equal(await f.starts(), 4);
});

test("sound completion chimes only for a parent after delegated children finish", { timeout: 60000 }, async t => {
  const f = await browserFixture(t, { optedIn: true });
  await f.page.keyboard.press("Shift");
  const started = at(Date.now());
  const parent = meta("parent", { lastTurnStartedAt: started, updatedAt: started });
  const children = [
    meta("delegated-child", { parentSessionId: parent.sessionId, lastTurnStartedAt: started, updatedAt: started }),
    meta("subagent-child", { sessionId: "test:claude:subagent-child", kind: "claude", subagentOf: parent.nativeId, lastTurnStartedAt: started, updatedAt: started }),
  ];
  await f.send(parent);
  for (const child of children) await f.send(child);
  for (const child of children) {
    const completedAt = at(Date.now());
    await f.send({ ...child, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: completedAt, updatedAt: completedAt });
  }
  assert.equal(await f.starts(), 0);

  const completedAt = at(Date.now());
  await f.send({ ...parent, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: completedAt, updatedAt: completedAt });
  await f.page.waitForFunction(() => window.soundTest.starts.length === 2);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.starts.map(note => note.frequency)), [523.25, 659.25]);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.gains), [0.5, 0.5]);
});

test("sound reminders chime for each transition in a batch, capped at three", { timeout: 60000 }, async t => {
  const f = await browserFixture(t, { optedIn: true });
  await f.page.keyboard.press("Shift");
  assert.equal(await f.page.evaluate(() => window.soundTest.contexts), 1);

  const timestamp = at(Date.now());
  for (let index = 0; index < 4; index++) {
    f.store.upsertSession(meta(`batch-${index}`, {
      updatedAt: timestamp,
      ...(index % 2 === 0 ? {
        status: "waiting_approval", pendingApprovals: [approval(`request-${index}`, Date.parse(timestamp))],
      } : {
        status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: timestamp,
      }),
    }));
  }
  await f.flush();
  await f.page.waitForFunction(() => window.soundTest.starts.length === 6, { timeout: 5000 });
  await f.page.waitForTimeout(500);
  assert.equal(await f.starts(), 6);
  assert.deepEqual(await f.page.evaluate(() => window.soundTest.starts.map(note => note.frequency)), [784, 988, 784, 988, 523.25, 659.25]);
});

test("sound browser settings localize and gracefully report unavailable audio", { timeout: 60000 }, async t => {
  const f = await browserFixture(t, { locale: "zh-CN", unavailable: true });
  await f.page.getByRole("checkbox", { name: "声音提醒", exact: true }).check();
  await f.page.getByRole("button", { name: "试听完成音", exact: true }).click();
  await f.page.getByRole("status").filter({ hasText: "此浏览器暂时无法播放声音。" }).waitFor();
  await f.page.getByRole("button", { name: "试听审批音", exact: true }).click();
  await f.page.getByRole("status").filter({ hasText: "此浏览器暂时无法播放声音。" }).waitFor();
  await f.send(meta("live", { status: "waiting_approval", updatedAt: at(Date.now()) }));
  assert.equal(await f.starts(), 0);
});
