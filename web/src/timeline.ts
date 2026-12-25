import type { ApprovalAnswers, ApprovalDecision, ApprovalQuestion, ContextCompaction, HubEvent, InjectedContext, SessionStatus, TaskStatus } from "./model";
import { answersByQuestion, approvalQuestions, questionResponse, questionTool } from "../../src/model/questions.ts";
import { labels, text } from "./strings.ts";
import { isCodexToolCallText } from "../../src/model/tool-call-text.ts";
import { failureMessage, genericFailure, sameFailure, type Failure } from "../../src/model/failures.ts";
import { hasVisibleText } from "../../src/model/session.ts";
import type { MessageFile } from "../../src/model/excerpts.ts";

type Base = { key: string; ts: string; seq: number; endTs?: string; endSeq?: number };
// Compacted events retain the first completion's sequence for equal timestamps.
type TimelineEvent = HubEvent & { endSeq?: number };
export interface CompactionCommand {
  invocation: string;
  context: string;
  output: string;
  blockKeys: string[];
}
export type Block = Base &
  (
    | {
        k: "msg";
        role: "user" | "assistant" | "system";
        text: string;
        streaming: boolean;
        injected?: InjectedContext;
        claudeCommandRecord?: { uuid: string; parentUuid?: string };
        images?: { src: string }[];
        files?: MessageFile[];
        questions?: ApprovalQuestion[];
        delivery?: "async";
        /** Claude 合并到该消息中的其他排队输入的 UUID。 */
        mergedInputs?: string[];
        answers?: ApprovalAnswers;
        questionRequestId?: string;
        questionDecision?: "cancel";
      }
    | { k: "reasoning"; text: string }
    | { k: "subagent_message"; sender: string; recipient: string; messageType?: string; text: string; encrypted?: boolean }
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
        compaction?: ContextCompaction;
        compactionCommand?: CompactionCommand;
      }
    | {
        k: "plan";
        entries: {
          text: string;
          status: "pending" | "in_progress" | "completed";
        }[];
      }
    | { k: "approval"; text: string; details?: string; requestId?: string; options?: ApprovalDecision[]; callId?: string; questions?: ApprovalQuestion[]; readOnly?: boolean; resolved?: boolean; decision?: ApprovalDecision; answers?: ApprovalAnswers; notes?: ApprovalAnswers }
    | { k: "status"; status: SessionStatus; marker?: "completed" | "error" | "interrupted"; error?: string; turnId?: string; acknowledgmentAt?: string }
    | { k: "other"; label: string; raw?: unknown }
  );
