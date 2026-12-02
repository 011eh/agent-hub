import { open, readdir, stat } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { mapRecord, object, recordPrompt, string, title, turnStatus, type JsonObject } from "./mapping.ts";
import type { AccountLimits, SessionContext, SessionDetails, SessionError, SessionMeta, SessionTask } from "../../model/index.ts";
import { updateTask } from "../../model/tasks.ts";
import { addContextText, codexContext, contextText, estimateContext, type ContextText } from "../context.ts";
import { accountLimits, codexDetails, mergeDetails } from "../details.ts";
import { hasSessionContent } from "../../model/session.ts";

const CHUNK = 64 * 1024;
const HEAD = 256 * 1024;
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
export interface Line { start: number; end: number; record: JsonObject }
export interface Summary {
  nativeId: string;
  cwd?: string;
  title?: string;
  startedAt?: string;
  updatedAt: string;
  lastPromptAt?: string;
  empty: boolean;
  size: number;
  completeEnd: number;
  marker?: "task_started" | "task_complete" | "turn_aborted";
  markerAt?: string;
  lastError?: SessionError;
  activityMs: number;
  context?: SessionContext;
  details?: SessionDetails;
  limits?: AccountLimits;
  turnStartedAt?: number;
  contextText?: ContextText;
  tasks?: SessionTask[];
  parentNativeId?: string;
  agentRole?: string;
}

export function updateSummary(summary: Summary, record: JsonObject): void {
  const at = Date.parse(string(record.timestamp));
  if (Number.isFinite(at) && at >= summary.activityMs) { summary.activityMs = at; summary.updatedAt = new Date(at).toISOString(); }
  const payload = object(record.payload);
  if (summary.empty && hasConversationContent(record)) summary.empty = false;
  if (Number.isFinite(at) && isUserTurn(record) && (!summary.lastPromptAt || at > Date.parse(summary.lastPromptAt))) summary.lastPromptAt = new Date(at).toISOString();
  const timestamp = Number.isFinite(at) ? new Date(at).toISOString() : summary.updatedAt;
  const details = codexDetails(record.type === "event_msg" ? string(payload.type) : string(record.type), payload, timestamp);
  if (details) summary.details = mergeDetails(summary.details, details);
  if (record.type === "event_msg" && payload.type === "task_started" && Number.isFinite(at)) summary.turnStartedAt = at;
  if (record.type === "event_msg" && payload.type === "task_complete" && summary.turnStartedAt !== undefined && at >= summary.turnStartedAt) {
    summary.details = mergeDetails(summary.details, { durationMs: at - summary.turnStartedAt, updatedAt: timestamp });
    summary.turnStartedAt = undefined;
  }
  if (record.type === "event_msg" && payload.type === "token_count" && payload.rate_limits !== undefined) {
    summary.limits = accountLimits(payload.rate_limits, "", "codex", timestamp);
  }
  if (record.type === "turn_context" || record.type === "event_msg" && (payload.type === "task_started" || payload.type === "task_complete" || payload.type === "turn_aborted")) {
    summary.marker = record.type === "turn_context" ? "task_started" : payload.type as Summary["marker"];
    summary.markerAt = timestamp;
    const terminal = turnStatus(payload);
    summary.lastError = summary.marker === "task_complete" && terminal.error ? { message: terminal.error, at: timestamp } : undefined;
  }
  if (record.type === "event_msg" && payload.type === "token_count") {
    const context = codexContext(payload.info, string(record.timestamp));
    if (context && (!summary.context || context.updatedAt >= summary.context.updatedAt)) summary.context = context;
  }
  updateContextText(summary, record);
}

function updateContextText(summary: Summary, record: JsonObject): void {
  const payload = object(record.payload);
  const item = record.type === "event_msg" && payload.type === "item_completed" ? object(payload.item) : payload;
  const compacted = record.type === "compacted" || ["compaction", "context_compaction", "contextCompaction", "context_compacted"].includes(string(item.type));
  const at = string(record.timestamp) || summary.updatedAt;
  if (compacted) {
    summary.contextText = contextText(at);
    if (summary.context && summary.context.updatedAt <= at) summary.context = undefined;
  }
  for (const item of mapRecord(record)) {
    addContextText(summary.contextText ??= contextText(), item.body, at);
    for (const update of item.taskUpdates ?? []) updateTask(summary as unknown as SessionMeta, update, at);
  }
  if (summary.context) summary.context = estimateContext(summary.context, summary.contextText);
}

function isUserTurn(record: JsonObject): boolean {
  const payload = object(record.payload);
  return record.type === "event_msg" && payload.type === "task_started" ||
    Boolean(recordPrompt(record));
}

