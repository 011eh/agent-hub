import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { configDefaults, type HubConfig } from "../config.ts";
import { ControlError, isApprovalPolicy, isSandboxMode, type ApprovalAnswers, type ApprovalDecision, type InputItem, type Job, type JobKind, type JobState, type SessionStatus, type SourceControl, type TurnPolicy, type TurnResult } from "../model/index.ts";
import { HubStore } from "./store.ts";
import { AgyDriver } from "./agy.ts";
import { controlSettingKeys, controlSettings, validateItems } from "./inputs.ts";

export const continuationPrompt = "The previous run was interrupted by a transient error. Continue the same task from where you stopped; do not redo finished steps.";
export const jobStates: JobState[] = ["queued", "running", "completed", "failed", "cancelled"];
const kinds: string[] = ["codex", "claude", "agy"];
const optionalText = ["parentSessionId", "tag"] as const;
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function sessionBusy(status: SessionStatus | undefined): boolean {
  return status === "running" || status === "waiting_approval";
}

function validatePrompt(prompt: unknown, items?: InputItem[]): asserts prompt is string {
  if (typeof prompt !== "string" || !prompt.trim() && !items?.length) throw new ControlError("invalid", "prompt or items are required");
}

interface ActiveJob {
  controller: AbortController;
  ready: PromiseWithResolvers<void>;
  sessionIds: Set<string>;
  driver?: Pick<SourceControl, "interrupt">;
  nativeId?: string;
  turnRunning?: boolean;
  interruption?: Promise<void>;
  interrupted?: boolean;
  task?: Promise<void>;
}

export interface JobRunnerOptions {
  retryDelays?: number[];
  agy?: Pick<SourceControl, "start" | "interrupt">;
}

export class JobRunner {
  private store: HubStore;
  private machine: string;
  private fake: boolean;
  private settings: Required<NonNullable<HubConfig["dispatch"]>>;
  private retryDelays: number[];
  private agy: Pick<SourceControl, "start" | "interrupt">;
  private queue: string[] = [];
  private active = new Map<string, ActiveJob>();
  private closing = new Map<string, Promise<void>>();
  private started = false;
  private stopped = false;
  private unsubscribeSessions?: () => void;

  constructor(store: HubStore, config: Pick<HubConfig, "machine" | "dispatch"> & { fake?: boolean }, options: JobRunnerOptions = {}) {
    this.store = store;
    this.machine = config.machine;
    this.fake = config.fake ?? false;
    this.settings = { ...configDefaults.dispatch, codex: {} };
    this.configure(config.dispatch);
    this.retryDelays = options.retryDelays ?? [30_000, 120_000, 300_000];
    if (!this.retryDelays.length || this.retryDelays.some(value => !Number.isFinite(value) || value < 0)) throw new RangeError("retryDelays must contain nonnegative delays");
    this.agy = options.agy ?? new AgyDriver();
    for (const job of store.listJobs(undefined, Number.MAX_SAFE_INTEGER).reverse()) {
      this.linkParent(job);
      if (job.state === "running") this.finish(job, "failed", 1, "hub restarted");
      if (job.state === "queued") this.queue.push(job.id);
    }
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribeSessions = this.store.subscribeSessions((meta, previousStatus) => {
      if (this.queue.length && meta.status !== previousStatus && !sessionBusy(meta.status)) {
        // Let the source finish publishing the turn before starting the next one.
        queueMicrotask(() => this.pump());
      }
    });
    this.pump();
  }

  configure(settings: HubConfig["dispatch"]): void {
    this.settings = {
      maxConcurrent: settings?.maxConcurrent ?? configDefaults.dispatch.maxConcurrent,
      retry: settings?.retry ?? configDefaults.dispatch.retry,
      claudeIdleMinutes: settings?.claudeIdleMinutes ?? configDefaults.dispatch.claudeIdleMinutes,
      codex: structuredClone(settings?.codex ?? {}),
    };
    this.pump();
  }

  get(id: string): Job {
    const job = this.store.getJob(id);
    if (!job) throw new ControlError("not_found", "Job not found");
    return job;
  }

