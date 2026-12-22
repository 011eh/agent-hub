import { setTimeout as delay } from "node:timers/promises";
import type { HubEvent, Job, SessionMeta, SessionStatus, TaskStatus } from "../model/index.ts";
import type { HubAggregator, McpCaller } from "../core/aggregator.ts";

export const MAX_TEXT = 24000;
const MAX_FIELD = 1500;
// Tool inputs and outputs dominate session pages, so they are cut shorter unless the caller asks for more.
const MAX_TOOL_FIELD = 400;
const TOOL_SUMMARY = 160;
// One expanded record can afford more than a page of them.
const EXPANDED_FIELD = 4000;
export const MAX_REQUESTED_FIELD = 8000;
const RESUME_DEFAULT_EVENTS = 12;
const RESUME_MAX_EVENTS = 20;
const RESUME_SCAN_LIMIT = 500;
const RESUME_MESSAGE_FIELD = 1800;
const RESUME_TOOL_FIELD = 200;
const RESUME_DETAIL_FIELD = 500;
const DIGEST_RAW_CAP = 1000;
const DIGEST_LOOKAHEAD = 200;
const DEFAULT_JOB_FINAL_TEXT = 4000;
const MAX_JOB_FINAL_TEXT = MAX_TEXT - 1000;
const JOB_ERROR_FIELD = 1000;

export function truncate(text: string, limit = MAX_FIELD): string {
  if (text.length <= limit) return text;
  const marker = "\n[truncated]";
  return text.slice(0, Math.max(0, limit - marker.length)) + marker;
}

