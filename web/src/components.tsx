import { dateLocale } from "./strings";
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { dismissErrors, ErrorSessionContext, isErrorDismissed, useDismissedErrors } from "./errorAcknowledgment";
import type { MouseEvent, ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { SessionContext, SessionStatus } from "./model";
import type { Block } from "./timeline";
import { isHookFeedback } from "./timeline";
import { duration, exactTime, readableError } from "./utils";
import { copyText } from "./clipboard";
import { labels, statusText, text } from "./strings";
import { Icon, Spinner } from "./icons";
import type { IconName } from "./icons";
import { compactTool, failedTool, stripTerminalControls, toolCommand, toolKind, toolPath, toolQualifier } from "./toolRows";
import { shortenPath, type PathRoots } from "./toolPaths";
import { ApprovalRequest, RewindFilesButton } from "./ControlUI";
import { messageAttachments, MessageFiles, MessageImages, useFileChips } from "./MessageAttachments";
import { TaskContext } from "./TaskContext";
import { leadingInvocations } from "./sessionSends";
import { TaskRow } from "./TaskUI";
import type { ActivityDetail } from "./activityDetail";
import { CollapseBelow } from "./CollapseBelow";
import { CompactionRow } from "./CompactionRow";
import { FileOpenButton, parseFileReference, type FileOpenResult } from "./FilePanel";
import { isCompaction, withoutFileMentions } from "./timeline";
import { hasVisibleText } from "../../src/model/session.ts";
import "./delegatingStatus.css";

export function ContextRing({ context, compact = false, onClick, expanded }: { context?: SessionContext; compact?: boolean; onClick?: () => void; expanded?: boolean }) {
  if (!context) return null;
  const size = compact ? 12 : 18;
  const radius = size / 2 - 2;
  const circumference = 2 * Math.PI * radius;
  const ratio = context.window ? context.used / context.window : undefined;
  const percent = ratio === undefined ? undefined : Math.round(ratio * 100);
  const level = ratio !== undefined && ratio > 0.9 ? "critical" : ratio !== undefined && ratio >= 0.7 ? "warning" : "normal";
  const format = (value: number) => value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
  const textValue = percent === undefined ? format(context.used) : `${percent}%`;
  const source = context.source === "codex_rollout" ? text.contextRollout : context.source === "codex_app_server" ? text.contextObserver : context.source === "claude_transcript" ? text.contextTranscript : context.source === "claude_statusline" ? text.contextStatusline : text.contextMetadata;
  const formula = context.source?.startsWith("codex") ? text.contextCodexFormula : text.contextClaudeFormula;
  const cue = level === "critical" ? text.contextCritical : level === "warning" ? text.contextWarning : "";
  const tooltip = `${context.used.toLocaleString("en-US")}${context.window ? ` / ${context.window.toLocaleString("en-US")}` : ""} ${text.contextTokenUnit} · ${percent === undefined ? text.contextUnknown : `${percent}%`}\n${formula}\n${source}`;
  const Element = onClick ? "button" : "span";
  return (
    <Element className={`context-indicator context-${level} ${onClick ? "context-button" : ""} ${compact ? "context-compact" : ""}`} role={onClick ? undefined : "img"} onClick={onClick} aria-haspopup={onClick ? "dialog" : undefined} aria-expanded={onClick ? expanded : undefined} aria-controls={onClick ? "session-details" : undefined} tabIndex={compact || onClick ? undefined : 0} aria-label={`${text.contextUsed} ${textValue}${percent === undefined ? ` ${text.contextTokenUnit}` : ""}${cue ? `${text.comma}${cue}` : ""}`} title={tooltip}>
      <svg className="context-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle className="context-ring-track" cx={size / 2} cy={size / 2} r={radius} />
        {ratio === undefined || ratio <= 0 ? null : <circle className="context-ring-value" cx={size / 2} cy={size / 2} r={radius} strokeDasharray={circumference} strokeDashoffset={circumference * (1 - Math.min(1, ratio))} />}
      </svg>
      {compact ? null : <span className="context-label">{textValue}{cue ? <span className="context-cue"> · {cue}</span> : null}</span>}
    </Element>
  );
}

export function StatusDot({ status, stale = false, visible = true, error, delegating = false, completed = false }: {
  status: SessionStatus; stale?: boolean; visible?: boolean; error?: string; delegating?: boolean; completed?: boolean;
}) {
  if (!visible) return <span className="status-slot" aria-hidden="true" />;
  const displayStatus = stale ? "unknown" : status !== "idle" ? status : delegating ? "delegating" : completed ? "completed" : "idle";
  const label = displayStatus === "completed" ? labels.completed : statusText[displayStatus];
  return (
    <span
      className={`status-dot status-${displayStatus}`}
      role="img"
      aria-label={label}
      title={stale ? `${label}${text.separator}${text.stalledHint}` : error && status === "error" ? `${label}${text.separator}${readableError(error)}` : status === "unknown" ? `${label}${text.separator}${text.unknownHint}` : label}
    >
      {displayStatus === "delegating" || displayStatus === "completed" ? (
        <svg className="completion-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <circle className="completion-ring" cx="8" cy="8" r="5.4" fill="var(--running)" fillOpacity="0" stroke="var(--running)" strokeWidth="1.5" />
          {displayStatus === "delegating" ? <>
            <path d="M5.6 8.2L7.2 9.8L10.5 6.4" fill="none" stroke="var(--running)" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
            <circle className="delegating-orbit" cx="8" cy="1.8" r="2.1" fill="var(--kind-1)" />
          </> : null}
        </svg>
      ) : null}
    </span>
  );
}
export function CopyButton({ value, label, title, accessibleLabel, icon = "copy" }: { value: string; label?: string; title?: string; accessibleLabel?: string; icon?: IconName }) {
  const [feedback, setFeedback] = useState("");
  const [copied, setCopied] = useState(false);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const successTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(feedbackTimer.current);
      clearTimeout(successTimer.current);
    };
  }, []);
  async function copy() {
    const succeeded = await copyText(value);
    if (!mounted.current) return;
    setFeedback(succeeded ? text.copied : text.copyFailed);
    setCopied(succeeded);
    clearTimeout(feedbackTimer.current);
    feedbackTimer.current = setTimeout(() => setFeedback(""), 2000);
    clearTimeout(successTimer.current);
    successTimer.current = succeeded ? setTimeout(() => setCopied(false), 1500) : undefined;
  }
  return (
    <span className="copy-control">
      <button
        className={`copy-button ${label ? "copy-labeled" : ""}${copied ? " copy-success" : ""}`}
        onClick={() => void copy()}
        aria-label={accessibleLabel || label || text.copy}
        title={title || label || text.copy}
      >
        <Icon name={copied ? "check" : icon} size={13} />
        {label}
      </button>
      <span className="copy-feedback" role="status">
        {feedback}
      </span>
    </span>
  );
}

