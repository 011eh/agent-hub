import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { HubEvent } from "../../model/index.ts";
import { SUMMARY_FORMAT_VERSION, type RolloutSummary, type Summary, type SummaryStamp } from "./rollout.ts";
import { digest, storedEvent, type MappedEvent, type CompactionIdentity } from "./mapping.ts";
import { hasSessionContent, hasVisibleText } from "../../model/session.ts";
import type { CodexHookState, HookSpoolCheckpoint } from "./hooks.ts";

export interface EventRow {
  seq: number;
  event_key: string;
  body: string;
  path: string | null;
  start: number | null;
  end: number | null;
  slot: number | null;
}
export interface Location { path: string; start: number; end: number; slot: number }

// Apply this before cursor bounds so older snapshots cannot reappear while
// paging backwards through an index written by a previous hub version.
const latestReasoning = `(json_extract(e.body, '$.type')<>'reasoning' OR COALESCE(json_extract(e.body, '$.itemId'), '')='' OR NOT EXISTS (
  SELECT 1 FROM events newer WHERE newer.native_id=e.native_id AND newer.seq>e.seq
    AND json_extract(newer.body, '$.type')='reasoning' AND json_extract(newer.body, '$.itemId') IS NOT NULL
    AND json_extract(newer.body, '$.itemId')=json_extract(e.body, '$.itemId')
))`;

