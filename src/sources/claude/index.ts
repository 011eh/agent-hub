import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { mkdir, readdir, rename, stat, open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { agenthubHome } from "../../home.ts";
import { basename, dirname, join, resolve, sep } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AgentSource, HubEvent, Page, AccountLimits, SessionContext, SessionMeta, SessionStatus, SessionError, TurnMarker, SourceSettings, PendingApproval, ControlStartRequest, ApprovalDecision } from "../../model/index.ts";
import type { SourceContext } from "../index.ts";
import { apiError, boundedRaw, clipped, hasConversationContent, interrupted, object, realPrompt, storedEvent, string, taskNotificationOnly, userPrompt, toolTitle } from "./mapping.ts";
import { hasSessionContent } from "../../model/session.ts";
import type { EventBody, RecordValue } from "./mapping.ts";
import { readBatch } from "./tail.ts";
import { readMetadata } from "./metadata.ts";
import { addContextText, claudeUsage, contextText, estimateContext, contextUsage, contextWindow, record, tokens, type ContextText } from "../context.ts";
import { accountLimits, claudeDetails, claudeProvider, detailString, mergeDetails, number } from "../details.ts";
import { ClaudeControl, type ClaudeControlOptions } from "./control.ts";
import { claudeAccountDefaultModel, claudeDefaults, permissionMode } from "./settings.ts";
import { ClaudeTerminals, type ClaudeTerminalOptions } from "../terminal.ts";
import { claudeCommands } from "./commands.ts";
import { trackTasks, type TaskTracking } from "./tasks.ts";
import { updateTask } from "../../model/tasks.ts";
import { readTaskOutput } from "./taskOutput.ts";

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
  terminalEndedAt?: number;
  terminalStartedAt?: number;
  hookStatus?: SessionStatus;
  error?: SessionError;
  errorStateAt?: number;
  transcriptPath?: string;
  model?: string;
  contextWindow?: number;
  compactedAt?: string;
  contextText?: ContextText;
  contextOffset?: number;
}
interface TailState { path: string; identity: string; offset: number; size: number; mtime: number; head: string; headBytes: number; generation: number; retiredAt?: number; lazy?: boolean; nativeId?: string }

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

