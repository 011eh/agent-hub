import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { agenthubHome } from "./home.ts";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export interface HubRuntimeInfo {
  pid: number;
  port: number;
  lanListen?: string;
  machine: string;
  startedAt: string;
  version: string;
}

export function runtimeFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(agenthubHome(env), "hub.json");
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export async function readRuntimeFile(env: NodeJS.ProcessEnv = process.env): Promise<HubRuntimeInfo | undefined> {
  try {
    const info = JSON.parse(await readFile(runtimeFilePath(env), "utf8")) as HubRuntimeInfo | null;
    if (!info || !Number.isSafeInteger(info.pid) || info.pid <= 0 ||
      !Number.isInteger(info.port) || info.port < 1 || info.port > 65535 ||
      typeof info.machine !== "string" || !info.machine ||
      typeof info.startedAt !== "string" || typeof info.version !== "string" ||
      (info.lanListen !== undefined && typeof info.lanListen !== "string")) return undefined;
    return info;
  } catch { return undefined; }
}

export async function writeRuntimeFile(info: HubRuntimeInfo, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const path = runtimeFilePath(env);
  const temporary = `${path}.${info.pid}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify(info, null, 2) + "\n", { flag: "wx" });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export async function removeRuntimeFile(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if ((await readRuntimeFile(env))?.pid === process.pid) await rm(runtimeFilePath(env), { force: true });
}
