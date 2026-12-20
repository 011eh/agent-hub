import { open, readdir, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { CodexHealth, SessionStatus } from "../../model/index.ts";
import type { CursorIndex } from "./cursors.ts";
import { ByteTail, readRange } from "./rollout.ts";
import { digest, string, title, type JsonObject } from "./mapping.ts";

const hookEvents = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "Stop", "Interrupt", "SessionEnd"]);

export const CODEX_HOOK_APPROVAL_DELAY_MS = 1500;
export const CODEX_HOOK_APPROVAL_MAX_LIFETIME_MS = 60_000;

export function isAgentHubCodexHookCommand(command: unknown): command is string {
  return typeof command === "string" && /--agenthub-codex-hook|(?:^|[\\/])agenthub-hook\.mjs(?:"|\s|$)/.test(command);
}

/** Classify the read-only hooks/list response. Unknown responses stay unknown so an unsupported app-server cannot look healthy. */
export function codexHookHealth(response: unknown, lastReceivedAt?: string): CodexHealth["hooks"] {
  const root = response && typeof response === "object" ? response as Record<string, unknown> : undefined;
  const data = root?.data;
  if (!Array.isArray(data)) return { state: "unknown", ...(lastReceivedAt ? { lastReceivedAt } : {}) };
  const hooks: Record<string, unknown>[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object" || !Array.isArray((entry as Record<string, unknown>).hooks)) return { state: "unknown", ...(lastReceivedAt ? { lastReceivedAt } : {}) };
    for (const hook of (entry as Record<string, unknown>).hooks as unknown[]) {
      if (!hook || typeof hook !== "object") return { state: "unknown", ...(lastReceivedAt ? { lastReceivedAt } : {}) };
      hooks.push(hook as Record<string, unknown>);
    }
  }
  const own = [...new Map(hooks.filter(hook => hook.handlerType === "command" && isAgentHubCodexHookCommand(hook.command))
    .map(hook => [JSON.stringify([hook.key, hook.sourcePath, hook.eventName, hook.matcher, hook.command, hook.enabled, hook.trustStatus]), hook])).values()];
  const trusted = own.filter(hook => hook.trustStatus === "trusted" || hook.trustStatus === "managed").length;
  const untrusted = own.filter(hook => hook.trustStatus === "untrusted" || hook.trustStatus === "modified").length;
  const disabled = own.filter(hook => hook.enabled === false).length;
  const unknownTrust = own.some(hook => typeof hook.enabled !== "boolean" || !["trusted", "managed", "untrusted", "modified"].includes(String(hook.trustStatus)));
  const errors = data.some(entry => Array.isArray((entry as Record<string, unknown>).errors) && ((entry as Record<string, unknown>).errors as unknown[]).length > 0);
  const state = errors || unknownTrust ? "unknown" : !own.length ? "not_installed" : untrusted ? "untrusted" : disabled === own.length ? "disabled" : "installed";
  return { state, trusted, untrusted, disabled, ...(lastReceivedAt ? { lastReceivedAt } : {}) };
}

export interface CodexHookState {
  nativeId: string;
  updatedAt: string;
  status?: SessionStatus;
  statusAt?: string;
  turnId?: string;
  cwd?: string;
  transcriptPath?: string;
  startedAt?: string;
  lastPromptAt?: string;
  title?: string;
}

export interface HookSpoolCheckpoint {
  identity: string;
  offset: number;
  fingerprint: string;
  fingerprintBytes: number;
  retiredAt?: number;
}

interface SpoolTail {
  reader: ByteTail;
  checkpoint: HookSpoolCheckpoint;
}

function hookState(record: JsonObject, previous?: CodexHookState): CodexHookState | undefined {
  const nativeId = string(record.session_id);
  const event = string(record.hook_event_name);
  const receivedAt = string(record.agenthub_received_at ?? record.wheelhouse_received_at ?? record.agent_hub_received_at);
  const parsed = Date.parse(receivedAt);
  if (!nativeId || nativeId.length > 256 || /[\s\x00-\x1f]/.test(nativeId) || !hookEvents.has(event) || !Number.isFinite(parsed)) return;
  const at = new Date(parsed).toISOString();
  if (previous && at < previous.updatedAt) return previous;
  const state: CodexHookState = { ...previous, nativeId, updatedAt: at };
  const cwd = string(record.cwd);
  const transcriptPath = string(record.transcript_path);
  if (cwd && cwd.length <= 4096) state.cwd = cwd;
  if (transcriptPath && transcriptPath.length <= 4096) state.transcriptPath = transcriptPath;
  if (event === "SessionStart") state.startedAt ??= at;
  if (event === "UserPromptSubmit") {
    state.lastPromptAt = at;
    state.title ||= title(string(record.prompt));
  }
  let status: SessionStatus | undefined;
  if (["UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PostCompact"].includes(event)) status = "running";
  if (event === "PreCompact") status = "compacting";
  if (event === "SessionEnd" || event === "Interrupt") status = "idle";
  // Stop and SubagentStop are advisory. Other hooks may ask Codex to continue.
  // PermissionRequest remains running here; CodexSource delays its approval status.
  if (status) {
    state.status = status;
    state.statusAt = at;
    const turnId = string(record.turn_id);
    if (turnId) state.turnId = turnId;
  }
  return state;
}

export class CodexHookSpool {
  readonly states: Map<string, CodexHookState>;
  private readonly tails = new Map<string, SpoolTail>();
  private readonly receivedEvents: JsonObject[] = [];
  private readonly index: CursorIndex;
  private readonly path: string;
  private readonly maxBytes: number;
  private latestUpdatedAt?: string;

  constructor(index: CursorIndex, path: string, maxBytes: number) {
    this.index = index;
    this.path = path;
    this.maxBytes = maxBytes;
    this.states = new Map(index.hookStates().map(state => [state.nativeId, state]));
    for (const state of this.states.values()) if (!this.latestUpdatedAt || state.updatedAt > this.latestUpdatedAt) this.latestUpdatedAt = state.updatedAt;
  }

  get lastReceivedAt(): string | undefined { return this.latestUpdatedAt; }

  drainEvents(): JsonObject[] { return this.receivedEvents.splice(0); }

  async poll(): Promise<Set<string>> {
    const changed = new Set<string>();
    let names: string[];
    try { names = await readdir(dirname(this.path)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return changed; throw error; }
    const name = basename(this.path);
    const paths = names.filter(value => value === name || value.startsWith(`${name}.rotated-`))
      .map(value => join(dirname(this.path), value)).sort((a, b) => Number(a === this.path) - Number(b === this.path) || a.localeCompare(b));
    for (const path of paths) for (const id of await this.tail(path)) changed.add(id);
    await this.rotate();
    for (const path of paths) await this.cleanup(path);
    return changed;
  }

  private async tail(path: string): Promise<Set<string>> {
    const changedIds = new Set<string>();
    let info;
    try { info = await stat(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return changedIds; throw error; }
    if (!info.isFile()) return changedIds;
    const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
    let tail = this.tails.get(path);
    let checkpoint = tail?.checkpoint ?? this.index.hookCheckpoint(path);
    const fingerprintBytes = Math.min(256, info.size);
    const prefix = await readRange(path, 0, fingerprintBytes);
    const valid = checkpoint && checkpoint.identity === identity && checkpoint.offset <= info.size && checkpoint.fingerprintBytes <= prefix.length &&
      checkpoint.fingerprint === digest(prefix.subarray(0, checkpoint.fingerprintBytes).toString("base64"));
    if (!valid) checkpoint = undefined;
    if (!tail || !valid) {
      const retiredAt = Number(/\.rotated-(\d+)-/.exec(path)?.[1]) || undefined;
      checkpoint ??= { identity, offset: 0, fingerprint: digest(""), fingerprintBytes: 0, retiredAt };
      tail = { reader: new ByteTail(checkpoint.offset), checkpoint };
      this.tails.set(path, tail);
    }
    const next = tail;
    const fingerprint = digest(prefix.toString("base64"));
    await next.reader.drainBatches(path, info.size, (lines, offset) => {
      const changed = new Map<string, CodexHookState>();
      const receivedEvents: JsonObject[] = [];
      const updated = { ...next.checkpoint, offset, fingerprintBytes, fingerprint };
      this.index.transaction(() => {
        for (const { record } of lines) {
          const id = string(record.session_id);
          const key = string(record.agenthub_event_id) || digest(JSON.stringify(record));
          if (this.index.hasHookReceipt(key)) continue;
          const previous = changed.get(id) ?? this.states.get(id);
          const state = hookState(record, previous);
          if (!state) continue;
          this.index.saveHookState(key, state);
          changed.set(id, state);
          receivedEvents.push(record);
          if (state !== previous) changedIds.add(id);
        }
        this.index.saveHookCheckpoint(path, updated);
      });
      next.checkpoint = updated;
      for (const [id, state] of changed) {
        this.states.set(id, state);
        if (!this.latestUpdatedAt || state.updatedAt > this.latestUpdatedAt) this.latestUpdatedAt = state.updatedAt;
      }
      this.receivedEvents.push(...receivedEvents);
    });
    return changedIds;
  }

  private async rotate(): Promise<void> {
    const tail = this.tails.get(this.path);
    if (!tail) return;
    let info;
    try { info = await stat(this.path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (info.size <= this.maxBytes) return;
    const retiredAt = Date.now();
    const retired = `${this.path}.rotated-${retiredAt}-${randomUUID()}`;
    try { await rename(this.path, retired); }
    catch (error) { if (["ENOENT", "EACCES", "EPERM", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) return; throw error; }
    tail.checkpoint = { ...tail.checkpoint, retiredAt };
    this.index.transaction(() => {
      this.index.deleteHookCheckpoint(this.path);
      this.index.saveHookCheckpoint(retired, tail.checkpoint);
    });
    this.tails.delete(this.path);
    this.tails.set(retired, tail);
    const fresh = await open(this.path, "a");
    await fresh.close();
  }

  private async cleanup(path: string): Promise<void> {
    const checkpoint = this.tails.get(path)?.checkpoint;
    if (path === this.path || !checkpoint?.retiredAt || Date.now() - checkpoint.retiredAt < 5000) return;
    try {
      const info = await stat(path);
      if (checkpoint.offset !== info.size || Date.now() - info.mtimeMs < 5000) return;
      await unlink(path);
      this.index.deleteHookCheckpoint(path);
      this.tails.delete(path);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
