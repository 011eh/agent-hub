import type { InjectedContext } from "../model/index.ts";

export interface UserMessagePart { text: string; injected?: InjectedContext }

export function classifyDelegatedReports(value: string, classify: (text: string) => UserMessagePart[]): UserMessagePart[] {
  const parts: UserMessagePart[] = [];
  let cursor = 0;
  while (cursor < value.length) {
    const starts = [...value.slice(cursor).matchAll(/(?:^|\n)(A delegated hub job finished\. Job id: ([^\s]+?)\.)/g)];
    let start = -1, reportEndAt = -1;
    for (const candidate of starts) {
      const at = cursor + candidate.index! + candidate[0].lastIndexOf(candidate[1]!);
      const id = candidate[2]!;
      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const ending = new RegExp(`Call get_job with id ${escaped} for the full result\\.(?:[ \\t]*Call get_resume_context with id [^\\s]+? for its conversation context\\.|[ \\t]*This agy job has no child session context\\.)`);
      const match = ending.exec(value.slice(at));
      if (!match) continue;
      const after = at + match.index + match[0].length;
      if (after < value.length && value[after] !== "\n") continue;
      start = at; reportEndAt = after; break;
    }
    if (start < 0) break;
    if (value.slice(cursor, start).trim()) parts.push(...classify(value.slice(cursor, start)));
    parts.push({ text: value.slice(start, reportEndAt), injected: { kind: "delegated_report", label: "任务回报" } });
    cursor = reportEndAt;
  }
  if (value.slice(cursor).trim()) parts.push(...classify(value.slice(cursor)));
  return parts;
}

export function isLocalSlashCommand(value: string): boolean {
  // Commands the CLI answers itself, so they never start a model turn. Skills and custom
  // commands are not listed: they are real prompts. A missing entry here would leave the
  // session "running" with no reply, so list every built-in that only prints or toggles.
  // A goal with a condition starts a turn; showing or clearing it does not.
  if (/^\s*\/goal(?:\s+clear)?\s*$/i.test(value)) return true;
  return /^\s*\/(?:clear|exit|quit|model|help|status|context|compact|usage|config|permissions|resume|theme|cost|stats|doctor|vim|login|logout|memory|mcp|agents|ide|add-dir|release-notes|terminal-setup|statusline|output-style|hooks|export|rewind|keybindings|rename|copy|fast|effort|color|plugin|skills|privacy-settings|bug|feedback|upgrade)(?:\s+[^\r\n]*)?\s*$/i.test(value);
}

// Source adapters supply the recognized tags. Quoted/code examples remain user text.
export function splitWrappedContext(value: string, tags: Record<string, InjectedContext>): UserMessagePart[] {
  const protectedRanges = [...value.matchAll(/`[^`\n]*`|<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content>|$)/g)]
    .map(match => [match.index, match.index + match[0].length] as const);
  let fence: { start: number; marker: string } | undefined;
  for (const line of value.matchAll(/^.*$/gm)) {
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line[0])?.[1];
    if (!marker) continue;
    if (!fence) fence = { start: line.index, marker };
    else if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length) {
      protectedRanges.push([fence.start, line.index + line[0].length]);
      fence = undefined;
    }
  }
  if (fence) protectedRanges.push([fence.start, value.length]);
  const pattern = new RegExp(`<(${Object.keys(tags).join("|")})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, "gi");
  const parts: UserMessagePart[] = [];
  let offset = 0;
  for (const match of value.matchAll(pattern)) {
    if (protectedRanges.some(([start, end]) => match.index >= start && match.index < end)) continue;
    const lineStart = value.lastIndexOf("\n", match.index - 1) + 1;
    if (/^\s*>/.test(value.slice(lineStart, match.index))) continue;
    let start = match.index;
    let injected = tags[match[1]!.toLowerCase()]!;
    // The heading is part of Codex's delimited AGENTS.md injection.
    const heading = /(?:^|\n)#\s*AGENTS\.md\s+instructions[^\n]*\r?\n\s*$/i.exec(value.slice(offset, start));
    if (heading && match[1]!.toLowerCase() === "instructions") {
      start = offset + heading.index;
      injected = { kind: "agents_md", label: "AGENTS.md 指令" };
    }
    if (value.slice(offset, start).trim()) parts.push({ text: value.slice(offset, start).trim() });
    parts.push({ text: value.slice(start, match.index + match[0].length).trim(), injected });
    offset = match.index + match[0].length;
  }
  if (value.slice(offset).trim()) parts.push({ text: value.slice(offset).trim() });
  return parts;
}

// Older durable events keep their sequences and text. Only whole injections can
// receive metadata in place. New transcript records can emit separate events.
export function wholeInjection(parts: UserMessagePart[]): InjectedContext | undefined {
  if (!parts.length || parts.some(part => !part.injected)) return undefined;
  return parts.every(part => part.injected?.kind === parts[0]!.injected?.kind)
    ? parts[0]!.injected : { kind: "other", label: "注入上下文" };
}
