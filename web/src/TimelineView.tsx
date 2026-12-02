import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import { groupBlocks, timelineAnchorIndex, type TimelineRow } from "./timeline";
import { TimelineBlock } from "./components";
import type { ComposerToken } from "./controlState";
import { MessageFiles, MessageImages } from "./MessageAttachments";
import type { BlockViewState, LayoutChange } from "./components";
import { ToolGroup } from "./ToolGroup";
import type { ToolCall } from "./toolRows";
import type { PathRoots } from "./toolPaths";
import { sessionCache, useSession } from "./data";
import { labels, text } from "./strings";
import { Icon, Spinner } from "./icons";
import { ErrorSessionContext } from "./errorAcknowledgment";
import { TaskContext } from "./TaskContext";

const RowContent = memo(
  function RowContent({
    row,
    roots,
    views,
    onLayoutChange,
    showReasoning,
    showInjected,
    planKey,
    toolOpen,
    onToolToggle,
  }: {
    row: TimelineRow;
    roots: PathRoots;
    views: Map<string, BlockViewState>;
    onLayoutChange: LayoutChange;
    showReasoning: boolean;
    showInjected: boolean;
    planKey?: string;
    toolOpen?: boolean;
    onToolToggle?: (open: boolean) => void;
  }) {
    const [open, setOpen] = useState(false);
    const content = row.blocks.map((block) => (
      <TimelineBlock
        key={block.key}
        block={block}
        roots={roots}
        views={views}
        onLayoutChange={onLayoutChange}
        showReasoning={showReasoning}
        showInjected={showInjected}
        latestPlan={block.key === planKey}
      />
    ));
    if (row.blocks.length === 1) return content;
    const injected = row.blocks[0].k === "msg" && !!row.blocks[0].injected;
    if (!injected) return <ToolGroup blocks={row.blocks as ToolCall[]} groupKey={row.key} expanded={toolOpen ?? false} onToggle={onToolToggle!} views={views} onLayoutChange={onLayoutChange} roots={roots} />;
    return (
      <details className="injected-group" open={showInjected || open} key={String(showInjected)} onToggle={event => setOpen(event.currentTarget.open)}>
        <summary><Icon name="layers" size={13} /> {row.blocks.length} {text.injectedMessages}</summary>
        {showInjected || open ? content : null}
      </details>
    );
  },
  (previous, next) =>
    previous.roots === next.roots &&
    previous.views === next.views &&
    previous.onLayoutChange === next.onLayoutChange &&
    previous.showReasoning === next.showReasoning &&
    previous.showInjected === next.showInjected &&
    previous.planKey === next.planKey &&
    previous.toolOpen === next.toolOpen &&
    previous.row.key === next.row.key &&
    previous.row.blocks.length === next.row.blocks.length &&
    previous.row.blocks.every(
      (block, index) => block === next.row.blocks[index],
    ),
);

// Unmeasured rows above the viewport are laid out with this estimate. When a row is measured, the
// anchor logic shifts scrollTop by the difference, so a closer estimate means smaller corrections
// (visible as jumps while scrolling up). Values follow the current styles: 28px tool rows, 15px/1.6 messages.
const MESSAGE_LINE = 24;
const MESSAGE_CHARS_PER_LINE = 60;
// CJK and other full-width characters take about two Latin character widths.
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/g;
function estimateText(text: string): number {
  let lines = 0;
  for (const line of text.split("\n")) lines += Math.max(1, Math.ceil((line.length + (line.match(WIDE)?.length ?? 0)) / MESSAGE_CHARS_PER_LINE));
  return Math.min(lines, 400) * MESSAGE_LINE;
}
/** Mirrors components.tsx: status rows render only errors; messages need text or attachments. */
export function rendersBlock(block: TimelineRow["blocks"][number]): boolean {
  if (block.k === "msg") return Boolean(block.text.trim() || block.images?.length || block.files?.length);
  return block.k !== "status" || block.status !== "running" && (block.status === "error" || block.marker === "error");
}
export function estimateRowHeight(row: TimelineRow, toolOpen?: boolean): number {
  const block = row.blocks[0];
  if (row.blocks.length > 1) return block.k === "tool" ? 44 + (toolOpen ? row.blocks.length * 28 : 0) : 36;
  switch (block.k) {
    case "msg":
      if (block.role === "system") return 28;
      if (block.role === "user") {
        // Long prompts render collapsed to ten lines plus the expand button.
        const text = estimateText(block.text);
        return (text > 10 * MESSAGE_LINE ? 10 * MESSAGE_LINE + 32 : text) + 64 + (block.images?.length ? 96 : 0);
      }
      return estimateText(block.text) + 40 + (block.images?.length ? 96 : 0);
    case "status":
      return 44;
    case "tool":
    case "reasoning":
    case "other":
      return 32;
    case "plan":
      return 40 + block.entries.length * 24;
    case "approval":
      return 120;
  }
}

