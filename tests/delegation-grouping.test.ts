import assert from "node:assert/strict";
import { test } from "node:test";
import { directoryKey, groupDelegatedSessions, groupSessions, visibleDirectorySessions } from "../web/src/sessionGrouping.ts";
import type { SessionMeta } from "../src/model/index.ts";
import type { GroupingOptions } from "../web/src/sessionGrouping.ts";

const now = Date.parse("2026-11-28T12:00:00Z");
const session = (nativeId: string, options: Partial<SessionMeta> = {}): SessionMeta => ({
  sessionId: `desktop:codex:${nativeId}`, machine: "desktop", kind: "codex", nativeId,
  cwd: "/work/project", startedAt: "2026-11-28T10:00:00Z", updatedAt: new Date(now).toISOString(),
  status: "idle", capabilities: { liveDelta: false, status: true, control: false }, ...options,
});

test("exact links nest across directories and children sort by start time independently of prompts", () => {
  const parent = session("parent");
  const a = session("a", { cwd: "/different/project", parentSessionId: parent.sessionId, startedAt: "2026-11-28T11:00:00Z" });
  const b = session("b", { parentSessionId: parent.sessionId, lastPromptAt: "2026-11-28T12:00:00Z" });
  const groups = groupSessions([b, parent, a], "desktop", undefined, { now });
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]!.sessions.map(item => item.nativeId), ["parent"]);
  assert.deepEqual(groups[0]!.children?.get(parent.sessionId)?.map(item => item.nativeId), ["a", "b"]);
});

test("child prompts and activity never move their parent row or directory", () => {
  const parent = session("parent", { lastPromptAt: "2026-11-28T09:00:00Z" });
  const recent = session("recent", { lastPromptAt: "2026-11-28T11:00:00Z" });
  const other = session("other", { cwd: "/work/other", lastPromptAt: "2026-11-28T10:00:00Z" });
  const child = session("child", { cwd: "/child", parentSessionId: parent.sessionId, status: "running", lastPromptAt: "2026-11-28T13:00:00Z" });
  const base = groupSessions([parent, recent, other], "desktop", undefined, { now });
  const withChild = groupSessions([parent, recent, other, child], "desktop", undefined, { now });
  assert.deepEqual(withChild.map(group => [group.key, group.latest, group.sessions.map(item => item.sessionId)]), base.map(group => [group.key, group.latest, group.sessions.map(item => item.sessionId)]));
});

test("a hidden delegated child cannot affect its visible parent's directory order", () => {
  const parent = session("parent", { lastPromptAt: "2026-11-28T09:00:00Z" });
  const other = session("other", { cwd: "/work/other", lastPromptAt: "2026-11-28T10:00:00Z" });
  const child = session("child", { cwd: "/work/project/private", parentSessionId: parent.sessionId, lastPromptAt: "2026-11-28T12:00:00Z" });
  const groups = groupSessions([parent, other, child], "desktop", undefined, { now, directoryFilters: { hide: ["**/private"] } });
  assert.deepEqual(groups.map(group => group.cwd), ["/work/other", "/work/project"]);
  assert.deepEqual(groups.flatMap(group => group.sessions.map(item => item.nativeId)), ["other", "parent"]);
});

test("delegated children stay outside the compact directory limit and show-more counts", () => {
  const roots = Array.from({ length: 8 }, (_, index) => session(`root-${index}`));
  const children = Array.from({ length: 8 }, (_, index) => session(`child-${index}`, { parentSessionId: roots[0]!.sessionId }));
  const group = groupSessions([...roots, ...children], "desktop", undefined, { now })[0]!;
  const view = visibleDirectorySessions(group.sessions);
  assert.equal(view.sessions.length, 3);
  assert.equal(view.hidden, 5);
  assert.equal(group.children?.get(roots[0]!.sessionId)?.length, 8);
});

test("search results render matching children as ordinary flat rows", () => {
  const parent = session("parent", { status: "running" });
  const child = session("child", { parentSessionId: parent.sessionId, status: "waiting_approval" });
  for (const options of [{ query: "codex" }, { query: "child" }]) {
    const groups = groupSessions([parent, child], "desktop", undefined, { ...options, now });
    assert.ok(groups[0]!.sessions.some(item => item.nativeId === "child"));
    assert.equal(groups[0]!.children, undefined);
  }
});

