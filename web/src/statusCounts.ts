import { useMemo } from "react";
import { buildCards, countCards } from "./cardModel";
import { useCatalog } from "./data";
import { isStallDismissed, useDismissedStalls } from "./stallAcknowledgment";

export interface StatusCounts {
  running: number;
  waiting: number;
  error: number;
  /** Roots that execute a turn or have running descendants, so the Running list shows what the counter counts. */
  runningIds: ReadonlySet<string>;
}

/** The top-bar counters for both the list and the cards, so their numbers always agree.
 *  They depend on the Recent / All scope only, never on the status filter being applied. */
export function useStatusCounts(scope: "recent" | "all", now: number): StatusCounts {
  const { sessions, machines, jobs, recentWindowHours } = useCatalog();
  const stalls = useDismissedStalls();
  return useMemo(() => {
    const cards = buildCards({
      sessions, machines, jobs, now, recentWindowHours, scope, range: "all", status: "all", query: "",
      isUnread: () => false,
      isLocal: name => !!machines.find(item => item.name === name)?.local,
      isStallDismissed: session => isStallDismissed(session, stalls),
    });
    const { running, waiting, error } = countCards(cards);
    const runningIds = new Set(cards.filter(card => card.state === "running" || card.runningChildren.length > 0).map(card => card.id));
    return { running, waiting, error, runningIds };
  }, [sessions, machines, jobs, now, recentWindowHours, scope, stalls]);
}
