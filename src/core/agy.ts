import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import type { ControlStartRequest, TurnHandle, TurnResult } from "../model/index.ts";
import { ControlError } from "../model/index.ts";

const LOCAL_PROXY = "http://127.0.0.1:7897";

export interface AgyDriverOptions {
  env?: NodeJS.ProcessEnv;
  localProxyAvailable?: () => Promise<boolean>;
}

function localProxyAvailable(): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port: 7897 });
    let settled = false;
    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(available);
    };
    const timer = setTimeout(() => finish(false), 250);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function agyEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  probeLocalProxy = localProxyAvailable,
): Promise<NodeJS.ProcessEnv> {
  const env = { ...source };
  const configuredProxy = source.AGY_HTTP_PROXY?.trim();
  if (configuredProxy) {
    env.HTTP_PROXY = configuredProxy;
    env.HTTPS_PROXY = configuredProxy;
  } else {
    const inheritedProxy = source.HTTP_PROXY || source.HTTPS_PROXY || source.http_proxy || source.https_proxy;
    if (inheritedProxy) {
      env.HTTP_PROXY ??= inheritedProxy;
      env.HTTPS_PROXY ??= inheritedProxy;
    } else if (platform === "win32" && await probeLocalProxy()) {
      env.HTTP_PROXY = LOCAL_PROXY;
      env.HTTPS_PROXY = LOCAL_PROXY;
      env.NO_PROXY ||= "localhost,127.0.0.1";
    }
  }
  return env;
}

export class AgyDriver {
  private children = new Map<string, ChildProcess>();
  private options: AgyDriverOptions;

  constructor(options: AgyDriverOptions = {}) { this.options = options; }

  async start(request: ControlStartRequest): Promise<TurnHandle> {
    const nativeId = randomUUID();
    const windows = process.platform === "win32";
    const child = spawn("agy", ["-p", request.prompt], {
      cwd: request.cwd, windowsHide: true, detached: !windows,
      stdio: ["ignore", "pipe", "pipe"],
      env: await agyEnvironment(this.options.env, process.platform, this.options.localProxyAvailable),
    });
    this.children.set(nativeId, child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const done = new Promise<TurnResult>(resolve => {
      child.once("error", error => {
        this.children.delete(nativeId);
        resolve({ outcome: "failed", error: error.message });
      });
      child.once("close", (code, signal) => {
        this.children.delete(nativeId);
        resolve(code === 0 ? { outcome: "completed", finalText: stdout } : {
          outcome: signal ? "interrupted" : "failed", finalText: stdout,
          error: stderr.trim() || `agy exited with ${signal ?? code}`,
        });
      });
    });
    return { nativeId, done };
  }

  async interrupt(nativeId: string): Promise<void> {
    const child = this.children.get(nativeId);
    if (!child?.pid) return;
    if (process.platform === "win32") {
      await new Promise<void>((resolve, reject) => {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.once("error", reject);
        killer.once("close", code => {
          if (code === 0 || child.exitCode !== null || child.signalCode !== null) resolve();
          else reject(new ControlError("unavailable", "Could not kill agy process tree"));
        });
      });
    } else {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
  }
}
