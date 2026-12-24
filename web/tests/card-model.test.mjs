import assert from "node:assert/strict";
import test from "node:test";
import { buildCards, cardCounts, isLiveCard, isOldAttention, needsYou, orderWithFreeze, runningChildCards } from "../src/cardModel.ts";
import { runningSessions } from "../src/sessionGrouping.ts";

const now = Date.parse("2026-01-03T12:00:00Z");
const ago = hours => new Date(now - hours * 3600_000).toISOString();
const meta = (sessionId, extra = {}) => ({
  sessionId, nativeId: sessionId, machine: "desk", kind: "codex", status: "idle", updatedAt: ago(1),
  capabilities: { liveDelta: true, status: true, control: false }, ...extra,
});
const input = (sessions, extra = {}) => ({
  sessions, jobs: [], now, isUnread: () => false, isLocal: name => name === "desk",
  scope: "all", range: "all", status: "all", query: "", ...extra,
});
const ids = cards => cards.map(card => card.id);
const pendingApprovals = [{ requestId: "req", text: "Run tests?", at: ago(1), options: ["accept", "decline"] }];

test("state priority, quiet time, local machine and queued job ownership", () => {
  const sessions = [
    meta("cached", { stale: true, staleReason: "cached", status: "waiting_approval" }),
    meta("remote", { machine: "laptop", status: "running" }),
    meta("waiting", { status: "waiting_approval", stale: true, staleReason: "inactive" }),
    meta("pending", { status: "error", pendingApprovals }),
    meta("error", { status: "error", stale: true, staleReason: "spinning" }),
    meta("inactive", { status: "running", stale: true, staleReason: "inactive" }),
    meta("spinning", { status: "unknown", stale: true, staleReason: "spinning" }),
    meta("running", { status: "running", lastTurnMarker: "completed" }),
    meta("complete", { lastTurnMarker: "completed" }),
    meta("idle", { lastTurnMarker: "interrupted" }),
  ];
  const jobs = ["queued", "queued", "running", "failed"].map(state => ({ state, sessionId: "running" }));
  jobs.push({ state: "queued", sessionId: "another" });
  const cards = buildCards(input(sessions, { jobs, machines: [{ name: "laptop", online: false }] }));
  assert.deepEqual(Object.fromEntries(cards.map(card => [card.id, card.state])), {
    cached: "offline", remote: "offline", waiting: "waiting", pending: "waiting", error: "error",
    inactive: "stalled", spinning: "stalled", running: "running", complete: "completed", idle: "idle",
  });
  assert.deepEqual(ids(cards.filter(card => !card.local)), ["remote"]);
  assert.deepEqual(cards.filter(card => card.queuedCount).map(card => [card.id, card.queuedCount]), [["running", 2]]);
  assert.deepEqual(cards.filter(card => card.quietSeconds !== undefined).map(card => [card.id, card.quietSeconds]), [["running", 3600]]);
  assert.deepEqual(ids(needsYou(cards)), ["pending", "waiting", "error"]);
});

test("only catalog-visible roots appear, with direct children and active work at any depth", () => {
  const parent = meta("parent", { lastTurnMarker: "completed" });
  const child = meta("child", { parentSessionId: "parent" });
  const waiting = meta("waiting", { parentSessionId: "child", status: "waiting_approval" });
  const stale = meta("stale", { parentSessionId: "parent", status: "waiting_approval", stale: true });
  const cards = buildCards(input([
    parent, child, waiting, stale, meta("orphan", { parentSessionId: "missing" }),
    meta("subagent", { subagentOf: "missing" }), meta("empty", { empty: true }),
    meta("original"), meta("fork", { rewoundFrom: "original" }), meta("starting", { empty: true, status: "running" }),
  ]));
  assert.deepEqual(ids(cards), ["parent", "starting", "fork"]);
  const [card] = needsYou(cards);
  assert.equal(card.session, parent);
  assert.equal(card.state, "delegating");
  assert.deepEqual(card.children, [child, stale]);
  assert.deepEqual(card.activeChildren, [waiting]);
  assert.equal(card.childApproval, waiting);
  assert.equal(card.attention, "child-approval");
});

