import type { ApprovalQuestion, HubEvent, QuestionResponse, SessionMeta } from "../model/index.ts";
import { lineSuffix } from "../model/excerpts.ts";
import { isCodexToolCallText } from "../model/tool-call-text.ts";

export type ExportContent = "full" | "messages" | "compact";
export const exportContentHeader = "x-agenthub-export-content";

/** Formats an ISO timestamp as local `YYYY-MM-dd HH:mm:ss`; unparseable values are returned unchanged. */
export function formatExportTime(value: string | undefined): string | undefined {
  if (!value) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function fenced(value: string): string {
  let size = 3;
  for (const match of value.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1);
  const fence = "`".repeat(size);
  return `${fence}\n${value}\n${fence}\n\n`;
}

function withoutInlineMedia(value: string): string {
  return value.replace(/data:([\w.+-]+\/[\w.+-]+)(?:;[\w.-]+=[\w.-]+)*;base64,[a-z0-9+/=_-]+/gi,
    (_, mime: string) => mime.toLowerCase().startsWith("image/") ? "[Embedded image]" : "[Embedded attachment]");
}

function attachmentReference(key: string, child: unknown): unknown {
  if (/^encrypted_?content$/i.test(key)) return "[Encrypted content omitted]";
  if (child && typeof child === "object") {
    const block = child as Record<string, unknown>;
    if (block.type === "base64" && typeof block.data === "string") {
      return { type: "attachment reference", media_type: block.media_type };
    }
    if (block.type === "encrypted_content" || block.type === "encryptedContent" || block.type === "redacted_thinking") {
      return "[Encrypted content omitted]";
    }
  }
  return typeof child === "string" ? withoutInlineMedia(child) : child;
}

function exportValue(value: unknown): string {
  if (typeof value !== "string") return JSON.stringify(value, attachmentReference, 2) ?? "";
  if (/^\s*(?:\{|\[)/.test(value) && /base64|encrypted_?content|redacted_thinking/i.test(value)) {
    try {
      const parsed: unknown = JSON.parse(value);
      let changed = false;
      const encoded = JSON.stringify(parsed, (key, field: unknown) => {
        const sanitized = attachmentReference(key, field);
        changed ||= sanitized !== field;
        return sanitized;
      }, 2);
      if (changed) return encoded;
    } catch { /* A tool can return arbitrary text. */ }
  }
  return withoutInlineMedia(value);
}

function questions(questions: ApprovalQuestion[] | undefined): string {
  if (!questions?.length) return "";
  const lines = questions.map(question => {
    const title = question.header ? `${question.header} · ${question.question}` : question.question;
    const options = question.options.map(option => `\n  - ${option.label}${option.description ? ` — ${option.description}` : ""}`).join("");
    return `- ${title}${question.id ? ` (` + question.id + ")" : ""}${question.multiSelect ? " (multiple selections)" : ""}${options}`;
  });
  return "**Questions**\n\n" + withoutInlineMedia(lines.join("\n")) + "\n\n";
}

function answers(response: QuestionResponse | undefined): string {
  if (!response) return "";
  const lines = [
    ...(response.decision ? [`- Decision: ${response.decision}`] : []),
    ...Object.entries(response.answers ?? {}).map(([key, answer]) => `- Answer (${key}): ${exportValue(answer)}`),
    ...Object.entries(response.notes ?? {}).map(([key, note]) => `- Note (${key}): ${exportValue(note)}`),
  ];
  return lines.length ? lines.join("\n") + "\n\n" : "";
}

export function sessionExportHeader(meta: SessionMeta, compact = false): string {
  const title = (meta.title || meta.nativeId).replace(/[\r\n]+/g, " ");
  if (compact) return `# ${title}\n\n`;
  return [
    `# ${title}`, "",
    `- Agent: ${meta.kind}`,
    `- Machine: ${meta.machine}`,
    `- Working directory: ${meta.cwd ?? "Unknown"}`,
    `- Native session ID: ${meta.nativeId}`,
    `- Started: ${formatExportTime(meta.startedAt) ?? "Unknown"}`,
    `- Updated: ${formatExportTime(meta.updatedAt) ?? "Unknown"}`,
    "", "## Timeline", "", "",
  ].join("\n");
}

function textBlock(value: string): string {
  return withoutInlineMedia(value) + "\n\n";
}

export function formatExportEvent(event: HubEvent, compact = false): string {
  const time = formatExportTime(event.ts);
  const heading = (title: string) => `### ${title}${time ? ` · ${time}` : ""}\n\n`;
  switch (event.type) {
    case "message": {
      const refs = [
        ...(event.images ?? []).map(image => `- Image: ${/^data:/i.test(image.src) ? "[Embedded image]" : image.src}`),
        ...(event.files ?? []).map(file => `- File: ${withoutInlineMedia(file.name)}${lineSuffix(file.lines)} (${/^data:/i.test(file.path) ? "[Embedded attachment]" : file.path})`),
      ];
      if (compact) {
        const label = event.role === "user" ? "U" : event.role === "assistant" ? "A" : event.role[0]!.toUpperCase();
        return `### ${label}\n\n${textBlock(event.text)}` + questions(event.questions) + (refs.length ? refs.join("\n") + "\n\n" : "");
      }
      const content = event.injected
        ? heading("Injected context") + `*${event.injected.label}*\n\n`
        : heading(event.role[0]!.toUpperCase() + event.role.slice(1)) + textBlock(event.text);
      return content + questions(event.questions) + (refs.length ? "**Attachments**\n\n" + refs.join("\n") + "\n\n" : "");
    }
    case "message_delta":
      return heading(`Assistant (streamed fragment, ${event.itemId})`) + fenced(withoutInlineMedia(event.text));
    case "subagent_message":
      return heading("Subagent message") + `From ${event.sender} to ${event.recipient}\n\n` + (event.encrypted ? "*Encrypted content omitted*\n\n" : textBlock(event.text));
    case "reasoning":
      return heading("Reasoning summary") + textBlock(event.text);
    case "tool_call":
      return heading(event.compaction ? "Context compaction" : `Tool call · ${event.server ? event.server + "/" : ""}${event.name}`)
        + `Call ID: ${event.callId}\n\n`
        + questions(event.questions)
        + (event.input === undefined ? "" : "**Input**\n\n" + fenced(exportValue(event.input)))
        + (event.compaction ? fenced(exportValue(event.compaction)) : "");
    case "tool_call_update":
      return heading(event.compaction ? "Context compaction update" : `Tool result · ${event.callId}`)
        + (event.compaction ? `Call ID: ${event.callId}\n\n` : "")
        + (event.status ? `Status: ${event.status}\n\n` : "")
        + (event.exitCode === undefined ? "" : `Exit code: ${event.exitCode}\n\n`)
        + answers(event.questionResponse)
        + (event.output === undefined ? "" : "**Output**\n\n" + fenced(exportValue(event.output)))
        + (event.outputDelta === undefined ? "" : "**Output fragment**\n\n" + fenced(exportValue(event.outputDelta)))
        + (event.compaction ? fenced(exportValue(event.compaction)) : "");
    case "plan":
      return heading("Plan") + textBlock(event.entries.map(entry => `- [${entry.status}] ${entry.text}`).join("\n"));
    case "approval_request":
      return heading("Approval request") + textBlock(event.text) + questions(event.questions)
        + (event.options?.length ? `Choices: ${event.options.join(", ")}\n\n` : "");
    case "approval_resolved":
      return heading(`Approval resolved · ${event.requestId}`) + answers(event);
    case "async_question_resolved":
      return heading(`Question cancelled · ${event.requestId}`);
    case "status_changed":
      return heading(event.marker ? `Turn ${event.marker}` : "Status") + `${event.status}\n\n` + (event.error ? fenced(withoutInlineMedia(event.error)) : "");
    case "other":
      return heading(event.label);
  }
}

type StreamedReply = {
  first: Extract<HubEvent, { type: "message_delta" }>;
  fragments: string[];
  markdown?: string;
};

function conversationMessageMarkdown(event: Extract<HubEvent, { type: "message" }>, compact: boolean): string {
  if (event.role === "system" || event.injected) return "";
  if (event.role === "assistant" && !event.questions?.length && !event.images?.length && !event.files?.length &&
      isCodexToolCallText(event.sessionId, event.text)) return "";
  return formatExportEvent(event, compact);
}

function replyMarkdown(entry: string | StreamedReply, compact: boolean): string {
  if (typeof entry === "string") return entry;
  return entry.markdown ?? conversationMessageMarkdown({
    ...entry.first, type: "message", role: "assistant", text: entry.fragments.join(""),
  }, compact);
}

async function* restoreCodexUserAttachments(events: AsyncIterable<HubEvent>): AsyncGenerator<HubEvent> {
  let attachmentPart: Extract<HubEvent, { type: "message" }> | undefined;
  let previousSeq = 0;
  for await (const event of events) {
    if (event.type !== "message" || event.role !== "user") {
      attachmentPart = undefined;
      yield event;
      continue;
    }

    // Codex puts the references on the first part of a split user message, even when that part is context.
    if (attachmentPart && (event.seq !== previousSeq + 1 || event.ts !== attachmentPart.ts ||
        (attachmentPart.itemId ? !event.itemId?.startsWith(`${attachmentPart.itemId}:part:`) : !!event.itemId))) {
      attachmentPart = undefined;
    }
    previousSeq = event.seq;
    if (event.injected && (event.images?.length || event.files?.length)) attachmentPart = event;
    if (!event.injected && attachmentPart) {
      yield {
        ...event,
        images: [...(attachmentPart.images ?? []), ...(event.images ?? [])],
        files: [...(attachmentPart.files ?? []), ...(event.files ?? [])],
      };
      attachmentPart = undefined;
    } else {
      yield event;
    }
  }
}

export async function* conversationMarkdown(events: AsyncIterable<HubEvent>, sourceKind?: string, compact = false): AsyncGenerator<string> {
  const pending = new Map<string, StreamedReply>();
  const completed = new Set<string>();
  // Keep the first fragment's position until its final message arrives or history ends.
  let buffered: (string | StreamedReply)[] = [];
  for await (const event of sourceKind === "codex" ? restoreCodexUserAttachments(events) : events) {
    if (event.type === "message_delta") {
      if (completed.has(event.itemId)) continue;
      let reply = pending.get(event.itemId);
      if (!reply) {
        reply = { first: event, fragments: [] };
        pending.set(event.itemId, reply);
        buffered.push(reply);
      }
      reply.fragments.push(event.text);
      continue;
    }
    if (event.type !== "message" && event.type !== "subagent_message") continue;
    const reply = event.itemId ? pending.get(event.itemId) : undefined;
    if (event.itemId) {
      completed.add(event.itemId);
      pending.delete(event.itemId);
    }
    const markdown = event.type === "message"
      ? conversationMessageMarkdown(reply ? { ...event, ts: reply.first.ts, text: event.text || reply.fragments.join("") } : event, compact)
      : "";
    if (reply) {
      reply.markdown = markdown;
      reply.fragments = [];
    } else if (markdown) {
      buffered.push(markdown);
    }
    if (!pending.size) {
      for (const entry of buffered) yield replyMarkdown(entry, compact);
      buffered = [];
    }
  }
  for (const entry of buffered) yield replyMarkdown(entry, compact);
}

export function exportFilename(meta: SessionMeta, content: ExportContent = "full"): string {
  const name = (meta.title || meta.nativeId).replace(/[^\w .-]+/g, "_").trim().replace(/^[.]+|[.]+$/g, "").slice(0, 80);
  return `${name || "session"}${content === "full" ? "" : `-${content}`}.md`;
}