  list(state?: string, limit = 100): Job[] {
    if (state !== undefined && !jobStates.includes(state as JobState)) throw new ControlError("invalid", "Invalid job state");
    return this.store.listJobs(state as JobState | undefined, limit);
  }

  dispatch(input: unknown): Job {
    if (this.stopped) throw new ControlError("unavailable", "Job runner is stopped");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ControlError("invalid", "Job must be a JSON object");
    const body = input as Record<string, unknown>;
    const items = validateItems(body.items);
    validatePrompt(body.prompt, items);
    if (body.confirmTerminal !== undefined && typeof body.confirmTerminal !== "boolean") throw new ControlError("invalid", "confirmTerminal must be boolean");
    for (const field of optionalText) if (body[field] !== undefined && !nonempty(body[field])) throw new ControlError("invalid", `${field} must be a nonempty string`);
    for (const field of ["model", "effort"]) if (body[field] !== undefined && body[field] !== null && !nonempty(body[field])) throw new ControlError("invalid", `${field} must be a nonempty string or null`);
    let kind: string;
    let sessionId: string | undefined;
    if (body.sessionId !== undefined) {
      if (!nonempty(body.sessionId)) throw new ControlError("invalid", "sessionId must be a nonempty string");
      if (this.closing.has(body.sessionId)) throw new ControlError("busy", "Session is closing");
      if (["kind", "cwd"].some(key => body[key] !== undefined)) throw new ControlError("invalid", "Follow-up jobs take their kind and cwd from the session");
      const meta = this.session(body.sessionId);
      if (meta.terminal?.state === "open" && meta.terminal.busy) throw new ControlError("busy", "Terminal turn is already running");
      if (meta.terminal?.state === "open" && !body.confirmTerminal) throw new ControlError("terminal_open", "Terminal still holds this session");
      kind = meta.kind;
      sessionId = meta.sessionId;
    } else {
      if (!nonempty(body.cwd)) throw new ControlError("invalid", "cwd is required");
      if (typeof body.kind !== "string") throw new ControlError("invalid", "kind is required");
      kind = body.kind;
      if (!kinds.includes(kind)) throw new ControlError("invalid", "Invalid job kind");
    }
    if (!kinds.includes(kind)) throw new ControlError("not_controllable", "Session kind does not support jobs");
    if (body.approvalPolicy !== undefined && (kind !== "codex" || body.approvalPolicy !== null && !isApprovalPolicy(body.approvalPolicy))) throw new ControlError("invalid", "approvalPolicy requires codex and a valid approval policy");
    if (body.sandbox !== undefined && (kind !== "codex" || body.sandbox !== null && !isSandboxMode(body.sandbox))) throw new ControlError("invalid", "sandbox requires codex and a valid sandbox mode");
    if (body.permissionMode !== undefined && (kind !== "claude" || body.permissionMode !== null && !["default", "acceptEdits", "plan", "bypassPermissions"].includes(body.permissionMode as string))) throw new ControlError("invalid", "Invalid Claude permissionMode");
    if (kind === "agy" && (body.model !== undefined || body.effort !== undefined || items?.length)) throw new ControlError("invalid", "agy does not support model, effort or items");
    if (!sessionId && kind !== "agy") this.control(kind);
    const job: Job = {
      id: randomUUID(), kind: kind as JobKind, state: "queued", prompt: body.prompt,
      cwd: sessionId ? undefined : body.cwd as string, sessionId, attempts: 0, createdAt: new Date().toISOString(),
    };
    for (const field of optionalText) if (body[field] !== undefined) job[field] = body[field] as string;
    if (sessionId) Object.assign(job, this.sessionPolicy(sessionId));
    for (const key of controlSettingKeys) if (body[key] !== undefined) Object.assign(job, { [key]: structuredClone(body[key]) });
    if (items) job.items = items;
    if (body.confirmTerminal !== undefined) job.confirmTerminal = body.confirmTerminal as boolean;
    if (kind === "codex") {
      if (!sessionId || job.approvalPolicy === null) {
        const policy = body.approvalPolicy ?? this.settings.codex.approvalPolicy;
        if (isApprovalPolicy(policy)) job.approvalPolicy = structuredClone(policy);
      }
      if (!sessionId || job.sandbox === null) {
        const sandbox = body.sandbox ?? this.settings.codex.sandbox;
        if (isSandboxMode(sandbox)) job.sandbox = sandbox;
      }
    }
    this.store.saveJob(job);
    this.linkParent(job);
    this.queue.push(job.id);
    this.pump();
    return this.get(job.id);
  }

