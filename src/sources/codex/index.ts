import { mkdir, stat, access } from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { agenthubHome } from "../../home.ts";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { backup, DatabaseSync } from "node:sqlite";
import type { AgentSource, HubEvent, Page, AccountLimits, SessionMeta, SessionStatus, SourceCapabilities, SourceSettings } from "../../model/index.ts";
import type { SourceContext } from "../index.ts";
import { CursorIndex, type EventRow } from "./cursors.ts";
import { ByteTail, readRange, rolloutPaths, summarize, updateSummary, type Summary } from "./rollout.ts";
import { digest, mapRecord, object, storedEvent, string, text, title, type JsonObject, type MappedEvent, type EventBody } from "./mapping.ts";
import { CodexObserver, type ObserverSink } from "./observer.ts";
import { log } from "../../core/observability.ts";
import { hasSessionContent } from "../../model/session.ts";
import { markdownCommands } from "../claude/commands.ts";
import { codexProviders, codexDetails, accountLimits, mergeDetails, type ProviderConfig } from "../details.ts";
import { estimateContext } from "../context.ts";
import { CodexControl } from "./control.ts";
import { codexTerminals, lockStates } from "../terminal.ts";
import { updateTask } from "../../model/tasks.ts";
import { CodexAppServerManager } from "./appServer.ts";

export interface CodexSourceOptions {
  homeDir?: string;
  lockStates?: typeof lockStates;
  terminalPlatform?: NodeJS.Platform;
  sessionsDir?: string;
  configPath?: string;
  discoveryWindowDays?: number;
  pollMs?: number;
  runningWindowMs?: number;
  appServerUrls?: string[];
  appServer?: {
    autoStart?: boolean;
    command?: string;
    args?: string[];
  };
  reconnectMs?: number;
  /** How long a dispatch waits for the app-server connection before reporting unavailable. */
  controlConnectGraceMs?: number;
  /** How long a dispatched turn survives an app-server disconnect while the hub reconnects (0 fails it at once). */
  controlRecoverMs?: number;
  statePath?: string;
  /** Minutes without activity before an open turn is reported as possibly stalled. */
  stalledMinutes?: number;
  debug?: (message: string) => void;
}
interface Rollout {
  path: string;
  summary: Summary;
  tail: ByteTail;
  initialEnd: number;
}

function positive(value: number | undefined, fallback: number, key: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`codex.${key} must be positive`);
  return value;
}

export class CodexSource implements AgentSource {
  readonly kind = "codex";
  readonly durableHistory = true;
  readonly capabilities: SourceCapabilities;
  readonly control?: CodexControl;
  private readonly machine: string;
  private readonly homeDir: string;
  private readonly lockProbe: typeof lockStates;
  private readonly terminalPlatform: NodeJS.Platform;
  private terminalPollAt = 0;
  private readonly sessionsDir: string;
  private readonly statePath: string;
  private readonly configPath: string;
  private providers: ProviderConfig = { hosts: {} };
  private limits?: AccountLimits;
  accountLimits() { return this.limits && structuredClone(this.limits); }
  private updateLimits(value: AccountLimits): void {
    if (!this.limits || value.updatedAt >= this.limits.updatedAt) this.limits = { ...value, machine: this.machine };
  }
  private readonly windowMs: number;
  private readonly runningWindowMs: number;
  private stalledMs: number;
  private readonly pollMs: number;
  private readonly debug: (message: string) => void;
  private readonly observers: CodexObserver[];
  private readonly metas = new Map<string, SessionMeta>();
  private readonly files = new Map<string, Rollout>();
  private readonly sessionFiles = new Map<string, Set<Rollout>>();
  private readonly statuses = new Map<string, Map<string, SessionStatus>>();
  private readonly liveTurns = new Map<string, { body: Extract<EventBody, { type: "status_changed" }>; at: string }>();
  // When an app-server last reported the thread as active; newer than a rollout terminal marker means a new turn.
  private readonly activeAt = new Map<string, string>();
  private readonly attachments = new Map<string, Set<string>>();
  private readonly streamOwners = new Map<string, string>();
  private readonly epoch = randomUUID();
  private observerOrdinal = 0;
  private index?: CursorIndex;
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setInterval>;
  private debounce?: ReturnType<typeof setTimeout>;
  private pending: Promise<unknown> = Promise.resolve();
  private emit?: (event: HubEvent) => void;
  private upsert?: (meta: SessionMeta) => void;
  private active = false;
  private refreshQueued = false;
  private observed?: (event: HubEvent) => void;
  observeEvents(listener: (event: HubEvent) => void): void { this.observed = listener; }
  diagnostics() { return this.observers.map(observer => observer.health()); }
  configure(settings: SourceSettings): void {
    const stalledMs = positive(settings.codexStalledMinutes, 10, "stalledMinutes") * 60_000;
    if (stalledMs === this.stalledMs) return;
    this.stalledMs = stalledMs;
    if (this.active) void this.serial(async () => { for (const id of this.metas.keys()) this.refreshMeta(id); });
  }

