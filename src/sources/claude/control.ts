import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { randomUUID } from "node:crypto";
import { ControlError } from "../../model/index.ts";
import type { ApprovalAnswers, ApprovalDecision, ApprovalQuestion, ControlSettings, ControlStartRequest, PendingApproval, RewindFilesResult, SessionAction, SessionStatus, SourceControl, TerminalState, TurnHandle, TurnPolicy, TurnResult } from "../../model/index.ts";
import { claudeInput, controlSettings } from "../../core/inputs.ts";
import { permissionMode } from "./settings.ts";
import { readBatch } from "./tail.ts";

interface Approval { meta: PendingApproval; input: unknown }
interface Session {
  id: string;
  request: ControlStartRequest;
  child?: ChildProcessWithoutNullStreams;
  initializing?: { id: string; resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
  busy: boolean;
  interrupted: boolean;
  resolve?: (result: TurnResult) => void;
  approvals: Map<string, Approval>;
  idleTimer?: ReturnType<typeof setTimeout>;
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

export interface ClaudeControlOptions {
  command?: string;
  idleMinutes?: number;
  /** Alternate process launcher for embedding and deterministic protocol tests. */
  launch?: (args: string[], cwd: string, env: Record<string, string>) => ChildProcessWithoutNullStreams;
  changed?: (nativeId: string, request: ControlStartRequest, status: "running" | "compacting" | "idle" | "waiting_approval" | "error", compactError?: string) => void;
  approval?: (nativeId: string, approval: PendingApproval) => void;
  /** An approval left the pending list; decision is absent when Claude withdrew the request. */
  approvalResolved?: (nativeId: string, requestId: string, decision?: ApprovalDecision) => void;
  /** Model and context window from a stream-json `result`; `claude -p` never runs the statusLine command. */
  usage?: (nativeId: string, usage: { model?: string; contextWindow?: number }) => void;
  lookup?: (nativeId: string) => { cwd?: string; status?: SessionStatus; transcriptPath?: string; controlSettings?: ControlSettings } | undefined;
  refreshTerminal?: (nativeId: string) => Promise<TerminalState | undefined>;
}

function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function string(value: unknown): string { return typeof value === "string" ? value : ""; }

/** `result.modelUsage[model].contextWindow` of the main model: the init model when listed, else the model with the most input. */
export function resultContextWindow(message: Record<string, unknown>, model?: string): number | undefined {
  const usage = object(message.modelUsage);
  const window = (entry: Record<string, unknown>) => typeof entry.contextWindow === "number" && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0 ? Math.round(entry.contextWindow) : undefined;
  if (model && window(object(usage[model]))) return window(object(usage[model]));
  const input = (entry: Record<string, unknown>) => ["inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"].reduce((total, key) => total + (typeof entry[key] === "number" ? entry[key] as number : 0), 0);
  const main = Object.values(usage).map(object).filter(entry => window(entry)).sort((a, b) => input(b) - input(a))[0];
  return main ? window(main) : undefined;
}

/** Questions of an AskUserQuestion tool input; undefined when the input carries none. */
function askQuestions(input: unknown): ApprovalQuestion[] | undefined {
  const list = object(input).questions;
  if (!Array.isArray(list)) return undefined;
  const questions = list.map(object).filter(value => string(value.question)).map(value => ({
    question: string(value.question),
    ...(string(value.header) ? { header: string(value.header) } : {}),
    ...(value.multiSelect === true ? { multiSelect: true } : {}),
    options: (Array.isArray(value.options) ? value.options : []).map(object).filter(option => string(option.label))
      .map(option => ({ label: string(option.label), ...(string(option.description) ? { description: string(option.description) } : {}) })),
  }));
  return questions.length ? questions : undefined;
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
  if (process.platform === "win32" && child.pid) {
    await new Promise<void>(resolve => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => { child.kill(); resolve(); }));
  } else child.kill();
}

export class ClaudeControl implements SourceControl {
  commands?: SourceControl["commands"];
  models?: SourceControl["models"];
  defaults?: SourceControl["defaults"];
  defaultModel?: SourceControl["defaultModel"];
  private readonly options: ClaudeControlOptions;
  private idleMs = 30 * 60_000;
  private readonly sessions = new Map<string, Session>();
  private readonly started = new Map<string, ControlStartRequest>();
  private readonly children = new Set<ChildProcessWithoutNullStreams>();

