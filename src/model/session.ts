import type { HubEvent, InputItem } from "./index.ts";

type EventBody = HubEvent extends infer Event ? Event extends HubEvent ? Omit<Event, "sessionId" | "seq" | "ts"> : never : never;

/** The text the agent receives, and therefore records, for a message with command or skill items. */
export function prefixedPrompt(text: string, items: InputItem[] = [], claude = false): string {
  const prefixes = items.filter(item => item.type === "command" || claude && item.type === "skill").map(item => `/${"name" in item ? item.name.replace(/^\//, "") : ""}`);
  const files = claude ? items.filter(item => item.type === "file").map(item => `@${"path" in item ? item.path : ""}`) : [];
  return [...prefixes, text, ...files].filter(Boolean).join("\n");
}

export function hasVisibleText(value: string): boolean {
  return value.replace(/[\s\p{Cf}]/gu, "").length > 0;
}

export function hasSessionContent(event: EventBody): boolean {
  return event.type === "tool_call" || event.type === "reasoning" ||
    event.type === "message_delta" && hasVisibleText(event.text) ||
    event.type === "message" && !event.injected && event.role !== "system" && (hasVisibleText(event.text) || !!event.images?.length || !!event.files?.length || !!event.questions?.length);
}

