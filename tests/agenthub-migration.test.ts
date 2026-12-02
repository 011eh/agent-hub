import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const execute = promisify(execFile);
const script = resolve("scripts/migrate-to-agenthub.mjs");

async function fixture(t: TestContext, legacyName: "agent-hub" | "wheelhouse") {
  const root = await mkdtemp(join(tmpdir(), "agenthub-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = {
    home: join(root, ".agenthub"), "legacy-home": join(root, "." + legacyName), project: join(root, "project"),
    "claude-settings": join(root, "claude", "settings.json"), "codex-config": join(root, "codex", "config.toml"),
  };
  await mkdir(join(paths["legacy-home"], "bin"), { recursive: true });
  await mkdir(join(paths["legacy-home"], "spool"));
  await writeFile(join(paths["legacy-home"], "bin", "claude-hook.mjs"), "// redeploy with setup-hook\n");
  await writeFile(join(paths["legacy-home"], "spool", "claude-hooks.jsonl"), "spool-data\n");
  await writeFile(join(paths["legacy-home"], "session-links.jsonl"), "links\n");
  await mkdir(join(paths.project, "data"), { recursive: true });
  const config = { machine: "migration-test", database: `data/${legacyName}.sqlite`, sources: { claude: { enabled: true } } };
  await writeFile(join(paths.project, `${legacyName}.config.json`), JSON.stringify(config, null, 2));
  for (const suffix of ["", "-wal", "-shm"]) await writeFile(join(paths.project, `${config.database}${suffix}`), `database${suffix}`);
  await writeFile(join(paths.project, "data", "keep.sqlite"), "other-data");
  await mkdir(join(root, "claude"));
  const settings = {
    env: { ORIGINAL_PATH: `/home/test/.${legacyName}/bin/keep.mjs` },
    command: `node /home/test/.${legacyName}/bin/unrelated.mjs`,
    hooks: { Stop: [{ matcher: "", hooks: [
      { type: "command", command: `node "C:/Users/test/.${legacyName}/bin/claude-hook.mjs" --${legacyName}-claude-hook`, async: true },
      { type: "command", command: `node "C:\\Users\\test\\.${legacyName}\\bin\\claude-hook.mjs" --${legacyName}-claude-hook` },
      { type: "command", command: "echo foreign" },
    ] }] },
  };
  const claudeText = JSON.stringify(settings, null, 4).replace(/\n/g, "\r\n") + "\r\n";
  await writeFile(paths["claude-settings"], claudeText);
  await mkdir(join(root, "codex"));
  const codexText = `# keep comment\r\n[mcp_servers.${legacyName}] # local hub\r\nurl = "http://127.0.0.1:4711/mcp"\r\n\r\n[mcp_servers.${legacyName}.http_headers]\r\n"X-Test" = "retained"\r\n\r\n[projects.'D:\\other_projects\\agent-hub']\r\ntrust_level = "trusted"\r\n`;
  await writeFile(paths["codex-config"], codexText);
  const args = Object.entries(paths).flatMap(([key, value]) => [`--${key}`, value]);
  const discoveryArgs = Object.entries(paths).filter(([key]) => key !== "legacy-home").flatMap(([key, value]) => [`--${key}`, value]);
  return { root, paths, config, settings, claudeText, codexText,
    run: (...extra: string[]) => execute(process.execPath, [script, ...args, ...extra], { windowsHide: true, timeout: 15000 }),
    discover: (...extra: string[]) => execute(process.execPath, [script, ...discoveryArgs, ...extra], {
      windowsHide: true, timeout: 15000, env: { ...process.env, HOME: root, USERPROFILE: root },
    }),
  };
}

async function snapshot(root: string) {
  const entries = await readdir(root, { recursive: true });
  const files: Record<string, string> = {};
  for (const entry of entries.sort()) {
    const path = join(root, entry);
    files[entry] = (await stat(path)).isFile() ? await readFile(path, "utf8") : "directory";
  }
  return files;
}

for (const legacyName of ["agent-hub", "wheelhouse"] as const) {
test(`${legacyName} migration dry run describes changes and follow-up commands without writing`, async t => {
  const f = await fixture(t, legacyName);
  const before = await snapshot(f.root);
  const result = await f.run();
  assert.match(result.stdout, /Dry run/);
  assert.match(result.stdout, new RegExp(`Move .*${legacyName}.*agenthub`));
  assert.match(result.stdout, /node scripts\/setup-hook\.mjs/);
  assert.match(result.stdout, /claude mcp remove agent-hub -s user/);
  assert.match(result.stdout, /claude mcp remove wheelhouse -s user/);
  assert.match(result.stdout, /claude mcp add --scope user --transport http agenthub <url>/);
  assert.deepEqual(await snapshot(f.root), before);
});

test(`${legacyName} migration apply moves the home, config and database siblings, and preserves unrelated content`, async t => {
  const f = await fixture(t, legacyName);
  await mkdir(f.paths.home); // An existing empty target is supported.
  await f.run("--apply");
  await assert.rejects(stat(f.paths["legacy-home"]), /ENOENT/);
  assert.equal(await readFile(join(f.paths.home, "session-links.jsonl"), "utf8"), "links\n");
  assert.equal(await readFile(join(f.paths.home, "spool", "claude-hooks.jsonl"), "utf8"), "spool-data\n");
  assert.equal(await readFile(join(f.paths.home, "bin", "claude-hook.mjs"), "utf8"), "// redeploy with setup-hook\n");
  await assert.rejects(stat(join(f.paths.project, `${legacyName}.config.json`)), /ENOENT/);
  assert.deepEqual(JSON.parse(await readFile(join(f.paths.project, "agenthub.config.json"), "utf8")), { ...f.config, database: "data/agenthub.sqlite" });
  for (const suffix of ["", "-wal", "-shm"]) {
    assert.equal(await readFile(join(f.paths.project, `data/agenthub.sqlite${suffix}`), "utf8"), `database${suffix}`);
    await assert.rejects(stat(join(f.paths.project, `${f.config.database}${suffix}`)), /ENOENT/);
  }
  assert.equal(await readFile(join(f.paths.project, "data", "keep.sqlite"), "utf8"), "other-data");
  const afterClaude = await readFile(f.paths["claude-settings"], "utf8");
  const expected = structuredClone(f.settings);
  for (const hook of expected.hooks.Stop[0]!.hooks) hook.command = hook.command.replace(`.${legacyName}`, ".agenthub").replace(`--${legacyName}-claude-hook`, "--agenthub-claude-hook");
  assert.equal(afterClaude, JSON.stringify(expected, null, 4).replace(/\n/g, "\r\n") + "\r\n");
  assert.equal(await readFile(f.paths["codex-config"], "utf8"), f.codexText.replaceAll(`[mcp_servers.${legacyName}`, "[mcp_servers.agenthub"));
  for (const [directory, original] of [["claude", f.claudeText], ["codex", f.codexText]]) {
    const backups = (await readdir(join(f.root, directory!))).filter(name => name.includes(".agenthub-backup-"));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(f.root, directory!, backups[0]!), "utf8"), original);
  }
  const beforeRetry = await snapshot(f.root);
  assert.match((await f.run("--apply")).stdout, /No changes needed/);
  assert.deepEqual(await snapshot(f.root), beforeRetry);
});