  /** The settings of the latest job for this session that recorded any, so follow-ups keep them across hub restarts. */
  private sessionPolicy(sessionId: string): TurnPolicy {
    const settings = {};
    for (const job of this.store.listJobs(undefined, Number.MAX_SAFE_INTEGER).reverse()) {
      if (job.sessionId === sessionId) Object.assign(settings, controlSettings(job));
    }
    return settings;
  }

  async dispatchChecked(input: unknown): Promise<Job> {
    if (input && typeof input === "object" && "sessionId" in input && typeof input.sessionId === "string") await this.checkTerminal(input.sessionId, "confirmTerminal" in input && input.confirmTerminal === true);
    return this.dispatch(input);
  }

  private async checkTerminal(id: string, confirmed = false): Promise<void> {
    const meta = await this.readySession(id);
    const source = this.store.source(meta.kind);
    if (source?.refreshTerminal) {
      const terminal = await source.refreshTerminal(meta.nativeId);
      this.store.upsertSession({ ...this.store.sessions.get(id)!, terminal });
    }
    const terminal = this.store.sessions.get(id)?.terminal;
    if (terminal?.state === "open" && terminal.busy) throw new ControlError("busy", "Terminal turn is already running");
    if (terminal?.state === "open" && !confirmed) throw new ControlError("terminal_open", "Terminal still holds this session");
  }

  private control(kind: string): SourceControl {
    const source = this.store.source(kind) ?? (this.fake && kind === "codex" ? this.store.source("fake") : undefined);
    const control = source?.control;
    if (!control) throw new ControlError("unavailable", `Source ${kind} control is unavailable`);
    return control;
  }

  private session(id: string) {
    const meta = this.store.sessions.get(id);
    if (!meta) throw new ControlError("not_found", "Session not found");
    if (!this.control(meta.kind).controllable(meta.nativeId)) throw new ControlError("not_controllable", "Session is not controllable");
    return meta;
  }

  /** Like session(), but first lets a reconnecting backend (e.g. the Codex app-server after a hub restart) come back. */
  private async readySession(id: string) {
    const meta = this.store.sessions.get(id);
    const control = meta ? this.control(meta.kind) : undefined;
    if (meta && control && !control.controllable(meta.nativeId)) await control.ready?.();
    return this.session(id);
  }

  async interrupt(id: string): Promise<void> {
    const meta = await this.readySession(id);
    await this.control(meta.kind).interrupt(meta.nativeId);
  }

  close(id: string): Promise<void> {
    const pending = this.closing.get(id);
    if (pending) return pending;
    const closing = this.closeSession(id).finally(() => { this.closing.delete(id); this.pump(); });
    this.closing.set(id, closing);
    return closing;
  }

  private async closeSession(id: string): Promise<void> {
    const meta = await this.readySession(id);
    const driver = this.control(meta.kind);
    if (!driver.close) throw new ControlError("not_controllable", "Source does not support closing sessions");
    const terminal = await this.store.source(meta.kind)?.refreshTerminal?.(meta.nativeId) ?? meta.terminal;
    if (terminal?.state === "open") throw new ControlError("terminal_open", "Terminal still holds this session");
    for (const job of this.list("queued", Number.MAX_SAFE_INTEGER)) if (job.sessionId === id) this.cancelQueued(job);
    for (const [jobId, active] of this.active) if (active.sessionIds.has(id) || this.get(jobId).sessionId === id) await this.cancel(jobId);
    await driver.close(meta.nativeId);
  }

