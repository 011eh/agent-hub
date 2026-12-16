import type { HubEvent } from "./index.ts";

type EventBody = HubEvent extends infer Event ? Event extends HubEvent ? Omit<Event, "sessionId" | "seq" | "ts"> : never : never;

export function hasVisibleText(value: string): boolean {
  return value.replace(/[\s\p{Cf}]/gu, "").length > 0;
}

export function hasSessionContent(event: EventBody): boolean {
  return event.type === "tool_call" || event.type === "reasoning" ||
    event.type === "message_delta" && hasVisibleText(event.text) ||
    event.type === "message" && !event.injected && event.role !== "system" && (hasVisibleText(event.text) || !!event.images?.length || !!event.files?.length || !!event.questions?.length);
}

