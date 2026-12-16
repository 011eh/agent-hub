import { useSyncExternalStore } from "react";
import type { Job, SessionMeta } from "./model.ts";
import { isSuccessfulCompletion } from "./completionAcknowledgment.ts";
import { delegationChildren, isActiveDescendant } from "./delegatedActivity.ts";
import { delegatedDescendants } from "./sessionGrouping.ts";
import { readPreference, savePreference } from "./utils.ts";

let enabled = readPreference<unknown>("soundReminders", false) === true;
const listeners = new Set<() => void>();
let audio: AudioContext | undefined;
type SoundReminderKind = "approval" | "completion";
let queuedReminders: SoundReminderKind[] = [];
let remindersInBurst = 0;
let reminderTimer: ReturnType<typeof setTimeout> | undefined;
const maxReminderBurst = 3;
const reminderSpacingMs = 400;
const chimeGain = { approval: 1, completion: 0.5 };

async function activateAudio(): Promise<boolean> {
  try {
    if (!audio || audio.state === "closed") {
      audio = new window.AudioContext();
    }
    if (audio.state !== "running") await audio.resume();
    return audio.state === "running";
  } catch {
    return false;
  }
}

function onGesture() {
  if (enabled && audio?.state !== "running") void activateAudio();
}
function updateEnabled(value: boolean) {
  enabled = value;
  if (!enabled) {
    clearTimeout(reminderTimer);
    reminderTimer = undefined;
    queuedReminders = [];
    remindersInBurst = 0;
  }
  window.removeEventListener("click", onGesture, true);
  window.removeEventListener("keydown", onGesture, true);
  if (enabled) {
    window.addEventListener("click", onGesture, true);
    window.addEventListener("keydown", onGesture, true);
  }
  for (const listener of listeners) listener();
}

if (typeof window !== "undefined") {
  updateEnabled(enabled);
  window.addEventListener("storage", event => {
    if (event.key === "hub.soundReminders" || event.key === null)
      updateEnabled(readPreference<unknown>("soundReminders", false) === true);
  });
}

