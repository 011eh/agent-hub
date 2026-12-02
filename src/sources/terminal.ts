import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { TerminalState } from "../model/index.ts";

async function powershell(script: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$ErrorActionPreference = 'Stop'; " + script, "utf16le").toString("base64")], { windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) { reject(error); return; }
      try { resolve(JSON.parse(stdout.replace(/^\uFEFF/, "").trim() || "{}")); } catch (error) { reject(error); }
    });
  });
}

export async function processStarts(pids: number[]): Promise<Record<string, string>> {
  if (!pids.length) return {};
  if (process.platform !== "win32") throw new Error("Process FILETIME unavailable");
  const filter = pids.map(pid => `ProcessId = ${pid}`).join(" OR ");
  return await powershell(`$r = @{}; Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { $r[[string]$_.ProcessId] = [string]$_.CreationDate.ToFileTimeUtc() }; ConvertTo-Json -Compress -InputObject $r`) as Record<string, string>;
}

export async function lockStates(paths: string[]): Promise<Record<string, "held" | "free" | "unknown">> {
  if (!paths.length || process.platform !== "win32") return {};
  const encoded = Buffer.from(JSON.stringify(paths)).toString("base64");
  return await powershell(`$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json; $r = @{}; foreach ($p in $paths) { try { $f = [IO.File]::Open($p, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None); $f.Dispose(); $r[$p] = 'free' } catch { $c = $_.Exception.GetBaseException().HResult -band 65535; if ($c -eq 32) { $r[$p] = 'held' } elseif ($c -eq 2 -or $c -eq 3) { $r[$p] = 'free' } else { $r[$p] = 'unknown' } } }; ConvertTo-Json -Compress -InputObject $r`) as Record<string, "held" | "free" | "unknown">;
}

export interface ClaudeTerminalOptions {
  homeDir: string;
  processStarts?: typeof processStarts;
}
export class ClaudeTerminals {
  private options: ClaudeTerminalOptions;
  constructor(options: ClaudeTerminalOptions) { this.options = options; }
  async check(ids: string[], ended: Map<string, number> = new Map(), ignoredPids: number[] = []): Promise<Map<string, TerminalState>> {
    const result = new Map<string, TerminalState>();
    if (!ids.length) return result;
    let names: string[];
    try { names = await readdir(join(this.options.homeDir, "sessions")); }
    catch (error) {
      const state = (error as NodeJS.ErrnoException).code === "ENOENT" ? "closed" : "unknown";
      return new Map(ids.map(id => [id, { state: ended.get(id) ? "closed" : state }]));
    }
    const records: Record<string, unknown>[] = [];
    let unexpected = false;
    for (const name of names.filter(name => name.endsWith(".json"))) {
      if (ignoredPids.some(pid => name === `${pid}.json`)) continue;
      try {
        const record = JSON.parse(await readFile(join(this.options.homeDir, "sessions", name), "utf8"));
        if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0 || typeof record.sessionId !== "string" || !/^[1-9]\d*$/.test(String(record.procStart)) || typeof record.status !== "string" || typeof record.kind !== "string" || name !== `${record.pid}.json`) { unexpected = true; continue; }
        if (ids.includes(record.sessionId) && !ignoredPids.includes(record.pid)) records.push(record);
      } catch { unexpected = true; }
    }
    let starts: Record<string, string> = {};
    let failed = false;
    try { starts = await (this.options.processStarts ?? processStarts)([...new Set(records.map(record => record.pid as number))]); } catch { failed = true; }
    for (const id of ids) {
      let state: TerminalState = { state: unexpected && !ended.get(id) ? "unknown" : "closed" };
      for (const record of records.filter(record => record.sessionId === id)) {
        try {
          const recorded = BigInt(record.procStart as string | number);
          const startMs = Number(recorded / 10_000n - 11_644_473_600_000n);
          if ((ended.get(id) ?? 0) >= startMs) continue;
          if (failed) { state = { state: "unknown" }; continue; }
          const actual = starts[String(record.pid)];
          if (actual === undefined) continue;
          const difference = BigInt(actual) - recorded;
          if (difference < -10_000_000n || difference > 10_000_000n) continue;
          state = { state: "open", pid: record.pid as number, busy: record.status === "busy", holder: "terminal" };
          break;
        } catch { state = { state: "unknown" }; }
      }
      result.set(id, state);
    }
    return result;
  }
}

export async function codexTerminals(homeDir: string, ids: string[], loaded: Set<string> | undefined, probe = lockStates, platform = process.platform): Promise<Map<string, TerminalState>> {
  if (platform !== "win32") return new Map(ids.map(id => [id, { state: "unknown" }]));
  const paths = ids.map(id => join(homeDir, "thread-writer-locks", `${id}.lock`));
  let states: Awaited<ReturnType<typeof lockStates>>;
  try { states = await probe(paths); } catch { states = {}; }
  return new Map<string, TerminalState>(ids.map((id, index): [string, TerminalState] => {
    const state = states[paths[index]!];
    if (state === "free") return [id, { state: "closed" }];
    if (state === "held") return [id, loaded?.has(id) ? { state: "closed", holder: "app-server" } : loaded ? { state: "open", holder: "other" } : { state: "unknown" }];
    return [id, { state: "unknown" }];
  }));
}
