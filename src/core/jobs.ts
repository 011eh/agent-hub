import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { configDefaults, type HubConfig } from "../config.ts";
import { ControlError, isApprovalPolicy, isSandboxMode, type ApprovalAnswers, type ApprovalDecision, type InputAdmission, type InputItem, type Job, type JobKind, type JobState, type SessionAction, type SessionMeta, type SourceControl, type TurnHandle, type TurnPolicy, type TurnResult } from "../model/index.ts";
import { HubStore } from "./store.ts";
import { AgyDriver } from "./agy.ts";
import { controlSettingKeys, controlSettings, isPromptHookCommand, validateItems } from "./inputs.ts";

export const continuationPrompt = "The previous run was interrupted by a transient error. Continue the same task from where you stopped; do not redo finished steps.";
export const jobStates: JobState[] = ["queued", "running", "completed", "failed", "cancelled"];
const kinds: string[] = ["codex", "claude", "agy"];
const optionalText = ["parentSessionId", "tag", "clientRequestId"] as const;
export const codexActions: SessionAction[] = ["compact", "review", "fork", "rename", "undo", "goal"];
/** The Codex TUI answers `/init` by sending a prompt; app-server has no method for it. */
export const codexInitPrompt = "Generate a file named AGENTS.md that serves as a contributor guide for this repository. Inspect the repository first, then describe its structure, the build, test and development commands, coding style, testing and commit conventions. Keep it concise and specific to this repository. If AGENTS.md already exists, do not overwrite it; say so instead.";
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

type JobAction = { action: SessionAction; actionArgs?: unknown };

function slashAction(kind: string, prompt: string, items?: InputItem[]): JobAction | undefined {
  if (kind !== "codex" || items?.length) return undefined;
  const match = /^\/(\S+)(?:[ \t]+([\s\S]*))?$/.exec(prompt.trim());
  if (!match) return undefined;
  const action = match[1]!.toLowerCase() as SessionAction;
  if (!codexActions.includes(action)) return undefined;
  const args = match[2]?.trim();
  if (action === "rename" && !args) throw new ControlError("invalid", "rename requires a name");
  if (args && action !== "rename" && action !== "review" && action !== "goal") throw new ControlError("invalid", `/${action} takes no arguments`);
  return { action, actionArgs: args };
}

export function sessionBusy(meta: SessionMeta | undefined): boolean {
  return meta?.status === "running" || meta?.status === "compacting" ||
    meta?.status === "waiting_approval" && (meta.pendingAsyncQuestion?.turnActive !== false || !!meta.pendingApprovals?.length);
}

function waitForTurn(done: Promise<TurnResult>, signal: AbortSignal): Promise<TurnResult> {
  const interrupted = Promise.withResolvers<TurnResult>();
  const abort = () => interrupted.resolve({ outcome: "interrupted" });
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return Promise.race([interrupted.promise, done]).finally(() => signal.removeEventListener("abort", abort));
}

function sessionCommand(job: Job): boolean {
  return !!job.action || isPromptHookCommand(job.kind, job.prompt) || /^(?:\/\S+|!)/.test(job.prompt.trim()) || job.kind === "claude" &&
    !!job.items?.some(item => item.type === "command" || item.type === "skill");
}

function needsNewTurn(job: Job, settings: TurnPolicy, effective?: TurnPolicy): boolean {
  return sessionCommand(job) || changesSettings(job, settings, effective);
}

function changesSettings(job: Job, settings: TurnPolicy, effective?: TurnPolicy): boolean {
  return controlSettingKeys.some(key => job[key] !== undefined && !isDeepStrictEqual(job[key],
    job[key] === null ? settings[key] : settings[key] ?? effective?.[key]));
}

function validatePrompt(prompt: unknown, items?: InputItem[]): asserts prompt is string {
  if (typeof prompt !== "string" || !prompt.trim() && !items?.length) throw new ControlError("invalid", "prompt or items are required");
}

interface ActiveJob {
  controller: AbortController;
  ready: PromiseWithResolvers<void>;
  admissionError?: ControlError;
  sessionIds: Set<string>;
  driver?: Pick<SourceControl, "interrupt">;
  nativeId?: string;
  nativeTurnId?: string;
  turnRunning?: boolean;
  interruption?: Promise<void>;
  interrupted?: boolean;
  mergedJobs?: Job[];
  mergedPrompt?: string;
  mergedItems?: InputItem[];
  mergedSettings?: TurnPolicy;
  effectiveSettings?: TurnPolicy;
  forwarding?: Promise<boolean>;
  recalling?: Promise<unknown>;
  completeExternal?: (meta: SessionMeta) => void;
  externalLeaderId?: string;
  inputRejected?: boolean;
  retryNow?: () => void;
  suspendRetry?: boolean;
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
  private recoveredRetries = new Map<string, Job>();
  private immediateJobs = new Set<Job>();
  private closing = new Map<string, Promise<void>>();
  private interruptions = new Map<string, Promise<void>>();
  /** 被父会话自己的插话指令取代的任务；取消时不再回报给它。 */
  private superseded = new Set<string>();
  private rejectedExternalInputs = new Map<string, string | undefined>();
  private externalSettings = new Map<string, TurnPolicy>();
  private externalEffectiveSettings = new Map<string, TurnPolicy>();
  private pendingSettings = new Map<string, Promise<void>>();
  private nativeInputs = new Map<string, Job>();
  private nativeAdmissions = new Map<string, Promise<boolean>>();
  private withdrawingNativeInputs = new Set<string>();
  private pendingNativeCompletions = new Map<string, TurnResult>();
  private recoveredInputs: Job[] = [];
  private started = false;
  private stopped = false;
  private unsubscribeSessions?: () => void;
  private unsubscribeLateParents?: () => void;
  private reportRecalls = new Map<string, Promise<void>>();

  constructor(store: HubStore, config: Pick<HubConfig, "machine" | "dispatch"> & { fake?: boolean }, options: JobRunnerOptions = {}) {
    this.store = store;
    this.machine = config.machine;
    this.fake = config.fake ?? false;
    this.settings = { ...configDefaults.dispatch, codex: {} };
    this.configure(config.dispatch);
    this.retryDelays = options.retryDelays ?? [30_000, 120_000, 300_000];
    if (!this.retryDelays.length || this.retryDelays.some(value => !Number.isFinite(value) || value < 0)) throw new RangeError("retryDelays must contain nonnegative delays");
    this.agy = options.agy ?? new AgyDriver();
    const jobs = store.listJobs(undefined, Number.MAX_SAFE_INTEGER).reverse();
    // A persisted backoff is safe to resume. The outcome of an in-flight turn at shutdown is unknown.
    for (const job of jobs) {
      if (job.state === "running" && job.retry && !job.mergedInto) this.recoveredRetries.set(job.id, job);
    }
    for (const job of jobs) {
      this.linkParent(job);
      if (job.state === "running" && (job.nativeAdmission || job.forwardedInput?.nativeQueue && job.forwardedInput.clientId)) {
        this.recoveredInputs.push(job);
      } else if (job.state === "running" && !this.recoveredRetries.has(job.mergedInto ?? job.id)) this.finish(job, "failed", 1, "hub restarted");
      if (job.state === "queued") this.queue.push(job.id);
    }
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribeSessions = this.store.subscribeSessions(meta => {
      if (!sessionBusy(meta) || this.rejectedExternalInputs.get(meta.sessionId) !== meta.lastTurnStartedAt) {
        this.rejectedExternalInputs.delete(meta.sessionId);
      }
      if (!sessionBusy(meta)) {
        this.externalSettings.delete(meta.sessionId);
        this.externalEffectiveSettings.delete(meta.sessionId);
      }
      for (const active of this.active.values()) active.completeExternal?.(meta);
      const childJobs = this.store.listChildJobs(meta.sessionId);
      for (const job of childJobs) {
        if (job.parentReportState !== "read" || !job.parentReportJobId) continue;
        const report = this.store.getJob(job.parentReportJobId);
        if (!report || report.state === "completed" || report.state === "failed" || report.state === "cancelled") continue;
        if (!this.reportRecalls.has(report.id)) {
          const recall = this.unqueue(report.id).then(() => undefined, () => undefined).finally(() => this.reportRecalls.delete(report.id));
          this.reportRecalls.set(report.id, recall);
        }
      }
      if (meta.terminal?.state === "closed") {
        for (const job of childJobs) {
          if (job.parentReportState === "reminder" && job.parentReportWaitForTerminalClose && ["completed", "failed", "cancelled"].includes(job.state)) {
            this.reportFinishedJob(job);
          }
        }
      }
      if (this.queue.length) {
        // Let the source finish publishing the turn before starting the next one.
        queueMicrotask(() => this.pump());
      }
    });
    this.unsubscribeLateParents = this.store.subscribeLateParents(job => {
      if (!["completed", "failed", "cancelled"].includes(job.state) || job.parentReportState || !job.endedAt) return;
      // 重放的历史也会关联旧任务；只有最近完成的任务对父会话来说仍算新消息。
      if (Date.now() - Date.parse(job.endedAt) > this.settings.directReportMinutes * 60_000) return;
      this.store.markJobReport(job.id, "pending");
      // 先让来源发布完调用方的事件。
      queueMicrotask(() => { if (!this.stopped) this.reportFinishedJob(job); });
    });
    for (const job of this.recoveredRetries.values()) {
      const active: ActiveJob = { controller: new AbortController(), ready: Promise.withResolvers<void>(), sessionIds: new Set() };
      if (job.sessionId) active.sessionIds.add(job.sessionId);
      const merged = this.recoveredMembers(job.id);
      if (merged.length) this.combineJobs(job, active, merged);
      this.startJob(job, active);
    }
    this.recoveredRetries.clear();
    for (const job of this.recoveredInputs) this.trackNativeInput(job, true);
    this.recoveredInputs = [];
    for (const job of this.store.listJobs(undefined, Number.MAX_SAFE_INTEGER).reverse()) {
      if (["completed", "failed", "cancelled"].includes(job.state) && job.parentReportState === "pending") this.reportFinishedJob(job);
    }
    this.pump();
  }

