import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { maxExcerptChars } from "../../src/model/index";
import { copyText } from "./clipboard";
import { useFeedback } from "./FileActions";
import { addFileContext } from "./fileContext";
import type { ReactNode, RefObject } from "react";
import { ChangeCounts, type useFileDiff } from "./FileChanges";
import { markersByLine, pairRows, sideText, type DiffRow, type DiffHunk, type GutterMarker, type LineMarker } from "./fileDiff.ts";
import { MAX_HIGHLIGHT_CHARS, highlightSource } from "./fileSyntax";
import { Icon } from "./icons";
import { text } from "./strings";
import "./fileDiff.css";

type Side = "left" | "right";

const DiffPane = memo(function DiffPane({ rows, side, lines }: { rows: DiffRow[]; side: Side; lines: ReactNode[][][] }) {
  return <div className="file-diff-content">{rows.map((row, index) => {
    if (row.gap) return <div key={index} className="file-diff-row is-gap"><b aria-hidden="true" /><span>{text.fileDiffGap.replace("{n}", String(row.gap))}</span></div>;
    const cell = row[side];
    const state = !cell ? " is-filler" : row.change === undefined ? "" : side === "left" ? " is-del" : " is-add";
    const line = cell ? lines[cell.hunk]?.[cell.index] : undefined;
    return <div key={index} className={`file-diff-row${state}`} data-change={row.change} data-first={row.first ? "" : undefined}>
      <b aria-hidden="true">{cell?.number}</b><code>{line?.length ? line : cell?.text || " "}</code>
    </div>;
  })}</div>;
});

