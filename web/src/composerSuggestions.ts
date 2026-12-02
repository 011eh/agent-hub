import type { ComposerCommand } from "./model";

export interface SlashTrigger { start: number; end: number; prefix: string; query: string }
export type Suggestion = Omit<ComposerCommand, "group" | "source"> & {
  group: ComposerCommand["group"] | "file";
  source: ComposerCommand["source"] | "file" | "external";
};

export function slashTrigger(text: string, caret: number): SlashTrigger | undefined {
  const match = /(?:^|\s)([/@$])([^\s]*)$/.exec(text.slice(0, caret));
  if (!match) return undefined;
  return { start: caret - match[1].length - match[2].length, end: caret, prefix: match[1], query: match[2] };
}

export function absolutePath(text: string): boolean {
  return /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(text);
}

export function fuzzyPositions(name: string, query: string): number[] | undefined {
  const positions: number[] = [];
  let offset = 0;
  for (const character of query.toLowerCase()) {
    const position = name.toLowerCase().indexOf(character, offset);
    if (position < 0) return undefined;
    positions.push(position);
    offset = position + 1;
  }
  return positions;
}

export function filterCommands(commands: ComposerCommand[], trigger: SlashTrigger): Suggestion[] {
  return commands.filter(command => trigger.prefix !== "@" && (trigger.prefix !== "$" || command.group === "skill") &&
    fuzzyPositions(command.name, trigger.query) !== undefined);
}

const sources: Suggestion["source"][] = ["hub", "builtin", "skill", "project", "user", "plugin", "file", "external"];
export function sortSuggestions(rows: Suggestion[]): Suggestion[] {
  return [...rows].sort((a, b) => sources.indexOf(a.source) - sources.indexOf(b.source));
}
