import "./codex-env.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { accountLimits, claudeDetails, codexDetails, codexProviders, providerHost } from "../src/sources/details.ts";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { config } from "./helpers.ts";

const at = "2026-11-28T08:00:00.000Z";
const report = { session_id: "known", model: { id: "proxy/custom-model", display_name: "Custom Model" }, version: "2.1.4", output_style: { name: "concise" },
  cost: { total_cost_usd: 1.234, total_duration_ms: 3723000, total_api_duration_ms: 123000, total_lines_added: 42, total_lines_removed: 12 },
  exceeds_200k_tokens: false, workspace: { current_dir: "C:/work/project" },
  context_window: { context_window_size: 200000, current_usage: { input_tokens: 10000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300, output_tokens: 100 }, total_input_tokens: 123000, total_output_tokens: 4567 },
  rate_limits: { five_hour: { used_percentage: 25, resets_at: 1806409800 }, seven_day: { used_percentage: 62.5, resets_at: 1807000000 } } };

test("details parsers validate optional fields, clamp numbers and preserve proxy model names", () => {
  const details = claudeDetails(report, at)!;
  assert.deepEqual(details.model, { id: "proxy/custom-model", displayName: "Custom Model" });
  assert.equal(details.costUsd, 1.234);
  assert.deepEqual(details.tokens, { input: 123000, output: 4567, total: 127567 });
  assert.deepEqual(details.lastRequestTokens, { input: 10000, cachedInput: 2000, cacheWriteInput: 300, output: 100 });
  assert.equal(details.exceeds200kTokens, false);
  assert.equal(claudeDetails({}, at), undefined);
  assert.equal(claudeDetails({ model: [], cost: { total_cost_usd: "5", total_duration_ms: Infinity }, unknown: "ignored" }, at), undefined);
  assert.deepEqual(claudeDetails({ cost: { total_cost_usd: -2, total_lines_added: 1e30, total_lines_removed: 1.8 } }, at), { costUsd: 0, linesAdded: Number.MAX_SAFE_INTEGER, linesRemoved: 1, updatedAt: at });
  assert.equal(codexDetails("token_count", { info: null }, at), undefined);
  assert.equal(codexDetails("turn_context", { model: 123, effort: {}, approval_policy: [], sandbox: false }, at), undefined);
  assert.deepEqual(codexDetails("token_count", { total: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1, totalTokens: 13 }, last: { totalTokens: 4 }, modelContextWindow: 200000 }, at, true), { tokens: { input: 10, cachedInput: 2, output: 3, reasoningOutput: 1, total: 13 }, lastRequestTokens: { total: 4 }, contextWindow: 200000, updatedAt: at });
});

