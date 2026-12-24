import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { ClaudeSource, createSource } from "../src/sources/claude/index.ts";
import { boundedRaw, realPrompt, toolTitle } from "../src/sources/claude/mapping.ts";
import type { HubEvent } from "../src/model/index.ts";
import { readBatch } from "../src/sources/claude/tail.ts";

const fixtures = resolve("tests/fixtures/claude");

test("oversized Claude records produce a visible placeholder and advance only at a complete line", async () => {
  const f = await setup();
  try {
    const oversized = JSON.stringify({ type: "user", sessionId: "main", message: { content: "x".repeat(8 * 1024 * 1024) } });
    await writeFile(f.path, oversized);
    assert.deepEqual(await readBatch(f.path, 0), { lines: [], offset: 0 });
    await appendFile(f.path, "\n");
    const batch = await readBatch(f.path, 0);
    assert.equal(batch.offset, Buffer.byteLength(oversized) + 1);
    assert.equal(batch.lines.length, 1);
    assert.equal(batch.lines[0]?.value.subtype, "oversized_record");
    await f.source.start(() => {});
    assert.equal((await f.source.listSessions()).find(meta => meta.nativeId === "main")?.empty, false);
    assert.ok((await all(f.source)).some(event => event.type === "other" && /exceeds 8 MiB/.test(event.label)));
    await append(f.path, [{ type: "user", uuid: "after-oversized", sessionId: "main", message: { content: "next prompt" } }]);
    await f.source.refresh();
    const events = await all(f.source);
    assert.ok(events.some(event => event.type === "other" && /exceeds 8 MiB/.test(event.label)));
    assert.ok(events.some(event => event.type === "message" && event.text === "next prompt"));
    await f.source.refresh();
    assert.equal((await all(f.source)).filter(event => event.type === "other" && /exceeds 8 MiB/.test(event.label)).length, 1);
  } finally { await f.close(); }
});
const installer = await import(pathToFileURL(resolve("scripts/install-claude-hooks.mjs")).href);
type Row = Record<string, unknown>;
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-"));
  const projectsRoot = join(root, "projects");
  await mkdir(join(projectsRoot, "synthetic"), { recursive: true });
  const options = { projectsRoot, dataDir: join(root, "data"), spoolPath: join(root, "spool", "hooks.jsonl"), pollIntervalMs: 60_000 };
  const source = new ClaudeSource("test", options);
  return { root, options, source, path: join(projectsRoot, "synthetic", "main.jsonl"), async close() { await source.stop(); await rm(root, { recursive: true, force: true }); } };
}
async function append(path: string, rows: Row[]) {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
}
async function all(source: ClaudeSource, id = "main") {
  const events: HubEvent[] = [];
  let cursor = 0;
  do {
    const page = await source.readEvents(id, cursor, 3);
    events.push(...page.items);
    assert.ok(page.nextCursor >= cursor);
    cursor = page.nextCursor;
    if (!page.hasMore) break;
  } while (true);
  return events;
}

test("Claude restores cached sessions under the current machine without losing history or error times", async () => {
  const f = await setup();
  const at = "2026-12-02T01:02:03.456Z";
  const restarted = new ClaudeSource("renamed-host", f.options);
  try {
    await append(f.path, [
      { type: "user", uuid: "u-rename", sessionId: "main", timestamp: at, cwd: "D:/synthetic", message: { content: "Synthetic prompt" } },
      { type: "assistant", uuid: "e-rename", sessionId: "main", timestamp: at, isApiErrorMessage: true, message: { role: "assistant", content: [{ type: "text", text: "Synthetic API error" }] } },
    ]);
    await f.source.start(() => {});
    const before = await all(f.source);
    const error = (await f.source.listSessions())[0]!.lastError;
    await f.source.stop();
    await restarted.start(() => {});
    const sessions = await restarted.listSessions();
    assert.ok(sessions.length > 0);
    assert.ok(sessions.every(meta => meta.machine === "renamed-host" && meta.sessionId.startsWith("renamed-host:claude:")));
    assert.equal(sessions[0]!.previousSessionId, "test:claude:main");
    assert.deepEqual(sessions[0]!.lastError, error);
    const after = await all(restarted);
    assert.deepEqual(after.map(event => ({ ...event, sessionId: "same-session" })), before.map(event => ({ ...event, sessionId: "same-session" })));
    assert.ok(after.every(event => event.sessionId === "renamed-host:claude:main"));
    const page = await restarted.readBefore("main", after.at(-1)!.seq + 1, 500);
    assert.ok(page.items.every(event => event.sessionId === "renamed-host:claude:main"));
  } finally { await restarted.stop(); await f.close(); }
});

