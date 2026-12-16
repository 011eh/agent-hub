import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { isLiveCard, matchesCardStatus, orderWithFreeze, type CardInput, type CardModel } from "./cardModel";
import { matchesSessionQuery } from "./sessionGrouping";
import type { MachineMeta } from "./model";

interface Cell {
  node: HTMLElement;
  left: number;
  top: number;
  width: number;
  unread?: string;
}

export function useBoardGrid(cards: CardModel[], query: string, status: CardInput["status"], limit: number,
  selected: string | undefined, expanded: boolean, machines: MachineMeta[]) {
  const grid = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [clicked, setClicked] = useState(false);
  const release = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(release.current), []);
  const frozen = hover || focus || clicked || expanded;
  const order = useRef<string[]>([]);
  const ranked = useMemo(() => orderWithFreeze(order.current, cards, frozen), [cards, frozen]);
  useLayoutEffect(() => { order.current = ranked.map(card => card.id); }, [ranked]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matches = new Set(machines.filter(machine => [machine.name, machine.label, machine.hostname]
      .some(value => value?.toLocaleLowerCase().includes(needle))).map(machine => machine.name));
    // Reading a result must not remove its reply target or expansion anchor.
    return ranked.filter(({ id, state, unread, session, runningChildren }) => id === selected ||
      matchesCardStatus(state, unread, status, undefined, runningChildren.length > 0) &&
      (!needle || matches.has(session.machine) || matchesSessionQuery(session, needle)));
  }, [ranked, query, status, machines, selected]);
  // Live cards (running, waiting, failed, stalled) are never paged out; history fills the rest of the page.
  const ordered = useMemo(() => filtered.filter((card, index) => index < limit || isLiveCard(card) || card.id === selected),
    [filtered, limit, selected]);
  const ids = JSON.stringify(ordered.map(card => card.id));
  const [visible, setVisible] = useState(new Set<string>());
  const findCard = useCallback((id: string) => grid.current?.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(id)}"]`) ?? undefined, []);
  useLayoutEffect(() => {
    const root = grid.current!;
    const observer = new IntersectionObserver(entries => {
      setVisible(previous => {
        const next = new Set(previous);
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.cell!;
          if (entry.isIntersecting) next.add(id);
          else next.delete(id);
        }
        return next;
      });
    }, { root: root.parentElement });
    for (const node of root.children) observer.observe(node);
    return () => observer.disconnect();
  }, [ids]);

  // Keep old grid-local coordinates. Scrolling alone should never move a card.
  const positions = useRef(new Map<string, Cell>());
  useLayoutEffect(() => {
    const root = grid.current!;
    const motion = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const before = positions.current;
    const next = new Map<string, Cell>();
    const easing = getComputedStyle(root).getPropertyValue("--ease").trim();
    ordered.forEach(({ id, unread, session }, i) => {
      const node = root.children[i] as HTMLElement;
      const old = before.get(id);
      const left = node.offsetLeft, top = node.offsetTop;
      const marker = unread ? session.lastTurnMarkerAt : undefined;
      next.set(id, { node, left, top, width: node.offsetWidth, unread: marker });
      if (!motion) return;
      if (!old) {
        node.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }],
          { duration: 200, delay: before.size ? 0 : Math.min(360, i * 30), easing, fill: "backwards" });
      } else {
        if (marker && marker !== old.unread) {
          node.classList.add("board-wave");
          node.onanimationend = event => { if (event.animationName === "board-complete") node.classList.remove("board-wave"); };
        }
        if (old.left !== left || old.top !== top) node.animate([
          { transform: `translate(${old.left - left}px, ${old.top - top}px)` }, { transform: "none" },
        ], { duration: 200, easing });
      }
    });
    positions.current = next;
    // Keep fading copies outside the grid so keyboard order and layout change immediately.
    if (motion) for (const [id, old] of before) {
      if (next.has(id)) continue;
      const ghost = old.node.cloneNode(true) as HTMLElement;
      ghost.inert = true;
      ghost.removeAttribute("data-cell");
      ghost.querySelector("[data-card-id]")?.removeAttribute("data-card-id");
      ghost.className = "board-ghost";
      Object.assign(ghost.style, { left: old.left + "px", top: old.top + "px", width: old.width + "px" });
      root.parentElement!.append(ghost);
      ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing }).onfinish = () => ghost.remove();
    }
  }, [ordered]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target as HTMLElement;
    if (!target.hasAttribute("data-card-id")) return;
    const columns = getComputedStyle(grid.current!).gridTemplateColumns.split(" ").length;
    const delta = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns } as Record<string, number>)[event.key];
    if (!delta) return;
    event.preventDefault();
    const index = ordered.findIndex(card => card.id === target.dataset.cardId);
    const next = ordered[index + delta];
    if (next) findCard(next.id)?.focus();
  }

  const gridEvents = {
    onKeyDown,
    onPointerEnter: () => setHover(true),
    onPointerLeave: () => setHover(false),
    onFocus: () => setFocus(true),
    onBlur: (event: FocusEvent) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false); },
    onClickCapture: () => {
      setClicked(true);
      clearTimeout(release.current);
      release.current = setTimeout(() => setClicked(false), 3000);
    },
  };
  return { grid, gridEvents, ordered, visible, findCard, remaining: filtered.length - ordered.length };
}
