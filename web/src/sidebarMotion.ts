import { useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";

export interface SidebarPosition {
  x: number;
  y: number;
  visible: boolean;
}

export interface SidebarMove {
  id: string;
  x: number;
  y: number;
}

/** Positions use scroller content coordinates, so scrolling alone is not a move. */
export function computeSidebarMoves(
  previous: ReadonlyMap<string, SidebarPosition>,
  next: ReadonlyMap<string, SidebarPosition>,
  limit = 40,
): SidebarMove[] {
  const moved: SidebarMove[] = [];
  let count = 0;
  for (const [id, position] of next) {
    const before = previous.get(id);
    if (!before) continue;
    const x = before.x - position.x;
    const y = before.y - position.y;
    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) < 0.5 && Math.abs(y) < 0.5) continue;
    if (++count > limit) return [];
    if (before.visible && position.visible) moved.push({ id, x, y });
  }
  return moved;
}

const easing = "cubic-bezier(0.2,0,0,1)";
const rowSelector = ".session-entry[data-sidebar-session]";

interface RunningMove {
  animation: Animation;
}

function measureRows(scroller: HTMLElement) {
  const viewport = scroller.getBoundingClientRect();
  const left = viewport.left + scroller.clientLeft;
  const top = viewport.top + scroller.clientTop;
  const elements = new Map<string, HTMLElement>();
  const positions = new Map<string, SidebarPosition>();
  for (const entry of scroller.querySelectorAll<HTMLElement>(rowSelector)) {
    const rect = entry.getBoundingClientRect();
    const id = entry.dataset.sidebarSession!;
    elements.set(id, entry);
    positions.set(id, {
      x: rect.left - left + scroller.scrollLeft,
      y: rect.top - top + scroller.scrollTop,
      visible: scroller.clientWidth > 0 && scroller.clientHeight > 0 && rect.width > 0 && rect.height > 0 &&
        rect.bottom > top && rect.top < top + scroller.clientHeight && rect.right > left && rect.left < left + scroller.clientWidth,
    });
  }
  return { elements, positions };
}

