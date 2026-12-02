import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentSource, HubEvent, Job, JobState, Page, SessionMeta, SessionStatus, SourceSettings } from "../model/index.ts";
import { McpSessionUsage } from "./observability.ts";
import { controlSettings, prefixedPrompt } from "./inputs.ts";
import { publicSession } from "../model/tasks.ts";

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
  sourceDiagnostics() { return [...this.sources.values()].flatMap(source => source.diagnostics?.() ?? []); }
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
  }
  readonly sessions = new Map<string, SessionMeta>();
  private sessionParents = new Map<string, string>();
  private sessionSettings = new Map<string, SessionMeta["controlSettings"]>();
  private states = new Map<string, SessionState>();
  private sources: Map<string, AgentSource>;
  private listeners = new Set<(event: HubEvent) => void>();
  private sessionListeners = new Set<SessionListener>();
  private jobListeners = new Set<(job: Job) => void>();
  private metadataJson = new Map<string, string>();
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
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_images (session_id TEXT NOT NULL, idx INTEGER NOT NULL, path TEXT NOT NULL, event_seq INTEGER NOT NULL, slot INTEGER NOT NULL,
        PRIMARY KEY(session_id, idx), UNIQUE(session_id, event_seq, slot));
      CREATE INDEX IF NOT EXISTS job_states ON jobs(state);
      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, snapshot_item TEXT,
        PRIMARY KEY (session_id, seq)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS event_snapshots ON events(session_id, snapshot_item)
        WHERE snapshot_item IS NOT NULL;
    `);
    for (const job of this.listJobs(undefined, Number.MAX_SAFE_INTEGER).reverse()) {
      if (job.sessionId) this.sessionSettings.set(job.sessionId, { ...this.sessionSettings.get(job.sessionId), ...controlSettings(job) });
    }
    for (const row of this.prepare("SELECT meta, seq FROM sessions").all()) {
      const meta = JSON.parse(row.meta as string) as SessionMeta;
      delete meta.mcpUsage;
      if (!meta.subagentOf) delete meta.parentSessionId;
      if (this.sources.get(meta.kind)?.durableHistory) {
        // Older hubs duplicated adapter history here and allocated a second seq.
        this.legacyHistory.add(meta.sessionId);
        continue;
      }
      if (this.sources.size && !this.sources.has(meta.kind)) continue;
      this.sessions.set(meta.sessionId, meta);
      this.metadataJson.set(meta.sessionId, row.meta as string);
      const seq = Number(row.seq);
      this.states.set(meta.sessionId, { seq, ring: [], ringFloor: seq });
    }
    this.flushTimer = setInterval(() => this.flush(), 250);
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

  saveJob(job: Job): void {
    const { queueOrder: _queueOrder, ...body } = job;
    const row = this.prepare("INSERT INTO jobs VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, body=excluded.body RETURNING rowid")
      .get(job.id, job.state, JSON.stringify(body))!;
    const meta = job.sessionId ? this.sessions.get(job.sessionId) : undefined;
    if (job.sessionId) {
      const settings = {};
      for (const saved of this.listJobs(undefined, Number.MAX_SAFE_INTEGER).reverse()) if (saved.sessionId === job.sessionId) Object.assign(settings, controlSettings(saved));
      this.sessionSettings.set(job.sessionId, settings);
    }
    if (meta) this.upsertSession(meta);
    for (const listener of this.jobListeners) listener(structuredClone({ ...job, queueOrder: Number(row.rowid) }));
  }

  getJob(id: string): Job | undefined {
    const row = this.prepare("SELECT rowid, body FROM jobs WHERE id=?").get(id);
    return row ? readJob(row) : undefined;
  }

  listJobs(state?: JobState, limit = 100): Job[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    const rows = state === undefined
      ? this.prepare("SELECT rowid, body FROM jobs ORDER BY rowid DESC LIMIT ?").all(limit)
      : this.prepare("SELECT rowid, body FROM jobs WHERE state=? ORDER BY rowid DESC LIMIT ?").all(state, limit);
    return rows.map(readJob);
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

  upsertSession(meta: SessionMeta): void {
    if (this.sessionSettings.has(meta.sessionId)) meta = { ...meta, controlSettings: this.sessionSettings.get(meta.sessionId) };
    const parentSessionId = this.sessionParents.get(meta.sessionId);
    if (parentSessionId) meta = { ...meta, parentSessionId };
    const usage = this.mcpUsage.get(meta.sessionId);
    if (usage) meta = { ...meta, mcpUsage: { lastCall: usage.lastCall, count: usage.count, call: usage.call, seq: usage.seq } };
    if (meta.sessionId !== `${meta.machine}:${meta.kind}:${meta.nativeId}`) throw new Error("Invalid session identity");
    const previous = this.sessions.get(meta.sessionId);
    const encoded = JSON.stringify(meta);
    if (this.metadataJson.get(meta.sessionId) === encoded) return;
    const current = !this.sources.get(meta.kind)?.durableHistory && previous?.updatedAt && meta.updatedAt && previous.updatedAt > meta.updatedAt
      ? previous
      : { ...previous, ...structuredClone(meta), updatedAt: meta.updatedAt ?? previous?.updatedAt };
    const state = this.states.get(meta.sessionId) ?? { seq: 0, ring: [], ringFloor: 0 };
    this.saveMeta(current, state.seq);
    this.sessions.set(meta.sessionId, current);
    this.metadataJson.set(meta.sessionId, JSON.stringify(current));
    this.states.set(meta.sessionId, state);
    if (!previous || JSON.stringify(previous) !== JSON.stringify(current)) this.notifySession(current, previous?.status);
  }

  private notifySession(meta: SessionMeta, previousStatus: SessionStatus | undefined): void {
    const copy = structuredClone(publicSession(meta));
    for (const listener of this.sessionListeners) listener(copy, previousStatus);
  }

  private saveMeta(meta: SessionMeta, seq: number): void {
    const { mcpUsage: _transientUsage, parentSessionId: _recordedParent, ...persistentMeta } = meta;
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
    if (!durableSource && event.type === "status_changed") {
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

  private transaction(action: () => void): void {
    this.db.exec("BEGIN");
    try { action(); this.db.exec("COMMIT"); }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private writeEvent(event: HubEvent, itemId?: string): void {
    if (itemId !== undefined) this.prepare("DELETE FROM events WHERE session_id=? AND snapshot_item=?").run(event.sessionId, itemId);
    this.prepare("INSERT OR REPLACE INTO events VALUES (?, ?, ?, ?)").run(event.sessionId, event.seq, JSON.stringify(event), itemId ?? null);
  }

  flush(): void {
    if (!this.pending.size) return;
    this.transaction(() => {
      for (const snapshot of this.pending.values()) {
        if (snapshot.type !== "message") continue;
        this.writeEvent(snapshot, snapshot.itemId);
        this.saveMeta(this.sessions.get(snapshot.sessionId)!, this.states.get(snapshot.sessionId)!.seq);
      }
    });
    this.pending.clear();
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
      const items = rows.slice(0, limit).reverse().map(row => JSON.parse(row.body as string) as HubEvent);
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
    const items = ordered.slice(-limit);
    return { items, nextCursor: items[0]?.seq ?? before, hasMore: ordered.length > limit };
  }

  private page(events: HubEvent[], since: number, limit: number): Page<HubEvent> {
    const items = events.slice(0, limit);
    return { items, nextCursor: items.at(-1)?.seq ?? since, hasMore: events.length > limit };
  }

  subscribe(listener: (event: HubEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  publicEvent(input: HubEvent): HubEvent {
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
    const job = this.listJobs(undefined, Number.MAX_SAFE_INTEGER).find(job => job.sessionId === event.sessionId && job.items?.length && Date.parse(job.startedAt ?? job.createdAt) <= Date.parse(event.ts) + 1000 && (event.text === job.prompt || event.text === prefixedPrompt(job.prompt, job.items, job.kind === "claude")));
    if (job?.items) {
      event.files ??= job.items.filter(item => item.type === "file").map(item => ({ name: item.name, path: item.path }));
      event.images ??= job.items.filter(item => item.type === "image").map(item => ({ src: item.path }));
    }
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

  close(): void {
    clearInterval(this.flushTimer);
    this.flush();
    this.listeners.clear();
    this.sessionListeners.clear();
    this.jobListeners.clear();
    this.db.close();
  }
}
