import type { SessionMeta, SessionTask } from "./index.ts";

export type TaskUpdate = Pick<SessionTask, "id"> & Partial<Omit<SessionTask, "id">>;

export function updateTask(meta: SessionMeta, input: TaskUpdate, at: string): SessionTask {
  const update = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as TaskUpdate;
  const tasks = meta.tasks ??= [];
  // A launch replayed after its result uses the call id as a temporary id; the
  // task may already carry its native id with the same toolUseId.
  let task = tasks.find(task => task.id === update.id)
    ?? tasks.find(task => update.toolUseId && task.id === update.toolUseId)
    ?? tasks.find(task => update.toolUseId && update.id === update.toolUseId && task.toolUseId === update.toolUseId);
  if (!task) {
    task = { kind: "subagent", label: update.id, background: false, status: "running", startedAt: at, ...update };
    tasks.push(task);
  } else if (task.lastActivityAt && at <= task.lastActivityAt &&
    tasks.filter(candidate => candidate.status !== "running").length <= 20 &&
    Object.entries(update).every(([key, value]) => task![key as keyof typeof task] === value)) {
    return task;
  } else if (!task.lastActivityAt || at >= task.lastActivityAt) {
    Object.assign(task, update);
  } else {
    // Historical launches can supply identity after a live completion arrived.
    for (const key of ["toolUseId", "childSessionId", "outputPath", "agentType"] as const) task[key] ??= update[key];
  }
  task.lastActivityAt = [task.lastActivityAt, at].filter(Boolean).sort().at(-1);
  if (task.status !== "running") task.endedAt ??= at;
  else delete task.endedAt;
  const recent = tasks.filter(task => task.status !== "running").sort((a, b) => (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt)).slice(0, 20);
  meta.tasks = tasks.filter(task => task.status === "running" || recent.includes(task));
  return task;
}

export function publicSession(meta: SessionMeta): SessionMeta {
  return { ...meta, ...(meta.tasks ? { tasks: meta.tasks.map(({ outputPath: _local, ...task }) => task) } : {}) };
}
