export type Cursor = number;

export const machineColorPresets = ["neutral", "blue", "teal", "purple", "orange", "green", "pink", "indigo"] as const;
export type MachineColorPreset = typeof machineColorPresets[number];
export const builtInMachineIcons = ["desktop", "portable", "server", "cloud"] as const;
export type BuiltInMachineIcon = typeof builtInMachineIcons[number];
export type MachineIcon = string;
export type MachineColor = MachineColorPreset | `#${string}`;

export function isMachineColor(value: unknown): value is MachineColor {
  return typeof value === "string" && (machineColorPresets.includes(value as MachineColorPreset) || /^#[0-9a-fA-F]{6}$/.test(value));
}

export function isBuiltInMachineIcon(value: unknown): value is BuiltInMachineIcon {
  return builtInMachineIcons.includes(value as BuiltInMachineIcon);
}

export function isMachineIcon(value: unknown): value is MachineIcon {
  if (typeof value !== "string") return false;
  const icon = value.trim();
  if (!icon || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(icon)) return false;
  if (isBuiltInMachineIcon(icon)) return true;
  try {
    return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(icon)].length <= 4;
  } catch {
    return Array.from(icon).length <= 4;
  }
}

export function defaultMachineColor(name: string, local = false): MachineColor {
  if (local) return "neutral";
  let hash = 2166136261;
  for (const character of `${name}:server`) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return machineColorPresets[1 + (hash >>> 0) % (machineColorPresets.length - 1)]!;
}

export const machineOperatingSystems = ["windows", "macos", "linux", "other"] as const;
export type MachineOs = typeof machineOperatingSystems[number];
export const machineDeviceTypes = ["desktop", "portable", "server"] as const;
export type MachineDevice = typeof machineDeviceTypes[number];

export interface MachineMeta {
  name: string;
  label?: string;
  color?: MachineColor;
  icon?: MachineIcon;
  hostname?: string;
  os?: MachineOs;
  /** Detected form factor; the default icon when none is configured. */
  device?: MachineDevice;
  online: boolean;
  /** Whether this machine accepts control requests from the current hub. */
  controlAllowed?: boolean;
  local?: boolean;
  url?: string;
  failures?: number;
  error?: string;
  lastSuccessAt?: string;
  /** True when the peer has enabled:false in config — it is not polled. */
  disabled?: boolean;
  /** Category of the latest connection error, localized by the web UI; error keeps the raw text for tooltips. */
  errorCategory?: "timeout" | "refused" | "unauthorized" | "bad_response";
}

export interface Page<T> {
  items: T[];
  nextCursor: Cursor;
  hasMore: boolean;
}

export type SessionStatus = "running" | "compacting" | "idle" | "waiting_approval" | "error" | "unknown";

export type TurnMarker = "completed" | "error" | "interrupted";

export type TaskKind = "subagent" | "shell" | "workflow";
export type TaskStatus = "running" | "completed" | "failed" | "killed" | "unknown";
export interface SessionTask {
  id: string;
  kind: TaskKind;
  toolUseId?: string;
  label: string;
  agentType?: string;
  background: boolean;
  status: TaskStatus;
  startedAt: string;
  endedAt?: string;
  lastActivityAt?: string;
  summary?: string;
  exitCode?: number;
  /** Local source state only. Removed from every public representation. */
  outputPath?: string;
  childSessionId?: string;
}
export interface TaskOutput { text: string; offset: number; size: number; truncatedHead: boolean; done: boolean }

export interface SessionError {
  message: string;
  at: string;
  /** Earlier source timestamp accepted by existing acknowledgments of this failure. */
  acknowledgmentAt?: string;
  kind?: "context_overflow";
}

export interface SessionContext {
  used: number;
  window?: number;
  /** Latest request token categories reported by the source. */
  usage?: TokenUsage;
  /** Estimated Claude prompt-cache lifetime, anchored to the request rather than statusline refreshes. */
  cache?: { updatedAt: string; ttlMs: number; requestId?: string };
  /** Local estimate of conversation/tool text since the latest compaction. */
  messageTokens?: number;
  /** Remaining used tokens after the local message estimate. */
  systemToolTokens?: number;
  updatedAt: string;
  source?: "codex_rollout" | "codex_app_server" | "claude_transcript" | "claude_statusline";
}

