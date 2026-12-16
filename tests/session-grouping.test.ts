import assert from "node:assert/strict";
import { test } from "node:test";
import { bucketKey, directoryKey, directoryLabel, groupSessions, isGroupCollapsed, isTemporaryOrToolDirectory, matchesGlob, normalizeGroupPreferences, normalizePath, retainFinished, sortSessions, visibleDirectorySessions } from "../web/src/sessionGrouping.ts";
import type { DirectoryGroup } from "../web/src/sessionGrouping.ts";
import type { SessionMeta } from "../src/model/index.ts";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const session = (id: string, cwd?: string, status: SessionMeta["status"] = "idle", updatedAt = new Date(NOW).toISOString()): SessionMeta => ({
  sessionId: `desktop:codex:${id}`, machine: "desktop", kind: "codex", nativeId: id,
  cwd, status, updatedAt, capabilities: { liveDelta: false, status: true, control: false },
});
const flatten = (groups: DirectoryGroup[]) => groups.flatMap(group => group.directories ?? [group]);

test("a rewound session is listed once, through its fork, unless open or the fork is still empty", () => {
  const origin = session("origin", "D:/one");
  const fork = { ...session("fork", "D:/one"), rewoundFrom: origin.sessionId };
  const ids = (sessions: SessionMeta[], options = {}) => flatten(groupSessions(sessions, "desktop", undefined, { now: NOW, ...options })).flatMap(group => group.sessions.map(item => item.nativeId));
  assert.deepEqual(ids([origin, fork]), ["fork"]);
  assert.deepEqual(ids([origin, fork], { selected: origin.sessionId }).sort(), ["fork", "origin"]);
  assert.deepEqual(ids([origin, { ...fork, empty: true }]), ["origin"]);
});

test("directory grouping sorts sessions, scopes keys by machine and freezes directory and row order on hover", () => {
  const a = session("a", "D:/one");
  const b = session("b", "D:/one", "running");
  const c = session("c", "D:/two");
  const initial = groupSessions([a, c, b], "desktop", undefined, { now: NOW });
  assert.deepEqual(initial.map(group => group.cwd), ["D:/one", "D:/two"]);
  assert.deepEqual(initial[0]!.sessions.map(item => item.nativeId), ["a", "b"]);
  const frozen = initial.flatMap(group => [group.key, ...group.sessions.map(item => item.sessionId)]);
  const changed = [{ ...a, status: "waiting_approval" as const }, b, { ...c, status: "running" as const, updatedAt: new Date(NOW + 1).toISOString() }];
  assert.deepEqual(groupSessions(changed, "desktop", frozen).flatMap(group => group.sessions.map(item => item.nativeId)), ["a", "b", "c"]);
  assert.deepEqual(groupSessions(changed, "desktop").flatMap(group => group.sessions.map(item => item.nativeId)), ["c", "a", "b"]);
  assert.notEqual(directoryKey("desktop", a.cwd), directoryKey("remote-node", a.cwd));
  assert.notEqual(directoryKey("desktop"), directoryKey("desktop", "__no_directory__"));
  assert.deepEqual(groupSessions([a, { ...a, machine: "remote-node" }], "remote-node")[0]?.sessions.map(item => item.machine), ["remote-node"]);
});

test("the running view holds a finished session until it has been opened and left", () => {
  const parent = session("parent", "D:/one", "running");
  const child = { ...session("child", "D:/one", "running"), parentSessionId: parent.sessionId };
  const tracked = new Map<string, boolean>();
  const done = [{ ...parent, status: "idle" as const }, { ...child, status: "idle" as const }];
  const shown = (retain: Set<string>, statuses?: SessionMeta["status"][]) => flatten(groupSessions(done, "desktop", undefined, { now: NOW, filter: "in_progress", statuses, retain }))
    .flatMap(group => group.sessions.map(item => item.nativeId));
  assert.equal(retainFinished(tracked, [parent, child]).size, 0);
  // Unopened: the top-level session waits, the finished subsession leaves.
  assert.deepEqual(shown(retainFinished(tracked, done)), ["parent"]);
  assert.deepEqual(shown(retainFinished(tracked, done), ["error"]), []);
  assert.deepEqual(shown(retainFinished(tracked, done, parent.sessionId)), ["parent"]);
  assert.deepEqual(shown(retainFinished(tracked, done, parent.sessionId)), ["parent"]);
  assert.deepEqual(shown(retainFinished(tracked, done)), []);
});

