import { constants } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

async function exists(path) {
  try { await stat(path); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

async function optionalText(path) {
  try { return await readFile(path, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

async function refuseRunning(home) {
  const text = await optionalText(join(home, "hub.json"));
  if (text === undefined) return;
  let runtime;
  try { runtime = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { throw new Error(`Cannot read ${join(home, "hub.json")}. Verify that AgentHub has stopped before removing the invalid runtime file.`); }
  if (Number.isSafeInteger(runtime?.pid) && runtime.pid > 0) {
    let alive = false;
    try { process.kill(runtime.pid, 0); alive = true; }
    catch (error) { if (error.code === "EPERM") alive = true; }
    if (alive) throw new Error(`AgentHub is running (pid ${runtime.pid}). Stop it before migrating.`);
  }
  const url = runtime?.url ?? (Number.isInteger(runtime?.port) && runtime.port > 0 && runtime.port <= 65535 ? `http://127.0.0.1:${runtime.port}` : undefined);
  if (url) {
    let responds = false;
    try {
      const response = await fetch(new URL("/api/health", url), { signal: AbortSignal.timeout(1000) });
      responds = true;
      await response.body?.cancel();
    } catch { /* A stale runtime file is safe to migrate. */ }
    if (responds) throw new Error(`AgentHub is running (${url}/api/health responds). Stop it before migrating.`);
  }
}

// Walk JSON tokens to edit only hook command values while retaining all other bytes.
function rewriteClaudeSettings(text) {
  JSON.parse(text.replace(/^\uFEFF/, ""));
  const tokens = [...text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]:,]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)];
  const edits = [];
  let index = 0;
  function visit(path) {
    const token = tokens[index++];
    if (token[0] === "{") {
      while (tokens[index][0] !== "}") {
        const key = JSON.parse(tokens[index++][0]);
        index++; // colon
        visit([...path, key]);
        if (tokens[index][0] === ",") index++;
      }
      index++;
    } else if (token[0] === "[") {
      let item = 0;
      while (tokens[index][0] !== "]") {
        visit([...path, item++]);
        if (tokens[index][0] === ",") index++;
      }
      index++;
    } else if (token[0].startsWith('"') && path[0] === "hooks" && path.at(-1) === "command") {
      const before = JSON.parse(token[0]);
      if (!/(?:^|[\\/])claude-hook\.mjs"?\s+--(?:agenthub|wheelhouse|agent-hub)-claude-hook(?:\s|$)/.test(before)) return;
      const after = before.replace(/([\\/])\.(?:wheelhouse|agent-hub)([\\/])bin([\\/])/g, "$1.agenthub$2bin$3")
        .replace(/--(?:wheelhouse|agent-hub)-claude-hook\b/g, "--agenthub-claude-hook");
      if (before !== after) edits.push({ start: token.index, end: token.index + token[0].length, text: JSON.stringify(after) });
    }
  }
  visit([]);
  for (const edit of edits.reverse()) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  return text;
}

async function replaceFile(action, backup) {
  if (await readFile(action.path, "utf8") !== action.before) throw new Error(`${action.path} changed during migration. Retry.`);
  if (backup) {
    const backupPath = `${action.path}.agenthub-backup-${Date.now()}-${randomUUID()}`;
    await copyFile(action.path, backupPath, constants.COPYFILE_EXCL);
    console.log(`Backup ${backupPath}`);
  }
  const temporary = `${action.path}.agenthub-tmp-${randomUUID()}`;
  try {
    const mode = (await stat(action.path)).mode;
    await writeFile(temporary, action.after, { flag: "wx", mode });
    if (await readFile(action.path, "utf8") !== action.before) throw new Error(`${action.path} changed during migration. Retry.`);
    await rename(temporary, action.path);
  } finally { await rm(temporary, { force: true }); }
}

export async function migrate(args = process.argv.slice(2)) {
  const options = {
    home: join(homedir(), ".agenthub"), "legacy-home": undefined, project: process.cwd(),
    "claude-settings": join(homedir(), ".claude", "settings.json"), "codex-config": join(homedir(), ".codex", "config.toml"),
  };
  let apply = false;
  let dryRun = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--apply") apply = true;
    else if (argument === "--dry-run") dryRun = true;
    else if (Object.hasOwn(options, argument.slice(2)) && argument.startsWith("--")) {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`${argument} requires a path`);
      options[argument.slice(2)] = resolve(value);
    } else throw new Error(`Unknown argument ${argument}`);
  }
  if (apply && dryRun) throw new Error("Choose --dry-run or --apply");
  const home = resolve(options.home);
  const legacyHomes = options["legacy-home"] ? [options["legacy-home"]] : [join(homedir(), ".wheelhouse"), join(homedir(), ".agent-hub")];
  const existingHomes = [];
  for (const path of legacyHomes) if (await exists(path)) existingHomes.push(path);
  if (existingHomes.length > 1) throw new Error("Both legacy homes exist. Choose --legacy-home before migrating.");
  const legacyHome = resolve(existingHomes[0] ?? legacyHomes[0]);
  const between = relative(legacyHome, home);
  const reverse = relative(home, legacyHome);
  if (!between || (!between.startsWith(`..${sep}`) && between !== ".." && !isAbsolute(between)) ||
    (!reverse.startsWith(`..${sep}`) && reverse !== ".." && !isAbsolute(reverse))) {
    throw new Error("The home and legacy home must be separate directories without nesting.");
  }
  await refuseRunning(legacyHome);
  await refuseRunning(home);

  const moves = [];
  const edits = [];
  const moveHome = await exists(legacyHome);
  if (moveHome) {
    if (await exists(home) && (await readdir(home)).length) throw new Error(`Target home ${home} is non-empty. Migration refused.`);
    moves.push({ from: legacyHome, to: home, home: true });
  }
  const newConfig = join(options.project, "agenthub.config.json");
  const existingConfigs = [];
  for (const name of ["agenthub.config.json", "wheelhouse.config.json", "agent-hub.config.json"]) {
    const path = join(options.project, name);
    if (await exists(path)) existingConfigs.push(path);
  }
  if (existingConfigs.length > 1) throw new Error(`Multiple configuration files exist: ${existingConfigs.join(", ")}. Resolve the conflict before migrating.`);
  const configSource = existingConfigs[0] ?? newConfig;
  const renameConfig = configSource !== newConfig;
  const configText = await optionalText(configSource);
  if (configText !== undefined) {
    const config = JSON.parse(configText.replace(/^\uFEFF/, ""));
    if (["data/wheelhouse.sqlite", "data/agent-hub.sqlite"].includes(config?.database)) {
      for (const suffix of ["", "-wal", "-shm"]) {
        const from = join(options.project, `${config.database}${suffix}`);
        const to = join(options.project, `data/agenthub.sqlite${suffix}`);
        if (await exists(from)) moves.push({ from, to });
      }
      const after = JSON.stringify({ ...config, database: "data/agenthub.sqlite" }, null, 2) + "\n";
      edits.push({ path: configSource, before: configText, after });
    }
  }
  if (renameConfig) moves.push({ from: configSource, to: newConfig });
  for (const move of moves) {
    if (!move.home && await exists(move.to)) throw new Error(`Target ${move.to} already exists. Migration refused.`);
  }
  for (const [path, rewrite] of [
    [options["claude-settings"], rewriteClaudeSettings],
    [options["codex-config"], text => {
      const names = new Set([...text.matchAll(/^[ \t]*\[mcp_servers\.(agenthub|wheelhouse|agent-hub)(?=[.\]])/gm)].map(match => match[1]));
      if (names.size > 1) throw new Error("Codex has conflicting AgentHub MCP tables. Resolve the conflict before migrating.");
      return text.replace(/^([ \t]*\[mcp_servers\.)(?:wheelhouse|agent-hub)(?=[.\]])/gm, "$1agenthub");
    }],
  ]) {
    const before = await optionalText(path);
    if (before === undefined) continue;
    const after = rewrite(before);
    if (after !== before) {
      edits.push({ path, before, after, backup: true });
    }
  }

  console.log(apply ? "Applying AgentHub migration." : "Dry run. Add --apply to perform these actions.");
  for (const move of moves) console.log(`Move ${move.from} -> ${move.to}`);
  for (const edit of edits) console.log(`Rewrite ${edit.path}${edit.backup ? " (timestamped backup first)" : ""}`);
  if (!moves.length && !edits.length) console.log("No changes needed.");
  if (apply) {
    // Recheck immediately before writes in case a hub started during preflight.
    await refuseRunning(legacyHome);
    await refuseRunning(home);
    const undo = [];
    try {
      for (const edit of edits) {
        await replaceFile(edit, edit.backup);
        undo.push(() => replaceFile({ ...edit, before: edit.after, after: edit.before }, false));
      }
      for (const move of moves) {
        if (move.home && await exists(move.to)) {
          await rmdir(move.to); // Fails if another process populated the target.
          undo.push(() => mkdir(move.to));
        } else if (await exists(move.to)) throw new Error(`Target ${move.to} appeared during migration. Retry.`);
        await mkdir(dirname(move.to), { recursive: true });
        await rename(move.from, move.to);
        undo.push(() => rename(move.to, move.from));
      }
    } catch (error) {
      const failures = [];
      for (const revert of undo.reverse()) {
        try { await revert(); } catch (failure) { failures.push(failure.message); }
      }
      throw new Error(`${error.message}${failures.length ? ` Rollback needs attention: ${failures.join(". ")}` : " Changes rolled back."}`);
    }
  }
  console.log("Redeploy bin scripts with node scripts/setup-hook.mjs");
  console.log("Update Claude's user MCP registration with these commands (use your local MCP URL).");
  console.log("claude mcp remove agent-hub -s user");
  console.log("claude mcp remove wheelhouse -s user");
  console.log("claude mcp add --scope user --transport http agenthub <url>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  migrate().catch(error => { console.error(error.message); process.exitCode = 1; });
}