  async respond(id: string, requestId: unknown, decision: unknown, answers?: unknown): Promise<void> {
    if (!nonempty(requestId) || typeof decision !== "string" || !["accept", "accept_session", "decline", "cancel"].includes(decision)) throw new ControlError("invalid", "Invalid approval response");
    if (answers !== undefined && (!answers || typeof answers !== "object" || Array.isArray(answers) || Object.values(answers).some(value => typeof value !== "string"))) throw new ControlError("invalid", "answers must map question text to a string");
    const meta = await this.readySession(id);
    await this.control(meta.kind).respond(meta.nativeId, requestId, decision as ApprovalDecision, answers as ApprovalAnswers | undefined);
  }

  private queuedJob(id: string): Job {
    const job = this.get(id);
    if (job.state !== "queued") throw new ControlError("not_queued", "Job is no longer queued");
    return job;
  }

  edit(id: string, input: unknown): Job {
    const job = this.queuedJob(id);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ControlError("invalid", "Job update must be a JSON object");
    const body = input as Record<string, unknown>;
    const prompt = body.prompt === undefined ? job.prompt : body.prompt;
    const items = body.items === undefined ? job.items : validateItems(body.items);
    validatePrompt(prompt, items);
    if (job.kind === "agy" && items?.length) throw new ControlError("invalid", "agy does not support items");
    job.prompt = prompt;
    job.items = items;
    this.store.saveJob(job);
    return job;
  }

  unqueue(id: string): Job {
    return this.cancelQueued(this.queuedJob(id));
  }

  private cancelQueued(job: Job): Job {
    this.queue = this.queue.filter(queued => queued !== job.id);
    this.finish(job, "cancelled", 130);
    return job;
  }

  async cancel(id: string): Promise<Job> {
    const job = this.get(id);
    if (job.state === "queued") {
      this.cancelQueued(job);
    } else if (job.state === "running") {
      const active = this.active.get(id)!;
      await active.ready.promise;
      if (this.get(id).state !== "running") return this.get(id);
      if (active.turnRunning && active.nativeId) {
        const interruption = active.interruption ??= active.driver!.interrupt(active.nativeId);
        try { await interruption; active.interrupted = true; }
        finally { if (active.interruption === interruption) active.interruption = undefined; }
      }
      active.controller.abort();
      await active.task;
    }
    return this.get(id);
  }

  private pump(): void {
    if (!this.started || this.stopped || !this.queue.length) return;
    const blockedSessions = new Set<string>();
    for (const active of this.active.values()) {
      for (const sessionId of active.sessionIds) blockedSessions.add(sessionId);
    }
    for (let index = 0; index < this.queue.length && (!this.settings.maxConcurrent || this.active.size < this.settings.maxConcurrent);) {
      const id = this.queue[index]!;
      const job = this.get(id);
      const sessionId = job.sessionId;
      if (job.state === "queued" && sessionId && (this.closing.has(sessionId) || blockedSessions.has(sessionId) || sessionBusy(this.store.sessions.get(sessionId)?.status))) {
        blockedSessions.add(sessionId);
        index++;
        continue;
      }
      this.queue.splice(index, 1);
      if (job.state !== "queued") continue;
      const active: ActiveJob = { controller: new AbortController(), ready: Promise.withResolvers<void>(), sessionIds: new Set() };
      if (sessionId) {
        blockedSessions.add(sessionId);
        active.sessionIds.add(sessionId);
      }
      this.active.set(id, active);
      active.task = this.run(job, active).finally(() => {
        this.active.delete(id);
        this.pump();
      });
    }
  }

  /** Passes recorded settings to send only when there are any, keeping the two-argument call for other drivers. */
  private turnPolicy(job: Job): [] | [TurnPolicy] {
    const settings: TurnPolicy = controlSettings(job);
    if (job.items?.length) settings.items = job.items;
    if (job.confirmTerminal !== undefined) settings.confirmTerminal = job.confirmTerminal;
    return Object.keys(settings).length ? [settings] : [];
  }

  private linkParent(job: Job): void {
    if (job.sessionId && job.parentSessionId) this.store.setSessionParent(job.sessionId, job.parentSessionId);
  }