export interface Timeline {
  blocks: Block[];
  index: Map<string, number>;
  events: Map<number, TimelineEvent>;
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
/** Claude receives attached files as trailing "@path" lines; the file chips already show them. */
export function withoutFileMentions(text: string, files?: Partial<MessageFile>[]): string {
  // Excerpts are not mentioned by path.
  files = files?.filter(file => !file.lines);
  if (!files?.length) return text;
  const normalize = (value: string) => {
    const path = value.replace(/\\/g, "/").replace(/\/+$/, "");
    return /^(?:[a-z]:\/|\/\/)/i.test(path) ? path.toLowerCase() : path;
  };
  const lines = text.split("\n");
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  let removed = 0;
  while (removed < files.length && lines.length) {
    const line = lines.at(-1)!.trim();
    if (!line.startsWith("@")) break;
    const mention = normalize(line.slice(1));
    const file = files[files.length - removed - 1];
    if (!file || mention !== normalize(file.path ?? "") && mention !== normalize(file.name ?? "")) break;
    lines.pop();
    removed++;
  }
  return lines.join("\n");
}

export const clip = (text: string) =>
  text.length > 200_000
    ? labels.outputTruncated + "\n" + text.slice(-200_000)
    : text;

// Keep the original text available in the activity details, including during streaming.
function codexToolCallText(sessionId: string, content: string): InjectedContext | undefined {
  if (isCodexToolCallText(sessionId, content)) return { kind: "tool_call_text", label: text.codexToolCallText };
}

// Older pages replay the bounded event set in order. Live updates preserve unaffected
// block references so React.memo only renders changed blocks.
export function applyEvents(
  timeline: Timeline,
  incoming: TimelineEvent[],
  direction: "live" | "older" = "live",
): Timeline {
  const aliases = new Map<string, string>();
  for (const event of [...timeline.events.values(), ...incoming]) {
    if (event.type !== "tool_call_update") continue;
    for (const alias of event.compaction?.mergedCallIds ?? []) if (alias !== event.callId) aliases.set(alias, event.callId);
  }
  const canonical = (id: string) => {
    const seen = new Set<string>();
    while (aliases.has(id) && !seen.has(id)) { seen.add(id); id = aliases.get(id)!; }
    return id;
  };
  const normalize = (event: TimelineEvent): TimelineEvent => {
    if ((event.type !== "tool_call" && event.type !== "tool_call_update") || !aliases.has(event.callId)) return event;
    return { ...event, callId: canonical(event.callId) };
  };
  let merged = false;
  const events = new Map([...timeline.events].map(([seq, event]) => {
    const normalized = normalize(event);
    if (normalized !== event) merged = true;
    return [seq, normalized];
  }));
  const fresh = incoming.map(normalize).filter(
    (event) =>
      JSON.stringify(events.get(event.seq)) !== JSON.stringify(event),
  );
  if (!fresh.length && !merged) return timeline;
  for (const event of fresh) events.set(event.seq, event);
  let ordered = [...events.values()].sort((a, b) => a.seq - b.seq);
  const asyncQuestionResolutions = new Map<string, { decision: "cancel"; ts: string }>();
  for (const event of ordered) if (event.type === "async_question_resolved") {
    const previous = asyncQuestionResolutions.get(event.requestId);
    if (!previous || event.ts >= previous.ts) asyncQuestionResolutions.set(event.requestId, { decision: event.decision, ts: event.ts });
  }
  const questionsByCall = new Map<string, ApprovalQuestion[]>();
  const asyncCalls = new Set<string>();
  for (const event of ordered) {
    const questions = event.type === "tool_call" && questionTool(event.name) ? event.questions ?? approvalQuestions(event.input)
      : event.type === "approval_request" ? event.questions : undefined;
    if (questions && "callId" in event && event.callId) questionsByCall.set(event.callId, questions);
    if (event.type === "tool_call" && /(?:^|[./])request_user_input_async$/.test(event.name)) asyncCalls.add(event.callId);
  }
  const approvalKey = (event: Extract<HubEvent, { type: "approval_request" }>) =>
    event.callId && questionsByCall.has(event.callId) ? `t:${event.callId}` : event.callId ? `a:call:${event.callId}` : event.requestId ? `a:${event.requestId}` : `e:${event.seq}`;
  const requests = new Map(ordered.flatMap(event => event.type === "approval_request" && event.requestId ? [[event.requestId, approvalKey(event)] as const] : []));
  const overflow = ordered.length > MAX_EVENTS;
  const rebuild = merged || fresh.some((event) => event.seq <= timeline.lastSeq || event.type === "approval_request" || event.type === "approval_resolved" || event.type === "async_question_resolved" || event.type === "message" && !!event.questions?.length || "callId" in event && !!event.callId && questionsByCall.has(event.callId));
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
  const questionKey = (questions: ApprovalQuestion[], fallback: string) => {
    const signature = JSON.stringify(questions.map(question => [question.question, question.options]));
    const questionIds = (items: ApprovalQuestion[]) => {
      const ids = items.map(question => question.id);
      return ids.length && ids.every((id): id is string => !!id) && new Set(ids).size === ids.length
        ? JSON.stringify([...ids].sort())
        : undefined;
    };
    const ids = questionIds(questions);
    for (let position = blocks.length - 1; position >= 0; position--) {
      const block = blocks[position];
      if (block.k !== "msg") continue;
      if (block.role === "user" && !block.injected) break;
      if (block.questionDecision || block.answers) break;
      if (block.delivery === "async" && block.questions && (JSON.stringify(block.questions.map(question => [question.question, question.options])) === signature ||
        ids && questionIds(block.questions) === ids)) return block.key;
    }
    return fallback;
  };
  for (const event of rebuild ? ordered : fresh.sort((a, b) => a.seq - b.seq)) {
    const base = { key: `e:${event.seq}`, ts: event.ts, seq: event.seq };
    switch (event.type) {
      case "subagent_message":
        put({ ...base, key: event.itemId ? `m:${event.itemId}` : base.key, k: "subagent_message", sender: event.sender, recipient: event.recipient, messageType: event.messageType, text: clip(event.text), encrypted: event.encrypted });
        break;
      case "message": {
        const messageKey = event.itemId ? `m:${event.itemId}` : base.key;
        const key = event.questions?.length ? questionKey(event.questions, messageKey) : messageKey;
        const previous = get(key);
        const questionRequestId = event.questions?.length ? event.itemId ? `m:${event.itemId}` : `e:${event.seq}` : previous?.k === "msg" ? previous.questionRequestId : undefined;
        const questionResolution = questionRequestId ? asyncQuestionResolutions.get(questionRequestId) : undefined;
        const raw = event.raw as { uuid?: unknown; parentUuid?: unknown } | undefined;
        const claudeCommandRecord = event.role === "user" && event.injected?.kind === "command" && typeof raw?.uuid === "string"
          ? { uuid: raw.uuid, parentUuid: typeof raw.parentUuid === "string" ? raw.parentUuid : undefined } : undefined;
        put({
          ...base,
          key,
          ts: previous?.ts ?? event.ts,
          seq: previous?.seq ?? event.seq,
          k: "msg",
          role: event.role,
          text: clip(event.text),
          streaming: false,
          injected: event.injected ?? (event.role === "assistant" && !event.questions?.length && !event.images?.length && !event.files?.length ? codexToolCallText(event.sessionId, event.text) : undefined),
          ...(claudeCommandRecord ? { claudeCommandRecord } : {}),
          images: event.images?.length ? event.images : previous?.k === "msg" ? previous.images : undefined,
          files: event.files?.length ? event.files : previous?.k === "msg" ? previous.files : undefined,
          questions: event.questions ?? (previous?.k === "msg" ? previous.questions : undefined),
          delivery: event.delivery ?? (event.questions?.length ? "async" : previous?.k === "msg" ? previous.delivery : undefined),
          mergedInputs: event.mergedInputs ?? (previous?.k === "msg" ? previous.mergedInputs : undefined),
          questionRequestId,
          questionDecision: event.questions?.length ? questionResolution && event.ts <= questionResolution.ts ? questionResolution.decision : undefined
            : previous?.k === "msg" ? previous.questionDecision : undefined,
        });
        break;
      }
      case "message_delta": {
        const key = `m:${event.itemId}`;
        const previous = get(key);
        const content = clip((previous?.k === "msg" ? previous.text : "") + event.text);
        put({
          ...base,
          key,
          ts: previous?.ts ?? event.ts,
          seq: previous?.seq ?? event.seq,
          k: "msg",
          role: "assistant",
          text: content,
          streaming: true,
          injected: codexToolCallText(event.sessionId, content),
          ...(previous?.k === "msg" ? { questions: previous.questions, delivery: previous.delivery, questionRequestId: previous.questionRequestId, questionDecision: previous.questionDecision } : {}),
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
        const questions = questionsByCall.get(event.callId);
        if (questions && asyncCalls.has(event.callId)) {
          const key = questionKey(questions, `m:${event.callId}`);
          const previous = get(key);
          const questionRequestId = `m:${event.callId}`;
          const resolution = asyncQuestionResolutions.get(questionRequestId);
          const questionDecision = resolution && event.ts <= resolution.ts ? resolution.decision : undefined;
          if (previous?.k !== "msg" || previous.questionDecision) put({ ...base, key, k: "msg", role: "assistant", text: "", streaming: false, questions, delivery: "async", questionRequestId, questionDecision });
          else put({ ...previous, questions, delivery: "async", questionRequestId, questionDecision });
          break;
        }
        if (questions) {
          const record = previous?.k === "approval" ? previous : undefined;
          put({ ...base, ...record, key, k: "approval", callId: event.callId, questions,
            text: questions.map(question => question.question).join("\n"), requestId: record?.requestId ?? `question:${event.callId}` });
          break;
        }
        const tool = previous?.k === "tool" ? previous : undefined;
        put({
          ...base,
          key,
          k: "tool",
          ...(event.name === "context_compaction" && tool ? { ts: Date.parse(tool.ts) <= Date.parse(event.ts) ? tool.ts : event.ts, seq: Math.min(tool.seq, event.seq) } : {}),
          name: event.name,
          title: event.title,
          input: event.input,
          status: tool?.status ?? "running",
          output: tool?.output ?? "",
          exitCode: tool?.exitCode,
          endTs: tool?.endTs,
          endSeq: tool?.endSeq,
          taskId: tool?.taskId,
          background: tool?.background,
          compaction: mergeCompaction(tool?.compaction, event.compaction),
        });
        break;
      }
      case "tool_call_update": {
        // An asynchronous question is delivered before its tool returns. Acceptance
        // confirms delivery and leaves the question open for a later user message.
        if (asyncCalls.has(event.callId)) break;
        const key = `t:${event.callId}`;
        const previous = get(key);
        const questions = questionsByCall.get(event.callId);
        if (questions && event.status !== "running") {
          const record = previous?.k === "approval" ? previous : undefined;
          const response = answersByQuestion(event.questionResponse ?? questionResponse(event.output, event.status === "failed"), questions);
          put({ ...base, ...record, key, k: "approval", questions, callId: event.callId, requestId: record?.requestId ?? `question:${event.callId}`,
            text: questions.map(question => question.question).join("\n"), resolved: true,
            decision: response.decision ?? record?.decision, answers: { ...record?.answers, ...response.answers }, notes: { ...record?.notes, ...response.notes }, endTs: event.ts });
          break;
        }
        const tool: Extract<Block, { k: "tool" }> =
          previous?.k === "tool"
            ? previous
            : {
                ...base,
                key,
                k: "tool",
                name: event.compaction ? "context_compaction" : "tool",
                status: "running",
                output: "",
              };
        // Output streamed after the result (stored by earlier hubs) must not reopen the call.
        if (tool.status !== "running" && event.status === "running" && event.outputDelta !== undefined) break;
        put({
          ...tool,
          status: event.status ?? tool.status,
          output: clip(event.output ?? tool.output + (event.outputDelta ?? "")),
          exitCode: event.exitCode ?? tool.exitCode,
          taskId: event.taskId ?? tool.taskId,
          background: event.background ?? tool.background,
          compaction: mergeCompaction(tool.compaction, event.compaction),
          endTs: event.status === "running" ? undefined : event.status ? tool.endTs ?? event.ts : tool.endTs,
          endSeq: event.status === "running" ? undefined : event.status ? tool.endSeq ?? event.endSeq ?? event.seq : tool.endSeq,
        });
        break;
      }
      case "plan":
        put({ ...base, k: "plan", entries: event.entries });
        break;
      case "approval_request": {
        const key = approvalKey(event);
        const previous = get(key);
        const record = previous?.k === "approval" ? previous : undefined;
        put({ ...base, ...record, key, k: "approval", text: event.text, details: event.details, requestId: event.requestId, options: event.options, callId: event.callId,
          questions: event.questions ?? record?.questions, readOnly: event.readOnly, resolved: false, decision: undefined, answers: undefined, notes: undefined, endTs: undefined, endSeq: undefined });
        break;
      }
      case "approval_resolved": {
        const key = requests.get(event.requestId) ?? `a:${event.requestId}`;
        const previous = get(key);
        if (previous?.k === "approval") put({ ...previous, resolved: true, decision: event.decision ?? previous.decision,
          answers: { ...previous.answers, ...event.answers }, notes: { ...previous.notes, ...event.notes }, endTs: event.ts });
        break;
      }
      case "async_question_resolved": {
        const previous = blocks.find((block): block is AsyncQuestionBlock => isAsyncQuestion(block) && block.questionRequestId === event.requestId);
        if (previous && previous.ts <= event.ts) put({ ...previous, questionDecision: event.decision, endTs: event.ts, endSeq: event.seq });
        break;
      }
      case "status_changed":
        put({ ...base, k: "status", status: event.status, marker: event.marker, error: event.error, turnId: event.turnId });
        if (event.status !== "running") {
          for (let i = 0; i < blocks.length; i++) {
            const block = blocks[i];
            if (block.k === "msg" && block.streaming)
              blocks[i] = { ...block, streaming: false };
          }
        }
        break;
      case "other":
        if (/^context compaction$/i.test(event.label)) {
          const raw = event.raw && typeof event.raw === "object" ? event.raw as Record<string, unknown> : {};
          const metadata = raw.compactMetadata && typeof raw.compactMetadata === "object" ? raw.compactMetadata as Record<string, unknown> : {};
          const number = (key: string) => typeof metadata[key] === "number" && Number.isFinite(metadata[key]) && Number(metadata[key]) >= 0 ? Number(metadata[key]) : undefined;
          put({ ...base, key: `t:legacy-compact:${event.seq}`, k: "tool", name: "context_compaction", status: "completed", output: "", endTs: event.ts,
            compaction: { beforeTokens: number("preTokens"), afterTokens: number("postTokens"), durationMs: number("durationMs"),
              trigger: metadata.trigger === "manual" || metadata.trigger === "auto" ? metadata.trigger : undefined } });
        } else put({ ...base, k: "other", label: event.label, raw: event.raw });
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
          ? event.type === "approval_request" ? approvalKey(event) : requests.get(event.requestId) ?? `a:${event.requestId}`
          : "callId" in event && event.callId
          ? `t:${event.callId}`
          : "itemId" in event && event.itemId
            ? `${event.type === "reasoning" ? "r" : "m"}:${event.itemId}`
            : `e:${event.seq}`;
      latestByKey.set(key, event.seq);
    }
    const compact: TimelineEvent[] = [];
    for (const block of retained) {
      const seq = latestByKey.get(block.key) ?? block.seq;
      const base = { sessionId, seq, ts: block.ts };
      switch (block.k) {
        case "subagent_message":
          compact.push({ ...base, type: "subagent_message", itemId: block.key.startsWith("m:") ? block.key.slice(2) : undefined, sender: block.sender, recipient: block.recipient, messageType: block.messageType, text: block.text, ...(block.encrypted ? { encrypted: true } : {}) });
          break;
        case "msg":
          compact.push({
            ...base,
            seq: block.questionDecision && block.endSeq !== undefined ? block.seq : seq,
            type: "message",
            role: block.role,
            itemId: block.questionRequestId?.startsWith("m:") ? block.questionRequestId.slice(2) : block.key.startsWith("m:") ? block.key.slice(2) : undefined,
            text: block.text,
            injected: block.injected,
            ...(block.claudeCommandRecord ? { raw: block.claudeCommandRecord } : {}),
            images: block.images,
            files: block.files,
            questions: block.questions,
            delivery: block.delivery,
          });
          if (block.questionDecision && block.endSeq !== undefined && block.questionRequestId)
            compact.push({ ...base, seq: block.endSeq, ts: block.endTs ?? block.ts, type: "async_question_resolved", requestId: block.questionRequestId, decision: block.questionDecision });
          break;
        case "tool":
          if (isCompaction(block) && seq === block.seq && block.status !== "running") {
            compact.push({ ...base, type: "tool_call_update", callId: block.key.slice(2), status: block.status, output: block.output,
              compaction: block.compaction ?? {}, ts: block.endTs ?? block.ts });
            break;
          }
          compact.push({
            ...base,
            seq: block.seq,
            type: "tool_call",
            callId: block.key.slice(2),
            name: block.name,
            title: block.title,
            input: block.input,
            compaction: block.compaction,
          });
          // Tools without updates already consist of a single call.
          if (seq !== block.seq)
            compact.push({
              ...base,
              ts: block.endTs ?? block.ts,
              endSeq: block.endSeq,
              type: "tool_call_update",
              callId: block.key.slice(2),
              status: block.status,
              output: block.output,
              exitCode: block.exitCode,
              taskId: block.taskId,
              background: block.background,
              compaction: block.compaction,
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
          compact.push({ ...base, seq: block.seq, type: "approval_request", text: block.text, details: block.details, requestId: block.requestId, options: block.options, callId: block.callId, questions: block.questions, readOnly: block.readOnly });
          if (block.resolved && block.requestId && seq !== block.seq)
            compact.push({ ...base, ts: block.endTs ?? block.ts, type: "approval_resolved", requestId: block.requestId, decision: block.decision, answers: block.answers, notes: block.notes });
          break;
        case "status":
          compact.push({
            ...base,
            type: "status_changed",
            status: block.status,
            marker: block.marker,
            error: block.error,
            turnId: block.turnId,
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

export type ProcessBlock = Extract<Block, { k: "tool" | "reasoning" }>;
export type AsyncQuestionBlock = Extract<Block, { k: "msg" }> & { questions: ApprovalQuestion[]; delivery: "async" };

function isAsyncQuestion(block: Block): block is AsyncQuestionBlock {
  return block.k === "msg" && block.role === "assistant" && block.delivery === "async" && Boolean(block.questions?.length);
}

export function pendingAsyncQuestion(blocks: Block[], echoes: Block[] = []): AsyncQuestionBlock | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.k !== "msg") continue;
    if (block.role === "user" && !block.injected) return;
    if (isAsyncQuestion(block)) {
      return block.answers || block.questionDecision || echoes.some(echo => asyncQuestionAnswers(block, echo)) ? undefined : { ...block, key: block.questionRequestId ?? block.key };
    }
  }
}
export type ActivityBlock = Extract<Block, { k: "tool" | "reasoning" | "msg" | "subagent_message" }>;
export type TimelineRow = { key: string; blocks: Block[]; kind?: "process" | "injected" };
export function timelineAnchorIndex(rows: TimelineRow[], key: string, sourceRows?: TimelineRow[]): number {
  const blockKey = key.replace(/^group:/, "");
  const match = (row: TimelineRow) => row.key === key || row.blocks.some(block => block.key === blockKey ||
    block.k === "tool" && block.compactionCommand?.blockKeys.includes(blockKey));
  const index = rows.findIndex(match);
  if (index >= 0 || !sourceRows) return index;
  const sourceIndex = sourceRows.findIndex(match);
  if (sourceIndex < 0) return -1;
  const visiblePositions = new Map(rows.map((row, position) => [row.key, position]));
  // A reasoning-only row can disappear when the setting changes. Anchor its next visible
  // neighbor, or its previous neighbor at the end of the timeline.
  for (let next = sourceIndex + 1; next < sourceRows.length; next++) {
    const visibleIndex = visiblePositions.get(sourceRows[next].key);
    if (visibleIndex !== undefined) return visibleIndex;
  }
  for (let previous = sourceIndex - 1; previous >= 0; previous--) {
    const visibleIndex = visiblePositions.get(sourceRows[previous].key);
    if (visibleIndex !== undefined) return visibleIndex;
  }
  return -1;
}

function asyncQuestionAnswers(questionBlock: AsyncQuestionBlock, reply: Block): ApprovalAnswers | undefined {
  // An echo records the cursor where the user composed it. A newer question cannot claim it.
  if (reply.k !== "msg" || reply.role !== "user" || reply.injected || reply.seq < questionBlock.seq || reply.images?.length || reply.files?.length) return;
  const { questions } = questionBlock;
  let remaining = reply.text.replace(/\r\n/g, "\n").trim();
  if (!remaining) return;
  const first = questions[0];
  if (!remaining.startsWith(`${first.question}\n`)) {
    if (questions.length === 1 && first.options.some(option => option.label === remaining)) return { [first.question]: remaining };
    return;
  }
  const answers: [string, string][] = [];
  for (const [index, question] of questions.entries()) {
    if (!remaining.startsWith(`${question.question}\n`)) return;
    remaining = remaining.slice(question.question.length + 1);
    const next = questions[index + 1];
    const end = next ? remaining.indexOf(`\n\n${next.question}\n`) : remaining.length;
    if (end < 0) return;
    const answer = remaining.slice(0, end).trim();
    if (!answer) return;
    answers.push([question.question, answer]);
    remaining = remaining.slice(end + 2);
  }
  return Object.fromEntries(answers);
}

/** Pair async replies for display while keeping the original messages available to delivery and replay. */
function withAsyncAnswers(blocks: Block[]): Block[] {
  const result: Block[] = [];
  let pending: { position: number; block: AsyncQuestionBlock } | undefined;
  for (const block of blocks) {
    if (isAsyncQuestion(block)) pending = block.questionDecision ? undefined : { position: result.length, block };
    else if (pending && block.k === "msg" && block.role === "user" && !block.injected) {
      const answers = asyncQuestionAnswers(pending.block, block);
      if (answers) {
        result[pending.position] = { ...pending.block, answers };
        pending = undefined;
        continue;
      }
      if (!block.key.startsWith("send:")) pending = undefined;
    }
    result.push(block);
  }
  return result;
}

export function groupBlocks(blocks: Block[], showReasoning = true, foldActivity = false): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const normalized = withAsyncAnswers(coalesceFailures(blocks)).filter((block) => {
    if (block.k === "status" && (block.status === "running" || block.status !== "error" && block.marker !== "error")) return false;
    // Claude records the local path of a pasted image as extra context; the message above already shows the picture.
    if (block.k === "msg" && block.injected?.kind === "other" && /^(\s*\[Image: [^\r\n]*\])+\s*$/.test(block.text)) return false;
    // A message with nothing to render must not split the process steps around it.
    if (block.k === "msg" && !block.injected && !hasVisibleText(block.text) && !block.images?.length && !block.files?.length && !block.questions?.length) return false;
    return true;
  });
  let pending: ActivityBlock[] = [];
  const flush = () => {
    // Context with no steps around it keeps its own heading; a step summary would have nothing to report.
    if (pending.length && pending.every(block => block.k === "msg")) rows.push({ key: pending.length > 1 ? `group:${pending[0].key}` : pending[0].key, blocks: pending, kind: "injected" });
    else if (pending.length) rows.push({ key: `group:${pending[0].key}`, blocks: pending, kind: "process" });
    pending = [];
  };
  for (const block of normalized) {
    if (isCompaction(block)) {
      flush();
      rows.push({ key: block.key, blocks: [block] });
    } else if (block.k === "tool" || block.k === "reasoning" || block.k === "msg" && block.injected?.kind === "tool_call_text" || foldActivity && (block.k === "subagent_message" || block.k === "msg" && block.injected && block.injected.kind !== "summary")) {
      pending.push(block);
    } else if (block.k === "msg" && block.injected) {
      if (pending.length) flush();
      const last = rows.at(-1);
      if (last?.kind === "injected") {
        last.blocks.push(block);
        last.key = `group:${last.blocks[0].key}`;
      }
      else rows.push({ key: block.key, blocks: [block], kind: "injected" });
    } else {
      flush();
      rows.push({ key: block.key, blocks: [block] });
    }
  }
  flush();
  return showReasoning ? rows : rows.filter(row => row.kind !== "process" || row.blocks.some(block => block.k !== "reasoning"));
}

export function blockFailure(block: Block): Failure | undefined {
  if (isCompaction(block) && block.status === "failed") return { message: block.output, at: block.endTs ?? block.ts };
  return block.k === "status" && (block.status === "error" || block.marker === "error")
    ? { message: block.error ?? "", at: block.ts, turnId: block.turnId, acknowledgmentAt: block.acknowledgmentAt } : undefined;
}

// Preserve stored events and cursors. Presentation also handles duplicates written
// by older hubs, whose status notifications did not include the turn ID.
export function coalesceFailures(blocks: Block[]): Block[] {
  const result: Block[] = [];
  let candidates: number[] = [];
  const turns = new Map<string, number[]>();
  const identities = new Map<number, Failure>();
  for (const block of blocks) {
    const failure = block.k === "status" ? blockFailure(block) : undefined;
    if (block.k === "status" && !failure ||
        block.k === "tool" || block.k === "reasoning" ||
        block.k === "msg" && !block.injected &&
          (block.role === "user" || block.role === "assistant" && hasVisibleText(block.text))) candidates = [];
    if (failure) {
      const positions = failure.turnId ? [...candidates, ...(turns.get(failure.turnId) ?? [])] : candidates;
      const duplicate = positions.find(index => {
        const previous = identities.get(index)!;
        // A generic source-level failure and its later detailed copy belong to
        // the same failure segment even when their notifications arrive more
        // than the normal legacy delivery skew apart.
        const genericCopy = genericFailure(failureMessage(previous.message)) ||
          genericFailure(failureMessage(failure.message));
        const sameTurn = !previous.turnId || !failure.turnId || previous.turnId === failure.turnId;
        return sameTurn && (genericCopy || sameFailure(previous, failure));
      });
      if (duplicate !== undefined) {
        const previous = result[duplicate] as Extract<Block, { k: "status" }>;
        const combined = { ...previous,
          error: genericFailure(failureMessage(previous.error ?? "")) ? (block as typeof previous).error : previous.error,
          turnId: previous.turnId ?? failure.turnId,
          acknowledgmentAt: previous.acknowledgmentAt ?? previous.ts,
          ts: Date.parse(block.ts) > Date.parse(previous.ts) ? block.ts : previous.ts };
        result[duplicate] = combined;
        // Keep the first delivery time as the identity so successive small gaps
        // cannot merge unrelated legacy failures over an arbitrarily long span.
        identities.set(duplicate, { message: combined.error ?? "", at: identities.get(duplicate)!.at, turnId: combined.turnId });
        if (combined.turnId && !turns.get(combined.turnId)?.includes(duplicate))
          turns.set(combined.turnId, [...(turns.get(combined.turnId) ?? []), duplicate]);
        continue;
      }
      candidates.push(result.length);
      identities.set(result.length, failure);
      if (failure.turnId) turns.set(failure.turnId, [...(turns.get(failure.turnId) ?? []), result.length]);
    }
    result.push(block);
  }
  // Some legacy sources also recorded the failure as a system message.
  const failures = blocks.flatMap(block => { const failure = blockFailure(block); return failure ? [failure] : []; });
  const compactions = result.filter(isCompaction).flatMap(block => { const failure = blockFailure(block); return failure ? [failure] : []; });
  return result.filter(block => {
    if (block.k === "status") { const failure = blockFailure(block); return !failure || !compactions.some(other => sameFailure(other, failure)); }
    return block.k !== "msg" || block.role !== "system" || isHookFeedback(block) ||
      !failures.some(failure => failureMessage(failure.message) === failureMessage(block.text) && sameFailure(failure, { message: block.text, at: block.ts }));
  });
}

export function isHookFeedback(block: Block): boolean {
  return block.k === "msg" && block.role === "system" && !block.injected && block.key.startsWith("m:hook:");
}

export function isCompaction(block: Block): block is Extract<Block, { k: "tool" }> & { name: "context_compaction" } {
  return block.k === "tool" && (block.name === "context_compaction" || !!block.compaction);
}

function mergeCompaction(previous?: ContextCompaction, next?: ContextCompaction): ContextCompaction | undefined {
  if (!next) return previous;
  const mergedCallIds = [...new Set([...(previous?.mergedCallIds ?? []), ...(next.mergedCallIds ?? [])])];
  const references = [...new Map([...(previous?.references ?? []), ...(next.references ?? [])]
    .map(reference => [`${reference.kind}:${reference.path ?? reference.name}`, reference])).values()];
  return { ...previous, ...next, ...(mergedCallIds.length ? { mergedCallIds } : {}), ...(references.length ? { references } : {}) };
}
