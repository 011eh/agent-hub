import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { compactionMetadata, storedEvent, transcriptEvents } from "../src/sources/claude/mapping.ts";
import type { HubEvent } from "../src/model/index.ts";

// Field shapes and numeric facts come from a real Claude compact_boundary plus
// its parent-linked summary. Identifiers and all conversation text are synthetic.
const records = JSON.parse(await readFile(new URL("./fixtures/claude/compaction.json", import.meta.url), "utf8")) as Record<string, unknown>[];
const lines = (rows: Record<string, unknown>[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

test("Claude compaction records expose only supported metrics and a parent-linked summary", () => {
  const events = transcriptEvents(records[0]!);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0]?.body, { type: "tool_call", callId: "compaction:boundary-synthetic", name: "context_compaction",
    compaction: { trigger: "manual", beforeTokens: 141764, afterTokens: 10228, durationMs: 31642 } });
  assert.deepEqual(events[1]?.body, { type: "tool_call_update", callId: "compaction:boundary-synthetic", status: "completed",
    compaction: { trigger: "manual", beforeTokens: 141764, afterTokens: 10228, durationMs: 31642 } });
  assert.deepEqual(transcriptEvents(records[1]!)[0]?.body, { type: "tool_call_update", callId: "compaction:boundary-synthetic", status: "completed",
    compaction: { summary: "The synthetic task has inspected the input. Continue by validating the output." } });
  assert.deepEqual(compactionMetadata({ compactMetadata: { trigger: "unknown", preTokens: -1, postTokens: Infinity, durationMs: "30" } }), {});
  assert.deepEqual(compactionMetadata({ compact_metadata: { trigger: "auto", pre_tokens: 5, post_tokens: 0, duration_ms: 1 } }),
    { trigger: "auto", beforeTokens: 5, afterTokens: 0, durationMs: 1 });
  const summary = transcriptEvents({ ...records[1], message: { content: "s".repeat(50_000) } })[0]?.body;
  assert.ok(summary?.type === "tool_call_update" && summary.compaction!.summary!.length < 25_000);
});

test("Claude legacy compaction rows preserve cursors and discard stored raw metadata", () => {
  const event = storedEvent({ type: "other", label: "Context compaction", sessionId: "local:claude:main", seq: 7,
    ts: "2026-12-05T01:02:38.333Z", raw: records[0] });
  assert.deepEqual(event, { type: "tool_call_update", callId: "compaction:boundary-synthetic", status: "completed", sessionId: "local:claude:main", seq: 7,
    ts: "2026-12-05T01:02:38.333Z", compaction: { trigger: "manual", beforeTokens: 141764, afterTokens: 10228, durationMs: 31642 } });
  const summary = storedEvent({ type: "message", role: "user", text: "Synthetic old summary", injected: { kind: "summary", label: "Summary" },
    sessionId: "local:claude:main", seq: 8, ts: "2026-12-05T01:02:38.333Z", raw: records[1] });
  assert.deepEqual(summary, { type: "tool_call_update", callId: "compaction:boundary-synthetic", status: "completed", sessionId: "local:claude:main", seq: 8,
    ts: "2026-12-05T01:02:38.333Z", compaction: { summary: "Synthetic old summary" } });
});

test("Claude history keeps one compaction identity and linked summary across replay and restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-compaction-claude-"));
  const projectsRoot = join(root, "projects");
  await mkdir(projectsRoot);
  const file = join(projectsRoot, "main.jsonl");
  await appendFile(file, lines(records));
  const source = new ClaudeSource("local", { homeDir: root, projectsRoot, dataDir: join(root, "data"), spoolPath: join(root, "hooks.jsonl"), pollIntervalMs: 60_000, processStarts: async () => ({}) });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const before = (await source.readEvents("main", 0, 500)).items;
  assert.equal(before.filter(event => event.type === "tool_call" && event.name === "context_compaction").length, 1);
  assert.equal(new Set(before.flatMap(event => "callId" in event ? [event.callId] : [])).size, 1);
  assert.equal(before.filter(event => event.type === "message").length, 0);
  assert.ok(before.every(event => event.raw === undefined));
  assert.equal(before[0]?.ts, "2026-12-05T01:02:06.691Z");
  const summary = before.at(-1);
  assert.ok(summary?.type === "tool_call_update" && summary.compaction?.summary);
  await appendFile(file, lines(records));
  await source.refresh();
  assert.deepEqual((await source.readEvents("main", 0, 500)).items, before);
  await source.stop();
  await source.start(() => {});
  const after: HubEvent[] = (await source.readEvents("main", 0, 500)).items;
  assert.deepEqual(after, before);
});

