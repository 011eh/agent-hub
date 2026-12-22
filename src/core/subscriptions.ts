import { randomUUID } from "node:crypto";
import { ControlError, type Job, type JobState, type SessionMeta, type TaskSubscription } from "../model/index.ts";
import { sessionBusy, type JobRunner } from "./jobs.ts";
import type { HubStore } from "./store.ts";

const POLL_MS = 5000;
/** A session between two turns looks idle for a moment, so it must stay quiet this long to count as finished. */
const QUIET_MS = 5000;
const REPORT_TEXT = 1600;
const ended = (state: JobState) => state === "completed" || state === "failed" || state === "cancelled";

type Outcome = { state: JobState; code: number; endedAt: string; job?: Job };
type Runner = Pick<JobRunner, "dispatch" | "directReportMinutes">;

/**
 * Tells a session about work it did not start. A subscription is separate from the parent link: it neither moves the
 * target nor changes how the parent hears about it, and it reports once.
 */
export class TaskSubscriptions {
  private store: HubStore;
  private runner: Runner;
  private machine: string;
  private now: () => number;
  private quietSince = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;
  private pending: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(store: HubStore, runner: Runner, machine: string, now = Date.now) {
    this.store = store;
    this.runner = runner;
    this.machine = machine;
    this.now = now;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => { void this.refresh().catch(console.error); }, POLL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.pending;
  }

  /** `id` is a hub job id or a full local session id. Work that already ended is reported back instead of recorded. */
  subscribe(subscriberId: string, id: string): { subscription?: TaskSubscription; targetKind: "job" | "session"; state: JobState } {
    if (!this.reachable(this.store.sessions.get(subscriberId))) throw new ControlError("invalid", "The subscriber must be a local Claude or Codex session");
    const job = this.store.getJob(id);
    const session = this.store.sessions.get(id);
    if (!job && !session) throw new ControlError("not_found", "No local job or session has this id");
    if ((job?.sessionId ?? session?.sessionId) === subscriberId) throw new ControlError("invalid", "A session cannot subscribe to itself");
    const targetKind = job ? "job" : "session";
    if (job ? ended(job.state) : !this.working(session!)) return { targetKind, state: job?.state ?? this.sessionOutcome(session!) };
    // Subscribing again restarts the window instead of adding a second report.
    const previous = this.store.subscriptions("pending").find(item => item.subscriberId === subscriberId && item.targetId === id);
    const subscription: TaskSubscription = { id: previous?.id ?? `sub-${randomUUID()}`, subscriberId, targetKind, targetId: id,
      createdAt: new Date(this.now()).toISOString(), state: "pending" };
    this.quietSince.delete(subscription.id);
    this.store.saveSubscription(subscription);
    return { subscription, targetKind, state: job?.state ?? "running" };
  }

  refresh(): Promise<void> {
    const next = this.pending.then(async () => {
      for (const subscription of this.store.subscriptions("pending")) {
        if (this.stopped) return;
        const outcome = this.outcome(subscription);
        if (outcome) await this.report(subscription, outcome);
      }
      for (const subscription of this.store.subscriptions("reminder")) {
        if (this.stopped) return;
        if (!subscription.waitForTerminalClose || this.store.sessions.get(subscription.subscriberId)?.terminal?.state !== "closed") continue;
        await this.report(subscription, { state: subscription.outcome!, code: subscription.code!, endedAt: subscription.endedAt! });
      }
    });
    this.pending = next.catch(() => {});
    return next;
  }

  private reachable(meta?: SessionMeta): meta is SessionMeta {
    return !!meta && meta.machine === this.machine && meta.staleReason !== "cached" && ["claude", "codex"].includes(meta.kind);
  }

  /** Background shells are ignored: a development server would keep the session "working" forever. */
  private working(meta: SessionMeta): boolean {
    const active = (job: Job) => !ended(job.state);
    return sessionBusy(meta) || !!meta.tasks?.some(task => task.status === "running" && task.kind !== "shell")
      || this.store.listSessionJobs(meta.sessionId).some(active) || this.store.listChildJobs(meta.sessionId).some(active);
  }

  private sessionOutcome(meta: SessionMeta): JobState {
    return meta.status === "error" || meta.lastTurnMarker === "error" ? "failed" : meta.lastTurnMarker === "interrupted" ? "cancelled" : "completed";
  }

