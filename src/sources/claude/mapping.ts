import type { CompactionReference, ContextCompaction, HubEvent, TaskStatus } from "../../model/index.ts";
import { classifyUserMessage } from "./injected.ts";
import { wholeInjection, type UserMessagePart } from "../injected.ts";
import { hasSessionContent } from "../../model/session.ts";
import { messageFile, splitExcerpts } from "../../model/excerpts.ts";
import { attachments, toolAttachmentReferences } from "../attachments.ts";
import { approvalQuestions, questionResponse, questionTool } from "../../model/questions.ts";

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

/** Only a synchronous prompt rejection is a visible command reply. Additional context stays private. */
export function promptHookReply(record: RecordValue): { id: string; text: string; prompt?: string } | undefined {
  if (record.type !== "system") return;
  if (record.subtype === "informational") {
    const outcome = object(record.prompt_submit_outcome ?? object(record.promptSubmitEnding).ending);
    const text = string(outcome.reason).trim(), id = string(record.uuid);
    const content = string(record.content);
    const prefix = `UserPromptSubmit operation blocked by hook:\n${string(outcome.reason)}\n\nOriginal prompt: `;
    const prompt = content.startsWith(prefix) ? content.slice(prefix.length) : undefined;
    if (outcome.kind === "blocked_by_hook" && text && id) return { id, text, ...(prompt !== undefined ? { prompt } : {}) };
    return;
  }
  if (record.subtype !== "hook_response" || record.hook_event !== "UserPromptSubmit") return;
  const id = string(record.hook_id);
  if (!id) return;
  let output: RecordValue;
  try { output = object(JSON.parse(string(record.stdout) || string(record.output))); } catch { return; }
  const text = string(output.reason).trim();
  if (output.decision === "block" && text) return { id, text };
}

export function exportToolOutput(value: unknown): string {
  return [textContent(value), ...toolAttachmentReferences(value)].filter(Boolean).join("\n");
}

export function compactionMetadata(record: RecordValue): ContextCompaction {
  const metadata = object(record.compactMetadata ?? record.compact_metadata);
  const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const beforeTokens = finite(metadata.preTokens ?? metadata.pre_tokens);
  const afterTokens = finite(metadata.postTokens ?? metadata.post_tokens);
  const durationMs = finite(metadata.durationMs ?? metadata.duration_ms);
  const trigger = metadata.trigger === "manual" || metadata.trigger === "auto" ? metadata.trigger : undefined;
  return { ...(trigger ? { trigger } : {}), ...(beforeTokens !== undefined ? { beforeTokens } : {}),
    ...(afterTokens !== undefined ? { afterTokens } : {}), ...(durationMs !== undefined ? { durationMs } : {}) };
}

/** 为一次压缩写入的记录，通过 parentUuid 从边界链接起来。 */
export interface CompactionChain { boundary: string; ids: string[] }
/** 较新的 Claude 版本会在边界和其摘要之间放入附件，因此仅靠直接父级不够。 */
export function followCompaction(chain: CompactionChain | undefined, record: RecordValue): CompactionChain | undefined {
  if (record.isSidechain === true) return chain;
  const uuid = string(record.uuid);
  if (record.type === "system" && record.subtype === "compact_boundary") return uuid ? { boundary: uuid, ids: [uuid] } : undefined;
  if (record.type === "assistant") return undefined;
  if (!chain || !uuid || !inCompaction(chain, record)) return chain;
  return { ...chain, ids: [...chain.ids, uuid] };
}
export function inCompaction(chain: CompactionChain | undefined, record: RecordValue): chain is CompactionChain {
  return !!chain && (record.type === "attachment" || record.isCompactSummary === true) && chain.ids.includes(string(record.parentUuid));
}

/** 只保留名称和路径；恢复的文件和技能内容留在转录中。 */
export function compactionReferences(record: RecordValue): CompactionReference[] {
  const attachment = object(record.attachment);
  if (attachment.type === "compact_file_reference" || attachment.type === "file") {
    const path = string(attachment.filename);
    if (!path) return [];
    const lines = object(object(attachment.content).file).numLines;
    return [{ kind: "file", name: string(attachment.displayPath) || path, path,
      ...(typeof lines === "number" && Number.isSafeInteger(lines) && lines >= 0 ? { lines } : {}) }];
  }
  if (attachment.type === "invoked_skills" && Array.isArray(attachment.skills)) {
    return attachment.skills.map(skill => string(object(skill).name)).filter(Boolean).map(name => ({ kind: "skill", name }));
  }
  return [];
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
  return classifyUserMessage(splitExcerpts(text).text).filter(part => !part.injected).map(part => part.text).join("\n");
}
export function userPrompt(record: RecordValue): string {
  if (record.type !== "user" || record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true) return "";
  if (interrupted(record)) return "";
  const content = object(record.message).content;
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.filter(value => object(value).type === "text").map(value => string(object(value).text)).join("\n") : "";
  return realPrompt(text).trim();
}

