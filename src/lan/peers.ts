import type { PeerConfig } from "../config.ts";
import { defaultMachineColor, machineDeviceTypes, machineOperatingSystems, type AccountLimits, type HubEvent, type Job, type MachineDevice, type MachineMeta, type MachineOs, type Page, type SessionMeta } from "../model/index.ts";
import type { PeerErrorCategory, PeerTestResult } from "../model/system.ts";
import { encodeStreamCursor, readSseFrames, type StreamCursor } from "../http/sse.ts";
import { setTimeout as delay } from "node:timers/promises";
import { hubLogger, redact, redactUrl } from "../core/observability.ts";

interface PeerState {
  config: PeerConfig;
  online: boolean;
  failures: number;
  nextTry: number;
  remoteMachine?: string;
  sessions: SessionMeta[];
  jobs: Map<string, Job>;
  limits: AccountLimits[];
  error?: string;
  hostname?: string;
  label?: string;
  os?: MachineOs;
  device?: MachineDevice;
  lastSuccessAt?: string;
  errorCategory?: Exclude<PeerErrorCategory, "ok">;
  /** Aborted when the peer is removed, disabled or gets a new URL or token; stream followers then reconnect or stop. */
  control: AbortController;
}

export class PeerUnavailable extends Error {
  readonly status: number;
  constructor(message: string, status = 502, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

/** Maps a fetch failure or an HTTP status to a category the web UI localizes. */
export function categorizeError(error: unknown, response?: Response): PeerErrorCategory {
  if (response) {
    if (response.status === 401 || response.status === 403) return "unauthorized";
    return response.ok ? "ok" : "bad_response";
  }
  const status = (error as { status?: unknown } | undefined)?.status;
  if (status === 401 || status === 403) return "unauthorized";
  const parts: string[] = [];
  for (let item: unknown = error, depth = 0; item && depth < 4; item = (item as { cause?: unknown }).cause, depth++) {
    if (item instanceof Error) parts.push(item.name, item.message, String((item as NodeJS.ErrnoException).code ?? ""));
    else parts.push(String(item));
  }
  const text = parts.join(" ").toLowerCase();
  if (/timeouterror|aborterror|timeout|timed out|aborted|und_err_connect_timeout|etimedout/.test(text)) return "timeout";
  if (/\bhttp (401|403)\b/.test(text)) return "unauthorized";
  if (/econnrefused|refused|enotfound|ehostunreach|enetunreach|econnreset|eai_again|fetch failed|connect/.test(text)) return "refused";
  return "bad_response";
}

/** Error text for logs and tooltips: the message plus the network error code, redacted. */
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return redact(String(error));
  const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  return redact(code && !error.message.includes(code) ? `${error.message} (${code})` : error.message);
}

/** Thrown for a non-OK peer response so the status survives categorization. */
class PeerHttpError extends Error {
  readonly status: number;
  constructor(status: number) { super(`HTTP ${status}`); this.status = status; }
}

/** Per-request timeout for peer REST calls; the UI says "no response within 5 s". */
export const peerRequestTimeoutMs = 5000;

export class PeerManager {
  private states: PeerState[];
  private refreshing?: Promise<void>;
  private machineListeners = new Set<(machine: MachineMeta) => void>();
  private sessionListeners = new Set<(meta: SessionMeta) => void>();
  private jobListeners = new Set<(job: Job) => void>();
  /** Notified when the peer set or a peer's connection settings change, so stream followers can be started or restarted. */
  private changeListeners = new Set<() => void>();

  constructor(peers: PeerConfig[]) {
    this.states = peers.map(config => PeerManager.state(config));
  }

  private static state(config: PeerConfig): PeerState {
    return { config, online: false, failures: 0, nextTry: 0, sessions: [], jobs: new Map(), limits: [], control: new AbortController() };
  }

  private changed(): void {
    for (const listener of this.changeListeners) listener();
  }

  private stateForSession(id: string): PeerState | undefined {
    return this.states.find(state => id.startsWith(`${state.config.name}:`));
  }

  private failed(state: PeerState, error: unknown = "Peer connection unavailable"): void {
    const changed = state.online || !state.error;
    state.online = false;
    state.error = errorText(error);
    state.errorCategory = categorizeError(error) as Exclude<PeerErrorCategory, "ok">;
    state.failures++;
    state.nextTry = Date.now() + Math.min(60000, 500 * 2 ** Math.min(7, state.failures));
    if (changed) { hubLogger.warn("peers", `${state.config.name}: ${state.error}`); this.notifyMachine(state); }
  }

