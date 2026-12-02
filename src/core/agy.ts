import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ControlStartRequest, TurnHandle, TurnResult } from "../model/index.ts";
import { ControlError } from "../model/index.ts";

export class AgyDriver {
  private children = new Map<string, ChildProcess>();

  async start(request: ControlStartRequest): Promise<TurnHandle> {
    const nativeId = randomUUID();
    const windows = process.platform === "win32";
    const child = spawn("agy", ["-p", request.prompt], {
      cwd: request.cwd, windowsHide: true, detached: !windows,
      stdio: ["ignore", "pipe", "pipe"], env: process.env,
    });
    this.children.set(nativeId, child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const done = new Promise<TurnResult>(resolve => {
      child.once("error", error => resolve({ outcome: "failed", error: error.message }));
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
