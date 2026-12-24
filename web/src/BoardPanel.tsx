import { useId, useLayoutEffect, useMemo, useRef } from "react";
import { KindIcon } from "./brandIcons";
import type { CardModel } from "./cardModel";
import { currentReply, derivePreview, isCollectPrompt, replySummary, useCardPreviews, type CardPreview } from "./cardPreview";
import { BoardCodexResults } from "./CodexResultsNotice";
import { ContextRing, Markdown, StatusDot } from "./components";
import { api, useCatalog } from "./data";
import { isActiveDescendant } from "./delegatedActivity";
import { Icon } from "./icons";
import { MachineBadge } from "./MachineBadge";
import type { HubEvent, Page } from "./model";
import { ActionText, CardApprovals, CardIndicator, CardRecovery, cardStatusLabel, childErrorSummary, CollectTag, handleApprovalKey, TurnElapsed } from "./SessionCard";
import { formatDuration } from "./SessionDetails";
import { controlText, detailText, locale, statusText, subsessionCount, text } from "./strings";
import { exactTime } from "./utils";
import "./boardPanel.css";

const copy = locale === "zh" ? {
  full: "打开完整对话", maximize: "最大化", restore: "还原大小", close: "关闭",
  prompt: "最近提示", asked: "提问于", reply: "最终回复", latest: "最近回复", actions: "最近操作",
} : {
  full: "Open full conversation", maximize: "Maximize", restore: "Restore size", close: "Close",
  prompt: "Latest prompt", asked: "Asked at", reply: "Final reply", latest: "Latest reply", actions: "Recent actions",
};

interface BoardPanelProps {
  card: CardModel;
  previews: ReadonlyMap<string, CardPreview>;
  anchor: HTMLElement;
  maximized: boolean;
  onMaximize: () => void;
  onClose: () => void;
  onOpen: (id: string) => void;
}

// The layer excludes both the top bar and the dock, even as the composer grows.
function positionPanel(panel: HTMLElement, area: DOMRect, card: DOMRect, maximized: boolean) {
  const gap = area.width < 600 ? 8 : 16;
  const width = Math.min(Math.max(680, card.width), area.width - gap * 2);
  const height = Math.min(540, window.innerHeight * 0.7, area.height - gap * 2);
  const left = card.left - area.left;
  const top = card.top - area.top;
  const x = left < area.width * 0.28 ? left : left + card.width > area.width * 0.72
    ? left + card.width - width : left + (card.width - width) / 2;
  const y = top + card.height / 2 <= area.height / 2 ? top : top + card.height - height;
  Object.assign(panel.style, maximized ? { left: "0", top: "0", width: "100%", height: "100%" } : {
    left: `${Math.max(gap, Math.min(x, area.width - width - gap))}px`,
    top: `${Math.max(gap, Math.min(y, area.height - height - gap))}px`,
    width: `${width}px`,
    height: `${height}px`,
  });
}