  configure(settings: HubConfig["dispatch"]): void {
    this.settings = {
      maxConcurrent: settings?.maxConcurrent ?? configDefaults.dispatch.maxConcurrent,
      retry: settings?.retry ?? configDefaults.dispatch.retry,
      claudeIdleMinutes: settings?.claudeIdleMinutes ?? configDefaults.dispatch.claudeIdleMinutes,
      directReportMinutes: settings?.directReportMinutes ?? configDefaults.dispatch.directReportMinutes,
      codexResultCommand: settings?.codexResultCommand ?? configDefaults.dispatch.codexResultCommand,
      codex: structuredClone(settings?.codex ?? {}),
    };
    this.pump();
  }

  get directReportMinutes(): number { return this.settings.directReportMinutes; }

  get(id: string): Job {
    const job = this.store.getJob(id);
    if (!job) throw new ControlError("not_found", "Job not found");
    return job;
  }

  list(state?: string, limit = 100): Job[] {
    if (state !== undefined && !jobStates.includes(state as JobState)) throw new ControlError("invalid", "Invalid job state");
    return this.store.listJobs(state as JobState | undefined, limit);
  }

  dispatch(input: unknown, start = true, action?: JobAction, codexResults?: string[], reportForJobId?: string): Job {
    if (this.stopped) throw new ControlError("unavailable", "Job runner is stopped");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ControlError("invalid", "Job must be a JSON object");
    const body = input as Record<string, unknown>;
    const items = validateItems(body.items);
    validatePrompt(body.prompt, items);
    if (body.confirmTerminal !== undefined && typeof body.confirmTerminal !== "boolean") throw new ControlError("invalid", "confirmTerminal must be boolean");
    if (body.interrupt !== undefined && typeof body.interrupt !== "boolean") throw new ControlError("invalid", "interrupt must be boolean");
    if (body.interrupt === true && !nonempty(body.sessionId)) throw new ControlError("invalid", "interrupt requires a sessionId");
    for (const field of optionalText) if (body[field] !== undefined && !nonempty(body[field])) throw new ControlError("invalid", `${field} must be a nonempty string`);
    for (const field of ["model", "effort"]) if (body[field] !== undefined && body[field] !== null && !nonempty(body[field])) throw new ControlError("invalid", `${field} must be a nonempty string or null`);
    let kind: string;
    let sessionId: string | undefined;
    let retryId: string | undefined;
    let sessionMeta: SessionMeta | undefined;
    if (body.sessionId !== undefined) {
      if (!nonempty(body.sessionId)) throw new ControlError("invalid", "sessionId must be a nonempty string");
      if (this.closing.has(body.sessionId)) throw new ControlError("busy", "Session is closing");
      if (["kind", "cwd"].some(key => body[key] !== undefined)) throw new ControlError("invalid", "Follow-up jobs take their kind and cwd from the session");
      retryId = this.retryJobForSession(body.sessionId);
      sessionMeta = this.session(body.sessionId, !!retryId);
      if (sessionMeta.terminal?.state === "open" && sessionMeta.terminal.busy) throw new ControlError("busy", "Terminal turn is already running");
      if (sessionMeta.terminal?.state === "open" && !body.confirmTerminal) throw new ControlError("terminal_open", "Terminal still holds this session");
      kind = sessionMeta.kind;
      sessionId = sessionMeta.sessionId;
    } else {
      if (!nonempty(body.cwd)) throw new ControlError("invalid", "cwd is required");
      if (typeof body.kind !== "string") throw new ControlError("invalid", "kind is required");
      kind = body.kind;
      if (!kinds.includes(kind)) throw new ControlError("invalid", "Invalid job kind");
    }
    if (!kinds.includes(kind)) throw new ControlError("not_controllable", "Session kind does not support jobs");
    const parsedAction = sessionId ? action ?? slashAction(kind, body.prompt, items) : undefined;
    if (body.approvalPolicy !== undefined && (kind !== "codex" || body.approvalPolicy !== null && !isApprovalPolicy(body.approvalPolicy))) throw new ControlError("invalid", "approvalPolicy requires codex and a valid approval policy");
    if (body.sandbox !== undefined && (kind !== "codex" || body.sandbox !== null && !isSandboxMode(body.sandbox))) throw new ControlError("invalid", "sandbox requires codex and a valid sandbox mode");
    if (body.permissionMode !== undefined && (kind !== "claude" || body.permissionMode !== null && !["default", "acceptEdits", "plan", "bypassPermissions"].includes(body.permissionMode as string))) throw new ControlError("invalid", "Invalid Claude permissionMode");
    if (body.profile !== undefined && (kind !== "claude" || body.profile !== null && body.profile !== "deepseek")) throw new ControlError("invalid", "Invalid Claude profile");
    const deepseek = kind === "claude" && (body.profile === "deepseek" || sessionMeta?.controlSettings?.profile === "deepseek");
    if (deepseek && body.effort !== undefined && body.effort !== null && !["low", "medium", "high", "xhigh", "max"].includes(body.effort as string)) {
      throw new ControlError("invalid", "Invalid DeepSeek effort");
    }
    if (kind === "agy" && (body.model !== undefined || body.effort !== undefined || items?.length)) throw new ControlError("invalid", "agy does not support model, effort or items");
    if (!sessionId && kind !== "agy") this.control(kind);
    const job: Job = {
      id: randomUUID(), kind: kind as JobKind, state: "queued", prompt: kind === "codex" && !items?.length && /^\s*\/init\s*$/i.test(body.prompt) ? codexInitPrompt : body.prompt,
      cwd: sessionId ? undefined : body.cwd as string, sessionId, attempts: 0, createdAt: new Date().toISOString(),
      ...(reportForJobId ? { reportForJobId } : {}),
    };
    for (const field of optionalText) if (body[field] !== undefined) job[field] = body[field] as string;
    if (sessionId) Object.assign(job, this.sessionPolicy(sessionId));
    if (parsedAction) Object.assign(job, parsedAction);
    else for (const key of controlSettingKeys) if (body[key] !== undefined) Object.assign(job, { [key]: structuredClone(body[key]) });
    if (items) job.items = items;
    if (body.confirmTerminal !== undefined) job.confirmTerminal = body.confirmTerminal as boolean;
    if (kind === "codex") {
      if (!sessionId && body.approvalPolicy === undefined) {
        if (isApprovalPolicy(this.settings.codex.approvalPolicy)) job.approvalPolicy = structuredClone(this.settings.codex.approvalPolicy);
      }
      if (!sessionId && body.sandbox === undefined) {
        if (isSandboxMode(this.settings.codex.sandbox)) job.sandbox = this.settings.codex.sandbox;
      }
    }
    if (sessionId && !this.externalSettings.has(sessionId) && sessionBusy(this.store.sessions.get(sessionId)) &&
      ![...this.active.values()].some(active => active.sessionIds.has(sessionId))) {
      // saveJob overlays queued settings onto metadata, before the native agent applies them.
      const settings = this.queue.some(id => this.get(id).sessionId === sessionId) ? this.runningSettings(sessionId)
        : this.store.sessions.get(sessionId)?.controlSettings ?? this.runningSettings(sessionId);
      this.externalSettings.set(sessionId, structuredClone(settings));
    }
    if (sessionId) void this.prepareNativeSettings(sessionId);
    this.store.saveJob(job, codexResults);
    this.linkParent(job);
    this.queue.push(job.id);
    if (retryId) this.retry(retryId);
    if (start) this.pump();
    return this.get(job.id);
  }

  /** The settings of the latest job for this session that recorded any, so follow-ups keep them across hub restarts. */
  private sessionPolicy(sessionId: string): TurnPolicy {
    const settings = {};
    for (const job of this.store.listSessionJobs(sessionId).reverse()) Object.assign(settings, controlSettings(job));
    return settings;
  }

  async dispatchChecked(input: unknown, action?: JobAction): Promise<Job> {
    const body = input && typeof input === "object" ? input as Record<string, unknown> : undefined;
    const sessionId = typeof body?.sessionId === "string" ? body.sessionId : undefined;
    const wasWaiting = sessionId && this.retryJobForSession(sessionId);
    if (sessionId) await this.checkTerminal(sessionId, body?.confirmTerminal === true, !!wasWaiting);
    if (sessionId) await this.prepareNativeSettings(sessionId);
    const immediate = body?.interrupt === true && !wasWaiting && !(sessionId && this.retryJobForSession(sessionId));
    const job = this.dispatch(input, !immediate, action);
    if (!immediate) return job;
    const target = job.sessionId!;
    const replaced = job.parentSessionId ? this.list("running", Number.MAX_SAFE_INTEGER)
      .filter(other => other.sessionId === target && other.parentSessionId === job.parentSessionId).map(other => other.id) : [];
    for (const id of replaced) this.superseded.add(id);
    this.immediateJobs.add(job);
    try {
      await this.withdrawDeferredInputs(target);
      // Codex 的原生队列每轮只启动一个排队中的提交。如果在这里提升
      // 队首，其余原生提交就会排到新的立即任务后面。因此先撤回
      // 仍处于待处理状态的原生输入，使 hub 能按队列顺序将它们与
      // 新任务合并。
      const withdrewNativeInputs = await this.withdrawNativeQueuedInputs(target);
      if (withdrewNativeInputs) {
        const meta = this.store.sessions.get(target);
        if (sessionBusy(meta) || this.interruptions.has(target) ||
          [...this.active.values()].some(active => active.sessionIds.has(target))) await this.interrupt(target);
        return this.get(job.id);
      }
      if (await this.forwardNow(target) || this.get(job.id).state !== "queued") return this.get(job.id);
      const meta = this.store.sessions.get(target);
      if (sessionBusy(meta) || this.interruptions.has(target) ||
        [...this.active.values()].some(active => active.sessionIds.has(target))) await this.interrupt(target);
    } catch (error) {
      const finished = error instanceof ControlError && error.code === "not_found" &&
        !sessionBusy(this.store.sessions.get(target)) &&
        ![...this.active.values()].some(active => active.sessionIds.has(target) && active.turnRunning);
      if (!finished) {
        for (const id of replaced) this.superseded.delete(id);
        // 调用方已从本次调用拿到错误，撤销的新任务无需再回报。
        this.superseded.add(job.id);
        if (this.get(job.id).state === "queued") this.cancelQueued(this.get(job.id));
        throw error;
      }
    } finally { this.immediateJobs.delete(job); this.pump(); }
    return this.get(job.id);
  }

