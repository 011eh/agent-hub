import { defaultMachineColor, type HubEvent, type Job, type MachineColor, type MachineIcon, type MachineMeta, type Page, type SessionMeta } from "../model/index.ts";
import { HubStore, eventCursor, pageLimit } from "./store.ts";
import { PeerManager, PeerUnavailable } from "../lan/peers.ts";
import { hostname } from "node:os";
import type { JobRunner } from "./jobs.ts";
import type { TaskSubscriptions } from "./subscriptions.ts";
import type { DeviceInfo } from "./device.ts";
import { publicSession } from "../model/tasks.ts";
import type { ExportContent } from "./session-export.ts";

/** What an MCP client says about the session behind a tool call. */
export interface McpCaller { codexThreadId?: string; claudeToolUseId?: string }

// HTTP and MCP use the same local/peer lookup and paging rules.
export class HubAggregator {
  readonly jobs?: JobRunner;
  subscriptions?: TaskSubscriptions;
  private store: HubStore;
  private peers: PeerManager;
  private machine: string;
  private machineLabel?: string;
  private machineColor?: MachineColor;
  private machineIcon?: MachineIcon;
  private host: string;
  private device?: DeviceInfo;

  constructor(store: HubStore, peers: PeerManager, machine: string, machineLabel?: string, jobs?: JobRunner, machineColor?: MachineColor, machineIcon?: MachineIcon) {
    this.jobs = jobs;
    this.store = store;
    this.peers = peers;
    this.machine = machine;
    this.machineLabel = machineLabel;
    this.machineColor = machineColor;
    this.machineIcon = machineIcon;
    this.host = hostname();
  }

  async limits(localOnly = false) {
    if (!localOnly) await this.peers.refresh();
    return [...this.store.accountLimits(), ...(!localOnly ? this.peers.limits() : [])];
  }

  async sessions(params = new URLSearchParams(), localOnly = false): Promise<SessionMeta[]> {
    if (!localOnly) await this.peers.refresh();
    return this.sessionSnapshot(params, localOnly);
  }

  sessionSnapshot(params: URLSearchParams, localOnly: boolean): SessionMeta[] {
    const all = new Map([...this.store.sessions.values(), ...(localOnly ? [] : this.peers.sessions())].map(meta => [meta.sessionId, meta]));
    for (const favorite of this.store.favorites()) {
      if (!all.has(favorite.sessionId)) {
        const missing = this.store.favoriteSession(favorite.sessionId);
        if (missing) all.set(favorite.sessionId, missing);
      }
    }
    return [...all.values()].map(meta => ({ ...meta,
      favorite: this.store.sessions.has(meta.sessionId) || this.store.isFavorite(meta.sessionId) ? this.store.isFavorite(meta.sessionId) : Boolean(meta.favorite),
    })).filter(meta =>
      (!params.get("kind") || meta.kind === params.get("kind")) &&
      (!params.get("status") || meta.status === params.get("status")) &&
      (!params.get("machine") || meta.machine === params.get("machine"))).map(publicSession);
  }

  localMachine(): MachineMeta {
    return { name: this.machine, label: this.machineLabel, color: this.machineColor ?? defaultMachineColor(this.machine, true), icon: this.machineIcon ?? this.device?.device ?? "desktop", hostname: this.host, os: this.device?.os, device: this.device?.device, online: true, local: true, controlAllowed: true, lastSuccessAt: new Date().toISOString() };
  }

  setDevice(device: DeviceInfo): void { this.device = device; }
  deviceInfo(): DeviceInfo | undefined { return this.device; }

  setMachineLabel(label: string | undefined): void { this.machineLabel = label; }
  setMachineAppearance(color: MachineColor | undefined, icon: MachineIcon | undefined): void { this.machineColor = color; this.machineIcon = icon; }

  // Accepts a full session id, `<kind>:<nativeId>` or a bare native id and returns the full id.
  // An unknown id is returned unchanged so callers keep their own not-found handling.
  /**
   * Finds the local session whose own agent-hub `dispatch` tool call sent this prompt, so MCP dispatches
   * nest under their caller. The call is seen through the caller's event stream and may trail the request.
   * Ambiguous matches, and follow-ups to sessions that already have a parent, yield nothing.
   */
  async dispatchParent(prompt: string, target?: string): Promise<string | undefined> {
    if (target && this.store.sessions.get(target)?.parentSessionId) return;
    const found = (await this.store.mcpUsage.waitForDispatchers(prompt)).filter(id => id !== target && this.store.sessions.has(id));
    if (found.length === 1) return found[0];
  }

  /** Local session behind an MCP request. Codex names its thread; Claude only names the tool call, matched through its events. */
  async callerSession(caller: McpCaller): Promise<string | undefined> {
    const id = caller.codexThreadId ? `${this.machine}:codex:${caller.codexThreadId}`
      : caller.claudeToolUseId ? await this.store.mcpUsage.waitForCaller(caller.claudeToolUseId) : undefined;
    return id && this.store.sessions.has(id) ? id : undefined;
  }