test("Claude maps synthetic conversation blocks, deduplicates UUIDs, routes sidechains and uses native titles", async () => {
  const f = await setup();
  try {
    const rows = JSON.parse(await readFile(join(fixtures, "conversation.json"), "utf8")) as Row[];
    await append(f.path, rows);
    await append(join(f.options.projectsRoot, "synthetic", "main", "subagents", "agent-synthetic.jsonl"), [
      { type: "user", uuid: "sub-1", sessionId: "main", isSidechain: true, message: { content: "Synthetic task" } },
      { type: "assistant", uuid: "sub-2", sessionId: "main", isSidechain: true, message: { content: [{ type: "text", text: "Synthetic result" }] } },
    ]);
    await f.source.start(() => {});
    const sessions = await f.source.listSessions();
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1]!.subagentOf, "test:claude:main");
    assert.equal(sessions[1]!.capabilities.control, false);
    assert.equal(sessions[0]!.nativeId, "main");
    assert.equal(sessions[0]!.title, "Claude synthetic title");
    assert.equal(sessions[0]!.cwd, "D:/synthetic/project");
    assert.equal(sessions[0]!.status, "idle");
    assert.deepEqual(sessions[0]!.capabilities, { liveDelta: false, status: true, control: true });
    const events = await all(f.source);
    const messages = events.filter(e => e.type === "message").filter(e => !e.injected);
    assert.equal(events.filter(e => e.type === "message" && e.injected).length, 4);
    assert.deepEqual(messages.map(e => [e.role, e.text]), [["user", "Check the synthetic file"], ["assistant", "I will inspect it."], ["assistant", "Synthetic check finished."]]);
    assert.equal(events.filter(e => e.type === "reasoning").length, 1);
    const call = events.find(e => e.type === "tool_call");
    assert.equal(call?.type === "tool_call" && call.title, "echo synthetic");
    const results = events.filter(e => e.type === "tool_call_update");
    assert.equal(results.length, 2);
    assert.equal(results[0]!.status, "failed");
    assert.equal(events.filter(e => e.type === "other" && e.label === "Subagent activity").length, 0);
    assert.equal(events.filter(e => e.type === "other").length, 0);
    assert.deepEqual((await all(f.source, "main:agent:synthetic")).filter(event => event.type === "message").map(event => event.text), ["Synthetic task", "Synthetic result"]);
    const firstPage = await f.source.readEvents("main", 0, 2);
    assert.equal(firstPage.items.length, 2);
    assert.equal(firstPage.hasMore, true);
    await f.source.stop();
    const restarted = createSource({ machine: "test", options: f.options });
    const emitted: HubEvent[] = [];
    try {
      await restarted.start(e => emitted.push(e));
      assert.deepEqual(await all(restarted), events);
      assert.equal(emitted.length, 0);
      await append(f.path, [rows[6]!, { type: "assistant", message: { content: "Synthetic UUID-free answer A", stop_reason: "end_turn" } }, { type: "assistant", message: { content: "Synthetic UUID-free answer B", stop_reason: "end_turn" } }]);
      await restarted.refresh();
      const after = await all(restarted);
      assert.deepEqual(after.slice(0, events.length), events);
      assert.equal(after.length, events.length + 4);
      assert.equal(after.slice(events.length).filter(e => e.type === "status_changed" && e.marker === "completed").length, 2);
      const added = after.slice(events.length).filter(e => e.type === "message");
      assert.notEqual(added[0]!.itemId, added[1]!.itemId);
    } finally { await restarted.stop(); }
  } finally { await f.close(); }
});

