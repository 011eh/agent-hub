import type { SessionMeta, SessionTask } from "./model";

export function displayTask(task: SessionTask, session?: SessionMeta): SessionTask {
  if (!session || task.status !== "running") return task;
  const terminalClosed = session.terminal?.state === "closed" && session.terminal.holder !== "app-server";
  const active = (session.status === "running" || session.status === "compacting" || session.status === "waiting_approval");
  return active && !session.stale && !terminalClosed ? task : { ...task, status: "unknown" };
}

export function visibleTasks(tasks: SessionTask[], now: number, reducedMotion: boolean): SessionTask[] {
  return tasks.filter(task => task.status === "running" || !reducedMotion && task.endedAt && now - Date.parse(task.endedAt) < 10_000);
}