export function setSoundReminders(value: boolean) {
  updateEnabled(value);
  savePreference("soundReminders", value);
  if (value) void activateAudio();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useSoundReminders() {
  return useSyncExternalStore(subscribe, () => enabled);
}

function chime(kind: SoundReminderKind = "completion"): boolean {
  if (!audio || audio.state !== "running") return false;
  try {
    const now = audio.currentTime;
    const frequencies = kind === "approval" ? [784, 988] : [523.25, 659.25];
    for (const [index, frequency] of frequencies.entries()) {
      const start = now + index * 0.14;
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(frequency, start);
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(chimeGain[kind], start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
      oscillator.connect(gain);
      gain.connect(audio.destination);
      oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
      oscillator.start(start);
      oscillator.stop(start + 0.23);
    }
    return true;
  } catch {
    return false;
  }
}

export async function previewSound(kind: SoundReminderKind = "completion"): Promise<boolean> {
  return await activateAudio() && chime(kind);
}

function playQueuedReminder() {
  reminderTimer = undefined;
  if (!enabled || !audio || audio.state !== "running") {
    queuedReminders = [];
    remindersInBurst = 0;
    return;
  }
  if (!queuedReminders.length) {
    remindersInBurst = 0;
    return;
  }
  const kind = queuedReminders.shift()!;
  chime(kind);
  reminderTimer = setTimeout(playQueuedReminder, reminderSpacingMs);
}

export function playSoundReminder(count = 1, kind: SoundReminderKind = "completion") {
  // Drop reminders before unlock. Only unlocked reminders enter the short playback queue.
  if (!enabled || !audio || audio.state !== "running") return;
  if (!reminderTimer && !queuedReminders.length) remindersInBurst = 0;
  const countToQueue = Math.min(maxReminderBurst - remindersInBurst, Math.max(0, Math.trunc(count)));
  remindersInBurst += countToQueue;
  queuedReminders.push(...Array.from({ length: countToQueue }, () => kind));
  if (!reminderTimer) playQueuedReminder();
}

type ObservedSession = {
  meta: SessionMeta;
  approvals: Set<string>;
  completionAt: number;
  completionTurn?: string;
  /** Present while a live completion is pending. An empty list waits only for descendants. */
  pendingCompletionJobs?: string[];
  connection: number;
  machineEpoch: number;
};
const turnStart = (meta: SessionMeta) => meta.lastTurnStartedAt ?? meta.lastPromptAt;
const anonymousApprovalWait = (meta: SessionMeta | undefined) => meta?.status === "waiting_approval" &&
  !meta.pendingApprovals?.length && !meta.pendingAsyncQuestion;
const peerRecoveryWindowMs = 10_000;

/** REST snapshots seed deduplication. Only future global catalog deltas can alert. */
export class SessionSoundReminders {
  private sessions = new Map<string, ObservedSession>();
  private machines = new Map<string, { online: boolean; epoch: number; recoveredUntil: number }>();
  private activeJobsBySession = new Map<string, string[]>();
  private since = Date.now();
  private connection = 0;

  subscribed(reconnect: boolean) {
    this.since = Date.now();
    if (reconnect) this.connection++;
  }

  observeMachine(name: string, online: boolean) {
    const previous = this.machines.get(name);
    const recovered = previous?.online === false && online;
    const epoch = (previous?.epoch ?? 0) + Number(recovered);
    const recoveredUntil = !online ? 0 : recovered ? Date.now() + peerRecoveryWindowMs : previous?.recoveredUntil ?? 0;
    this.machines.set(name, { online, epoch, recoveredUntil });
  }

  snapshot(sessions: SessionMeta[], machines: { name: string; online: boolean }[] = [], jobs: Job[] = []) {
    for (const machine of machines) this.observeMachine(machine.name, machine.online);
    for (const meta of sessions) this.observe(meta, false);
    const ids = new Set(sessions.map(meta => meta.sessionId));
    for (const id of this.sessions.keys()) if (!ids.has(id)) this.sessions.delete(id);
    this.updateJobs(jobs, false);
  }

  /** Returns completion reminders unblocked by the latest job updates. */
  updateJobs(jobs: Job[], live = true): number {
    const jobsById = new Map(jobs.map(job => [job.id, job]));
    this.activeJobsBySession.clear();
    for (const job of jobs) {
      if (!job.sessionId || job.state !== "queued" && job.state !== "running") continue;
      const ids = this.activeJobsBySession.get(job.sessionId) ?? [];
      ids.push(job.id);
      this.activeJobsBySession.set(job.sessionId, ids);
    }

    let reminders = 0;
    for (const [sessionId, state] of this.sessions) {
      const pending = state.pendingCompletionJobs;
      if (!pending) continue;
      const activeJobs = this.activeJobsBySession.get(sessionId);
      if (activeJobs) {
        if (!pending.length) state.pendingCompletionJobs = activeJobs;
        continue;
      }
      if (!pending.length) continue;
      if (!live || !pending.every(id => jobsById.get(id)?.state === "completed")) {
        delete state.pendingCompletionJobs;
        continue;
      }
      state.pendingCompletionJobs = [];
      if (this.releaseCompletion(state)) reminders++;
    }
    return reminders;
  }

  /** Only the first update that clears both blockers can consume the live marker. */
  private releaseCompletion(state: ObservedSession): boolean {
    if (!state.pendingCompletionJobs) return false;
    const { meta } = state;
    if (state.connection !== this.connection || state.machineEpoch !== (this.machines.get(meta.machine)?.epoch ?? 0)) {
      delete state.pendingCompletionJobs;
      return false;
    }
    if (state.pendingCompletionJobs.length) return false;
    const children = delegationChildren(Array.from(this.sessions.values(), session => session.meta));
    const descendants = delegatedDescendants(meta, children).filter(isActiveDescendant);
    if (!isSuccessfulCompletion(meta, [], descendants)) return false;
    delete state.pendingCompletionJobs;
    return true;
  }

  /** A child can finish without another delta for the parent. Only its top-level ancestor can chime. */
  private releaseParent(meta: SessionMeta, live: boolean): boolean {
    const visited = new Set([meta.sessionId]);
    let parentId = meta.parentSessionId;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = this.sessions.get(parentId);
      if (!parent || parent.meta.machine !== meta.machine) return false;
      if (parent.pendingCompletionJobs) {
        if (live) return this.releaseCompletion(parent);
        delete parent.pendingCompletionJobs;
        return false;
      }
      parentId = parent.meta.parentSessionId;
    }
    return false;
  }

  observe(meta: SessionMeta, live = true): boolean {
    return this.observeKind(meta, live) !== false;
  }

  observeKind(meta: SessionMeta, live = true): SoundReminderKind | false {
    const state = this.sessions.get(meta.sessionId) ??
      (meta.previousSessionId ? this.sessions.get(meta.previousSessionId) : undefined);
    const previous = state?.meta;
    if (previous?.staleReason === "cached" || meta.staleReason === "cached") live = false;
    const sameConnection = state?.connection === this.connection;
    const machine = this.machines.get(meta.machine);
    const machineEpoch = machine?.epoch ?? 0;
    const recoveredBaseline = !!state && state.machineEpoch !== machineEpoch && Date.now() <= (machine?.recoveredUntil ?? 0);
    const previousStart = previous && turnStart(previous);
    const start = turnStart(meta);
    // A peer's clock can lag the browser. Compare live progress with that peer's own baseline.
    const previousAt = sameConnection ? Date.parse(previous?.updatedAt ?? previousStart ?? "") : NaN;
    const fresh = (at: number) => at >= this.since || at >= previousAt;
    const changedTurn = previousStart && start && previousStart !== start;
    const approvals = state && !changedTurn ? state.approvals : new Set<string>();
    const waiting = meta.status === "waiting_approval";
    const enteredWait = waiting && previous?.status !== "waiting_approval";
    const enrichedWait = anonymousApprovalWait(previous);
    const requests = meta.pendingApprovals?.filter(request => !request.questions) ?? [];
    const newApproval = requests.some(approval => {
      const at = Date.parse(approval.at);
      return !approvals.has(approval.requestId) && fresh(at) &&
        (!enrichedWait || at > Date.parse(previous?.updatedAt ?? ""));
    });
    for (const approval of requests) approvals.add(approval.requestId);
    const anonymousWait = enteredWait && anonymousApprovalWait(meta) &&
      (meta.updatedAt ? fresh(Date.parse(meta.updatedAt)) : sameConnection);

    const completionAt = meta.lastTurnMarker === "completed" ? Date.parse(meta.lastTurnMarkerAt ?? "") : 0;
    const newCompletion = fresh(completionAt) && completionAt > (state?.completionAt ?? 0) &&
      (!start || completionAt >= Date.parse(start)) &&
      (!start || start !== state?.completionTurn) &&
      (previous?.lastTurnMarker !== "completed" || start !== previousStart);
    live = live && !recoveredBaseline;
    // A metadata refresh can restamp a still-pending completion within the same turn.
    const sameCompletion = sameConnection && state?.pendingCompletionJobs &&
      state.completionTurn === start && completionAt >= Date.parse(state.meta.lastTurnMarkerAt ?? "");
    const current: ObservedSession = {
      meta, approvals, connection: this.connection,
      completionAt: Math.max(state?.completionAt ?? 0, completionAt || 0),
      completionTurn: completionAt ? start : state?.completionTurn,
      machineEpoch,
    };
    if (live && (newCompletion || sameCompletion) && isSuccessfulCompletion(meta)) {
      current.pendingCompletionJobs = newCompletion ? this.activeJobsBySession.get(meta.sessionId) ?? [] : state?.pendingCompletionJobs;
    }
    this.sessions.set(meta.sessionId, current);

    if (previous?.parentSessionId && isActiveDescendant(previous) && !isActiveDescendant(meta)) {
      if (this.releaseParent(previous, live)) return "completion";
    }
    if (!live || meta.parentSessionId || meta.subagentOf || meta.stale) return false;
    const completed = newCompletion && this.releaseCompletion(current);
    if (newApproval || anonymousWait) return "approval";
    return completed ? "completion" : false;
  }
}