function MeasuredRow({
  rowKey,
  onHeight,
  children,
}: {
  rowKey: string;
  onHeight: (key: string, height: number, immediate?: boolean) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    onHeight(rowKey, element.getBoundingClientRect().height, true);
    const observer = new ResizeObserver(() =>
      onHeight(rowKey, element.getBoundingClientRect().height),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [rowKey, onHeight]);
  return (
    <div ref={ref} data-row-key={rowKey} className="virtual-row">
      {children}
    </div>
  );
}

function WorkingIndicator({ active }: { active: boolean }) {
  const [present, setPresent] = useState(active);
  useEffect(() => {
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const finish = () => {
      if (!active && motion.matches) setPresent(false);
    };
    if (active) setPresent(true);
    else finish();
    motion.addEventListener("change", finish);
    return () => motion.removeEventListener("change", finish);
  }, [active]);
  return (
    // Keep this live region mounted outside the virtual window. Only a change
    // in activity changes its text, so streaming and scrolling do not reannounce it.
    <div role="status" aria-label={active ? text.executing : undefined} aria-atomic="true">
      <span className="sr-only">{active ? text.executing : ""}</span>
      {active || present ? (
        <span
          className={`working-indicator${active ? "" : " leaving"}`}
          title={text.executing}
          aria-hidden="true"
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && !active) setPresent(false);
          }}
        >
          <i /><i /><i />
        </span>
      ) : null}
    </div>
  );
}

