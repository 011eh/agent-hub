import { watch } from "node:fs";
import type { FSWatcher, Stats } from "node:fs";
import { mkdir, readdir, rename, stat, open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { agenthubHome } from "../../home.ts";
import { basename, dirname, join, resolve, sep } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AgentSource, CompactionReference, HubEvent, Page, AccountLimits, RateLimitWindow, ClaudeHealth, SessionContext, SessionMeta, SessionStatus, SessionError, TurnMarker, TurnResult, SourceSettings, PendingApproval, ControlStartRequest, ControlSettings, ApprovalAnswers, ApprovalDecision } from "../../model/index.ts";
import type { SourceContext } from "../index.ts";
import { apiError, boundedRaw, clipped, compactionReferences, exportToolOutput, followCompaction, hasConversationContent, inCompaction, interrupted, object, promptHookReply, realPrompt, startsTurn, storedEvent, string, taskNotificationOnly, textContent, transcriptEvents, turnPrompt, userPrompt, toolTitle } from "./mapping.ts";
import { hasSessionContent } from "../../model/session.ts";
import type { CompactionChain, EventBody, RecordValue } from "./mapping.ts";
import { readBatch } from "./tail.ts";
import { readMetadata } from "./metadata.ts";
import { addContextText, claudeCache, claudeUsage, contextText, estimateContext, contextUsage, contextWindow, record, sameClaudeInput, tokens, type ContextText } from "../context.ts";
import { accountLimits, claudeDetails, claudeProvider, detailString, mergeDetails, number } from "../details.ts";
import { ClaudeControl, type ClaudeControlOptions, type CompactionChange } from "./control.ts";
import { claudeDefaults, claudeEnvironment, claudeHookInstalled, permissionMode } from "./settings.ts";
import { ClaudeTerminals, type ClaudeTerminalOptions } from "../terminal.ts";
import { claudeCommands } from "./commands.ts";
import { trackTasks, type TaskTracking } from "./tasks.ts";
import { updateTask } from "../../model/tasks.ts";
import { readTaskOutput } from "./taskOutput.ts";
import { approvalQuestions, questionTool } from "../../model/questions.ts";
import { toolAttachmentReferences } from "../attachments.ts";

export interface ClaudeOptions {
  homeDir?: string;
  processStarts?: ClaudeTerminalOptions["processStarts"];
  projectsRoot?: string;
  settingsPath?: string;
  dataDir?: string;
  spoolPath?: string;
  initialWindowDays?: number;
  pollIntervalMs?: number;
  runningWindowMs?: number;
  maxSpoolBytes?: number;
  contextWindows?: Record<string, number>;
  command?: string;
  idleMinutes?: number;
  deepseekSettingsFile?: string;
  launch?: ClaudeControlOptions["launch"];
}
interface SessionState extends TaskTracking {
  meta: SessionMeta;
  seq: number;
  titleKind?: "prompt" | "native";
  lastConversation?: string;
  stopReason?: string;
  pending: string[];
  lastWrite: number;
  lastConversationAt?: number;
  hookAt: number;
  lastHookReceivedAt?: string;
  terminalEndedAt?: number;
  terminalStartedAt?: number;
  hookStatus?: SessionStatus;
  error?: SessionError;
  errorStateAt?: number;
  transcriptPath?: string;
  model?: string;
  contextWindow?: number;
  compactedAt?: string;
  compaction?: { callId: string; startedAt: string; endedAt?: string; status: CompactionChange["status"]; boundaryId?: string };
  contextText?: ContextText;
  contextOffset?: number;
  compactionChain?: CompactionChain;
  /** 在摘要与引用关联之前已索引的压缩记录，已根据转录补全。 */
  compactionsLinked?: boolean;
}
interface TailState { path: string; identity: string; offset: number; size: number; mtime: number; head: string; headBytes: number; generation: number; retiredAt?: number; lazy?: boolean; nativeId?: string }
interface ExportLocation { path: string; start: number; end: number; hash: string }

function positive(value: unknown, fallback: number, name: string, allowZero = false): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) throw new Error(`Invalid Claude option ${name}`);
  return value;
}
function timestamp(value: unknown, fallback: number): string {
  const parsed = Date.parse(string(value));
  return new Date(Number.isFinite(parsed) ? parsed : fallback).toISOString();
}
function absent(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }

/**
 * A terminal's statusLine repeats the limits of its own last response, so an idle one reports old values.
 * Usage only grows within a window: keep the newer window and the higher value.
 */
function freshLimits(previous: AccountLimits | undefined, next: AccountLimits): AccountLimits {
  let stale = false;
  const pick = (old: RateLimitWindow | undefined, value: RateLimitWindow | undefined) => {
    if (!old?.resetsAt || !value?.resetsAt) return value ?? old;
    const later = Date.parse(value.resetsAt) - Date.parse(old.resetsAt);
    if (later > 60_000 || later >= -60_000 && value.usedPercent >= old.usedPercent) return value;
    stale = true;
    return old;
  };
  const primary = pick(previous?.primary, next.primary), secondary = pick(previous?.secondary, next.secondary);
  return { ...next, primary, secondary, ...(stale ? { updatedAt: previous!.updatedAt } : {}) };
}

export class ClaudeSource implements AgentSource {
  readonly kind = "claude";
  readonly durableHistory = true;
  readonly capabilities = { liveDelta: false, status: true, control: true };
  readonly control: ClaudeControl;
  readonly options: Required<Omit<ClaudeOptions, "launch" | "processStarts" | "deepseekSettingsFile">>;
  private terminals: ClaudeTerminals;
  private terminalPollAt = 0;
  private machine: string;
  private limits?: AccountLimits;
  private hooksInstalled?: boolean;
  private provider: { id?: string; host?: string } = { id: "anthropic" };
  accountLimits() { return this.limits && structuredClone(this.limits); }
  diagnostics(): ClaudeHealth {
    let lastHookReceivedAt: string | undefined;
    const sessions: ClaudeHealth["sessions"] = [];
    for (const state of this.sessions.values()) {
      if (state.lastHookReceivedAt && (!lastHookReceivedAt || state.lastHookReceivedAt > lastHookReceivedAt)) lastHookReceivedAt = state.lastHookReceivedAt;
      const { sessionId, nativeId, title, terminal } = state.meta;
      const status = this.control.status(nativeId) ?? state.meta.status;
      const terminalOpen = terminal?.state === "open";
      const loaded = this.control.loaded(nativeId);
      if (status === "running" || status === "waiting_approval" || status === "compacting" || terminalOpen || loaded) sessions.push({ sessionId, title, status, terminalOpen, loaded });
    }
    return { hooks: { installed: this.hooksInstalled, lastReceivedAt: lastHookReceivedAt }, sessions };
  }
  private db?: DatabaseSync;
  private statements = new Map<string, StatementSync>();
  private sessions = new Map<string, SessionState>();
  private tails = new Map<string, TailState>();
  private timer?: ReturnType<typeof setInterval>;
  private watchers: FSWatcher[] = [];
  private emit: (event: HubEvent) => void = () => {};
  private upsert?: (meta: SessionMeta) => void;
  private pending = Promise.resolve();
  private active = false;
  private queued = false;
  private outgoing: HubEvent[] = [];
  private observed?: (event: HubEvent) => void;
  private observedBatch: HubEvent[] = [];
  private transactionSessions?: Set<SessionState>;
  observeEvents(listener: (event: HubEvent) => void): void { this.observed = listener; }
  /** New context windows apply to the next usage report of each session. */
  configure(settings: SourceSettings): void { this.options.contextWindows = { ...settings.contextWindows }; if (settings.claudeIdleMinutes !== undefined) this.control.configure({ idleMinutes: settings.claudeIdleMinutes }); }
  private lastError?: unknown;
  private discovering = false;
  private initialEnds = new Map<string, number>();
  private summarized = new Set<string>();
  private replaying = false;