// This hub-owned index gives rollout records and observer events one durable
// per-session integer sequence. File positions and item aliases are unique keys.
export class CursorIndex {
  private readonly db: DatabaseSync;
  private statements = new Map<string, StatementSync>();
  private terminalTimes = new Map<string, { turnId: string; marker: string; at: string }>();
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS events (
        native_id TEXT NOT NULL, seq INTEGER NOT NULL, event_key TEXT NOT NULL,
        body TEXT NOT NULL, path TEXT, start INTEGER, end INTEGER, slot INTEGER,
        PRIMARY KEY(native_id, seq), UNIQUE(native_id, event_key)
      );
      CREATE TABLE IF NOT EXISTS aliases (native_id TEXT NOT NULL, alias TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(native_id, alias));
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, complete_offset INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rollout_summaries (
        path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime REAL NOT NULL,
        format_version INTEGER NOT NULL, file_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
        summary TEXT NOT NULL, summary_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS compactions (
        native_id TEXT NOT NULL, call_id TEXT NOT NULL, item_id TEXT, boundary_id TEXT,
        turn_id TEXT, started_at REAL, completed_at REAL,
        PRIMARY KEY(native_id, call_id)
      );
      CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS hook_states (native_id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hook_receipts (event_key TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS hook_spools (path TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS reasoning_items ON events (native_id, json_extract(body, '$.itemId'), seq DESC)
        WHERE json_extract(body, '$.type')='reasoning' AND json_extract(body, '$.itemId') IS NOT NULL;
    `);
    this.transaction(() => {
      if (this.prepare("SELECT 1 FROM migrations WHERE name='context-compaction-v1'").get()) return;
      // Older checkpoints passed compaction records without producing events.
      // Replay their stable record keys while preserving all existing sequences.
      this.prepare("UPDATE files SET complete_offset=0").run();
      this.prepare("INSERT INTO migrations VALUES ('context-compaction-v1')").run();
    });
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  offset(path: string): number {
    return Number(this.prepare("SELECT complete_offset FROM files WHERE path = ?").get(path)?.complete_offset ?? 0);
  }

  terminalAt(nativeId: string, turnId: string | undefined, marker: string | undefined): string | undefined {
    if (!turnId || !marker) return;
    const cached = this.terminalTimes.get(nativeId);
    if (cached?.turnId === turnId && cached.marker === marker) return cached.at;
    const row = this.prepare("SELECT body FROM events WHERE native_id=? AND json_extract(body, '$.type')='status_changed' AND json_extract(body, '$.turnId')=? AND json_extract(body, '$.marker')=? ORDER BY seq LIMIT 1").get(nativeId, turnId, marker);
    if (!row) return;
    const at = (JSON.parse(row.body as string) as HubEvent).ts;
    this.terminalTimes.set(nativeId, { turnId, marker, at });
    return at;
  }

  contentState(nativeId: string, sessionId: string): { empty: boolean; lastPromptAt?: string; previousSessionId?: string } {
    let empty = true;
    let lastPromptAt: string | undefined;
    let previousSessionId: string | undefined;
    for (const row of this.prepare("SELECT body FROM events WHERE native_id=? ORDER BY seq DESC").iterate(nativeId)) {
      const event = storedEvent(JSON.parse(row.body as string) as HubEvent);
      if (event.sessionId !== sessionId) previousSessionId ??= event.sessionId;
      if (hasSessionContent(event)) empty = false;
      if (event.type === "message" && event.role === "user" && !event.injected && hasVisibleText(event.text)) {
        const at = Date.parse(event.ts);
        if (Number.isFinite(at)) { lastPromptAt = new Date(at).toISOString(); break; }
      }
    }
    return { empty, lastPromptAt, previousSessionId };
  }

  pendingAsyncQuestion(nativeId: string): { questions?: import("../../model/index.ts").ApprovalQuestion[]; at: string; requestId?: string } | undefined {
    for (const row of this.prepare("SELECT seq, body FROM events WHERE native_id=? AND json_extract(body, '$.type') IN ('message', 'tool_call', 'async_question_resolved') ORDER BY json_extract(body, '$.ts') DESC, seq DESC").iterate(nativeId)) {
      const event = storedEvent(JSON.parse(row.body as string) as HubEvent);
      if (event.type === "async_question_resolved") return { at: event.ts };
      if (event.type === "message" && event.role === "user" && !event.injected) return { at: event.ts };
      const seq = Number(row.seq);
      if (event.type === "message" && event.role === "assistant" && event.questions?.length) {
        return { questions: event.questions, at: event.ts, requestId: event.itemId ? `m:${event.itemId}` : `e:${seq}` };
      }
      if (event.type === "tool_call" && /(?:^|[./])request_user_input_async$/.test(event.name) && event.questions?.length) {
        return { questions: event.questions, at: event.ts, requestId: `m:${event.callId}` };
      }
    }
    return;
  }

  /** Remove the events indexed from a rollout before a byte offset. Later sequences are preserved. */
  prune(nativeId: string, path: string, before: number): void {
    const rows = "FROM events WHERE native_id=? AND path=? AND start<?";
    if (!this.prepare(`SELECT 1 ${rows}`).get(nativeId, path, before)) return;
    this.terminalTimes.delete(nativeId);
    this.transaction(() => {
      this.prepare(`DELETE FROM aliases WHERE native_id=? AND seq IN (SELECT seq ${rows})`).run(nativeId, nativeId, path, before);
      this.prepare(`DELETE ${rows}`).run(nativeId, path, before);
    });
  }

  checkpoint(path: string, offset: number): void {
    this.prepare("INSERT INTO files VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET complete_offset = excluded.complete_offset").run(path, offset);
  }

  hookStates(): CodexHookState[] {
    return this.prepare("SELECT body FROM hook_states").all().map(row => JSON.parse(row.body as string) as CodexHookState);
  }

  hookCheckpoint(path: string): HookSpoolCheckpoint | undefined {
    const row = this.prepare("SELECT body FROM hook_spools WHERE path=?").get(path);
    return row ? JSON.parse(row.body as string) as HookSpoolCheckpoint : undefined;
  }

  saveHookCheckpoint(path: string, checkpoint: HookSpoolCheckpoint): void {
    this.prepare("INSERT INTO hook_spools VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET body=excluded.body").run(path, JSON.stringify(checkpoint));
  }

  deleteHookCheckpoint(path: string): void {
    this.prepare("DELETE FROM hook_spools WHERE path=?").run(path);
  }

  hasHookReceipt(key: string): boolean {
    return !!this.prepare("SELECT 1 FROM hook_receipts WHERE event_key=?").get(key);
  }

  saveHookState(key: string, state: CodexHookState): void {
    this.prepare("INSERT OR IGNORE INTO hook_receipts VALUES (?)").run(key);
    this.prepare("INSERT INTO hook_states VALUES (?, ?) ON CONFLICT(native_id) DO UPDATE SET body=excluded.body").run(state.nativeId, JSON.stringify(state));
  }

  loadSummary(path: string): RolloutSummary | undefined {
    const row = this.prepare("SELECT * FROM rollout_summaries WHERE path = ? AND format_version = ?").get(path, SUMMARY_FORMAT_VERSION);
    if (!row || typeof row.summary !== "string" || typeof row.file_key !== "string" || typeof row.fingerprint !== "string" ||
      typeof row.mtime !== "number" || row.summary_hash !== digest(row.summary)) return undefined;
    try {
      const summary = JSON.parse(row.summary) as Summary;
      if (!summary?.nativeId || summary.size !== row.size || !Number.isSafeInteger(summary.completeEnd) ||
        summary.completeEnd <= 0 || summary.completeEnd > summary.size) return undefined;
      return { summary, stamp: { mtimeMs: row.mtime, fileKey: row.file_key, fingerprint: row.fingerprint } };
    } catch { return undefined; }
  }

  saveSummary(path: string, summary: Summary, stamp: SummaryStamp): void {
    const serialized = JSON.stringify(summary);
    this.prepare(`INSERT INTO rollout_summaries (path, size, mtime, format_version, file_key, fingerprint, summary, summary_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET size=excluded.size, mtime=excluded.mtime, format_version=excluded.format_version,
        file_key=excluded.file_key, fingerprint=excluded.fingerprint, summary=excluded.summary, summary_hash=excluded.summary_hash
      WHERE size<>excluded.size OR mtime<>excluded.mtime OR format_version<>excluded.format_version OR file_key<>excluded.file_key
        OR fingerprint<>excluded.fingerprint OR summary<>excluded.summary OR summary_hash<>excluded.summary_hash`)
      .run(path, summary.size, stamp.mtimeMs, SUMMARY_FORMAT_VERSION, stamp.fileKey, stamp.fingerprint, serialized, digest(serialized));
  }

  hasAlias(nativeId: string, alias: string): boolean {
    return !!this.prepare("SELECT 1 FROM aliases WHERE native_id = ? AND alias = ?").get(nativeId, alias);
  }

  transaction<T>(write: () => T): T {
    if (this.db.isTransaction) return write();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  append(nativeId: string, sessionId: string, ts: string, mapped: MappedEvent, key: string, location?: Location): HubEvent | undefined {
    return this.transaction(() => {
      const reasoning = mapped.body.type === "reasoning" && mapped.body.itemId ? mapped.body : undefined;
      if (reasoning) {
        const previous = this.prepare("SELECT seq, body FROM events WHERE native_id=? AND json_extract(body, '$.type')='reasoning' AND json_extract(body, '$.itemId')=? ORDER BY seq DESC LIMIT 1")
          .get(nativeId, reasoning.itemId!);
        if (previous) {
          const prior = JSON.parse(previous.body as string) as HubEvent;
          if (prior.type === "reasoning" && prior.text === reasoning.text) {
            if (location) this.attachLocation(nativeId, Number(previous.seq), location);
            for (const alias of [...mapped.aliases, `reasoning:${reasoning.itemId}`]) {
              this.prepare("INSERT INTO aliases VALUES (?, ?, ?) ON CONFLICT(native_id, alias) DO UPDATE SET seq=excluded.seq").run(nativeId, alias, previous.seq!);
            }
            return undefined;
          }
        }
      }
      if (mapped.compaction && (mapped.body.type === "tool_call" || mapped.body.type === "tool_call_update")) {
        const identity = this.compactionCall(nativeId, mapped.body.callId, mapped.compaction);
        mapped.body.callId = identity.callId;
        if (identity.mergedCallIds) mapped.body.compaction = { ...mapped.body.compaction, mergedCallIds: identity.mergedCallIds };
        const category = mapped.body.type === "tool_call" ? "tool_call" : "tool_result";
        mapped.aliases.push(`${category}:${mapped.body.callId}`);
        if (mapped.body.type === "tool_call" && mapped.compaction.startedAt !== undefined) ts = new Date(mapped.compaction.startedAt).toISOString();
      }
      if ((mapped.body.type === "tool_call" || mapped.body.type === "tool_call_update" || mapped.body.type === "approval_request") && mapped.body.callId) {
        const ids = [mapped.body.callId, ...mapped.aliases.map(alias => alias.slice(alias.indexOf(":") + 1))];
        for (const id of ids) {
          const row = this.prepare("SELECT e.body FROM aliases a JOIN events e ON e.native_id = a.native_id AND e.seq = a.seq WHERE a.native_id = ? AND a.alias = ?").get(nativeId, `tool_call:${id}`);
          if (row) { mapped.body.callId = (JSON.parse(row.body as string) as { callId: string }).callId; break; }
        }
      }
      let existing = this.prepare("SELECT seq FROM events WHERE native_id = ? AND event_key = ?").get(nativeId, key);
      if (!reasoning) {
        for (const alias of mapped.aliases) existing ??= this.prepare("SELECT seq FROM aliases WHERE native_id = ? AND alias = ?").get(nativeId, alias);
      }
      if (existing) {
        if (location && !mapped.compaction) this.attachLocation(nativeId, Number(existing.seq), location);
        for (const alias of mapped.aliases) this.prepare("INSERT OR IGNORE INTO aliases VALUES (?, ?, ?)").run(nativeId, alias, existing.seq!);
        if (mapped.compaction && (mapped.body.type === "tool_call" || mapped.body.type === "tool_call_update")) {
          const row = this.prepare("SELECT body FROM events WHERE native_id=? AND seq=?").get(nativeId, existing.seq!);
          const previous = JSON.parse(row!.body as string) as HubEvent;
          if (previous.type === "tool_call" || previous.type === "tool_call_update") {
            const compaction = { ...previous.compaction, ...mapped.body.compaction };
            const event = { ...previous, ...mapped.body, compaction, ts: mapped.body.type === "tool_call" && ts < previous.ts ? ts : previous.ts } as HubEvent;
            if (JSON.stringify(event) !== JSON.stringify(previous)) {
              this.prepare("UPDATE events SET body=? WHERE native_id=? AND seq=?").run(JSON.stringify(event), nativeId, existing.seq!);
              // SSE and peers advance by sequence. Publish additional facts with
              // a fresh cursor, while keeping the original row enriched for paging.
              return this.append(nativeId, sessionId, ts, { aliases: [], body: {
                type: "tool_call_update", callId: mapped.body.callId, compaction,
                ...(mapped.body.type === "tool_call_update" ? { status: mapped.body.status, output: mapped.body.output } : {}),
              } }, `${key}:compaction-facts`);
            }
          }
        }
        return undefined;
      }
      const seq = Number(this.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM events WHERE native_id = ?").get(nativeId)!.seq);
      if (reasoning) {
        // Allocate before deleting so the newest snapshot always advances SSE,
        // reconnect and peer cursors, even when it was the final stored row.
        const snapshots = "SELECT seq FROM events WHERE native_id=? AND json_extract(body, '$.type')='reasoning' AND json_extract(body, '$.itemId')=?";
        this.prepare(`UPDATE aliases SET seq=? WHERE native_id=? AND seq IN (${snapshots})`).run(seq, nativeId, nativeId, reasoning.itemId!);
        this.prepare(`DELETE FROM events WHERE native_id=? AND seq IN (${snapshots})`).run(nativeId, nativeId, reasoning.itemId!);
      }
      const event = { ...mapped.body, sessionId, seq, ts } as HubEvent;
      this.prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(nativeId, seq, key, JSON.stringify(event), location?.path ?? null, location?.start ?? null, location?.end ?? null, location?.slot ?? null);
      for (const alias of mapped.aliases) this.prepare("INSERT OR IGNORE INTO aliases VALUES (?, ?, ?)").run(nativeId, alias, seq);
      if (reasoning) this.prepare("INSERT INTO aliases VALUES (?, ?, ?) ON CONFLICT(native_id, alias) DO UPDATE SET seq=excluded.seq").run(nativeId, `reasoning:${reasoning.itemId}`, seq);
      return event;
    });
  }

  private attachLocation(nativeId: string, seq: number, location: Location): void {
    this.prepare("UPDATE events SET path=?, start=?, end=?, slot=? WHERE native_id=? AND seq=? AND path IS NULL")
      .run(location.path, location.start, location.end, location.slot, nativeId, seq);
  }

  /** Link the window boundary to its native item without using a per-turn identity.
   * A turn can contain several compactions. Only an unmatched counterpart can join. */
  private compactionCall(nativeId: string, callId: string, identity: CompactionIdentity): { callId: string; mergedCallIds?: string[] } {
    const field = identity.source === "item" ? "item_id" : "boundary_id";
    const counterpart = identity.source === "item" ? "boundary_id" : "item_id";
    let mergedCallIds: string[] | undefined;
    let row = this.prepare(`SELECT * FROM compactions WHERE native_id=? AND ${field}=?`).get(nativeId, identity.id);
    if (!row || row[counterpart] === null) {
      const candidates = this.prepare(`SELECT * FROM compactions WHERE native_id=? AND ${field} IS NULL ORDER BY completed_at DESC, started_at DESC LIMIT 20`).all(nativeId);
      // Start-only items belong to the first eligible boundary. Completed items
      // carry precise native timing, so prefer their closest completion.
      candidates.sort((a, b) => identity.completedAt === undefined
        ? Number(a.completed_at) - Number(b.completed_at)
        : Math.abs(Number(a.completed_at) - identity.completedAt) - Math.abs(Number(b.completed_at) - identity.completedAt));
      const match = candidates.find(candidate => {
        if (candidate.call_id === row?.call_id) return false;
        if (candidate.turn_id && identity.turnId && candidate.turn_id !== identity.turnId) return false;
        if (candidate.completed_at !== null && identity.completedAt !== undefined) {
          if (Math.abs(Number(candidate.completed_at) - identity.completedAt) <= 1_000) return true;
          // Observer completion is received at wall time, which can lag the
          // rollout's timestamp. A boundary inside its running interval matches.
          const boundaryAt = identity.source === "boundary" ? identity.completedAt : Number(candidate.completed_at);
          const start = identity.source === "item" ? identity.startedAt : candidate.started_at === null ? undefined : Number(candidate.started_at);
          const end = identity.source === "item" ? identity.completedAt : Number(candidate.completed_at);
          return start !== undefined && start <= boundaryAt && boundaryAt <= end;
        }
        const start = identity.startedAt ?? (candidate.started_at === null ? undefined : Number(candidate.started_at));
        const end = identity.completedAt ?? (candidate.completed_at === null ? undefined : Number(candidate.completed_at));
        return start !== undefined && end !== undefined && start <= end;
      });
      if (row && match) {
        // Late native timing can prove two already-published provisional rows are
        // the same compaction. Preserve cursors and converge their identities.
        const oldCallId = match.call_id as string;
        this.prepare("UPDATE events SET body=json_set(body, '$.callId', ?) WHERE native_id=? AND json_extract(body, '$.callId')=?")
          .run(row.call_id!, nativeId, oldCallId);
        this.prepare("DELETE FROM compactions WHERE native_id=? AND call_id=?").run(nativeId, oldCallId);
        mergedCallIds = [oldCallId];
        row = { ...match, ...row, [counterpart]: match[counterpart]!,
          turn_id: row.turn_id ?? match.turn_id ?? null, started_at: row.started_at ?? match.started_at ?? null, completed_at: row.completed_at ?? match.completed_at ?? null };
      } else row ??= match;
    }
    if (row) callId = row.call_id as string;
    const itemId = identity.source === "item" ? identity.id : row?.item_id ?? null;
    const boundaryId = identity.source === "boundary" ? identity.id : row?.boundary_id ?? null;
    this.prepare(`INSERT INTO compactions VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(native_id, call_id) DO UPDATE SET item_id=excluded.item_id, boundary_id=excluded.boundary_id,
      turn_id=excluded.turn_id, started_at=excluded.started_at, completed_at=excluded.completed_at`)
      .run(nativeId, callId, itemId, boundaryId, identity.turnId ?? row?.turn_id ?? null,
        identity.startedAt ?? row?.started_at ?? null, identity.completedAt ?? row?.completed_at ?? null);
    return { callId, ...(mergedCallIds ? { mergedCallIds } : {}) };
  }

  rows(nativeId: string, since: number, limit: number): EventRow[] {
    return this.prepare(`SELECT e.seq, e.event_key, e.body, e.path, e.start, e.end, e.slot FROM events e
      WHERE e.native_id=? AND e.seq>? AND ${latestReasoning} ORDER BY e.seq LIMIT ?`).all(nativeId, since, limit) as unknown as EventRow[];
  }

  exportEnd(nativeId: string): number {
    return Number(this.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM events WHERE native_id=?").get(nativeId)!.seq);
  }

  hasMessage(nativeId: string, itemId: string, end: number): boolean {
    return !!this.prepare(`SELECT 1 FROM aliases a WHERE a.native_id=? AND a.alias=? AND a.seq<=?`).get(nativeId, `message:${itemId}`, end);
  }

  unlocatedAlias(nativeId: string, alias: string): EventRow | undefined {
    return this.prepare(`SELECT e.seq, e.event_key, e.body, e.path, e.start, e.end, e.slot
      FROM aliases a JOIN events e ON e.native_id=a.native_id AND e.seq=a.seq
      WHERE a.native_id=? AND a.alias=? AND e.path IS NULL`).get(nativeId, alias) as unknown as EventRow | undefined;
  }

  hasUnlocatedExportData(nativeId: string): boolean {
    return !!this.prepare(`SELECT 1 FROM events WHERE native_id=? AND path IS NULL AND
      (instr(body, ' [truncated]') > 0 OR json_extract(body, '$.type')='plan') LIMIT 1`).get(nativeId);
  }

  before(nativeId: string, before: number, limit: number): EventRow[] {
    return this.prepare(`SELECT e.seq, e.event_key, e.body, e.path, e.start, e.end, e.slot FROM events e
      WHERE e.native_id=? AND e.seq<? AND ${latestReasoning} ORDER BY e.seq DESC LIMIT ?`).all(nativeId, before, limit) as unknown as EventRow[];
  }

  close(): void { this.db.close(); }
}
