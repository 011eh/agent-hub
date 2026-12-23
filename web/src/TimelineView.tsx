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
import { blockFailure, groupBlocks, isHookFeedback, timelineAnchorIndex, type TimelineRow, type ActivityBlock } from "./timeline";
import { sameFailure } from "../../src/model/failures.ts";
import { TimelineBlock } from "./components";
import type { ComposerToken } from "./controlState";
import { usePendingSessionActions, useSessionDelivery } from "./ControlUI";
import type { BlockViewState, LayoutChange } from "./components";
import { ToolGroup } from "./ToolGroup";
import type { PathRoots } from "./toolPaths";
import { sessionCache, useCatalog, useSession } from "./data";
import { labels, text } from "./strings";
import { Icon, Spinner } from "./icons";
import { ErrorSessionContext } from "./errorAcknowledgment";
import { TaskContext } from "./TaskContext";
import { displayTask } from "./taskState";
import { useActivityDetail, type ActivityDetail } from "./activityDetail";
import { compactionBlocks } from "./compaction";
import { hasVisibleText } from "../../src/model/session.ts";
import { timelineMotionStateFor, unseenTimelineRowKeys } from "./timelineMotion";
import { composerImages } from "./sessionSends";
import { prefixedPrompt } from "../../src/model/session.ts";
import type { FileOpenResult } from "./FilePanel";
import { insertEchoesAtSendBoundary } from "./echoOrder";

