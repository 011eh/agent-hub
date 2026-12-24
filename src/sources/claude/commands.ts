import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve, relative, sep } from "node:path";
import type { ComposerCommand } from "../../model/index.ts";

function frontMatterText(front: string, key: string): string | undefined {
  const lines = front.split(/\r?\n/);
  const index = lines.findIndex(line => line.startsWith(`${key}:`));
  if (index < 0) return undefined;
  const value = lines[index]!.slice(key.length + 1).trim();
  if (/^[|>][-+]?$/.test(value)) {
    const body: string[] = [];
    for (const line of lines.slice(index + 1)) {
      if (line && !/^\s/.test(line)) break;
      body.push(line.trim());
    }
    return body.join(value.startsWith(">") ? " " : "\n").trim();
  }
  return value.replace(/^(["'])(.*)\1$/, "$2");
}

// Commands and bundled skills that Claude Code 2.1.354 reports for a headless (stream-json) session.
// New conversations have no running process to ask, so the useful ones are listed here.
export const claudeBuiltins: { name: string; description: string; args?: string }[] = [
  { name: "compact", description: "Summarize the conversation to free up context", args: "[instructions]" },
  { name: "context", description: "Show current context usage" },
  { name: "usage", description: "Show session cost and plan usage" },
  { name: "goal", description: "Keep working until the condition is met", args: "[condition | clear]" },
  { name: "init", description: "Initialize a CLAUDE.md file" },
  { name: "rename", description: "Rename the current conversation", args: "[name]" },
  { name: "code-review", description: "Review the current diff for bugs", args: "[effort] [--fix] [target]" },
  { name: "security-review", description: "Security review of the pending changes" },
  { name: "simplify", description: "Simplify the changed code", args: "[target]" },
  { name: "verify", description: "Verify that a change does what it should" },
  { name: "run", description: "Launch the app to see a change working" },
  { name: "batch", description: "Plan and run a large change in parallel", args: "<instruction>" },
  { name: "debug", description: "Debug the current session", args: "[issue]" },
  { name: "insights", description: "Report on your Claude Code sessions" },
  { name: "fewer-permission-prompts", description: "Add a permission allowlist from past transcripts" },
  { name: "update-config", description: "Configure settings.json" },
  { name: "schedule", description: "Manage scheduled cloud tasks" },
  { name: "claude-api", description: "Claude API and SDK reference" },
];
// Reported by a running session, but they change terminal display, replace the session or duplicate composer controls.
const hidden = new Set(["agents", "clear", "color", "config", "effort", "extra-usage", "fast", "focus", "heapdump", "model", "output-style"]);

export async function markdownCommands(root: string, source: ComposerCommand["source"], skill = false, namespace = ""): Promise<ComposerCommand[]> {
  const result: ComposerCommand[] = [];
  async function scan(path: string): Promise<void> {
    let entries: { name: string; isDirectory: () => boolean; isFile: () => boolean }[];
    try { entries = await readdir(path, { withFileTypes: true }); }
    catch {
      // Plugin manifests may point directly at a command file.
      if (path.endsWith(".md")) entries = [{ name: basename(path), isDirectory: () => false, isFile: () => true }];
      else return;
      path = dirname(path);
    }
    for (const entry of entries) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) await scan(file);
      else if (entry.isFile() && (skill ? entry.name === "SKILL.md" : entry.name.endsWith(".md"))) {
        let content: string;
        try { content = await readFile(file, "utf8"); } catch { continue; }
        const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? "";
        if (skill && frontMatterText(front, "user-invocable") === "false") continue;
        const description = frontMatterText(front, "description") ?? "";
        const args = frontMatterText(front, "argument-hint");
        const name = skill ? frontMatterText(front, "name") || basename(path) : relative(root.endsWith(".md") ? dirname(root) : root, file).slice(0, -3).split(sep).join(":");
        result.push({ name: `${namespace}${name}`, description, ...(args ? { args } : {}), group: skill ? "skill" : "command", source, path: file });
      }
    }
  }
  await scan(root);
  return result;
}

export async function claudeCommands(homeDir: string, cwd: string, running?: string[]): Promise<ComposerCommand[]> {
  const result: ComposerCommand[] = [];
  for (const [base, source] of [[join(cwd, ".claude"), "project"], [homeDir, "user"]] as const) {
    result.push(...await markdownCommands(join(base, "commands"), source), ...await markdownCommands(join(base, "skills"), source, true));
  }
  let installed: Record<string, unknown> = {};
  try { installed = JSON.parse(await readFile(join(homeDir, "plugins", "installed_plugins.json"), "utf8")).plugins ?? {}; } catch { /* No installed plugin registry. */ }
  for (const [key, values] of Object.entries(installed)) {
    for (const value of Array.isArray(values) ? values : [values]) {
      if (!value || typeof value.installPath !== "string") continue;
      if (value.projectPath && resolve(value.projectPath) !== resolve(cwd)) continue;
      const root = value.installPath;
      let manifest: Record<string, unknown>;
      try { manifest = JSON.parse(await readFile(join(root, ".claude-plugin", "plugin.json"), "utf8")); } catch { continue; }
      const namespace = `${typeof manifest.name === "string" ? manifest.name : key.split("@")[0]}:`;
      for (const kind of ["commands", "skills"] as const) {
        const custom = manifest[kind];
        const paths = [kind, ...(typeof custom === "string" ? [custom] : Array.isArray(custom) ? custom.filter((path): path is string => typeof path === "string") : [])];
        for (const path of paths) result.push(...await markdownCommands(resolve(root, path), "plugin", kind === "skills", namespace));
      }
    }
  }
  result.push(...claudeBuiltins.map(command => ({ ...command, group: "command" as const, source: "builtin" as const })));
  const names = new Set(result.map(command => command.name));
  for (const value of running ?? []) {
    const name = value.replace(/^\//, "");
    if (!names.has(name) && !hidden.has(name) && !name.startsWith("__")) result.push({ name, description: "", group: "command", source: "plugin" });
  }
  return result.filter((command, index) => result.findIndex(other => other.name === command.name) === index);
}