  constructor(machine: string, options: ClaudeOptions = {}) {
    this.machine = machine;
    const homeDir = resolve(options.homeDir ?? (process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")));
    this.terminals = new ClaudeTerminals({ homeDir, processStarts: options.processStarts });
    this.options = {
      homeDir,
      settingsPath: resolve(options.settingsPath ?? join(homeDir, "settings.json")),
      projectsRoot: resolve(options.projectsRoot ?? join(homeDir, "projects")),
      dataDir: resolve(options.dataDir ?? "data"),
      spoolPath: resolve(options.spoolPath ?? join(agenthubHome(), "spool", "claude-hooks.jsonl")),
      initialWindowDays: positive(options.initialWindowDays, 7, "initialWindowDays", true),
      pollIntervalMs: positive(options.pollIntervalMs, 2000, "pollIntervalMs"),
      runningWindowMs: positive(options.runningWindowMs, 15_000, "runningWindowMs"),
      maxSpoolBytes: positive(options.maxSpoolBytes, 8 * 1024 * 1024, "maxSpoolBytes"),
      contextWindows: options.contextWindows ?? {},
      command: options.command ?? "claude",
      idleMinutes: positive(options.idleMinutes, 30, "idleMinutes"),
    };
    this.control = new ClaudeControl({ command: this.options.command, idleMinutes: this.options.idleMinutes, launch: options.launch, deepseekSettingsFile: options.deepseekSettingsFile,
      turnStarted: (id, at) => this.controlWork(() => {
        const state = this.session(id);
        if (!state.meta.lastTurnStartedAt || at > state.meta.lastTurnStartedAt) state.meta.lastTurnStartedAt = at;
        this.save(state);
        this.upsert?.(state.meta);
      }),
      lookup: id => {
        const state = this.sessions.get(id);
        return state && { cwd: state.meta.cwd, status: state.meta.status, transcriptPath: state.transcriptPath, controlSettings: state.meta.controlSettings };
      }, refreshTerminal: id => this.refreshTerminal(id), forked: (id, path, cwd, settings) => this.controlForked(id, path, cwd, settings), approval: (id, approval) => this.controlApproval(id, approval), hookReply: (id, reply, input) => this.controlHookReply(id, reply, input), approvalResolved: (id, requestId, decision, answers, notes) => this.controlApprovalResolved(id, requestId, decision, answers, notes), changed: (id, request, status, compactError, result, compaction) => this.controlChanged(id, request, status, compactError, result, compaction), usage: (id, usage) => this.controlUsage(id, usage), limits: value => this.controlLimits(value) });
    this.control.commands = (cwd, id) => claudeCommands(this.options.homeDir, cwd, this.control.slashCommands(id));
    this.control.defaults = async (cwd, id) => {
      const defaults = await claudeDefaults(this.options.homeDir, this.options.settingsPath, cwd, claudeEnvironment());
      const state = id ? this.sessions.get(id) : undefined;
      return { ...defaults, ...(state?.model ? { model: state.model } : {}), ...(id ? this.control.effectiveSettings(id) : {}) };
    };
    this.control.models = async () => [
      { id: "sonnet", label: "Sonnet", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "opus", label: "Opus", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "haiku", label: "Haiku" },
    ];
  }

  private controlWork(work: () => void): void {
    const next = this.pending.then(() => { if (this.active) work(); });
    this.pending = next.catch(error => { this.lastError = error; });
  }
  private async controlForked(id: string, path: string, cwd: string, settings: ControlSettings): Promise<void> {
    const next = this.pending.then(async () => {
      if (!this.active) return;
      await this.tail(path, false, id);
      const state = this.session(id);
      state.meta.cwd ||= cwd;
      // 没有这些设置，分叉会话的下一个回合会丢失 DeepSeek 配置并回退到默认模型。
      state.meta.controlSettings = settings;
      state.meta.status = "idle";
      // 分叉文件由 hub 刚写出，并没有回合在运行。不这样标记的话，状态轮询会因为文件刚被写入
      // 而在 runningWindowMs 内把它判为 running，回退后立刻发送的消息会被拒绝。
      state.lastConversation = "assistant";
      state.stopReason = "end_turn";
      state.pending = [];
      this.save(state);
      this.upsert?.(state.meta);
    });
    this.pending = next.catch(error => { this.lastError = error; });
    await next;
  }
  private controlChanged(nativeId: string, request: ControlStartRequest, status: SessionStatus, compactError?: string, result?: TurnResult, compaction?: CompactionChange): void {
    const receivedAt = new Date().toISOString();
    this.controlWork(() => {
      const state = this.session(nativeId);
      const apply = () => {
        state.meta.cwd ||= request.cwd;
        state.meta.title ||= request.prompt.replace(/\s+/g, " ").slice(0, 160);
        state.meta.startedAt ||= new Date().toISOString();
        state.meta.updatedAt = new Date().toISOString();
        state.meta.status = status;
        if (result) {
          state.meta.lastTurnMarker = result.outcome === "failed" ? "error" : result.outcome;
          state.meta.lastTurnMarkerAt = state.meta.lastTurnMarkerAt && (!state.meta.lastPromptAt || state.meta.lastTurnMarkerAt >= state.meta.lastPromptAt) ? state.meta.lastTurnMarkerAt : state.meta.updatedAt;
          this.setError(state, result.outcome === "failed" ? result.error || "Turn failed" : undefined, state.meta.updatedAt);
        } else if (status === "running") {
          state.meta.lastTurnMarker = undefined;
          state.meta.lastTurnMarkerAt = undefined;
          if (state.error) this.setError(state, undefined, state.meta.updatedAt);
        }
        if (compactError !== undefined) state.meta.compactError = compactError || undefined;
        else if (status === "running") state.meta.compactError = undefined;
        if (compaction) this.controlCompaction(state, compaction, receivedAt, compactError || result?.error);
        const { model, effort, permissionMode, profile } = request;
        state.meta.controlSettings = { model, effort, permissionMode, profile };
        this.save(state);
      };
      if (compaction) this.transaction(apply);
      else {
        apply();
        this.upsert?.(state.meta);
      }
    });
  }

  private controlCompaction(state: SessionState, change: CompactionChange, at: string, error?: string): void {
    let current = state.compaction;
    if (!current || change.status === "running" && current.status !== "running") {
      const callId = `compaction:control:${randomUUID()}`;
      current = state.compaction = { callId, startedAt: at, status: "running" };
      this.event(state, `${callId}:call`, at, { type: "tool_call", callId, name: "context_compaction", compaction: change.metadata ?? {} });
    }
    if (change.status === "running" || current.boundaryId) return;
    if (current.status === change.status && !Object.keys(change.metadata ?? {}).length) return;
    current.endedAt ??= at;
    const durationMs = Math.max(0, Date.parse(current.endedAt) - Date.parse(current.startedAt));
    current.status = change.status;
    const event: EventBody = { type: "tool_call_update", callId: current.callId, status: change.status,
      compaction: { durationMs, ...change.metadata },
      ...(change.status === "failed" && error ? { output: clipped(error, 8_000) } : {}) };
    this.event(state, `${current.callId}:result:${change.status}${change.metadata ? ":metadata" : ""}`, at, event);
  }
  /** Hub-started `claude -p` children report no statusline; their stream-json result carries the model and context window. */
  private controlUsage(nativeId: string, usage: { model?: string; contextWindow?: number }): void {
    this.controlWork(() => {
      const state = this.sessions.get(nativeId);
      if (!state) return;
      if (usage.model) state.model = usage.model;
      if (!usage.contextWindow || state.contextWindow === usage.contextWindow && state.meta.context?.window === usage.contextWindow) return;
      state.contextWindow = usage.contextWindow;
      if (state.meta.context) state.meta.context = { ...state.meta.context, window: usage.contextWindow };
      this.save(state); this.upsert?.(state.meta);
    });
  }
  /** `get_usage` reports `utilization` and ISO reset times; the statusline shape uses `used_percentage` and epoch seconds. */
  private controlLimits(value: Record<string, unknown>): void {
    const window = (input: unknown) => {
      const limit = record(input), reset = Date.parse(String(limit.resets_at));
      return { used_percentage: limit.utilization, ...(Number.isFinite(reset) ? { resets_at: Math.floor(reset / 1000) } : {}) };
    };
    this.controlWork(() => {
      if (!this.active) return;
      const limits = accountLimits({ five_hour: window(value.five_hour), seven_day: window(value.seven_day) }, this.machine, this.kind, new Date().toISOString());
      if (limits.primary || limits.secondary) this.saveLimits(limits);
    });
  }
  private saveLimits(limits: AccountLimits): void {
    this.limits = limits;
    this.prepare("INSERT OR REPLACE INTO account_limits VALUES (1, ?)").run(JSON.stringify(limits));
  }
  private controlApproval(nativeId: string, approval: PendingApproval): void {
    this.controlWork(() => {
      if (!this.active) return;
      const state = this.session(nativeId);
      this.transaction(() => {
        this.event(state, `control-approval:${approval.requestId}`, approval.at, { type: "approval_request", requestId: approval.requestId, callId: approval.callId, text: approval.text, details: approval.details, options: approval.options, questions: approval.questions });
        this.save(state);
      });
    });
  }
  private controlHookReply(nativeId: string, reply: { id: string; text: string; prompt?: string }, input?: { uuid: string; content: unknown }): void {
    const at = new Date().toISOString();
    this.controlWork(() => {
      const state = this.session(nativeId);
      this.transaction(() => {
        const knownHook = this.prepare("SELECT 1 FROM events WHERE session=? AND key=?").get(nativeId, `hook:${reply.id}`);
        const submitted = input ?? (reply.prompt !== undefined ? { uuid: `hook-input:${reply.id}`, content: reply.prompt } : undefined);
        if (!knownHook && submitted) for (const item of transcriptEvents({ type: "user", uuid: submitted.uuid, message: { content: submitted.content } })) {
          this.event(state, `${submitted.uuid}:${item.key}`, at, item.body);
        }
        this.event(state, `hook:${reply.id}`, at, { type: "message", role: "system", text: clipped(reply.text), itemId: `hook:${reply.id}` });
        state.meta.empty = false;
        state.meta.updatedAt = at;
        this.save(state);
      });
    });
  }
  private controlApprovalResolved(nativeId: string, requestId: string, decision?: ApprovalDecision, answers?: ApprovalAnswers, notes?: ApprovalAnswers): void {
    this.controlWork(() => {
      if (!this.active) return;
      const state = this.session(nativeId);
      this.transaction(() => {
        this.event(state, `control-approval-resolved:${requestId}`, new Date().toISOString(), { type: "approval_resolved", requestId, decision, answers, notes });
        this.save(state);
      });
    });
  }

  private updateContext(state: SessionState, usage: unknown, at: string, source: SessionContext["source"], requestId?: string): void {
    const used = claudeUsage(usage);
    if (used === undefined || state.compactedAt && at < state.compactedAt) return;
    const window = state.contextWindow ?? contextWindow(state.model, this.options.contextWindows);
    const previous = state.meta.context;
    const categories = contextUsage(usage);
    const repeatedStatusline = source === "claude_statusline" && previous !== undefined && sameClaudeInput(previous.usage, categories);
    const cache = repeatedStatusline ? previous.cache ?? claudeCache(usage, previous.updatedAt)
      : claudeCache(usage, at, previous?.cache, requestId);
    const value: SessionContext = estimateContext({ used, usage: categories, ...(cache ? { cache } : {}), updatedAt: at, source, ...(window ? { window } : {}) }, state.contextText);
    if (!previous || at >= previous.updatedAt) state.meta.context = value;
    else if (source === "claude_transcript" && cache && (!previous.cache || cache.updatedAt >= previous.cache.updatedAt ||
      previous.source === "claude_statusline" && sameClaudeInput(previous.usage, categories) &&
      (!previous.cache.requestId || previous.cache.requestId === requestId))) previous.cache = cache;
  }

  async reportContext(payload: unknown): Promise<SessionMeta | undefined> {
    const value = record(payload);
    const id = typeof value.session_id === "string" ? value.session_id : "";
    if (!id.trim() || id.length > 256) return undefined;
    const at = new Date().toISOString();
    const details = claudeDetails(value, at);
    const window = record(value.context_window);
    const size = typeof window.context_window_size === "number" && window.context_window_size > 0 ? number(window.context_window_size) : undefined;
    const usage = window.current_usage;
    const validUsage = claudeUsage(usage) !== undefined;
    const percent = number(window.used_percentage, 100, false);
    const contextValid = !!size && (validUsage || usage === null || percent !== undefined);
    const cwd = detailString(record(value.workspace).current_dir ?? value.cwd ?? record(value.workspace).project_dir);
    if (!details && !contextValid && !cwd && value.rate_limits === undefined) return undefined;
    const task = this.pending.then(() => {
      if (!this.active) return undefined;
      const state = this.sessions.get(id);
      if (!state) return undefined;
      state.model = detailString(record(value.model).id) || state.model;
      if (details) state.meta.details = mergeDetails(state.meta.details, { ...details, provider: this.provider });
      if (cwd) state.meta.cwd = cwd;
      if (contextValid) {
        state.contextWindow = size;
        if (usage === null) { state.meta.context = undefined; state.compactedAt = at; state.contextText = contextText(at); }
        else if (validUsage) this.updateContext(state, usage, at, "claude_statusline");
        else state.meta.context = { used: Math.round(size! * percent! / 100), window: size, updatedAt: at, source: "claude_statusline" };
        if (state.meta.context) state.meta.context.window = size;
      }
      if (value.rate_limits !== undefined) {
        this.saveLimits(freshLimits(this.limits, accountLimits(value.rate_limits, this.machine, this.kind, at)));
      }
      this.save(state);
      this.upsert?.(state.meta);
      return structuredClone(state.meta);
    });
    this.pending = task.then(() => {}, () => {});
    return task;
  }

  async start(emit: (event: HubEvent) => void, upsert?: (meta: SessionMeta) => void): Promise<void> {
    if (this.active) return;
    await mkdir(this.options.dataDir, { recursive: true });
    this.db = new DatabaseSync(join(this.options.dataDir, "claude.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS account_limits (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tails (path TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (session TEXT NOT NULL, uuid TEXT NOT NULL, PRIMARY KEY(session, uuid));
      CREATE TABLE IF NOT EXISTS events (session TEXT NOT NULL, seq INTEGER NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(session, seq), UNIQUE(session, key));
      DELETE FROM events WHERE key LIKE 'heuristic:%';
    `);
    // Store each normalized event and its per-session sequence once. Numeric
    // Hub cursors then remain stable after a process restart or file replay.
    this.restoreState();
    this.provider = await claudeProvider(this.options.settingsPath);
    this.hooksInstalled = await claudeHookInstalled(this.options.settingsPath);
    this.emit = emit;
    this.upsert = upsert;
    this.active = true;
    try {
      for (const state of this.sessions.values()) this.save(state);
      this.discovering = true;
      this.summarized.clear();
      this.initialEnds.clear();
      await this.refresh();
      this.discovering = false;
      this.addWatcher(this.options.projectsRoot);
      this.addWatcher(dirname(this.options.spoolPath));
      this.timer = setInterval(() => this.schedule(), this.options.pollIntervalMs);
      this.timer.unref();
    } catch (error) { await this.stop(); throw error; }
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db!.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private restoreState(): void {
    this.sessions.clear();
    this.tails.clear();
    const limits = this.prepare("SELECT body FROM account_limits WHERE id=1").get();
    this.limits = limits ? JSON.parse(limits.body as string) as AccountLimits : undefined;
    for (const row of this.prepare("SELECT body FROM sessions").all()) {
      const state = JSON.parse(row.body as string) as SessionState;
      if (state.meta.machine !== this.machine) {
        const prefix = `${state.meta.machine}:`;
        const remap = (id: string) => id.startsWith(prefix) ? `${this.machine}:${id.slice(prefix.length)}` : id;
        state.meta.previousSessionId = state.meta.sessionId;
        state.meta.sessionId = `${this.machine}:claude:${state.meta.nativeId}`;
        state.meta.machine = this.machine;
        for (const key of ["parentSessionId", "subagentOf"] as const) if (state.meta[key]) state.meta[key] = remap(state.meta[key]);
        for (const task of state.meta.tasks ?? []) if (task.childSessionId) task.childSessionId = remap(task.childSessionId);
      }
      state.meta.loaded = false;
      if (state.meta.empty === undefined) {
        state.meta.empty = true;
        for (const row of this.prepare("SELECT body FROM events WHERE session=? ORDER BY seq").iterate(state.meta.nativeId)) {
          const event = storedEvent(JSON.parse(row.body as string) as HubEvent);
          const content = event.type === "message" ? hasConversationContent({ type: event.role, message: { content: event.text } }) && !event.injected : hasSessionContent(event);
          if (content) { state.meta.empty = false; break; }
        }
      }
      this.sessions.set(state.meta.nativeId, state);
    }
    for (const row of this.prepare("SELECT body FROM tails").all()) {
      const tail = JSON.parse(row.body as string) as TailState;
      this.tails.set(tail.path, tail);
    }
  }

  private addWatcher(path: string): void {
    try {
      const watcher = watch(path, { recursive: true, persistent: false }, () => this.schedule());
      watcher.on("error", () => watcher.close());
      this.watchers.push(watcher);
    } catch { /* Polling also discovers roots created after startup. */ }
  }

  private schedule(): void {
    if (!this.active || this.queued) return;
    this.queued = true;
    void this.refresh().catch(error => { this.lastError = error; }).finally(() => { this.queued = false; });
  }

  // Public for deterministic embedding and tests. All scans are serialized.
  async refresh(): Promise<void> {
    const next = this.pending.then(async () => {
      if (!this.active) return;
      await this.scan();
      this.lastError = undefined;
    });
    this.pending = next.catch(() => {});
    return next;
  }

  async stop(): Promise<void> {
    this.active = false;
    await this.control.stop();
    clearInterval(this.timer);
    this.timer = undefined;
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
    await this.pending;
    this.statements.clear();
    this.db?.close();
    this.db = undefined;
    this.upsert = undefined;
  }

  async listSessions(): Promise<SessionMeta[]> {
    await this.pending;
    if (this.lastError) throw this.lastError;
    // After stop() the database is closed; a late refresh must not touch it.
    if (this.active && this.db && Date.now() - this.terminalPollAt >= 5000) {
      this.terminalPollAt = Date.now();
      await this.pollTerminals([...this.sessions.values()].filter(state => Date.parse(state.meta.updatedAt ?? "") >= Date.now() - 7 * 86400_000).map(state => state.meta.nativeId));
    }
    return [...this.sessions.values()].map(state => structuredClone(state.meta));
  }

  async refreshTerminal(nativeId: string) {
    await this.pending;
    await this.pollTerminals([nativeId]);
    return this.sessions.get(nativeId)?.meta.terminal;
  }
  private async pollTerminals(ids: string[]): Promise<void> {
    const db = this.db;
    if (!this.active || !db) return;
    const external = ids.filter(id => !this.control.owns(id));
    const ended = new Map([...this.sessions].map(([id, state]) => [id, (state.terminalEndedAt ?? 0) >= (state.terminalStartedAt ?? 0) ? state.terminalEndedAt ?? 0 : 0]));
    const terminals = await this.terminals.check(external, ended, this.control.childPids());
    if (!this.active || this.db !== db) return;
    const now = Date.now();
    this.transaction(() => {
      for (const id of ids) {
        const state = this.sessions.get(id);
        if (!state) continue;
        state.meta.terminal = terminals.get(id);
        const terminal = state.meta.terminal;
        if (terminal?.state === "closed" || terminal?.state === "open" && !terminal.busy) {
          this.closeTasks(state, new Date(now).toISOString());
          this.endOrphanedTurn(state, id, now);
        }
        this.save(state);
      }
    });
  }
  /**
   * A killed terminal sends neither Stop nor SessionEnd, so its last hook status would stay running.
   * Once the terminal no longer holds an active turn and nothing has been written for the running window, the turn is over.
   * The marker is dated at the last activity so the session keeps its place in the list.
   */
  private endOrphanedTurn(state: SessionState, id: string, now: number): void {
    if (this.control.owns(id) || state.error) return;
    if (state.hookStatus !== "running" && state.hookStatus !== "waiting_approval") return;
    if (state.hookAt < (state.lastConversationAt ?? 0)) return;
    const at = Math.max(state.hookAt, state.lastWrite ?? 0);
    if (now - at <= this.options.runningWindowMs) return;
    state.hookAt = at;
    state.hookStatus = "idle";
    state.pending = [];
    this.status(state, "idle", new Date(at).toISOString(), `terminal-closed:${at}`, undefined, "interrupted");
  }

  async readEvents(nativeSessionId: string, since = 0, limit = 100): Promise<Page<HubEvent>> {
    if (!Number.isSafeInteger(since) || since < 0) throw new RangeError("since must be a nonnegative integer");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    await this.ensureHistory(nativeSessionId);
    limit = Math.min(limit, 500);
    const rows = this.prepare("SELECT body FROM events WHERE session=? AND seq>? ORDER BY seq LIMIT ?").all(nativeSessionId, since, limit + 1);
    const launchTools = this.sessions.get(nativeSessionId)?.taskLaunchTools;
    const items = rows.slice(0, limit).map(row => storedEvent({ ...JSON.parse(row.body as string) as HubEvent, sessionId: `${this.machine}:claude:${nativeSessionId}` }, launchTools));
    return { items, nextCursor: items.at(-1)?.seq ?? since, hasMore: rows.length > limit };
  }

  async readBefore(nativeSessionId: string, before: number, limit = 100): Promise<Page<HubEvent>> {
    if (!Number.isSafeInteger(before) || before < 0) throw new RangeError("before must be a nonnegative integer");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    limit = Math.min(limit, 500);
    await this.ensureHistory(nativeSessionId);
    const rows = this.prepare("SELECT body FROM events WHERE session=? AND seq<? ORDER BY seq DESC LIMIT ?").all(nativeSessionId, before, limit + 1);
    const launchTools = this.sessions.get(nativeSessionId)?.taskLaunchTools;
    const items = rows.slice(0, limit).reverse().map(row => storedEvent({ ...JSON.parse(row.body as string) as HubEvent, sessionId: `${this.machine}:claude:${nativeSessionId}` }, launchTools));
    return { items, nextCursor: items[0]?.seq ?? before, hasMore: rows.length > limit };
  }

  async *exportEvents(nativeId: string, signal: AbortSignal): AsyncGenerator<HubEvent> {
    await this.ensureHistory(nativeId);
    const state = this.sessions.get(nativeId);
    if (!state) return;
    const end = state.seq;
    const locations = await this.exportLocations(state, signal);
    let since = 0;
    while (since < end) {
      signal.throwIfAborted();
      const rows = this.prepare("SELECT seq, key, body FROM events WHERE session=? AND seq>? AND seq<=? ORDER BY seq LIMIT 16").all(nativeId, since, end);
      if (!rows.length) break;
      for (const row of rows) {
        signal.throwIfAborted();
        since = Number(row.seq);
        const event = storedEvent({ ...JSON.parse(row.body as string) as HubEvent, sessionId: state.meta.sessionId }, state.taskLaunchTools);
        const key = row.key as string;
        const location = locations.get(key);
        let original = object(event.raw);
        if (location) {
          try {
            const batch = await readBatch(location.path, location.start, 1);
            const line = batch.lines[0];
            if (line?.end === location.end && this.exportHash(line.value) === location.hash) original = line.value;
          } catch (error) {
            if (!absent(error)) throw error;
          }
        }
        const { raw: _raw, ...exportEvent } = this.exportEvent(event, original, key);
        yield exportEvent;
      }
    }
  }

  private exportHash(record: RecordValue): string {
    return createHash("sha256").update(JSON.stringify(record)).digest("hex");
  }

  private async exportLocations(state: SessionState, signal: AbortSignal): Promise<Map<string, ExportLocation>> {
    const locations = new Map<string, ExportLocation>();
    // The legacy event cache stores keys and bounded records without byte locations.
    const { nativeId } = state.meta;
    const parent = state.meta.subagentOf && this.sessions.get(nativeId.slice(0, nativeId.lastIndexOf(":agent:")));
    const owner = parent || state;
    const paths = new Set([...this.tails.values()].filter(tail => tail.nativeId === owner.meta.nativeId ||
      !parent && (tail.path === this.options.spoolPath || tail.path.startsWith(this.options.spoolPath + ".rotated-"))).map(tail => tail.path));
    if (owner.transcriptPath) paths.add(owner.transcriptPath);
    for (const path of paths) {
      const hook = path === this.options.spoolPath || path.startsWith(this.options.spoolPath + ".rotated-");
      const subagent = path.includes(`${sep}subagents${sep}`) || basename(path).startsWith("agent-");
      let offset = 0;
      const tail = this.tails.get(path);
      const end = tail?.offset ?? (await stat(path).catch(error => { if (!absent(error)) throw error; }))?.size ?? 0;
      const streamKey = tail && createHash("sha256").update(`${tail.identity}:${tail.head}:${tail.generation}`).digest("hex").slice(0, 24);
      try {
        while (offset < end) {
          signal.throwIfAborted();
          const batch = await readBatch(path, offset);
          if (batch.offset === offset) break;
          offset = batch.offset;
          for (const line of batch.lines) {
            if (line.end > end) break;
            const record = line.value;
            const add = (key: string) => {
              if (locations.size < 100_000 && !locations.has(key)) {
                locations.set(key, { path, start: line.start, end: line.end, hash: this.exportHash(record) });
              }
            };
            if (hook) {
              if (record.session_id !== nativeId) continue;
              const event = record.hook_event_name;
              const callId = string(record.tool_use_id);
              if (event === "PreToolUse" && callId && object(boundedRaw(record.tool_input)).truncated === true) add(`tool:${callId}`);
              if (event === "PostToolUse" && callId && (JSON.stringify(record.tool_response ?? "").length > 24_000 || toolAttachmentReferences(record.tool_response).length)) {
                for (const status of ["running", "completed", "failed"]) add(`result:${callId}:${status}`);
              }
              if (event === "StopFailure" && streamKey) add(`hook:${streamKey}:${line.start}:status`);
              if (event === "Notification" && streamKey) add(`hook:${streamKey}:${line.start}:approval`);
              continue;
            }
            const sidechain = subagent || record.isSidechain === true;
            const id = sidechain ? `${owner.meta.nativeId}:agent:${string(record.agentId) || (subagent ? basename(path, ".jsonl").replace(/^agent-/, "") : "inline")}` : owner.meta.nativeId;
            if (id !== nativeId || (typeof record.sessionId === "string" && record.sessionId !== owner.meta.nativeId)) continue;
            const uuid = string(record.uuid) || (streamKey && `${streamKey}:${line.start}`);
            const keys: string[] = [];
            const error = apiError(record);
            if (error?.endsWith(" [truncated]") && uuid) keys.push(`${uuid}:error`);
            const hasToolMedia = Array.isArray(object(record.message).content) && (object(record.message).content as unknown[]).some(block => object(block).type === "tool_result" && toolAttachmentReferences(object(block).content).length > 0);
            for (const item of transcriptEvents(record)) {
              const body = item.body;
              if (body.type === "tool_call" && object(body.input).truncated === true ||
                  body.type === "tool_call_update" && (hasToolMedia || body.output?.endsWith(" [truncated]") || body.compaction?.summary?.endsWith(" [truncated]"))) {
                if (uuid) keys.push(sidechain || !/^(tool|result):/.test(item.key) ? `${uuid}:${item.key}` : item.key);
                // Background classifications can differ between hooks and the transcript.
                if (!sidechain && body.type === "tool_call_update" && item.key.startsWith("result:")) {
                  for (const status of ["running", "completed", "failed"]) keys.push(`result:${body.callId}:${status}`);
                }
              }
            }
            for (const key of keys) add(key);
          }
        }
      } catch (error) {
        if (!absent(error)) throw error;
      }
    }
    return locations;
  }

  private exportEvent(event: HubEvent, original: RecordValue, key: string): HubEvent {
    if (event.type === "status_changed" && event.marker === "error") {
      const hookError = original.hook_event_name === "StopFailure"
        ? string(original.last_assistant_message) || string(original.error_details) || string(original.error) || undefined
        : undefined;
      const error = apiError(original, true) ?? hookError;
      return error && clipped(error, 8_000) === event.error ? { ...event, error } : event;
    }
    if (event.type === "approval_request" && original.hook_event_name === "Notification") {
      const text = string(original.message) || string(original.title);
      return clipped(text) === event.text ? { ...event, text } : event;
    }
    if (event.type !== "tool_call" && event.type !== "tool_call_update") return event;
    if (event.type === "tool_call" && original.hook_event_name === "PreToolUse") {
      const input = original.tool_input;
      return JSON.stringify(boundedRaw(input)) === JSON.stringify(event.input) ? { ...event, input } : event;
    }
    if (event.type === "tool_call_update" && original.hook_event_name === "PostToolUse" && original.tool_response !== undefined) {
      const response = original.tool_response;
      const output = typeof response === "string" ? response : Array.isArray(response) ? textContent(response) : JSON.stringify(response);
      return clipped(output) === event.output ? { ...event, output: Array.isArray(response) ? exportToolOutput(response) : output } : event;
    }
    const full = transcriptEvents(original, undefined, true);
    const bounded = transcriptEvents(original);
    for (const [index, item] of full.entries()) {
      const body = item.body;
      if (event.type === "tool_call" && body.type === "tool_call" && event.callId === body.callId &&
          JSON.stringify(event.input) === JSON.stringify(boundedRaw(body.input))) {
        return { ...event, input: body.input, questions: body.questions ?? event.questions };
      }
      if (event.type === "tool_call_update" && body.type === "tool_call_update") {
        if (item.key === "compact:summary" && key.endsWith(":" + item.key) && clipped(body.compaction?.summary ?? "") === event.compaction?.summary) {
          return { ...event, compaction: { ...event.compaction, ...body.compaction } };
        }
        const prior = bounded[index]?.body;
        if (item.key.startsWith("result:") && event.callId === body.callId && prior?.type === "tool_call_update" && prior.output === event.output) {
          return { ...event, output: body.output, questionResponse: body.questionResponse ?? event.questionResponse };
        }
      }
    }
    return event;
  }

  async readTaskOutput(nativeId: string, taskId: string, since = 0, limit = 65536) {
    await this.ensureHistory(nativeId);
    return readTaskOutput(this.sessions.get(nativeId)?.meta.tasks?.find(task => task.id === taskId), taskId, this.options.homeDir, since, limit);
  }

  private ensureHistory(nativeSessionId: string): Promise<void> {
    const task = this.pending.then(() => this.hydrate(nativeSessionId));
    this.pending = task.catch(() => {});
    return task;
  }

  private async hydrate(nativeSessionId: string): Promise<void> {
    for (const tail of this.tails.values()) {
      if (tail.nativeId !== nativeSessionId || !tail.lazy) continue;
      tail.lazy = false;
      tail.size = -1;
      await this.tail(tail.path, false, nativeSessionId);
    }
    await this.hydrateQuestions(nativeSessionId);
    await this.hydrateCompactions(nativeSessionId);
  }

  /** 就地补全缓存的压缩记录，以保持其游标和位置不变。 */
  private async hydrateCompactions(nativeSessionId: string): Promise<void> {
    const state = this.sessions.get(nativeSessionId);
    const path = state?.transcriptPath;
    if (!path || state.compactionsLinked || state.meta.subagentOf) return;
    if (!this.prepare("SELECT 1 FROM events WHERE session=? AND key LIKE '%:compact:completed' LIMIT 1").get(nativeSessionId)) return;
    const found = new Map<string, { summary?: string; references: CompactionReference[] }>();
    let chain: CompactionChain | undefined;
    let offset = 0;
    try {
      while (true) {
        const batch = await readBatch(path, offset);
        if (batch.offset === offset) break;
        offset = batch.offset;
        for (const { value: record } of batch.lines) {
          if (inCompaction(chain, record)) {
            const facts = found.get(chain.boundary) ?? { references: [] };
            facts.references.push(...compactionReferences(record));
            for (const { body } of transcriptEvents(record)) if (body.type === "tool_call_update" && body.compaction?.summary) facts.summary = body.compaction.summary;
            found.set(chain.boundary, facts);
          }
          chain = followCompaction(chain, record);
        }
      }
    } catch (error) { if (!absent(error)) throw error; return; }
    this.transaction(() => {
      for (const [boundary, { summary, references }] of found) {
        const row = this.prepare("SELECT seq, body FROM events WHERE session=? AND key=?").get(nativeSessionId, `${boundary}:compact:completed`);
        if (!row) continue;
        const event = JSON.parse(row.body as string) as HubEvent;
        if (event.type !== "tool_call_update") continue;
        const linked = (key: string) => !!this.prepare("SELECT 1 FROM events WHERE session=? AND key LIKE ? AND json_extract(body, '$.callId')=? LIMIT 1")
          .get(nativeSessionId, `%:${key}`, event.callId);
        const addSummary = summary && !linked("compact:summary"), addReferences = references.length > 0 && !linked("compact:references");
        if (!addSummary && !addReferences) continue;
        const compaction = { ...event.compaction, ...(addSummary ? { summary } : {}), ...(addReferences ? { references } : {}) };
        this.prepare("UPDATE events SET body=? WHERE session=? AND seq=?").run(JSON.stringify({ ...event, compaction }), nativeSessionId, row.seq!);
      }
      state.compactionsLinked = true;
      this.save(state);
    });
  }

  private readonly hydratedCalls = new Set<string>();

  /** Older cache rows bounded the raw result before its answers and annotations. Recover from the original transcript. */
  private async hydrateQuestions(nativeSessionId: string): Promise<void> {
    const path = this.sessions.get(nativeSessionId)?.transcriptPath;
    if (!path) return;
    const old = this.prepare("SELECT body FROM events WHERE session=? AND json_extract(body, '$.type')='tool_call' AND json_extract(body, '$.name')='AskUserQuestion' AND json_type(body, '$.questions') IS NULL").all(nativeSessionId);
    // A call whose transcript yields no questions is tried once, not on every history page.
    const calls = new Set(old.map(row => (JSON.parse(row.body as string) as { callId: string }).callId).filter(id => !this.hydratedCalls.has(id)));
    if (!calls.size) return;
    for (const id of calls) this.hydratedCalls.add(id);
    let offset = 0;
    try {
      while (true) {
        const batch = await readBatch(path, offset);
        if (batch.offset === offset) break;
        offset = batch.offset;
        this.transaction(() => {
          for (const line of batch.lines) for (const item of transcriptEvents(line.value)) {
            const body = item.body;
            if ((body.type !== "tool_call" && body.type !== "tool_call_update") || !calls.has(body.callId)) continue;
            const row = this.prepare("SELECT seq, body FROM events WHERE session=? AND key=?").get(nativeSessionId, item.key);
            if (!row) continue;
            const previous = JSON.parse(row.body as string) as HubEvent;
            const facts = body.type === "tool_call" ? { questions: body.questions } : { questionResponse: body.questionResponse };
            this.prepare("UPDATE events SET body=? WHERE session=? AND seq=?").run(JSON.stringify({ ...previous, ...facts }), nativeSessionId, row.seq!);
          }
        });
      }
    } catch (error) { if (!absent(error)) throw error; }
  }

  private session(id: string): SessionState {
    let state = this.sessions.get(id);
    if (!state) {
      state = { meta: { sessionId: `${this.machine}:claude:${id}`, machine: this.machine, kind: this.kind, nativeId: id, status: "unknown", empty: true, capabilities: { ...this.capabilities, control: this.control.controllable(id) }, pendingApprovals: this.control.pendingApprovals(id) }, seq: 0, pending: [], lastWrite: 0, hookAt: 0 };
      this.sessions.set(id, state);
    }
    // Hook and transcript records can touch multiple sessions in one batch.
    this.transactionSessions?.add(state);
    return state;
  }

  private save(state: SessionState): void {
    if (this.transactionSessions) this.transactionSessions.add(state);
    else this.persist(state);
  }

  private persist(state: SessionState): boolean {
    const id = state.meta.nativeId;
    if (state.terminalEndedAt) this.closeTasks(state, new Date(state.terminalEndedAt).toISOString());
    const control = !state.meta.subagentOf && this.control.controllable(id);
    state.meta.loaded = this.control.loaded(id);
    state.meta.capabilities = { ...this.capabilities, control };
    if (control) {
      state.meta.pendingApprovals = this.control.pendingApprovals(id);
      state.meta.status = this.control.status(id) ?? state.meta.status;
    } else delete state.meta.pendingApprovals;
    return !!this.prepare("INSERT INTO sessions VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE body<>excluded.body").run(id, JSON.stringify(state)).changes;
  }

  private event(state: SessionState, key: string, ts: string, body: EventBody, raw?: unknown): void {
    if (this.prepare("SELECT 1 FROM events WHERE session=? AND key=?").get(state.meta.nativeId, key)) return;
    const event = { ...body, sessionId: state.meta.sessionId, seq: state.seq + 1, ts, ...(raw === undefined ? {} : { raw: boundedRaw(raw) }) } as HubEvent;
    this.prepare("INSERT INTO events VALUES (?, ?, ?, ?)").run(state.meta.nativeId, event.seq, key, JSON.stringify(event));
    state.seq = event.seq;
    this.observedBatch.push(event);
    if (!this.replaying) this.outgoing.push(event);
  }

  private status(state: SessionState, status: SessionStatus, ts: string, key: string, raw?: unknown, marker?: TurnMarker, error?: string): void {
    if (state.meta.status === status && !marker) return;
    const eventAt = status === "error" ? state.error?.at ?? ts : ts;
    this.event(state, key, eventAt, { type: "status_changed", status, ...(marker ? { marker } : {}), ...(error ? { error } : {}) }, raw);
    if (Date.parse(ts) >= state.hookAt) {
      state.meta.status = status;
      if (marker || status === "running") {
        state.meta.lastTurnMarker = marker;
        state.meta.lastTurnMarkerAt = marker ? eventAt : undefined;
      }
    }
    if (!state.meta.updatedAt || ts > state.meta.updatedAt) state.meta.updatedAt = ts;
  }

  private setError(state: SessionState, message: string | undefined, ts: string): void {
    const at = Date.parse(ts);
    if (at < (state.errorStateAt ?? 0)) return;
    state.errorStateAt = at;
    state.error = message ? { message: clipped(message, 8_000), at: state.error?.at ?? ts } : undefined;
    state.meta.lastError = state.error;
  }

  private transaction(action: () => void): void {
    this.db!.exec("BEGIN");
    this.outgoing = [];
    this.observedBatch = [];
    const touched = this.transactionSessions = new Set<SessionState>();
    const changed: SessionState[] = [];
    try {
      action();
      for (const state of touched) if (this.persist(state) || this.discovering) changed.push(state);
      this.db!.exec("COMMIT");
    } catch (error) {
      this.db!.exec("ROLLBACK");
      this.observedBatch = [];
      this.restoreState();
      this.outgoing = [];
      throw error;
    } finally { this.transactionSessions = undefined; }
    for (const event of this.observedBatch) this.observed?.(event);
    this.observedBatch = [];
    const events = this.outgoing;
    this.outgoing = [];
    for (const state of changed) this.upsert?.(state.meta);
    for (const event of events) this.emit(event);
  }

  private async files(root: string): Promise<string[]> {
    const paths: string[] = [];
    let entries;
    try { entries = await readdir(root, { withFileTypes: true }); }
    catch (error) { if (absent(error)) return paths; throw error; }
    for (const entry of entries) {
      const path = join(root, entry.name);
      if (entry.isDirectory()) paths.push(...await this.files(path));
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) paths.push(path);
    }
    return paths;
  }

  private async scan(): Promise<void> {
    const cutoff = Date.now() - this.options.initialWindowDays * 86400_000;
    // Main files first, then their subagents. Path ordering makes initial import deterministic.
    const transcripts = (await this.files(this.options.projectsRoot)).sort((a, b) => Number(a.includes(`${sep}subagents${sep}`)) - Number(b.includes(`${sep}subagents${sep}`)) || a.localeCompare(b));
    const scannedTranscripts = new Set<string>();
    for (const path of transcripts) {
      try {
        const info = await stat(path);
        if (!this.tails.has(path) && info.mtimeMs < cutoff) continue;
        await this.tail(path, false, undefined, info);
        scannedTranscripts.add(path);
      } catch (error) { if (!absent(error)) throw error; }
    }
    const spoolDir = dirname(this.options.spoolPath);
    const spoolName = basename(this.options.spoolPath);
    let spools: string[] = [];
    try {
      spools = (await readdir(spoolDir)).filter(name => name === spoolName || name.startsWith(`${spoolName}.rotated-`)).map(name => join(spoolDir, name));
    } catch (error) { if (!absent(error)) throw error; }
    // Retired files may still have an append from a hook that opened before rename.
    for (const path of spools.sort((a, b) => Number(a === this.options.spoolPath) - Number(b === this.options.spoolPath) || a.localeCompare(b))) {
      try { await this.tail(path, true); }
      catch (error) { if (!absent(error)) throw error; }
    }
    await this.cleanupRetiredSpools(spools);
    for (const state of this.sessions.values()) {
      if (!state.transcriptPath || scannedTranscripts.has(state.transcriptPath)) continue;
      try { await this.tail(state.transcriptPath, false, state.meta.nativeId); }
      catch (error) { if (!absent(error)) throw error; }
    }
    await this.rotateSpool();
    this.transaction(() => {
      const now = Date.now();
      for (const state of this.sessions.values()) {
        const hookWins = state.hookStatus && state.hookAt >= (state.lastConversationAt ?? 0);
        const grace = state.meta.status === "running" ? Math.max(this.options.pollIntervalMs * 2, this.options.runningWindowMs) : 0;
        const status = state.error ? "error" : hookWins ? state.hookStatus! : state.lastConversation === "assistant" && state.stopReason === "end_turn" && !state.pending.length ? "idle" : state.lastWrite && now - state.lastWrite <= this.options.runningWindowMs + grace ? "running" : "unknown";
        const id = state.meta.nativeId;
        const effectiveStatus = this.control.status(id) ?? status;
        const control = !state.meta.subagentOf && this.control.controllable(id);
        const loaded = this.control.loaded(id);
        const pendingApprovals = control ? this.control.pendingApprovals(id) : undefined;
        if (!this.discovering && state.meta.status === effectiveStatus && JSON.stringify(state.meta.lastError) === JSON.stringify(state.error) &&
          state.meta.loaded === loaded && state.meta.capabilities.control === control &&
          JSON.stringify(state.meta.pendingApprovals) === JSON.stringify(pendingApprovals)) continue;
        state.meta.status = effectiveStatus;
        state.meta.lastError = state.error;
        this.save(state);
      }
    });
  }

  private async tail(path: string, hook: boolean, nativeId?: string, fileInfo?: Stats): Promise<void> {
    const info = fileInfo ?? await stat(path);
    const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
    let tail = this.tails.get(path);
    if (!tail && hook) {
      // Recover a crash between rename and checkpoint by matching file identity.
      const previous = [...this.tails.values()].find(candidate => candidate.identity === identity);
      if (previous) tail = { ...previous, path };
    }
    const handle = await open(path, "r");
    const prefix = Buffer.alloc(Math.min(info.size, tail?.headBytes || 256));
    try { await handle.read(prefix, 0, prefix.length, 0); } finally { await handle.close(); }
    const head = prefix.toString("hex");
    if (!tail || tail.identity !== identity || info.size < tail.offset || tail.head && tail.head !== head) {
      tail = { path, identity, offset: 0, size: -1, mtime: -1, head, headBytes: prefix.length, generation: tail ? (tail.generation ?? 0) + 1 : 0 };
    }
    tail.generation ??= 0;
    if (!tail.headBytes && prefix.length) { tail.head = head; tail.headBytes = prefix.length; }
    if (hook && path !== this.options.spoolPath && !tail.retiredAt) tail.retiredAt = Number(/\.rotated-(\d+)-/.exec(path)?.[1]) || Date.now();
    this.tails.set(path, tail);
    // A transcript identical to its persisted checkpoint already has its session state restored from the cache; re-parsing it only delays "ready".
    const known = !hook && tail.size === info.size && tail.mtime === info.mtimeMs && !!tail.nativeId &&
      (this.sessions.has(tail.nativeId) || path.includes(`${sep}subagents${sep}`) || basename(path).startsWith("agent-"));
    if (!hook && this.discovering && !this.summarized.has(path) && !known) {
      this.summarized.add(path);
      this.initialEnds.set(path, info.size);
      const summary = await readMetadata(path, info.size, info.mtimeMs);
      if (summary) {
        tail.nativeId = summary.nativeId;
        if (!summary.sidechain && summary.meta && summary.state) {
          const state = this.session(summary.nativeId);
          const nativeTitle = state.titleKind === "native" && realPrompt(state.meta.title ?? "");
          const compactedAt = state.compactedAt;
          const model = state.model;
          const previousError = state.error;
          const previousErrorAt = state.errorStateAt;
          Object.assign(state, summary.state);
          if ((previousErrorAt ?? 0) >= (state.errorStateAt ?? 0)) { state.error = previousError; state.errorStateAt = previousErrorAt; }
          if (compactedAt && (!state.compactedAt || compactedAt > state.compactedAt)) { state.compactedAt = compactedAt; state.contextText = contextText(compactedAt); }
          state.model ||= model;
          const previousContext = state.meta.context;
          const previousPrompt = state.meta.lastPromptAt;
          const previousTurnStartedAt = state.meta.lastTurnStartedAt;
          const hadContent = state.meta.empty === false;
          state.meta = { ...state.meta, ...summary.meta };
          for (const task of state.meta.tasks ?? []) if (task.kind === "subagent" && task.id !== task.toolUseId) task.childSessionId = `${state.meta.sessionId}:agent:${task.id}`;
          if (hadContent) state.meta.empty = false;
          if (previousPrompt && (!state.meta.lastPromptAt || previousPrompt > state.meta.lastPromptAt)) state.meta.lastPromptAt = previousPrompt;
          if (previousTurnStartedAt && (!state.meta.lastTurnStartedAt || previousTurnStartedAt > state.meta.lastTurnStartedAt)) state.meta.lastTurnStartedAt = previousTurnStartedAt;
          if (state.compactedAt && state.meta.context && state.meta.context.updatedAt < state.compactedAt) state.meta.context = undefined;
          if (previousContext && (!state.compactedAt || previousContext.updatedAt >= state.compactedAt) && (!state.meta.context || previousContext.updatedAt > state.meta.context.updatedAt)) {
            const transcript = state.meta.context;
            if (transcript?.cache && previousContext.source === "claude_statusline" && sameClaudeInput(previousContext.usage, transcript.usage) &&
              (!previousContext.cache?.requestId || previousContext.cache.requestId === transcript.cache.requestId)) previousContext.cache = transcript.cache;
            state.meta.context = previousContext;
          }
          if (state.meta.context) {
            const window = state.contextWindow ?? contextWindow(state.model, this.options.contextWindows);
            if (window) state.meta.context.window = window;
            state.meta.context = estimateContext(state.meta.context, state.contextText);
          }
          if (nativeTitle && summary.state.titleKind !== "native") {
            state.meta.title = nativeTitle;
            state.titleKind = "native";
          }
          if (state.hookAt > Date.parse(state.meta.updatedAt!)) state.meta.updatedAt = new Date(state.hookAt).toISOString();
          state.meta.lastError = state.error;
          state.meta.status = state.error ? "error" : summary.idle ? "idle" : "unknown";
          this.save(state);
          this.upsert?.(state.meta);
        }
      }
      tail.lazy = tail.offset < info.size;
      tail.size = info.size;
      tail.mtime = info.mtimeMs;
      this.prepare("INSERT OR REPLACE INTO tails VALUES (?, ?)").run(path, JSON.stringify(tail));
      if (!summary?.sidechain) return;
      tail.size = -1;
    }
    if (tail.size === info.size && tail.mtime === info.mtimeMs) return;
    tail.lazy = false;
    // Fingerprint identifies hook records across a rename and avoids replay after rotation.
    const streamKey = createHash("sha256").update(`${identity}:${tail.head}:${tail.generation}`).digest("hex").slice(0, 24);
    while (true) {
      const batch = await readBatch(path, tail.offset);
      if (batch.offset === tail.offset) break;
      const current = tail;
      this.transaction(() => {
        for (const line of batch.lines) {
          const key = `${streamKey}:${line.start}`;
          this.replaying = !hook && line.end <= (this.initialEnds.get(path) ?? 0);
          if (hook) this.hook(line.value, key, info.mtimeMs);
          else this.transcript(line.value, path, key, info.mtimeMs, nativeId, line.end);
        }
        this.replaying = false;
        current.offset = batch.offset;
        current.size = info.size;
        current.mtime = info.mtimeMs;
        this.prepare("INSERT OR REPLACE INTO tails VALUES (?, ?)").run(path, JSON.stringify(current));
      });
    }
    tail.size = info.size;
    tail.mtime = info.mtimeMs;
    this.tails.set(path, tail);
  }

  private transcript(record: RecordValue, path: string, fallbackKey: string, mtime: number, nativeId?: string, end = 0): void {
    const subagent = path.includes(`${sep}subagents${sep}`) || basename(path).startsWith("agent-");
    const sidechain = subagent || record.isSidechain === true;
    const id = subagent ? string(record.sessionId) || basename(dirname(dirname(path))) : nativeId || basename(path, ".jsonl");
    const type = string(record.type);
    if (!["user", "assistant", "summary", "ai-title", "custom-title", "title", "system", "attachment"].includes(type)) return;
    if (sidechain && type !== "user" && type !== "assistant") return;
    const state = this.session(id);
    const estimateNew = end > (state.contextOffset ?? 0);
    if (!sidechain) state.transcriptPath = path;
    const tail = this.tails.get(path);
    if (tail) tail.nativeId = id;
    const ts = timestamp(record.timestamp, mtime);
    const turnPromptText = !sidechain ? turnPrompt(record) : "";
    if (turnPromptText && (!state.meta.lastPromptAt || ts > state.meta.lastPromptAt)) state.meta.lastPromptAt = ts;
    if (!sidechain && (hasConversationContent(record) || record.subtype === "oversized_record")) state.meta.empty = false;
    if (!state.meta.startedAt || ts < state.meta.startedAt) state.meta.startedAt = ts;
    if (!state.meta.updatedAt || ts > state.meta.updatedAt) state.meta.updatedAt = ts;
    if (!sidechain && string(record.cwd)) state.meta.cwd = string(record.cwd);
    const uuid = string(record.uuid);
    if (uuid) {
      const result = this.prepare("INSERT OR IGNORE INTO seen VALUES (?, ?)").run(id, uuid);
      if (!result.changes) return;
    }
    if (sidechain) {
      const agent = string(record.agentId) || (subagent ? basename(path, ".jsonl").replace(/^agent-/, "") : "inline");
      const child = this.session(`${id}:agent:${agent}`);
      child.meta.subagentOf = state.meta.sessionId;
      child.meta.parentSessionId = state.meta.sessionId;
      child.meta.cwd = state.meta.cwd;
      child.meta.startedAt ??= ts;
      child.meta.updatedAt = ts;
      child.meta.empty = false;
      const prompt = type === "user" ? (typeof object(record.message).content === "string" ? string(object(record.message).content) : "") : "";
      const task = state.meta.tasks?.find(task => task.id === agent || task.childSessionId === child.meta.sessionId) ?? state.meta.tasks?.find(task => prompt && !task.childSessionId && state.taskPrompts?.[task.toolUseId ?? ""] === prompt);
      child.meta.title = task?.label ?? agent;
      let summary: string | undefined;
      for (const item of trackTasks(child.meta, { ...record, uuid: uuid || fallbackKey }, ts, child)) {
        this.event(child, `${uuid || fallbackKey}:${item.key}`, ts, item.body, record);
        if (item.body.type === "message" && item.body.role === "assistant") summary = item.body.text.slice(0, 2000);
      }
      const ended = object(record.message).stop_reason === "end_turn";
      child.lastConversation = type;
      child.stopReason = string(object(record.message).stop_reason);
      child.lastWrite = mtime;
      child.meta.status = ended ? "idle" : "running";
      if (task) updateTask(state.meta, { id: task.id, childSessionId: child.meta.sessionId, ...(summary ? { summary } : {}) }, ts);
      return;
    }
    if (type === "system" && record.subtype === "agenthub_rewind" && string(record.rewoundFrom)) state.meta.rewoundFrom = `${state.meta.machine}:claude:${string(record.rewoundFrom)}`;
    const title = string(record.customTitle) || string(record.aiTitle) || string(record.title) || string(record.summary);
    if (["summary", "ai-title", "custom-title", "title"].includes(type) && title.trim()) {
      state.meta.title = clipped(realPrompt(title).replace(/^\s*#+\s*/, "").trim(), 160);
      state.titleKind = "native";
    }
    const message = object(record.message);
    if (turnPromptText) {
      this.setError(state, undefined, ts);
      state.pending = [];
      state.meta.status = "running";
      state.meta.lastTurnMarker = undefined;
      state.meta.lastTurnMarkerAt = undefined;
    }
    const hook = promptHookReply(record);
    const knownHook = hook && this.prepare("SELECT 1 FROM events WHERE session=? AND key=?").get(id, `hook:${hook.id}`);
    const hookInput = hook && !knownHook && (this.control.hookInput(id, hook.prompt) ??
      (hook.prompt !== undefined ? { uuid: `hook-input:${hook.id}`, content: hook.prompt } : undefined));
    if (hookInput) for (const item of transcriptEvents({ type: "user", uuid: hookInput.uuid, message: { content: hookInput.content } })) {
      this.event(state, `${hookInput.uuid}:${item.key}`, ts, item.body);
      state.meta.empty = false;
      if (!state.titleKind && item.body.type === "message" && !item.body.injected && item.body.text.trim()) {
        state.meta.title = clipped(item.body.text.replace(/\s+/g, " ").trim(), 160);
        state.titleKind = "prompt";
      }
    }
    const mapped = trackTasks(state.meta, { ...record, uuid: uuid || fallbackKey }, ts, state);
    const compactionParent = inCompaction(state.compactionChain, record) ? state.compactionChain.boundary : string(record.parentUuid);
    if (inCompaction(state.compactionChain, record)) {
      const references = compactionReferences(record);
      if (references.length) this.transcriptCompaction(state, uuid || fallbackKey, compactionParent, ts, "compact:references",
        { type: "tool_call_update", callId: "", status: "completed", compaction: { references } });
    }
    state.compactionChain = followCompaction(state.compactionChain, record);
    const notificationOnly = taskNotificationOnly(record, mapped);
    if (startsTurn(record, mapped) && (!state.meta.lastTurnStartedAt || ts > state.meta.lastTurnStartedAt)) state.meta.lastTurnStartedAt = ts;
    if (!notificationOnly && (type === "user" || type === "assistant")) {
      state.lastWrite = mtime;
      state.lastConversationAt = Date.parse(ts);
      state.lastConversation = type;
      state.stopReason = string(message.stop_reason);
      if (message.model !== "<synthetic>") {
        state.model = string(message.model) || state.model;
        if (type === "assistant") this.updateContext(state, message.usage, ts, "claude_transcript", string(record.requestId) || string(message.id) || undefined);
      }
      if (type === "user" && !state.titleKind && record.isMeta !== true && record.isCompactSummary !== true) {
        const prompt = userPrompt(record);
        if (prompt) { state.meta.title = clipped(prompt.replace(/^\s*#+\s*/, "").replace(/\s+/g, " "), 160); state.titleKind = "prompt"; }
      }
    }
    if (type === "system" && ["compact_boundary", "microcompact_boundary"].includes(string(record.subtype)) || type === "summary" || record.isCompactSummary === true) {
      if (!state.compactedAt || ts > state.compactedAt) state.compactedAt = ts;
      if (!state.meta.context || state.meta.context.updatedAt <= ts) state.meta.context = undefined;
      if (estimateNew && (!state.contextText?.since || ts >= state.contextText.since)) state.contextText = contextText(ts);
    }
    for (const item of mapped) {
      if ((item.body.type === "tool_call" || item.body.type === "tool_call_update") && item.body.compaction !== undefined) {
        this.transcriptCompaction(state, uuid || fallbackKey, compactionParent, ts, item.key, item.body);
        continue;
      }
      if (estimateNew) addContextText(state.contextText ??= contextText(state.compactedAt), item.body, ts);
      if (item.body.type === "tool_call" && !state.pending.includes(item.body.callId)) state.pending.push(item.body.callId);
      if (item.body.type === "tool_call_update") {
        const callId = item.body.callId;
        state.pending = state.pending.filter(id => id !== callId);
      }
      const key = /^(tool|result|notify|hook):/.test(item.key) ? item.key : `${uuid || fallbackKey}:${item.key}`;
      this.event(state, key, ts, item.body, record);
    }
    if (state.meta.context) state.meta.context = estimateContext(state.meta.context, state.contextText);
    if (estimateNew) state.contextOffset = end;
    const error = apiError(record);
    if (error) {
      this.setError(state, error, ts);
      state.pending = [];
      this.status(state, "error", ts, `${uuid || fallbackKey}:error`, record, "error", error);
    } else if (interrupted(record)) {
      this.setError(state, undefined, ts);
      state.pending = [];
      state.stopReason = "end_turn";
      state.lastConversation = "assistant";
      this.status(state, "idle", ts, `${uuid || fallbackKey}:interrupted`, record, "interrupted");
    } else if (type === "assistant" && state.stopReason === "end_turn" && !state.pending.length) {
      this.setError(state, undefined, ts);
      this.status(state, "idle", ts, `${uuid || fallbackKey}:end_turn`, record, "completed");
    }
  }

  private transcriptCompaction(state: SessionState, id: string, parent: string, ts: string, key: string, body: Extract<EventBody, { type: "tool_call" | "tool_call_update" }>): void {
    if (key === "compact:summary" || key === "compact:references") {
      const boundary = this.prepare("SELECT body FROM events WHERE session=? AND key IN (?, ?) ORDER BY seq DESC LIMIT 1")
        .get(state.meta.nativeId, `${parent}:compact:completed`, `${parent}:compact`);
      if (!boundary) return;
      const event = storedEvent(JSON.parse(boundary.body as string) as HubEvent);
      if (event.type === "tool_call" || event.type === "tool_call_update") this.event(state, `${id}:${key}`, ts, { ...body, callId: event.callId });
      return;
    }
    const end = Date.parse(ts);
    // SDK status records have no transcript boundary ID. Link the matching completion interval.
    const callId = this.compactionForBoundary(state, end);
    if (callId) {
      if (body.type === "tool_call") return;
      if (state.compaction?.callId === callId) {
        state.compaction.boundaryId = id;
        state.compaction.status = "completed";
        state.compaction.endedAt ??= ts;
      }
      this.event(state, `${id}:${key}`, ts, { ...body, callId });
    } else {
      const start = new Date(end - (body.compaction?.durationMs ?? 0));
      const at = body.type === "tool_call" && Number.isFinite(start.getTime()) ? start.toISOString() : ts;
      this.event(state, `${id}:${key}`, at, body);
    }
  }

  private compactionForBoundary(state: SessionState, endedAt: number): string | undefined {
    const rows = this.prepare("SELECT body FROM events WHERE session=? AND key LIKE 'compaction:control:%:call' ORDER BY seq")
      .iterate(state.meta.nativeId);
    for (const row of rows) {
      const call = JSON.parse(row.body as string) as HubEvent;
      if (call.type !== "tool_call" || endedAt < Date.parse(call.ts) - 1000) continue;
      const linked = this.prepare("SELECT 1 FROM events WHERE session=? AND key LIKE '%:compact:completed' AND json_extract(body, '$.callId')=? LIMIT 1")
        .get(state.meta.nativeId, call.callId);
      if (linked) continue;
      const resultRow = this.prepare("SELECT body FROM events WHERE session=? AND key LIKE ? ORDER BY seq DESC LIMIT 1")
        .get(state.meta.nativeId, `${call.callId}:result:%`);
      const result = resultRow && JSON.parse(resultRow.body as string) as HubEvent | undefined;
      if (result?.type === "tool_call_update" && (result.status !== "completed" || endedAt > Date.parse(result.ts) + 5000)) continue;
      return call.callId;
    }
  }

  private hook(record: RecordValue, key: string, mtime: number): void {
    if (this.control.childPids().includes(Number(record.pid))) return;
    const id = string(record.session_id);
    if (!id) return;
    const name = string(record.hook_event_name);
    if (!["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "StopFailure", "SessionEnd"].includes(name)) return;
    const state = this.session(id);
    const ts = timestamp(record.agenthub_received_at ?? record.wheelhouse_received_at ?? record.agent_hub_received_at, mtime);
    const at = Date.parse(ts);
    const mode = permissionMode(record.permission_mode);
    if (!state.lastHookReceivedAt || ts > state.lastHookReceivedAt) state.lastHookReceivedAt = ts;
    if (mode) state.meta.details = mergeDetails(state.meta.details, { permissionMode: mode, updatedAt: ts });
    if (name === "SessionEnd") state.terminalEndedAt = Math.max(state.terminalEndedAt ?? 0, at);
    if (name === "SessionStart") state.terminalStartedAt = Math.max(state.terminalStartedAt ?? 0, at);
    const rawPrompt = string(record.prompt) || string(record.prompt_text) || string(record.message);
    const prompt = realPrompt(rawPrompt).trim();
    const turnStarted = prompt || turnPrompt({ type: "user", message: { content: rawPrompt } });
    if (name === "UserPromptSubmit" && (record.prompt === undefined || turnStarted) && (!state.meta.lastPromptAt || ts > state.meta.lastPromptAt)) state.meta.lastPromptAt = ts;
    if (name === "UserPromptSubmit" && (record.prompt === undefined || turnStarted) && (!state.meta.lastTurnStartedAt || ts > state.meta.lastTurnStartedAt)) state.meta.lastTurnStartedAt = ts;
    if (name === "UserPromptSubmit" && prompt || name === "PreToolUse" && string(record.tool_use_id)) state.meta.empty = false;
    if (string(record.cwd)) state.meta.cwd = string(record.cwd);
    if (string(record.transcript_path).endsWith(".jsonl") && !string(record.transcript_path).includes(`${sep}subagents${sep}`)) state.transcriptPath = resolve(string(record.transcript_path));
    if (!state.meta.startedAt) state.meta.startedAt = ts;
    if (!state.meta.updatedAt || ts > state.meta.updatedAt) state.meta.updatedAt = ts;
    const callId = string(record.tool_use_id);
    let status: SessionStatus | undefined;
    if (name === "UserPromptSubmit") this.setError(state, undefined, ts);
    if (name === "StopFailure") {
      this.setError(state, string(record.last_assistant_message) || string(record.error_details) || string(record.error) || "Claude API error", ts);
      status = "error";
    }
    if (["UserPromptSubmit", "PreToolUse", "PostToolUse"].includes(name)) status = "running";
    if (name === "Stop" || name === "SessionEnd") status = state.error ? "error" : "idle";
    if (name === "Notification" && /permission/i.test(string(record.notification_type))) status = "waiting_approval";
    if (status && at >= state.hookAt) {
      state.hookAt = at;
      state.hookStatus = status;
      this.status(state, status, ts, `hook:${key}:status`, record, name === "StopFailure" ? "error" : name === "Stop" && !state.error ? "completed" : undefined, state.error?.message);
    }
    if (name === "Notification" && status === "waiting_approval") this.event(state, `hook:${key}:approval`, ts, { type: "approval_request", ...(callId ? { callId } : {}), text: clipped(string(record.message) || string(record.title) || "Permission requested") }, record);
    if (name === "PreToolUse" && callId) {
      const tool = string(record.tool_name) || "Tool";
      trackTasks(state.meta, { type: "assistant", message: { content: [{ type: "tool_use", id: callId, name: tool, input: record.tool_input }] } }, ts, state);
      this.event(state, `tool:${callId}`, ts, { type: "tool_call", callId, name: tool, title: toolTitle(tool, record.tool_input), input: boundedRaw(record.tool_input ?? {}), ...(questionTool(tool) ? { questions: approvalQuestions(record.tool_input) } : {}) }, record);
    }
    if (name === "PostToolUse" && callId) {
      const response = record.tool_response;
      const result = { type: "user", toolUseResult: response, message: { content: [{ type: "tool_result", tool_use_id: callId, is_error: object(response).is_error, content: typeof response === "string" || Array.isArray(response) ? response : JSON.stringify(response ?? "") }] } };
      for (const item of trackTasks(state.meta, result, ts, state)) this.event(state, item.key, ts, item.body, record);
    }
  }

  private closeTasks(state: SessionState, at: string): void {
    for (const task of state.meta.tasks ?? []) {
      const activity = task.lastActivityAt ?? task.startedAt;
      if (task.status === "running" && task.background && activity <= at) {
        // Keep the latest native activity time so a delayed completion can still settle the task.
        updateTask(state.meta, { id: task.id, status: "unknown", endedAt: at }, activity);
      }
    }
  }

  private async rotateSpool(): Promise<void> {
    const path = this.options.spoolPath;
    const tail = this.tails.get(path);
    if (!tail) return;
    let info;
    try { info = await stat(path); } catch (error) { if (absent(error)) return; throw error; }
    if (info.size <= this.options.maxSpoolBytes) return;
    const retired = `${path}.rotated-${Date.now()}-${randomUUID()}`;
    try { await rename(path, retired); }
    catch (error) { if (["ENOENT", "EACCES", "EPERM", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) return; throw error; }
    tail.path = retired;
    tail.retiredAt = Date.now();
    this.tails.delete(path);
    this.tails.set(retired, tail);
    this.transaction(() => {
      this.prepare("DELETE FROM tails WHERE path=?").run(path);
      this.prepare("INSERT OR REPLACE INTO tails VALUES (?, ?)").run(retired, JSON.stringify(tail));
    });
    const fresh = await open(path, "a");
    await fresh.close();
  }

  private async cleanupRetiredSpools(paths: string[]): Promise<void> {
    const now = Date.now();
    for (const path of paths) {
      if (path === this.options.spoolPath) continue;
      const tail = this.tails.get(path);
      if (!tail?.retiredAt || now - tail.retiredAt < 5000) continue;
      try {
        const info = await stat(path);
        if (tail.offset !== info.size) continue;
        await unlink(path);
        this.tails.delete(path);
        this.transaction(() => { this.prepare("DELETE FROM tails WHERE path=?").run(path); });
      } catch (error) { if (!absent(error)) throw error; }
    }
  }
}

export function createSource({ machine, options }: SourceContext): ClaudeSource {
  return new ClaudeSource(machine, options);
}
