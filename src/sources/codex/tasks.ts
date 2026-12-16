import type { TaskStatus } from "../../model/index.ts";
import type { TaskUpdate } from "../../model/tasks.ts";
import type { CollabAgentStatus } from "./protocol/v2/CollabAgentStatus.ts";
import type { CollabAgentTool } from "./protocol/v2/CollabAgentTool.ts";
import type { CommandExecutionSource } from "./protocol/v2/CommandExecutionSource.ts";
import type { SubAgentActivityKind } from "./protocol/v2/SubAgentActivityKind.ts";

// Only task fields from ThreadItem. The generated aggregate imports use bundler
// resolution, while this backend uses NodeNext and imports leaf protocol types.
export interface TaskItem {
  type: string;
  id: string;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  tool?: CollabAgentTool;
  status?: string;
  receiverThreadIds?: string[];
  agentsStates?: Record<string, { status: CollabAgentStatus; message: string | null }>;
  prompt?: string | null;
  agentThreadId?: string;
  agentPath?: string;
  kind?: SubAgentActivityKind;
  processId?: string | null;
  source?: CommandExecutionSource;
  command?: string;
  exitCode?: number | null;
}

export function agentStatus(status: string): TaskStatus {
  if (["completed", "shutdown"].includes(status)) return "completed";
  if (["failed", "errored", "notFound", "declined"].includes(status)) return "failed";
  if (["interrupted"].includes(status)) return "killed";
  return "running";
}

/** An update without a status reports an interaction, such as a subagent messaging its parent. It never creates a task. */
export function appliesTo(tasks: readonly { id: string }[] | undefined, update: TaskUpdate): boolean {
  return Boolean(update.status || tasks?.some(task => task.id === update.id || task.id === update.childSessionId));
}

export function itemTasks(item: TaskItem): TaskUpdate[] {
  const startedAt = item.startedAtMs ? new Date(item.startedAtMs).toISOString() : undefined;
  const endedAt = item.completedAtMs ? new Date(item.completedAtMs).toISOString() : undefined;
  const times = { ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}) };
  if (item.type === "collabAgentToolCall") {
    const receivers = new Set([...(item.receiverThreadIds ?? []), ...Object.keys(item.agentsStates ?? {})]);
    return [...receivers].map(id => {
      const state = item.agentsStates?.[id];
      return { id, kind: "subagent", ...(item.tool === "spawnAgent" ? { toolUseId: item.id, label: (item.prompt || item.tool).slice(0, 160) } : {}), childSessionId: id, background: true, ...times, ...(state ? { status: agentStatus(state.status), ...(state.message ? { summary: state.message.slice(0, 2000) } : {}) } : item.tool === "spawnAgent" ? { status: item.status === "failed" || item.status === "interrupted" ? agentStatus(item.status) : "running" } : {}) };
    });
  }
  if (item.type === "subAgentActivity" && item.agentThreadId) return [{ id: item.agentThreadId, kind: "subagent", childSessionId: item.agentThreadId, label: item.agentPath || item.agentThreadId, background: true, ...times, ...(item.kind === "interacted" ? {} : { status: item.kind === "started" ? "running" : agentStatus(item.kind ?? "") }) }];
  if (item.type === "commandExecution" && item.processId && (item.source === "unifiedExecStartup" || item.source === "unifiedExecInteraction")) return [{ id: item.processId, kind: "shell", toolUseId: item.source === "unifiedExecStartup" ? item.id : undefined, label: (item.command ?? "command").slice(0, 160), background: true, status: agentStatus(item.status ?? ""), ...(typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}), ...times }];
  return [];
}
