import { setTimeout as delay } from "node:timers/promises";
import type { HubEvent, Job, SessionMeta, SessionStatus } from "../model/index.ts";
import type { HubAggregator } from "../core/aggregator.ts";

export const MAX_TEXT = 24000;
const MAX_FIELD = 1500;

export function truncate(text: string, limit = MAX_FIELD): string {
  if (text.length <= limit) return text;
  const marker = "\n[truncated]";
  return text.slice(0, Math.max(0, limit - marker.length)) + marker;
}

function eventSummary(event: HubEvent): Record<string, unknown> {
  const summary: Record<string, unknown> = { seq: event.seq, ts: truncate(event.ts, 100), type: event.type };
  switch (event.type) {
    case "message":
      summary.role = event.role;
      summary.itemId = event.itemId && truncate(event.itemId, 200);
      summary.text = truncate(event.text);
      break;
    case "message_delta":
      summary.itemId = truncate(event.itemId, 200);
      summary.text = truncate(event.text);
      break;
    case "reasoning": summary.text = truncate(event.text); break;
    case "tool_call":
      summary.callId = truncate(event.callId, 200);
      summary.name = truncate(event.name, 200);
      summary.input = truncate(JSON.stringify(event.input) ?? "");
      break;
    case "tool_call_update":
      summary.callId = truncate(event.callId, 200);
      summary.status = event.status;
      summary.output = truncate(event.output ?? event.outputDelta ?? "");
      summary.exitCode = event.exitCode;
      break;
    case "status_changed":
      summary.status = event.status;
      summary.marker = event.marker;
      summary.error = event.error && truncate(event.error);
      break;
    case "approval_request": summary.text = truncate(event.text); break;
    case "approval_resolved": summary.text = event.decision ?? "resolved"; break;
    case "plan":
      summary.entries = event.entries.slice(0, 10).map(entry => ({ text: truncate(entry.text, 150), status: entry.status }));
      if (event.entries.length > 10) summary.note = "[truncated] Plan has more than 10 entries";
      break;
    case "other": summary.label = truncate(event.label); break;
  }
  return summary;
}

function sessionSummary(meta: SessionMeta): Record<string, unknown> {
  return {
    id: truncate(meta.sessionId, 1024), machine: truncate(meta.machine, 100), kind: truncate(meta.kind, 100), status: meta.status,
    parentSessionId: meta.parentSessionId && truncate(meta.parentSessionId, 1024),
    subagentOf: meta.subagentOf,
    tasks: meta.tasks?.map(task => ({ id: task.id, kind: task.kind, status: task.status, label: truncate(task.label, 200), background: task.background, toolUseId: task.toolUseId, childSessionId: task.childSessionId, agentType: task.agentType, startedAt: task.startedAt, endedAt: task.endedAt, lastActivityAt: task.lastActivityAt, summary: task.summary && truncate(task.summary), exitCode: task.exitCode })),
    empty: meta.empty, loaded: meta.loaded,
    lastError: meta.lastError && { message: truncate(meta.lastError.message), at: meta.lastError.at },
    title: truncate(meta.title ?? "", 200), cwd: truncate(meta.cwd ?? "", 300), updatedAt: meta.updatedAt && truncate(meta.updatedAt, 100), lastPromptAt: meta.lastPromptAt && truncate(meta.lastPromptAt, 100),
  };
}

function jobText(job: Job): string {
  let fieldLimit = MAX_TEXT;
  let text = JSON.stringify(job);
  while (text.length > MAX_TEXT) {
    fieldLimit = Math.floor(fieldLimit * 0.75);
    text = JSON.stringify(job, (_key, value: unknown) => typeof value === "string" ? truncate(value, fieldLimit) : value);
  }
  return text;
}

export class HubTools {
  private hub: HubAggregator;
  constructor(hub: HubAggregator) { this.hub = hub; }

  async closeSession(sessionId: string): Promise<string> {
    this.hub.assertLocalControl(sessionId);
    if (!this.hub.jobs) throw new Error("Control is unavailable");
    await this.hub.jobs.close(sessionId);
    return JSON.stringify({ sessionId, closed: true });
  }

  async dispatch(input: unknown): Promise<string> {
    if (input && typeof input === "object" && "sessionId" in input && typeof input.sessionId === "string") this.hub.assertLocalControl(input.sessionId);
    if (!this.hub.jobs) throw new Error("Dispatch is unavailable");
    return jobText(await this.hub.jobs.dispatchChecked(input));
  }

  async getJob(id: string): Promise<string> {
    if (!this.hub.jobs) throw new Error("Dispatch is unavailable");
    return jobText(this.hub.jobs.get(id));
  }

  async cancelJob(id: string): Promise<string> {
    if (!this.hub.jobs) throw new Error("Dispatch is unavailable");
    return jobText(await this.hub.jobs.cancel(id));
  }

