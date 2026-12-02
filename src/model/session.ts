import type { HubEvent } from "./index.ts";

type EventBody = HubEvent extends infer Event ? Event extends HubEvent ? Omit<Event, "sessionId" | "seq" | "ts"> : never : never;

export function hasSessionContent(event: EventBody): boolean {
  return event.type === "tool_call" || event.type === "reasoning" ||
    event.type === "message_delta" && event.text.trim().length > 0 ||
    event.type === "message" && !event.injected && event.role !== "system" && (event.text.trim().length > 0 || !!event.images?.length || !!event.files?.length);
}

