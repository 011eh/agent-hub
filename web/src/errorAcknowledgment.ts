import { createContext, useSyncExternalStore } from "react";
import type { SessionMeta, SessionStatus } from "./model.ts";
import { readPreference, savePreference } from "./utils.ts";

type DismissedErrors = Record<string, string>;
/** Must exceed the number of error sessions a hub can hold, or "mark all handled" drops the oldest entries and they reappear. */
const maxDismissed = 10_000;
const stored = readPreference<unknown>("dismissedErrors", {});
let dismissed: DismissedErrors = Object.fromEntries(Object.entries(stored && typeof stored === "object" ? stored : {})
  .filter((entry): entry is [string, string] => typeof entry[1] === "string" && Number.isFinite(Date.parse(entry[1])))
  .sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, maxDismissed));
const observedErrors = new Map<string, string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => dismissed;
export const useDismissedErrors = () => useSyncExternalStore(subscribe, snapshot);
export const ErrorSessionContext = createContext("");

export function errorTimestamp(session: SessionMeta): string | undefined {
  const error = session.lastError as (SessionMeta["lastError"] & { ts?: string });
  return error?.ts ?? error?.at ?? observedErrors.get(session.sessionId) ?? session.updatedAt ?? session.startedAt;
}

export function isErrorDismissed(sessionId: string, timestamp: string | undefined, entries = dismissed): boolean {
  return Boolean(timestamp && entries[sessionId] && Date.parse(timestamp) <= Date.parse(entries[sessionId]));
}

export function effectiveStatus(session: SessionMeta, entries = dismissed): SessionStatus {
  return session.status === "error" && isErrorDismissed(session.sessionId, errorTimestamp(session), entries) ? "idle" : session.status;
}

export function dismissErrors(errors: { sessionId: string; ts?: string }[]) {
  const next = { ...dismissed };
  for (const { sessionId, ts } of errors) {
    if (ts && Number.isFinite(Date.parse(ts)) && !isErrorDismissed(sessionId, ts, next)) next[sessionId] = ts;
  }
  dismissed = Object.fromEntries(Object.entries(next).sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, maxDismissed));
  savePreference("dismissedErrors", dismissed);
  for (const listener of listeners) listener();
}

export function observeError(sessionId: string, ts: string) {
  const previous = observedErrors.get(sessionId);
  if (!previous || Date.parse(ts) > Date.parse(previous)) observedErrors.set(sessionId, ts);
}
