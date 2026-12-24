import type { Job, MachineMeta, SessionMeta } from "./model.ts";
import { activeDescendants, delegationChildren, isDelegating, quietSeconds, type ChildrenMap } from "./delegatedActivity.ts";
import {
  delegatedDescendants, groupSessions, isActiveSession, matchesSessionQuery, promptTimestamp,
  RECENT_WINDOW_MS, sortSessions, timestamp,
} from "./sessionGrouping.ts";

export type CardState = "running" | "waiting" | "error" | "stalled" | "delegating" | "completed" | "offline" | "idle";

export interface CardModel {
  id: string;
  session: SessionMeta;
  state: CardState;
  unread: boolean;
  attention?: "approval" | "error" | "child-approval" | "child-error" | "results-ready";
  children: SessionMeta[];
  activeChildren: SessionMeta[];
  /** Descendants executing a turn now. The Running counter and filter include them, not only the root. */
  runningChildren: SessionMeta[];
  childApproval?: SessionMeta;
  childError?: SessionMeta;
  /** When the event behind `attention` happened: the newest approval request, failure or result. */
  attentionAt?: number;
  quietSeconds?: number;
  queuedCount: number;
  local: boolean;
}

export interface CardInput {
  sessions: readonly SessionMeta[];
  jobs: readonly Job[];
  now: number;
  isUnread: (session: SessionMeta) => boolean;
  isLocal: (machine: string) => boolean;
  /** A stalled turn the user confirmed is over (interrupt found nothing running). */
  isStallDismissed?: (session: SessionMeta) => boolean;
  scope: "in_progress" | "recent" | "all";
  range: "24h" | "all";
  status: "all" | "running" | "unread" | "waiting" | "error";
  query: string;
  machines?: readonly MachineMeta[];
  recentWindowHours?: number;
}

const waiting = (session: SessionMeta) => session.status === "waiting_approval" || Boolean(session.pendingApprovals?.length);

function cardState(session: SessionMeta, children: ChildrenMap, machine?: MachineMeta, stallDismissed = false): CardState {
  if (machine?.online === false || session.stale && session.staleReason === "cached") return "offline";
  if (waiting(session)) return "waiting";
  if (session.status === "error") return "error";
  if (session.stale) return stallDismissed ? "idle" : "stalled";
  if (isActiveSession(session)) return "running";
  if (isDelegating(session, children)) return "delegating";
  if (session.status === "idle" && session.lastTurnMarker === "completed") return "completed";
  return "idle";
}

/** Work in flight or waiting on a decision. The board shows it regardless of its page size.
 *  Finished failures, uncollected results and stalled leftovers are history: they page like any other
 *  card, and failures and results stay reachable from "Needs you". */
export const isLiveCard = (card: CardModel) => card.state === "running" || card.state === "delegating" || card.state === "waiting" ||
  card.attention === "approval" || card.attention === "child-approval";

const newest = (times: number[]) => {
  const known = times.filter(Number.isFinite);
  return known.length ? Math.max(...known) : undefined;
};
const approvalAt = (session: SessionMeta) => newest((session.pendingApprovals ?? []).map(request => Date.parse(request.at))) ??
  newest([Date.parse(session.updatedAt ?? "")]);
const errorAt = (session: SessionMeta) => newest([Date.parse((session.lastTurnMarker === "error" && session.lastTurnMarkerAt) || session.updatedAt || "")]);

function attentionTime(attention: CardModel["attention"], session: SessionMeta, descendants: readonly SessionMeta[]) {
  const latest = (match: (child: SessionMeta) => boolean, time: (child: SessionMeta) => number | undefined) =>
    newest(descendants.filter(child => !child.stale && match(child)).map(child => time(child) ?? NaN));
  switch (attention) {
    case "approval": return approvalAt(session);
    case "error": return errorAt(session);
    case "child-approval": return latest(waiting, approvalAt);
    case "child-error": return latest(child => child.status === "error", errorAt);
    case "results-ready": return newest((session.uncollectedCodexResults ?? []).map(result => result.finished));
  }
}

export function matchesCardStatus(state: CardState, unread: boolean, status: CardInput["status"], attention?: CardModel["attention"], runningWork = false) {
  if (status === "error") return state === "error" || attention === "child-error";
  if (status === "running") return state === "running" || runningWork;
  return status === "all" || (status === "unread" ? unread : state === status);
}