test("parent approval and error outrank child approval, then a nested failure, then results", () => {
  const failed = meta("failed", { parentSessionId: "child", status: "error" });
  const build = (parent, child) => buildCards(input([
    meta("parent", { kind: "claude", lastTurnMarker: "completed", uncollectedCodexResults: [{ job: "job", code: 0, finished: now }], ...parent }),
    meta("child", { parentSessionId: "parent", ...child }), failed,
  ]))[0];
  const approval = { status: "waiting_approval" };
  assert.equal(build({ status: "error", pendingApprovals }, approval).attention, "approval");
  assert.equal(build({ status: "error" }, approval).attention, "error");
  assert.equal(build({}, approval).attention, "child-approval");
  const card = build();
  assert.equal(card.attention, "child-error");
  assert.equal(card.childError, failed);
  assert.equal(card.state, "completed");
  assert.deepEqual(ids(needsYou([card])), ["parent"]);
});

test("Codex results add attention only on online cards without changing state, counts or filters", () => {
  const results = [{ job: "job", code: 2, finished: now }];
  const parent = (id, extra) => meta(id, { kind: "claude", uncollectedCodexResults: results, ...extra });
  const data = input([
    parent("a"), parent("b", { status: "running" }), parent("c", { lastTurnMarker: "completed" }),
    parent("d", { stale: true, staleReason: "cached" }), parent("e", { machine: "peer" }),
    parent("f", { uncollectedCodexResults: [] }),
  ], { machines: [{ name: "peer", online: false }], isUnread: session => session.sessionId === "c" });
  const cards = buildCards(data);
  assert.deepEqual(needsYou(cards).map(card => [card.id, card.state, card.attention]), [
    ["b", "running", "results-ready"], ["a", "idle", "results-ready"], ["c", "completed", "results-ready"],
  ]);
  assert.deepEqual(cardCounts(data), { running: 1, waiting: 0, error: 0, unread: 1, all: 6 });
  for (const [status, expected] of Object.entries({ running: ["b"], waiting: [], error: [], unread: ["c"] })) {
    assert.deepEqual(ids(buildCards({ ...data, status })), expected);
  }
});

test("Needs you sorts by urgency, then by the newest event", () => {
  const results = hours => [{ job: "old", code: 0, finished: now - 90 * 3600_000 }, { job: "new", code: 0, finished: now - hours * 3600_000 }];
  const marker = hours => ({ status: "error", lastTurnMarker: "error", lastTurnMarkerAt: ago(hours) });
  const cards = buildCards(input([
    meta("ready-old", { uncollectedCodexResults: results(30) }), meta("ready-new", { uncollectedCodexResults: results(2) }),
    meta("error-old", marker(25)), meta("error-new", marker(3)),
    meta("parent"), meta("failed-old", { parentSessionId: "parent", ...marker(40) }),
    meta("failed-new", { parentSessionId: "parent", ...marker(1) }),
    meta("asks"), meta("asker", { parentSessionId: "asks", status: "waiting_approval", updatedAt: ago(70) }),
    meta("approval", { pendingApprovals: [{ ...pendingApprovals[0], at: ago(80) }] }),
  ]));
  assert.deepEqual(ids(needsYou(cards)), ["approval", "asks", "parent", "error-new", "error-old", "ready-new", "ready-old"]);
  assert.deepEqual(ids(needsYou(cards).filter(card => isOldAttention(card, now))), ["error-old", "ready-old"]);
  assert.deepEqual(ids(cards.filter(isLiveCard)).sort(), ["approval", "asks"]);
});

test("failures and results expire after 24 hours by their event time", () => {
  const build = extra => buildCards(input([meta("a", extra)]))[0];
  const error = hours => build({ status: "error", updatedAt: ago(hours) });
  assert.equal(isOldAttention(error(24), now), false);
  assert.equal(isOldAttention(error(24.1), now), true);
  // A newer update does not renew an error with a turn marker.
  assert.equal(isOldAttention(build({ status: "error", lastTurnMarker: "error", lastTurnMarkerAt: ago(30) }), now), true);
  assert.equal(isOldAttention(build({ status: "waiting_approval", updatedAt: ago(99) }), now), false);
});