export function turnPrompt(record: RecordValue): string {
  const prompt = userPrompt(record);
  if (prompt) return prompt;
  if (record.type !== "user" || record.isSidechain === true || record.isMeta === true || record.isCompactSummary === true) return "";
  const content = object(record.message).content;
  // A message can consist of file excerpts alone.
  if ((typeof content === "string" ? [content] : Array.isArray(content) ? content.map(block => string(object(block).text)) : [])
    .some(text => splitExcerpts(text).items.length)) return "file excerpt";
  const hasReportMarker = typeof content === "string" ? content.includes("A delegated hub job finished. Job id: ")
    : Array.isArray(content) && content.some(block => object(block).type === "text" && string(object(block).text).includes("A delegated hub job finished. Job id: "));
  if (!hasReportMarker) return "";
  return transcriptEvents(record).some(({ body }) => body.type === "message" && body.role === "user" && body.injected?.kind === "delegated_report")
    ? "delegated report" : "";
}

export function interrupted(record: RecordValue): boolean {
  return record.type === "user" && /^\[Request interrupted by user(?: for tool use)?\]$/.test(textContent(object(record.message).content).trim());
}

export function apiError(record: RecordValue, full = false): string | undefined {
  if (record.type !== "assistant" || record.isApiErrorMessage !== true) return undefined;
  const text = textContent(object(record.message).content).trim() || string(record.error) || "Claude API error";
  return full ? text : clipped(text, 8_000);
}

