import type { Block } from "./timeline.ts";
import { text } from "./strings.ts";
import { shortenPath, type PathRoots } from "./toolPaths.ts";

export type ToolCall = Extract<Block, { k: "tool" }>;

// Terminal control sequences (cursor moves, colors, window titles, mode switches) from TTY
// programs, both as raw ESC characters and as JSON-escaped "\u001b" text when a tool stringified them.
const TERMINAL_CONTROLS = new RegExp([
  String.raw`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`, // OSC, e.g. window title
  String.raw`\x1b\[[0-?]*[ -/]*[@-~]`, // CSI, e.g. colors and cursor moves
  String.raw`\x1b[@-Z\\-_]`, // other two-character escapes
  String.raw`\\u001b\].*?(?:\\u0007|\\u001b\\\\)`,
  String.raw`\\u001b\[[0-?]*[ -/]*[@-~]`,
  String.raw`\\u001b[@-Z_]`,
].join("|"), "gi");

/** Removes terminal control sequences so TTY output reads as text; returns the value unchanged when there are none. */
export function stripTerminalControls(value: string): string {
  return /\x1b|\\u001b/i.test(value) ? value.replace(TERMINAL_CONTROLS, "") : value;
}
export type ToolKind = "read" | "search" | "list" | "command" | "edit" | "agent" | "other";

export function toolKind(name: string): ToolKind {
  if (/^(task|agent|spawn_?agent)$/i.test(name)) return "agent";
  if (/shell|powershell|bash|exec|command|terminal/i.test(name)) return "command";
  if (/write|edit|patch|replace/i.test(name)) return "edit";
  if (/search|grep|glob|browse/i.test(name)) return "search";
  if (/read|view|open|get_file/i.test(name)) return "read";
  if (/^(?:ls|list)$|list[_-]?(?:dir|file)|directory_list/i.test(name)) return "list";
  return "other";
}

export function toolPath(block: ToolCall): string {
  if (typeof block.input === "string" && toolKind(block.name) !== "command") return block.input;
  if (!block.input || typeof block.input !== "object") return "";
  const input = block.input as Record<string, unknown>;
  for (const key of ["file_path", "filePath", "path", "relative_path", "directory", "dir", "cwd", "target_file"]) {
    if (typeof input[key] === "string") return input[key];
  }
  return "";
}

export function toolQualifier(block: ToolCall): string {
  if (!block.input || typeof block.input !== "object") return "";
  const input = block.input as Record<string, unknown>;
  if (toolKind(block.name) === "search") return String(input.pattern ?? input.query ?? input.search ?? "");
  if (input.offset !== undefined) return `L${input.offset}`;
  if (input.start_line !== undefined) return `L${input.start_line}`;
  return "";
}

export function compactTool(block: ToolCall): boolean {
  if (block.taskId || block.background) return false;
  const kind = toolKind(block.name);
  return ["read", "search", "list", "edit", "command"].includes(kind) && !failedTool(block) &&
    (kind !== "command" || block.status === "completed") &&
    (kind === "command" || !/(?:^|\n)\s*(?:error|warning|exception|traceback|fatal|permission denied|access denied)\b/i.test(block.output));
}

export function failedTool(block: ToolCall): boolean {
  return block.status === "failed" || block.exitCode !== undefined && block.exitCode !== 0;
}

export function toolCommand(block: ToolCall): string {
  const input = block.input as Record<string, unknown> | undefined;
  return String(typeof block.input === "string" ? block.input : input?.command ?? input?.cmd ?? block.title ?? "").replace(/\s+/g, " ");
}

export function mergedToolLabel(calls: ToolCall[]): string {
  const names = new Map<string, number>();
  for (const call of calls) names.set(call.name, (names.get(call.name) ?? 0) + 1);
  const name = [...names].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  return `${name} ×${calls.length}`;
}

export interface ToolRow { key: string; calls: ToolCall[] }

export function mergeToolRows(blocks: ToolCall[]): ToolRow[] {
  const rows: ToolRow[] = [];
  for (const block of blocks) {
    const last = rows.at(-1);
    if (last && compactTool(block) && compactTool(last.calls[0]) && toolKind(block.name) === toolKind(last.calls[0].name)) last.calls.push(block);
    else rows.push({ key: block.key, calls: [block] });
  }
  return rows;
}

/** Failures always stay visible, including in the omitted middle of a long list. */
export function limitToolRows(rows: ToolRow[], all = false): { rows: ToolRow[]; hidden: number; gap: number } {
  if (all || rows.length <= 8) return { rows, hidden: 0, gap: -1 };
  const visible = rows.filter((row, index) => index < 3 || index >= rows.length - 3 || row.calls.some(failedTool));
  return { rows: visible, hidden: rows.length - visible.length, gap: 3 };
}

export function currentToolText(block: ToolCall, roots: PathRoots = {}): string {
  const verbs = { read: text.toolReading, search: text.toolSearching, list: text.toolListing, command: text.toolExecuting, edit: text.toolEditing, agent: text.toolCalling, other: text.toolCalling };
  if (toolKind(block.name) === "command") {
    const input = block.input as Record<string, unknown> | undefined;
    const command = typeof block.input === "string" ? block.input : input?.command ?? input?.cmd;
    return `${verbs.command} ${String(command || block.title || block.name).replace(/\s+/g, " ")}`;
  }
  const path = toolPath(block);
  const target = path ? shortenPath(path, roots).split(/[\\/]/).filter(Boolean).at(-1) : toolQualifier(block) || block.title || block.name;
  return `${verbs[toolKind(block.name)]} ${target}`;
}