export function FileDiff({ path, comparison, wrap, initialChange, expanded, onToggleExpanded }: {
  path: string;
  comparison: ReturnType<typeof useFileDiff>;
  wrap: boolean;
  initialChange: number;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const { diff, error, onlyChanges, toggleOnlyChanges } = comparison;
  const [current, setCurrent] = useState(initialChange);
  const root = useRef<HTMLDivElement>(null);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const starts = useRef<HTMLElement[]>([]);
  const scrollTop = useRef(0);
  const { rows, changes, additions, deletions, digits } = useMemo(() => pairRows(diff?.hunks ?? []), [diff]);
  const highlighted = useMemo(() => {
    const side = (name: Side) => {
      const sources = diff?.hunks.map(hunk => sideText(hunk, name)) ?? [];
      return sources.reduce((total, source) => total + source.length, 0) > MAX_HIGHLIGHT_CHARS ? [] : sources.map(source => highlightSource(path, source).lines);
    };
    return { left: side("left"), right: side("right") };
  }, [diff, path]);
  const showPanes = Boolean(diff && !diff.binary && !diff.tooLarge && rows.length);

  const go = (index: number) => {
    const start = starts.current[index];
    if (!left.current || !right.current || !start) return;
    left.current.scrollTop = Math.max(0, start.offsetTop - left.current.clientHeight / 3);
    scrollTop.current = right.current.scrollTop = left.current.scrollTop;
    setCurrent(index);
  };

  const onScroll = (source: HTMLDivElement, target: HTMLDivElement | null) => {
    // 忽略同步产生的事件和单侧的横向滚动。
    if (!target || source.scrollTop === scrollTop.current) return;
    scrollTop.current = target.scrollTop = source.scrollTop;
    const line = source.scrollTop + source.clientHeight / 3;
    let low = 0, high = starts.current.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (starts.current[mid].offsetTop <= line) low = mid + 1;
      else high = mid;
    }
    setCurrent(source.scrollTop + source.clientHeight >= source.scrollHeight - 1 ? changes - 1 : low - 1);
  };

  useLayoutEffect(() => {
    const a = left.current, b = right.current;
    if (!a || !b || !probe.current) return;
    starts.current = Array.from(a.querySelectorAll<HTMLElement>("[data-first]"));
    // 分批读取两栏的自然行高，再补齐较矮的行，避免逐行触发布局。
    const stretched: HTMLElement[] = [];
    const reset = () => {
      for (const row of stretched) row.style.minHeight = "";
      stretched.length = 0;
    };
    const align = () => {
      reset();
      const pairs = [a, b].map(pane => pane.querySelectorAll<HTMLElement>(".file-diff-row"));
      const [heightsA, heightsB] = pairs.map(side => Array.from(side, row => row.getBoundingClientRect().height));
      heightsA.forEach((height, i) => {
        if (height === heightsB[i]) return;
        const shorter = pairs[height < heightsB[i] ? 0 : 1][i];
        shorter.style.minHeight = `${Math.max(height, heightsB[i])}px`;
        stretched.push(shorter);
      });
      scrollTop.current = b.scrollTop = a.scrollTop;
    };
    if (wrap) align();
    go(Math.max(0, Math.min(changes - 1, current)));
    if (!wrap) return;
    // 面板缩放、拖动分隔条和全局字号变化都会改变折行位置。
    const observer = new ResizeObserver(align);
    for (const element of [a, b, probe.current]) observer.observe(element);
    return () => { observer.disconnect(); reset(); };
  }, [rows, wrap]);

  // 直接切换 class，避免滚动时重新渲染全部行。
  useLayoutEffect(() => {
    const marked = Array.from(root.current?.querySelectorAll(`[data-change="${current}"]`) ?? []);
    for (const row of marked) row.classList.add("is-current");
    return () => { for (const row of marked) row.classList.remove("is-current"); };
  }, [current, rows, showPanes]);

  const pane = (side: Side, ref: RefObject<HTMLDivElement | null>, other: RefObject<HTMLDivElement | null>, label: string) =>
    <section className="file-diff-side" data-side={side}>
      <h3>{label}</h3>
      <div ref={ref} className="file-diff-pane" role="region" aria-label={label} tabIndex={0} onScroll={event => onScroll(event.currentTarget, other.current)}>
        <DiffPane rows={rows} side={side} lines={highlighted[side]} />
      </div>
    </section>;

  return <div ref={root} className={`file-diff${wrap ? " is-wrapped" : ""}`} style={{ "--file-diff-digits": digits } as React.CSSProperties}>
    <span ref={probe} className="file-diff-probe" aria-hidden="true" />
    <div className="file-diff-toolbar">
      <button type="button" className="file-diff-only" aria-pressed={onlyChanges} onClick={toggleOnlyChanges}>{text.fileDiffOnlyChanges}</button>
      <button type="button" className="header-icon-button" aria-label={text.fileDiffPrevious} title={text.fileDiffPrevious} disabled={!showPanes || current <= 0} onClick={() => go(current - 1)}><Icon name="arrowUp" size={14} /></button>
      <button type="button" className="header-icon-button" aria-label={text.fileDiffNext} title={text.fileDiffNext} disabled={!showPanes || current >= changes - 1} onClick={() => go(current + 1)}><Icon name="arrowDown" size={14} /></button>
      {showPanes && changes ? <><span className="file-diff-position">{current + 1}/{changes}</span><ChangeCounts additions={additions} deletions={deletions} /></> : null}
      <button type="button" className="header-icon-button file-diff-expand" aria-pressed={expanded} aria-label={expanded ? text.fileDiffRestore : text.fileDiffExpand}
        title={expanded ? text.fileDiffRestore : text.fileDiffExpand} onClick={onToggleExpanded}><Icon name={expanded ? "minimize" : "expand"} size={14} /></button>
    </div>
    {error ? <p className="inline-error file-preview-state" role="alert">{error}</p>
      : !diff ? <p className="file-preview-state" role="status">{text.loading}</p>
      : diff.binary ? <p className="file-preview-state" role="status">{text.fileDiffBinary}</p>
      : diff.tooLarge ? <p className="file-preview-state" role="status">{text.fileDiffTooLarge}</p>
      : !changes ? <p className="file-preview-state" role="status">{diff.status === "unchanged" ? text.fileDiffUnchanged : text.fileDiffNoContentChange}</p> : null}
    {showPanes ? <div className="file-diff-panes">
      {pane("left", left, right, text.fileDiffOriginal)}
      {pane("right", right, left, text.fileDiffCurrent)}
    </div> : null}
  </div>;
}

