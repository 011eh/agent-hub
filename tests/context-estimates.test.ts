import "./codex-env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { claudeCacheExpiresAt, contextUsageRows } from "../web/src/contextUsage.ts";

const lines = (...records: unknown[]) => records.map(value => JSON.stringify(value)).join("\n") + "\n";
const at = (offset: number) => new Date(Date.now() - 10000 + offset * 1000).toISOString();

test("Claude estimates initialize before lazy hydration, append once and reset at compaction", async t => {
  const root = await mkdtemp(join(tmpdir(), "context-estimate-claude-"));
  const projectsRoot = join(root, "projects");
  await mkdir(projectsRoot);
  const path = join(projectsRoot, "session.jsonl");
  const user = (id: string, length: number, offset: number) => ({ type: "user", uuid: id, timestamp: at(offset), message: { content: "a".repeat(length) } });
  const answer = (id: string, offset: number) => ({ type: "assistant", uuid: id, timestamp: at(offset), message: { content: "b".repeat(80), usage: { input_tokens: 100, cache_read_input_tokens: 600, cache_creation_input_tokens: 300, output_tokens: 20 }, stop_reason: "end_turn" } });
  await writeFile(path, lines(user("first", 40, 0), answer("answer", 1)));
  const source = new ClaudeSource("test", { projectsRoot, settingsPath: join(root, "settings.json"), dataDir: join(root, "data"), spoolPath: join(root, "hooks.jsonl"), pollIntervalMs: 60000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const context = async () => (await source.listSessions())[0]!.context!;
  assert.equal((await context()).messageTokens, 30);
  assert.equal((await context()).systemToolTokens, 970);
  assert.deepEqual((await context()).usage, { input: 100, cachedInput: 600, cacheWriteInput: 300, output: 20 });
  await source.readEvents("session");
  assert.equal((await context()).messageTokens, 30);
  await appendFile(path, lines(user("next", 40, 2), answer("next-answer", 3)));
  await source.refresh();
  assert.equal((await context()).messageTokens, 60);
  await source.refresh();
  assert.equal((await context()).messageTokens, 60);
  await appendFile(path, lines({ type: "system", subtype: "compact_boundary", timestamp: at(4) }, user("post-compact", 40, 5), answer("post-answer", 6)));
  await source.refresh();
  assert.equal((await context()).messageTokens, 30);
  await source.stop(); await source.start(() => {});
  assert.equal((await context()).messageTokens, 30);
});

test("Codex estimates initialize before hydration, survive restart and reset only at compaction", async t => {
  const root = await mkdtemp(join(tmpdir(), "context-estimate-codex-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const path = join(sessionsDir, "rollout-context.jsonl");
  const message = (id: string, offset: number) => ({ type: "response_item", timestamp: at(offset), payload: { type: "message", id, role: "user", content: [{ type: "input_text", text: "a".repeat(80) }] } });
  const usage = (offset: number) => ({ type: "event_msg", timestamp: at(offset), payload: { type: "token_count", info: { model_context_window: 10000, last_token_usage: { input_tokens: 900, cached_input_tokens: 500, cache_write_input_tokens: 100, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 1000 } } } });
  await writeFile(path, lines({ type: "session_meta", timestamp: at(0), payload: { id: "session", cwd: root } }, message("first", 1), usage(2)));
  const source = new CodexSource("test", { sessionsDir, configPath: join(root, "config.toml"), statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 20 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const context = async () => (await source.listSessions())[0]!.context;
  const waitForMessages = async (expected: number) => {
    const deadline = Date.now() + 5000;
    while ((await context())?.messageTokens !== expected && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal((await context())?.messageTokens, expected);
  };
  await waitForMessages(20);
  assert.deepEqual((await context())?.usage, { input: 900, cachedInput: 500, cacheWriteInput: 100, output: 100, reasoningOutput: 20, total: 1000 });
  await source.readEvents("session");
  await waitForMessages(20);
  await appendFile(path, lines({ type: "event_msg", timestamp: at(3), payload: { type: "task_started" } }, message("second", 4), usage(5)));
  await waitForMessages(40);
  await appendFile(path, lines({ type: "compacted", timestamp: at(6), payload: { message: "summary" } }, message("third", 7), usage(8)));
  await waitForMessages(20);
  assert.equal((await context())?.systemToolTokens, 980);
  await source.stop(); await source.start(() => {});
  await waitForMessages(20);
});

test("cache expiry supports legacy context, request timestamps and invalid or absent usage", () => {
  const updatedAt = "2026-01-01T00:00:00Z";
  const context = { used: 99000, updatedAt, source: "claude_transcript" as const, usage: { cachedInput: 98000, input: 1000 } };
  assert.equal(claudeCacheExpiresAt(context), Date.parse(updatedAt) + 300000);
  assert.equal(claudeCacheExpiresAt({ ...context, updatedAt: "2026-01-01T01:00:00Z", cache: { updatedAt, ttlMs: 3600000 } }), Date.parse(updatedAt) + 3600000);
  assert.equal(claudeCacheExpiresAt({ ...context, source: "codex_rollout" }), undefined);
  assert.equal(claudeCacheExpiresAt({ ...context, usage: { input: 99000 } }), undefined);
  assert.equal(claudeCacheExpiresAt({ ...context, usage: undefined }), undefined);
  assert.equal(claudeCacheExpiresAt({ ...context, updatedAt: "bad" }), undefined);
  assert.equal(claudeCacheExpiresAt(undefined), undefined);
});

test("request bar partitions Codex subsets and excludes Claude output from input context", () => {
  const updatedAt = at(0);
  const codex = contextUsageRows({ used: 1000, updatedAt, source: "codex_rollout", usage: { input: 900, cachedInput: 500, cacheWriteInput: 100, output: 100, reasoningOutput: 20 } });
  assert.deepEqual(codex.map(row => [row.category, row.segment]), [["cached", 500], ["cacheWrite", 100], ["input", 300], ["output", 80], ["reasoning", 20]]);
  const claude = contextUsageRows({ used: 900, updatedAt, source: "claude_transcript", usage: { input: 300, cachedInput: 500, cacheWriteInput: 100, output: 100 } });
  assert.equal(claude.reduce((sum, row) => sum + row.segment, 0), 900);
  assert.equal(claude.find(row => row.category === "output")?.value, 100);
});
