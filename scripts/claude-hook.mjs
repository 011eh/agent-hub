import { existsSync } from "node:fs";
import { mkdir, appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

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


// No network, stdout, or agent file writes. A bounded stdin wait also handles a
// caller that never closes its pipe. Claude runs this command with async=true.
const deadline = setTimeout(() => process.exit(0), 1500);
try {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) process.exit(0);
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const index = process.argv.indexOf("--spool");
    const spool = index >= 0 ? process.argv[index + 1] : readEnv("CLAUDE_SPOOL") ?? join(agenthubHome(), "spool", "claude-hooks.jsonl");
    if (spool === "/dev/null" || process.platform === "win32" && /^nul$/i.test(spool)) process.exit(0);
    const path = resolve(spool);
    await mkdir(dirname(path), { recursive: true });
    // Forward every event, including StopFailure's error, error_details and
    // last_assistant_message. One append call keeps each hook record intact.
    await appendFile(path, `${JSON.stringify({ ...payload, agenthub_received_at: new Date().toISOString() })}\n`, { encoding: "utf8", mode: 0o600 });
  }
} catch { /* Hooks must never affect Claude's operation. */ }
clearTimeout(deadline);
process.exit(0);