/** 行号旁的改动标记；同一处改动只有第一行进入 Tab 顺序。 */
function GutterMark({ mark, open, onToggle }: { mark: LineMarker; open: boolean; onToggle: () => void }) {
  const { marker, first, after } = mark;
  const label = `${text.fileMarkers[marker.kind]} · ${text.fileMarkerShow}`;
  return <button type="button" className={`file-gutter-mark is-${marker.kind}${after ? " is-after" : ""}`} title={label} aria-label={label}
    aria-hidden={first ? undefined : true} tabIndex={first ? 0 : -1} aria-expanded={first ? open : undefined}
    onClick={onToggle} onKeyDown={event => { if (event.key === "Escape" && open) { event.preventDefault(); onToggle(); } }} />;
}

function GutterOriginal({ marker, onClose, onOpenDiff }: { marker: GutterMarker; onClose: () => void; onOpenDiff: () => void }) {
  return <span className="file-gutter-original" role="region" aria-label={text.fileMarkerOriginal}
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); onClose(); } }}>
    <span className="file-gutter-original-bar">
      <span>{text.fileMarkerOriginal}</span>
      <button type="button" className="file-gutter-diff" onClick={onOpenDiff}>{text.fileDiffShow}</button>
      <button type="button" className="header-icon-button" aria-label={text.fileMarkerClose} title={text.fileMarkerClose} onClick={onClose}><Icon name="x" size={12} /></button>
    </span>
    {marker.original.length ? <code>{marker.original.join("\n") || " "}</code> : <span className="file-gutter-empty">{text.fileMarkerNoOriginal}</span>}
  </span>;
}

interface LineRange { anchor: number; head: number }

/** Line of the source row holding a DOM position. */
function lineAt(node: Node, offset: number): number | undefined {
  const at = node instanceof Element ? node.childNodes[offset] ?? node : node;
  const element = at instanceof Element ? at : at.parentElement;
  const line = element?.closest<HTMLElement>("[data-file-line]")?.dataset.fileLine;
  return line ? Number(line) : undefined;
}

/** Lines covered by a text selection inside `container`. */
function selectedLines(container: HTMLElement): LineRange | undefined {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return undefined;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return undefined;
  const anchor = lineAt(range.startContainer, range.startOffset);
  let head = lineAt(range.endContainer, range.endOffset);
  if (anchor === undefined || head === undefined) return undefined;
  // A selection ending before the first character of a line does not cover that line.
  const code = container.querySelector(`[data-file-line="${head}"] > code`);
  if (head > anchor && code) {
    const before = document.createRange();
    before.selectNodeContents(code);
    if (range.compareBoundaryPoints(Range.START_TO_END, before) <= 0) head--;
  }
  return { anchor, head };
}

function LineSelectionBar({ start, end, path, sessionId, excerpt, onClear }: {
  start: number;
  end: number;
  path: string;
  sessionId: string | undefined;
  excerpt: string;
  onClear: () => void;
}) {
  const [feedback, show] = useFeedback();
  const lines = start === end ? String(start) : `${start}-${end}`;
  const tooLarge = excerpt.length > maxExcerptChars;
  const add = () => {
    const added = addFileContext(sessionId, { path, name: path.split(/[\\/]/).at(-1) || path, excerpt: { start, end, text: excerpt } });
    show(added ? text.addedToContext : text.addContextUnavailable, !added);
  };
  const copy = async () => {
    const copied = await copyText(`${path}:${lines}`);
    show(copied ? text.copied : text.copyFailed, !copied);
  };
  return <div className="file-line-bar" role="toolbar" aria-label={text.fileActions}>
    <button type="button" className="file-line-add" disabled={tooLarge} onClick={add}><Icon name="plus" size={13} />{text.addLinesToContext.replace("{lines}", lines)}</button>
    <button type="button" title={`${path}:${lines}`} onClick={() => void copy()}><Icon name="copy" size={13} />{text.copyLineReference}</button>
    <button type="button" onClick={onClear}><Icon name="x" size={13} />{text.clearLineSelection}</button>
    {tooLarge ? <span className="inline-error" role="alert">{text.excerptTooLarge}</span> : null}
    {feedback ? <span className={feedback.error ? "inline-error" : "file-line-feedback"} role="status">{feedback.text}</span> : null}
  </div>;
}

