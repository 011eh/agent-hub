import { useMemo, useSyncExternalStore } from "react";
import { effectiveStatus, observeError, useDismissedErrors } from "./errorAcknowledgment";
import type { ComposerJobRequest, HubEvent, Job, MachineMeta, Page, SessionMeta } from "./model";
import { applyEvents, emptyTimeline, type Timeline } from "./timeline";
import { controlText, labels } from "./strings";
import { healthAllowsControl, sortJobs } from "./controlState";
import type { ClientSettings } from "../../src/model/system";
import type { BlockViewState } from "./components";

// LAN access: open the page with ?token=<lan token>; it is kept in localStorage
// and sent as a Bearer header on every API request.
const hubToken = (() => {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get("token");
  if (fromUrl) {
    localStorage.setItem("agenthub-token", fromUrl);
    url.searchParams.delete("token");
    window.history.replaceState(null, "", url);
  }
  return fromUrl ?? localStorage.getItem("agenthub-token") ?? localStorage.getItem("wheelhouse-token") ?? localStorage.getItem("agent-hub-token") ?? "";
})();

export function authHeaders(): Record<string, string> {
  return hubToken ? { Authorization: `Bearer ${hubToken}` } : {};
}

export async function api<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal, headers: authHeaders() });
  if (!response.ok)
    throw new Error(`${labels.requestFailed} (HTTP ${response.status})`);
  return response.json() as Promise<T>;
}

export class ControlRequestError extends Error {
  constructor(message: string, public status: number, public code?: string) { super(message); }
}