  private finish(job: Job, state: JobState, exitCode: number, error?: string): void {
    Object.assign(job, { state, exitCode, endedAt: new Date().toISOString(), error });
    this.store.saveJob(job);
  }

  private async run(job: Job, active: ActiveJob): Promise<void> {
    const signal = active.controller.signal;
    job.state = "running";
    job.startedAt = new Date().toISOString();
    this.store.saveJob(job);
    try {
      let retries = 0;
      while (!signal.aborted) {
        active.ready = Promise.withResolvers<void>();
        job.attempts++;
        this.store.saveJob(job);
        const driver = job.kind === "agy" ? this.agy : this.control(job.kind);
        active.driver = driver;
        const nativeId = active.nativeId ?? (job.sessionId ? this.session(job.sessionId).nativeId : undefined);
        if (job.sessionId && this.store.source(job.kind)?.refreshTerminal) await this.checkTerminal(job.sessionId, job.confirmTerminal);
        const handle = nativeId && job.kind !== "agy"
          ? await this.control(job.kind).send(nativeId, retries ? continuationPrompt : job.prompt, ...this.turnPolicy(job))
          : await driver.start({ cwd: job.cwd!, prompt: job.prompt, model: job.model, effort: job.effort,
            ...(job.items ? { items: job.items } : {}), ...(job.permissionMode ? { permissionMode: job.permissionMode } : {}),
            ...(job.approvalPolicy !== undefined ? { approvalPolicy: job.approvalPolicy } : {}),
            ...(job.sandbox !== undefined ? { sandbox: job.sandbox } : {}) });
        active.nativeId = handle.nativeId;
        active.turnRunning = true;
        active.interrupted = false;
        active.ready.resolve();
        if (job.kind !== "agy") {
          if (job.sessionId && handle.nativeId !== nativeId) job.parentSessionId = job.sessionId;
          job.sessionId = `${this.machine}:${job.kind}:${handle.nativeId}`;
          active.sessionIds.add(job.sessionId);
          this.linkParent(job);
          this.store.saveJob(job);
        }
        // Cancellation must also release a driver whose done promise waits for process exit.
        const result = await new Promise<TurnResult>((resolve, reject) => {
          const aborted = () => resolve({ outcome: "interrupted" });
          if (signal.aborted) aborted();
          else signal.addEventListener("abort", aborted, { once: true });
          handle.done.then(value => { signal.removeEventListener("abort", aborted); resolve(value); }, error => {
            signal.removeEventListener("abort", aborted);
            reject(error);
          });
        });
        await active.interruption?.catch(() => {});
        if (signal.aborted) break;
        active.turnRunning = false;
        job.finalText = result.finalText;
        if (result.outcome === "completed") { this.finish(job, "completed", 0); return; }
        // Interrupted from outside the job (session interrupt route, UI or the agent's own client).
        if (result.outcome === "interrupted") { this.finish(job, "cancelled", 130, result.error); return; }
        if (result.quota) { this.finish(job, "failed", 75, result.error ?? "Quota exceeded"); return; }
        if (!result.transient) { this.finish(job, "failed", 1, result.error ?? "Turn interrupted or failed"); return; }
        if (retries >= this.settings.retry) { this.finish(job, "failed", 75, result.error ?? "Retries exhausted"); return; }
        job.error = result.error;
        this.store.saveJob(job);
        await delay(this.retryDelays[Math.min(retries, this.retryDelays.length - 1)], undefined, { signal });
        retries++;
      }
    } catch (error) {
      active.ready.resolve();
      if (!signal.aborted) { this.finish(job, "failed", 1, error instanceof Error ? error.message : String(error)); return; }
    }
    let error: string | undefined;
    try { if (active.nativeId && active.turnRunning && !active.interrupted) await active.driver?.interrupt(active.nativeId); }
    catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
    this.finish(job, "cancelled", 130, error);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribeSessions?.();
    for (const active of this.active.values()) active.controller.abort();
    await Promise.allSettled([...this.active.values()].map(active => active.task));
  }
}
