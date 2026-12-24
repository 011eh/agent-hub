import { useEffect, useMemo, useState } from "react";
import type { HubEvent, SessionMeta } from "./model.ts";
import { toolCommand, toolKind, toolPath, toolQualifier, type ToolCall } from "./toolRows.ts";

export interface CardPreview {
  lastPrompt?: string;
  fullPrompt?: string;
  fullPromptAt?: string;
  fullReply?: string;
  finalReply?: string;
  replyMarkdown?: string;
  currentReplyAt?: string;
  currentAction?: string;
  recent: { at?: string; text: string }[];
  turnDurationMs?: number;
}

function singleLine(value: string, limit = Infinity): string {
  const line = value.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  return line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
}

function plainReply(text: string) {
  return text
    .replace(/^[ \t]*(?:~~~|```)[^\n`~]*$/gm, " ")
    .replace(/[#*`]/g, "")
    .replace(/[>|]/g, " ");
}

export function currentReply(session: SessionMeta, preview?: CardPreview): string | undefined {
  if (!preview?.currentReplyAt) return;
  const at = Date.parse(preview.currentReplyAt);
  if (!Number.isFinite(at) || at < Date.parse(session.lastPromptAt ?? "") || at < Date.parse(session.lastTurnStartedAt ?? "")) return;
  // A marker ends the current turn. Only its timestamp may remain when the next turn starts.
  const marker = Date.parse(session.lastTurnMarkerAt ?? "");
  if (session.lastTurnMarker ? at > marker : at <= marker) return;
  return preview.fullReply ?? preview.finalReply;
}

export function replySummary(reply: string) {
  return singleLine(plainReply(reply).trim().split(/\r?\n/, 1)[0], 160);
}

/** A follow-up the hub wrote itself (src/core/codex-results.ts); cards label it instead of quoting it as the user's words. */
export function isCollectPrompt(prompt: string | undefined): boolean {
  return !!prompt?.trimStart().startsWith("The following delegated jobs finished and their results remain uncollected");
}

// A quoted argument counts as one path only when it starts like one and carries no flags; otherwise its words are read.
const pathToken = /(["'])(?=[a-z]:[\\/]|[\\/~.])(?:(?! -)(?!\1)[^])+\1|[^\s"'`;|&<>(),=]+/gi;
const absolutePath = /^(?:[a-z]:[\\/]|[\\/~])/i;
const fileName = /[\\/][^\\/]*\.\w{1,8}(?::\d+)*$/;

/** Splits an action line around a path, so the card can shorten what precedes the file name and keep the name. */
export function splitActionPath(text: string): { lead: string; directory: string; name: string; rest?: string } | undefined {
  // toolAction joins the tool name and its target with two spaces; singleLine leaves no other double space.
  const separator = text.indexOf("  ");
  const start = separator < 0 ? 0 : separator + 2;
  const target = text.slice(start);
  const cutOf = (path: string) => Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const split = (from: number, to: number) => {
    const path = target.slice(from, to);
    const cut = cutOf(path);
    const rest = target.slice(to);
    return { lead: text.slice(0, start), directory: target.slice(0, from + cut), name: path.slice(cut), ...(rest ? { rest } : {}) };
  };
  // A target that is one absolute file path may contain unquoted spaces.
  if (absolutePath.test(target) && !/ -/.test(target) && fileName.test(target) && cutOf(target) > 0) return split(0, target.length);
  const paths = [...target.matchAll(pathToken)].map(match => {
    const quote = match[1] ? 1 : 0;
    const from = match.index + quote, to = match.index + match[0].length - quote;
    return { from, to, path: target.slice(from, to) };
  }).filter(({ path }) => cutOf(path) > 0 && cutOf(path) < path.length - 1);
  const found = paths.findLast(({ path }) => fileName.test(path)) ??
    paths.findLast(({ path, to }) => to === target.length || absolutePath.test(path));
  return found && split(found.from, found.to);
}
function toolAction(event: Extract<HubEvent, { type: "tool_call" }>): string {
  const block: ToolCall = { ...event, key: event.callId, k: "tool", status: "running", output: "" };
  const kind = toolKind(block.name);
  // Shell and agent calls often say what they are for; elsewhere "description" can be a payload.
  const input = block.input as { description?: unknown } | undefined;
  const description = (kind === "command" || kind === "agent") && typeof input?.description === "string" ? input.description.trim() : "";
  const target = description ? description : kind === "command" ? toolCommand(block) :
    (kind === "search" && toolQualifier(block)) || toolPath(block) || block.title || "";
  const name = singleLine(event.name ?? "");
  const detail = singleLine(target);
  return name && detail && name !== detail ? name + "  " + detail : name || detail;
}

export function derivePreview(events: readonly HubEvent[]): CardPreview {
  const preview: CardPreview = { recent: [] };
  const ordered = [...events].sort((a, b) => a.seq - b.seq || Date.parse(a.ts) - Date.parse(b.ts));
  let promptAt: number | undefined;
  let startedAt: number | undefined;
  let turnId: string | undefined;
  let ended = false;
  for (const event of ordered) {
    if (event.type === "message" && !event.injected && event.text?.trim()) {
      if (event.role === "user") {
        preview.lastPrompt = singleLine(event.text, 160);
        preview.fullPrompt = event.text;
        preview.fullPromptAt = event.ts;
        promptAt = Date.parse(event.ts);
        delete preview.currentReplyAt;
        ended = false;
      } else if (event.role === "assistant") {
        preview.fullReply = event.text;
        preview.currentReplyAt = event.ts;
        preview.finalReply = singleLine(plainReply(event.text), 420) || undefined;
        // Card cells render this as Markdown; the cell height crops it, so keep it bounded.
        preview.replyMarkdown = event.text.trim().slice(0, 1500) || undefined;
      }
    } else if (event.type === "tool_call") {
      const text = toolAction(event);
      if (text) preview.recent.push({ at: event.ts, text });
    } else if (event.type === "status_changed") {
      if (event.marker === "completed") {
        const start = startedAt ?? promptAt;
        const duration = Date.parse(event.ts) - (start ?? NaN);
        const matches = !turnId || !event.turnId || turnId === event.turnId;
        if (matches && duration >= 0) preview.turnDurationMs = duration;
        else delete preview.turnDurationMs;
      }
      if (event.marker || event.status === "error") {
        ended = true;
        startedAt = undefined;
        promptAt = undefined;
        turnId = undefined;
      } else if (event.status === "running") {
        // Resuming after an approval is still part of the same turn.
        if (ended || turnId && event.turnId && turnId !== event.turnId) {
          delete preview.currentReplyAt;
          startedAt = undefined;
        }
        ended = false;
        const at = Date.parse(event.ts);
        if (Number.isFinite(at)) startedAt ??= at;
        turnId = event.turnId ?? turnId;
      }
    }
  }
  preview.recent = preview.recent.slice(-8);
  if (preview.recent.length) preview.currentAction = preview.recent.at(-1)!.text;
  return preview;
}

type PreviewLoader = (id: string, signal: AbortSignal) => Promise<CardPreview>;

interface Entry {
  loadedKey?: string;
  preview?: CardPreview;
}

type Previews = ReadonlyMap<string, CardPreview>;

/** A single board owns its requests, pending wake-up and recent previews. */
export function createCardPreviewStore(publish: (previews: Previews) => void, load: PreviewLoader) {
  const cache = new Map<string, Entry>();
  const requests = new Map<string, AbortController>();
  // A quick filter change may evict a preview before its throttle expires.
  const retryAt = new Map<string, number>();
  let visible = new Map<string, { key: string; entry: Entry }>();
  let snapshot: Previews = new Map();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function update() {
    const next = new Map<string, CardPreview>();
    for (const [id, { entry }] of visible) {
      if (entry.preview) next.set(id, entry.preview);
    }
    if (next.size === snapshot.size && [...next].every(([id, preview]) => snapshot.get(id) === preview)) return;
    snapshot = next;
    publish(next);
  }

  async function fetchOne(id: string, key: string, entry: Entry) {
    const controller = new AbortController();
    requests.set(id, controller);
    retryAt.set(id, Date.now() + 3000);
    let preview: CardPreview | undefined;
    try {
      preview = await load(id, controller.signal);
    } catch {
      // A failed key is remembered until the catalog changes.
    }
    requests.delete(id);
    if (!controller.signal.aborted) {
      entry.loadedKey = key;
      if (JSON.stringify(entry.preview) !== JSON.stringify(preview)) {
        entry.preview = preview;
        update();
      }
    }
    pump();
  }

  function pump() {
    clearTimeout(timer);
    let wakeAt = Infinity;
    const now = Date.now();
    for (const [id, { key, entry }] of visible) {
      if (requests.size >= 4) return; // Completions resume the queue.
      if (entry.loadedKey === key || requests.has(id)) continue;
      const due = retryAt.get(id) ?? 0;
      if (due > now) wakeAt = Math.min(wakeAt, due);
      else void fetchOne(id, key, entry);
    }
    if (wakeAt < Infinity) timer = setTimeout(pump, wakeAt - now);
  }

  return (sessions: readonly SessionMeta[]) => {
    const now = Date.now();
    for (const [id, due] of retryAt) {
      if (due <= now) retryAt.delete(id);
    }
    // Keep rendered entries alive even if a large grid exceeds the LRU capacity.
    visible = new Map(sessions.map(({ sessionId, updatedAt, lastPromptAt, lastTurnStartedAt, lastTurnMarkerAt }) => {
      const key = [sessionId, updatedAt, lastPromptAt, lastTurnStartedAt, lastTurnMarkerAt].join("|");
      const entry = visible.get(sessionId)?.entry ?? cache.get(sessionId) ?? {};
      return [sessionId, { key, entry }];
    }));
    for (const [id, controller] of requests) {
      if (!visible.has(id)) controller.abort();
    }
    for (const [id, { entry }] of visible) {
      cache.delete(id);
      cache.set(id, entry);
      if (cache.size > 200) cache.delete(cache.keys().next().value!);
    }
    update();
    pump();
  };
}

export function useCardPreviews(sessions: readonly SessionMeta[], load: PreviewLoader): ReadonlyMap<string, CardPreview> {
  const [previews, setPreviews] = useState<Previews>(() => new Map());
  const setSessions = useMemo(() => createCardPreviewStore(setPreviews, load), [load]);
  useEffect(() => { setSessions(sessions); }, [sessions, setSessions]);
  useEffect(() => () => setSessions([]), [setSessions]);
  return previews;
}
