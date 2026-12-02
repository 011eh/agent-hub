import { readFile, mkdir, copyFile, writeFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";

export const hookEvents = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "StopFailure", "SessionEnd"];
const marker = "--agenthub-claude-hook";
export function hookCommand(scriptPath = fileURLToPath(new URL("./claude-hook.mjs", import.meta.url))) {
  return `node "${resolve(scriptPath)}" ${marker}`;
}
function ownHook(hook) {
  // The marker and exact script basename distinguish our command from user hooks.
  return hook?.type === "command" && typeof hook.command === "string" && /(?:^|[\\/])claude-hook\.mjs"?\s+--(?:agenthub|wheelhouse|agent-hub)-claude-hook(?:\s|$)/.test(hook.command);
}
export function mergeSettings(settings, { uninstall = false, scriptPath } = {}) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Settings must be an object");
  const next = structuredClone(settings);
  if (next.hooks !== undefined && (!next.hooks || typeof next.hooks !== "object" || Array.isArray(next.hooks))) throw new Error("settings.hooks must be an object");
  const hooks = next.hooks ?? {};
  let removedOwn = false;
  for (const event of hookEvents) {
    const entries = hooks[event] ?? [];
    if (!Array.isArray(entries)) throw new Error(`hooks.${event} must be an array`);
    if (uninstall) {
      const kept = entries.flatMap(entry => {
        if (!Array.isArray(entry?.hooks) || !entry.hooks.some(ownHook)) return [entry];
        const remaining = entry.hooks.filter(hook => !ownHook(hook));
        return remaining.length ? [{ ...entry, hooks: remaining }] : [];
      });
      if (entries.some(entry => Array.isArray(entry?.hooks) && entry.hooks.some(ownHook))) {
        removedOwn = true;
        if (kept.length) hooks[event] = kept;
        else delete hooks[event];
      }
    } else {
      const replaced = entries.map(entry => Array.isArray(entry?.hooks) ? {
        ...entry, hooks: entry.hooks.map(hook => ownHook(hook) ? { ...hook, command: hookCommand(scriptPath), async: true } : hook),
      } : entry);
      hooks[event] = entries.some(entry => Array.isArray(entry?.hooks) && entry.hooks.some(ownHook))
        ? replaced
        : [...entries, { hooks: [{ type: "command", command: hookCommand(scriptPath), async: true }] }];
    }
  }
  if (Object.keys(hooks).length) next.hooks = hooks;
  else if (removedOwn) delete next.hooks;
  return next;
}

export async function install(args = process.argv.slice(2)) {
  const allowed = new Set(["--dry-run", "--apply", "--uninstall", "--settings"]);
  for (let i = 0; i < args.length; i++) {
    if (!allowed.has(args[i])) throw new Error(`Unknown argument ${args[i]}`);
    if (args[i] === "--settings" && !args[++i]) throw new Error("--settings requires a path");
  }
  if (args.includes("--dry-run") && args.includes("--apply")) throw new Error("Choose --dry-run or --apply");
  const at = args.indexOf("--settings");
  const path = resolve(at < 0 ? join(homedir(), ".claude", "settings.json") : args[at + 1]);
  let before = "{}\n";
  let exists = true;
  try { before = await readFile(path, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; exists = false; }
  const settings = JSON.parse(before.replace(/^\uFEFF/, ""));
  const next = mergeSettings(settings, { uninstall: args.includes("--uninstall") });
  if (JSON.stringify(settings) === JSON.stringify(next)) { console.log("No changes."); return; }
  const after = `${JSON.stringify(next, null, 2)}\n`;
  if (!args.includes("--apply")) {
    console.log(`--- ${path}\n+++ ${path} (proposed)\n@@ settings @@\n${before.trimEnd().split("\n").map(line => `-${line}`).join("\n")}\n${after.trimEnd().split("\n").map(line => `+${line}`).join("\n")}`);
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  const backup = `${path}.agenthub-backup-${Date.now()}-${randomUUID()}`;
  if (exists) await copyFile(path, backup);
  // Existing settings are read again immediately before writing to reject edits
  // made while the proposal/backup was being prepared.
  if (exists && await readFile(path, "utf8") !== before) throw new Error("Settings changed during installation, retry");
  const temporary = `${path}.agenthub-tmp-${randomUUID()}`;
  try {
    await writeFile(temporary, after, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
  console.log(exists ? `Updated ${path}\nBackup ${backup}` : `Created ${path}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  install().catch(error => { console.error(error.message); process.exitCode = 1; });
}