export function pretty(value: unknown): string {
  return typeof value === "string"
    ? value
    : (JSON.stringify(value, null, 2) ?? "");
}

function safeHref(value: string): string | undefined {
  try {
    const url = new URL(value);
    return ["https:", "http:", "mailto:"].includes(url.protocol)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
const markdownPlugins = [remarkGfm];
function markdownComponents(onOpenFile?: (path: string, line?: number) => void,
  onOpenDefaultFile?: (path: string) => Promise<FileOpenResult>, fileOpenAllowed = false): Components {
  return {
  a({ href, title, children }) {
    const safe = safeHref(href ?? "");
    return safe ? <a href={safe} title={title} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>;
  },
  img({ src, alt, title }) {
    const href = safeHref(src ?? "");
    const label = alt || src || text.markdownImage;
    return href ? <a href={href} title={title || href} target="_blank" rel="noopener noreferrer">{label}</a> : <span>{label}</span>;
  },
  pre({ node, children }) {
    const code = node?.children[0];
    if (code?.type !== "element" || code.tagName !== "code") return <pre>{children}</pre>;
    const source = code.children.map(child => child.type === "text" ? child.value : "").join("").replace(/\n$/, "");
    const classes = code.properties.className;
    const language = /(?:^|\s)language-(\S+)/.exec(String(Array.isArray(classes) ? classes.join(" ") : classes ?? ""))?.[1] ?? "";
    return (
      <div className="code-fence">
        <div className="code-toolbar"><span>{language}</span><CopyButton value={source} /></div>
        <pre>{children}</pre>
      </div>
    );
  },
  table({ children }) {
    return <div className="markdown-table" role="region" aria-label={text.markdownTable} tabIndex={0}><table>{children}</table></div>;
  },
  input({ checked }) {
    return <input type="checkbox" checked={checked} disabled readOnly />;
  },
  code({ children, className, node }) {
    const source = String(children).replace(/\n$/, "");
    const inline = node?.position?.start.line === node?.position?.end.line;
    const reference = inline ? parseFileReference(source) : undefined;
    if (reference && onOpenFile) return <span className="markdown-file-reference-wrap">
      <button type="button" className="markdown-file-reference" title={reference.path}
        aria-label={`${text.fileOpenPreview}: ${reference.path}`} onClick={() => onOpenFile(reference.path, reference.line)}><code>{children}</code></button>
      {onOpenDefaultFile ? <FileOpenButton path={reference.path} openAllowed={fileOpenAllowed} onOpenDefaultFile={onOpenDefaultFile} /> : null}
    </span>;
    return <code className={className}>{children}</code>;
  },
  };
}

// Stable plugin/component references and text-only props keep streaming updates local.
// HTML remains escaped text. Rendering is synchronous for virtual-row measurement.
export const Markdown = memo(function Markdown({ value, onOpenFile, onOpenDefaultFile, fileOpenAllowed = false }: {
  value: string;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenDefaultFile?: (path: string) => Promise<FileOpenResult>;
  fileOpenAllowed?: boolean;
}) {
  const components = useMemo(() => markdownComponents(onOpenFile, onOpenDefaultFile, fileOpenAllowed), [onOpenFile, onOpenDefaultFile, fileOpenAllowed]);
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={markdownPlugins} components={components} urlTransform={value => safeHref(value) ?? ""}>
        {value}
      </ReactMarkdown>
    </div>
  );
});

export function Timestamp({ ts }: { ts: string }) {
  return (
    <time className="block-time" dateTime={ts} title={exactTime(ts)}>
      {new Date(ts).toLocaleTimeString(dateLocale, { hour12: false })}
    </time>
  );
}
export interface BlockViewState {
  open?: boolean;
  /** Whether a user message was measured as longer than ten lines; reused on remount. */
  long?: boolean;
  inputAll?: boolean;
  outputAll?: boolean;
  chipsAll?: boolean;
  selectedCall?: string;
  rowsAll?: boolean;
}
export type LayoutChange = (target: HTMLElement, reveal?: boolean) => void;

export const ToolSection = memo(function ToolSection({ label, value: raw, all, onToggle, running = false }: {
  label: string;
  value: string;
  all: boolean;
  onToggle: (target: HTMLElement) => void;
  running?: boolean;
}) {
  const value = useMemo(() => stripTerminalControls(raw), [raw]);
  const pre = useRef<HTMLPreElement>(null);
  const [long, setLong] = useState(value.split("\n").length > 15);
  useLayoutEffect(() => {
    const element = pre.current!;
    const measure = () => {
      const cap = parseFloat(getComputedStyle(element).getPropertyValue("--tool-cap"));
      setLong(element.scrollHeight > cap || value.split("\n").length > 15);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [value]);
  useEffect(() => {
    if (running && !all && pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [value, running, all]);
  return (
    <section className={`tool-section ${all ? "section-expanded" : ""}`}>
      <div className="output-heading">
        <span>{label}</span>
        <div className="section-actions">
          {long ? <button className="text-button" aria-expanded={all} onClick={(event) => onToggle(event.currentTarget)}>{all ? text.collapse : text.expandAll}</button> : null}
          <CopyButton value={value} />
        </div>
      </div>
      <pre ref={pre} className={all ? "uncapped" : ""}>{value}</pre>
    </section>
  );
});

export function ToolDetails({ block, view, onChange }: {
  block: Extract<Block, { k: "tool" }>;
  view: BlockViewState;
  onChange: (next: BlockViewState, reveal?: boolean) => void;
}) {
  const commandOnly = typeof block.input === "object" && block.input !== null &&
    Object.keys(block.input).length === 1 && "command" in block.input &&
    typeof block.input.command === "string" && /shell|powershell|bash|exec|command/i.test(block.name);
  const input = commandOnly ? String((block.input as { command: string }).command) : pretty(block.input);
  return <div className="tool-body">
    {input ? <ToolSection label={text.input} value={input} all={view.inputAll ?? false} onToggle={() => onChange({ ...view, inputAll: !view.inputAll }, view.inputAll)} /> : null}
    {block.output ? <ToolSection label={text.output} value={block.output} all={view.outputAll ?? false} running={block.status === "running"} onToggle={() => onChange({ ...view, outputAll: !view.outputAll }, view.outputAll)} /> : null}
  </div>;
}

export function ToolPath({ value, roots, fullPath = value }: { value: string; roots?: PathRoots; fullPath?: string }) {
  const display = shortenPath(value, roots);
  const index = Math.max(display.lastIndexOf("\\"), display.lastIndexOf("/"));
  const parentIndex = Math.max(display.lastIndexOf("\\", index - 1), display.lastIndexOf("/", index - 1));
  return <span className="tool-target-path" title={fullPath}>
    <span className="tool-path-directory">{display.slice(0, Math.max(0, parentIndex + 1))}</span>
    <span className="tool-path-tail"><span className="tool-path-directory">{display.slice(Math.max(0, parentIndex + 1), index + 1)}</span><span className="tool-path-filename">{display.slice(index + 1)}</span></span>
  </span>;
}

export const ToolBlock = memo(function ToolBlock(props: {
  block: Extract<Block, { k: "tool" }>;
  views: Map<string, BlockViewState>;
  onLayoutChange: LayoutChange;
  roots?: PathRoots;
  defaultOpen?: boolean;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenDefaultFile?: (path: string) => Promise<FileOpenResult>;
  fileOpenAllowed?: boolean;
}) {
  const { session } = useContext(TaskContext);
  const block = props.block;
  if (isCompaction(block)) return <CompactionRow {...props} />;
  const task = session?.tasks?.find(task => task.toolUseId === block.key.slice(2) || task.id === block.taskId);
  if (task || block.taskId || block.background || toolKind(block.name) === "agent") return <TaskRow {...props} task={task ?? { id: block.taskId ?? block.key.slice(2), toolUseId: block.key.slice(2), kind: toolKind(block.name) === "command" ? "shell" : "subagent", label: block.title || block.name, background: !!block.background, status: block.status, startedAt: block.ts, endedAt: block.endTs }} />;
  return <PlainToolBlock {...props} />;
});

const PlainToolBlock = memo(function PlainToolBlock({ block, views, onLayoutChange, roots, defaultOpen = false, onOpenFile, onOpenDefaultFile, fileOpenAllowed = false }: {
  block: Extract<Block, { k: "tool" }>;
  views: Map<string, BlockViewState>;
  onLayoutChange: LayoutChange;
  roots?: PathRoots;
  defaultOpen?: boolean;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenDefaultFile?: (path: string) => Promise<FileOpenResult>;
  fileOpenAllowed?: boolean;
}) {
  const [view, setView] = useState(() => views.get(block.key) ?? {});
  const article = useRef<HTMLElement>(null);
  const expanded = view.open ?? defaultOpen;
  const failed = failedTool(block);
  const commandOnly = typeof block.input === "object" && block.input !== null &&
    Object.keys(block.input).length === 1 && "command" in block.input &&
    typeof block.input.command === "string" && /shell|powershell|bash|exec|command/i.test(block.name);
  const input = commandOnly ? String((block.input as { command: string }).command) : pretty(block.input);
  const command = toolCommand(block) || input.replace(/\s+/g, " ");
  const path = toolKind(block.name) === "command" ? "" : toolPath(block);
  const lineValue = typeof block.input === "object" && block.input !== null
    ? (block.input as Record<string, unknown>).offset ?? (block.input as Record<string, unknown>).start_line : undefined;
  const line = typeof lineValue === "number" && Number.isFinite(lineValue) && lineValue > 0 ? Math.trunc(lineValue)
    : typeof lineValue === "string" && /^\d+$/.test(lineValue) ? Number(lineValue) : undefined;
  // 搜索和列目录行展示的是查询条件与范围，不提供点击打开文件。
  const openPreview = ["search", "list"].includes(toolKind(block.name)) ? undefined : onOpenFile;
  const fileSummary = useRef<HTMLSpanElement>(null);
  const [fileActionBounds, setFileActionBounds] = useState<{ left: number; top: number; width: number; height: number }>();
  useLayoutEffect(() => {
    if (!path || !openPreview) { setFileActionBounds(undefined); return; }
    const measure = () => {
      const summary = fileSummary.current, parent = article.current;
      if (!summary || !parent) return;
      const rect = summary.getBoundingClientRect(), parentRect = parent.getBoundingClientRect();
      const next = { left: rect.left - parentRect.left, top: rect.top - parentRect.top, width: rect.width, height: rect.height };
      setFileActionBounds(current => current && current.left === next.left && current.top === next.top && current.width === next.width && current.height === next.height ? current : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (article.current) observer.observe(article.current);
    if (fileSummary.current) observer.observe(fileSummary.current);
    window.addEventListener("resize", measure);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, [path, openPreview]);
  function update(next: BlockViewState, reveal = false) {
    onLayoutChange(article.current!, reveal);
    views.set(block.key, next);
    setView(next);
  }
  return (
    <article ref={article} className={`timeline-block tool-block tool-${failed ? "failed" : block.status}${compactTool(block) ? " tool-compact" : ""}${path && openPreview ? " has-file-open" : ""}`}>
      <button className="block-toggle" onClick={() => update({ ...view, open: !expanded }, expanded)} aria-expanded={expanded}>
        <span className="tool-icon" aria-label={failed ? text.failed : block.status === "running" ? statusText.running : labels.completed}>
          {failed ? <Icon name="x" size={13} /> : block.status === "running" ? <Spinner size={13} /> : <Icon name="check" size={13} />}
        </span>
        <code className="tool-name">{block.name}</code>
        <span ref={fileSummary} className={`tool-summary${path && openPreview ? " tool-summary-hidden" : ""}`} title={path || block.title || command}>{path ? <><ToolPath value={path} roots={roots} />{toolQualifier(block) ? <span className="tool-qualifier">{toolQualifier(block)}</span> : null}</> : block.title || command}</span>
        {failed && block.output ? <span className="tool-failure-preview" title={readableError(block.output)}>{readableError(block.output).split("\n")[0]}</span> : null}
        {block.exitCode !== undefined && failed ? <span className="exit-chip">exit {block.exitCode}</span> : null}
        <span className="tool-duration">{duration(block.ts, block.endTs)}</span>
        <Timestamp ts={block.ts} />
      </button>
      {path && openPreview && fileActionBounds ? <span className="tool-file-path-actions" style={{ left: fileActionBounds.left, top: fileActionBounds.top, width: fileActionBounds.width, height: fileActionBounds.height }}>
        <button type="button" className="tool-file-preview-path" aria-label={`${text.fileOpenPreview}: ${path}`} title={path} onClick={() => openPreview(path, line)}>
          <ToolPath value={path} roots={roots} />{toolQualifier(block) ? <span className="tool-qualifier">{toolQualifier(block)}</span> : null}
        </button>
        {onOpenDefaultFile ? <FileOpenButton path={path} openAllowed={fileOpenAllowed} onOpenDefaultFile={onOpenDefaultFile} /> : null}
      </span> : null}
      {expanded ? <ToolDetails block={block} view={view} onChange={update} /> : null}
    </article>
  );
});

function MessageTime({ ts }: { ts: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const elapsed = Math.max(0, (now - Date.parse(ts)) / 1000);
  const relative = elapsed < 60 ? text.secondsAgo.replace("{n}", String(Math.floor(elapsed)))
    : elapsed < 3600 ? text.minutesAgo.replace("{n}", String(Math.floor(elapsed / 60)))
    : elapsed < 86400 ? text.hoursAgo.replace("{n}", String(Math.floor(elapsed / 3600)))
    : text.daysAgo.replace("{n}", String(Math.floor(elapsed / 86400)));
  return <time dateTime={ts} title={exactTime(ts)}>{relative}</time>;
}

const MessageBlock = memo(function MessageBlock({ block, views, onLayoutChange, onOpenFile, onOpenDefaultFile, fileOpenAllowed = false }: {
  block: Extract<Block, { k: "msg" }>;
  views: Map<string, BlockViewState>;
  onLayoutChange: LayoutChange;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenDefaultFile?: (path: string) => Promise<FileOpenResult>;
  fileOpenAllowed?: boolean;
}) {
  const [expanded, setExpanded] = useState(() => views.get(block.key)?.open ?? false);
  // The virtual list measures a row as soon as it mounts. Starting uncollapsed and collapsing a
  // moment later changes the row height on every remount and makes scrolling jump, so start from
  // the last measurement or a line-count guess.
  const [long, setLong] = useState(() => views.get(block.key)?.long ?? block.text.split("\n").length > 10);
  const bubble = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLParagraphElement>(null);
  const user = block.role === "user";
  const { session } = useContext(TaskContext);
  const attachments = user ? messageAttachments({ text: block.text, files: block.files, images: block.images,
    sessionId: session?.sessionId, cwd: session?.cwd,
    clientRequestId: block.key.startsWith("send:") ? block.key.slice(5) : undefined }) : { files: block.files, images: block.images };
  const { chips, onImageFailure } = useFileChips(attachments.files, attachments.images);
  const hookFeedback = isHookFeedback(block);
  useLayoutEffect(() => {
    if (!user || !body.current) return;
    const element = body.current;
    const measure = () => {
      const value = element.scrollHeight > parseFloat(getComputedStyle(element).lineHeight) * 10 + 1;
      views.set(block.key, { ...views.get(block.key), long: value });
      setLong(value);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [user, block.text, block.key, views]);
  function toggle() {
    onLayoutChange(bubble.current!, expanded);
    views.set(block.key, { ...views.get(block.key), open: !expanded });
    setExpanded(!expanded);
  }
  // A message without text (a reply still starting, or an empty agent message between tool calls)
  // would show only a time and a copy button; the working indicator and tool rows already cover it.
  const optimistic = block.key.startsWith("send:") || block.key.startsWith("initial:");
  const shown = user && session?.kind === "claude" && !optimistic ? withoutFileMentions(block.text, block.files) : block.text;
  if (block.questions?.length) {
    const generated = block.questions.map(question => [question.question, ...question.options.map(option => `- ${option.label}`)].join("\n")).join("\n\n");
    const context = block.text.trim() === generated ? "" : block.text.replace(generated, "").trim();
    return <>
      {context ? <article className="timeline-block message message-assistant"><Markdown value={context} /></article> : null}
      <ApprovalRequest requestId={block.questionRequestId ?? block.key} value="" questions={block.questions} answers={block.answers} resolved={!!block.answers || !!block.questionDecision} decision={block.questionDecision ?? (block.answers ? "accept" : undefined)} asynchronous><Timestamp ts={block.ts} /></ApprovalRequest>
    </>;
  }
  if (!hasVisibleText(shown) && !attachments.images?.length && !attachments.files?.length) return null;
  const invocation = user && session?.kind === "claude" && !hookFeedback ? leadingInvocations(shown) : { names: [], rest: shown };
  return (
    <article className={`timeline-block message message-${block.role}${hookFeedback ? " hook-feedback" : ""}`} aria-label={hookFeedback ? labels.hookFeedback : undefined}>
      <div ref={bubble} className={`message-main ${user && long && !expanded ? "message-collapsed" : ""}`}>
        {hookFeedback ? <div className="hook-feedback-heading">{labels.hookFeedback}</div> : null}
        <MessageImages images={attachments.images} onFailure={onImageFailure} />
        {block.role === "assistant" ? <Markdown value={block.text} onOpenFile={onOpenFile} onOpenDefaultFile={onOpenDefaultFile} fileOpenAllowed={fileOpenAllowed} /> : <p ref={body} className="message-text">{invocation.names.map((name, index) => <span key={index} className="message-invocation" title={`/${name}`}><Icon name="sparkles" size={13} />{name}</span>)}{invocation.rest}</p>}
        {user && long ? <button className="message-expand text-button" aria-expanded={expanded} onClick={toggle}>{expanded ? text.collapse : text.more}</button> : null}
        {user ? <MessageFiles files={chips} onOpenFile={onOpenFile} onOpenDefaultFile={onOpenDefaultFile} openAllowed={fileOpenAllowed} /> : null}
      </div>
      {block.role !== "system" ? <div className="message-meta"><MessageTime ts={block.ts} /><CopyButton value={block.text} />{user && block.key.startsWith("m:") ? <RewindFilesButton itemId={block.key.slice(2)} /> : null}</div> : null}
    </article>
  );
});

export const TimelineBlock = memo(function TimelineBlock({
  block,
  showReasoning,
  showInjected,
  activityDetail = "standard",
  latestPlan,
  views,
  onLayoutChange,
  roots,
  onOpenFile,
  onOpenDefaultFile,
  fileOpenAllowed = false,
}: {
  block: Block;
  showReasoning: boolean;
  showInjected: boolean;
  activityDetail?: ActivityDetail;
  latestPlan: boolean;
  views: Map<string, BlockViewState>;
  onLayoutChange: LayoutChange;
  roots?: PathRoots;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenDefaultFile?: (path: string) => Promise<FileOpenResult>;
  fileOpenAllowed?: boolean;
}) {
  const [manualOpen, setOpen] = useState(() => views.get(block.key)?.open);
  const expanded = manualOpen ?? (block.k === "msg" && !!block.injected && block.injected.kind !== "tool_call_text" && activityDetail === "detailed" && showInjected);
  const toggleActivity = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    onLayoutChange(event.currentTarget.closest("details")!, expanded);
    views.set(block.key, { ...views.get(block.key), open: !expanded });
    setOpen(!expanded);
  };
  if (block.k === "tool") return <ToolBlock block={block} views={views} onLayoutChange={onLayoutChange} roots={roots} onOpenFile={onOpenFile} onOpenDefaultFile={onOpenDefaultFile} fileOpenAllowed={fileOpenAllowed} />;
  if (block.k === "msg" && block.injected) {
    const heading = <><Icon name="file" size={13} /> <span className="injected-label">{block.injected.label}</span></>;
    if (!block.text.trim()) return <div className="timeline-block injected-heading">{heading}</div>;
    return <details className="timeline-block injected" open={expanded}>
      <summary aria-expanded={expanded} onClick={toggleActivity}>{heading}<Icon name="chevronRight" className={`chevron ${expanded ? "open" : ""}`} /></summary>
      <pre className="injected-text">{block.text}</pre>
      <Timestamp ts={block.ts} />
    </details>;
  }
  switch (block.k) {
    case "subagent_message": {
      const name = (path: string) => path.replace(/^\//, "");
      const heading = <><Icon name="user" size={13} /><span>{name(block.sender)} → {name(block.recipient)}{block.messageType ? ` · ${block.messageType}` : ""}</span></>;
      if (!block.text.trim()) return <article className="timeline-block subagent-message" aria-label={text.subagentMessage}>
        <div className="subagent-message-heading">{heading}{activityDetail === "detailed" && block.encrypted ? <small>{text.encryptedActivity}</small> : null}</div>
      </article>;
      return <details className="timeline-block subagent-message" aria-label={text.subagentMessage} open={expanded}>
        <summary className="subagent-message-heading" aria-expanded={expanded} onClick={toggleActivity}>{heading}<Icon name="chevronRight" className={`chevron ${expanded ? "open" : ""}`} /></summary>
        <Markdown value={block.text} onOpenFile={onOpenFile} onOpenDefaultFile={onOpenDefaultFile} fileOpenAllowed={fileOpenAllowed} />
        <CollapseBelow />
        <div className="message-meta"><MessageTime ts={block.ts} /><CopyButton value={block.text} /></div>
      </details>;
    }
    case "msg":
      return <MessageBlock block={block} views={views} onLayoutChange={onLayoutChange} onOpenFile={onOpenFile} onOpenDefaultFile={onOpenDefaultFile} fileOpenAllowed={fileOpenAllowed} />;
    case "reasoning":
      return showReasoning ? (
        <details
          className="timeline-block reasoning"
          open={showReasoning || undefined}
          key={String(showReasoning)}
        >
          <summary>
            <Icon name="lightbulb" size={13} />
            <span className="reasoning-label">{text.reasoning}</span>
            <span className="reasoning-preview">{block.text.slice(0, 80)}</span>
          </summary>
          <div className="reasoning-text">{block.text}</div>
          <CollapseBelow />
          <Timestamp ts={block.ts} />
        </details>
      ) : null;
    case "plan":
      return (
        <details
          className="timeline-block plan"
          open={latestPlan || undefined}
          key={String(latestPlan)}
        >
          <summary>
            <Icon name="list" size={13} /> {labels.plan} ·{" "}
            {
              block.entries.filter((entry) => entry.status === "completed")
                .length
            }
            /{block.entries.length}
          </summary>
          <ul>
            {block.entries.map((entry, index) => (
              <li key={index} className={`plan-${entry.status}`}>
                <span
                  aria-label={
                    entry.status === "completed"
                      ? labels.completed
                      : entry.status === "in_progress"
                        ? labels.inProgress
                        : labels.pending
                  }
                >
                  {entry.status === "completed" ? (
                    <Icon name="check" size={13} />
                  ) : entry.status === "in_progress" ? (
                    <Spinner size={13} />
                  ) : (
                    <span className="plan-pending-dot" />
                  )}
                </span>
                {entry.text}
              </li>
            ))}
          </ul>
          <Timestamp ts={block.ts} />
        </details>
      );
    case "approval":
      return <ApprovalRequest value={block.text} details={block.details} requestId={block.requestId} readOnly={block.readOnly} resolved={block.resolved} decision={block.decision} answers={block.answers} notes={block.notes} questions={block.questions}><Timestamp ts={block.ts} /></ApprovalRequest>;
    case "status":
      if (block.status === "running") return null;
      if (block.marker === "error" || block.status === "error") return <ErrorMarker block={block} views={views} onLayoutChange={onLayoutChange} />;
      // Normal and interrupted turn ends need no divider; messages already carry their own timestamps.
      return null;
    case "other":
      return (
        <details className="timeline-block other">
          <summary>{block.label}</summary>
          <pre>
            {pretty(block.raw).slice(0, 24000)}
            {pretty(block.raw).length > 24000 ? "\n" + labels.truncated : ""}
          </pre>
          <Timestamp ts={block.ts} />
        </details>
      );
  }
});

function ErrorMarker({ block, views, onLayoutChange }: { block: Extract<Block, { k: "status" }>; views: Map<string, BlockViewState>; onLayoutChange: LayoutChange }) {
  const sessionId = useContext(ErrorSessionContext);
  const dismissed = useDismissedErrors();
  const cleared = isErrorDismissed(sessionId, block.acknowledgmentAt ?? block.ts, dismissed);
  const raw = block.error || text.errorMessage;
  const message = readableError(raw);
  const stateKey = `${block.key}:error`;
  const [expanded, setExpanded] = useState(() => views.get(stateKey)?.open ?? false);
  const marker = useRef<HTMLDivElement>(null);
  // Line count is only an estimate; the clamp itself is CSS and costs no measurement.
  const long = message.length > 140 || message.split("\n").length > 2;
  const time = new Date(block.ts).toLocaleTimeString(dateLocale, { hour: "2-digit", minute: "2-digit", hour12: false });
  return <div ref={marker} className={`timeline-block status-marker status-error-marker${cleared ? " error-cleared" : ""}`} role="group" aria-label={`${statusText.error} · ${time}`}>
    <div className="status-error-card">
      <div className="status-error-heading">
        <Icon name="alert" size={14} />
        <span>{statusText.error} · <time dateTime={block.ts} title={exactTime(block.ts)}>{time}</time></span>
        <span className="status-error-actions">
          {cleared ? <span className="cleared-note">{text.cleared}</span> : <button className="text-button clear-error" onClick={() => dismissErrors([{ sessionId, ts: block.ts }])}>{text.clearError}</button>}
          {long ? <button className="text-button" aria-expanded={expanded} onClick={() => {
            onLayoutChange(marker.current!, expanded);
            views.set(stateKey, { open: !expanded });
            setExpanded(!expanded);
          }}>{expanded ? text.collapse : text.more}</button> : null}
          <CopyButton value={raw} accessibleLabel={text.copyError} title={text.copyError} />
        </span>
      </div>
      <p className={`status-error-message${expanded ? " expanded" : ""}`} title={expanded ? undefined : message}>{message}</p>
      {expanded ? <CollapseBelow /> : null}
    </div>
  </div>;
}
