import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ControlError, type Job, type SessionMeta, type UncollectedCodexResult } from "../model/index.ts";
import type { HubStore } from "./store.ts";
import type { JobRunner } from "./jobs.ts";
import { validCodexJobId } from "./session-links.ts";

export const defaultCodexJobsDirectory = () => join(homedir(), ".agent-state", "codex-run", "jobs");
export const defaultCodexResultCommand = 'node "$HOME/.claude/skills/cli-agents/scripts/codex-run.mjs" --wait';
const GRACE_MS = 30_000;
const wrapperIds = (results: UncollectedCodexResult[]) => results.filter(result => !result.source || result.source === "wrapper").map(result => result.job);

/** Reads only wrapper jobs identified by explicit local session links. */
export class CodexResultNotices {
  private store: HubStore;
  private machine: string;
  private directory: string;
  private codexResultCommand: () => string;
  private now: () => number;
  private results = new Map<string, UncollectedCodexResult[]>();
  private missing = new Set<string>();
  private directoryIdentity?: string;
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private sessionUpdates = new Set<string>();
  private pending = Promise.resolve();
  private actions = new Map<string, Promise<unknown>>();

  constructor(store: HubStore, machine: string, directory = defaultCodexJobsDirectory(), now = Date.now,
    codexResultCommand: string | (() => string) = defaultCodexResultCommand) {
    this.store = store;
    this.machine = machine;
    this.directory = directory;
    this.now = now;
    this.codexResultCommand = typeof codexResultCommand === "function" ? codexResultCommand : () => codexResultCommand;
  }

  async start(): Promise<void> {
    if (this.timer) return;
    this.unsubscribe = this.store.subscribeSessions(meta => {
      if (!this.results.has(meta.sessionId) && !meta.uncollectedCodexResults || this.sessionUpdates.has(meta.sessionId)) return;
      this.sessionUpdates.add(meta.sessionId);
      queueMicrotask(() => {
        if (this.sessionUpdates.delete(meta.sessionId)) this.publish(meta.sessionId);
      });
    });
    await this.refresh();
    this.timer = setInterval(() => { void this.refresh().catch(console.error); }, 5000);
    this.timer.unref();
  }

  refresh(): Promise<void> {
    const next = this.pending.then(async () => {
      const results = new Map<string, UncollectedCodexResult[]>();
      const links = this.store.knownCodexResultLinks();
      const directory = links.length ? await stat(this.directory).catch(() => undefined) : undefined;
      const identity = directory ? `${directory.ino}:${directory.birthtimeMs}:${directory.mtimeMs}` : undefined;
      if (identity !== this.directoryIdentity) {
        this.missing.clear();
        this.directoryIdentity = identity;
      }
      for (const link of links) {
        const parent = this.store.sessions.get(link.parentId);
        if (!directory?.isDirectory() || this.missing.has(link.job) || !this.localParent(parent) || this.store.codexResultHandled(link.job)) continue;
        const result = await this.readResult(link.job);
        if (!result) continue;
        const parentResults = results.get(link.parentId) ?? [];
        parentResults.push({ ...result, ...(link.tag ? { tag: link.tag } : {}), ...(link.nativeId ? { nativeId: link.nativeId } : {}) });
        results.set(link.parentId, parentResults);
      }
      for (const job of this.store.jobResultReminders()) {
        if (!job.parentSessionId || !job.endedAt) continue;
        const parent = this.store.sessions.get(job.parentSessionId);
        if (!this.localHubParent(parent)) continue;
        const parentResults = results.get(job.parentSessionId) ?? [];
        const nativeId = job.sessionId ? this.store.sessions.get(job.sessionId)?.nativeId : undefined;
        parentResults.push({ job: job.id, code: job.exitCode ?? 1, finished: Date.parse(job.endedAt), source: "hub",
          state: job.state, ...(job.sessionId ? { sessionId: job.sessionId } : {}), ...(nativeId ? { nativeId } : {}),
          ...(job.tag ? { tag: job.tag } : {}) });
        results.set(job.parentSessionId, parentResults);
      }
      for (const item of this.store.subscriptions("reminder")) {
        if (!this.localHubParent(this.store.sessions.get(item.subscriberId))) continue;
        const sessionId = item.targetKind === "session" ? item.targetId : this.store.getJob(item.targetId)?.sessionId;
        const target = sessionId ? this.store.sessions.get(sessionId) : undefined;
        const tag = target?.title ?? this.store.getJob(item.targetId)?.tag;
        const entries = results.get(item.subscriberId) ?? [];
        entries.push({ job: item.id, code: item.code ?? 1, finished: Date.parse(item.endedAt!), source: "subscription", state: item.outcome,
          ...(sessionId ? { sessionId } : {}), ...(target ? { nativeId: target.nativeId } : {}), ...(tag ? { tag } : {}) });
        results.set(item.subscriberId, entries);
      }
      const parentIds = new Set([...this.results.keys(), ...results.keys()]);
      this.results = results;
      for (const id of parentIds) this.publish(id);
    });
    this.pending = next.catch(() => {});
    return next;
  }

  private localParent(meta?: SessionMeta): meta is SessionMeta {
    return !!meta && meta.kind === "claude" && meta.machine === this.machine && meta.staleReason !== "cached";
  }

  private localHubParent(meta?: SessionMeta): meta is SessionMeta {
    return !!meta && ["claude", "codex"].includes(meta.kind) && meta.machine === this.machine && meta.staleReason !== "cached";
  }