export function buildCards(input: CardInput): CardModel[] {
  const { sessions, now, status, scope } = input;
  const children = delegationChildren(sessions);
  const queued = new Map<string, number>();
  for (const job of input.jobs) {
    if (job.state === "queued" && job.sessionId) queued.set(job.sessionId, (queued.get(job.sessionId) ?? 0) + 1);
  }

  const cards: CardModel[] = [];
  const needle = input.query.trim().toLocaleLowerCase();
  const byMachine = new Map<string, SessionMeta[]>();
  for (const session of sessions) {
    const catalog = byMachine.get(session.machine) ?? [];
    catalog.push(session);
    byMachine.set(session.machine, catalog);
  }
  for (const [name, catalog] of byMachine) {
    const machine = input.machines?.find(item => item.name === name);
    const matchesMachine = [name, machine?.label, machine?.hostname].some(value => value?.toLocaleLowerCase().includes(needle));
    // Use the sidebar's visibility and scope rules, including rewinds and ancestors of active work.
    // Search the resulting roots so typing never breaks the delegation hierarchy.
    // An old parent can still have a live child. Filtering the parent out first
    // would also lose the child, since the board only renders roots.
    const groups = groupSessions(catalog, name, undefined, {
      now, filter: scope === "recent" ? "all" : scope,
      retain: scope === "in_progress" ? new Set(catalog.filter(waiting).map(session => session.sessionId)) : undefined,
    });
    for (const session of groups.flatMap(group => group.sessions)) {
      if (session.parentSessionId || session.subagentOf) continue;
      if (needle && !matchesMachine && !matchesSessionQuery(session, needle)) continue;
      const state = cardState(session, children, machine, input.isStallDismissed?.(session));
      const active = activeDescendants(session, children);
      if (!active.length && state !== "stalled" && state !== "waiting" && !isActiveSession(session)) {
        const window = input.recentWindowHours ? input.recentWindowHours * 3600_000 : RECENT_WINDOW_MS;
        if (scope === "recent" && now - timestamp(session) >= window) continue;
        if (input.range === "24h" && now - promptTimestamp(session) > RECENT_WINDOW_MS) continue;
      }
      const unread = input.isUnread(session);
      const id = session.sessionId;
      const descendants = delegatedDescendants(session, children);
      const childApproval = descendants.find(child => !child.stale && waiting(child));
      const childError = state === "offline" ? undefined : descendants.find(child => !child.stale && child.status === "error");
      const attention = state === "waiting" ? "approval" : state === "error" ? "error" :
        childApproval ? "child-approval" : childError ? "child-error" :
        state !== "offline" && session.uncollectedCodexResults?.length ? "results-ready" : undefined;
      const runningChildren = active.filter(child => child.status === "running" && !child.pendingApprovals?.length);
      if (!matchesCardStatus(state, unread, status, attention, runningChildren.length > 0)) continue;
      cards.push({
        id, session, state, unread, attention,
        children: children.get(id) ?? [],
        activeChildren: active,
        runningChildren,
        childApproval,
        childError,
        attentionAt: attentionTime(attention, session, descendants),
        quietSeconds: state === "running" ? quietSeconds(session, now) : undefined,
        queuedCount: queued.get(id) ?? 0,
        local: input.isLocal(name),
      });
    }
  }
  return cards.sort(compareCards);
}

/** Cards that are executing, themselves or through delegated workers, come first; the rest follow the session order. */
export function compareCards(a: CardModel, b: CardModel): number {
  const executing = (card: CardModel) => card.state === "running" || card.state === "delegating" ? 0 : 1;
  return executing(a) - executing(b) || sortSessions(a.session, b.session);
}

export function cardCounts(input: Omit<CardInput, "status" | "query">) {
  return countCards(buildCards({ ...input, status: "all", query: "" }));
}

/** The Running view lists every executing session: workers that have no card of their own get one beside their root. */
export function runningChildCards(cards: readonly CardModel[], now: number): CardModel[] {
  const known = new Set(cards.map(card => card.id));
  const extra: CardModel[] = [];
  for (const card of cards) for (const child of card.runningChildren) {
    if (known.has(child.sessionId)) continue;
    known.add(child.sessionId);
    extra.push({ id: child.sessionId, session: child, state: "running", unread: false, children: [], activeChildren: [], runningChildren: [],
      quietSeconds: quietSeconds(child, now), queuedCount: 0, local: card.local });
  }
  return extra;
}

/** Sessions executing a turn at any depth, each counted once. */
export function runningSessionIds(cards: readonly CardModel[]): Set<string> {
  const ids = new Set<string>();
  for (const card of cards) {
    if (card.state === "running") ids.add(card.id);
    for (const child of card.runningChildren) ids.add(child.sessionId);
  }
  return ids;
}

export function countCards(cards: readonly CardModel[]) {
  const counts = { running: runningSessionIds(cards).size, waiting: 0, error: 0, unread: 0, all: cards.length };
  for (const { state, unread, attention } of cards) {
    if (state === "waiting") counts.waiting++;
    if (matchesCardStatus(state, unread, "error", attention)) counts.error++;
    if (unread) counts.unread++;
  }
  return counts;
}

const urgency = { approval: 0, "child-approval": 1, error: 2, "child-error": 2, "results-ready": 3 } as const;
const ATTENTION_EXPIRY_MS = 24 * 3600_000;

/** Most urgent first, newest first within a group. */
export function needsYou(cards: readonly CardModel[]): CardModel[] {
  return cards.filter(card => card.attention)
    .sort((a, b) => urgency[a.attention!] - urgency[b.attention!] || (b.attentionAt ?? 0) - (a.attentionAt ?? 0));
}

/** Failures and results older than a day are only listed on request. Approvals never expire. */
export function isOldAttention({ attention, attentionAt }: CardModel, now: number): boolean {
  return !!attention && urgency[attention] >= urgency.error && attentionAt !== undefined && now - attentionAt > ATTENTION_EXPIRY_MS;
}

export function orderWithFreeze(previous: readonly string[], next: readonly CardModel[], frozen: boolean): CardModel[] {
  if (!frozen) return [...next];
  const rank = new Map(previous.map((id, index) => [id, index]));
  return [...next].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
}