test("Claude title skips wrappers, compaction summaries, metadata and tool-only users", async () => {
  const f = await setup();
  try {
    await append(f.path, [
      { type: "user", uuid: "meta", isMeta: true, message: { content: "Synthetic metadata" } },
      { type: "user", uuid: "compact", isCompactSummary: true, message: { content: "Synthetic summary" } },
      { type: "user", uuid: "wrapper", message: { content: "<local-command-caveat>Synthetic caveat</local-command-caveat>" } },
      { type: "user", uuid: "tool-only", message: { content: [{ type: "tool_result", tool_use_id: "previous", content: "ok" }] } },
      { type: "user", uuid: "real", message: { content: "First real synthetic prompt" } },
      { type: "user", uuid: "second", message: { content: "Second real synthetic prompt" } },
    ]);
    await f.source.start(() => {});
    assert.equal((await f.source.listSessions())[0]!.title, "First real synthetic prompt");
    assert.equal(realPrompt("<command-name>/clear</command-name>"), "");
    assert.equal(toolTitle("Read", { file_path: "synthetic.ts" }), "synthetic.ts");
    assert.equal((boundedRaw({ large: "x".repeat(10_000) }) as Row).truncated, true);
  } finally { await f.close(); }
});

test("Claude tails incomplete UTF-8 lines across polls and restarts and honors discovery window", async () => {
  const f = await setup();
  try {
    const bytes = Buffer.from(JSON.stringify({ type: "user", uuid: "partial", message: { content: "Synthetic 中文 fixture" } }) + "\n");
    const cut = bytes.indexOf(Buffer.from("中")) + 1;
    await writeFile(f.path, bytes.subarray(0, cut));
    const old = join(f.options.projectsRoot, "synthetic", "old.jsonl");
    await append(old, [{ type: "user", uuid: "old", message: { content: "Synthetic old prompt" } }]);
    await utimes(old, new Date(0), new Date(0));
    await f.source.start(() => {});
    assert.equal((await all(f.source)).length, 0);
    await f.source.stop();
    await f.source.start(() => {});
    await appendFile(f.path, bytes.subarray(cut));
    await f.source.refresh();
    const messages = (await all(f.source)).filter(e => e.type === "message");
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.text, "Synthetic 中文 fixture");
    assert.equal((await f.source.listSessions()).length, 1);
    await appendFile(f.path, "malformed\n");
    await append(f.path, [{ type: "assistant", uuid: "after-malformed", message: { content: "Synthetic answer", stop_reason: "end_turn" } }]);
    await f.source.refresh();
    assert.equal((await f.source.listSessions())[0]!.status, "idle");
  } finally { await f.close(); }
});

test("Claude unchanged scans persist and publish no sessions, while changed sessions stay isolated", async () => {
  const f = await setup();
  const second = join(f.options.projectsRoot, "synthetic", "second.jsonl");
  const upserts: string[] = [];
  try {
    await append(f.path, [{ type: "user", uuid: "first-user", message: { content: "First synthetic prompt" } }]);
    await append(second, [{ type: "user", uuid: "second-user", message: { content: "Second synthetic prompt" } }]);
    await f.source.start(() => {}, meta => upserts.push(meta.nativeId));
    upserts.length = 0;

    const db = new DatabaseSync(join(f.options.dataDir, "claude.sqlite"));
    try {
      db.exec("CREATE TABLE session_writes (id TEXT)");
      db.exec("CREATE TRIGGER count_session_insert AFTER INSERT ON sessions BEGIN INSERT INTO session_writes VALUES (NEW.id); END");
      db.exec("CREATE TRIGGER count_session_update AFTER UPDATE ON sessions BEGIN INSERT INTO session_writes VALUES (NEW.id); END");
      await f.source.refresh();
      assert.deepEqual(upserts, []);
      assert.deepEqual(db.prepare("SELECT id FROM session_writes").all(), []);

      await append(f.path, [{ type: "assistant", uuid: "first-answer", message: { content: "First answer", stop_reason: "end_turn" } }]);
      await f.source.refresh();
      assert.deepEqual([...new Set(upserts)], ["main"]);
      assert.deepEqual(db.prepare("SELECT id FROM session_writes").all().map(row => row.id), ["main"]);
    } finally { db.close(); }
  } finally { await f.close(); }
});

