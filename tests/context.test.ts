import assert from "node:assert/strict";
import { test } from "node:test";
import { addContextText, claudeCache, claudeUsage, codexContext, contextText, contextWindow, estimateContext } from "../src/sources/context.ts";
import { validateConfig } from "../src/config.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import type { AgentSource, SessionMeta } from "../src/model/index.ts";

test("context formulas handle Codex null info and use total tokens when available", () => {
  assert.equal(codexContext(null, "2026-01-01T00:00:00Z"), undefined);
  assert.deepEqual(codexContext({ last_token_usage: { input_tokens: 142312, output_tokens: 1200, total_tokens: 143512 }, model_context_window: 475000 }, "2026-01-01T00:00:00Z"), { used: 143512, usage: { input: 142312, output: 1200, total: 143512 }, window: 475000, updatedAt: "2026-01-01T00:00:00Z", source: "codex_rollout" });
  assert.deepEqual(codexContext({ last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, modelContextWindow: null }, "2026-01-01T00:00:00Z", true)?.used, 120);
});

test("context estimates replace streamed snapshots, ignore injections and omit implausible splits", () => {
  const text = contextText("2026-01-01T00:00:00Z");
  const at = "2026-01-01T00:00:01Z";
  addContextText(text, { type: "message_delta", itemId: "answer", text: "abcd" }, at);
  addContextText(text, { type: "message", role: "assistant", itemId: "answer", text: "abcdefgh" }, at);
  addContextText(text, { type: "tool_call_update", callId: "call", outputDelta: "abcd" }, at);
  addContextText(text, { type: "tool_call_update", callId: "call", output: "abcdefgh" }, at);
  addContextText(text, { type: "message", role: "user", text: "excluded", injected: { kind: "environment", label: "context" } }, at);
  addContextText(text, { type: "message", role: "user", text: "old" }, "2025-12-31T00:00:00Z");
  assert.equal(text.characters, 16);
  assert.deepEqual(estimateContext({ used: 100, updatedAt: at }, text), { used: 100, updatedAt: at, messageTokens: 4, systemToolTokens: 96 });
  assert.deepEqual(estimateContext({ used: 4, updatedAt: at }, text), { used: 4, updatedAt: at });
});

test("Claude usage sums input caches and configuration uses the longest model prefix", () => {
  assert.equal(claudeUsage({ input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 50 }), 150);
  assert.equal(claudeUsage({ input_tokens: 100, cache_creation_input_tokens: null }), undefined);
  assert.equal(contextWindow("claude-opus-5-5-2026", { "claude-opus": 200000 }), 200000);
  assert.equal(contextWindow("claude-opus-5-5-2026", { "claude-opus": 200000, "claude-opus-5-5": 500000 }), 500000);
  assert.equal(contextWindow("other-model", {}), undefined);
});

test("Claude cache TTL follows explicit creation lifetimes and retains an observed hour on reads", () => {
  const updatedAt = "2026-01-01T00:00:00Z";
  const hour = claudeCache({ cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 0 } }, updatedAt);
  assert.deepEqual(hour, { updatedAt, ttlMs: 3600000 });
  assert.deepEqual(claudeCache({ cache_read_input_tokens: 100 }, updatedAt, hour), hour);
  assert.deepEqual(claudeCache({ cache_creation_input_tokens: 100 }, updatedAt, hour), { updatedAt, ttlMs: 300000 });
  assert.deepEqual(claudeCache({ cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 50 } }, updatedAt), { updatedAt, ttlMs: 300000 });
  assert.equal(claudeCache({ cache_read_input_tokens: 0 }, updatedAt), undefined);
  assert.equal(claudeCache({ cache_read_input_tokens: -1 }, updatedAt), undefined);
  assert.equal(claudeCache({ cache_read_input_tokens: 100 }, "invalid"), undefined);
});

test("contextWindows validates positive model windows", () => {
  const base = { machine: "test", port: 0, database: ":memory:", ringSize: 1, fake: false, sources: {}, peers: [], webRoot: "web/dist" };
  assert.deepEqual(validateConfig({ ...base, contextWindows: { "model": 100 } }).contextWindows, { model: 100 });
  assert.throws(() => validateConfig({ ...base, contextWindows: { model: 0 } }), /contextWindows/);
  for (const invalid of [null, [], "model", { "": 100 }, { " ": 100 }, { model: -1 }, { model: 1.5 }, { model: "100" }, { model: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => validateConfig({ ...base, contextWindows: invalid as unknown as Record<string, number> }), /contextWindows/);
  }
});

test("statusline endpoint publishes context in the HTTP session catalog", async () => {
  let captured: SessionMeta | undefined;
  const meta: SessionMeta = { sessionId: "local:claude:session", machine: "local", kind: "claude", nativeId: "session", status: "idle", capabilities: { liveDelta: false, status: true, control: false } };
  const source: AgentSource = { kind: "claude", capabilities: meta.capabilities, async start() {}, async stop() {}, async listSessions() { return captured ? [captured] : [meta]; }, async readEvents() { return { items: [], nextCursor: 0, hasMore: false }; }, async reportContext(payload) { const value = payload as { context_window: { context_window_size: number; current_usage: { input_tokens: number } } }; captured = { ...meta, context: { used: value.context_window.current_usage.input_tokens, window: value.context_window.context_window_size, updatedAt: new Date().toISOString(), source: "claude_statusline" } }; return captured; } };
  const store = new HubStore(":memory:", [source]); store.upsertSession(meta);
  const config = { machine: "local", port: 0, database: ":memory:", ringSize: 1, fake: false, sources: { claude: true }, peers: [], webRoot: "web/dist" };
  const server = new HubHttpServer(store, config); const { port } = await server.listen();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/claude/statusline`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session_id: "session", context_window: { context_window_size: 200000, current_usage: { input_tokens: 123 } } }) });
    assert.equal(response.status, 204);
    assert.equal(store.sessions.get(meta.sessionId)?.context?.used, 123);
  } finally { await server.close(); store.close(); }
});
