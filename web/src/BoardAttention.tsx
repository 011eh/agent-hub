import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { CardModel } from "./cardModel";
import { StatusDot } from "./components";
import { Icon } from "./icons";
import { labels, text } from "./strings";

const moreWidth = 52; // keep in sync with .board-attention-more in board.css

type Copy = { attention: string; resultsReady: string; childError: string; child: string; older: string; more: string };

interface Props {
  /** Already in urgency order. */
  cards: readonly CardModel[];
  empty: boolean;
  older: number;
  showOlder: boolean;
  onToggleOlder: () => void;
  onReveal: (id: string) => void;
  copy: Copy;
}

/** The "Needs you" line: the chips that fit, then "+N" listing the rest. */
export function BoardAttention({ cards, empty, older, showOlder, onToggleOlder, onReveal, copy }: Props) {
  const row = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [fit, setFit] = useState(Infinity);
  const [menuLeft, setMenuLeft] = useState<number>();
  const rest = cards.slice(fit);
  const open = menuLeft !== undefined && rest.length > 0;

  const measure = () => {
    const node = row.current;
    if (!node) return;
    const style = getComputedStyle(node);
    const gap = parseFloat(style.columnGap) || 0;
    node.classList.add("is-measuring");
    const width = (selector: string) => node.querySelector<HTMLElement>(selector)?.getBoundingClientRect().width;
    const toggle = width(":scope > .board-older");
    let room = node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) -
      width(":scope > strong")! - (toggle === undefined ? 0 : toggle + gap);
    const chips = [...node.querySelectorAll<HTMLElement>(":scope > [data-chip]")].map(chip => chip.getBoundingClientRect().width + gap);
    node.classList.remove("is-measuring");
    let count = chips.length;
    if (chips.reduce((sum, chip) => sum + chip, 0) > room) {
      room -= moreWidth + gap;
      for (count = 0; count < chips.length && chips[count] <= room; count++) room -= chips[count];
      count = Math.max(1, count);
    }
    setFit(count);
  };
  // Titles and labels change with the catalog, so measure after every render and on resize.
  useLayoutEffect(measure);
  useEffect(() => {
    const observer = new ResizeObserver(measure);
    observer.observe(row.current!);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!open) { setMenuLeft(undefined); return; }
    menu.current?.querySelector("button")?.focus();
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) setMenuLeft(undefined);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  const close = () => { setMenuLeft(undefined); trigger.current?.focus(); };
  const toggleMenu = () => {
    if (open) return close();
    const available = row.current!.clientWidth;
    setMenuLeft(Math.max(8, Math.min(trigger.current!.offsetLeft, available - Math.min(320, available - 16) - 8)));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!open) return;
    // Handled here, so the board's Escape does not also deselect or clear the search.
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (!menu.current?.contains(event.target as Node)) return;
    if (event.key === "Tab") { close(); return; }
    const items = [...menu.current.querySelectorAll("button")];
    const index = items.indexOf(event.target as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 :
      event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    items[(next + items.length) % items.length].focus();
  };

  const chip = (card: CardModel, props: { className?: string; role?: "menuitem"; "data-chip"?: true }, onClick: () => void) => {
    const error = card.attention === "error" || card.attention === "child-error";
    const ready = card.attention === "results-ready";
    const label = ready ? copy.resultsReady : card.attention === "child-error" ? copy.childError : error ? labels.error :
      card.attention === "child-approval" ? copy.child : labels.waiting;
    const title = card.session.title || text.untitled;
    return <button type="button" key={card.id} {...props} data-error={error} onClick={onClick} title={title + " · " + label}>
      {ready ? <Icon name="inbox" size={14} /> : <StatusDot status={error ? "error" : "waiting_approval"} />}
      <span>{title}</span><small>{label}</small>
    </button>;
  };

  return <div className="board-attention" data-empty={empty} onKeyDown={onKeyDown}>
    <div className="board-attention-row" ref={row}><strong>{copy.attention}</strong>
      {cards.map((card, index) => chip(card, { "data-chip": true, className: index < fit ? undefined : "is-overflow" }, () => onReveal(card.id)))}
      {rest.length > 0 && <button type="button" ref={trigger} className="board-attention-more" aria-haspopup="menu" aria-expanded={open}
        aria-label={copy.more.replace("{n}", String(rest.length))} title={copy.more.replace("{n}", String(rest.length))}
        onClick={toggleMenu}>+{rest.length}</button>}
      {older > 0 && <button type="button" className="board-older" aria-pressed={showOlder} onClick={onToggleOlder}>
        {copy.older.replace("{n}", String(older))}
      </button>}
    </div>
    {open && <span className="board-attention-menu" role="menu" aria-label={copy.attention} ref={menu} style={{ left: menuLeft }}>
      {rest.map(card => chip(card, { role: "menuitem" }, () => { setMenuLeft(undefined); onReveal(card.id); }))}
    </span>}
  </div>;
}