  constructor(options: ClaudeControlOptions = {}) { this.options = options; this.configure({ idleMinutes: options.idleMinutes ?? 30 }); }
  configure(settings: { idleMinutes: number }): void {
    if (!Number.isFinite(settings.idleMinutes) || settings.idleMinutes <= 0) throw new ControlError("invalid", "Claude idleMinutes must be positive");
    this.idleMs = settings.idleMinutes * 60_000;
    for (const session of this.sessions.values()) if (!session.busy) this.idle(session);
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
  private changed(session: Session, status: "running" | "compacting" | "idle" | "waiting_approval" | "error"): void {
    session.status = status;
    this.options.changed?.(session.id, session.request, status, session.compactError);
  }

  async start(request: ControlStartRequest): Promise<TurnHandle> {
    if (!request.cwd?.trim() || !request.prompt?.trim() && !request.items?.length) throw new ControlError("invalid", "cwd and prompt or items are required");
    const session: Session = { id: randomUUID(), request: { ...request }, busy: false, interrupted: false, approvals: new Map(), buffer: "", stderr: "" };
    this.sessions.set(session.id, session);
    this.started.set(session.id, session.request);
    try { return await this.begin(session, request.prompt, false); }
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
    if (session.busy || session.restarting || session.rewinding) throw new ControlError("busy", "Claude turn is already running");
    const settings = controlSettings(policy);
    const next = { ...session.request, ...settings, items: policy.items };
    const changed = ["model", "effort", "permissionMode"].some(key => next[key as keyof ControlStartRequest] !== session!.request[key as keyof ControlStartRequest]);
    if (changed && session.child) {
      const child = session.child;
      session.child = undefined;
      session.restarting = true;
      try { await terminate(child); } finally { session.restarting = false; }
    }
    session.request = next;
    if (this.owns(nativeId)) this.started.set(nativeId, next);
    return this.begin(session, text, true);
  }

  private async begin(session: Session, text: string, resume: boolean): Promise<TurnHandle> {
    if (!text?.trim() && !session.request.items?.length) throw new ControlError("invalid", "prompt or items are required");
    if (session.busy) throw new ControlError("busy", "Claude turn is already running");
    session.busy = true; session.interrupted = false; clearTimeout(session.idleTimer);
    try {
      const content = await claudeInput(text, session.request.items);
      session.compact = typeof content === "string" && /^\/compact(?:\s|$)/.test(content.trim()) ? "pending" : undefined;
      if (!session.child) await this.spawn(session, resume);
      this.changed(session, "running");
      const done = new Promise<TurnResult>(resolve => { session.resolve = resolve; });
      await this.write(session, { type: "user", session_id: session.id, message: { role: "user", content }, parent_tool_use_id: null });
      return { nativeId: session.id, done };
    } catch (error) {
      session.busy = false;
      session.resolve = undefined;
      if (session.compact) {
        session.compact = undefined;
        session.compactError = error instanceof Error ? error.message : String(error);
        this.changed(session, "idle");
      }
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
    const session: Session = { id: nativeId, request: { cwd: meta.cwd, prompt, ...controlSettings(this.started.get(nativeId) ?? {}), ...("controlSettings" in meta ? meta.controlSettings : {}) }, busy: false, interrupted: false, approvals: new Map(), buffer: "", stderr: "" };
    // Releasing a process reports its status again; keep a failed session failed until a turn runs.
    if ("status" in meta && (meta.status === "idle" || meta.status === "error")) session.status = meta.status;
    this.sessions.set(nativeId, session);
    return session;
  }

  /** `rewind` restores the files Claude edited since the given user message; args are `{ userMessageId, dryRun? }`. */
  async action(nativeId: string, action: SessionAction, args?: unknown): Promise<{ rewind: RewindFilesResult }> {
    if (action !== "rewind") throw new ControlError("invalid", "Unsupported session action");
    const body = object(args);
    const userMessageId = string(body.userMessageId);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userMessageId)) throw new ControlError("invalid", "rewind requires a user message UUID");
    if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") throw new ControlError("invalid", "dryRun must be a boolean");
    return { rewind: await this.rewindFiles(nativeId, userMessageId, body.dryRun === true) };
  }

