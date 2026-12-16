import { createContext, useSyncExternalStore } from "react";
import type { SessionMeta, SessionStatus } from "./model.ts";
import { sameFailure } from "../../src/model/failures.ts";
import { acknowledgmentStore } from "./acknowledgmentStore.ts";

type DismissedErrors = Record<string, string>;
const acknowledgments = acknowledgmentStore("dismissedErrors");
const observedErrors = new Map<string, string>();
export const useDismissedErrors = () => useSyncExternalStore(acknowledgments.subscribe, acknowledgments.snapshot);
export const ErrorSessionContext = createContext("");

export function errorTimestamp(session: SessionMeta): string | undefined {
  const error = session.lastError as (SessionMeta["lastError"] & { ts?: string });
  return error?.acknowledgmentAt ?? error?.ts ?? error?.at ??
    (session.lastTurnMarker === "error" ? session.lastTurnMarkerAt : undefined) ?? observedErrors.get(session.sessionId);
}

export function isErrorDismissed(sessionId: string, timestamp: string | undefined, entries: DismissedErrors = acknowledgments.snapshot()): boolean {
  return Boolean(timestamp && entries[sessionId] && Date.parse(timestamp) <= Date.parse(entries[sessionId]));
}

export function effectiveStatus(session: SessionMeta, entries: DismissedErrors = acknowledgments.snapshot(), ready = true): SessionStatus {
  if (session.status !== "error") return session.status;
  if (!ready || session.staleReason === "cached") return "idle";
  const timestamp = errorTimestamp(session);
  if (timestamp) return isErrorDismissed(session.sessionId, timestamp, entries) ? "idle" : "error";
  return entries[session.sessionId] ? "idle" : "error";
}

export function inheritErrorAcknowledgment(session: SessionMeta, previous?: SessionMeta) {
  const at = session.previousSessionId && acknowledgments.snapshot()[session.previousSessionId];
  if (at && !isErrorDismissed(session.sessionId, at)) dismissErrors([{ sessionId: session.sessionId, ts: at }]);
  const error = session.lastError;
  if (!error || isErrorDismissed(session.sessionId, error.at)) return;
  const turn = session.lastTurnStartedAt ?? session.lastPromptAt;
  const sameTurn = turn && turn === (previous?.lastTurnStartedAt ?? previous?.lastPromptAt);
  const refined = sameTurn && previous?.status === "error" && previous.lastError &&
    isErrorDismissed(session.sessionId, errorTimestamp(previous)) &&
    sameFailure({ ...previous.lastError, turnId: turn }, { ...error, turnId: turn });
  if (refined || isErrorDismissed(session.sessionId, error.acknowledgmentAt)) {
    dismissErrors([{ sessionId: session.sessionId, ts: error.at }]);
  }
}

export function dismissErrors(errors: { sessionId: string; ts?: string }[]) {
  // A legacy status-only failure has no source timestamp. Record the explicit dismissal time.
  acknowledgments.mark(errors.map(({ sessionId, ts }) => ({ sessionId, ts: ts ?? new Date().toISOString() })));
}

export function observeError(sessionId: string, ts: string) {
  const previous = observedErrors.get(sessionId);
  if (!previous || Date.parse(ts) > Date.parse(previous)) observedErrors.set(sessionId, ts);
}