test("Claude links summaries and kept references across attachments and completes older cached rows", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-compaction-links-"));
  const projectsRoot = join(root, "projects");
  await mkdir(projectsRoot);
  const attach = (uuid: string, parentUuid: string, attachment: Record<string, unknown>) =>
    ({ type: "attachment", uuid, parentUuid, sessionId: "main", timestamp: "2026-12-05T01:02:38.334Z", attachment });
  const rows = [
    records[0]!,
    attach("a1", "boundary-synthetic", { type: "instructions", files: [] }),
    attach("a2", "a1", { type: "compact_file_reference", filename: "D:\\work\\a.ts", displayPath: "a.ts", pathOnly: true }),
    { ...records[1], parentUuid: "a2" },
    attach("a3", "summary-synthetic", { type: "file", filename: "D:\\work\\b.md", displayPath: "b.md", content: { type: "text", file: { content: "private body", numLines: 15 } } }),
    attach("a4", "a3", { type: "invoked_skills", skills: [{ name: "demo", content: "private skill" }] }),
    { type: "user", uuid: "u1", parentUuid: "a4", sessionId: "main", timestamp: "2026-12-05T01:03:00.000Z", message: { role: "user", content: "Look at this" } },
    attach("a5", "u1", { type: "file", filename: "D:\\work\\mention.md", displayPath: "mention.md" }),
  ];
  const expected = [
    { kind: "file", name: "a.ts", path: "D:\\work\\a.ts" },
    { kind: "file", name: "b.md", path: "D:\\work\\b.md", lines: 15 },
    { kind: "skill", name: "demo" },
  ];
  await writeFile(join(projectsRoot, "main.jsonl"), lines(rows));
  const options = { homeDir: root, projectsRoot, dataDir: join(root, "data"), spoolPath: join(root, "hooks.jsonl"), pollIntervalMs: 60_000, processStarts: async () => ({}) };
  let source = new ClaudeSource("local", options);
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const compactions = (events: HubEvent[]) => events.flatMap(event => event.type === "tool_call_update" && event.compaction ? [event] : []);
  const first = (await source.readEvents("main", 0, 500)).items;
  const linked = compactions(first).filter(event => !event.compaction?.beforeTokens);
  assert.deepEqual(linked.flatMap(event => event.compaction?.references ?? []), expected);
  assert.equal(linked.filter(event => event.compaction?.summary).length, 1);
  assert.ok(linked.every(event => event.callId === "compaction:boundary-synthetic"));
  assert.ok(!JSON.stringify(first).includes("private"));
  await source.stop();

  // Recreate a cache written before the records were linked.
  const { DatabaseSync } = await import("node:sqlite");
  const { readdir } = await import("node:fs/promises");
  const name = (await readdir(options.dataDir)).find(file => /\.(db|sqlite)$/.test(file))!;
  const db = new DatabaseSync(join(options.dataDir, name));
  db.exec("DELETE FROM events WHERE key LIKE '%:compact:summary' OR key LIKE '%:compact:references'");
  const saved = db.prepare("SELECT seq, body FROM events WHERE key LIKE '%:compact:completed'").get()!;
  const old = JSON.parse(saved.body as string);
  delete old.compaction.summary; delete old.compaction.references;
  db.prepare("UPDATE events SET body=? WHERE seq=? AND session='main'").run(JSON.stringify(old), saved.seq!);
  const state = JSON.parse(db.prepare("SELECT body FROM sessions WHERE id='main'").get()!.body as string);
  delete state.compactionsLinked;
  db.prepare("UPDATE sessions SET body=? WHERE id='main'").run(JSON.stringify(state));
  db.close();
  source = new ClaudeSource("local", options);
  await source.start(() => {});
  const restored = compactions((await source.readEvents("main", 0, 500)).items);
  assert.equal(restored.length, 1);
  assert.equal(restored[0]!.seq, saved.seq);
  assert.ok(restored[0]!.compaction?.summary);
  assert.deepEqual(restored[0]!.compaction?.references, expected);
});

