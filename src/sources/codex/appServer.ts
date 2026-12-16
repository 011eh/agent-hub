import { open, mkdir } from "node:fs/promises";
import { accessSync, constants } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { delimiter } from "node:path";

export interface AppServerManagerOptions {
  url: string;
  autoStart: boolean;
  command: string;
  args: string[];
  dataDir: string;
  debug: (message: string) => void;
}

export async function terminateAppServerTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await new Promise<void>((resolve, reject) => {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, error => {
        if (!error) { resolve(); return; }
        try { process.kill(pid, 0); } catch (probe) {
          if ((probe as NodeJS.ErrnoException).code === "ESRCH") { resolve(); return; }
        }
        reject(error);
      });
    });
  } else {
    try { process.kill(-pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
}

interface Port {
  host: string;
  port: number;
}

function portFor(url: string): Port | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return undefined;
    const port = Number(parsed.port || (parsed.protocol === "wss:" ? 443 : 80));
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
    return { host: parsed.hostname.replace(/^\[|\]$/g, ""), port };
  } catch {
    return undefined;
  }
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host.toLowerCase() === "localhost";
}

function powershell<T>(script: string): Promise<T> {
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$ErrorActionPreference = 'Stop'; " + script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) { reject(error); return; }
        try { resolve(JSON.parse(stdout.replace(/^\uFEFF/, "").trim()) as T); } catch (parseError) { reject(parseError); }
      });
  });
}

async function listeningAppServerPid(port: Port, url: string): Promise<number> {
  if (process.platform !== "win32" || !isLoopback(port.host)) throw new Error("Cannot safely identify the externally managed Codex app-server");
  const encodedUrl = Buffer.from(url).toString("base64");
  const pid = await powershell<number>(String.raw`
$url = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedUrl}'))
$owners = @(Get-NetTCPConnection -State Listen -LocalPort ${port.port} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
if ($owners.Count -ne 1) { throw 'Expected one process listening on the Codex app-server port' }
$owner = Get-CimInstance Win32_Process -Filter "ProcessId = $($owners[0])"
if (-not $owner -or $owner.CommandLine -notmatch '(?i)(?:^|\s)app-server(?:\s|$)' -or $owner.CommandLine.IndexOf($url, [StringComparison]::OrdinalIgnoreCase) -lt 0) { throw 'The port owner is not the configured Codex app-server' }
ConvertTo-Json -Compress -InputObject ([int]$owner.ProcessId)
`);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("The Codex app-server listener did not report a valid process id");
  return pid;
}