test("directory groups sort by prompt time and keep no directory last", () => {
  const groups = groupSessions([
    session("recent", "D:/recent/project"),
    session("active", "D:/active/project", "running", new Date(NOW + 2).toISOString()),
    session("approval", "D:/approval/project", "waiting_approval"),
    session("none"),
  ], "desktop", undefined, { now: NOW });
  assert.deepEqual(groups.map(group => group.cwd), ["D:/active/project", "D:/approval/project", "D:/recent/project", undefined]);
});

test("normalization merges Windows case/separator/trailing variants while preserving POSIX case", () => {
  assert.equal(normalizePath("D:\\Java_projects\\empty\\"), "d:/java_projects/empty");
  assert.equal(directoryKey("desktop", "D:/java_projects/empty/"), directoryKey("desktop", "d:\\JAVA_projects\\empty"));
  assert.equal(normalizePath("D:/"), normalizePath("d:\\"));
  assert.equal(normalizePath("/"), "/");
  assert.notEqual(normalizePath("/work/Repo"), normalizePath("/work/repo"));
  const groups = groupSessions([session("a", "D:/Java_projects/empty"), session("b", "D:\\java_projects\\empty\\")], "desktop");
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.sessions.length, 2);
});

test("nearest session-bearing ancestor owns nested rows with a relative sub-path", () => {
  const groups = groupSessions([
    session("root", "D:\\other_projects\\agent-config"),
    session("scripts", "D:\\other_projects\\agent-config\\skills\\aistudio\\scripts"),
    session("other", "D:\\other_projects\\agent-config-2"),
  ], "desktop", undefined, { now: NOW });
  assert.equal(groups.length, 2);
  const root = groups.find(group => group.cwd?.endsWith("agent-config"))!;
  assert.equal(root.relativePaths["desktop:codex:scripts"], "skills\\aistudio\\scripts");
  const nearest = groupSessions([session("a", "/work/project"), session("b", "/work/project/sub"), session("c", "/work/project/sub/deep")], "desktop", undefined, { now: NOW });
  assert.equal(nearest.find(group => group.cwd === "/work/project/sub")!.relativePaths["desktop:codex:c"], "deep");
  const peer = groupSessions([session("a", "/work"), { ...session("b", "/work/sub"), machine: "remote-node" }], "remote-node", undefined, { now: NOW });
  assert.equal(peer[0]!.cwd, "/work/sub");
});

test("drive and POSIX roots own descendants with correct relative paths", () => {
  for (const [root, child, relative] of [["D:\\", "D:\\code\\project", "code\\project"], ["/", "/work/project", "work/project"]]) {
    const group = groupSessions([session("root", root), session("child", child)], "desktop", undefined, { now: NOW })[0]!;
    assert.equal(group.relativePaths["desktop:codex:child"], relative);
  }
});

test("folder labels use the last segment, home tilde and drive roots", () => {
  assert.deepEqual(directoryLabel("D:\\other_projects\\agenthub", []), { name: "agenthub", parent: "" });
  assert.deepEqual(directoryLabel("D:\\", []), { name: "D:\\", parent: "" });
  assert.equal(directoryLabel("/", []).name, "/");
  for (const home of ["C:\\Users\\13956\\", "/home/alice", "/Users/alice"]) assert.equal(directoryLabel(home, []).name, "~");
  assert.equal(directoryLabel(undefined, []).name, "");
});

test("duplicate folder labels add only enough parent segments and retain display case", () => {
  const paths = ["D:\\godot_projects\\minidayz", "D:\\python_projects\\video-studio\\projects\\minidayz"];
  assert.deepEqual(directoryLabel(paths[1], paths), { name: "minidayz", parent: "projects\\" });
  assert.deepEqual(directoryLabel(paths[0], paths), { name: "minidayz", parent: "godot_projects\\" });
  const deep = ["D:/One/src/Project", "D:/Two/src/Project"];
  assert.deepEqual(directoryLabel(deep[0], deep), { name: "Project", parent: "One\\src\\" });
  assert.equal(directoryLabel("D:/One/src/Project", ["d:\\one\\src\\project"]).parent, "");
  assert.equal(directoryLabel("/work/Project", ["/work/Project", "/work/project"]).parent, "");
});