/** Runs after the sidebar's existing scroll-anchor layout effect. */
export function useSidebarMotion(list: RefObject<HTMLDivElement | null>, orderKey: string) {
  const previous = useRef(new Map<string, SidebarPosition>());
  const previousOrder = useRef<string | undefined>(undefined);
  const running = useRef(new Map<string, RunningMove>());
  const disclosures = useRef(new Map<HTMLElement, Animation[]>());
  const pendingExpansions = useRef(new Set<HTMLElement>());
  const interrupted = useRef(false);
  const pointerDown = useRef(false);
  const dragging = useRef(false);
  const mounted = useRef(false);

  const cancelMoves = () => {
    for (const { animation } of running.current.values()) animation.cancel();
    running.current.clear();
  };
  const cancelDisclosures = () => {
    for (const [element, animations] of disclosures.current) {
      for (const animation of animations) animation.cancel();
      if (element.classList.contains("sidebar-directory-exit")) element.remove();
    }
    disclosures.current.clear();
    pendingExpansions.current.clear();
  };
  const interrupt = () => {
    cancelMoves();
    cancelDisclosures();
    interrupted.current = true;
  };

  const runDisclosure = (directory: HTMLElement, collapsed: boolean) => {
    cancelMoves();
    cancelDisclosures();
    interrupted.current = true;
    const body = directory.querySelector<HTMLElement>(":scope > .directory-body");
    if (!body || !matchMedia("(prefers-reduced-motion: no-preference)").matches) return;
    // Collapsing is instant: a fading clone overlapped the directories that moved up beneath it.
    if (!collapsed) pendingExpansions.current.add(directory);
  };

  useLayoutEffect(() => {
    const scroller = list.current;
    if (!scroller) return;
    const preference = matchMedia("(prefers-reduced-motion: no-preference)");
    const startPointer = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest(".session-sidebar, .sidebar-resize")) return;
      pointerDown.current = true;
      interrupt();
    };
    const endPointer = () => { pointerDown.current = false; };
    const startDrag = (event: DragEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest(".session-sidebar")) return;
      dragging.current = true;
      interrupt();
    };
    const endDrag = () => { dragging.current = false; };
    const blur = () => { endPointer(); endDrag(); interrupt(); };
    const resizeKey = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest(".session-sidebar")) interrupt();
    };
    const scroll = () => {
      // Keep the content baseline current when browser anchoring or scripted
      // navigation changes scrollTop during an active animation.
      cancelMoves();
      for (const [element, animations] of disclosures.current) {
        if (element.classList.contains("sidebar-directory-exit")) continue;
        for (const animation of animations) animation.cancel();
        disclosures.current.delete(element);
      }
      previous.current = measureRows(scroller).positions;
    };
    const userScroll = () => interrupt();
    window.addEventListener("pointerdown", startPointer, true);
    window.addEventListener("pointerup", endPointer, true);
    window.addEventListener("pointercancel", endPointer, true);
    window.addEventListener("dragstart", startDrag, true);
    window.addEventListener("dragend", endDrag, true);
    window.addEventListener("drop", endDrag, true);
    window.addEventListener("blur", blur);
    window.addEventListener("resize", interrupt);
    window.addEventListener("keydown", resizeKey, true);
    window.addEventListener("wheel", userScroll, { capture: true, passive: true });
    window.addEventListener("touchstart", userScroll, { capture: true, passive: true });
    scroller.addEventListener("scroll", scroll, { passive: true });
    preference.addEventListener("change", interrupt);
    return () => {
      window.removeEventListener("pointerdown", startPointer, true);
      window.removeEventListener("pointerup", endPointer, true);
      window.removeEventListener("pointercancel", endPointer, true);
      window.removeEventListener("dragstart", startDrag, true);
      window.removeEventListener("dragend", endDrag, true);
      window.removeEventListener("drop", endDrag, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("resize", interrupt);
      window.removeEventListener("keydown", resizeKey, true);
      window.removeEventListener("wheel", userScroll, true);
      window.removeEventListener("touchstart", userScroll, true);
      scroller.removeEventListener("scroll", scroll);
      preference.removeEventListener("change", interrupt);
      cancelMoves();
      cancelDisclosures();
      mounted.current = false;
    };
  }, [list]);

  useLayoutEffect(() => {
    const scroller = list.current;
    if (!scroller) return;
    const orderChanged = previousOrder.current !== orderKey;
    const before = new Map(previous.current);
    // Preserve the actual displayed offset when another reorder arrives before
    // the current FLIP completes. This also handles rows moved across groups.
    if (orderChanged && (running.current.size || disclosures.current.size)) {
      const visual = measureRows(scroller).positions;
      const animatedIds = new Set(running.current.keys());
      for (const [element] of disclosures.current) {
        const id = element.dataset.sidebarSession;
        if (id) animatedIds.add(id);
      }
      for (const id of animatedIds) {
        const position = visual.get(id);
        if (position) before.set(id, position);
      }
    }
    if (orderChanged || interrupted.current) cancelMoves();
    if (orderChanged) {
      for (const [element, animations] of disclosures.current) {
        if (!element.classList.contains("session-entry")) continue;
        for (const animation of animations) animation.cancel();
        disclosures.current.delete(element);
      }
    }
    const { elements, positions } = measureRows(scroller);
    const motionAllowed = matchMedia("(prefers-reduced-motion: no-preference)").matches;
    const allowed = mounted.current && orderChanged && !interrupted.current && !pointerDown.current && !dragging.current && motionAllowed;
    const hasRowEntrance = [...disclosures.current.keys()].some(element => element.classList.contains("session-entry"));
    if (orderChanged || interrupted.current || !running.current.size && !hasRowEntrance) previous.current = positions;
    previousOrder.current = orderKey;
    mounted.current = true;
    interrupted.current = false;
    if (motionAllowed) {
      for (const directory of pendingExpansions.current) {
        for (const row of directory.querySelectorAll<HTMLElement>(".directory-body .session-entry")) {
          const entrance = row.animate([
            { opacity: 0 },
            { opacity: 1 },
          ], { duration: 120, easing });
          disclosures.current.set(row, [entrance]);
          entrance.onfinish = () => { if (disclosures.current.get(row)?.[0] === entrance) disclosures.current.delete(row); };
        }
      }
    }
    pendingExpansions.current.clear();
    if (!allowed) return;
    for (const { id, x, y } of computeSidebarMoves(before, positions)) {
      const element = elements.get(id)!;
      const animation = element.animate([
        { transform: `translate(${x}px, ${y}px)` },
        { transform: "translate(0, 0)" },
      ], { duration: 200, easing });
      running.current.set(id, { animation });
      animation.onfinish = () => {
        if (running.current.get(id)?.animation === animation) running.current.delete(id);
      };
    }
  });

  return runDisclosure;
}
