import type { HubEvent } from "../model/index.ts";

export type StreamCursor = Record<string, number>;

export function decodeStreamCursor(value: string | undefined, session?: string): StreamCursor {
  if (!value) return {};
  if (/^\d+$/.test(value) && session && Number.isSafeInteger(Number(value))) return { [session]: Number(value) };
  try {
    const cursor: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) throw new Error();
    for (const seq of Object.values(cursor)) if (!Number.isSafeInteger(seq) || Number(seq) < 0) throw new Error();
    return cursor as StreamCursor;
  } catch { throw new RangeError("Invalid Last-Event-ID"); }
}

export function encodeStreamCursor(cursor: StreamCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

export async function readSse(body: ReadableStream<Uint8Array>, onEvent: (event: HubEvent) => void, onActivity: () => void = () => {}): Promise<void> {
  return readSseFrames(body, (_type, value) => {
    const event = value as HubEvent;
    if (typeof event.sessionId === "string" && Number.isSafeInteger(event.seq) && typeof event.type === "string") onEvent(event);
  }, onActivity);
}

export async function readSseFrames(body: ReadableStream<Uint8Array>, onEvent: (type: string, data: unknown) => void, onActivity: () => void = () => {}): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      onActivity();
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (data) {
          const type = block.split("\n").find(line => line.startsWith("event:"))?.slice(6).trim() ?? "message";
          onEvent(type, JSON.parse(data));
        }
      }
      if (buffer.length > 8 * 1024 * 1024) throw new Error("Peer SSE frame exceeds 8 MiB");
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
