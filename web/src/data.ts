import { useMemo, useSyncExternalStore } from "react";
import { effectiveStatus, inheritErrorAcknowledgment, observeError, useDismissedErrors } from "./errorAcknowledgment";
import { inheritCompletionAcknowledgment } from "./completionAcknowledgment";
import { playSoundReminder, SessionSoundReminders } from "./soundReminders";
import type { ComposerJobRequest, HubEvent, Job, MachineMeta, Page, SessionMeta } from "./model";
import { applyEvents, blockFailure, emptyTimeline, type Timeline } from "./timeline";
import { type Failure } from "../../src/model/failures.ts";
import { compactionBlocks } from "./compaction";
import { controlText, labels } from "./strings";
import { conversationApiPath, healthAllowsControl, sortJobs } from "./controlState";
import type { ClientSettings, SourceHealth } from "../../src/model/system";
import type { BlockViewState } from "./components";
import { hasVisibleText } from "../../src/model/session.ts";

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

export type SessionExportContent = "full" | "messages" | "compact";

export async function exportSession(sessionId: string, content: SessionExportContent, signal: AbortSignal): Promise<Response> {
  const query = content === "full" ? "" : `?content=${content}`;
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/export${query}`, {
    signal,
    headers: authHeaders(),
  });
  if (!response.ok) throw new Error(`${labels.requestFailed} (HTTP ${response.status})`);
  if (!/^text\/markdown(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
      (content !== "full" && response.headers.get("x-agenthub-export-content") !== content)) {
    await response.body?.cancel();
    throw new Error(labels.requestFailed);
  }
  return response;
}

export class ControlRequestError extends Error {
  constructor(message: string, public status: number, public code?: string, public detail?: string) { super(message); }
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
    let detail: string | undefined;
    try {
      const body = await response.json() as { error?: string | { message?: string; code?: string }; code?: string };
      code = body.code ?? (typeof body.error === "object" ? body.error?.code : undefined);
      detail = typeof body.error === "string" ? body.error : body.error?.message;
      if (detail) message += ` · ${detail}`;
    } catch { /* Keep the status based error. */ }
    if (response.status === 403 && write && code !== "peer_control_denied") {
      catalog.update({ ...catalog.value, controlAllowed: false, controlError: message });
    }
    throw new ControlRequestError(message, response.status, code, detail);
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
const queuedTitles = new Map<string, number>();
const resolvingTitles = new Map<string, AbortSignal>();
const jobFrameVersions = new Map<string, number>();
const sessionFrameVersions = new Map<string, number>();
const machineFrameVersions = new Map<string, number>();
const streamBatchSize = 64;
const streamBatchChars = 256 * 1024;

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
  private reconnect: (signal: AbortSignal) => Promise<void>;
  private pending: Frame[] = [];
  private pendingChars = 0;
  private delivery?: Promise<void>;
  private flush?: () => void;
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
    reconnect: (signal: AbortSignal) => Promise<void>,
  ) {
    this.path = path;
    this.receive = receive;
    this.state = state;
    this.reconnect = reconnect;
    window.addEventListener("online", this.onOnline);
    window.addEventListener("offline", this.onOffline);
    void this.connect();
  }

  private scheduleDelivery(): Promise<void> {
    return this.delivery ??= new Promise(resolve => {
      const flush = () => {
        if (this.flush !== flush) return;
        cancelAnimationFrame(frame);
        clearTimeout(timer);
        this.flush = undefined;
        this.delivery = undefined;
        const batch = this.pending;
        this.pending = [];
        this.pendingChars = 0;
        try {
          this.receive(batch);
        } finally {
          resolve();
        }
      };
      const frame = requestAnimationFrame(flush);
      const timer = setTimeout(flush, 50);
      this.flush = flush;
    });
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
      controller.signal.throwIfAborted();
      if (!response.ok || !response.body)
        throw new Error(`${labels.streamFailed} (HTTP ${response.status})`);
      clearTimeout(watchdog);
      // The server has subscribed. Read live data while REST catches up.
      const fill = this.reconnect(controller.signal);
      this.attempt = 0;
      this.state({ state: "connected", retryAt: 0 });
      void fill.catch((error) => {
        if (!controller.signal.aborted)
          this.state({ state: "offline", retryAt: 0, error: String(error) });
      });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (!controller.signal.aborted) {
          watchdog = setTimeout(() => controller.abort(), 45000);
          const { value, done } = await reader.read();
          clearTimeout(watchdog);
          controller.signal.throwIfAborted();
          if (done) throw new Error(labels.streamClosed);
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(
            /\r\n/g,
            "\n",
          );
          let boundary: number;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            // Pause parsing as well as reading when delivery is delayed.
            // A frame larger than the batch budget is delivered by itself.
            if (this.pending.length && (this.pending.length >= streamBatchSize ||
                this.pendingChars + boundary > streamBatchChars)) {
              await this.delivery;
              controller.signal.throwIfAborted();
            }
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
            this.pending.push({
              type:
                lines
                  .find((line) => line.startsWith("event:"))
                  ?.slice(6)
                  .trim() ?? "message",
              data: JSON.parse(data),
              id,
            });
            if (id) this.cursor = id;
            this.pendingChars += boundary;
            const delivery = this.scheduleDelivery();
            if (this.pending.length >= streamBatchSize || this.pendingChars >= streamBatchChars) {
              await delivery;
              controller.signal.throwIfAborted();
            }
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
      controller.abort();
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
    this.flush?.();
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

export type SessionHighlight = { status: "waiting_approval" | "error"; timer: number };
type CatalogHealth = Partial<ClientSettings> & { sources: (string | SourceHealth)[]; controlAllowed?: boolean };

interface Catalog extends Partial<ClientSettings> {
  sessions: SessionMeta[];
  jobs: Job[];
  jobsLoading: boolean;
  jobsError?: string;
  machines: MachineMeta[];
  sources: string[];
  sourcesReady: boolean;
  connection: Connection;
  loading: boolean;
  error?: string;
  highlighted: Record<string, SessionHighlight>;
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
  sourcesReady: false,
  connection: connecting,
  loading: true,
  highlighted: {},
  controlAllowed: false,
});
let catalogStream: LiveStream | undefined;
let catalogController: AbortController | undefined;
let readinessTimer: ReturnType<typeof setTimeout> | undefined;
let loadingDeadline = 0;
let catalogRevision = 0;
const soundReminders = new SessionSoundReminders();

export function clearSessionHighlight(sessionId: string, timer: number): void {
  if (catalog.value.highlighted[sessionId]?.timer !== timer) return;
  window.clearTimeout(timer);
  const highlighted = { ...catalog.value.highlighted };
  delete highlighted[sessionId];
  catalog.update({ ...catalog.value, highlighted });
}

async function refreshCatalog(signal: AbortSignal, checkReadiness = false) {
  clearTimeout(readinessTimer);
  const revision = ++catalogRevision;
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const versions = new Map(sessionFrameVersions);
  const healthRequest = api<CatalogHealth>("/api/health", requestSignal);
  const [health, initial] = await Promise.all([
    healthRequest,
    checkReadiness ? undefined : api<SessionMeta[]>("/api/sessions", requestSignal),
  ]);
  if (signal.aborted || revision !== catalogRevision) return;
  const starting = health.sources.some(source => typeof source !== "string" && source.state === "starting");
  const failed = health.sources.some(source => typeof source !== "string" && source.state === "error");
  const loading = starting && !failed && Date.now() < loadingDeadline;
  if (starting && catalogController) {
    const active = catalogController.signal;
    readinessTimer = setTimeout(() => {
      if (active.aborted) return;
      void refreshCatalog(active, true).catch(error => {
        if (!active.aborted) catalog.update({ ...catalog.value, loading: false, error: String(error) });
      });
    }, loading ? 500 : 5000);
    if (checkReadiness) {
      if (catalog.value.loading !== loading) catalog.update({ ...catalog.value, loading });
      return;
    }
  }
  // Take a final snapshot after the scan, including any removals missed before subscription.
  const sessions = initial ?? await api<SessionMeta[]>("/api/sessions", requestSignal);
  if (signal.aborted || revision !== catalogRevision) return;
  const machineVersions = new Map(machineFrameVersions);
  void api<MachineMeta[]>("/api/machines", requestSignal).then(incoming => {
    if (signal.aborted || revision !== catalogRevision) return;
    const machines = new Map(incoming.map(machine => [machine.name, machine]));
    for (const [name, version] of machineFrameVersions) {
      if (version === machineVersions.get(name)) continue;
      const live = catalog.value.machines.find(machine => machine.name === name);
      if (live) machines.set(name, live);
      else machines.delete(name);
    }
    for (const machine of machines.values()) soundReminders.observeMachine(machine.name, machine.online);
    catalog.update({ ...catalog.value, machines: [...machines.values()] });
  }).catch(() => { /* Machine updates also arrive on the session stream. */ });
  void refreshJobs(signal);
  const previous = new Map(
    catalog.value.sessions.map((meta) => [meta.sessionId, meta]),
  );
  const current: SessionMeta[] = [];
  for (const meta of sessions) {
    const old = previous.get(meta.sessionId);
    previous.delete(meta.sessionId);
    const changed = sessionFrameVersions.get(meta.sessionId) !== versions.get(meta.sessionId);
    if (changed && !old) continue;
    const latest = old && (changed || old.staleReason !== "cached" && old.updatedAt && meta.updatedAt && old.updatedAt > meta.updatedAt) ? old : meta;
    inheritErrorAcknowledgment(latest, old);
    inheritCompletionAcknowledgment(latest);
    current.push({
      ...latest,
      title: latest.title || fallbackTitles.get(meta.sessionId),
    });
  }
  for (const [id, meta] of previous)
    if (sessionFrameVersions.get(id) !== versions.get(id)) current.push(meta);
  if (!starting) soundReminders.snapshot(current, catalog.value.machines, catalog.value.jobs);
  catalog.update({
    ...catalog.value,
    sessions: current,
    sourcesReady: !starting,
    sources: [...new Set(health.sources.map(source => typeof source === "string" ? source : source.kind))],
    directoryFilters: health.directoryFilters,
    recentWindowHours: health.recentWindowHours,
    olderAfterDays: health.olderAfterDays,
    directorySessionLimit: health.directorySessionLimit,
    collapseInactiveDirectories: health.collapseInactiveDirectories,
    loading,
    error: undefined,
    controlAllowed: health.controlAllowed === true || !catalog.value.controlError && healthAllowsControl(health, window.location.hostname),
    controlError: health.controlAllowed === true ? undefined : catalog.value.controlError,
  });
  queueTitles(current, signal);
}

export async function refreshJobs(signal?: AbortSignal) {
  const versions = new Map(jobFrameVersions);
  try {
    const snapshots = await Promise.all([
      api<Job[]>("/api/jobs?limit=100", signal),
      api<Job[]>(`/api/jobs?state=queued&limit=${Number.MAX_SAFE_INTEGER}`, signal),
      api<Job[]>(`/api/jobs?state=running&limit=${Number.MAX_SAFE_INTEGER}`, signal),
    ]);
    if (signal?.aborted) return;
    const current = new Map(catalog.value.jobs.map(job => [job.id, job]));
    for (const job of snapshots.flat()) if ((jobFrameVersions.get(job.id) ?? 0) === (versions.get(job.id) ?? 0)) current.set(job.id, job);
    const jobs = sortJobs([...current.values()]);
    const completionReminders = soundReminders.updateJobs(jobs, catalog.value.sourcesReady);
    catalog.update({ ...catalog.value, jobs, jobsLoading: false, jobsError: undefined });
    if (completionReminders) playSoundReminder(completionReminders);
  } catch (error) {
    if (signal?.aborted) return;
    catalog.update({ ...catalog.value, jobsLoading: false, jobsError: String(error) });
  }
}

export function recordJob(job: Job): void {
  jobFrameVersions.set(job.id, (jobFrameVersions.get(job.id) ?? 0) + 1);
  const jobs = new Map(catalog.value.jobs.map(value => [value.id, value]));
  jobs.set(job.id, job);
  const next = sortJobs([...jobs.values()]);
  const completionReminders = soundReminders.updateJobs(next, catalog.value.sourcesReady);
  catalog.update({ ...catalog.value, jobs: next });
  if (completionReminders) playSoundReminder(completionReminders);
}

export async function createJob(body: ComposerJobRequest, machine?: string): Promise<Job> {
  const job = await controlApi<Job>(conversationApiPath("jobs", machine), { method: "POST", body: JSON.stringify(body) });
  // Metadata frames may arrive before the POST response.
  if (!catalog.value.jobs.some(value => value.id === job.id)) recordJob(job);
  return job;
}

async function changeJob(id: string, suffix: string, init: RequestInit): Promise<Job | undefined> {
  const version = jobFrameVersions.get(id);
  try {
    const job = await controlApi<Job>(`/api/jobs/${encodeURIComponent(id)}${suffix}`, init);
    // A stream update may already have advanced the job past the response state.
    if (job.state === "cancelled" || jobFrameVersions.get(id) === version) recordJob(job);
    return job;
  } catch (error) {
    if (!(error instanceof ControlRequestError) || error.status !== 409) throw error;
    void refreshJobs();
    if (error.code === "input_consumed" || error.code === "input_not_cancellable") throw error;
    return undefined;
  }
}

export function editQueuedJob(id: string, prompt: string): Promise<Job | undefined> {
  return changeJob(id, "", { method: "PATCH", body: JSON.stringify({ prompt }) });
}

export function unqueueJob(id: string): Promise<Job | undefined> {
  return changeJob(id, "/unqueue", { method: "POST" });
}

export function retryJob(id: string): Promise<Job | undefined> {
  return changeJob(id, "/retry", { method: "POST" });
}

export function cancelJob(id: string): Promise<Job | undefined> {
  return changeJob(id, "/cancel", { method: "POST" });
}

function needsTitle(meta?: SessionMeta): boolean {
  return !!meta && meta.staleReason !== "cached" && !meta.title && meta.empty !== true;
}

function queueTitles(sessions: Iterable<SessionMeta>, signal: AbortSignal) {
  if (signal.aborted) return;
  for (const meta of sessions) {
    const id = meta.sessionId;
    if (needsTitle(meta) && !queuedTitles.has(id) && resolvingTitles.get(id) !== catalogController?.signal)
      queuedTitles.set(id, 0);
  }
  readQueuedTitles();
}

function readQueuedTitles() {
  const signal = catalogController?.signal;
  if (!signal || signal.aborted) return;
  for (const [id, since] of queuedTitles) {
    if (resolvingTitles.size >= 2) break;
    if (resolvingTitles.has(id)) continue;
    queuedTitles.delete(id);
    if (!needsTitle(catalog.value.sessions.find(meta => meta.sessionId === id))) continue;
    resolvingTitles.set(id, signal);
    void resolveTitle(id, since, signal);
  }
}

// Titles resolved during startup arrive one by one. Applying them in one catalog update
// avoids regrouping and re-rendering the sidebar for every session.
const resolvedTitles = new Map<string, string>();
let titleFlush: ReturnType<typeof setTimeout> | undefined;
function applyResolvedTitle(id: string, title: string) {
  resolvedTitles.set(id, title);
  titleFlush ??= setTimeout(() => {
    titleFlush = undefined;
    const titles = new Map(resolvedTitles);
    resolvedTitles.clear();
    catalog.update({
      ...catalog.value,
      sessions: catalog.value.sessions.map((meta) => {
        const title = titles.get(meta.sessionId);
        return title && !meta.title ? { ...meta, title } : meta;
      }),
    });
  }, 300);
}

async function resolveTitle(id: string, since: number, signal: AbortSignal) {
  try {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const page = await api<Page<HubEvent>>(
      `/api/sessions/${encodeURIComponent(id)}/events?since=${since}&limit=100`,
      requestSignal,
    );
    if (requestSignal.aborted || !needsTitle(catalog.value.sessions.find(meta => meta.sessionId === id))) return;
    const first = page.items.find(
      (event) =>
        event.type === "message" &&
        event.role === "user" &&
        !event.injected &&
        hasVisibleText(event.text),
    );
    if (first?.type === "message") {
      const title = first.text.replace(/\s+/g, " ").slice(0, 160);
      fallbackTitles.set(id, title);
      applyResolvedTitle(id, title);
    } else if (page.hasMore && page.nextCursor > since) {
      // Put the next page behind other sessions waiting for a title.
      queuedTitles.set(id, page.nextCursor);
    }
  } catch {
    /* The native ID remains available while this machine is offline. */
  } finally {
    resolvingTitles.delete(id);
    readQueuedTitles();
  }
}

function closeCatalog() {
  clearTimeout(readinessTimer);
  catalogController?.abort();
  catalogStream?.close();
  catalogStream = undefined;
  queuedTitles.clear();
}

export async function startCatalog() {
  closeCatalog();
  const { signal } = catalogController = new AbortController();
  loadingDeadline = Date.now() + 30_000;
  catalog.update({ ...catalog.value, error: undefined, loading: true, sourcesReady: false });
  try {
    await refreshCatalog(signal);
    if (signal.aborted) return;
    let reconnect = false;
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
        const updatedSessions = new Map<string, SessionMeta>();
        let approvalCount = 0;
        let completionCount = 0;
        let settings: Partial<ClientSettings> & Partial<Pick<Catalog, "controlAllowed" | "controlError">> = {};
        for (const frame of frames) {
          if (frame.type === "session") {
            const incoming = frame.data as SessionMeta;
            const reminderKind = catalog.value.sourcesReady && soundReminders.observeKind(incoming);
            if (reminderKind === "approval") approvalCount++;
            else if (reminderKind === "completion") completionCount++;
            sessionFrameVersions.set(incoming.sessionId, (sessionFrameVersions.get(incoming.sessionId) ?? 0) + 1);
            const meta = {
              ...incoming,
              title: incoming.title || fallbackTitles.get(incoming.sessionId),
            };
            const previous = sessions.get(meta.sessionId);
            inheritErrorAcknowledgment(meta, previous);
            inheritCompletionAcknowledgment(meta);
            if (previous?.status !== meta.status) {
              window.clearTimeout(highlighted[meta.sessionId]?.timer);
              delete highlighted[meta.sessionId];
              if (catalog.value.sourcesReady && previous?.staleReason !== "cached" &&
                  (meta.status === "waiting_approval" || meta.status === "error" && effectiveStatus(meta) === "error")) {
                // A hidden row has no animationend event, so expire its highlight too.
                const timer = window.setTimeout(() => clearSessionHighlight(meta.sessionId, timer), 1800);
                highlighted[meta.sessionId] = { status: meta.status, timer };
              }
            }
            sessions.set(meta.sessionId, meta);
            updatedSessions.set(meta.sessionId, meta);
          }
          if (frame.type === "session_removed") {
            const sessionId = (frame.data as { sessionId?: string }).sessionId;
            if (sessionId) {
              sessionFrameVersions.set(sessionId, (sessionFrameVersions.get(sessionId) ?? 0) + 1);
              sessions.delete(sessionId);
              updatedSessions.delete(sessionId);
              window.clearTimeout(highlighted[sessionId]?.timer);
              delete highlighted[sessionId];
            }
          }
          if (frame.type === "machine") {
            const machine = frame.data as MachineMeta;
            machineFrameVersions.set(machine.name, (machineFrameVersions.get(machine.name) ?? 0) + 1);
            soundReminders.observeMachine(machine.name, machine.online);
            machines.set(machine.name, machine);
          }
          if (frame.type === "machine_removed") {
            const name = (frame.data as { name: string }).name;
            machineFrameVersions.set(name, (machineFrameVersions.get(name) ?? 0) + 1);
            machines.delete(name);
          }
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
        const nextJobs = sortJobs([...jobs.values()]);
        const completionReminders = soundReminders.updateJobs(nextJobs, catalog.value.sourcesReady);
        catalog.update({
          ...catalog.value,
          ...settings,
          sessions: [...sessions.values()],
          jobs: nextJobs,
          machines: [...machines.values()],
          highlighted,
        });
        queueTitles(updatedSessions.values(), signal);
        if (!signal.aborted) {
          if (approvalCount) playSoundReminder(approvalCount, "approval");
          if (completionCount) playSoundReminder(completionCount);
          if (completionReminders) playSoundReminder(completionReminders);
        }
      },
      (connection) => catalog.update({ ...catalog.value, connection }),
      (signal) => {
        soundReminders.subscribed(reconnect);
        reconnect = true;
        return refreshCatalog(signal).catch(error => {
          if (!signal.aborted) catalog.update({ ...catalog.value, loading: false, error: String(error) });
          throw error;
        });
      },
    );
  } catch (error) {
    if (!signal.aborted) catalog.update({ ...catalog.value, loading: false, error: String(error) });
  }
}
export function stopCatalog() {
  closeCatalog();
  for (const { timer } of Object.values(catalog.value.highlighted)) window.clearTimeout(timer);
  if (Object.keys(catalog.value.highlighted).length) catalog.update({ ...catalog.value, highlighted: {} });
}
export function retryCatalog() {
  if (catalog.value.error) void startCatalog();
  else catalogStream?.retry();
}
export function useCatalog() {
  const raw = useSyncExternalStore(catalog.subscribe, catalog.snapshot);
  const dismissed = useDismissedErrors();
  // Keep `sessions` referentially stable when only jobs, connection or highlights change,
  // so the sidebar does not regroup the whole catalog on every unrelated update.
  const sessions = useMemo(() => raw.sessions.map(session => {
    const status = effectiveStatus(session, dismissed, raw.sourcesReady);
    return status === session.status ? session : { ...session, status };
  }), [raw.sessions, raw.sourcesReady, dismissed]);
  return useMemo(() => ({ ...raw, sessions }), [raw, sessions]);
}

interface SessionData {
  timeline: Timeline;
  loading: boolean;
  settled: boolean;
  olderLoading: boolean;
  hasOlder: boolean;
  olderError?: string;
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
  private confirmedSeq = 0;
  private generation = 0;
  private filling?: Promise<void>;
  private refillRequested = false;
  private olderCursor = 0;
  private olderRequest?: object;
  private olderFlight?: Promise<void>;
  private historyController = new AbortController();

  constructor(id: string) {
    super({
      timeline: emptyTimeline(),
      loading: true,
      settled: false,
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
    this.historyController.abort();
    this.historyController = new AbortController();
    this.olderRequest = undefined;
    this.olderFlight = undefined;
    this.filling = undefined;
    this.update({ ...this.value, olderLoading: false, settled: false });
    try {
      if (!this.value.timeline.events.size) {
        await this.tail();
        const target = this.scroll.firstSeq;
        while (
          !this.scroll.follow &&
          target &&
          this.value.hasOlder &&
          this.value.timeline.firstSeq > target &&
          generation === this.generation && !this.value.olderError
        ) {
          const before = this.value.olderRevision;
          await this.older();
          // A page that added nothing (superseded or discarded) must not be retried in a tight loop.
          if (this.value.olderRevision === before) break;
        }
      }
      if (generation !== this.generation) return;
      this.stream = new LiveStream(
        `/api/stream?session=${encodeURIComponent(this.id)}&since=${this.confirmedSeq}`,
        (frames) => {
          const events = frames
            .map((frame) => frame.data as HubEvent)
            .filter((event) => event.sessionId === this.id);
          // A later frame can be rendered even when an earlier one was lost.
          // Only advance across gaps after a REST page has confirmed them.
          let gap = false;
          for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
            if (event.seq === this.confirmedSeq + 1) this.confirmedSeq = event.seq;
            else if (event.seq > this.confirmedSeq + 1) gap = true;
          }
          this.merge(events);
          if (gap) void this.fillGap(true).catch(error => {
            if (generation === this.generation) this.update({ ...this.value, error: String(error) });
          });
        },
        (connection) => { if (generation === this.generation) this.update({ ...this.value, connection }); },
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
    if (timeline.trimmed) this.olderCursor = timeline.firstSeq;
  }

  async tail() {
    const generation = this.generation;
    const page = await api<Page<HubEvent>>(this.path("tail=1"), this.historySignal());
    if (generation !== this.generation) return;
    this.observeErrors(page.items);
    this.confirmedSeq = page.nextCursor;
    this.highestSeq = Math.max(this.highestSeq, page.nextCursor);
    this.olderCursor = Math.min(...page.items.map(event => event.seq), page.nextCursor);
    this.update({
      ...this.value,
      timeline: applyEvents(emptyTimeline(), page.items),
      hasOlder: page.hasMore,
      loading: false,
      detached: false,
      error: undefined,
      olderError: undefined,
      revision: this.value.revision + 1,
    });
  }

  private observeErrors(events: HubEvent[]) {
    const errors = events.filter(event => event.type === "status_changed" && (event.status === "error" || event.marker === "error"));
    if (!errors.length) return;
    for (const event of errors) observeError(this.id, event.ts);
    catalog.update({ ...catalog.value });
  }

  // A caller that arrives while a page is in flight must wait for that page: returning at once lets
  // `while (...) await older()` loops spin on microtasks and starve the event loop that delivers the response.
  older(): Promise<void> {
    if (this.olderFlight) return this.olderFlight;
    if (!this.value.hasOlder) return Promise.resolve();
    const flight = this.fetchOlder().finally(() => { if (this.olderFlight === flight) this.olderFlight = undefined; });
    this.olderFlight = flight;
    return flight;
  }

  private async fetchOlder() {
    const request = this.olderRequest = {};
    const generation = this.generation;
    const before = this.olderCursor;
    this.update({ ...this.value, olderLoading: true, olderError: undefined });
    try {
      const page = await api<Page<HubEvent>>(
        this.path(`before=${before}`), this.historySignal(),
      );
      if (generation !== this.generation) return;
      const items = page.items.filter(event => event.seq < before);
      // Peers running older versions may return the last item as nextCursor.
      // An empty filtered page can still advance an opaque numeric scan cursor.
      const next = Math.min(page.nextCursor, ...items.map(event => event.seq));
      if (page.hasMore && (!Number.isSafeInteger(next) || next < 0 || next >= before))
        throw new Error(labels.cursorStalled);
      this.olderCursor = next;
      const timeline = applyEvents(this.value.timeline, items, "older");
      this.observeErrors(items);
      this.update({
        ...this.value,
        timeline,
        hasOlder: page.hasMore,
        olderLoading: false,
        olderError: undefined,
        olderRevision: this.value.olderRevision + 1,
        detached: this.value.detached || timeline.trimmed,
      });
    } catch (error) {
      if (generation === this.generation) this.update({ ...this.value, olderLoading: false, olderError: String(error) });
    } finally {
      if (this.olderRequest === request) this.olderRequest = undefined;
    }
  }

  fillGap(refreshAfterCurrent = false): Promise<void> {
    if (!this.filling) {
      const filling = (async () => {
        do {
          this.refillRequested = false;
          await this.fetchGap();
        } while (this.refillRequested);
      })().finally(() => {
        if (this.filling === filling) this.filling = undefined;
      });
      this.filling = filling;
    } else if (refreshAfterCurrent) {
      this.refillRequested = true;
    }
    return this.filling;
  }

  private async fetchGap() {
    const generation = this.generation;
    let cursor = this.confirmedSeq;
    let page: Page<HubEvent>;
    do {
      page = await api<Page<HubEvent>>(this.path(`since=${cursor}`), this.historySignal());
      if (generation !== this.generation) return;
      this.merge(page.items);
      if (page.hasMore && page.nextCursor <= cursor)
        throw new Error(labels.cursorStalled);
      cursor = page.nextCursor;
      this.confirmedSeq = Math.max(this.confirmedSeq, cursor);
      this.highestSeq = Math.max(this.highestSeq, cursor);
    } while (page.hasMore);
    this.update({ ...this.value, error: undefined, settled: true });
  }

  async retry() {
    const generation = this.generation;
    try {
      if (this.value.loading || !this.stream) await this.open();
      else {
        await this.fillGap();
        this.stream.retry();
      }
    } catch (error) {
      if (generation === this.generation) this.update({ ...this.value, error: String(error) });
    }
  }
  close() {
    this.generation++;
    this.historyController.abort();
    this.stream?.close();
    this.stream = undefined;
    if (this.value.settled) this.update({ ...this.value, settled: false });
  }

  private historySignal() {
    return AbortSignal.any([this.historyController.signal, AbortSignal.timeout(30_000)]);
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

const noSession = new Observable({ timeline: emptyTimeline() });
export function useSessionFailures(session?: SessionMeta): Failure[] {
  const cache = useMemo(() => session ? sessionCache(session.sessionId) : noSession, [session?.sessionId]);
  const data = useSyncExternalStore(cache.subscribe, cache.snapshot);
  const state = useSyncExternalStore(catalog.subscribe, catalog.snapshot);
  return useMemo(() => [
    ...compactionBlocks(data.timeline.blocks, state.jobs, session).flatMap(block => { const failure = blockFailure(block); return failure ? [failure] : []; }),
    ...session?.lastError ? [session.lastError] : [],
  ], [data.timeline.blocks, state.jobs, session]);
}