function hasConversationContent(record: JsonObject): boolean {
  const payload = object(record.payload);
  const item = record.type === "response_item" ? payload : record.type === "event_msg" && payload.type === "item_completed" ? object(payload.item) : undefined;
  // Reasoning may be encrypted and have an empty public summary.
  return string(item?.type).toLowerCase() === "reasoning" || Boolean(recordPrompt(record)) || mapRecord(record).some(item => hasSessionContent(item.body));
}

export async function rolloutPaths(root: string): Promise<string[]> {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const paths: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) paths.push(...await rolloutPaths(path));
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) paths.push(path);
  }
  return paths.sort();
}

export async function readRange(path: string, start: number, end: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, end - start));
    let count = 0;
    while (count < buffer.length) {
      const read = await handle.read(buffer, count, buffer.length - count, start + count);
      if (!read.bytesRead) break;
      count += read.bytesRead;
    }
    return buffer.subarray(0, count);
  } finally { await handle.close(); }
}

// Search backwards with bounded memory. A turn's marker can be separated from
// its last output by megabytes, outside both the head and the final chunk.
async function latestState(path: string, size: number): Promise<Pick<Summary, "marker" | "markerAt" | "lastError" | "activityMs" | "completeEnd" | "context" | "lastPromptAt" | "empty" | "details" | "limits" | "turnStartedAt">> {
  let end = size;
  let partial = Buffer.alloc(0);
  let completeEnd = 0;
  let activityMs = 0;
  let context: SessionContext | undefined;
  let contextSeen = false;
  let marker: Summary["marker"];
  let markerAt: string | undefined;
  let lastError: SessionError | undefined;
  let lastPromptAt: string | undefined;
  let empty = true;
  let trailing = true;
  let details: SessionDetails | undefined;
  let limits: AccountLimits | undefined;
  let turnContextSeen = false;
  let tokenSeen = false;
  let completedAt: number | undefined;
  let durationSeen = false;
  let turnStartedAt: number | undefined;
  const result = () => ({ marker, markerAt, lastError, activityMs, completeEnd, context, lastPromptAt, empty, details, limits, turnStartedAt });
  const inspect = (line: Buffer): Summary["marker"] => {
    try {
      const record = object(JSON.parse(line.toString("utf8")));
      activityMs ||= Date.parse(string(record.timestamp)) || 0;
      const payload = object(record.payload);
      if (empty && hasConversationContent(record)) empty = false;
      if (!lastPromptAt && isUserTurn(record)) {
        const at = Date.parse(string(record.timestamp));
        if (Number.isFinite(at)) lastPromptAt = new Date(at).toISOString();
      }
      const at = Date.parse(string(record.timestamp));
      const timestamp = Number.isFinite(at) ? new Date(at).toISOString() : new Date(activityMs || 0).toISOString();
      if (!turnContextSeen && record.type === "turn_context") {
        const candidate = codexDetails("turn_context", payload, timestamp);
        if (candidate) details = details ? mergeDetails(candidate, details) : candidate;
        turnContextSeen = true;
      }
      if (record.type === "event_msg" && payload.type === "token_count") {
        if (!tokenSeen) {
          const candidate = codexDetails("token_count", payload, timestamp);
          if (candidate) { details = details ? mergeDetails(candidate, details) : candidate; tokenSeen = true; }
        }
        if (!limits && payload.rate_limits !== undefined) limits = accountLimits(payload.rate_limits, "", "codex", timestamp);
      }
      if (!durationSeen && record.type === "event_msg") {
        if (payload.type === "task_complete" && completedAt === undefined && Number.isFinite(at)) completedAt = at;
        if (payload.type === "task_started" && Number.isFinite(at)) {
          if (completedAt !== undefined && completedAt >= at) {
            details = mergeDetails(details, { durationMs: completedAt - at, updatedAt: details?.updatedAt ?? timestamp });
            durationSeen = true;
          } else if (completedAt === undefined) turnStartedAt ??= at;
        }
      }
      if (!contextSeen && record.type === "event_msg" && payload.type === "token_count") {
        const candidate = codexContext(payload.info, string(record.timestamp));
        if (candidate) { context = candidate; contextSeen = true; }
      }
      if (!marker && (record.type === "turn_context" || record.type === "event_msg" && (payload.type === "task_started" || payload.type === "task_complete" || payload.type === "turn_aborted"))) {
        markerAt = timestamp;
        const terminal = turnStatus(payload);
        if (payload.type === "task_complete" && terminal.error) lastError = { message: terminal.error, at: timestamp };
        return record.type === "turn_context" ? "task_started" : payload.type as Summary["marker"];
      }
    } catch { /* incomplete, malformed or oversized record */ }
    return undefined;
  };
  while (end > 0) {
    const start = Math.max(0, end - CHUNK);
    const bytes = Buffer.concat([await readRange(path, start, end), partial]);
    let cursor = bytes.length;
    for (let newline = bytes.lastIndexOf(10); newline >= 0; newline = bytes.lastIndexOf(10, cursor - 1)) {
      const line = bytes.subarray(newline + 1, cursor);
      if (trailing) {
        completeEnd = start + newline + 1;
        trailing = false;
      } else {
        const found = inspect(line);
        marker ??= found;
        // Continue through the last turn's token-count record even when the
        // terminal marker is the final line. This scan only runs on discovery.
        if (!empty && marker && contextSeen && lastPromptAt && turnContextSeen && tokenSeen && limits && durationSeen) return result();
      }
      cursor = newline;
      if (cursor === 0) break;
    }
    partial = bytes.subarray(0, Math.min(cursor, MAX_LINE_BYTES));
    end = start;
  }
  if (!trailing) {
    const found = inspect(partial);
    marker ??= found;
  }
  return result();
}

