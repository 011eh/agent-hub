import { readFile } from "node:fs/promises";
import { ControlError } from "../../model/index.ts";
import { object, string, textContent } from "./mapping.ts";

export interface RewindTranscript {
  records: Record<string, unknown>[];
  draft: string;
}

/** Keeps the chosen prompt's ancestors and excludes the prompt and every later branch. */
export async function rewindTranscript(path: string | undefined, userMessageId: string): Promise<RewindTranscript> {
  if (!path) throw new ControlError("unavailable", "Claude transcript is unavailable");
  let records: Record<string, unknown>[];
  try { records = (await readFile(path, "utf8")).split(/\r?\n/).filter(line => line.trim()).map(line => object(JSON.parse(line))); }
  catch { throw new ControlError("unavailable", "Cannot read Claude transcript"); }
  const index = records.findIndex(record => record.uuid === userMessageId);
  const chosen = records[index];
  const content = object(chosen?.message).content;
  const prompt = chosen?.type === "user" && chosen.isMeta !== true && chosen.isSidechain !== true && chosen.isCompactSummary !== true
    && (typeof content === "string" || Array.isArray(content) && content.some(block => ["text", "image"].includes(string(object(block).type))));
  if (!prompt) throw new ControlError("invalid", "User message was not found in the Claude transcript");
  const preceding = records.slice(0, index);
  const byId = new Map(preceding.filter(record => string(record.uuid)).map(record => [string(record.uuid), record]));
  const ancestors = new Set<string>();
  let parent = string(chosen.parentUuid);
  while (parent) {
    if (ancestors.has(parent)) throw new ControlError("invalid", "Claude transcript contains a cyclic message chain");
    const record = byId.get(parent);
    if (!record) throw new ControlError("invalid", "Claude transcript is missing a parent message");
    ancestors.add(parent);
    parent = string(record.parentUuid);
  }
  // File backups belong to the original session. A fork starts its own checkpoint history.
  const retained: Record<string, unknown>[] = preceding.filter(record => record.type !== "file-history-snapshot"
    && (!string(record.uuid) || ancestors.has(string(record.uuid))));
  return { records: retained, draft: textContent(content) };
}

/** `rewoundFrom` is recorded in the transcript so the link survives restarts. */
export function forkTranscript(transcript: RewindTranscript, nativeId: string, cwd: string, rewoundFrom: string): string {
  const records: Record<string, unknown>[] = transcript.records.map(record => ({ ...record,
    ...(record.sessionId !== undefined ? { sessionId: nativeId } : {}),
  }));
  records.push({ type: "system", subtype: "agenthub_rewind", sessionId: nativeId, rewoundFrom, cwd, timestamp: new Date().toISOString() });
  return records.map(record => JSON.stringify(record)).join("\n") + "\n";
}
