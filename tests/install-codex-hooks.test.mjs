import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hookEvents, mergeSettings, settingsPath } from "../scripts/install-codex-hooks.mjs";

const definitions = JSON.parse(await readFile(new URL("../codex/hooks.json", import.meta.url), "utf8"));
const reporterCommand = 'node "C:\\Users\\tester\\.agenthub\\bin\\codex-hook.mjs" --agenthub-codex-hook';
const ownHook = { type: "command", command: reporterCommand, async: true, timeout: 2 };

test("installer adds every reporter while preserving existing settings and hooks", () => {
  const existingGuard = { type: "command", command: "guard.js", timeout: 10 };
  const foreign = { type: "command", command: "other-tool.js", async: true };
  const settings = { theme: "dark", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [existingGuard] }, { hooks: [foreign] }] } };

  const installed = mergeSettings(settings, definitions, { scriptPath: "C:/Users/tester/.agenthub/bin/codex-hook.mjs" });
  assert.equal(installed.theme, "dark");
  assert.deepEqual(installed.hooks.PreToolUse[0].hooks, [existingGuard]);
  assert.deepEqual(installed.hooks.PreToolUse[1].hooks, [foreign]);
  for (const event of hookEvents) assert.equal(installed.hooks[event].flatMap(entry => entry.hooks).filter(hook => hook.command.includes("--agenthub-codex-hook")).length, 1);
  assert.deepEqual(installed.hooks.PreToolUse[2].hooks, [ownHook]);
  assert.deepEqual(mergeSettings(installed, definitions, { scriptPath: "C:/Users/tester/.agenthub/bin/codex-hook.mjs" }), installed);
});

test("installer updates its prior registration and preserves co-located handlers", () => {
  const foreign = { type: "command", command: "foreign" };
  const old = { type: "command", command: 'node "C:/old/.codex/hooks/agenthub-hook.mjs"', async: true, timeout: 2 };
  const settings = { hooks: { Stop: [{ hooks: [foreign, old] }] } };
  const installed = mergeSettings(settings, definitions, { scriptPath: "C:/Users/tester/.agenthub/bin/codex-hook.mjs" });

  assert.deepEqual(installed.hooks.Stop, [{ hooks: [foreign, ownHook] }]);
});

test("installer corrects async SessionEnd registrations for Codex compatibility", () => {
  const settings = { hooks: { SessionEnd: [{ hooks: [ownHook] }] } };
  const installed = mergeSettings(settings, definitions, { scriptPath: "C:/Users/tester/.agenthub/bin/codex-hook.mjs" });

  assert.deepEqual(installed.hooks.SessionEnd, [{ hooks: [{ ...ownHook, async: false }] }]);
  assert.deepEqual(installed.hooks.SessionStart, [{ hooks: [ownHook] }]);
});

test("uninstall removes only AgentHub handlers and keeps foreign hooks", () => {
  const foreign = { type: "command", command: "foreign" };
  const settings = { hooks: {
    Stop: [{ hooks: [foreign, ownHook] }],
    SessionEnd: [{ hooks: [ownHook] }],
  } };
  const uninstalled = mergeSettings(settings, definitions, { uninstall: true });

  assert.deepEqual(uninstalled, { hooks: { Stop: [{ hooks: [foreign] }] } });
});

test("settings path follows CODEX_HOME and otherwise uses the user's Codex directory", () => {
  assert.equal(settingsPath({ CODEX_HOME: "D:/codex-home" }, "C:/Users/tester"), join("D:/codex-home", "hooks.json"));
  assert.equal(settingsPath({}, "C:/Users/tester"), join("C:/Users/tester", ".codex", "hooks.json"));
});

