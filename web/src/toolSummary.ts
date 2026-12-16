import type { Block, ProcessBlock } from "./timeline.ts";
import type { IconName } from "./icons.tsx";
import { text, toolCount } from "./strings.ts";
import { failedTool, toolCommand, toolKind, toolPath, toolQualifier } from "./toolRows.ts";

export function processStepIcon(block: ProcessBlock): IconName {
  if (block.k === "reasoning") return "lightbulb";
  if (failedTool(block)) return "alertCircle";
  const icons: Record<ReturnType<typeof toolKind>, IconName> = {
    command: "terminal", read: "file", edit: "squarePen", search: "search",
    list: "wrench", agent: "wrench", other: "wrench",
  };
  return icons[toolKind(block.name)];
}

export function processStepLabel(block: ProcessBlock): string {
  if (block.k === "reasoning") return text.reasoning;
  const target = toolKind(block.name) === "command" ? toolCommand(block) : toolPath(block) || block.title;
  return [block.name, target, toolQualifier(block), failedTool(block) ? text.failed : ""].filter(Boolean).join(" · ");
}

export interface ProcessStepRun {
  key: string;
  icon: IconName;
  steps: ProcessBlock[];
}

export function processRunLabel(run: ProcessStepRun): string {
  return run.steps.slice(-20).map(block => processStepLabel(block).replace(/\s+/g, " ")).join("\n");
}

export function processSummarySteps(blocks: ProcessBlock[]) {
  const completed = blocks.filter(block => block.k !== "tool" || block.status !== "running")
    .sort((a, b) => (Date.parse(a.endTs ?? a.ts) || 0) - (Date.parse(b.endTs ?? b.ts) || 0) || (a.endSeq ?? a.seq) - (b.endSeq ?? b.seq));
  const running = blocks.filter((block): block is Extract<ProcessBlock, { k: "tool" }> => block.k === "tool" && block.status === "running")
    .sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0) || a.seq - b.seq);
  const completedRuns: ProcessStepRun[] = [];
  for (const block of completed) {
    const icon = processStepIcon(block);
    const last = completedRuns.at(-1);
    if (last?.icon === icon) last.steps.push(block);
    // The first step keeps the run's React and focus key stable as more steps finish.
    else completedRuns.push({ key: block.key, icon, steps: [block] });
  }
  return { completed, completedRuns, running };
}

/** Text summaries keep kinds in first-use order and reserve a separate failure count. */
export function processKindCounts(blocks: ProcessBlock[], limit = Infinity): string {
  const counts = new Map<keyof typeof text.activityKinds, number>();
  for (const block of blocks) {
    const kind = block.k === "reasoning" ? "reasoning" : toolKind(block.name);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const kinds = [...counts];
  return [...kinds.slice(0, limit).map(([kind, count]) => `${text.activityKinds[kind]} ${count}`), ...(kinds.length > limit ? ["…"] : [])].join(" · ");
}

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
