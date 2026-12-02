import type { HubEvent, TaskStatus } from "../../model/index.ts";
import { classifyUserMessage } from "./injected.ts";
import { wholeInjection } from "../injected.ts";
import { hasSessionContent } from "../../model/session.ts";
import { attachments } from "../attachments.ts";

export type EventBody = HubEvent extends infer E ? E extends HubEvent ? Omit<E, "sessionId" | "seq" | "ts"> : never : never;
export type RecordValue = Record<string, unknown>;
export function object(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}
export function string(value: unknown): string { return typeof value === "string" ? value : ""; }
export function clipped(value: string, limit = 24_000): string {
  return value.length > limit ? `${value.slice(0, limit)} [truncated]` : value;
}
export function boundedRaw(value: unknown, limit = 8192): unknown {
  const json = JSON.stringify(value);
  return json === undefined || json.length <= limit ? value : { truncated: true, json: json.slice(0, limit) };
}
export function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map(block => string(object(block).text)).filter(Boolean).join("\n");
}

export interface TaskNotification { taskId: string; toolUseId?: string; outputFile?: string; status: TaskStatus; summary: string }
export function parseTaskNotification(text: string): TaskNotification | undefined {
  if (!/^\s*<task-notification>[\s\S]*<\/task-notification>\s*$/.test(text)) return;
  const field = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1]?.trim();
  const taskId = field("task-id");
  const nativeStatus = field("status");
  const statuses: Record<string, TaskStatus> = { completed: "completed", failed: "failed", error: "failed", killed: "killed", stopped: "killed" };
  const status = nativeStatus && Object.hasOwn(statuses, nativeStatus) && statuses[nativeStatus];
  if (!taskId || !status) return;
  return { taskId, toolUseId: field("tool-use-id"), outputFile: field("output-file"), status, summary: clipped(field("summary") ?? "", 2000) };
}

export function taskNotifications(text: string): TaskNotification[] {
  return (text.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? []).map(parseTaskNotification).filter(value => value !== undefined);
}

export interface TaskLaunch { background: boolean; taskId?: string; outputPath?: string }
export function taskLaunch(record: RecordValue, content: unknown, kind?: "shell" | "subagent"): TaskLaunch {
  const result = object(record.toolUseResult);
  const structured = result.isAsync === true || result.status === "async_launched" || !!string(result.backgroundTaskId);
  const text = kind || structured ? textContent(content) : "";
  const shellId = kind === "shell" ? /^\s*Command running in background with ID:\s*([\w-]+)/i.exec(text)?.[1] : undefined;
  const asyncAgent = kind === "subagent" && /^\s*Async agent launched successfully/i.test(text);
  const background = structured || !!shellId || asyncAgent;
  const taskId = string(result.backgroundTaskId) || (background || kind === "subagent" ? string(result.agentId) : "") || shellId || (asyncAgent ? /agentId:\s*([\w-]+)/i.exec(text)?.[1] : undefined);
  const outputPath = background ? string(result.outputFile) || /(?:Output is being written to:|output_file:)\s*([^\r\n]+?\.output)/i.exec(text)?.[1] : undefined;
  return { background, ...(taskId ? { taskId } : {}), ...(outputPath ? { outputPath } : {}) };
}

export function realPrompt(text: string): string {
  return classifyUserMessage(text).filter(part => !part.injected).map(part => part.text).join("\n");
}
export function userPrompt(record: RecordValue): string {
  if (record.type !== "user" || record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true) return "";
  if (interrupted(record)) return "";
  const content = object(record.message).content;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.filter(value => object(value).type === "text").map(value => string(object(value).text)).join("\n") : "";
  return realPrompt(text).trim();
}

export function interrupted(record: RecordValue): boolean {
  return record.type === "user" && /^\[Request interrupted by user(?: for tool use)?\]$/.test(textContent(object(record.message).content).trim());
}

export function apiError(record: RecordValue): string | undefined {
  if (record.type !== "assistant" || record.isApiErrorMessage !== true) return undefined;
  return clipped(textContent(object(record.message).content).trim() || string(record.error) || "Claude API error", 8_000);
}

