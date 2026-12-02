import type { ApprovalDecision, HubEvent, InjectedContext, SessionStatus, TaskStatus } from "./model";
import { labels } from "./strings.ts";

type Base = { key: string; ts: string; seq: number; endTs?: string };
export type Block = Base &
  (
    | {
        k: "msg";
        role: "user" | "assistant" | "system";
        text: string;
        streaming: boolean;
        injected?: InjectedContext;
        images?: { src: string }[];
        files?: { name: string; path: string }[];
      }
    | { k: "reasoning"; text: string }
    | {
        k: "tool";
        name: string;
        title?: string;
        input?: unknown;
        status: TaskStatus;
        taskId?: string;
        background?: boolean;
        output: string;
        exitCode?: number;
      }
    | {
        k: "plan";
        entries: {
          text: string;
          status: "pending" | "in_progress" | "completed";
        }[];
      }
    | { k: "approval"; text: string; requestId?: string; options?: ApprovalDecision[]; callId?: string; resolved?: boolean; decision?: ApprovalDecision }
    | { k: "status"; status: SessionStatus; marker?: "completed" | "error" | "interrupted"; error?: string }
    | { k: "other"; label: string; raw?: unknown }
  );
export interface Timeline {
  blocks: Block[];
  index: Map<string, number>;
  events: Map<number, HubEvent>;
  firstSeq: number;
  lastSeq: number;
  trimmed: boolean;
}
export const emptyTimeline = (): Timeline => ({
  blocks: [],
  index: new Map(),
  events: new Map(),
  firstSeq: 0,
  lastSeq: 0,
  trimmed: false,
});
const MAX_EVENTS = 5000;
export const clip = (text: string) =>
  text.length > 200_000
    ? labels.outputTruncated + "\n" + text.slice(-200_000)
    : text;

