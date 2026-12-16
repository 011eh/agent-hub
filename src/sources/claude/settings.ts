import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ControlSettings, PermissionMode } from "../../model/index.ts";
import { detailString } from "../details.ts";
import { record } from "../context.ts";

export function permissionMode(value: unknown): PermissionMode | undefined {
  return ["default", "acceptEdits", "plan", "bypassPermissions"].includes(String(value)) ? value as PermissionMode : undefined;
}

/** Recognizes the command installed by install-claude-hooks (including legacy markers) and the documented manual registration of the deployed script. */
export async function claudeHookInstalled(settingsPath: string): Promise<boolean | undefined> {
  try {
    const settings = record(JSON.parse((await readFile(settingsPath, "utf8")).replace(/^\uFEFF/, "")));
    return Object.values(record(settings.hooks)).some(entries => Array.isArray(entries) && entries.some(entry => {
      const hooks = record(entry).hooks;
      return Array.isArray(hooks) && hooks.some(value => {
        const hook = record(value);
        return hook.type === "command" && typeof hook.command === "string" && /(?:^|[\\/])claude-hook\.mjs"?\s+--(?:agenthub|wheelhouse|agent-hub)-claude-hook(?:\s|$)/.test(hook.command)
          || hook.type === "command" && typeof hook.command === "string" && /[\\/]\.agenthub[\\/]bin[\\/]claude-hook\.mjs["']?(?:\s|$)/.test(hook.command);
      });
    }));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : undefined;
  }
}

export async function claudeDefaults(homeDir: string, settingsPath: string, cwd?: string, environment: NodeJS.ProcessEnv = process.env): Promise<ControlSettings> {
  // Claude Code's /model command saves defaults in the user settings' model field.
  const paths = [settingsPath, join(homeDir, "settings.local.json")];
  if (cwd) {
    const directories = [resolve(cwd)];
    while (dirname(directories[0]!) !== directories[0]) directories.unshift(dirname(directories[0]!));
    const userHome = resolve(homedir());
    const projectDirectories = directories.filter(directory => resolve(directory).toLowerCase() !== userHome.toLowerCase());
    for (const directory of projectDirectories) paths.push(join(directory, ".claude", "settings.json"), join(directory, ".claude", "settings.local.json"));
  }
  let settings: Record<string, unknown> = {};
  for (const path of [...new Set(paths)]) {
    try {
      const next = record(JSON.parse(await readFile(path, "utf8")));
      settings = { ...settings, ...next, env: { ...record(settings.env), ...record(next.env) }, permissions: { ...record(settings.permissions), ...record(next.permissions) } };
    } catch { /* Missing or invalid settings contribute no defaults. */ }
  }
  const env = { ...record(settings.env), ...environment };
  let model = detailString(env.ANTHROPIC_MODEL) || detailString(settings.model);
  const alias = model?.toLowerCase();
  if (alias && ["sonnet", "opus", "haiku"].includes(alias)) model = detailString(env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`]) || model;
  const effort = detailString(env.CLAUDE_CODE_EFFORT_LEVEL) || detailString(settings.effortLevel);
  return { permissionMode: permissionMode(record(settings.permissions).defaultMode) ?? "default",
    ...(model && model !== "default" ? { model } : {}), ...(effort && effort !== "auto" ? { effort } : {}) };
}
