import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { HubEvent } from "../../model/index.ts";
import { storedEvent, type MappedEvent } from "./mapping.ts";
import { hasSessionContent } from "../../model/session.ts";

export interface EventRow {
  seq: number;
  body: string;
  path: string | null;
  start: number | null;
  end: number | null;
  slot: number | null;
}
export interface Location { path: string; start: number; end: number; slot: number }

// This hub-owned index gives rollout records and observer events one durable
// per-session integer sequence. File positions and item aliases are unique keys.
export class CursorIndex {
  private readonly db: DatabaseSync;
  private statements = new Map<string, StatementSync>();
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
    `);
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

  contentState(nativeId: string): { empty: boolean; lastPromptAt?: string } {
    let empty = true;
    let lastPromptAt: string | undefined;
    for (const row of this.prepare("SELECT body FROM events WHERE native_id=? ORDER BY seq DESC").iterate(nativeId)) {
      const event = storedEvent(JSON.parse(row.body as string) as HubEvent);
      if (hasSessionContent(event)) empty = false;
      if (event.type === "message" && event.role === "user" && !event.injected && event.text.trim()) {
        const at = Date.parse(event.ts);
        if (Number.isFinite(at)) { lastPromptAt = new Date(at).toISOString(); break; }
      }
    }
    return { empty, lastPromptAt };
  }

  checkpoint(path: string, offset: number): void {
    this.prepare("INSERT INTO files VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET complete_offset = excluded.complete_offset").run(path, offset);
  }

  hasAlias(nativeId: string, alias: string): boolean {
    return !!this.prepare("SELECT 1 FROM aliases WHERE native_id = ? AND alias = ?").get(nativeId, alias);
  }

  append(nativeId: string, sessionId: string, ts: string, mapped: MappedEvent, key: string, location?: Location): HubEvent | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (mapped.body.type === "tool_call" || mapped.body.type === "tool_call_update") {
        const ids = [mapped.body.callId, ...mapped.aliases.map(alias => alias.slice(alias.indexOf(":") + 1))];
        for (const id of ids) {
          const row = this.prepare("SELECT e.body FROM aliases a JOIN events e ON e.native_id = a.native_id AND e.seq = a.seq WHERE a.native_id = ? AND a.alias = ?").get(nativeId, `tool_call:${id}`);
          if (row) { mapped.body.callId = (JSON.parse(row.body as string) as { callId: string }).callId; break; }
        }
      }
      let existing = this.prepare("SELECT seq FROM events WHERE native_id = ? AND event_key = ?").get(nativeId, key);
      for (const alias of mapped.aliases) existing ??= this.prepare("SELECT seq FROM aliases WHERE native_id = ? AND alias = ?").get(nativeId, alias);
      if (existing) {
        for (const alias of mapped.aliases) this.prepare("INSERT OR IGNORE INTO aliases VALUES (?, ?, ?)").run(nativeId, alias, existing.seq!);
        this.db.exec("COMMIT"); return undefined;
      }
      const seq = Number(this.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM events WHERE native_id = ?").get(nativeId)!.seq);
      const event = { ...mapped.body, sessionId, seq, ts } as HubEvent;
      this.prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(nativeId, seq, key, JSON.stringify(event), location?.path ?? null, location?.start ?? null, location?.end ?? null, location?.slot ?? null);
      for (const alias of mapped.aliases) this.prepare("INSERT OR IGNORE INTO aliases VALUES (?, ?, ?)").run(nativeId, alias, seq);
      this.db.exec("COMMIT");
      return event;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  rows(nativeId: string, since: number, limit: number): EventRow[] {
    return this.prepare("SELECT seq, body, path, start, end, slot FROM events WHERE native_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(nativeId, since, limit) as unknown as EventRow[];
  }

  before(nativeId: string, before: number, limit: number): EventRow[] {
    return this.prepare("SELECT seq, body, path, start, end, slot FROM events WHERE native_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?").all(nativeId, before, limit) as unknown as EventRow[];
  }

  close(): void { this.db.close(); }
}