export interface TokenUsage {
  input?: number;
  cachedInput?: number;
  cacheWriteInput?: number;
  output?: number;
  reasoningOutput?: number;
  total?: number;
}

export interface SessionDetails {
  model?: { id?: string; displayName?: string };
  provider?: { id?: string; host?: string };
  clientVersion?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  outputStyle?: string;
  approvalPolicy?: string;
  sandbox?: string;
  originator?: string;
  source?: string;
  costUsd?: number;
  durationMs?: number;
  apiDurationMs?: number;
  linesAdded?: number;
  linesRemoved?: number;
  tokens?: TokenUsage;
  lastRequestTokens?: TokenUsage;
  contextWindow?: number;
  exceeds200kTokens?: boolean;
  updatedAt: string;
}

export interface RateLimitWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt?: string;
}

export interface AccountLimits {
  machine: string;
  kind: string;
  primary?: RateLimitWindow;
  secondary?: RateLimitWindow;
  updatedAt: string;
}

export interface SourceCapabilities {
  liveDelta: boolean;
  status: boolean;
  control: boolean;
}

export interface InjectedContext {
  kind: string;
  label: string;
}

/** Public facts reported by the agent for one context compaction. */
export interface ContextCompaction {
  /** Earlier provisional tool identities proven to describe this compaction. */
  mergedCallIds?: string[];
  trigger?: "manual" | "auto";
  beforeTokens?: number;
  afterTokens?: number;
  durationMs?: number;
  summary?: string;
  /** Files and skills the agent carried into the compacted context. */
  references?: CompactionReference[];
}

export interface CompactionReference {
  kind: "file" | "skill";
  name: string;
  path?: string;
  /** Lines restored with the file. Absent when only its path was kept. */
  lines?: number;
}

export type HubEvent = {
  sessionId: string;
  seq: number;
  ts: string;
  raw?: unknown;
} & (
  | { type: "message"; role: "user" | "assistant" | "system"; text: string; itemId?: string; injected?: InjectedContext; images?: { src: string }[]; files?: { name: string; path: string }[]; questions?: ApprovalQuestion[]; delivery?: "async"; mergedInputs?: string[] }
  | { type: "subagent_message"; sender: string; recipient: string; messageType?: string; text: string; encrypted?: boolean; itemId?: string }
  | { type: "message_delta"; itemId: string; text: string }
  | { type: "reasoning"; text: string; itemId?: string }
  | { type: "tool_call"; callId: string; name: string; server?: string; title?: string; input?: unknown; compaction?: ContextCompaction; questions?: ApprovalQuestion[] }
  | { type: "tool_call_update"; callId: string; status?: TaskStatus; outputDelta?: string; output?: string; exitCode?: number; taskId?: string; background?: boolean; compaction?: ContextCompaction; questionResponse?: QuestionResponse }
  | { type: "plan"; entries: { text: string; status: "pending" | "in_progress" | "completed" }[] }
  | { type: "approval_request"; callId?: string; text: string; details?: string; requestId?: string; options?: ApprovalDecision[]; questions?: ApprovalQuestion[]; readOnly?: boolean }
  /** An approval left the pending state. Decision is absent when its outcome was handled elsewhere or is unknown. */
  | ({ type: "approval_resolved"; requestId: string } & QuestionResponse)
  | { type: "async_question_resolved"; requestId: string; decision: "cancel" }
  | { type: "status_changed"; status: SessionStatus; marker?: TurnMarker; error?: string; turnId?: string }
  | { type: "other"; label: string }
);

export interface UncollectedCodexResult {
  job: string;
  source?: "wrapper" | "hub" | "subscription";
  state?: JobState;
  sessionId?: string;
  /** Native Codex thread ID from the explicit session link, when available. */
  nativeId?: string;
  tag?: string;
  code: number;
  finished: number;
}