  private online(state: PeerState): void {
    const changed = !state.online;
    state.online = true;
    state.error = undefined;
    state.errorCategory = undefined;
    state.lastSuccessAt = new Date().toISOString();
    state.failures = 0;
    state.nextTry = 0;
    if (changed) this.notifyMachine(state);
  }

  private notifyMachine(state: PeerState): void {
    for (const listener of this.machineListeners) listener(this.machine(state));
  }

  private machine(state: PeerState): MachineMeta {
    const base = { name: state.config.name, label: state.config.label || state.label, color: state.config.color ?? defaultMachineColor(state.config.name), icon: state.config.icon ?? state.device ?? "server", hostname: state.hostname, os: state.os, device: state.device, url: redactUrl(state.config.url), lastSuccessAt: state.lastSuccessAt };
    if (state.config.enabled === false) return { ...base, online: false, failures: 0, disabled: true };
    return { ...base, online: state.online, failures: state.failures, error: state.error, errorCategory: state.errorCategory };
  }

  private upsert(state: PeerState, meta: SessionMeta): void {
    const exposed = this.exposeSession(state, meta);
    if (!exposed) return;
    const index = state.sessions.findIndex(item => item.sessionId === exposed.sessionId);
    if (index >= 0 && JSON.stringify(state.sessions[index]) === JSON.stringify(exposed)) return;
    if (index < 0) state.sessions.push(exposed);
    else state.sessions[index] = exposed;
    for (const listener of this.sessionListeners) listener(exposed);
  }

  private publicSessionId(state: PeerState, id: string | undefined): string | undefined {
    if (!id || !state.remoteMachine || !id.startsWith(`${state.remoteMachine}:`)) return undefined;
    return `${state.config.name}:${id.slice(state.remoteMachine.length + 1)}`;
  }

  private exposeSession(state: PeerState, meta: SessionMeta): SessionMeta | undefined {
    if (!state.remoteMachine && meta.sessionId.startsWith(`${meta.machine}:`)) state.remoteMachine = meta.machine;
    if (meta.machine !== state.remoteMachine) return undefined;
    const sessionId = this.publicSessionId(state, meta.sessionId);
    if (!sessionId) return undefined;
    const mapId = (id: string | undefined) => this.publicSessionId(state, id) ?? id;
    return {
      ...meta,
      machine: state.config.name,
      sessionId,
      parentSessionId: mapId(meta.parentSessionId),
      subagentOf: mapId(meta.subagentOf),
      tasks: meta.tasks?.map(task => ({ ...task, childSessionId: mapId(task.childSessionId) })),
    };
  }

  private publicJobId(state: PeerState, id: string): string {
    return `${state.config.name}:job:${id}`;
  }

  private exposeJob(state: PeerState, job: Job): Job {
    const mapped: Job = {
      ...job,
      id: this.publicJobId(state, job.id),
      sessionId: this.publicSessionId(state, job.sessionId) ?? job.sessionId,
      parentSessionId: this.publicSessionId(state, job.parentSessionId) ?? job.parentSessionId,
    };
    const previous = state.jobs.get(job.id);
    if (previous && JSON.stringify(previous) === JSON.stringify(mapped)) return previous;
    state.jobs.set(job.id, mapped);
    for (const listener of this.jobListeners) listener(mapped);
    return mapped;
  }

  private jobTarget(id: string): { state: PeerState; remoteId: string } | undefined {
    for (const state of this.states) {
      const prefix = `${state.config.name}:job:`;
      if (id.startsWith(prefix) && id.length > prefix.length) return { state, remoteId: id.slice(prefix.length) };
    }
    return undefined;
  }

  subscribe(onSession: (meta: SessionMeta) => void, onMachine: (machine: MachineMeta) => void, onJob?: (job: Job) => void): () => void {
    this.sessionListeners.add(onSession);
    this.machineListeners.add(onMachine);
    if (onJob) this.jobListeners.add(onJob);
    return () => { this.sessionListeners.delete(onSession); this.machineListeners.delete(onMachine); if (onJob) this.jobListeners.delete(onJob); };
  }

