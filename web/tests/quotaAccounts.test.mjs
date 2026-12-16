import { test } from "node:test";
import assert from "node:assert/strict";
import { sharedLimits } from "../src/quotaAccounts.ts";

const report = (machine, kind, updatedAt, resetsAt, usedPercent) =>
  ({ machine, kind, updatedAt, secondary: { usedPercent, windowMinutes: 10080, resetsAt } });

test("machines on one account share the latest quota report", () => {
  const week = "2026-12-10T08:00:00.000Z";
  const merged = sharedLimits([
    report("desktop", "claude", "2026-12-07T11:51:00.000Z", week, 79),
    report("laptop", "claude", "2026-12-06T01:29:00.000Z", week, 55),
    report("other", "claude", "2026-12-07T10:00:00.000Z", "2026-12-12T08:00:00.000Z", 10),
    report("desktop", "codex", "2026-12-07T10:00:00.000Z", week, 20),
  ]);
  assert.deepEqual(merged.map(item => [item.kind, item.machines, item.secondary.usedPercent]),
    [["claude", ["desktop", "laptop"], 79], ["claude", ["other"], 10], ["codex", ["desktop"], 20]]);
});
