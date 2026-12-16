import assert from "node:assert/strict";
import test from "node:test";
import {
  activeDescendants,
  CLAUDE_QUIET_SECONDS,
  delegatedActivity,
  delegationChildren,
  isDelegating,
  QUIET_LATE_SECONDS,
  QUIET_SHOW_SECONDS,
  quietSeconds,
} from "../src/delegatedActivity.ts";

const meta = (sessionId, overrides = {}) => ({
  sessionId,
  machine: "local",
  kind: "codex",
  nativeId: sessionId,
  status: "idle",
  capabilities: { liveDelta: true, status: true, control: false },
  ...overrides,
});

test("delegationChildren links only children whose parent is present", () => {
  const parent = meta("parent");
  const child = meta("child", { parentSessionId: parent.sessionId });
  const orphan = meta("orphan", { parentSessionId: "missing" });
  const remote = meta("remote", { parentSessionId: parent.sessionId, machine: "other" });
  const children = delegationChildren([child, orphan, remote, parent]);

  assert.deepEqual(children.get(parent.sessionId), [child]);
  assert.equal(children.has("missing"), false);
});

test("activeDescendants recursively finds active work at depth three", () => {
  const root = meta("root");
  const child = meta("child", { parentSessionId: root.sessionId, status: "running" });
  const grandchild = meta("grandchild", { parentSessionId: child.sessionId, status: "idle" });
  const greatGrandchild = meta("great-grandchild", {
    parentSessionId: grandchild.sessionId,
    status: "waiting_approval",
  });
  const children = delegationChildren([root, child, grandchild, greatGrandchild]);

  assert.deepEqual(activeDescendants(root, children), [child, greatGrandchild]);
  assert.deepEqual(delegatedActivity(root, children), {
    status: "waiting_approval",
    descendants: [child, greatGrandchild],
  });
});

test("stale descendants are excluded but their non-stale descendants are still visited", () => {
  const root = meta("root");
  const stale = meta("stale", { parentSessionId: root.sessionId, status: "running", stale: true });
  const active = meta("active", { parentSessionId: stale.sessionId, status: "running" });
  const children = delegationChildren([root, stale, active]);

  assert.deepEqual(delegatedActivity(root, children), { status: "running", descendants: [active] });
});

test("activeDescendants guards against cycles and never returns the root", () => {
  const root = meta("root", { status: "running", parentSessionId: "child" });
  const child = meta("child", { status: "running", parentSessionId: root.sessionId });
  assert.equal(delegationChildren([root, child]).size, 0);
  const cyclic = new Map([[root.sessionId, [child]], [child.sessionId, [root]]]);
  assert.deepEqual(activeDescendants(root, cyclic), [child]);
});

test("delegatedActivity is undefined without active descendants", () => {
  const root = meta("root");
  const child = meta("child", { parentSessionId: root.sessionId, status: "idle" });
  assert.equal(delegatedActivity(root, delegationChildren([root, child])), undefined);
});

test("isDelegating requires a complete own turn and active descendants", () => {
  const child = meta("child", { parentSessionId: "parent", status: "running" });
  const children = delegationChildren([meta("parent"), child]);
  const completed = meta("parent", { status: "idle", lastTurnMarker: "completed" });

  assert.equal(isDelegating(completed, children), true);
  assert.equal(isDelegating({ ...completed, status: "running" }, children), false);
  assert.equal(isDelegating({ ...completed, lastTurnMarker: "error" }, children), false);
  assert.equal(isDelegating({ ...completed, stale: true }, children), false);
  assert.equal(isDelegating(completed, delegationChildren([completed])), false);
  assert.equal(isDelegating({ ...completed, status: "waiting_approval" }, children), false);
  assert.equal(isDelegating({
    ...completed,
    status: "waiting_approval",
    pendingAsyncQuestion: { turnActive: false },
  }, children), true);
});

test("quiet-second thresholds are 60, 240 and 600 seconds", () => {
  assert.equal(QUIET_SHOW_SECONDS, 60);
  assert.equal(QUIET_LATE_SECONDS, 240);
  assert.equal(CLAUDE_QUIET_SECONDS, 600);
});

test("quietSeconds only reports elapsed time for valid running non-stale sessions", () => {
  const now = Date.parse("2026-01-01T00:10:00.000Z");
  const running = { status: "running", updatedAt: "2026-01-01T00:09:00.500Z" };

  assert.equal(quietSeconds(running, now), 59);
  assert.equal(quietSeconds({ ...running, status: "idle" }, now), undefined);
  assert.equal(quietSeconds({ ...running, stale: true }, now), undefined);
  assert.equal(quietSeconds({ ...running, updatedAt: "invalid" }, now), undefined);
  assert.equal(quietSeconds({ ...running, updatedAt: "2026-01-01T00:11:00.000Z" }, now), 0);
});
