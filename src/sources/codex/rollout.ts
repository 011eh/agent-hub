import { open, readdir, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { mapRecord, object, recordPrompt, string, threadSpawn, title, turnStatus, type JsonObject } from "./mapping.ts";
import type { AccountLimits, ApprovalQuestion, SessionContext, SessionDetails, SessionError, SessionMeta, SessionTask } from "../../model/index.ts";
import { updateTask } from "../../model/tasks.ts";
import { addContextText, codexContext, contextText, estimateContext, type ContextText } from "../context.ts";
import { accountLimits, codexDetails, mergeDetails } from "../details.ts";
import { hasSessionContent } from "../../model/session.ts";
import { appliesTo } from "./tasks.ts";

const CHUNK = 64 * 1024;
const HEAD = 256 * 1024;
const FINGERPRINT_BYTES = 4 * 1024;
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
// Bump whenever rollout summarization changes, including its mapping and accumulators.
export const SUMMARY_FORMAT_VERSION = 7;
/** Consecutive records without visible progress that mark an open turn as looping. */
export const NO_PROGRESS_RUN_LIMIT = 300;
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
  markerTurnId?: string;
  lastError?: SessionError;
  activityMs: number;
  /** Time of the last record that is not an empty reasoning item or a token count. */
  progressMs?: number;
  /** Records since `progressMs`; a long run means the model is spinning without output. */
  noProgressRun?: number;
  context?: SessionContext;
  details?: SessionDetails;
  limits?: AccountLimits;
  turnStartedAt?: number;
  contextText?: ContextText;
  tasks?: SessionTask[];
  source?: "cli" | "exec";
  parentNativeId?: string;
  agentRole?: string;
  /** A subagent whose rollout starts with a copy of its parent's history. */
  forked?: boolean;
  /** Byte offset where a forked subagent's own history starts. */
  ownStart?: number;
  pendingAsyncQuestion?: ApprovalQuestion[];
  pendingAsyncQuestionAt?: string;
  pendingAsyncQuestionRequestId?: string;
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7/;

/** The copied parent history ends at the first turn created after the thread itself; UUIDv7 ids sort by creation time. */
export function inheritedRecord(summary: Summary, record: JsonObject, start: number): boolean {
  if (!summary.forked) return false;
  if (summary.ownStart === undefined) {
    const payload = object(record.payload);
    const turnId = string(payload.turn_id);
    if (record.type === "event_msg" && payload.type === "task_started" && UUID_V7.test(turnId) && turnId > summary.nativeId) summary.ownStart = start;
  }
  return summary.ownStart === undefined || start < summary.ownStart;
}

export interface SummaryStamp { mtimeMs: number; fileKey: string; fingerprint: string }
export interface RolloutSummary { summary: Summary; stamp: SummaryStamp }

export function updateSummary(summary: Summary, record: JsonObject): void {
  const at = Date.parse(string(record.timestamp));
  // Discovery uses the last timestamp in file order. Some rollouts have a
  // metadata timestamp newer than the activity recorded after it.
  if (at) { summary.activityMs = at; summary.updatedAt = new Date(at).toISOString(); }
  const payload = object(record.payload);
  const mapped = mapRecord(record);
  const timestamp = Number.isFinite(at) ? new Date(at).toISOString() : summary.updatedAt;
  for (const event of mapped.map(value => value.body)) {
    if (event.type !== "message" || timestamp < (summary.pendingAsyncQuestionAt ?? "")) continue;
    if (event.role === "assistant" && event.questions?.length) {
      summary.pendingAsyncQuestion = event.questions;
      summary.pendingAsyncQuestionAt = timestamp;
      if (event.itemId) summary.pendingAsyncQuestionRequestId = `m:${event.itemId}`;
      else delete summary.pendingAsyncQuestionRequestId;
    }
    if (event.role === "user" && !event.injected) {
      delete summary.pendingAsyncQuestion;
      summary.pendingAsyncQuestionAt = timestamp;
      delete summary.pendingAsyncQuestionRequestId;
    }
  }
  const recordItem = record.type === "response_item" ? payload
    : record.type === "event_msg" && payload.type === "item_completed" ? object(payload.item) : undefined;
  // Empty reasoning items and token counters keep the file growing without any visible work.
  const idle = record.type === "event_msg" && payload.type === "token_count" ||
    string(recordItem?.type).toLowerCase() === "reasoning" && mapped.length === 0;
  if (idle) summary.noProgressRun = (summary.noProgressRun ?? 0) + 1;
  else if (at) { summary.progressMs = at; summary.noProgressRun = 0; }
  const prompt = record.type === "event_msg" && payload.type === "user_message"
    ? recordPrompt(record)
    : mapped.flatMap(({ body }) => body.type === "message" && body.role === "user" && !body.injected ? [body.text] : []).join("\n").trim();
  if (!summary.title && prompt) summary.title = title(prompt) || undefined;
  const item = record.type === "response_item" ? payload
    : record.type === "event_msg" && payload.type === "item_completed" ? object(payload.item) : undefined;
  // Encrypted reasoning can have an empty public summary.
  if (summary.empty && (prompt || string(item?.type).toLowerCase() === "reasoning" || mapped.some(({ body }) => hasSessionContent(body)))) summary.empty = false;
  if (Number.isFinite(at) && (prompt || record.type === "event_msg" && payload.type === "task_started")) summary.lastPromptAt = new Date(at).toISOString();
  const details = record.type === "session_meta" ? undefined : codexDetails(record.type === "event_msg" ? string(payload.type) : string(record.type), payload, timestamp);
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
    summary.markerTurnId = string(payload.turn_id) || undefined;
    const terminal = turnStatus(payload);
    summary.lastError = summary.marker === "task_complete" && terminal.error ? { message: terminal.error, at: timestamp } : undefined;
  }
  if (record.type === "event_msg" && payload.type === "token_count") {
    const context = codexContext(payload.info, string(record.timestamp));
    if (context && (!summary.context || context.updatedAt >= summary.context.updatedAt)) summary.context = context;
  }
  updateContextText(summary, record, mapped);
}