test("provider endpoints expose only host and port, and TOML resolves quoted provider sections", async t => {
  assert.equal(providerHost("http://user:secret@127.0.0.1:8317/v1?api_key=secret#token"), "127.0.0.1:8317");
  assert.equal(providerHost("https://user:password@[::1]:9443/path"), "[::1]:9443");
  for (const value of [null, 4, {}, "garbage", "file:///secret", "javascript:secret"]) assert.equal(providerHost(value), undefined);
  const root = await mkdtemp(join(tmpdir(), "hub-provider-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "config.toml");
  await writeFile(path, `model_provider = 'custom.proxy'\n[model_providers."custom.proxy"]\nbase_url = 'https://u:p@proxy.example:9443/v1?token=secret' # comment\nhttp_headers = { Authorization = "secret" }\n`);
  assert.deepEqual(await codexProviders(path), { id: "custom.proxy", hosts: { "custom.proxy": "proxy.example:9443" } });
  assert.deepEqual(await codexProviders(join(root, "absent")), { hosts: {} });
});

test("rate limits require reported non-null windows and percentages, and normalize resets", () => {
  for (const value of [undefined, null, {}, { primary: null, secondary: null }, { primary: { used_percent: 0, window_minutes: 0 } }, { primary: { used_percent: "20", window_minutes: 300 } }]) {
    const limits = accountLimits(value, "test", "codex", at);
    assert.equal(limits.primary, undefined);
    assert.equal(limits.secondary, undefined);
  }
  const limits = accountLimits({ primary: { used_percent: 130, window_minutes: 300, resets_in_seconds: 60 }, secondary: { used_percent: -5, window_minutes: 10080, resets_at: 1806409800 } }, "test", "codex", at);
  assert.deepEqual(limits.primary, { usedPercent: 100, windowMinutes: 300, resetsAt: "2026-11-28T08:01:00.000Z" });
  assert.equal(limits.secondary?.usedPercent, 0);
  const claude = accountLimits(report.rate_limits, "test", "claude", at);
  assert.equal(claude.primary?.windowMinutes, 300);
  assert.equal(claude.secondary?.windowMinutes, 10080);
});

test("Claude details and account limits persist, omit secrets and ignore unknown sessions", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-details-claude-"));
  const projectsRoot = join(root, "projects");
  await mkdir(projectsRoot);
  await writeFile(join(projectsRoot, "known.jsonl"), JSON.stringify({ type: "user", uuid: "u", timestamp: at, message: { content: "hello" } }) + "\n");
  const settingsPath = join(root, "settings.json");
  await writeFile(settingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://user:SECRET@127.0.0.1:8317/v1?key=SECRET", ANTHROPIC_API_KEY: "SECRET" } }));
  const options = { projectsRoot, dataDir: join(root, "data"), spoolPath: join(root, "spool"), settingsPath, pollIntervalMs: 60000 };
  let source = new ClaudeSource("test", options);
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal(await source.reportContext({ ...report, session_id: "unknown" }), undefined);
  assert.equal((await source.listSessions()).length, 1);
  const meta = await source.reportContext(report);
  assert.deepEqual(meta?.details?.provider, { id: "anthropic", host: "127.0.0.1:8317" });
  assert.equal(meta?.context?.used, 12300);
  assert.equal(meta?.cwd, "C:/work/project");
  assert.equal(source.accountLimits()?.primary?.usedPercent, 25);
  await source.reportContext({ session_id: "known", version: "2.1.5" });
  await source.stop();
  source = new ClaudeSource("test", options);
  await source.start(() => {});
  const restored = (await source.listSessions())[0]!;
  assert.equal(restored.details?.clientVersion, "2.1.5");
  assert.equal(restored.details?.costUsd, 1.234);
  assert.equal(restored.context?.window, 200000);
  assert.equal(source.accountLimits()?.secondary?.usedPercent, 62.5);
  const db = new DatabaseSync(join(root, "data", "claude.sqlite"), { readOnly: true });
  try { assert.doesNotMatch(JSON.stringify(db.prepare("SELECT body FROM sessions").all()), /SECRET|base_url|api_key|http_headers/i); } finally { db.close(); }
  const fiveHour = async (used_percentage: number, resets_at: number) => {
    await source.reportContext({ ...report, rate_limits: { five_hour: { used_percentage, resets_at } } });
    return source.accountLimits()?.primary?.usedPercent;
  };
  assert.equal(await fiveHour(40, 1806409800), 40);
  assert.equal(await fiveHour(30, 1806409800), 40, "an idle terminal cannot lower usage within a window");
  assert.equal(await fiveHour(90, 1806391800), 40, "an expired window is ignored");
  assert.equal(await fiveHour(5, 1806427800), 5, "a new window starts over");
});

test("Codex rollout fixture provides parity, keeps null quota empty and follows appended totals", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-details-codex-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const path = join(sessionsDir, "rollout-details.jsonl");
  await copyFile(resolve("tests/fixtures/codex/rollout-details.jsonl"), path);
  const configPath = join(root, "config.toml");
  await writeFile(configPath, `model_provider = "codex"\n[model_providers.codex]\nbase_url = "http://u:SECRET@127.0.0.1:8317/v1?key=SECRET"\n`);
  let source = new CodexSource("test", { sessionsDir, configPath, statePath: join(root, "codex.sqlite"), appServerUrls: [], pollMs: 60000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const details = (await source.listSessions())[0]!.details!;
  assert.equal(details.model?.id, "proxy-model/custom-v2");
  assert.equal(details.effort, "high");
  assert.equal(details.approvalPolicy, "on-request");
  assert.equal(details.sandbox, "workspace-write");
  assert.equal(details.clientVersion, "0.77.0");
  assert.equal(details.originator, "codex_cli_rs");
  assert.equal(details.source, "cli");
  assert.deepEqual(details.provider, { id: "codex", host: "127.0.0.1:8317" });
  assert.deepEqual(details.tokens, { input: 1250000, cachedInput: 900000, cacheWriteInput: 1000, output: 12000, reasoningOutput: 5000, total: 1262000 });
  assert.equal(details.lastRequestTokens?.total, 92000);
  assert.equal(details.contextWindow, 200000);
  assert.equal(details.durationMs, 62000);
  assert.equal(details.costUsd, undefined);
  assert.equal(source.accountLimits()?.primary, undefined);
  assert.equal(source.accountLimits()?.secondary, undefined);
  assert.doesNotMatch(JSON.stringify(details), /SECRET|base_url|api_key/i);
  await appendFile(path, JSON.stringify({ timestamp: "2026-11-28T08:02:00.000Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 1300000 } }, rate_limits: { primary: { used_percent: 20, window_minutes: 300 } } } }) + "\n");
  // The source polls every minute in production. Discovery is private by design.
  await source.stop();
  source = new CodexSource("test", { sessionsDir, configPath, statePath: join(root, "codex.sqlite"), appServerUrls: [], pollMs: 60000 });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]!.details?.tokens?.total, 1300000);
  assert.equal(source.accountLimits()?.primary?.usedPercent, 20);
  await source.stop();
  source = new CodexSource("test", { sessionsDir, configPath, statePath: join(root, "codex.sqlite"), appServerUrls: [], pollMs: 60000 });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]!.details?.tokens?.total, 1300000);
  assert.equal(source.accountLimits()?.primary?.usedPercent, 20);
});

test("limits API keeps accounts separate from sessions and aggregates authenticated peers", async t => {
  const limits = accountLimits(report.rate_limits, "remote", "claude", at);
  const source = { kind: "claude", capabilities: { status: true, liveDelta: false, control: false }, accountLimits: () => limits, async start() {}, async stop() {}, async listSessions() { return []; }, async readEvents() { return { items: [], nextCursor: 0, hasMore: false }; } };
  const store = new HubStore(":memory:", [source]);
  const remote = new HubHttpServer(store, config({ machine: "remote", fake: false }));
  const { port } = await remote.listen();
  const viewerStore = new HubStore(":memory:", []);
  const viewer = new HubHttpServer(viewerStore, config({ machine: "viewer", fake: false, peers: [{ name: "remote", url: `http://127.0.0.1:${port}`, token: "token" }] }));
  const viewerPort = (await viewer.listen()).port;
  t.after(async () => { await viewer.close(); viewerStore.close(); await remote.close(); store.close(); });
  const response = await fetch(`http://127.0.0.1:${viewerPort}/api/limits`).then(value => value.json());
  assert.deepEqual(response, [JSON.parse(JSON.stringify(limits))]);
  assert.deepEqual(await fetch(`http://127.0.0.1:${viewerPort}/api/limits?local=1`).then(value => value.json()), []);
});
