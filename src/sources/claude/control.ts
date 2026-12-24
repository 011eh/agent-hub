import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { ControlError } from "../../model/index.ts";
import type { ApprovalAnswers, ApprovalDecision, ContextCompaction, ControlSettings, ControlStartRequest, InputItem, InputPromotion, PendingApproval, RewindFilesResult, SessionAction, SessionStatus, SourceControl, TerminalState, TurnHandle, TurnPolicy, TurnResult } from "../../model/index.ts";
import { approvalQuestions as askQuestions } from "../../model/questions.ts";
import { claudeInput, controlSettings, isPromptHookCommand } from "../../core/inputs.ts";
import { claudeEnvironment, permissionMode } from "./settings.ts";
import { readBatch } from "./tail.ts";
import { forkTranscript, rewindTranscript } from "./rewind.ts";
import { compactionMetadata, object, promptHookReply, string, taskLaunch, taskNotifications, textContent } from "./mapping.ts";

interface Approval { meta: PendingApproval; input: unknown }

/** Claude 未发送描述时的卡片标题："<工具>: <命令或目标的第一行>"。 */
function approvalSummary(request: Record<string, unknown>): string {
  const name = string(request.display_name) || string(request.tool_name) || "Claude tool permission";
  const input = object(request.input);
  const target = string(input.command) || string(input.file_path) || string(input.path) || string(input.url) || string(input.pattern);
  const line = target.split(/\r?\n/).find(value => value.trim())?.trim() ?? "";
  if (!line) return name;
  return `${name}: ${line.length > 120 ? `${line.slice(0, 119)}…` : line}`;
}
type InputContent = Awaited<ReturnType<typeof claudeInput>>;
type PendingInput = { priority: "next" | "now" | "later"; content: InputContent; consumed?: boolean; notify?: () => void };
interface Session {
  id: string;
  request: ControlStartRequest;
  child?: ChildProcessWithoutNullStreams;
  initializing?: { id: string; resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
  /** A hub turn is being prepared or awaiting its own result. */
  busy: boolean;
  autonomous?: boolean;
  interrupted: boolean;
  completion?: PromiseWithResolvers<TurnResult>;
  /** Identifies the logical operation, which can span several native responses. */
  turnId?: string;
  pendingInputs?: Map<string, PendingInput>;
  activeInputId?: string;
  hookInputs?: Map<string, string>;
  blockedInputs?: Map<string, string>;
  steered?: boolean;
  pendingResult?: TurnResult;
  inputResultTimer?: ReturnType<typeof setTimeout>;
  terminating?: Promise<void>;
  approvals: Map<string, Approval>;
  idleTimer?: ReturnType<typeof setTimeout>;
  /** Process-local task deadlines, retained on duplicate announcements. */
  backgroundTasks: Map<string, number>;
  taskCalls: Map<string, { kind?: "shell" | "subagent"; stopId?: string }>;
  buffer: string;
  stderr: string;
  commands?: string[];
  effective?: ControlSettings;
  codeMode?: boolean;
  restarting?: boolean;
  releasing?: Promise<void>;
  status?: "running" | "compacting" | "idle" | "waiting_approval" | "error";
  /** Failure text of the latest compaction attempt; cleared by a later success. */
  compactError?: string;
  /** Outcome of the explicit /compact turn. */
  compact?: "pending" | "success" | "failed";
  /** Hub-issued control requests other than initialize, by request id. */
  controls?: Map<string, { resolve: (response: Record<string, unknown>) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  /** A file rewind is in flight; turns wait for it like for a running turn. */
  rewinding?: boolean;
}

/** Claude Code tracks Write/Edit/NotebookEdit backups only when this is set; `claude -p` leaves it off. */
const checkpointEnv = { CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: "true" };
/** Missing task completions can defer idle release for at most six hours per task. */
const backgroundTaskMaxMs = 6 * 60 * 60_000;
const terminalTaskStatuses = new Set(["completed", "failed", "error", "killed", "stopped"]);
/** A native result identifies at most 64 user messages. Retain excess work in the hub queue. */
const maxCorrelatedInputs = 64;

export interface CompactionChange {
  status: "running" | "completed" | "failed" | "killed";
  metadata?: ContextCompaction;
}

export interface ClaudeControlOptions {
  command?: string;
  idleMinutes?: number;
  /** 备选的 DeepSeek 设置文件。默认 ~/.claude/delegate/deepseek-settings.json。 */
  deepseekSettingsFile?: string;
  /** Alternate process launcher for embedding and deterministic protocol tests. */
  launch?: (args: string[], cwd: string, env: Record<string, string>) => ChildProcessWithoutNullStreams;
  changed?: (nativeId: string, request: ControlStartRequest, status: "running" | "compacting" | "idle" | "waiting_approval" | "error", compactError?: string, result?: TurnResult, compaction?: CompactionChange) => void;
  turnStarted?: (nativeId: string, at: string) => void;
  approval?: (nativeId: string, approval: PendingApproval) => void;
  hookReply?: (nativeId: string, reply: { id: string; text: string; prompt?: string }, input?: { uuid: string; content: InputContent }) => void;
  /** An approval left the pending list, including questions withdrawn by Claude. */
  approvalResolved?: (nativeId: string, requestId: string, decision?: ApprovalDecision, answers?: ApprovalAnswers, notes?: ApprovalAnswers) => void;
  /** Model and context window from a stream-json `result`; `claude -p` never runs the statusLine command. */
  usage?: (nativeId: string, usage: { model?: string; contextWindow?: number }) => void;
  /** Account `rate_limits` from the `get_usage` control request, which the CLI marks as experimental. */
  limits?: (rateLimits: Record<string, unknown>) => void;
  lookup?: (nativeId: string) => { cwd?: string; status?: SessionStatus; transcriptPath?: string; controlSettings?: ControlSettings } | undefined;
  refreshTerminal?: (nativeId: string) => Promise<TerminalState | undefined>;
  /** `settings` 是回退后会话的模型、effort、权限模式和配置；分叉会话继续使用这些设置运行。 */
  forked?: (nativeId: string, transcriptPath: string, cwd: string, settings: ControlSettings) => Promise<void> | void;
}

/** `result.modelUsage[model].contextWindow` of the main model: the init model when listed, else the model with the most input. */
export function resultContextWindow(message: Record<string, unknown>, model?: string): number | undefined {
  const usage = object(message.modelUsage);
  const window = (entry: Record<string, unknown>) => typeof entry.contextWindow === "number" && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0 ? Math.round(entry.contextWindow) : undefined;
  if (model && window(object(usage[model]))) return window(object(usage[model]));
  const input = (entry: Record<string, unknown>) => ["inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"].reduce((total, key) => total + (typeof entry[key] === "number" ? entry[key] as number : 0), 0);
  const main = Object.values(usage).map(object).filter(entry => window(entry)).sort((a, b) => input(b) - input(a))[0];
  return main ? window(main) : undefined;
}

export function claudeTurnResult(message: Record<string, unknown>, interrupted = false): TurnResult {
  const finalText = typeof message.result === "string" ? message.result : undefined;
  if (interrupted || /interrupt|cancel/i.test(string(message.terminal_reason) || string(message.subtype))) return { outcome: "interrupted", finalText };
  if (message.is_error !== true && message.subtype === "success") return { outcome: "completed", finalText };
  const errors = Array.isArray(message.errors) ? message.errors.filter(value => typeof value === "string").join("\n") : "";
  const error = errors || finalText || string(message.subtype) || "Claude turn failed";
  const status = message.api_error_status;
  const quota = /quota|usage.?limit|spend.?limit|credit|billing/i.test(error);
  const transient = !quota && (status === 429 || typeof status === "number" && status >= 500 && status < 600 || /overload|timeout|disconnect|network|connection|rate.?limit/i.test(error));
  return { outcome: "failed", finalText, error, quota, transient };
}

async function transcriptCodeMode(path: string | undefined, id: string): Promise<boolean | undefined> {
  if (!path) return undefined;
  try {
    let offset = 0;
    for (;;) {
      const batch = await readBatch(path, offset);
      // Claude persists the mode separately from the REPL tool calls it enables.
      for (const { value } of batch.lines) {
        if (value.type === "repl-mode" && value.sessionId === id && typeof value.replMode === "boolean") return value.replMode;
      }
      if (batch.offset === offset) return undefined;
      offset = batch.offset;
    }
  } catch {
    // A transcript can be missing or moved independently of the control process.
    return undefined;
  }
}

function launchClaude(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  if (process.platform === "win32" && command === "claude") {
    const paths = (process.env.PATH ?? "").split(delimiter);
    const executable = paths.flatMap(path => [join(path, "claude.exe"), join(path, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")]).find(path => existsSync(path));
    const script = paths.map(path => join(path, "claude.ps1")).find(path => existsSync(path));
    if (executable) command = executable;
    else if (script) command = script;
  }
  if (command.toLowerCase().endsWith(".ps1")) return spawn("pwsh", ["-NoProfile", "-File", command, ...args], { cwd, env, stdio: "pipe", windowsHide: true });
  return spawn(command, args, { cwd, env, stdio: "pipe", windowsHide: true });
}

async function terminate(child: ChildProcessWithoutNullStreams): Promise<void> {
  child.stdin.end();
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>(resolve => { child.once("close", () => resolve()); });
  if (process.platform === "win32" && child.pid) {
    await new Promise<void>(resolve => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => { child.kill(); resolve(); }));
  } else child.kill();
  await closed;
}

export class ClaudeControl implements SourceControl {
  commands?: SourceControl["commands"];
  models?: SourceControl["models"];
  defaults?: SourceControl["defaults"];
  private readonly options: ClaudeControlOptions;
  private idleMs = 30 * 60_000;
  private readonly sessions = new Map<string, Session>();
  private readonly started = new Map<string, ControlStartRequest>();
  private readonly children = new Set<ChildProcessWithoutNullStreams>();

  constructor(options: ClaudeControlOptions = {}) { this.options = options; this.configure({ idleMinutes: options.idleMinutes ?? 30 }); }
  configure(settings: { idleMinutes: number }): void {
    if (!Number.isFinite(settings.idleMinutes) || settings.idleMinutes <= 0) throw new ControlError("invalid", "Claude idleMinutes must be positive");
    this.idleMs = settings.idleMinutes * 60_000;
    for (const session of this.sessions.values()) this.idle(session);
  }
  controllable(nativeId: string): boolean { return this.sessions.has(nativeId) || this.started.has(nativeId) || !!this.options.lookup?.(nativeId); }
  owns(nativeId: string): boolean { return this.started.has(nativeId); }
  loaded(nativeId: string): boolean {
    const child = this.sessions.get(nativeId)?.child;
    return !!child && child.exitCode === null && child.signalCode === null;
  }
  childPids(): number[] { return [...this.children].flatMap(child => child.pid ? [child.pid] : []); }
  slashCommands(nativeId?: string): string[] | undefined { return nativeId ? this.sessions.get(nativeId)?.commands : undefined; }
  effectiveSettings(nativeId: string): ControlSettings { return this.sessions.get(nativeId)?.effective ?? {}; }
  pendingApprovals(nativeId: string): PendingApproval[] { return [...(this.sessions.get(nativeId)?.approvals.values() ?? [])].map(value => structuredClone(value.meta)); }
  status(nativeId: string): Session["status"] { return this.sessions.get(nativeId)?.status; }
  private session(nativeId: string): Session {
    const session = this.sessions.get(nativeId);
    if (!session) throw new ControlError("not_controllable", "Claude session was not started by the hub");
    return session;
  }
  private changed(session: Session, status: "running" | "compacting" | "idle" | "waiting_approval" | "error", result?: TurnResult, compaction?: CompactionChange): void {
    session.status = status;
    this.options.changed?.(session.id, session.request, status, session.compactError, result, compaction);
  }

  async start(request: ControlStartRequest): Promise<TurnHandle> {
    if (!request.cwd?.trim() || !request.prompt?.trim() && !request.items?.length) throw new ControlError("invalid", "cwd and prompt or items are required");
    const session: Session = { id: randomUUID(), request: { ...request }, busy: false, interrupted: false, approvals: new Map(), backgroundTasks: new Map(), taskCalls: new Map(), buffer: "", stderr: "" };
    this.sessions.set(session.id, session);
    this.started.set(session.id, session.request);
    try {
      const handle = await this.begin(session, request.prompt, false);
      // `claude -p` never titles a session by itself; `persist` writes the ai-title record the source already reads.
      const description = request.prompt?.trim().slice(0, 2000);
      if (request.generateTitle && description) void this.control(session, { subtype: "generate_session_title", description, persist: true }).catch(() => {});
      return handle;
    }
    catch (error) { if (session.child) await terminate(session.child); this.sessions.delete(session.id); this.started.delete(session.id); throw error; }
  }
  async send(nativeId: string, text: string, policy: TurnPolicy = {}): Promise<TurnHandle> {
    if (!this.owns(nativeId)) {
      const terminal = await this.options.refreshTerminal?.(nativeId);
      if (terminal?.state === "open" && terminal.busy) throw new ControlError("busy", "Claude terminal turn is already running");
      if (terminal?.state === "open" && !policy.confirmTerminal) throw new ControlError("terminal_open", "Terminal still holds this session");
    }
    const session = this.held(nativeId, text);
    if (session.releasing) { await session.releasing; return this.send(nativeId, text, policy); }
    if (session.busy || session.autonomous && session.completion || session.restarting || session.rewinding) throw new ControlError("busy", "Claude turn is already running");
    const settings = controlSettings(policy);
    const next = { ...session.request, ...settings, items: policy.items };
    const changed = ["model", "effort", "permissionMode", "profile"].some(key => next[key as keyof ControlStartRequest] !== session!.request[key as keyof ControlStartRequest]);
    if (changed && session.child) {
      clearTimeout(session.idleTimer);
      const child = session.child;
      session.child = undefined;
      session.autonomous = false;
      this.cancelApprovals(session);
      session.restarting = true;
      try { await terminate(child); } finally { session.restarting = false; }
      if (this.sessions.get(nativeId) !== session || session.releasing) throw new ControlError("unavailable", "Claude session closed");
    }
    session.request = next;
    if (this.owns(nativeId)) this.started.set(nativeId, next);
    return this.begin(session, text, true);
  }

  async steer(nativeId: string, text: string, items?: InputItem[], expectedTurnId?: string, priority: "next" | "now" | "later" = "next", trackTurn = false): Promise<{ uuid: string; turnId?: string; done?: Promise<TurnResult>; onConsumed: (listener: () => void) => void }> {
    if (!text?.trim() && !items?.length) throw new ControlError("invalid", "prompt or items are required");
    if (expectedTurnId !== undefined && !expectedTurnId.trim()) throw new ControlError("invalid", "expectedTurnId must be nonempty");
    const session = this.session(nativeId);
    const turnId = session.turnId;
    const child = session.child;
    const check = () => {
      if (!(session.busy || session.autonomous) || !child || !turnId) throw new ControlError("not_found", "No running Claude turn");
      if (!this.acceptsInput(session, child, turnId) || expectedTurnId && expectedTurnId !== turnId) {
        throw new ControlError("busy", "Claude turn changed, is interrupted, compacting or waiting for approval");
      }
      if ((session.pendingInputs?.size ?? 0) >= maxCorrelatedInputs) throw new ControlError("busy", "Claude is waiting for results for 64 input messages");
    };
    check();
    if (/^\s*(?:\/|!)/.test(text) || isPromptHookCommand("claude", text) || items?.some(item => item.type === "command" || item.type === "skill")) throw new ControlError("invalid", "Claude commands must wait for a new turn");
    const content = await claudeInput(text, items);
    check();
    const done = trackTurn ? (session.completion ??= Promise.withResolvers<TurnResult>()).promise : undefined;
    const uuid = randomUUID();
    const pending = session.pendingInputs ??= new Map();
    const input: PendingInput = { priority, content };
    pending.set(uuid, input);
    session.steered = true;
    try {
      await this.writeInput(session, uuid, content, priority);
    } catch (error) {
      pending.delete(uuid);
      if (!pending.size && session.pendingResult && session.turnId === turnId) this.finish(session, session.pendingResult);
      throw error;
    }
    // Claude 可能在调用方记录其 UUID 之前就启动输入，因此迟到的监听器会被立即调用。
    const onConsumed = (listener: () => void) => { if (input.consumed) listener(); else input.notify = listener; };
    return { uuid, onConsumed, ...(done ? { turnId, done } : {}) };
  }

  private acceptsInput(session: Session, child: NonNullable<Session["child"]>, turnId: string): boolean {
    return this.sessions.get(session.id) === session && session.child === child && child.stdin.writable && session.turnId === turnId &&
      !session.interrupted && !session.restarting && !session.releasing && !session.rewinding && !session.initializing &&
      (!session.busy || !!session.completion) && !session.compact && session.status !== "compacting" && !session.approvals.size;
  }

  private writeInput(session: Session, uuid: string, content: InputContent, priority: PendingInput["priority"]): Promise<void> {
    return this.write(session, { type: "user", uuid, session_id: session.id, message: { role: "user", content }, parent_tool_use_id: null, priority, origin: { kind: "human" } });
  }

  async cancelInput(nativeId: string, uuid: string): Promise<boolean> {
    if (!uuid?.trim()) throw new ControlError("invalid", "message uuid is required");
    const session = this.sessions.get(nativeId);
    const pending = session?.pendingInputs;
    if (!session?.child || !pending?.has(uuid)) return false;
    if (!await this.withdrawInput(session, uuid)) return false;
    this.removeInput(session, pending, uuid);
    return true;
  }

  async promoteInput(nativeId: string, uuid: string): Promise<InputPromotion> {
    const session = this.sessions.get(nativeId);
    const pending = session?.pendingInputs;
    const input = pending?.get(uuid);
    const child = session?.child, turnId = session?.turnId;
    if (!session || !pending || input?.priority !== "later" || !child || !turnId) return { status: "consumed" };
    if (!this.acceptsInput(session, child, turnId)) throw new ControlError("busy", "Claude cannot expedite input during this turn");
    if (!await this.withdrawInput(session, uuid)) return { status: "consumed" };
    if (!this.acceptsInput(session, child, turnId) || session.pendingInputs !== pending) {
      this.removeInput(session, pending, uuid);
      return { status: "withdrawn", reason: "Claude stopped accepting input before the immediate message could be sent" };
    }
    // Replace the correlation before releasing the old input's saved turn result.
    const replacement = randomUUID();
    pending.delete(uuid);
    pending.set(replacement, { priority: "now", content: input.content });
    try {
      await this.writeInput(session, replacement, input.content, "now");
    } catch (error) {
      this.removeInput(session, pending, replacement);
      // The replacement write was attempted. Its delivery is unknown and cannot be retried safely.
      return { status: "unconfirmed", reason: error instanceof Error ? error.message : String(error) };
    }
    return { status: "promoted", uuid: replacement };
  }

  private async withdrawInput(session: Session, uuid: string): Promise<boolean> {
    const response = await this.control(session, { subtype: "cancel_async_message", message_uuid: uuid });
    if (response.subtype !== "success") throw new ControlError("unavailable", string(response.error) || "Claude could not cancel queued input");
    const cancelled = object(response.response).cancelled;
    if (typeof cancelled !== "boolean") throw new ControlError("unavailable", "Claude did not confirm whether queued input was cancelled");
    return cancelled;
  }

  /** Transcript writes can precede stdout delivery of the same blocked-prompt outcome. */
  hookInput(nativeId: string, prompt?: string): { uuid: string; content: InputContent } | undefined {
    const session = this.sessions.get(nativeId), pending = session?.pendingInputs;
    if (!pending) return;
    const active = session.activeInputId && pending.get(session.activeInputId);
    if (active && (prompt === undefined || textContent(active.content) === prompt)) return { uuid: session.activeInputId!, content: active.content };
    const matching = [...pending].filter(([, input]) => prompt === undefined ? pending.size === 1 : textContent(input.content) === prompt);
    if (matching.length === 1) return { uuid: matching[0]![0], content: matching[0]![1].content };
  }

  /** Claude 已将该输入从队列中取出。多条输入可以合并到一个回合，每条都有自己的信号。 */
  private consumeInput(session: Session, id: string): void {
    const input = session.pendingInputs?.get(id);
    if (!input || input.consumed) return;
    input.consumed = true;
    input.notify?.();
  }

  private removeInput(session: Session, pending: Map<string, PendingInput>, uuid: string): void {
    pending.delete(uuid);
    if (session.pendingInputs === pending) {
      session.steered = [...pending.keys()].some(id => id !== session.turnId);
      if (!pending.size && session.pendingResult) this.finish(session, session.pendingResult);
    }
  }

  private async begin(session: Session, text: string, resume: boolean): Promise<TurnHandle> {
    if (!text?.trim() && !session.request.items?.length) throw new ControlError("invalid", "prompt or items are required");
    if (session.busy) throw new ControlError("busy", "Claude turn is already running");
    session.busy = true;
    if (!session.autonomous) session.interrupted = false;
    clearTimeout(session.idleTimer);
    try {
      const content = await claudeInput(text, session.request.items);
      session.compact = typeof content === "string" && /^\/compact(?:\s|$)/.test(content.trim()) ? "pending" : undefined;
      if (this.sessions.get(session.id) !== session || session.releasing) throw new ControlError("unavailable", "Claude session closed");
      if (!session.child) await this.spawn(session, resume);
      if (!session.autonomous) this.changed(session, "running", undefined, session.compact ? { status: "running", metadata: { trigger: "manual" } } : undefined);
      const completion = session.completion = Promise.withResolvers<TurnResult>();
      const uuid = randomUUID();
      session.turnId = uuid;
      session.pendingInputs = new Map([[uuid, { priority: "next", content }]]);
      session.activeInputId = undefined;
      session.hookInputs = new Map();
      session.blockedInputs = new Map();
      session.steered = false;
      session.pendingResult = undefined;
      const startedAt = new Date().toISOString();
      await this.write(session, { type: "user", uuid, session_id: session.id, message: { role: "user", content }, parent_tool_use_id: null });
      this.options.turnStarted?.(session.id, startedAt);
      return { nativeId: session.id, done: completion.promise };
    } catch (error) {
      session.busy = false;
      session.completion?.resolve({ outcome: "failed", error: error instanceof Error ? error.message : String(error) });
      session.completion = undefined;
      session.turnId = undefined;
      session.pendingInputs = undefined;
      if (session.compact) {
        session.compact = undefined;
        session.compactError = error instanceof Error ? error.message : String(error);
        if (!session.autonomous) this.changed(session, "idle", undefined, { status: "failed" });
      }
      this.idle(session);
      throw error instanceof ControlError ? error : new ControlError("unavailable", error instanceof Error ? error.message : String(error));
    }
  }

  /** The hub's state for a session, created from the observed metadata when the hub holds no process for it. */
  private held(nativeId: string, prompt: string): Session {
    const existing = this.sessions.get(nativeId);
    if (existing) return existing;
    const meta = this.options.lookup?.(nativeId) ?? this.started.get(nativeId);
    if (!meta?.cwd) throw new ControlError("not_controllable", "Claude session working directory is unavailable");
    if ("status" in meta && (meta.status === "running" || meta.status === "waiting_approval")) throw new ControlError("busy", "Claude turn is already running");
    const session: Session = { id: nativeId, request: { cwd: meta.cwd, prompt, ...controlSettings(this.started.get(nativeId) ?? {}), ...("controlSettings" in meta ? meta.controlSettings : {}) }, busy: false, interrupted: false, approvals: new Map(), backgroundTasks: new Map(), taskCalls: new Map(), buffer: "", stderr: "" };
    // Releasing a process reports its status again; keep a failed session failed until a turn runs.
    if ("status" in meta && (meta.status === "idle" || meta.status === "error")) session.status = meta.status;
    this.sessions.set(nativeId, session);
    return session;
  }

  /** `rewind` restores the files Claude edited since the given user message; args are `{ userMessageId, dryRun? }`. */
  async action(nativeId: string, action: SessionAction, args?: unknown): Promise<{ nativeId?: string; rewind: RewindFilesResult }> {
    if (action !== "rewind") throw new ControlError("invalid", "Unsupported session action");
    const body = object(args);
    const userMessageId = string(body.userMessageId);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userMessageId)) throw new ControlError("invalid", "rewind requires a user message UUID");
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") throw new ControlError("invalid", "dryRun must be a boolean");
    return this.rewind(nativeId, userMessageId, body.dryRun === true);
  }

  private async rewind(nativeId: string, userMessageId: string, dryRun: boolean): Promise<{ nativeId?: string; rewind: RewindFilesResult }> {
    if (!this.owns(nativeId)) {
      const terminal = await this.options.refreshTerminal?.(nativeId);
      if (terminal?.state === "open") throw new ControlError("terminal_open", "Terminal still holds this session");
    }
    let session = this.held(nativeId, "");
    if (session.releasing) { await session.releasing; session = this.held(nativeId, ""); }
    if (session.busy || session.autonomous || session.restarting || session.rewinding) throw new ControlError("busy", "Claude turn is already running");
    // A process started only for the rewind is not left running: the session stays as closed as it was.
    const loaded = !!session.child;
    session.rewinding = true;
    clearTimeout(session.idleTimer);
    let staging: string | undefined;
    try {
      const originalPath = this.options.lookup?.(nativeId)?.transcriptPath;
      const transcript = originalPath ? await rewindTranscript(originalPath, userMessageId) : undefined;
      if (!originalPath && !dryRun) throw new ControlError("unavailable", "Claude transcript is unavailable");
      if (!session.child) await this.spawn(session, true);
      const preview = await this.rewindFiles(session, userMessageId, true);
      if (dryRun || !preview.canRewind) return { rewind: preview };
      if (!originalPath || !transcript) throw new ControlError("unavailable", "Claude transcript is unavailable");
      const forkId = randomUUID();
      const path = join(dirname(originalPath), `${forkId}.jsonl`);
      const temporaryPath = `${path}.tmp`;
      await writeFile(temporaryPath, forkTranscript(transcript, forkId, session.request.cwd, nativeId), { flag: "wx" });
      staging = temporaryPath;
      let rewind = preview;
      if (preview.filesChanged?.length) {
        rewind = await this.rewindFiles(session, userMessageId, false);
        if (!rewind.canRewind) return { rewind };
      }
      await rename(staging, path);
      staging = undefined;
      await this.options.forked?.(forkId, path, session.request.cwd, controlSettings(session.request));
      return { nativeId: forkId, rewind: { ...rewind, draft: transcript.draft } };
    } finally {
      if (staging) await unlink(staging).catch(() => {});
      session.rewinding = false;
      if (!loaded && this.sessions.get(nativeId) === session) await (session.releasing ??= this.release(session));
      else if (this.sessions.get(nativeId) === session) this.idle(session);
    }
  }

  private async rewindFiles(session: Session, userMessageId: string, dryRun: boolean): Promise<RewindFilesResult> {
    const response = await this.control(session, { subtype: "rewind_files", user_message_id: userMessageId, ...(dryRun ? { dry_run: true } : {}) });
    const result = object(response.response);
    const error = string(response.error) || string(result.error);
    if (/no file checkpoint|no checkpoint|no file changes|no changes to restore/i.test(error)) return { canRewind: true, filesChanged: [] };
    if (response.subtype !== "success") throw new ControlError("invalid", error || "Claude could not rewind files");
    const filesChanged = Array.isArray(result.filesChanged) ? result.filesChanged.filter((value): value is string => typeof value === "string") : undefined;
    const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
    return {
      canRewind: result.canRewind === true || !error && !filesChanged?.length,
      ...(error ? { error } : {}),
      ...(filesChanged ? { filesChanged } : {}),
      ...(count(result.insertions) !== undefined ? { insertions: count(result.insertions) } : {}),
      ...(count(result.deletions) !== undefined ? { deletions: count(result.deletions) } : {}),
      ...(count(result.skippedLinks) !== undefined ? { skippedLinks: count(result.skippedLinks) } : {}),
    };
  }

  /** Sends a control request and resolves with Claude's `control_response.response`. */
  private control(session: Session, request: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    const id = randomUUID();
    const controls = session.controls ??= new Map();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { controls.delete(id); reject(new ControlError("unavailable", `Claude ${string(request.subtype)} timed out`)); }, timeoutMs);
      timer.unref();
      controls.set(id, { resolve, reject, timer });
      this.write(session, { type: "control_request", request_id: id, request }).catch(error => { clearTimeout(timer); controls.delete(id); reject(error); });
    });
  }
  private rejectControls(session: Session, error: string): void {
    for (const pending of session.controls?.values() ?? []) { clearTimeout(pending.timer); pending.reject(new ControlError("unavailable", error)); }
    session.controls?.clear();
  }

  async interrupt(nativeId: string): Promise<void> {
    const session = this.session(nativeId);
    if (!(session.busy || session.autonomous) || !session.child) throw new ControlError("not_found", "No running Claude turn");
    session.interrupted = true;
    // Native interrupt retains unread stdin messages, which could otherwise run after cancellation.
    if (session.steered) {
      const child = session.child;
      session.child = undefined;
      session.terminating = terminate(child);
      await session.terminating;
      session.terminating = undefined;
      this.rejectControls(session, "Claude turn interrupted");
      this.finish(session, { outcome: "interrupted" });
      return;
    }
    await this.write(session, { type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } });
  }

  async close(nativeId: string): Promise<void> {
    const terminal = this.owns(nativeId) ? undefined : await this.options.refreshTerminal?.(nativeId);
    if (terminal?.state === "open") throw new ControlError("terminal_open", "Terminal still holds this session");
    const session = this.sessions.get(nativeId);
    if (!session) {
      if (this.owns(nativeId)) return;
      throw new ControlError("not_controllable", "Claude session is not held by the hub");
    }
    if ((session.busy || session.autonomous) && session.child && !session.interrupted) await this.interrupt(nativeId);
    await (session.releasing ??= this.release(session));
  }

  private async release(session: Session): Promise<void> {
    session.restarting = true;
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    if (session.initializing) {
      clearTimeout(session.initializing.timer);
      session.initializing.reject(new ControlError("unavailable", "Claude session closed"));
      session.initializing = undefined;
    }
    const child = session.child;
    session.child = undefined;
    if (child) await terminate(child);
    await session.terminating;
    this.rejectControls(session, "Claude session closed");
    this.finish(session, { outcome: "interrupted" });
    clearTimeout(session.idleTimer);
    this.cancelApprovals(session);
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
    this.changed(session, session.status ?? "idle");
  }

  async respond(nativeId: string, requestId: string, decision: ApprovalDecision, answers?: ApprovalAnswers, notes?: ApprovalAnswers): Promise<void> {
    const session = this.session(nativeId);
    const approval = session.approvals.get(requestId);
    if (!approval) throw new ControlError("not_found", "Approval request is no longer pending");
    if (!approval.meta.options.includes(decision)) throw new ControlError("invalid", "Decision is not supported by this request");
    const questions = approval.meta.questions;
    let input = approval.input;
    let chosen: ApprovalAnswers | undefined;
    let annotations: Record<string, { notes: string }> | undefined;
    if (questions && decision === "accept") {
      // AskUserQuestion reads the user's choices from updatedInput.answers, keyed by question text.
      chosen = Object.create(null) as ApprovalAnswers;
      annotations = Object.create(null) as Record<string, { notes: string }>;
      for (const { id, question } of questions) {
        const value = answers?.[id ?? question]?.trim() ?? answers?.[question]?.trim();
        if (!value) throw new ControlError("invalid", `Missing answer for question: ${question}`);
        chosen[question] = value;
        const note = notes?.[id ?? question]?.trim() ?? notes?.[question]?.trim();
        if (note) annotations[question] = { notes: note };
      }
      input = { ...object(approval.input), answers: chosen, ...(Object.keys(annotations).length ? { annotations } : {}) };
    }
    const declined = questions ? "User declined to answer the questions" : "Declined by user";
    const response = decision === "accept" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: decision === "cancel" ? "Cancelled by user" : declined, ...(decision === "cancel" ? { interrupt: true } : {}) };
    const interrupted = session.interrupted;
    if (decision === "cancel") session.interrupted = true;
    session.approvals.delete(requestId);
    if (decision === "cancel" && session.steered) {
      await this.interrupt(nativeId);
      this.options.approvalResolved?.(session.id, requestId, decision);
      return;
    }
    try { await this.write(session, { type: "control_response", response: { subtype: "success", request_id: requestId, response } }); }
    catch (error) { session.interrupted = interrupted; session.approvals.set(requestId, approval); throw error; }
    const chosenNotes = annotations && Object.keys(annotations).length ? Object.fromEntries(Object.entries(annotations).map(([question, value]) => [question, value.notes])) : undefined;
    this.options.approvalResolved?.(session.id, requestId, decision, chosen, chosenNotes);
    this.changed(session, session.approvals.size ? "waiting_approval" : "running");
  }

  async stop(): Promise<void> {
    const terminations: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      clearTimeout(session.idleTimer);
      clearTimeout(session.inputResultTimer);
      session.busy = false;
      session.autonomous = false;
      session.turnId = undefined;
      session.pendingInputs = undefined;
      session.pendingResult = undefined;
      if (session.initializing) { clearTimeout(session.initializing.timer); session.initializing.reject(new ControlError("unavailable", "Claude control stopped")); session.initializing = undefined; }
      const child = session.child; session.child = undefined;
      this.rejectControls(session, "Claude control stopped");
      session.completion?.resolve({ outcome: "interrupted", error: "Claude control stopped" }); session.completion = undefined;
      if (child) terminations.push(terminate(child));
      if (session.terminating) terminations.push(session.terminating);
    }
    this.sessions.clear(); this.started.clear();
    await Promise.all(terminations);
  }

  private async spawn(session: Session, resume: boolean): Promise<void> {
    if (resume && session.codeMode === undefined) {
      session.codeMode = await transcriptCodeMode(this.options.lookup?.(session.id)?.transcriptPath, session.id);
      if (this.sessions.get(session.id) !== session) throw new ControlError("unavailable", "Claude control stopped");
    }
    const request = session.request;
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio", ...(resume ? ["--resume", session.id] : ["--session-id", session.id]), ...(request.model ? ["--model", request.model] : []), ...(request.effort ? ["--effort", request.effort] : []), ...(request.permissionMode ? ["--permission-mode", request.permissionMode] : [])];
    args.push("--include-partial-messages", "--include-hook-events");
    const codeModeEnv: Record<string, string> = session.codeMode ? { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } : {};
    // The installed hub hook inherits this spool override. Its payload has no PID,
    // so resumed child hooks must stay out of the original terminal's hook stream.
    const discardSpool = process.platform === "win32" ? "NUL" : "/dev/null";
    // Older deployed hooks still read the legacy variable until bin is redeployed.
    const inlineSettings = { env: { ...codeModeEnv, AGENTHUB_CLAUDE_SPOOL: discardSpool, WHEELHOUSE_CLAUDE_SPOOL: discardSpool, AGENT_HUB_CLAUDE_SPOOL: discardSpool } };
    let settings: Record<string, unknown> = inlineSettings;
    if (request.profile === "deepseek") {
      try {
        const profileSettings: unknown = JSON.parse(await readFile(this.options.deepseekSettingsFile ?? join(homedir(), ".claude", "delegate", "deepseek-settings.json"), "utf8"));
        if (!profileSettings || typeof profileSettings !== "object" || Array.isArray(profileSettings)) throw new Error("Invalid settings object");
        const configured = profileSettings as Record<string, unknown>;
        const profileEnv = configured.env === undefined ? {} : configured.env;
        if (!profileEnv || typeof profileEnv !== "object" || Array.isArray(profileEnv)) throw new Error("Invalid settings env");
        settings = { ...configured, ...inlineSettings, env: { ...profileEnv, ...inlineSettings.env,
          ...(request.effort ? { CLAUDE_CODE_EFFORT_LEVEL: request.effort } : {}) } };
      } catch {
        throw new ControlError("unavailable", "DeepSeek profile is not configured; run sync-agent-config.ps1 in agent-config");
      }
    }
    args.push("--settings", JSON.stringify(settings));
    const child = this.options.launch ? this.options.launch(args, request.cwd, { ...codeModeEnv, ...checkpointEnv }) : launchClaude(this.options.command ?? "claude", args, request.cwd, { ...claudeEnvironment(), ...codeModeEnv, ...checkpointEnv });
    this.children.add(child);
    session.backgroundTasks.clear(); session.taskCalls.clear();
    session.child = child; session.buffer = ""; session.stderr = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { if (session.child === child) this.read(session, String(chunk)); });
    child.stderr.on("data", chunk => { session.stderr = (session.stderr + String(chunk)).slice(-8000); });
    child.stdin.on("error", () => {});
    const closed = (error: string) => {
      this.children.delete(child);
      if (session.child !== child) return;
      session.child = undefined;
      clearTimeout(session.idleTimer);
      session.backgroundTasks.clear(); session.taskCalls.clear();
      this.rejectControls(session, error);
      if (session.initializing) { clearTimeout(session.initializing.timer); session.initializing.reject(new ControlError("unavailable", error)); session.initializing = undefined; }
      // Classify like a failed result so auth or argument errors are not retried.
      if (session.busy || session.autonomous) this.finish(session, session.interrupted ? { outcome: "interrupted", error } : claudeTurnResult({ subtype: "error_process_exit", is_error: true, errors: [error] }));
      else this.changed(session, session.status ?? "idle");
    };
    child.on("error", error => closed(error.message));
    child.on("close", code => closed(session.stderr.trim() || `Claude process exited (${code})`));
    try {
      await new Promise<void>((resolve, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => reject(new ControlError("unavailable", "Claude initialize timed out")), 10_000);
        timer.unref(); session.initializing = { id, resolve, reject, timer };
        void this.write(session, { type: "control_request", request_id: id, request: { subtype: "initialize", hooks: {} } }).catch(reject);
      });
    } catch (error) {
      if (session.child === child) { session.child = undefined; await terminate(child); this.changed(session, session.status ?? "idle"); }
      throw error;
    } finally {
      if (session.initializing) clearTimeout(session.initializing.timer);
      session.initializing = undefined;
    }
  }

  private read(session: Session, chunk: string): void {
    session.buffer += chunk;
    for (;;) {
      const index = session.buffer.indexOf("\n");
      if (index < 0) break;
      const line = session.buffer.slice(0, index); session.buffer = session.buffer.slice(index + 1);
      let message: Record<string, unknown>;
      try { message = object(JSON.parse(line)); } catch { continue; }
      this.message(session, message);
    }
  }
  private message(session: Session, message: Record<string, unknown>): void {
    this.trackPromptHooks(session, message);
    this.trackBackgroundTasks(session, message);
    // Each main turn emits init, including task-triggered turns with no hub request.
    // Subagent assistant messages carry parent_tool_use_id and do not start a main turn.
    const mainTurn = message.type === "system" && message.subtype === "init" || !message.parent_tool_use_id &&
      (message.type === "assistant" || message.type === "stream_event" && object(message.event).type === "message_start");
    if (mainTurn) clearTimeout(session.inputResultTimer);
    // Long turns consume quota before their result, so output refreshes the limits too.
    if (message.type === "assistant") this.refreshLimits(session);
    if (mainTurn && !session.busy && !session.autonomous) {
      clearTimeout(session.idleTimer);
      session.autonomous = true; session.interrupted = false;
      session.turnId = randomUUID();
      session.pendingInputs = new Map();
      session.steered = false;
      this.options.turnStarted?.(session.id, new Date().toISOString());
      this.changed(session, "running");
    }
    const active = session.busy || session.autonomous;
    if (message.type === "system" && message.subtype === "status") {
      // Compaction runs a model call of its own; "compacting" spans it, and compact_result ends it.
      if (message.status === "compacting" && active) this.changed(session, "compacting", undefined, { status: "running" });
      if (message.status === null && "compact_result" in message && active) {
        session.compactError = message.compact_result === "success" ? undefined : string(message.compact_error) || `Compaction ${string(message.compact_result) || "failed"}`;
        if (session.compact && !session.autonomous) session.compact = message.compact_result === "success" ? "success" : "failed";
        // A compaction failure leaves the session usable; return to running so the agent can keep working.
        this.changed(session, "running", undefined, { status: message.compact_result === "success" ? "completed" : "failed" });
      }
    }
    if (message.type === "system" && message.subtype === "compact_boundary" && active) {
      // A boundary confirms compaction when compact_result is absent.
      if (session.compact && !session.autonomous) session.compact = "success";
      session.compactError = undefined;
      this.changed(session, "running", undefined, { status: "completed", metadata: compactionMetadata(message) });
    }
    if (message.type === "system" && message.subtype === "init") {      if (Array.isArray(message.slash_commands)) session.commands = message.slash_commands.filter((value): value is string => typeof value === "string");
      session.effective = { ...session.effective, ...(string(message.model) ? { model: string(message.model) } : {}),
        ...(permissionMode(message.permissionMode) ? { permissionMode: permissionMode(message.permissionMode) } : {}) };
    }
    if (message.type === "control_response") {
      const response = object(message.response), pending = session.initializing;
      const control = session.controls?.get(string(response.request_id));
      if (control) {
        clearTimeout(control.timer); session.controls!.delete(string(response.request_id));
        control.resolve(response);
        return;
      }
      const commands = object(response.response).slash_commands;
      if (Array.isArray(commands)) session.commands = commands.filter((value): value is string => typeof value === "string");
      if (!pending || pending.id !== response.request_id) return;
      const mode = permissionMode(object(response.response).current_permission_mode);
      if (mode) session.effective = { ...session.effective, permissionMode: mode };
      clearTimeout(pending.timer); session.initializing = undefined;
      if (response.subtype === "success") pending.resolve();
      else pending.reject(new ControlError("unavailable", string(response.error) || "Claude initialize failed"));
    } else if (message.type === "control_request") {
      const request = object(message.request), requestId = string(message.request_id);
      if (request.subtype !== "can_use_tool" || !requestId) return;
      const questions = request.tool_name === "AskUserQuestion" ? askQuestions(request.input) : undefined;
      // 发起询问的 hook（如 guard）会提供 decision_reason；优先显示它，让卡片说明为什么需要审批。
      const reason = string(request.decision_reason).trim();
      const subject = string(request.description) || approvalSummary(request);
      const text = questions ? questions.map(value => value.question).join("\n") : reason ? `${reason} | ${subject}` : subject;
      const meta: PendingApproval = { requestId, text, details: JSON.stringify(request, null, 2), callId: string(request.tool_use_id) || undefined, options: ["accept", "decline", "cancel"], ...(questions ? { questions } : {}), at: new Date().toISOString() };
      session.approvals.set(requestId, { meta, input: request.input });
      this.options.approval?.(session.id, meta); this.changed(session, "waiting_approval");
    } else if (message.type === "control_cancel_request") {
      const requestId = string(message.request_id);
      if (session.approvals.delete(requestId)) this.options.approvalResolved?.(session.id, requestId, "cancel");
      this.changed(session, session.approvals.size ? "waiting_approval" : "running");
    } else if (message.type === "result") {
      const model = session.effective?.model ?? undefined, window = resultContextWindow(message, model);
      if (window || model) this.options.usage?.(session.id, { ...(model ? { model } : {}), ...(window ? { contextWindow: window } : {}) });
      this.refreshLimits(session, true);
      let result = claudeTurnResult(message, session.interrupted);
      let ids = Array.isArray(message.user_message_uuids) ? message.user_message_uuids.filter((id): id is string => typeof id === "string") : undefined;
      let lastId = string(message.user_message_uuid);
      // Blocked queued commands may omit UUIDs. Their native lifecycle identifies the input that ran the hook.
      if (!ids?.length && !lastId && session.activeInputId && session.blockedInputs?.has(session.activeInputId)) {
        lastId = session.activeInputId;
        ids = [lastId];
      }
      const hookReason = session.blockedInputs?.get(lastId || ids?.at(-1) || "");
      if (hookReason && result.outcome === "completed") result = { ...result, finalText: hookReason };
      const answersInput = !!session.pendingInputs && (ids?.some(id => session.pendingInputs!.has(id)) || session.pendingInputs.has(lastId));
      const autonomous = !answersInput && (session.autonomous || object(message.origin).kind === "task-notification");
      if (!session.interrupted && !(autonomous && session.busy) && session.pendingInputs?.size) {
        // 较旧的 CLI 不发送生命周期消息，因此结果就是输入被消费的第一个信号。
        if (ids) for (const id of ids) { this.consumeInput(session, id); session.pendingInputs.delete(id); }
        else if (lastId && session.pendingInputs.has(lastId)) {
          // Older CLIs report only the last message when several inputs share a response.
          const priority = session.pendingInputs.get(lastId)?.priority;
          for (const [id, input] of session.pendingInputs) {
            if (input.priority !== "later" || priority === "later") { this.consumeInput(session, id); session.pendingInputs.delete(id); }
            if (id === lastId) break;
          }
        } else if (!session.steered) session.pendingInputs.clear();
        else if (!lastId && !autonomous) {
          void this.failPendingInputs(session, "Claude result omitted input message identifiers");
          return;
        }
        if (session.pendingInputs.size) {
          session.pendingResult = result;
          this.cancelApprovals(session);
          this.changed(session, "running");
          clearTimeout(session.inputResultTimer);
          // A UserPromptSubmit hook can drop a mid-turn message without emitting its own result.
          session.inputResultTimer = setTimeout(() => { void this.failPendingInputs(session, "Claude did not return a result for queued input"); }, 60_000);
          session.inputResultTimer.unref();
          return;
        }
      }
      this.finish(session, result, autonomous);
    }
  }
  private trackPromptHooks(session: Session, message: Record<string, unknown>): void {
    if (message.type === "command_lifecycle") {
      const id = string(message.command_uuid);
      if (message.state === "started" && session.pendingInputs?.has(id)) {
        session.activeInputId = id;
        this.consumeInput(session, id);
      }
      if (message.state === "completed") {
        const reason = session.blockedInputs?.get(id);
        session.blockedInputs?.delete(id);
        if (reason && session.pendingInputs?.delete(id) && !session.pendingInputs.size) {
          // Completion without a result is possible when a hook consumes queued input during another turn.
          if (session.pendingResult) this.finish(session, { outcome: "completed", finalText: reason });
          else if (session.busy && !session.autonomous && session.turnId === id) this.finish(session, { outcome: "completed", finalText: reason });
        }
        if (session.activeInputId === id) session.activeInputId = undefined;
      }
      return;
    }
    if (message.type !== "system" || message.hook_event !== "UserPromptSubmit" && message.subtype !== "informational") return;
    const hookId = string(message.hook_id);
    if (message.subtype === "hook_started" && hookId) {
      const id = session.activeInputId ?? (!session.autonomous && session.pendingInputs?.size === 1 ? session.pendingInputs.keys().next().value : undefined);
      if (id) (session.hookInputs ??= new Map()).set(hookId, id);
      return;
    }
    const hookInputId = session.hookInputs?.get(hookId);
    if (message.subtype === "hook_response") session.hookInputs?.delete(hookId);
    const reply = promptHookReply(message);
    if (!reply) return;
    const submitted = message.subtype === "informational" ? this.hookInput(session.id, reply.prompt) : undefined;
    const id = submitted?.uuid ?? (reply.prompt === undefined ? hookInputId ?? session.activeInputId ??
      (!session.autonomous && session.pendingInputs?.size === 1 ? session.pendingInputs.keys().next().value : undefined) : undefined);
    const input = id ? session.pendingInputs?.get(id) : undefined;
    if (id && input) (session.blockedInputs ??= new Map()).set(id, reply.text);
    // The informational UUID is retained in the transcript, whereas hook_response is stream-only.
    if (message.subtype === "informational") this.options.hookReply?.(session.id, reply, id && input ? { uuid: id, content: input.content } : undefined);
  }
  private limitsRequestedAt = 0;
  private refreshLimits(session: Session, turnEnded = false): void {
    if (session.request.profile === "deepseek" || !this.options.limits || !session.child || !turnEnded && Date.now() - this.limitsRequestedAt < 5_000) return;
    this.limitsRequestedAt = Date.now();
    // Older CLIs reject the request; the statusline report remains their only source.
    void this.control(session, { subtype: "get_usage" }, 10_000).then(response => {
      const rateLimits = object(object(response.response).rate_limits);
      if (Object.keys(rateLimits).length) this.options.limits?.(rateLimits);
    }).catch(() => {});
  }
  /** Stream messages describe only this child's tasks; resumed transcript tasks cannot pin a new process. */
  private trackBackgroundTasks(session: Session, message: Record<string, unknown>): void {
    const started: string[] = [], ended: string[] = [];
    if (message.type === "system") {
      const id = string(message.task_id);
      if (message.subtype === "task_started" && message.is_backgrounded === true) started.push(id);
      const status = message.subtype === "task_notification" ? message.status : message.subtype === "task_updated" ? object(message.patch).status : undefined;
      if (terminalTaskStatuses.has(string(status))) ended.push(id);
      if (message.subtype === "background_tasks_changed" && Array.isArray(message.tasks)) {
        started.push(...message.tasks.map(task => string(object(task).task_id)).filter(Boolean));
        const live = new Set(started);
        for (const task of session.backgroundTasks.keys()) if (!live.has(task)) ended.push(task);
      }
    }
    const content = object(message.message).content;
    const blocks = Array.isArray(content) ? content.map(object) : [];
    if (message.type === "assistant") for (const block of blocks) {
      if (block.type !== "tool_use" || !string(block.id)) continue;
      const name = string(block.name), input = object(block.input);
      if (["Bash", "PowerShell", "Task", "Agent"].includes(name)) session.taskCalls.set(string(block.id), { kind: name === "Bash" || name === "PowerShell" ? "shell" : "subagent" });
      if (name === "TaskStop" || name === "KillShell") session.taskCalls.set(string(block.id), { stopId: string(input.task_id) || string(input.shell_id) });
    }
    if (message.type === "user") {
      for (const block of blocks) {
        if (block.type !== "tool_result") continue;
        const call = session.taskCalls.get(string(block.tool_use_id));
        session.taskCalls.delete(string(block.tool_use_id));
        if (block.is_error !== true) {
          if (call?.stopId) ended.push(call.stopId);
          // stream-json uses snake case, while transcript records use toolUseResult.
          const launch = taskLaunch({ toolUseResult: message.tool_use_result }, block.content, call?.kind);
          if (launch.background && launch.taskId) started.push(launch.taskId);
        }
        ended.push(...taskNotifications(textContent(block.content)).map(task => task.taskId));
      }
      ended.push(...taskNotifications(textContent(content)).map(task => task.taskId));
    }
    let changed = false;
    for (const id of started) if (id && !session.backgroundTasks.has(id)) {
      session.backgroundTasks.set(id, Date.now() + backgroundTaskMaxMs);
      changed = true;
    }
    for (const id of ended) if (session.backgroundTasks.delete(id)) changed = true;
    if (changed && !session.busy && !session.autonomous) this.idle(session);
  }
  private write(session: Session, message: unknown): Promise<void> {
    const child = session.child;
    if (!child || child.stdin.destroyed) return Promise.reject(new ControlError("unavailable", "Claude process is unavailable"));
    return new Promise((resolve, reject) => child.stdin.write(JSON.stringify(message) + "\n", error => error ? reject(new ControlError("unavailable", error.message)) : resolve()));
  }
  private async failPendingInputs(session: Session, error: string): Promise<void> {
    clearTimeout(session.inputResultTimer);
    const child = session.child;
    session.child = undefined;
    if (child) {
      session.restarting = true;
      session.terminating = terminate(child);
      await session.terminating;
      session.terminating = undefined;
      session.restarting = false;
    }
    this.rejectControls(session, error);
    this.finish(session, { outcome: "failed", error });
  }
  private finish(session: Session, result: TurnResult, autonomous = false): void {
    if (!session.busy && !session.autonomous && !autonomous) return;
    // A user message can be queued just before the autonomous init reaches us.
    // Its promise and /compact state belong to the later user result.
    if (autonomous && session.busy) {
      session.autonomous = false;
      session.interrupted = false;
      this.cancelApprovals(session);
      if (session.compact) session.compact = "pending";
      this.changed(session, "running");
      return;
    }
    const compact = session.compact;
    session.compact = undefined;
    if (compact && result.outcome !== "interrupted") {
      // Local commands can end with result:success/is_error:false even when compaction failed.
      if (compact !== "success" || result.outcome === "failed") {
        const error = (compact === "failed" ? session.compactError : result.error)
          || result.finalText?.trim() || (compact === "pending" ? "Claude did not confirm compaction" : "Claude compaction failed");
        session.compactError = error;
        // JobRunner retries transient failures with a normal continuation prompt, which cannot retry /compact.
        result = { ...result, outcome: "failed", error, transient: false };
      } else session.compactError = undefined;
    }
    session.busy = false;
    session.autonomous = false;
    clearTimeout(session.inputResultTimer);
    session.inputResultTimer = undefined;
    session.turnId = undefined;
    session.pendingInputs = undefined;
    session.activeInputId = undefined;
    session.hookInputs = undefined;
    session.blockedInputs = undefined;
    session.pendingResult = undefined;
    session.steered = false;
    this.cancelApprovals(session);
    const completion = session.completion; session.completion = undefined;
    this.changed(session, !compact && result.outcome === "failed" ? "error" : "idle", compact ? undefined : result,
      compact || session.status === "compacting" ? { status: result.outcome === "interrupted" ? "killed" : result.outcome === "failed" ? "failed" : "completed" } : undefined);
    completion?.resolve(result); this.idle(session);
  }
  private cancelApprovals(session: Session): void {
    for (const requestId of session.approvals.keys()) this.options.approvalResolved?.(session.id, requestId, "cancel");
    session.approvals.clear();
  }

  private idle(session: Session): void {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    if (session.busy || session.autonomous || session.restarting || session.rewinding || session.releasing || !session.child) return;
    let delay = this.idleMs;
    for (const expiresAt of session.backgroundTasks.values()) delay = Math.max(delay, expiresAt - Date.now());
    session.idleTimer = setTimeout(() => {
      if (session.busy || session.autonomous || session.restarting || session.rewinding || this.sessions.get(session.id) !== session) return;
      void (session.releasing ??= this.release(session));
    }, delay);
    session.idleTimer.unref();
  }
}
