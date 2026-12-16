import { existsSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

export const HOOK_EVENTS = new Set([
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse",
  "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "Stop", "Interrupt", "SessionEnd",
]);
export const MAX_INPUT_BYTES = 1024 * 1024;
export const DEADLINE_MS = 1500;

function env(name) {
  return process.env[`AGENTHUB_${name}`] ?? process.env[`WHEELHOUSE_${name}`] ?? process.env[`AGENT_HUB_${name}`];
}

export function agenthubHome() {
  const override = env("HOME");
  if (override !== undefined) return override;
  const home = join(homedir(), ".agenthub");
  return [home, join(homedir(), ".wheelhouse"), join(homedir(), ".agent-hub")].find(existsSync) ?? home;
}

export function spoolPath(args = process.argv.slice(2)) {
  const index = args.indexOf("--spool");
  if (index >= 0) return args[index + 1] ?? "";
  return env("CODEX_SPOOL") ?? join(agenthubHome(), "spool", "codex-hooks.jsonl");
}

export function disabledSpool(path) {
  return path === "/dev/null" || process.platform === "win32" && /^nul$/i.test(path);
}

export function validPayload(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    typeof value.session_id === "string" && value.session_id.trim().length > 0 &&
    !/[\u0000-\u001f]/.test(value.session_id) &&
    typeof value.hook_event_name === "string" && HOOK_EVENTS.has(value.hook_event_name);
}

export async function appendPayload(payload, path = spoolPath()) {
  if (!validPayload(payload) || typeof path !== "string" || !path.trim() || disabledSpool(path)) return false;
  const record = { ...payload, agenthub_received_at: new Date().toISOString(), agenthub_event_id: randomUUID() };
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  await appendFile(target, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  return true;
}

export async function readInput(stream = process.stdin, maxBytes = MAX_INPUT_BYTES, timeoutMs = DEADLINE_MS) {
  let timer;
  const promise = (async () => {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) return undefined;
      chunks.push(buffer);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return undefined; }
  })();
  const timeout = new Promise(resolveTimeout => {
    timer = setTimeout(() => {
      try { stream.destroy?.(); } catch {}
      resolveTimeout(undefined);
    }, timeoutMs);
    timer.unref?.();
  });
  const result = await Promise.race([promise, timeout]);
  clearTimeout(timer);
  return result;
}

export async function run({ stream = process.stdin, args = process.argv.slice(2) } = {}) {
  try {
    const payload = await readInput(stream);
    if (!validPayload(payload)) return false;
    return await appendPayload(payload, spoolPath(args));
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const deadline = setTimeout(() => process.exit(0), DEADLINE_MS);
  await run();
  clearTimeout(deadline);
  process.exit(0);
}