export function syntheticNoResponse(record: RecordValue): boolean {
  if (record.type !== "assistant" || record.isApiErrorMessage === true) return false;
  const message = object(record.message);
  return message.model === "<synthetic>" && textContent(message.content).trim() === "No response requested.";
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
  if (event.type === "tool_call" && questionTool(event.name)) return { ...event, questions: event.questions ?? approvalQuestions(event.input) ?? approvalQuestions(raw.tool_input) };
  const result = raw.toolUseResult ?? raw.tool_response;
  if (event.type === "tool_call_update" && !event.questionResponse && Object.hasOwn(object(result), "questions")) {
    event = { ...event, questionResponse: questionResponse(result) };
  }
  if (event.type === "other" && event.label === "Context compaction") {
    return { sessionId: event.sessionId, seq: event.seq, ts: event.ts, type: "tool_call_update",
      callId: `compaction:${string(raw.uuid) || `legacy:${event.seq}`}`, status: "completed", compaction: compactionMetadata(raw) };
  }
  if (event.type === "message" && raw.isCompactSummary === true && string(raw.parentUuid)) {
    return { sessionId: event.sessionId, seq: event.seq, ts: event.ts, type: "tool_call_update",
      callId: `compaction:${string(raw.parentUuid)}`, status: "completed", compaction: { summary: clipped(event.text) } };
  }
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

export function startsTurn(record: RecordValue, events: ReturnType<typeof transcriptEvents>): boolean {
  return record.type === "user" && record.isSidechain !== true &&
    (taskNotificationOnly(record, events) || record.isMeta !== true && record.isCompactSummary !== true &&
      events.some(({ body }) => body.type === "message" && body.role === "user" &&
        (body.injected?.kind === "delegated_report" || !body.injected && hasSessionContent(body))));
}

export function transcriptEvents(record: RecordValue, launches?: ReadonlyMap<string, TaskLaunch>, full = false): { key: string; body: EventBody }[] {
  const type = string(record.type);
  const hook = record.subtype === "informational" ? promptHookReply(record) : undefined;
  if (hook) return [{ key: `hook:${hook.id}`, body: { type: "message", role: "system", text: full ? hook.text : clipped(hook.text), itemId: `hook:${hook.id}` } }];
  if (type === "system" && record.subtype === "oversized_record") {
    return [{ key: "oversized", body: { type: "other", label: "Claude transcript record exceeds 8 MiB; content omitted" } }];
  }
  if (apiError(record) || interrupted(record) || syntheticNoResponse(record)) return [];
  if (type === "system" && ["compact_boundary", "microcompact_boundary"].includes(string(record.subtype))) {
    const callId = `compaction:${string(record.uuid) || string(record.timestamp) || "boundary"}`;
    const compaction = compactionMetadata(record);
    return [{ key: "compact", body: { type: "tool_call", callId, name: "context_compaction", compaction } },
      { key: "compact:completed", body: { type: "tool_call_update", callId, status: "completed", compaction } }];
  }
  if (type !== "user" && type !== "assistant") return [];
  if (record.isCompactSummary === true && string(record.parentUuid)) {
    const text = textContent(object(record.message).content).trim();
    const summary = full ? text : clipped(text);
    return summary ? [{ key: "compact:summary", body: { type: "tool_call_update", callId: `compaction:${string(record.parentUuid)}`,
      status: "completed", compaction: { summary } } }] : [];
  }
  const message = object(record.message);
  const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  if (!Array.isArray(content)) return [];
  const events = content.flatMap((value, index): { key: string; body: EventBody }[] => {
    const block = object(value);
    const blockType = string(block.type);
    if (blockType === "text") {
      // Excerpt content must be removed before injected context is looked for in the text.
      const { text: sourceText, items: excerpts } = type === "user" && record.isMeta !== true && record.isCompactSummary !== true
        ? splitExcerpts(string(block.text)) : { text: string(block.text), items: [] };
      const parts: UserMessagePart[] = type === "user" ? classifyUserMessage(sourceText, record) : [{ text: sourceText }];
      if (excerpts.length && !parts.some(part => !part.injected)) parts.push({ text: "" });
      const excerptIndex = excerpts.length ? parts.findIndex(part => !part.injected) : -1;
      return parts.flatMap((part, partIndex): { key: string; body: EventBody }[] => {
        const files = partIndex === excerptIndex ? { files: excerpts.map(messageFile) } : undefined;
        if (!files && !part.text.trim() || type === "user" && parseTaskNotification(part.text)) return [];
        const suffix = partIndex === 0 ? `${index}` : `${index}:part:${partIndex}`;
        return [{ key: `text:${suffix}`, body: { type: "message", role: type, ...part, ...files, itemId: `${string(record.uuid)}:${suffix}` } }];
      });
    }
    if (blockType === "thinking") {
      const text = string(block.thinking);
      return text.trim() ? [{ key: `thinking:${index}`, body: { type: "reasoning", text, itemId: `${string(record.uuid)}:${index}` } }] : [];
    }
    if (blockType === "tool_use" && string(block.id)) {
      const name = string(block.name) || "Tool";
      const input = block.input ?? {};
      return [{ key: `tool:${string(block.id)}`, body: { type: "tool_call", callId: string(block.id), name, title: toolTitle(name, input), input: full ? input : boundedRaw(input), ...(questionTool(name) ? { questions: approvalQuestions(input) } : {}) } }];
    }
    if (blockType === "tool_result" && string(block.tool_use_id)) {
      const launch = launches?.get(string(block.tool_use_id)) ?? taskLaunch(record, block.content);
      const status = block.is_error === true ? "failed" : launch.background ? "running" : "completed";
      const result = object(record.toolUseResult);
      const output = full ? exportToolOutput(block.content) : clipped(textContent(block.content));
      return [{ key: `result:${string(block.tool_use_id)}:${status}`, body: { type: "tool_call_update", callId: string(block.tool_use_id), status, ...(launch.taskId ? { taskId: launch.taskId } : {}), ...(launch.background ? { background: true } : {}), output, ...(Object.hasOwn(result, "questions") ? { questionResponse: questionResponse(result) } : {}) } }];
    }
    return [];
  });
  if (type === "user") {
    // Claude 将合并的排队消息写成一条以最后一条命名的记录，并在其中列出其他消息。
    const merged = Array.isArray(record.mergedSendUuids) ? record.mergedSendUuids.filter((id): id is string => typeof id === "string") : [];
    if (merged.length) for (const { body } of events) if (body.type === "message" && !body.injected) body.mergedInputs = merged;
    const media = attachments(content, full);
    if (media.images || media.files) {
      const first = events.find(event => event.body.type === "message" && !event.body.injected);
      if (first?.body.type === "message") Object.assign(first.body, media, media.files ? { files: [...first.body.files ?? [], ...media.files] } : {});
      else events.unshift({ key: "attachments", body: { type: "message", role: "user", text: "", itemId: `${string(record.uuid)}:attachments`, ...media } });
    }
  }
  return events;
}