export function TimelineView({
  id,
  cwd,
  running,
  showReasoning,
  showInjected,
  onConnection,
  initialPrompt,
  initialTokens = [],
}: {
  id: string;
  cwd?: string;
  running: boolean;
  showReasoning: boolean;
  showInjected: boolean;
  onConnection: (state: import("./data").Connection | undefined) => void;
  initialPrompt?: string;
  initialTokens?: ComposerToken[];
}) {
  const roots = useMemo(() => ({ cwd }), [cwd]);
  const cache = useMemo(() => sessionCache(id), [id]);
  const data = useSession(cache);
  const tasks = useContext(TaskContext);
  // A running foreground tool already shows its own spinner; the three dots mean "thinking" and only show without one.
  const toolRunning = useMemo(() => {
    const blocks = data.timeline.blocks;
    for (let index = blocks.length - 1; index >= 0; index--) {
      const block = blocks[index];
      if (block.k === "msg" && block.role === "user" && !block.injected) return false;
      if (block.k === "tool" && block.status === "running" && !block.background && !block.taskId) return true;
    }
    return false;
  }, [data.timeline.blocks]);
  const working = running && !data.loading && !data.detached && !toolRunning;
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const interactionAnchor = useRef<{ target: HTMLElement; offset: number } | undefined>(undefined);
  const expectedTop = useRef<number | undefined>(undefined);
  const follow = useRef(cache.scroll.follow);
  const initial = useRef(true);
  const lastRead = useRef(data.newEvents);
  const [following, setFollowing] = useState(follow.current);
  const [manualToolGroups, setManualToolGroups] = useState(() => new Map(cache.toolGroups));
  const [viewport, setViewport] = useState({
    top: cache.scroll.top,
    height: 800,
  });
  const [measurement, setMeasurement] = useState(0);
  const heights = useRef(cache.rowHeights);
  // scrollTop records where the viewport was when the anchor was taken; a different scrollTop
  // later means the user scrolled since, so the anchor is stale and must be taken again.
  const anchor = useRef<{ key: string; offset: number; scrollTop: number } | undefined>(undefined);
  const focused = useRef<unknown>(undefined);
  const pagingAnchor = useRef<{ key: string; offset: number } | undefined>(
    undefined,
  );
  const paging = useRef(false);
  const [loadOlderAfterScroll, setLoadOlderAfterScroll] = useState(false);
  const prependSnapshot = useRef<{ height: number; top: number; revision: number } | undefined>(undefined);
  const scrollFrame = useRef(0);
  const measureFrame = useRef(0);
  const rows = useMemo(
    () => groupBlocks(data.timeline.blocks.map(block => {
      if (block.k !== "tool") return block;
      const task = tasks.session?.tasks?.find(task => task.toolUseId === block.key.slice(2));
      return task ? { ...block, taskId: task.id, background: task.background } : block;
    // Rows that render nothing would be laid out at their estimate and then measured at 0,
    // shifting the content on every turn while scrolling up.
    })).filter(row => row.blocks.length > 1 || rendersBlock(row.blocks[0])),
    [data.timeline.blocks, tasks.session?.tasks],
  );
  const planKey = data.timeline.blocks.findLast(
    (block) => block.k === "plan",
  )?.key;
  const offsets = useMemo(() => {
    const result = [0];
    for (const row of rows)
      result.push(result.at(-1)! + (heights.current.get(row.key) ?? estimateRowHeight(row, manualToolGroups.get(row.key))));
    return result;
  }, [rows, measurement, manualToolGroups]);

  useEffect(() => {
    // Jump once per focus request; re-running on every measurement would pin the view to the task.
    if (!tasks.focus || focused.current === tasks.focus) return;
    const index = rows.findIndex(row => row.blocks.some(block => block.key === `t:${tasks.focus!.callId}`));
    if (index < 0 || !scrollRef.current) return;
    focused.current = tasks.focus;
    if (rows[index].blocks.length > 1 && !cache.toolGroups.get(rows[index].key)) {
      cache.toolGroups.set(rows[index].key, true);
      setManualToolGroups(new Map(cache.toolGroups));
    }
    follow.current = false;
    setFollowing(false);
    scrollRef.current.scrollTop = offsets[index] ?? 0;
    setViewport(previous => ({ ...previous, top: scrollRef.current!.scrollTop }));
  }, [tasks.focus, rows, offsets]);

  const capture = useCallback(() => {
    const element = scrollRef.current;
    if (!element || follow.current) return;
    const rect = element.getBoundingClientRect();
    for (const row of element.querySelectorAll<HTMLElement>("[data-row-key]")) {
      const bounds = row.getBoundingClientRect();
      if (bounds.height > 0 && bounds.bottom > rect.top && bounds.top < rect.bottom) {
        anchor.current = { key: row.dataset.rowKey!, offset: bounds.top - rect.top, scrollTop: element.scrollTop };
        return;
      }
    }
    anchor.current = undefined;
  }, []);

  const anchorStale = useCallback(() => Boolean(anchor.current && scrollRef.current &&
    Math.abs(scrollRef.current.scrollTop - anchor.current.scrollTop) > 1), []);

  const onLayoutChange = useCallback<LayoutChange>((target, reveal = false) => {
    const element = scrollRef.current;
    if (!element) return;
    const offset = target.getBoundingClientRect().top - element.getBoundingClientRect().top;
    interactionAnchor.current = { target, offset: reveal ? Math.max(8, offset) : offset };
    follow.current = false;
    setFollowing(false);
    anchor.current = undefined;
    pagingAnchor.current = undefined;
  }, []);

  const onHeight = useCallback(
    (key: string, height: number, immediate = false) => {
      if (Math.abs((heights.current.get(key) ?? 0) - height) < 1) return;
      if (!pagingAnchor.current && !interactionAnchor.current && (!anchor.current || anchorStale())) capture();
      heights.current.set(key, height);
      if (immediate) { setMeasurement(value => value + 1); return; }
      if (!measureFrame.current)
        measureFrame.current = requestAnimationFrame(() => {
          measureFrame.current = 0;
          setMeasurement((value) => value + 1);
        });
    },
    [capture, anchorStale],
  );

  useEffect(() => {
    void cache.open();
    return () => {
      const element = scrollRef.current;
      if (element) {
        cache.scroll = {
          top: element.scrollTop,
          follow: follow.current,
          anchor: anchor.current?.key,
          offset: anchor.current?.offset,
          firstSeq: cache.value.timeline.firstSeq,
        };
      }
      cache.close();
      onConnection(undefined);
      cancelAnimationFrame(scrollFrame.current);
      cancelAnimationFrame(measureFrame.current);
    };
  }, [cache, onConnection]);
  useEffect(
    () => onConnection(data.connection),
    [data.connection, onConnection],
  );

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || data.loading) return;
    if (initial.current) {
      initial.current = false;
      if (!follow.current && cache.scroll.anchor)
        pagingAnchor.current = {
          key: cache.scroll.anchor,
          offset: cache.scroll.offset ?? 0,
        };
      else
        element.scrollTop = follow.current
          ? element.scrollHeight
          : cache.scroll.top;
    }
    const selectedText = !window.getSelection()?.isCollapsed;
    if (selectedText) {
      follow.current = false;
      setFollowing(false);
    }
    if (interactionAnchor.current) {
      const { target, offset } = interactionAnchor.current;
      element.scrollTop += target.getBoundingClientRect().top - element.getBoundingClientRect().top - offset;
      interactionAnchor.current = undefined;
    } else if (follow.current && !paging.current && !data.olderLoading) {
      element.scrollTop = element.scrollHeight;
      lastRead.current = data.newEvents;
    } else if (pagingAnchor.current || anchor.current) {
      // A render can land between the user's scroll and the next scroll frame; restoring the old
      // anchor there would undo the scroll, so take the anchor again from the current position.
      if (!pagingAnchor.current && anchorStale()) capture();
      const target = pagingAnchor.current || anchor.current;
      if (!target) { expectedTop.current = element.scrollTop; setViewport({ top: element.scrollTop, height: element.clientHeight }); return; }
      const index = timelineAnchorIndex(rows, target.key);
      const contentTop = contentRef.current
        ? contentRef.current.getBoundingClientRect().top -
          element.getBoundingClientRect().top +
          element.scrollTop
        : 40;
      if (index >= 0)
        element.scrollTop = contentTop + offsets[index] - target.offset;
      else if (prependSnapshot.current && prependSnapshot.current.revision !== data.olderRevision)
        element.scrollTop = prependSnapshot.current.top + element.scrollHeight - prependSnapshot.current.height;
    }
    // The scroll anchor stays until the next scroll or interaction replaces it, so rows that are
    // measured later (ResizeObserver) are still corrected against what the user was looking at.
    if (follow.current) anchor.current = undefined;
    else if (anchor.current) anchor.current.scrollTop = element.scrollTop;
    expectedTop.current = element.scrollTop;
    setViewport({ top: element.scrollTop, height: element.clientHeight });
  }, [data, offsets, rows, cache, working]);

  const loadOlder = useCallback(async () => {
    if (paging.current || cache.value.olderLoading || !cache.value.hasOlder) return;
    paging.current = true;
    follow.current = false;
    setFollowing(false);
    capture();
    pagingAnchor.current = anchor.current;
    const element = scrollRef.current;
    if (element) prependSnapshot.current = { height: element.scrollHeight, top: element.scrollTop, revision: cache.value.olderRevision };
    try { await cache.older(); }
    finally {
      paging.current = false;
      setMeasurement(value => value + 1);
    }
  }, [cache, capture]);
  useLayoutEffect(() => {
    // A large scroll can move past the mounted rows. Page after the new window renders.
    if (!loadOlderAfterScroll) return;
    setLoadOlderAfterScroll(false);
    if (!follow.current) void loadOlder();
  }, [loadOlder, loadOlderAfterScroll]);
  async function resume() {
    follow.current = true;
    pagingAnchor.current = undefined;
    prependSnapshot.current = undefined;
    setFollowing(true);
    if (data.detached) {
      try {
        await cache.tail();
        await cache.fillGap();
      } catch {
        await cache.retry();
      }
    }
    lastRead.current = cache.value.newEvents;
    if (scrollRef.current)
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    setViewport((value) => ({
      ...value,
      top: scrollRef.current?.scrollTop ?? 0,
    }));
  }
  useEffect(() => {
    const selection = () => {
      const selected = window.getSelection();
      if (
        selected &&
        !selected.isCollapsed &&
        scrollRef.current?.contains(selected.anchorNode)
      ) {
        follow.current = false;
        setFollowing(false);
      }
    };
    const end = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        event.key === "End" &&
        !(event.target instanceof HTMLInputElement) &&
        !(event.target instanceof HTMLTextAreaElement)
      ) {
        event.preventDefault();
        void resume();
      }
    };
    document.addEventListener("selectionchange", selection);
    window.addEventListener("keydown", end);
    return () => {
      document.removeEventListener("selectionchange", selection);
      window.removeEventListener("keydown", end);
    };
  });

  function onScroll() {
    if (scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      const element = scrollRef.current!;
      const nearBottom =
        element.scrollHeight - element.scrollTop - element.clientHeight < 80;
      const selectedText = !window.getSelection()?.isCollapsed;
      const adjusted =
        (expectedTop.current !== undefined &&
          Math.abs(expectedTop.current - element.scrollTop) < 2) ||
        // Replacing estimated rows can emit scroll without moving the viewport.
        Math.abs(viewport.top - element.scrollTop) < 2;
      expectedTop.current = undefined;
      if (!adjusted && !paging.current && !cache.value.olderLoading) {
        pagingAnchor.current = undefined;
        prependSnapshot.current = undefined;
      }
      if (!adjusted && !paging.current && !cache.value.olderLoading)
        follow.current = nearBottom && !selectedText && !cache.value.detached;
      setFollowing(follow.current);
      if (follow.current) lastRead.current = cache.value.newEvents;
      setViewport({ top: element.scrollTop, height: element.clientHeight });
      if (!adjusted || !anchor.current) capture();
      cache.scroll = {
        top: element.scrollTop,
        follow: follow.current,
        anchor: anchor.current?.key,
        offset: anchor.current?.offset,
        firstSeq: cache.value.timeline.firstSeq,
      };
      // Keep this anchor: it was taken before the new virtual window mounts, so rows measured
      // during that render are corrected back to this position instead of the shifted one.
      if (
        !adjusted &&
        element.scrollTop < 100 &&
        !initial.current &&
        cache.value.hasOlder &&
        !cache.value.olderLoading &&
        !paging.current &&
        !follow.current
      )
        setLoadOlderAfterScroll(true);
    });
  }

  // Binary search the measured cumulative heights, retaining an 800px overscan.
  function rowAt(position: number) {
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (offsets[middle + 1] < position) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  const start = Math.max(0, rowAt(Math.max(0, viewport.top - 40 - 800)));
  const end = Math.min(
    rows.length,
    rowAt(viewport.top + viewport.height + 800) + 1,
  );
  const unseen = Math.max(0, data.newEvents - lastRead.current);
  return (
    <ErrorSessionContext.Provider value={id}><div className="timeline-container">
      {data.error ? (
        <div className="inline-error" role="status">
          {data.error}{" "}
          <button className="text-button" onClick={() => void cache.retry()}>
            {text.retry}
          </button>
        </div>
      ) : null}
      <div
        ref={scrollRef}
        className="timeline-scroll"
        onScroll={onScroll}
        tabIndex={0}
        aria-label={labels.timeline}
        aria-busy={data.loading}
      >
        <div className="history-control">
          {data.loading ? (
            text.loading
          ) : data.hasOlder ? (
            <button
              className="text-button"
              disabled={data.olderLoading}
              onClick={() => {
                void loadOlder();
              }}
            >
              {data.olderLoading ? (
                <>
                  <Spinner size={12} />{" "}
                  {text.loading}
                </>
              ) : (
                text.older
              )}
            </button>
          ) : (
            text.beginning
          )}
        </div>
        {data.detached ? (
          <p className="memory-notice">{text.retained}</p>
        ) : null}
        <div
          ref={contentRef}
          className="virtual-content"
          style={{
            paddingTop: offsets[start],
            paddingBottom: offsets.at(-1)! - offsets[end],
          }}
        >
          {data.loading && initialPrompt !== undefined ? <article className="timeline-block message message-user"><div className="message-main">
            <MessageImages images={initialTokens.filter(token => token.item?.type === "image" && token.src).map(token => ({ src: token.src! }))} />
            <p className="message-text">{initialPrompt}</p>
            <MessageFiles files={initialTokens.flatMap(token => token.item?.type === "file" ? [{ name: token.name, path: token.item.path }] : [])} />
          </div></article> : null}
          {rows.slice(start, end).map((row) => (
            <MeasuredRow key={row.key} rowKey={row.key} onHeight={onHeight}>
              <RowContent
                key={row.blocks[0].k === "msg" ? String(showInjected) : undefined}
                row={row}
                roots={roots}
                views={cache.blockViews}
                onLayoutChange={onLayoutChange}
                showReasoning={showReasoning}
                showInjected={showInjected}
                planKey={planKey}
                toolOpen={manualToolGroups.get(row.key)}
                onToolToggle={(open) => {
                  cache.toolGroups.set(row.key, open);
                  setManualToolGroups(new Map(cache.toolGroups));
                }}
              />
            </MeasuredRow>
          ))}
        </div>
        <div className="timeline-tail">
          <MeasuredRow rowKey="working" onHeight={onHeight}>
            <WorkingIndicator active={working || data.loading && initialPrompt !== undefined} />
          </MeasuredRow>
        </div>
        {!data.loading && !rows.length && !working ? (
          <div className="empty-state">{text.emptyTimeline}</div>
        ) : null}
      </div>
      {!following ? (
        <button className="new-content" onClick={() => void resume()} aria-label={text.follow} title={`${unseen > 0 ? `${unseen} ${text.newContent} · ` : ""}${text.follow}`}>
          <Icon name="arrowDown" size={16} />
        </button>
      ) : null}
      <span className="sr-only" role="status" aria-live="polite">
        {unseen > 0 && !following ? `${unseen} ${text.newContent}` : ""}
      </span>
    </div></ErrorSessionContext.Provider>
  );
}