test("temporary/tool patterns cover Windows and POSIX paths without similar-name false positives", () => {
  for (const path of [
    "C:\\Users\\13956\\AppData\\Local\\Temp\\agenthub-codex-real-WsSIPE",
    "C:/Users/alice/AppData/Local/Temp/", "C:/Users/alice/AppData/Local/JetBrains/Rider/air/codex-app-server",
    "/tmp", "/tmp/check", "/private/tmp/check", "/tmp-work/check", "/work/scratchpad/codex",
    "D:\\Work\\ScratchPad\\codex", "C:/Users/011eh", "/home/alice", "/Users/alice",
  ]) assert.equal(isTemporaryOrToolDirectory(path), true, path);
  for (const path of ["D:/projects/temp/project", "/work/scratchpads/project", "/home/alice/project", "/users/alice", "/work/Temp/project", "C:/Users/alice/AppData/Local/Temporary/project"]) assert.equal(isTemporaryOrToolDirectory(path), false, path);
});

test("config globs accept either separator, **, * and ? with platform case rules", () => {
  assert.equal(matchesGlob("D:\\Work\\tool\\nested", "d:/work/**"), true);
  assert.equal(matchesGlob("D:/Work/tool", "D:\\Work\\t??l"), true);
  assert.equal(matchesGlob("/work/tool", "/work/*"), true);
  assert.equal(matchesGlob("/work/tool/nested", "/work/*"), false);
  assert.equal(matchesGlob("/Work/tool", "/work/**"), false);
  assert.equal(matchesGlob("D:/Work/tool", "**/tool"), true);
  assert.equal(matchesGlob("/work/[tool]", "/work/[tool]"), true);
});

test("seven-day rule uses latest directory activity and keeps temp/tool groups last", t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const old = new Date(NOW - 7 * 86400_000 - 1).toISOString();
  const boundary = new Date(NOW - 7 * 86400_000).toISOString();
  const groups = groupSessions([session("old", "/work/old", "idle", old), session("current", "/work/current", "idle", boundary), session("temp", "/tmp/tool", "idle", old)], "desktop");
  assert.deepEqual(groups.map(group => group.bucket), ["normal", "older", "temporary"]);
  assert.equal(groups[1]!.directories![0]!.cwd, "/work/old");
  assert.equal(groups[2]!.directories![0]!.cwd, "/tmp/tool");
  assert.equal(bucketKey("desktop", "older"), groups[1]!.key);
});

test("directory zones use updated activity, retain their frozen order and keep pinned directories out of buckets", () => {
  const at = (hours: number) => new Date(NOW - hours * 3600_000).toISOString();
  const sessions = [
    session("running", "/work/running", "running", at(240)),
    { ...session("recent", "/work/recent", "idle", at(3)), lastPromptAt: at(72) },
    session("other", "/work/other", "idle", at(48)),
    session("old", "/work/old", "idle", at(120)),
    session("pin-old", "/work/pin-old", "idle", at(240)),
    session("pin-temp", "/tmp/pin-temp", "idle", at(240)),
    session("temp", "/tmp/tool", "idle", at(0)),
  ];
  const key = (path: string) => directoryKey("desktop", path);
  const options = { now: NOW, recentWindowHours: 4, olderAfterDays: 4, pinned: [key("/work/pin-old"), key("/tmp/pin-temp")] };
  const groups = groupSessions(sessions, "desktop", [key("/work/other"), key("/tmp/pin-temp"), key("/work/running")], options);
  assert.deepEqual(groups.map(group => [group.bucket, group.zone, group.cwd, group.defaultCollapsed]), [
    ["normal", "pinned", "/tmp/pin-temp", false], ["normal", "pinned", "/work/pin-old", false],
    ["normal", "active", "/work/running", false], ["normal", "active", "/work/recent", false],
    ["normal", "other", "/work/other", true], ["older", undefined, undefined, undefined], ["temporary", undefined, undefined, undefined],
  ]);
  assert.equal(groups[3]!.lastActivity, Date.parse(at(3)));
  assert.equal(groups[5]!.directories![0]!.cwd, "/work/old");
  assert.equal(groups[6]!.directories![0]!.cwd, "/tmp/tool");
  const updated = groupSessions(sessions, "desktop", undefined, { ...options, recentWindowHours: 2, olderAfterDays: 6, collapseInactiveDirectories: false });
  assert.equal(updated.find(group => group.cwd === "/work/recent")?.zone, "other");
  assert.equal(updated.find(group => group.cwd === "/work/other")?.defaultCollapsed, false);
  assert.equal(updated.find(group => group.cwd === "/work/old")?.bucket, "normal");
});

