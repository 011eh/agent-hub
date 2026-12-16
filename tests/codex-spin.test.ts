import assert from "node:assert/strict";
import test from "node:test";
import { NO_PROGRESS_RUN_LIMIT, updateSummary, type Summary } from "../src/sources/codex/rollout.ts";

function fresh(): Summary {
  return { nativeId: "t", updatedAt: new Date(0).toISOString(), empty: true, size: 0, completeEnd: 0, activityMs: 0 };
}

const stamp = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

test("empty reasoning records count as no progress and a visible record resets the run", () => {
  const summary = fresh();
  updateSummary(summary, { timestamp: stamp(1), type: "event_msg", payload: { type: "task_started", turn_id: "a" } });
  const progressAt = summary.progressMs;
  assert.ok(progressAt);
  for (let i = 0; i < NO_PROGRESS_RUN_LIMIT; i++) {
    updateSummary(summary, { timestamp: stamp(2 + i), type: "response_item", payload: { type: "reasoning", summary: [], content: null } });
  }
  assert.equal(summary.noProgressRun, NO_PROGRESS_RUN_LIMIT);
  assert.equal(summary.progressMs, progressAt);
  assert.ok(summary.activityMs > progressAt!);
  updateSummary(summary, { timestamp: stamp(999), type: "response_item", payload: { type: "function_call", name: "shell", arguments: "{}", call_id: "c" } });
  assert.equal(summary.noProgressRun, 0);
  assert.equal(summary.progressMs, Date.parse(stamp(999)));
});