export function hasConversationContent(record: RecordValue): boolean {
  if (record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true) return false;
  if (apiError(record)) return true;
  return transcriptEvents(record).some(({ body }) => {
    if (body.type === "message" && body.role === "assistant" && wholeInjection(classifyUserMessage(body.text))?.kind === "command") return false;
    return hasSessionContent(body);
  });
}
export function storedEvent(event: HubEvent, launchTools?: Readonly<Record<string, "shell" | "subagent">>): HubEvent {
  const raw = object(event.raw);
  const error = apiError(raw);
  if (error && (event.type === "message" || event.type === "status_changed")) return { sessionId: event.sessionId, seq: event.seq, ts: event.ts, type: "status_changed", status: "error", marker: "error", error };
  if (event.type === "tool_call_update" && event.output !== undefined && (event.background || event.taskId) && !launchTools?.[event.callId]) {
    const fromHook = raw.hook_event_name === "PostToolUse";
    const result = fromHook ? raw.tool_response : raw.toolUseResult;
    // Older indexes stored task flags for unrelated tool output. Preserve the event cursor.
    if ((fromHook || raw.type === "user") && !taskLaunch({ toolUseResult: result }, undefined).background) {
      const { background: _background, taskId: _taskId, ...rest } = event;
      return { ...rest, status: event.status === "running" ? "completed" : event.status };
    }
  }
  if (event.type !== "message" || event.role !== "user" || event.injected) return event;
  const injected = wholeInjection(classifyUserMessage(event.text));
  return injected ? { ...event, injected } : event;
}

export function toolTitle(name: string, input: unknown): string {
  const fields = object(input);
  return clipped(string(fields.command) || string(fields.file_path) || string(fields.path) || string(fields.pattern) || string(fields.description) || name, 160);
}

export function taskNotificationOnly(record: RecordValue, events: ReturnType<typeof transcriptEvents>): boolean {
  return record.type === "user" && events.every(item => item.key.startsWith("notify:")) && taskNotifications(textContent(object(record.message).content)).length > 0;
}

export function transcriptEvents(record: RecordValue, launches?: ReadonlyMap<string, TaskLaunch>): { key: string; body: EventBody }[] {
  const type = string(record.type);
  if (type === "system" && record.subtype === "oversized_record") {
    return [{ key: "oversized", body: { type: "other", label: "Claude transcript record exceeds 8 MiB; content omitted" } }];
  }
  if (apiError(record) || interrupted(record)) return [];
  if (type === "system" && ["compact_boundary", "microcompact_boundary"].includes(string(record.subtype))) {
    return [{ key: "compact", body: { type: "other", label: "Context compaction" } }];
  }
  if (type !== "user" && type !== "assistant") return [];
  const message = object(record.message);
  const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  if (!Array.isArray(content)) return [];
  const events = content.flatMap((value, index): { key: string; body: EventBody }[] => {
    const block = object(value);
    const blockType = string(block.type);
    if (blockType === "text") {
      const sourceText = string(block.text);
      const parts = type === "user" ? classifyUserMessage(sourceText, record) : [{ text: sourceText }];
      return parts.flatMap((part, partIndex): { key: string; body: EventBody }[] => {
        if (!part.text.trim() || type === "user" && parseTaskNotification(part.text)) return [];
        const suffix = partIndex === 0 ? `${index}` : `${index}:part:${partIndex}`;
        return [{ key: `text:${suffix}`, body: { type: "message", role: type, ...part, itemId: `${string(record.uuid)}:${suffix}` } }];
      });
    }
    if (blockType === "thinking") {
      const text = string(block.thinking);
      return text.trim() ? [{ key: `thinking:${index}`, body: { type: "reasoning", text, itemId: `${string(record.uuid)}:${index}` } }] : [];
    }
    if (blockType === "tool_use" && string(block.id)) {
      const name = string(block.name) || "Tool";
      return [{ key: `tool:${string(block.id)}`, body: { type: "tool_call", callId: string(block.id), name, title: toolTitle(name, block.input), input: boundedRaw(block.input ?? {}) } }];
    }
    if (blockType === "tool_result" && string(block.tool_use_id)) {
      const launch = launches?.get(string(block.tool_use_id)) ?? taskLaunch(record, block.content);
      const status = block.is_error === true ? "failed" : launch.background ? "running" : "completed";
      return [{ key: `result:${string(block.tool_use_id)}:${status}`, body: { type: "tool_call_update", callId: string(block.tool_use_id), status, ...(launch.taskId ? { taskId: launch.taskId } : {}), ...(launch.background ? { background: true } : {}), output: clipped(textContent(block.content)) } }];
    }
    return [];
  });
  if (type === "user") {
    const media = attachments(content);
    if (media.images || media.files) {
      const first = events.find(event => event.body.type === "message" && !event.body.injected);
      if (first) Object.assign(first.body, media);
      else events.unshift({ key: "attachments", body: { type: "message", role: "user", text: "", itemId: `${string(record.uuid)}:attachments`, ...media } });
    }
  }
  return events;
}