  async listSessions(filters: { kind?: string; status?: string; machine?: string; offset?: number; limit?: number; includeEmpty?: boolean } = {}): Promise<string> {
    const params = new URLSearchParams();
    for (const key of ["kind", "status", "machine"] as const) if (filters[key]) params.set(key, filters[key]);
    const sessions = (await this.hub.sessions(params)).filter(session => filters.includeEmpty || session.empty !== true);
    const machines: Record<string, unknown>[] = [];
    let machinesTruncated = false;
    for (const machine of await this.hub.machines()) {
      machines.push({
        name: truncate(machine.name, 100),
        label: truncate(machine.label?.trim() || machine.name, 100),
        ...(machine.hostname ? { hostname: truncate(machine.hostname, 100) } : {}),
        online: machine.online,
        lastError: machine.online ? undefined : truncate(machine.error ?? "Peer unavailable", 300),
      });
      if (JSON.stringify(machines).length > MAX_TEXT / 2) {
        machines.pop();
        machinesTruncated = true;
        break;
      }
    }
    const offset = Math.max(0, filters.offset ?? 0);
    const limit = Math.min(100, filters.limit ?? 50);
    const shown: Record<string, unknown>[] = [];
    const result = { sessions: shown, machines, machinesTruncated, total: sessions.length, nextOffset: offset, hasMore: offset < sessions.length };
    for (const meta of sessions.slice(offset, offset + limit)) {
      const summary = sessionSummary(meta);
      shown.push(summary);
      if (JSON.stringify(result).length > MAX_TEXT - 100) { shown.pop(); break; }
    }
    result.nextOffset = offset + shown.length;
    result.hasMore = result.nextOffset < sessions.length;
    return JSON.stringify(result);
  }

  async getSession(id: string, since = 0, limit = 50): Promise<string> {
    const meta = await this.hub.session(id);
    const page = await this.hub.events(id, new URLSearchParams({ since: String(since), limit: String(Math.min(limit, 100)) }));
    const events: Record<string, unknown>[] = [];
    const limits = (await this.hub.limits()).filter(value => value.machine === meta.machine && value.kind === meta.kind);
    const result = { session: { ...sessionSummary(meta), context: meta.context, details: meta.details }, limits, events, nextCursor: since, hasMore: page.hasMore, note: "Long fields are marked [truncated]. Continue with nextCursor." };
    for (const event of page.items) {
      const summary = eventSummary(event);
      if (JSON.stringify(result).length + JSON.stringify(summary).length > MAX_TEXT - 100) {
        if (events.length) break;
        events.push({ seq: event.seq, type: event.type, note: "[truncated] Event summary exceeds the response budget" });
        result.nextCursor = event.seq;
        break;
      }
      events.push(summary);
      result.nextCursor = event.seq;
    }
    result.hasMore ||= events.length < page.items.length;
    return JSON.stringify(result);
  }

  async tailOutput(id: string, lines: number): Promise<string> {
    const requestedLines = Math.max(1, Math.min(200, lines));
    const page = await this.hub.events(id, new URLSearchParams({ tail: "1", limit: "500" }));
    let text = "";
    for (const event of page.items) {
      if (event.type === "message" || event.type === "message_delta" || event.type === "reasoning") {
        text += event.text.slice(-MAX_TEXT * 2) + (event.type === "message_delta" ? "" : "\n");
      }
      if (event.type === "tool_call_update") text += (event.output ?? event.outputDelta ?? "").slice(-MAX_TEXT * 2) + "\n";
      text = text.slice(-MAX_TEXT * 2);
    }
    const output = text.trimEnd().split("\n").slice(-requestedLines).join("\n");
    const result = {
      id: truncate(id, 1024), output, nextCursor: page.nextCursor, olderEventsOmitted: page.hasMore,
      note: "Tail of the latest 500 durable events. Long output is marked [truncated].",
    };
    // Measure serialized output because JSON escaping can expand one character to six.
    let budget = Math.min(output.length, MAX_TEXT);
    while (JSON.stringify(result).length > MAX_TEXT) {
      budget = Math.floor(budget * 0.75);
      const tail = output.slice(-budget);
      result.output = "[truncated]\n" + tail;
    }
    return JSON.stringify(result);
  }

  async waitFor(id: string, status: SessionStatus, timeoutSec = 30, signal?: AbortSignal): Promise<string> {
    const deadline = Date.now() + Math.min(50, Math.max(0, timeoutSec)) * 1000;
    while (true) {
      const meta = await this.hub.session(id, false, signal);
      if (meta.status === status) return JSON.stringify({ matched: true, session: sessionSummary(meta) });
      if (Date.now() >= deadline) return JSON.stringify({ matched: false, timedOut: true, session: sessionSummary(meta) });
      await delay(Math.min(500, deadline - Date.now()), undefined, { signal });
    }
  }
}
