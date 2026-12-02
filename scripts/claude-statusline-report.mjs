import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { request } from "node:http";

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


export async function reportStatusline(payload, options = {}) {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), options.timeoutMs ?? 300);
  try {
    const runtimePath = options.runtimePath ?? join(agenthubHome(), "hub.json");
    let port = 4711;
    try { port = Number(JSON.parse(await readFile(runtimePath, { encoding: "utf8", signal: controller.signal })).port) || port; } catch {}
    if (controller.signal.aborted || !Number.isInteger(port) || port < 1 || port > 65535) return;
    const body = JSON.stringify(payload);
    if (!body || Buffer.byteLength(body) > 64 * 1024) return;
    await new Promise(resolve => {
      const req = request({
        hostname: "127.0.0.1", port, path: "/api/claude/statusline", method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        agent: false, signal: controller.signal,
      }, res => { res.destroy(); resolve(); });
      req.on("error", () => resolve());
      req.end(body);
    });
  } catch {} finally { clearTimeout(deadline); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deadline = setTimeout(() => process.exit(0), 300);
  const chunks = [];
  try {
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 64 * 1024) process.exit(0);
      chunks.push(chunk);
    }
    await reportStatusline(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {}
  clearTimeout(deadline);
}
