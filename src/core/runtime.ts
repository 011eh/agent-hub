import { hubLogger } from "./observability.ts";
import type { AgentSource, HubEvent, SessionMeta } from "../model/index.ts";
import { HubStore } from "./store.ts";

export interface SourceHealth {
  kind: string;
  state: "starting" | "ready" | "error";
  sessions: number;
  error?: string;
}

export class SourceRuntime {
  private sources: AgentSource[];
  private store: HubStore;
  private pending = Promise.resolve();
  private starting?: Promise<void>;
  private refreshTimer?: ReturnType<typeof setInterval>;
  private stopping = false;
  private onError: (error: unknown) => void;
  private states = new Map<string, SourceHealth>();
  private discovered = new Map<string, Set<string>>();
  private started = new Set<string>();

  constructor(sources: AgentSource[], store: HubStore, onError: (error: unknown) => void = console.error) {
    this.sources = sources;
    this.store = store;
    this.onError = onError;
    for (const source of sources) {
      this.states.set(source.kind, { kind: source.kind, state: "starting", sessions: 0 });
      this.discovered.set(source.kind, new Set());
    }
  }

  private report(error: unknown, kind = "core"): void {
    hubLogger.error(kind === "claude" || kind === "codex" ? kind : "core", error instanceof Error ? error.message : String(error));
    this.onError(error);
  }

  private upsert(meta: SessionMeta): void {
    this.store.upsertSession(meta);
    const state = this.states.get(meta.kind);
    const discovered = this.discovered.get(meta.kind);
    if (state && discovered) {
      discovered.add(meta.sessionId);
      state.sessions = discovered.size;
    }
  }

  private async refresh(source: AgentSource): Promise<void> {
    if (this.stopping) return;
    const sessions = await source.listSessions();
    for (const meta of sessions) this.upsert(meta);
    const discovered = new Set(sessions.map(meta => meta.sessionId));
    if (source.durableHistory) this.store.reconcileSource(source.kind, discovered);
    this.discovered.set(source.kind, discovered);
    this.states.get(source.kind)!.sessions = sessions.length;
  }

  health(): SourceHealth[] {
    return [...this.states.values()].map(state => ({ ...state }));
  }

  start(): Promise<void> {
    this.starting ??= this.startSources();
    return this.starting;
  }

  private failed(source: AgentSource, error: unknown): void {
    const state = this.states.get(source.kind)!;
    state.state = "error";
    state.error = error instanceof Error ? error.message : String(error);
    this.report(error, source.kind);
  }

  private async startSources(): Promise<void> {
    await this.store.removeDuplicateHistory();
    await Promise.all(this.sources.map(async source => {
      let ready = false;
      const buffered: HubEvent[] = [];
      try {
        await source.start(event => {
          if (ready) this.enqueue(source, event);
          else buffered.push(event);
        }, meta => this.upsert(meta));
        this.started.add(source.kind);
        await this.refresh(source);
        ready = true;
        this.states.get(source.kind)!.state = "ready";
        for (const event of buffered) this.enqueue(source, event);
      } catch (error) { this.failed(source, error); }
    }));
    this.refreshTimer = setInterval(() => {
      this.pending = this.pending.then(async () => {
        for (const source of this.sources) {
          if (!this.started.has(source.kind)) continue;
          try {
            await this.refresh(source);
            const state = this.states.get(source.kind)!;
            if (state.state === "error") { state.state = "ready"; delete state.error; }
          } catch (error) { this.failed(source, error); }
        }
      }).catch(error => this.report(error));
    }, 5000);
    this.refreshTimer.unref();
  }

  private enqueue(source: AgentSource, event: HubEvent): void {
    this.pending = this.pending.then(async () => {
      if (!this.store.sessions.has(event.sessionId)) await this.refresh(source);
      this.store.append(event);
    }).catch(error => this.report(error, source.kind));
  }

  async stop(): Promise<void> {
    await this.starting;
    clearInterval(this.refreshTimer);
    // Let in-flight refreshes finish before sources close their databases, then block new ones.
    await this.pending;
    this.stopping = true;
    const results = await Promise.allSettled(this.sources.map(source => source.stop()));
    await this.pending;
    for (const result of results) if (result.status === "rejected") this.report(result.reason);
  }
}
