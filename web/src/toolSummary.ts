import type { Block } from "./timeline.ts";
import { text, toolCount } from "./strings.ts";

export function toolGroupSummary(blocks: Block[]): string {
  const counts = { read: 0, command: 0, search: 0, edit: 0, other: 0 };
  for (const block of blocks) {
    if (block.k !== "tool") continue;
    const name = block.name.toLowerCase();
    if (/shell|powershell|bash|exec|command|terminal/.test(name)) counts.command++;
    else if (/search|grep|glob|browse/.test(name)) counts.search++;
    else if (/read|view|open|get_file/.test(name)) counts.read++;
    else if (/write|edit|patch|replace/.test(name)) counts.edit++;
    else counts.other++;
  }
  return [
    counts.read ? toolCount("toolsRead", counts.read) : "",
    counts.command ? toolCount("toolsCommand", counts.command) : "",
    counts.search ? toolCount("toolsSearch", counts.search) : "",
    counts.edit ? toolCount("toolsEdit", counts.edit) : "",
    counts.other ? toolCount("toolsOther", counts.other) : "",
  ].filter(Boolean).join(text.listJoiner);
}
