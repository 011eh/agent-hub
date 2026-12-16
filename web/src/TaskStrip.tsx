import { useContext, useEffect, useId, useRef, useState } from "react";
import type { SessionTask } from "./model";
import { TaskContext } from "./TaskContext";
import { TaskContents, TaskElapsed, TaskIcon } from "./TaskUI";
import { displayTask, visibleTasks } from "./taskState";
import { Icon } from "./icons";
import { taskText } from "./strings";

const noTasks: SessionTask[] = [];
const expandedSessions = new Set<string>();

export function TaskStrip() {
  const context = useContext(TaskContext);
  const sessionId = context.session?.sessionId;
  const tasks = context.session?.tasks ?? noTasks;
  const [expanded, setExpanded] = useState(() => !!sessionId && expandedSessions.has(sessionId));
  const detailsId = useId();
  const [now, setNow] = useState(Date.now);
  const [reduced, setReduced] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [selected, setSelected] = useState<string>();
  const [more, setMore] = useState(false);
  const strip = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const revealFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(revealFrame.current), [sessionId]);
  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setReduced(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  const recent = tasks.some(task => task.status !== "running" && task.endedAt && now - Date.parse(task.endedAt) < 10_000);
  useEffect(() => {
    if (!recent) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [recent]);
  useEffect(() => { setNow(Date.now()); }, [tasks]);
  useEffect(() => {
    if (!selected && !more) return;
    const outside = (event: PointerEvent) => { if (!strip.current?.contains(event.target as Node)) { setSelected(undefined); setMore(false); } };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [selected, more]);
  const visible = visibleTasks(tasks, now, reduced).map(task => displayTask(task, context.session));
  const active = tasks.filter(task => task.status === "running").length;
  const chosenTask = tasks.find(task => task.id === selected);
  const chosen = chosenTask && displayTask(chosenTask, context.session);
  function toggle() {
    cancelAnimationFrame(revealFrame.current);
    if (sessionId) {
      if (expanded) expandedSessions.delete(sessionId);
      else expandedSessions.add(sessionId);
    }
    setExpanded(!expanded);
    setSelected(undefined);
    setMore(false);
  }
  function open(task: SessionTask, button: HTMLButtonElement) {
    cancelAnimationFrame(revealFrame.current);
    if (!more) trigger.current = button;
    setMore(false);
    const revealed = context.reveal(task);
    setSelected(revealed ? undefined : task.id);
    if (!revealed) return;
    // The timeline may not render this task (trimmed history, unmounted list). Fall back to the popover
    // instead of leaving the click without any visible result.
    revealFrame.current = requestAnimationFrame(() => {
      revealFrame.current = requestAnimationFrame(() => {
        if (!document.querySelector(`[data-task-id="${CSS.escape(task.id)}"]`)) setSelected(task.id);
      });
    });
  }
  if (!visible.length && !chosen) return null;
  return <div ref={strip} className="task-strip" role="status" aria-live="off" onKeyDown={event => {
    if (event.key === "Escape" && (selected || more)) { setSelected(undefined); setMore(false); trigger.current?.focus(); }
  }}>
    <div className="task-strip-card">
      <button type="button" className="task-strip-toggle" aria-expanded={expanded} aria-controls={detailsId} onClick={toggle}>
        <span className="task-count" aria-live="polite" aria-atomic="true">{taskText.tasksActive.replace("{n}", String(active))}</span>
        <Icon name="chevronRight" className={`chevron${expanded ? " open" : ""}`} size={12} />
      </button>
      <div id={detailsId} className="task-strip-details" hidden={!expanded}>
        {expanded ? <>
          <div className="task-chips">{visible.slice(0, 3).map(task => <button key={task.id} className={`composer-chip task-chip${task.endedAt ? " task-finished" : ""}`} onClick={event => open(task, event.currentTarget)} title={task.label} aria-expanded={selected === task.id}>
            <TaskIcon status={task.status} /><span className="task-chip-kind">{task.agentType || (task.kind === "shell" ? taskText.backgroundShell : taskText.subagent)}</span><span className="task-chip-label">{task.label}</span><TaskElapsed task={task} />
          </button>)}</div>
          {visible.length > 3 ? <button className="text-button task-more" aria-expanded={more} onClick={event => { trigger.current = event.currentTarget; setMore(value => !value); setSelected(undefined); }}>+{visible.length - 3}</button> : null}
        </> : null}
      </div>
    </div>
    {more ? <div className="composer-menu task-popover">{visible.slice(3).map(task => <button key={task.id} className="task-menu-item" onClick={event => open(task, event.currentTarget)}><TaskIcon status={task.status} /><span>{task.label}</span><TaskElapsed task={task} /></button>)}</div> : null}
    {chosen ? <div className="composer-menu task-popover" role="dialog" aria-label={chosen.label}>
      <div className="task-popover-heading"><span>{chosen.label}</span><button className="icon-button" aria-label={taskText.close} onClick={() => { setSelected(undefined); trigger.current?.focus(); }}><Icon name="x" size={13} /></button></div>
      <TaskContents task={chosen} />
    </div> : null}
  </div>;
}

