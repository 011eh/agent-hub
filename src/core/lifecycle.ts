import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const restartParentEnvironmentKey = "AGENTHUB_INTERNAL_RESTART_PARENT_PID";

export type LifecycleAction = "restart" | "shutdown";

export interface LifecycleResult {
  state: "restarting" | "shutting-down";
  logs: { stdout: string; stderr: string };
}

export class LifecycleController {
  private action?: LifecycleAction;
  private readonly close: () => Promise<void>;
  private readonly database: string;
  private readonly onError: (error: unknown) => void;
  readonly restartAvailable: boolean;

  constructor(database: string, close: () => Promise<void>, onError: (error: unknown) => void = () => {}, restartAvailable = true) {
    this.database = database;
    this.close = close;
    this.onError = onError;
    this.restartAvailable = restartAvailable;
  }

  request(action: LifecycleAction): LifecycleResult | undefined {
    if (this.action) return undefined;
    this.action = action;
    const directory = this.database === ":memory:" ? resolve("data") : dirname(resolve(this.database));
    return {
      state: action === "restart" ? "restarting" : "shutting-down",
      logs: { stdout: resolve(directory, "hub.out.log"), stderr: resolve(directory, "hub.err.log") },
    };
  }

  async execute(action: LifecycleAction): Promise<void> {
    try {
      await this.close();
      if (action === "restart") await this.spawnReplacement();
      process.exit(0);
    } catch (error) {
      this.onError(error);
      process.exit(1);
    }
  }

  private async spawnReplacement(): Promise<void> {
    const directory = this.database === ":memory:" ? resolve("data") : dirname(resolve(this.database));
    mkdirSync(directory, { recursive: true });
    const stdoutPath = resolve(directory, "hub.out.log");
    const stderrPath = resolve(directory, "hub.err.log");
    const stdout = openSync(stdoutPath, "a");
    const stderr = openSync(stderrPath, "a");
    let child;
    try {
      child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
        cwd: process.cwd(),
        env: { ...process.env, [restartParentEnvironmentKey]: String(process.pid) },
        detached: true,
        windowsHide: true,
        stdio: ["ignore", stdout, stderr],
      });
    } finally {
      closeSync(stdout);
      closeSync(stderr);
    }
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      child.once("spawn", () => resolveSpawn());
      child.once("error", rejectSpawn);
    });
    child.unref();
  }
}

export async function waitForRestartParent(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const parentPid = Number(env[restartParentEnvironmentKey]);
  delete env[restartParentEnvironmentKey];
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0 || parentPid === process.pid) return;
  while (processAlive(parentPid)) await delay(100);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
