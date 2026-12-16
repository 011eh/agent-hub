import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { loadConfig, validateConfig } from "../src/config.ts";
import { buildSources } from "../src/sources/index.ts";
import { defaultSessionLinksPath } from "../src/core/session-links.ts";
import { configFromFile, configDefaults } from "../src/config.ts";

test("config env overrides load the FakeSource through the adapter registry", async () => {
  const env = { AGENTHUB_CONFIG: resolve("agenthub.config.example.json") };
  const config = await loadConfig({
    ...env, AGENTHUB_MACHINE: "test-machine",
    AGENTHUB_PORT: "12345", AGENTHUB_DATABASE: ":memory:", AGENTHUB_FAKE: "true",
  });
  assert.equal(config.port, 12345);
  assert.equal(config.database, ":memory:");
  assert.deepEqual(config.allowedOrigins, ["http://localhost:5173", "http://127.0.0.1:5173"]);
  for (const allowedOrigins of ["http://localhost:5173", [null], [42]]) {
    assert.throws(() => validateConfig({ ...config, allowedOrigins } as unknown as typeof config), /allowedOrigins/);
  }
  const sources = await buildSources(config);
  assert.equal(sources.length, 1);
  assert.equal((await sources[0]!.listSessions())[0]?.sessionId, "test-machine:fake:scripted");
  await assert.rejects(loadConfig({ ...env, AGENTHUB_FAKE: "yes" }), /true or false/);
  await assert.rejects(loadConfig({ ...env, AGENTHUB_LAN_LISTEN: "0.0.0.0:4712" }), /token/);
  await assert.rejects(buildSources({ ...config, fake: false, sources: { missing: true } }), /Unknown source/);
});

test("config file with a UTF-8 BOM (Windows PowerShell 5 Set-Content) loads", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadConfig } = await import("../src/config.ts");
  const dir = await mkdtemp(join(tmpdir(), "agenthub-bom-"));
  const path = join(dir, "agenthub.config.json");
  await writeFile(path, "\uFEFF" + JSON.stringify({ machine: "bom-test", port: 0 }), "utf8");
  const config = await loadConfig({ AGENTHUB_CONFIG: path });
  assert.equal(config.machine, "bom-test");
});

test("machine icons accept built-ins and short grapheme text and reject unsafe values", () => {
  const base = configFromFile({}, {});
  for (const icon of ["desktop", "🖥️", "界", "ab😀"]) {
    assert.doesNotThrow(() => validateConfig({ ...base, machineIcon: icon }));
    assert.doesNotThrow(() => validateConfig({ ...base, peers: [{ name: "peer", url: "http://localhost", token: "x", icon }] }));
  }
  for (const icon of ["😀😀😀😀😀", "a\nb", "\u0007", " "]) {
    assert.throws(() => validateConfig({ ...base, machineIcon: icon }), /machineIcon/);
    assert.throws(() => validateConfig({ ...base, peers: [{ name: "peer", url: "http://localhost", token: "x", icon }] }), /peer icon/);
  }
});

test("directory filters load optional string arrays and reject invalid configuration", async () => {
  const config = await loadConfig({ AGENTHUB_CONFIG: resolve("agenthub.config.example.json") });
  assert.deepEqual(config.directoryFilters, { collapse: [], hide: [] });
  for (const directoryFilters of [null, [], "**", { collapse: "**" }, { hide: [1] }, { collapse: [null] }]) {
    assert.throws(() => validateConfig({ ...config, directoryFilters } as unknown as typeof config), /directoryFilters/);
  }
  assert.doesNotThrow(() => validateConfig({ ...config, directoryFilters: { hide: ["**/private/**"] } }));
});

test("sessionLinksPath defaults to the user profile, accepts an override and validates values", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const path = join(await mkdtemp(join(tmpdir(), "agenthub-link-config-")), "config.json");
  await writeFile(path, "{}");
  const config = await loadConfig({ AGENTHUB_CONFIG: path });
  assert.equal(config.sessionLinksPath, defaultSessionLinksPath());
  await writeFile(path, JSON.stringify({ sessionLinksPath: "D:/custom/links.jsonl" }));
  assert.equal((await loadConfig({ AGENTHUB_CONFIG: path })).sessionLinksPath, "D:/custom/links.jsonl");
  for (const sessionLinksPath of [null, "", "  ", 42, []]) {
    await writeFile(path, JSON.stringify({ sessionLinksPath }));
    await assert.rejects(loadConfig({ AGENTHUB_CONFIG: path }), /sessionLinksPath/);
  }
});