  async dispatchCodexResultContinuation(input: { sessionId: string; prompt: string; confirmTerminal?: boolean }, results: string[]): Promise<Job> {
    await this.checkTerminal(input.sessionId, input.confirmTerminal === true);
    const job = this.dispatch(input, true, undefined, results);
    if (job.state === "queued") return job;
    const active = this.active.get(job.mergedInto ?? job.id);
    await active?.ready.promise;
    const current = this.get(job.id);
    if (active?.admissionError) throw active.admissionError;
    if (!this.store.codexResultHandled(results[0]!)) {
      throw new ControlError("unavailable", current.error ?? "Claude did not accept the continuation");
    }
    return current;
  }

  private async checkTerminal(id: string, confirmed = false, duringRetry = false) {
    // Follow-ups can wait in the hub queue while the previously admitted session reconnects.
    let meta = duringRetry ? this.session(id, true) : await this.readySession(id);
    const source = this.store.source(meta.kind);
    if (source?.refreshTerminal) {
      const terminal = await source.refreshTerminal(meta.nativeId);
      this.store.upsertSession({ ...this.store.sessions.get(id)!, terminal });
      meta = this.store.sessions.get(id)!;
    }
    const terminal = meta.terminal;
    if (terminal?.state === "open" && terminal.busy) throw new ControlError("busy", "Terminal turn is already running");
    if (terminal?.state === "open" && !confirmed) throw new ControlError("terminal_open", "Terminal still holds this session");
    return meta;
  }

  private control(kind: string): SourceControl {
    const source = this.store.source(kind) ?? (this.fake && kind === "codex" ? this.store.source("fake") : undefined);
    const control = source?.control;
    if (!control) throw new ControlError("unavailable", `Source ${kind} control is unavailable`);
    return control;
  }

  private session(id: string, duringRetry = false) {
    const meta = this.store.sessions.get(id);
    if (!meta) throw new ControlError("not_found", "Session not found");
    if (meta.staleReason === "cached") throw new ControlError("not_controllable", "Session source has not confirmed this session");
    if (!duringRetry && !this.control(meta.kind).controllable(meta.nativeId)) throw new ControlError("not_controllable", "Session is not controllable");
    return meta;
  }

  /** Like session(), but first lets a reconnecting backend (e.g. the Codex app-server after a hub restart) come back. */
  private async readySession(id: string) {
    const meta = this.session(id, true);
    const control = this.control(meta.kind);
    if (!control.controllable(meta.nativeId)) await control.ready?.();
    return this.session(id);
  }

  interrupt(id: string, queuedOnly = false): Promise<void> {
    const pending = this.interruptions.get(id);
    if (pending) return pending;
    if (queuedOnly && !this.hasQueuedMessages(id) && !this.hasDeferredInput(id)) return Promise.resolve();
    const interruption = this.interruptSession(id, queuedOnly).finally(() => {
      this.interruptions.delete(id);
      this.pump();
    });
    this.interruptions.set(id, interruption);
    return interruption;
  }

  private hasQueuedMessages(id: string): boolean {
    return this.queue.some(jobId => this.get(jobId).sessionId === id);
  }

  private deferredInputs(active: ActiveJob): Job[] {
    const members = active.mergedJobs ?? [];
    const inputs = active.externalLeaderId ? [this.get(active.externalLeaderId), ...members] : members;
    return inputs.filter(job => job.state === "running" && job.forwardedInput?.priority === "later" &&
      job.forwardedInput.uuid && !job.forwardedInput.consumed);
  }

  private hasDeferredInput(id: string): boolean {
    if (this.nativeAdmissions.has(id) || [...this.nativeInputs.values()].some(job => job.sessionId === id &&
      job.forwardedInput && !job.forwardedInput.consumed && (job.forwardedInput.priority === "later" || job.forwardedInput.uncertain))) return true;
    if (this.store.sessions.get(id)?.kind !== "claude") return false;
    const active = [...this.active.values()].find(turn => turn.sessionIds.has(id));
    return !!active && (!!active.forwarding || this.deferredInputs(active).length > 0);
  }

  private async interruptSession(id: string, queuedOnly: boolean): Promise<void> {
    const retry = this.retryJobForSession(id);
    if (retry && !queuedOnly) { await this.cancel(retry); return; }
    const meta = queuedOnly ? await this.checkTerminal(id, false, !!retry) : await this.readySession(id);
    const pendingRetry = retry ?? this.retryJobForSession(id);
    if (queuedOnly && pendingRetry) { if (this.hasQueuedMessages(id)) this.retry(pendingRetry); return; }
    const entry = [...this.active].find(([, active]) => active.sessionIds.has(id));
    await entry?.[1].ready.promise;
    if (queuedOnly) {
      if (await this.forwardNativeNow(id)) return;
      let promoted = false;
      if (meta.kind === "claude" && entry) {
        const [leaderId, active] = entry;
        while (active.forwarding || active.recalling) await (active.forwarding ?? active.recalling)!.catch(() => {});
        if (active.turnRunning && !active.controller.signal.aborted && this.deferredInputs(active).length) {
          const change = this.expediteInputs(active.externalLeaderId ?? leaderId, active);
          active.recalling = change;
          try { promoted = await change; }
          finally { if (active.recalling === change) active.recalling = undefined; }
        }
      }
      if (!this.hasQueuedMessages(id)) return;
      if (await this.forwardNow(id, true) || promoted || !this.hasQueuedMessages(id)) return;
    }
    const active = [...this.active.values()].find(turn => turn.sessionIds.has(id));
    if (active && !active.turnRunning) {
      active.controller.abort();
      await active.task;
    } else if (!queuedOnly || active || sessionBusy(this.store.sessions.get(id))) {
      try { await this.control(meta.kind).interrupt(meta.nativeId); }
      catch (error) {
        if (!queuedOnly || !(error instanceof ControlError && error.code === "not_found") ||
          active?.turnRunning || sessionBusy(this.store.sessions.get(id))) throw error;
      }
    }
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
    for (const job of this.recoveredRetries.values()) if (job.sessionId === id) await this.cancel(job.id);
    for (const [jobId, active] of this.active) if (active.sessionIds.has(id) || this.get(jobId).sessionId === id) await this.cancel(jobId);
    await driver.close(meta.nativeId);
  }

  async steer(id: string, input: unknown): Promise<void> {
    if (this.stopped) throw new ControlError("unavailable", "Job runner is stopped");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ControlError("invalid", "Turn input must be a JSON object");
    const body = input as Record<string, unknown>;
    if (Object.keys(body).some(key => !["prompt", "items", "expectedTurnId"].includes(key))) throw new ControlError("invalid", "Turn input only accepts prompt, items and expectedTurnId");
    const items = validateItems(body.items);
    validatePrompt(body.prompt, items);
    if (body.expectedTurnId !== undefined && !nonempty(body.expectedTurnId)) throw new ControlError("invalid", "expectedTurnId must be a nonempty string");
    const driver = this.control(this.session(id, true).kind);
    const meta = driver.checksTerminalOnSteer ? await this.readySession(id) : await this.checkTerminal(id);
    if (this.closing.has(id) || this.interruptions.has(id) || this.retryJobForSession(id)) throw new ControlError("busy", "Session is closing, interrupted or retrying");
    const acceptsInput = meta.status === "running" || meta.status === "waiting_approval" && meta.pendingAsyncQuestion?.turnActive;
    if (!acceptsInput || meta.stale || meta.pendingApprovals?.length) throw new ControlError("busy", "Session has no active turn accepting input");
    if (!driver.steer) throw new ControlError("not_controllable", "Source does not support adding input to an active turn");
    await driver.steer(meta.nativeId, body.prompt, items, body.expectedTurnId as string | undefined);
  }