export class ClaudeSource implements AgentSource {
  readonly kind = "claude";
  readonly durableHistory = true;
  readonly capabilities = { liveDelta: false, status: true, control: true };
  readonly control: ClaudeControl;
  readonly options: Required<Omit<ClaudeOptions, "launch" | "processStarts">>;
  private terminals: ClaudeTerminals;
  private terminalPollAt = 0;
  private machine: string;
  private limits?: AccountLimits;
  private provider: { id?: string; host?: string } = { id: "anthropic" };
  accountLimits() { return this.limits && structuredClone(this.limits); }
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
    const homeDir = resolve(options.homeDir ?? join(homedir(), ".claude"));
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
    this.control = new ClaudeControl({ command: this.options.command, idleMinutes: this.options.idleMinutes, launch: options.launch,
      lookup: id => {
        const state = this.sessions.get(id);
        return state && { cwd: state.meta.cwd, status: state.meta.status, transcriptPath: state.transcriptPath, controlSettings: state.meta.controlSettings };
      }, refreshTerminal: id => this.refreshTerminal(id), approval: (id, approval) => this.controlApproval(id, approval), approvalResolved: (id, requestId, decision) => this.controlApprovalResolved(id, requestId, decision), changed: (id, request, status, compactError) => this.controlChanged(id, request, status, compactError), usage: (id, usage) => this.controlUsage(id, usage) });
    this.control.commands = (cwd, id) => claudeCommands(this.options.homeDir, cwd, this.control.slashCommands(id));
    this.control.defaults = async (cwd, id) => {
      const defaults = await claudeDefaults(this.options.homeDir, this.options.settingsPath, cwd);
      const state = id ? this.sessions.get(id) : undefined;
      return { ...defaults, ...(state?.model ? { model: state.model } : {}), ...(id ? this.control.effectiveSettings(id) : {}) };
    };
    this.control.defaultModel = () => claudeAccountDefaultModel();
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
  private controlChanged(nativeId: string, request: ControlStartRequest, status: SessionStatus, compactError?: string): void {
    this.controlWork(() => {
      const state = this.session(nativeId);
      state.meta.cwd ||= request.cwd;
      state.meta.title ||= request.prompt.replace(/\s+/g, " ").slice(0, 160);
      state.meta.startedAt ||= new Date().toISOString();
      state.meta.updatedAt = new Date().toISOString();
      state.meta.status = status;
      if (compactError !== undefined) state.meta.compactError = compactError || undefined;
      else if (status === "running") state.meta.compactError = undefined;
      const { model, effort, permissionMode } = request;
      state.meta.controlSettings = { model, effort, permissionMode };
      this.save(state); this.upsert?.(state.meta);
    });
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
  private controlApproval(nativeId: string, approval: PendingApproval): void {
    this.controlWork(() => {
      if (!this.active) return;
      const state = this.session(nativeId);
      this.transaction(() => {
        this.event(state, `control-approval:${approval.requestId}`, approval.at, { type: "approval_request", requestId: approval.requestId, callId: approval.callId, text: approval.text, options: approval.options });
        this.save(state);
      });
    });
  }
  private controlApprovalResolved(nativeId: string, requestId: string, decision?: ApprovalDecision): void {
    this.controlWork(() => {
      if (!this.active) return;
      const state = this.session(nativeId);
      this.transaction(() => {
        this.event(state, `control-approval-resolved:${requestId}`, new Date().toISOString(), { type: "approval_resolved", requestId, ...(decision ? { decision } : {}) });
        this.save(state);
      });
    });
  }

  private updateContext(state: SessionState, usage: unknown, at: string, source: SessionContext["source"]): void {
    const used = claudeUsage(usage);
    if (used === undefined || state.compactedAt && at < state.compactedAt) return;
    const window = state.contextWindow ?? contextWindow(state.model, this.options.contextWindows);
    const value: SessionContext = estimateContext({ used, usage: contextUsage(usage), updatedAt: at, source, ...(window ? { window } : {}) }, state.contextText);
    if (!state.meta.context || at >= state.meta.context.updatedAt) state.meta.context = value;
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
        this.limits = accountLimits(value.rate_limits, this.machine, this.kind, at);
        this.prepare("INSERT OR REPLACE INTO account_limits VALUES (1, ?)").run(JSON.stringify(this.limits));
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
    this.emit = emit;
    this.upsert = upsert;
    this.active = true;
    try {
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
    if (Date.now() - this.terminalPollAt >= 5000) {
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
    const external = ids.filter(id => !this.control.owns(id));
    const ended = new Map([...this.sessions].map(([id, state]) => [id, (state.terminalEndedAt ?? 0) >= (state.terminalStartedAt ?? 0) ? state.terminalEndedAt ?? 0 : 0]));
    const terminals = await this.terminals.check(external, ended, this.control.childPids());
    const now = Date.now();
    this.transaction(() => {
      for (const id of ids) {
        const state = this.sessions.get(id);
        if (!state) continue;
        state.meta.terminal = terminals.get(id);
        if (state.meta.terminal?.state === "closed") {
          this.closeTasks(state, new Date(now).toISOString());
          this.endOrphanedTurn(state, id, now);
        }
        this.save(state);
      }
    });
  }
  /**
   * A killed terminal sends neither Stop nor SessionEnd, so its last hook status would stay running.
   * Once no process holds the session and nothing has been written for the running window, the turn is over.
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
    const items = rows.slice(0, limit).map(row => storedEvent(JSON.parse(row.body as string) as HubEvent, launchTools));
    return { items, nextCursor: items.at(-1)?.seq ?? since, hasMore: rows.length > limit };
  }

  async readBefore(nativeSessionId: string, before: number, limit = 100): Promise<Page<HubEvent>> {
    if (!Number.isSafeInteger(before) || before < 0) throw new RangeError("before must be a nonnegative integer");
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    limit = Math.min(limit, 500);
    await this.ensureHistory(nativeSessionId);
    const rows = this.prepare("SELECT body FROM events WHERE session=? AND seq<? ORDER BY seq DESC LIMIT ?").all(nativeSessionId, before, limit + 1);
    const launchTools = this.sessions.get(nativeSessionId)?.taskLaunchTools;
    const items = rows.slice(0, limit).reverse().map(row => storedEvent(JSON.parse(row.body as string) as HubEvent, launchTools));
    return { items, nextCursor: items[0]?.seq ?? before, hasMore: rows.length > limit };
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
  }

  private session(id: string): SessionState {
    let state = this.sessions.get(id);
    if (!state) {
      state = { meta: { sessionId: `${this.machine}:claude:${id}`, machine: this.machine, kind: this.kind, nativeId: id, status: "unknown", empty: true, capabilities: { ...this.capabilities, control: this.control.controllable(id) }, pendingApprovals: this.control.pendingApprovals(id) }, seq: 0, pending: [], lastWrite: 0, hookAt: 0 };
      this.sessions.set(id, state);
    }
    return state;
  }

  private save(state: SessionState): void {
    const id = state.meta.nativeId;
    if (state.terminalEndedAt) this.closeTasks(state, new Date(state.terminalEndedAt).toISOString());
    const control = !state.meta.subagentOf && this.control.controllable(id);
    state.meta.loaded = this.control.loaded(id);
    state.meta.capabilities = { ...this.capabilities, control };
    if (control) {
      state.meta.pendingApprovals = this.control.pendingApprovals(id);
      state.meta.status = this.control.status(id) ?? state.meta.status;
    } else delete state.meta.pendingApprovals;
    this.prepare("INSERT OR REPLACE INTO sessions VALUES (?, ?)").run(state.meta.nativeId, JSON.stringify(state));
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
    this.event(state, key, ts, { type: "status_changed", status, ...(marker ? { marker } : {}), ...(error ? { error } : {}) }, raw);
    if (Date.parse(ts) >= state.hookAt) state.meta.status = status;
    if (!state.meta.updatedAt || ts > state.meta.updatedAt) state.meta.updatedAt = ts;
  }

  private setError(state: SessionState, message: string | undefined, ts: string): void {
    const at = Date.parse(ts);
    if (at < (state.errorStateAt ?? 0)) return;
    state.errorStateAt = at;
    state.error = message ? { message: clipped(message, 8_000), at: ts } : undefined;
    state.meta.lastError = state.error;
  }

  private transaction(action: () => void): void {
    this.db!.exec("BEGIN");
    this.outgoing = [];
    this.observedBatch = [];
    try { action(); this.db!.exec("COMMIT"); }
    catch (error) {
      this.db!.exec("ROLLBACK");
      this.observedBatch = [];
      this.restoreState();
      this.outgoing = [];
      throw error;
    }
    for (const event of this.observedBatch) this.observed?.(event);
    this.observedBatch = [];
    const events = this.outgoing;
    this.outgoing = [];
    for (const state of this.sessions.values()) this.upsert?.(state.meta);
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
    for (const path of transcripts) {
      try {
        const info = await stat(path);
        if (!this.tails.has(path) && info.mtimeMs < cutoff) continue;
        await this.tail(path, false);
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
      if (!state.transcriptPath) continue;
      try { await this.tail(state.transcriptPath, false, state.meta.nativeId); }
      catch (error) { if (!absent(error)) throw error; }
    }
    await this.rotateSpool();
    this.transaction(() => {
      for (const state of this.sessions.values()) {
        const now = Date.now();
        const hookWins = state.hookStatus && state.hookAt >= (state.lastConversationAt ?? 0);
        const grace = state.meta.status === "running" ? Math.max(this.options.pollIntervalMs * 2, this.options.runningWindowMs) : 0;
        const status = state.error ? "error" : hookWins ? state.hookStatus! : state.lastConversation === "assistant" && state.stopReason === "end_turn" && !state.pending.length ? "idle" : state.lastWrite && now - state.lastWrite <= this.options.runningWindowMs + grace ? "running" : "unknown";
        state.meta.status = status;
        state.meta.lastError = state.error;
        this.save(state);
      }
    });
  }

  private async tail(path: string, hook: boolean, nativeId?: string): Promise<void> {
    const info = await stat(path);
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
    if (!hook && this.discovering && !this.summarized.has(path)) {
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
          if ((previousErrorAt ?? 0) > (state.errorStateAt ?? 0)) { state.error = previousError; state.errorStateAt = previousErrorAt; }
          if (compactedAt && (!state.compactedAt || compactedAt > state.compactedAt)) { state.compactedAt = compactedAt; state.contextText = contextText(compactedAt); }
          state.model ||= model;
          const previousContext = state.meta.context;
          const previousPrompt = state.meta.lastPromptAt;
          const hadContent = state.meta.empty === false;
          state.meta = { ...state.meta, ...summary.meta };
          for (const task of state.meta.tasks ?? []) if (task.kind === "subagent" && task.id !== task.toolUseId) task.childSessionId = `${state.meta.sessionId}:agent:${task.id}`;
          if (hadContent) state.meta.empty = false;
          if (previousPrompt && (!state.meta.lastPromptAt || previousPrompt > state.meta.lastPromptAt)) state.meta.lastPromptAt = previousPrompt;
          if (state.compactedAt && state.meta.context && state.meta.context.updatedAt < state.compactedAt) state.meta.context = undefined;
          if (previousContext && (!state.compactedAt || previousContext.updatedAt >= state.compactedAt) && (!state.meta.context || previousContext.updatedAt > state.meta.context.updatedAt)) state.meta.context = previousContext;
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
        for (const state of this.sessions.values()) this.save(state);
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
    if (!sidechain && userPrompt(record) && (!state.meta.lastPromptAt || ts > state.meta.lastPromptAt)) state.meta.lastPromptAt = ts;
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
      this.save(child);
      return;
    }
    const title = string(record.customTitle) || string(record.aiTitle) || string(record.title) || string(record.summary);
    if (["summary", "ai-title", "custom-title", "title"].includes(type) && title.trim()) {
      state.meta.title = clipped(realPrompt(title).replace(/^\s*#+\s*/, "").trim(), 160);
      state.titleKind = "native";
    }
    const message = object(record.message);
    if (userPrompt(record)) {
      this.setError(state, undefined, ts);
      state.pending = [];
      state.meta.status = "running";
    }
    const mapped = trackTasks(state.meta, { ...record, uuid: uuid || fallbackKey }, ts, state);
    const notificationOnly = taskNotificationOnly(record, mapped);
    if (!notificationOnly && (type === "user" || type === "assistant")) {
      state.lastWrite = mtime;
      state.lastConversationAt = Date.parse(ts);
      state.lastConversation = type;
      state.stopReason = string(message.stop_reason);
      state.model = string(message.model) || state.model;
      if (type === "assistant") this.updateContext(state, message.usage, ts, "claude_transcript");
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
      if (estimateNew) addContextText(state.contextText ??= contextText(state.compactedAt), item.body, ts);
      if (item.body.type === "tool_call" && !state.pending.includes(item.body.callId)) state.pending.push(item.body.callId);
      if (item.body.type === "tool_call_update") {
        const callId = item.body.callId;
        state.pending = state.pending.filter(id => id !== callId);
      }
      const key = /^(tool|result|notify):/.test(item.key) ? item.key : `${uuid || fallbackKey}:${item.key}`;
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
    if (mode) state.meta.details = mergeDetails(state.meta.details, { permissionMode: mode, updatedAt: ts });
    if (name === "SessionEnd") state.terminalEndedAt = Math.max(state.terminalEndedAt ?? 0, at);
    if (name === "SessionStart") state.terminalStartedAt = Math.max(state.terminalStartedAt ?? 0, at);
    const prompt = realPrompt(string(record.prompt) || string(record.prompt_text) || string(record.message)).trim();
    if (name === "UserPromptSubmit" && (record.prompt === undefined || prompt) && (!state.meta.lastPromptAt || ts > state.meta.lastPromptAt)) state.meta.lastPromptAt = ts;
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
      this.event(state, `tool:${callId}`, ts, { type: "tool_call", callId, name: tool, title: toolTitle(tool, record.tool_input), input: boundedRaw(record.tool_input ?? {}) }, record);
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
