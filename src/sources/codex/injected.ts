import { classifyDelegatedReports, isLocalSlashCommand, splitWrappedContext, type UserMessagePart } from "../injected.ts";

export function classifyUserMessage(value: string): UserMessagePart[] {
  if (value.includes("A delegated hub job finished. Job id: ")) {
    return classifyDelegatedReports(value, text => text.includes("A delegated hub job finished. Job id: ")
      ? [{ text }] : classifyBase(text));
  }
  return classifyBase(value);
}

function classifyBase(value: string): UserMessagePart[] {
  if (isLocalSlashCommand(value)) return [{ text: value, injected: { kind: "command", label: "本地命令" } }];
  const parts = splitWrappedContext(value, {
    environment_context: { kind: "environment", label: "环境上下文" },
    user_instructions: { kind: "other", label: "用户指令" },
    instructions: { kind: "other", label: "注入指令" },
    permissions: { kind: "other", label: "权限设置" },
    permission: { kind: "other", label: "权限设置" },
    sandbox: { kind: "other", label: "沙箱设置" },
    collaboration_mode: { kind: "other", label: "协作模式" },
    system_reminder: { kind: "system_reminder", label: "系统提醒" },
    "system-reminder": { kind: "system_reminder", label: "系统提醒" },
    skill: { kind: "skill", label: "技能内容" },
    codex_internal_context: { kind: "other", label: "Codex 内部上下文" },
  });
  return parts.flatMap(part => {
    // `/goal` repeats this block on every automatic continuation turn.
    if (part.injected && /^<codex_internal_context\s+source="goal"/i.test(part.text))
      return [{ ...part, injected: { kind: "other" as const, label: "目标自动续作" } }];
    if (part.injected?.kind === "skill") {
      const name = /<name>\s*([^<\r\n]+?)\s*<\/name>/i.exec(part.text)?.[1];
      return [name ? { ...part, injected: { kind: "skill" as const, label: `使用技能：${name}` } } : part];
    }
    if (part.injected) return [part];
    // Plain permission preambles have no XML delimiter. Only their recognized
    // configuration lines are separable. Additional prose stays a user message.
    const permission = /^(Filesystem sandboxing defines[^\n]*\baccess\.?|Approval policy:\s*(?:never|on-request|on-failure|untrusted)|Sandbox mode:\s*(?:read-only|workspace-write|danger-full-access)|Permission policy:\s*[^\n]+)(?:\r?\n|$)/i.exec(part.text);
    if (!permission) return [part];
    const remainder = part.text.slice(permission[0].length).trim();
    return [{ text: permission[1]!, injected: { kind: "other", label: "权限设置" } }, ...(remainder ? classifyUserMessage(remainder) : [])];
  });
}