export function FileSource({ path, content, complete, target, hunks, wrap, onOpenDiff, sessionId, absolute }: {
  sessionId?: string;
  /** Absolute form of `path`; lines cannot be offered to a conversation without it. */
  absolute?: string;
  path: string;
  content: string;
  complete: boolean;
  target?: number;
  hunks?: DiffHunk[];
  wrap: boolean;
  onOpenDiff: (change: number) => void;
}) {
  const lines = useMemo(() => highlightSource(path, content).lines, [path, content]);
  const marks = useMemo(() => markersByLine(hunks ?? [], lines.length, complete), [hunks, lines.length, complete]);
  const [opened, setOpened] = useState<{ mark: LineMarker; line: number }>();
  // The last line of a partially loaded file may be cut off.
  const selectable = complete ? lines.length : lines.length - 1;
  const source = useRef<HTMLPreElement>(null);
  const dragging = useRef(false);
  const [selection, setSelection] = useState<LineRange & { path: string; content: string }>();
  // Loading more appends to the content and keeps the selection; a reload or another file drops it.
  const current = selection && selection.path === path && content.startsWith(selection.content) ? selection : undefined;
  if (selection && !current) setSelection(undefined);
  const start = current ? Math.min(current.anchor, current.head) : 0;
  const end = current ? Math.max(current.anchor, current.head) : 0;
  const excerpt = useMemo(() => start ? content.split("\n").slice(start - 1, end).join("\n").replace(/\r$/, "") : "", [content, start, end]);
  const select = (anchor: number, head: number) => {
    if (selectable < 1) return;
    setSelection({ anchor: Math.min(anchor, selectable), head: Math.min(head, selectable), path, content });
  };
  const latest = useRef(select);
  latest.current = select;
  useEffect(() => {
    const changed = () => {
      const range = source.current && !dragging.current ? selectedLines(source.current) : undefined;
      if (range) latest.current(range.anchor, range.head);
    };
    const release = () => { dragging.current = false; };
    document.addEventListener("selectionchange", changed);
    document.addEventListener("mouseup", release);
    return () => {
      document.removeEventListener("selectionchange", changed);
      document.removeEventListener("mouseup", release);
    };
  }, []);
  const selected = Boolean(current);
  useEffect(() => {
    if (!selected) return;
    const keydown = (event: KeyboardEvent) => {
      // Fields and open change markers handle their own Escape first.
      if (event.key !== "Escape" || event.defaultPrevented || event.target instanceof Element && event.target.closest("input, textarea, .file-gutter-mark, .file-gutter-original")) return;
      event.preventDefault();
      document.getSelection()?.removeAllRanges();
      setSelection(undefined);
    };
    // Capture, so the file panel does not also close the preview tab.
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  }, [selected]);
  const clear = () => {
    document.getSelection()?.removeAllRanges();
    setSelection(undefined);
  };
  return <><pre ref={source} className={`file-preview-code${wrap ? " is-wrapped" : ""}`}>{lines.map((line, index) => {
    const number = index + 1;
    const group = marks.get(number);
    const original = opened?.line === number && group?.includes(opened.mark) ? opened.mark : undefined;
    return <Fragment key={number}>
      <span className={`file-preview-line${target === number ? " is-target" : ""}${number >= start && number <= end ? " is-selected-line" : ""}`} data-file-line={number}
        onMouseEnter={event => {
          if (!dragging.current) return;
          if (event.buttons & 1) select(current?.anchor ?? number, number);
          else dragging.current = false;
        }}>
        <b aria-hidden="true" onMouseDown={event => {
          if (event.button !== 0 || number > selectable) return;
          event.preventDefault();
          document.getSelection()?.removeAllRanges();
          dragging.current = true;
          select(event.shiftKey && current ? current.anchor : number, number);
        }}>{number}</b>
        {group?.map(mark => {
          const open = opened?.mark.marker === mark.marker;
          return <GutterMark key={mark.change} mark={mark} open={open} onToggle={() => setOpened(open ? undefined : { mark, line: number })} />;
        })}
        <code>{line.length ? line : " "}</code>
      </span>
      {original && <GutterOriginal marker={original.marker} onClose={() => setOpened(undefined)} onOpenDiff={() => onOpenDiff(original.change)} />}
    </Fragment>;
  })}</pre>
  {current && absolute ? <LineSelectionBar key={`${start}-${end}`} start={start} end={end} path={absolute} sessionId={sessionId} excerpt={excerpt} onClear={clear} /> : null}
  </>;
}