  private eligible(meta: SessionMeta, result: UncollectedCodexResult): boolean {
    if (result.source === "hub") return this.localHubParent(meta) && this.store.getJob(result.job)?.parentReportState === "reminder";
    if (result.source === "subscription") return this.localHubParent(meta) && this.store.getSubscription(result.job)?.state === "reminder";
    return this.localParent(meta) && !["running", "compacting", "waiting_approval"].includes(meta.status)
      && this.now() - result.finished > GRACE_MS
      && ![meta.lastTurnStartedAt, meta.lastPromptAt].some(at => at && Date.parse(at) > result.finished)
      && !this.store.codexResultHandled(result.job);
  }

  private async readResult(job: string): Promise<UncollectedCodexResult | undefined> {
    if (!validCodexJobId(job)) return;
    let file;
    try {
      file = await open(join(this.directory, job, "result.json"), "r");
      const info = await file.stat();
      if (!info.isFile() || info.size > 4096) return;
      const value = JSON.parse(await file.readFile("utf8")) as Record<string, unknown>;
      if (!value || !Number.isSafeInteger(value.code) || value.code === 130 || !Number.isSafeInteger(value.finished) || (value.finished as number) <= 0) return;
      return { job, code: value.code as number, finished: value.finished as number };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !await stat(join(this.directory, job)).catch(() => undefined)) this.missing.add(job);
      return;
    }
    finally { await file?.close().catch(() => {}); }
  }

  private publish(sessionId: string): void {
    const meta = this.store.sessions.get(sessionId);
    if (!meta) return;
    const hubResult = [...this.results.get(sessionId) ?? [], ...meta?.uncollectedCodexResults ?? []].some(result => result.source === "hub" || result.source === "subscription");
    if (hubResult ? !this.localHubParent(meta) : !this.localParent(meta)) return;
    if (!this.results.has(sessionId) && !meta.uncollectedCodexResults) return;
    const eligible = (this.results.get(sessionId) ?? []).filter(result => this.eligible(meta, result));
    eligible.sort((a, b) => a.finished - b.finished || a.job.localeCompare(b.job));
    this.store.setUncollectedCodexResults(sessionId, eligible);
  }

  private subscriptionLine(result: UncollectedCodexResult): string {
    const { targetKind, targetId } = this.store.getSubscription(result.job)!;
    return `- Subscribed ${targetKind} ${targetId} (${result.state}): call AgentHub ${targetKind === "job" ? "get_job" : "get_resume_context"} with id "${targetId}" to collect its result.`;
  }

  private mark(result: UncollectedCodexResult, state: "handled" | "dismissed", reportJobId?: string): void {
    if (result.source === "hub") this.store.markJobReport(result.job, state, reportJobId);
    const subscription = result.source === "subscription" ? this.store.getSubscription(result.job) : undefined;
    if (subscription) this.store.saveSubscription({ ...subscription, state, ...(reportJobId ? { reportJobId } : {}) });
  }

  act(sessionId: string, action: "continue" | "dismiss", input: unknown,
    runner: Pick<JobRunner, "dispatchCodexResultContinuation"> & Partial<Pick<JobRunner, "dispatchChecked">>): Promise<Job | { handled: true }> {
    const previous = this.actions.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new ControlError("invalid", "Result action must be a JSON object");
      const body = input as Record<string, unknown>;
      if (!Array.isArray(body.jobs) || !body.jobs.length || body.jobs.some(job => !validCodexJobId(job))) throw new ControlError("invalid", "jobs must contain Codex job ids");
      if (body.confirmTerminal !== undefined && typeof body.confirmTerminal !== "boolean") throw new ControlError("invalid", "confirmTerminal must be boolean");
      const meta = this.store.sessions.get(sessionId);
      if (!this.localHubParent(meta)) throw new ControlError("not_found", "Parent session not found");
      await this.refresh();
      const requested = new Set(body.jobs as string[]);
      const results = (this.store.sessions.get(sessionId)?.uncollectedCodexResults ?? []).filter(result => requested.has(result.job));
      if (!results.length) return { handled: true } as const;
      let dispatched: Job | undefined;
      if (action === "continue") {
        const lines = results.map(result => result.source === "subscription" ? this.subscriptionLine(result) : result.source === "hub"          ? `- AgentHub child job ${result.job} (${result.state ?? (result.code === 0 ? "completed" : "failed")}, exit code ${result.code}, child session ${result.sessionId ?? "unknown"}): call AgentHub get_job with id "${result.job}" to collect its result.`
          : `- Wrapper Codex job ${result.job} (${result.code === 0 ? "success" : `failure, exit code ${result.code}`}): ${this.codexResultCommand()} ${result.job}`);
        try {
          const input = { sessionId, prompt: `The following delegated jobs finished and their results remain uncollected. Collect each result as instructed, then continue the original task.\n${lines.join("\n")}`, ...(body.confirmTerminal === true ? { confirmTerminal: true } : {}) };
          const wrapperJobs = wrapperIds(results);
          if (wrapperJobs.length) dispatched = await runner.dispatchCodexResultContinuation(input, wrapperJobs);
          else if (runner.dispatchChecked) dispatched = await runner.dispatchChecked(input);
          else throw new ControlError("unavailable", "Hub job continuation is unavailable");
        } catch (error) {
          await this.refresh();
          throw error;
        }
        for (const result of results) this.mark(result, "handled", dispatched.id);
      }
      if (action === "dismiss") {
        const wrapperJobs = wrapperIds(results);
        if (wrapperJobs.length) this.store.dismissCodexResults(wrapperJobs);
        for (const result of results) this.mark(result, "dismissed");
      }
      this.publish(sessionId);
      return dispatched ?? { handled: true } as const;
    });
    this.actions.set(sessionId, next);
    void next.finally(() => { if (this.actions.get(sessionId) === next) this.actions.delete(sessionId); }).catch(() => {});
    return next;
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.sessionUpdates.clear();
    await this.pending;
    await Promise.allSettled(this.actions.values());
  }
}
