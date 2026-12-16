import type { Job, SessionMeta } from "./model";
import type { Block, CompactionCommand } from "./timeline";
import { isCompaction } from "./timeline.ts";
import { failureMessage } from "../../src/model/failures.ts";

export function isCompactionJob(job: Job): boolean {
  return job.action === "compact" || !job.action && !job.items?.length && /^\/compact\s*$/i.test(job.prompt.trim());
}

function summaryText(value: string): string {
  return value.replace(/^Another language model started to solve this problem[\s\S]*?Here is the summary produced by the other language model[^\n]*\n/i, "")
    .replace(/\s+/g, " ").trim();
}

interface ClaudeCommandRecord {
  parentUuid?: string;
  at: number;
  keys: string[];
  fields: { tag: string; value: string }[];
}

const commandField = /<(command-name|command-message|command-args|local-command-caveat|caveat|local-command-stdout)\b[^>]*>([\s\S]*?)<\/\1>/gi;
const invocationTags = new Set(["command-name", "command-message", "command-args"]);

function withClaudeCompactionCommands(blocks: Block[], compactions: Extract<Block, { k: "tool" }>[]): Block[] {
  if (!compactions.length) return blocks;
  const records = new Map<string, ClaudeCommandRecord>();
  for (const block of blocks) {
    if (block.k !== "msg" || !block.claudeCommandRecord || block.images?.length || block.files?.length || block.questions?.length) continue;
    const fields = Array.from(block.text.matchAll(commandField), match => ({ tag: match[1].toLowerCase(), value: match[2] }));
    if (!fields.length || block.text.replace(commandField, "").trim()) continue;
    const { uuid, parentUuid } = block.claudeCommandRecord;
    const record = records.get(uuid) ?? { parentUuid, at: Date.parse(block.ts), keys: [], fields: [] };
    record.keys.push(block.key);
    record.fields.push(...fields);
    records.set(uuid, record);
  }
  const matches = new Map<string, CompactionCommand | undefined>();
  for (const [uuid, record] of records) {
    const names = record.fields.filter(field => field.tag === "command-name");
    if (names.length !== 1 || !record.fields.every(field => invocationTags.has(field.tag))) continue;
    const name = names[0].value.trim();
    if (name.toLowerCase() !== "/compact") continue;
    const parent = record.parentUuid ? records.get(record.parentUuid) : undefined;
    const caveat = parent?.fields.every(field => field.tag === "local-command-caveat" || field.tag === "caveat") ? parent : undefined;
    const outputs = [...records.values()].filter(output => output.parentUuid === uuid &&
      output.fields.every(field => field.tag === "local-command-stdout"));
    // The boundary can be written first, after a long-running terminal command.
    // Match either the command start or its linked stdout at the tool's end.
    const candidates = compactions.filter(block => {
      if (block.compaction?.trigger === "auto") return false;
      const start = Date.parse(block.ts), end = Date.parse(block.endTs ?? block.ts);
      return Math.abs(start - record.at) <= 2000 || block.status !== "running" && outputs.some(output =>
        output.at >= record.at && Math.abs(end - output.at) <= 2000);
    });
    if (candidates.length !== 1) continue;
    const args = record.fields.filter(field => field.tag === "command-args").map(field => field.value.trim()).filter(Boolean);
    const description = record.fields.filter(field => field.tag === "command-message")
      .map(field => field.value.trim()).filter(value => value && value !== name && value !== name.slice(1));
    const key = candidates[0].key;
    matches.set(key, matches.has(key) ? undefined : {
      invocation: [name, ...args].join(" "),
      context: [...caveat?.fields.map(field => field.value) ?? [], ...description].join("\n").trim(),
      output: outputs.flatMap(output => output.fields.map(field => field.value)).join("\n").trim(),
      blockKeys: [...caveat?.keys ?? [], ...record.keys, ...outputs.flatMap(output => output.keys)],
    });
  }
  const attached = new Set([...matches.values()].flatMap(command => command?.blockKeys ?? []));
  return blocks.filter(block => !attached.has(block.key)).map(block => {
    const command = matches.get(block.key);
    return command && isCompaction(block) ? { ...block, compactionCommand: command } : block;
  });
}

