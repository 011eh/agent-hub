import { existsSync } from "node:fs";
// Deploys the Claude hook script to a stable per-user location so that
// user-level Claude settings (e.g. managed in a personal config repo) can reference
// "$env:USERPROFILE/.agenthub/bin/claude-hook.mjs" independently of where AgentHub is checked out.
import { copyFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// These scripts also run as standalone copies in the runtime bin directory.
function readEnv(name) {
  return process.env[`AGENTHUB_${name}`] ?? process.env[`WHEELHOUSE_${name}`] ?? process.env[`AGENT_HUB_${name}`];
}
function agenthubHome() {
  const override = readEnv("HOME");
  if (override !== undefined) return override;
  const home = join(homedir(), ".agenthub");
  return [home, join(homedir(), ".wheelhouse"), join(homedir(), ".agent-hub")].find(existsSync) ?? home;
}


const source = fileURLToPath(new URL("./claude-hook.mjs", import.meta.url));
const codexSource = fileURLToPath(new URL("./codex-hook.mjs", import.meta.url));
const dispatchSource = fileURLToPath(new URL("./hub-dispatch.mjs", import.meta.url));
// The Claude status line imports this module from the bin directory as well.
const statuslineSource = fileURLToPath(new URL("./claude-statusline-report.mjs", import.meta.url));
const targetDir = join(agenthubHome(), "bin");
const target = join(targetDir, "claude-hook.mjs");
const codexTarget = join(targetDir, "codex-hook.mjs");
const dispatchTarget = join(targetDir, "hub-dispatch.mjs");
const statuslineTarget = join(targetDir, "claude-statusline-report.mjs");
await mkdir(targetDir, { recursive: true });
await copyFile(source, target);
await copyFile(codexSource, codexTarget);
await copyFile(dispatchSource, dispatchTarget);
await copyFile(statuslineSource, statuslineTarget);
console.log(`Deployed ${target}`);
console.log(`Deployed ${codexTarget}`);
console.log(`Deployed ${dispatchTarget}`);
console.log(`Deployed ${statuslineTarget}`);