function updateContextText(summary: Summary, record: JsonObject, mapped: ReturnType<typeof mapRecord>): void {
  const payload = object(record.payload);
  const item = record.type === "event_msg" && payload.type === "item_completed" ? object(payload.item) : payload;
  const compacted = record.type === "compacted" || ["compaction", "context_compaction", "contextCompaction", "context_compacted"].includes(string(item.type));
  const at = string(record.timestamp) || summary.updatedAt;
  if (compacted) {
    summary.contextText = contextText(at);
    if (summary.context && summary.context.updatedAt <= at) summary.context = undefined;
  }
  for (const item of mapped) {
    addContextText(summary.contextText ??= contextText(), item.body, at);
    for (const update of item.taskUpdates ?? []) if (appliesTo(summary.tasks, update)) updateTask(summary as unknown as SessionMeta, update, at);
  }
  if (summary.context) summary.context = estimateContext(summary.context, summary.contextText);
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
  try { return await readBytes(handle, start, end); }
  finally { await handle.close(); }
}

async function readBytes(handle: FileHandle, start: number, end: number): Promise<Buffer> {
  const buffer = Buffer.alloc(Math.max(0, end - start));
  let count = 0;
  while (count < buffer.length) {
    const read = await handle.read(buffer, count, buffer.length - count, start + count);
    if (!read.bytesRead) break;
    count += read.bytesRead;
  }
  return buffer.subarray(0, count);
}

function fileKey(info: Stats): string { return `${info.dev}:${info.ino}:${info.birthtimeMs}`; }

// Verify the old prefix and newline boundary with at most two short reads.
async function fingerprint(handle: FileHandle, end: number): Promise<string | undefined> {
  const length = Math.min(end, FINGERPRINT_BYTES);
  const head = await readBytes(handle, 0, length);
  const boundary = end === length ? head : await readBytes(handle, end - length, end);
  if (head.length !== length || boundary.length !== length || boundary.at(-1) !== 10) return undefined;
  const hash = createHash("sha256").update(head);
  if (boundary !== head) hash.update(boundary);
  return hash.digest("hex");
}

async function summaryStamp(handle: FileHandle, info: Stats, completeEnd: number): Promise<SummaryStamp | undefined> {
  const hash = await fingerprint(handle, completeEnd);
  const current = await handle.stat();
  if (hash && current.size === info.size && current.mtimeMs === info.mtimeMs) {
    return { mtimeMs: info.mtimeMs, fileKey: fileKey(info), fingerprint: hash };
  }
}

export async function appendedStamp(path: string, info: Stats, completeEnd: number, previous: SummaryStamp, previousEnd: number): Promise<SummaryStamp | undefined> {
  if (previous.fileKey !== fileKey(info)) return undefined;
  const handle = await open(path, "r");
  try {
    if (previous.fileKey !== fileKey(await handle.stat()) || previous.fingerprint !== await fingerprint(handle, previousEnd)) return undefined;
    if (completeEnd === previousEnd) {
      const current = await handle.stat();
      if (current.size >= info.size && (current.size > info.size || current.mtimeMs === info.mtimeMs)) return { ...previous, mtimeMs: info.mtimeMs };
      return undefined;
    }
    return await summaryStamp(handle, info, completeEnd);
  } finally { await handle.close(); }
}

export async function readRolloutSummary(path: string, info: Stats, cached?: RolloutSummary): Promise<{ summary: Summary; stamp?: SummaryStamp } | undefined> {
  if (cached && cached.stamp.fileKey === fileKey(info) && cached.summary.size === info.size && cached.stamp.mtimeMs === info.mtimeMs) return cached;
  const handle = await open(path, "r");
  try {
    const current = await handle.stat();
    if (cached && cached.stamp.fileKey === fileKey(current) && cached.summary.size < current.size &&
      cached.stamp.fingerprint === await fingerprint(handle, cached.summary.completeEnd)) {
      const summary = cached.summary;
      await accumulate(handle, summary, current.size);
      if (summary.size === current.size) return { summary, stamp: await summaryStamp(handle, current, summary.completeEnd) };
    }
    const summary = await summarizeFile(handle, current.size);
    if (summary) return { summary, stamp: summary.size === current.size ? await summaryStamp(handle, current, summary.completeEnd) : undefined };
  } finally { await handle.close(); }
}

