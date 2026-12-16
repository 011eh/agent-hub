import { useContext, useEffect, useMemo, useRef, useState } from "react";
import type { SessionTask, TaskOutput, TaskStatus } from "./model";
import type { Block } from "./timeline";
import { TimelineBlock, Timestamp, ToolSection, pretty, type BlockViewState, type LayoutChange } from "./components";
import { TaskContext } from "./TaskContext";
import { api, sessionCache, useSession } from "./data";
import { Icon, Spinner } from "./icons";
import { labels, taskStatusText, taskText, text } from "./strings";
import { displayTask } from "./taskState";
import { duration } from "./utils";

export function TaskIcon({ status }: { status: TaskStatus }) {
  return <span className="task-icon" aria-label={taskStatusText[status]}>{status === "running" ? <Spinner size={13} /> : <Icon size={13} name={status === "completed" ? "check" : status === "killed" ? "stop" : status === "unknown" ? "more" : "x"} />}</span>;
}

export function TaskElapsed({ task }: { task: SessionTask }) {
  const span = useRef<HTMLSpanElement>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (task.status !== "running") return;
    let timer: ReturnType<typeof setInterval> | undefined;
    let visible = false;
    const start = () => {
      clearInterval(timer);
      if (visible && document.visibilityState !== "hidden") {
        setNow(Date.now());
        timer = setInterval(() => setNow(Date.now()), 1000);
      }
    };
    const observer = new IntersectionObserver(entries => { visible = entries.some(entry => entry.isIntersecting); start(); });
    observer.observe(span.current!);
    document.addEventListener("visibilitychange", start);
    return () => { clearInterval(timer); observer.disconnect(); document.removeEventListener("visibilitychange", start); };
  }, [task.status]);
  return <span ref={span} className="task-elapsed">{duration(task.startedAt, task.endedAt ?? (task.status === "running" ? new Date(now).toISOString() : task.lastActivityAt ?? task.startedAt))}</span>;
}

function TaskOutputView({ task }: { task: SessionTask }) {
  const { session, local } = useContext(TaskContext);
  const [output, setOutput] = useState("");
  const [error, setError] = useState("");
  const [all, setAll] = useState(false);
  const cursor = useRef(0);
  useEffect(() => {
    if (!local || session?.kind !== "claude") return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const page = await api<TaskOutput>(`/api/sessions/${encodeURIComponent(session!.sessionId)}/tasks/${encodeURIComponent(task.id)}/output?since=${cursor.current}&limit=65536`, controller.signal);
        if (controller.signal.aborted) return;
        cursor.current = page.offset;
        setError("");
        setOutput(previous => ((page.truncatedHead ? labels.outputTruncated + "\n" : previous) + page.text).slice(-200_000));
        if (task.status === "running" || !page.done) timer = setTimeout(() => void poll(), 1000);
      } catch {
        if (controller.signal.aborted) return;
        setError(taskText.outputUnavailable);
        if (task.status === "running") timer = setTimeout(() => void poll(), 1000);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [session?.sessionId, session?.kind, local, task.id, task.status]);
  if (!local) return <p className="task-summary">{taskText.outputRemote}</p>;
  return <><ToolSection label={taskText.liveOutput} value={output} all={all} running={task.status === "running"} onToggle={() => setAll(value => !value)} />{error ? <p className="task-summary">{error}</p> : null}</>;
}

function SubagentTimeline({ id }: { id: string }) {
  const cache = useMemo(() => sessionCache(id), [id]);
  const data = useSession(cache);
  useEffect(() => { void cache.open(); return () => cache.close(); }, [cache]);
  return <div className="subagent-timeline">{data.timeline.blocks.slice(-30).map(block => <TimelineBlock key={block.key} block={block} views={cache.blockViews} onLayoutChange={() => {}} showReasoning={false} showInjected={false} latestPlan={false} />)}</div>;
}

export function TaskContents({ task, input, output }: { task: SessionTask; input?: unknown; output?: string }) {
  const context = useContext(TaskContext);
  const [all, setAll] = useState(false);
  return <div className="tool-body task-body">
    {input !== undefined ? <ToolSection label={text.input} value={pretty(input)} all={all} onToggle={() => setAll(value => !value)} /> : null}
    {task.kind === "shell" ? context.session?.kind === "claude" ? <TaskOutputView key={task.id} task={task} /> : <ToolSection label={taskText.liveOutput} value={output ?? ""} all={false} onToggle={() => {}} running={task.status === "running"} /> : null}
    {task.kind === "subagent" && task.childSessionId ? <>
      <TaskContext.Provider value={{ ...context, session: undefined, focus: undefined }}><SubagentTimeline id={task.childSessionId} /></TaskContext.Provider>
      <button className="text-button task-open-child" onClick={() => context.select(task.childSessionId!)}>{taskText.openSubagent}</button>
    </> : null}
    {task.summary ? <p className="task-summary">{task.summary}</p> : null}
  </div>;
}

export function TaskRow({ block, task: sourceTask, views, onLayoutChange, defaultOpen = false }: { block: Extract<Block, { k: "tool" }>; task: SessionTask; views: Map<string, BlockViewState>; onLayoutChange: LayoutChange; defaultOpen?: boolean }) {
  const { focus, session } = useContext(TaskContext);
  const task = displayTask(sourceTask, session);
  const [manualOpen, setOpen] = useState(() => views.get(block.key)?.open);
  const open = manualOpen ?? defaultOpen;
  const article = useRef<HTMLElement>(null);
  useEffect(() => {
    // A new reveal request writes open=true before updating focus. An old request must
    // preserve a later manual close when its group is remounted.
    if (focus?.callId !== block.key.slice(2) || views.get(block.key)?.open === false) return;
    onLayoutChange(article.current!);
    article.current!.scrollIntoView({ block: "nearest" });
    setOpen(true);
    views.set(block.key, { ...views.get(block.key), open: true });
  }, [focus, block.key, views, onLayoutChange]);
  return <article ref={article} data-task-id={task.id} className={`timeline-block tool-block task-row task-${task.status}`}>
    <button className="block-toggle" aria-expanded={open} onClick={() => {
      onLayoutChange(article.current!, open);
      views.set(block.key, { ...views.get(block.key), open: !open });
      setOpen(!open);
    }}>
      <TaskIcon status={task.status} />
      <code className="tool-name">{task.agentType || (task.kind === "shell" ? taskText.backgroundShell : taskText.subagent)}</code>
      <span className="tool-summary" title={task.label}>{task.label}</span>
      {task.status !== "running" ? <span className="task-state">{taskStatusText[task.status]}</span> : null}
      <TaskElapsed task={task} />
      <Icon name="chevronRight" className={`chevron ${open ? "open" : ""}`} />
      <Timestamp ts={task.startedAt} />
    </button>
    {open ? <TaskContents task={task} input={block.input} output={block.output} /> : null}
  </article>;
}
