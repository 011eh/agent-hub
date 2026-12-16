import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { claudeHookInstalled } from "../src/sources/claude/settings.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import type { SystemHealth } from "../src/model/system.ts";

test("Claude hook installation recognizes installed commands and tolerates missing or invalid settings", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-diagnostics-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "settings.json");
  assert.equal(await claudeHookInstalled(path), false);
  for (const command of [
    'node "C:\\Users\\test\\.agenthub\\bin\\claude-hook.mjs" --agenthub-claude-hook',
    'node "/home/test/.wheelhouse/bin/claude-hook.mjs" --wheelhouse-claude-hook',
    'node "/home/test/.agent-hub/bin/claude-hook.mjs" --agent-hub-claude-hook --spool hooks.jsonl',
    'node "$env:USERPROFILE/.agenthub/bin/claude-hook.mjs"',
  ]) {
    await writeFile(path, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command, async: true }] }] } }));
    assert.equal(await claudeHookInstalled(path), true, command);
  }
  for (const settings of [
    {}, { hooks: { Stop: "bad" } },
    { hooks: { Stop: [{ hooks: [{ type: "command", command: 'node "$env:USERPROFILE/.agent-hub/bin/claude-hook.mjs"' }] }] } },
    { hooks: { Stop: [{ hooks: [{ type: "command", command: 'node "/tmp/claude-hook.mjs"' }] }] } },
    { hooks: { Stop: [{ hooks: [{ type: "command", command: 'node "/tmp/other-hook.mjs" --agenthub-claude-hook' }] }] } },
  ]) {
    await writeFile(path, JSON.stringify(settings));
    assert.equal(await claudeHookInstalled(path), false);
  }
  await writeFile(path, "{");
  assert.equal(await claudeHookInstalled(path), undefined);
});

test("Claude diagnostics retain report times and expose cached sessions to authenticated clients", { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-diagnostics-"));
  let server: HubHttpServer | undefined;
  let store: HubStore | undefined;
  const procStart = String((BigInt(Date.now() - 10_000) + 11_644_473_600_000n) * 10_000n);
  let processChecks = 0;
  const source = new ClaudeSource("test", {
    homeDir: root, dataDir: join(root, "data"), spoolPath: join(root, "hooks.jsonl"), pollIntervalMs: 60_000,
    runningWindowMs: 3_600_000, processStarts: async () => { processChecks++; return { 123: procStart }; },
  });
  t.after(async () => { await server?.close(); await source.stop(); store?.close(); await rm(root, { recursive: true, force: true }); });
  await writeFile(source.options.settingsPath, JSON.stringify({ env: { SECRET: "private-env" }, hooks: {
    Stop: [{ hooks: [{ type: "command", command: 'node "/private/claude-hook.mjs" --agenthub-claude-hook' }] }],
  } }));
  await source.start(() => {});
  assert.deepEqual(source.diagnostics(), { hooks: { installed: true, lastReceivedAt: undefined }, sessions: [] });
  assert.equal(await source.reportContext({ session_id: "missing", cwd: root }), undefined);

  const at = new Date(Date.now() - 1000).toISOString();
  const later = new Date().toISOString();
  await mkdir(source.options.projectsRoot);
  await writeFile(join(source.options.projectsRoot, "running.jsonl"), JSON.stringify({ type: "custom-title", customTitle: "Diagnostic running session", timestamp: at }) + "\n");
  const records = [
    { session_id: "running", hook_event_name: "UserPromptSubmit", prompt: "Running title", agenthub_received_at: at },
    { session_id: "waiting", hook_event_name: "Notification", notification_type: "permission_prompt", message: "private-message", agenthub_received_at: at },
    { session_id: "terminal", hook_event_name: "SessionStart", agenthub_received_at: at },
    { session_id: "terminal", hook_event_name: "Stop", agenthub_received_at: at },
    { session_id: "archived", hook_event_name: "SessionEnd", agenthub_received_at: at },
    { session_id: "started", hook_event_name: "SessionStart", agenthub_received_at: later },
  ];
  await appendFile(source.options.spoolPath, records.map(record => JSON.stringify(record)).join("\n") + "\n");
  await source.refresh();
  await mkdir(join(root, "sessions"));
  await writeFile(join(root, "sessions", "123.json"), JSON.stringify({ pid: 123, procStart, sessionId: "terminal", status: "idle", kind: "cli" }));
  await source.listSessions();
  const checks = processChecks;
  const diagnostics = source.diagnostics();
  assert.equal(diagnostics.hooks.lastReceivedAt, later, "SessionStart counts even without a turn status change");
  assert.deepEqual(diagnostics.sessions, [
    { sessionId: "test:claude:running", title: "Diagnostic running session", status: "running", terminalOpen: false, loaded: false },
    { sessionId: "test:claude:waiting", title: undefined, status: "waiting_approval", terminalOpen: false, loaded: false },
    { sessionId: "test:claude:terminal", title: undefined, status: "idle", terminalOpen: true, loaded: false },
  ]);
  diagnostics.sessions.length = 0;
  assert.equal(source.diagnostics().sessions.length, 3);
  assert.equal(processChecks, checks, "diagnostics must not probe processes");

  store = new HubStore(":memory:", [source]);
  server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 10, fake: false, sources: {}, peers: [], webRoot: "web/dist", lan: { listen: "127.0.0.1:0", token: "test" } });
  const { port, lanPort } = await server.listen();
  const response = await fetch(`http://127.0.0.1:${port}/api/claude/statusline`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session_id: "running", cwd: root }) });
  assert.equal(response.status, 204);
  const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json() as SystemHealth;
  assert.deepEqual(health.claude, JSON.parse(JSON.stringify(source.diagnostics())));
  assert.deepEqual(health.codexAppServer, []);
  assert.doesNotMatch(JSON.stringify(health.claude), /private-env|private-message|claude-hook\.mjs|Running title|hooks\.jsonl/);
  const lanHealth = `http://127.0.0.1:${lanPort}/api/health`;
  assert.equal((await fetch(lanHealth)).status, 401);
  const lan = await (await fetch(lanHealth, { headers: { authorization: "Bearer test" } })).json();
  assert.deepEqual(lan.claude, health.claude);
  assert.deepEqual(lan.codexAppServer, health.codexAppServer);

  await source.stop();
  await source.start(() => {});
  assert.equal(source.diagnostics().hooks.lastReceivedAt, later);
});