function usePanelPlacement(anchor: HTMLElement, maximized: boolean) {
  const panelRef = useRef<HTMLElement>(null);
  const animation = useRef<Animation | undefined>(undefined);
  useLayoutEffect(() => {
    const panel = panelRef.current!;
    panel.focus({ preventScroll: true });
    return () => {
      animation.current?.cancel();
      panel.style.removeProperty("width");
      // React removes inert from the grid during this same commit. Leave dock focus intact.
      queueMicrotask(() => {
        if (!panel.isConnected && anchor.isConnected && document.activeElement === document.body) {
          anchor.focus({ preventScroll: true });
        }
      });
    };
  }, [anchor]);
  useLayoutEffect(() => {
    const panel = panelRef.current!;
    const layer = panel.parentElement!;
    const opening = !panel.style.width;
    const from = (opening ? anchor : panel).getBoundingClientRect();
    animation.current?.cancel();
    const place = () => positionPanel(panel, layer.getBoundingClientRect(), anchor.getBoundingClientRect(), maximized);
    place();
    const to = panel.getBoundingClientRect();
    if (to.width && to.height && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const transform = `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`;
      const styles = getComputedStyle(panel);
      animation.current = panel.animate([{ transform }, { transform: "none" }], {
        duration: opening ? 260 : 300,
        easing: styles.getPropertyValue(opening ? "--panel-spring" : "--ease").trim(),
      });
    }
    const observer = new ResizeObserver(place);
    observer.observe(layer);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [anchor, maximized]);
  return panelRef;
}

async function loadChildPreview(id: string, signal: AbortSignal) {
  const page = await api<Page<HubEvent>>(`/api/sessions/${encodeURIComponent(id)}/events?tail=1&limit=40`, signal);
  return derivePreview(page.items);
}

function PanelChildren({ card, previews, onOpen }: Pick<BoardPanelProps, "card" | "previews" | "onOpen">) {
  // The board already loads all active descendants while this panel is open.
  const inactive = useMemo(() => card.state === "offline" ? [] :
    card.children.filter(child => !isActiveDescendant(child) && child.status !== "error"), [card]);
  const completed = useCardPreviews(inactive, loadChildPreview);
  const children = card.childError && card.childError.parentSessionId !== card.id ? [card.childError, ...card.children] : card.children;
  return <section>
    <h3>{subsessionCount(children.length)}</h3>
    {children.map(child => {
      const active = isActiveDescendant(child);
      const preview = (active ? previews : completed).get(child.sessionId);
      const reply = currentReply(child, preview);
      const failed = child.status === "error" && !child.stale && card.state !== "offline";
      const summary = failed ? childErrorSummary(child) : active ? preview?.currentAction : reply && replySummary(reply);
      const title = child.title || child.nativeId;
      return <button type="button" className="board-panel-child" key={child.sessionId}
        title={title} onClick={() => onOpen(child.sessionId)}>
        <StatusDot status={child.status} stale={child.stale} />
        <strong>{title}</strong>
        {active && summary ? <ActionText value={summary} />
          : <span className={"sc-line" + (active ? " sc-mono" : "")} data-error={failed} title={summary}>{summary || statusText[child.status]}</span>}
        <Icon name="chevronRight" />
      </button>;
    })}
  </section>;
}

export function BoardPanel({ card, previews, anchor, maximized, onMaximize, onClose, onOpen }: BoardPanelProps) {
  const panel = usePanelPlacement(anchor, maximized);
  const titleId = useId();
  const { machines } = useCatalog();
  const { session, state } = card;
  const title = session.title || session.nativeId;
  const preview = previews.get(card.id);
  const prompt = preview?.fullPrompt ?? preview?.lastPrompt;
  const reply = currentReply(session, preview);
  const now = Date.now();
  const model = session.details?.model;
  const resizeLabel = maximized ? copy.restore : copy.maximize;
  // The recovery block above already shows the last two.
  const actions = (state === "stalled" || state === "error" ? preview?.recent.slice(0, -2) : preview?.recent) ?? [];
  const approvals = state !== "offline" && (state === "waiting" || card.childApproval);
  return <div className="board-panel-layer" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={panel} className="board-panel" role="dialog" aria-modal="false" aria-labelledby={titleId}
      tabIndex={-1} data-state={state} data-maximized={maximized} onKeyDown={handleApprovalKey}>
      <header className="board-panel-heading" onDoubleClick={event => {
        if (!(event.target as Element).closest("button")) onMaximize();
      }}>
        <CardIndicator card={card} />
        <h2 id={titleId} title={title}>{title}</h2>
        <button type="button" className="header-icon-button board-panel-open" aria-label={copy.full} title={copy.full}
          onClick={() => onOpen(card.id)}><Icon name="conversation" /><span>{copy.full}</span></button>
        <button type="button" className="header-icon-button" aria-label={resizeLabel} title={`${resizeLabel} (M)`}
          aria-pressed={maximized} onClick={onMaximize}><Icon name={maximized ? "minimize" : "expand"} /></button>
        <button type="button" className="header-icon-button" aria-label={copy.close} title={copy.close} onClick={onClose}>
          <Icon name="x" size={16} />
        </button>
      </header>
      <div className="board-panel-scroll" tabIndex={0} aria-label={detailText.heading}>
        <div className="board-panel-content">
          {(state === "stalled" || state === "error") && <section className="board-panel-recovery" key={state}>
            <CardRecovery key={session.lastTurnMarkerAt ?? session.lastPromptAt} card={card} expanded now={now} preview={preview} onOpen={onOpen} />
          </section>}
          <div className="board-panel-meta">
            <span><KindIcon kind={session.kind} />{cardStatusLabel(card)}</span>
            {!card.local ? <MachineBadge machine={machines.find(item => item.name === session.machine)} /> : null}
            {model && <span>{model.displayName || model.id}</span>}
            {session.cwd && <span className="mono"><Icon name="folder" />{session.cwd}</span>}
            {session.context && <span>{detailText.context}<ContextRing context={session.context} /></span>}
            {session.lastPromptAt && <span>{copy.asked} {exactTime(session.lastPromptAt)}</span>}
            {state === "running" ? <span><TurnElapsed session={session} now={now} /></span> :
              preview?.turnDurationMs !== undefined && <span>{detailText.turnDuration} {formatDuration(preview.turnDurationMs)}</span>}
          </div>
          {state === "offline" && <p>{text.offlineBanner}</p>}
          {approvals && <section>
            <h3>{controlText.pendingApprovals}</h3>
            <CardApprovals card={card} expanded onOpen={onOpen} />
          </section>}
          {state !== "offline" && !!session.uncollectedCodexResults?.length && <BoardCodexResults key={card.id} session={session} />}
          {prompt && <section><h3>{copy.prompt}</h3><p>{isCollectPrompt(prompt) ? <CollectTag /> : prompt}</p></section>}
          {reply && <section>
            <h3>{session.lastTurnMarker === "completed" ? copy.reply : copy.latest}</h3>
            <div className="board-panel-reply"><Markdown value={reply} /></div>
          </section>}
          {actions.length > 0 && <section>
            <h3>{copy.actions}</h3>
            <ol className="board-panel-actions">
              {actions.map(({ at, text }, index) => <li key={index}>
                {at && <time dateTime={at}>{exactTime(at, now)}</time>}
                <ActionText value={text} />
              </li>)}
            </ol>
          </section>}
          {card.children.length > 0 && <PanelChildren card={card} previews={previews} onOpen={onOpen} />}
        </div>
      </div>
    </section>
  </div>;
}