  private async rewindFiles(nativeId: string, userMessageId: string, dryRun: boolean): Promise<RewindFilesResult> {
    if (!this.owns(nativeId)) {
      const terminal = await this.options.refreshTerminal?.(nativeId);
      if (terminal?.state === "open") throw new ControlError("terminal_open", "Terminal still holds this session");
    }
    let session = this.held(nativeId, "");
    if (session.releasing) { await session.releasing; session = this.held(nativeId, ""); }
    if (session.busy || session.restarting || session.rewinding) throw new ControlError("busy", "Claude turn is already running");
    // A process started only for the rewind is not left running: the session stays as closed as it was.
    const loaded = !!session.child;
    session.rewinding = true;
    clearTimeout(session.idleTimer);
    try {
      if (!session.child) await this.spawn(session, true);
      const response = await this.control(session, { subtype: "rewind_files", user_message_id: userMessageId, ...(dryRun ? { dry_run: true } : {}) });
      if (response.subtype !== "success") throw new ControlError("invalid", string(response.error) || "Claude could not rewind files");
      const result = object(response.response);
      const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
      return {
        canRewind: result.canRewind === true,
        ...(string(result.error) ? { error: string(result.error) } : {}),
        ...(Array.isArray(result.filesChanged) ? { filesChanged: result.filesChanged.filter((value): value is string => typeof value === "string") } : {}),
        ...(count(result.insertions) !== undefined ? { insertions: count(result.insertions) } : {}),
        ...(count(result.deletions) !== undefined ? { deletions: count(result.deletions) } : {}),
        ...(count(result.skippedLinks) !== undefined ? { skippedLinks: count(result.skippedLinks) } : {}),
      };
    } finally {
      session.rewinding = false;
      if (!loaded && this.sessions.get(nativeId) === session) await (session.releasing ??= this.release(session));
      else if (this.sessions.get(nativeId) === session) this.idle(session);
    }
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
    if (!session.busy || !session.child) throw new ControlError("not_found", "No running Claude turn");
    session.interrupted = true;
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
    if (session.busy && session.child && !session.interrupted) await this.interrupt(nativeId);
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
    this.rejectControls(session, "Claude session closed");
    this.finish(session, { outcome: "interrupted" });
    clearTimeout(session.idleTimer);
    session.approvals.clear();
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
    this.changed(session, session.status ?? "idle");
  }

  async respond(nativeId: string, requestId: string, decision: ApprovalDecision, answers?: ApprovalAnswers): Promise<void> {
    const session = this.session(nativeId);
    const approval = session.approvals.get(requestId);
    if (!approval) throw new ControlError("not_found", "Approval request is no longer pending");
    if (!approval.meta.options.includes(decision)) throw new ControlError("invalid", "Decision is not supported by this request");
    const questions = approval.meta.questions;
    let input = approval.input;
    if (questions && decision === "accept") {
      // AskUserQuestion reads the user's choices from updatedInput.answers, keyed by question text.
      const chosen: ApprovalAnswers = {};
      for (const { question } of questions) {
        const value = answers?.[question]?.trim();
        if (!value) throw new ControlError("invalid", `Missing answer for question: ${question}`);
        chosen[question] = value;
      }
      input = { ...object(approval.input), answers: chosen };
    }
    const declined = questions ? "User declined to answer the questions" : "Declined by user";
    const response = decision === "accept" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: decision === "cancel" ? "Cancelled by user" : declined, ...(decision === "cancel" ? { interrupt: true } : {}) };
    const interrupted = session.interrupted;
    if (decision === "cancel") session.interrupted = true;
    session.approvals.delete(requestId);
    try { await this.write(session, { type: "control_response", response: { subtype: "success", request_id: requestId, response } }); }
    catch (error) { session.interrupted = interrupted; session.approvals.set(requestId, approval); throw error; }
    this.options.approvalResolved?.(session.id, requestId, decision);
    this.changed(session, session.approvals.size ? "waiting_approval" : "running");
  }

  async stop(): Promise<void> {
    const children: ChildProcessWithoutNullStreams[] = [];
    for (const session of this.sessions.values()) {
      clearTimeout(session.idleTimer);
      if (session.initializing) { clearTimeout(session.initializing.timer); session.initializing.reject(new ControlError("unavailable", "Claude control stopped")); session.initializing = undefined; }
      const child = session.child; session.child = undefined;
      this.rejectControls(session, "Claude control stopped");
      session.resolve?.({ outcome: "interrupted", error: "Claude control stopped" }); session.resolve = undefined;
      if (child) children.push(child);
    }
    this.sessions.clear(); this.started.clear();
    await Promise.all(children.map(child => terminate(child)));
  }

