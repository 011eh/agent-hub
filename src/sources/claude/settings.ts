import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ControlSettings, PermissionMode } from "../../model/index.ts";
import { detailString } from "../details.ts";
import { record } from "../context.ts";

export function permissionMode(value: unknown): PermissionMode | undefined {
  return ["default", "acceptEdits", "plan", "bypassPermissions"].includes(String(value)) ? value as PermissionMode : undefined;
}

/**
 * Claude Code's built-in default when no model is configured depends on the plan:
 * Opus for Max and Team Premium seats, Sonnet otherwise. Read from the cached account in .claude.json.
 */
export async function claudeAccountDefaultModel(environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  const path = environment.CLAUDE_CONFIG_DIR ? join(environment.CLAUDE_CONFIG_DIR, ".claude.json") : join(homedir(), ".claude.json");
  try {
    const account = record(record(JSON.parse(await readFile(path, "utf8"))).oauthAccount);
    if (account.organizationType === "claude_max" || account.seatTier === "premium") return "opus";
  } catch { /* No cached account: fall back to the general default. */ }
  return "sonnet";
}

export async function claudeDefaults(homeDir: string, settingsPath: string, cwd?: string, environment: NodeJS.ProcessEnv = process.env): Promise<ControlSettings> {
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
