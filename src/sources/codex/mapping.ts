import { createHash } from "node:crypto";
import type { HubEvent, SessionStatus } from "../../model/index.ts";
import { classifyUserMessage } from "./injected.ts";
import { wholeInjection } from "../injected.ts";
import { attachments } from "../attachments.ts";
import { agentStatus, itemTasks, type TaskItem } from "./tasks.ts";
import type { TaskUpdate } from "../../model/tasks.ts";

type WithoutIdentity<T> = T extends unknown ? Omit<T, "sessionId" | "seq" | "ts"> : never;
export type EventBody = WithoutIdentity<HubEvent>;
export type JsonObject = Record<string, unknown>;
export interface MappedEvent { body: EventBody; aliases: string[]; taskUpdates?: TaskUpdate[] }
export const MAX_TEXT = 16_000;

export function object(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

export function string(value: unknown): string { return typeof value === "string" ? value : ""; }
export function clip(value: string, limit = MAX_TEXT): string {
  return value.length > limit ? value.slice(0, limit) + " [truncated]" : value;
}
export function realPrompt(value: string): string {
  return classifyUserMessage(value.replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, "")).filter(part => !part.injected).map(part => part.text).join("\n");
}
export function storedEvent(event: HubEvent): HubEvent {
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

export function turnStatus(turn: JsonObject): Extract<EventBody, { type: "status_changed" }> {
  if (turn.type === "turn_aborted" || turn.status === "interrupted") return { type: "status_changed", status: "idle", marker: "interrupted" };
  if (turn.error !== undefined && turn.error !== null || turn.status === "failed") {
    return { type: "status_changed", status: "error", marker: "error", error: clip(text(turn.error) || "Turn failed", 8_000) };
  }
  return { type: "status_changed", status: "idle", marker: "completed" };
}

export function plan(value: unknown): Extract<EventBody, { type: "plan" }> {
  const entries = Array.isArray(value) ? value : [];
  return { type: "plan", entries: entries.slice(0, 100).map(value => {
    const entry = object(value);
    const status = entry.status === "completed" ? "completed" : entry.status === "in_progress" || entry.status === "inProgress" ? "in_progress" : "pending";
    return { text: text(entry.step ?? entry.text), status };
  }) };
}

function mapped(body: EventBody, ids: string[] = []): MappedEvent {
  const category = body.type === "tool_call_update" ? "tool_result" : body.type;
  return { body, aliases: ids.filter(Boolean).map(id => `${category}:${id}`) };
}

// Both PascalCase rollout items and camelCase app-server items use this mapper.
export function mapItem(value: unknown, completed: boolean): MappedEvent[] {
  const item = object(value);
  const kind = string(item.type).replace(/_/g, "").toLowerCase();
  const id = string(item.id ?? item.item_id ?? item.itemId);
  const callId = string(item.call_id ?? item.callId) || id;
  const ids = [id, callId];
  const taskUpdates = itemTasks(item as unknown as TaskItem);
  if (kind === "collabagenttoolcall" && callId) {
    const call = mapped({ type: "tool_call", callId, name: string(item.tool), title: clip(string(item.prompt), 160), input: bounded({ prompt: item.prompt, model: item.model }) }, ids);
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
      const content = contentText(Array.isArray(raw) ? raw.filter(block => !imageWrapper(block)) : raw);
      const media = attachments(item.content ?? item.message);
      const parts = classifyUserMessage(content);
      if (!parts.length && (media.images || media.files)) parts.push({ text: "" });
      return parts.map((part, index) => {
      const partId = index === 0 ? id : id && `${id}:part:${index}`;
      return mapped({ type: "message", role, ...part, text: clip(part.text), ...(index === 0 ? media : {}), ...(partId ? { itemId: partId } : {}) }, [partId]);
      });
    }
    const content = contentText(raw);
    if (content && (role === "assistant" || role === "system")) return [mapped({ type: "message", role, text: clip(content), ...(id ? { itemId: id } : {}) }, [id])];
  }
  if (kind === "reasoning" && completed) {
    const summary = text(item.summary ?? item.summary_text);
    if (summary) return [mapped({ type: "reasoning", text: summary, ...(id ? { itemId: id } : {}) }, [id])];
  }
  if (kind === "functioncall" || kind === "customtoolcall" || kind === "commandexecution" || kind === "mcptoolcall" || kind === "dynamictoolcall") {
    if (!callId) return [];
    const command = text(item.command);
    const name = kind === "commandexecution" ? "command" : string(item.name ?? item.tool) || "tool";
    const input = kind === "commandexecution" ? { command, cwd: item.cwd } : item.input ?? item.arguments;
    const result: MappedEvent[] = [mapped({ type: "tool_call", callId, name, ...(typeof item.server === "string" ? { server: item.server } : {}), ...(command ? { title: clip(command, 120) } : {}), input: bounded(input) }, ids)];
    if (taskUpdates.length) result[0]!.taskUpdates = taskUpdates;
    if (kind === "commandexecution" && completed || (kind === "mcptoolcall" || kind === "dynamictoolcall") && completed) {
      const exitCode = item.exit_code ?? item.exitCode;
      const status = taskUpdates.length ? agentStatus(string(item.status)) : item.status === "failed" || item.status === "declined" || typeof exitCode === "number" && exitCode !== 0 ? "failed" : "completed";
      const update = mapped({ type: "tool_call_update", callId, status, output: text(item.aggregated_output ?? item.aggregatedOutput ?? item.result ?? item.contentItems ?? item.error), ...(typeof exitCode === "number" ? { exitCode } : {}), ...(taskUpdates.length ? { taskId: taskUpdates[0]!.id, background: true } : {}) }, ids);
      if (taskUpdates.length) update.aliases = [`tool_result:${callId}:${status}`];
      result.push(update);
    }
    if (name === "update_plan") {
      let args = input;
      try { if (typeof input === "string") args = JSON.parse(input); } catch { /* retain a tool call for invalid arguments */ }
      const entries = object(args).plan;
      if (Array.isArray(entries)) result.push(mapped(plan(entries), [callId]));
    }
    return result;
  }
  if ((kind === "functioncalloutput" || kind === "customtoolcalloutput") && callId) return [mapped({ type: "tool_call_update", callId, status: "completed", output: text(item.output) }, ids)];
  return [];
}

export function mapRecord(value: unknown): MappedEvent[] {
  const record = object(value);
  const payload = object(record.payload);
  if (record.type === "response_item") return withTurn(mapItem(payload, true), string(object(payload.internal_chat_message_metadata_passthrough).turn_id ?? payload.turn_id));
  if (record.type !== "event_msg") return [];
  if (payload.type === "item_completed") return withTurn(mapItem(payload.item, true), string(payload.turn_id));
  if (payload.type === "task_started") return [mapped({ type: "status_changed", status: "running" })];
  if (payload.type === "task_complete" || payload.type === "turn_aborted") return [mapped(turnStatus(payload))];
  if (payload.type === "turn_plan_updated" || payload.type === "plan_update" || payload.type === "plan_updated") return [mapped(plan(payload.plan ?? payload.entries))];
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
    if (event.body.type === "message" && event.body.role === "user") {
      // Codex's normalized UserMessage can have a different ID from response_item.
      const part = index ? `:part:${index}` : "";
      event.aliases.push(`message:user:${turnId}:${digest(event.body.text)}${part}`);
    }
  }
  return events;
}