  private async requestJson<T>(state: PeerState, path: string, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (Date.now() < state.nextTry) throw new PeerUnavailable(`Peer ${state.config.name} is offline`);
    try {
      const response = await fetch(new URL(path, state.config.url), {
        headers: { Authorization: `Bearer ${state.config.token}` },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(peerRequestTimeoutMs)]) : AbortSignal.timeout(peerRequestTimeoutMs), redirect: "error",
      });
      if (response.status === 404) {
        await response.body?.cancel();
        this.online(state);
        throw new PeerUnavailable("Session not found on peer", 404);
      }
      if (!response.ok) { await response.body?.cancel(); throw new PeerHttpError(response.status); }
      const data = await response.json() as T;
      this.online(state);
      if (path.startsWith("/api/health")) {
        const health = data as { machine?: unknown; hostname?: unknown; machineLabel?: unknown; os?: unknown; device?: unknown; limits?: AccountLimits[] };
        const remoteMachine = typeof health.machine === "string" && health.machine.trim() && !health.machine.includes(":") ? health.machine : undefined;
        if (remoteMachine && state.remoteMachine !== remoteMachine) {
          state.remoteMachine = remoteMachine;
          state.sessions = [];
          state.jobs.clear();
        }
        if (Array.isArray(health.limits)) state.limits = health.limits.filter(value => value.machine === state.remoteMachine).map(value => ({ ...value, machine: state.config.name }));
        const previous = `${state.hostname}/${state.label}/${state.os}/${state.device}`;
        if (typeof health.hostname === "string" && health.hostname.length <= 255 && !/[\r\n\0]/.test(health.hostname)) state.hostname = health.hostname;
        state.label = typeof health.machineLabel === "string" && health.machineLabel.trim() && health.machineLabel.length <= 100 && !/[\r\n\0]/.test(health.machineLabel)
          ? health.machineLabel : undefined;
        state.os = machineOperatingSystems.find(value => value === health.os);
        state.device = machineDeviceTypes.find(value => value === health.device);
        if (previous !== `///`) this.notifyMachine(state);
      }
      return data;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PeerUnavailable && error.status === 404) throw error;
      if (path !== "/api/health?local=1") this.failed(state, error);
      throw new PeerUnavailable(`Peer ${state.config.name} unavailable`, 502, { cause: error });
    }
  }

  async refresh(): Promise<void> {
    this.refreshing ??= Promise.all(this.states.map(async state => {
      // Skip disabled peers.
      if (state.config.enabled === false) return;
      try {
        await this.requestJson(state, "/api/health?local=1").catch(() => undefined);
        const sessions = await this.requestJson<SessionMeta[]>(state, "/api/sessions?local=1");
        if (!Array.isArray(sessions)) throw new Error("Invalid peer sessions response");
        for (const meta of sessions) this.upsert(state, meta);
        await this.refreshJobs(state).catch(() => undefined);
      } catch {
        if (state.online) this.failed(state);
      }
    })).then(() => {}).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async refreshJobs(state: PeerState): Promise<void> {
    const lists = await Promise.all([
      this.requestJson<Job[]>(state, "/api/jobs?limit=100&local=1"),
      this.requestJson<Job[]>(state, `/api/jobs?state=queued&limit=${Number.MAX_SAFE_INTEGER}&local=1`),
      this.requestJson<Job[]>(state, `/api/jobs?state=running&limit=${Number.MAX_SAFE_INTEGER}&local=1`),
    ]);
    const seen = new Set<string>();
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const job of list) if (!seen.has(job.id)) { seen.add(job.id); this.exposeJob(state, job); }
    }
    for (const [id, job] of state.jobs) if (!seen.has(id) && job.state !== "queued" && job.state !== "running") state.jobs.delete(id);
  }

  /**
   * Applies a saved peer configuration: label changes are pushed to clients; a new URL or token, or enabling or
   * disabling, reconnects the peer. Returns false for an unknown name.
   */
  updatePeer(next: PeerConfig): boolean {
    const state = this.states.find(item => item.config.name === next.name);
    if (!state) return false;
    const reconnect = state.config.url !== next.url || state.config.token !== next.token || (state.config.enabled !== false) !== (next.enabled !== false);
    const labelChanged = (state.config.label || undefined) !== (next.label || undefined);
    const appearanceChanged = state.config.color !== next.color || state.config.icon !== next.icon;
    state.config = { ...next };
    if (reconnect) {
      state.control.abort();
      state.control = new AbortController();
      state.online = false;
      state.failures = 0;
      state.nextTry = 0;
      state.error = undefined;
      state.errorCategory = undefined;
      // A peer reached under another address may be another machine: its cached limits no longer apply.
      state.remoteMachine = undefined;
      state.sessions = [];
      state.jobs.clear();
      state.limits = [];
      this.changed();
    }
    if (reconnect || labelChanged || appearanceChanged) this.notifyMachine(state);
    return true;
  }

  /** Adds a peer at runtime; it is polled on the next refresh and followed by open streams. */
  addPeer(config: PeerConfig): MachineMeta {
    if (this.states.some(state => state.config.name === config.name)) throw new Error("Duplicate peer name");
    const state = PeerManager.state({ ...config });
    this.states.push(state);
    this.notifyMachine(state);
    this.changed();
    return this.machine(state);
  }

  /** Removes a peer at runtime and stops following it. Sessions already stored in the database stay there. */
  removePeer(name: string): boolean {
    const index = this.states.findIndex(state => state.config.name === name);
    if (index < 0) return false;
    const [state] = this.states.splice(index, 1);
    state!.control.abort();
    this.changed();
    return true;
  }

  /**
   * Probes a peer's health endpoint. An empty token for a configured peer uses its stored token, which never
   * leaves the server. The result carries a category and a redacted reason, never the token.
   */
  async testConnection(url: string, token: string, existingName?: string, timeoutMs = peerRequestTimeoutMs): Promise<PeerTestResult> {
    let resolved = token;
    if (!resolved.trim() && existingName) {
      // The stored token is only sent to the peer's saved URL, never to an address typed into the form.
      const saved = this.states.find(state => state.config.name === existingName)?.config;
      const same = (a: string, b: string) => { try { return new URL(a).href === new URL(b).href; } catch { return false; } };
      if (saved && same(saved.url, url)) resolved = saved.token;
      else if (saved) return { ok: false, category: "unauthorized", raw: "Enter the token to test a changed URL" };
    }
    if (!resolved.trim()) return { ok: false, category: "unauthorized", raw: "No token" };
    const clean = (text: string) => redact(text.split(resolved).join("[redacted]"));
    try {
      const response = await fetch(new URL("/api/health", url), {
        headers: { Authorization: `Bearer ${resolved}` },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
      const category = categorizeError(undefined, response);
      if (category !== "ok") {
        await response.body?.cancel();
        return { ok: false, category, raw: `HTTP ${response.status}` };
      }
      const body = await response.json().catch(() => undefined) as { ok?: unknown; machine?: unknown } | undefined;
      if (!body || body.ok !== true) return { ok: false, category: "bad_response", raw: "Not a AgentHub health response" };
      return { ok: true, category: "ok", ...(typeof body.machine === "string" && body.machine.length <= 100 ? { machine: body.machine } : {}) };
    } catch (error) {
      return { ok: false, category: categorizeError(error), raw: clean(errorText(error)) };
    }
  }

  limits(): AccountLimits[] { return this.states.flatMap(state => state.limits); }

  sessions(): SessionMeta[] { return this.states.flatMap(state => state.sessions); }

  jobs(stateFilter?: string): Job[] {
    return this.states.filter(state => state.config.enabled !== false).flatMap(state => [...state.jobs.values()])
      .filter(job => !stateFilter || job.state === stateFilter);
  }

  machines(): MachineMeta[] {
    return this.states.map(state => this.machine(state));
  }

  owns(id: string): boolean { return this.stateForSession(id) !== undefined; }

  ownsJob(id: string): boolean { return this.jobTarget(id) !== undefined; }

  private async peerForSession(id: string): Promise<PeerState> {
    const state = this.stateForSession(id);
    if (!state) throw new PeerUnavailable("No peer owns this session", 404);
    if (state.config.enabled === false) throw new PeerUnavailable(`Peer ${state.config.name} is disabled`, 503);
    if (!state.remoteMachine) await this.requestJson(state, "/api/health?local=1");
    if (!state.remoteMachine) throw new PeerUnavailable(`Peer ${state.config.name} identity is unavailable`, 502);
    return state;
  }

  private remoteSessionId(state: PeerState, id: string): string {
    const prefix = `${state.config.name}:`;
    if (!id.startsWith(prefix) || !state.remoteMachine) throw new PeerUnavailable("Session not found on peer", 404);
    return `${state.remoteMachine}:${id.slice(prefix.length)}`;
  }

  private async peerResponse(state: PeerState, path: string, method: string, body?: unknown): Promise<{ status: number; body?: unknown }> {
    if (state.config.enabled === false) throw new PeerUnavailable(`Peer ${state.config.name} is disabled`, 503);
    if (Date.now() < state.nextTry) throw new PeerUnavailable(`Peer ${state.config.name} is offline`);
    try {
      const response = await fetch(new URL(path, state.config.url), {
        method,
        headers: { Authorization: `Bearer ${state.config.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(peerRequestTimeoutMs),
        redirect: "error",
      });
      const text = response.status === 204 ? "" : await response.text();
      let result: unknown;
      if (text) {
        try { result = JSON.parse(text) as unknown; }
        catch { result = { error: text }; }
      }
      this.online(state);
      if (response.status === 403) return { status: 403, body: { error: "Peer rejected remote control. Enable control.lan on the peer." } };
      return { status: response.status, body: result };
    } catch (error) {
      if (error instanceof PeerUnavailable) throw error;
      this.failed(state, error);
      throw new PeerUnavailable(`Peer ${state.config.name} unavailable`, 502, { cause: error });
    }
  }

  async forwardSession(id: string, path: string, method: string, body?: unknown): Promise<{ status: number; body?: unknown }> {
    const state = await this.peerForSession(id);
    const remoteId = this.remoteSessionId(state, id);
    const targetPath = path.replaceAll("{sessionId}", encodeURIComponent(remoteId));
    const targetUrl = new URL(targetPath, "http://peer.local");
    if (targetUrl.searchParams.has("sessionId")) targetUrl.searchParams.set("sessionId", remoteId);
    let targetBody = body;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const source = body as Record<string, unknown>;
      const peerPrefix = `${state.config.name}:`;
      targetBody = {
        ...source,
        ...(typeof source.sessionId === "string" ? { sessionId: remoteId } : {}),
        ...(typeof source.parentSessionId === "string" && source.parentSessionId.startsWith(peerPrefix)
          ? { parentSessionId: this.remoteSessionId(state, source.parentSessionId) } : {}),
      };
    }
    const result = await this.peerResponse(state, `${targetUrl.pathname}${targetUrl.search}`, method, targetBody);
    if (result.body && typeof result.body === "object" && !Array.isArray(result.body)) {
      const value = result.body as Record<string, unknown>;
      if (typeof value.id === "string" && typeof value.state === "string" && typeof value.createdAt === "string") {
        return { ...result, body: this.exposeJob(state, value as unknown as Job) };
      }
      if (typeof value.jobId === "string") return { ...result, body: { ...value, jobId: this.publicJobId(state, value.jobId) } };
      if (typeof value.sessionId === "string") return { ...result, body: { ...value, sessionId: this.publicSessionId(state, value.sessionId) ?? value.sessionId } };
    }
    return result;
  }

  async forwardJob(id: string, suffix: "" | "/cancel" | "/unqueue", method: string, body?: unknown): Promise<{ status: number; body?: unknown }> {
    const target = this.jobTarget(id);
    if (!target) throw new PeerUnavailable("No peer owns this job", 404);
    const result = await this.peerResponse(target.state, `/api/jobs/${encodeURIComponent(target.remoteId)}${suffix}`, method, body);
    if (result.body && typeof result.body === "object" && !Array.isArray(result.body)) {
      const value = result.body as Record<string, unknown>;
      if (typeof value.id === "string" && typeof value.state === "string" && typeof value.createdAt === "string") {
        return { ...result, body: this.exposeJob(target.state, value as unknown as Job) };
      }
    }
    return result;
  }

  async session(id: string, signal?: AbortSignal): Promise<SessionMeta> {
    const state = await this.peerForSession(id);
    const remoteId = this.remoteSessionId(state, id);
    const meta = await this.requestJson<SessionMeta>(state, `/api/sessions/${encodeURIComponent(remoteId)}?local=1`, signal);
    const exposed = this.exposeSession(state, meta);
    if (!exposed) throw new PeerUnavailable("Session not found on peer", 404);
    return exposed;
  }

  async events(id: string, since: number, limit: number, tail = false, before?: number): Promise<Page<HubEvent>> {
    const state = await this.peerForSession(id);
    const remoteId = this.remoteSessionId(state, id);
    const page = await this.requestJson<Page<HubEvent>>(state, `/api/sessions/${encodeURIComponent(remoteId)}/events?since=${since}&limit=${limit}&tail=${tail ? "1" : "0"}&local=1${before === undefined ? "" : `&before=${before}`}`);
    return { ...page, items: page.items.map(event => ({ ...event, sessionId: this.publicSessionId(state, event.sessionId) ?? event.sessionId })) };
  }

  async stream(session: string | undefined, cursor: StreamCursor, onEvent: (event: HubEvent) => void, signal: AbortSignal, metadata = false, replay = true): Promise<void> {
    // Followers start for enabled peers, stop when a peer is removed or disabled, and reconnect after a URL or token change.
    const followers = new Map<PeerState, Promise<void>>();
    const sync = (): void => {
      if (signal.aborted) return;
      const wanted = session ? this.states.filter(state => state === this.stateForSession(session)) : this.states;
      for (const state of wanted) {
        if (state.config.enabled === false || followers.has(state)) continue;
        const control = state.control;
        const running = this.follow(state, session, cursor, onEvent, AbortSignal.any([signal, control.signal]), metadata, replay)
          .catch(() => {})
          .finally(() => { followers.delete(state); if (control.signal.aborted) sync(); });
        followers.set(state, running);
      }
    };
    this.changeListeners.add(sync);
    try {
      sync();
      if (!signal.aborted) await new Promise<void>(done => signal.addEventListener("abort", () => done(), { once: true }));
      await Promise.allSettled([...followers.values()]);
    } finally { this.changeListeners.delete(sync); }
  }

  private async follow(state: PeerState, session: string | undefined, cursor: StreamCursor, onEvent: (event: HubEvent) => void, signal: AbortSignal, metadata: boolean, replay: boolean): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      if (state.config.enabled === false) return;
      const connection = new AbortController();
      let timeout = setTimeout(() => connection.abort(), 3000);
      const activity = (): void => {
        this.online(state);
        clearTimeout(timeout);
        timeout = setTimeout(() => connection.abort(), 45000);
      };
      try {
        const wait = Math.max(0, state.nextTry - Date.now());
        if (wait) {
          clearTimeout(timeout);
          await delay(wait, undefined, { signal });
          timeout = setTimeout(() => connection.abort(), 3000);
        }
        if (session && !state.remoteMachine) await this.requestJson(state, "/api/health?local=1", signal);
        const url = new URL(metadata ? "/api/sessions/stream?local=1" : "/api/stream?local=1", state.config.url);
        if (session) url.searchParams.set("session", this.remoteSessionId(state, session));
        const headers: Record<string, string> = { Authorization: `Bearer ${state.config.token}` };
        const peerCursor = Object.fromEntries(Object.entries(cursor).flatMap(([id, seq]) => {
          if (!id.startsWith(`${state.config.name}:`) || !state.remoteMachine) return [];
          return [[`${state.remoteMachine}:${id.slice(state.config.name.length + 1)}`, seq]];
        }));
        if (!metadata && (replay || Object.keys(peerCursor).length)) headers["Last-Event-ID"] = encodeStreamCursor(peerCursor);
        const response = await fetch(url, {
          headers,
          signal: AbortSignal.any([signal, connection.signal]), redirect: "error",
        });
        if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`Peer stream HTTP ${response.status}`); }
        failures = 0;
        activity();
        if (metadata) {
          const sessions = await this.requestJson<SessionMeta[]>(state, "/api/sessions?local=1");
          for (const meta of sessions) this.upsert(state, meta);
          await this.refreshJobs(state).catch(() => undefined);
        }
        await readSseFrames(response.body, (type, data) => {
          if (metadata) {
            if (type === "session") this.upsert(state, data as SessionMeta);
            if (type === "job") this.exposeJob(state, data as Job);
            return;
          }
          const event = data as HubEvent;
          const sessionId = typeof event.sessionId === "string" ? this.publicSessionId(state, event.sessionId) : undefined;
          if (sessionId && Number.isSafeInteger(event.seq)) onEvent({ ...event, sessionId });
        }, activity);
        if (!signal.aborted) throw new Error("Peer stream closed");
      } catch {
        if (signal.aborted) return;
        // A broken stream alone does not establish that the peer is unreachable.
        try { await this.requestJson(state, "/api/health", signal); } catch {}
        failures++;
      } finally { clearTimeout(timeout); connection.abort(); }
      // Stream retries must not postpone successful REST polling.
      await delay(Math.min(60000, 500 * 2 ** Math.min(7, failures)), undefined, { signal });
    }
  }
}
