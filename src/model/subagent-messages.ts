import type { HubEvent } from "./index.ts";

type SubagentMessage = Omit<Extract<HubEvent, { type: "subagent_message" }>, "sessionId" | "seq" | "ts">;

/** Parse the complete Codex collaboration envelope before any display truncation. */
export function subagentMessage(text: string, author?: string, recipient?: string): SubagentMessage | undefined {
  const match = /^Message Type:[ \t]*([A-Z_]+)[ \t]*\r?\nTask name:[ \t]*(\S+)[ \t]*\r?\nSender:[ \t]*(\S+)[ \t]*\r?\nPayload:[ \t]*\r?\n([\s\S]*)$/.exec(text);
  if (match) return { type: "subagent_message", messageType: match[1], sender: match[3]!, recipient: match[2]!, text: match[4]! };
  if (author && recipient) return { type: "subagent_message", sender: author, recipient, text };
  return undefined;
}

/** Older persisted Codex messages have only the envelope, without routing metadata. */
export function storedSubagentMessage(event: HubEvent): HubEvent {
  if (event.type !== "message" || event.role !== "assistant") return event;
  const message = subagentMessage(event.text);
  if (!message) return event;
  const { role, ...base } = event;
  return { ...base, ...message };
}
