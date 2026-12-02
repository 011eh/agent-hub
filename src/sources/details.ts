import { readFile } from "node:fs/promises";
import { parse } from "smol-toml";
import type { AccountLimits, RateLimitWindow, SessionDetails, TokenUsage } from "../model/index.ts";
import { record } from "./context.ts";

export function detailString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && !/[\r\n\0]/.test(value) ? value.slice(0, 256) : undefined;
}

export function number(value: unknown, max = Number.MAX_SAFE_INTEGER, integer = true): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const bounded = Math.max(0, Math.min(max, value));
  return integer ? Math.floor(bounded) : bounded;
}

/** The only endpoint representation allowed into metadata or persistence. */
export function providerHost(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 8192) return undefined;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.hostname ? url.host : undefined;
  } catch { return undefined; }
}

export interface ProviderConfig { id?: string; hosts: Record<string, string> }
export async function codexProviders(path: string): Promise<ProviderConfig> {
  try {
    const config = record(parse(await readFile(path, "utf8")));
    const hosts: Record<string, string> = {};
    for (const [id, provider] of Object.entries(record(config.model_providers))) {
      const host = providerHost(record(provider).base_url);
      if (host) hosts[id] = host;
    }
    return { id: detailString(config.model_provider), hosts };
  } catch { return { hosts: {} }; }
}

export async function claudeProvider(path: string): Promise<NonNullable<SessionDetails["provider"]>> {
  try {
    const settings = record(JSON.parse(await readFile(path, "utf8")));
    return { id: "anthropic", host: providerHost(record(settings.env).ANTHROPIC_BASE_URL) };
  } catch { return { id: "anthropic" }; }
}

function defined<T extends object>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, field]) => field !== undefined);
  return entries.length ? Object.fromEntries(entries) as T : undefined;
}

export function tokenUsage(value: unknown, camel = false): TokenUsage | undefined {
  const usage = record(value);
  return defined({
    input: number(camel ? usage.inputTokens : usage.input_tokens),
    cachedInput: number(camel ? usage.cachedInputTokens : usage.cached_input_tokens ?? usage.cache_read_input_tokens),
    cacheWriteInput: number(camel ? usage.cacheWriteInputTokens : usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens),
    output: number(camel ? usage.outputTokens : usage.output_tokens),
    reasoningOutput: number(camel ? usage.reasoningOutputTokens : usage.reasoning_output_tokens),
    total: number(camel ? usage.totalTokens : usage.total_tokens),
  });
}

export function claudeDetails(value: unknown, at: string): SessionDetails | undefined {
  const payload = record(value);
  const model = record(payload.model);
  const cost = record(payload.cost);
  const context = record(payload.context_window);
  const input = number(context.total_input_tokens);
  const output = number(context.total_output_tokens);
  const details = defined({
    model: defined({ id: detailString(model.id), displayName: detailString(model.display_name) }),
    clientVersion: detailString(payload.version), outputStyle: detailString(record(payload.output_style).name),
    costUsd: number(cost.total_cost_usd, 1e12, false),
    durationMs: number(cost.total_duration_ms), apiDurationMs: number(cost.total_api_duration_ms),
    linesAdded: number(cost.total_lines_added), linesRemoved: number(cost.total_lines_removed),
    tokens: defined({ input, output, total: input !== undefined && output !== undefined ? number(input + output) : undefined }),
    lastRequestTokens: tokenUsage(context.current_usage),
    contextWindow: typeof context.context_window_size === "number" && context.context_window_size > 0 ? number(context.context_window_size) : undefined,
    exceeds200kTokens: typeof payload.exceeds_200k_tokens === "boolean" ? payload.exceeds_200k_tokens : undefined,
  });
  return details ? { ...details, updatedAt: at } : undefined;
}

export function codexDetails(type: string, value: unknown, at: string, observer = false): SessionDetails | undefined {
  const payload = record(value);
  if (type === "session_meta" || type === "turn_context") {
    const provider = record(payload.model_provider ?? payload.modelProvider);
    const id = detailString(payload.model_provider ?? payload.modelProvider) ?? detailString(provider.id);
    const sandbox = payload.sandbox_policy ?? payload.sandboxPolicy ?? payload.sandbox;
    const fields = defined({
      model: typeof payload.model === "string" ? { id: detailString(payload.model) } : undefined,
      provider: defined({ id, host: providerHost(payload.base_url ?? payload.baseUrl ?? provider.base_url ?? provider.baseUrl) }),
      clientVersion: detailString(payload.cli_version ?? payload.cliVersion),
      originator: detailString(payload.originator),
      source: detailString(payload.source) ?? detailString(record(payload.source).type) ?? (record(payload.source).subagent ? "subagent" : undefined),
      effort: detailString(payload.effort ?? payload.reasoning_effort ?? payload.reasoningEffort),
      approvalPolicy: detailString(payload.approval_policy ?? payload.approvalPolicy),
      sandbox: detailString(sandbox) ?? detailString(record(sandbox).type),
    });
    return fields ? { ...fields, updatedAt: at } : undefined;
  }
  if (type !== "token_count") return undefined;
  const info = record(observer ? payload : payload.info);
  const fields = defined({
    tokens: tokenUsage(observer ? info.total : info.total_token_usage, observer),
    lastRequestTokens: tokenUsage(observer ? info.last : info.last_token_usage, observer),
    contextWindow: number(observer ? info.modelContextWindow : info.model_context_window) || undefined,
  });
  return fields ? { ...fields, updatedAt: at } : undefined;
}

export function mergeDetails(previous: SessionDetails | undefined, next: SessionDetails): SessionDetails {
  return { ...previous, ...next, model: next.model ? { ...previous?.model, ...next.model } : previous?.model,
    provider: next.provider ? next.provider.id && next.provider.id !== previous?.provider?.id ? next.provider : { ...previous?.provider, ...next.provider } : previous?.provider };
}

function limitWindow(value: unknown, at: string, minutes?: number): RateLimitWindow | undefined {
  const limit = record(value);
  const usedPercent = number(limit.used_percentage ?? limit.used_percent ?? limit.usedPercent, 100, false);
  const rawWindow = limit.window_minutes ?? limit.windowMinutes ?? minutes;
  const windowMinutes = number(rawWindow, 525600);
  if (usedPercent === undefined || !windowMinutes) return undefined;
  const reset = number(limit.resets_at ?? limit.resetsAt, 253402300799, false);
  const remaining = number(limit.resets_in_seconds ?? limit.resetsInSeconds, 31536000, false);
  const resetMs = reset !== undefined ? reset * 1000 : remaining !== undefined ? Date.parse(at) + remaining * 1000 : undefined;
  return { usedPercent, windowMinutes, ...(resetMs !== undefined && Number.isFinite(resetMs) ? { resetsAt: new Date(resetMs).toISOString() } : {}) };
}

export function accountLimits(value: unknown, machine: string, kind: string, updatedAt: string): AccountLimits {
  const limits = record(value);
  return { machine, kind, updatedAt,
    primary: limitWindow(kind === "claude" ? limits.five_hour : limits.primary, updatedAt, kind === "claude" ? 300 : undefined),
    secondary: limitWindow(kind === "claude" ? limits.seven_day : limits.secondary, updatedAt, kind === "claude" ? 10080 : undefined) };
}
