import assert from "node:assert/strict";
import test from "node:test";
import { isCompletionExpired, isCompletionSeen, isSuccessfulCompletion } from "../src/completionAcknowledgment.ts";

const at = seconds => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
const session = (marker, prompt) => ({ sessionId: "s", lastTurnMarker: "completed", lastTurnMarkerAt: at(marker), lastPromptAt: at(prompt) });

test("a viewed completion stays viewed when a hub restart re-stamps it", () => {
  const seen = at(100);
  assert.equal(isCompletionSeen(session(100, 10), seen), true);
  assert.equal(isCompletionSeen(session(97, 10), seen), true);
  assert.equal(isCompletionSeen(session(104, 10), seen), true);
});

test("a later turn is unseen again", () => {
  const seen = at(100);
  assert.equal(isCompletionSeen(session(130, 110), seen), false);
  assert.equal(isCompletionSeen(session(500, 10), seen), false);
  assert.equal(isCompletionSeen(session(100, 10), undefined), false);
});

test("an unopened completion expires after a day", () => {
  const finished = Date.parse(at(100));
  assert.equal(isCompletionExpired(session(100, 10), finished + 86_399_000), false);
  assert.equal(isCompletionExpired(session(100, 10), finished + 86_400_000), true);
});

test("a completed marker waits for the actual top-level turn, background work, and admitted jobs", () => {
  const completed = {
    ...session(100, 10), sessionId: "s", status: "idle", lastTurnStartedAt: at(20), tasks: [],
  };
  assert.equal(isSuccessfulCompletion(completed), true);
  assert.equal(isSuccessfulCompletion({ ...completed, tasks: [{ status: "running" }] }), false);
  assert.equal(isSuccessfulCompletion({ ...completed, tasks: [{ status: "failed", endedAt: at(101) }] }), false);
  assert.equal(isSuccessfulCompletion({ ...completed, status: "running" }), false);
  assert.equal(isSuccessfulCompletion({ ...completed, stale: true }), false);
  assert.equal(isSuccessfulCompletion({ ...completed, lastTurnStartedAt: at(101) }), false);
  assert.equal(isSuccessfulCompletion(completed, [{ sessionId: "s", state: "queued" }]), false);
  assert.equal(isSuccessfulCompletion(completed, [{ sessionId: "s", state: "running" }]), false);
  assert.equal(isSuccessfulCompletion(completed, [{ sessionId: "other", state: "running" }]), true);
  assert.equal(isSuccessfulCompletion({ ...completed, status: "waiting_approval", pendingAsyncQuestion: { turnActive: false } }), true);
  assert.equal(isSuccessfulCompletion({ ...completed, status: "waiting_approval", pendingAsyncQuestion: { turnActive: true } }), false);
});

test("a parent completion waits for active delegated descendants", () => {
  const completed = {
    ...session(100, 10), sessionId: "s", status: "idle", lastTurnStartedAt: at(20), tasks: [],
  };
  assert.equal(isSuccessfulCompletion(completed, []), true, "the two-argument form remains unchanged");
  assert.equal(isSuccessfulCompletion(completed, [], [{ status: "running" }]), false);
  assert.equal(isSuccessfulCompletion(completed, [], [{ status: "waiting_approval" }]), false);
  assert.equal(isSuccessfulCompletion(completed, [], [{ status: "running", stale: true }]), true);
  assert.equal(isSuccessfulCompletion(completed, [], [{ status: "waiting_approval", stale: true }]), true);
  assert.equal(isSuccessfulCompletion(completed, [], [{ status: "idle" }]), true);
});
