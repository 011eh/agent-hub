import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import type { HubEvent } from "../src/model/index.ts";

test("Claude hides only synthetic no-response messages and preserves status and error events", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-synthetic-"));
  const projectsRoot = join(root, "projects");
  const directory = join(projectsRoot, "synthetic");
  const file = join(directory, "main.jsonl");
  const source = new ClaudeSource("test", {
    projectsRoot,
    dataDir: join(root, "data"),
    spoolPath: join(root, "spool", "hooks.jsonl"),
    pollIntervalMs: 60_000,
  });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await mkdir(directory, { recursive: true });
  const at = Date.now();
  const rows = [
    { type: "user", uuid: "prompt", sessionId: "main", timestamp: new Date(at).toISOString(), message: { content: "Run the tool" } },
    { type: "assistant", uuid: "tool-call", sessionId: "main", timestamp: new Date(at + 1).toISOString(), message: { content: [{ type: "tool_use", id: "call-1", name: "Read", input: {} }], stop_reason: "tool_use" } },
    { type: "user", uuid: "tool-result", sessionId: "main", timestamp: new Date(at + 2).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: "done" }] } },
  ];
  await writeFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  await source.start(() => {});
  const statusBefore = (await source.listSessions())[0]!;

  await appendFile(file, JSON.stringify({ type: "assistant", uuid: "synthetic-no-response", sessionId: "main", timestamp: new Date(at + 3).toISOString(),
    isApiErrorMessage: false, message: { model: "<synthetic>", stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 },
      content: [{ type: "text", text: " No response requested. " }] } }) + "\n");
  await source.refresh();
  const statusAfter = (await source.listSessions())[0]!;
  assert.deepEqual(
    { status: statusAfter.status, marker: statusAfter.lastTurnMarker, markerAt: statusAfter.lastTurnMarkerAt },
    { status: statusBefore.status, marker: statusBefore.lastTurnMarker, markerAt: statusBefore.lastTurnMarkerAt },
  );

  await appendFile(file, [
    { type: "assistant", uuid: "real-no-response", sessionId: "main", timestamp: new Date(at + 4).toISOString(),
      message: { model: "claude-test", stop_reason: "end_turn", content: [{ type: "text", text: "No response requested." }] } },
    { type: "assistant", uuid: "api-error", sessionId: "main", timestamp: new Date(at + 5).toISOString(), isApiErrorMessage: true,
      message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "API Error: unavailable" }] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  await source.refresh();
  const events: HubEvent[] = (await source.readEvents("main", 0, 500)).items;
  assert.equal(events.some(event => event.type === "message" && event.itemId?.startsWith("synthetic-no-response:")), false);
  assert.ok(events.some(event => event.type === "message" && event.itemId?.startsWith("real-no-response:") && event.text === "No response requested."));
  assert.ok(events.some(event => event.type === "status_changed" && event.marker === "error" && event.error === "API Error: unavailable"));
});
