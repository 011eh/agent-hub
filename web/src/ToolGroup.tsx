import { Fragment, useRef, useState } from "react";
import { Timestamp, ToolBlock, ToolDetails, ToolPath } from "./components";
import type { BlockViewState, LayoutChange } from "./components";
import { Icon, Spinner } from "./icons";
import { labels, text } from "./strings";
import { toolGroupSummary } from "./toolSummary";
import { commonDirectory, relativeToolPath, shortenPath, type PathRoots } from "./toolPaths";
import { currentToolText, failedTool, limitToolRows, mergedToolLabel, mergeToolRows, toolCommand, toolKind, toolPath, toolQualifier, type ToolCall, type ToolRow } from "./toolRows";
import { duration } from "./utils";

interface ToolProps {
  views: Map<string, BlockViewState>;
  onLayoutChange: LayoutChange;
  roots: PathRoots;
}

function MergedToolRow({ row, views, onLayoutChange, roots, inline = false, baseDirectory }: ToolProps & { row: ToolRow; inline?: boolean; baseDirectory?: string }) {
  const stateKey = `${row.key}:chips`;
  const [view, setView] = useState(() => views.get(stateKey) ?? {});
  const [detailView, setDetailView] = useState<BlockViewState>(() => {
    const selected = views.get(stateKey)?.selectedCall;
    return selected ? views.get(selected) ?? {} : {};
  });
  const article = useRef<HTMLElement>(null);
  const paths = row.calls.map(call => shortenPath(toolPath(call), roots));
  const directory = paths.every(Boolean) ? commonDirectory(paths) : "";
  const calls = view.chipsAll ? row.calls : row.calls.slice(0, 3);
  const selected = row.calls.find(call => call.key === view.selectedCall);
  const running = row.calls.some(call => call.status === "running");
  const names = mergedToolLabel(row.calls);
  function update(next: BlockViewState, reveal = false) {
    onLayoutChange(article.current!, reveal);
    views.set(stateKey, next);
    setView(next);
  }
  const command = toolKind(row.calls[0].name) === "command";
  const expanded = inline || view.open;
  return <article ref={article} className={`timeline-block tool-merged${running ? " tool-running" : ""}`} onKeyDown={event => {
    if (event.key === "Escape" && selected) {
      event.stopPropagation();
      article.current?.querySelector<HTMLButtonElement>(`.tool-entry[data-call="${CSS.escape(selected.key)}"]`)?.focus();
      update({ ...view, selectedCall: undefined }, true);
    }
  }}>
    {!inline ? <button className="tool-merged-line" aria-expanded={!!expanded} onClick={() => update({ ...view, open: !expanded, selectedCall: undefined }, expanded)}>
      <span className="tool-icon" aria-label={running ? text.executing : labels.completed}>
        {running ? <Spinner size={13} /> : <Icon name="check" size={13} />}
      </span>
      <code className="tool-name" title={names}>{names}</code>
      {directory ? <code className="tool-common-path" title={directory}>· {directory}</code> : null}
      {command ? <span className="tool-command-summary">{toolCommand(row.calls[0])}</span> : null}
      <span className="tool-duration">{duration(row.calls[0].ts, row.calls.at(-1)!.endTs)}</span>
      <Timestamp ts={row.calls[0].ts} />
      <Icon name="chevronRight" className={`chevron ${view.open ? "open" : ""}`} />
    </button> : null}
    {expanded ? <div className="tool-entry-list">
      {calls.map(call => {
        const path = shortenPath(toolPath(call), roots);
        // The shared prefix is shown once, in the group or row header; entries keep the full remaining path.
        const tail = relativeToolPath(path, baseDirectory ?? directory) || call.title || call.name;
        const qualifier = toolQualifier(call);
        return <button key={call.key} data-call={call.key} className={`tool-entry${selected?.key === call.key ? " selected" : ""}`} title={[toolPath(call) || toolCommand(call) || call.title || call.name, qualifier, duration(call.ts, call.endTs), call.ts].filter(Boolean).join("\n")}
          aria-label={`${call.name} ${toolPath(call) || toolCommand(call) || call.title || call.name}${qualifier ? ` · ${qualifier}` : ""}`}
          aria-expanded={selected?.key === call.key} onClick={() => {
            setDetailView(views.get(call.key) ?? {});
            update({ ...view, selectedCall: selected?.key === call.key ? undefined : call.key }, selected?.key === call.key);
          }}>
          <code className="tool-entry-name">{call.name}</code>
          {command ? <span className="tool-entry-target">{toolCommand(call)}</span> : <ToolPath value={tail} fullPath={toolPath(call) || tail} />}
          <span className="tool-qualifier">{qualifier}</span>
          <span className="tool-duration">{duration(call.ts, call.endTs)}</span>
        </button>;
      })}
      {!view.chipsAll && row.calls.length > 3 ? <button className="tool-rows-more" aria-label={text.toolsShowChips.replace("{n}", String(row.calls.length - 3))} onClick={() => {
        update({ ...view, chipsAll: true });
        requestAnimationFrame(() => article.current?.querySelectorAll<HTMLButtonElement>(".tool-entry")[3]?.focus({ preventScroll: true }));
      }}>{text.toolsShowChips.replace("{n}", String(row.calls.length - 3))}</button> : null}
    </div> : null}
    {selected ? <div role="region" aria-label={`${selected.name} ${text.toolDetails}`}>
      <ToolDetails key={selected.key} block={selected} view={detailView} onChange={(next, reveal) => {
        onLayoutChange(article.current!, reveal);
        views.set(selected.key, next);
        setDetailView(next);
      }} />
    </div> : null}
  </article>;
}