function localIso(utc: string): string {
  const date = new Date(utc);
  if (Number.isNaN(date.getTime())) return utc;
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

/** Rewrites UTC timestamp fields (`ts`, `*At`) in a JSON tool result to the hub machine's local offset, so agents and users read the same clock. */
export function localizeTimestamps(json: string): string {
  return json.replace(/"((?:ts|[A-Za-z]+At))":"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)"/g, (_all, key: string, value: string) => `"${key}":"${localIso(value)}"`);
}

function eventSummary(event: HubEvent, fieldLimit?: number): Record<string, unknown> {
  const textLimit = fieldLimit ?? MAX_FIELD;
  const toolLimit = fieldLimit ?? MAX_TOOL_FIELD;
  const summary: Record<string, unknown> = { seq: event.seq, ts: truncate(event.ts, 100), type: event.type };
  switch (event.type) {
    case "message":
      summary.role = event.role;
      summary.itemId = event.itemId && truncate(event.itemId, 200);
      summary.text = truncate(event.text, textLimit);
      break;
    case "message_delta":
      summary.itemId = truncate(event.itemId, 200);
      summary.text = truncate(event.text, textLimit);
      break;
    case "subagent_message":
      summary.sender = truncate(event.sender, 200);
      summary.recipient = truncate(event.recipient, 200);
      summary.messageType = event.messageType;
      summary.text = truncate(event.text, textLimit);
      break;
    case "reasoning": summary.text = truncate(event.text, textLimit); break;
    case "tool_call":
      summary.callId = truncate(event.callId, 200);
      summary.name = truncate(event.name, 200);
      summary.input = truncate(JSON.stringify(event.input) ?? "", toolLimit);
      break;
    case "tool_call_update":
      summary.callId = truncate(event.callId, 200);
      summary.status = event.status;
      summary.output = truncate(event.output ?? event.outputDelta ?? "", toolLimit);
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

type ResumeOptions = {
  limit?: number;
  sinceSeq?: number;
  includeTimestamps?: boolean;
  includeToolDetails?: boolean;
  includeReasoning?: boolean;
  includeStatusEvents?: boolean;
  includeNote?: boolean;
};

type MessageEvent = Extract<HubEvent, { type: "message" }>;
type ToolEvent = Extract<HubEvent, { type: "tool_call" | "tool_call_update" }>;

function groupToolEvents(events: HubEvent[], sinceSeq?: number) {
  const groups = new Map<string, ToolEvent[]>();
  for (const event of events) {
    if (event.type !== "tool_call" && event.type !== "tool_call_update") continue;
    // A new update can refer to a call made before the refresh cursor.
    if (event.type === "tool_call_update" && sinceSeq !== undefined && event.seq <= sinceSeq) continue;
    const group = groups.get(event.callId) ?? [];
    group.push(event);
    groups.set(event.callId, group);
  }
  return groups;
}

function toolResult(events: ToolEvent[], outputLimit: number) {
  let status: TaskStatus | undefined;
  let exitCode: number | undefined;
  let output: string | undefined;
  let outputDelta = "";
  for (const event of events) {
    if (event.type !== "tool_call_update") continue;
    if (event.status !== undefined) status = event.status;
    if (event.exitCode !== undefined) exitCode = event.exitCode;
    if (event.output !== undefined) output = event.output;
    else if (output === undefined && event.outputDelta && outputDelta.length <= outputLimit) {
      outputDelta += event.outputDelta.slice(0, outputLimit + 1 - outputDelta.length);
    }
  }
  const text = output ?? (outputDelta || undefined);
  return { status, exitCode, output: text === undefined ? undefined : truncate(text, outputLimit) };
}

function resumeMessage(event: MessageEvent, options: ResumeOptions) {
  return {
    seq: event.seq, ts: options.includeTimestamps ? event.ts : undefined,
    role: event.role, text: truncate(event.text, RESUME_MESSAGE_FIELD),
  };
}

function resumeEventSummary(event: HubEvent, options: ResumeOptions, tools: Map<string, ToolEvent[]>): Record<string, unknown> | undefined {
  const summary: Record<string, unknown> = { type: event.type };
  if (options.includeTimestamps) summary.ts = event.ts;
  switch (event.type) {
    case "message":
      return event.text.trim() ? { type: event.type, ...resumeMessage(event, options) } : undefined;
    case "subagent_message":
      if (!event.text.trim()) return;
      if (event.sender) summary.sender = truncate(event.sender, 100);
      if (event.recipient) summary.recipient = truncate(event.recipient, 100);
      summary.text = truncate(event.text, RESUME_MESSAGE_FIELD);
      break;
    case "reasoning":
      if (!options.includeReasoning || !event.text.trim()) return;
      summary.text = truncate(event.text, RESUME_DETAIL_FIELD);
      break;
    case "tool_call":
    case "tool_call_update": {
      const group = tools.get(event.callId)!;
      if (group.at(-1) !== event) return;
      const call = group.find(item => item.type === "tool_call");
      const details = options.includeToolDetails;
      const result = toolResult(group, details ? RESUME_DETAIL_FIELD : RESUME_TOOL_FIELD);
      if (!result.output?.trim()) {
        result.output = undefined;
        const failed = result.status === "failed" || result.status === "killed" || !!result.exitCode;
        if (!details && !failed && (call?.name.toLowerCase() === "wait" || result.status !== "running")) return;
      }
      if (call) {
        summary.type = "tool_call";
        if (call.name) summary.name = truncate(call.name, 200);
      }
      if (details) {
        if (event.callId) summary.callId = truncate(event.callId, 200);
        if (call?.title) summary.title = truncate(call.title, RESUME_DETAIL_FIELD);
        if (call?.input !== undefined) summary.input = truncate(JSON.stringify(call.input), RESUME_DETAIL_FIELD);
      }
      return { ...summary, ...result };
    }
    case "status_changed":
      if (!options.includeStatusEvents) return;
      summary.status = event.status;
      summary.marker = event.marker;
      if (event.error) summary.error = truncate(event.error, RESUME_MESSAGE_FIELD);
      break;
    case "approval_request":
      if (event.requestId) summary.requestId = truncate(event.requestId, 200);
      if (event.text) summary.text = truncate(event.text, RESUME_MESSAGE_FIELD);
      break;
    case "approval_resolved":
    case "async_question_resolved":
      if (event.requestId) summary.requestId = truncate(event.requestId, 200);
      summary.decision = event.decision;
      break;
    case "plan":
      if (!event.entries.length) return;
      summary.entries = event.entries.slice(0, 8).map(entry => ({ text: truncate(entry.text, 200), status: entry.status }));
      break;
    case "other":
      if (!event.label.trim()) return;
      summary.label = truncate(event.label, 200);
      break;
    case "message_delta":
      return;
  }
  return summary;
}

/** `running` keeps unfinished tasks only; finished shell commands otherwise dominate every response. */
function sessionSummary(meta: SessionMeta, tasks: "count" | "running" | "all" = "running", compactDefaults = false, omitMachine = false): Record<string, unknown> {
  const running = meta.tasks?.filter(task => task.status === "running") ?? [];
  const shown = tasks === "all" ? meta.tasks : tasks === "running" && running.length ? running : undefined;
  const summary: Record<string, unknown> = {
    id: truncate(meta.sessionId, 1024), machine: truncate(meta.machine, 100), kind: truncate(meta.kind, 100), status: meta.status,
    parentSessionId: meta.parentSessionId && truncate(meta.parentSessionId, 1024),
    subagentOf: meta.subagentOf,
    runningTasks: running.length || undefined,
    tasks: shown?.map(task => ({ id: task.id, kind: task.kind, status: task.status, label: truncate(task.label, 200), background: task.background, toolUseId: task.toolUseId, childSessionId: task.childSessionId, agentType: task.agentType, startedAt: task.startedAt, endedAt: task.endedAt, lastActivityAt: task.lastActivityAt, summary: task.summary && truncate(task.summary), exitCode: task.exitCode })),
    empty: meta.empty || undefined, loaded: meta.loaded || undefined, stale: meta.stale, staleReason: meta.staleReason,
    pendingAsyncQuestion: meta.pendingAsyncQuestion && {
      turnActive: meta.pendingAsyncQuestion.turnActive,
      questions: meta.pendingAsyncQuestion.questions.map(question => ({
        ...question, question: truncate(question.question), id: question.id && truncate(question.id, 200),
        header: question.header && truncate(question.header, 200),
        options: question.options.map(option => ({ label: truncate(option.label, 200), description: option.description && truncate(option.description) })),
      })),
    },
    lastError: meta.lastError && {
      message: truncate(meta.lastError.message), at: meta.lastError.at, kind: meta.lastError.kind,
      ...(meta.lastError.kind === "context_overflow" ? { hint: "This session cannot be resumed. Start a new session with a summary of the progress." } : {}),
    },
    title: truncate(meta.title ?? "", 200), cwd: truncate(meta.cwd ?? "", 300), updatedAt: meta.updatedAt && truncate(meta.updatedAt, 100), lastPromptAt: meta.lastPromptAt && truncate(meta.lastPromptAt, 100),
  };
  if (compactDefaults) {
    if (!meta.stale) delete summary.stale;
    if (!meta.title?.trim()) delete summary.title;
    if (!meta.cwd?.trim()) delete summary.cwd;
    if (omitMachine) delete summary.machine;
    for (const field of ["parentSessionId", "subagentOf", "updatedAt", "lastPromptAt"] as const) {
      if (summary[field] === "") delete summary[field];
    }
    if (Array.isArray(summary.tasks) && summary.tasks.length === 0) delete summary.tasks;
    if (meta.pendingAsyncQuestion && meta.pendingAsyncQuestion.questions.length === 0) delete summary.pendingAsyncQuestion;
  }
  return summary;
}

function jobSummary(job: Job, options: { includeFinalText?: boolean; maxChars?: number } = {}): Record<string, unknown> {
  const result: Record<string, unknown> = {
    id: job.id,
    state: job.state,
    ...(job.sessionId ? { sessionId: job.sessionId } : {}),
    ...(job.exitCode !== undefined && job.exitCode !== null ? { exitCode: job.exitCode } : {}),
    ...(job.error ? { error: truncate(job.error, JOB_ERROR_FIELD) } : {}),
    ...(job.forwardedInput?.consumed === undefined ? {} : { forwardedInput: { consumed: job.forwardedInput.consumed } }),
    ...(job.retry ? { retry: { ...job.retry, lastError: truncate(job.retry.lastError, JOB_ERROR_FIELD) } } : {}),
  };
  if (options.includeFinalText && job.finalText !== undefined && job.finalText !== null) {
    const maxChars = Math.max(100, Math.min(MAX_JOB_FINAL_TEXT, Math.floor(options.maxChars ?? DEFAULT_JOB_FINAL_TEXT)));
    result.finalText = truncate(job.finalText, maxChars);
  }
  return result;
}

function waitSessionSummary(meta: SessionMeta): Record<string, unknown> {
  return {
    id: truncate(meta.sessionId, 1024),
    status: meta.status,
    ...(meta.lastError ? { lastError: {
      message: truncate(meta.lastError.message, JOB_ERROR_FIELD),
      ...(meta.lastError.kind ? { kind: meta.lastError.kind } : {}),
    } } : {}),
    ...(meta.pendingApprovals?.length ? { pendingApproval: true } : {}),
    ...(meta.pendingAsyncQuestion ? { pendingQuestion: true } : {}),
  };
}

function boundedText(value: unknown, maxLength = MAX_TEXT): string {
  let fieldLimit = maxLength;
  let text = JSON.stringify(value);
  while (text.length > maxLength) {
    fieldLimit = Math.floor(fieldLimit * 0.75);
    text = JSON.stringify(value, (_key, field: unknown) => typeof field === "string" ? truncate(field, fieldLimit) : field);
  }
  return text;
}

type DigestCandidate = {
  summary: Record<string, unknown>;
  firstSeq: number;
  seq: number;
};

type DeltaGroup = { itemId: string; deltas: Extract<HubEvent, { type: "message_delta" }>[] };

function digestDeltaGroups(events: HubEvent[]): Map<string, DeltaGroup> {
  const groups = new Map<string, DeltaGroup>();
  for (const event of events) {
    if (event.type !== "message_delta") continue;
    const group = groups.get(event.itemId) ?? { itemId: event.itemId, deltas: [] };
    group.deltas.push(event);
    groups.set(event.itemId, group);
  }
  return groups;
}

function digestRecord(event: HubEvent, fieldLimit: number | undefined, firstSeq = event.seq, lastEvent = event): DigestCandidate {
  const summary = eventSummary(event, fieldLimit);
  summary.seq = lastEvent.seq;
  summary.ts = truncate(lastEvent.ts, 100);
  if (firstSeq !== lastEvent.seq) summary.firstSeq = firstSeq;
  return { summary, firstSeq, seq: lastEvent.seq };
}

function digestMessage(group: DeltaGroup, complete: Extract<HubEvent, { type: "message" }> | undefined, fieldLimit: number | undefined, streaming: boolean): DigestCandidate {
  const first = group.deltas[0]!;
  const last = complete ?? group.deltas.at(-1)!;
  if (complete) {
    const record = digestRecord(complete, fieldLimit, first.seq, complete);
    if (!complete.text) record.summary.text = truncate(group.deltas.map(delta => delta.text).join(""), fieldLimit ?? MAX_FIELD);
    return record;
  }
  const summary: Record<string, unknown> = {
    seq: last.seq,
    ts: truncate(last.ts, 100),
    type: "message",
    role: "assistant",
    itemId: truncate(group.itemId, 200),
    text: truncate(group.deltas.map(delta => delta.text).join(""), fieldLimit ?? MAX_FIELD),
    streaming,
  };
  if (first.seq !== last.seq) summary.firstSeq = first.seq;
  return { summary, firstSeq: first.seq, seq: last.seq };
}

/** One line saying what a tool call did: the agent's own description when present, otherwise its main argument. */
function toolSummary(call: Extract<HubEvent, { type: "tool_call" }>): string | undefined {
  const input = call.input && typeof call.input === "object" ? call.input as Record<string, unknown> : {};
  const text = [input.description, input.command, input.file_path, input.path, input.pattern, input.query, input.tag, call.title]
    .find((value): value is string => typeof value === "string" && !!value.trim() && value !== call.name)
    ?? (typeof call.input === "string" ? call.input : call.input === undefined || !Object.keys(input).length ? "" : JSON.stringify(call.input));
  // Codex records the shell executable and its flags before the actual command.
  const line = text.replace(/^"?[^\n"]*?\b(?:pwsh|powershell|bash|zsh|sh|cmd)(?:\.exe)?"?\s+(?:-\w+\s+)*?(?:-Command|-l?c|\/c)\s+/i, "").replace(/\s+/g, " ").trim();
  return line.length > TOOL_SUMMARY ? `${line.slice(0, TOOL_SUMMARY - 1)}…` : line || undefined;
}

/** Replaces tool input and output with one line; a failure keeps its output because that is the reason. */
function compactTool(summary: Record<string, unknown>, call?: Extract<HubEvent, { type: "tool_call" }>): void {
  const failed = summary.status === "failed" || summary.status === "killed" || !!summary.exitCode;
  if (call) summary.summary = toolSummary(call);
  delete summary.input;
  delete summary.firstSeq;
  if (!failed || !summary.output) delete summary.output;
  if (!summary.exitCode) delete summary.exitCode;
}

function digestToolCall(events: ToolEvent[], fieldLimit: number | undefined, details: boolean): DigestCandidate | undefined {
  const call = events.find(event => event.type === "tool_call");
  if (!call) return undefined;
  const record = digestRecord(call, fieldLimit, events[0]!.seq, events.at(-1)!);
  Object.assign(record.summary, toolResult(events, fieldLimit ?? MAX_TOOL_FIELD));
  if (!details) compactTool(record.summary, call);
  return record;
}

function digestCandidates(events: HubEvent[], fieldLimit: number | undefined, resolved: Map<string, Extract<HubEvent, { type: "message" }>>, tail: boolean, blockedEdgeItems = new Set<string>(), priorStatusEvents: HubEvent[] = [], toolDetails = false): { records: DigestCandidate[]; omittedFirstSeq?: number } {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const groups = digestDeltaGroups(ordered);
  const messages = new Map<string, Extract<HubEvent, { type: "message" }>>();
  for (const event of ordered) {
    if (event.type === "message" && event.itemId !== undefined) messages.set(event.itemId, event);
  }
  for (const [itemId, event] of resolved) messages.set(itemId, event);
  const rawMax = ordered.at(-1)?.seq ?? 0;
  const records: DigestCandidate[] = [];
  const groupedItems = new Set<string>();
  for (const group of groups.values()) {
    const complete = messages.get(group.itemId);
    const lastDelta = group.deltas.at(-1)!;
    const edge = !complete && (lastDelta.seq === rawMax || blockedEdgeItems.has(group.itemId));
    if (edge && !tail) {
      // The caller can retry from this boundary once the final message exists.
      continue;
    }
    records.push(digestMessage(group, complete, fieldLimit, !complete));
    groupedItems.add(group.itemId);
  }
  const toolGroups = groupToolEvents(ordered);
  const groupedToolSeqs = new Set<number>();
  for (const group of toolGroups.values()) {
    const candidate = digestToolCall(group, fieldLimit, toolDetails);
    if (!candidate) continue;
    records.push(candidate);
    for (const event of group) groupedToolSeqs.add(event.seq);
  }
  const lastStatus = { signature: "" };
  for (const event of [...priorStatusEvents].sort((a, b) => a.seq - b.seq)) {
    if (event.type !== "status_changed") continue;
    const signature = JSON.stringify({ status: event.status, marker: event.marker, error: event.error, turnId: event.turnId });
    if (!event.error || signature !== lastStatus.signature) lastStatus.signature = signature;
  }
  for (const event of ordered) {
    if (event.type === "message_delta") continue;
    if (event.type === "message" && event.itemId !== undefined && groupedItems.has(event.itemId)) continue;
    if ((event.type === "tool_call" || event.type === "tool_call_update") && groupedToolSeqs.has(event.seq)) continue;
    const candidate = digestRecord(event, fieldLimit);
    if (event.type === "tool_call_update" && !toolDetails) compactTool(candidate.summary);
    if (event.type === "status_changed") {
      const signature = JSON.stringify({ status: event.status, marker: event.marker, error: event.error, turnId: event.turnId });
      if (!event.error && signature === lastStatus.signature) continue;
      lastStatus.signature = signature;
    }
    records.push(candidate);
  }
  records.sort((a, b) => a.seq - b.seq || a.firstSeq - b.firstSeq);
  const unresolved = [...groups.values()]
    .filter(group => !tail && !messages.has(group.itemId) && (group.deltas.at(-1)!.seq === rawMax || blockedEdgeItems.has(group.itemId)))
    .map(group => group.deltas[0]!.seq)
    .sort((a, b) => a - b);
  return { records, omittedFirstSeq: unresolved[0] };
}

export class HubTools {
  private hub: HubAggregator;
  constructor(hub: HubAggregator) { this.hub = hub; }

  async closeSession(requestedId: string): Promise<string> {
    const sessionId = await this.hub.resolveSessionId(requestedId);
    this.hub.assertLocalControl(sessionId);
    if (!this.hub.jobs) throw new Error("Control is unavailable");
    await this.hub.jobs.close(sessionId);
    return JSON.stringify({ sessionId, closed: true });
  }

  async dispatch(input: unknown, caller: McpCaller = {}): Promise<string> {
    if (input && typeof input === "object" && "sessionId" in input && typeof input.sessionId === "string") {
      input = { ...input, sessionId: await this.hub.resolveSessionId(input.sessionId) };
      this.hub.assertLocalControl((input as { sessionId: string }).sessionId);
    }
    if (!this.hub.jobs) throw new Error("Dispatch is unavailable");
    let defaultCwd: string | undefined;
    if (input && typeof input === "object" && "prompt" in input && typeof input.prompt === "string") {
      const request = input as { prompt: string; sessionId?: unknown; parentSessionId?: unknown; cwd?: unknown };
      const target = typeof request.sessionId === "string" ? request.sessionId : undefined;
      const identified = !!(caller.codexThreadId || caller.claudeToolUseId);
      // A follow-up never moves a session that already has a parent.
      const needsParent = !request.parentSessionId && !(target && this.hub.sessionParent(target));
      const needsCwd = !target && !request.cwd;
      const callerId = needsParent || needsCwd
        ? identified ? await this.hub.callerSession(caller) : await this.hub.dispatchParent(request.prompt, target) : undefined;
      if (needsParent && callerId && callerId !== target) input = { ...request, parentSessionId: callerId };
      if (needsCwd) {
        defaultCwd = callerId && this.hub.sessionCwd(callerId);
        if (!defaultCwd) throw new Error("cwd is required because the calling session could not be identified");
        input = { ...input as object, cwd: defaultCwd };
      }
    }
    // Echo a filled-in directory so the caller can notice a wrong one.
    return boundedText({ ...jobSummary(await this.hub.jobs.dispatchChecked(input)), ...(defaultCwd ? { cwd: defaultCwd } : {}) });
  }

  async getJob(id: string, maxChars?: number): Promise<string> {
    if (!this.hub.jobs) throw new Error("Dispatch is unavailable");
    return boundedText(jobSummary(this.hub.jobs.get(id), { includeFinalText: true, maxChars }));
  }

  async subscribe(id: string, subscriberId?: string, caller: McpCaller = {}): Promise<string> {
    if (!this.hub.subscriptions || !this.hub.jobs) throw new Error("Subscriptions are unavailable");
    const subscriber = subscriberId ? await this.hub.resolveSessionId(subscriberId) : await this.hub.callerSession(caller);
    if (!subscriber) throw new Error("The calling session could not be identified. Pass subscriberId");
    const target = this.hub.hasJob(id) ? id : await this.hub.resolveSessionId(id);
    if (this.hub.isPeerSession(target) || this.hub.ownsPeerJob(target)) throw new Error("Only work on this machine can be subscribed to");
    const { subscription, targetKind, state } = this.hub.subscriptions.subscribe(subscriber, target);
    return boundedText({ subscribed: !!subscription, [targetKind === "job" ? "jobId" : "sessionId"]: target, state,
      ...(subscription ? { directReportMinutes: this.hub.jobs.directReportMinutes }
        : { note: `Nothing is running. Read the result with ${targetKind === "job" ? "get_job" : "get_resume_context"}.` }) });
  }

  async cancelJob(id: string): Promise<string> {
    if (!this.hub.jobs) throw new Error("Dispatch is unavailable");
    return boundedText(jobSummary(await this.hub.jobs.cancel(id)));
  }

  async listSessions(filters: { kind?: string; status?: string; machine?: string; query?: string; offset?: number; limit?: number;
    includeEmpty?: boolean; compact?: boolean; includeCwd?: boolean; includeMachines?: boolean } = {}): Promise<string> {
    const params = new URLSearchParams();
    for (const key of ["kind", "status", "machine"] as const) if (filters[key]) params.set(key, filters[key]);
    const query = filters.query?.trim().toLowerCase();
    const activity = (meta: SessionMeta) => Date.parse(meta.updatedAt ?? meta.lastPromptAt ?? meta.startedAt ?? "") || 0;
    const sessions = (await this.hub.sessions(params))
      .filter(session => filters.includeEmpty || session.empty !== true)
      .filter(session => !query || [session.title, session.cwd, session.sessionId].some(value => value?.toLowerCase().includes(query)))
      .sort((a, b) => activity(b) - activity(a));
    const compact = filters.compact ?? true;
    const available = await this.hub.machines();
    const showMachines = (filters.includeMachines ?? !compact) || available.some(machine => !machine.online || machine.error);
    const machines: Record<string, unknown>[] = [];
    let machinesTruncated = false;
    for (const machine of showMachines ? available : []) {
      machines.push({
        name: truncate(machine.name, 100),
        label: truncate(machine.label?.trim() || machine.name, 100),
        ...(machine.hostname ? { hostname: truncate(machine.hostname, 100) } : {}),
        online: machine.online,
        lastError: machine.online && !machine.error ? undefined : truncate(machine.error || "Peer unavailable", 300),
      });
      if (JSON.stringify(machines).length > MAX_TEXT / 2) {
        machines.pop();
        machinesTruncated = true;
        break;
      }
    }
    const offset = Math.max(0, filters.offset ?? 0);
    const limit = Math.min(100, filters.limit ?? 20);
    const shown: Record<string, unknown>[] = [];
    const result = { sessions: shown, ...(showMachines ? { machines, machinesTruncated } : {}),
      total: sessions.length, nextOffset: offset, hasMore: offset < sessions.length };
    for (const meta of sessions.slice(offset, offset + limit)) {
      const summary = sessionSummary(meta, "count", true, compact && available.length === 1 && available[0]?.name === meta.machine);
      if (!(filters.includeCwd ?? !compact)) delete summary.cwd;
      if (compact) summary.title = meta.title?.trim() ? truncate(meta.title, 120) : undefined;
      shown.push(summary);
      if (JSON.stringify(result).length > MAX_TEXT - 100) { shown.pop(); break; }
    }
    result.nextOffset = offset + shown.length;
    result.hasMore = result.nextOffset < sessions.length;
    return JSON.stringify(result);
  }

  /**
   * Session tree around `rootId` (or every top-level session when omitted).
   * direction: "down" = descendants (default), "up" = ancestor chain, "both" = ancestors plus descendants.
   * status: filter on session status; omitted or "all" = no filter.
   * preview: max chars of the latest assistant message per session (default 150; the user message gets half; 0 = ids only).
   */
  async sessionTree(options: { rootId?: string; direction?: "down" | "up" | "both"; maxDepth?: number; status?: string[] | "all"; kind?: string; machine?: string;
    includeRoot?: boolean; tasks?: "none" | "running" | "all"; limit?: number; preview?: number; format?: "text" | "json" } = {}): Promise<string> {
    const { rootId, direction = "down", kind, machine, includeRoot = true, tasks = "none" } = options;
    const maxDepth = options.maxDepth ?? 1;
    const statuses = options.status === undefined || options.status === "all" ? undefined : new Set<string>(options.status);
    const all = await this.hub.sessions(new URLSearchParams());
    const singleMachine = new Set(all.map(meta => meta.machine)).size === 1;
    const children = new Map<string, string[]>();
    const link = (parent: string | undefined, child: string | undefined) => {
      if (!parent || !child || parent === child) return;
      const list = children.get(parent) ?? [];
      if (!list.includes(child)) list.push(child);
      children.set(parent, list);
    };
    for (const meta of all) {
      link(meta.parentSessionId, meta.sessionId);
      for (const task of meta.tasks ?? []) link(meta.sessionId, task.childSessionId);
    }
    const byId = new Map(all.map(meta => [meta.sessionId, meta]));
    const root = rootId ? await this.hub.resolveSessionId(rootId) : undefined;
    if (root && !byId.has(root)) throw new Error(`Unknown session: ${rootId}`);
    const depth = new Map<string, number>();
    const queue = root ? [root] : all.filter(meta => !meta.parentSessionId || !byId.has(meta.parentSessionId)).map(meta => meta.sessionId);
    for (const id of queue) depth.set(id, 0);
    if (direction !== "up") {
      for (let index = 0; index < queue.length; index++) {
        const level = depth.get(queue[index]!)!;
        if (maxDepth !== undefined && level >= maxDepth) continue;
        for (const child of children.get(queue[index]!) ?? []) {
          if (depth.has(child)) continue;
          depth.set(child, level + 1);
          queue.push(child);
        }
      }
    }
    // Ancestors get negative depth: -1 is the direct parent.
    const ancestors: string[] = [];
    if (root && direction !== "down") {
      const seen = new Set([root]);
      for (let parent = byId.get(root)?.parentSessionId, level = -1; parent && !seen.has(parent) && (maxDepth === undefined || -level <= maxDepth); parent = byId.get(parent)?.parentSessionId, level--) {
        seen.add(parent);
        ancestors.push(parent);
        depth.set(parent, level);
      }
    }
    const limit = Math.min(500, options.limit ?? 50);
    // `preview` is the assistant budget (its conclusion leads the reply); the user prompt is only a reminder of the task, so it gets half.
    const previewChars = Math.min(2000, Math.max(0, options.preview ?? 150));
    const userChars = Math.ceil(previewChars / 2);
    // Depth-first order so a parent line is followed by its subtree (the text format nests by indentation).
    const order: string[] = [...ancestors.reverse()];
    const visited = new Set<string>(order);
    const visit = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      order.push(id);
      for (const child of children.get(id) ?? []) if (depth.get(child) === depth.get(id)! + 1) visit(child);
    };
    for (const id of queue) if (depth.get(id) === 0) visit(id);
    const matched = order.map(id => byId.get(id))
      .filter((meta): meta is SessionMeta => !!meta && (includeRoot || meta.sessionId !== root)
        && (!statuses || statuses.has(meta.status)) && (!kind || meta.kind === kind) && (!machine || meta.machine === machine));
    const shown = matched.slice(0, limit);
    // Latest user and assistant message per session, read from a short event tail; sessions whose tail has no message just omit it.
    const previews = new Map<string, { user?: string; assistant?: string }>();
    if (previewChars) {
      for (let start = 0; start < shown.length; start += 8) {
        await Promise.all(shown.slice(start, start + 8).map(async meta => {
          try {
            const page = await this.hub.events(meta.sessionId, new URLSearchParams({ tail: "1", limit: "40" }));
            const messages = page.items.filter(event => event.type === "message" && event.text.trim()).reverse();
            const text = (role: string, chars: number) => {
              const found = messages.find(event => event.type === "message" && event.role === role && !event.injected);
              if (found?.type !== "message") return undefined;
              if (options.format === "json") return truncate(found.text.trim(), chars);
              // Text format: one line per message, markdown noise and whitespace collapsed.
              const flat = found.text.replace(/[`*#>|]+/g, "").replace(/\s+/g, " ").trim();
              return flat.length > chars ? `${flat.slice(0, chars)}…` : flat;
            };
            previews.set(meta.sessionId, { user: text("user", userChars), assistant: text("assistant", previewChars) });
          } catch { /* previews are best effort */ }
        }));
      }
    }
    if (options.format !== "json") {
      // Ids drop the machine prefix when it equals the root's machine; kind:nativeId still resolves in every tool.
      const home = (root ? byId.get(root) : shown[0])?.machine;
      const shortId = (meta: SessionMeta) => `${meta.machine === home ? "" : `${meta.machine}:`}${meta.kind}:${meta.nativeId}`;
      const lines = [`machine=${home ?? ""} total=${matched.length}${matched.length > shown.length ? ` shown=${shown.length}` : ""} (ids omit machine unless shown; indent=depth)`];
      const base = Math.min(...shown.map(meta => depth.get(meta.sessionId) ?? 0));
      let previousLevel: number | undefined;
      for (const meta of shown) {
        const pad = " ".repeat((depth.get(meta.sessionId) ?? 0) - base);
        const running = meta.tasks?.filter(task => task.status === "running").length;
        const level = depth.get(meta.sessionId) ?? 0;
        // A blank line separates a session from the previous sibling (and its subtree); first children follow their parent directly.
        if (previousLevel !== undefined && level <= previousLevel) lines.push("");
        previousLevel = level;
        // Children beyond maxDepth are not walked; show how many so the caller knows to raise maxDepth.
        const hidden = level >= 0 && level >= maxDepth && direction !== "up" ? (children.get(meta.sessionId) ?? []).filter(child => !depth.has(child)).length : 0;
        lines.push(`${pad}${shortId(meta)} ${meta.status}${running ? ` tasks=${running}` : ""}${hidden ? ` +${hidden}` : ""}`);
        const preview = previews.get(meta.sessionId);
        if (preview?.user) lines.push(`${pad} u:${preview.user}`);
        if (preview?.assistant) lines.push(`${pad} a:${preview.assistant}`);
      }
      let out = lines.join("\n");
      if (out.length > MAX_TEXT) out = `${out.slice(0, MAX_TEXT - 40)}\n…[output truncated, lower preview or limit]`;
      return out;
    }
    const sessions = shown.map(meta => {
      const preview = previews.get(meta.sessionId);
      if (tasks !== "none") return { ...sessionSummary(meta, tasks, true, singleMachine), depth: depth.get(meta.sessionId), ...preview };
      const running = meta.tasks?.filter(task => task.status === "running");
      return { id: truncate(meta.sessionId, 1024), parentSessionId: meta.parentSessionId && truncate(meta.parentSessionId, 1024), kind: meta.kind, status: meta.status,
        depth: depth.get(meta.sessionId), subagentOf: meta.subagentOf,
        runningTasks: running?.length ? running.map(task => ({ label: truncate(task.label, 120), childSessionId: task.childSessionId })) : undefined, ...preview };
    });
    const result = { root, direction, count: sessions.length, total: matched.length, truncated: matched.length > sessions.length, sessions };
    return boundedText(result);
  }

  /** The full digest record that contains event `seq`, with its tool call and updates joined. */
  private async expandRecord(id: string, seq: number, fieldLimit = EXPANDED_FIELD): Promise<string> {
    const [before, after] = await Promise.all([
      this.hub.events(id, new URLSearchParams({ before: String(seq + 1), limit: "500" })),
      this.hub.events(id, new URLSearchParams({ since: String(seq), limit: "200" })),
    ]);
    const target = before.items.at(-1);
    if (target?.seq !== seq) throw new Error(`No event with seq ${seq}`);
    const same = (event: HubEvent) => event.seq === seq ||
      "callId" in target && "callId" in event && !!target.callId && event.callId === target.callId ||
      (target.type === "message" || target.type === "message_delta") && (event.type === "message" || event.type === "message_delta") && !!target.itemId && event.itemId === target.itemId;
    const { records } = digestCandidates([...before.items, ...after.items].filter(same), fieldLimit, new Map(), true, undefined, undefined, true);
    const record = records.find(candidate => candidate.firstSeq <= seq && candidate.seq >= seq)!;
    return boundedText({ event: record.summary });
  }

  /** Without `since`, returns the newest events (or those before `before`); with it, pages forward. */
  async getSession(requestedId: string, options: { since?: number; before?: number; limit?: number; maxFieldChars?: number;
    seq?: number; includeToolDetails?: boolean; includeDetails?: boolean; includeIds?: boolean; includeTimestamps?: boolean; view?: "digest" | "raw" } = {}): Promise<string> {
    const { since, before, includeDetails } = options;
    if (since !== undefined && before !== undefined) throw new Error("Use either since or before");
    const id = await this.hub.resolveSessionId(requestedId);
    const meta = await this.hub.session(id);
    if (options.seq !== undefined) return this.expandRecord(id, options.seq, options.maxFieldChars && Math.min(options.maxFieldChars, MAX_REQUESTED_FIELD));
    const forward = since !== undefined;
    const requestedLimit = Math.max(1, Math.min(options.limit ?? (options.view === "raw" ? 30 : 15), 100));
    const limit = String(requestedLimit);
    const fieldLimit = options.maxFieldChars === undefined ? undefined : Math.min(options.maxFieldChars, MAX_REQUESTED_FIELD);
    const events: Record<string, unknown>[] = [];
    const result: Record<string, unknown> = {
      session: { ...sessionSummary(meta, includeDetails ? "all" : "running"), context: includeDetails ? meta.context : undefined, details: includeDetails ? meta.details : undefined },
      limits: includeDetails ? (await this.hub.limits()).filter(value => value.machine === meta.machine && value.kind === meta.kind) : undefined,
      events,
      note: !includeDetails && options.view !== "raw" ? undefined : forward || before !== undefined
        ? "Long fields are marked [truncated]; raise maxFieldChars to read them."
        : "Long fields are marked [truncated]; raise maxFieldChars to read them. To continue or review this session, get_resume_context gives a compact handoff with the latest user request and assistant reply.",
    };
    if (options.view !== "raw") {
      const tail = !forward && before === undefined;
      const raw: HubEvent[] = [];
      const resolved = new Map<string, Extract<HubEvent, { type: "message" }>>();
      let cursor = forward ? since! : before;
      let more = false;
      let candidates: DigestCandidate[] = [];
      let omittedFirstSeq: number | undefined;
      let rawReadCount = 0;
      const blockedEdgeItems = new Set<string>();
      let priorStatusEvents: HubEvent[] = [];
      if (forward && since !== undefined && since > 0 && rawReadCount < DIGEST_RAW_CAP) {
        const contextLimit = Math.min(200, DIGEST_RAW_CAP - rawReadCount);
        const context = await this.hub.events(id, new URLSearchParams({ before: String(Math.min(Number.MAX_SAFE_INTEGER, since + 1)), limit: String(contextLimit) }));
        rawReadCount += context.items.length;
        priorStatusEvents = context.items.filter(event => event.type === "status_changed");
      }
      while (rawReadCount < DIGEST_RAW_CAP) {
        const batchLimit = Math.min(500, DIGEST_RAW_CAP - rawReadCount, Math.max(requestedLimit * 3, 30));
        const params = new URLSearchParams(forward
          ? { since: String(cursor), limit: String(batchLimit) }
          : cursor !== undefined ? { before: String(cursor), limit: String(batchLimit) }
            : { tail: "1", limit: String(batchLimit) });
        const page = await this.hub.events(id, params);
        if (!page.items.length) { more = false; break; }
        rawReadCount += page.items.length;
        if (forward) raw.push(...page.items);
        else raw.unshift(...page.items);
        more = page.hasMore;
        const next = forward ? page.items.at(-1)!.seq : page.items[0]!.seq;
        if (cursor !== undefined && (forward ? next <= cursor : next >= cursor)) { more = false; break; }
        cursor = next;

        const groups = digestDeltaGroups(raw);
        const messages = new Set(raw.filter((event): event is Extract<HubEvent, { type: "message" }> => event.type === "message" && event.itemId !== undefined).map(event => event.itemId!));
        const rawMax = raw.at(-1)!.seq;
        const unresolved = [...groups.values()].filter(group => !messages.has(group.itemId) && !resolved.has(group.itemId));
        const lookupGroups = forward ? unresolved.filter(group => group.deltas.at(-1)!.seq === rawMax) : unresolved;
        if (lookupGroups.length) {
          const lookupFrom = Math.min(...lookupGroups.map(group => group.deltas.at(-1)!.seq));
          const remaining = DIGEST_RAW_CAP - rawReadCount;
          if (remaining > 0) {
            const lookahead = await this.hub.events(id, new URLSearchParams({ since: String(lookupFrom), limit: String(Math.min(DIGEST_LOOKAHEAD, remaining)) }));
            rawReadCount += lookahead.items.length;
            for (const event of lookahead.items) {
              if (event.type === "message" && event.itemId !== undefined && lookupGroups.some(group => group.itemId === event.itemId)) resolved.set(event.itemId, event);
            }
            if (forward) {
              const finalSeqs = lookupGroups.map(group => resolved.get(group.itemId)?.seq).filter((seq): seq is number => seq !== undefined);
              const through = finalSeqs.length ? Math.max(...finalSeqs) : lookahead.items.at(-1)?.seq;
              if (through !== undefined) {
                const seen = new Set(raw.map(event => event.seq));
                for (const event of lookahead.items) if (event.seq <= through && !seen.has(event.seq)) { raw.push(event); seen.add(event.seq); }
                raw.sort((a, b) => a.seq - b.seq);
                cursor = Math.max(cursor ?? 0, through);
              }
              more = lookahead.hasMore;
            }
            for (const group of lookupGroups) if (!resolved.has(group.itemId) && (forward || group.deltas.at(-1)!.seq === rawMax)) blockedEdgeItems.add(group.itemId);
          }
        }

        // Backward pages must not split a delta group at the oldest raw boundary. Pull a bounded prefix
        // until the first event before the window belongs to another group.
        if (!forward && raw.length && rawReadCount < DIGEST_RAW_CAP) {
          for (;;) {
            const minSeq = raw[0]!.seq;
            const boundary = [...digestDeltaGroups(raw).values()].filter(group => group.deltas[0]!.seq === minSeq);
            if (!boundary.length) break;
            const remaining = DIGEST_RAW_CAP - rawReadCount;
            if (remaining <= 0) break;
            const prefix = await this.hub.events(id, new URLSearchParams({ before: String(minSeq), limit: String(Math.min(DIGEST_LOOKAHEAD, remaining)) }));
            rawReadCount += prefix.items.length;
            if (!prefix.items.length) break;
            const seen = new Set(raw.map(event => event.seq));
            for (const event of prefix.items) if (!seen.has(event.seq)) { raw.unshift(event); seen.add(event.seq); }
            raw.sort((a, b) => a.seq - b.seq);
            cursor = raw[0]!.seq;
            more = more || prefix.hasMore;
            if (prefix.items.length < Math.min(DIGEST_LOOKAHEAD, remaining)) break;
          }
        }

        const digest = digestCandidates(raw, fieldLimit, resolved, tail, blockedEdgeItems, priorStatusEvents, options.includeToolDetails);
        candidates = digest.records;
        omittedFirstSeq = digest.omittedFirstSeq;
        const visibleCount = omittedFirstSeq === undefined ? candidates.length : candidates.filter(candidate => candidate.seq < omittedFirstSeq!).length;
        if (visibleCount >= requestedLimit || !more) break;
      }

      const outputCandidates = forward && omittedFirstSeq !== undefined
        ? candidates.filter(candidate => candidate.seq < omittedFirstSeq)
        : candidates;
      const ordered = forward ? outputCandidates : [...outputCandidates].reverse();
      const consumed: DigestCandidate[] = [];
      for (const candidate of ordered) {
        if (consumed.length >= requestedLimit) break;
        let summary = candidate.summary;
        if (!(options.includeTimestamps ?? includeDetails)) delete summary.ts;
        if (!(options.includeIds ?? includeDetails)) {
          delete summary.itemId;
          delete summary.callId;
        }
        if (JSON.stringify(result).length + JSON.stringify(summary).length > MAX_TEXT - 200) {
          if (events.length) break;
          summary = {
            seq: candidate.seq,
            ts: summary.ts,
            type: summary.type,
            ...(summary.firstSeq === undefined ? {} : { firstSeq: summary.firstSeq }),
            note: "[truncated] Event summary exceeds the response budget",
          };
        }
        if (forward) events.push(summary);
        else events.unshift(summary);
        consumed.push(candidate);
      }
      const incomplete = omittedFirstSeq !== undefined;
      if (forward) {
        result.nextCursor = incomplete ? omittedFirstSeq! - 1 : consumed.length ? Math.max(...consumed.map(record => record.seq)) : since ?? 0;
        result.hasMore = more || consumed.length < candidates.length || incomplete;
      } else {
        result.nextCursor = consumed.length ? Math.max(...consumed.map(record => record.seq)) : 0;
        result.hasOlder = more || consumed.length < candidates.length || incomplete;
        if (result.hasOlder) result.olderBefore = incomplete ? omittedFirstSeq : consumed.length ? Math.min(...consumed.map(record => record.firstSeq)) : undefined;
      }
      return JSON.stringify(result);
    }
    const params = new URLSearchParams(forward ? { since: String(since), limit } : before !== undefined ? { before: String(before), limit } : { tail: "1", limit });
    const page = await this.hub.events(id, params);
    // A backward page fills from the newest event, so the budget drops the oldest ones.
    for (const event of forward ? page.items : [...page.items].reverse()) {
      let summary = eventSummary(event, fieldLimit);
      if (JSON.stringify(result).length + JSON.stringify(summary).length > MAX_TEXT - 200) {
        if (events.length) break;
        summary = { seq: event.seq, type: event.type, note: "[truncated] Event summary exceeds the response budget" };
      }
      if (forward) events.push(summary);
      else events.unshift(summary);
    }
    const more = page.hasMore || events.length < page.items.length;
    result.nextCursor = events.at(-1)?.seq ?? since ?? 0;
    if (forward) result.hasMore = more;
    else {
      result.hasOlder = more;
      if (more) result.olderBefore = events[0]?.seq;
    }
    return JSON.stringify(result);
  }

  async getResumeContext(requestedId: string, requested: ResumeOptions | number = {}): Promise<string> {
    const options = typeof requested === "number" ? { limit: requested } : requested;
    const limit = Math.max(0, Math.min(options.limit ?? RESUME_DEFAULT_EVENTS, RESUME_MAX_EVENTS));
    const id = await this.hub.resolveSessionId(requestedId);
    const meta = await this.hub.session(id);
    const page = await this.hub.events(id, new URLSearchParams({ tail: "1", limit: String(RESUME_SCAN_LIMIT) }));
    let lastUser: MessageEvent | undefined;
    let lastAssistant: MessageEvent | undefined;
    // Brief mode scans only for the two message records and skips event summaries and grouping.
    for (let index = page.items.length - 1; index >= 0 && (!lastUser || !lastAssistant); index--) {
      const event = page.items[index]!;
      if (event.type !== "message" || !event.text.trim()) continue;
      if (!lastAssistant && event.role === "assistant") lastAssistant = event;
      if (!lastUser && event.role === "user" && !event.injected) lastUser = event;
    }
    const allSessions = await this.hub.sessions(new URLSearchParams());
    const singleMachine = new Set(allSessions.map(session => session.machine)).size === 1;
    const session = sessionSummary(meta, "count", true, singleMachine);
    if (!meta.title?.trim() || lastUser?.text.trimStart().startsWith(meta.title.trim())) delete session.title;
    if (!meta.cwd) delete session.cwd;
    if (meta.pendingAsyncQuestion) session.pendingAsyncQuestion = {
      turnActive: meta.pendingAsyncQuestion.turnActive,
      questionCount: meta.pendingAsyncQuestion.questions.length,
    };

    // The aggregator has no parent filter. Keep only direct children and explicit task links.
    const children = new Map<string, SessionMeta | undefined>();
    for (const task of meta.tasks ?? []) if (task.childSessionId) children.set(task.childSessionId, undefined);
    for (const other of allSessions) {
      if (other.parentSessionId === id || children.has(other.sessionId)) children.set(other.sessionId, other);
    }
    children.delete(id);
    const childSessions = [...children].slice(0, 10).map(([childId, child]) =>
      child ? `${child.kind}:${child.nativeId} ${child.status}` : `${childId} unknown`);
    if (children.size > childSessions.length) childSessions.push(`+${children.size - childSessions.length} more`);

    const since = options.sinceSeq ?? -1;
    // Reserve half the budget for recent events when the message text needs heavy JSON escaping.
    const header = boundedText({
      session,
      lastUserMessage: lastUser && lastUser.seq > since ? resumeMessage(lastUser, options) : undefined,
      lastAssistantMessage: lastAssistant && lastAssistant.seq > since ? resumeMessage(lastAssistant, options) : undefined,
      childSessions: childSessions.length ? childSessions : undefined,
    }, limit ? MAX_TEXT / 2 : MAX_TEXT - 100);
    if (!limit) return header;

    const recentEvents: Record<string, unknown>[] = [];
    const result = {
      ...JSON.parse(header),
      recentEvents,
      nextCursor: page.nextCursor,
      olderEventsOmitted: page.hasMore && (page.items[0]?.seq ?? 0) > since + 1,
      note: options.includeNote ? "Latest 500 durable events. Use get_session for missing details and dispatch for follow-ups." : undefined,
      childNote: options.includeNote && children.size ? "Use get_session_tree to check child replies before judging completion." : undefined,
    };
    if (page.nextCursor <= since) return JSON.stringify(result);
    const groups = groupToolEvents(page.items, options.sinceSeq);
    let size = JSON.stringify(result).length;
    for (let index = page.items.length - 1; index >= 0; index--) {
      const event = page.items[index]!;
      if (event.seq <= since) break;
      if (event.seq === lastUser?.seq || event.seq === lastAssistant?.seq) continue;
      if (event.type === "status_changed" && options.includeStatusEvents) {
        const next = page.items[index + 1];
        if (next?.type === "status_changed" && next.status === event.status && next.marker === event.marker &&
          next.error === event.error && next.turnId === event.turnId) continue;
      }
      const summary = resumeEventSummary(event, options, groups);
      if (!summary) continue;
      size += JSON.stringify(summary).length + 1;
      if (recentEvents.length === limit || size > MAX_TEXT - 200) {
        result.olderEventsOmitted = true;
        break;
      }
      recentEvents.unshift(summary);
    }
    return JSON.stringify(result);
  }

  async tailOutput(requestedId: string, lines: number): Promise<string> {
    const id = await this.hub.resolveSessionId(requestedId);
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

  async waitFor(requestedId: string, status: SessionStatus, timeoutSec = 30, signal?: AbortSignal): Promise<string> {
    const id = await this.hub.resolveSessionId(requestedId);
    const deadline = Date.now() + Math.min(50, Math.max(0, timeoutSec)) * 1000;
    while (true) {
      const meta = await this.hub.session(id, false, signal);
      if (meta.status === status) return JSON.stringify({ matched: true, session: waitSessionSummary(meta) });
      if (Date.now() >= deadline) return JSON.stringify({ matched: false, timedOut: true, session: waitSessionSummary(meta) });
      await delay(Math.min(500, deadline - Date.now()), undefined, { signal });
    }
  }
}
