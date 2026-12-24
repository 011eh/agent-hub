import { ControlError, isApprovalPolicy, isSandboxMode } from "../../model/index.ts";
import type { ApprovalAnswers, ApprovalDecision, ApprovalPolicy, ComposerCommand, ComposerModel, ControlStartRequest, ForwardedInput, InputAdmission, InputItem, InputPromotion, PendingApproval, SessionGoal,SandboxMode, SessionAction, SessionMeta, SourceControl, TerminalState, TurnHandle, TurnPolicy, TurnResult } from "../../model/index.ts";
import { approvalQuestions } from "../../model/questions.ts";
import { randomUUID } from "node:crypto";
import { CodexObserver } from "./observer.ts";
import { clip, mapItem, object, promptHookReply, statusFrom, string, type JsonObject } from "./mapping.ts";
import type { JsonValue } from "./protocol/serde_json/JsonValue.ts";
import type { AdditionalNetworkPermissions } from "./protocol/v2/AdditionalNetworkPermissions.ts";
import type { FileChangeApprovalDecision } from "./protocol/v2/FileChangeApprovalDecision.ts";
import type { FileSystemAccessMode } from "./protocol/v2/FileSystemAccessMode.ts";
import type { McpServerElicitationAction } from "./protocol/v2/McpServerElicitationAction.ts";
import type { ThreadReadParams } from "./protocol/v2/ThreadReadParams.ts";
import type { ToolRequestUserInputAnswer } from "./protocol/v2/ToolRequestUserInputAnswer.ts";
import type { TurnInterruptParams } from "./protocol/v2/TurnInterruptParams.ts";
import type { TurnStatus } from "./protocol/v2/TurnStatus.ts";
import { codexInput, controlSettings, isPromptHookCommand } from "../../core/inputs.ts";
import { CodexInputQueue, UnsupportedCodexQueue } from "./input-queue.ts";

// Mirrors generated v2 ThreadStartParams, limited to fields sent by this driver.
type ThreadStartParams = { cwd?: string | null; model?: string | null; config?: { [key: string]: JsonValue | undefined } | null; approvalPolicy?: ApprovalPolicy | null; sandbox?: SandboxMode | null; ephemeral?: boolean | null };
// Mirrors generated v2 ThreadResumeParams, limited to fields sent by this driver.
type ThreadResumeParams = { threadId: string; excludeTurns?: boolean; approvalPolicy?: ApprovalPolicy | null; sandbox?: SandboxMode | null; model?: string | null; config?: { model_reasoning_effort: string | null } };
// Mirrors generated v2 SandboxPolicy variants selected by the dispatched sandbox modes.
type SandboxPolicy = { type: "dangerFullAccess" } | { type: "readOnly"; networkAccess: boolean } | {
  type: "workspaceWrite"; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean;
};
// Mirrors generated v2 TurnStartParams fields sent by this driver.
type TurnStartParams = { threadId: string; input: unknown[]; model?: string | null; effort?: string | null; approvalPolicy?: ApprovalPolicy | null; sandboxPolicy?: SandboxPolicy | null };
// Mirrors generated v2 TurnSteerParams fields sent by this driver.
type TurnSteerParams = { threadId: string; input: unknown[]; expectedTurnId: string };
// Mirrors generated v2 ThreadItem, limited to discriminators and message text inspected by this driver.
type ThreadItem = { type: "agentMessage" | "plan"; text: string } | {
  type: "userMessage" | "hookPrompt" | "functionCallOutput" | "reasoning" | "commandExecution" | "fileChange" | "mcpToolCall" | "dynamicToolCall" | "collabAgentToolCall" | "subAgentActivity" | "webSearch" | "imageView" | "sleep" | "imageGeneration" | "enteredReviewMode" | "exitedReviewMode" | "contextCompaction";
};
// Mirrors generated v2 TurnError, retaining CodexErrorInfo's open string and object variants.
type TurnError = { message: string; codexErrorInfo: string | Record<string, unknown> | null };
// Mirrors generated v2 Turn, limited to fields classified or rendered by this driver.
type Turn = { status: TurnStatus; items: ThreadItem[]; error: TurnError | null };
// Mirrors generated v2 CommandExecutionRequestApprovalResponse and its CommandExecutionApprovalDecision values.
type CommandExecutionRequestApprovalResponse = {
  decision: "accept" | "acceptForSession" | { acceptWithExecpolicyAmendment: { execpolicy_amendment: string[] } } | { applyNetworkPolicyAmendment: { network_policy_amendment: { host: string; action: "allow" | "deny" } } } | "decline" | "cancel";
};
// Mirrors generated v2 FileChangeRequestApprovalResponse.
type FileChangeRequestApprovalResponse = { decision: FileChangeApprovalDecision };
// Mirrors generated v2 FileSystemSpecialPath.
type FileSystemSpecialPath = { kind: "root" | "minimal" | "tmpdir" | "slash_tmp" } | { kind: "project_roots"; subpath: string | null } | { kind: "unknown"; path: string; subpath: string | null };
// Mirrors generated v2 FileSystemPath.
type FileSystemPath = { type: "path"; path: string } | { type: "glob_pattern"; pattern: string } | { type: "special"; value: FileSystemSpecialPath };
// Mirrors generated v2 AdditionalFileSystemPermissions forwarded by permission approval responses.
type AdditionalFileSystemPermissions = { read: string[] | null; write: string[] | null; globScanMaxDepth?: number; entries?: Array<{ path: FileSystemPath; access: FileSystemAccessMode }> };
// Mirrors generated v2 PermissionsRequestApprovalParams, limited to the requested permission profile.
type PermissionsRequestApprovalParams = { permissions: { network: AdditionalNetworkPermissions | null; fileSystem: AdditionalFileSystemPermissions | null } };
// Mirrors generated v2 PermissionsRequestApprovalResponse, limited to fields sent by this driver.
type PermissionsRequestApprovalResponse = { permissions: { network?: AdditionalNetworkPermissions; fileSystem?: AdditionalFileSystemPermissions }; scope: "turn" | "session" };
// Mirrors generated v2 ToolRequestUserInputResponse.
type ToolRequestUserInputResponse = { answers: { [key: string]: ToolRequestUserInputAnswer | undefined } };
// Mirrors generated v2 McpServerElicitationRequestResponse.
type McpServerElicitationRequestResponse = { action: McpServerElicitationAction; content: JsonValue; _meta: JsonValue };

interface RunningTurn extends Pick<PromiseWithResolvers<TurnResult>, "promise" | "resolve"> {
  settings: TurnPolicy;
  turnId?: string;
  finalText?: string;
  external?: boolean;
  pendingAdmissions?: number;
  orphaned?: ReturnType<typeof setTimeout>;
  interrupted?: boolean;
  input?: unknown[];
}
interface Approval { meta: PendingApproval; request: { method: string; id: string; params: JsonObject } }
const approvalMethods = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request"]);