  private outcome(subscription: TaskSubscription): Outcome | undefined {
    if (subscription.targetKind === "job") {
      const job = this.store.getJob(subscription.targetId);
      if (!job || !ended(job.state) || !job.endedAt) return;
      return { state: job.state, code: job.exitCode ?? 1, endedAt: job.endedAt, job };
    }
    const meta = this.store.sessions.get(subscription.targetId);
    // After a hub restart the source first has to confirm the session.
    if (!meta || meta.staleReason === "cached" || this.working(meta)) { this.quietSince.delete(subscription.id); return; }
    const since = this.quietSince.get(subscription.id) ?? this.now();
    this.quietSince.set(subscription.id, since);
    if (this.now() - since < QUIET_MS) return;
    this.quietSince.delete(subscription.id);
    const marker = Date.parse(meta.lastTurnMarkerAt ?? "");
    const state = this.sessionOutcome(meta);
    return { state, code: state === "completed" ? 0 : state === "cancelled" ? 130 : 1,
      endedAt: new Date(marker >= Date.parse(subscription.createdAt) ? marker : since).toISOString(),
      job: this.store.listSessionJobs(meta.sessionId).find(job => job.endedAt && job.endedAt >= subscription.createdAt) };
  }

  private async report(subscription: TaskSubscription, { state, code, endedAt, job }: Outcome): Promise<void> {
    const { id, subscriberId } = subscription;
    const text = await this.finalText(subscription);
    // The result may have been read or dismissed, or the subscription renewed, while the text was loaded.
    const current = this.store.getSubscription(id);
    if (!current || current.state !== subscription.state || current.createdAt !== subscription.createdAt) return;
    const save = (changes: Partial<TaskSubscription>) => this.store.saveSubscription({ ...current, outcome: state, code, endedAt, waitForTerminalClose: undefined, ...changes });

    // A parent that subscribed to its own child must not hear about it twice.
    const own = job?.parentSessionId === subscriberId ? job.parentReportState : undefined;
    if (own && own !== "pending" && own !== "reminder") { save({ state: "handled" }); return; }
    const remind = (waitForTerminalClose?: boolean) => save(own === "reminder" ? { state: "handled" } : { state: "reminder", waitForTerminalClose });

    if (Date.parse(endedAt) - Date.parse(current.createdAt) > this.runner.directReportMinutes * 60_000) { remind(); return; }
    const subscriber = this.store.sessions.get(subscriberId);
    if (!this.reachable(subscriber)) { remind(); return; }
    // Never inject automatically into a session still held by an interactive terminal.
    if (subscriber.terminal?.state === "open") { remind(true); return; }

    // The id is stored with the queued report, so a restart between the two writes does not send it twice.
    const clientRequestId = `subscription-${id}-${Date.parse(current.createdAt)}`;
    let report = this.store.jobByClientRequestId(clientRequestId);
    if (!report) {
      const target = current.targetKind === "job" ? `Job id: ${current.targetId}` : `Session id: ${current.targetId}`;
      const excerpt = text.length > REPORT_TEXT ? `${text.slice(0, REPORT_TEXT)}\n[truncated]` : text;
      const read = current.targetKind === "job" ? `Call get_job with id ${current.targetId} for the full result.`
        : `Call get_resume_context with id ${current.targetId} for its conversation context.`;
      try { report = this.runner.dispatch({ sessionId: subscriberId, clientRequestId, prompt: `Work you subscribed to finished. ${target}. State: ${state}. finalText: ${excerpt}\n${read}` }); }
      catch { remind(); return; }
    }
    save({ state: "direct", reportJobId: report.id });
    if (own === "reminder") this.store.markJobReport(job!.id, "handled", report.id);
  }

  private async finalText({ targetKind, targetId }: TaskSubscription): Promise<string> {
    if (targetKind === "job") {
      const job = this.store.getJob(targetId);
      return job?.finalText ?? job?.error ?? "(no final text)";
    }
    const page = await this.store.readTail(targetId, 200).catch(() => undefined);
    const reply = page?.items.findLast(event => event.type === "message" && event.role === "assistant" && !!event.text.trim());
    return reply?.type === "message" ? reply.text : this.store.sessions.get(targetId)?.lastError?.message ?? "(no final text)";
  }
}