test("dispatch defaults and legacy LAN control settings validate", () => {
  const base = configFromFile({}, {});
  assert.deepEqual(configDefaults.dispatch, { maxConcurrent: 0, retry: 3, claudeIdleMinutes: 30, directReportMinutes: 30, codexResultCommand: 'node "$HOME/.claude/skills/cli-agents/scripts/codex-run.mjs" --wait' });
  assert.equal(base.dispatch, undefined);
  const report = configFromFile({ dispatch: { directReportMinutes: 12 } }, {});
  assert.equal(report.dispatch?.directReportMinutes, 12);
  for (const dispatch of [null, [], "x", { maxConcurrent: -1 }, { maxConcurrent: 1.5 }, { retry: -1 }, { retry: "3" }, { claudeIdleMinutes: 0 }, { claudeIdleMinutes: 1.5 }, { directReportMinutes: 0 }, { directReportMinutes: 1.5 }, { directReportMinutes: "30" }]) {
    assert.throws(() => validateConfig({ ...base, dispatch } as unknown as typeof base), /dispatch/);
  }
  for (const control of [null, [], true, { lan: "true" }, { lan: 1 }]) {
    assert.throws(() => validateConfig({ ...base, control } as unknown as typeof base), /control/);
  }
  const loaded = configFromFile({ dispatch: { maxConcurrent: 2, retry: 0, claudeIdleMinutes: 1 }, control: { lan: true } }, {});
  assert.doesNotThrow(() => validateConfig(loaded));
  assert.equal(loaded.dispatch?.maxConcurrent, 2);
  assert.equal(loaded.control?.lan, true);
  assert.equal(loaded.dispatch?.directReportMinutes, undefined);
  assert.doesNotThrow(() => validateConfig({ ...base, dispatch: { codexResultCommand: "node custom-codex-run.mjs --wait" } }));
  for (const codexResultCommand of [null, "", "  ", "line one\nline two", "x".repeat(101)]) {
    assert.throws(() => validateConfig({ ...base, dispatch: { codexResultCommand } } as unknown as typeof base), /dispatch.codexResultCommand/);
  }
  assert.doesNotThrow(() => validateConfig(configFromFile({ control: { lan: false } }, {})));
});

test("Codex dispatch approval defaults are optional and use strict policy validation", () => {
  const base = configFromFile({}, {});
  assert.equal(base.dispatch?.codex?.approvalPolicy, undefined);
  const granular = { sandbox_approval: false, rules: true, skill_approval: false, request_permissions: false, mcp_elicitations: true };
  for (const approvalPolicy of ["never", "on-request", "untrusted", { granular }]) {
    const loaded = configFromFile({ dispatch: { codex: { approvalPolicy } } } as Parameters<typeof configFromFile>[0], {});
    assert.doesNotThrow(() => validateConfig(loaded));
    assert.deepEqual(loaded.dispatch?.codex?.approvalPolicy, approvalPolicy);
  }
  for (const codex of [null, [], true, { approvalPolicy: null }, { approvalPolicy: "on-failure" }, { approvalPolicy: "ask-rules" },
    { approvalPolicy: { granular: { ...granular, extra: true } } }, { approvalPolicy: { granular: { rules: true } } }]) {
    assert.throws(() => validateConfig({ ...base, dispatch: { codex } } as unknown as typeof base), /dispatch.codex/);
  }
  assert.doesNotThrow(() => validateConfig({ ...base, dispatch: { codex: {} } }));
});

test("Codex spin action defaults to flag and accepts only flag or interrupt", () => {
  const base = configFromFile({}, {});
  assert.equal(configDefaults.codexSpinAction, "flag");
  assert.equal(base.codexSpinAction, undefined);
  assert.doesNotThrow(() => validateConfig(base));
  for (const codexSpinAction of ["flag", "interrupt"] as const) {
    const loaded = configFromFile({ codexSpinAction }, {});
    assert.equal(loaded.codexSpinAction, codexSpinAction);
    assert.doesNotThrow(() => validateConfig(loaded));
  }
  for (const codexSpinAction of [null, true, 1, [], {}, "", "cancel", "interrupt ", "FLAG"]) {
    const loaded = configFromFile({ codexSpinAction } as unknown as Parameters<typeof configFromFile>[0], {});
    assert.throws(() => validateConfig(loaded), /codexSpinAction/);
  }
});

test("Codex dispatch sandbox defaults are optional and strictly validated", () => {
  const base = configFromFile({}, {});
  assert.equal(base.dispatch?.codex?.sandbox, undefined);
  for (const sandbox of ["read-only", "workspace-write", "danger-full-access"] as const) {
    const loaded = configFromFile({ dispatch: { codex: { sandbox, approvalPolicy: "on-request" } } }, {});
    assert.doesNotThrow(() => validateConfig(loaded));
    assert.equal(loaded.dispatch?.codex?.sandbox, sandbox);
  }
  for (const sandbox of [null, [], {}, true, 1, "", "workspaceWrite", "workspace-write "]) {
    assert.throws(() => validateConfig({ ...base, dispatch: { codex: { sandbox } } } as unknown as typeof base), /dispatch.codex.sandbox/);
  }
});