export interface SessionMeta {
  sessionId: string;
  /** Hub-level favorite flag. Persisted separately from source-owned session metadata. */
  favorite?: boolean;
  /** This favorite has no corresponding source session on its owning hub. */
  sourceMissing?: boolean;
  /** Previous local identity when a persisted adapter cache moves to a renamed machine. */
  previousSessionId?: string;
  machine: string;
  kind: string;
  nativeId: string;
  title?: string;
  cwd?: string;
  status: SessionStatus;
  /** The most recent turn result. Cleared when a new turn starts. */
  lastTurnMarker?: TurnMarker;
  /** Timestamp of the most recent turn marker, retained while a new turn runs. */
  lastTurnMarkerAt?: string;
  startedAt?: string;
  updatedAt?: string;
  /** ISO timestamp of the latest real user prompt that started a turn. */
  lastPromptAt?: string;
  /** Timestamp when the most recent turn started, including autonomous task notifications. */
  lastTurnStartedAt?: string;
  /** True while no real prompt, assistant content, reasoning, or tool call exists. */
  empty?: boolean;
  parentSessionId?: string;
  subagentOf?: string;
  /** Session this one continues after a conversation rewind. The UI shows both as one conversation. */
  rewoundFrom?: string;
  tasks?: SessionTask[];
  context?: SessionContext;
  details?: SessionDetails;
  stale?: boolean;
  staleReason?: "inactive" | "spinning" | "cached";
  lastError?: SessionError;
  /** Latest compaction failure reported by the agent; cleared by a later success. */
  compactError?: string;
  mcpUsage?: { lastCall: string; count: number; call?: string; seq?: number };
  /** Unanswered approval requests the hub can answer. Present only on controllable sessions. */
  pendingApprovals?: PendingApproval[];
  /** Unanswered Codex questions, retained after the turn ends. Active turns accept answers via steer. */
  pendingAsyncQuestion?: { questions: ApprovalQuestion[]; turnActive: boolean; requestId?: string };
  /** Finished external Codex jobs awaiting the parent's explicit continuation or dismissal. */
  uncollectedCodexResults?: UncollectedCodexResult[];
  terminal?: TerminalState;
  /** True while the hub control driver holds a live Claude child or attached Codex thread. */
  loaded?: boolean;
  controlSettings?: ControlSettings;
  /** True while the local driver can resume this session or control its attached client. */
  capabilities: SourceCapabilities;
}

export type ApprovalDecision = "accept" | "accept_session" | "decline" | "cancel";

/** Codex per-thread approval policy, independent of the generated protocol types. */
export type ApprovalPolicy = "untrusted" | "on-request" | "never" | {
  granular: {
    sandbox_approval: boolean;
    rules: boolean;
    skill_approval: boolean;
    request_permissions: boolean;
    mcp_elicitations: boolean;
  };
};

const granularApprovalKeys = ["sandbox_approval", "rules", "skill_approval", "request_permissions", "mcp_elicitations"] as const;

export function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  if (typeof value === "string") return value === "untrusted" || value === "on-request" || value === "never";
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, "granular")) return false;
  const granular = (value as Record<string, unknown>).granular;
  if (!granular || typeof granular !== "object" || Array.isArray(granular) || Object.keys(granular).length !== granularApprovalKeys.length) return false;
  return granularApprovalKeys.every(key => Object.hasOwn(granular, key) && typeof (granular as Record<string, unknown>)[key] === "boolean");
}

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export function isSandboxMode(value: unknown): value is SandboxMode {
  return value === "read-only" || value === "workspace-write" || value === "danger-full-access";
}

export interface ApprovalQuestion {
  id?: string;
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
}

/** Answers keyed by question text. Adapters also accept native question IDs. */
export type ApprovalAnswers = Record<string, string>;

export interface QuestionResponse {
  decision?: ApprovalDecision;
  answers?: ApprovalAnswers;
  notes?: ApprovalAnswers;
}

export interface PendingApproval {
  requestId: string;
  text: string;
  details?: string;
  callId?: string;
  options: ApprovalDecision[];
  /** Present for agent questions. Accepting requires answers. */
  questions?: ApprovalQuestion[];
  at: string;
}