/** Job feedback bridges the interval before the native transcript or app-server item arrives. */
export function compactionBlocks(blocks: Block[], jobs: Job[], session?: SessionMeta, observedAt?: string): Block[] {
  if (!session) return blocks;
  const result = blocks.slice();
  const consumed = new Set<string>();
  const compactions = blocks.filter(isCompaction);
  const visibleTimes = blocks.filter(block => !isCompaction(block)).map(block => Date.parse(block.ts)).filter(Number.isFinite);
  const visibleFrom = visibleTimes.length ? Math.min(...visibleTimes) : -Infinity;
  const actions = jobs.filter(job => job.sessionId === session.sessionId && isCompactionJob(job) && job.state !== "queued")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const job of actions) {
    if (job.state === "cancelled" && !job.startedAt) continue;
    const start = job.startedAt ?? job.createdAt;
    const from = Date.parse(start) - 2000;
    const until = job.endedAt ? Date.parse(job.endedAt) + 2000 : Infinity;
    const candidates = compactions.filter(block => block.compaction?.trigger !== "auto" && !consumed.has(block.key) && Date.parse(block.endTs ?? block.ts) >= from && Date.parse(block.ts) <= until);
    const native = candidates.find(block => block.compaction?.trigger === "manual") ?? candidates[0];
    const key = `compact-job:${job.clientRequestId ?? job.id}`;
    if (native) {
      consumed.add(native.key);
      const status = native.status === "running" && job.state !== "running"
        ? job.state === "completed" ? "completed" : job.state === "cancelled" ? "killed" : "failed" : native.status;
      result[result.indexOf(native)] = { ...native, key, ts: Date.parse(native.ts) > Date.parse(start) ? start : native.ts,
        status, endTs: native.endTs ?? job.endedAt, output: status === "failed" ? native.output || job.error || "" : native.output,
        compaction: { trigger: "manual", ...native.compaction } };
      continue;
    }
    // The native record can be on an older, unloaded page. Its completed job
    // must not reappear at the bottom of the currently visible conversation.
    if (job.state !== "running" && Date.parse(job.endedAt ?? start) < visibleFrom) continue;
    result.push({ k: "tool", name: "context_compaction", key, seq: blocks.at(-1)?.seq ?? 0, ts: start,
      status: job.state === "running" ? "running" : job.state === "completed" ? "completed" : job.state === "cancelled" ? "killed" : "failed",
      output: job.error ?? "", endTs: job.endedAt, compaction: { trigger: "manual" } });
  }
  if (session.compactError && !result.some(block => isCompaction(block) && block.status === "failed" &&
      failureMessage(block.output) === failureMessage(session.compactError!))) {
    const ts = session.lastError?.at ?? session.updatedAt ?? observedAt ?? new Date().toISOString();
    result.push({ k: "tool", name: "context_compaction", key: `compact-error:${ts}`, seq: blocks.at(-1)?.seq ?? 0,
      ts, endTs: ts, status: "failed", output: session.compactError, compaction: {} });
  }
  if (session.status === "compacting" && !result.some(block => isCompaction(block) && block.status === "running") &&
      !compactions.some(block => Date.parse(block.endTs ?? block.ts) >= Date.parse(observedAt ?? session.updatedAt ?? ""))) {
    result.push({ k: "tool", name: "context_compaction", key: `compact-observed:${session.sessionId}`, seq: blocks.at(-1)?.seq ?? 0,
      ts: observedAt ?? session.updatedAt ?? new Date().toISOString(), status: "running", output: "", compaction: {} });
  }
  const activities = result.filter(isCompaction);
  const summaries = activities.filter(block => !!block.compaction?.summary).map(block => ({
    text: summaryText(block.compaction!.summary!),
    from: Date.parse(block.ts) - 2000,
    until: Date.parse(block.endTs ?? block.ts) + 2000,
  }));
  const ordered = result.filter(block => {
    if (isCompaction(block)) return false;
    if (block.k !== "msg" || block.role !== "assistant" || block.injected || block.images?.length || block.files?.length || block.questions?.length) return true;
    const content = summaryText(block.text);
    if (!content) return true;
    // Codex can emit the summary as an assistant item during compaction too.
    // Match its contents and time so the dropdown owns that copy, including
    // stored history and deltas whose final summary has already arrived.
    return !summaries.some(summary => Date.parse(block.ts) >= summary.from && Date.parse(block.ts) <= summary.until &&
      (content === summary.text || block.streaming && summary.text.startsWith(content) ||
        summary.text.endsWith(" [truncated]") && content.startsWith(summary.text.slice(0, -12))));
  });
  // Native replay and job feedback can arrive after later conversation items.
  // Place every compaction at its timestamp, preserving other blocks' order.
  for (const block of activities.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))) {
    const position = ordered.findIndex(other => Date.parse(other.ts) > Date.parse(block.ts));
    if (position < 0) ordered.push(block);
    else ordered.splice(position, 0, block);
  }
  return session.kind === "claude" ? withClaudeCompactionCommands(ordered, activities) : ordered;
}