  constructor(machine: string, options: CodexSourceOptions = {}) {
    this.machine = machine;
    this.homeDir = resolve(options.homeDir ?? join(homedir(), ".codex"));
    this.lockProbe = options.lockStates ?? lockStates;
    this.terminalPlatform = options.terminalPlatform ?? process.platform;
    this.configPath = resolve(options.configPath ?? join(this.homeDir, "config.toml"));
    this.sessionsDir = resolve(options.sessionsDir ?? join(this.homeDir, "sessions"));
    this.statePath = options.statePath === ":memory:" ? ":memory:" : resolve(options.statePath ?? join("data", "codex.sqlite"));
    const stateRelative = relative(this.sessionsDir, this.statePath);
    if (this.statePath !== ":memory:" && !isAbsolute(stateRelative) && stateRelative !== ".." && !stateRelative.startsWith("..\\") && !stateRelative.startsWith("../")) throw new Error("codex.statePath must be outside sessionsDir");
    this.windowMs = positive(options.discoveryWindowDays, 7, "discoveryWindowDays") * 86_400_000;
    this.pollMs = positive(options.pollMs, 2_000, "pollMs");
    this.runningWindowMs = positive(options.runningWindowMs, 30_000, "runningWindowMs");
    this.stalledMs = positive(options.stalledMinutes, 10, "stalledMinutes") * 60_000;
    this.debug = options.debug ?? (message => log.info("codex", message));
    const urls = options.appServerUrls ?? ["ws://127.0.0.1:4500"];
    if (!Array.isArray(urls) || urls.some(url => typeof url !== "string" || !["ws:", "wss:"].includes(new URL(url).protocol))) throw new Error("codex.appServerUrls must contain WebSocket URLs");
    this.capabilities = { liveDelta: urls.length > 0, status: true, control: urls.length > 0 };
    const sink: ObserverSink = {
      prompt: (url, id, at) => { void this.serial(async () => {
        if (!this.active) return;
        const meta = this.ensureMeta(id);
        this.liveTurns.set(id, { body: { type: "status_changed", status: "running" }, at });
        this.statuses.get(id)?.set(url, "running");
        if (!meta.lastPromptAt || at > meta.lastPromptAt) {
          meta.lastPromptAt = at;
          this.refreshMeta(id, true);
        }
      }); },
      turn: (url, id, body, at) => { void this.serial(async () => {
        if (!this.active) return;
        await this.ingestSession(id);
        this.liveTurns.set(id, { body, at });
        this.statuses.get(id)?.set(url, body.status);
        this.refreshMeta(id, true);
        this.publish(id, { body, aliases: [] });
      }); },
      thread: (url, id, metadata, status) => { void this.serial(async () => {
        if (!this.active) return;
        const previous = this.statuses.get(id)?.get(url);
        const live = status === "running" || status === "waiting_approval" || previous !== undefined;
        if (previous !== undefined && live) await this.ingestSession(id);
        const meta = this.ensureMeta(id);
        if (status === "error" && previous !== "error") {
          const error = text(object(metadata.status).error ?? metadata.error) || meta.lastError?.message || "Codex thread failed";
          this.liveTurns.set(id, { body: { type: "status_changed", status: "error", marker: "error", error }, at: new Date().toISOString() });
        }
        const details = codexDetails("session_meta", metadata, new Date().toISOString());
        this.linkChild(id, metadata.source);
        if (details) meta.details = mergeDetails(meta.details, details);
        meta.cwd ||= string(metadata.cwd) || undefined;
        meta.startedAt ||= typeof metadata.createdAt === "number" ? new Date(metadata.createdAt * 1000).toISOString() : undefined;
        if (typeof metadata.updatedAt === "number" && metadata.updatedAt * 1000 > Date.parse(meta.updatedAt ?? "1970-01-01")) meta.updatedAt = new Date(metadata.updatedAt * 1000).toISOString();
        const values = this.statuses.get(id) ?? new Map<string, SessionStatus>();
        values.set(url, status); this.statuses.set(id, values);
        if (status === "running" || status === "waiting_approval") this.activeAt.set(id, new Date().toISOString());
        this.refreshMeta(id, true);
        // Discovery and status broadcasts also inform clients when there are no items.
        if (previous !== undefined && previous !== status && status !== "idle" && status !== "unknown") this.publish(id, { body: { type: "status_changed", status: meta.status, ...(meta.status === "error" ? { marker: "error", error: meta.lastError?.message } : {}) }, aliases: [] });
      }); },
      attached: (url, id, value) => { void this.serial(async () => {
        if (!this.active) return;
        const urls = this.attachments.get(id) ?? new Set<string>();
        if (value) urls.add(url); else urls.delete(url);
        if (value && !this.streamOwners.has(id)) this.streamOwners.set(id, url);
        if (!value && this.streamOwners.get(id) === url) {
          this.streamOwners.delete(id);
          const next = urls.values().next().value;
          if (next) this.streamOwners.set(id, next);
        }
        this.attachments.set(id, urls); this.refreshMeta(id);
      }); },
      disconnected: url => { void this.serial(async () => {
        if (!this.active) return;
        for (const [id, statuses] of this.statuses) {
          if (!statuses.delete(url)) continue;
          this.attachments.get(id)?.delete(url);
          if (this.streamOwners.get(id) === url) {
            this.streamOwners.delete(id);
            const next = this.attachments.get(id)?.values().next().value;
            if (next) this.streamOwners.set(id, next);
          }
          this.refreshMeta(id);
        }
      }); },
      details: (_url, id, details) => { void this.serial(async () => {
        if (!this.active) return;
        const meta = this.ensureMeta(id);
        meta.details = mergeDetails(meta.details, details);
        this.refreshMeta(id, true);
      }); },
      limits: (_url, limits) => { void this.serial(async () => { if (this.active) this.updateLimits(limits); }); },
      context: (_url, id, context) => { void this.serial(async () => {
        if (!this.active) return;
        const meta = this.ensureMeta(id);
        if (!meta.context || context.updatedAt >= meta.context.updatedAt) meta.context = context;
        if (!meta.updatedAt || context.updatedAt > meta.updatedAt) meta.updatedAt = context.updatedAt;
        this.refreshMeta(id, true);
      }); },
      event: (url, id, event) => { void this.serial(async () => {
        if (!this.active) return;
        if (event.body.type !== "status_changed" && event.body.type !== "approval_request" && event.body.type !== "approval_resolved") {
          if (!this.streamOwners.has(id)) this.streamOwners.set(id, url);
          if (this.streamOwners.get(id) !== url) return;
        }
        await this.ingestSession(id); this.publish(id, event);
      }); },
      approval: (_url, id) => { void this.serial(async () => { if (!this.active) return; this.refreshMeta(id, true); }); },
      approvalResolved: (_url, id) => { void this.serial(async () => { if (!this.active) return; this.refreshMeta(id, true); }); },
    };
    const appServerOptions = options.appServer;
    if (appServerOptions !== undefined && (typeof appServerOptions !== "object" || appServerOptions === null || Array.isArray(appServerOptions))) throw new Error("codex.appServer must be an object");
    if (appServerOptions?.autoStart !== undefined && typeof appServerOptions.autoStart !== "boolean") throw new Error("codex.appServer.autoStart must be a boolean");
    if (appServerOptions?.command !== undefined && (typeof appServerOptions.command !== "string" || !appServerOptions.command.trim())) throw new Error("codex.appServer.command must be a non-empty string");
    if (appServerOptions?.args !== undefined && (!Array.isArray(appServerOptions.args) || appServerOptions.args.some(arg => typeof arg !== "string"))) throw new Error("codex.appServer.args must be an array of strings");
    const firstUrl = urls[0];
    const loopback = firstUrl ? (() => {
      try { const parsed = new URL(firstUrl); return parsed.protocol === "ws:" && parsed.port !== "" && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname); } catch { return false; }
    })() : false;
    const appServer = firstUrl ? new CodexAppServerManager({
      url: firstUrl,
      autoStart: appServerOptions?.autoStart ?? loopback,
      command: appServerOptions?.command ?? "codex",
      args: appServerOptions?.args ?? ["app-server", "--listen", firstUrl],
      dataDir: dirname(this.statePath === ":memory:" ? resolve("data", "codex.sqlite") : this.statePath),
      debug: this.debug,
    }) : undefined;
    this.observers = [...new Set(urls)].map((url, index) => new CodexObserver(url, sink, this.debug, positive(options.reconnectMs, 500, "reconnectMs"), index === 0 ? appServer : undefined));
    this.control = new CodexControl(this.observers[0], id => { void this.serial(async () => { if (this.active) this.refreshMeta(id, true); }); }, options.controlConnectGraceMs ?? 20_000, options.controlRecoverMs ?? 60_000, id => this.metas.has(id), id => this.refreshTerminal(id), id => this.metas.get(id));
    const commands = this.control.commands.bind(this.control);
    this.control.commands = async cwd => {
      const prompts = await markdownCommands(join(this.homeDir, "prompts"), "user", false, "prompts:");
      try { return [...prompts, ...await commands(cwd)]; }
      catch { return prompts; }
    };
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work);
    this.pending = result.catch(error => this.debug(`Codex source: ${error instanceof Error ? error.message : String(error)}`));
    return result;
  }

  async start(emit: (event: HubEvent) => void, upsert?: (meta: SessionMeta) => void): Promise<void> {
    if (this.active) return;
    if (this.statePath !== ":memory:") await mkdir(dirname(this.statePath), { recursive: true });
    await this.migrateLegacyIndex();
    this.index = new CursorIndex(this.statePath);
    this.providers = await codexProviders(this.configPath);
    this.limits = undefined;
    this.active = true; this.emit = emit; this.upsert = upsert;
    try { await this.serial(() => this.discover(true)); }
    catch (error) { await this.stop(); throw error; }
    try {
      this.watcher = watch(this.sessionsDir, { recursive: true }, () => {
        if (this.debounce) return;
        this.debounce = setTimeout(() => { this.debounce = undefined; this.queueRefresh(); }, 25);
        this.debounce.unref();
      });
      this.watcher.on("error", () => { this.watcher?.close(); this.watcher = undefined; });
    } catch { /* polling also discovers a directory created after startup */ }
    this.timer = setInterval(() => this.queueRefresh(), this.pollMs);
    this.timer.unref();
    for (const observer of this.observers) observer.start();
  }

  private async migrateLegacyIndex(): Promise<void> {
    if (this.statePath === ":memory:") return;
    if (await access(this.statePath).then(() => true, () => false)) return;
    const legacy = join(agenthubHome(), `codex-${digest(this.machine + this.sessionsDir).slice(0, 20)}.sqlite`);
    if (!await access(legacy).then(() => true, () => false)) return;
    const db = new DatabaseSync(legacy, { readOnly: true });
    try { await backup(db, this.statePath); } finally { db.close(); }
  }

  async stop(): Promise<void> {
    this.active = false;
    this.watcher?.close(); this.watcher = undefined;
    clearInterval(this.timer); clearTimeout(this.debounce); this.timer = undefined; this.debounce = undefined;
    for (const observer of this.observers) observer.stop();
    await this.pending;
    this.index?.close(); this.index = undefined; this.emit = undefined; this.upsert = undefined;
    this.files.clear(); this.sessionFiles.clear(); this.metas.clear(); this.statuses.clear(); this.liveTurns.clear(); this.activeAt.clear(); this.attachments.clear(); this.streamOwners.clear();
  }

  private queueRefresh(): void {
    if (!this.active || this.refreshQueued) return;
    this.refreshQueued = true;
    void this.serial(async () => { try { if (this.active) await this.discover(false); } finally { this.refreshQueued = false; } });
  }

  async listSessions(): Promise<SessionMeta[]> {
    return this.serial(async () => {
      for (const id of this.metas.keys()) this.refreshMeta(id);
      if (Date.now() - this.terminalPollAt >= 5000) {
        this.terminalPollAt = Date.now();
        await this.pollTerminals([...this.metas.values()].filter(meta => Date.parse(meta.updatedAt ?? "") >= Date.now() - 7 * 86400_000).map(meta => meta.nativeId));
      }
      return [...this.metas.values()].map(meta => structuredClone(meta));
    });
  }

  refreshTerminal(nativeId: string) {
    return this.serial(async () => {
      await this.pollTerminals([nativeId]);
      return this.metas.get(nativeId)?.terminal;
    });
  }
  private async pollTerminals(ids: string[]): Promise<void> {
    const external = ids.filter(id => !this.control?.owns(id));
    let loaded: Set<string> | undefined = new Set();
    let states: Awaited<ReturnType<typeof lockStates>> = {};
    if (external.length && this.terminalPlatform === "win32") {
      try { states = await this.lockProbe(external.map(id => join(this.homeDir, "thread-writer-locks", `${id}.lock`))); } catch { /* An unavailable lock probe reports unknown. */ }
      if (Object.values(states).includes("held") && this.control?.controllable(external[0]!)) {
        try { loaded = await this.control.loadedThreads(); } catch { loaded = undefined; }
      }
    }
    const terminals = await codexTerminals(this.homeDir, external, loaded, async () => states, this.terminalPlatform);
    for (const id of ids) {
      const meta = this.metas.get(id);
      if (!meta) continue;
      meta.terminal = terminals.get(id);
      this.upsert?.(meta);
    }
  }

  async readEvents(nativeId: string, since = 0, limit = 100): Promise<Page<HubEvent>> {
    if (!Number.isSafeInteger(since) || since < 0) throw new RangeError("since must be a nonnegative integer");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    limit = Math.min(limit, 500);
    return this.serial(async () => {
      if (!this.index || !this.active) return { items: [], nextCursor: since, hasMore: false };
      await this.ingestSession(nativeId);
      const rows = this.index.rows(nativeId, since, limit + 1);
      const items: HubEvent[] = [];
      for (const row of rows.slice(0, limit)) items.push(await this.hydrateRow(row));
      return { items, nextCursor: items.at(-1)?.seq ?? since, hasMore: rows.length > limit };
    });
  }

  private async hydrateRow(row: EventRow): Promise<HubEvent> {
        const cached = storedEvent(JSON.parse(row.body) as HubEvent);
        if (row.path && row.start !== null && row.end !== null && row.slot !== null) {
          try {
            const bytes = await readRange(row.path, row.start, row.end);
            const mapped = mapRecord(JSON.parse(bytes.toString("utf8")))[row.slot];
            // Re-map old indexes as well, including terminal errors written by older hubs.
            if (mapped) {
              if ((mapped.body.type === "tool_call" || mapped.body.type === "tool_call_update") && (cached.type === "tool_call" || cached.type === "tool_call_update")) mapped.body.callId = cached.callId;
              const hydrated = { ...mapped.body, sessionId: cached.sessionId, seq: cached.seq, ts: cached.ts } as HubEvent;
              return hydrated;
            }
          } catch (error) {
            if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        return cached;
  }

  async readBefore(nativeId: string, before: number, limit = 100): Promise<Page<HubEvent>> {
    if (!Number.isSafeInteger(before) || before < 0) throw new RangeError("before must be a nonnegative integer");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    limit = Math.min(limit, 500);
    return this.serial(async () => {
      await this.ingestSession(nativeId);
      const rows = this.index?.before(nativeId, before, limit + 1) ?? [];
      const items = await Promise.all(rows.slice(0, limit).reverse().map(row => this.hydrateRow(row)));
      return { items, nextCursor: items[0]?.seq ?? before, hasMore: rows.length > limit };
    });
  }

  private ensureMeta(id: string): SessionMeta {
    let meta = this.metas.get(id);
    if (!meta) {
      meta = { sessionId: `${this.machine}:codex:${id}`, machine: this.machine, kind: this.kind, nativeId: id, status: "unknown", ...(this.index?.contentState(id) ?? { empty: true }), capabilities: { liveDelta: false, status: true, control: false } };
      this.metas.set(id, meta);
    }
    return meta;
  }

  private refreshMeta(id: string, changed = false): void {
    const meta = this.ensureMeta(id);
    const statuses = [...(this.statuses.get(id)?.values() ?? [])];
    const summaries = [...(this.sessionFiles.get(id)?.values() ?? [])].map(file => file.summary);
    for (const summary of summaries) {
      for (const task of summary.tasks ?? []) this.applyTasks(id, { body: { type: "other", label: "tasks" }, aliases: [], taskUpdates: [task] }, task.lastActivityAt ?? task.startedAt);
      if (summary.parentNativeId) this.linkChild(id, { subagent: { thread_spawn: { parent_thread_id: summary.parentNativeId, agent_role: summary.agentRole } } });
    }
    if (meta.empty && summaries.some(value => !value.empty)) { meta.empty = false; changed = true; }
    const lastPromptAt = summaries.map(value => value.lastPromptAt).filter((value): value is string => Boolean(value)).sort().at(-1);
    if (lastPromptAt && (!meta.lastPromptAt || lastPromptAt > meta.lastPromptAt)) { meta.lastPromptAt = lastPromptAt; changed = true; }
    const markerRank = (value: Summary["marker"]) => value === "task_complete" || value === "turn_aborted" ? 1 : 0;
    const summary = summaries.sort((a, b) => b.activityMs - a.activityMs || markerRank(b.marker) - markerRank(a.marker))[0];
    if (meta.context && summary?.contextText?.since && meta.context.updatedAt <= summary.contextText.since) { meta.context = undefined; changed = true; }
    const context = summaries.map(value => value.context).filter(value => value !== undefined).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (context && (!meta.context || context.updatedAt >= meta.context.updatedAt) && JSON.stringify(context) !== JSON.stringify(meta.context)) { meta.context = context; changed = true; }
    if (meta.context) {
      const estimated = estimateContext(meta.context, summary?.contextText);
      if (JSON.stringify(estimated) !== JSON.stringify(meta.context)) { meta.context = estimated; changed = true; }
    }
    for (const value of summaries) if (value.limits) this.updateLimits(value.limits);
    const details = summaries.map(value => value.details).filter(value => value !== undefined).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (details && (!meta.details || details.updatedAt >= meta.details.updatedAt)) {
      const next = mergeDetails(meta.details, details);
      if (JSON.stringify(next) !== JSON.stringify(meta.details)) { meta.details = next; changed = true; }
    }
    if (meta.details) {
      const id = meta.details.provider?.id ?? this.providers.id;
      const host = meta.details.provider?.host ?? (id ? this.providers.hosts[id] : undefined);
      if (id !== meta.details.provider?.id || host !== meta.details.provider?.host) {
        meta.details.provider = { id, host }; changed = true;
      }
    }
    if (summary && (!meta.updatedAt || summary.activityMs > Date.parse(meta.updatedAt))) {
      meta.updatedAt = summary.updatedAt;
      changed = true;
    }
    let status: SessionStatus = "unknown";
    if (summary?.marker === "task_complete" || summary?.marker === "turn_aborted") status = summary.lastError ? "error" : "idle";
    else if (summary?.marker === "task_started" && Date.now() - summary.activityMs < this.runningWindowMs + (meta.status === "running" ? this.pollMs * 2 : 0)) status = "running";
    const definite = statuses.filter(value => value !== "unknown");
    const liveTurn = this.liveTurns.get(id);
    const latestTurn = liveTurn && (!summary?.markerAt || liveTurn.at >= summary.markerAt) ? liveTurn : undefined;
    const activeAt = this.activeAt.get(id);
    // A live "active" report newer than the rollout's terminal marker belongs to a later turn.
    const activeAfterMarker = definite.some(value => value === "running" || value === "waiting_approval") && !!activeAt && (!summary?.markerAt || activeAt >= summary.markerAt);
    const terminal = latestTurn?.body.marker || !latestTurn && !activeAfterMarker && (summary?.marker === "task_complete" || summary?.marker === "turn_aborted");
    const reportedStatus = terminal && !(definite.includes("waiting_approval") && !latestTurn?.body.marker) ? latestTurn?.body.status ?? status : definite.includes("waiting_approval") ? "waiting_approval" : latestTurn?.body.status === "running" || definite.includes("running") ? "running" : definite.at(-1) ?? status;
    const lastError = reportedStatus === "error" ? latestTurn?.body.error ? { message: latestTurn.body.error, at: latestTurn.at } : summary?.lastError ?? meta.lastError : undefined;
    if (JSON.stringify(meta.lastError) !== JSON.stringify(lastError)) { meta.lastError = lastError; changed = true; }
    const lastActivity = Math.max(summary?.activityMs ?? 0, Date.parse(meta.updatedAt ?? "") || 0);
    const stale = reportedStatus !== "error" && reportedStatus !== "waiting_approval" && summary?.marker === "task_started" && Date.now() - lastActivity >= this.stalledMs;
    const nextStatus = stale ? "unknown" : reportedStatus;
    const liveDelta = !!this.attachments.get(id)?.size;
    const control = this.control?.controllable(id) ?? false;
    const loaded = this.control?.loaded(id) ?? false;
    const pendingApprovals = control ? this.control?.pendingApprovals(id) : undefined;
    changed ||= meta.status !== nextStatus || meta.loaded !== loaded || meta.capabilities.liveDelta !== liveDelta || meta.capabilities.control !== control || !!meta.stale !== stale || JSON.stringify(meta.pendingApprovals) !== JSON.stringify(pendingApprovals);
    meta.loaded = loaded;
    meta.stale = stale;
    meta.status = nextStatus;
    if (meta.capabilities.liveDelta !== liveDelta || meta.capabilities.control !== control) meta.capabilities = { ...this.capabilities, liveDelta, control };
    if (control) meta.pendingApprovals = pendingApprovals;
    else delete meta.pendingApprovals;
    if (changed) this.upsert?.(meta);
  }

  private async discover(initial: boolean): Promise<void> {
    const paths = await rolloutPaths(this.sessionsDir);
    const cutoff = Date.now() - this.windowMs;
    for (const path of paths) {
      let summary;
      try {
        // Stat before opening head/tail. Older files never enter initial discovery.
        const info = await stat(path);
        const previous = this.files.get(path);
        if (!previous && info.mtimeMs < cutoff) continue;
        if (previous && info.size === previous.summary.size) { this.refreshMeta(previous.summary.nativeId); continue; }
        if (previous && info.size > previous.summary.size) {
          await this.ingest(previous);
          continue;
        }
        summary = await summarize(path);
      } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      if (!summary) continue;
      const previous = this.files.get(path);
      const offset = this.index!.offset(path);
      const file: Rollout = previous ?? { path, summary, tail: new ByteTail(offset <= summary.size ? offset : 0), initialEnd: initial ? summary.completeEnd : 0 };
      if (previous) file.tail = new ByteTail();
      file.summary = summary; this.files.set(path, file);
      const sessionFiles = this.sessionFiles.get(summary.nativeId) ?? new Set<Rollout>();
      sessionFiles.add(file);
      this.sessionFiles.set(summary.nativeId, sessionFiles);
      const meta = this.ensureMeta(summary.nativeId);
      meta.cwd = summary.cwd ?? meta.cwd; meta.title = summary.title ?? meta.title; meta.startedAt ||= summary.startedAt;
      this.refreshMeta(summary.nativeId, true);
      if (!initial) await this.ingest(file);
    }
  }

  private async ingestSession(id: string): Promise<void> {
    for (const file of this.sessionFiles.get(id) ?? []) await this.ingest(file);
  }

  private async ingest(file: Rollout): Promise<void> {
    if (!this.index) return;
    let info;
    try { info = await stat(file.path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const size = info.size;
    // Reading history must not replace activity inferred from record timestamps
    // with Windows' unchanged mtime for an open rollout.
    const id = file.summary.nativeId;
    await file.tail.drain(file.path, size, line => {
      const record = line.record;
      // Discovery already summarized the original records. The history tail is
      // also the only reader for new markers, activity and context usage.
      if (line.end > file.summary.completeEnd) {
        updateSummary(file.summary, record);
        file.summary.completeEnd = line.end;
      }
      const mapped = mapRecord(record);
      for (const [slot, item] of mapped.entries()) {
        const meta = this.ensureMeta(id);
        this.applyTasks(id, item, string(record.timestamp) || file.summary.updatedAt);
        if (item.body.type === "message" && item.body.role === "user") {
          const candidate = title(item.body.text);
          if (candidate) meta.title ||= candidate;
        }
        const event = this.index!.append(id, meta.sessionId, string(record.timestamp) || file.summary.updatedAt, item, `file:${file.path}:${line.start}:${digest(JSON.stringify(record))}:${slot}`, { path: file.path, start: line.start, end: line.end, slot });
        if (event) this.observed?.(event);
        if (event && line.end > file.initialEnd) this.emit?.(event);
      }
    });
    file.summary.size = size;
    file.summary.updatedAt = new Date(file.summary.activityMs).toISOString();
    this.index.checkpoint(file.path, file.tail.completeOffset);
    this.refreshMeta(id, true);
  }

  private publish(id: string, mapped: MappedEvent): void {
    const ts = new Date().toISOString();
    this.applyTasks(id, mapped, ts);
    const body = mapped.body;
    if (body.type === "message_delta" && this.index?.hasAlias(id, `message:${body.itemId}`)) return;
    if (body.type === "reasoning" && !mapped.aliases.length && body.itemId && this.index?.hasAlias(id, `reasoning:${body.itemId}`)) return;
    if (body.type === "tool_call_update" && body.outputDelta !== undefined && this.index?.hasAlias(id, `tool_result:${body.callId}`)) return;
    const meta = this.ensureMeta(id);
    if (hasSessionContent(body)) meta.empty = false;
    if (mapped.body.type === "message" && mapped.body.role === "user") meta.title ||= title(mapped.body.text);
    const event = this.index?.append(id, meta.sessionId, ts, mapped, `observer:${this.epoch}:${this.observerOrdinal++}`);
    if (!event) return;
    meta.updatedAt = ts;
    this.upsert?.(meta);
    this.observed?.(event);
    this.emit?.(event);
  }

  private applyTasks(id: string, mapped: MappedEvent, at: string): void {
    const meta = this.ensureMeta(id);
    for (const update of mapped.taskUpdates ?? []) {
      const childSessionId = update.childSessionId && (update.childSessionId.startsWith(`${this.machine}:codex:`) ? update.childSessionId : `${this.machine}:codex:${update.childSessionId}`);
      updateTask(meta, { ...update, ...(childSessionId ? { childSessionId } : {}) }, at);
    }
    if (mapped.body.type === "tool_call_update") {
      const body = mapped.body;
      const task = meta.tasks?.find(task => task.id === body.taskId || task.toolUseId === body.callId);
      if (task) {
        if (task.toolUseId && body.taskId) body.callId = task.toolUseId;
        body.taskId ??= task.id;
        body.background = task.background;
        if (body.outputDelta) updateTask(meta, { id: task.id }, at);
      }
    }
  }

  private linkChild(id: string, source: unknown): void {
    const spawn = object(object(object(source).subagent).thread_spawn);
    const parent = string(spawn.parent_thread_id);
    if (!parent || parent === id) return;
    const meta = this.ensureMeta(id);
    meta.parentSessionId = `${this.machine}:codex:${parent}`;
    meta.subagentOf = meta.parentSessionId;
    const task = this.metas.get(parent)?.tasks?.find(task => task.id === id);
    if (task && string(spawn.agent_role)) task.agentType = string(spawn.agent_role);
  }
}

export function createSource({ machine, options }: SourceContext): AgentSource {
  return new CodexSource(machine, options as CodexSourceOptions);
}