export async function controlApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(authHeaders())) headers.set(name, value);
  const write = init.method === "POST" || init.method === "PATCH";
  if (write && !headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(path, { ...init, headers });
  if (!response.ok) {
    const reason = response.status === 403 ? controlText.denied : response.status === 409 ? controlText.conflict : response.status === 503 ? controlText.unavailable : controlText.requestFailed;
    let message = `${reason} (HTTP ${response.status})`;
    let code: string | undefined;
    try {
      const body = await response.json() as { error?: string | { message?: string; code?: string }; code?: string };
      code = body.code ?? (typeof body.error === "object" ? body.error?.code : undefined);
      if (typeof body.error === "string") message += ` · ${body.error}`;
      else if (body.error?.message) message += ` · ${body.error.message}`;
    } catch { /* Keep the status based error. */ }
    if (response.status === 403 && write) {
      catalog.update({ ...catalog.value, controlAllowed: false, controlError: message });
    }
    throw new ControlRequestError(message, response.status, code);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export type Connection = {
  state: "connected" | "reconnecting" | "offline";
  retryAt: number;
  error?: string;
};
type Frame = { type: string; data: unknown; id?: string };
const connecting: Connection = { state: "reconnecting", retryAt: 0 };
const fallbackTitles = new Map<string, string>();
const resolvingTitles = new Set<string>();
const jobFrameVersions = new Map<string, number>();
const sessionFrameVersions = new Map<string, number>();

// Fetch lets reconnects send the opaque Last-Event-ID and expose a retry countdown.
export class LiveStream {
  private controller = new AbortController();
  private cursor?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private attempt = 0;
  private generation = 0;
  private path: string;
  private receive: (frames: Frame[]) => void;
  private state: (value: Connection) => void;
  private reconnect: () => Promise<void>;
  private pending: Frame[] = [];
  private frame = 0;
  private onOnline = () => this.retry();
  private onOffline = () => {
    this.generation++;
    clearTimeout(this.timer);
    this.controller.abort();
    this.state({ state: "offline", retryAt: 0, error: labels.networkOffline });
  };

  constructor(
    path: string,
    receive: (frames: Frame[]) => void,
    state: (value: Connection) => void,
    reconnect: () => Promise<void>,
  ) {
    this.path = path;
    this.receive = receive;
    this.state = state;
    this.reconnect = reconnect;
    window.addEventListener("online", this.onOnline);
    window.addEventListener("offline", this.onOffline);
    void this.connect();
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    const controller = (this.controller = new AbortController());
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const headers: Record<string, string> = authHeaders();
      if (this.cursor) headers["Last-Event-ID"] = this.cursor;
      watchdog = setTimeout(() => controller.abort(), 10000);
      const response = await fetch(this.path, {
        headers,
        signal: controller.signal,
      });
      if (!response.ok || !response.body)
        throw new Error(`${labels.streamFailed} (HTTP ${response.status})`);
      clearTimeout(watchdog);
      // Start reading before gap fill. Both paths de-duplicate by sequence.
      const fill = this.reconnect();
      this.attempt = 0;
      this.state({ state: "connected", retryAt: 0 });
      void fill.catch((error) =>
        this.state({ state: "offline", retryAt: 0, error: String(error) }),
      );
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (!controller.signal.aborted) {
          watchdog = setTimeout(() => controller.abort(), 45000);
          const { value, done } = await reader.read();
          clearTimeout(watchdog);
          if (done) throw new Error(labels.streamClosed);
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(
            /\r\n/g,
            "\n",
          );
          let boundary: number;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const lines = buffer.slice(0, boundary).split("\n");
            buffer = buffer.slice(boundary + 2);
            const data = lines
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            const id = lines
              .find((line) => line.startsWith("id:"))
              ?.slice(3)
              .trim();
            if (id) this.cursor = id;
            this.pending.push({
              type:
                lines
                  .find((line) => line.startsWith("event:"))
                  ?.slice(6)
                  .trim() ?? "message",
              data: JSON.parse(data),
              id,
            });
          }
          if (this.pending.length && !this.frame) {
            this.frame = requestAnimationFrame(() => {
              this.frame = 0;
              this.receive(this.pending.splice(0));
            });
          }
          if (buffer.length > 8 * 1024 * 1024)
            throw new Error(labels.streamTooLarge);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } catch (error) {
      if (generation !== this.generation) return;
      const timeout = Math.min(30000, 1000 * 2 ** Math.min(this.attempt++, 5));
      this.state({
        state: this.attempt >= 5 ? "offline" : "reconnecting",
        retryAt: Date.now() + timeout,
        error: String(error),
      });
      this.timer = setTimeout(() => void this.connect(), timeout);
    } finally {
      clearTimeout(watchdog);
    }
  }

  retry() {
    this.generation++;
    clearTimeout(this.timer);
    this.controller.abort();
    this.attempt = 0;
    void this.connect();
  }

  close() {
    this.generation++;
    clearTimeout(this.timer);
    this.controller.abort();
    window.removeEventListener("online", this.onOnline);
    window.removeEventListener("offline", this.onOffline);
    cancelAnimationFrame(this.frame);
    if (this.pending.length) this.receive(this.pending.splice(0));
  }
}

class Observable<T> {
  value: T;
  private listeners = new Set<() => void>();
  constructor(value: T) {
    this.value = value;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.value;
  update(value: T) {
    this.value = value;
    for (const listener of this.listeners) listener();
  }
}

interface Catalog extends Partial<ClientSettings> {
  sessions: SessionMeta[];
  jobs: Job[];
  jobsLoading: boolean;
  jobsError?: string;
  machines: MachineMeta[];
  sources: string[];
  connection: Connection;
  loading: boolean;
  error?: string;
  highlighted: Record<string, number>;
  /** Optional backend hint. LAN clients stay read-only when it is absent. */
  controlAllowed: boolean;
  controlError?: string;
}
export const catalog = new Observable<Catalog>({
  sessions: [],
  jobs: [],
  jobsLoading: true,
  machines: [],
  sources: [],
  connection: connecting,
  loading: true,
  highlighted: {},
  controlAllowed: false,
});
let catalogStream: LiveStream | undefined;
let catalogGeneration = 0;

async function refreshCatalog() {
  const versions = new Map(sessionFrameVersions);
  const [sessions, machines, health] = await Promise.all([
    api<SessionMeta[]>("/api/sessions"),
    api<MachineMeta[]>("/api/machines"),
    api<Partial<ClientSettings> & { sources: (string | { kind: string })[]; controlAllowed?: boolean }>("/api/health"),
  ]);
  void refreshJobs();
  const previous = new Map(
    catalog.value.sessions.map((meta) => [meta.sessionId, meta]),
  );
  const current = sessions.map((meta) => {
    const old = previous.get(meta.sessionId);
    const latest =
      old && ((sessionFrameVersions.get(meta.sessionId) ?? 0) !== (versions.get(meta.sessionId) ?? 0) ||
        old.updatedAt && meta.updatedAt && old.updatedAt > meta.updatedAt)
        ? old
        : meta;
    return {
      ...latest,
      title: latest.title || fallbackTitles.get(meta.sessionId),
    };
  });
  catalog.update({
    ...catalog.value,
    sessions: current,
    machines,
    sources: [...new Set(health.sources.map(source => typeof source === "string" ? source : source.kind))],
    directoryFilters: health.directoryFilters,
    recentWindowHours: health.recentWindowHours,
    olderAfterDays: health.olderAfterDays,
    directorySessionLimit: health.directorySessionLimit,
    collapseInactiveDirectories: health.collapseInactiveDirectories,
    loading: false,
    error: undefined,
    controlAllowed: health.controlAllowed === true || !catalog.value.controlError && healthAllowsControl(health, window.location.hostname),
    controlError: health.controlAllowed === true ? undefined : catalog.value.controlError,
  });
  for (const meta of current)
    if (!meta.title && meta.empty !== true) void resolveTitle(meta.sessionId);
}

export async function refreshJobs() {
  const versions = new Map(jobFrameVersions);
  try {
    const snapshots = await Promise.all([
      api<Job[]>("/api/jobs?limit=100"),
      api<Job[]>(`/api/jobs?state=queued&limit=${Number.MAX_SAFE_INTEGER}`),
      api<Job[]>(`/api/jobs?state=running&limit=${Number.MAX_SAFE_INTEGER}`),
    ]);
    const current = new Map(catalog.value.jobs.map(job => [job.id, job]));
    for (const job of snapshots.flat()) if ((jobFrameVersions.get(job.id) ?? 0) === (versions.get(job.id) ?? 0)) current.set(job.id, job);
    catalog.update({ ...catalog.value, jobs: sortJobs([...current.values()]), jobsLoading: false, jobsError: undefined });
  } catch (error) {
    catalog.update({ ...catalog.value, jobsLoading: false, jobsError: String(error) });
  }
}

export function recordJob(job: Job): void {
  jobFrameVersions.set(job.id, (jobFrameVersions.get(job.id) ?? 0) + 1);
  const jobs = new Map(catalog.value.jobs.map(value => [value.id, value]));
  jobs.set(job.id, job);
  catalog.update({ ...catalog.value, jobs: sortJobs([...jobs.values()]) });
}

export async function createJob(body: ComposerJobRequest): Promise<Job> {
  const job = await controlApi<Job>("/api/jobs", { method: "POST", body: JSON.stringify(body) });
  // Metadata frames may arrive before the POST response.
  if (!catalog.value.jobs.some(value => value.id === job.id)) recordJob(job);
  return job;
}

async function changeQueuedJob(id: string, suffix: string, init: RequestInit): Promise<Job | undefined> {
  const version = jobFrameVersions.get(id);
  try {
    const job = await controlApi<Job>(`/api/jobs/${encodeURIComponent(id)}${suffix}`, init);
    // A stream update may already have advanced the job past the response state.
    if (job.state === "cancelled" || jobFrameVersions.get(id) === version) recordJob(job);
    return job;
  } catch (error) {
    if (!(error instanceof ControlRequestError) || error.status !== 409) throw error;
    void refreshJobs();
    return undefined;
  }
}

export function editQueuedJob(id: string, prompt: string): Promise<Job | undefined> {
  return changeQueuedJob(id, "", { method: "PATCH", body: JSON.stringify({ prompt }) });
}

export function unqueueJob(id: string): Promise<Job | undefined> {
  return changeQueuedJob(id, "/unqueue", { method: "POST" });
}

async function resolveTitle(id: string) {
  if (resolvingTitles.has(id)) return;
  resolvingTitles.add(id);
  try {
    let since = 0;
    let page: Page<HubEvent>;
    do {
      page = await api<Page<HubEvent>>(
        `/api/sessions/${encodeURIComponent(id)}/events?since=${since}&limit=100`,
      );
      const first = page.items.find(
        (event) =>
          event.type === "message" &&
          event.role === "user" &&
          !event.injected &&
          event.text.trim(),
      );
      if (first?.type === "message") {
        const title = first.text.replace(/\s+/g, " ").slice(0, 160);
        fallbackTitles.set(id, title);
        catalog.update({
          ...catalog.value,
          sessions: catalog.value.sessions.map((meta) =>
            meta.sessionId === id && !meta.title ? { ...meta, title } : meta,
          ),
        });
        return;
      }
      if (page.nextCursor <= since) break;
      since = page.nextCursor;
    } while (page.hasMore);
  } catch {
    /* The native ID remains available while this machine is offline. */
  } finally {
    resolvingTitles.delete(id);
  }
}

export async function startCatalog() {
  const generation = ++catalogGeneration;
  catalog.update({ ...catalog.value, error: undefined });
  try {
    await refreshCatalog();
    if (generation !== catalogGeneration) return;
    catalogStream?.close();
    catalogStream = new LiveStream(
      "/api/sessions/stream",
      (frames) => {
        const sessions = new Map(
          catalog.value.sessions.map((meta) => [meta.sessionId, meta]),
        );
        const machines = new Map(
          catalog.value.machines.map((machine) => [machine.name, machine]),
        );
        const jobs = new Map(catalog.value.jobs.map((job) => [job.id, job]));
        const highlighted = { ...catalog.value.highlighted };
        let settings: Partial<ClientSettings> & Partial<Pick<Catalog, "controlAllowed" | "controlError">> = {};
        for (const frame of frames) {
          if (frame.type === "session") {
            const incoming = frame.data as SessionMeta;
            sessionFrameVersions.set(incoming.sessionId, (sessionFrameVersions.get(incoming.sessionId) ?? 0) + 1);
            const meta = {
              ...incoming,
              title: incoming.title || fallbackTitles.get(incoming.sessionId),
            };
            const previous = sessions.get(meta.sessionId);
            if (meta.status === "error" && meta.lastError?.at) observeError(meta.sessionId, meta.lastError.at);
            if (
              previous?.status !== meta.status &&
              ["waiting_approval", "error"].includes(meta.status)
            )
              highlighted[meta.sessionId] = Date.now();
            sessions.set(meta.sessionId, meta);
            if (!meta.title && meta.empty !== true) void resolveTitle(meta.sessionId);
          }
          if (frame.type === "machine") {
            const machine = frame.data as MachineMeta;
            machines.set(machine.name, machine);
          }
          if (frame.type === "machine_removed") machines.delete((frame.data as { name: string }).name);
          if (frame.type === "job") {
            const job = frame.data as Job;
            jobFrameVersions.set(job.id, (jobFrameVersions.get(job.id) ?? 0) + 1);
            jobs.set(job.id, job);
          }
          // Settings saved on the system page apply to the sidebar without a reload.
          if (frame.type === "settings") {
            const value = frame.data as Partial<ClientSettings> & { controlAllowed?: boolean };
            settings = {
              directoryFilters: value.directoryFilters, recentWindowHours: value.recentWindowHours, olderAfterDays: value.olderAfterDays,
              directorySessionLimit: value.directorySessionLimit, collapseInactiveDirectories: value.collapseInactiveDirectories,
            };
            if (typeof value.controlAllowed === "boolean") settings.controlAllowed = value.controlAllowed;
            if (value.controlAllowed === true) settings.controlError = undefined;
          }
        }
        catalog.update({
          ...catalog.value,
          ...settings,
          sessions: [...sessions.values()],
          jobs: sortJobs([...jobs.values()]),
          machines: [...machines.values()],
          highlighted,
        });
      },
      (connection) => catalog.update({ ...catalog.value, connection }),
      refreshCatalog,
    );
    // Close the fetch/subscribe race with a second snapshot after subscribing.
    await refreshCatalog();
  } catch (error) {
    catalog.update({ ...catalog.value, loading: false, error: String(error) });
  }
}
export function stopCatalog() {
  catalogGeneration++;
  catalogStream?.close();
}
export function retryCatalog() {
  if (catalog.value.error) void startCatalog();
  else catalogStream?.retry();
}
export function useCatalog() {
  const raw = useSyncExternalStore(catalog.subscribe, catalog.snapshot);
  const dismissed = useDismissedErrors();
  return useMemo(() => ({ ...raw, sessions: raw.sessions.map(session => {
    const status = effectiveStatus(session, dismissed);
    return status === session.status ? session : { ...session, status };
  }) }), [raw, dismissed]);
}

interface SessionData {
  timeline: Timeline;
  loading: boolean;
  olderLoading: boolean;
  hasOlder: boolean;
  error?: string;
  connection: Connection;
  revision: number;
  newEvents: number;
  olderRevision: number;
  detached: boolean;
}
export interface ScrollMemory {
  top: number;
  follow: boolean;
  anchor?: string;
  offset?: number;
  firstSeq?: number;
}
export class SessionCache extends Observable<SessionData> {
  id: string;
  rowHeights = new Map<string, number>();
  toolGroups = new Map<string, boolean>();
  blockViews = new Map<string, BlockViewState>();
  scroll: ScrollMemory = { top: 0, follow: true };
  private stream?: LiveStream;
  private highestSeq = 0;
  private generation = 0;
  private filling?: Promise<void>;
  private olderRequest = false;

  constructor(id: string) {
    super({
      timeline: emptyTimeline(),
      loading: true,
      olderLoading: false,
      hasOlder: false,
      connection: connecting,
      revision: 0,
      olderRevision: 0,
      newEvents: 0,
      detached: false,
    });
    this.id = id;
  }

  private path(query: string) {
    return `/api/sessions/${encodeURIComponent(this.id)}/events?${query}&limit=300`;
  }

  async open() {
    this.stream?.close();
    this.stream = undefined;
    const generation = ++this.generation;
    try {
      if (!this.value.timeline.events.size) {
        await this.tail();
        const target = this.scroll.firstSeq;
        while (
          !this.scroll.follow &&
          target &&
          this.value.hasOlder &&
          this.value.timeline.firstSeq > target &&
          generation === this.generation
        )
          await this.older();
      }
      if (generation !== this.generation) return;
      this.stream = new LiveStream(
        `/api/stream?session=${encodeURIComponent(this.id)}&since=${this.highestSeq}`,
        (frames) => {
          const events = frames
            .map((frame) => frame.data as HubEvent)
            .filter((event) => event.sessionId === this.id);
          this.merge(events);
        },
        (connection) => this.update({ ...this.value, connection }),
        () => this.fillGap(),
      );
      await this.fillGap();
    } catch (error) {
      if (generation === this.generation) this.update({ ...this.value, loading: false, error: String(error) });
    }
  }

  private merge(events: HubEvent[]) {
    if (!events.length) return;
    this.observeErrors(events);
    const count = events.filter((event) => event.seq > this.highestSeq).length;
    this.highestSeq = Math.max(
      this.highestSeq,
      ...events.map((event) => event.seq),
    );
    if (this.value.detached) {
      this.update({ ...this.value, newEvents: this.value.newEvents + count });
      return;
    }
    const timeline = applyEvents(this.value.timeline, events);
    this.update({
      ...this.value,
      timeline,
      revision: this.value.revision + 1,
      newEvents: this.value.newEvents + count,
      hasOlder: this.value.hasOlder || timeline.trimmed,
    });
  }

  async tail() {
    const generation = this.generation;
    const page = await api<Page<HubEvent>>(this.path("tail=1"));
    if (generation !== this.generation) return;
    this.observeErrors(page.items);
    this.highestSeq = Math.max(this.highestSeq, page.nextCursor);
    this.update({
      ...this.value,
      timeline: applyEvents(emptyTimeline(), page.items),
      hasOlder: page.hasMore,
      loading: false,
      detached: false,
      error: undefined,
      revision: this.value.revision + 1,
    });
  }

  private observeErrors(events: HubEvent[]) {
    const errors = events.filter(event => event.type === "status_changed" && (event.status === "error" || event.marker === "error"));
    if (!errors.length) return;
    for (const event of errors) observeError(this.id, event.ts);
    catalog.update({ ...catalog.value });
  }

  async older() {
    if (this.olderRequest || !this.value.hasOlder) return;
    this.olderRequest = true;
    const generation = this.generation;
    const firstSeq = this.value.timeline.firstSeq;
    this.update({ ...this.value, olderLoading: true, error: undefined });
    try {
      const page = await api<Page<HubEvent>>(
        this.path(`before=${firstSeq}`),
      );
      if (generation !== this.generation) return;
      const timeline = applyEvents(this.value.timeline, page.items, "older");
      this.update({
        ...this.value,
        timeline,
        hasOlder: page.hasMore && timeline.firstSeq < firstSeq,
        olderLoading: false,
        olderRevision: this.value.olderRevision + 1,
        detached: this.value.detached || timeline.trimmed,
      });
    } catch (error) {
      if (generation === this.generation) this.update({ ...this.value, olderLoading: false, error: String(error) });
    } finally {
      this.olderRequest = false;
      if (this.value.olderLoading) this.update({ ...this.value, olderLoading: false });
    }
  }

  fillGap(): Promise<void> {
    this.filling ??= this.fetchGap().finally(() => {
      this.filling = undefined;
    });
    return this.filling;
  }

  private async fetchGap() {
    let cursor = this.highestSeq;
    let page: Page<HubEvent>;
    do {
      page = await api<Page<HubEvent>>(this.path(`since=${cursor}`));
      this.merge(page.items);
      if (page.hasMore && page.nextCursor <= cursor)
        throw new Error(labels.cursorStalled);
      cursor = page.nextCursor;
    } while (page.hasMore);
    this.update({ ...this.value, error: undefined });
  }

  async retry() {
    try {
      if (this.value.loading || !this.stream) await this.open();
      else {
        await this.fillGap();
        this.stream.retry();
      }
    } catch (error) {
      this.update({ ...this.value, error: String(error) });
    }
  }
  close() {
    this.generation++;
    this.stream?.close();
    this.stream = undefined;
  }
}
// Bounded LRU keeps scroll positions while limiting retained event data across sessions.
const caches = new Map<string, SessionCache>();
const scrollPositions = new Map<string, ScrollMemory>();
export function sessionCache(id: string) {
  let cache = caches.get(id);
  if (!cache) {
    cache = new SessionCache(id);
    cache.scroll = scrollPositions.get(id) ?? cache.scroll;
    caches.set(id, cache);
  }
  caches.delete(id);
  caches.set(id, cache);
  if (caches.size > 8) {
    const oldest = caches.keys().next().value!;
    scrollPositions.set(oldest, caches.get(oldest)!.scroll);
    caches.get(oldest)!.close();
    caches.delete(oldest);
  }
  return cache;
}
export const useSession = (cache: SessionCache) =>
  useSyncExternalStore(cache.subscribe, cache.snapshot);
