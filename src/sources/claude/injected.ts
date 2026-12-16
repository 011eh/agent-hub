import { classifyDelegatedReports, isLocalSlashCommand, splitWrappedContext, type UserMessagePart } from "../injected.ts";

const tagBody = (part: UserMessagePart, tag: string) =>
  new RegExp(`^<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>$`, "i").exec(part.text)?.[1]?.trim();

/**
 * A skill or custom slash command is stored as <command-message>/<command-name>/<command-args>.
 * It is what the user typed, so it must stay a real prompt: it starts the turn and matches the
 * optimistic echo. Built-in local commands (/clear, /model, ...) remain injected context.
 */
function promoteCommandInvocation(parts: UserMessagePart[]): UserMessagePart[] | undefined {
  const nameIndex = parts.findIndex(part => part.injected?.kind === "command" && tagBody(part, "command-name")?.startsWith("/"));
  if (nameIndex < 0) return undefined;
  const name = tagBody(parts[nameIndex]!, "command-name")!;
  if (isLocalSlashCommand(name)) return undefined;
  const argsIndex = parts.findIndex(part => part.injected?.kind === "command" && tagBody(part, "command-args") !== undefined);
  const args = argsIndex < 0 ? "" : tagBody(parts[argsIndex]!, "command-args")!;
  return parts.flatMap((part, index) =>
    index === nameIndex ? [{ text: `${name} ${args}`.trim() }] : index === argsIndex ? [] : [part]);
}

export function classifyUserMessage(value: string, hints: { isMeta?: unknown; isCompactSummary?: unknown } = {}): UserMessagePart[] {
  if (!hints.isMeta && !hints.isCompactSummary && value.includes("A delegated hub job finished. Job id: ")) {
    return classifyDelegatedReports(value, text => text.includes("A delegated hub job finished. Job id: ")
      ? [{ text }] : classifyBase(text, hints));
  }
  return classifyBase(value, hints);
}

function classifyBase(value: string, hints: { isMeta?: unknown; isCompactSummary?: unknown }): UserMessagePart[] {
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
  const invocation = promoteCommandInvocation(parts);
  if (invocation) return invocation;
  if (hints.isMeta === true && parts.every(part => !part.injected)) {
    const base = /^Base directory for this skill:[ \t]*([^\r\n]+)/i.exec(value.trim())?.[1]?.trim();
    const name = base?.split(/[\\/]+/).filter(Boolean).at(-1);
    return [{ text: value, injected: base ? { kind: "skill", label: name ? `使用技能：${name}` : "技能内容" } : { kind: "other", label: "注入上下文" } }];
  }
  return parts;
}
