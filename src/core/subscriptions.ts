import { randomUUID } from "node:crypto";
import { ControlError, type Job, type JobState, type SessionMeta, type TaskSubscription } from "../model/index.ts";
import { sessionBusy, type JobRunner } from "./jobs.ts";
import type { HubStore } from "./store.ts";

const POLL_MS = 5000;
/** 会话在回合之间可能短暂看起来空闲，因此必须保持安静这么久才算结束。 */
const QUIET_MS = 5000;
const REPORT_TEXT = 1600;
const ended = (state: JobState) => state === "completed" || state === "failed" || state === "cancelled";

type Outcome = { state: JobState; code: number; endedAt: string; job?: Job };
type Runner = Pick<JobRunner, "dispatch" | "directReportMinutes">;

/**
 * 向会话告知并非由它启动的工作。订阅独立于父子链接：它既不移动目标，
 * 也不改变父会话获知该工作的方式，并且只报告一次。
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

  /** `id` 是 hub 任务 id 或完整的本地会话 id。已经结束的工作会直接回报结果，而不是创建记录。 */
  subscribe(subscriberId: string, id: string): { subscription?: TaskSubscription; targetKind: "job" | "session"; state: JobState } {
    if (!this.reachable(this.store.sessions.get(subscriberId))) throw new ControlError("invalid", "The subscriber must be a local Claude or Codex session");
    const job = this.store.getJob(id);
    const session = this.store.sessions.get(id);
    if (!job && !session) throw new ControlError("not_found", "No local job or session has this id");
    if ((job?.sessionId ?? session?.sessionId) === subscriberId) throw new ControlError("invalid", "A session cannot subscribe to itself");
    const targetKind = job ? "job" : "session";
    if (job ? ended(job.state) : !this.working(session!)) return { targetKind, state: job?.state ?? this.sessionOutcome(session!) };
    // 再次订阅会重新开始计时窗口，而不是增加第二条报告。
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

  /** 忽略后台 shell：开发服务器会让会话永远处于“工作中”状态。 */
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
    // hub 重启后，来源必须先确认该会话。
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
    // 加载文本期间，结果可能已被读取或忽略，或者订阅已被续订。
    const current = this.store.getSubscription(id);
    if (!current || current.state !== subscription.state || current.createdAt !== subscription.createdAt) return;
    const save = (changes: Partial<TaskSubscription>) => this.store.saveSubscription({ ...current, outcome: state, code, endedAt, waitForTerminalClose: undefined, ...changes });

    // 订阅了自己子会话的父会话不能收到两次通知。
    const own = job?.parentSessionId === subscriberId ? job.parentReportState : undefined;
    if (own && own !== "pending" && own !== "reminder") { save({ state: "handled" }); return; }
    const remind = (waitForTerminalClose?: boolean) => save(own === "reminder" ? { state: "handled" } : { state: "reminder", waitForTerminalClose });

    if (Date.parse(endedAt) - Date.parse(current.createdAt) > this.runner.directReportMinutes * 60_000) { remind(); return; }
    const subscriber = this.store.sessions.get(subscriberId);
    if (!this.reachable(subscriber)) { remind(); return; }
    // 绝不自动向仍被交互式终端持有的会话注入内容。
    if (subscriber.terminal?.state === "open") { remind(true); return; }

    // id 与排队中的报告一起存储，因此两次写入之间即使重启也不会发送两次。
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