test("custom collapse/hide and manual hiding apply per machine with active session safety", () => {
  const items = [session("collapse", "/work/tool"), session("hide", "/work/private"), session("manual", "/work/manual")];
  const options = { directoryFilters: { collapse: ["**/tool"], hide: ["**/private"] }, hidden: [directoryKey("desktop", "/work/manual")], now: NOW };
  assert.deepEqual(flatten(groupSessions(items, "desktop", undefined, options)).map(group => group.cwd), ["/work/tool"]);
  assert.equal(groupSessions(items, "desktop", undefined, options)[0]!.bucket, "temporary");
  const shown = flatten(groupSessions(items, "desktop", undefined, { ...options, showHidden: true }));
  assert.equal(shown.filter(group => group.hidden).length, 1);
  for (const status of ["running", "waiting_approval"] as const) {
    const active = groupSessions(items.map(item => ({ ...item, status })), "desktop", undefined, options);
    assert.equal(active.length, 3);
    assert.ok(active.every(group => !group.hidden && group.bucket === "normal"));
  }
  const temp = session("temp", "/tmp/noise", "running", "2020-01-01T00:00:00Z");
  assert.equal(groupSessions([temp], "desktop", undefined, { now: NOW, hidden: [directoryKey("desktop", temp.cwd)] })[0]!.bucket, "normal");
});

test("a running nested session protects its entire directory group", () => {
  const items = [session("parent", "/home/alice"), session("child", "/home/alice/scratchpad/tool", "waiting_approval")];
  const group = groupSessions(items, "desktop", undefined, { hidden: [directoryKey("desktop", "/home/alice")], directoryFilters: { hide: ["**"] } })[0]!;
  assert.equal(group.active, true);
  assert.equal(group.hidden, false);
  assert.equal(group.bucket, "normal");
});

test("search combines with the filter and overrides hiding and every persisted collapse level", () => {
  const item = session("needle", "/tmp/project", "idle", "2020-01-01T00:00:00Z");
  const options = { filter: "active" as const, hidden: [directoryKey("desktop", item.cwd)], directoryFilters: { hide: ["**"] }, now: NOW };
  assert.equal(groupSessions([item], "desktop", undefined, options).length, 0);
  assert.equal(groupSessions([item], "desktop", undefined, { ...options, query: "needle" }).length, 0);
  const groups = groupSessions([item], "desktop", undefined, { ...options, filter: "all", query: "needle" });
  assert.equal(flatten(groups)[0]!.sessions[0]!.nativeId, "needle");
  const persisted = { desktop: true, [directoryKey("desktop", item.cwd)]: true, [groups[0]!.key]: true };
  for (const key of Object.keys(persisted)) assert.equal(isGroupCollapsed(persisted, key, true, true), false);
  assert.equal(isGroupCollapsed(persisted, groups[0]!.key, false), true);
  assert.equal(isGroupCollapsed({}, bucketKey("desktop", "temporary"), false, true), true);
});

test("in-progress excludes recent unknown, stale, idle and errors and combines with search", () => {
  const items = [session("running", "/tmp/one", "running"), session("approval", "/tmp/two", "waiting_approval"), session("unknown", "/unknown", "unknown"), { ...session("stale", "/stale", "unknown"), stale: true }, session("idle", "/idle"), session("error", "/error", "error")];
  const options = { now: NOW, filter: "in_progress" as const, hidden: items.map(item => directoryKey("desktop", item.cwd)), directoryFilters: { hide: ["**"] } };
  const groups = groupSessions(items, "desktop", undefined, options);
  assert.deepEqual(groups.flatMap(group => group.sessions.map(item => item.nativeId)).sort(), ["approval", "running"]);
  assert.ok(groups.every(group => group.bucket === "normal"));
  assert.deepEqual(groupSessions(items, "desktop", undefined, { ...options, query: "running" }).flatMap(group => group.sessions.map(item => item.nativeId)), ["running"]);
});

