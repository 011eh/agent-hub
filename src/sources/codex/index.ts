import { mkdir, stat, access, realpath } from "node:fs/promises";
import { watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { agenthubHome } from "../../home.ts";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { backup, DatabaseSync } from "node:sqlite";
import { ControlError, type AgentSource, type CodexHealth, type HubEvent, type Page, type AccountLimits, type SessionMeta, type SessionError, type SessionStatus, type SourceCapabilities, type SourceSettings } from "../../model/index.ts";
import type { SourceContext } from "../index.ts";
import { CursorIndex, type EventRow } from "./cursors.ts";
import { appliesTo } from "./tasks.ts";
import { appendedStamp, ByteTail, inheritedRecord, MAX_LINE_BYTES, NO_PROGRESS_RUN_LIMIT, readRange, readRolloutSummary, rolloutPaths, updateSummary, type Summary, type SummaryStamp } from "./rollout.ts";
import { clip, digest, mapRecord, object, storedEvent, string, text, threadSpawn, title, type JsonObject, type MappedEvent, type EventBody } from "./mapping.ts";
import { CodexObserver, type ObserverSink } from "./observer.ts";
import { log } from "../../core/observability.ts";
import { hasSessionContent } from "../../model/session.ts";
import { markdownCommands } from "../claude/commands.ts";
import { codexProviders, codexDetails, accountLimits, mergeDetails, type ProviderConfig } from "../details.ts";
import { estimateContext } from "../context.ts";
import { CodexControl } from "./control.ts";
import { codexLockProcesses, codexTerminals, lockStates, type CodexLockProcess } from "../terminal.ts";
import { updateTask } from "../../model/tasks.ts";
import { CodexAppServerManager } from "./appServer.ts";
import { contextOverflowFailure } from "../../model/failures.ts";
import { CODEX_HOOK_APPROVAL_DELAY_MS, CODEX_HOOK_APPROVAL_MAX_LIFETIME_MS, CodexHookSpool, codexHookHealth } from "./hooks.ts";
import { readEnv } from "../../env.ts";

export interface CodexSourceOptions {
  homeDir?: string;
  lockStates?: typeof lockStates;
  lockProcesses?: typeof codexLockProcesses;
  terminalPlatform?: NodeJS.Platform;
  sessionsDir?: string;
  configPath?: string;
  discoveryWindowDays?: number;
  pollMs?: number;
  runningWindowMs?: number;
  spoolPath?: string;
  maxSpoolBytes?: number;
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
  /** Automatically interrupt controllable spinning turns when explicitly enabled. */
  spinAction?: "flag" | "interrupt";
  /** Hours an unanswered question keeps a session waiting once no turn is active. */
  recentWindowHours?: number;
  /** Delay before exposing a Codex hook approval so sibling auto-approvers can finish first. */
  hookApprovalDelayMs?: number;
  /** Maximum time a hook-derived approval may stay pending. */
  hookApprovalMaxLifetimeMs?: number;
  debug?: (message: string) => void;
}
interface Rollout {
  path: string;
  summary: Summary;
  tail: ByteTail;
  initialEnd: number;
  stamp?: SummaryStamp;
}
interface HookApproval {
  nativeId: string;
  requestId: string;
  at: string;
  turnId?: string;
  callId?: string;
  text: string;
  delayTimer?: ReturnType<typeof setTimeout>;
  expiryTimer?: ReturnType<typeof setTimeout>;
  visible: boolean;
}
interface HookStatusOverride {
  status: SessionStatus;
  at: string;
  turnId?: string;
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
  private readonly lockProcesses: typeof codexLockProcesses;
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
  private spinAction: "flag" | "interrupt";
  private questionWindowMs: number;
  private readonly spinInterrupts = new Set<string>();
  private readonly pollMs: number;
  private readonly debug: (message: string) => void;
  private readonly spoolPath: string;
  private readonly maxSpoolBytes: number;
  private readonly hookApprovalDelayMs: number;
  private readonly hookApprovalMaxLifetimeMs: number;
  private hookSpool?: CodexHookSpool;
  private readonly hookApprovals = new Map<string, HookApproval>();
  private readonly hookStatusOverrides = new Map<string, HookStatusOverride>();
  private readonly observers: CodexObserver[];
  private readonly metas = new Map<string, SessionMeta>();
  private readonly files = new Map<string, Rollout>();
  private readonly sessionFiles = new Map<string, Set<Rollout>>();
  private readonly statuses = new Map<string, Map<string, SessionStatus>>();
  private readonly liveTurns = new Map<string, { body: Extract<EventBody, { type: "status_changed" }>; at: string }>();
  // When an app-server last reported the thread as active; newer than a rollout terminal marker means a new turn.
  private readonly activeAt = new Map<string, string>();
  private readonly asyncQuestions = new Map<string, { questions?: import("../../model/index.ts").ApprovalQuestion[]; at: string; requestId?: string }>();
  private readonly attachments = new Map<string, Set<string>>();
  private readonly streamOwners = new Map<string, string>();
  private readonly epoch = randomUUID();
  private observerOrdinal = 0;
  private index?: CursorIndex;
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setInterval>;
  private debounce?: ReturnType<typeof setTimeout>;
  private pending: Promise<unknown> = Promise.resolve();
  private pendingTerminalPoll = Promise.resolve();
  private emit?: (event: HubEvent) => void;
  private upsert?: (meta: SessionMeta) => void;
  private active = false;
  private refreshQueued = false;
  private observed?: (event: HubEvent) => void;
  observeEvents(listener: (event: HubEvent) => void): void { this.observed = listener; }
  private hookHealth: CodexHealth = { hooks: { state: "unknown" } };
  private hookHealthAt = 0;
  private hookHealthRefreshing = false;
  private hookFreshnessRefreshedAt = new Map<string, string>();
  diagnostics() { return this.observers.map(observer => observer.health()); }
  async restartAppServer(): Promise<void> {
    const primary = this.observers[0];
    if (!this.active || !primary) throw new ControlError("unavailable", "Codex app-server is unavailable");
    await primary.restartAppServer();
    this.hookHealthAt = 0;
    void this.refreshHookHealth();
  }
  codexHealth(): CodexHealth { return structuredClone(this.hookHealth); }
  configure(settings: SourceSettings): void {
    const stalledMs = positive(settings.codexStalledMinutes, 10, "stalledMinutes") * 60_000;
    const spinAction = settings.codexSpinAction ?? "flag";
    const questionWindowMs = positive(settings.recentWindowHours, 24, "recentWindowHours") * 3_600_000;
    if (stalledMs === this.stalledMs && spinAction === this.spinAction && questionWindowMs === this.questionWindowMs) return;
    this.stalledMs = stalledMs;
    this.spinAction = spinAction;
    this.questionWindowMs = questionWindowMs;
    if (this.active) void this.serial(async () => { for (const id of this.metas.keys()) this.refreshMeta(id); });
  }

  constructor(machine: string, options: CodexSourceOptions = {}) {
    this.machine = machine;
    this.homeDir = resolve(options.homeDir ?? join(homedir(), ".codex"));
    this.lockProbe = options.lockStates ?? lockStates;
    this.lockProcesses = options.lockProcesses ?? codexLockProcesses;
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
    this.spinAction = options.spinAction ?? "flag";
    this.questionWindowMs = positive(options.recentWindowHours, 24, "recentWindowHours") * 3_600_000;
    if (this.spinAction !== "flag" && this.spinAction !== "interrupt") throw new Error("codex.spinAction must be flag or interrupt");
    this.debug = options.debug ?? (message => log.info("codex", message));
    this.spoolPath = resolve(options.spoolPath ?? readEnv("AGENTHUB_CODEX_SPOOL").value ?? join(agenthubHome(), "spool", "codex-hooks.jsonl"));
    this.maxSpoolBytes = positive(options.maxSpoolBytes, 8 * 1024 * 1024, "maxSpoolBytes");
    this.hookApprovalDelayMs = positive(options.hookApprovalDelayMs, CODEX_HOOK_APPROVAL_DELAY_MS, "hookApprovalDelayMs");
    this.hookApprovalMaxLifetimeMs = positive(options.hookApprovalMaxLifetimeMs, CODEX_HOOK_APPROVAL_MAX_LIFETIME_MS, "hookApprovalMaxLifetimeMs");
    const urls = options.appServerUrls ?? ["ws://127.0.0.1:4500"];
    if (!Array.isArray(urls) || urls.some(url => typeof url !== "string" || !["ws:", "wss:"].includes(new URL(url).protocol))) throw new Error("codex.appServerUrls must contain WebSocket URLs");
    this.capabilities = { liveDelta: urls.length > 0, status: true, control: urls.length > 0 };
    const sink: ObserverSink = {
      prompt: (url, id, at, turnId) => { void this.serial(async () => {
        if (!this.active) return;
        const meta = this.ensureMeta(id);
        this.liveTurns.set(id, { body: { type: "status_changed", status: "running", turnId }, at });
        this.statuses.get(id)?.set(url, "running");
        if (!meta.lastPromptAt || at > meta.lastPromptAt) {
          meta.lastPromptAt = at;
        }
        this.refreshMeta(id, true);
      }); },
      turn: (url, id, body, at) => { void this.serial(async () => {
        if (!this.active) return;
        await this.ingestSession(id);
        at = this.index?.terminalAt(id, body.turnId, body.marker) ?? at;
        if (body.status === "idle" || body.status === "error") {
          this.resolveHookApprovals(id, at, body.status, approval => !approval.turnId || !body.turnId || approval.turnId === body.turnId, true, false);
        }
        this.liveTurns.set(id, { body, at });
        this.statuses.get(id)?.set(url, body.status);
        this.refreshMeta(id, true);
        this.publish(id, { body, aliases: [] }, at);
      }); },
      thread: (url, id, metadata, status) => { void this.serial(async () => {
        if (!this.active) return;
        const previous = this.statuses.get(id)?.get(url);
        const live = status === "running" || status === "compacting" || status === "waiting_approval" || previous !== undefined;
        if (previous !== undefined && live || previous === undefined && status === "error") await this.ingestSession(id);
        const meta = this.ensureMeta(id);
        const currentTurn = this.liveTurns.get(id);
        if ((status === "idle" || status === "unknown") && currentTurn?.body.status === "running") this.liveTurns.delete(id);
        if (status === "error" && previous !== "error" && !currentTurn?.body.marker) {
          const error = text(object(metadata.status).error ?? metadata.error) || meta.lastError?.message || "Codex thread failed";
          const at = meta.lastError?.at ??
            (typeof metadata.updatedAt === "number" && Number.isFinite(metadata.updatedAt) ? new Date(metadata.updatedAt * 1000).toISOString() : meta.updatedAt ?? meta.startedAt ?? new Date().toISOString());
          this.liveTurns.set(id, { body: { type: "status_changed", status: "error", marker: "error", error }, at });
        }
        const details = codexDetails("session_meta", metadata, new Date().toISOString());
        const spawn = threadSpawn(metadata.source);
        this.linkChild(id, string(metadata.parentThreadId) || string(spawn.parent_thread_id), string(metadata.agentRole) || string(spawn.agent_role));
        if (string(metadata.name)) meta.title = string(metadata.name);
        if (details) meta.details = mergeDetails(meta.details, details);
        meta.cwd ||= string(metadata.cwd) || undefined;
        meta.startedAt ||= typeof metadata.createdAt === "number" ? new Date(metadata.createdAt * 1000).toISOString() : undefined;
        if (typeof metadata.updatedAt === "number" && metadata.updatedAt * 1000 > Date.parse(meta.updatedAt ?? "1970-01-01")) meta.updatedAt = new Date(metadata.updatedAt * 1000).toISOString();
        const values = this.statuses.get(id) ?? new Map<string, SessionStatus>();
        values.set(url, status); this.statuses.set(id, values);
        if (status === "running" || status === "compacting" || status === "waiting_approval") {
          if (previous !== status) this.activeAt.set(id, new Date().toISOString());
        }
        this.refreshMeta(id, true);
        // Discovery and status broadcasts also inform clients when there are no items.
        if (previous !== undefined && previous !== status && status !== "idle" && status !== "unknown") this.publish(id, { body: { type: "status_changed", status: meta.status, ...(meta.status === "error" ? { marker: "error", error: meta.lastError?.message } : {}) }, aliases: [] });
      }); },
      name: (id, name) => { void this.serial(async () => {
        if (!this.active) return;
        const meta = this.ensureMeta(id);
        meta.title = name || [...this.sessionFiles.get(id) ?? []].find(file => file.summary.title)?.summary.title;
        this.refreshMeta(id, true);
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
        const appServerCallId = event.body.type === "approval_request" && !event.body.readOnly ? event.body.callId : undefined;
        if (appServerCallId) {
          this.resolveHookApprovals(id, new Date().toISOString(), "running", approval => approval.callId === appServerCallId);
        }
        if (event.body.type !== "status_changed" && event.body.type !== "approval_request" && event.body.type !== "approval_resolved") {
          if (!this.streamOwners.has(id)) this.streamOwners.set(id, url);
          if (this.streamOwners.get(id) !== url) return;
        }
        await this.ingestSession(id);
        this.publish(id, event);
        this.refreshMeta(id, true);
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
    this.control = new CodexControl(this.observers[0], id => { void this.serial(async () => { if (this.active) this.refreshMeta(id, true); }); }, options.controlConnectGraceMs ?? 20_000, options.controlRecoverMs ?? 60_000, id => this.metas.has(id), (id, purpose) => this.refreshTerminal(id, purpose), id => this.metas.get(id), (id, requestId) => this.cancelAsyncQuestion(id, requestId));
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
    this.hookSpool = new CodexHookSpool(this.index, this.spoolPath, this.maxSpoolBytes);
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
    this.finishAllHookApprovals("idle");
    this.active = false;
    this.pendingTerminalPoll = Promise.resolve();
    this.terminalPollAt = 0;
    this.watcher?.close(); this.watcher = undefined;
    clearInterval(this.timer); clearTimeout(this.debounce); this.timer = undefined; this.debounce = undefined;
    await Promise.all(this.observers.map(observer => observer.stop()));
    await this.pending;
    this.hookSpool = undefined;
    this.index?.close(); this.index = undefined; this.emit = undefined; this.upsert = undefined;
    this.files.clear(); this.sessionFiles.clear(); this.metas.clear(); this.statuses.clear(); this.liveTurns.clear(); this.activeAt.clear(); this.attachments.clear(); this.streamOwners.clear();
    this.spinInterrupts.clear(); this.asyncQuestions.clear();
    this.hookStatusOverrides.clear();
    this.hookFreshnessRefreshedAt.clear();
  }

  private queueRefresh(): void {
    if (!this.active || this.refreshQueued) return;
    this.refreshQueued = true;
    void this.serial(async () => { try { if (this.active) await this.discover(false); } finally { this.refreshQueued = false; } });
  }

  private processHookEvent(record: JsonObject): void {
    const nativeId = string(record.session_id);
    const event = string(record.hook_event_name);
    const at = string(record.agenthub_received_at ?? record.wheelhouse_received_at ?? record.agent_hub_received_at);
    if (!nativeId || !at) return;
    const turnId = string(record.turn_id) || undefined;
    const callId = string(record.tool_use_id ?? record.tool_call_id ?? record.call_id ?? record.callId ?? record.item_id) || undefined;
    const override = this.hookStatusOverrides.get(nativeId);
    if (override && Date.parse(at) >= Date.parse(override.at) && ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest"].includes(event)) {
      this.hookStatusOverrides.delete(nativeId);
    }
    if (event === "PermissionRequest") {
      this.queueHookApproval(record, nativeId, at, turnId, callId);
      return;
    }
    const terminal = event === "Stop" || event === "Interrupt" || event === "SessionEnd";
    const matches = (approval: HookApproval) => {
      if (event === "UserPromptSubmit") return true;
      if (approval.turnId && turnId && approval.turnId !== turnId) return false;
      return ["PostToolUse", "PreToolUse", "Stop", "Interrupt", "SessionEnd"].includes(event);
    };
    this.resolveHookApprovals(nativeId, at, terminal ? "idle" : "running", matches, terminal);
  }

  private queueHookApproval(record: JsonObject, nativeId: string, at: string, turnId?: string, callId?: string): void {
    // Hub-owned turns use the app-server request/response path. A hook request on
    // those turns must not introduce a second, read-only approval card.
    if (this.control?.owns(nativeId) || this.control?.loaded(nativeId)) return;
    const age = Date.now() - Date.parse(at);
    if (age < 0 || age >= this.hookApprovalMaxLifetimeMs) return;
    const tool = string(record.tool_name) || "Tool";
    const input = object(record.tool_input);
    const command = input.command ?? input.description ?? record.command ?? record.description ?? input.path;
    const description = typeof command === "string" ? command : Array.isArray(command) ? command.map(value => String(value)).join(" ") : JSON.stringify(input);
    const details = record.tool_input === undefined ? undefined : JSON.stringify(record.tool_input, null, 2);
    const approval: HookApproval = {
      nativeId, requestId: `hook:${randomUUID()}`, at, turnId, callId,
      text: clip(`${tool}: ${description || "Permission requested"}`, 600),
      visible: false,
      delayTimer: setTimeout(() => {
        void this.serial(async () => { if (this.active) this.showHookApproval(approval, details); });
      }, Math.min(this.hookApprovalDelayMs, this.hookApprovalMaxLifetimeMs - age)),
    };
    approval.delayTimer?.unref?.();
    this.hookApprovals.set(approval.requestId, approval);
  }

  private showHookApproval(approval: HookApproval, details?: string): void {
    if (!this.hookApprovals.has(approval.requestId)) return;
    const age = Date.now() - Date.parse(approval.at);
    if (age < 0 || age >= this.hookApprovalMaxLifetimeMs || this.control?.owns(approval.nativeId) ||
        this.control?.loaded(approval.nativeId) || this.control?.pendingApprovals(approval.nativeId).length) {
      this.removeHookApproval(approval);
      return;
    }
    const terminalAt = this.metas.get(approval.nativeId)?.lastTurnMarkerAt;
    if (terminalAt && terminalAt >= approval.at) { this.removeHookApproval(approval); return; }
    approval.visible = true;
    approval.expiryTimer = setTimeout(() => {
      void this.serial(async () => {
        if (!this.hookApprovals.has(approval.requestId)) return;
        this.resolveHookApprovals(approval.nativeId, new Date().toISOString(), "running", candidate => candidate.requestId === approval.requestId);
      });
    }, this.hookApprovalMaxLifetimeMs - age);
    approval.expiryTimer.unref?.();
    const at = new Date().toISOString();
    this.publish(approval.nativeId, { body: { type: "approval_request", requestId: approval.requestId, callId: approval.callId,
      text: approval.text, details: details ? clip(details, 4_000) : undefined, readOnly: true }, aliases: [] }, at);
    this.hookStatusOverrides.set(approval.nativeId, { status: "waiting_approval", at, turnId: approval.turnId });
    this.refreshMeta(approval.nativeId, true);
    this.publish(approval.nativeId, { body: { type: "status_changed", status: "waiting_approval", turnId: approval.turnId }, aliases: [] }, at);
  }

  private resolveHookApprovals(nativeId: string, at: string, status: SessionStatus, matches: (approval: HookApproval) => boolean, updateWhenHidden = false, publishStatus = true): void {
    const resolved = [...this.hookApprovals.values()].filter(approval => approval.nativeId === nativeId && matches(approval));
    if (!resolved.length) return;
    const wasVisible = resolved.some(approval => approval.visible);
    for (const approval of resolved) {
      this.removeHookApproval(approval);
    }
    const anotherVisible = [...this.hookApprovals.values()].some(approval => approval.nativeId === nativeId && approval.visible);
    const turnId = resolved.find(approval => approval.turnId)?.turnId;
    if (anotherVisible) this.hookStatusOverrides.set(nativeId, { status: "waiting_approval", at, turnId });
    else if (status === "idle") this.hookStatusOverrides.set(nativeId, { status, at, turnId });
    else this.hookStatusOverrides.delete(nativeId);
    if (publishStatus && (wasVisible || updateWhenHidden)) {
      this.refreshMeta(nativeId, true);
      this.publish(nativeId, { body: { type: "status_changed", status: this.metas.get(nativeId)?.status ?? status, turnId }, aliases: [] }, at);
    }
    for (const approval of resolved) if (approval.visible) this.publish(nativeId, { body: { type: "approval_resolved", requestId: approval.requestId }, aliases: [] }, at);
  }

  private removeHookApproval(approval: HookApproval): void {
    clearTimeout(approval.delayTimer);
    clearTimeout(approval.expiryTimer);
    this.hookApprovals.delete(approval.requestId);
  }

  private finishAllHookApprovals(status: SessionStatus): void {
    const nativeIds = new Set([...this.hookApprovals.values()].map(approval => approval.nativeId));
    for (const nativeId of nativeIds) this.resolveHookApprovals(nativeId, new Date().toISOString(), status, () => true, true);
  }

  async listSessions(): Promise<SessionMeta[]> {
    await this.pending;
    if (!this.active) return [];
    for (const id of this.metas.keys()) this.refreshMeta(id);
    const now = Date.now();
    if (now - this.terminalPollAt >= 5000) {
      this.terminalPollAt = now;
      const ids = [...this.metas.values()].filter(meta => meta.terminal?.state === "open" || Date.parse(meta.updatedAt ?? "") >= now - 7 * 86400_000).map(meta => meta.nativeId);
      await this.queueTerminalPoll(ids);
    }
    return [...this.metas.values()].map(meta => structuredClone(meta));
  }

  async refreshTerminal(nativeId: string, purpose?: "steer") {
    // A live turn on the configured server can accept input without waiting behind the Windows lock scan.
    const observer = this.observers[0];
    if (purpose === "steer" && this.terminalPlatform !== "win32") return { state: "unknown" } as const;
    let loaded: Set<string> | undefined;
    if (purpose === "steer" && this.control && observer?.attached(nativeId) && observer.busy(nativeId)) {
      const lock = join(this.homeDir, "thread-writer-locks", nativeId + ".lock");
      const missing = await access(lock).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
      if (missing) return { state: "closed" } as const;
      // A failed listing cannot establish ownership of a held lock. Don't repeat it during the same check.
      loaded = await this.control.loadedThreads().catch(() => new Set<string>());
      if (loaded.has(nativeId)) return { state: "closed", holder: "app-server" } as const;
    }
    await this.queueTerminalPoll([nativeId], loaded);
    return this.metas.get(nativeId)?.terminal;
  }

  private queueTerminalPoll(ids: string[], loaded?: Set<string>): Promise<void> {
    // Windows lock and app-server probes can wait several seconds while history is available locally.
    const index = this.index;
    const poll = this.pendingTerminalPoll.then(async () => {
      if (this.active && index && this.index === index) await this.pollTerminals(ids, index, loaded);
    });
    this.pendingTerminalPoll = poll.catch(() => {});
    return poll;
  }

  private async pollTerminals(ids: string[], index: CursorIndex, knownLoaded?: Set<string>): Promise<void> {
    const external = ids.filter(id => !this.control?.owns(id));
    const control = this.control;
    const loaded = knownLoaded ?? (control && external.some(id => control.controllable(id)) ? () => control.loadedThreads() : undefined);
    const terminals = await codexTerminals(this.homeDir, external, loaded, this.lockProbe, this.terminalPlatform);
    const processPaths = [...terminals]
      .filter(([id, terminal]) => terminal.holder === "other" && this.metas.has(id))
      .map(([id]) => join(this.homeDir, "thread-writer-locks", `${id}.lock`));
    const processes: Record<string, CodexLockProcess> = processPaths.length ? await this.lockProcesses(processPaths).catch(() => ({})) : {};
    if (!this.active || this.index !== index) return;
    for (const id of ids) {
      const meta = this.metas.get(id);
      if (!meta) continue;
      const terminal = this.control?.owns(id) ? undefined : terminals.get(id);
      if (terminal?.holder === "other") {
        const owner = processes[join(this.homeDir, "thread-writer-locks", `${id}.lock`)];
        const rollout = [...(this.sessionFiles.get(id) ?? [])].sort((a, b) => b.summary.activityMs - a.summary.activityMs)[0];
        const source = owner?.source ?? rollout?.summary.source;
        if (owner) terminal.pid = owner.pid;
        if (meta.parentSessionId) terminal.codexSource = "subagent";
        else if (source === "cli" || source === "exec") terminal.codexSource = source;
        if (terminal.codexSource === "subagent" || owner?.source === "exec") terminal.busy = true;
      }
      meta.terminal = terminal;
      this.upsert?.(meta);
    }
  }

  async readEvents(nativeId: string, since = 0, limit = 100): Promise<Page<HubEvent>> {
    if (!Number.isSafeInteger(since) || since < 0) throw new RangeError("since must be a nonnegative integer");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    limit = Math.min(limit, 500);
    if (!this.index || !this.active) return { items: [], nextCursor: since, hasMore: false };
    await this.ensureIndexed(nativeId);
    if (!this.index || !this.active) return { items: [], nextCursor: since, hasMore: false };
    const rows = this.index.rows(nativeId, since, limit + 1);
    const items: HubEvent[] = [];
    for (const row of rows.slice(0, limit)) items.push(await this.hydrateRow(row, nativeId));
    return { items, nextCursor: items.at(-1)?.seq ?? since, hasMore: rows.length > limit };
  }

  async *exportEvents(nativeId: string, signal: AbortSignal): AsyncGenerator<HubEvent> {
    const snapshot = await this.serial(async () => {
      signal.throwIfAborted();
      await this.ingestSession(nativeId);
      return {
        end: this.index?.exportEnd(nativeId) ?? 0,
        files: [...this.sessionFiles.get(nativeId) ?? []].map(file => ({ path: file.path, summary: { ...file.summary } })),
      };
    });
    const { end, files } = snapshot;
    const recovery = new Map<number, Pick<EventRow, "path" | "start" | "end" | "slot" | "event_key">>();
    const skipped = { oversized: 0, malformed: 0 };
    const recover = this.index?.hasUnlocatedExportData(nativeId);
    for (const { path, summary } of files) {
      let matchesSession = false;
      try {
        await new ByteTail().drainBatches(path, summary.completeEnd, lines => {
          signal.throwIfAborted();
          for (const line of lines) {
            if (line.record.type === "session_meta") {
              const metadata = object(line.record.payload);
              matchesSession = string(metadata.id ?? metadata.session_id) === nativeId;
            }
            if (!matchesSession || !recover || inheritedRecord(summary, line.record, line.start)) continue;
            const mapped = mapRecord(line.record);
            for (const [slot, event] of mapped.entries()) {
              for (const alias of event.aliases) {
                const row = this.index?.unlocatedAlias(nativeId, alias);
                if (!row || row.seq > end || recovery.has(row.seq) || !this.matchesExportRecord(JSON.parse(row.body) as HubEvent, event.body)) continue;
                if (recovery.size >= 100_000) break;
                recovery.set(row.seq, { path, start: line.start, end: line.end, slot,
                  event_key: `file:${path}:${line.start}:${digest(JSON.stringify(line.record))}:${slot}` });
                break;
              }
            }
          }
        }, (start, reason) => {
          if (matchesSession && (!summary.forked || summary.ownStart !== undefined && start >= summary.ownStart)) skipped[reason]++;
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const sessionId = `${this.machine}:codex:${nativeId}`;
    for (const [reason, count] of Object.entries(skipped)) {
      if (count) {
        const description = reason === "oversized" ? "exceeding 8 MiB" : "with invalid JSON";
        yield { sessionId, seq: 0, ts: "", type: "other", label: `[Truncated] ${count} Codex transcript record(s) ${description} could not be read` };
      }
    }
    let since = 0;
    while (since < end) {
      signal.throwIfAborted();
      const rows = this.index?.rows(nativeId, since, 64) ?? [];
      if (!rows.length) break;
      for (const row of rows) {
        if (row.seq > end) return;
        signal.throwIfAborted();
        since = row.seq;
        const location = recovery.get(row.seq);
        const event = await this.hydrateRow(location ? { ...row, ...location } : row, nativeId, true);
        if (event.type === "message_delta" && this.index?.hasMessage(nativeId, event.itemId, end)) continue;
        yield event;
      }
    }
  }

  private matchesExportRecord(cached: HubEvent, mapped: EventBody): boolean {
    const capped = (value: string | undefined) => value?.endsWith(" [truncated]");
    if (cached.type === "message" && mapped.type === "message" || cached.type === "reasoning" && mapped.type === "reasoning" ||
        cached.type === "subagent_message" && mapped.type === "subagent_message") return Boolean(capped(cached.text) && cached.text === mapped.text);
    if (cached.type === "tool_call" && mapped.type === "tool_call") return Boolean(capped(typeof cached.input === "string" ? cached.input : undefined) && JSON.stringify(cached.input) === JSON.stringify(mapped.input));
    if (cached.type === "tool_call_update" && mapped.type === "tool_call_update") return Boolean(capped(cached.output) && cached.output === mapped.output);
    return cached.type === "plan" && mapped.type === "plan" && cached.entries.length === 100 && JSON.stringify(cached.entries) === JSON.stringify(mapped.entries);
  }

  private async hydrateRow(row: EventRow, nativeId: string, full = false): Promise<HubEvent> {
    const cached = storedEvent({ ...JSON.parse(row.body) as HubEvent, sessionId: `${this.machine}:codex:${nativeId}` });
    const compaction = cached.type === "tool_call" || cached.type === "tool_call_update" ? cached.compaction : undefined;
    // The index merges compaction facts from different records, so preserve them during rehydration.
    if (!full && compaction) return cached;
    if (row.path && row.start !== null && row.end !== null && row.slot !== null && row.end - row.start <= MAX_LINE_BYTES + 1) {
      try {
        const bytes = await readRange(row.path, row.start, row.end);
        const record = JSON.parse(bytes.toString("utf8"));
        const hash = /:([a-f0-9]{64}):\d+$/.exec(row.event_key)?.[1];
        const preview = full && !hash ? mapRecord(record)[row.slot]?.body : undefined;
        const matches = !full || (hash
          ? hash === digest(JSON.stringify(record))
          : !!preview && this.matchesExportRecord(cached, preview));
        if (matches) {
          const mapped = mapRecord(record, full)[row.slot];
          if (mapped) {
            if ((mapped.body.type === "tool_call" || mapped.body.type === "tool_call_update") && (cached.type === "tool_call" || cached.type === "tool_call_update")) {
              mapped.body.callId = cached.callId;
              if (compaction) mapped.body.compaction = { ...mapped.body.compaction, ...compaction,
                summary: mapped.body.compaction?.summary ?? compaction.summary };
            }
            return { ...mapped.body, sessionId: cached.sessionId, seq: cached.seq, ts: cached.ts } as HubEvent;
          }
        }
      } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (full && cached.type === "plan" && cached.entries.length === 100) {
      return { ...cached, entries: [...cached.entries, { text: "[Plan may be truncated. The original record is unavailable.]", status: "pending" }] };
    }
    return cached;
  }

  async readBefore(nativeId: string, before: number, limit = 100): Promise<Page<HubEvent>> {
    if (!Number.isSafeInteger(before) || before < 0) throw new RangeError("before must be a nonnegative integer");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    limit = Math.min(limit, 500);
    await this.ensureIndexed(nativeId);
    if (!this.index || !this.active) return { items: [], nextCursor: before, hasMore: false };
    const rows = this.index?.before(nativeId, before, limit + 1) ?? [];
    const items = await Promise.all(rows.slice(0, limit).reverse().map(row => this.hydrateRow(row, nativeId)));
    return { items, nextCursor: items[0]?.seq ?? before, hasMore: rows.length > limit };
  }

  async cancelAsyncQuestion(nativeId: string, requestId: string): Promise<void> {
    if (!this.active || !this.index) throw new ControlError("unavailable", "Codex history is unavailable");
    await this.ensureIndexed(nativeId);
    await this.serial(async () => {
      if (!this.active || !this.index) throw new ControlError("unavailable", "Codex history is unavailable");
      const pending = this.index.pendingAsyncQuestion(nativeId);
      if (!pending?.questions?.length) throw new ControlError("not_found", "Codex question is no longer pending");
      if (pending.requestId !== requestId) throw new ControlError("busy", "Codex question changed");
      const meta = this.ensureMeta(nativeId);
      this.refreshMeta(nativeId, true);
      const current = this.metas.get(nativeId);
      if (current?.status === "running" || current?.status === "compacting" || current?.pendingAsyncQuestion?.turnActive) throw new ControlError("busy", "Codex question belongs to an active turn");
      const at = new Date().toISOString();
      const event = this.index.append(nativeId, meta.sessionId, at, { aliases: [], body: { type: "async_question_resolved", requestId, decision: "cancel" } }, `async-question-resolved:${requestId}:${at}`);
      if (!event) throw new ControlError("busy", "Codex question was already cancelled");
      this.trackAsyncQuestion(nativeId, event, at);
      this.refreshMeta(nativeId, true);
      this.observed?.(event);
      this.emit?.(event);
    });
  }

  private ensureMeta(id: string): SessionMeta {
    let meta = this.metas.get(id);
    if (!meta) {
      const sessionId = `${this.machine}:codex:${id}`;
      meta = { sessionId, machine: this.machine, kind: this.kind, nativeId: id, status: "unknown", ...(this.index?.contentState(id, sessionId) ?? { empty: true }), capabilities: { liveDelta: false, status: true, control: false } };
      const question = this.index?.pendingAsyncQuestion(id);
      if (question) this.asyncQuestions.set(id, question);
      this.metas.set(id, meta);
    }
    return meta;
  }

  private refreshMeta(id: string, changed = false): void {
    const meta = this.ensureMeta(id);
    const statuses = [...(this.statuses.get(id)?.values() ?? [])];
    const summaries = [...(this.sessionFiles.get(id)?.values() ?? [])].map(file => file.summary);
    for (const summary of summaries) {
      if (summary.pendingAsyncQuestionAt && (!this.asyncQuestions.has(id) || summary.pendingAsyncQuestionAt > this.asyncQuestions.get(id)!.at)) {
        const indexed = this.index?.pendingAsyncQuestion(id);
        this.asyncQuestions.set(id, { questions: summary.pendingAsyncQuestion, at: summary.pendingAsyncQuestionAt,
          ...((indexed?.at === summary.pendingAsyncQuestionAt ? indexed.requestId : summary.pendingAsyncQuestionRequestId) ?
            { requestId: indexed?.at === summary.pendingAsyncQuestionAt ? indexed.requestId : summary.pendingAsyncQuestionRequestId } : {}) });
      }
    }
    for (const summary of summaries) {
      for (const task of summary.tasks ?? []) this.applyTasks(id, { body: { type: "other", label: "tasks" }, aliases: [], taskUpdates: [task] }, task.lastActivityAt ?? task.startedAt);
      this.linkChild(id, summary.parentNativeId, summary.agentRole);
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
    const hook = this.hookSpool?.states.get(id);
    if (hook) {
      if (!meta.updatedAt || hook.updatedAt > meta.updatedAt) { meta.updatedAt = hook.updatedAt; changed = true; }
      if (hook.lastPromptAt && (!meta.lastPromptAt || hook.lastPromptAt > meta.lastPromptAt)) { meta.lastPromptAt = hook.lastPromptAt; meta.empty = false; changed = true; }
    }
    const freshHook = hook?.statusAt && Date.now() - Date.parse(hook.statusAt) < this.runningWindowMs &&
      (!summary?.markerAt || hook.statusAt > summary.markerAt) && (!liveTurn || hook.statusAt > liveTurn.at) &&
      !(summary?.markerTurnId && summary.markerTurnId === hook.turnId && (summary.marker === "task_complete" || summary.marker === "turn_aborted"));
    const hookStatus = freshHook ? hook.status : undefined;
    const rolloutTerminal = (summary?.marker === "task_complete" || summary?.marker === "turn_aborted") && !(hookStatus && !definite.length);
    const sameTurn = Boolean(liveTurn?.body.turnId && liveTurn.body.turnId === summary?.markerTurnId);
    const latestTurn = liveTurn && (sameTurn ? !!liveTurn.body.marker || !rolloutTerminal : !summary?.markerAt || liveTurn.at >= summary.markerAt) ? liveTurn : undefined;
    let hookOverride = this.hookStatusOverrides.get(id);
    if (hookOverride && (hook?.statusAt && hookOverride.at < hook.statusAt || latestTurn?.at && hookOverride.at < latestTurn.at)) {
      this.hookStatusOverrides.delete(id);
      hookOverride = undefined;
    }
    const activeAt = this.activeAt.get(id);
    // A live "active" report newer than the rollout's terminal marker belongs to a later turn.
    const activeAfterMarker = definite.some(value => value === "running" || value === "compacting" || value === "waiting_approval") && !!activeAt && (!summary?.markerAt || activeAt >= summary.markerAt);
    const useRolloutTerminal = rolloutTerminal && !latestTurn && (!activeAfterMarker || sameTurn) && !definite.includes("waiting_approval");
    const terminal = latestTurn?.body.marker ?? (useRolloutTerminal ? status === "error" ? "error" : summary.marker === "turn_aborted" ? "interrupted" : "completed" : undefined);
    const reportedStatus = terminal ? latestTurn?.body.status ?? status
      : definite.includes("waiting_approval") ? "waiting_approval"
      : hookOverride?.status === "waiting_approval" ? "waiting_approval"
      : hookOverride?.status === "idle" ? "idle"
      : definite.includes("compacting") ? "compacting"
      : latestTurn?.body.status === "running" || definite.includes("running") ? "running"
      : definite.at(-1) ?? hookStatus ?? status;
    const terminalAt = terminal ? this.index?.terminalAt(id, latestTurn?.body.turnId ?? summary?.markerTurnId, terminal) ?? latestTurn?.at ?? summary?.markerAt : undefined;
    changed ||= meta.lastTurnMarker !== terminal || meta.lastTurnMarkerAt !== terminalAt;
    meta.lastTurnMarker = terminal;
    meta.lastTurnMarkerAt = terminalAt;
    const failure: SessionError | undefined = reportedStatus === "error" ? latestTurn?.body.error ? { message: latestTurn.body.error, at: terminalAt ?? latestTurn.at } : summary?.lastError ? { ...summary.lastError, at: terminalAt ?? summary.lastError.at } : meta.lastError : undefined;
    if (failure && summary?.lastError && (!latestTurn || sameTurn) && summary.lastError.at < failure.at) {
      failure.acknowledgmentAt = summary.lastError.at;
    }
    const lastError = failure && contextOverflowFailure(failure.message) ? { ...failure, kind: "context_overflow" as const } : failure;
    if (JSON.stringify(meta.lastError) !== JSON.stringify(lastError)) { meta.lastError = lastError; changed = true; }
    const lastActivity = Math.max(summary?.activityMs ?? 0, Date.parse(meta.updatedAt ?? "") || 0,
      Date.parse(meta.lastPromptAt ?? "") || 0, Date.parse(activeAt ?? "") || 0);
    // A turn that keeps appending empty reasoning records is active by timestamp but makes no progress.
    const spinning = (summary?.noProgressRun ?? 0) >= NO_PROGRESS_RUN_LIMIT && Date.now() - (summary?.progressMs ?? 0) >= this.stalledMs;
    // An active turn can still take the answer. Otherwise the question expires by its own age, and a
    // finished `codex exec` run has nobody to answer it.
    const question = this.asyncQuestions.get(id);
    const turnActive = !terminal && (reportedStatus === "running" || reportedStatus === "compacting" || reportedStatus === "waiting_approval");
    const answerable = turnActive || !!question && Date.now() - Date.parse(question.at) < this.questionWindowMs && !(terminal && summary?.source === "exec");
    const questions = answerable ? question?.questions : undefined;
    const awaitingApproval = !!this.control?.pendingApprovals(id).length;
    const stale = !awaitingApproval && !questions &&!terminal && reportedStatus !== "idle" && reportedStatus !== "error" && reportedStatus !== "waiting_approval" && reportedStatus !== "compacting" && summary?.marker === "task_started" && (Date.now() - lastActivity >= this.stalledMs || spinning);
    const staleReason = stale ? spinning ? "spinning" : "inactive" : undefined;
    const nextStatus = stale ? "unknown" : reportedStatus;
    const liveDelta = !!this.attachments.get(id)?.size;
    const control = this.control?.controllable(id) ?? false;
    const loaded = this.control?.loaded(id) ?? false;
    const pendingApprovals = control ? this.control?.pendingApprovals(id) : undefined;
    const pendingAsyncQuestion = questions ? { questions, turnActive, ...(question?.requestId ? { requestId: question.requestId } : {}) } : undefined;
    const effectiveStatus = (pendingAsyncQuestion || pendingApprovals?.length) && nextStatus !== "error" ? "waiting_approval" : nextStatus;
    changed ||= meta.status !== effectiveStatus || meta.loaded !== loaded || meta.capabilities.liveDelta !== liveDelta || meta.capabilities.control !== control || !!meta.stale !== stale || meta.staleReason !== staleReason || JSON.stringify(meta.pendingApprovals) !== JSON.stringify(pendingApprovals) || JSON.stringify(meta.pendingAsyncQuestion) !== JSON.stringify(pendingAsyncQuestion);
    meta.loaded = loaded;
    meta.stale = stale;
    meta.staleReason = staleReason;
    meta.status = effectiveStatus;
    if (meta.capabilities.liveDelta !== liveDelta || meta.capabilities.control !== control) meta.capabilities = { ...this.capabilities, liveDelta, control };
    if (control) meta.pendingApprovals = pendingApprovals;
    else delete meta.pendingApprovals;
    // HubStore merges metadata snapshots, so clearing a question needs an explicit value.
    meta.pendingAsyncQuestion = pendingAsyncQuestion;
    if (changed) this.upsert?.(meta);
    const turnId = latestTurn?.body.turnId ?? summary?.markerTurnId;
    if (this.spinAction === "interrupt" && staleReason === "spinning" && control && !pendingApprovals?.length && turnId) {
      const key = JSON.stringify([id, turnId]);
      if (!this.spinInterrupts.has(key)) {
        // Reserve before the RPC so concurrent refreshes cannot repeat this turn's interrupt.
        this.spinInterrupts.add(key);
        void this.serial(async () => {
          if (!this.active || this.spinAction !== "interrupt" || meta.staleReason !== "spinning" || !this.control?.controllable(id) || this.control.pendingApprovals(id).length) {
            this.spinInterrupts.delete(key);
            return;
          }
          try {
            await this.control.interrupt(id, turnId);
            log.warn("codex", `Automatically interrupted session ${meta.sessionId} turn ${turnId} because it was spinning without visible progress`);
          } catch (error) {
            log.warn("codex", `Automatic interrupt for spinning session ${meta.sessionId} turn ${turnId} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        });
      }
    }
  }

  private async discover(initial: boolean): Promise<void> {
    const index = this.index!;
    const paths = await rolloutPaths(this.sessionsDir);
    const cutoff = Date.now() - this.windowMs;
    const refreshedSessions = new Set<string>();
    for (const path of paths) {
      const previous = this.files.get(path);
      let result;
      try {
        // Older files never enter initial discovery.
        const info = await stat(path);
        if (!previous && info.mtimeMs < cutoff) continue;
        if (previous && info.size === previous.summary.size && (!previous.stamp || info.mtimeMs === previous.stamp.mtimeMs)) {
          if (!refreshedSessions.has(previous.summary.nativeId)) {
            this.refreshMeta(previous.summary.nativeId);
            refreshedSessions.add(previous.summary.nativeId);
          }
          continue;
        }
        if (previous && info.size > previous.summary.size) {
          await this.ingest(previous);
          refreshedSessions.add(previous.summary.nativeId);
          continue;
        }
        const cached = previous?.stamp ? { summary: structuredClone(previous.summary), stamp: previous.stamp } : index.loadSummary(path);
        result = await readRolloutSummary(path, info, cached);
        if (result?.stamp && result !== cached) index.saveSummary(path, result.summary, result.stamp);
      } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      if (!result) continue;
      const { summary, stamp } = result;
      const offset = index.offset(path);
      const file: Rollout = previous ?? { path, summary, tail: new ByteTail(offset <= summary.size ? offset : 0), initialEnd: initial ? summary.completeEnd : 0 };
      if (previous) file.tail = new ByteTail();
      file.summary = summary; file.stamp = stamp; this.files.set(path, file);
      const sessionFiles = this.sessionFiles.get(summary.nativeId) ?? new Set<Rollout>();
      sessionFiles.add(file);
      this.sessionFiles.set(summary.nativeId, sessionFiles);
      const meta = this.ensureMeta(summary.nativeId);
      meta.cwd = summary.cwd ?? meta.cwd; meta.title ||= summary.title; meta.startedAt ||= summary.startedAt;
      this.refreshMeta(summary.nativeId, true);
      refreshedSessions.add(summary.nativeId);
      if (!initial) await this.ingest(file);
    }
    await this.readHooks(initial);
  }

  private async readHooks(initial: boolean): Promise<void> {
    const updatedHooks = await this.hookSpool?.poll() ?? new Set<string>();
    for (const record of this.hookSpool?.drainEvents() ?? []) this.processHookEvent(record);
    void this.refreshHookHealth();
    for (const state of this.hookSpool?.states.values() ?? []) {
      const existing = this.metas.has(state.nativeId);
      const meta = this.ensureMeta(state.nativeId);
      let changed = !existing;
      if (!meta.cwd && state.cwd) { meta.cwd = state.cwd; changed = true; }
      if (!meta.title && state.title) { meta.title = state.title; changed = true; }
      if (!meta.startedAt && state.startedAt) { meta.startedAt = state.startedAt; changed = true; }
      let transcriptDiscovered = false;
      if (state.transcriptPath && !this.files.has(state.transcriptPath)) {
        try {
          const [root, path] = await Promise.all([realpath(this.sessionsDir), realpath(state.transcriptPath)]);
          const child = relative(root, path);
          if (child && !isAbsolute(child) && child !== ".." && !child.startsWith("..\\") && !child.startsWith("../") && path.endsWith(".jsonl") && !this.files.has(path)) {
            const info = await stat(path);
            const result = info.isFile() ? await readRolloutSummary(path, info) : undefined;
            if (result?.summary.nativeId === state.nativeId) {
              const { summary, stamp } = result;
              const offset = this.index!.offset(path);
              const file: Rollout = { path, summary, stamp, tail: new ByteTail(offset <= summary.size ? offset : 0), initialEnd: initial ? summary.completeEnd : 0 };
              this.files.set(path, file);
              const sessionFiles = this.sessionFiles.get(state.nativeId) ?? new Set<Rollout>();
              sessionFiles.add(file);
              this.sessionFiles.set(state.nativeId, sessionFiles);
              if (stamp) this.index!.saveSummary(path, summary, stamp);
              transcriptDiscovered = true;
              if (!initial) await this.ingest(file);
            }
          }
        } catch (error) { if (!["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
      }
      const expiredHookStatus = !!state.statusAt && Date.now() - Date.parse(state.statusAt) >= this.runningWindowMs &&
        this.hookFreshnessRefreshedAt.get(state.nativeId) !== state.statusAt;
      if (expiredHookStatus) this.hookFreshnessRefreshedAt.set(state.nativeId, state.statusAt!);
      if (initial || changed || transcriptDiscovered || updatedHooks.has(state.nativeId) || expiredHookStatus) {
        this.refreshMeta(state.nativeId, changed || transcriptDiscovered);
      }
    }
  }

  private async refreshHookHealth(): Promise<void> {
    const lastReceivedAt = this.hookSpool?.lastReceivedAt;
    this.hookHealth.hooks.lastReceivedAt = lastReceivedAt;
    const observer = this.observers.find(candidate => candidate.connected());
    if (!observer) {
      this.hookHealthAt = 0;
      this.hookHealth = { hooks: { state: "unknown", ...(lastReceivedAt ? { lastReceivedAt } : {}) } };
      return;
    }
    if (this.hookHealthRefreshing || Date.now() - this.hookHealthAt < 10_000) return;
    this.hookHealthAt = Date.now();
    this.hookHealthRefreshing = true;
    const cwds = [...new Set([...this.metas.values()].map(meta => meta.cwd).filter((cwd): cwd is string => !!cwd))];
    try {
      this.hookHealth = { hooks: codexHookHealth(await observer.hooksList(cwds), lastReceivedAt) };
    } catch {
      this.hookHealth = { hooks: { state: "unknown", ...(lastReceivedAt ? { lastReceivedAt } : {}) } };
    } finally {
      this.hookHealthRefreshing = false;
    }
  }

  private async ingestSession(id: string): Promise<void> {
    for (const file of this.sessionFiles.get(id) ?? []) await this.ingest(file);
  }

  private async ensureIndexed(id: string): Promise<void> {
    // Keep cold or invalidated histories correct, while letting ordinary paging read the
    // durable index without waiting behind a full directory discovery scan.
    const files = this.sessionFiles.get(id);
    if (!files?.size) return;
    for (const file of files) {
      if (file.tail.readOffset < file.summary.size) {
        await this.serial(() => this.ingestSession(id));
        return;
      }
      try {
        const info = await stat(file.path);
        if (info.size > file.summary.size) {
          await this.serial(() => this.ingestSession(id));
          return;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  private async ingest(file: Rollout): Promise<void> {
    const index = this.index;
    if (!index) return;
    let info;
    try { info = await stat(file.path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const size = info.size;
    // Reading history must not replace activity inferred from record timestamps
    // with Windows' unchanged mtime for an open rollout.
    const id = file.summary.nativeId;
    // Earlier hub versions indexed the parent history copied into a forked subagent.
    if (file.summary.ownStart !== undefined) index.prune(id, file.path, file.summary.ownStart);
    const previousEnd = file.summary.completeEnd;
    await file.tail.drainBatches(file.path, size, (lines, completeOffset) => {
      const events: { event: HubEvent; live: boolean }[] = [];
      let updatedAt = file.summary.updatedAt;
      index.transaction(() => {
        for (const line of lines) {
          const record = line.record;
          const timestamp = string(record.timestamp);
          if (line.end > file.summary.completeEnd && Date.parse(timestamp)) updatedAt = new Date(timestamp).toISOString();
          if (inheritedRecord(file.summary, record, line.start)) continue;
          const mapped = mapRecord(record);
          if (!mapped.length) continue;
          const at = timestamp || updatedAt;
          const key = `file:${file.path}:${line.start}:${digest(JSON.stringify(record))}`;
          for (const [slot, item] of mapped.entries()) {
            const meta = this.ensureMeta(id);
            this.applyTasks(id, item, at);
            // Injected context (AGENTS.md, environment) never names a session. Its text may be clipped,
            // which defeats the closing-tag check that title() relies on.
            if (item.body.type === "message" && item.body.role === "user" && !item.body.injected) {
              const candidate = title(item.body.text);
              if (candidate) meta.title ||= candidate;
            }
            const event = index.append(id, meta.sessionId, at, item, `${key}:${slot}`, { path: file.path, start: line.start, end: line.end, slot });
            if (event) events.push({ event, live: line.end > file.initialEnd });
          }
        }
        index.checkpoint(file.path, completeOffset);
      });
      // Discovery already summarized the original records. A checkpoint can
      // advance past malformed lines too, including at the end of a rollout.
      for (const line of lines) if (line.end > file.summary.completeEnd && !inheritedRecord(file.summary, line.record, line.start)) updateSummary(file.summary, line.record);
      file.summary.completeEnd = Math.max(file.summary.completeEnd, completeOffset);
      for (const { event, live } of events) {
        this.trackAsyncQuestion(id, event, event.ts);
        this.observed?.(event);
        if (live) this.emit?.(event);
      }
    });
    if (size > file.summary.size && file.tail.readOffset === size) {
      file.summary.size = size;
      if (file.stamp) {
        file.stamp = await appendedStamp(file.path, info, file.summary.completeEnd, file.stamp, previousEnd)
          .catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return undefined; });
        if (file.stamp) index.saveSummary(file.path, file.summary, file.stamp);
      }
    }
    this.ensureMeta(id).title ||= file.summary.title;
    this.refreshMeta(id, true);
  }

  private publish(id: string, mapped: MappedEvent, at?: string): void {
    const meta = this.ensureMeta(id);
    const ts = mapped.body.type === "status_changed" && mapped.body.status === "error" ? meta.lastError?.at ?? at ?? new Date().toISOString() : at ?? new Date().toISOString();
    this.applyTasks(id, mapped, ts);
    const body = mapped.body;
    if (body.type === "message_delta" && this.index?.hasAlias(id, `message:${body.itemId}`)) return;
    // Task results carry their status in the alias; a ":running" one still accepts output.
    if (body.type === "tool_call_update" && body.outputDelta !== undefined &&
      ["", ":completed", ":failed", ":killed"].some(suffix => this.index?.hasAlias(id, `tool_result:${body.callId}${suffix}`))) return;
    if (hasSessionContent(body)) meta.empty = false;
    if (mapped.body.type === "message" && mapped.body.role === "user" && !mapped.body.injected) meta.title ||= title(mapped.body.text);
    const event = this.index?.append(id, meta.sessionId, ts, mapped, `observer:${this.epoch}:${this.observerOrdinal++}`);
    if (!event) return;
    this.trackAsyncQuestion(id, event, ts);
    if (!meta.updatedAt || ts > meta.updatedAt) meta.updatedAt = ts;
    this.upsert?.(meta);
    this.observed?.(event);
    this.emit?.(event);
  }

  private trackAsyncQuestion(id: string, event: HubEvent, at: string): void {
    if (event.type === "async_question_resolved") {
      if (at >= (this.asyncQuestions.get(id)?.at ?? "")) this.asyncQuestions.set(id, { at });
      return;
    }
    if (event.type === "tool_call" && /(?:^|[./])request_user_input_async$/.test(event.name) && event.questions?.length && at >= (this.asyncQuestions.get(id)?.at ?? "")) {
      this.asyncQuestions.set(id, { questions: event.questions, at, requestId: `m:${event.callId}` });
      return;
    }
    if (event.type !== "message" || at < (this.asyncQuestions.get(id)?.at ?? "")) return;
    if (event.role === "assistant" && event.questions?.length) this.asyncQuestions.set(id, { questions: event.questions, at, requestId: event.itemId ? `m:${event.itemId}` : `e:${event.seq}` });
    if (event.role === "user" && !event.injected) this.asyncQuestions.set(id, { at });
  }

  private applyTasks(id: string, mapped: MappedEvent, at: string): void {
    const meta = this.ensureMeta(id);
    for (const update of mapped.taskUpdates ?? []) {
      if (!appliesTo(meta.tasks, update)) continue;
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

  private linkChild(id: string, parent?: string, agentRole?: string): void {
    if (!parent || parent === id) return;
    const meta = this.ensureMeta(id);
    meta.parentSessionId = `${this.machine}:codex:${parent}`;
    meta.subagentOf = meta.parentSessionId;
    const task = this.metas.get(parent)?.tasks?.find(task => task.id === id);
    if (task && agentRole) task.agentType = agentRole;
  }
}

export function createSource({ machine, options }: SourceContext): AgentSource {
  return new CodexSource(machine, options as CodexSourceOptions);
}