  async respond(id: string, requestId: unknown, decision: unknown, answers?: unknown, notes?: unknown): Promise<void> {
    if (!nonempty(requestId) || typeof decision !== "string" || !["accept", "accept_session", "decline", "cancel"].includes(decision)) throw new ControlError("invalid", "Invalid approval response");
    for (const [field, value] of Object.entries({ answers, notes })) {
      if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value) || Object.values(value).some(entry => typeof entry !== "string"))) {
        throw new ControlError("invalid", `${field} must map question text to a string`);
      }
    }
    const meta = await this.readySession(id);
    if (decision === "cancel" && meta.kind === "codex" && !meta.pendingApprovals?.some(approval => approval.requestId === requestId) &&
        meta.status !== "running" && meta.status !== "compacting" && meta.pendingAsyncQuestion?.turnActive !== true) {
      const control = this.control(meta.kind);
      if (!control.cancelAsyncQuestion) throw new ControlError("not_controllable", "Codex question cancellation is unavailable");
      await control.cancelAsyncQuestion(meta.nativeId, requestId);
      return;
    }
    const responseNotes: [ApprovalAnswers?] = notes === undefined ? [] : [notes as ApprovalAnswers];
    await this.control(meta.kind).respond(meta.nativeId, requestId, decision as ApprovalDecision, answers as ApprovalAnswers | undefined, ...responseNotes);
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
    if (job.sessionId && (prompt !== job.prompt || body.items !== undefined)) {
      const action = slashAction(job.kind, prompt, items);
      job.action = action?.action;
      job.actionArgs = action?.actionArgs;
    }
    job.prompt = prompt;
    job.items = items;
    this.store.saveJob(job);
    return job;
  }

  async unqueue(id: string): Promise<Job> {
    let job = this.get(id);
    if (job.state === "queued") return this.cancelQueued(job);
    if (job.sessionId) await this.nativeAdmissions.get(job.sessionId);
    job = this.get(id);
    const active = this.active.get(job.mergedInto ?? job.id);
    await active?.forwarding;
    while (active?.recalling) await active.recalling.catch(() => {});
    job = this.get(id);
    if (job.state === "queued") return this.cancelQueued(job);
    if (!job.forwardedInput) throw new ControlError("not_queued", "Job is no longer queued");
    if (job.kind === "codex" && !job.forwardedInput.nativeQueue) throw new ControlError("input_not_cancellable", "Codex input has already been steered and cannot be withdrawn");
    if (job.state !== "running" || job.forwardedInput.consumed) throw new ControlError("input_consumed", "The agent already consumed this message");
    const recall = this.recallInput(job, active);
    if (active) active.recalling = recall;
    try { return await recall; }
    finally { if (active?.recalling === recall) active.recalling = undefined; }
  }

  private async recallInput(job: Job, active?: ActiveJob): Promise<Job> {
    const meta = this.session(job.sessionId!);
    const driver = this.control(job.kind);
    const uuid = job.forwardedInput!.uuid;
    if (!uuid || !driver.cancelInput) throw new ControlError("input_not_cancellable", "The agent cannot withdraw this input");
    const cancelled = await driver.cancelInput(meta.nativeId, uuid);
    const members = [job, ...(active?.mergedJobs ?? []).filter(member => member.id !== job.id)]
      .filter(member => member.forwardedInput?.uuid === uuid)
      .sort((left, right) => left.queueOrder! - right.queueOrder!);
    if (!cancelled) {
      for (const member of members) {
        member.forwardedInput!.consumed = true;
        const running = active?.mergedJobs?.find(next => next.id === member.id);
        if (running?.forwardedInput) running.forwardedInput.consumed = true;
        this.store.saveJob(member);
      }
      throw new ControlError("input_consumed", "The agent already consumed this message");
    }
    if (active) this.detachInputs(job.mergedInto ?? job.id, active, members);
    for (const member of members) {
      delete member.mergedInto;
      this.finish(member, "cancelled", 130, undefined, []);
    }
    // A native immediate submission can contain several hub messages.
    return { ...this.get(job.id), prompt: members.map(member => member.prompt).join("\n\n"), items: members.flatMap(member => member.items ?? []) };
  }

  private detachInputs(leaderId: string, active: ActiveJob, inputs: Job[]): void {
    const ids = new Set(inputs.map(job => job.id));
    const remaining = (active.mergedJobs ?? []).filter(member => !ids.has(member.id));
    if (!ids.has(leaderId)) {
      this.combineJobs(this.get(leaderId), active, remaining);
      return;
    }
    // With an external turn the first forwarded input also serves as its hub job.
    this.active.delete(leaderId);
    const leader = remaining.shift();
    if (!leader) { active.controller.abort(); return; }
    delete leader.mergedInto;
    active.externalLeaderId = leader.id;
    this.combineJobs(leader, active, remaining);
    this.active.set(leader.id, active);
    this.saveRunningJob(leader);
  }

  /** Return natively queued Claude inputs to the hub queue so one immediate submission carries them with the new message. */
  private async withdrawDeferredInputs(sessionId: string): Promise<void> {
    const entry = [...this.active].find(([id, active]) => this.get(id).kind === "claude" && active.sessionIds.has(sessionId));
    if (!entry) return;
    const [leaderId, active] = entry;
    while (active.forwarding || active.recalling) await (active.forwarding ?? active.recalling)!.catch(() => {});
    if (!active.turnRunning || active.controller.signal.aborted || active.inputRejected) return;
    const meta = this.store.sessions.get(sessionId);
    const driver = this.control("claude");
    const groups = Map.groupBy(this.deferredInputs(active), job => job.forwardedInput!.uuid!);
    if (!meta || !groups.size || !driver.cancelInput) return;
    const change = (async () => {
      for (const [uuid, jobs] of groups) {
        if (!await driver.cancelInput!(meta.nativeId, uuid)) {
          for (const job of jobs) { job.forwardedInput!.consumed = true; this.store.saveJob(job); }
          continue;
        }
        this.detachInputs(active.externalLeaderId ?? leaderId, active, jobs);
        for (const job of jobs) {
          delete job.mergedInto;
          delete job.forwardedInput;
          job.state = "queued";
          job.attempts = 0;
          delete job.startedAt;
          this.store.saveJob(job);
          this.queue.push(job.id);
        }
      }
      this.queue.sort((left, right) => this.get(left).queueOrder! - this.get(right).queueOrder!);
    })();
    active.recalling = change.then(() => false);
    try { await change; }
    finally { active.recalling = undefined; }
  }

  /** 将待处理的 Codex 原生输入退回 hub 队列，以便立即批量处理。 */
  private async withdrawNativeQueuedInputs(sessionId: string): Promise<boolean> {
    const meta = this.store.sessions.get(sessionId);
    if (!meta || meta.kind !== "codex") return false;
    await this.nativeAdmissions.get(sessionId);
    const driver = this.control("codex");
    if (!driver.cancelInput) return false;
    const inputs = [...this.nativeInputs.values()]
      .filter(job => job.sessionId === sessionId && job.state === "running" && job.forwardedInput?.nativeQueue === true &&
        job.forwardedInput.priority === "later" && !job.forwardedInput.consumed && !job.forwardedInput.uncertain && job.forwardedInput.uuid)
      .sort((left, right) => left.queueOrder! - right.queueOrder!);
    let withdrew = false;
    for (const job of inputs) {
      const uuid = job.forwardedInput!.uuid!;
      this.withdrawingNativeInputs.add(job.id);
      let cancelled: boolean;
      try { cancelled = await driver.cancelInput(meta.nativeId, uuid); }
      catch (error) {
        this.withdrawingNativeInputs.delete(job.id);
        const completed = this.pendingNativeCompletions.get(job.id);
        this.pendingNativeCompletions.delete(job.id);
        if (completed) this.finishNativeInput(job, completed);
        throw error;
      }
      if (!cancelled) {
        this.withdrawingNativeInputs.delete(job.id);
        job.forwardedInput!.consumed = true;
        this.store.saveJob(job);
        const completed = this.pendingNativeCompletions.get(job.id);
        this.pendingNativeCompletions.delete(job.id);
        if (completed) this.finishNativeInput(job, completed);
        continue;
      }
      this.pendingNativeCompletions.delete(job.id);
      // 准入的 done Promise 在 cancelInput 之后才会兑现。在移除原生记录
      // 之前先设置状态，这样其完成回调就不会把这条已撤回的输入
      // 变成已取消的任务。
      delete job.forwardedInput;
      delete job.nativeAdmission;
      job.state = "queued";
      job.attempts = 0;
      delete job.startedAt;
      this.nativeInputs.delete(job.id);
      this.store.saveJob(job);
      this.queue.push(job.id);
      this.withdrawingNativeInputs.delete(job.id);
      withdrew = true;
    }
    if (withdrew) this.queue.sort((left, right) => this.get(left).queueOrder! - this.get(right).queueOrder!);
    return withdrew;
  }

  private finishNativeInput(job: Job, result: TurnResult): void {
    if (this.nativeInputs.get(job.id) !== job) return;
    if (!this.stopped && this.get(job.id).state === "running") {
      job.finalText = result.finalText;
      this.finish(job, result.outcome === "completed" ? "completed" : result.outcome === "interrupted" ? "cancelled" : "failed",
        result.outcome === "completed" ? 0 : result.outcome === "interrupted" ? 130 : 1, result.error, []);
    }
    this.nativeInputs.delete(job.id);
    this.pump();
  }

  private async expediteInputs(leaderId: string, active: ActiveJob): Promise<boolean> {
    const leader = this.get(leaderId);
    const sessionId = leader.sessionId!;
    const driver = this.control(leader.kind);
    const meta = this.store.sessions.get(sessionId)!;
    const settings = active.mergedSettings ?? controlSettings(leader);
    const queued = this.queue.map(id => this.get(id)).filter(job => job.sessionId === sessionId);
    // A command or settings change requires a fresh turn. Preserve the older native inputs before interrupting.
    const withdraw = queued.length > 0 && (active.inputRejected || meta.status !== "running" ||
      !!meta.pendingApprovals?.length || queued.some(job => needsNewTurn(job, settings, active.effectiveSettings)));
    const groups = Map.groupBy(this.deferredInputs(active), job => job.forwardedInput!.uuid!);
    let promoted = false;
    for (const [uuid, jobs] of groups) {
      if (withdraw && !driver.cancelInput || !withdraw && !driver.promoteInput) throw new ControlError("not_controllable", "Source cannot expedite queued input");
      const result = withdraw
        ? await driver.cancelInput!(meta.nativeId, uuid) ? { status: "withdrawn" as const, reason: "" } : { status: "consumed" as const }
        : await driver.promoteInput!(meta.nativeId, uuid);
      if (result.status === "promoted" || result.status === "consumed") {
        for (const job of jobs) {
          if (result.status === "promoted") job.forwardedInput = { uuid: result.uuid, priority: "now" };
          else job.forwardedInput!.consumed = true;
          this.store.saveJob(job);
        }
        if (result.status === "promoted") promoted = true;
        continue;
      }
      this.detachInputs(active.externalLeaderId ?? leaderId, active, jobs);
      for (const job of jobs) {
        delete job.mergedInto;
        delete job.forwardedInput;
        if (result.status === "unconfirmed") {
          this.finish(job, "failed", 1, result.reason, []);
        } else {
          job.state = "queued";
          job.attempts = 0;
          delete job.startedAt;
          this.store.saveJob(job);
          this.queue.push(job.id);
        }
      }
      if (result.status === "withdrawn") {
        active.inputRejected = true;
        this.rejectedExternalInputs.set(sessionId, meta.lastTurnStartedAt);
        this.queue.sort((left, right) => this.get(left).queueOrder! - this.get(right).queueOrder!);
      }
      if (!withdraw) throw new ControlError("unavailable", result.reason);
    }
    return promoted;
  }

  private cancelQueued(job: Job): Job {
    this.queue = this.queue.filter(queued => queued !== job.id);
    this.finish(job, "cancelled", 130);
    return job;
  }

  private retryJobForSession(sessionId: string): string | undefined {
    for (const [id, active] of this.active) if (active.retryNow && !active.controller.signal.aborted && active.sessionIds.has(sessionId)) return id;
    for (const job of this.recoveredRetries.values()) if (job.sessionId === sessionId) return job.id;
  }

  /** Cancels a job waiting to retry on this session, so a rewind fork is not duplicated by the old session's continuation. */
  async cancelRetryFor(sessionId: string): Promise<void> {
    const retry = this.retryJobForSession(sessionId);
    if (retry) await this.cancel(retry);
  }

  private recoveredMembers(id: string): Job[] {
    return this.list("running", Number.MAX_SAFE_INTEGER).filter(job => job.mergedInto === id).reverse();
  }

  retry(id: string): Job {
    const job = this.get(id);
    if (!job.retry || this.stopped) return job;
    const leader = job.mergedInto ?? job.id;
    const active = this.active.get(leader);
    if (active && !active.controller.signal.aborted) active.retryNow?.();
    const recovered = this.recoveredRetries.get(leader);
    if (recovered) this.expediteRetry(recovered, this.recoveredMembers(leader));
    return this.get(id);
  }

  async cancel(id: string): Promise<Job> {
    const job = this.get(id);
    if (job.mergedInto && job.state === "running") {
      await this.cancel(job.mergedInto);
      return this.get(id);
    }
    if (this.nativeInputs.has(id)) {
      if (job.sessionId) await this.nativeAdmissions.get(job.sessionId);
      const admitted = this.get(id);
      if (admitted.state !== "running") return admitted;
      if (admitted.forwardedInput?.nativeQueue) {
        if (!admitted.forwardedInput.consumed) {
          try { return await this.unqueue(id); }
          catch (error) { if (!(error instanceof ControlError && error.code === "input_consumed")) throw error; }
        }
        const driver = this.control(admitted.kind), meta = this.session(admitted.sessionId!);
        if (!driver.stopInput) throw new ControlError("not_controllable", "Source cannot stop the turn that consumed this input");
        await driver.stopInput(meta.nativeId, this.get(id).forwardedInput!);
        return this.get(id);
      }
      const meta = this.session(admitted.sessionId!);
      await this.control(admitted.kind).interrupt(meta.nativeId);
      this.finish(admitted, "cancelled", 130, undefined, []);
      return this.get(id);
    }
    if (job.state === "queued") {
      this.cancelQueued(job);
    } else if (job.state === "running") {
      if (this.recoveredRetries.delete(id)) {
        this.finish(job, "cancelled", 130, undefined, this.recoveredMembers(id));
        return this.get(id);
      }
      const active = this.active.get(id)!;
      if (active.retryNow) {
        active.suspendRetry = false;
        active.controller.abort();
        await active.task;
        return this.get(id);
      }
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
    this.forwardQueued();
    const blockedSessions = new Set(this.interruptions.keys());
    for (const job of this.nativeInputs.values()) blockedSessions.add(job.sessionId!);
    for (const job of this.immediateJobs) blockedSessions.add(job.sessionId!);
    for (const active of this.active.values()) {
      for (const sessionId of active.sessionIds) blockedSessions.add(sessionId);
    }
    const nativeSessions = new Set([...this.nativeInputs.values()].map(job => job.sessionId!));
    for (const active of this.active.values()) for (const sessionId of active.sessionIds) nativeSessions.delete(sessionId);
    for (let index = 0; index < this.queue.length && (!this.settings.maxConcurrent || this.active.size + nativeSessions.size < this.settings.maxConcurrent);) {
      const id = this.queue[index]!;
      const job = this.get(id);
      const sessionId = job.sessionId;
      if (job.state === "queued" && sessionId && (this.closing.has(sessionId) || blockedSessions.has(sessionId) || sessionBusy(this.store.sessions.get(sessionId)))) {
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
        // Everything that waited for this session goes out together as one turn.
        if (!sessionCommand(job)) this.mergeQueued(job, active);
      }
      this.startJob(job, active);
    }
  }

  private startJob(job: Job, active: ActiveJob): void {
    this.active.set(job.id, active);
    active.task = this.run(job, active).finally(() => {
      this.active.delete(job.id);
      this.pump();
    });
  }

  /** Native input is consumed at the source's next boundary within the current turn. */
  private forwardQueued(): void {
    for (const [id, active] of this.active) {
      const job = this.get(id);
      if (job.kind !== "codex" || !this.control(job.kind).queueInput) this.forwardActiveInput(job, active);
    }
    for (const sessionId of new Set(this.queue.map(id => this.get(id).sessionId).filter(id => id !== undefined))) {
      this.forwardNativeQueued(sessionId);
    }
    const sessions = new Set([...this.active.values()].flatMap(active => [...active.sessionIds]));
    for (const id of this.queue) {
      const job = this.get(id);
      if (!job.sessionId || sessions.has(job.sessionId)) continue;
      sessions.add(job.sessionId);
      const meta = this.store.sessions.get(job.sessionId);
      if (!meta || meta.status !== "running" || meta.stale || meta.pendingApprovals?.length || meta.terminal?.state === "open" ||
        sessionCommand(job) || this.closing.has(job.sessionId) || this.interruptions.has(job.sessionId) ||
        this.rejectedExternalInputs.has(job.sessionId) || [...this.immediateJobs].some(next => next.sessionId === job.sessionId)) continue;
      const driver = this.control(job.kind);
      if (driver.queueInput) continue;
      if (!driver.steer || !driver.controllable(meta.nativeId)) continue;
      const settings = this.externalSettings.get(job.sessionId) ?? this.runningSettings(job.sessionId);
      if (changesSettings(job, settings, this.externalEffectiveSettings.get(job.sessionId))) continue;
      this.forwardExternalInput(job, meta, driver);
    }
  }

  private forwardNativeQueued(sessionId: string, immediate = false): Promise<boolean> | undefined {
    if (this.nativeAdmissions.has(sessionId) || this.closing.has(sessionId) || !immediate &&
      (this.interruptions.has(sessionId) || [...this.immediateJobs].some(job => job.sessionId === sessionId))) return;
    const meta = this.store.sessions.get(sessionId);
    if (!meta || meta.stale || meta.pendingApprovals?.length || meta.terminal?.state === "open") return;
    const driver = this.control(meta.kind);
    if (!driver.queueInput || !driver.controllable(meta.nativeId)) return;
    const entry = [...this.active].find(([, active]) => active.sessionIds.has(sessionId));
    const active = entry?.[1];
    if (active && (!active.turnRunning || active.inputRejected || active.controller.signal.aborted || active.interruption || active.retryNow)) return;
    const inputs = [...this.nativeInputs.values()].filter(job => job.sessionId === sessionId && job.state === "running");
    if (inputs.some(job => job.forwardedInput?.uncertain && !job.forwardedInput.consumed)) return;
    const hasNative = inputs.length > 0;
    if (meta.status !== "running" && !(meta.status === "idle" && hasNative) || this.rejectedExternalInputs.has(sessionId)) return;
    const job = this.queue.map(id => this.get(id)).find(job => job.sessionId === sessionId);
    const settings = active?.mergedSettings ?? (entry ? controlSettings(this.get(entry[0]))
      : this.externalSettings.get(sessionId) ?? this.runningSettings(sessionId));
    if (!job || sessionCommand(job) && !isPromptHookCommand(job.kind, job.prompt) ||
      changesSettings(job, settings, active?.effectiveSettings ?? this.externalEffectiveSettings.get(sessionId))) return;
    return this.trackNativeInput(job);
  }

  /** Native queued messages have their own lifetime, including across a hub restart. */
  private trackNativeInput(job: Job, recovering = false): Promise<boolean> {
    const sessionId = job.sessionId!;
    const driver = this.control(job.kind);
    this.queue = this.queue.filter(id => id !== job.id);
    job.state = "running";
    job.startedAt ??= new Date().toISOString();
    job.attempts = Math.max(1, job.attempts);
    const savedInput = job.forwardedInput ?? { nativeQueue: true, clientId: job.nativeAdmission?.clientId ?? job.id };
    job.nativeAdmission = { clientId: savedInput.clientId! };
    delete job.mergedInto;
    this.nativeInputs.set(job.id, job);
    this.store.saveJob(job);
    let done: Promise<TurnResult> | undefined;
    const previous = this.nativeAdmissions.get(sessionId);
    const forwarding = (async () => {
      try {
        if (previous) await previous;
        const meta = this.session(sessionId, recovering);
        const admission: InputAdmission = recovering
          ? await driver.resumeInput!(meta.nativeId, savedInput)
          : await driver.queueInput!(meta.nativeId, job.prompt, job.items ?? [], job.id);
        const { done: result, onState, ...forwarded } = admission;
        job.forwardedInput = forwarded;
        if (!admission.nativeQueue) {
          const leader = [...this.active].find(([, active]) => active.sessionIds.has(sessionId));
          if (leader) job.mergedInto = leader[0];
        }
        delete job.nativeAdmission;
        done = result;
        if (!done) throw new ControlError("unavailable", "Native input was handed off without a verifiable turn result");
        if (!this.stopped) this.store.saveJob(job);
        onState?.(state => {
          if (this.stopped || this.get(job.id).state !== "running") return;
          const reconciled = job.forwardedInput?.uncertain && !state.uncertain;
          job.forwardedInput = state;
          this.store.saveJob(job);
          if (reconciled) this.pump();
        });
        return true;
      } catch (error) {
        if (this.stopped) return false;
        const safeFallback = !recovering && error instanceof ControlError && ["busy", "not_found", "not_controllable", "terminal_open"].includes(error.code);
        if (safeFallback) {
          delete job.forwardedInput;
          delete job.nativeAdmission;
          job.state = "queued";
          job.attempts = 0;
          delete job.startedAt;
          this.queue.push(job.id);
          this.queue.sort((left, right) => this.get(left).queueOrder! - this.get(right).queueOrder!);
          this.rejectedExternalInputs.set(sessionId, this.store.sessions.get(sessionId)?.lastTurnStartedAt);
          this.store.saveJob(job);
        } else {
          job.forwardedInput ??= savedInput;
          job.forwardedInput.uncertain = true;
          delete job.forwardedInput!.priority;
          this.finish(job, "failed", 1, error instanceof Error ? error.message : String(error), []);
        }
        return false;
      }
    })();
    this.nativeAdmissions.set(sessionId, forwarding);
    void (async () => {
      const admitted = await forwarding;
      if (this.nativeAdmissions.get(sessionId) === forwarding) this.nativeAdmissions.delete(sessionId);
      this.pump();
      if (admitted) {
        const result = await done!.catch((error): TurnResult => ({ outcome: "failed", error: error instanceof Error ? error.message : String(error) }));
        // cancelInput 可能在确认该项是被撤回还是已被消费之前先兑现原生结果。
        // 先等待撤回流程结束。
        if (this.withdrawingNativeInputs.has(job.id)) this.pendingNativeCompletions.set(job.id, result);
        else this.finishNativeInput(job, result);
      }
      if (!admitted && this.nativeInputs.get(job.id) === job) this.nativeInputs.delete(job.id);
      this.pump();
    })();
    return forwarding;
  }

  private async forwardNativeNow(sessionId: string): Promise<boolean> {
    const meta = this.store.sessions.get(sessionId);
    if (!meta || !this.control(meta.kind).queueInput) return false;
    await this.nativeAdmissions.get(sessionId);
    let handedOff = false;
    for (;;) {
      const forwarding = this.forwardNativeQueued(sessionId, true);
      if (!forwarding || !await forwarding) break;
      handedOff = true;
      await this.nativeAdmissions.get(sessionId);
    }
    const driver = this.control(meta.kind);
    const inputs = [...this.nativeInputs.values()].filter(job => job.sessionId === sessionId && job.state === "running" &&
      job.forwardedInput && !job.forwardedInput.consumed && (job.forwardedInput.priority === "later" || job.forwardedInput.uncertain))
      .sort((left, right) => left.queueOrder! - right.queueOrder!);
    for (const job of inputs) {
      const input = job.forwardedInput!;
      if (input.uncertain || !input.uuid) throw new ControlError("unavailable", "Codex is reconciling a queued message. Its prompt and queue position are preserved.");
      const result = await driver.promoteInput!(meta.nativeId, input.uuid);
      if (result.status === "promoted") {
        if (job.state === "running" && !job.forwardedInput!.consumed && !result.pending) {
          job.forwardedInput!.priority = "now";
          this.store.saveJob(job);
        }
        return true;
      }
      if (result.status === "consumed") {
        if (job.state === "running" && !job.forwardedInput!.consumed) {
          job.forwardedInput!.consumed = true;
          this.store.saveJob(job);
        }
        handedOff = true;
      } else throw new ControlError("unavailable", result.reason);
    }
    return handedOff;
  }

  private runningSettings(sessionId: string): TurnPolicy {
    const settings = {};
    for (const job of this.store.listSessionJobs(sessionId).reverse()) {
      if (job.state !== "queued" && job.state !== "cancelled") Object.assign(settings, controlSettings(job));
    }
    return settings;
  }

  private prepareNativeSettings(sessionId: string): Promise<void> {
    const meta = this.store.sessions.get(sessionId);
    if (!meta || !sessionBusy(meta)) return Promise.resolve();
    const active = [...this.active.values()].find(active => active.sessionIds.has(sessionId));
    const details = meta.details;
    const observed: TurnPolicy = {
      ...(details?.model?.id ? { model: details.model.id } : {}),
      ...(details?.effort ? { effort: details.effort } : {}),
      ...(details?.permissionMode ? { permissionMode: details.permissionMode } : {}),
      ...(isApprovalPolicy(details?.approvalPolicy) ? { approvalPolicy: details.approvalPolicy } : {}),
      ...(isSandboxMode(details?.sandbox) ? { sandbox: details.sandbox } : {}),
    };
    const known = active?.effectiveSettings ?? this.externalEffectiveSettings.get(sessionId);
    if (known) {
      Object.assign(known, observed);
      return Promise.resolve();
    }
    const pending = this.pendingSettings.get(sessionId);
    if (pending) return pending;
    const preparing = (async () => {
      let defaults: TurnPolicy = {};
      try { defaults = await this.control(meta.kind).defaults?.(meta.cwd, meta.nativeId) ?? {}; }
      catch { /* Unknown effective values remain conservative settings barriers. */ }
      const settings = { ...defaults, ...observed };
      if (active) active.effectiveSettings = settings;
      else if (sessionBusy(this.store.sessions.get(sessionId))) this.externalEffectiveSettings.set(sessionId, settings);
    })().finally(() => {
      if (this.pendingSettings.get(sessionId) === preparing) this.pendingSettings.delete(sessionId);
    });
    this.pendingSettings.set(sessionId, preparing);
    void preparing.then(() => {
      const effective = active?.effectiveSettings ?? this.externalEffectiveSettings.get(sessionId);
      if (effective && Object.keys(effective).length) this.pump();
    });
    return preparing;
  }

  private forwardExternalInput(job: Job, meta: SessionMeta, driver: SourceControl, priority?: "now"): void {
    const active: ActiveJob = { controller: new AbortController(), ready: Promise.withResolvers<void>(),
      sessionIds: new Set([meta.sessionId]), nativeId: meta.nativeId, driver, turnRunning: true, externalLeaderId: job.id,
      effectiveSettings: this.externalEffectiveSettings.get(meta.sessionId) };
    const observed = Promise.withResolvers<TurnResult>();
    let done = observed.promise;
    active.completeExternal = next => {
      if (next.sessionId !== meta.sessionId || next.stale || !["idle", "error"].includes(next.status)) return;
      observed.resolve({ outcome: next.status === "error" || next.lastTurnMarker === "error" ? "failed"
        : next.lastTurnMarker === "interrupted" ? "interrupted" : "completed", error: next.lastError?.message });
    };
    this.active.set(job.id, active);
    this.queue = this.queue.filter(id => id !== job.id);
    job.state = "running";
    job.startedAt = new Date().toISOString();
    job.attempts = 1;
    this.store.saveJob(job);
    active.forwarding = (async () => {
      try {
        const input = await driver.steer!(meta.nativeId, job.prompt, job.items ?? [], undefined, priority ?? (job.kind === "claude" ? "later" : undefined), true);
        active.nativeTurnId = input?.turnId;
        if (input?.done) {
          done = input.done;
          active.completeExternal = undefined;
        }
        job.forwardedInput = job.kind === "claude" ? { uuid: input?.uuid, priority: priority ?? "later" } : { uuid: input?.uuid };
        this.store.saveJob(job);
        input?.onConsumed?.(() => this.markConsumed([job], input.uuid));
        return true;
      } catch (error) {
        this.rejectedExternalInputs.set(meta.sessionId, meta.lastTurnStartedAt);
        const fallback = error instanceof ControlError && ["busy", "not_found", "not_controllable", "terminal_open"].includes(error.code);
        if (fallback) {
          job.state = "queued";
          job.attempts = 0;
          job.startedAt = undefined;
          this.store.saveJob(job);
          this.queue.push(job.id);
          this.queue.sort((left, right) => this.get(left).queueOrder! - this.get(right).queueOrder!);
        } else this.finish(job, "failed", 1, error instanceof Error ? error.message : String(error));
        return false;
      } finally { active.ready.resolve(); }
    })();
    active.task = (async () => {
      const admitted = await active.forwarding;
      active.forwarding = undefined;
      if (!admitted) {
        active.turnRunning = false;
        return;
      }
      active.completeExternal?.(this.store.sessions.get(meta.sessionId)!);
      this.pump();
      const signal = active.controller.signal;
      const result = await waitForTurn(done, signal).catch((error): TurnResult => ({
        outcome: "failed", error: error instanceof Error ? error.message : String(error),
      }));
      active.turnRunning = false;
      await active.forwarding;
      await active.recalling?.catch(() => {});
      if (this.active.get(active.externalLeaderId!) !== active) return;
      const leader = this.get(active.externalLeaderId!);
      if (signal.aborted && !active.interrupted && leader.state === "running") {
        try { await driver.interrupt(meta.nativeId); }
        catch (error) { result.error = error instanceof Error ? error.message : String(error); }
      }
      if (leader.state === "running") {
        leader.finalText = result.finalText;
        this.finish(leader, result.outcome === "completed" ? "completed" : result.outcome === "interrupted" ? "cancelled" : "failed",
          result.outcome === "completed" ? 0 : result.outcome === "interrupted" ? 130 : 1, result.error);
      }
    })().finally(() => {
      if (this.active.get(active.externalLeaderId!) === active) this.active.delete(active.externalLeaderId!);
      this.pump();
    });
  }

  private async forwardNow(sessionId: string, duringInterruption = false): Promise<boolean> {
    if (!duringInterruption && this.interruptions.has(sessionId)) return false;
    if (await this.forwardNativeNow(sessionId)) return true;
    const entry = [...this.active].find(([id, active]) => this.get(id).kind === "claude" && active.sessionIds.has(sessionId));
    if (!entry) {
      const meta = this.store.sessions.get(sessionId);
      const pending = this.queue.map(id => this.get(id)).filter(job => job.sessionId === sessionId);
      const job = pending[0];
      if (!meta || meta.kind !== "claude" || meta.status !== "running" || meta.stale || meta.pendingApprovals?.length ||
        meta.terminal?.state === "open" || this.closing.has(sessionId) || !job) return false;
      const settings = this.externalSettings.get(sessionId) ?? this.runningSettings(sessionId);
      if (pending.some(next => needsNewTurn(next, settings, this.externalEffectiveSettings.get(sessionId)))) return false;
      const driver = this.control(meta.kind);
      if (!driver.steer || !driver.controllable(meta.nativeId)) return false;
      this.forwardExternalInput(job, meta, driver, "now");
      const active = this.active.get(job.id)!;
      if (!await active.forwarding) return false;
      // The first submission is admitted before any following immediate input.
      while (active.forwarding) await active.forwarding;
      await this.forwardActiveInput(this.get(job.id), active, "now");
      return true;
    }
    const [id, active] = entry;
    while (active.forwarding) await active.forwarding;
    return await this.forwardActiveInput(this.get(id), active, "now") ?? false;
  }

  private forwardActiveInput(leader: Job, active: ActiveJob, priority?: "now"): Promise<boolean> | undefined {
    const sessionId = leader.sessionId;
    if (!sessionId || sessionCommand(leader) || !active.turnRunning || active.forwarding ||
      active.inputRejected || active.recalling || active.controller.signal.aborted || active.interruption || active.retryNow || this.closing.has(sessionId)) return;
    if (!priority && (this.interruptions.has(sessionId) || [...this.immediateJobs].some(job => job.sessionId === sessionId))) return;
    const meta = this.store.sessions.get(sessionId);
    if (!meta || meta.status !== "running" || meta.stale || meta.pendingApprovals?.length || meta.terminal?.state === "open") return;
    const driver = this.control(leader.kind);
    if (!driver.steer) return;
    const settings = active.mergedSettings ?? controlSettings(leader);
    const pending = this.queue.map(jobId => this.get(jobId)).filter(job => job.state === "queued" && job.sessionId === sessionId);
    const barrier = pending.findIndex(job => needsNewTurn(job, settings, active.effectiveSettings));
    if (priority && barrier >= 0) return;
    const eligible = barrier < 0 ? pending : pending.slice(0, barrier);
    const members = leader.kind === "claude" && !priority ? eligible.slice(0, 1) : eligible;
    if (!members.length) return;
    const previous = active.mergedJobs ?? [];
    const ids = new Set(members.map(job => job.id));
    this.queue = this.queue.filter(jobId => !ids.has(jobId));
    this.combineJobs(leader, active, [...previous, ...members]);
    this.saveRunningJob(leader);
    active.forwarding = this.forwardInput(leader, active, members, previous, driver, priority).finally(() => {
      active.forwarding = undefined;
      this.pump();
    });
    return active.forwarding;
  }

  private async forwardInput(leader: Job, active: ActiveJob, members: Job[], previous: Job[], driver: SourceControl, priority?: "now"): Promise<boolean> {
    try {
      const prompt = members.map(job => job.prompt).join("\n\n");
      const items = members.flatMap(job => job.items ?? []);
      const input = await driver.steer!(active.nativeId!, prompt, items, active.nativeTurnId, priority ?? (leader.kind === "claude" ? "later" : undefined));
      for (const job of members) {
        job.forwardedInput = leader.kind === "claude" ? { uuid: input?.uuid, priority: priority ?? "later" }
          : { uuid: input?.uuid, ...(members.length > 1 ? { batchId: members[0]!.id } : {}) };
        this.store.saveJob(job);
      }
      input?.onConsumed?.(() => this.markConsumed(members, input.uuid));
      return true;
    } catch (error) {
      if (active.controller.signal.aborted) return true;
      active.inputRejected = true;
      this.combineJobs(leader, active, previous);
      const queued = error instanceof ControlError && ["busy", "not_found", "not_controllable", "terminal_open"].includes(error.code);
      for (const job of members) {
        delete job.mergedInto;
        job.attempts = 0;
        job.startedAt = undefined;
        if (queued) {
          job.state = "queued";
          this.store.saveJob(job);
        } else this.finish(job, "failed", 1, error instanceof Error ? error.message : String(error), []);
      }
      if (queued) {
        this.queue.push(...members.map(job => job.id));
        this.queue.sort((left, right) => this.get(left).queueOrder! - this.get(right).queueOrder!);
      }
      return !queued;
    }
  }

  /** agent 已将这些输入从自己的队列中取出，因此客户端不再将它们列为排队中。 */
  private markConsumed(jobs: Job[], uuid?: string): void {
    if (this.stopped) return;
    for (const job of jobs) {
      // 被召回或提升的输入不再携带此 UUID。
      const current = this.get(job.id);
      if (current.state !== "running" || current.forwardedInput?.uuid !== uuid || current.forwardedInput?.consumed) continue;
      current.forwardedInput!.consumed = true;
      if (job.forwardedInput?.uuid === uuid) job.forwardedInput!.consumed = true;
      this.store.saveJob(current);
    }
  }

  /** Select queued messages once the session is ready to run. */
  private mergeQueued(job: Job, active: ActiveJob): void {
    const pending = this.queue.map(id => this.get(id)).filter(next => next.state === "queued" && next.sessionId === job.sessionId);
    const barrier = pending.findIndex(sessionCommand);
    const merged = barrier < 0 ? pending : pending.slice(0, barrier);
    if (!merged.length) return;
    const ids = new Set(merged.map(next => next.id));
    this.queue = this.queue.filter(id => !ids.has(id));
    this.combineJobs(job, active, merged);
  }

  private combineJobs(job: Job, active: ActiveJob, merged: Job[]): void {
    active.mergedJobs = merged;
    const jobs = [job, ...merged];
    active.mergedPrompt = jobs.map(next => next.prompt).join("\n\n");
    const items = jobs.flatMap(next => next.items ?? []);
    active.mergedItems = items.length ? items : undefined;
    const settings: TurnPolicy = {};
    for (const next of jobs) {
      Object.assign(settings, controlSettings(next));
      if (next.confirmTerminal !== undefined) settings.confirmTerminal = next.confirmTerminal;
    }
    if (active.mergedItems) settings.items = active.mergedItems;
    active.mergedSettings = settings;
    for (const next of merged) next.mergedInto = job.id;
  }

  private saveRunningJob(job: Job, members = this.active.get(job.id)?.mergedJobs ?? []): void {
    this.store.saveJob(job);
    for (const merged of members) {
      Object.assign(merged, {
        state: job.state, attempts: job.attempts, startedAt: job.startedAt, endedAt: job.endedAt,
        sessionId: job.sessionId, finalText: job.finalText, error: job.error, exitCode: job.exitCode, retry: job.retry,
      });
      this.store.saveJob(merged);
    }
  }

  /** Passes recorded settings to send only when there are any, keeping the two-argument call for other drivers. */
  private turnPolicy(job: Job, active: ActiveJob): [] | [TurnPolicy] {
    const settings: TurnPolicy = active.mergedSettings ?? controlSettings(job);
    if (!active.mergedSettings && job.items?.length) settings.items = job.items;
    if (!active.mergedSettings && job.confirmTerminal !== undefined) settings.confirmTerminal = job.confirmTerminal;
    return Object.keys(settings).length ? [settings] : [];
  }

  private linkParent(job: Job): void {
    if (job.sessionId && job.parentSessionId) this.store.setSessionParent(job.sessionId, job.parentSessionId);
  }

  private finish(job: Job, state: JobState, exitCode: number, error?: string, members?: Job[]): void {
    Object.assign(job, { state, exitCode, endedAt: new Date().toISOString(), error, retry: undefined });
    const completedMembers = members ?? this.active.get(job.id)?.mergedJobs ?? [];
    for (const finished of [job, ...completedMembers]) {
      this.store.adoptParent(finished);
      if (this.superseded.delete(finished.id) && state === "cancelled") finished.parentReportState = "handled";
    }
    if (job.parentSessionId && state === "cancelled" && job.endedAt && this.store.parentCancelledJob(job.id, job.parentSessionId, job.endedAt)) {
      job.parentReportState = "handled";
    } else if (job.parentSessionId && !job.reportForJobId && !job.parentReportState) job.parentReportState = "pending";
    for (const member of completedMembers) {
      if (member.parentSessionId && state === "cancelled" && member.endedAt && this.store.parentCancelledJob(member.id, member.parentSessionId, member.endedAt)) member.parentReportState = "handled";
      else if (member.parentSessionId && !member.parentReportState) member.parentReportState = "pending";
    }
    this.saveRunningJob(job, completedMembers);
    this.reportFinishedJob(job);
    for (const member of completedMembers) this.reportFinishedJob(member);
  }

  private reportFinishedJob(job: Job): void {
    const current = this.store.getJob(job.id);
    if (!current || !["completed", "failed", "cancelled"].includes(current.state) || !current.endedAt ||
      !current.parentSessionId || current.reportForJobId || current.parentReportState && !["pending", "reminder"].includes(current.parentReportState)) return;
    const parent = this.store.sessions.get(current.parentSessionId);
    if (parent?.machine !== this.machine && !current.parentSessionId.startsWith(`${this.machine}:`)) return;

    // Reconcile a persisted report input before re-evaluating the elapsed-time window.
    const existing = this.store.jobReportFor(current.id);
    if (existing) {
      this.store.markJobReport(current.id, "direct", existing.id);
      return;
    }
    const createdAt = Date.parse(current.createdAt), endedAt = Date.parse(current.endedAt);
    const directWindow = this.settings.directReportMinutes * 60_000;
    if (!Number.isFinite(createdAt) || !Number.isFinite(endedAt) || endedAt - createdAt > directWindow) {
      this.store.markJobReport(current.id, "reminder");
      return;
    }
    if (!parent || parent.staleReason === "cached" || !["codex", "claude"].includes(parent.kind)) {
      this.store.markJobReport(current.id, "reminder");
      return;
    }
    // Never inject automatically into a session still held by an interactive terminal.
    if (parent.terminal?.state === "open") {
      current.parentReportWaitForTerminalClose = true;
      this.store.saveJob(current);
      this.store.markJobReport(current.id, "reminder");
      return;
    }

    // reportForJobId is persisted with the report job before the source marker, so recovery can reconcile it.
    const finalText = current.finalText ?? current.error ?? "(no final text)";
    const limit = 1600;
    const excerpt = finalText.length > limit ? `${finalText.slice(0, limit)}\n[truncated; call get_job for the rest]` : finalText;
    const childSession = current.sessionId ?? "unavailable (agy jobs do not create sessions)";
    const contextInstruction = current.sessionId ? ` Call get_resume_context with id ${current.sessionId} for its conversation context.` : " This agy job has no child session context.";
    const prompt = `A delegated hub job finished. Job id: ${current.id}. Child sessionId: ${childSession}. State: ${current.state}. Exit code: ${current.exitCode ?? "unknown"}. finalText: ${excerpt}\nCall get_job with id ${current.id} for the full result.${contextInstruction}`;
    let report: Job;
    try { report = this.dispatch({ sessionId: parent.sessionId, prompt }, false, undefined, undefined, current.id); }
    catch {
      // Keep the completion visible for recovery if the parent session is temporarily unavailable.
      this.store.markJobReport(current.id, "reminder");
      return;
    }
    // Do not replace a concurrent get_job read marker with a delivery marker.
    if (this.store.getJob(current.id)?.parentReportState !== "read") this.store.markJobReport(current.id, "direct", report.id);
    this.pump();
  }

  private async runAction(job: Job, nativeId: string | undefined): Promise<TurnHandle> {
    const control = this.control(job.kind);
    if (!nativeId || !control.action) throw new ControlError("unavailable", "Session actions unavailable");
    const result = await control.action(nativeId, job.action!, job.actionArgs);
    return { nativeId: result.nativeId ?? nativeId, done: result.done ?? Promise.resolve({ outcome: "completed" }) };
  }

  private expediteRetry(job: Job, members?: Job[]): void {
    const now = Date.now();
    if (Date.parse(job.retry!.nextRetryAt) <= now) return;
    job.retry = { ...job.retry!, nextRetryAt: new Date(now).toISOString() };
    this.saveRunningJob(job, members);
  }

  private async waitForRetry(job: Job, active: ActiveJob): Promise<void> {
    const expedited = new AbortController();
    const signal = AbortSignal.any([active.controller.signal, expedited.signal]);
    active.retryNow = () => {
      expedited.abort();
      this.expediteRetry(job);
    };
    try {
      this.saveRunningJob(job);
      await delay(Math.max(0, Date.parse(job.retry!.nextRetryAt) - Date.now()), undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      active.retryNow = undefined;
    }
  }

  private async run(job: Job, active: ActiveJob): Promise<void> {
    const signal = active.controller.signal;
    if (!job.retry) {
      job.state = "running";
      job.startedAt = new Date().toISOString();
      this.saveRunningJob(job);
    }
    try {
      while (!signal.aborted) {
        if (job.retry) {
          active.ready.resolve();
          await this.waitForRetry(job, active);
          if (signal.aborted) break;
          job.retry = undefined;
          job.error = undefined;
        }
        active.ready = Promise.withResolvers<void>();
        const continuing = job.attempts > 0;
        job.attempts++;
        this.saveRunningJob(job);
        const driver = job.kind === "agy" ? this.agy : this.control(job.kind);
        active.driver = driver;
        const meta = job.sessionId && this.store.source(job.kind)?.refreshTerminal
          ? await this.checkTerminal(job.sessionId, active.mergedSettings?.confirmTerminal ?? job.confirmTerminal)
          : job.sessionId && !active.nativeId
          ? continuing ? await this.readySession(job.sessionId) : this.session(job.sessionId)
          : undefined;
        const nativeId = active.nativeId ?? meta?.nativeId;
        const handle = job.action ? await this.runAction(job, nativeId)
          : nativeId && job.kind !== "agy"
          ? await this.control(job.kind).send(nativeId, continuing ? continuationPrompt : active.mergedPrompt ?? job.prompt, ...this.turnPolicy(job, active))
          : await driver.start({ cwd: job.cwd!, prompt: job.prompt, model: job.model, effort: job.effort,
            ...(job.items ? { items: job.items } : {}), ...(job.tag?.trim() ? {} : { generateTitle: true }), ...(job.permissionMode ? { permissionMode: job.permissionMode } : {}),
            ...(job.profile ? { profile: job.profile } : {}),
            ...(job.approvalPolicy !== undefined ? { approvalPolicy: job.approvalPolicy } : {}),
            ...(job.sandbox !== undefined ? { sandbox: job.sandbox } : {}) });
        active.nativeId = handle.nativeId;
        active.effectiveSettings = undefined;
        active.inputRejected = false;
        active.turnRunning = true;
        active.interrupted = false;
        this.store.acceptCodexResultContinuation(job.id);
        for (const merged of active.mergedJobs ?? []) this.store.acceptCodexResultContinuation(merged.id);
        active.ready.resolve();
        if (job.kind !== "agy") {
          if (job.sessionId && handle.nativeId !== nativeId) job.parentSessionId = job.sessionId;
          job.sessionId = `${this.machine}:${job.kind}:${handle.nativeId}`;
          active.sessionIds.add(job.sessionId);
          this.linkParent(job);
          this.saveRunningJob(job);
        }
        // Cancellation must also release a driver whose done promise waits for process exit.
        this.pump();
        const result = await waitForTurn(handle.done, signal);
        if (!signal.aborted) active.turnRunning = false;
        await active.forwarding;
        await active.recalling?.catch(() => {});
        await active.interruption?.catch(() => {});
        if (signal.aborted) break;
        job.finalText = result.finalText;
        if (result.outcome === "completed") { this.finish(job, "completed", 0); return; }
        // Interrupted from outside the job (session interrupt route, UI or the agent's own client).
        if (result.outcome === "interrupted") { this.finish(job, "cancelled", 130, result.error); return; }
        if (result.quota) { this.finish(job, "failed", 75, result.error ?? "Quota exceeded"); return; }
        if (!result.transient || job.action) { this.finish(job, "failed", 1, result.error ?? "Turn interrupted or failed"); return; }
        if (job.attempts > this.settings.retry) { this.finish(job, "failed", 75, result.error ?? "Retries exhausted"); return; }
        const wait = this.retryDelays[Math.min(job.attempts - 1, this.retryDelays.length - 1)]!;
        job.error = result.error;
        job.retry = {
          attempt: job.attempts,
          maxAttempts: this.settings.retry,
          nextRetryAt: new Date(Date.now() + wait).toISOString(),
          lastError: result.error ?? "Turn interrupted or failed",
        };
      }
    } catch (error) {
      if (!active.nativeId) active.admissionError = error instanceof ControlError ? error : new ControlError("unavailable", error instanceof Error ? error.message : String(error));
      active.ready.resolve();
      if (!signal.aborted) { this.finish(job, "failed", 1, error instanceof Error ? error.message : String(error)); return; }
    }
    if (active.suspendRetry) return;
    let error: string | undefined;
    try { if (active.nativeId && active.turnRunning && !active.interrupted) await active.driver?.interrupt(active.nativeId); }
    catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
    this.finish(job, "cancelled", 130, error);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribeSessions?.();
    this.unsubscribeLateParents?.();
    for (const active of this.active.values()) {
      if (active.retryNow && !active.controller.signal.aborted) active.suspendRetry = true;
      active.controller.abort();
    }
    await Promise.allSettled([...this.active.values()].map(active => active.task));
  }
}