async function listening(port: Port): Promise<boolean> {
  return await new Promise(resolve => {
    const socket = createConnection({ host: port.host, port: port.port });
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(250, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function waitUntilStopped(port: Port): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (!await listening(port)) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return !await listening(port);
}

export interface AppServerLaunch { file: string; env?: Record<string, string> }

const windowsTargets: Record<string, string> = { x64: "x86_64-pc-windows-msvc", arm64: "aarch64-pc-windows-msvc" };

/**
 * Resolves the executable that runs the app-server. On Windows the npm shim (`codex.cmd` -> `codex.js`) starts the
 * native `codex.exe` without windowsHide; from a detached hub child, which has no console, that opens a visible
 * console window, and Node refuses to spawn a `.cmd` without a shell. So Windows always launches the native binary,
 * with the environment the npm launcher would set, and fails clearly when there is none.
 */
export function resolveAppServerLaunch(command: string, options: { platform?: NodeJS.Platform; arch?: string; path?: string } = {}): AppServerLaunch {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { file: command };
  const arch = options.arch ?? process.arch;
  const exists = (file: string) => { try { accessSync(file, constants.F_OK); return true; } catch { return false; } };
  if (/\.exe$/i.test(command) && exists(command)) return { file: command };
  const name = command.replace(/\.(cmd|exe|bat|ps1)$/i, "");
  const hasPath = /[\\/]/.test(command) || isAbsolute(command);
  const directories = hasPath ? [dirname(command)] : (options.path ?? process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const target = windowsTargets[arch] ?? windowsTargets.x64!;
  const platformPackage = `codex-win32-${arch === "arm64" ? "arm64" : "x64"}`;
  for (const directory of directories) {
    const base = hasPath ? command : join(directory, name);
    if (!hasPath && exists(`${base}.exe`)) return { file: `${base}.exe` };
    // npm global installs put the shim next to node_modules; local installs put it in node_modules/.bin.
    for (const root of [join(directory, "node_modules", "@openai", "codex"), join(directory, "..", "@openai", "codex")]) {
      if (!exists(join(root, "package.json"))) continue;
      for (const native of [join(root, "node_modules", "@openai", platformPackage, "vendor", target, "bin", "codex.exe"), join(root, "vendor", target, "bin", "codex.exe"), join(root, "vendor", target, "codex", "codex.exe")]) {
        if (exists(native)) return { file: native, env: { CODEX_MANAGED_PACKAGE_ROOT: root, CODEX_MANAGED_BY_NPM: "1" } };
      }
    }
  }
  throw new Error(`Cannot find the native codex.exe for "${command}"; set sources.codex.appServer.command to the path of codex.exe`);
}

export class CodexAppServerManager {
  private readonly url: string;
  readonly autoStart: boolean;
  private readonly command: string;
  private readonly args: string[];
  private readonly dataDir: string;
  private readonly debug: (message: string) => void;
  private child?: ChildProcess;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private running = false;
  private restartDelay = 2_000;
  private immediateFailures = 0;
  private gaveUp = false;

  constructor(options: AppServerManagerOptions) {
    this.url = options.url;
    this.autoStart = options.autoStart;
    this.command = options.command;
    this.args = [...options.args];
    this.dataDir = options.dataDir;
    this.debug = options.debug;
  }

  health() {
    const pid = this.child?.pid;
    const port = portFor(this.url);
    const externalLoopbackServer = process.platform === "win32" && !!port && isLoopback(port.host);
    // Allow a manual retry during backoff or after repeated launch failures.
    const canRestart = this.running && this.autoStart && !!(pid || this.restartTimer || this.gaveUp || externalLoopbackServer);
    return { managed: !!pid, canRestart, pid };
  }

  start(): void { this.running = true; this.resetBackoff(); }

  async restart(): Promise<void> {
    const port = portFor(this.url);
    if (!this.running || !this.autoStart || !port) throw new Error("The Codex app-server cannot be restarted by this hub");
    this.running = false;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    try {
      await this.starting;
      const child = this.child;
      if (child?.pid) {
        const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
        await terminateAppServerTree(child.pid);
        await closed;
      } else {
        const pid = await listeningAppServerPid(port, this.url);
        await terminateAppServerTree(pid);
      }
      if (!await waitUntilStopped(port)) throw new Error("The Codex app-server did not stop listening");
    } catch (error) {
      this.running = true;
      this.unavailable();
      throw error;
    }
    this.resetBackoff();
    this.running = true;
    this.unavailable();
  }

  stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.stopping ??= this.stopChild().finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  private async stopChild(): Promise<void> {
    await this.starting;
    const child = this.child;
    if (!child?.pid) return;
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    await terminateAppServerTree(child.pid);
    await closed;
  }

  resetBackoff(): void {
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.restartDelay = 2_000;
    this.immediateFailures = 0;
    this.gaveUp = false;
  }

  unavailable(): void {
    if (!this.running || !this.autoStart || this.gaveUp) return;
    if (this.starting || this.child || this.restartTimer) return;
    this.starting = this.tryStart().catch(error => { if (this.running) this.failed(error); }).finally(() => { this.starting = undefined; });
  }

  private async tryStart(): Promise<void> {
    const port = portFor(this.url);
    if (port && await listening(port) || !this.running) return;
    await mkdir(this.dataDir, { recursive: true });
    const logPath = join(this.dataDir, "codex-app-server.log");
    const log = await open(logPath, "a");
    let child: ChildProcess;
    const startedAt = Date.now();
    try {
      if (!this.running) { await log.close(); return; }
      const launch = resolveAppServerLaunch(this.command);
      child = spawn(launch.file, this.args, {
        ...(launch.env ? { env: { ...process.env, ...launch.env } } : {}),
        detached: true,
        stdio: ["ignore", log.fd, log.fd],
        windowsHide: true,
      });
    } catch (error) {
      await log.close();
      this.failed(error);
      return;
    }
    this.child = child;
    child.unref();
    let spawnError: string | undefined;
    child.once("error", error => { spawnError = error instanceof Error ? error.message : String(error); });
    child.once("close", code => {
      void log.close();
      if (this.child !== child) return;
      this.child = undefined;
      if (!this.running) return;
      const immediate = Date.now() - startedAt < 1_000;
      if (immediate) this.immediateFailures++;
      else this.immediateFailures = 0;
      if (this.immediateFailures >= 5) {
        this.gaveUp = true;
        this.debug(`Codex app-server command exited before listening 5 consecutive times (${spawnError ?? `code ${code ?? "unknown"}`}); waiting for a manual restart.`);
        return;
      }
      this.scheduleRestart(this.restartDelay);
      this.restartDelay = Math.min(this.restartDelay * 2, 60_000);
    });
  }

  private failed(error: unknown): void {
    this.immediateFailures++;
    if (this.immediateFailures >= 5) {
      this.gaveUp = true;
      this.debug(`Codex app-server failed to start 5 consecutive times: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.scheduleRestart(this.restartDelay);
    this.restartDelay = Math.min(this.restartDelay * 2, 60_000);
  }

  private scheduleRestart(delay: number): void {
    if (!this.running || this.gaveUp || this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.unavailable();
    }, delay);
    this.restartTimer.unref();
  }
}
