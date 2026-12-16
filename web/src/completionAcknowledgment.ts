import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { Job, SessionMeta } from "./model.ts";
import { acknowledgmentStore } from "./acknowledgmentStore.ts";
import { activeDescendants, delegationChildren, isActiveDescendant, isOwnTurnComplete } from "./delegatedActivity.ts";

export type Completion = Pick<SessionMeta, "sessionId" | "previousSessionId" | "parentSessionId" | "subagentOf" | "status" | "stale" | "lastTurnMarker" | "lastTurnMarkerAt" | "lastPromptAt" | "lastTurnStartedAt" | "tasks" | "pendingAsyncQuestion">;
export type CompletionJob = Pick<Job, "sessionId" | "state">;
type CompletionDescendant = Pick<SessionMeta, "status" | "stale">;
/** A hub restart rebuilds completion times from transcripts, which can differ by a few seconds from the live ones. */
const restampTolerance = 60_000;
/** An unopened completion stops being marked after this long, so old results do not stay lit. */
const completionDotLifetime = 24 * 60 * 60_000;

/** A main result waits for delegated work, background tasks and admitted inputs. */
export function isSuccessfulCompletion(
  session: Completion,
  jobs: readonly CompletionJob[] = [],
  descendants: readonly CompletionDescendant[] = [],
): boolean {
  if (session.parentSessionId || session.subagentOf || !isOwnTurnComplete(session) || descendants.some(isActiveDescendant)) return false;
  const completedAt = Date.parse(session.lastTurnMarkerAt ?? "");
  const startedAt = Date.parse(session.lastTurnStartedAt ?? session.lastPromptAt ?? "");
  if (!Number.isFinite(completedAt) || completedAt < startedAt) return false;
  if (session.tasks?.some(task => task.status === "running" || task.status === "unknown" || Date.parse(task.endedAt ?? "") > completedAt)) return false;
  return !jobs.some(job => job.sessionId === session.sessionId && (job.state === "queued" || job.state === "running"));
}

export function isCompletionExpired(session: Completion, now: number): boolean {
  return Boolean(session.lastTurnMarkerAt) && now - Date.parse(session.lastTurnMarkerAt!) >= completionDotLifetime;
}

export function isCompletionSeen(session: Completion, seenAt: string | undefined): boolean {
  const at = session.lastTurnMarkerAt;
  if (!at || !seenAt) return false;
  const later = Date.parse(at) - Date.parse(seenAt);
  if (later <= 0) return true;
  return later <= restampTolerance && Boolean(session.lastPromptAt) && Date.parse(session.lastPromptAt!) <= Date.parse(seenAt);
}
const acknowledgments = acknowledgmentStore("seenCompletions");
const useSeen = () => useSyncExternalStore(acknowledgments.subscribe, acknowledgments.snapshot);

export function markCompletionSeen(sessionId: string, at: string) {
  acknowledgments.mark([{ sessionId, ts: at }]);
}

export function inheritCompletionAcknowledgment(session: Completion) {
  const at = session.previousSessionId && acknowledgments.snapshot()[session.previousSessionId];
  if (at) markCompletionSeen(session.sessionId, at);
}

/** Whether a top-level session finished recently and the user has not opened it since. */
export function useUnseenCompletion(jobs: readonly CompletionJob[] = [], sessions?: readonly SessionMeta[]) {
  const entries = useSeen();
  const children = useMemo(() => sessions ? delegationChildren(sessions) : undefined, [sessions]);
  return useCallback((session: Completion) => {
    const descendants = children ? activeDescendants(session, children) : undefined;
    const seenAt = entries[session.sessionId] ?? (session.previousSessionId ? entries[session.previousSessionId] : undefined);
    return isSuccessfulCompletion(session, jobs, descendants) && !isCompletionExpired(session, Date.now()) && !isCompletionSeen(session, seenAt);
  }, [children, entries, jobs]);
}

/** Opening a finished conversation in a visible page counts as the user's confirmation. */
export function useAcknowledgeCompletion(
  session: Completion | undefined,
  jobs: readonly CompletionJob[] = [],
  descendants?: readonly CompletionDescendant[],
) {
  const sessionId = session?.sessionId;
  const at = session && isSuccessfulCompletion(session, jobs, descendants) ? session.lastTurnMarkerAt : undefined;
  useEffect(() => {
    if (!sessionId || !at) return;
    const acknowledge = () => { if (document.visibilityState === "visible") markCompletionSeen(sessionId, at); };
    acknowledge();
    document.addEventListener("visibilitychange", acknowledge);
    return () => document.removeEventListener("visibilitychange", acknowledge);
  }, [sessionId, at]);
}
