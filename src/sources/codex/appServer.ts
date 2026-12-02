import { open, mkdir } from "node:fs/promises";
import { accessSync, constants } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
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
  private managed = false;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private starting?: Promise<void>;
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

  health(): { managed: boolean; pid?: number } {
    return { managed: this.managed, ...(this.child?.pid ? { pid: this.child.pid } : {}) };
  }

  start(): void { this.running = true; }

  stop(): void {
    this.running = false;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    // The app-server is detached and intentionally survives hub shutdown.
  }

  connected(): void {
    this.restartDelay = 2_000;
    this.immediateFailures = 0;
    this.gaveUp = false;
  }

  unavailable(): void {
    if (!this.running || !this.autoStart || this.gaveUp) return;
    if (this.starting || this.child || this.restartTimer) return;
    this.starting = this.tryStart().finally(() => { this.starting = undefined; });
  }

  private async tryStart(): Promise<void> {
    const port = portFor(this.url);
    if (port && await listening(port)) return;
    await mkdir(this.dataDir, { recursive: true });
    const logPath = join(this.dataDir, "codex-app-server.log");
    const log = await open(logPath, "a");
    let child: ChildProcess;
    const startedAt = Date.now();
    try {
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
    this.managed = true;
    child.unref();
    let spawnError: string | undefined;
    child.once("error", error => { spawnError = error instanceof Error ? error.message : String(error); });
    child.once("close", code => {
      void log.close();
      if (this.child !== child) return;
      this.child = undefined;
      const immediate = Date.now() - startedAt < 1_000;
      if (immediate) this.immediateFailures++;
      else this.immediateFailures = 0;
      if (this.immediateFailures >= 5) {
        this.gaveUp = true;
        this.debug(`Codex app-server command exited before listening 5 consecutive times (${spawnError ?? `code ${code ?? "unknown"}`}); giving up until the hub is restarted.`);
        return;
      }
      this.scheduleRestart(immediate ? this.restartDelay : this.restartDelay);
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