  private async spawn(session: Session, resume: boolean): Promise<void> {
    if (resume && session.codeMode === undefined) {
      session.codeMode = await transcriptCodeMode(this.options.lookup?.(session.id)?.transcriptPath, session.id);
      if (this.sessions.get(session.id) !== session) throw new ControlError("unavailable", "Claude control stopped");
    }
    const request = session.request;
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio", ...(resume ? ["--resume", session.id] : ["--session-id", session.id]), ...(request.model ? ["--model", request.model] : []), ...(request.effort ? ["--effort", request.effort] : []), ...(request.permissionMode ? ["--permission-mode", request.permissionMode] : [])];
    const codeModeEnv: Record<string, string> = session.codeMode ? { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } : {};
    // The installed hub hook inherits this spool override. Its payload has no PID,
    // so resumed child hooks must stay out of the original terminal's hook stream.
    const discardSpool = process.platform === "win32" ? "NUL" : "/dev/null";
    // Older deployed hooks still read the legacy variable until bin is redeployed.
    args.push("--settings", JSON.stringify({ env: { ...codeModeEnv, AGENTHUB_CLAUDE_SPOOL: discardSpool, WHEELHOUSE_CLAUDE_SPOOL: discardSpool, AGENT_HUB_CLAUDE_SPOOL: discardSpool } }));
    const child = this.options.launch ? this.options.launch(args, request.cwd, { ...codeModeEnv, ...checkpointEnv }) : launchClaude(this.options.command ?? "claude", args, request.cwd, { ...process.env, ...codeModeEnv, ...checkpointEnv });
    this.children.add(child);
    session.child = child; session.buffer = ""; session.stderr = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { if (session.child === child) this.read(session, String(chunk)); });
    child.stderr.on("data", chunk => { session.stderr = (session.stderr + String(chunk)).slice(-8000); });
    child.stdin.on("error", () => {});
    const closed = (error: string) => {
      this.children.delete(child);
      if (session.child !== child) return;
      session.child = undefined;
      this.rejectControls(session, error);
      if (session.initializing) { clearTimeout(session.initializing.timer); session.initializing.reject(new ControlError("unavailable", error)); session.initializing = undefined; }
      // Classify like a failed result so auth or argument errors are not retried.
      if (session.resolve) this.finish(session, session.interrupted ? { outcome: "interrupted", error } : claudeTurnResult({ subtype: "error_process_exit", is_error: true, errors: [error] }));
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
    if (message.type === "system" && message.subtype === "status") {
      // Compaction runs a model call of its own; "compacting" spans it, and compact_result ends it.
      if (message.status === "compacting" && session.busy) this.changed(session, "compacting");
      if (message.status === null && "compact_result" in message && session.busy) {
        session.compactError = message.compact_result === "success" ? undefined : string(message.compact_error) || `Compaction ${string(message.compact_result) || "failed"}`;
        if (session.compact) session.compact = message.compact_result === "success" ? "success" : "failed";
        // A compaction failure leaves the session usable; return to running so the agent can keep working.
        this.changed(session, "running");
      }
    }
    if (message.type === "system" && message.subtype === "compact_boundary" && session.busy) {
      // A boundary confirms compaction when compact_result is absent.
      if (session.compact) session.compact = "success";
      session.compactError = undefined;
      this.changed(session, "running");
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
      const text = questions ? questions.map(value => value.question).join("\n") : string(request.description) || string(request.display_name) || string(request.tool_name) || "Claude tool permission";
      const meta: PendingApproval = { requestId, text, callId: string(request.tool_use_id) || undefined, options: ["accept", "decline", "cancel"], ...(questions ? { questions } : {}), at: new Date().toISOString() };
      session.approvals.set(requestId, { meta, input: request.input });
      this.options.approval?.(session.id, meta); this.changed(session, "waiting_approval");
    } else if (message.type === "control_cancel_request") {
      const requestId = string(message.request_id);
      if (session.approvals.delete(requestId)) this.options.approvalResolved?.(session.id, requestId);
      this.changed(session, session.approvals.size ? "waiting_approval" : "running");
    } else if (message.type === "result") {
      const model = session.effective?.model ?? undefined, window = resultContextWindow(message, model);
      if (window || model) this.options.usage?.(session.id, { ...(model ? { model } : {}), ...(window ? { contextWindow: window } : {}) });
      this.finish(session, claudeTurnResult(message, session.interrupted));
    }
  }
  private write(session: Session, message: unknown): Promise<void> {
    const child = session.child;
    if (!child || child.stdin.destroyed) return Promise.reject(new ControlError("unavailable", "Claude process is unavailable"));
    return new Promise((resolve, reject) => child.stdin.write(JSON.stringify(message) + "\n", error => error ? reject(new ControlError("unavailable", error.message)) : resolve()));
  }
  private finish(session: Session, result: TurnResult): void {
    if (!session.resolve) return;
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
    session.busy = false; session.approvals.clear();
    const resolve = session.resolve; session.resolve = undefined;
    this.changed(session, !compact && result.outcome === "failed" ? "error" : "idle");
    resolve(result); this.idle(session);
  }
  private idle(session: Session): void {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      void (session.releasing ??= this.release(session));
    }, this.idleMs);
    session.idleTimer.unref();
  }
}