// Older pages replay the bounded event set in order. Live updates preserve unaffected
// block references so React.memo only renders changed blocks.
export function applyEvents(
  timeline: Timeline,
  incoming: HubEvent[],
  direction: "live" | "older" = "live",
): Timeline {
  const fresh = incoming.filter(
    (event) =>
      JSON.stringify(timeline.events.get(event.seq)) !== JSON.stringify(event),
  );
  if (!fresh.length) return timeline;
  const events = new Map(timeline.events);
  for (const event of fresh) events.set(event.seq, event);
  let ordered = [...events.values()].sort((a, b) => a.seq - b.seq);
  const overflow = ordered.length > MAX_EVENTS;
  const rebuild = fresh.some((event) => event.seq <= timeline.lastSeq);
  const blocks: Block[] = rebuild ? [] : timeline.blocks.slice();
  const index = rebuild ? new Map<string, number>() : new Map(timeline.index);
  const get = (key: string) => blocks[index.get(key) ?? -1];
  const put = (block: Block) => {
    const position = index.get(block.key);
    if (position === undefined) {
      index.set(block.key, blocks.length);
      blocks.push(block);
    } else blocks[position] = block;
  };
  for (const event of rebuild ? ordered : fresh.sort((a, b) => a.seq - b.seq)) {
    const base = { key: `e:${event.seq}`, ts: event.ts, seq: event.seq };
    switch (event.type) {
      case "message": {
        const key = event.itemId ? `m:${event.itemId}` : base.key;
        const previous = get(key);
        put({
          ...base,
          key,
          ts: previous?.ts ?? event.ts,
          seq: previous?.seq ?? event.seq,
          k: "msg",
          role: event.role,
          text: clip(event.text),
          streaming: false,
          injected: event.injected,
          images: event.images,
          files: event.files,
        });
        break;
      }
      case "message_delta": {
        const key = `m:${event.itemId}`;
        const previous = get(key);
        put({
          ...base,
          key,
          ts: previous?.ts ?? event.ts,
          seq: previous?.seq ?? event.seq,
          k: "msg",
          role: "assistant",
          text: clip((previous?.k === "msg" ? previous.text : "") + event.text),
          streaming: true,
        });
        break;
      }
      case "reasoning":
        put({
          ...base,
          key: event.itemId ? `r:${event.itemId}` : base.key,
          k: "reasoning",
          text: clip(event.text),
        });
        break;
      case "tool_call": {
        const key = `t:${event.callId}`;
        const previous = get(key);
        const tool = previous?.k === "tool" ? previous : undefined;
        put({
          ...base,
          key,
          k: "tool",
          name: event.name,
          title: event.title,
          input: event.input,
          status: tool?.status ?? "running",
          output: tool?.output ?? "",
          exitCode: tool?.exitCode,
          endTs: tool?.endTs,
          taskId: tool?.taskId,
          background: tool?.background,
        });
        break;
      }
      case "tool_call_update": {
        const key = `t:${event.callId}`;
        const previous = get(key);
        const tool: Extract<Block, { k: "tool" }> =
          previous?.k === "tool"
            ? previous
            : {
                ...base,
                key,
                k: "tool",
                name: "tool",
                status: "running",
                output: "",
              };
        put({
          ...tool,
          status: event.status ?? tool.status,
          output: clip(event.output ?? tool.output + (event.outputDelta ?? "")),
          exitCode: event.exitCode ?? tool.exitCode,
          taskId: event.taskId ?? tool.taskId,
          background: event.background ?? tool.background,
          endTs:
            event.status && event.status !== "running" ? event.ts : tool.endTs,
        });
        break;
      }
      case "plan":
        put({ ...base, k: "plan", entries: event.entries });
        break;
      case "approval_request": {
        const key = event.requestId ? `a:${event.requestId}` : base.key;
        const previous = get(key);
        const settled = previous?.k === "approval" ? { resolved: previous.resolved, decision: previous.decision } : {};
        put({ ...base, key, k: "approval", text: event.text, requestId: event.requestId, options: event.options, callId: event.callId, ...settled });
        break;
      }
      case "approval_resolved": {
        const previous = get(`a:${event.requestId}`);
        if (previous?.k === "approval") put({ ...previous, resolved: true, decision: event.decision, endTs: event.ts });
        break;
      }
      case "status_changed":
        put({ ...base, k: "status", status: event.status, marker: event.marker, error: event.error });
        if (event.status !== "running") {
          for (let i = 0; i < blocks.length; i++) {
            const block = blocks[i];
            if (block.k === "msg" && block.streaming)
              blocks[i] = { ...block, streaming: false };
          }
        }
        break;
      case "other":
        put({ ...base, k: "other", label: event.label, raw: event.raw });
        break;
    }
  }
  if (rebuild) {
    for (let i = 0; i < blocks.length; i++) {
      const previous = timeline.blocks[timeline.index.get(blocks[i].key) ?? -1];
      if (previous && JSON.stringify(previous) === JSON.stringify(blocks[i]))
        blocks[i] = previous;
    }
  }
  if (overflow) {
    // Fold before pruning so a long delta stream and tools retain their full state.
    // One compact message or tool pair replaces all updates for that block.
    const retained =
      direction === "older"
        ? blocks.slice(0, MAX_EVENTS)
        : blocks.slice(-MAX_EVENTS);
    const sessionId = ordered[0].sessionId;
    const latestByKey = new Map<string, number>();
    for (const event of ordered) {
      const key =
        (event.type === "approval_request" || event.type === "approval_resolved") && event.requestId
          ? `a:${event.requestId}`
          : "callId" in event && event.callId
          ? `t:${event.callId}`
          : "itemId" in event && event.itemId
            ? `${event.type === "reasoning" ? "r" : "m"}:${event.itemId}`
            : `e:${event.seq}`;
      latestByKey.set(key, event.seq);
    }
    const compact: HubEvent[] = [];
    for (const block of retained) {
      const seq = latestByKey.get(block.key) ?? block.seq;
      const base = { sessionId, seq, ts: block.ts };
      switch (block.k) {
        case "msg":
          compact.push({
            ...base,
            type: "message",
            role: block.role,
            itemId: block.key.startsWith("m:") ? block.key.slice(2) : undefined,
            text: block.text,
            injected: block.injected,
            images: block.images,
            files: block.files,
          });
          break;
        case "tool":
          compact.push({
            ...base,
            seq: block.seq,
            type: "tool_call",
            callId: block.key.slice(2),
            name: block.name,
            title: block.title,
            input: block.input,
          });
          // Tools without updates already consist of a single call.
          if (seq !== block.seq)
            compact.push({
              ...base,
              ts: block.endTs ?? block.ts,
              type: "tool_call_update",
              callId: block.key.slice(2),
              status: block.status,
              output: block.output,
              exitCode: block.exitCode,
              taskId: block.taskId,
              background: block.background,
            });
          break;
        case "reasoning":
          compact.push({
            ...base,
            type: "reasoning",
            itemId: block.key.startsWith("r:") ? block.key.slice(2) : undefined,
            text: block.text,
          });
          break;
        case "plan":
          compact.push({ ...base, type: "plan", entries: block.entries });
          break;
        case "approval":
          compact.push({ ...base, seq: block.seq, type: "approval_request", text: block.text, requestId: block.requestId, options: block.options, callId: block.callId });
          if (block.resolved && block.requestId && seq !== block.seq)
            compact.push({ ...base, ts: block.endTs ?? block.ts, type: "approval_resolved", requestId: block.requestId, decision: block.decision });
          break;
        case "status":
          compact.push({
            ...base,
            type: "status_changed",
            status: block.status,
            marker: block.marker,
            error: block.error,
          });
          break;
        case "other":
          compact.push({
            ...base,
            type: "other",
            label: block.label,
            raw: block.raw,
          });
          break;
      }
    }
    events.clear();
    for (const event of compact) events.set(event.seq, event);
    index.clear();
    retained.forEach((block, position) => index.set(block.key, position));
    return {
      blocks: retained,
      index,
      events,
      firstSeq: retained[0]?.seq ?? 0,
      lastSeq:
        direction === "older"
          ? Math.max(0, ...compact.map((event) => event.seq))
          : (ordered.at(-1)?.seq ?? 0),
      trimmed: retained.length < blocks.length,
    };
  }
  return {
    blocks,
    index,
    events,
    firstSeq: ordered[0]?.seq ?? 0,
    lastSeq: ordered.at(-1)?.seq ?? 0,
    trimmed: false,
  };
}