export type PermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions";
/** Optional hub-managed Claude connection profile. "deepseek" loads the DeepSeek settings file into `--settings`. */
export type ClaudeProfile = "deepseek";
export interface TerminalState {
  state: "open" | "closed" | "unknown";
  pid?: number;
  busy?: boolean;
  holder?: "terminal" | "app-server" | "other";
  codexSource?: "cli" | "exec" | "subagent";
}
export type InputItem = { type: "image"; path: string } | { type: "file"; path: string; name: string } | { type: "skill"; name: string; path: string } | { type: "command"; name: string };
export interface ControlSettings {
  model?: string | null;
  effort?: string | null;
  approvalPolicy?: ApprovalPolicy | null;
  sandbox?: SandboxMode | null;
  permissionMode?: PermissionMode | null;
  profile?: ClaudeProfile | null;
}
export interface ComposerCommand {
  name: string;
  description: string;
  args?: string;
  group: "session" | "skill" | "command";
  source: "hub" | "builtin" | "skill" | "project" | "user" | "plugin";
  path?: string;
}
export interface ComposerModel { id: string; label: string; efforts?: string[]; defaultEffort?: string }
export interface ComposerConfiguration { defaults: ControlSettings; effective: ControlSettings }
export type SessionAction = "compact" | "review" | "fork" | "rename" | "undo" | "rewind";
/** Claude `rewind_files` control response: a dry run lists the files a rewind would restore or delete. */
export interface RewindFilesResult {
  canRewind: boolean;
  /** Prompt text from the rewound user message, ready for the new draft. */
  draft?: string;
  error?: string;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
  /** Tracked paths the rewind refused to touch because they are links or moved directories. */
  skippedLinks?: number;
}

export interface ControlStartRequest extends ControlSettings {
  cwd: string;
  prompt: string;
  items?: InputItem[];
}

/** Outcome of one turn started through SourceControl. */
export interface TurnResult {
  outcome: "completed" | "failed" | "interrupted";
  /** Final assistant message of the turn. */
  finalText?: string;
  error?: string;
  /** Disconnects, 429 and 5xx: the job runner may retry with a continuation turn. */
  transient?: boolean;
  /** Quota or usage limit: never retried. */
  quota?: boolean;
}

export interface TurnHandle {
  nativeId: string;
  done: Promise<TurnResult>;
}

export interface ForwardedInput {
  uuid?: string;
  consumed?: boolean;
  priority?: "later" | "now";
  batchId?: string;
  /** Durable native queue ownership, also recorded before admission is acknowledged. */
  nativeQueue?: boolean;
  clientId?: string;
  turnId?: string;
  uncertain?: boolean;
}

export interface InputAdmission extends ForwardedInput {
  done?: Promise<TurnResult>;
  onState?: (listener: (state: ForwardedInput) => void) => void;
}

export type InputPromotion =
  | { status: "promoted"; uuid: string; pending?: boolean }
  | { status: "consumed" }
  | { status: "withdrawn" | "unconfirmed"; reason: string };

