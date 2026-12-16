import type { SessionMeta } from "./model.ts";
import { groupDelegatedSessions } from "./sessionGrouping.ts";

export const QUIET_SHOW_SECONDS = 60;
export const QUIET_LATE_SECONDS = 240;
export const CLAUDE_QUIET_SECONDS = 600;

export type ChildrenMap = Map<string, SessionMeta[]>;

/** Use the sidebar's same-machine, cycle-free links across the full catalog. */
export function delegationChildren(sessions: readonly SessionMeta[]): ChildrenMap {
  return groupDelegatedSessions([...sessions]).children;
}

export function isActiveDescendant(session: Pick<SessionMeta, "status" | "stale">): boolean {
  return !session.stale && (session.status === "running" || session.status === "waiting_approval");
}

/** Callers can also supply a map directly, so guard the traversal against cycles. */
export function activeDescendants(
  session: Pick<SessionMeta, "sessionId">,
  children: ChildrenMap,
): SessionMeta[] {
  if (!children.has(session.sessionId)) return [];
  const visited = new Set([session.sessionId]);
  const descendants: SessionMeta[] = [];

  const visit = (parentSessionId: string) => {
    for (const child of children.get(parentSessionId) ?? []) {
      if (visited.has(child.sessionId)) continue;
      visited.add(child.sessionId);
      if (isActiveDescendant(child)) descendants.push(child);
      visit(child.sessionId);
    }
  };

  visit(session.sessionId);
  return descendants;
}

/** Summarize active delegated work, with approval waits taking precedence. */
export function delegatedActivity(
  session: Pick<SessionMeta, "sessionId">,
  children: ChildrenMap,
): { status: "running" | "waiting_approval"; descendants: SessionMeta[] } | undefined {
  const descendants = activeDescendants(session, children);
  if (!descendants.length) return undefined;
  return {
    status: descendants.some(descendant => descendant.status === "waiting_approval")
      ? "waiting_approval"
      : "running",
    descendants,
  };
}

export function isOwnTurnComplete(session: Pick<SessionMeta, "status" | "stale" | "lastTurnMarker" | "pendingAsyncQuestion">): boolean {
  return !session.stale && session.lastTurnMarker === "completed" && (
    session.status === "idle" ||
    session.status === "waiting_approval" && session.pendingAsyncQuestion?.turnActive === false
  );
}

/** Whether a finished parent still has active delegated work to display. */
export function isDelegating(session: SessionMeta, children: ChildrenMap): boolean {
  return isOwnTurnComplete(session) && activeDescendants(session, children).length > 0;
}

/** Whole seconds since the latest output of a running, non-stale session. */
export function quietSeconds(
  session: Pick<SessionMeta, "status" | "stale" | "updatedAt">,
  now: number,
): number | undefined {
  if (session.status !== "running" || session.stale) return undefined;
  const updatedAt = Date.parse(session.updatedAt ?? "");
  if (!Number.isFinite(updatedAt) || !Number.isFinite(now)) return undefined;
  return Math.floor(Math.max(0, (now - updatedAt) / 1000));
}
