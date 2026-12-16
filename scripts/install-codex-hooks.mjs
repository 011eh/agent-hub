import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { agenthubHome } from "../src/home.ts";

export const hookEvents = [
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse",
  "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "Stop", "Interrupt", "SessionEnd",
];

export function codexHome(env = process.env, userHome = homedir()) {
  return env.CODEX_HOME || join(userHome, ".codex");
}

export function settingsPath(env = process.env, userHome = homedir()) {
  return join(codexHome(env, userHome), "hooks.json");
}

export function hookCommand(scriptPath) {
  return `node "${resolve(scriptPath)}" --agenthub-codex-hook`;
}

function ownHook(hook) {
  return hook?.type === "command" && typeof hook.command === "string" &&
    (hook.command.includes("--agenthub-codex-hook") || /(?:^|[\\/])agenthub-hook\.mjs(?:"|\s|$)/.test(hook.command));
}

function hookEntries(settings, event) {
  const hooks = settings.hooks ?? {};
  if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Error(`hooks.${event} must be an array`);
  return hooks[event] ?? [];
}

function removeOwnHandlers(entries) {
  let changed = false;
  const remaining = entries.flatMap(entry => {
    if (!Array.isArray(entry?.hooks) || !entry.hooks.some(ownHook)) return [entry];
    changed = true;
    const hooks = entry.hooks.filter(hook => !ownHook(hook));
    return hooks.length ? [{ ...entry, hooks }] : [];
  });
  return { entries: remaining, changed };
}

function installHandlers(entries, desired) {
  let updated = false;
  let found = false;
  const result = [];
  for (const entry of entries) {
    if (!Array.isArray(entry?.hooks) || !entry.hooks.some(ownHook)) {
      result.push(entry);
      continue;
    }
    if (!found) {
      found = true;
      const hooks = entry.hooks.map(hook => {
        if (!ownHook(hook)) return hook;
        if (updated) return undefined;
        updated = true;
        return desired;
      }).filter(Boolean);
      result.push({ ...entry, hooks });
      continue;
    }
    const hooks = entry.hooks.filter(hook => !ownHook(hook));
    if (hooks.length) result.push({ ...entry, hooks });
  }
  if (!found) result.push({ hooks: [desired] });
  return result;
}

export function mergeSettings(settings, definitions, { uninstall = false, scriptPath } = {}) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Codex hooks settings must be an object");
  if (!definitions || typeof definitions !== "object" || !definitions.hooks || typeof definitions.hooks !== "object" || Array.isArray(definitions.hooks)) {
    throw new Error("AgentHub hook definitions must contain a hooks object");
  }
  const next = structuredClone(settings);
  if (next.hooks !== undefined && (!next.hooks || typeof next.hooks !== "object" || Array.isArray(next.hooks))) throw new Error("hooks must be an object");
  const hooks = next.hooks ?? {};
  let changed = false;
  for (const event of hookEvents) {
    const entries = hookEntries({ hooks }, event);
    if (uninstall) {
      const result = removeOwnHandlers(entries);
      if (result.changed) {
        changed = true;
        if (result.entries.length) hooks[event] = result.entries;
        else delete hooks[event];
      }
      continue;
    }
    const sourceEntries = definitions.hooks[event];
    if (!Array.isArray(sourceEntries)) throw new Error(`AgentHub hooks.${event} must be an array`);
    const desiredHooks = sourceEntries.flatMap(entry => {
      if (!Array.isArray(entry?.hooks)) throw new Error(`AgentHub hooks.${event} entries must contain a hooks array`);
      return entry.hooks.map(hook => {
        if (!ownHook(hook)) throw new Error(`AgentHub hooks.${event} contains an unmarked command`);
        return { ...hook, command: hookCommand(scriptPath), async: event !== "SessionEnd", timeout: 2 };
      });
    });
    if (desiredHooks.length !== 1) throw new Error(`AgentHub hooks.${event} must contain one reporter`);
    const updated = installHandlers(entries, desiredHooks[0]);
    if (JSON.stringify(updated) !== JSON.stringify(entries)) changed = true;
    hooks[event] = updated;
  }
  if (Object.keys(hooks).length) next.hooks = hooks;
  else if (changed) delete next.hooks;
  return next;
}

export async function install(args = process.argv.slice(2)) {
  const allowed = new Set(["--apply", "--uninstall", "--settings"]);
  for (let index = 0; index < args.length; index++) {
    if (!allowed.has(args[index])) throw new Error(`Unknown argument ${args[index]}`);
    if (args[index] === "--settings" && !args[++index]) throw new Error("--settings requires a path");
  }
  const customSettings = args.indexOf("--settings");
  const path = resolve(customSettings < 0 ? settingsPath() : args[customSettings + 1]);
  const scriptPath = join(agenthubHome(), "bin", "codex-hook.mjs");
  const definitionsPath = fileURLToPath(new URL("../codex/hooks.json", import.meta.url));
  let before = "{}\n";
  let exists = true;
  try { before = await readFile(path, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; exists = false; }
  const settings = JSON.parse(before.replace(/^\uFEFF/, ""));
  const definitions = JSON.parse(await readFile(definitionsPath, "utf8"));
  const next = mergeSettings(settings, definitions, { uninstall: args.includes("--uninstall"), scriptPath });
  if (JSON.stringify(settings) === JSON.stringify(next)) { console.log("No changes."); return; }
  const after = `${JSON.stringify(next, null, 2)}\n`;
  if (!args.includes("--apply")) {
    console.log(`--- ${path}\n+++ ${path} (proposed)\n${before.trimEnd()}\n---\n${after.trimEnd()}`);
    console.log("Preview complete. Run with --apply to write this configuration.");
    return;
  }
  if (!args.includes("--uninstall") && !existsSync(scriptPath)) throw new Error("Codex hook script is missing. Run npm run setup:hook first.");
  await mkdir(dirname(path), { recursive: true });
  const backup = `${path}.agenthub-backup-${Date.now()}-${randomUUID()}`;
  if (exists) await copyFile(path, backup);
  if (exists && await readFile(path, "utf8") !== before) throw new Error("Codex hooks changed during installation, retry");
  const temporary = `${path}.agenthub-tmp-${randomUUID()}`;
  try {
    await writeFile(temporary, after, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
  console.log(exists ? `Updated ${path}\nBackup ${backup}` : `Created ${path}`);
  if (!args.includes("--uninstall")) console.log("Review and trust the new hooks in Codex with /hooks.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  install().catch(error => { console.error(error.message); process.exitCode = 1; });
}
