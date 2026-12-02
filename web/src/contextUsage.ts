import type { SessionContext } from "./model.ts";

export type ContextCategory = "cached" | "cacheWrite" | "input" | "output" | "reasoning";
export interface ContextUsageRow { category: ContextCategory; value: number; segment: number }

/** Cached input and reasoning output are subsets in Codex's request totals. */
export function contextUsageRows(context: SessionContext): ContextUsageRow[] {
  const usage = context.usage;
  if (!usage) return [];
  const codex = context.source?.startsWith("codex");
  const cached = usage.cachedInput ?? 0;
  const written = usage.cacheWriteInput ?? 0;
  const reasoning = usage.reasoningOutput ?? 0;
  const input = usage.input === undefined ? undefined : codex ? Math.max(0, usage.input - cached - written) : usage.input;
  const output = usage.output === undefined ? undefined : codex ? Math.max(0, usage.output - reasoning) : usage.output;
  const rows: ContextUsageRow[] = [];
  if (usage.cachedInput !== undefined) rows.push({ category: "cached", value: cached, segment: cached });
  if (usage.cacheWriteInput !== undefined) rows.push({ category: "cacheWrite", value: written, segment: written });
  if (input !== undefined) rows.push({ category: "input", value: input, segment: input });
  if (output !== undefined) rows.push({ category: "output", value: output, segment: codex ? output : 0 });
  if (usage.reasoningOutput !== undefined) rows.push({ category: "reasoning", value: reasoning, segment: codex ? reasoning : 0 });
  return rows;
}