/** Optional write side of a source. Core reaches it only through AgentSource.control. */
export interface SourceControl {
  /** Starts a new session with its first turn. Resolves once the native session id is known. */
  start(request: ControlStartRequest): Promise<TurnHandle>;
  /**
   * Starts a follow-up turn on an idle controllable session. Rejects with ControlError("busy") while a turn runs.
   * policy carries effective settings from the persisted job, including per-turn overrides after a hub restart.
   */
  send(nativeId: string, text: string, policy?: TurnPolicy): Promise<TurnHandle>;
  /** The driver checks terminal ownership inside steer, including direct calls without a job. */
  readonly checksTerminalOnSteer?: boolean;
  /**
   * Appends input to the active turn. trackTurn requests the result of the exact turn accepting the input.
   * onConsumed reports when the agent takes a deferred input out of its own queue.
   */
  steer?(nativeId: string, text: string, items?: InputItem[], expectedTurnId?: string, priority?: "next" | "now" | "later", trackTurn?: boolean): Promise<void | { uuid?: string; turnId?: string; done?: Promise<TurnResult>; onConsumed?: (listener: () => void) => void }>;
  /** Durable follow-up input whose result can belong to a subsequent native turn. */
  queueInput?(nativeId: string, text: string, items: InputItem[], clientId: string): Promise<InputAdmission>;
  /** Reattaches an already handed-off input by identity without submitting text again. */
  resumeInput?(nativeId: string, input: ForwardedInput): Promise<InputAdmission>;
  /** Stops the exact turn that consumed an already handed-off input. */
  stopInput?(nativeId: string, input: ForwardedInput): Promise<void>;
  /** Withdraws a native queued input. False means the agent already consumed it. */
  cancelInput?(nativeId: string, uuid: string): Promise<boolean>;
  /** Expedites a deferred input. Only a confirmed withdrawal without a replacement write is safe to replay. */
  promoteInput?(nativeId: string, uuid: string): Promise<InputPromotion>;
  interrupt(nativeId: string): Promise<void>;
  close?(nativeId: string): Promise<void>;
  respond(nativeId: string, requestId: string, decision: ApprovalDecision, answers?: ApprovalAnswers, notes?: ApprovalAnswers): Promise<void>;
  /** Raises a hub-answerable approval for a local hook. Never resolves "accept" without an explicit answer. */
  requestHookApproval?(nativeId: string, text: string, details: string, timeoutMs: number, signal: AbortSignal): Promise<"accept" | "decline" | "timeout">;
  /** Cancels a retained Codex question after its turn has ended. */
  cancelAsyncQuestion?(nativeId: string, requestId: string): Promise<void>;
  controllable(nativeId: string): boolean;
  /** Waits for a (re)connecting backend for a short grace period; resolves either way, callers recheck controllable. */
  ready?(): Promise<void>;
  commands?(cwd: string, nativeId?: string): Promise<ComposerCommand[]>;
  models?(): Promise<ComposerModel[]>;
  /** Effective read-only defaults used by the composer before a turn starts. */
  defaults?(cwd?: string, nativeId?: string): Promise<ControlSettings>;
  /** Model the agent uses when no model is configured, for display only. */
  action?(nativeId: string, action: SessionAction, args?: unknown): Promise<{ nativeId?: string; rewind?: RewindFilesResult; done?: Promise<TurnResult> }>;
  /** Applies control-driver settings that can change at runtime. */
  configure?(settings: { idleMinutes: number }): void;
  stop?(): Promise<void>;
}

export type ControlErrorCode = "unavailable" | "not_controllable" | "busy" | "terminal_open" | "not_found" | "invalid" | "not_queued" | "input_consumed" | "input_not_cancellable";

export class ControlError extends Error {
  readonly code: ControlErrorCode;
  constructor(code: ControlErrorCode, message: string) { super(message); this.code = code; this.name = "ControlError"; }
}

/** Effective settings and attachments for a follow-up turn. */
export type TurnPolicy = ControlSettings & { items?: InputItem[]; confirmTerminal?: boolean };

export type JobKind = "codex" | "claude" | "agy";
export type JobState = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface JobRetry {
  /** One-based upcoming retry. The original attempt is excluded. */
  attempt: number;
  maxAttempts: number;
  nextRetryAt: string;
  lastError: string;
}