test("child attention follows current status even when recovery leaves lastError behind", () => {
  const child = meta("child", { parentSessionId: "parent", status: "error", lastError: { message: "Timeout", at: ago(1) } });
  const build = (extra, machines) => buildCards(input([meta("parent"), { ...child, ...extra }], { machines }))[0];
  assert.equal(build().attention, "child-error");
  for (const card of [
    build({ status: "running" }), build({ status: "idle", lastTurnMarker: "completed" }),
    build({ stale: true, staleReason: "cached" }), build({ stale: true, staleReason: "inactive" }),
    build({}, [{ name: "desk", online: false }]),
  ]) {
    assert.equal(card.childError, undefined);
    assert.equal(card.attention, undefined);
  }
});

test("error filter and counter include each child-error card once and preserve other statuses", () => {
  const failed = (id, parentSessionId) => meta(id, { parentSessionId, status: "error" });
  const data = input([
    meta("a", { status: "running" }), failed("first", "a"), failed("second", "a"),
    meta("b", { lastTurnMarker: "completed" }), failed("third", "b"),
    meta("c", { status: "error" }), failed("fourth", "c"),
    meta("d", { status: "waiting_approval" }), failed("fifth", "d"),
    meta("e"), failed("sixth", "e"), meta("approval", { parentSessionId: "e", status: "waiting_approval" }),
  ], { isUnread: session => session.sessionId === "b" });
  assert.deepEqual(cardCounts(data), { running: 1, waiting: 1, error: 3, unread: 1, all: 5 });
  for (const [status, expected] of Object.entries({ running: ["a"], waiting: ["d"], error: ["a", "b", "c"], unread: ["b"] })) {
    assert.deepEqual(ids(buildCards({ ...data, status })), expected);
  }
});

test("counts and chips share state rules, with unread supplied by the caller", () => {
  const data = input([
    meta("a", { status: "running" }), meta("b", { lastTurnMarker: "completed" }),
    meta("worker", { parentSessionId: "b", status: "running" }),
    meta("c", { status: "unknown", stale: true, staleReason: "inactive" }),
    meta("d", { status: "waiting_approval" }), meta("e", { status: "error" }),
    meta("f", { lastTurnMarker: "completed" }), meta("g", { lastTurnMarker: "completed" }),
    meta("h", { parentSessionId: "a", status: "running", pendingApprovals }),
  ], { isUnread: session => session.sessionId === "g" });
  assert.deepEqual(cardCounts(data), { running: 2, waiting: 1, error: 1, unread: 1, all: 7 });
  for (const [status, expected] of Object.entries({ running: ["a", "b"], waiting: ["d"], error: ["e"], unread: ["g"] })) {
    assert.deepEqual(ids(buildCards({ ...data, status })), expected);
  }
  assert.deepEqual(needsYou(buildCards(data)).map(card => [card.id, card.attention]), [
    ["d", "approval"], ["a", "child-approval"], ["e", "error"],
  ]);
});

test("scope uses sidebar activity while the extra range uses prompt time and its fallbacks", () => {
  const sessions = [
    meta("old", { updatedAt: ago(30) }), meta("older-prompt", { lastPromptAt: ago(28) }),
    meta("recent", { startedAt: ago(3) }), meta("running", { updatedAt: ago(40), status: "running" }),
    meta("waiting", { updatedAt: ago(38), status: "waiting_approval" }),
    meta("parent", { lastTurnMarker: "completed" }), meta("child", { parentSessionId: "parent", status: "running" }),
  ];
  const list = extra => ids(buildCards(input(sessions, extra)));
  assert.deepEqual(list({ scope: "in_progress" }), ["parent", "running", "waiting"]);
  assert.deepEqual(list({ scope: "recent" }), ["parent", "running", "recent", "older-prompt", "waiting"]);
  assert.deepEqual(list({ range: "24h" }), ["parent", "running", "recent", "waiting"]);
  assert.equal(cardCounts(input(sessions, { scope: "recent", range: "24h" })).all, 4);
  assert.equal(list({ scope: "all" }).length, 6);
});