test("Claude source persists batched live compaction outcomes and adopts delayed transcript results", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-compaction-protocol-"));
  const projectsRoot = join(root, "projects");
  await mkdir(projectsRoot);
  const script = join(root, "fake-claude.mjs");
  await writeFile(script, `
    import { createInterface } from "node:readline";
    const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
    createInterface({ input: process.stdin }).on("line", line => {
      const message = JSON.parse(line);
      if (message.type !== "control_request") return;
      send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
      if (message.request.subtype === "interrupt") send({ type: "result", subtype: "success", is_error: false, local_command: "compact", result: "" });
    });
  `);
  const children: ChildProcessWithoutNullStreams[] = [];
  const source = new ClaudeSource("local", { homeDir: root, projectsRoot, dataDir: join(root, "data"), spoolPath: join(root, "hooks.jsonl"),
    pollIntervalMs: 60_000, processStarts: async () => ({}), launch: (args, cwd) => {
      const child = spawn(process.execPath, [script, ...args], { cwd, stdio: "pipe", windowsHide: true });
      children.push(child);
      return child;
    } });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  const emitted: HubEvent[] = [];
  await source.start(event => emitted.push(event));
  const first = await source.control.start({ cwd: root, prompt: "/compact" });
  const started = (await source.readEvents(first.nativeId, 0, 500)).items;
  assert.equal(started.filter(event => event.type === "tool_call" && event.name === "context_compaction").length, 1);
  assert.ok(started[0]?.type === "tool_call" && started[0].compaction?.trigger === "manual");
  const inject = (rows: unknown[]) => children[0]!.stdout.emit("data", rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  inject([
    { type: "system", subtype: "status", status: "compacting" },
    { type: "system", subtype: "status", status: null, compact_result: "success" },
    { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 141764, post_tokens: 10228, duration_ms: 31642 } },
    { type: "result", subtype: "success", is_error: false, local_command: "compact", result: "" },
  ]);
  assert.equal((await first.done).outcome, "completed");
  let history = (await source.readEvents(first.nativeId, 0, 500)).items;
  assert.equal(history.filter(event => event.type === "tool_call").length, 1);
  assert.equal(new Set(history.flatMap(event => "callId" in event ? [event.callId] : [])).size, 1);
  assert.ok(history.some(event => event.type === "tool_call_update" && event.status === "completed" && event.compaction?.afterTokens === 10228));

  const firstCompletedAt = new Date().toISOString();
  const second = await source.control.send(first.nativeId, "/compact");
  inject([
    { type: "system", subtype: "status", status: "compacting" },
    { type: "system", subtype: "status", status: null, compact_result: "success" },
    { type: "result", subtype: "success", is_error: false, local_command: "compact", result: "" },
  ]);
  assert.equal((await second.done).outcome, "completed");
  const secondCompletedAt = new Date().toISOString();
  const transcript = [
    ...records.map(row => ({ ...row, sessionId: first.nativeId, timestamp: firstCompletedAt })),
    ...records.map(row => ({ ...row, uuid: `${row.uuid}-second`, ...(row.parentUuid ? { parentUuid: `${row.parentUuid}-second` } : {}),
      sessionId: first.nativeId, timestamp: secondCompletedAt })),
  ];
  await appendFile(join(projectsRoot, `${first.nativeId}.jsonl`), lines(transcript));
  await source.refresh();
  history = (await source.readEvents(first.nativeId, 0, 500)).items;
  assert.equal(history.filter(event => event.type === "tool_call").length, 2);
  assert.equal(new Set(history.flatMap(event => "callId" in event ? [event.callId] : [])).size, 2);
  assert.equal(history.filter(event => event.type === "tool_call_update" && event.compaction?.summary).length, 2);
  assert.ok(history.every(event => event.raw === undefined));

  const failed = await source.control.send(first.nativeId, "/compact");
  inject([
    { type: "system", subtype: "status", status: "compacting" },
    { type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "Synthetic compaction quota failure" },
    { type: "result", subtype: "success", is_error: false, local_command: "compact", result: "" },
  ]);
  assert.equal((await failed.done).outcome, "failed");
  history = (await source.readEvents(first.nativeId, 0, 500)).items;
  assert.equal(history.filter(event => event.type === "tool_call").length, 3);
  const failures = history.filter(event => event.type === "tool_call_update" && event.status === "failed");
  assert.equal(failures.length, 1);
  assert.ok(failures[0]?.type === "tool_call_update" && failures[0].output === "Synthetic compaction quota failure");

  const interrupted = await source.control.send(first.nativeId, "/compact");
  inject([{ type: "system", subtype: "status", status: "compacting" }]);
  await source.control.interrupt(first.nativeId);
  assert.equal((await interrupted.done).outcome, "interrupted");
  history = (await source.readEvents(first.nativeId, 0, 500)).items;
  assert.equal(history.filter(event => event.type === "tool_call").length, 4);
  assert.equal(history.filter(event => event.type === "tool_call_update" && event.status === "killed").length, 1);
  assert.equal(emitted.filter(event => event.type === "tool_call_update" && event.status === "failed").length, 1);
  await source.stop();
  await source.start(() => {});
  assert.deepEqual((await source.readEvents(first.nativeId, 0, 500)).items, history);
});
