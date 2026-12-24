import type { ComposerCommand } from "./model";

export interface SlashTrigger { start: number; end: number; caret: number; prefix: string; query: string }
export type HubActionName = "compact" | "review" | "fork" | "rename" | "undo" | "goal";
export interface HubActionText { action: HubActionName; args?: string }
export type Suggestion = Omit<ComposerCommand, "group" | "source"> & {
  group: ComposerCommand["group"] | "file";
  source: ComposerCommand["source"] | "file" | "external";
};

export function slashTrigger(text: string, caret: number): SlashTrigger | undefined {
  const beforeCaret = text.slice(0, caret);
  const match = /(?:^|\s)([/@$])([^\s]*)$/.exec(beforeCaret);
  if (!match) return undefined;
  const [ , prefix, query] = match;
  const start = caret - prefix.length - query.length;
  const tail = /^\S*/.exec(text.slice(caret))![0];
  if (prefix === "/" ? !/^[\w:-]*$/.test(query + tail) : tail.length > 0) return undefined;
  return { start, end: caret + tail.length, caret, prefix, query };
}

/** Recognize a complete hub session command after the menu has been dismissed. */
export function hubActionText(text: string, kind: string): HubActionText | undefined {
  if (kind !== "codex" && kind !== "claude") return undefined;
  const match = /^\/([a-z][a-z0-9_-]*)(?:[ \t]+([\s\S]*?))?$/i.exec(text.trim());
  if (!match) return undefined;
  const action = match[1]!.toLowerCase() as HubActionName;
  if (!["compact", "review", "fork", "rename", "undo", "goal"].includes(action)) return undefined;
  const args = match[2]?.trim();
  if (kind === "claude" && (action !== "compact" || args)) return undefined;
  return args ? { action, args } : { action };
}

export function absolutePath(text: string): boolean {
  return /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(text);
}

export function fuzzyPositions(name: string, query: string): number[] | undefined {
  const lower = name.toLowerCase(), needle = query.toLowerCase();
  // A contiguous hit reads better than scattered letters: prefer a prefix, then a word start, then any substring.
  const wordStart = needle ? [...lower.matchAll(/[^a-z0-9]/g)].map(match => match.index + 1).find(index => lower.startsWith(needle, index)) : undefined;
  const contiguous = lower.startsWith(needle) ? 0 : wordStart ?? lower.indexOf(needle);
  if (needle && contiguous >= 0) return [...needle].map((_, offset) => contiguous + offset);
  const positions: number[] = [];
  let offset = 0;
  for (const character of needle) {
    const position = lower.indexOf(character, offset);
    if (position < 0) return undefined;
    positions.push(position);
    offset = position + 1;
  }
  return positions;
}

/** Lower is closer to the query: exact, prefix, word-start, substring, then scattered letters. */
export function matchScore(name: string, query: string): number {
  const lower = name.toLowerCase(), needle = query.replace(/^\.\//, "").toLowerCase();
  if (!needle) return 0;
  if (lower === needle) return 0;
  if (lower.startsWith(needle)) return 1 + (lower.length - needle.length) / 1000;
  const positions = fuzzyPositions(name, needle);
  if (!positions) return 10;
  const contiguous = positions.every((position, index) => index === 0 || position === positions[index - 1]! + 1);
  const gaps = positions.at(-1)! - positions[0]! + 1 - needle.length;
  const boundary = positions[0] === 0 || /[^a-z0-9]/.test(lower[positions[0]! - 1] ?? "");
  return (contiguous ? (boundary ? 2 : 3) : 4) + (gaps + positions[0]!) / 1000 + (lower.length - needle.length) / 100000;
}

export function filterCommands(commands: ComposerCommand[], trigger: SlashTrigger): Suggestion[] {
  return commands.filter(command => trigger.prefix !== "@" && (trigger.prefix !== "$" || command.group === "skill") &&
    fuzzyPositions(command.name, trigger.query) !== undefined);
}

const sources: Suggestion["source"][] = ["hub", "builtin", "skill", "project", "user", "plugin", "file", "external"];
/** Rows stay grouped by source. With a query, each row sorts by closeness and the group holding the closest row comes first. */
export function sortSuggestions(rows: Suggestion[], query = ""): Suggestion[] {
  const needle = query.trim();
  if (!needle) return [...rows].sort((a, b) => sources.indexOf(a.source) - sources.indexOf(b.source));
  const scores = new Map(rows.map(row => [row, row.group === "file" ? 5 : matchScore(row.name, needle)]));
  const best = new Map<Suggestion["source"], number>();
  for (const row of rows) best.set(row.source, Math.min(best.get(row.source) ?? Infinity, scores.get(row)!));
  return [...rows].sort((a, b) => best.get(a.source)! - best.get(b.source)! || sources.indexOf(a.source) - sources.indexOf(b.source)
    || scores.get(a)! - scores.get(b)!);
}