test(`${legacyName} migration refuses a non-empty target home before modifying any files`, async t => {
  const f = await fixture(t, legacyName);
  await mkdir(f.paths.home);
  await writeFile(join(f.paths.home, "existing"), "keep");
  const before = await snapshot(f.root);
  await assert.rejects(f.run("--apply"), /non-empty/);
  assert.deepEqual(await snapshot(f.root), before);
});

test(`${legacyName} migration refuses a live legacy pid in dry-run and apply modes`, async t => {
  const f = await fixture(t, legacyName);
  await writeFile(join(f.paths["legacy-home"], "hub.json"), JSON.stringify({ pid: process.pid }));
  const before = await snapshot(f.root);
  for (const args of [[], ["--apply"]]) await assert.rejects(f.run(...args), /running \(pid/);
  assert.deepEqual(await snapshot(f.root), before);
});

test(`${legacyName} migration refuses a responding health URL even with a stale pid`, async t => {
  const f = await fixture(t, legacyName);
  const server = createServer((request, response) => {
    assert.equal(request.url, "/api/health");
    response.end('{"ok":true}');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  await writeFile(join(f.paths["legacy-home"], "hub.json"), JSON.stringify({ pid: -1, port }));
  const before = await snapshot(f.root);
  await assert.rejects(f.run("--apply"), /health responds/);
  assert.deepEqual(await snapshot(f.root), before);
});

test(`${legacyName} migration leaves custom database paths and their files intact`, async t => {
  const f = await fixture(t, legacyName);
  await writeFile(join(f.paths.project, `${legacyName}.config.json`), JSON.stringify({ database: "data/custom.sqlite" }));
  await f.run("--apply");
  assert.equal(JSON.parse(await readFile(join(f.paths.project, "agenthub.config.json"), "utf8")).database, "data/custom.sqlite");
  assert.equal(await readFile(join(f.paths.project, f.config.database), "utf8"), "database");
});

test(`${legacyName} migration discovers the legacy home by default`, async t => {
  const f = await fixture(t, legacyName);
  await f.discover("--apply");
  assert.equal(await readFile(join(f.paths.home, "session-links.jsonl"), "utf8"), "links\n");
  await assert.rejects(stat(f.paths["legacy-home"]), /ENOENT/);
});

test(`${legacyName} migration refuses conflicting config and MCP files without writing`, async t => {
  for (const conflict of ["config", "mcp"] as const) {
    const f = await fixture(t, legacyName);
    if (conflict === "config") await writeFile(join(f.paths.project, "agenthub.config.json"), "{}");
    else await writeFile(f.paths["codex-config"], f.codexText + '\r\n[mcp_servers.agenthub]\r\nurl = "http://127.0.0.1:2/mcp"\r\n');
    const before = await snapshot(f.root);
    await assert.rejects(f.run("--apply"), /conflict/);
    assert.deepEqual(await snapshot(f.root), before);
  }
});

test(`${legacyName} migration refuses database destination collisions without writing`, async t => {
  for (const suffix of ["", "-wal", "-shm"]) {
    const f = await fixture(t, legacyName);
    await writeFile(join(f.paths.project, `data/agenthub.sqlite${suffix}`), "keep");
    const before = await snapshot(f.root);
    await assert.rejects(f.run("--apply"), /already exists/);
    assert.deepEqual(await snapshot(f.root), before);
  }
});
}
