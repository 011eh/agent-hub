import { execFile } from "node:child_process";
import { get } from "node:http";
import { createConnection } from "node:net";
import type { SourceHealth } from "../core/runtime.ts";

interface HubHealth {
  ok: true;
  machine: string;
  pid?: number;
  sources: SourceHealth[];
}

interface PortOwner { pid: number; name?: string; address: string }

/**
 * A second hub on the same data directory must stop before it opens the store: starting the job runner
 * marks every running job failed ("hub restarted") in the shared database, whether or not it can bind later.
 */
export function listenerInUse(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host, port });
    const finish = (inUse: boolean) => { clearTimeout(timer); socket.destroy(); resolve(inUse); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export class ListenerError extends Error {
  readonly host: string;
  readonly port: number;
  readonly lan: boolean;
  readonly code?: string;

  constructor(error: NodeJS.ErrnoException, host: string, port: number, lan: boolean) {
    super(error.message, { cause: error });
    this.host = host;
    this.port = port;
    this.lan = lan;
    this.code = error.code;
  }
}

function isHubHealth(value: unknown): value is HubHealth {
  if (!value || typeof value !== "object") return false;
  const health = value as HubHealth;
  return health.ok === true && typeof health.machine === "string" && health.machine.trim().length > 0 &&
    (health.pid === undefined || (Number.isSafeInteger(health.pid) && health.pid > 0)) &&
    Array.isArray(health.sources) && health.sources.every(source => source &&
      typeof source.kind === "string" && ["starting", "ready", "error"].includes(source.state) &&
      Number.isInteger(source.sessions) && source.sessions >= 0);
}

function probeHub(url: string, token?: string): Promise<HubHealth | undefined> {
  return new Promise(resolve => {
    const request = get(`${url}/api/health`, {
      agent: false, headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const timeout = setTimeout(() => request.destroy(new Error("Health probe timed out")), 750);
    const finish = (health?: HubHealth) => { clearTimeout(timeout); resolve(health); };
    request.on("error", () => finish());
    request.on("response", response => {
      if (response.statusCode !== 200) { response.destroy(); finish(); return; }
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        text += chunk;
        if (text.length > 65536) { response.destroy(); finish(); }
      });
      response.on("error", () => finish());
      response.on("end", () => {
        try { const health: unknown = JSON.parse(text); finish(isHubHealth(health) ? health : undefined); }
        catch { finish(); }
      });
    });
  });
}

async function portOwner(host: string, port: number): Promise<PortOwner | undefined> {
  if (process.platform !== "win32") return undefined;
  // netstat and tasklist start in about 100 ms; a PowerShell Get-NetTCPConnection query could pass the timeout under load.
  const netstat = await run("netstat.exe", ["-ano", "-p", "TCP"]);
  const v6 = await run("netstat.exe", ["-ano", "-p", "TCPv6"]);
  const owners: PortOwner[] = [];
  for (const line of `${netstat ?? ""}\n${v6 ?? ""}`.split(/\r?\n/)) {
    const match = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!match || Number(match[2]) !== port) continue;
    const pid = Number(match[3]);
    if (Number.isSafeInteger(pid) && pid > 0) owners.push({ pid, name: "", address: match[1]!.replace(/^\[|\]$/g, "") });
  }
  const owner = owners.find(item => item.address === host) ?? owners.find(item => ["0.0.0.0", "::"].includes(item.address)) ?? owners[0];
  if (!owner) return undefined;
  const task = await run("tasklist.exe", ["/FI", `PID eq ${owner.pid}`, "/FO", "CSV", "/NH"]);
  const image = /^"([^"]+)","(\d+)"/m.exec(task ?? "");
  if (image && Number(image[2]) === owner.pid) owner.name = image[1]!.replace(/\.exe$/i, "");
  return owner;
}

function run(file: string, args: string[]): Promise<string | undefined> {
  return new Promise(resolve => {
    execFile(file, args, { timeout: 3000, windowsHide: true, encoding: "utf8", maxBuffer: 1 << 20 }, (error, stdout) => resolve(error ? undefined : stdout));
  });
}

function address(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

export async function describeListenerError(error: ListenerError, token?: string): Promise<{ message: string; exitCode: number }> {
  const endpoint = address(error.host, error.port);
  const listener = error.lan ? "LAN listener" : "local listener";
  const change = error.lan
    ? 'Change "lan.listen" in agenthub.config.json or AGENTHUB_LAN_LISTEN.'
    : 'Change "port" in agenthub.config.json or AGENTHUB_PORT.';
  if (error.code === "EACCES") {
    return { exitCode: 1, message: `Cannot bind ${listener} at ${endpoint}. The port is reserved by the system (EACCES). Check with netsh int ipv4 show excludedportrange protocol=tcp. ${change}` };
  }
  if (error.code === "EADDRINUSE") {
    const probeHost = error.host === "0.0.0.0" ? "127.0.0.1" : error.host === "::" ? "::1" : error.host;
    const url = `http://${address(probeHost, error.port)}`;
    const health = await probeHub(url, token);
    if (health) {
      const pid = health.pid ?? (await portOwner(error.host, error.port))?.pid ?? "unknown";
      const dashboard = error.lan ? url : `http://localhost:${error.port}`;
      const running = `AgentHub is already running at ${dashboard} (machine ${health.machine}, pid ${pid})`;
      return error.lan
        ? { exitCode: 1, message: `Cannot bind ${listener} at ${endpoint}. ${running}. ${change}` }
        : { exitCode: 0, message: running };
    }
    const owner = await portOwner(error.host, error.port);
    const ownership = owner ? ` Owned by process pid ${owner.pid}${owner.name ? ` (${owner.name})` : ""}.` : "";
    return { exitCode: 1, message: `Cannot bind ${listener} at ${endpoint}. The address is already in use (EADDRINUSE).${ownership} ${change}` };
  }
  return { exitCode: 1, message: `Cannot bind ${listener} at ${endpoint}. ${error.message}. ${change}` };
}