  sessionParent(id: string): string | undefined { return this.store.sessions.get(id)?.parentSessionId; }
  sessionCwd(id: string): string | undefined { return this.store.sessions.get(id)?.cwd || undefined; }

  async resolveSessionId(id: string): Promise<string> {
    if (this.store.sessions.has(id) || this.peers.owns(id)) return id;
    const suffix = `:${id}`;
    const matches = (await this.sessions()).filter(meta => meta.nativeId === id || meta.sessionId.endsWith(suffix));
    if (matches.length <= 1) return matches[0]?.sessionId ?? id;
    const local = matches.filter(meta => meta.machine === this.machine);
    if (local.length === 1) return local[0]!.sessionId;
    throw new PeerUnavailable(`Ambiguous session id; use one of: ${matches.map(meta => meta.sessionId).join(", ")}`, 400);
  }

  assertLocalControl(id: string): void {
    if (!this.store.sessions.has(id) && this.peers.owns(id)) throw new PeerUnavailable("Peer session control is not implemented", 501);
  }

  isPeerSession(id: string): boolean { return !this.store.sessions.has(id) && this.peers.owns(id); }

  hasJob(id: string): boolean { return !!this.store.getJob(id); }

  peerJobs(state?: string): Job[] { return this.peers.jobs(state); }

  ownsPeerJob(id: string): boolean { return this.peers.ownsJob(id); }

  forwardSession(id: string, path: string, method: string, body?: unknown): Promise<{ status: number; body?: unknown }> {
    return this.peers.forwardSession(id, path, method, body);
  }

  forwardJob(id: string, suffix: "" | "/cancel" | "/unqueue" | "/retry", method: string, body?: unknown): Promise<{ status: number; body?: unknown }> {
    return this.peers.forwardJob(id, suffix, method, body);
  }

  async machines(): Promise<MachineMeta[]> {
    await this.peers.refresh();
    return [this.localMachine(), ...this.peers.machines()];
  }

  private isLocal(id: string, localOnly: boolean): boolean {
    if (this.store.sessions.has(id)) return true;
    if (localOnly || !this.peers.owns(id)) throw new PeerUnavailable("Session not found", 404);
    return false;
  }

  async session(id: string, localOnly = false, signal?: AbortSignal): Promise<SessionMeta> {
    signal?.throwIfAborted();
    const local = this.store.sessions.get(id);
    if (local) return publicSession({ ...local, favorite: this.store.isFavorite(id) });
    const favorite = this.store.favoriteSession(id);
    if (favorite?.sourceMissing) return publicSession(favorite);
    return publicSession(this.isLocal(id, localOnly) ? this.store.sessions.get(id)! : await this.peers.session(id, signal));
  }

  async sessionExport(id: string, localOnly: boolean, content: ExportContent, signal: AbortSignal): Promise<Response | { meta: SessionMeta; events: AsyncIterable<HubEvent> }> {
    if (!this.isLocal(id, localOnly)) return this.peers.sessionExport(id, content, signal);
    const meta = this.store.sessions.get(id)!;
    return { meta, events: this.exportEvents(meta, signal) };
  }

  private async *exportEvents(meta: SessionMeta, signal: AbortSignal): AsyncGenerator<HubEvent> {
    const source = this.store.source(meta.kind);
    if (source?.exportEvents) {
      for await (const event of source.exportEvents(meta.nativeId, signal)) yield this.store.publicEvent(event, false);
      return;
    }
    let cursor = 0;
    for (;;) {
      signal.throwIfAborted();
      const page = await this.store.readEvents(meta.sessionId, cursor, 100);
      for (const event of page.items) yield this.store.publicEvent(event, false);
      if (!page.hasMore) return;
      if (page.nextCursor <= cursor) throw new Error("Session export cursor did not advance");
      cursor = page.nextCursor;
    }
  }

  async taskOutput(id: string, taskId: string, since = 0, limit = 65536) {
    const meta = this.store.sessions.get(id);
    const source = meta && this.store.source(meta.kind);
    if (!meta || !source?.readTaskOutput) throw new PeerUnavailable("Task output unavailable", 404);
    return source.readTaskOutput(meta.nativeId, taskId, since, limit);
  }

  async events(id: string, params = new URLSearchParams(), localOnly = false): Promise<Page<HubEvent>> {
    const local = this.isLocal(id, localOnly);
    const since = eventCursor(Number(params.get("since") ?? 0));
    const limit = pageLimit(Number(params.get("limit") ?? 100));
    const tail = params.get("tail") === "1";
    const before = params.has("before") ? eventCursor(Number(params.get("before"))) : undefined;
    if (!local) return this.peers.events(id, since, limit, tail, before);
    const page = tail ? await this.store.readTail(id, limit) : before === undefined ? await this.store.readEvents(id, since, limit) : await this.store.readBefore(id, before, limit);
    return { ...page, items: page.items.map(event => this.store.publicEvent(event)) };
  }
}
