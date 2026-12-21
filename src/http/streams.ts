import type { IncomingMessage, ServerResponse } from "node:http";
import type { HubEvent, MachineMeta, SessionMeta } from "../model/index.ts";
import type { HubStore } from "../core/store.ts";
import type { PeerManager } from "../lan/peers.ts";
import { decodeStreamCursor, encodeStreamCursor } from "./sse.ts";
import { publicSession } from "../model/tasks.ts";

export class EventStreams {
  private clients = new Set<() => void>();
  private metadataWriters = new Map<(type: string, data: unknown) => void, boolean>();
  private store: HubStore;
  private peers: PeerManager;

  constructor(store: HubStore, peers: PeerManager) {
    this.store = store;
    this.peers = peers;
  }

  async open(req: IncomingMessage, res: ServerResponse, params: URLSearchParams, localOnly: boolean): Promise<void> {
    const session = params.get("session") ?? undefined;
    if (session && !this.store.sessions.has(session) && (localOnly || !this.peers.owns(session))) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "session not found" }));
      return;
    }
    const header = req.headers["last-event-id"];
    const suppliedCursor = (Array.isArray(header) ? header[0] : header) ?? params.get("since") ?? undefined;
    const cursor = decodeStreamCursor(suppliedCursor, session);
    const replay = Boolean(session || suppliedCursor);
    const controller = new AbortController();
    let replaying = true;
    const queued: HubEvent[] = [];
    const write = (event: HubEvent): void => {
      if (controller.signal.aborted || (session && event.sessionId !== session) || event.seq <= (cursor[event.sessionId] ?? 0)) return;
      cursor[event.sessionId] = event.seq;
      const frame = `id: ${encodeStreamCursor(cursor)}\nevent: ${event.type}\ndata: ${JSON.stringify(this.store.sessions.has(event.sessionId) ? this.store.publicEvent(event) : event)}\n\n`;
      res.write(frame);
      // A single base64 image can exceed the ordinary stream backlog limit.
      if (res.writableLength > Math.max(2 * 1024 * 1024, Buffer.byteLength(frame) + 64 * 1024)) res.destroy();
    };
    const unsubscribe = this.store.subscribe(event => {
      if (session && event.sessionId !== session) return;
      if (replaying) queued.push(event);
      else write(event);
    });
    const heartbeat = setInterval(() => { res.write(": heartbeat\n\n"); }, 15000);
    const close = (): void => {
      clearInterval(heartbeat);
      controller.abort();
      unsubscribe();
      this.clients.delete(close);
      if (!res.destroyed) res.end();
    };
    this.clients.add(close);
    res.once("close", close);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache",
      connection: "keep-alive", "x-accel-buffering": "no",
    });
    res.flushHeaders();
    // Give intermediaries body bytes to forward even when the stream is idle.
    res.write(": connected\n\n");
    try {
      const ids = session ? [session] : replay ? [...this.store.sessions.keys()] : [];
      for (const id of ids) {
        if (!this.store.sessions.has(id)) continue;
        let more = true;
        while (more && !controller.signal.aborted) {
          const page = await this.store.readEvents(id, cursor[id] ?? 0, 500);
          for (const event of page.items) write(event);
          more = page.hasMore && page.items.length > 0;
        }
      }
      replaying = false;
      for (const event of queued) write(event);
      if (!localOnly) void this.peers.stream(session, cursor, write, controller.signal, false, replay);
    } catch { close(); }
  }

  openSessions(res: ServerResponse, localOnly: boolean): void {
    const controller = new AbortController();
    const write = (type: string, data: SessionMeta | MachineMeta | unknown): void => {
      if (controller.signal.aborted) return;
      res.write(`event: ${type}\ndata: ${JSON.stringify(type === "session" ? publicSession(data as SessionMeta) : data)}\n\n`);
      if (res.writableLength > 2 * 1024 * 1024) res.destroy();
    };
    const unsubscribe = this.store.subscribeSessions(meta => write("session", meta));
    const unsubscribeRemovals = this.store.subscribeSessionRemovals(sessionId => write("session_removed", { sessionId }));
    const unsubscribeJobs = this.store.subscribeJobs(job => write("job", job));
    const unsubscribePeers = localOnly ? () => {} : this.peers.subscribe(
      meta => write("session", meta), machine => write("machine", machine), job => write("job", job), sessionId => write("session_removed", { sessionId }),
    );
    this.metadataWriters.set(write, localOnly);
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15000);
    const close = (): void => {
      clearInterval(heartbeat);
      controller.abort();
      unsubscribe();
      unsubscribeRemovals();
      unsubscribeJobs();
      unsubscribePeers();
      this.metadataWriters.delete(write);
      this.clients.delete(close);
      if (!res.destroyed) res.end();
    };
    this.clients.add(close);
    res.once("close", close);
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
    res.flushHeaders();
    res.write(": connected\n\n");
    if (!localOnly) void this.peers.stream(undefined, {}, () => {}, controller.signal, true, false);
  }

  /** A local=1 stream carries only metadata originating on this hub. */
  broadcast(type: string, data: unknown, fromPeer = false): void {
    for (const [write, localOnly] of this.metadataWriters) {
      if (!localOnly || !fromPeer) write(type, data);
    }
  }

  close(): void {
    for (const close of [...this.clients]) close();
  }
}