test("in-progress retains idle ancestors and only active delegated children", () => {
  const parent = session("parent", { updatedAt: "2020-01-01T00:00:00Z" });
  const child = session("child", { parentSessionId: parent.sessionId, status: "waiting_approval" });
  const quiet = session("quiet", { parentSessionId: parent.sessionId });
  const root = session("running-root", { status: "running" });
  const groups = groupSessions([parent, child, quiet, root], "desktop", undefined, { now, filter: "in_progress" });
  assert.deepEqual(groups.flatMap(group => group.sessions.map(item => item.nativeId)).sort(), ["parent", "running-root"]);
  assert.deepEqual(groups[0]!.children?.get(parent.sessionId)?.map(item => item.nativeId), ["child"]);
  const grandchild = session("grandchild", { parentSessionId: quiet.sessionId, status: "running" });
  const nested = groupSessions([parent, quiet, grandchild], "desktop", undefined, { now, filter: "in_progress" });
  assert.deepEqual(nested[0]!.sessions.map(item => item.nativeId), ["parent"]);
  assert.deepEqual(nested[0]!.children?.get(quiet.sessionId)?.map(item => item.nativeId), ["grandchild"]);
});

test("error filtering keeps empty failed children reachable under their parent and through search", () => {
  const parent = session("parent", { status: "running" });
  const children = ["runtime", "world", "checks"].map(id => session(id, {
    parentSessionId: parent.sessionId, subagentOf: parent.sessionId, empty: true, status: "error",
    lastError: { message: "stream disconnected before completion", at: new Date(now).toISOString() },
  }));
  const catalog = [parent, ...children];
  const options: GroupingOptions = { now, filter: "in_progress", statuses: ["error"] };
  const groups = groupSessions(catalog, "desktop", undefined, options);
  assert.deepEqual(groups[0]!.sessions.map(item => item.nativeId), ["parent"]);
  assert.deepEqual(groups[0]!.children?.get(parent.sessionId)?.map(item => item.nativeId), ["checks", "runtime", "world"]);

  const searched = groupSessions(catalog, "desktop", undefined, { ...options, query: "world" });
  assert.deepEqual(searched[0]!.sessions.map(item => item.nativeId), ["world"]);
  assert.equal(searched[0]!.children, undefined);
});

test("in-progress leaves children flat when parents are absent, hidden, empty or on another machine", () => {
  const parent = session("parent", { cwd: "/private" });
  const child = session("child", { parentSessionId: parent.sessionId, status: "running" });
  for (const catalog of [[child], [{ ...parent, empty: true }, child], [{ ...parent, machine: "other" }, child], [parent, child]]) {
    const groups = groupSessions(catalog, "desktop", undefined, { now, filter: "in_progress", hidden: [directoryKey("desktop", parent.cwd)] });
    assert.deepEqual(groups.flatMap(group => group.sessions.map(item => item.nativeId)), ["child"]);
    assert.equal(groups[0]!.children?.size ?? 0, 0);
  }
});

test("absent, filtered, hidden and other-machine parents leave the child flat", () => {
  const parent = session("parent", { cwd: "/private", updatedAt: "2020-01-01T00:00:00Z" });
  const child = session("child", { parentSessionId: parent.sessionId });
  const cases: [SessionMeta[], GroupingOptions][] = [
    [[child], {}],
    [[parent, child], { filter: "active" as const }],
    [[{ ...parent, updatedAt: child.updatedAt }, child], { hidden: [directoryKey("desktop", parent.cwd)] }],
    [[{ ...parent, machine: "other" }, child], {}],
  ];
  for (const [catalog, options] of cases) {
    const groups = groupSessions([...catalog], "desktop", undefined, { ...options, now });
    assert.equal(groups.flatMap(group => group.sessions).find(item => item.nativeId === "child")?.parentSessionId, parent.sessionId);
    assert.ok(groups.every(group => !group.children));
  }
});

test("unlinked sessions retain existing grouping and a cyclic peer link cannot hide rows", () => {
  const a = session("a");
  const b = session("b");
  assert.deepEqual(groupDelegatedSessions([a, b]).roots, [a, b]);
  const cyclic = groupDelegatedSessions([{ ...a, parentSessionId: b.sessionId }, { ...b, parentSessionId: a.sessionId }]);
  assert.equal(cyclic.roots.length, 2);
  assert.equal(cyclic.children.size, 0);
});

test("a delegated active session keeps its parent reachable beyond the compact directory limit", () => {
  const roots = Array.from({ length: 8 }, (_, index) => session(`root-${index}`));
  const child = session("child", { parentSessionId: roots[7]!.sessionId, status: "running" });
  const group = groupSessions([...roots, child], "desktop", undefined, { now })[0]!;
  const view = visibleDirectorySessions(group.sessions, undefined, false, group.children);
  assert.ok(view.sessions.some(item => item.sessionId === roots[7]!.sessionId));
  assert.equal(view.hidden, 4);
});