/** One unit of dispatched work: a new session (cwd + prompt) or a follow-up turn (sessionId + prompt). */
export interface Job extends ControlSettings {
  id: string;
  clientRequestId?: string;
  /** This job was delivered in the same turn as the referenced leading job. */
  mergedInto?: string;
  /** Input handed to the native agent, possibly awaiting its own subsequent turn. */
  forwardedInput?: ForwardedInput;
  /** Recorded before sending a durable native queue admission so recovery never resubmits it. */
  nativeAdmission?: { clientId: string };
  kind: JobKind;
  state: JobState;
  prompt: string;
  /** A hub session action parsed from a direct slash command. */
  action?: SessionAction;
  actionArgs?: unknown;
  cwd?: string;
  /** Hub session id of the controlled session; set once known. Absent for agy, which has no source. */
  sessionId?: string;
  parentSessionId?: string;
  /** How completion was surfaced to the dispatching parent, persisted for restart idempotency. */
  parentReportState?: "pending" | "direct" | "reminder" | "read" | "dismissed" | "handled";
  parentReportJobId?: string;
  parentReportWaitForTerminalClose?: boolean;
  parentResultReadAt?: string;
  /** The source job whose completion this parent follow-up reports. */
  reportForJobId?: string;
  tag?: string;
  items?: InputItem[];
  confirmTerminal?: boolean;
  attempts: number;
  retry?: JobRetry;
  createdAt: string;
  /** Order of insertion in the hub's job store, including jobs created in the same millisecond. */
  queueOrder?: number;
  startedAt?: string;
  endedAt?: string;
  finalText?: string;
  error?: string;
  /** 0 completed, 1 failed, 75 gave up (quota or retries exhausted), 130 cancelled. */
  exitCode?: number;
}

/** A session's one-time request to hear about work it did not dispatch. Independent of the target's parent link. */
export interface TaskSubscription {
  id: string;
  subscriberId: string;
  targetKind: "job" | "session";
  targetId: string;
  /** Start of the direct report window. */
  createdAt: string;
  state: "pending" | "direct" | "reminder" | "read" | "dismissed" | "handled";
  outcome?: JobState;
  code?: number;
  endedAt?: string;
  reportJobId?: string;
  waitForTerminalClose?: boolean;
}

export interface AgentSource {
  kind: string;
  capabilities: SourceCapabilities;
  // Durable adapters own event sequences and storage. Core broadcasts their events.
  durableHistory?: boolean;
  start(emit: (e: HubEvent) => void, upsert?: (meta: SessionMeta) => void): Promise<void>;
  stop(): Promise<void>;
  listSessions(): Promise<SessionMeta[]>;
  readEvents(nativeSessionId: string, since?: Cursor, limit?: number): Promise<Page<HubEvent>>;
  /** Reads a finite snapshot of the full session for export, rehydrating bounded fields. */
  exportEvents?(nativeSessionId: string, signal: AbortSignal): AsyncIterable<HubEvent>;
  readBefore?(nativeSessionId: string, before: Cursor, limit: number): Promise<Page<HubEvent>>;
  reportContext?(payload: unknown): Promise<SessionMeta | undefined>;
  accountLimits?(): AccountLimits | undefined;
  diagnostics?(): AppServerHealth[] | ClaudeHealth | CodexHealth;
  restartAppServer?(): Promise<void>;
  codexHealth?(): CodexHealth;
  observeEvents?(listener: (event: HubEvent) => void): void;
  /** Applies hub settings changed at runtime. */
  configure?(settings: SourceSettings): void;
  control?: SourceControl;
  refreshTerminal?(nativeId: string): Promise<TerminalState | undefined>;
  readTaskOutput?(nativeId: string, taskId: string, since: number, limit: number): Promise<TaskOutput>;
}

/** Hub settings that sources apply without a restart. */
export interface SourceSettings {
  contextWindows: Record<string, number>;
  codexStalledMinutes: number;
  codexSpinAction?: "flag" | "interrupt";
  recentWindowHours?: number;
  claudeIdleMinutes?: number;
}

export interface AppServerHealth {
  url: string;
  connected: boolean;
  managed?: boolean;
  canRestart?: boolean;
  restarting?: boolean;
  pid?: number;
  lastError?: string;
  threads: string[];
}

export interface CodexHealth {
  hooks: {
    state: "installed" | "not_installed" | "untrusted" | "disabled" | "unknown";
    trusted?: number;
    untrusted?: number;
    disabled?: number;
    lastReceivedAt?: string;
  };
}

export interface ClaudeHealth {
  /** Installation is checked once when the source starts. Undefined means settings could not be read. */
  hooks: { installed?: boolean; lastReceivedAt?: string };
  sessions: {
    sessionId: string;
    title?: string;
    status: SessionStatus;
    terminalOpen: boolean;
    loaded: boolean;
  }[];
}
