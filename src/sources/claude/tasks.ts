import type { SessionMeta } from "../../model/index.ts";
import { updateTask } from "../../model/tasks.ts";
import { object, string, taskLaunch, taskNotifications, textContent, transcriptEvents, type RecordValue, type TaskLaunch } from "./mapping.ts";

export interface TaskTracking {
  taskLaunchTools?: Record<string, "shell" | "subagent">;
  taskPrompts?: Record<string, string>;
  taskStops?: Record<string, string>;
}

export function trackTasks(meta: SessionMeta, record: RecordValue, at: string, tracking: TaskTracking): ReturnType<typeof transcriptEvents> {
  const content = object(record.message).content;
  const blocks = Array.isArray(content) ? content.map(object) : [];
  const launches = new Map<string, TaskLaunch>();
  const resultRecord = blocks.filter(block => block.type === "tool_result").length === 1 ? record : {};
  for (const block of blocks) {
    const input = object(block.input);
    const callId = string(block.id);
    const name = string(block.name);
    if (block.type === "tool_use" && callId) {
      const shell = name === "Bash" || name === "PowerShell";
      if (/^(Task|Agent)$/.test(name) || shell && input.run_in_background === true) {
        const kind = shell ? "shell" : "subagent";
        (tracking.taskLaunchTools ??= Object.create(null))[callId] = kind;
        updateTask(meta, { id: callId, toolUseId: callId, kind, label: (string(input.description) || string(input.command) || name).slice(0, 160), agentType: string(input.subagent_type) || undefined, background: input.run_in_background === true, status: "running", startedAt: at }, at);
        if (string(input.prompt)) (tracking.taskPrompts ??= {})[callId] = string(input.prompt);
      }
      if (/^(KillShell|TaskStop)$/.test(name)) (tracking.taskStops ??= {})[callId] = string(input.task_id) || string(input.shell_id);
    }
    if (block.type !== "tool_result") continue;
    const toolUseId = string(block.tool_use_id);
    if (!toolUseId) continue;
    const stoppedId = tracking.taskStops?.[toolUseId];
    if (stoppedId && block.is_error !== true) {
      const stopped = meta.tasks?.find(task => task.id === stoppedId);
      if (stopped) updateTask(meta, { id: stoppedId, status: "killed" }, at);
    }
    const tool = tracking.taskLaunchTools?.[toolUseId];
    const launch = taskLaunch(resultRecord, block.content, tool);
    launches.set(toolUseId, launch);
    const task = meta.tasks?.find(task => task.toolUseId === toolUseId);
    if (!task && !launch.background) continue;
    const id = launch.taskId || task?.id || toolUseId;
    const structured = object(resultRecord.toolUseResult);
    const kind = task?.kind ?? tool ?? (string(structured.backgroundTaskId) ? "shell" : "subagent");
    updateTask(meta, { id, toolUseId, kind, ...(launch.outputPath ? { outputPath: launch.outputPath } : {}), ...(meta.sessionId && kind === "subagent" && launch.taskId ? { childSessionId: `${meta.sessionId}:agent:${id}` } : {}), background: launch.background || !!task?.background, status: block.is_error === true ? "failed" : launch.background ? "running" : "completed", ...(launch.background ? {} : { summary: textContent(block.content).slice(0, 2000) }) }, at);
  }
  const events = transcriptEvents(record, launches);
  const attachment = object(record.attachment);
  const notifications = record.type === "user"
    ? [...taskNotifications(textContent(content)), ...blocks.filter(block => block.type === "tool_result").flatMap(block => taskNotifications(textContent(block.content)))]
    : record.type === "attachment" && attachment.type === "queued_command" && attachment.commandMode === "task-notification"
      ? taskNotifications(string(attachment.prompt)) : [];
  for (const notification of notifications) {
    const task = meta.tasks?.find(task => task.id === notification.taskId);
    if (!task || task.startedAt > at) continue;
    const { taskId, status, summary, outputFile } = notification;
    const callId = task.toolUseId ?? notification.toolUseId;
    updateTask(meta, { id: taskId, toolUseId: callId, background: true, status, summary, outputPath: outputFile, ...(task.status === "unknown" ? { endedAt: at } : {}) }, at);
    if (callId) events.push({ key: `notify:${taskId}:${callId}:${status}`, body: { type: "tool_call_update", callId, taskId, status, outputDelta: `\n${summary}`, background: true } });
  }
  return events;
}