const RowContent = memo(
  function RowContent({
    row,
    roots,
    views,
    onLayoutChange,
    showReasoning,
    showInjected,
    activityDetail,
    planKey,
    toolOpen,
    onToolToggle,
    onOpenFile,
    onOpenDefaultFile,
    fileOpenAllowed,
  }: {
    row: TimelineRow;
    roots: PathRoots;
    views: Map<string, BlockViewState>;
    onLayoutChange: LayoutChange;
    showReasoning: boolean;
    showInjected: boolean;
    activityDetail: ActivityDetail;
    planKey?: string;
    toolOpen?: boolean;
    onToolToggle?: (open: boolean) => void;
    onOpenFile?: (path: string, line?: number) => void;
    onOpenDefaultFile?: (path: string) => Promise<FileOpenResult>;
    fileOpenAllowed: boolean;
  }) {
    const content = row.blocks.map((block) => (
      <TimelineBlock
        key={row.blocks.length === 1 ? row.key : block.key}
        block={block}
        roots={roots}
        views={views}
        onLayoutChange={onLayoutChange}
        showReasoning={showReasoning}
        showInjected={showInjected}
        activityDetail={activityDetail}
        latestPlan={block.key === planKey}
        onOpenFile={onOpenFile}
        onOpenDefaultFile={onOpenDefaultFile}
        fileOpenAllowed={fileOpenAllowed}
      />
    ));
    if (row.kind === "process" && !(row.blocks.length === 1 && row.blocks[0].k === "reasoning")) return <ToolGroup activityDetail={activityDetail} blocks={row.blocks as ActivityBlock[]} showReasoning={showReasoning} groupKey={row.key} expanded={toolOpen ?? false} onToggle={onToolToggle!} views={views} onLayoutChange={onLayoutChange} roots={roots} onOpenFile={onOpenFile} onOpenDefaultFile={onOpenDefaultFile} fileOpenAllowed={fileOpenAllowed} />;
    if (row.blocks.length === 1) return content;
    const injected = row.blocks[0].k === "msg" && !!row.blocks[0].injected;
    if (!injected || activityDetail !== "detailed") return content;
    return (
      <details className="injected-group" open={showInjected} key={String(showInjected)}>
        <summary><Icon name="layers" size={13} /> {row.blocks.length} {text.injectedMessages}</summary>
        {content}
      </details>
    );
  },
  (previous, next) =>
    previous.roots === next.roots &&
    previous.views === next.views &&
    previous.onLayoutChange === next.onLayoutChange &&
    previous.showReasoning === next.showReasoning &&
    previous.showInjected === next.showInjected &&
    previous.activityDetail === next.activityDetail &&
    previous.planKey === next.planKey &&
    previous.toolOpen === next.toolOpen &&
    previous.onOpenFile === next.onOpenFile &&
    previous.onOpenDefaultFile === next.onOpenDefaultFile &&
    previous.fileOpenAllowed === next.fileOpenAllowed &&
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
export function rendersBlock(block: TimelineRow["blocks"][number], showReasoning = true): boolean {
  if (block.k === "reasoning") return showReasoning;
  if (block.k === "msg") return Boolean(hasVisibleText(block.text) || block.images?.length || block.files?.length || block.questions?.length);
  return block.k !== "status" || block.status !== "running" && (block.status === "error" || block.marker === "error");
}
export function estimateRowHeight(row: TimelineRow, toolOpen?: boolean, showReasoning = true, activityDetail: ActivityDetail = "standard"): number {
  const block = row.blocks[0];
  if (row.kind === "process") {
    const visibleSteps = row.blocks.filter(step => step.k !== "reasoning" || showReasoning).length;
    if (!visibleSteps) return 0;
    if (row.blocks.length === 1 && block.k === "reasoning") return estimateText(block.text) + 44;
    const hasRunning = row.blocks.some(step => step.k === "tool" && step.status === "running");
    const summaryHeight = activityDetail === "compact" ? 32 : activityDetail === "detailed" ? (hasRunning ? 68 : 50) : (hasRunning ? 50 : 32);
    return summaryHeight + (toolOpen ? visibleSteps * (activityDetail === "detailed" ? 220 : 28) : 0);
  }
  if (row.blocks.length > 1) return 36;
  switch (block.k) {
    case "subagent_message":
      return 30;
    case "msg":
      if (block.questions?.length) return 64 + block.questions.reduce((height, question) => height + estimateText(question.question), 0);
      if (block.injected) return 30;
      if (isHookFeedback(block)) return estimateText(block.text) + 28;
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

// Keep measurements for the rendered process state. Reasoning visibility, appended steps and
// manual expansion also change rows outside the mounted window, where no ResizeObserver runs.
function rowHeightKey(row: TimelineRow, open: boolean | undefined, showReasoning: boolean, activityDetail: ActivityDetail): string {
  if (row.kind !== "process") return row.key;
  const steps = row.blocks.filter(block => block.k !== "reasoning" || showReasoning).length;
  return `${row.key}:steps:${steps}:reasoning:${showReasoning}:open:${!!open}:detail:${activityDetail}`;
}

function processGroupOpen(row: TimelineRow, states: Map<string, boolean>): boolean | undefined {
  if (states.has(row.key)) return states.get(row.key);
  // Prepending history can put earlier process steps in an existing group. Reuse the prior
  // group's manual choice through any of its member keys until the next explicit toggle.
  for (const block of row.blocks) {
    const key = `group:${block.key}`;
    if (states.has(key)) return states.get(key);
  }
  return undefined;
}

function MeasuredRow({
  rowKey,
  heightKey = rowKey,
  motionEnter = false,
  onHeight,
  children,
}: {
  rowKey: string;
  heightKey?: string;
  motionEnter?: boolean;
  onHeight: (key: string, height: number) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // A wrapped prompt can collapse in a second commit during layout. Remeasure
  // before the virtual window is recalculated from the first, expanded height.
  useLayoutEffect(() => {
    onHeight(heightKey, ref.current!.getBoundingClientRect().height);
  });
  useLayoutEffect(() => {
    const element = ref.current!;
    const observer = new ResizeObserver(() => onHeight(heightKey, element.getBoundingClientRect().height));
    observer.observe(element, { box: "border-box" });
    return () => observer.disconnect();
  }, [heightKey, onHeight]);
  return (
    <div ref={ref} data-row-key={rowKey} className={`virtual-row${motionEnter ? " motion-enter" : ""}`}>
      {children}
    </div>
  );
}

function WorkingIndicator({ active }: { active: boolean }) {
  return (
    // Keep this live region mounted outside the virtual window. Only a change
    // in activity changes its text, so streaming and scrolling do not reannounce it.
    <div role="status" aria-label={active ? text.executing : undefined} aria-atomic="true">
      <span className="sr-only">{active ? text.executing : ""}</span>
      {active ? (
        <span
          className="working-indicator"
          title={text.executing}
          aria-hidden="true"
        >
          <i /><i /><i />
        </span>
      ) : null}
    </div>
  );
}

const noTokens: ComposerToken[] = [];

export function TimelineView({
  id,
  cwd,
  running,
  showReasoning,
  showInjected,
  onConnection,
  initialPrompt,
  initialTokens = noTokens,
  initialRunning = false,
  onOpenFile,
  onOpenDefaultFile,
  fileOpenAllowed = false,
}: {
  id: string;
  cwd?: string;
  running: boolean;
  showReasoning: boolean;
  showInjected: boolean;
  onConnection: (state: import("./data").Connection | undefined) => void;
  initialPrompt?: string;
  initialTokens?: ComposerToken[];
  initialRunning?: boolean;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenDefaultFile?: (path: string) => Promise<FileOpenResult>;
  fileOpenAllowed?: boolean;
}) {
  const activityDetail = useActivityDetail();
  const roots = useMemo(() => ({ cwd }), [cwd]);
  const cache = useMemo(() => sessionCache(id), [id]);
  const rowMotion = useMemo(() => timelineMotionStateFor(cache), [cache]);
  const data = useSession(cache);
  const delivery = useSessionDelivery();
  const tasks = useContext(TaskContext);
  const catalog = useCatalog();
  const pendingActions = usePendingSessionActions();
  const compactObserved = useRef<{ sessionId: string; active: boolean; at: string } | undefined>(undefined);
  const compacting = tasks.session?.status === "compacting";
  if (compactObserved.current?.sessionId !== id || compactObserved.current.active !== compacting) {
    compactObserved.current = { sessionId: id, active: compacting, at: tasks.session?.updatedAt ?? new Date().toISOString() };
  }
  const presentedBlocks = useMemo(() => compactionBlocks(data.timeline.blocks,
    [...catalog.jobs, ...pendingActions.filter(pending => !catalog.jobs.some(job => job.id === pending.id || job.clientRequestId === pending.clientRequestId))],
    tasks.session, compactObserved.current?.at), [data.timeline.blocks, catalog.jobs, pendingActions, tasks.session]);
  // A running foreground tool already shows its own spinner; the three dots mean "thinking" and only show without one.
  const toolRunning = useMemo(() => {
    const blocks = presentedBlocks;
    for (let index = blocks.length - 1; index >= 0; index--) {
      const block = blocks[index];
      if (block.k === "msg" && block.role === "user" && !block.injected) return false;
      if (block.k === "tool" && block.status === "running" && !block.background && !block.taskId) return true;
    }
    return false;
  }, [presentedBlocks]);
  const working = running && !data.loading && !data.detached && !toolRunning;
  // A new session appears before the agent records its first prompt; echo it until that message arrives.
  const pendingPrompt = initialPrompt !== undefined && !data.hasOlder &&
    !data.timeline.blocks.some(block => block.k === "msg" && block.role === "user" && !block.injected);
  const initialKey = `initial:${id}`;
  const firstPrompt = initialPrompt !== undefined && !data.hasOlder
    ? data.timeline.blocks.find(block => block.k === "msg" && block.role === "user" && !block.injected) : undefined;
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const interactionAnchor = useRef<{ target: HTMLElement; offset: number } | undefined>(undefined);
  const expectedTop = useRef<number | undefined>(undefined);
  const follow = useRef(cache.scroll.follow);
  const initial = useRef(true);
  const lastRead = useRef(data.newEvents);
  const [following, setFollowing] = useState(follow.current);
  // The jump button needs real distance from the bottom, not only follow mode: follow also turns
  // off for selections and layout interactions while the view has not moved from the bottom.
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [manualToolGroups, setManualToolGroups] = useState(() => new Map(cache.toolGroups));
  const [viewport, setViewport] = useState({
    top: cache.scroll.top,
    height: 800,
  });
  const [measurement, setMeasurement] = useState(0);
  const [initialPositioned, setInitialPositioned] = useState(false);
  const [enteringRows, setEnteringRows] = useState<Map<string, number>>(() => new Map());
  const heights = useRef(cache.rowHeights);
  // Keep the scroll position with the anchor to separate user movement from layout shifts.
  const anchor = useRef<{ key: string; offset: number; scrollTop: number } | undefined>(undefined);
  const focused = useRef<unknown>(undefined);
  const pagingAnchor = useRef<{ key: string; offset: number } | undefined>(
    undefined,
  );
  const paging = useRef(false);
  const [loadOlderAfterScroll, setLoadOlderAfterScroll] = useState(false);
  const prependSnapshot = useRef<{ height: number; top: number; revision: number } | undefined>(undefined);
  const scrollFrame = useRef(0);
  const groupedRows = useMemo(
    () => {
      let blocks = presentedBlocks.filter(block => catalog.sourcesReady || block.k !== "status" || !blockFailure(block)).map(block => {
        if (block.k !== "msg") return block;
        const images = block.images?.length ? block.images : block.key === firstPrompt?.key ? composerImages(initialTokens, { sessionId: id }) : delivery?.rowImages.get(block.key);
        const files = block.files?.length ? block.files : block.key === firstPrompt?.key
          ? initialTokens.flatMap(token => token.item?.type === "file" ? [{ name: token.item.name, path: token.item.path }] : []) : delivery?.rowFiles.get(block.key);
        return images?.length || files?.length ? { ...block, images, files } : block;
      });
      if (pendingPrompt) blocks.unshift({ k: "msg", role: "user", streaming: false, key: initialKey, seq: 0, ts: tasks.session?.startedAt ?? tasks.session?.updatedAt ?? new Date().toISOString(),
        // Claude 的技能和命令以 `/名称` 前缀进入转录，回显保持一致。
        text: tasks.session?.kind === "claude" ? prefixedPrompt(initialPrompt, initialTokens.flatMap(token => token.item?.type === "skill" || token.item?.type === "command" ? [token.item] : []), true) : initialPrompt,
        images: composerImages(initialTokens, { sessionId: id }),
        files: initialTokens.flatMap(token => token.item?.type === "file" ? [{ name: token.item.name, path: token.item.path }] : []) });
      if (delivery?.echoes.length) blocks = insertEchoesAtSendBoundary(blocks, delivery.echoes);
      const failure = tasks.session?.lastError;
      if (catalog.sourcesReady && data.settled && tasks.session?.status === "error" && failure &&
          !blocks.some(block => { const recorded = blockFailure(block); return recorded && sameFailure(recorded, failure); })) {
        blocks.push({ k: "status", key: `snapshot:${failure.acknowledgmentAt ?? failure.at}`, ts: failure.at, seq: data.timeline.lastSeq,
          status: "error", marker: "error", error: failure.message, acknowledgmentAt: failure.acknowledgmentAt });
      }
      return groupBlocks(blocks.map(block => {
        if (block.k !== "tool") return block;
        const sourceTask = tasks.session?.tasks?.find(task => task.toolUseId === block.key.slice(2) || task.id === block.taskId);
        const task = sourceTask ? displayTask(sourceTask, tasks.session) : undefined;
        return task ? { ...block, taskId: task.id, background: task.background, title: task.label || block.title, status: task.status, endTs: task.endedAt ?? block.endTs } : block;
      }), true, activityDetail === "compact").map(row => {
        const key = row.key === firstPrompt?.key ? initialKey : delivery?.rowKeys.get(row.key);
        return key ? { ...row, key } : row;
      });
    },
    [presentedBlocks, data.settled, tasks.session, pendingPrompt, initialKey, initialPrompt, initialTokens, firstPrompt, delivery, activityDetail, catalog.sourcesReady],
  );
  const previousGroupedRows = useRef(groupedRows);
  useLayoutEffect(() => {
    const previous = previousGroupedRows.current;
    previousGroupedRows.current = groupedRows;
    if (previous === groupedRows) return;
    const choices = new Map<string, boolean>();
    for (const row of previous) {
      if (row.kind !== "process") continue;
      const open = processGroupOpen(row, cache.toolGroups);
      if (open !== undefined) for (const block of row.blocks) choices.set(block.key, open);
    }
    let changed = false;
    for (const row of groupedRows) {
      if (row.kind !== "process" || cache.toolGroups.has(row.key)) continue;
      const surviving = row.blocks.find(block => choices.has(block.key));
      if (!surviving) continue;
      cache.toolGroups.set(row.key, choices.get(surviving.key)!);
      changed = true;
    }
    // History trimming can remove the original first step. Transfer the manual choice while
    // the old group is available so any surviving member preserves its group's state.
    if (changed) setManualToolGroups(new Map(cache.toolGroups));
  }, [groupedRows, cache]);
  const rows = useMemo(
    // Rows that render nothing would be laid out at their estimate and then measured at 0,
    // shifting the content on every turn while scrolling up. Retain groupedRows for anchors
    // whose reasoning-only row disappears when reasoning is hidden.
    () => groupedRows.filter(row => row.blocks.some(block => rendersBlock(block, showReasoning))),
    [groupedRows, showReasoning],
  );
  useEffect(() => {
    if (!data.settled || !catalog.sourcesReady) {
      rowMotion.seeded = false;
      return;
    }
    const rowKeys = groupedRows.map(row => row.key);
    // The user's own messages are echoed locally and then re-keyed when the transcript
    // confirms them, so they must never be treated as new arrivals.
    const userKeys = new Set(groupedRows.filter(row => row.blocks[0]?.k === "msg" && row.blocks[0].role === "user").map(row => row.key));
    for (const key of userKeys) rowMotion.seenRowKeys.add(key);
    if (!rowMotion.seeded) {
      for (const key of rowKeys) rowMotion.seenRowKeys.add(key);
      rowMotion.seeded = true;
      rowMotion.olderRevision = data.olderRevision;
      return;
    }
    if (data.olderLoading) return;
    if (rowMotion.olderRevision !== data.olderRevision) {
      for (const key of rowKeys) rowMotion.seenRowKeys.add(key);
      rowMotion.olderRevision = data.olderRevision;
      return;
    }
    const newKeys = unseenTimelineRowKeys(rowMotion.seenRowKeys, rowKeys);
    if (!newKeys.length) return;
    for (const key of newKeys) rowMotion.seenRowKeys.add(key);
    const now = Date.now();
    setEnteringRows(current => {
      const next = new Map(current);
      for (const key of newKeys) next.set(`${id}\0${key}`, now + 180);
      return next;
    });
  }, [groupedRows, data.settled, catalog.sourcesReady, data.olderLoading, data.olderRevision, rowMotion, id]);
  useEffect(() => {
    if (!enteringRows.size) return;
    const expiresAt = Math.min(...enteringRows.values());
    const timer = setTimeout(() => {
      const now = Date.now();
      setEnteringRows(current => {
        let next: Map<string, number> | undefined;
        for (const [key, expiry] of current) {
          if (expiry <= now) {
            next ??= new Map(current);
            next.delete(key);
          }
        }
        return next ?? current;
      });
    }, Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [enteringRows]);
  const planKey = data.timeline.blocks.findLast(
    (block) => block.k === "plan",
  )?.key;
  const offsets = useMemo(() => {
    const result = [0];
    for (const row of rows) {
      const open = processGroupOpen(row, manualToolGroups);
      result.push(result.at(-1)! + (heights.current.get(rowHeightKey(row, open, showReasoning, activityDetail)) ?? estimateRowHeight(row, open, showReasoning, activityDetail)));
    }
    return result;
  }, [rows, measurement, manualToolGroups, showReasoning, activityDetail]);

  useEffect(() => {
    // Jump once per focus request; re-running on every measurement would pin the view to the task.
    if (!tasks.focus || focused.current === tasks.focus) return;
    const index = rows.findIndex(row => row.blocks.some(block => block.key === `t:${tasks.focus!.callId}`));
    if (index < 0 || !scrollRef.current) return;
    focused.current = tasks.focus;
    if (rows[index].kind === "process" && !processGroupOpen(rows[index], cache.toolGroups)) {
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
        // A process row can gain older steps above its visible content. Anchor the visible
        // step itself so the row's changing key and internal offsets do not move that content.
        for (const block of row.querySelectorAll<HTMLElement>("[data-block-key]")) {
          const blockBounds = block.getBoundingClientRect();
          if (blockBounds.height > 0 && blockBounds.bottom > rect.top && blockBounds.top < rect.bottom) {
            anchor.current = { key: block.dataset.blockKey!, offset: blockBounds.top - rect.top, scrollTop: element.scrollTop };
            return;
          }
        }
        anchor.current = { key: row.dataset.rowKey!, offset: bounds.top - rect.top, scrollTop: element.scrollTop };
        return;
      }
    }
    anchor.current = undefined;
  }, []);

  // Return an unmounted anchor to the layout effect for restoration from virtual offsets.
  const restoreMounted = useCallback((element: HTMLElement) => {
    const current = anchor.current;
    // Shrinking content can clamp scrollTop. Carry only the user's movement
    // into the old anchor before reading positions from the resized DOM.
    const maximum = element.scrollHeight - element.clientHeight;
    const delta = current ? element.scrollTop - Math.min(current.scrollTop, maximum) : 0;
    const moved = Math.abs(delta) >= 1;
    if (current && moved) {
      current.offset -= delta;
      current.scrollTop = element.scrollTop;
      pagingAnchor.current = undefined;
      prependSnapshot.current = undefined;
    }
    const target = pagingAnchor.current ?? current;
    if (!target) return;
    const key = CSS.escape(target.key);
    const node = element.querySelector<HTMLElement>(`[data-block-key="${key}"], [data-row-key="${key}"]`);
    if (node) {
      const shift = node.getBoundingClientRect().top - element.getBoundingClientRect().top - target.offset;
      if (Math.abs(shift) >= 1) {
        element.scrollTop += shift;
        expectedTop.current = element.scrollTop;
        if (current) current.scrollTop = element.scrollTop;
        setViewport({ top: element.scrollTop, height: element.clientHeight });
      }
    }
    if (moved) capture();
    else if (!node) return target;
  }, [capture]);

  const onLayoutChange = useCallback<LayoutChange>((target, reveal = false) => {
    const element = scrollRef.current;
    if (!element) return;
    const offset = target.getBoundingClientRect().top - element.getBoundingClientRect().top;
    // 从下方收起时，要在该块缩小之前移动到它上面，否则旧滚动位置会让它的行
    // 落在虚拟窗口之外，导致锚点被卸载。
    if (reveal && offset < 8) {
      element.scrollTop += offset - 8;
      expectedTop.current = element.scrollTop;
      setViewport({ top: element.scrollTop, height: element.clientHeight });
    }
    interactionAnchor.current = { target, offset: reveal ? Math.max(8, offset) : offset };
    follow.current = false;
    setFollowing(false);
    anchor.current = undefined;
    pagingAnchor.current = undefined;
  }, []);

  const onHeight = useCallback(
    (key: string, height: number) => {
      if (Math.abs((heights.current.get(key) ?? 0) - height) < 1) return;
      heights.current.set(key, height);
      // The DOM already includes every resize in this batch. Keep the anchor in the
      // virtual window before recomputing offsets and before ResizeObserver yields to paint.
      const element = scrollRef.current;
      if (element && !follow.current && !interactionAnchor.current) {
        if (pagingAnchor.current || anchor.current) restoreMounted(element);
        else capture();
      }
      setMeasurement(value => value + 1);
    },
    [capture, restoreMounted],
  );

  useEffect(() => {
    void cache.open();
    const observer = new ResizeObserver(() => {
      const element = scrollRef.current;
      if (!element) return;
      if (follow.current && !paging.current) {
        element.scrollTop = element.scrollHeight;
        expectedTop.current = element.scrollTop;
      }
      const { scrollTop: top, clientHeight: height } = element;
      setViewport(previous => previous.height === height && previous.top === top ? previous : { top, height });
    });
    if (scrollRef.current) observer.observe(scrollRef.current);
    return () => {
      observer.disconnect();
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
    };
  }, [cache, onConnection]);

  useLayoutEffect(() => {
    const footer = scrollRef.current?.closest(".session-view")?.querySelector<HTMLElement>(".session-control-footer");
    if (!footer) return;
    let height = footer.getBoundingClientRect().height;
    const observer = new ResizeObserver(() => {
      const nextHeight = footer.getBoundingClientRect().height;
      if (Math.abs(nextHeight - height) < 1) return;
      height = nextHeight;
      const element = scrollRef.current;
      if (element && follow.current && !paging.current) {
        element.scrollTop = element.scrollHeight;
        expectedTop.current = element.scrollTop;
      }
    });
    observer.observe(footer);
    return () => observer.disconnect();
  }, []);

  useEffect(
    () => onConnection(data.connection),
    [data.connection, onConnection],
  );

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || data.loading && !pendingPrompt) return;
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
      const target = restoreMounted(element);
      if (target) {
        const index = timelineAnchorIndex(rows, target.key, groupedRows);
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
    }
    // The scroll anchor stays until the next scroll or interaction replaces it, so rows that are
    // measured later (ResizeObserver) are still corrected against what the user was looking at.
    if (follow.current) anchor.current = undefined;
    else if (anchor.current) anchor.current.scrollTop = element.scrollTop;
    expectedTop.current = element.scrollTop;
    setViewport({ top: element.scrollTop, height: element.clientHeight });
    setAwayFromBottom(element.scrollHeight - element.scrollTop - element.clientHeight > 80);
  }, [data, offsets, rows, groupedRows, cache, working, pendingPrompt]);

  useLayoutEffect(() => {
    if (!initial.current && (!data.loading || data.settled || data.error || pendingPrompt)) setInitialPositioned(true);
  }, [data.loading, data.settled, data.error, pendingPrompt]);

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
  useEffect(() => {
    const element = scrollRef.current;
    if (!element || data.loading || data.olderLoading || data.olderError || !data.hasOlder || paging.current) return;
    // Hidden events and collapsed process groups can consume whole pages without
    // filling the viewport. Re-check after layout and after every completed page.
    if (element.scrollHeight <= element.clientHeight + 2 || !follow.current && element.scrollTop < 100)
      void loadOlder();
  }, [data.loading, data.olderLoading, data.olderError, data.hasOlder, data.olderRevision, offsets, viewport.height, measurement, loadOlder]);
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
    const element = scrollRef.current;
    if (element && follow.current) {
      const previousTop = expectedTop.current ?? viewport.top;
      const clampedAtBottom = element.scrollTop >= element.scrollHeight - element.clientHeight - 1;
      // Stop following synchronously. ResizeObserver and layout effects can run before
      // the animation-frame handler and otherwise pull an upward gesture back to the tail.
      if (element.scrollTop < previousTop - 1 && !clampedAtBottom) {
        follow.current = false;
        setFollowing(false);
      }
    }
    if (scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      const element = scrollRef.current!;
      const nearBottom =
        element.scrollHeight - element.scrollTop - element.clientHeight < 80;
      const selectedText = !window.getSelection()?.isCollapsed;
      const previousTop = expectedTop.current ?? viewport.top;
      const adjusted = Math.abs(previousTop - element.scrollTop) < 2;
      expectedTop.current = undefined;
      // Scrolling during a slow history request replaces the request's original anchor too.
      if (!adjusted) {
        pagingAnchor.current = undefined;
        prependSnapshot.current = undefined;
      }
      if (!adjusted && !paging.current && !cache.value.olderLoading)
        follow.current = element.scrollTop < previousTop && nearBottom
          ? follow.current
          : element.scrollTop > previousTop && nearBottom && !selectedText && !cache.value.detached;
      setFollowing(follow.current);
      if (follow.current) lastRead.current = cache.value.newEvents;
      if (!adjusted && !follow.current && anchor.current) restoreMounted(element);
      else if (!anchor.current) capture();
      setViewport({ top: element.scrollTop, height: element.clientHeight });
      setAwayFromBottom(!nearBottom);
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
        !cache.value.olderError &&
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
    <ErrorSessionContext.Provider value={id}><div className={`timeline-container activity-${activityDetail}`}>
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
        style={{ visibility: initialPositioned ? undefined : "hidden" }}
        onScroll={onScroll}
        tabIndex={0}
        aria-label={labels.timeline}
        aria-busy={!initialPositioned}
      >
        <div className="history-control" role="status" aria-live="polite" aria-busy={data.loading || data.olderLoading}>
          {data.loading && !pendingPrompt ? (
            text.loading
          ) : data.olderError ? (
            <><span className="inline-error">{text.historyFailed} · {data.olderError}</span>{" "}
              <button className="text-button" onClick={() => void loadOlder()}>{text.retry}</button></>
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
          onClick={event => {
            // 原生展开元素调整大小时不会报告，因此保持它们的位置，而不是跟随到底部。
            const summary = event.defaultPrevented ? null : (event.target as HTMLElement).closest("summary");
            if (summary?.parentElement instanceof HTMLDetailsElement) onLayoutChange(summary.parentElement, summary.parentElement.open);
          }}
          style={{
            paddingTop: offsets[start],
            paddingBottom: offsets.at(-1)! - offsets[end],
          }}
        >
          {rows.slice(start, end).map((row) => (
            <MeasuredRow key={row.key} rowKey={row.key} heightKey={rowHeightKey(row, processGroupOpen(row, manualToolGroups), showReasoning, activityDetail)} motionEnter={enteringRows.has(`${id}\0${row.key}`)} onHeight={onHeight}>
              <RowContent
                key={row.blocks[0].k === "msg" ? String(showInjected) : undefined}
                row={row}
                roots={roots}
                views={cache.blockViews}
                onLayoutChange={onLayoutChange}
                showReasoning={showReasoning}
                showInjected={showInjected}
                activityDetail={activityDetail}
                onOpenFile={onOpenFile}
                onOpenDefaultFile={onOpenDefaultFile}
                fileOpenAllowed={fileOpenAllowed}
                planKey={planKey}
                toolOpen={processGroupOpen(row, manualToolGroups)}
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
            <WorkingIndicator active={working || pendingPrompt && (data.loading || initialRunning)} />
          </MeasuredRow>
        </div>
        {!data.loading && !rows.length && !delivery?.queued.length && !working && !pendingPrompt ? (
          <div className="empty-state">{text.emptyTimeline}</div>
        ) : null}
      </div>
      {!following && awayFromBottom ? (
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
