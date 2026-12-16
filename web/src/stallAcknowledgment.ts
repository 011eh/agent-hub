import { useSyncExternalStore } from "react";
import type { SessionMeta } from "./model.ts";
import { acknowledgmentStore } from "./acknowledgmentStore.ts";

/** A turn that is "possibly stalled" but has no live turn behind it (its rollout stops at "started")
 *  cannot be interrupted. Dismissing it records that this turn is over; a later turn is judged afresh. */
const acknowledgments = acknowledgmentStore("dismissedStalls");
export const useDismissedStalls = () => useSyncExternalStore(acknowledgments.subscribe, acknowledgments.snapshot);

const turnStart = (session: SessionMeta) => session.lastTurnStartedAt ?? session.lastPromptAt ?? session.startedAt;

export function isStallDismissed(session: SessionMeta, entries: Record<string, string> = acknowledgments.snapshot()): boolean {
  const at = entries[session.sessionId];
  const start = Date.parse(turnStart(session) ?? "");
  return Boolean(at) && (!Number.isFinite(start) || start <= Date.parse(at));
}

export function dismissStall(session: SessionMeta) {
  acknowledgments.mark([{ sessionId: session.sessionId, ts: turnStart(session) ?? new Date().toISOString() }]);
}
