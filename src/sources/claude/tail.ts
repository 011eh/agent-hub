import { open } from "node:fs/promises";

export interface JsonLine { end: number; start: number; value: Record<string, unknown> }

// Persist only complete-line offsets. An unfinished UTF-8 line is reread on the
// next poll, including after restart, so neither partial text nor bytes are lost.
export async function readBatch(path: string, offset: number, budget = 1024 * 1024): Promise<{ lines: JsonLine[]; offset: number }> {
  const handle = await open(path, "r");
  const lines: JsonLine[] = [];
  let position = offset;
  let complete = offset;
  let parts: Buffer[] = [];
  let length = 0;
  let oversized = false;
  try {
    while (true) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      let start = 0;
      for (let index = 0; index < bytesRead; index++) {
        if (chunk[index] !== 10) continue;
        const end = position + index + 1;
        const piece = chunk.subarray(start, index);
        if (!oversized && length + piece.length <= 8 * 1024 * 1024) {
          try {
            const value: unknown = JSON.parse(Buffer.concat([...parts, piece]).toString("utf8"));
            if (value && typeof value === "object" && !Array.isArray(value)) lines.push({ start: complete, end, value: value as Record<string, unknown> });
          } catch { /* Malformed complete records cannot stall the tail. */ }
        } else {
          lines.push({ start: complete, end, value: { type: "system", subtype: "oversized_record" } });
        }
        complete = end;
        parts = [];
        length = 0;
        oversized = false;
        start = index + 1;
        if (complete - offset >= budget) return { lines, offset: complete };
      }
      const rest = chunk.subarray(start, bytesRead);
      length += rest.length;
      if (length > 8 * 1024 * 1024) { oversized = true; parts = []; }
      else if (!oversized) parts.push(rest);
      position += bytesRead;
    }
    return { lines, offset: complete };
  } finally { await handle.close(); }
}
