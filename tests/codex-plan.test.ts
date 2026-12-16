import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodexSource } from "../src/sources/codex/index.ts";
import { mapRecord, MAX_TEXT, plan } from "../src/sources/codex/mapping.ts";
import type { HubEvent } from "../src/model/index.ts";

const descriptionEntries = [
  { id: "inspect", description: "Inspect project requirements", status: "in_progress", result: "" },
  { id: "review", description: "Review uncertain cases", status: "pending", result: "" },
  { id: "implement", description: "Execute approved changes", status: "pending", result: "" },
  { id: "verify", description: "Verify results", status: "pending", result: "" },
];
const expectedEntries = [
  { text: "Inspect project requirements", status: "in_progress" },
  { text: "Review uncertain cases", status: "pending" },
  { text: "Execute approved changes", status: "pending" },
  { text: "Verify results", status: "pending" },
];
const updatePlanRecord = {
  timestamp: "2026-12-08T12:26:39.769Z",
  type: "response_item",
  payload: {
    type: "function_call", call_id: "description-plan", name: "update_plan",
    arguments: JSON.stringify({ summary: "Inspect, review, implement, and verify", plan: descriptionEntries }),
  },
};

test("codex update_plan maps description arguments to four visible plan steps", () => {
  const events = mapRecord(updatePlanRecord);
  assert.equal(events.length, 2);
  assert.equal(events[0]?.body.type, "tool_call");
  assert.deepEqual(events[1], {
    body: { type: "plan", entries: expectedEntries }, aliases: ["plan:description-plan"],
  });
});

test("codex plan preserves legacy step and text precedence and status normalization", () => {
  assert.deepEqual(plan([
    { step: "Legacy step", text: "Other text", description: "Other description", status: "completed" },
    { text: "Legacy text", description: "Other description", status: "inProgress" },
    { description: "Description fallback", status: "pending" },
  ]), {
    type: "plan", entries: [
      { text: "Legacy step", status: "completed" },
      { text: "Legacy text", status: "in_progress" },
      { text: "Description fallback", status: "pending" },
    ],
  });
});

test("codex rollout plan update events map description fields", () => {
  for (const type of ["turn_plan_updated", "plan_update", "plan_updated"]) {
    const field = type === "plan_update" ? "entries" : "plan";
    assert.deepEqual(mapRecord({ type: "event_msg", payload: { type, [field]: descriptionEntries } }), [
      { body: { type: "plan", entries: expectedEntries }, aliases: [] },
    ]);
  }
});

test("codex plan applies display caps and preserves full descriptions for export", () => {
  const description = "计划内容".repeat(MAX_TEXT);
  const entries = Array.from({ length: 101 }, (_, id) => ({ id, description, status: "pending" }));
  const display = plan(entries);
  assert.equal(display.entries.length, 100);
  assert.equal(display.entries[0]?.text, description.slice(0, MAX_TEXT) + " [truncated]");
  const full = plan(entries, true);
  assert.equal(full.entries.length, 101);
  assert.equal(full.entries[0]?.text, description);
});

test("codex source recovers cached empty plan steps from located rollouts across restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-plan-"));
  const sessionsDir = join(root, "sessions");
  const statePath = join(root, "state.sqlite");
  const path = join(sessionsDir, "rollout-plan.jsonl");
  const nativeId = "description-thread";
  const options = {
    homeDir: root, sessionsDir, statePath, spoolPath: join(root, "hooks.jsonl"), appServerUrls: [], pollMs: 60_000,
  };
  let source = new CodexSource("test", options);
  t.after(async () => {
    await source.stop();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(sessionsDir);
  await writeFile(path,
    JSON.stringify({ type: "session_meta", payload: { id: nativeId, cwd: root } }) + "\n" +
    JSON.stringify(updatePlanRecord) + "\n");
  await source.start(() => {});
  const initial = await source.readEvents(nativeId);
  const initialPlan = initial.items.find(event => event.type === "plan");
  assert.ok(initialPlan);
  assert.deepEqual(initialPlan.entries, expectedEntries);
  await source.stop();

  const db = new DatabaseSync(statePath);
  try {
    const cached = db.prepare("SELECT body, path, start, end, slot FROM events WHERE native_id=? AND seq=?")
      .get(nativeId, initialPlan.seq);
    assert.ok(cached);
    assert.equal(cached.path, path);
    assert.equal(typeof cached.start, "number");
    assert.equal(typeof cached.end, "number");
    assert.equal(typeof cached.slot, "number");
    const body = JSON.parse(cached.body as string) as Extract<HubEvent, { type: "plan" }>;
    body.entries = body.entries.map(entry => ({ ...entry, text: "" }));
    assert.equal(db.prepare("UPDATE events SET body=? WHERE native_id=? AND seq=?")
      .run(JSON.stringify(body), nativeId, initialPlan.seq).changes, 1);
  } finally { db.close(); }

  source = new CodexSource("test", options);
  await source.start(() => {});
  const forward = await source.readEvents(nativeId, initialPlan.seq - 1);
  assert.deepEqual(forward.items, [initialPlan]);
  const backward = await source.readBefore(nativeId, initialPlan.seq + 1, 1);
  assert.deepEqual(backward.items, [initialPlan]);
});
