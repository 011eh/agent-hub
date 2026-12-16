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
  const result: Record<string, "held" | "free" | "unknown"> = {};
  for (const batch of chunkLockPaths(paths)) {
    try {
      const encoded = Buffer.from(JSON.stringify(batch)).toString("base64");
      const states = await powershell(`$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json; $r = @{}; foreach ($p in $paths) { try { $f = [IO.File]::Open($p, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None); $f.Dispose(); $r[$p] = 'free' } catch { $c = $_.Exception.GetBaseException().HResult -band 65535; if ($c -eq 32) { $r[$p] = 'held' } elseif ($c -eq 2 -or $c -eq 3) { $r[$p] = 'free' } else { $r[$p] = 'unknown' } } }; ConvertTo-Json -Compress -InputObject $r`) as Record<string, "held" | "free" | "unknown">;
      Object.assign(result, states);
    } catch {
      for (const path of batch) result[path] = "unknown";
    }
  }
  return result;
}

export function chunkLockPaths(paths: string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < paths.length; index += 40) chunks.push(paths.slice(index, index + 40));
  return chunks;
}

export interface CodexLockProcess {
  pid: number;
  source?: "cli" | "exec" | "other";
}

// Restart Manager reports users of the file. Attribute the lock only when it finds one process.
const lockProcessInterop = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CodexLockOwners {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct ProcessInfo {
    public int Pid;
    public System.Runtime.InteropServices.ComTypes.FILETIME Start;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string AppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
    public uint Type, Status, Session;
    [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  private static extern int RmStartSession(out uint handle, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  private static extern int RmRegisterResources(uint handle, uint count, string[] files, uint processes, IntPtr processList, uint services, IntPtr serviceList);
  [DllImport("rstrtmgr.dll")]
  private static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] ProcessInfo[] apps, out uint reasons);
  [DllImport("rstrtmgr.dll")]
  private static extern int RmEndSession(uint handle);

  public static int Find(string path) {
    uint handle, needed, count = 0, reasons;
    if (RmStartSession(out handle, 0, new StringBuilder(33)) != 0) return 0;
    try {
      if (RmRegisterResources(handle, 1, new[] { path }, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0) return 0;
      const int MoreData = 234;
      if (RmGetList(handle, out needed, ref count, null, out reasons) != MoreData || needed != 1) return 0;
      count = needed;
      var apps = new ProcessInfo[count];
      return RmGetList(handle, out needed, ref count, apps, out reasons) == 0 && count == 1 ? apps[0].Pid : 0;
    } finally { RmEndSession(handle); }
  }
}
`;

export async function codexLockProcesses(paths: string[]): Promise<Record<string, CodexLockProcess>> {
  const result: Record<string, CodexLockProcess> = {};
  if (process.platform !== "win32") return result;
  for (const batch of chunkLockPaths(paths)) {
    try {
      const encoded = Buffer.from(JSON.stringify(batch)).toString("base64");
      Object.assign(result, await powershell(String.raw`
Add-Type -TypeDefinition @'
${lockProcessInterop}
'@
$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json
$owners = @{}
foreach ($path in $paths) {
  $ownerPid = [CodexLockOwners]::Find($path)
  if ($ownerPid -gt 0) { $owners[$path] = @{ pid = $ownerPid } }
}
$filter = ($owners.Values | ForEach-Object { "ProcessId = $($_.pid)" } | Sort-Object -Unique) -join " OR "
if ($filter) {
  $modes = @{}
  Get-CimInstance Win32_Process -Filter $filter -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq "codex.exe" } | ForEach-Object {
    if ($_.CommandLine -match '^(?:"[^"]+"|\S+)\s+(?:exec|e)(?:\s|$)') { $modes[[int]$_.ProcessId] = "exec" }
    elseif ($_.CommandLine -match '^(?:"[^"]+"|\S+)\s+(?:resume|fork)(?:\s|$)') { $modes[[int]$_.ProcessId] = "cli" }
    elseif ($_.CommandLine -match '^(?:"[^"]+"|\S+)\s+(?:app-server|mcp-server)(?:\s|$)') { $modes[[int]$_.ProcessId] = "other" }
  }
  foreach ($owner in $owners.Values) {
    if ($modes.ContainsKey($owner.pid)) { $owner.source = $modes[$owner.pid] }
  }
}
ConvertTo-Json -Compress -InputObject $owners
`));
    } catch { /* Process attribution is optional. */ }
  }
  return result;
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

export async function codexTerminals(homeDir: string, ids: string[], loaded: Set<string> | (() => Promise<Set<string>>) | undefined, probe = lockStates, platform = process.platform): Promise<Map<string, TerminalState>> {
  if (!ids.length) return new Map();
  if (platform !== "win32") return new Map(ids.map(id => [id, { state: "unknown" }]));
  const lockDir = join(homeDir, "thread-writer-locks");
  let names: string[];
  try { names = await readdir(lockDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return new Map(ids.map(id => [id, { state: "unknown" }]));
    names = [];
  }
  const present = new Set(names);
  const paths = ids.filter(id => present.has(`${id}.lock`)).map(id => join(lockDir, `${id}.lock`));
  let states: Awaited<ReturnType<typeof lockStates>> = {};
  if (paths.length) {
    try { states = await probe(paths); } catch { states = {}; }
  }
  let appServerThreads = typeof loaded === "function" ? undefined : loaded;
  if (typeof loaded === "function" && Object.values(states).includes("held")) {
    try { appServerThreads = await loaded(); } catch { /* Held locks still require protection. */ }
  }
  return new Map<string, TerminalState>(ids.map((id): [string, TerminalState] => {
    if (!present.has(`${id}.lock`)) return [id, { state: "closed" }];
    const state = states[join(lockDir, `${id}.lock`)];
    if (state === "free") return [id, { state: "closed" }];
    if (state === "held") return [id, appServerThreads?.has(id) ? { state: "closed", holder: "app-server" } : { state: "open", holder: "other" }];
    return [id, { state: "unknown" }];
  }));
}