test("a stale prompt date cannot hide an active child approval in recent cards", () => {
  const data = input([
    meta("parent", { lastTurnMarker: "completed", lastPromptAt: ago(60), updatedAt: ago(55) }),
    meta("child", { parentSessionId: "parent", status: "waiting_approval" }),
  ], { scope: "recent", range: "24h" });
  assert.deepEqual(ids(needsYou(buildCards(data))), ["parent"]);
});

test("search uses sidebar fields, machine names and normalized paths", () => {
  const sessions = [meta("one", { title: "Release notes", cwd: "C:\\Work\\Alpha", machine: "peer" }),
    meta("two", { nativeId: "abc123", kind: "claude" })];
  const search = query => ids(buildCards(input(sessions, { query, machines: [{ name: "peer", hostname: "BuildHost", online: true }] })));
  for (const term of ["  reLEASE ", "work/alpha", "PEER", "buildhost"]) assert.deepEqual(search(term), ["one"]);
  for (const term of ["ABC", "claude"]) assert.deepEqual(search(term), ["two"]);
  assert.deepEqual(search("unknown"), []);
});

test("natural order is prompt, start, update and id, independent of status and freeze", () => {
  const sessions = [meta("z", { lastPromptAt: ago(3) }), meta("b", { startedAt: ago(2) }),
    meta("a", { updatedAt: ago(2), machine: "peer" }), meta("newest")];
  const natural = ["newest", "a", "b", "z"];
  assert.deepEqual(ids(buildCards(input(sessions))), natural);
  const cards = buildCards(input(sessions.map(session => ({ ...session, status: session.sessionId === "z" ? "error" : "running" }))));
  const previous = ["z", "gone", "b"];
  assert.deepEqual(ids(orderWithFreeze(previous, cards, true)), ["z", "b", "newest", "a"]);
  assert.deepEqual(ids(orderWithFreeze(previous, cards, false)), natural);
  assert.deepEqual(ids(cards), natural);
});

test("running counts every executing session at any depth and the Running filter keeps their idle parent", () => {
  const sessions = [
    meta("parent", { lastTurnMarker: "completed" }),
    meta("worker", { parentSessionId: "parent", status: "running" }),
    meta("subagent", { parentSessionId: "worker", status: "running" }),
    meta("blocked", { parentSessionId: "parent", status: "waiting_approval" }),
    meta("stale", { parentSessionId: "parent", status: "running", stale: true }),
    meta("busy", { status: "running" }),
    meta("busy-child", { parentSessionId: "busy", status: "running" }),
    meta("quiet", { lastTurnMarker: "completed" }),
  ];
  assert.equal(cardCounts(input(sessions)).running, 4);
  assert.deepEqual(ids(buildCards(input(sessions, { status: "running" }))).sort(), ["busy", "parent"]);
  assert.deepEqual(cardCounts(input(sessions)).waiting, 0);
});

test("the Running list reaches a worker below a session that is not running and skips idle branches", () => {
  const sessions = [
    meta("parent", { lastTurnMarker: "completed" }),
    meta("middle", { parentSessionId: "parent", status: "unknown" }),
    meta("deep", { parentSessionId: "middle", status: "running" }),
    meta("idle-branch", { parentSessionId: "parent" }),
    meta("idle-leaf", { parentSessionId: "idle-branch" }),
    meta("busy", { status: "running" }),
  ];
  const cards = buildCards(input(sessions, { status: "running" }));
  const roots = new Set(cards.map(card => card.id));
  assert.deepEqual(runningSessions(sessions, roots).map(session => session.sessionId).sort(), ["busy", "deep", "middle", "parent"]);
  assert.equal(cardCounts(input(sessions)).running, 2);
  assert.deepEqual(runningChildCards(buildCards(input(sessions)), now).map(card => card.id), ["deep"]);
});
