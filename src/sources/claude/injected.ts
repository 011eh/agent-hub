import { isLocalSlashCommand, splitWrappedContext, type UserMessagePart } from "../injected.ts";

export function classifyUserMessage(value: string, hints: { isMeta?: unknown; isCompactSummary?: unknown } = {}): UserMessagePart[] {
  if (isLocalSlashCommand(value)) return [{ text: value, injected: { kind: "command", label: "本地命令" } }];
  if (hints.isCompactSummary === true) return [{ text: value, injected: { kind: "summary", label: "压缩摘要" } }];
  const parts = splitWrappedContext(value, {
    "system-reminder": { kind: "system_reminder", label: "系统提醒" },
    "command-name": { kind: "command", label: "命令上下文" },
    "command-message": { kind: "command", label: "命令上下文" },
    "command-args": { kind: "command", label: "命令参数" },
    "local-command-stdout": { kind: "command", label: "命令输出" },
    "local-command-caveat": { kind: "command", label: "命令说明" },
    caveat: { kind: "command", label: "命令说明" },
    "hook-output": { kind: "other", label: "钩子输出" },
    "hook-context": { kind: "other", label: "钩子上下文" },
    "task-notification": { kind: "other", label: "任务通知" },
    environment_context: { kind: "environment", label: "环境上下文" },
    user_instructions: { kind: "other", label: "用户指令" },
    instructions: { kind: "other", label: "注入指令" },
  });
  if (hints.isMeta === true && parts.every(part => !part.injected)) {
    const kind = /^Base directory for this skill:/i.test(value.trim()) ? "skill" : "other";
    return [{ text: value, injected: { kind, label: kind === "skill" ? "技能内容" : "注入上下文" } }];
  }
  return parts;
}
