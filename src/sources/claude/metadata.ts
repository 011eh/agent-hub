import { open } from "node:fs/promises";
import { basename, dirname, sep } from "node:path";
import type { SessionMeta, SessionError, TurnMarker } from "../../model/index.ts";
import { apiError, clipped, hasConversationContent, interrupted, object, realPrompt, startsTurn, string, taskNotificationOnly, userPrompt, transcriptEvents, turnPrompt } from "./mapping.ts";
import { addContextText, claudeCache, claudeUsage, contextText, contextUsage, estimateContext } from "../context.ts";
import { readBatch } from "./tail.ts";
import { trackTasks, type TaskTracking } from "./tasks.ts";

// Display metadata uses bounded head/tail windows. Prompt/content discovery scans
// backwards with bounded memory and does not hydrate the durable timeline.
export async function readMetadata(path: string, size: number, mtime: number) {
  const handle = await open(path, "r");
  const records: { record: Record<string, unknown>; head: boolean }[] = [];
  try {
    const headSize = Math.min(size, 256 * 1024);
    const ranges = [{ start: 0, end: headSize }];
    if (size > headSize) ranges.push({ start: Math.max(headSize, size - 64 * 1024), end: size });
    for (const range of ranges) {
      const buffer = Buffer.alloc(range.end - range.start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, range.start);
      const start = range.start ? buffer.indexOf(10) + 1 : 0;
      const end = buffer.subarray(0, bytesRead).lastIndexOf(10);
      for (const line of buffer.subarray(start, Math.max(start, end)).toString("utf8").split("\n")) {
        try { records.push({ record: object(JSON.parse(line)), head: range.start === 0 }); } catch { /* Partial and malformed lines are skipped. */ }
      }
    }
  } finally { await handle.close(); }
  const subagent = path.includes(`${sep}subagents${sep}`) || basename(path).startsWith("agent-");
  const nativeId = subagent ? string(records.find(({ record }) => record.sessionId)?.record.sessionId) || basename(dirname(dirname(path))) : basename(path, ".jsonl");
  if (!records.length) {
    const first = (await readBatch(path, 0)).lines[0];
    if (first?.value.subtype !== "oversized_record") return undefined;
    records.push({ record: first.value, head: true });
  }
  if (subagent) return { nativeId, sidechain: true };
  const meta: Partial<SessionMeta> = { updatedAt: new Date(mtime).toISOString(), title: undefined, tasks: undefined };
  const prompt = await latestPrompt(path, size);
  meta.lastPromptAt = prompt.lastPromptAt;
  meta.empty = !prompt.hasContent;
  meta.lastError = prompt.error;
  if (prompt.marker && prompt.errorStateAt) {
    meta.lastTurnMarker = prompt.marker;
    meta.lastTurnMarkerAt = new Date(prompt.errorStateAt).toISOString();
  }
  let titleKind: "prompt" | "native" | undefined;
  let lastConversation: string | undefined;
  let lastConversationAt: number | undefined;
  let stopReason: string | undefined;
  let pending: string[] = [];
  let model: string | undefined;
  let compactedAt: string | undefined;
  for (const { record, head } of records) {
    if (record.isSidechain === true) continue;
    const at = Date.parse(string(record.timestamp));
    if (Number.isFinite(at)) {
      const ts = new Date(at).toISOString();
      meta.startedAt ??= ts;
      // The file mtime is the fallback when records have no activity timestamp.
      meta.updatedAt = ts;
    }
    if (string(record.cwd)) meta.cwd = string(record.cwd);
    const type = string(record.type);
    if (type === "system" && ["compact_boundary", "microcompact_boundary"].includes(string(record.subtype)) || type === "summary" || record.isCompactSummary === true) {
      compactedAt = meta.updatedAt;
      meta.context = undefined;
    }
    const nativeTitle = realPrompt(string(record.customTitle) || string(record.aiTitle) || string(record.title) || string(record.summary));
    if (["summary", "ai-title", "custom-title", "title"].includes(type) && nativeTitle) {
      meta.title = clipped(nativeTitle.replace(/^\s*#+\s*/, ""), 160);
      titleKind = "native";
    }
    if (type !== "user" && type !== "assistant") continue;
    const events = transcriptEvents(record);
    if (taskNotificationOnly(record, events)) continue;
    const message = object(record.message);
    if (type === "assistant" && message.model !== "<synthetic>") {
      model = string(message.model) || model;
      const used = claudeUsage(message.usage);
      if (used !== undefined && meta.updatedAt) meta.context = { used, updatedAt: meta.updatedAt, source: "claude_transcript" };
    }
    if (head && type === "user" && !titleKind && record.isMeta !== true && record.isCompactSummary !== true) {
      const prompt = userPrompt(record);
      if (prompt) { meta.title = clipped(prompt.replace(/^\s*#+\s*/, "").replace(/\s+/g, " "), 160); titleKind = "prompt"; }
    }
    lastConversation = type;
    lastConversationAt = Number.isFinite(at) ? at : mtime;
    stopReason = string(message.stop_reason);
    if (interrupted(record)) { lastConversation = "assistant"; stopReason = "end_turn"; pending = []; }
    if (Array.isArray(message.content)) for (const value of message.content) {
      const block = object(value);
      if (block.type === "tool_use") pending.push(string(block.id));
      if (block.type === "tool_result") pending = pending.filter(id => id !== block.tool_use_id);
    }
  }
  // Initialize once at discovery. Live appends reuse these counts, and lazy
  // timeline hydration skips bytes already counted here.
  let text = contextText();
  let contextOffset = 0;
  const seen = new Set<string>();
  const tracking: TaskTracking = { taskLaunchTools: undefined, taskPrompts: undefined, taskStops: undefined };
  while (contextOffset < size) {
    const batch = await readBatch(path, contextOffset);
    if (batch.offset === contextOffset) break;
    for (const line of batch.lines) {
      const record = line.value;
      if (record.isSidechain === true) continue;
      if (record.subtype === "oversized_record") meta.empty = false;
      const uuid = string(record.uuid);
      if (uuid && seen.has(uuid)) continue;
      if (uuid) seen.add(uuid);
      const at = string(record.timestamp) || new Date(mtime).toISOString();
      const events = trackTasks(meta as SessionMeta, { ...record, uuid: uuid || `line:${line.start}` }, at, tracking);
      const turnAt = Date.parse(at);
      if (startsTurn(record, events) && Number.isFinite(turnAt) && (!meta.lastTurnStartedAt || turnAt > Date.parse(meta.lastTurnStartedAt))) meta.lastTurnStartedAt = new Date(turnAt).toISOString();
      const boundary = record.type === "system" && ["compact_boundary", "microcompact_boundary"].includes(string(record.subtype)) || record.type === "summary" || record.isCompactSummary === true;
      if (boundary) { text = contextText(at); meta.context = undefined; compactedAt = at; }
      for (const item of events) addContextText(text, item.body, at);
      const message = object(record.message);
      const used = record.type === "assistant" && message.model !== "<synthetic>" ? claudeUsage(message.usage) : undefined;
      if (used !== undefined) {
        const cache = claudeCache(message.usage, at, meta.context?.cache, string(record.requestId) || string(message.id) || undefined);
        meta.context = { used, usage: contextUsage(message.usage), ...(cache ? { cache } : {}), updatedAt: at, source: "claude_transcript" };
      }
    }
    contextOffset = batch.offset;
  }
  if (meta.context) meta.context = estimateContext(meta.context, text);
  return { nativeId, sidechain: false, meta, idle: lastConversation === "assistant" && stopReason === "end_turn" && !pending.length,
    state: { titleKind, lastConversation, lastConversationAt, stopReason, pending, model, compactedAt, contextText: text, contextOffset, error: prompt.error, errorStateAt: prompt.errorStateAt, lastWrite: mtime, transcriptPath: path, ...tracking } };
}

// A prompt can sit megabytes before the final tool output. Scan backwards in
// bounded chunks so fresh catalogs and old persisted sessions get the same time.
async function latestPrompt(path: string, size: number): Promise<{ lastPromptAt?: string; hasContent: boolean; error?: SessionError; errorStateAt?: number; marker?: TurnMarker }> {
  const handle = await open(path, "r");
  let end = size;
  let partial = Buffer.alloc(0);
  let trailing = true;
  let hasContent = false;
  let error: SessionError | undefined;
  let errorStateAt: number | undefined;
  let marker: TurnMarker | undefined;
  const inspect = (line: Buffer) => {
    try {
      const record = object(JSON.parse(line.toString("utf8")));
      const at = Date.parse(string(record.timestamp));
      const message = apiError(record);
      const aborted = interrupted(record);
      const ended = record.type === "assistant" && object(record.message).stop_reason === "end_turn";
      if (record.isSidechain !== true && errorStateAt === undefined && (message || turnPrompt(record) || aborted || ended)) {
        errorStateAt = Number.isFinite(at) ? at : 0;
        marker = message ? "error" : aborted ? "interrupted" : ended ? "completed" : undefined;
        if (message) error = { message, at: new Date(errorStateAt).toISOString() };
      }
      if (!hasContent && hasConversationContent(record)) hasContent = true;
      if (turnPrompt(record)) {
        hasContent = true;
        if (Number.isFinite(at)) return new Date(at).toISOString();
      }
    } catch { /* Skip incomplete, oversized and malformed lines. */ }
    return undefined;
  };
  try {
    while (end > 0) {
      const start = Math.max(0, end - 64 * 1024);
      const chunk = Buffer.alloc(end - start);
      await handle.read(chunk, 0, chunk.length, start);
      const bytes = Buffer.concat([chunk, partial]);
      let cursor = bytes.length;
      for (let newline = bytes.lastIndexOf(10); newline >= 0; newline = bytes.lastIndexOf(10, cursor - 1)) {
        if (trailing) trailing = false;
        else {
          const found = inspect(bytes.subarray(newline + 1, cursor));
          if (found) return { lastPromptAt: found, hasContent: true, error, errorStateAt, marker };
        }
        cursor = newline;
        if (!cursor) break;
      }
      partial = bytes.subarray(0, Math.min(cursor, 8 * 1024 * 1024));
      end = start;
    }
    const lastPromptAt = trailing ? undefined : inspect(partial);
    return { lastPromptAt, hasContent, error, errorStateAt, marker };
  } finally { await handle.close(); }
}
