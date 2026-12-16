import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { buildCards, countCards, matchesCardStatus, needsYou, runningChildCards, type CardInput } from "./cardModel";
import { sortSessions } from "./sessionGrouping";
import { derivePreview, useCardPreviews } from "./cardPreview";
import { markCompletionSeen, useAcknowledgeCompletion, useUnseenCompletion } from "./completionAcknowledgment";
import { api, useCatalog } from "./data";
import { isStallDismissed, useDismissedStalls } from "./stallAcknowledgment";
import type { HubEvent, Page } from "./model";
import { StatusDot } from "./components";
import { Icon } from "./icons";
import { composerText, labels, locale, text } from "./strings";
import { SessionCard } from "./SessionCard";
import { BoardDock } from "./BoardDock";
import { BoardPanel } from "./BoardPanel";
import { useBoardGrid } from "./boardGrid";

const copy = locale === "zh" ? {
  view: "会话视图", list: "列表", board: "卡片", attention: "需要你", unread: "未读",
  sidebar: "会话侧栏", scope: "会话范围", child: "子会话等待审批", childError: "子会话出错",
  layout: "卡片排布", cols: "列", rows: "行", auto: "自动", resultsReady: "Codex 结果待收取", cards: "张卡片", shown: "已显示 / 全部",
} : {
  view: "Session view", list: "List", board: "Cards", attention: "Needs you", unread: "Unread",
  sidebar: "Session sidebar", scope: "Session scope", child: "Subsession awaiting approval", childError: "Child error",
  layout: "Card layout", cols: "Columns", rows: "Rows", auto: "Auto", resultsReady: "Codex results ready", cards: "cards", shown: "Shown / total",
};

async function loadPreview(id: string, signal: AbortSignal) {
  const page = await api<Page<HubEvent>>(`/api/sessions/${encodeURIComponent(id)}/events?tail=1&limit=40`, signal);
  return derivePreview(page.items);
}

// Few agents run at once, so the board only needs to fill the screen; history is one click away.
// One screen holds columns x rows parent cards (the user picks both); more is one click away.
const layoutKey = "hub.boardLayout";
// 0 columns means "auto": columns and rows follow the card count and the viewport, so few cards fill the screen.
const layoutChoices = [1, 2, 3, 4] as const;
type Layout = { cols: number; rows: number };
function readLayout(): Layout {
  try {
    const value = JSON.parse(localStorage.getItem(layoutKey) ?? "null");
    const ok = (n: unknown): n is number => layoutChoices.includes(n as 1);
    if (value?.cols === 0) return { cols: 0, rows: ok(value?.rows) ? value.rows : 2 };
    if (ok(value?.cols) && ok(value?.rows)) return { cols: value.cols, rows: value.rows };
  } catch { /* fall through to the default */ }
  return { cols: 0, rows: 2 };
}
const cardHeight = 186; // keep in sync with .board-cell in board.css
const cardGap = 16;
const autoPage = 12; // auto layout shows at most 4 x 3 cards per screen
const autoMaxHeight = 440;
const targetAspect = 1.7; // preferred card width / height in auto layout

// Pick columns for `count` cards so that few slots stay empty and cards stay close to the preferred shape.
function autoColumns(count: number, width: number, height: number) {
  let best = 1, bestScore = Infinity;
  for (let cols = 1; cols <= Math.min(4, Math.max(1, count)); cols++) {
    const rows = Math.ceil(count / cols);
    const w = (width - cardGap * (cols - 1)) / cols;
    const h = Math.min(autoMaxHeight, Math.max(cardHeight, (height - cardGap * (rows - 1)) / rows));
    const score = (cols * rows - count) * 1.5 + Math.abs(Math.log(w / h / targetAspect)) * 3;
    if (score < bestScore) { best = cols; bestScore = score; }
  }
  return best;
}

export function ViewSwitch({ board, onChange }: { board: boolean; onChange: (cards: boolean) => void }) {
  return <div className="view-switch" role="group" aria-label={copy.view}>
    {([["list", copy.list], ["grid", copy.board]] as const).map(([icon, label]) =>
      <button key={icon} type="button" title={label} aria-label={label} aria-pressed={board === (icon === "grid")}
        onClick={() => onChange(icon === "grid")}><Icon name={icon} size={15} /></button>)}
  </div>;
}

interface BoardProps {
  status: CardInput["status"];
  onStatus: (status: CardInput["status"]) => void;
  onOpen: (id: string) => void;
  now: number;
  scope: CardInput["scope"];
  onScope: (value: CardInput["scope"]) => void;
  sidebar: boolean;
  toggleSidebar: () => void;
  onNew: () => void;
}