test("Claude same-size transcript rewrites with a newer timestamp are still discovered", async () => {
  const f = await setup();
  try {
    const row = (uuid: string) => JSON.stringify({ type: "user", uuid, message: { content: "Same size prompt" } }) + "\n";
    const first = row("rewrite-a");
    const replacement = row("rewrite-b");
    assert.equal(Buffer.byteLength(first), Buffer.byteLength(replacement));
    await writeFile(f.path, first);
    await f.source.start(() => {});
    assert.equal((await all(f.source)).filter(event => event.type === "message" && event.role === "user").length, 1);
    await writeFile(f.path, replacement);
    const future = new Date(Date.now() + 5000);
    await utimes(f.path, future, future);
    await f.source.refresh();
    assert.equal((await all(f.source)).filter(event => event.type === "message" && event.role === "user").length, 2);
  } finally { await f.close(); }
});

test("Claude imports terminal images larger than the former four-MiB record limit", async () => {
  const f = await setup();
  try {
    const data = Buffer.alloc(5 * 1024 * 1024, 1).toString("base64");
    await append(f.path, [
      { type: "user", uuid: "image", sessionId: "main", timestamp: new Date().toISOString(), message: { content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] } },
      { type: "assistant", uuid: "reply", timestamp: new Date().toISOString(), message: { content: "Image received", stop_reason: "end_turn" } },
    ]);
    await f.source.start(() => {});
    const events = await all(f.source);
    const image = events.find(event => event.type === "message" && event.role === "user");
    assert.equal(image?.type === "message" && image.images?.[0]?.src, `data:image/png;base64,${data}`);
    assert.equal((await f.source.listSessions())[0]?.empty, false);
  } finally { await f.close(); }
});

