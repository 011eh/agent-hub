import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { CursorIndex } from "../src/sources/codex/cursors.ts";
import { mapRecord, recordPrompt } from "../src/sources/codex/mapping.ts";
import { summarize } from "../src/sources/codex/rollout.ts";
import { fixture, meta } from "./helpers.ts";
import { HubTools } from "../src/mcp/tools.ts";
import { HubAggregator } from "../src/core/aggregator.ts";
import type { SessionMeta } from "../src/model/index.ts";
import { waitFor } from "./codex-support.ts";

const at = "2026-11-28T06:00:00.000Z";
const jsonl = (records: unknown[]) => records.map(record => JSON.stringify(record)).join("\n") + "\n";
const claude = (type: string, content: unknown, extra = {}) => ({ type, timestamp: at, message: { content }, ...extra });
const codex = (payload: unknown, type = "response_item") => ({ timestamp: at, type, payload });

test("Claude hook-only sessions stay empty across legacy cache restore and publish real prompt metadata", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-empty-claude-hooks-"));
  const options = { projectsRoot: join(root, "projects"), dataDir: root, spoolPath: join(root, "hooks.jsonl"), pollIntervalMs: 60_000 };
  await writeFile(options.spoolPath, jsonl(["SessionStart", "SessionEnd"].map(hook_event_name => ({ hook_event_name, session_id: "hook-only", cwd: "D:/work/empty", agenthub_received_at: at }))));
  let source = new ClaudeSource("test", options);
  const updates: SessionMeta[] = [];
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {}, value => updates.push(structuredClone(value)));
  assert.equal((await source.listSessions())[0]?.empty, true);
  assert.equal((await source.listSessions())[0]?.lastPromptAt, undefined);
  await source.stop();
  const db = new DatabaseSync(join(root, "claude.sqlite"));
  const row = db.prepare("SELECT body FROM sessions WHERE id='hook-only'").get()!;
  const cached = JSON.parse(row.body as string);
  delete cached.meta.empty;
  db.prepare("UPDATE sessions SET body=? WHERE id='hook-only'").run(JSON.stringify(cached));
  db.close();
  source = new ClaudeSource("test", options);
  await source.start(() => {}, value => updates.push(structuredClone(value)));
  assert.equal((await source.listSessions())[0]?.empty, true);
  await appendFile(options.spoolPath, jsonl([{ hook_event_name: "UserPromptSubmit", session_id: "hook-only", prompt: "Real new prompt", agenthub_received_at: at }]));
  await source.refresh();
  assert.equal((await source.listSessions())[0]?.empty, false);
  assert.equal((await source.listSessions())[0]?.lastPromptAt, at);
  assert.ok(updates.some(value => value.nativeId === "hook-only" && value.empty === false));
});