export function SessionBoard({ status, onStatus, onOpen, now, scope, onScope, sidebar, toggleSidebar, onNew }: BoardProps) {
  const { jobs, sessions, machines, recentWindowHours, loading } = useCatalog();
  const isUnread = useUnseenCompletion(jobs, sessions);
  const stalls = useDismissedStalls();
  const [query, setQuery] = useState("");
  const [layout, setLayout] = useState(readLayout);
  const auto = layout.cols === 0;
  const pageSize = auto ? autoPage : layout.cols * layout.rows, maxPage = pageSize;
  const [requested, setLimit] = useState(pageSize);
  const [page, setPage] = useState(pageSize);
  // The first page fills the viewport with whole rows; "show more" adds another page.
  const limit = Math.max(requested, page);
  const [selected, setSelected] = useState<string>();
  const [anchor, setAnchor] = useState<HTMLElement>();
  const [maximized, setMaximized] = useState(false);
  const [jump, setJump] = useState<string>();
  const search = useRef<HTMLInputElement>(null);
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const catalog = useMemo(() => buildCards({
    sessions, machines, jobs, isUnread, now, recentWindowHours, scope, range: "all", status: "all", query: "",
    isLocal: name => !!machines.find(item => item.name === name)?.local,
    isStallDismissed: session => isStallDismissed(session, stalls),
  }), [sessions, machines, jobs, isUnread, now, recentWindowHours, scope, stalls]);
  const counts = useMemo(() => countCards(catalog), [catalog]);
  const attention = useMemo(() => needsYou(catalog), [catalog]);
  const childCards = useMemo(() => status === "running" ? runningChildCards(catalog, now) : [], [status, catalog, now]);
  const current = [...catalog, ...childCards].find(card => card.id === selected && (status !== "running" || card.state === "running" || card.runningChildren.length > 0));
  const expanded = current && anchor;
  useAcknowledgeCompletion(current?.session, jobs);
  // The grid filters by parent state alone. Include delegated errors and keep the selected panel anchored.
  // Running lists every executing session: roots, idle parents with running workers, and the workers themselves.
  const gridCards = useMemo(() => status === "error" ? catalog.filter(card =>
    card.id === selected || matchesCardStatus(card.state, card.unread, status, card.attention)) :
    status === "running" ? [...catalog.filter(card => card.id === selected || matchesCardStatus(card.state, card.unread, status, card.attention, card.runningChildren.length > 0)),
      ...childCards].sort((a, b) => sortSessions(a.session, b.session)) : catalog, [catalog, childCards, status, selected]);
  const { grid, gridEvents, ordered, visible, remaining, findCard } = useBoardGrid(gridCards, query, status === "error" || status === "running" ? "all" : status, limit, current?.id, !!expanded, machines);
  const countRef = useRef(0);
  countRef.current = ordered.length;
  useLayoutEffect(() => {
    const root = grid.current, viewport = root?.parentElement;
    if (!root || !viewport) return;
    const measure = () => {
      const style = getComputedStyle(viewport);
      const inner = viewport.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const innerWidth = viewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      // Auto: size the grid for the cards on screen; fixed: the user's columns x rows.
      const count = Math.min(Math.max(1, countRef.current), pageSize);
      root.style.setProperty("--board-cols", String(auto ? autoColumns(count, innerWidth, inner) : layout.cols));
      // Narrow screens force one column through CSS, so read the columns the browser actually used.
      const columns = Math.max(1, getComputedStyle(root).gridTemplateColumns.split(" ").length);
      // Fixed: one screen holds pageSize cards, so stretch the height to fill the viewport with those rows.
      const rows = Math.ceil((auto ? count : pageSize) / columns);
      const fill = Math.max(cardHeight, Math.floor((inner - cardGap * (rows - 1)) / rows));
      root.style.setProperty("--board-cell-h", (auto ? Math.min(autoMaxHeight, fill) : fill) + "px");
      setPage(auto ? autoPage : Math.min(maxPage, Math.max(pageSize, columns * rows)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [grid, layout, ordered.length]);
  const total = ordered.length + remaining;
  const previews = useCardPreviews(useMemo(() => ordered.flatMap(card => {
    if (!visible.has(card.id) && card !== current || card.state === "offline") return [];
    return [card.session, ...card.activeChildren.slice(0, card === current && expanded ? undefined : 2)];
  }), [ordered, visible, current, expanded]), loadPreview);

  const close = () => { setMaximized(false); setAnchor(undefined); };
  const deselect = () => { close(); setSelected(undefined); };
  const escape = () => {
    if (maximized) setMaximized(false);
    else if (anchor) close();
    else if (selected) deselect();
    else { setQuery(""); search.current?.blur(); }
  };
  function resetSelection() {
    setLimit(pageSize);
    deselect();
  }
  // Revealing an attention item also clears the filter, but keeps that item selected.
  useLayoutEffect(() => {
    if (!jump) resetSelection();
  }, [status]);
  function reveal(id: string) {
    onStatus("all");
    setQuery("");
    setLimit(value => Math.max(value, catalog.findIndex(card => card.id === id) + 1));
    setSelected(id);
    setJump(id);
  }
  useLayoutEffect(() => {
    if (!jump) return;
    const element = findCard(jump);
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: "nearest" });
    setJump(undefined);
  }, [jump, findCard]);
  useLayoutEffect(() => {
    if (selected && !current) deselect();
  }, [selected, current]);

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.closest("dialog,[role=menu],.session-sidebar,.composer-stack")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        escape();
      } else if (!target.closest("input,textarea,select,[contenteditable=true]")) {
        if (event.key === "/" && !expanded) {
          event.preventDefault();
          search.current?.focus();
        } else if (event.key.toLowerCase() === "m" && expanded) {
          event.preventDefault();
          setMaximized(value => !value);
        }
      }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  });

  return <>
    <div className="board-stage">
      <div className="board-workspace" inert={!!expanded}>
        <div className="board-toolbar">
          <button type="button" className="board-sidebar-button" onClick={toggleSidebar} aria-expanded={sidebar}
            aria-label={copy.sidebar} title={copy.sidebar}><Icon name="sidebar" size={17} /></button>
          {/* Same names and hints as the sidebar's Recent / All control. */}
          <div className="board-filters board-scope" role="group" aria-label={copy.scope}>
            {([["recent", "clock", text.active, text.activeHint], ["all", "layers", text.all, text.all]] as const).map(([value, icon, label, hint]) =>
              <button type="button" key={value} aria-pressed={scope === value} title={hint} aria-label={label}
                onClick={() => { onScope(value); onStatus("all"); resetSelection(); }}><Icon name={icon} size={14} /></button>)}
          </div>
          <div className="board-filters" role="group" aria-label={labels.filter}>
            <button type="button" aria-pressed={status === "unread"} onClick={() => onStatus(status === "unread" ? "all" : "unread")}>
              {copy.unread}<b>{counts.unread}</b>
            </button>
          </div>
          <div className="board-layout" role="group" aria-label={copy.layout}>
            {(["cols", "rows"] as const).map(axis => <label key={axis} title={copy[axis]}>{copy[axis]}
              <select value={layout[axis]} aria-label={copy[axis]} disabled={axis === "rows" && auto} onChange={event => {
                const next = { ...layout, [axis]: Number(event.target.value) };
                setLayout(next); setLimit(next.cols ? next.cols * next.rows : autoPage);
                try { localStorage.setItem(layoutKey, JSON.stringify(next)); } catch { /* storage is optional */ }
              }}>{axis === "cols" && <option value={0}>{copy.auto}</option>}
                {layoutChoices.map(n => <option key={n} value={n}>{n}</option>)}</select></label>)}
          </div>
          <button type="button" className="board-new-button" onClick={onNew} title={composerText.newConversationButton + " (N)"}
            aria-label={composerText.newConversationButton}><Icon name="plus" size={14} />{composerText.newConversationButton}</button>
          <span className="board-count" role="status" title={copy.shown}>
            {ordered.length === total ? total : `${ordered.length} / ${total}`} {copy.cards}
          </span>
          <label className="board-search"><Icon name="search" size={15} />
            <input type="search" ref={search} value={query} placeholder={text.search} aria-label={text.search}
              onChange={event => { setQuery(event.target.value); setLimit(pageSize); deselect(); }} />
            {!query && <kbd>/</kbd>}
          </label>
        </div>
        <div className="board-attention" data-empty={!attention.length}>
          <div><strong>{copy.attention}</strong>
            {attention.map(card => {
              const error = card.attention === "error" || card.attention === "child-error";
              const ready = card.attention === "results-ready";
              const label = ready ? copy.resultsReady : card.attention === "child-error" ? copy.childError : error ? labels.error :
                card.attention === "child-approval" ? copy.child : labels.waiting;
              return <button type="button" key={card.id} data-error={error} onClick={() => reveal(card.id)}
                title={(card.session.title || text.untitled) + " · " + label}>
                {ready ? <Icon name="alert" size={14} /> : <StatusDot status={error ? "error" : "waiting_approval"} />}
                <span>{card.session.title || text.untitled}</span><small>{label}</small>
              </button>;
            })}
          </div>
        </div>
        <section className="board-scroll" aria-label={copy.board}>
          <div className="board-grid" ref={grid} {...gridEvents}>
            {ordered.map(card => <div className="board-cell" key={card.id} data-cell={card.id}
              onAnimationEnd={event => {
                if (event.animationName === "completion-wave") event.currentTarget.classList.remove("board-wave");
              }}>
              <SessionCard card={card} selected={card === current} expanded={card === current && !!expanded} previews={previews}
                now={clock} onSelect={() => setSelected(card.id)} onOpen={onOpen}
                onRead={() => { if (card.unread && card.session.lastTurnMarkerAt) markCompletionSeen(card.id, card.session.lastTurnMarkerAt); }}
                onExpand={() => { setSelected(card.id); setAnchor(findCard(card.id)); }} />
            </div>)}
          </div>
          {!ordered.length && <div className="board-empty" role="status">{loading ? text.loading : text.noMatch}</div>}
          {remaining > 0 && <button type="button" className="text-button board-more" onClick={() => setLimit(limit + page)}>
            {text.showMoreSessions.replace("{n}", String(remaining))}
          </button>}
        </section>
      </div>
      {current && anchor && <BoardPanel card={current} anchor={anchor} previews={previews} maximized={maximized}
        onMaximize={() => setMaximized(value => !value)} onClose={close} onOpen={onOpen} />}
    </div>
    <BoardDock card={current} onEscape={escape} onDeselect={deselect} />
  </>;
}