test("Claude spool updates status, merges early tool calls, persists offsets and handles truncation and rotation", async () => {
  const f = await setup();
  const source = new ClaudeSource("test", { ...f.options, maxSpoolBytes: 350 });
  try {
    await source.start(() => {});
    let tick = Date.now() + 60_000;
    const hook = async (hook_event_name: string, extra: Row = {}) => {
      await append(f.options.spoolPath, [{ session_id: "main", hook_event_name, agenthub_received_at: new Date(tick++).toISOString(), ...extra }]);
      await source.refresh();
    };
    const hookTranscript = join(f.root, "outside-project-root.jsonl");
    await hook("SessionStart", { cwd: "D:/synthetic", transcript_path: hookTranscript });
    assert.equal((await source.listSessions())[0]!.status, "unknown");
    await append(hookTranscript, [{ type: "user", uuid: "hook-bootstrap", cwd: "D:/synthetic", message: { content: "Synthetic hooked prompt" } }]);
    await source.refresh();
    assert.equal((await source.readEvents("main", 0, 500)).items.some(event => event.type === "message" && event.text === "Synthetic hooked prompt"), true);
    assert.equal((await source.listSessions())[0]!.status, "running");
    await hook("UserPromptSubmit");
    assert.equal((await source.listSessions())[0]!.status, "running");
    await hook("Notification", { notification_type: "permission_prompt", message: "Synthetic permission", tool_use_id: "early" });
    assert.equal((await source.listSessions())[0]!.status, "waiting_approval");
    await hook("PreToolUse", { tool_use_id: "early", tool_name: "Read", tool_input: { file_path: "synthetic.ts" } });
    await append(f.path, [{ type: "assistant", uuid: "early-transcript", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_use", id: "early", name: "Read", input: { file_path: "synthetic.ts" } }] } }]);
    await source.refresh();
    await hook("PostToolUse", { tool_use_id: "early", tool_response: "Synthetic output" });
    await append(f.path, [{ type: "user", uuid: "early-result", message: { content: [{ type: "tool_result", tool_use_id: "early", content: "Synthetic output" }] } }]);
    await source.refresh();
    assert.equal((await source.listSessions())[0]!.status, "running");
    await hook("Stop");
    assert.equal((await source.listSessions())[0]!.status, "idle");
    await hook("SessionEnd", { reason: "synthetic" });
    const events = await all(source);
    assert.equal(events.filter(e => e.type === "tool_call" && e.callId === "early").length, 1);
    assert.equal(events.filter(e => e.type === "tool_call_update" && e.callId === "early").length, 1);
    assert.equal(events.filter(e => e.type === "approval_request").length, 1);
    const rotated = (await readdir(join(f.root, "spool"))).find(name => name.includes(".rotated-"));
    assert.ok(rotated);
    await append(join(f.root, "spool", rotated), [{ session_id: "main", hook_event_name: "Notification", notification_type: "permission_prompt", message: "Synthetic late append", agenthub_received_at: new Date(tick++).toISOString() }]);
    await source.refresh();
    assert.equal((await source.listSessions())[0]!.status, "waiting_approval");
    await source.stop();
    const restarted = new ClaudeSource("test", { ...f.options, maxSpoolBytes: 100_000 });
    const replay: HubEvent[] = [];
    try {
      await restarted.start(e => replay.push(e));
      assert.equal(replay.length, 0);
      assert.equal((await restarted.listSessions())[0]!.status, "waiting_approval");
      await writeFile(f.options.spoolPath, JSON.stringify({ session_id: "main", hook_event_name: "UserPromptSubmit", synthetic: "x".repeat(1000), agenthub_received_at: new Date(tick++).toISOString() }) + "\n");
      await restarted.refresh();
      assert.equal((await restarted.listSessions())[0]!.status, "running");
      assert.ok((await all(restarted)).length > events.length);
    } finally { await restarted.stop(); }
  } finally { await source.stop(); await f.close(); }
});

test("Claude rotation retains partial lines and prunes only drained retired spools after the hook deadline", async t => {
  const f = await setup();
  const source = new ClaudeSource("test", { ...f.options, maxSpoolBytes: 1 });
  try {
    const now = Date.now();
    await append(f.options.spoolPath, [{ session_id: "main", hook_event_name: "UserPromptSubmit", agenthub_received_at: new Date(now).toISOString() }]);
    const partial = JSON.stringify({ session_id: "main", hook_event_name: "Stop", agenthub_received_at: new Date(now + 1).toISOString() });
    await appendFile(f.options.spoolPath, partial.slice(0, 30));
    await source.start(() => {});
    const name = (await readdir(join(f.root, "spool"))).find(name => name.includes(".rotated-"));
    assert.ok(name);
    const retired = join(f.root, "spool", name);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.mock.timers.tick(6000);
    await source.refresh();
    assert.ok((await readFile(retired, "utf8")).endsWith(partial.slice(0, 30)));
    await appendFile(retired, partial.slice(30) + "\n");
    await source.refresh();
    assert.equal((await source.listSessions())[0]!.status, "idle");
    assert.equal((await readdir(join(f.root, "spool"))).some(name => name.includes(".rotated-")), false);
  } finally { t.mock.timers.reset(); await source.stop(); await f.close(); }
});

test("Claude transcript heuristic requires end_turn and no pending calls and expires activity", async () => {
  const f = await setup();
  const source = new ClaudeSource("test", { ...f.options, runningWindowMs: 100 });
  try {
    await append(f.path, [{ type: "assistant", uuid: "open", message: { content: [{ type: "tool_use", id: "pending", name: "Read", input: {} }], stop_reason: "end_turn" } }]);
    await utimes(f.path, new Date(0), new Date(Date.now() - 1000));
    await source.start(() => {});
    assert.equal((await source.listSessions())[0]!.status, "unknown");
    await append(f.path, [{ type: "user", uuid: "resolved", message: { content: [{ type: "tool_result", tool_use_id: "pending", content: "Synthetic result" }] } }]);
    await source.refresh();
    assert.equal((await source.listSessions())[0]!.status, "running");
    await append(f.path, [{ type: "assistant", uuid: "done", message: { content: "Synthetic done", stop_reason: "end_turn" } }]);
    await source.refresh();
    assert.equal((await source.listSessions())[0]!.status, "idle");
    await assert.rejects(source.readEvents("main", -1), RangeError);
    await assert.rejects(source.readEvents("main", 0, 0), RangeError);
  } finally { await source.stop(); await f.close(); }
});

test("a freshly written rewind fork stays idle although a kept tool call has no result", async () => {
  const f = await setup();
  try {
    await f.source.start(() => {});
    const path = join(dirname(f.path), "forked.jsonl");
    // 并行工具调用的部分结果位于旁支上，截断后只剩调用。
    await append(path, [
      { type: "assistant", uuid: "call", sessionId: "forked", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_use", id: "orphan", name: "Read", input: {} }], stop_reason: "tool_use" } },
      { type: "assistant", uuid: "reply", sessionId: "forked", timestamp: new Date().toISOString(), message: { content: "Synthetic reply", stop_reason: "end_turn" } },
    ]);
    await (f.source as unknown as { controlForked(id: string, path: string, cwd: string, settings: object): Promise<void> }).controlForked("forked", path, f.root, {});
    await f.source.refresh();
    assert.equal((await f.source.listSessions()).find(meta => meta.nativeId === "forked")?.status, "idle");
  } finally { await f.close(); }
});

test("Claude installer is idempotent and preserves foreign hook order and values through uninstall", async () => {
  const original = JSON.parse(await readFile(join(fixtures, "settings.json"), "utf8"));
  const merged = installer.mergeSettings(original);
  assert.deepEqual(merged.hooks.PreToolUse.slice(0, 2), original.hooks.PreToolUse);
  assert.deepEqual(installer.mergeSettings(merged), merged);
  for (const event of installer.hookEvents) assert.equal(merged.hooks[event].at(-1).hooks[0].async, true);
  assert.deepEqual(installer.mergeSettings(merged, { uninstall: true }), original);
  const mixed = structuredClone(merged);
  mixed.hooks.Stop.at(-1).hooks.push({ type: "command", command: "echo foreign-mixed" });
  assert.equal(installer.mergeSettings(mixed, { uninstall: true }).hooks.Stop.at(-1).hooks[0].command, "echo foreign-mixed");
  assert.deepEqual(installer.mergeSettings({}, { uninstall: true }), {});
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-installer-"));
  try {
    const path = join(root, "fixture-settings.json");
    await copyFile(join(fixtures, "settings.json"), path);
    const before = await readFile(path, "utf8");
    const run = (...args: string[]) => spawnSync(process.execPath, [resolve("scripts/install-claude-hooks.mjs"), "--settings", path, ...args], { encoding: "utf8" });
    const dry = run();
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /proposed/);
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal(run("--apply").status, 0);
    assert.equal((await readdir(root)).filter(name => name.includes("backup")).length, 1);
    assert.equal(run("--apply").stdout.trim(), "No changes.");
    assert.equal(run("--uninstall", "--apply").status, 0);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), original);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Claude installer replaces and uninstalls legacy marked hooks", () => {
  const legacy = { hooks: { Stop: [{ hooks: [
    { type: "command", command: 'node "/home/test/.agent-hub/bin/claude-hook.mjs" --agent-hub-claude-hook', async: true },
    { type: "command", command: "echo foreign" },
  ] }] } };
  const modern = installer.mergeSettings(legacy);
  assert.match(modern.hooks.Stop[0].hooks[0].command, /--agenthub-claude-hook$/);
  assert.equal(modern.hooks.Stop.length, 1);
  assert.deepEqual(modern.hooks.Stop[0].hooks[1], legacy.hooks.Stop[0]!.hooks[1]);
  assert.deepEqual(installer.mergeSettings(legacy, { uninstall: true }), { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo foreign" }] }] } });
});

test("Claude spool reads legacy timestamps and prefers a new timestamp when both exist", async () => {
  const f = await setup();
  try {
    const legacy = "2026-11-28T06:00:00.000Z";
    const modern = "2026-11-28T06:01:00.000Z";
    await append(f.options.spoolPath, [
      { session_id: "legacy-time", hook_event_name: "SessionEnd", agent_hub_received_at: legacy },
      { session_id: "new-time", hook_event_name: "SessionEnd", agent_hub_received_at: legacy, agenthub_received_at: modern },
    ]);
    await f.source.start(() => {});
    const sessions = await f.source.listSessions();
    assert.equal(sessions.find(session => session.nativeId === "legacy-time")?.updatedAt, legacy);
    assert.equal(sessions.find(session => session.nativeId === "new-time")?.updatedAt, modern);
  } finally { await f.close(); }
});

test("Claude hook appends exactly one timestamped line and is silent with exit zero on errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-hook-"));
  try {
    const spool = join(root, "spool", "sample.jsonl");
    const run = (input: string, path = spool) => spawnSync(process.execPath, [resolve("scripts/claude-hook.mjs"), "--spool", path], { input, encoding: "utf8" });
    for (const result of [run(JSON.stringify({ session_id: "synthetic", hook_event_name: "Stop", prompt: "synthetic\nnewline" })), run("invalid"), run("[]"), run("{}", root)]) {
      assert.equal(result.status, 0);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
    }
    const lines = (await readFile(spool, "utf8")).trimEnd().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]!).session_id, "synthetic");
    assert.ok(Number.isFinite(Date.parse(JSON.parse(lines[0]!).agenthub_received_at)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Claude hook discards null spool destinations from environment and arguments", async () => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-discard-"));
  try {
    const destinations = process.platform === "win32" ? ["NUL", "nul", "NuL", "/dev/null"] : ["/dev/null"];
    for (const spool of destinations) {
      for (const args of [[], ["--spool", spool]]) {
        const result = spawnSync(process.execPath, [resolve("scripts/claude-hook.mjs"), ...args], {
          cwd: root, env: { ...process.env, AGENTHUB_CLAUDE_SPOOL: args.length ? join(root, "unused.jsonl") : spool },
          input: JSON.stringify({ session_id: "synthetic", hook_event_name: "Stop" }), encoding: "utf8", windowsHide: true,
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr, "");
        assert.deepEqual(await readdir(root), [], `discard spool ${spool}`);
      }
    }
    const spool = join(root, "override.jsonl");
    const result = spawnSync(process.execPath, [resolve("scripts/claude-hook.mjs"), "--spool", spool], {
      cwd: root, env: { ...process.env, AGENTHUB_CLAUDE_SPOOL: "/dev/null" }, input: "{}", encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal((await readFile(spool, "utf8")).trimEnd().split("\n").length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Claude discovery stays lazy and polling keeps real timestamps without timeline status noise", async t => {
  const f = await setup();
  const ts = new Date(Date.now() - 3600_000).toISOString();
  const events: HubEvent[] = [];
  try {
    await append(f.path, [
      { type: "user", uuid: "lazy-user", timestamp: ts, message: { content: "Check lazy discovery" } },
      ...Array.from({ length: 2000 }, (_, index) => ({ type: "assistant", uuid: `lazy-${index}`, timestamp: ts, message: { content: "x".repeat(300) } })),
    ]);
    await f.source.start(event => events.push(event));
    assert.equal(events.length, 0);
    assert.equal((await f.source.listSessions())[0]!.updatedAt, ts);
    assert.equal((await f.source.listSessions())[0]!.title, "Check lazy discovery");
    await f.source.refresh();
    assert.equal(events.length, 0);
    assert.equal((await f.source.listSessions())[0]!.updatedAt, ts);
    const history = await f.source.readBefore("main", Number.MAX_SAFE_INTEGER, 2);
    assert.equal(history.items.length, 2);
    assert.equal(history.hasMore, true);
    assert.equal(events.length, 0);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 120_000 });
    await f.source.refresh();
    assert.equal((await f.source.listSessions())[0]!.updatedAt, ts);
    assert.equal(events.filter(event => event.type === "status_changed").length, 0);
  } finally { t.mock.timers.reset(); await f.close(); }
});

test("Claude catalog scan advances turn timestamps for a report without deriving a report title", async t => {
  const f = await setup();
  const ts = "2026-12-10T12:34:56.000Z";
  try {
    await append(f.path, [{ type: "user", uuid: "delegated-report", timestamp: ts, message: { content:
      "A delegated hub job finished. Job id: child. State: completed. Exit code: 0. finalText: done\nCall get_job with id child for the full result. This agy job has no child session context." } }]);
    await f.source.start(() => {});
    const meta = (await f.source.listSessions())[0]!;
    assert.equal(meta.lastPromptAt, ts);
    assert.equal(meta.lastTurnStartedAt, ts);
    assert.notEqual(meta.title, "A delegated hub job finished.");
  } finally { await f.close(); }
});

test("Claude question transcripts retain structured answers and notes through rescans, paging and restart", async () => {
  const f = await setup();
  const questions = [
    { question: "Choose formats", multiSelect: true, options: [{ label: "JSON" }, { label: "CSV" }] },
    { question: "Choose destination", options: [{ label: "Disk" }] },
  ];
  const answers = { "Choose formats": "JSON, CSV", "Choose destination": "Other: a synthetic bucket" };
  const notes = { "Choose formats": "Preserve the header\nand Unicode 字段" + " synthetic note".repeat(1000) };
  try {
    await append(f.path, [
      { type: "assistant", uuid: "ask-call", sessionId: "main", message: { content: [{ type: "tool_use", id: "ask-tool", name: "AskUserQuestion", input: { questions } }] } },
      { type: "user", uuid: "ask-answer", sessionId: "main", toolUseResult: { questions, answers, annotations: { "Choose formats": { notes: notes["Choose formats"] } } },
        message: { content: [{ type: "tool_result", tool_use_id: "ask-tool", content: "An abbreviated result" }] } },
    ]);
    await f.source.start(() => {});
    await f.source.refresh();
    const events = await all(f.source);
    const call = events.find(event => event.type === "tool_call");
    const result = events.find(event => event.type === "tool_call_update");
    assert.ok(call?.type === "tool_call" && result?.type === "tool_call_update");
    assert.deepEqual(call.questions, questions);
    assert.deepEqual(result.questionResponse, { decision: "accept", answers, notes });
    await f.source.stop();
    // Emulate rows written before question metadata was indexed. The bounded raw record cannot contain the complete note.
    const cache = new DatabaseSync(join(f.options.dataDir, "claude.sqlite"));
    try {
      for (const row of cache.prepare("SELECT seq, body FROM events WHERE session='main'").all()) {
        const previous = JSON.parse(row.body as string);
        delete previous.questions;
        delete previous.questionResponse;
        cache.prepare("UPDATE events SET body=? WHERE session='main' AND seq=?").run(JSON.stringify(previous), row.seq!);
      }
    } finally { cache.close(); }
    const restarted = new ClaudeSource("test", f.options);
    try {
      await restarted.start(() => {});
      assert.deepEqual(await all(restarted), events);
      const page = await restarted.readBefore("main", events.at(-1)!.seq + 1, 500);
      assert.deepEqual(page.items, events);
    } finally { await restarted.stop(); }
  } finally { await f.close(); }
});
