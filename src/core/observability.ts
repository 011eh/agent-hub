import type { HubEvent } from "../model/index.ts";

import type { LogLevel, LogComponent, HubLogEntry, McpCallEntry, McpSessionEntry } from "../model/system.ts";
export type { LogLevel, LogComponent, HubLogEntry, McpCallEntry, McpSessionEntry } from "../model/system.ts";

const clip = (value: string, limit: number) => value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 14))}…[truncated]`;
const sensitiveKey = /token|authorization|password|secret|api.?key/i;
function redactText(value: string): string {
  return value.replace(/([?&]token=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/(authorization["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s,"'}]+/gi, "$1[redacted]")
    .replace(/(["']?(?:token|password|secret|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, "$1[redacted]")
    .replace(/(\w+:\/\/)[^\s/@]+:[^\s/@]+@/g, "$1[redacted]@");
}

export function redactUrl(value: string): string {
  const url = new URL(value);
  const keys = [...url.searchParams.keys()].filter(key => sensitiveKey.test(key));
  const pathname = redactText(url.pathname);
  const hash = redactText(url.hash);
  if (!keys.length && !url.username && !url.password && pathname === url.pathname && hash === url.hash) return value;
  for (const key of keys) url.searchParams.set(key, "[redacted]");
  if (url.username || url.password) { url.username = "[redacted]"; url.password = ""; }
  url.pathname = pathname;
  url.hash = hash;
  return url.toString();
}

export function redact(value: string): string {
  return value.split(/(https?:\/\/[^\s"'<>]+)/gi).map((part, index) => {
    if (index % 2 === 1) {
      try { return redactUrl(part); }
      catch { /* Fall back to text redaction for malformed URLs. */ }
    }
    return redactText(part);
  }).join("");
}
export function summarizeArguments(value: unknown): string {
  const encoded = JSON.stringify(value, (key, item) => sensitiveKey.test(key) ? "[redacted]" : typeof item === "string" ? redact(clip(item, 500)) : item);
  return clip(encoded ?? "", 500);
}

export class RingLogger {
  private readonly entries: HubLogEntry[] = [];
  private max: number;
  constructor(max = 1000) { this.max = max; }
  /** Changes how many entries are kept; older entries are dropped at once. */
  resize(max: number) {
    if (!Number.isSafeInteger(max) || max < 1) throw new RangeError("log retention must be a positive integer");
    this.max = max;
    if (this.entries.length > max) this.entries.splice(0, this.entries.length - max);
  }
  write(level: LogLevel, component: LogComponent, message: string): HubLogEntry {
    const entry = { time: new Date().toISOString(), level, component, message: clip(redact(message), 4000) };
    this.entries.push(entry); if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
    return entry;
  }
  info(component: LogComponent, message: string) { return this.write("info", component, message); }
  warn(component: LogComponent, message: string) { return this.write("warn", component, message); }
  error(component: LogComponent, message: string) { return this.write("error", component, message); }
  list() { return this.entries.slice(); }
}

export function extractMcpRequest(body: unknown, userAgent?: string): Pick<McpCallEntry, "method" | "tool" | "args" | "client"> {
  const object = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const params = object.params && typeof object.params === "object" ? object.params as Record<string, unknown> : {};
  const clientInfo = params.clientInfo && typeof params.clientInfo === "object" ? params.clientInfo as Record<string, unknown> : undefined;
  const client = clientInfo && typeof clientInfo.name === "string" ? `${clientInfo.name}${typeof clientInfo.version === "string" ? `/${clientInfo.version}` : ""}` : userAgent;
  const args = params.arguments;
  return { method: typeof object.method === "string" ? redact(clip(object.method, 180)) : "unknown", tool: typeof params.name === "string" ? redact(clip(params.name, 180)) : undefined, args: args === undefined ? undefined : summarizeArguments(args), client: client ? redact(clip(client, 180)) : undefined };
}

export class McpCallLog {
  private readonly entries: McpCallEntry[] = [];
  private next = 1;
  private readonly max: number;
  private readonly logger: RingLogger;
  constructor(max = 500, logger = new RingLogger()) { this.max = max; this.logger = logger; }
  start(request: Pick<McpCallEntry, "method" | "tool" | "args" | "client">, remote?: string) {
    const started = Date.now();
    return (result: { ok: boolean; error?: string; responseBytes?: number }) => {
      const entry: McpCallEntry = { id: this.next++, time: new Date(started).toISOString(), ...request, remote: redact(remote ?? ""), durationMs: Math.max(0, Date.now() - started), ok: result.ok, error: result.error ? redact(clip(result.error, 500)) : undefined, responseBytes: result.responseBytes ?? 0 };
      this.entries.push(entry); if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
      const unsupportedProbe = entry.method === "server/discover" && !entry.ok && /^HTTP 400\b/i.test(entry.error ?? "");
      const summary = `${entry.method}${entry.tool ? ` ${entry.tool}` : ""} · ${unsupportedProbe ? "unsupported" : entry.ok ? "ok" : `error: ${entry.error ?? "failed"}`} · ${entry.durationMs}ms`;
      (entry.ok || unsupportedProbe ? this.logger.info("mcp", summary) : this.logger.error("mcp", summary));
      return entry;
    };
  }
  list() { return this.entries.slice(); }
}

export class McpSessionUsage {
  private readonly calls = new Map<string, { sessionId: string; call: string; seq: number; ts: string }>();
  private readonly sessions = new Map<string, McpSessionEntry>();
  private readonly max: number;
  private readonly dispatches: { sessionId: string; text: string; truncated: boolean; at: number }[] = [];
  private readonly dispatchListeners = new Set<() => void>();
  private readonly callOwners = new Map<string, string>();
  private readonly callListeners = new Set<() => void>();
  constructor(max = 20000) { this.max = max; }

  /** 发起该 id 对应 hub 工具调用的会话。其事件可能晚于 MCP 请求到达，因此稍等片刻。 */
  waitForCaller(callId: string, timeoutMs = 5_000): Promise<string | undefined> {
    const known = this.callOwners.get(callId);
    if (known) return Promise.resolve(known);
    return new Promise(resolve => {
      const finish = () => { clearTimeout(timeout); this.callListeners.delete(onCall); resolve(this.callOwners.get(callId)); };
      const onCall = () => { if (this.callOwners.has(callId)) finish(); };
      const timeout = setTimeout(finish, timeoutMs);
      this.callListeners.add(onCall);
    });
  }

  /** 最近的 hub `dispatch` 工具调用携带该提示词的会话，供不标识调用方的客户端使用。 */
  findDispatchers(prompt: string, now = Date.now(), windowMs = 120_000): string[] {
    const found = new Set<string>();
    for (const call of this.dispatches) {
      if (now - call.at > windowMs) continue;
      if (call.truncated ? prompt.startsWith(call.text) : prompt === call.text) found.add(call.sessionId);
    }
    return [...found];
  }

  /** 等待延迟的来源摄取 dispatch 事件，然后让邻近的匹配稳定下来。 */
  waitForDispatchers(prompt: string, timeoutMs = 5_000, settleMs = 150): Promise<string[]> {
    const existing = this.findDispatchers(prompt);
    if (existing.length > 1) return Promise.resolve(existing);
    return new Promise(resolve => {
      let timeout: ReturnType<typeof setTimeout>;
      let settle: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        clearTimeout(timeout);
        clearTimeout(settle);
        this.dispatchListeners.delete(onDispatch);
        resolve(this.findDispatchers(prompt));
      };
      const onDispatch = () => {
        const matches = this.findDispatchers(prompt);
        if (matches.length > 1) { finish(); return; }
        if (matches.length === 1 && !settle) settle = setTimeout(finish, settleMs);
      };
      timeout = setTimeout(() => { if (!settle) finish(); }, timeoutMs);
      this.dispatchListeners.add(onDispatch);
      if (existing.length === 1) settle = setTimeout(finish, settleMs);
    });
  }

  private recordDispatch(event: HubEvent & { type: "tool_call" }): void {
    if (!/(?:^|__)dispatch$/.test(event.name)) return;
    const at = Date.parse(event.ts);
    if (!Number.isFinite(at)) return;
    const input = event.input as { prompt?: unknown; truncated?: unknown; json?: unknown } | null | undefined;
    let text: string | undefined;
    let truncated = false;
    if (typeof input?.prompt === "string") text = input.prompt;
    else if (input?.truncated === true && typeof input.json === "string") {
      const match = /"prompt":"((?:[^"\\]|\\.)*)/.exec(input.json);
      // A cut escape sequence at the end would not parse; drop it.
      const raw = match?.[1] ?? "";
      for (let end = raw.length; end > 0 && text === undefined; end--) {
        try { text = JSON.parse(`"${raw.slice(0, end)}"`) as string; } catch { /* shorten */ }
      }
      truncated = true;
    }
    if (!text) return;
    this.dispatches.push({ sessionId: event.sessionId, text, truncated, at });
    if (this.dispatches.length > 200) this.dispatches.shift();
    for (const listener of this.dispatchListeners) listener();
  }

  observe(event: HubEvent): string[] {
    if (event.type !== "tool_call") return [];
    if (!/^mcp__(?:agenthub|wheelhouse|agent-hub)__/.test(event.name) && !["agenthub", "wheelhouse", "agent-hub"].includes(event.server ?? "")) return [];
    const key = JSON.stringify([event.sessionId, event.callId]);
    if (this.calls.has(key)) return [];
    this.recordDispatch(event);
    const changed = new Set([event.sessionId]);
    this.calls.set(key, { sessionId: event.sessionId, call: event.callId, seq: event.seq, ts: event.ts });
    // 分叉会话会重放原始会话的调用；第一个拥有者才是真正的调用方。
    if (!this.callOwners.has(event.callId)) this.callOwners.set(event.callId, event.sessionId);
    for (const listener of this.callListeners) listener();
    const entry = this.sessions.get(event.sessionId) ?? { sessionId: event.sessionId, lastCall: event.ts, count: 0 };
    entry.count++;
    if (event.ts >= entry.lastCall) { entry.lastCall = event.ts; entry.call = event.callId; entry.seq = event.seq; }
    this.sessions.set(event.sessionId, entry);
    if (this.calls.size > this.max) {
      const oldestKey = this.calls.keys().next().value!;
      const oldest = this.calls.get(oldestKey)!;
      this.calls.delete(oldestKey);
      if (this.callOwners.get(oldest.call) === oldest.sessionId) this.callOwners.delete(oldest.call);
      const retained = this.sessions.get(oldest.sessionId)!;
      retained.count--;
      if (!retained.count) this.sessions.delete(oldest.sessionId);
      changed.add(oldest.sessionId);
    }
    return [...changed];
  }
  get(sessionId: string) { return this.sessions.get(sessionId); }
  list(): McpSessionEntry[] {
    return [...this.sessions.values()].sort((a, b) => Date.parse(b.lastCall) - Date.parse(a.lastCall)).slice(0, 500);
  }
}

export const hubLogger = new RingLogger();
export const log = {
  info(component: LogComponent, message: string) { hubLogger.info(component, message); console.log(message); },
  warn(component: LogComponent, message: string) { hubLogger.warn(component, message); console.warn(message); },
  error(component: LogComponent, message: string) { hubLogger.error(component, message); console.error(message); },
};
