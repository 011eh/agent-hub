import type { Job } from "./model";
import type { HubLogEntry, McpCallEntry, SystemHealth } from "../../src/model/system";

export const systemPageBatchSize = 40;

const handshakeMethods = new Set(["initialize", "notifications/initialized", "tools/list"]);

export function isHandshakeCall(call: McpCallEntry): boolean {
  return handshakeMethods.has(call.method);
}

export function isUnsupportedMcpProbe(call: McpCallEntry): boolean {
  return call.method === "server/discover" && !call.ok && /^HTTP 400\b/i.test(call.error ?? "");
}

export interface McpHandshakeGroup {
  client: string;
  calls: McpCallEntry[];
  last: string;
}

function handshakeClient(client: string | undefined, fallback: string): string {
  return (client || fallback).replace(/\s+\(sdk-cli\)$/i, "");
}

export function groupMcpHandshakes(calls: McpCallEntry[], fallback = "Unknown client"): McpHandshakeGroup[] {
  const groups = new Map<string, McpHandshakeGroup>();
  for (const call of calls) {
    if (!isHandshakeCall(call)) continue;
    const client = handshakeClient(call.client, fallback);
    const group = groups.get(client) ?? { client, calls: [], last: call.time };
    group.calls.push(call);
    if (call.time > group.last) group.last = call.time;
    groups.set(client, group);
  }
  return [...groups.values()].map(group => ({
    ...group,
    calls: group.calls.sort((a, b) => a.time.localeCompare(b.time) || a.id - b.id),
  })).sort((a, b) => b.last.localeCompare(a.last));
}

export function visibleMcpActivity(calls: McpCallEntry[]): McpCallEntry[] {
  return calls.filter(call => !isHandshakeCall(call) && (call.method === "tools/call" || !call.ok));
}

export function normalizeMcpProbeLog(entry: HubLogEntry): HubLogEntry {
  if (entry.component !== "mcp" || entry.level !== "error" || !/^server\/discover · error: HTTP 400(?: ·|$)/i.test(entry.message)) return entry;
  return { ...entry, level: "info", message: entry.message.replace(/error: HTTP 400/i, "unsupported") };
}

export interface RepeatedLogGroup {
  entries: HubLogEntry[];
}

export function groupRepeatedLogs(entries: HubLogEntry[]): RepeatedLogGroup[] {
  const groups: RepeatedLogGroup[] = [];
  for (const entry of entries) {
    const previous = groups.at(-1);
    const latest = previous?.entries.at(-1);
    if (previous && latest && latest.level === entry.level && latest.component === entry.component && latest.message === entry.message) {
      previous.entries.push(entry);
    } else {
      groups.push({ entries: [entry] });
    }
  }
  return groups;
}

export function sortAndFilterSystemJobs(
  jobs: Job[],
  state: Job["state"] | "",
  directory: string,
  sessionDirectories: ReadonlyMap<string, string>,
): Job[] {
  return jobs.filter(job => {
    if (state && job.state !== state) return false;
    if (directory && (job.cwd || sessionDirectories.get(job.sessionId ?? "") || "") !== directory) return false;
    return true;
  }).slice().sort((a, b) => {
    const rank = (job: Job) => job.state === "running" ? 0 : job.state === "queued" ? 1 : 2;
    return rank(a) - rank(b) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
  });
}

export interface LowQuotaNotice {
  machine: string;
  kind: string;
  windowMinutes: number;
  remaining: number;
}

export function lowQuotaNotices(health: SystemHealth): LowQuotaNotice[] {
  return (health.limits ?? []).flatMap(limit => [limit.primary, limit.secondary]
    .filter((window): window is NonNullable<typeof window> => !!window && window.windowMinutes > 0 && Number.isFinite(window.usedPercent))
    .map(window => ({ machine: limit.machine, kind: limit.kind, windowMinutes: window.windowMinutes, remaining: 100 - window.usedPercent }))
    .filter(notice => notice.remaining < 20));
}

export function recentFailedJobs(jobs: Job[], limit = 3): Job[] {
  return jobs.filter(job => job.state === "failed")
    .slice().sort((a, b) => (b.endedAt ?? b.createdAt).localeCompare(a.endedAt ?? a.createdAt))
    .slice(0, limit);
}