export type TimelineRow = { key: string; blocks: Block[] };
export function timelineAnchorIndex(rows: TimelineRow[], key: string): number {
  const blockKey = key.replace(/^group:/, "");
  return rows.findIndex(row => row.key === key || row.blocks.some(block => block.key === blockKey));
}
export function groupBlocks(blocks: Block[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const normalized = blocks.filter((block, index) => {
    if (block.k !== "status" || index === 0) return true;
    const previous = blocks[index - 1];
    return previous.k !== "status" || previous.status !== block.status || previous.marker !== block.marker || previous.error !== block.error ||
      (block.status === "error" || block.marker === "error") && previous.ts !== block.ts;
  });
  let pending: Block[] = [];
  const flush = () => {
    if (pending.length >= 2)
      rows.push({ key: `group:${pending[0].key}`, blocks: pending });
    else
      for (const block of pending) rows.push({ key: block.key, blocks: [block] });
    pending = [];
  };
  for (const block of normalized) {
    // Subagents and running background tasks stay on their own row; finished background shells fold into the tool group.
    if (block.k === "tool" && (/^(task|agent|spawn_?agent)$/i.test(block.name) || (block.taskId || block.background) && block.status === "running")) {
      flush();
      rows.push({ key: block.key, blocks: [block] });
      continue;
    }
    if (
      block.k === "tool" ||
      (block.k === "msg" && block.injected)
    ) {
      if (pending[0] && pending[0].k !== block.k) flush();
      pending.push(block);
    }
    else {
      flush();
      rows.push({ key: block.key, blocks: [block] });
    }
  }
  flush();
  return rows;
}
