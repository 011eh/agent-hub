import type { HubEvent, SessionContext, TokenUsage } from "../model/index.ts";

type EventBody = HubEvent extends infer E ? E extends HubEvent ? Omit<E, "sessionId" | "seq" | "ts"> : never : never;

export interface ContextText {
  characters: number;
  entries: Record<string, number>;
  since?: string;
  nextItem?: number;
}

export function contextText(since?: string): ContextText {
  return { characters: 0, entries: {}, ...(since ? { since } : {}) };
}

/** Replace complete items and accumulate deltas without recounting tool snapshots. */
export function addContextText(state: ContextText, event: EventBody, at: string): void {
  if (state.since && at < state.since) return;
  // Compaction activity describes the context boundary itself, outside the new
  // conversation's text. Counting its presentation would inflate the estimate.
  if ((event.type === "tool_call" || event.type === "tool_call_update") && event.compaction !== undefined) return;
  let key: string;
  let value: string;
  let delta = false;
  if (event.type === "message" && event.role !== "system" && !event.injected) {
    value = event.text;
    key = `message:${event.itemId || `anonymous:${state.nextItem = (state.nextItem ?? 0) + 1}`}`;
  } else if (event.type === "message_delta") {
    value = event.text; key = `message:${event.itemId}`; delta = true;
  } else if (event.type === "tool_call") {
    value = typeof event.input === "string" ? event.input : JSON.stringify(event.input ?? "");
    key = `input:${event.callId}`;
  } else if (event.type === "tool_call_update") {
    value = event.output ?? event.outputDelta ?? "";
    key = `output:${event.callId}`;
    delta = event.output === undefined;
  } else return;
  const previous = state.entries[key] ?? 0;
  const count = delta ? previous + value.length : value.length;
  state.characters += count - previous;
  state.entries[key] = count;
}

export function estimateContext(context: SessionContext, state?: ContextText): SessionContext {
  const { messageTokens: _messages, systemToolTokens: _system, ...exact } = context;
  const messages = Math.ceil((state?.characters ?? 0) / 4);
  return messages > 0 && messages < context.used
    ? { ...exact, messageTokens: messages, systemToolTokens: context.used - messages }
    : exact;
}

export function contextUsage(value: unknown, camel = false): TokenUsage {
  const usage = record(value);
  const fields = {
    input: camel ? usage.inputTokens : usage.input_tokens,
    cachedInput: camel ? usage.cachedInputTokens : usage.cached_input_tokens ?? usage.cache_read_input_tokens,
    cacheWriteInput: camel ? usage.cacheWriteInputTokens : usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens,
    output: camel ? usage.outputTokens : usage.output_tokens,
    reasoningOutput: camel ? usage.reasoningOutputTokens : usage.reasoning_output_tokens,
    total: camel ? usage.totalTokens : usage.total_tokens,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => tokens(value))) as TokenUsage;
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function tokens(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function claudeUsage(value: unknown): number | undefined {
  const usage = record(value);
  if (!tokens(usage.input_tokens)) return undefined;
  const creation = usage.cache_creation_input_tokens === undefined ? 0 : usage.cache_creation_input_tokens;
  const read = usage.cache_read_input_tokens === undefined ? 0 : usage.cache_read_input_tokens;
  if (!tokens(creation) || !tokens(read)) return undefined;
  const used = usage.input_tokens + creation + read;
  return tokens(used) ? used : undefined;
}

export function sameClaudeInput(left?: TokenUsage, right?: TokenUsage): boolean {
  return !!left && !!right && (["input", "cachedInput", "cacheWriteInput"] as const).every(key => left[key] === right[key]);
}

export function claudeCache(value: unknown, updatedAt: string, previous?: SessionContext["cache"], requestId?: string): SessionContext["cache"] {
  const usage = record(value);
  const created = usage.cache_creation_input_tokens;
  const read = usage.cache_read_input_tokens;
  if (!(tokens(created) && created > 0 || tokens(read) && read > 0) || !Number.isFinite(Date.parse(updatedAt))) return undefined;
  const creation = record(usage.cache_creation);
  const hour = creation.ephemeral_1h_input_tokens;
  const short = creation.ephemeral_5m_input_tokens;
  const ttlMs = tokens(hour) && hour > 0 && short === 0 ? 3_600_000
    : tokens(created) && created > 0 ? 300_000 : previous?.ttlMs ?? 300_000;
  const at = requestId && previous?.requestId === requestId && previous.updatedAt < updatedAt ? previous.updatedAt : updatedAt;
  return { updatedAt: at, ttlMs, ...(requestId ? { requestId } : {}) };
}

export function codexContext(value: unknown, updatedAt: string, observer = false): SessionContext | undefined {
  const info = record(value);
  const last = record(observer ? info.last : info.last_token_usage);
  const input = observer ? last.inputTokens : last.input_tokens;
  const output = observer ? last.outputTokens : last.output_tokens;
  const total = observer ? last.totalTokens : last.total_tokens;
  if (!tokens(input)) return undefined;
  const used = tokens(total) ? total : input + (tokens(output) ? output : 0);
  if (!tokens(used)) return undefined;
  const window = observer ? info.modelContextWindow : info.model_context_window;
  return { used, usage: contextUsage(last, observer), ...(tokens(window) && window > 0 ? { window } : {}), updatedAt, source: observer ? "codex_app_server" : "codex_rollout" };
}

export function contextWindow(model: string | undefined, windows: Record<string, number>): number | undefined {
  if (!model) return undefined;
  return Object.entries(windows).filter(([key]) => model.startsWith(key)).sort((a, b) => b[0].length - a[0].length)[0]?.[1];
}
