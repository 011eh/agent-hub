import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { TimelineBlock, Timestamp, ToolBlock } from "./components";
import type { BlockViewState, LayoutChange } from "./components";
import { Icon, Spinner } from "./icons";
import { labels, text } from "./strings";
import type { ActivityBlock, ProcessBlock } from "./timeline";
import { processKindCounts, processStepLabel, processSummarySteps } from "./toolSummary";
import type { ActivityDetail } from "./activityDetail";
import type { PathRoots } from "./toolPaths";
import { currentToolText, failedTool } from "./toolRows";
import { duration } from "./utils";
import type { FileOpenResult } from "./FilePanel";

interface ToolProps {
  views: Map<string, BlockViewState>;
  onLayoutChange: LayoutChange;
  roots: PathRoots;
  activityDetail: ActivityDetail;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenDefaultFile?: (path: string) => Promise<FileOpenResult>;
  fileOpenAllowed?: boolean;
}

function ReasoningStep({ block, views, onLayoutChange, activityDetail }: Pick<ToolProps, "views" | "onLayoutChange" | "activityDetail"> & {
  block: Extract<ProcessBlock, { k: "reasoning" }>;
}) {
  const [view, setView] = useState(() => views.get(block.key) ?? {});
  const article = useRef<HTMLElement>(null);
  const expanded = view.open ?? activityDetail === "detailed";
  return <article ref={article} className="timeline-block process-reasoning">
    <button className="block-toggle" aria-expanded={expanded} onClick={() => {
      onLayoutChange(article.current!, expanded);
      const next = { ...view, open: !expanded };
      views.set(block.key, next);
      setView(next);
    }}>
      <Icon name="lightbulb" size={13} />
      <span className="reasoning-label">{text.reasoning}</span>
      <span className="reasoning-preview">{block.text.replace(/\s+/g, " ")}</span>
      <span className="tool-duration">{duration(block.ts, block.endTs ?? block.ts)}</span>
      <Timestamp ts={block.ts} />
    </button>
    {expanded ? <div className="reasoning-text">{block.text}</div> : null}
  </article>;
}

export function ToolGroup({ blocks, groupKey, expanded, showReasoning, onToggle, ...props }: ToolProps & {
  blocks: ActivityBlock[];
  groupKey: string;
  expanded: boolean;
  showReasoning: boolean;
  onToggle: (open: boolean) => void;
}) {
  const summary = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(Date.now);
  const steps = blocks.filter((block): block is ProcessBlock => block.k === "tool" || block.k === "reasoning" && showReasoning);
  const { running, completed } = processSummarySteps(steps);
  const current = running.at(-1);
  const failures = steps.filter(block => block.k === "tool" && failedTool(block)).length;
  // A group counts as failed only when every tool in it failed; partial failures stay visible in the expanded rows.
  const allFailed = failures > 0 && failures === steps.filter(block => block.k === "tool").length;
  const detail = props.activityDetail;
  const visible = blocks.filter(block => block.k !== "reasoning" || showReasoning);
  const count = visible.length;
  useLayoutEffect(() => {
    // ToolBlock can render either a tool or a task. Mark their actual root elements so the
    // virtual list can restore a member's position when history extends this group.
    visible.forEach((block, index) => {
      const element = list.current?.children[index] as HTMLElement | undefined;
      if (element) element.dataset.blockKey = block.key;
    });
  });
  useEffect(() => {
    if (!running.length) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running.length]);
  if (!count) return null;
  // Reasoning has no end event. Use its timestamp, and keep the latest tool completion
  // when concurrent tools finish after the last step was started.
  const end = blocks.reduce((latest, block) => {
    const value = block.endTs ?? block.ts;
    return Date.parse(value) > Date.parse(latest) ? value : latest;
  }, blocks[0].ts);
  const status = current ? text.executing : allFailed ? text.failed : labels.completed;
  const elapsed = duration(blocks[0].ts, current ? new Date(now).toISOString() : end);
  const elapsedLabel = (current ? text.activityRunningElapsed : text.activityElapsed)
    .replace("{duration}", elapsed.replace("m", text.activityMinute).replace("s", text.activitySecond));
  return <div className={`tool-group-shell activity-${detail}`} data-process-group={groupKey} onKeyDown={event => {
    if (event.key !== "Escape" || !expanded) return;
    const article = (event.target as HTMLElement).closest<HTMLElement>(".tool-list > .timeline-block");
    const toggle = article?.querySelector<HTMLButtonElement>(":scope > .block-toggle[aria-expanded='true']");
    event.stopPropagation();
    if (toggle) {
      toggle.click();
      toggle.focus({ preventScroll: true });
      return;
    }
    if (summary.current) props.onLayoutChange(summary.current, true);
    onToggle(false);
    summary.current?.focus({ preventScroll: true });
  }}>
    <details className="tool-group" open={expanded}>
      <summary ref={summary} role="button" aria-label={text.processSteps} aria-expanded={expanded} onClick={event => {
        event.preventDefault();
        if (!visible.length) return;
        props.onLayoutChange(event.currentTarget, expanded);
        onToggle(!expanded);
      }}>
        <span className="process-status" aria-label={status}>
          {current ? <Spinner size={14} /> : <Icon name={allFailed ? "alertCircle" : "check"} size={14} />}
        </span>
        <span className="process-summary-text">
          <span className="process-count-line">
            <span className={`process-counts${detail !== "detailed" && !current && allFailed ? " group-failed" : ""}`}>{detail === "detailed" ? processKindCounts(steps) : status}</span>
            {failures && detail === "detailed" ? <span className="group-failed">{text.activityFailures.replace("{n}", String(failures))}</span> : null}
          </span>
          {detail !== "compact" && current ? <span className="group-current" title={running.map(processStepLabel).join("\n")}>{(detail === "detailed" ? running.slice(-2) : [current]).map(block => currentToolText(block, props.roots)).join(" · ")}</span> : null}
          {detail === "detailed" && completed.length ? <span className="group-latest" title={completed.slice(-2).map(processStepLabel).join("\n")}>{text.activityLatest} · {completed.slice(-2).map(processStepLabel).join(" · ")}</span> : null}
        </span>
        <span className="group-duration">{detail === "detailed" ? elapsed : elapsedLabel}</span>
      </summary>
      {expanded ? <div ref={list} className="tool-list">
        {visible.map(block => block.k === "tool"
          ? <ToolBlock key={block.key} block={block} {...props} defaultOpen={detail === "detailed"} />
          : block.k === "reasoning"
            ? <ReasoningStep key={block.key} block={block} views={props.views} onLayoutChange={props.onLayoutChange} activityDetail={detail} />
            : <TimelineBlock key={block.key} block={block} {...props} showReasoning={showReasoning} showInjected={false} latestPlan={false} />)}
      </div> : null}
    </details>
  </div>;
}