function sandboxPolicy(mode: SandboxMode): SandboxPolicy {
  if (mode === "danger-full-access") return { type: "dangerFullAccess" };
  if (mode === "read-only") return { type: "readOnly", networkAccess: false };
  return { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

export function codexTurnResult(turn: Turn, finalText?: string): TurnResult {
  const final = turn.items?.map(object).filter(item => mapItem(item, true).some(event => event.body.type === "message" && event.body.role === "assistant")).at(-1);
  finalText = string(final?.text ?? final?.review) || finalText;
  if (turn.status === "interrupted") return { outcome: "interrupted", finalText };
  if (turn.status !== "failed" && !turn.error) return { outcome: "completed", finalText };
  const error: TurnError | null = turn.error;
  const info = error?.codexErrorInfo;
  const kind = typeof info === "string" ? info : Object.keys(info ?? {})[0] ?? "";
  const status = object(object(info)[kind]).httpStatusCode;
  const quota = /^(usageLimitExceeded|sessionBudgetExceeded|apiKeySpendLimitExceeded|projectSpendLimitExceeded|organizationSpendLimitExceeded)$/.test(kind);
  const transient = !quota && (kind === "rateLimitExceeded" || kind === "internalServerError" || kind === "serverOverloaded" || kind === "flexUnavailable" || /ConnectionFailed|StreamDisconnected/.test(kind) && (status == null || status === 429 || typeof status === "number" && status >= 500 && status < 600) || status === 429 || typeof status === "number" && status >= 500 && status < 600);
  return { outcome: "failed", finalText, error: error?.message || "Codex turn failed", transient, quota };
}

export class CodexControl implements SourceControl {
  readonly checksTerminalOnSteer = true;
  private readonly observer?: CodexObserver;
  private readonly changed: (id: string) => void;
  private readonly running = new Map<string, RunningTurn>();
  private readonly startingActions = new Set<string>();
  private readonly turnIds = new Map<string, string>();
  private readonly approvals = new Map<string, Map<string, Approval>>();
  /** 由本地 hook 而非 app-server 发起的审批；每个审批由等待中的 HTTP 请求持有。 */
  private readonly hookApprovals = new Map<string, Map<string, { meta: PendingApproval; done: (decision: ApprovalDecision) => void }>>();
  private readonly threadPolicies = new Map<string, TurnPolicy>();
  private readonly owned = new Set<string>();
  private readonly known?: (id: string) => boolean;
  private readonly refreshTerminal?: (id: string, purpose?: "steer") => Promise<TerminalState | undefined>;
  private readonly lookup?: (id: string) => SessionMeta | undefined;
  private readonly cancelAsyncQuestionHandler?: (id: string, requestId: string) => Promise<void>;
  private readonly defaultProbeCache = new Map<string, { value: TurnPolicy; expiresAt: number }>();
  private readonly defaultProbePending = new Map<string, Promise<TurnPolicy>>();
  private readonly ephemeralProbeThreads = new Set<string>();
  private readonly inputQueue: CodexInputQueue;
  private readonly queueAttachments = new Map<string, Promise<void>>();
  private queueSupported = true;
  private readonly queueUnsupportedThreads = new Set<string>();

  private readonly connectGraceMs: number;

  /**
   * How long a turn that was running when the connection dropped waits for a reconnect before it fails as transient.
   * The app-server usually keeps running it; 0 restores the old behavior of failing at once.
   */
  private readonly recoverMs: number;

  constructor(observer: CodexObserver | undefined, changed: (id: string) => void, connectGraceMs = 20_000, recoverMs = 60_000, known?: (id: string) => boolean, refreshTerminal?: CodexControl["refreshTerminal"], lookup?: (id: string) => SessionMeta | undefined, cancelAsyncQuestion?: (id: string, requestId: string) => Promise<void>) {
    this.observer = observer; this.changed = changed; this.connectGraceMs = connectGraceMs; this.recoverMs = recoverMs;
    this.known = known;
    this.refreshTerminal = refreshTerminal;
    this.lookup = lookup;
    this.cancelAsyncQuestionHandler = cancelAsyncQuestion;
    this.inputQueue = new CodexInputQueue((method, params) => this.rpc(method, params),
      (turn, finalText) => codexTurnResult(turn as unknown as Turn, finalText), id => {
        observer?.releaseIdleControlThread(id);
        changed(id);
      },
      (id, turnId, input) => observer?.publishHookInput(id, turnId, input),
      (id, force) => this.attachQueueThread(id, force));
    observer?.setControlSink({
      hasTurn: id => this.running.has(id) || this.startingActions.has(id) || this.inputQueue.has(id),
      approval: (_url, id, requestId, method, params) => {
        if (!approvalMethods.has(method)) return;
        const questions = method === "item/tool/requestUserInput" ? approvalQuestions(params) : undefined;
        const options: ApprovalDecision[] = questions ? ["accept", "decline", "cancel"] : /requestUserInput|elicitation/.test(method) ? ["decline", "cancel"] : ["accept", "accept_session", "decline", "cancel"];
        const meta: PendingApproval = { requestId, text: questions?.map(question => question.question).join("\n") || clip(string(params.reason) || string(params.command) || string(params.message) || method), details: JSON.stringify(params, null, 2), callId: string(params.itemId ?? params.callId) || undefined, options, questions, at: new Date().toISOString() };
        const requests = this.approvals.get(id) ?? new Map<string, Approval>();
        requests.set(requestId, { meta, request: { method, id: requestId, params } }); this.approvals.set(id, requests); this.changed(id);
      },
      resolved: (_url, id, requestId) => { this.approvals.get(id)?.delete(requestId); this.changed(id); },
      notification: (method, params) => this.notification(method, params),
      disconnected: () => {
        this.inputQueue.disconnect();
        for (const [id, turn] of this.running) {
          if (!this.recoverMs) { this.settle(id, { outcome: "failed", error: "Codex app-server disconnected", transient: true }); continue; }
          turn.orphaned ??= setTimeout(() => this.settle(id, { outcome: "failed", error: "Codex app-server disconnected", transient: true }), this.recoverMs);
          turn.orphaned.unref?.();
        }
        for (const id of this.turnIds.keys()) if (!this.running.has(id)) this.turnIds.delete(id);
        for (const id of this.approvals.keys()) { this.approvals.delete(id); this.changed(id); }
      },
      reconnected: () => {
        this.queueSupported = true;
        this.queueUnsupportedThreads.clear();
        for (const [id, turn] of this.running) if (turn.orphaned) void this.recover(id, turn);
        void this.inputQueue.recover();
      },
    });
  }

  async ready(): Promise<void> { try { await this.connected(); } catch { /* callers recheck controllable */ } }
  controllable(nativeId: string): boolean { return !!this.observer?.controllable(nativeId) || !!this.observer?.connected() && !!this.known?.(nativeId); }
  owns(nativeId: string): boolean { return this.owned.has(nativeId); }
  loaded(nativeId: string): boolean { return this.observer?.controlAttached(nativeId) ?? false; }
  async loadedThreads(): Promise<Set<string>> {
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.rpc("thread/loaded/list", { ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(result.data)) throw new ControlError("unavailable", "Invalid loaded thread list");
      for (const id of result.data) if (typeof id === "string") ids.add(id);
      cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
    } while (cursor);
    return ids;
  }
  async models(): Promise<ComposerModel[]> {
    return (await this.modelCatalog()).filter(model => model.hidden !== true && string(model.model ?? model.id)).map(model => ({
      id: string(model.model ?? model.id), label: string(model.displayName ?? model.id),
      efforts: (Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []).map(value => string(object(value).reasoningEffort)).filter(Boolean),
      ...(string(model.defaultReasoningEffort) ? { defaultEffort: string(model.defaultReasoningEffort) } : {}),
    }));
  }
  private async modelCatalog(): Promise<JsonObject[]> {
    const models: JsonObject[] = [];
    let cursor: string | undefined;
    do {
      const response = await this.rpc("model/list", { ...(cursor ? { cursor } : {}) });
      for (const value of Array.isArray(response.data) ? response.data : []) {
        const model = object(value);
        models.push(model);
      }
      cursor = string(response.nextCursor) || undefined;
    } while (cursor);
    return models;
  }
  async commands(cwd: string): Promise<ComposerCommand[]> {
    const response = await this.rpc("skills/list", { cwds: [cwd] });
    return (Array.isArray(response.data) ? response.data : []).flatMap(value => {
      const entry = object(value);
      return (Array.isArray(entry.skills) ? entry.skills : []).map(object).filter(skill => skill.enabled !== false && string(skill.name) && string(skill.path)).map(skill => ({ name: string(skill.name), description: string(skill.description), group: "skill" as const, source: "skill" as const, path: string(skill.path) }));
    });
  }
  async defaults(cwd?: string): Promise<TurnPolicy> {
    try { return await this.defaultSettings({ model: null, effort: null, approvalPolicy: null, sandbox: null }, cwd, undefined, false); }
    catch { return {}; }
  }
  private async refuseTerminal(nativeId: string): Promise<void> {
    const terminal = this.owns(nativeId) ? undefined : await this.refreshTerminal?.(nativeId);
    if (terminal?.state === "open") throw new ControlError("terminal_open", "Terminal still holds this session");
  }
  /** Goal commands also apply while a turn is running: an active goal keeps starting turns until it is paused. */
  private async goal(nativeId: string, args: unknown): Promise<{ goal?: SessionGoal | null }> {
    const observer = this.session(nativeId);
    const text = typeof args === "string" ? args.trim() : "";
    const command = text.toLowerCase();
    if (!text) {
      const goal = object((await this.rpc("thread/goal/get", { threadId: nativeId })).goal);
      return { goal: string(goal.objective) ? { objective: string(goal.objective), status: string(goal.status) } : null };
    }
    await this.refuseTerminal(nativeId);
    if (command === "clear") await this.rpc("thread/goal/clear", { threadId: nativeId });
    else if (command === "pause") await this.rpc("thread/goal/set", { threadId: nativeId, status: "paused" });
    else {
      // Codex starts the goal's turns itself, so this connection has to hold the thread to receive their approvals.
      if (!observer.attached(nativeId)) await this.rpc("thread/resume", this.resumeParams(nativeId, this.threadPolicies.get(nativeId) ?? {}));
      observer.attachControlThread(nativeId);
      await this.rpc("thread/goal/set", { threadId: nativeId, status: "active", ...(command === "resume" ? {} : { objective: text }) });
    }
    return {};
  }
  async action(nativeId: string, action: SessionAction, args?: unknown): Promise<{ nativeId?: string; done?: Promise<TurnResult>; goal?: SessionGoal | null }> {
    if (action === "goal") return this.goal(nativeId, args);
    const observer = this.session(nativeId);
    if (this.startingActions.has(nativeId) || this.running.has(nativeId) || this.turnIds.has(nativeId) || observer.busy(nativeId)) throw new ControlError("busy", "Codex turn is already running");
    this.startingActions.add(nativeId);
    try {
      await this.refuseTerminal(nativeId);
      if (!observer.attached(nativeId)) {
        const thread = object((await this.rpc("thread/resume", this.resumeParams(nativeId, this.threadPolicies.get(nativeId) ?? {}))).thread);
        if (object(thread.status).type === "active") throw new ControlError("busy", "Codex turn is already running");
      }
      if (observer.busy(nativeId)) throw new ControlError("busy", "Codex turn is already running");
      observer.attachControlThread(nativeId);
      return await this.performAction(nativeId, action, args);
    } catch (error) {
      this.startingActions.delete(nativeId);
      observer.releaseIdleControlThread(nativeId);
      throw error;
    } finally { this.startingActions.delete(nativeId); }
  }

  private async performAction(nativeId: string, action: SessionAction, args: unknown): Promise<{ nativeId?: string; done?: Promise<TurnResult> }> {
    const observer = this.observer!;
    const body = object(args);
    if (action === "compact" || action === "review") {
      const instructions = typeof args === "string" ? args.trim() : "";
      const target = instructions ? { type: "custom", instructions } : body.target ?? { type: "uncommittedChanges" };
      return this.startActionTurn(nativeId, action, target);
    }
    if (action === "rename") {
      const name = (typeof args === "string" ? args : string(body.name)).trim();
      if (!name) throw new ControlError("invalid", "rename requires a name");
      await this.rpc("thread/name/set", { threadId: nativeId, name });
    } else if (action === "fork") {
      const thread = object((await this.rpc("thread/fork", { threadId: nativeId, excludeTurns: true })).thread);
      if (!string(thread.id)) throw new ControlError("unavailable", "Codex returned no fork id");
      observer.observeControlThread(thread);
      observer.attachControlThread(string(thread.id));
      return { nativeId: string(thread.id) };
    } else if (action === "undo") {
      let beforeTurnId = string(body.beforeTurnId);
      if (!beforeTurnId) {
        const page = await this.rpc("thread/turns/list", { threadId: nativeId, limit: 1, sortDirection: "desc" });
        beforeTurnId = string(Array.isArray(page.data) ? object(page.data[0]).id : undefined);
      }
      if (!beforeTurnId) throw new ControlError("invalid", "No turn to undo");
      await this.rpc("thread/revert", { threadId: nativeId, beforeTurnId });
    } else throw new ControlError("invalid", "Unsupported session action");
    return {};
  }

  private trackTurn(nativeId: string, externalTurnId?: string): RunningTurn {
    const { promise, resolve } = Promise.withResolvers<TurnResult>();
    const running: RunningTurn = { promise, resolve, settings: externalTurnId ? {} : structuredClone(this.threadPolicies.get(nativeId) ?? {}),
      ...(externalTurnId ? { turnId: externalTurnId, external: true, pendingAdmissions: 0 } : {}) };
    this.running.set(nativeId, running);
    return running;
  }

  private async startActionTurn(nativeId: string, action: "compact" | "review", target: unknown): Promise<{ done: Promise<TurnResult> }> {
    const running = this.trackTurn(nativeId);
    try {
      const result = action === "compact"
        ? await this.rpc("thread/compact/start", { threadId: nativeId })
        : await this.rpc("review/start", { threadId: nativeId, target });
      const turn = object(result.turn);
      const turnId = string(turn.id) || this.turnIds.get(nativeId);
      if (this.running.get(nativeId) === running && turnId) {
        running.turnId = turnId;
        this.turnIds.set(nativeId, turnId);
      }
      if (turn.status && turn.status !== "inProgress" && this.running.get(nativeId) === running) this.finish(nativeId, turn);
      return { done: running.promise };
    } catch (error) {
      if (this.running.get(nativeId) === running) this.running.delete(nativeId);
      throw error;
    }
  }
  pendingApprovals(nativeId: string): PendingApproval[] { return [...(this.approvals.get(nativeId)?.values() ?? []), ...(this.hookApprovals.get(nativeId)?.values() ?? [])].map(value => structuredClone(value.meta)); }

  /** 为 hook 显示审批卡片并以答案兑现。超时和中止绝不接受。 */
  requestHookApproval(nativeId: string, text: string, details: string, timeoutMs: number, signal: AbortSignal): Promise<"accept" | "decline" | "timeout"> {
    if (signal.aborted) return Promise.resolve("timeout");
    const requestId = `hook:${randomUUID()}`;
    return new Promise(resolve => {
      const finish = (outcome: "accept" | "decline" | "timeout") => {
        clearTimeout(timer);
        signal.removeEventListener("abort", expire);
        const requests = this.hookApprovals.get(nativeId);
        if (!requests?.delete(requestId)) return;
        if (!requests.size) this.hookApprovals.delete(nativeId);
        this.changed(nativeId);
        resolve(outcome);
      };
      const expire = () => finish("timeout");
      const timer = setTimeout(expire, timeoutMs);
      signal.addEventListener("abort", expire, { once: true });
      const requests = this.hookApprovals.get(nativeId) ?? new Map<string, { meta: PendingApproval; done: (decision: ApprovalDecision) => void }>();
      requests.set(requestId, { meta: { requestId, text, details, options: ["accept", "decline"], at: new Date().toISOString() }, done: decision => finish(decision === "accept" ? "accept" : "decline") });
      this.hookApprovals.set(nativeId, requests);
      this.changed(nativeId);
    });
  }

  private available(): CodexObserver {
    if (!this.observer?.connected()) throw new ControlError("unavailable", "Codex app-server unavailable");
    return this.observer;
  }
  private session(nativeId: string): CodexObserver {
    const observer = this.available();
    if (!this.controllable(nativeId)) throw new ControlError("not_controllable", "Session is not on the configured Codex app-server");
    return observer;
  }
  private async rpc(method: string, params: unknown): Promise<JsonObject> {
    try { return object(await this.available().rpc(method, params)); }
    catch (error) {
      if (error instanceof ControlError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const code = /busy|already.*(?:running|active)|active turn/i.test(message) ? "busy" : /not found|unknown thread/i.test(message) ? "not_found" : /disconnect|unavailable|timed out/i.test(message) ? "unavailable" : "invalid";
      throw new ControlError(code, message);
    }
  }

  /** A new hub or a reconnecting observer gets a short grace period before start reports unavailable. */
  private async connected(graceMs = this.connectGraceMs): Promise<void> {
    for (const until = Date.now() + graceMs; this.observer && !this.observer.connected() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 250));
    this.available();
  }

  async start(request: ControlStartRequest): Promise<TurnHandle> {
    await this.connected();
    if (!request.cwd?.trim() || !request.prompt?.trim() && !request.items?.length) throw new ControlError("invalid", "cwd and prompt or items are required");
    const params: ThreadStartParams = { cwd: request.cwd, ...(request.model ? { model: request.model } : {}), ...(request.effort ? { config: { model_reasoning_effort: request.effort } } : {}),
      ...(request.approvalPolicy !== undefined && request.approvalPolicy !== null ? { approvalPolicy: request.approvalPolicy } : {}),
      ...(request.sandbox !== undefined && request.sandbox !== null ? { sandbox: request.sandbox } : {}) };
    const thread = object((await this.rpc("thread/start", params)).thread);
    const nativeId = string(thread.id);
    if (!nativeId) throw new ControlError("unavailable", "Codex returned no thread id");
    this.threadPolicies.set(nativeId, controlSettings(request));
    this.owned.add(nativeId);
    this.observer!.attachControlThread(nativeId);
    return this.launch(nativeId, request.prompt, request, request.cwd);
  }

  async send(nativeId: string, text: string, policy?: TurnPolicy): Promise<TurnHandle> {
    const observer = this.session(nativeId);
    if (!text?.trim() && !policy?.items?.length) throw new ControlError("invalid", "prompt or items are required");
    if (this.startingActions.has(nativeId) || this.running.has(nativeId) || this.turnIds.has(nativeId) || observer.busy(nativeId)) throw new ControlError("busy", "Codex turn is already running");
    const terminal = this.owns(nativeId) ? undefined : await this.refreshTerminal?.(nativeId);
    if (this.startingActions.has(nativeId) || this.running.has(nativeId) || this.turnIds.has(nativeId) || observer.busy(nativeId)) throw new ControlError("busy", "Codex turn is already running");
    if (terminal?.state === "open" && terminal.busy) throw new ControlError("busy", "Another Codex process is using this session");
    if (terminal?.state === "open" && !policy?.confirmTerminal) throw new ControlError("terminal_open", "Another Codex process is using this session");
    const settings = { ...this.threadPolicies.get(nativeId), ...controlSettings(policy ?? {}) };
    if (terminal?.state === "open" && terminal.holder === "other") {
      const thread = object((await this.rpc("thread/fork", this.resumeParams(nativeId, settings))).thread);
      const forkedId = string(thread.id);
      if (!forkedId || forkedId === nativeId) throw new ControlError("unavailable", "Codex returned no new fork id");
      observer.observeControlThread(thread);
      observer.attachControlThread(forkedId);
      this.owned.add(forkedId);
      this.threadPolicies.set(forkedId, settings);
      return this.launch(forkedId, text, policy, this.lookup?.(nativeId)?.cwd, this.lookup?.(nativeId)?.details?.model?.id);
    }
    // The job runner supplies persisted settings after a hub restart.
    this.threadPolicies.set(nativeId, settings);
    return this.launch(nativeId, text, policy);
  }

  async steer(nativeId: string, text: string, items?: InputItem[], expectedTurnId?: string, _priority?: "next" | "now" | "later", trackTurn = false): Promise<void | { turnId: string; done: Promise<TurnResult> }> {
    const observer = this.session(nativeId);
    if (!text?.trim() && !items?.length) throw new ControlError("invalid", "prompt or items are required");
    if (expectedTurnId !== undefined && !expectedTurnId.trim()) throw new ControlError("invalid", "expectedTurnId must be nonempty");
    const currentTurnId = this.turnIds.get(nativeId);
    if (this.startingActions.has(nativeId)) throw new ControlError("busy", "Codex session action is starting");
    const terminal = this.owns(nativeId) ? undefined : await this.refreshTerminal?.(nativeId, "steer");
    if (terminal?.state === "open" && terminal.busy) throw new ControlError("busy", "Terminal turn is already running");
    if (terminal?.state === "open") throw new ControlError("terminal_open", "Another Codex process is using this session");
    let turnId = currentTurnId;
    if (!turnId && observer.busy(nativeId)) {
      const params: ThreadReadParams = { threadId: nativeId, includeTurns: true };
      const thread = object((await this.rpc("thread/read", params)).thread);
      if (statusFrom(thread.status) === "waiting_approval") throw new ControlError("busy", "Codex turn is waiting for approval");
      turnId = string((Array.isArray(thread.turns) ? thread.turns.map(object) : []).find(turn => turn.status === "inProgress")?.id);
    }
    if (!turnId) throw new ControlError("not_found", "No running Codex turn");
    const trackedTurnId = this.turnIds.get(nativeId);
    if (expectedTurnId && turnId !== expectedTurnId ||
      trackedTurnId !== currentTurnId) throw new ControlError("busy", "Codex running turn changed");
    const running = this.running.get(nativeId);
    const meta = this.lookup?.(nativeId);
    if (running?.turnId && running.turnId !== turnId || running?.interrupted || running?.orphaned || this.pendingApprovals(nativeId).length || meta?.status === "waiting_approval" && !meta.pendingAsyncQuestion?.turnActive) throw new ControlError("busy", "Codex turn changed, is interrupted, recovering or waiting for approval");
    const params: TurnSteerParams = { threadId: nativeId, input: codexInput(text, items), expectedTurnId: turnId };
    // Completion and item notifications can arrive before the admission RPC replies.
    const tracked = trackTurn ? running ?? this.trackTurn(nativeId, turnId) : undefined;
    if (tracked?.pendingAdmissions !== undefined) tracked.pendingAdmissions++;
    try {
      await this.rpc("turn/steer", params);
      if (tracked) {
        tracked.pendingAdmissions = undefined;
        return { turnId, done: tracked.promise };
      }
    } catch (error) {
      if (tracked?.pendingAdmissions !== undefined && --tracked.pendingAdmissions === 0 && this.running.get(nativeId) === tracked) {
        clearTimeout(tracked.orphaned);
        this.running.delete(nativeId);
      }
      if (error instanceof ControlError && error.code === "invalid" && /expectedTurnId|expected.*turn|turn.*(?:mismatch|changed)/i.test(error.message)) throw new ControlError("busy", error.message);
      throw error;
    }
  }

  async queueInput(nativeId: string, text: string, items: InputItem[], clientId: string): Promise<InputAdmission> {
    const observer = this.session(nativeId);
    if (!text?.trim() && !items.length) throw new ControlError("invalid", "prompt or items are required");
    await this.checkInputAccess(nativeId);
    const running = this.running.get(nativeId);
    if (this.startingActions.has(nativeId) || running?.interrupted || running?.orphaned || this.pendingApprovals(nativeId).length) {
      throw new ControlError("busy", "Codex cannot accept queued input while changing turns or waiting for approval");
    }
    if (!observer.busy(nativeId) && !this.turnIds.has(nativeId) && !this.inputQueue.has(nativeId)) throw new ControlError("not_found", "No running Codex turn");
    if (this.queueSupported && !this.queueUnsupportedThreads.has(nativeId)) {
      try {
        return await this.inputQueue.add(nativeId, codexInput(text, items), clientId);
      } catch (error) {
        if (!(error instanceof UnsupportedCodexQueue)) throw error;
        if (error.threadOnly) this.queueUnsupportedThreads.add(nativeId);
        else this.queueSupported = false;
      }
    }
    // A steered hook reply shares the active turn's identity. Keep the command in the hub queue for its own turn.
    if (isPromptHookCommand("codex", text)) throw new ControlError("busy", "Codex needs a new turn for this prompt hook command");
    return await this.steer(nativeId, text, items, undefined, undefined, true) ?? {};
  }

  async resumeInput(nativeId: string, input: ForwardedInput): Promise<InputAdmission> {
    return this.inputQueue.restore(nativeId, input);
  }

  async cancelInput(nativeId: string, uuid: string): Promise<boolean> {
    this.session(nativeId);
    await this.checkInputAccess(nativeId);
    return this.inputQueue.cancel(nativeId, uuid);
  }

  async stopInput(nativeId: string, input: ForwardedInput): Promise<void> {
    this.session(nativeId);
    await this.checkInputAccess(nativeId);
    return this.inputQueue.stop(nativeId, input);
  }

  async promoteInput(nativeId: string, uuid: string): Promise<InputPromotion> {
    this.session(nativeId);
    await this.checkInputAccess(nativeId);
    return this.inputQueue.promote(nativeId, uuid);
  }

  private attachQueueThread(nativeId: string, force = false): Promise<void> {
    const pending = this.queueAttachments.get(nativeId);
    if (pending) return pending;
    const attach = (async () => {
      const observer = this.available();
      if (force || !observer.attached(nativeId)) {
        await this.checkInputAccess(nativeId);
        await this.rpc("thread/resume", this.resumeParams(nativeId, this.threadPolicies.get(nativeId) ?? {}));
      }
      if (!observer.controlAttached(nativeId)) observer.attachControlThread(nativeId);
    })().finally(() => this.queueAttachments.delete(nativeId));
    this.queueAttachments.set(nativeId, attach);
    return attach;
  }

  private async checkInputAccess(nativeId: string): Promise<void> {
    const terminal = this.owns(nativeId) ? undefined : await this.refreshTerminal?.(nativeId);
    if (terminal?.state === "open") throw new ControlError("terminal_open", "Another Codex process is using this session");
  }

  private resumeParams(nativeId: string, settings: TurnPolicy): ThreadResumeParams {
    return { threadId: nativeId, excludeTurns: true,
      ...(settings.approvalPolicy !== undefined ? { approvalPolicy: settings.approvalPolicy } : {}),
      ...(settings.sandbox !== undefined ? { sandbox: settings.sandbox } : {}),
      ...(settings.model !== undefined ? { model: settings.model } : {}),
      ...(settings.effort !== undefined ? { config: { model_reasoning_effort: settings.effort } } : {}),
    };
  }
  private async probeDefaults(cwd: string): Promise<TurnPolicy> {
    const cached = this.defaultProbeCache.get(cwd);
    if (cached && cached.expiresAt > Date.now()) return structuredClone(cached.value);
    if (cached) this.defaultProbeCache.delete(cwd);
    const pending = this.defaultProbePending.get(cwd);
    if (pending) return structuredClone(await pending);

    const probe = (async () => {
      let values: TurnPolicy = {};
      let nativeId = "";
      try {
        const response = await this.rpc("thread/start", { cwd, ephemeral: true } satisfies ThreadStartParams);
        const thread = object(response.thread);
        nativeId = string(thread.id);
        if (nativeId) this.ignoreEphemeralProbeThread(nativeId);
        values = this.probeSettings(response);
      } catch {
        // The caller decides whether unresolved defaults are acceptable for display or dispatch.
      } finally {
        if (nativeId) await this.rpc("thread/unsubscribe", { threadId: nativeId }).catch(() => undefined);
      }
      this.defaultProbeCache.set(cwd, { value: structuredClone(values), expiresAt: Date.now() + 60_000 });
      return values;
    })();
    this.defaultProbePending.set(cwd, probe);
    try { return structuredClone(await probe); }
    finally { if (this.defaultProbePending.get(cwd) === probe) this.defaultProbePending.delete(cwd); }
  }

  private probeSettings(response: JsonObject): TurnPolicy {
    const sandbox = object(response.sandbox);
    const sandboxMode = sandbox.type === "dangerFullAccess" ? "danger-full-access" : sandbox.type === "readOnly" ? "read-only" : sandbox.type === "workspaceWrite" ? "workspace-write" : undefined;
    return {
      ...(string(response.model) ? { model: string(response.model) } : {}),
      ...(string(response.reasoningEffort) ? { effort: string(response.reasoningEffort) } : {}),
      ...(isApprovalPolicy(response.approvalPolicy) ? { approvalPolicy: response.approvalPolicy } : {}),
      ...(sandboxMode ? { sandbox: sandboxMode } : {}),
    };
  }

  private ignoreEphemeralProbeThread(nativeId: string): void {
    this.ephemeralProbeThreads.add(nativeId);
    if (this.ephemeralProbeThreads.size > 256) this.ephemeralProbeThreads.delete(this.ephemeralProbeThreads.values().next().value!);
  }

  private async defaultSettings(settings: TurnPolicy, cwd?: string, currentModel?: string, strict = true): Promise<TurnPolicy> {
    if (![settings.model, settings.effort, settings.approvalPolicy, settings.sandbox].includes(null)) return settings;
    let config: JsonObject = {};
    try { config = object((await this.rpc("config/read", { includeLayers: false, ...(cwd ? { cwd } : {}) })).config); }
    catch { /* The ephemeral thread probe can still resolve Codex's effective values. */ }
    const resolved = { ...settings };
    // Null protocol fields preserve the thread's current configuration. Resolve
    // cleared overrides to concrete defaults so the previous turn cannot retain them.
    if (settings.approvalPolicy === null) {
      if (isApprovalPolicy(config.approval_policy)) resolved.approvalPolicy = config.approval_policy;
    }
    if (settings.sandbox === null) {
      if (isSandboxMode(config.sandbox_mode)) resolved.sandbox = config.sandbox_mode;
    }
    let models: JsonObject[] = [];
    if (settings.model === null || settings.effort === null) {
      try { models = await this.modelCatalog(); }
      catch { /* The ephemeral thread probe below reports the selected model and effort. */ }
      const defaultModel = string(config.model) || string(models.find(model => model.isDefault === true)?.model);
      const modelId = settings.model === null ? defaultModel : settings.model || currentModel || defaultModel;
      if (settings.model === null) {
        if (modelId) resolved.model = modelId;
      }
      if (settings.effort === null) {
        const model = models.find(model => model.model === modelId || model.id === modelId);
        const configured = string(config.model_reasoning_effort);
        const supportsConfigured = (Array.isArray(model?.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []).some(value => object(value).reasoningEffort === configured);
        if (configured && (supportsConfigured || !model)) resolved.effort = configured;
        else if (model && string(model.defaultReasoningEffort)) resolved.effort = string(model.defaultReasoningEffort);
      }
    }
    const needsProbe = settings.model === null && !resolved.model
      || settings.effort === null && !resolved.effort
      || settings.approvalPolicy === null && (!isApprovalPolicy(config.approval_policy) || !resolved.approvalPolicy)
      || settings.sandbox === null && (!isSandboxMode(config.sandbox_mode) || !resolved.sandbox);
    if (needsProbe) {
      let probed: TurnPolicy = {};
      try { probed = await this.probeDefaults(cwd || process.cwd()); }
      catch { /* Partial config and catalog defaults are still useful to display and dispatch. */ }
      for (const key of ["model", "effort", "approvalPolicy", "sandbox"] as const) {
        if (settings[key] === null && probed[key] !== undefined) resolved[key] = probed[key] as never;
      }
    }
    const unresolved = [
      settings.model === null && !resolved.model ? "model" : undefined,
      settings.effort === null && !resolved.effort ? "reasoning effort" : undefined,
      settings.approvalPolicy === null && !resolved.approvalPolicy ? "approval policy" : undefined,
      settings.sandbox === null && !resolved.sandbox ? "sandbox" : undefined,
    ].filter((value): value is string => !!value);
    if (strict && unresolved.length) throw new ControlError("unavailable", `Codex default ${unresolved.join(", ")} ${unresolved.length === 1 ? "is" : "are"} unavailable`);
    if (!strict) for (const key of ["model", "effort", "approvalPolicy", "sandbox"] as const) if (resolved[key] === null) delete resolved[key];
    return resolved;
  }
  private async launch(nativeId: string, text: string, request?: TurnPolicy, cwd = this.lookup?.(nativeId)?.cwd, currentModel = this.lookup?.(nativeId)?.details?.model?.id): Promise<TurnHandle> {
    const running = this.trackTurn(nativeId);
    running.input = codexInput(text, request?.items);
    try {
      running.settings = await this.defaultSettings(running.settings, cwd, currentModel);
      const policy = running.settings;
      const approvalParams = policy?.approvalPolicy !== undefined ? { approvalPolicy: policy.approvalPolicy } : {};
      if (!this.observer!.attached(nativeId)) {
        const params = this.resumeParams(nativeId, policy);
        const thread = object((await this.rpc("thread/resume", params)).thread);
        if (object(thread.status).type === "active") throw new ControlError("busy", "Codex turn is already running");
      }
      this.observer!.attachControlThread(nativeId);
      const params: TurnStartParams = { threadId: nativeId, input: running.input, ...(policy.model !== undefined ? { model: policy.model } : {}), ...(policy.effort !== undefined ? { effort: policy.effort } : {}), ...approvalParams,
        ...(policy?.sandbox !== undefined ? { sandboxPolicy: policy.sandbox === null ? null : sandboxPolicy(policy.sandbox) } : {}) };
      const turn = object((await this.rpc("turn/start", params)).turn);
      running.turnId = string(turn.id);
      if (this.running.get(nativeId) === running && running.turnId) this.turnIds.set(nativeId, running.turnId);
      if (turn.status && turn.status !== "inProgress" && this.running.get(nativeId) === running) this.finish(nativeId, turn);
      return { nativeId, done: running.promise };
    } catch (error) {
      if (this.running.get(nativeId) === running) this.running.delete(nativeId);
      this.observer?.releaseIdleControlThread(nativeId);
      throw error;
    }
  }

  async interrupt(nativeId: string, expectedTurnId?: string): Promise<void> {
    this.session(nativeId);
    let turnId = this.turnIds.get(nativeId);
    if (expectedTurnId || !turnId && this.observer!.busy(nativeId)) {
      const params: ThreadReadParams = { threadId: nativeId, includeTurns: true };
      const thread = object((await this.rpc("thread/read", params)).thread);
      if (expectedTurnId && statusFrom(thread.status) === "waiting_approval") throw new ControlError("busy", "Codex turn is waiting for approval");
      turnId = (Array.isArray(thread.turns) ? thread.turns.map(object) : []).find(turn => turn.status === "inProgress")?.id as string | undefined;
    }
    if (!turnId) throw new ControlError("not_found", "No running Codex turn");
    if (expectedTurnId && (turnId !== expectedTurnId || this.turnIds.has(nativeId) && this.turnIds.get(nativeId) !== expectedTurnId)) throw new ControlError("busy", "Codex running turn changed");
    if (expectedTurnId && (this.pendingApprovals(nativeId).length || this.lookup?.(nativeId)?.staleReason !== "spinning")) throw new ControlError("busy", "Codex turn is no longer spinning or is waiting for approval");
    const params: TurnInterruptParams = { threadId: nativeId, turnId };
    const running = this.running.get(nativeId);
    await this.rpc("turn/interrupt", params);
    if (running && this.running.get(nativeId) === running && (!running.turnId || running.turnId === turnId)) running.interrupted = true;
  }

  async cancelAsyncQuestion(nativeId: string, requestId: string): Promise<void> {
    this.session(nativeId);
    if (!this.cancelAsyncQuestionHandler) throw new ControlError("not_controllable", "Codex question cancellation is unavailable");
    const meta = this.lookup?.(nativeId);
    if (meta?.status === "running" || meta?.status === "compacting" || meta?.pendingAsyncQuestion?.turnActive) throw new ControlError("busy", "Codex question belongs to an active turn");
    await this.cancelAsyncQuestionHandler(nativeId, requestId);
  }

  async close(nativeId: string): Promise<void> {
    const observer = this.session(nativeId);
    const terminal = this.owns(nativeId) ? undefined : await this.refreshTerminal?.(nativeId);
    if (terminal?.state === "open") throw new ControlError("terminal_open", "Terminal still holds this session");
    if (!observer.attached(nativeId)) return;
    if (!this.loaded(nativeId)) throw new ControlError("not_controllable", "Codex thread is not held by the hub control driver");
    if ((this.running.has(nativeId) || this.turnIds.has(nativeId) || observer.busy(nativeId)) && !this.running.get(nativeId)?.interrupted) await this.interrupt(nativeId);
    await this.rpc("thread/unsubscribe", { threadId: nativeId });
    observer.detachControlThread(nativeId);
    this.settle(nativeId, { outcome: "interrupted" });
    this.turnIds.delete(nativeId); this.approvals.delete(nativeId); this.changed(nativeId);
  }

  async respond(nativeId: string, requestId: string, decision: ApprovalDecision, answers?: ApprovalAnswers, notes?: ApprovalAnswers): Promise<void> {
    const hook = this.hookApprovals.get(nativeId)?.get(requestId);
    if (hook) {
      if (!hook.meta.options.includes(decision)) throw new ControlError("invalid", "Decision is not supported by this request");
      hook.done(decision);
      return;
    }
    const observer = this.session(nativeId);
    const approval = this.approvals.get(nativeId)?.get(requestId);
    if (!approval) throw new ControlError("not_found", "Approval request is no longer pending");
    if (!approval.meta.options.includes(decision)) throw new ControlError("invalid", "Decision is not supported by this request");
    const request = approval.request;
    let result: unknown;
    const chosenAnswers = Object.create(null) as ApprovalAnswers;
    const chosenNotes = Object.create(null) as ApprovalAnswers;
    if (request.method === "item/commandExecution/requestApproval") result = { decision: decision === "accept_session" ? "acceptForSession" : decision } satisfies CommandExecutionRequestApprovalResponse;
    else if (request.method === "item/fileChange/requestApproval") result = { decision: decision === "accept_session" ? "acceptForSession" : decision } satisfies FileChangeRequestApprovalResponse;
    else if (request.method === "item/permissions/requestApproval") {
      const permissions = (request.params as unknown as PermissionsRequestApprovalParams).permissions;
      result = { permissions: decision === "accept" || decision === "accept_session" ? { ...(permissions.network ? { network: permissions.network } : {}), ...(permissions.fileSystem ? { fileSystem: permissions.fileSystem } : {}) } : {}, scope: decision === "accept_session" ? "session" : "turn" } satisfies PermissionsRequestApprovalResponse;
    } else if (request.method === "item/tool/requestUserInput") {
      const chosen = Object.create(null) as ToolRequestUserInputResponse["answers"];
      if (decision === "accept") for (const question of approval.meta.questions ?? []) {
        const answer = answers?.[question.id ?? question.question]?.trim() ?? answers?.[question.question]?.trim();
        if (!answer) throw new ControlError("invalid", `Missing answer for question: ${question.question}`);
        const note = notes?.[question.id ?? question.question]?.trim() ?? notes?.[question.question]?.trim();
        chosenAnswers[question.question] = answer;
        if (note) chosenNotes[question.question] = note;
        chosen[question.id ?? question.question] = { answers: [answer, ...(note ? [`user_note: ${note}`] : [])] };
      }
      result = { answers: chosen } satisfies ToolRequestUserInputResponse;
    }
    else if (request.method === "mcpServer/elicitation/request") result = { action: decision === "cancel" ? "cancel" : "decline", content: null, _meta: null } satisfies McpServerElicitationRequestResponse;
    else throw new ControlError("invalid", "Unsupported approval request");
    this.approvals.get(nativeId)?.delete(requestId); this.changed(nativeId);
    try { observer.response(requestId, result, decision, Object.keys(chosenAnswers).length ? chosenAnswers : undefined, Object.keys(chosenNotes).length ? chosenNotes : undefined); }
    catch (error) {
      this.approvals.get(nativeId)?.set(requestId, approval);
      this.changed(nativeId);
      throw new ControlError("unavailable", error instanceof Error ? error.message : String(error));
    }
  }

  private notification(method: string, params: JsonObject): void {
    this.inputQueue.notification(method, params);
    if (method === "thread/started") {
      const thread = object(params.thread);
      if (thread.ephemeral === true) {
        const nativeId = string(thread.id);
        if (nativeId) this.ignoreEphemeralProbeThread(nativeId);
        // CodexObserver calls this sink before indexing thread/started. Hide the
        // ephemeral probe from its session map while preserving the RPC result.
        thread.id = "";
        return;
      }
      return;
    }
    const id = string(params.threadId);
    if (!id) return;
    if (this.ephemeralProbeThreads.has(id)) return;
    if (method === "hook/completed") {
      const feedback = promptHookReply(params).flatMap(event => event.body.type === "message" ? [event.body.text] : []).join("\n");
      if (feedback) {
        const turnId = string(params.turnId), running = this.running.get(id);
        const submitted = this.inputQueue.hookInput(id, turnId, feedback) ?? (running?.turnId === turnId ? running.input : undefined);
        if (running?.turnId === turnId) running.finalText = feedback;
        if (submitted) this.observer?.publishHookInput(id, turnId, submitted);
      }
    }
    if (method === "turn/started") {
      const turnId = string(object(params.turn).id);
      if (turnId) {
        this.turnIds.set(id, turnId);
        const running = this.running.get(id);
        if (running && !running.turnId) running.turnId = turnId;
      }
    }
    if (method === "item/completed") {
      const item = object(params.item), running = this.running.get(id);
      if (running && mapItem(item, true).some(event => event.body.type === "message" && event.body.role === "assistant") && (!running.turnId || !params.turnId || params.turnId === running.turnId)) running.finalText = string(item.text ?? item.review);
    }
    if (method === "thread/status/changed") {
      const running = this.running.get(id), status = statusFrom(params.status);
      if (running?.external && (status === "idle" || status === "error")) {
        // A passive observer can see the thread return to idle before it gets turn/completed.
        void this.recordedTurn(id, running.turnId).then(recorded => {
          if (this.running.get(id) === running && recorded && recorded.status !== "inProgress") {
            this.settle(id, codexTurnResult(recorded as unknown as Turn, running.finalText));
          }
        }, () => { /* the turn notification or reconnect recovery can still settle it */ });
      }
    }
    if (method === "turn/completed") this.finish(id, object(params.turn));
    if (method === "thread/closed") this.finish(id, { status: "failed", error: { message: "Codex thread closed", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } });
  }
  /** Resolves a running turn once and forgets it. */
  private settle(id: string, result: TurnResult): void {
    const running = this.running.get(id);
    if (!running) return;
    clearTimeout(running.orphaned);
    this.running.delete(id);
    if (!running.turnId || this.turnIds.get(id) === running.turnId) this.turnIds.delete(id);
    running.resolve(result); this.changed(id);
  }

  private async recordedTurn(id: string, turnId?: string): Promise<JsonObject | undefined> {
    const turns = object((await this.rpc("thread/read", { threadId: id, includeTurns: true })).thread).turns;
    return (Array.isArray(turns) ? turns : []).map(object).findLast(item => !turnId || item.id === turnId);
  }

  /**
   * Re-attaches a turn that was running when the connection dropped. An active thread keeps the turn waiting for
   * turn/completed; an idle one settles with the turn's recorded result, or as transient when the turn is not found.
   */
  private async recover(id: string, turn: RunningTurn): Promise<void> {
    try {
      const thread = object((await this.rpc("thread/resume", this.resumeParams(id, turn.settings))).thread);
      if (this.running.get(id) !== turn) return;
      const active = object(thread.status).type === "active";
      // A different external turn may already be active after the connection returns.
      const recorded = !active || turn.external ? await this.recordedTurn(id, turn.turnId) : undefined;
      if (this.running.get(id) !== turn) return;
      if (recorded && recorded.status !== "inProgress") this.settle(id, codexTurnResult(recorded as unknown as Turn, turn.finalText));
      else if (active && (!turn.external || recorded)) {
        this.observer!.attachControlThread(id);
        clearTimeout(turn.orphaned); turn.orphaned = undefined;
        if (turn.turnId) this.turnIds.set(id, turn.turnId);
      } else this.settle(id, { outcome: "failed", error: "Codex turn was lost while the app-server was disconnected", transient: true });
    } catch {
      // A failed recovery leaves the orphan timer to settle the turn.
    }
  }

  private finish(id: string, turn: JsonObject): void {
    const running = this.running.get(id);
    const turnId = running?.turnId ?? this.turnIds.get(id);
    if (turn.id && turnId && turn.id !== turnId) return;
    if (running && (!running.turnId || !turn.id || turn.id === running.turnId)) {
      clearTimeout(running.orphaned);
      const result = codexTurnResult(turn as unknown as Turn, running.finalText);
      // The final item may have been emitted before the hub attached to this turn.
      if (running.external && running.turnId && turn.id && result.finalText === undefined) {
        running.resolve(this.recordedTurn(id, running.turnId).then(recorded =>
          recorded ? { ...result, finalText: codexTurnResult(recorded as unknown as Turn).finalText } : result, () => result));
      } else running.resolve(result);
      this.running.delete(id);
    }
    if (!turn.id || !this.turnIds.has(id) || this.turnIds.get(id) === turn.id) {
      this.turnIds.delete(id); this.approvals.delete(id);
    }
    this.changed(id);
  }
}