test("Claude classifies meta, injected, slash commands and local stdout as empty, including lazy discovery", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-empty-claude-"));
  const projectsRoot = join(root, "projects");
  await mkdir(projectsRoot);
  const cases: [string, unknown[], boolean][] = [
    ["meta", [claude("user", "metadata", { isMeta: true })], true],
    ["injected", [claude("user", "<environment_context>cwd</environment_context>")], true],
    ["commands", [claude("user", "<local-command-caveat>Local output</local-command-caveat>", { isMeta: true }), ...["clear", "exit", "model"].flatMap(name => [claude("user", `<command-name>/${name}</command-name><command-message>${name}</command-message><command-args></command-args>`), claude("user", "<local-command-stdout>Command completed</local-command-stdout>"), claude("assistant", "<local-command-stdout>Command completed</local-command-stdout>")])], true],
    ["bare-command", [claude("user", "/model sonnet")], true],
    ["assistant", [claude("assistant", [{ type: "text", text: "Assistant reply" }])], false],
    ["reasoning", [claude("assistant", [{ type: "thinking", thinking: "Reasoning" }])], false],
    ["tool", [claude("assistant", [{ type: "tool_use", id: "call", name: "Read", input: {} }])], false],
    ["prompt", [claude("user", "A real prompt")], false],
  ];
  for (const [id, records] of cases) await writeFile(join(projectsRoot, `${id}.jsonl`), jsonl(records));
  const source = new ClaudeSource("test", { projectsRoot, dataDir: join(root, "data"), spoolPath: join(root, "hooks.jsonl"), pollIntervalMs: 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const metas = await source.listSessions();
  for (const [id, , empty] of cases) assert.equal(metas.find(value => value.nativeId === id)?.empty, empty, id);
  assert.equal(metas.find(value => value.nativeId === "commands")?.lastPromptAt, undefined);
  await source.readEvents("commands", 0, 100);
  assert.equal((await source.listSessions()).find(value => value.nativeId === "commands")?.empty, true);
  await appendFile(join(projectsRoot, "commands.jsonl"), jsonl([claude("user", "A real prompt after /clear", { uuid: "new" })]));
  await source.refresh();
  assert.equal((await source.listSessions()).find(value => value.nativeId === "commands")?.empty, false);
});

test("Codex meta/turn-context and slash-only rollouts stay empty and appended content updates metadata", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-empty-codex-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const cases: [string, unknown[], boolean][] = [
    ["meta", [], true],
    ["turn", [codex({ model: "gpt-5" }, "turn_context")], true],
    ["injected", [codex({ type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] })], true],
    ["slash", [codex({ type: "user_message", message: "/model gpt-5" }, "event_msg")], true],
    ["assistant", [codex({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Reply" }] })], false],
    ["reasoning", [codex({ type: "reasoning", summary: [], encrypted_content: "encrypted" })], false],
    ["tool", [codex({ type: "function_call", call_id: "call", name: "shell", arguments: "{}" })], false],
  ];
  for (const [id, records] of cases) await writeFile(join(sessionsDir, `rollout-${id}.jsonl`), jsonl([codex({ id }, "session_meta"), ...records]));
  const options = { sessionsDir, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 20 };
  let source = new CodexSource("test", options);
  const updates: SessionMeta[] = [];
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {}, value => updates.push(structuredClone(value)));
  const metas = await source.listSessions();
  for (const [id, , empty] of cases) assert.equal(metas.find(value => value.nativeId === id)?.empty, empty, id);
  await appendFile(join(sessionsDir, "rollout-meta.jsonl"), jsonl([codex({ type: "user_message", message: "Real prompt" }, "event_msg")]));
  await waitFor(async () => (await source.listSessions()).find(value => value.nativeId === "meta")?.empty === false);
  assert.ok(updates.some(value => value.nativeId === "meta" && value.empty === false && value.lastPromptAt === at));
  await source.stop();
  source = new CodexSource("test", options);
  await source.start(() => {});
  assert.equal((await source.listSessions()).find(value => value.nativeId === "meta")?.empty, false);
});

test("Codex startup derives all rollout user formats independently of a fully checkpointed cursor index", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-user-formats-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const path = join(sessionsDir, "rollout-formats.jsonl");
  await copyFile(new URL("./fixtures/codex/rollout-user-formats.jsonl", import.meta.url), path);
  const records = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  for (const record of records.slice(1, 5)) {
    const isolated = join(root, "isolated.jsonl");
    await writeFile(isolated, jsonl([records[0], record]));
    const summary = await summarize(isolated);
    assert.equal(summary?.lastPromptAt, record.timestamp);
    assert.equal(summary?.empty, false);
    assert.ok(summary?.title);
    assert.ok(recordPrompt(record));
    if (record.payload.type === "user_message") assert.deepEqual(mapRecord(record), []);
  }
  const statePath = join(root, "state.sqlite");
  const index = new CursorIndex(statePath);
  index.checkpoint(path, (await stat(path)).size);
  index.close();
  let source = new CodexSource("test", { sessionsDir, statePath, appServerUrls: [], pollMs: 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  for (let restart = 0; restart < 2; restart++) {
    await source.start(() => {});
    const meta = (await source.listSessions())[0]!;
    assert.equal(meta.title, "Inspect the startup index");
    assert.equal(meta.lastPromptAt, "2026-11-26T06:04:00.000Z");
    assert.equal(meta.empty, false);
    await source.stop();
    source = new CodexSource("test", { sessionsDir, statePath, appServerUrls: [], pollMs: 60_000 });
  }
});

test("MCP list_sessions excludes empties before paging and includeEmpty exposes them while direct lookup works", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  hub.store.upsertSession({ ...meta("local", "empty"), empty: true });
  hub.store.upsertSession({ ...meta("local", "starting"), empty: true, status: "running" });
  const tools = new HubTools(new HubAggregator(hub.store, hub.server.peers, "local"));
  assert.equal(JSON.parse(await tools.listSessions()).total, 1);
  const included = JSON.parse(await tools.listSessions({ includeEmpty: true, offset: 1, limit: 1 }));
  assert.equal(included.total, 3);
  assert.equal(included.sessions[0].empty, true);
  assert.equal(included.hasMore, true);
  assert.equal(JSON.parse(await tools.getSession("local:fake:empty")).session.empty, true);
});

test("Codex keeps recorded observer content and prompt time when a checkpointed rollout contains only metadata", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-empty-index-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const path = join(sessionsDir, "rollout-cached.jsonl");
  await writeFile(path, jsonl([codex({ id: "cached" }, "session_meta")]));
  const statePath = join(root, "state.sqlite");
  const index = new CursorIndex(statePath);
  index.checkpoint(path, (await stat(path)).size);
  index.append("cached", "test:codex:cached", at, { body: { type: "message", role: "user", text: "A recorded prompt" }, aliases: [] }, "observer-user");
  index.close();
  const source = new CodexSource("test", { sessionsDir, statePath, appServerUrls: [], pollMs: 60000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const meta = (await source.listSessions())[0]!;
  assert.equal(meta.empty, false);
  assert.equal(meta.lastPromptAt, at);
});