test("an explicit error filter includes empty sessions with an error status", () => {
  const emptyError = { ...session("errored-child", "D:/work", "error"), empty: true, parentSessionId: "desktop:codex:missing-parent" };
  const hiddenEmpty = { ...session("empty-idle", "D:/other"), empty: true };
  const catalog = [emptyError, hiddenEmpty];
  const filter = { now: NOW, filter: "in_progress" as const, statuses: ["error"] as SessionMeta["status"][] };

  const filtered = groupSessions(catalog, "desktop", undefined, filter);
  assert.deepEqual(flatten(filtered).flatMap(group => group.sessions.map(item => item.nativeId)), ["errored-child"]);

  const active = groupSessions(catalog, "desktop", undefined, { now: NOW, filter: "in_progress" });
  assert.deepEqual(active.flatMap(group => group.sessions.map(item => item.nativeId)), []);
});

test("agent updates and status never reorder prompt-based rows or directories, new prompts do", () => {
  const a = { ...session("a", "/one"), startedAt: "2026-11-28T10:00:00Z", lastPromptAt: "2026-11-28T11:00:00Z" };
  const b = { ...session("b", "/two"), startedAt: "2026-11-28T09:00:00Z", lastPromptAt: "2026-11-28T10:00:00Z" };
  const updated = { ...b, updatedAt: "2026-11-28T13:00:00Z", status: "waiting_approval" as const };
  assert.deepEqual([updated, a].sort(sortSessions).map(item => item.nativeId), ["a", "b"]);
  assert.deepEqual(groupSessions([updated, a], "desktop", undefined, { now: NOW }).map(group => group.cwd), ["/one", "/two"]);
  const prompted = { ...updated, lastPromptAt: "2026-11-28T14:00:00Z" };
  assert.deepEqual([a, prompted].sort(sortSessions).map(item => item.nativeId), ["b", "a"]);
  assert.deepEqual(groupSessions([a, prompted], "desktop", undefined, { now: NOW }).map(group => group.cwd), ["/two", "/one"]);
  const legacy = [{ ...a, lastPromptAt: undefined }, { ...updated, lastPromptAt: undefined }];
  assert.deepEqual(legacy.sort(sortSessions).map(item => item.nativeId), ["a", "b"]);
});

test("directory limits count only hidden rows and retain active and selected sessions", () => {
  const items = Array.from({ length: 10 }, (_, i) => session(String(i), "/one", i === 8 ? "running" : i === 9 ? "waiting_approval" : "idle"));
  const limited = visibleDirectorySessions(items, items[7]!.sessionId);
  assert.deepEqual(limited.sessions.map(item => item.nativeId), ["0", "1", "2", "7", "8", "9"]);
  assert.equal(limited.hidden, 4);
  assert.deepEqual(visibleDirectorySessions(items, items[7]!.sessionId, false, undefined, 1).sessions.map(item => item.nativeId), ["0", "7", "8", "9"]);
  assert.equal(visibleDirectorySessions(items, undefined, true).sessions.length, 10);
});

test("search uses full nested paths regardless of separators and keeps ancestor mapping stable", () => {
  const items = [session("root", "D:\\work\\project"), session("child", "D:\\work\\project\\skills\\scripts")];
  const group = flatten(groupSessions(items, "desktop", undefined, { query: "d:/work/project/skills" }))[0]!;
  assert.equal(group.cwd, "D:\\work\\project");
  assert.equal(group.sessions.length, 1);
  assert.equal(group.relativePaths[group.sessions[0]!.sessionId], "skills\\scripts");
});

test("first-round collapse preferences survive normalized directory keys", () => {
  const key = `directory:${JSON.stringify(["desktop", "D:\\Work\\Project\\"])}`;
  const preferences = normalizeGroupPreferences({ desktop: true, [key]: true, [bucketKey("desktop", "temporary")]: false });
  assert.equal(preferences[directoryKey("desktop", "d:/work/project")], true);
  assert.equal(preferences.desktop, true);
  assert.equal(preferences[bucketKey("desktop", "temporary")], false);
});

test("a matched nested tool/hide path does not hide or collapse unrelated ancestor sessions", () => {
  const items = [session("root", "/work/project"), session("child", "/work/project/scratchpad/tool")];
  const options = { now: NOW, directoryFilters: { collapse: ["**/scratchpad/**"], hide: ["**/scratchpad/**"] } };
  const groups = groupSessions(items, "desktop", undefined, options);
  assert.equal(groups[0]!.bucket, "normal");
  assert.deepEqual(groups[0]!.sessions.map(item => item.nativeId), ["root"]);
});
