import { memo, useEffect, useRef, useState } from "react";
import type { Block } from "./timeline";
import type { BlockViewState, LayoutChange } from "./components";
import { Markdown, Timestamp } from "./components";
import { CollapseBelow } from "./CollapseBelow";
import { Icon, Spinner } from "./icons";
import { attachmentText as a, dateLocale, text } from "./strings";
import { duration, formatSeconds, readableError } from "./utils";

export const CompactionRow = memo(function CompactionRow({ block, views, onLayoutChange, onOpenFile }: {
  block: Extract<Block, { k: "tool" }>;
  views: Map<string, BlockViewState>;
  onLayoutChange: LayoutChange;
  onOpenFile?: (path: string, line?: number) => void;
}) {
  const [open, setOpen] = useState(() => views.get(block.key)?.open ?? false);
  const [now, setNow] = useState(Date.now);
  const article = useRef<HTMLElement>(null);
  const running = block.status === "running";
  const failed = block.status === "failed" || block.status === "killed";
  const result = block.compaction;
  const summary = typeof result?.summary === "string" ? result.summary.trim() : "";
  const command = block.compactionCommand;
  const files = result?.references?.filter(reference => reference.kind === "file") ?? [];
  const skills = result?.references?.filter(reference => reference.kind === "skill") ?? [];
  const expandable = Boolean(summary || command || files.length || skills.length);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const label = running ? a.compactStarted : failed ? text.compactFailedPrefix : a.compactDone;
  const tokens = result?.beforeTokens !== undefined && result.afterTokens !== undefined
    ? `${result.beforeTokens.toLocaleString(dateLocale)} → ${result.afterTokens.toLocaleString(dateLocale)} ${text.contextTokenUnit}`
    : result?.beforeTokens !== undefined ? text.compactBefore.replace("{n}", result.beforeTokens.toLocaleString(dateLocale))
    : result?.afterTokens !== undefined ? text.compactAfter.replace("{n}", result.afterTokens.toLocaleString(dateLocale)) : "";
  const trigger = result?.trigger === "manual" ? text.compactManual : result?.trigger === "auto" ? text.compactAuto : "";
  const measured = typeof result?.durationMs === "number" && Number.isSafeInteger(result.durationMs) && result.durationMs >= 0;
  const seconds = measured ? Math.floor(result!.durationMs! / 1000) : 0;
  const elapsed = measured
    ? formatSeconds(seconds)
    : running ? duration(block.ts, new Date(now).toISOString())
    : block.endTs && block.endTs !== block.ts ? duration(block.ts, block.endTs) : "";
  const header = <>
    <span className="tool-icon" aria-hidden="true">{running ? <Spinner size={13} /> : <Icon name={failed ? "x" : "check"} size={13} />}</span>
    <span className="compaction-label">{label}</span>
    {tokens ? <span className="compaction-tokens">{tokens}</span> : null}
    {trigger ? <span className="compaction-trigger">{trigger}</span> : null}
    {elapsed ? <span className="tool-duration compaction-elapsed">{elapsed}</span> : null}
    <Timestamp ts={block.ts} />
    {expandable ? <Icon name="chevronRight" className={`chevron ${open ? "open" : ""}`} /> : null}
  </>;
  return <article ref={article} className={`timeline-block tool-block compaction-row tool-${failed ? "failed" : block.status}`} aria-label={label}>
    {expandable ? <button className="block-toggle compaction-heading" aria-expanded={open} onClick={() => {
      onLayoutChange(article.current!, open);
      views.set(block.key, { ...views.get(block.key), open: !open });
      setOpen(!open);
    }}>{header}</button> : <div className="block-toggle compaction-heading" role="status" aria-atomic="true">{header}</div>}
    {failed && block.output.trim() ? <p className="compaction-error">{readableError(block.output)}</p> : null}
    {open && expandable ? <><div className="compaction-summary">
      {command ? <div className="compaction-command">
        <span>{text.activityKinds.command}</span>
        <pre className="injected-text">{command.invocation}</pre>
        {command.context ? <pre className="injected-text">{command.context}</pre> : null}
        {command.output ? <><span>{text.output}</span><pre className="injected-text">{command.output}</pre></> : null}
      </div> : null}
      {files.length || skills.length ? <ul className="compaction-references" aria-label={text.compactReferences}>
        {files.map(file => <li key={file.path ?? file.name}>
          <span>{file.lines === undefined ? text.compactFileReferenced : text.compactFileRead}</span>
          {file.path && onOpenFile ? <button type="button" title={file.path} aria-label={`${text.fileOpenPreview}: ${file.path}`} onClick={() => onOpenFile(file.path!)}>{file.name}</button>
            : <span title={file.path}>{file.name}</span>}
          {file.lines === undefined ? null : <span>({text.compactFileLines.replace("{n}", file.lines.toLocaleString(dateLocale))})</span>}
        </li>)}
        {skills.length ? <li><span>{text.compactSkills}</span><span>{skills.map(skill => skill.name).join(", ")}</span></li> : null}
      </ul> : null}
      {summary ? <Markdown value={summary} /> : null}
    </div><CollapseBelow /></> : null}
  </article>;
});