export function ToolGroup({ blocks, groupKey, expanded, onToggle, ...props }: ToolProps & {
  blocks: ToolCall[];
  groupKey: string;
  expanded: boolean;
  onToggle: (open: boolean) => void;
}) {
  const stateKey = `${groupKey}:list`;
  const [all, setAll] = useState(() => props.views.get(stateKey)?.rowsAll ?? false);
  const failures = blocks.filter(failedTool);
  const current = blocks.findLast(block => block.status === "running");
  const uniform = blocks.every(block => toolKind(block.name) === toolKind(blocks[0].name));
  const paths = blocks.map(block => shortenPath(toolPath(block), props.roots));
  const directory = paths.every(Boolean) ? commonDirectory(paths) : "";
  const command = uniform && toolKind(blocks[0].name) === "command";
  const summary = uniform ? mergedToolLabel(blocks) : toolGroupSummary(blocks);
  const limited = limitToolRows(mergeToolRows(blocks), all);
  return <div className="tool-group-shell">
    <details className="tool-group" open={expanded}>
      <summary aria-expanded={expanded} onClick={event => {
        event.preventDefault();
        props.onLayoutChange(event.currentTarget, expanded);
        onToggle(!expanded);
      }}>
        <span className={`group-icon${current ? " running" : failures.length ? " failed" : ""}`}>{current ? <Spinner size={14} /> : <Icon name={failures.length ? "alertCircle" : "check"} size={14} />}</span>
        <span className="group-description" title={summary}>{summary}</span>
        {uniform && directory && !command ? <code className="tool-common-path" title={directory}>· {directory}</code> : null}
        {failures.length ? <span className="group-failed">{failures.length} {text.failed}</span> : null}
        {command ? <span className="tool-command-summary">{toolCommand(blocks[0])}</span> : null}
        {current ? <span className="group-current" title={`${currentToolText(current, props.roots)}\n${toolPath(current)}`}>{currentToolText(current, props.roots)}</span> : <span className="group-duration">{duration(blocks[0].ts, blocks.at(-1)!.endTs)}</span>}
        <Icon name="chevronRight" className="chevron" />
      </summary>
      {expanded ? <div className="tool-list">
        {limited.rows.map((row, index) => <Fragment key={row.key}>
          {limited.hidden && index === limited.gap ? <button className="tool-rows-more" onClick={event => {
            const shell = event.currentTarget.closest<HTMLElement>(".tool-group-shell")!;
            props.onLayoutChange(shell);
            props.views.set(stateKey, { rowsAll: true });
            setAll(true);
            requestAnimationFrame(() => shell.querySelectorAll<HTMLElement>(".tool-list > .timeline-block")[3]?.querySelector<HTMLButtonElement>(".block-toggle, .tool-chip")?.focus({ preventScroll: true }));
          }}>{text.toolsShowRemaining.replace("{n}", String(limited.hidden))}</button> : null}
          {row.calls.length > 1 ? <MergedToolRow row={row} inline={uniform} baseDirectory={uniform && !command ? directory : undefined} {...props} /> : <ToolBlock block={row.calls[0]} {...props} />}
        </Fragment>)}
      </div> : null}
    </details>
  </div>;
}