async function accumulate(handle: FileHandle, summary: Summary, size: number): Promise<void> {
  const tail = new ByteTail(summary.completeEnd);
  await tail.drainFile(handle, size, (lines, completeEnd) => {
    for (const line of lines) if (!inheritedRecord(summary, line.record, line.start)) updateSummary(summary, line.record);
    summary.completeEnd = completeEnd;
  });
  summary.size = tail.readOffset;
}

async function summarizeFile(handle: FileHandle, size: number): Promise<Summary | undefined> {
  let head = await readBytes(handle, 0, Math.min(size, HEAD));
  // session_meta can include large instruction/configuration fields.
  if (head.indexOf(10) < 0 && head.length < size) head = await readBytes(handle, 0, Math.min(size, MAX_LINE_BYTES + 1));
  for (const line of head.subarray(0, head.lastIndexOf(10) + 1).toString("utf8").split("\n")) {
    let meta: JsonObject;
    try { meta = object(JSON.parse(line)); } catch { continue; }
    if (meta.type !== "session_meta") continue;
    const payload = object(meta.payload);
    const nativeId = string(payload.id ?? payload.session_id);
    if (!nativeId) return undefined;
    const startedAt = string(meta.timestamp) || undefined;
    const activityMs = Date.parse(startedAt ?? "") || 0;
    const updatedAt = new Date(activityMs).toISOString();
    const spawn = threadSpawn(payload.source);
    const parentNativeId = string(payload.parent_thread_id) || string(spawn.parent_thread_id) || undefined;
    const summary: Summary = {
      nativeId, cwd: string(payload.cwd) || undefined, startedAt, updatedAt, activityMs, empty: true, size: 0, completeEnd: 0,
      source: payload.source === "cli" || payload.source === "exec" ? payload.source : undefined,
      parentNativeId, agentRole: string(spawn.agent_role) || undefined,
      // A subagent receives no user prompt of its own, so its agent name is the title.
      title: string(spawn.agent_path).split("/").at(-1) || undefined,
      forked: Boolean(parentNativeId && string(payload.forked_from_id) && UUID_V7.test(nativeId)) || undefined,
      details: codexDetails("session_meta", payload, startedAt ?? updatedAt),
    };
    await accumulate(handle, summary, size);
    return summary;
  }
}

export async function summarize(path: string): Promise<Summary | undefined> {
  const handle = await open(path, "r");
  try { return await summarizeFile(handle, (await handle.stat()).size); }
  finally { await handle.close(); }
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
    await this.drainBatches(path, end, lines => { for (const line of lines) consume(line); });
  }

  async drainBatches(path: string, end: number, consume: (lines: Line[], completeOffset: number) => void, skipped?: (start: number, reason: "oversized" | "malformed") => void): Promise<void> {
    if (this.readOffset >= end) return;
    const handle = await open(path, "r");
    try { await this.drainFile(handle, end, consume, skipped); }
    finally { await handle.close(); }
  }

  async drainFile(handle: FileHandle, end: number, consume: (lines: Line[], completeOffset: number) => void, skipped?: (start: number, reason: "oversized" | "malformed") => void): Promise<void> {
    while (this.readOffset < end) {
      const chunk = Buffer.alloc(Math.min(CHUNK, end - this.readOffset));
      const read = await handle.read(chunk, 0, chunk.length, this.readOffset);
      if (!read.bytesRead) break;
      const bytes = chunk.subarray(0, read.bytesRead);
      const chunkStart = this.readOffset;
      const lines: Line[] = [];
      let { completeOffset, partial, dropping } = this;
      let begin = 0;
      for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, begin)) {
        const fragment = bytes.subarray(begin, newline);
        const lineEnd = chunkStart + newline + 1;
        if (!dropping && partial.length + fragment.length <= MAX_LINE_BYTES) {
          const line = Buffer.concat([partial, fragment]).toString("utf8");
          try { lines.push({ start: completeOffset, end: lineEnd, record: object(JSON.parse(line)) }); } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            if (line.trim()) skipped?.(completeOffset, "malformed");
          }
        } else skipped?.(completeOffset, "oversized");
        completeOffset = lineEnd;
        partial = Buffer.alloc(0);
        dropping = false;
        begin = newline + 1;
      }
      const rest = bytes.subarray(begin);
      if (partial.length + rest.length > MAX_LINE_BYTES) { partial = Buffer.alloc(0); dropping = true; }
      else if (!dropping) partial = Buffer.concat([partial, rest]);
      if (completeOffset !== this.completeOffset) consume(lines, completeOffset);
      this.readOffset += read.bytesRead;
      this.completeOffset = completeOffset;
      this.partial = partial;
      this.dropping = dropping;
      await setImmediate();
    }
  }
}
