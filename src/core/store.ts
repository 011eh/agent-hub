import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentSource, HubEvent, Job, JobState, Page, SessionMeta, SessionStatus, SourceSettings, TaskSubscription, UncollectedCodexResult } from "../model/index.ts";
import { McpSessionUsage, log } from "./observability.ts";
import { controlSettings, prefixedPrompt } from "./inputs.ts";
import { messageFile } from "../model/excerpts.ts";
import { publicSession } from "../model/tasks.ts";
import { storedSubagentMessage } from "../model/subagent-messages.ts";

// Same result as text.replace(/(?:[A-Za-z]:[\\/]|\/(?:[^\s<>"']+\/)+)[^\r\n<>"']*?\.output/g, "[task output]") in linear
// time: that pattern's nested quantifier backtracks exponentially on long slash-separated text and blocked the event loop.
export function redactOutputPaths(text: string): string {
  if (!text.includes(".output")) return text;
  let out = "", from = 0;
  // A match never crosses \r \n < > " ', so each stretch between them is handled on its own.
  for (const segment of text.matchAll(/[^\r\n<>"']+/g)) {
    const base = segment.index, s = segment[0];
    const ends: number[] = [];
    for (let i = s.indexOf(".output"); i >= 0; i = s.indexOf(".output", i + 1)) ends.push(i);
    if (!ends.length) continue;
    const lastEnd = ends.at(-1)!;
    const prevSlash = new Int32Array(s.length), runEnd = new Int32Array(s.length + 1);
    for (let i = 0, slash = -1; i < s.length; i++) prevSlash[i] = slash = s[i] === "/" ? i : slash;
    runEnd[s.length] = s.length;
    for (let i = s.length - 1; i >= 0; i--) runEnd[i] = /\s/.test(s[i]!) ? i : runEnd[i + 1]!;
    const firstEnd = (at: number) => {
      let lo = 0, hi = ends.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (ends[mid]! < at) lo = mid + 1; else hi = mid; }
      return lo < ends.length ? ends[lo]! : -1;
    };
    for (let p = 0; p < s.length && p < lastEnd;) {
      let end = -1;
      if (/[A-Za-z]/.test(s[p]!) && s[p + 1] === ":" && (s[p + 2] === "/" || s[p + 2] === "\\")) end = firstEnd(p + 3);
      if (end < 0 && s[p] === "/" && p + 1 < s.length) {
        // The prefix takes the last slash of its whitespace-free run that still leaves an .output after it.
        const limit = Math.min(runEnd[p + 1]! - 1, lastEnd - 1);
        const q = limit >= p + 2 ? prevSlash[limit]! : -1;
        if (q >= p + 2) end = firstEnd(q + 1);
      }
      if (end < 0) { p++; continue; }
      out += text.slice(from, base + p) + "[task output]";
      from = base + end + 7;
      p = end + 7;
    }
  }
  return out + text.slice(from);
}

export function pageLimit(limit = 100): number {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
  return Math.min(limit, 500);
}

export function eventCursor(since = 0): number {
  if (!Number.isSafeInteger(since) || since < 0) throw new RangeError("since must be a nonnegative integer");
  return since;
}

interface SessionState {
  seq: number;
  ring: HubEvent[];
  // Every event after this cursor is still in the ring.
  ringFloor: number;
}

export interface SessionFavorite {
  sessionId: string;
  createdAt: string;
  title: string | null;
}

type SessionListener = (meta: SessionMeta, previousStatus: SessionStatus | undefined) => void;

function readJob(row: Record<string, unknown>): Job {
  return { ...JSON.parse(row.body as string) as Job, queueOrder: Number(row.rowid) };
}

export class HubStore {
  readonly mcpUsage: McpSessionUsage;
  accountLimits() { return [...this.sources.values()].flatMap(source => source.accountLimits?.() ?? []); }
  configureSources(settings: SourceSettings) {
    for (const source of this.sources.values()) {
      source.configure?.(settings);
      source.control?.configure?.({ idleMinutes: settings.claudeIdleMinutes ?? 30 });
    }
  }
  sourceDiagnostics() {
    return [...this.sources.values()].flatMap(source => {
      const diagnostics = source.diagnostics?.();
      return Array.isArray(diagnostics) ? diagnostics : [];
    });
  }
  claudeDiagnostics() {
    const diagnostics = this.sources.get("claude")?.diagnostics?.();
    return Array.isArray(diagnostics) ? undefined : diagnostics;
  }
  codexDiagnostics() {
    return this.sources.get("codex")?.codexHealth?.();
  }
  private observeMcp(event: HubEvent): void {
    for (const sessionId of this.mcpUsage.observe(event)) {
      const meta = this.sessions.get(sessionId);
      if (!meta) continue;
      const usage = this.mcpUsage.get(sessionId);
      const next = { ...meta, mcpUsage: usage ? { lastCall: usage.lastCall, count: usage.count, call: usage.call, seq: usage.seq } : undefined };
      this.sessions.set(sessionId, next);
      this.metadataJson.set(sessionId, JSON.stringify(next));
      this.notifySession(next, meta.status);
    }
    if (event.type === "tool_call_update") {
      const key = `${event.sessionId}:${event.callId}`;
      if (this.dispatchCalls.has(key) && ["completed", "failed"].includes(event.status ?? "")) {
        this.dispatchCalls.delete(key);
        // 结果可能是纯 JSON，也可能是转义在 MCP 内容块中的 JSON。
        const jobId = event.status === "completed" ? /\\?"id\\?"\s*:\s*\\?"([0-9a-f-]{36})\\?"/i.exec(event.output ?? "")?.[1] : undefined;
        if (jobId) this.linkDispatchedJob(jobId, event.sessionId);
        return;
      }
      const pending = this.parentCancelCalls.get(key);
      if (!pending || !["completed", "failed"].includes(event.status ?? "")) return;
      this.parentCancelCalls.delete(key);
      if (event.status === "failed") return;
      this.parentCancels.set(pending.jobId, { parentSessionId: pending.parentSessionId, at: pending.at });
      const job = this.getJob(pending.jobId);
      if (job?.state === "cancelled" && job.endedAt && Date.parse(pending.at) <= Date.parse(job.endedAt)) this.markJobReport(pending.jobId, "read", undefined, pending.at);
      return;
    }
    if (event.type !== "tool_call" ||
      !(/^mcp__(?:agenthub|wheelhouse|agent-hub)__/.test(event.name) || ["agenthub", "wheelhouse", "agent-hub"].includes(event.server ?? ""))) return;
    if (/(?:^|__)dispatch$/.test(event.name)) {
      this.dispatchCalls.add(`${event.sessionId}:${event.callId}`);
      return;
    }
    const input = event.input as { id?: unknown; json?: unknown } | null | undefined;
    let id = typeof input?.id === "string" ? input.id : undefined;
    if (!id && typeof input?.json === "string") {
      try {
        const parsed = JSON.parse(input.json) as { id?: unknown };
        if (typeof parsed.id === "string") id = parsed.id;
      } catch { /* tool input may be truncated */ }
    }
    if (!id) return;
    if (/(?:^|__)cancel_job$/.test(event.name)) {
      const job = this.getJob(id);
      if (job?.parentSessionId === event.sessionId) {
        this.parentCancelCalls.set(`${event.sessionId}:${event.callId}`, { jobId: id, parentSessionId: event.sessionId, at: event.ts });
      }
      return;
    }
    if (!/(?:^|__)get_job$/.test(event.name)) return;
    const job = this.getJob(id);
    if (!job || !["completed", "failed", "cancelled"].includes(job.state) || !job.endedAt) return;
    const readAt = Date.parse(event.ts), endedAt = Date.parse(job.endedAt);
    if (!Number.isFinite(readAt) || readAt < endedAt) return;
    for (const state of ["pending", "reminder"] as const) for (const item of this.subscriptions(state)) {
      if (item.targetId === id && item.subscriberId === event.sessionId) this.saveSubscription({ ...item, state: "read" });
    }
    if (job.parentSessionId === event.sessionId) this.markJobReport(id, "read", undefined, event.ts);
  }
  /**
   * 记录其 dispatch 调用返回了此任务的会话作为父会话。任务创建前进行的提示词匹配可能会漏掉
   * 事件迟到到达的调用方；返回的任务 id 可以精确识别它。
   */
  private linkDispatchedJob(id: string, parentSessionId: string): void {
    const job = this.getJob(id);
    if (!job || job.parentSessionId || job.reportForJobId || job.sessionId === parentSessionId) return;
    // 后续跟进不会移动已有父会话的会话。
    if (job.sessionId && this.sessionParents.has(job.sessionId)) return;
    this.lateParents.set(id, parentSessionId);
    this.saveJob(job);
    for (const listener of this.lateParentListeners) listener(this.getJob(id)!);
  }

  /** 将 dispatch 之后才找到的父会话应用到更早读取的任务对象上。 */
  adoptParent(job: Job): void {
    const parentSessionId = this.lateParents.get(job.id);
    if (!parentSessionId) return;
    job.parentSessionId ??= parentSessionId;
    if (job.sessionId && job.parentSessionId === parentSessionId) this.setSessionParent(job.sessionId, parentSessionId);
  }

  subscribeLateParents(listener: (job: Job) => void): () => void {
    this.lateParentListeners.add(listener);
    return () => { this.lateParentListeners.delete(listener); };
  }

  parentCancelledJob(id: string, parentSessionId: string, endedAt: string): boolean {
    const cancel = this.parentCancels.get(id);
    return cancel?.parentSessionId === parentSessionId && Number.isFinite(Date.parse(cancel.at)) && Date.parse(cancel.at) <= Date.parse(endedAt);
  }
  readonly sessions = new Map<string, SessionMeta>();
  private sessionParents = new Map<string, string>();
  private sessionSettings = new Map<string, SessionMeta["controlSettings"]>();
  private persistedTurnMarkers = new Map<string, Pick<SessionMeta, "lastTurnMarker" | "lastTurnMarkerAt">>();
  private persistedTurnStarts = new Map<string, string>();
  private codexResultLinks = new Map<string, { job: string; parentId: string; tag?: string; nativeId?: string }>();
  private codexResults = new Map<string, UncollectedCodexResult[]>();
  private states = new Map<string, SessionState>();
  private sources: Map<string, AgentSource>;
  private listeners = new Set<(event: HubEvent) => void>();
  private sessionListeners = new Set<SessionListener>();
  private sessionRemovalListeners = new Set<(sessionId: string) => void>();
  private jobListeners = new Set<(job: Job) => void>();
  private parentCancels = new Map<string, { parentSessionId: string; at: string }>();
  private parentCancelCalls = new Map<string, { jobId: string; parentSessionId: string; at: string }>();
  private dispatchCalls = new Set<string>();
  private lateParents = new Map<string, string>();
  private lateParentListeners = new Set<(job: Job) => void>();
  private metadataJson = new Map<string, string>();
  private sessionFavorites = new Map<string, SessionFavorite>();
  private legacyHistory = new Set<string>();
  private pending = new Map<string, HubEvent>();
  private db: DatabaseSync;
  private statements = new Map<string, StatementSync>();
  private ringSize: number;
  private flushTimer: ReturnType<typeof setInterval>;

  constructor(database: string, sources: AgentSource[] = [], ringSize = 1000, mcpCallRetention = 20000) {
    if (!Number.isSafeInteger(ringSize) || ringSize < 1) throw new RangeError("ringSize must be positive");
    this.mcpUsage = new McpSessionUsage(mcpCallRetention);
    if (database !== ":memory:") mkdirSync(dirname(database), { recursive: true });
    this.db = new DatabaseSync(database);
    this.ringSize = ringSize;
    this.sources = new Map(sources.map(source => [source.kind, source]));
    for (const source of sources) source.observeEvents?.(event => this.observeMcp(event));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, meta TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_favorites (session_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, title TEXT);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_result_actions (job TEXT PRIMARY KEY, dispatch_id TEXT, accepted INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS codex_result_dispatch ON codex_result_actions(dispatch_id);
      CREATE TABLE IF NOT EXISTS task_subscriptions (id TEXT PRIMARY KEY, state TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS task_subscription_states ON task_subscriptions(state);
      CREATE TABLE IF NOT EXISTS session_images (session_id TEXT NOT NULL, idx INTEGER NOT NULL, path TEXT NOT NULL, event_seq INTEGER NOT NULL, slot INTEGER NOT NULL,
        PRIMARY KEY(session_id, idx), UNIQUE(session_id, event_seq, slot));
      CREATE INDEX IF NOT EXISTS job_states ON jobs(state);
      CREATE INDEX IF NOT EXISTS job_parent_session ON jobs(json_extract(body, '$.parentSessionId'));
      CREATE INDEX IF NOT EXISTS job_session ON jobs(json_extract(body, '$.sessionId'));
      CREATE INDEX IF NOT EXISTS job_report_for ON jobs(json_extract(body, '$.reportForJobId'));
      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, snapshot_item TEXT,
        PRIMARY KEY (session_id, seq)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS event_snapshots ON events(session_id, snapshot_item)
        WHERE snapshot_item IS NOT NULL;
    `);
    for (const row of this.prepare("SELECT session_id, created_at, title FROM session_favorites").all()) {
      const favorite = { sessionId: row.session_id as string, createdAt: row.created_at as string, title: row.title as string | null };
      this.sessionFavorites.set(favorite.sessionId, favorite);
    }
    for (const job of this.listJobs(undefined, Number.MAX_SAFE_INTEGER).reverse()) {
      if (job.sessionId) this.sessionSettings.set(job.sessionId, { ...this.sessionSettings.get(job.sessionId), ...controlSettings(job) });
    }
    for (const row of this.prepare("SELECT meta, seq FROM sessions").all()) {
      const meta = JSON.parse(row.meta as string) as SessionMeta;
      delete meta.favorite;
      delete meta.sourceMissing;
      delete meta.mcpUsage;
      delete meta.uncollectedCodexResults;
      if (meta.lastTurnStartedAt) this.persistedTurnStarts.set(meta.sessionId, meta.lastTurnStartedAt);
      if (!meta.subagentOf) delete meta.parentSessionId;
      if (this.sources.get(meta.kind)?.durableHistory) {
        if (meta.lastTurnMarker && meta.lastTurnMarkerAt) {
          this.persistedTurnMarkers.set(meta.sessionId, { lastTurnMarker: meta.lastTurnMarker, lastTurnMarkerAt: meta.lastTurnMarkerAt });
        }
        meta.stale = true;
        meta.staleReason = "cached";
        meta.loaded = false;
        meta.capabilities = { ...meta.capabilities, liveDelta: false, control: false };
        delete meta.pendingApprovals;
        delete meta.pendingAsyncQuestion;
        delete meta.terminal;
        // Older hubs duplicated adapter history here and allocated a second seq.
        this.legacyHistory.add(meta.sessionId);
      }
      if (this.sources.size && !this.sources.has(meta.kind)) continue;
      meta.favorite = this.isFavorite(meta.sessionId);
      this.sessions.set(meta.sessionId, meta);
      this.metadataJson.set(meta.sessionId, meta.staleReason === "cached" ? JSON.stringify(meta) : row.meta as string);
      const seq = Number(row.seq);
      this.states.set(meta.sessionId, { seq, ring: [], ringFloor: seq });
    }
    this.flushTimer = setInterval(() => {
      try { this.flush(); }
      catch (error) { log.error("core", `Store flush failed. ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`); }
    }, 250);
    this.flushTimer.unref();
  }

  async reportContext(kind: string, payload: unknown): Promise<boolean> {
    const source = this.sources.get(kind);
    const meta = await source?.reportContext?.(payload);
    if (!meta) return false;
    this.upsertSession(meta);
    return true;
  }

  source(kind: string): AgentSource | undefined { return this.sources.get(kind); }

  reconcileSource(kind: string, sessionIds: ReadonlySet<string>): void {
    for (const [id, meta] of this.sessions) {
      if (meta.kind !== kind || sessionIds.has(id)) continue;
      this.prepare("DELETE FROM sessions WHERE id=?").run(id);
      this.sessions.delete(id);
      this.metadataJson.delete(id);
      this.states.delete(id);
      this.persistedTurnMarkers.delete(id);
      this.persistedTurnStarts.delete(id);
      this.codexResults.delete(id);
      const favorite = this.sessionFavorites.get(id);
      if (favorite) this.notifySession(this.favoriteSession(id)!, meta.status);
      else for (const listener of this.sessionRemovalListeners) listener(id);
    }
  }

  isFavorite(sessionId: string): boolean { return this.sessionFavorites.has(sessionId); }

  favorites(): SessionFavorite[] {
    return [...this.sessionFavorites.values()].map(favorite => ({ ...favorite }));
  }

  favoriteSession(sessionId: string): SessionMeta | undefined {
    const favorite = this.sessionFavorites.get(sessionId);
    if (!favorite) return;
    const session = this.sessions.get(sessionId);
    if (session) return { ...session, favorite: true };
    const first = sessionId.indexOf(":");
    const second = first < 0 ? -1 : sessionId.indexOf(":", first + 1);
    const machine = first < 0 ? "unknown" : sessionId.slice(0, first);
    const kind = first < 0 || second < 0 ? "unknown" : sessionId.slice(first + 1, second);
    const nativeId = second < 0 ? sessionId : sessionId.slice(second + 1);
    return {
      sessionId, machine, kind, nativeId, title: favorite.title ?? nativeId,
      status: "unknown", startedAt: favorite.createdAt, updatedAt: favorite.createdAt,
      capabilities: { liveDelta: false, status: false, control: false },
      favorite: true, sourceMissing: true,
    };
  }

  setFavorite(sessionId: string, favorite: boolean): SessionMeta | undefined {
    const existing = this.sessions.get(sessionId);
    const previousFavorite = this.sessionFavorites.get(sessionId);
    if (favorite) {
      if (!existing && !previousFavorite) return;
      const title = existing?.title?.trim() || previousFavorite?.title || existing?.nativeId || sessionId;
      const row = previousFavorite ?? { sessionId, createdAt: new Date().toISOString(), title };
      if (row.title !== title) row.title = title;
      this.prepare("INSERT INTO session_favorites (session_id, created_at, title) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET title=excluded.title")
        .run(row.sessionId, row.createdAt, row.title);
      this.sessionFavorites.set(sessionId, row);
      const next = existing ? { ...existing, favorite: true } : this.favoriteSession(sessionId)!;
      if (existing) this.sessions.set(sessionId, next);
      this.notifySession(next, existing?.status);
      return next;
    }
    if (!previousFavorite) return existing ? { ...existing, favorite: false } : undefined;
    this.prepare("DELETE FROM session_favorites WHERE session_id=?").run(sessionId);
    this.sessionFavorites.delete(sessionId);
    if (existing) {
      const next = { ...existing, favorite: false };
      this.sessions.set(sessionId, next);
      this.notifySession(next, existing.status);
      return next;
    }
    for (const listener of this.sessionRemovalListeners) listener(sessionId);
    return;
  }

  private updateFavoriteTitle(sessionId: string, title: string | undefined): void {
    const favorite = this.sessionFavorites.get(sessionId);
    const next = title?.trim();
    if (!favorite || !next || favorite.title === next) return;
    favorite.title = next;
    this.prepare("UPDATE session_favorites SET title=? WHERE session_id=?").run(next, sessionId);
  }

  saveJob(job: Job, codexResults?: string[]): void {
    this.adoptParent(job);
    const { queueOrder: _queueOrder, ...body } = job;
    const save = () => this.prepare("INSERT INTO jobs VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, body=excluded.body RETURNING rowid")
      .get(job.id, job.state, JSON.stringify(body))!;
    let row;
    if (codexResults?.length) {
      row = this.transaction(() => {
        const stored = save();
        for (const result of codexResults) this.prepare("INSERT OR REPLACE INTO codex_result_actions VALUES (?, ?, 0)").run(result, job.id);
        return stored;
      });
    } else row = save();
    const meta = job.sessionId ? this.sessions.get(job.sessionId) : undefined;
    if (job.sessionId) {
      if (job.tag?.trim() && !this.jobTitles.get(job.sessionId)) this.jobTitles.set(job.sessionId, job.tag.trim().slice(0, 120));
      const settings = {};
      for (const saved of this.listSessionJobs(job.sessionId).reverse()) Object.assign(settings, controlSettings(saved));
      this.sessionSettings.set(job.sessionId, settings);
    }
    if (meta) this.upsertSession(meta);
    for (const listener of this.jobListeners) listener(structuredClone({ ...job, queueOrder: Number(row.rowid) }));
  }

  markJobReport(id: string, state: NonNullable<Job["parentReportState"]>, reportJobId?: string, at = new Date().toISOString()): Job | undefined {
    const job = this.getJob(id);
    if (!job) return;
    job.parentReportState = state;
    if (reportJobId) job.parentReportJobId = reportJobId;
    if (state === "read") job.parentResultReadAt = at;
    if (state !== "reminder") delete job.parentReportWaitForTerminalClose;
    this.saveJob(job);
    if (state === "read" && job.parentSessionId) {
      const parent = this.sessions.get(job.parentSessionId);
      if (parent) this.notifySession(parent, parent.status);
    }
    return this.getJob(id);
  }

  getJob(id: string): Job | undefined {
    const row = this.prepare("SELECT rowid, body FROM jobs WHERE id=?").get(id);
    return row ? readJob(row) : undefined;
  }

  saveSubscription(subscription: TaskSubscription): void {
    this.prepare("INSERT INTO task_subscriptions VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, body=excluded.body")
      .run(subscription.id, subscription.state, JSON.stringify(subscription));
  }

  getSubscription(id: string): TaskSubscription | undefined {
    const row = this.prepare("SELECT body FROM task_subscriptions WHERE id=?").get(id);
    return row ? JSON.parse(row.body as string) as TaskSubscription : undefined;
  }

  subscriptions(state: TaskSubscription["state"]): TaskSubscription[] {
    return this.prepare("SELECT body FROM task_subscriptions WHERE state=? ORDER BY rowid").all(state).map(row => JSON.parse(row.body as string) as TaskSubscription);
  }

  jobByClientRequestId(id: string): Job | undefined {
    const row = this.prepare("SELECT rowid, body FROM jobs WHERE json_extract(body, '$.clientRequestId')=? ORDER BY rowid DESC LIMIT 1").get(id);
    return row ? readJob(row) : undefined;
  }

  hasJobCwd(cwd: string): boolean {
    return !!this.prepare("SELECT 1 FROM jobs WHERE json_extract(body, '$.cwd')=? LIMIT 1").get(cwd);
  }

  listJobs(state?: JobState, limit = 100): Job[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    const rows = state === undefined
      ? this.prepare("SELECT rowid, body FROM jobs ORDER BY rowid DESC LIMIT ?").all(limit)
      : this.prepare("SELECT rowid, body FROM jobs WHERE state=? ORDER BY rowid DESC LIMIT ?").all(state, limit);
    return rows.map(readJob);
  }

  jobResultReminders(): Job[] {
    return this.prepare("SELECT rowid, body FROM jobs WHERE json_extract(body, '$.parentReportState')='reminder' ORDER BY rowid DESC").all().map(readJob);
  }

  listChildJobs(parentSessionId: string): Job[] {
    return this.prepare("SELECT rowid, body FROM jobs WHERE json_extract(body, '$.parentSessionId')=? ORDER BY rowid DESC").all(parentSessionId).map(readJob);
  }

  jobReportFor(id: string): Job | undefined {
    const row = this.prepare("SELECT rowid, body FROM jobs WHERE json_extract(body, '$.reportForJobId')=? ORDER BY rowid DESC LIMIT 1").get(id);
    return row ? readJob(row) : undefined;
  }

  /** Jobs of one session, newest first, without parsing every job in the table. */
  listSessionJobs(sessionId: string): Job[] {
    return this.prepare("SELECT rowid, body FROM jobs WHERE json_extract(body, '$.sessionId') = ? ORDER BY rowid DESC").all(sessionId).map(readJob);
  }

  subscribeJobs(listener: (job: Job) => void): () => void {
    this.jobListeners.add(listener);
    return () => { this.jobListeners.delete(listener); };
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  async removeDuplicateHistory(): Promise<void> {
    for (const sessionId of this.legacyHistory) {
      this.prepare("DELETE FROM events WHERE session_id=?").run(sessionId);
      this.legacyHistory.delete(sessionId);
      await setImmediate();
    }
  }

  setSessionParent(childId: string, parentId: string): void {
    if (childId === parentId || this.sessionParents.get(childId) === parentId) return;
    // Reject cycles even when the referenced sessions have not been discovered yet.
    for (let ancestor: string | undefined = parentId; ancestor; ancestor = this.sessionParents.get(ancestor)) {
      if (ancestor === childId) return;
    }
    this.sessionParents.set(childId, parentId);
    const child = this.sessions.get(childId);
    if (child) this.upsertSession({ ...child, parentSessionId: parentId });
  }

  recordCodexResultLink(job: string, parentId: string, tag?: string, nativeId?: string): void {
    this.codexResultLinks.set(job, { job, parentId, tag, nativeId });
  }

  knownCodexResultLinks() { return [...this.codexResultLinks.values()]; }

  codexResultHandled(job: string): boolean {
    return !!this.prepare(`SELECT 1 FROM codex_result_actions a LEFT JOIN jobs d ON d.id=a.dispatch_id
      WHERE a.job=? AND (a.accepted=1 OR d.state IN ('queued','running','completed'))`).get(job);
  }

  dismissCodexResults(jobs: string[]): void {
    this.transaction(() => {
      for (const job of jobs) this.prepare("INSERT OR REPLACE INTO codex_result_actions VALUES (?, NULL, 1)").run(job);
    });
  }

  acceptCodexResultContinuation(id: string): void {
    this.prepare("UPDATE codex_result_actions SET accepted=1 WHERE dispatch_id=? AND accepted=0").run(id);
  }

  setUncollectedCodexResults(sessionId: string, results: UncollectedCodexResult[]): void {
    const meta = this.sessions.get(sessionId);
    if (!meta || JSON.stringify(meta.uncollectedCodexResults ?? []) === JSON.stringify(results)) return;
    if (results.length) this.codexResults.set(sessionId, results);
    else this.codexResults.delete(sessionId);
    this.upsertSession({ ...meta, uncollectedCodexResults: results.length ? results : undefined });
  }

  private jobTitles = new Map<string, string | null>();

  /** Tag of the first dispatch job that created this session; null when it has none. */
  private jobTitle(sessionId: string): string | null {
    let title = this.jobTitles.get(sessionId);
    if (title === undefined) {
      title = this.listSessionJobs(sessionId).reverse().find(job => job.tag?.trim())?.tag?.trim().slice(0, 120) ?? null;
      this.jobTitles.set(sessionId, title);
    }
    return title;
  }

  upsertSession(meta: SessionMeta): void {
    const { favorite: _favorite, sourceMissing: _sourceMissing, ...sourceMeta } = meta;
    meta = sourceMeta;
    const previousStart = this.persistedTurnStarts.get(meta.sessionId);
    const start = meta.lastTurnStartedAt ? Date.parse(meta.lastTurnStartedAt) : NaN;
    if (Number.isFinite(start) && (!previousStart || start > Date.parse(previousStart))) {
      this.persistedTurnStarts.set(meta.sessionId, new Date(start).toISOString());
    }
    const lastTurnStartedAt = this.persistedTurnStarts.get(meta.sessionId);
    const uncollectedCodexResults = this.codexResults.get(meta.sessionId);
    if (lastTurnStartedAt !== meta.lastTurnStartedAt || uncollectedCodexResults !== meta.uncollectedCodexResults) {
      meta = { ...meta, lastTurnStartedAt, uncollectedCodexResults };
    }
    if (this.sessionSettings.has(meta.sessionId)) meta = { ...meta, controlSettings: this.sessionSettings.get(meta.sessionId) };
    // A dispatch tag names the session, since prompt-derived titles look identical across delegated tasks.
    const jobTitle = this.jobTitle(meta.sessionId);
    if (jobTitle && meta.title !== jobTitle) meta = { ...meta, title: jobTitle };
    // The first source snapshot replaces the restored row, including omitted optional fields.
    const stored = this.sessions.get(meta.sessionId);
    const previous = stored?.staleReason === "cached" && meta.staleReason !== "cached" ? undefined : stored;
    if (!this.sources.get(meta.kind)?.durableHistory && previous?.updatedAt && meta.updatedAt && previous.updatedAt > meta.updatedAt) return;
    if (meta.status === "running" || meta.status === "compacting" || meta.status === "waiting_approval") {
      this.persistedTurnMarkers.delete(meta.sessionId);
      meta = { ...meta, lastTurnMarker: undefined, lastTurnMarkerAt: undefined };
    } else if (!meta.lastTurnMarker) {
      const persistedMarker = this.persistedTurnMarkers.get(meta.sessionId);
      if (persistedMarker && (!meta.lastPromptAt || persistedMarker.lastTurnMarkerAt! >= meta.lastPromptAt)) meta = { ...meta, ...persistedMarker };
    }
    const parentSessionId = this.sessionParents.get(meta.sessionId);
    if (parentSessionId) meta = { ...meta, parentSessionId };
    const usage = this.mcpUsage.get(meta.sessionId);
    if (usage) meta = { ...meta, mcpUsage: { lastCall: usage.lastCall, count: usage.count, call: usage.call, seq: usage.seq } };
    if (meta.sessionId !== `${meta.machine}:${meta.kind}:${meta.nativeId}`) throw new Error("Invalid session identity");
    const encoded = JSON.stringify(meta);
    if (this.metadataJson.get(meta.sessionId) === encoded) return;
    const current = { ...previous, ...structuredClone(meta), updatedAt: meta.updatedAt ?? previous?.updatedAt, favorite: this.isFavorite(meta.sessionId) };
    this.updateFavoriteTitle(meta.sessionId, current.title ?? current.nativeId);
    if (meta.status !== "error") current.lastError = undefined;
    if (meta.status === "running" || meta.status === "compacting" || meta.status === "waiting_approval") {
      current.lastTurnMarker = undefined;
      current.lastTurnMarkerAt = undefined;
    }
    else if (!meta.lastTurnMarker && previous?.lastTurnMarker && previous.lastTurnMarkerAt &&
      (!meta.lastPromptAt || previous.lastTurnMarkerAt >= meta.lastPromptAt)) {
      current.lastTurnMarker = previous.lastTurnMarker;
      current.lastTurnMarkerAt = previous.lastTurnMarkerAt;
    }
    const state = this.states.get(meta.sessionId) ?? { seq: 0, ring: [], ringFloor: 0 };
    this.saveMeta(current, state.seq);
    this.sessions.set(meta.sessionId, current);
    this.metadataJson.set(meta.sessionId, encoded);
    this.states.set(meta.sessionId, state);
    if (!previous || JSON.stringify(previous) !== JSON.stringify(current)) this.notifySession(current, previous?.status);
  }

  private notifySession(meta: SessionMeta, previousStatus: SessionStatus | undefined): void {
    const copy = structuredClone(publicSession({ ...meta, favorite: this.isFavorite(meta.sessionId) }));
    for (const listener of this.sessionListeners) listener(copy, previousStatus);
  }

  private saveMeta(meta: SessionMeta, seq: number): void {
    if (meta.staleReason === "cached") return;
    const { mcpUsage: _transientUsage, parentSessionId: _recordedParent, uncollectedCodexResults: _externalResults, favorite: _favorite, sourceMissing: _sourceMissing, ...persistentMeta } = meta;
    if (meta.subagentOf) Object.assign(persistentMeta, { parentSessionId: meta.parentSessionId });
    this.prepare("INSERT INTO sessions VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET meta=excluded.meta, seq=excluded.seq")
      .run(meta.sessionId, JSON.stringify(persistentMeta), seq);
  }

  append(input: HubEvent): HubEvent {
    const meta = this.sessions.get(input.sessionId);
    const state = this.states.get(input.sessionId);
    if (!meta || !state) throw new Error(`Session metadata must be registered before events: ${input.sessionId}`);
    eventCursor(input.seq);
    if (input.type !== "message_delta") this.flush();
    const durableSource = this.sources.get(meta.kind)?.durableHistory;
    const event = structuredClone({ ...input, seq: durableSource ? input.seq : Math.max(state.seq + 1, input.seq) }) as HubEvent;
    if (!Number.isSafeInteger(event.seq)) throw new Error("Invalid event sequence");
    this.observeMcp(event);
    const updatedMeta = { ...this.sessions.get(event.sessionId)!, updatedAt: meta.updatedAt && meta.updatedAt > event.ts ? meta.updatedAt : event.ts };
    const currentTurnEvent = event.type === "status_changed" &&
      (!meta.lastPromptAt || event.ts >= meta.lastPromptAt) &&
      (!meta.lastTurnMarkerAt || event.ts >= meta.lastTurnMarkerAt);
    if (currentTurnEvent) {
      if (event.status === "running") {
        updatedMeta.lastTurnMarker = undefined;
        updatedMeta.lastTurnMarkerAt = undefined;
        this.persistedTurnMarkers.delete(event.sessionId);
      } else if (event.marker) {
        updatedMeta.lastTurnMarker = event.marker;
        updatedMeta.lastTurnMarkerAt = event.ts;
        if (durableSource) this.persistedTurnMarkers.set(event.sessionId, { lastTurnMarker: event.marker, lastTurnMarkerAt: event.ts });
      }
    }
    if (!durableSource && currentTurnEvent) {
      updatedMeta.status = event.status;
      if (event.status === "error") updatedMeta.lastError = { message: event.error || "Turn failed", at: event.ts };
      else if (event.status === "running" || event.status === "idle") updatedMeta.lastError = undefined;
    }
    if (durableSource) {
      this.saveMeta(updatedMeta, event.seq);
    } else if (event.type === "message_delta") {
      const key = JSON.stringify([event.sessionId, event.itemId]);
      let previous = this.pending.get(key);
      if (!previous) {
        const row = this.prepare("SELECT body FROM events WHERE session_id=? AND snapshot_item=?").get(event.sessionId, event.itemId);
        if (row) previous = JSON.parse(row.body as string) as HubEvent;
      }
      const text = previous?.type === "message" ? previous.text : "";
      this.pending.set(key, { sessionId: event.sessionId, seq: event.seq, ts: event.ts,
        type: "message", role: "assistant", itemId: event.itemId, text: text + event.text });
    } else {
      this.transaction(() => {
        if (event.type === "message" && event.itemId) {
          this.prepare("DELETE FROM events WHERE session_id=? AND snapshot_item=?").run(event.sessionId, event.itemId);
        }
        this.writeEvent(event, event.type === "message" ? event.itemId : undefined);
        this.saveMeta(updatedMeta, event.seq);
      });
    }
    state.seq = event.seq;
    if (durableSource) state.ringFloor = event.seq;
    else {
      state.ring.push(event);
      if (state.ring.length > this.ringSize) state.ringFloor = state.ring.shift()!.seq;
    }
    this.sessions.set(event.sessionId, updatedMeta);
    this.metadataJson.set(event.sessionId, JSON.stringify(updatedMeta));
    if (JSON.stringify(meta) !== JSON.stringify(updatedMeta)) this.notifySession(updatedMeta, meta.status);
    for (const listener of this.listeners) listener(event);
    return event;
  }

  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN");
    try { const result = action(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private writeEvent(event: HubEvent, itemId?: string): void {
    if (itemId !== undefined) this.prepare("DELETE FROM events WHERE session_id=? AND snapshot_item=?").run(event.sessionId, itemId);
    this.prepare("INSERT OR REPLACE INTO events VALUES (?, ?, ?, ?)").run(event.sessionId, event.seq, JSON.stringify(event), itemId ?? null);
  }

  flush(): void {
    if (!this.pending.size) return;
    try {
      this.transaction(() => {
        for (const snapshot of this.pending.values()) {
          if (snapshot.type !== "message") continue;
          const meta = this.sessions.get(snapshot.sessionId);
          const state = this.states.get(snapshot.sessionId);
          if (!meta || !state) continue;
          this.writeEvent(snapshot, snapshot.itemId);
          this.saveMeta(meta, state.seq);
        }
      });
    }
    finally {
      // A failing batch must not be retried every 250ms forever.
      this.pending.clear();
    }
  }

  async readEvents(sessionId: string, since = 0, requestedLimit = 100): Promise<Page<HubEvent>> {
    const limit = pageLimit(requestedLimit);
    eventCursor(since);
    const meta = this.sessions.get(sessionId);
    const source = meta && this.sources.get(meta.kind);
    if (source?.durableHistory && meta) return source.readEvents(meta.nativeId, since, limit);
    const state = this.states.get(sessionId);
    if (state && since >= state.ringFloor && state.ring.length) {
      return this.page(state.ring.filter(event => event.seq > since), since, limit);
    }
    this.flush();
    const rows = this.prepare("SELECT body FROM events WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?").all(sessionId, since, limit + 1);
    if (rows.length) return this.page(rows.map(row => JSON.parse(row.body as string) as HubEvent), since, limit);
    if (source) return source.readEvents(meta.nativeId, since, limit);
    return { items: [], nextCursor: since, hasMore: false };
  }

  async readTail(sessionId: string, requestedLimit = 100): Promise<Page<HubEvent>> {
    const page = await this.readBefore(sessionId, Number.MAX_SAFE_INTEGER, requestedLimit);
    return { ...page, nextCursor: page.items.at(-1)?.seq ?? 0 };
  }

  async readBefore(sessionId: string, before: number, requestedLimit = 100): Promise<Page<HubEvent>> {
    eventCursor(before);
    const limit = pageLimit(requestedLimit);
    const meta = this.sessions.get(sessionId);
    const source = meta && this.sources.get(meta.kind);
    if (source?.durableHistory && source.readBefore && meta) return source.readBefore(meta.nativeId, before, limit);
    this.flush();
    const rows = this.prepare("SELECT body FROM events WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT ?")
      .all(sessionId, before, limit + 1);
    if (rows.length > limit) {
      const items = rows.slice(0, limit).reverse().map(row => this.historyEvent(JSON.parse(row.body as string) as HubEvent));
      return { items, nextCursor: items[0]?.seq ?? before, hasMore: rows.length > limit };
    }
    let all: HubEvent[] = [];
    let cursor = 0;
    let page: Page<HubEvent>;
    while (source && meta) {
      page = await source.readEvents(meta.nativeId, cursor, 500);
      all = [...all, ...page.items.filter(event => event.seq < before)].slice(-limit - 1);
      if (!page.hasMore || page.items.some(event => event.seq >= before)) break;
      if (page.nextCursor <= cursor) throw new Error("Source cursor did not advance");
      cursor = page.nextCursor;
    }
    const merged = new Map(all.map(event => [event.seq, event]));
    for (const row of rows) {
      const event = JSON.parse(row.body as string) as HubEvent;
      merged.set(event.seq, event);
    }
    const ordered = [...merged.values()].sort((a, b) => a.seq - b.seq);
    const items = ordered.slice(-limit).map(event => this.historyEvent(event));
    return { items, nextCursor: items[0]?.seq ?? before, hasMore: ordered.length > limit };
  }

  private page(events: HubEvent[], since: number, limit: number): Page<HubEvent> {
    const items = events.slice(0, limit).map(event => this.historyEvent(event));
    return { items, nextCursor: items.at(-1)?.seq ?? since, hasMore: events.length > limit };
  }

  private historyEvent(event: HubEvent): HubEvent {
    return this.sessions.get(event.sessionId)?.kind === "codex" ? storedSubagentMessage(event) : event;
  }

  subscribe(listener: (event: HubEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  publicEvent(input: HubEvent, registerImagePaths = true): HubEvent {
    input = this.historyEvent(input);
    const paths = this.sessions.get(input.sessionId)?.tasks?.map(task => task.outputPath).filter((path): path is string => !!path) ?? [];
    const encoded = JSON.stringify(input, (key, value: unknown) => {
      if (["outputPath", "outputFile", "output_file", "output-file"].includes(key)) return undefined;
      if (typeof value !== "string") return value;
      for (const path of paths) value = (value as string).replaceAll(path, "[task output]");
      return redactOutputPaths(value as string);
    });
    input = JSON.parse(encoded) as HubEvent;
    if (input.type !== "message" || input.role !== "user") return input;
    const event = structuredClone(input);
    const eligibleJobs = this.listSessionJobs(event.sessionId).filter(job =>
      Date.parse(job.startedAt ?? job.createdAt) <= Date.parse(event.ts) + 1000);
    const mergedJobs = new Map<string, Job[]>();
    for (const job of [...eligibleJobs].reverse()) {
      if (!job.mergedInto) continue;
      const members = mergedJobs.get(job.mergedInto) ?? [];
      members.push(job);
      mergedJobs.set(job.mergedInto, members);
    }
    for (const job of eligibleJobs) {
      if (job.mergedInto) continue;
      const members = [job, ...mergedJobs.get(job.id) ?? []];
      const items = members.flatMap(member => member.items ?? []);
      if (!items.length) continue;
      const prompt = members.map(member => member.prompt).join("\n\n");
      if (event.text !== prompt && event.text !== prefixedPrompt(prompt, items, job.kind === "claude")) continue;
      const files = items.filter(item => item.type === "file").map(messageFile);
      // Transcripts can carry the excerpts without the whole files sent alongside them.
      if (!event.files || event.files.every(file => file.lines && files.some(sent => sent.path === file.path &&
        sent.lines?.start === file.lines!.start && sent.lines.end === file.lines!.end))) event.files = files;
      event.images ??= items.filter(item => item.type === "image").map(item => ({ src: item.path }));
      break;
    }
    if (!registerImagePaths) return event;
    event.images = event.images?.map((image, slot) => {
      if (!isAbsolute(image.src) || image.src.startsWith("/api/")) return image;
      let row = this.prepare("SELECT idx FROM session_images WHERE session_id=? AND event_seq=? AND slot=?").get(event.sessionId, event.seq, slot);
      if (!row) {
        const next = this.prepare("SELECT COALESCE(MAX(idx), -1) + 1 AS idx FROM session_images WHERE session_id=?").get(event.sessionId)!;
        this.prepare("INSERT OR IGNORE INTO session_images VALUES (?, ?, ?, ?, ?)").run(event.sessionId, next.idx!, image.src, event.seq, slot);
        row = next;
      }
      return { src: `/api/sessions/${encodeURIComponent(event.sessionId)}/images/${row.idx}` };
    });
    return event;
  }

  async imagePath(sessionId: string, index: number): Promise<string | undefined> {
    const lookup = () => this.prepare("SELECT path FROM session_images WHERE session_id=? AND idx=?").get(sessionId, index)?.path as string | undefined;
    if (lookup()) return lookup();
    let cursor = 0;
    for (;;) {
      const page = await this.readEvents(sessionId, cursor, 500);
      for (const event of page.items) this.publicEvent(event);
      if (lookup() || !page.hasMore || page.nextCursor <= cursor) return lookup();
      cursor = page.nextCursor;
    }
  }

  subscribeSessions(listener: SessionListener): () => void {
    this.sessionListeners.add(listener);
    return () => { this.sessionListeners.delete(listener); };
  }

  subscribeSessionRemovals(listener: (sessionId: string) => void): () => void {
    this.sessionRemovalListeners.add(listener);
    return () => { this.sessionRemovalListeners.delete(listener); };
  }

  close(): void {
    clearInterval(this.flushTimer);
    this.flush();
    this.listeners.clear();
    this.sessionListeners.clear();
    this.sessionRemovalListeners.clear();
    this.jobListeners.clear();
    this.db.close();
  }
}
