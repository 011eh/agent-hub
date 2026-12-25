import { createHash } from "node:crypto";
import type { ContextCompaction, HubEvent, SessionStatus } from "../../model/index.ts";
import { classifyUserMessage } from "./injected.ts";
import { codexFileBlock } from "../../core/inputs.ts";
import { lineSuffix, messageFile, splitExcerpts } from "../../model/excerpts.ts";
import { wholeInjection } from "../injected.ts";
import { attachments, toolAttachmentReferences } from "../attachments.ts";
import { agentStatus, itemTasks, type TaskItem } from "./tasks.ts";
import type { TaskUpdate } from "../../model/tasks.ts";
import { storedSubagentMessage, subagentMessage } from "../../model/subagent-messages.ts";
import { approvalQuestions, questionResponse, questionTool } from "../../model/questions.ts";
import { clip } from "./text.ts";
export { clip, MAX_TEXT } from "./text.ts";

type WithoutIdentity<T> = T extends unknown ? Omit<T, "sessionId" | "seq" | "ts"> : never;
export type EventBody = WithoutIdentity<HubEvent>;
export type JsonObject = Record<string, unknown>;
export interface MappedEvent { body: EventBody; aliases: string[]; taskUpdates?: TaskUpdate[]; compaction?: CompactionIdentity }
export interface CompactionIdentity {
  source: "boundary" | "item";
  id: string;
  turnId?: string;
  startedAt?: number;
  completedAt?: number;
}
export function object(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

export function string(value: unknown): string { return typeof value === "string" ? value : ""; }

export function threadSpawn(source: unknown): JsonObject {
  const value = object(source);
  return object(object(value.subAgent ?? value.subagent).thread_spawn);
}

export function realPrompt(value: string): string {
  return classifyUserMessage(splitExcerpts(value).text.replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, "").replace(codexFileBlock, "")).filter(part => !part.injected).map(part => part.text).join("\n");
}
export function storedEvent(event: HubEvent): HubEvent {
  event = storedSubagentMessage(event);
  if (event.type !== "message" || event.role !== "user" || event.injected) return event;
  const injected = wholeInjection(classifyUserMessage(event.text));
  return injected ? { ...event, injected } : event;
}
export function title(value: string): string { return realPrompt(value).replace(/^[#<\s]+/, "").replace(/\s+/g, " ").trim().slice(0, 120); }
export function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }

export function text(value: unknown): string {
  return clip(contentText(value));
}
function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join("\n");
  const item = object(value);
  return contentText(item.text ?? item.message ?? item.content ?? item.value ?? "");
}

function exportToolOutput(value: unknown): string {
  const blocks = Array.isArray(value) ? value : object(value).content;
  const text = contentText(value);
  const refs = toolAttachmentReferences(blocks);
  if (!text && !refs.length && value && typeof value === "object") return JSON.stringify(value);
  return [text, ...refs].filter(Boolean).join("\n");
}

function imageWrapper(block: unknown): boolean {
  const value = object(block);
  return /^input_?text$/i.test(string(value.type)) && /^\s*(?:<image\b[^>]*>|<\/image>)\s*$/i.test(string(value.text));
}

function bounded(value: unknown): unknown {
  if (value === undefined) return undefined;
  const encoded = JSON.stringify(value);
  return encoded && encoded.length > 4_000 ? clip(encoded, 4_000) : value;
}

export function statusFrom(value: unknown): SessionStatus {
  const status = object(value);
  const type = typeof value === "string" ? value : status.type;
  if (type === "active") {
    const flags = Array.isArray(status.activeFlags) ? status.activeFlags : [];
    return flags.some(flag => /approval/i.test(string(flag))) ? "waiting_approval" : "running";
  }
  if (type === "idle" || type === "completed") return "idle";
  if (type === "systemError" || type === "failed") return "error";
  return "unknown";
}

export function turnStatus(turn: JsonObject, full = false): Extract<EventBody, { type: "status_changed" }> {
  const turnId = string(turn.turn_id ?? turn.id) || undefined;
  if (turn.type === "turn_aborted" || turn.status === "interrupted") return { type: "status_changed", status: "idle", marker: "interrupted", ...(turnId ? { turnId } : {}) };
  if (turn.status === "failed" || turn.status !== "completed" && turn.error !== undefined && turn.error !== null) {
    const error = contentText(turn.error) || "Turn failed";
    return { type: "status_changed", status: "error", marker: "error", error: full ? error : clip(error, 8_000), ...(turnId ? { turnId } : {}) };
  }
  return { type: "status_changed", status: "idle", marker: "completed", ...(turnId ? { turnId } : {}) };
}

export function plan(value: unknown, full = false): Extract<EventBody, { type: "plan" }> {
  const entries = Array.isArray(value) ? value : [];
  return { type: "plan", entries: (full ? entries : entries.slice(0, 100)).map(value => {
    const entry = object(value);
    const status = entry.status === "completed" ? "completed" : entry.status === "in_progress" || entry.status === "inProgress" ? "in_progress" : "pending";
    return { text: (full ? contentText : text)(entry.step ?? entry.text ?? entry.description), status };
  }) };
}

function mapped(body: EventBody, ids: string[] = []): MappedEvent {
  const category = body.type === "tool_call_update" ? "tool_result" : body.type === "subagent_message" ? "message" : body.type;
  return { body, aliases: ids.filter(Boolean).map(id => `${category}:${id}`) };
}

/** Hook definition IDs repeat across turns. Include the native turn ID in the replay identity. */
export function promptHookReply(params: JsonObject, full = false): MappedEvent[] {
  const run = object(params.run), turnId = string(params.turnId);
  if (run.eventName !== "userPromptSubmit" || run.executionMode !== "sync" || run.status !== "blocked" || !turnId || !string(run.id)) return [];
  const entries = Array.isArray(run.entries) ? run.entries.map(object) : [];
  const reason = entries.filter(entry => entry.kind === "feedback").map(entry => string(entry.text).trim()).filter(Boolean).join("\n");
  if (!reason) return [];
  const id = `hook:${turnId}:${string(run.id)}`;
  return [mapped({ type: "message", role: "system", text: full ? reason : clip(reason), itemId: id }, [id])];
}

function milliseconds(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function compactionItem(item: JsonObject, completed: boolean, identity: CompactionIdentity, full: boolean): MappedEvent[] {
  const trigger = item.trigger === "manual" || item.trigger === "auto" ? item.trigger : undefined;
  const itemText = full ? contentText : text;
  const summary = itemText(item.summary);
  const durationMs = identity.startedAt !== undefined && identity.completedAt !== undefined && identity.completedAt >= identity.startedAt
    ? identity.completedAt - identity.startedAt : undefined;
  const compaction: ContextCompaction = { ...(trigger ? { trigger } : {}), ...(summary ? { summary } : {}), ...(durationMs !== undefined ? { durationMs } : {}) };
  const callId = `compaction:${identity.id}`;
  const result = [mapped({ type: "tool_call", callId, name: "context_compaction", title: "Context compaction", compaction }, [callId])];
  if (completed) {
    const error = itemText(item.error);
    result.push(mapped({ type: "tool_call_update", callId, status: item.status === "interrupted" ? "killed" : error || item.status === "failed" ? "failed" : "completed", output: error, compaction }, [callId]));
  }
  for (const event of result) event.compaction = identity;
  return result;
}

// Both PascalCase rollout items and camelCase app-server items use this mapper.
export function mapItem(value: unknown, completed: boolean, full = false): MappedEvent[] {
  let item = object(value);
  const itemText = full ? contentText : text;
  const displayText = (value: string) => full ? value : clip(value);
  const toolInput = (value: unknown) => full ? value : bounded(value);
  const kind = string(item.type).replace(/_/g, "").toLowerCase();
  if (kind === "commandexecution") {
    // Rollouts use PascalCase types and snake_case fields, while the app-server uses camelCase.
    let source = item.source;
    if (source === "unified_exec_startup") source = "unifiedExecStartup";
    if (source === "unified_exec_interaction") source = "unifiedExecInteraction";
    item = {
      ...item, type: "commandExecution", source, command: itemText(item.command),
      processId: item.processId ?? item.process_id,
      exitCode: item.exitCode ?? item.exit_code,
      startedAtMs: item.startedAtMs ?? item.started_at_ms,
      completedAtMs: item.completedAtMs ?? item.completed_at_ms,
    };
  }
  const id = string(item.id ?? item.item_id ?? item.itemId);
  const callId = string(item.call_id ?? item.callId) || id;
  const ids = [id, callId];
  if ((kind === "contextcompaction" || kind === "contextcompacted") && id) {
    return compactionItem(item, completed, { source: "item", id,
      startedAt: milliseconds(item.startedAtMs ?? item.started_at_ms),
      completedAt: completed ? milliseconds(item.completedAtMs ?? item.completed_at_ms) : undefined }, full);
  }
  const taskUpdates = itemTasks(item as unknown as TaskItem);
  if (kind === "collabagenttoolcall" && callId) {
    const call = mapped({ type: "tool_call", callId, name: string(item.tool), title: clip(string(item.prompt), 160), input: toolInput({ prompt: item.prompt, model: item.model }) }, ids);
    call.taskUpdates = taskUpdates;
    const status = agentStatus(string(item.status));
    const update = mapped({ type: "tool_call_update", callId, status }, []);
    update.aliases = [`tool_result:${callId}:${status}`];
    return [call, update];
  }
  if (kind === "subagentactivity" && taskUpdates.length) {
    return [{ body: { type: "tool_call_update", callId: string(item.agentThreadId), taskId: string(item.agentThreadId), background: true, ...(item.kind === "interacted" ? {} : { status: item.kind === "started" ? "running" : agentStatus(string(item.kind)) }) }, aliases: [`activity:${id}:${string(item.kind)}`], taskUpdates }];
  }
  if ((kind === "usermessage" || kind === "agentmessage" || kind === "message") && completed) {
    const role = kind === "usermessage" ? "user" : kind === "agentmessage" ? "assistant" : item.role;
    const raw = item.text ?? item.content ?? item.message;
    if (role === "user") {
      // response_item wraps each image in `<image ...>` / `</image>` text blocks; UserMessage carries only the typed
      // text. Drop the wrappers so both copies share a text digest and dedupe by turn.
      const { text: source, items: excerpts } = splitExcerpts(contentText(Array.isArray(raw) ? raw.filter(block => !imageWrapper(block)) : raw));
      const content = source.replace(codexFileBlock, "").trimEnd();
      const media = attachments(item.content ?? item.message, full);
      if (excerpts.length) media.files = [...media.files ?? [], ...excerpts.map(messageFile)];
      const parts = classifyUserMessage(content);
      if ((media.images || media.files) && !parts.some(part => !part.injected)) parts.push({ text: "" });
      const attachmentIndex = Math.max(0, parts.findIndex(part => !part.injected));
      return parts.map((part, index) => {
      const partId = index === 0 ? id : id && `${id}:part:${index}`;
      return mapped({ type: "message", role, ...part, text: displayText(part.text), ...(index === attachmentIndex ? media : {}), ...(partId ? { itemId: partId } : {}) }, [partId]);
      });
    }
    const content = contentText(raw);
    if (kind === "agentmessage" && string(item.author) && string(item.recipient)) {
      const message = subagentMessage(content, string(item.author), string(item.recipient))!;
      const encrypted = Array.isArray(raw) && raw.some(part => object(part).type === "encrypted_content" || object(part).type === "encryptedContent");
      return [mapped({ ...message, text: displayText(message.text), ...(encrypted ? { encrypted } : {}), ...(id ? { itemId: id } : {}) }, [id])];
    }
    const questions = role === "assistant" ? approvalQuestions(item) : undefined;
    if ((content || questions?.length) && (role === "assistant" || role === "system")) return [mapped({
      type: "message", role, text: displayText(content), ...(id ? { itemId: id } : {}),
      ...(questions ? { questions } : {}), ...(item.delivery === "async" ? { delivery: "async" as const } : {}),
    }, [id])];
  }
  if (kind === "reasoning" && completed) {
    const summary = itemText(item.summary ?? item.summary_text);
    if (summary) return [mapped({ type: "reasoning", text: summary, ...(id ? { itemId: id } : {}) }, [id])];
  }
  if (kind === "exitedreviewmode" && completed) {
    const review = itemText(item.review);
    if (review) return [mapped({ type: "message", role: "assistant", text: review, ...(id ? { itemId: id } : {}) }, [id])];
  }
  if (kind === "functioncall" || kind === "customtoolcall" || kind === "commandexecution" || kind === "mcptoolcall" || kind === "dynamictoolcall") {
    if (!callId) return [];
    const command = itemText(item.command);
    const name = kind === "commandexecution" ? "command" : string(item.name ?? item.tool) || "tool";
    const input = kind === "commandexecution" ? { command, cwd: item.cwd } : item.input ?? item.arguments;
    const result: MappedEvent[] = [mapped({ type: "tool_call", callId, name, ...(typeof item.server === "string" ? { server: item.server } : {}), ...(command ? { title: clip(command, 120) } : {}), input: toolInput(input), ...(questionTool(name) ? { questions: approvalQuestions(input) } : {}) }, ids)];
    if (taskUpdates.length) result[0]!.taskUpdates = taskUpdates;
    if (kind === "commandexecution" && completed || (kind === "mcptoolcall" || kind === "dynamictoolcall") && completed) {
      const exitCode = item.exit_code ?? item.exitCode;
      const status = taskUpdates.length ? agentStatus(string(item.status)) : item.status === "failed" || item.status === "declined" || typeof exitCode === "number" && exitCode !== 0 ? "failed" : "completed";
      const output = (full ? exportToolOutput : itemText)(item.aggregated_output ?? item.aggregatedOutput ?? item.result ?? item.contentItems ?? item.error);
      const update = mapped({ type: "tool_call_update", callId, status, output, ...(typeof exitCode === "number" ? { exitCode } : {}), ...(taskUpdates.length ? { taskId: taskUpdates[0]!.id, background: true } : {}) }, ids);
      if (taskUpdates.length) update.aliases = [`tool_result:${callId}:${status}`];
      result.push(update);
    }
    if (name === "update_plan") {
      let args = input;
      try { if (typeof input === "string") args = JSON.parse(input); } catch { /* retain a tool call for invalid arguments */ }
      const entries = object(args).plan;
      if (Array.isArray(entries)) result.push(mapped(plan(entries, full), [callId]));
    }
    return result;
  }
  if ((kind === "functioncalloutput" || kind === "customtoolcalloutput") && callId) {
    const response = questionResponse(Array.isArray(item.output) ? contentText(item.output) : item.output);
    return [mapped({ type: "tool_call_update", callId, status: "completed", output: (full ? exportToolOutput : itemText)(item.output), ...(response.answers || full && (response.notes || response.decision) ? { questionResponse: response } : {}) }, ids)];
  }
  return [];
}

export function mapRecord(value: unknown, full = false): MappedEvent[] {
  const record = object(value);
  const payload = object(record.payload);
  if (record.type === "compacted") {
    const id = string(payload.window_id ?? payload.compaction_response_id) || digest(`${string(record.timestamp)}:${string(payload.message)}`);
    const result = compactionItem({ summary: payload.message }, true, { source: "boundary", id,
      turnId: string(object(payload.latest_token_usage_record).turn_id) || undefined,
      completedAt: milliseconds(Date.parse(string(record.timestamp))) }, full);
    // This usage belongs to the request before compaction. A later zero token_count
    // is a reset marker and must never be presented as the resulting context size.
    const before = object(object(payload.latest_token_usage_record).usage).input_tokens;
    if (typeof before === "number" && Number.isSafeInteger(before) && before >= 0) {
      for (const event of result) if (event.body.type === "tool_call" || event.body.type === "tool_call_update") event.body.compaction = { ...event.body.compaction, beforeTokens: before };
    }
    return result;
  }
  if (record.type === "response_item") return withTurn(mapItem(payload, true, full), string(object(payload.internal_chat_message_metadata_passthrough).turn_id ?? payload.turn_id));
  if (record.type !== "event_msg") return [];
  if (payload.type === "item_completed") {
    const item = object(payload.item);
    return withTurn(mapItem({ ...item, startedAtMs: item.startedAtMs ?? payload.started_at_ms, completedAtMs: item.completedAtMs ?? payload.completed_at_ms ?? Date.parse(string(record.timestamp)) }, true, full), string(payload.turn_id));
  }
  if (payload.type === "task_started") {
    const turnId = string(payload.turn_id);
    return [mapped({ type: "status_changed", status: "running", ...(turnId ? { turnId } : {}) })];
  }
  if (payload.type === "task_complete" || payload.type === "turn_aborted") return [mapped(turnStatus(payload, full))];
  if (payload.type === "turn_plan_updated" || payload.type === "plan_update" || payload.type === "plan_updated") return [mapped(plan(payload.plan ?? payload.entries, full))];
  return [];
}

// Legacy event_msg user_message often accompanies the same response_item. Use
// it for discovery metadata without emitting a second copy into the timeline.
export function recordPrompt(record: JsonObject): string {
  const payload = object(record.payload);
  if (record.type === "event_msg" && payload.type === "user_message") return realPrompt(contentText(payload.message ?? payload.content)).trim();
  return mapRecord(record).flatMap(({ body }) => body.type === "message" && body.role === "user" && !body.injected ? [body.text] : []).join("\n").trim();
}

export function withTurn(events: MappedEvent[], turnId: string): MappedEvent[] {
  if (turnId) for (const [index, event] of events.entries()) {
    if (event.compaction) event.compaction.turnId = turnId;
    if (event.body.type === "message" && event.body.role === "user") {
      // Codex's normalized UserMessage can have a different ID from response_item.
      const part = index ? `:part:${index}` : "";
      // Both copies carry the excerpts, which can be all that distinguishes two messages of a turn.
      const excerpts = event.body.files?.filter(file => file.lines).map(file => `\n${file.path}${lineSuffix(file.lines)}`).join("") ?? "";
      event.aliases.push(`message:user:${turnId}:${digest(event.body.text + excerpts)}${part}`);
    }
  }
  return events;
}