export async function summarize(path: string): Promise<Summary | undefined> {
  const info = await stat(path);
  let head = await readRange(path, 0, Math.min(info.size, HEAD));
  // session_meta can include large instruction/configuration fields.
  if (head.indexOf(10) < 0 && head.length < info.size) head = await readRange(path, 0, Math.min(info.size, MAX_LINE_BYTES));
  const headEnd = head.lastIndexOf(10) + 1;
  const records: JsonObject[] = [];
  for (const line of head.subarray(0, headEnd).toString("utf8").split("\n")) {
    try { records.push(object(JSON.parse(line))); } catch { /* malformed or empty record */ }
  }
  const meta = records.find(record => record.type === "session_meta");
  const payload = object(meta?.payload);
  const nativeId = string(payload.id ?? payload.session_id);
  if (!nativeId) return undefined;
  const state = await latestState(path, info.size);
  let firstTitle: string | undefined;
  for (const record of records) {
    if (!firstTitle) firstTitle = title(recordPrompt(record)) || undefined;
  }
  const metadataDetails = codexDetails("session_meta", payload, string(meta?.timestamp) || state.details?.updatedAt || new Date(0).toISOString());
  if (metadataDetails) state.details = state.details ? mergeDetails(metadataDetails, state.details) : metadataDetails;
  const activityMs = state.activityMs || Date.parse(string(meta?.timestamp)) || 0;
  const summary: Summary = { nativeId, cwd: string(payload.cwd) || undefined, title: firstTitle, startedAt: string(meta?.timestamp) || undefined, updatedAt: new Date(activityMs).toISOString(), size: info.size, ...state, activityMs };
  const spawn = object(object(object(payload.source).subagent).thread_spawn);
  summary.parentNativeId = string(spawn.parent_thread_id) || undefined;
  summary.agentRole = string(spawn.agent_role) || undefined;
  // Only discovery scans history. Updates reuse this accumulator and read appends.
  await new ByteTail().drain(path, summary.completeEnd, line => updateContextText(summary, line.record));
  return summary;
}

// Read offsets count bytes, so splitting a UTF-8 character between reads is safe.
// Only complete newline-terminated records advance completeOffset.
export class ByteTail {
  readOffset: number;
  completeOffset: number;
  private partial = Buffer.alloc(0);
  private dropping = false;

  constructor(offset = 0) { this.readOffset = offset; this.completeOffset = offset; }

  async drain(path: string, end: number, consume: (line: Line) => void): Promise<void> {
    const handle = await open(path, "r");
    try {
      while (this.readOffset < end) {
        const chunk = Buffer.alloc(Math.min(CHUNK, end - this.readOffset));
        const read = await handle.read(chunk, 0, chunk.length, this.readOffset);
        if (!read.bytesRead) break;
        const bytes = chunk.subarray(0, read.bytesRead);
        const chunkStart = this.readOffset;
        this.readOffset += read.bytesRead;
        let begin = 0;
        for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, begin)) {
          const fragment = bytes.subarray(begin, newline);
          const start = this.completeOffset;
          const lineEnd = chunkStart + newline + 1;
          if (!this.dropping && this.partial.length + fragment.length <= MAX_LINE_BYTES) {
            const line = Buffer.concat([this.partial, fragment]).toString("utf8");
            try { consume({ start, end: lineEnd, record: object(JSON.parse(line)) }); } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
            }
          }
          this.completeOffset = lineEnd;
          this.partial = Buffer.alloc(0);
          this.dropping = false;
          begin = newline + 1;
        }
        const rest = bytes.subarray(begin);
        if (this.partial.length + rest.length > MAX_LINE_BYTES) { this.partial = Buffer.alloc(0); this.dropping = true; }
        else if (!this.dropping) this.partial = Buffer.concat([this.partial, rest]);
        await setImmediate();
      }
    } finally { await handle.close(); }
  }
}
