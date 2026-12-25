import type { ApprovalPolicy, ClaudeProfile, ComposerConfiguration, ComposerModel, ComposerSettings, InputItem, Job, JobKind, MachineMeta, SessionMeta } from "./model";
import { isApprovalPolicy, isSandboxMode } from "./model.ts";
import { attachmentText as a, composerText as c, controlText as t } from "./strings.ts";
import { newClientId, readPreference, savePreference } from "./utils.ts";
import { lineSuffix, messageFile, splitExcerpts } from "../../src/model/excerpts.ts";
import { sameFailure, type Failure } from "../../src/model/failures.ts";

export function activeJob(job: Job): boolean {
  return job.state === "queued" || job.state === "running";
}

export function sortJobs(jobs: Job[]): Job[] {
  const sorted = [...jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  let recent = 0;
  return sorted.filter(job => activeJob(job) || recent++ < 100);
}

export function queuedSessionJobs(jobs: Job[], sessionId: string): Job[] {
  return jobs.filter(job => job.sessionId === sessionId && job.state === "queued" && !job.mergedInto).sort((a, b) =>
    (a.queueOrder ?? 0) - (b.queueOrder ?? 0) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function sessionJobError(job: Job | undefined, dismissedId: string | undefined,
  session?: Pick<SessionMeta, "lastPromptAt" | "lastTurnMarker" | "lastTurnMarkerAt" | "status" | "stale" | "pendingAsyncQuestion">,
  shownFailures: Failure[] = []): string | undefined {
  if (job?.state !== "failed" || job.id === dismissedId) return undefined;
  // The timeline already renders the session's own error card; repeating it under the composer is noise.
  if (job.error && shownFailures.some(failure => sameFailure(failure, { message: job.error!, at: job.endedAt ?? job.createdAt }))) return undefined;
  // A prompt sent after the failure (e.g. from the terminal) makes the failure history, not current state.
  const ended = Date.parse(job.endedAt ?? job.createdAt), prompted = Date.parse(session?.lastPromptAt ?? "");
  if (prompted > ended) return undefined;
  if (job.error?.trim().toLowerCase() === "hub restarted" && job.attempts > 0) {
    // Restart records lost job tracking. Native work can continue or finish before recovery stamps endedAt.
    const started = Date.parse(job.startedAt ?? job.createdAt);
    const completed = Date.parse(session?.lastTurnMarkerAt ?? "");
    if (session?.lastTurnMarker === "completed" && completed >= started && (!session.lastPromptAt || completed >= prompted)) return undefined;
    const active = session?.status === "running" || session?.status === "compacting" ||
      session?.status === "waiting_approval" && session.pendingAsyncQuestion?.turnActive !== false;
    if (active && !session?.stale && prompted >= started) return undefined;
  }
  return job.error || t.failed;
}

export function composerDisabledReason(session: SessionMeta, online: boolean,
  access: { local: boolean; allowed: boolean; remoteAllowed?: boolean; retrying?: boolean } = { local: true, allowed: true }): string | undefined {
  if (!access.allowed) return t.denied;
  if (!access.local && access.remoteAllowed === false) return c.remoteReason;
  // A local session whose status merely stopped updating can still be tried; the server rejects it if a turn really runs.
  const stale = session.stale && !access.retrying && !(access.local && session.staleReason === "inactive");
  if (!access.local && (!online || stale)) return c.remoteOffline;
  if (!session.capabilities?.control && !access.retrying) return access.local ? c.notControllable : c.remoteNotControllable;
  if (!online) return t.disconnected;
  if (stale) return staleSessionReason(session);
  if (!access.retrying && (session.status === "waiting_approval" && !session.pendingAsyncQuestion || session.pendingApprovals?.length)) return t.approvalFirst;
  return terminalBusyReason(session);
}

export function staleSessionReason(session: Pick<SessionMeta, "staleReason">): string {
  if (session.staleReason === "spinning") return t.staleSpinning;
  if (session.staleReason === "inactive") return t.staleInactive;
  return t.disconnected;
}

export function terminalBusyReason(session: SessionMeta | undefined): string | undefined {
  const terminal = session?.terminal;
  if (terminal?.state !== "open" || !terminal.busy) return undefined;
  if (terminal.codexSource === "exec") return c.codexExecOpen;
  if (terminal.codexSource === "subagent") return c.codexSubagentOpen;
  return c.terminalRunning;
}

export function machineAllowsSessionControl(session: SessionMeta, machine: MachineMeta | undefined): boolean {
  return machine?.local === true || machine?.online === true && machine.controlAllowed !== false && session.capabilities?.control === true && !session.stale;
}

export function machineAllowsNewConversation(machine: MachineMeta | undefined): boolean {
  return machine?.local === true || machine?.online === true && machine.controlAllowed === true;
}

function withMachineQuery(path: string, machine?: string): string {
  return machine ? `${path}${path.includes("?") ? "&" : "?"}machine=${encodeURIComponent(machine)}` : path;
}

export function conversationApiPath(path: string, machine?: string): string {
  return machine ? withMachineQuery(`/api/peer-conversation/${path}`, machine) : `/api/${path}`;
}

export function healthAllowsControl(health: { controlAllowed?: boolean; directoryFilters?: unknown }, hostname: string): boolean {
  if (typeof health.controlAllowed === "boolean") return health.controlAllowed;
  // Existing hubs expose client settings only through their local listener.
  return /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i.test(hostname) && health.directoryFilters !== undefined;
}

export type PermissionPreset = "guarded" | "readOnly" | "fullAccess" | "ask" | "acceptEdits" | "plan" | "custom";

export function permissionPresets(kind: string): PermissionPreset[] {
  return kind === "codex" ? ["guarded", "readOnly", "fullAccess", "custom"] : ["ask", "acceptEdits", "plan", "fullAccess"];
}

export function presetSettings(kind: string, preset: PermissionPreset): ComposerSettings {
  if (kind === "codex") {
    if (preset === "guarded") return { sandbox: "workspace-write", approvalPolicy: "on-request" };
    if (preset === "readOnly") return { sandbox: "read-only", approvalPolicy: "on-request" };
    if (preset === "fullAccess") return { sandbox: "danger-full-access", approvalPolicy: "never" };
    return {};
  }
  const modes = { ask: "default", acceptEdits: "acceptEdits", plan: "plan", fullAccess: "bypassPermissions" } as const;
  return preset in modes ? { permissionMode: modes[preset as keyof typeof modes] } : {};
}

export function permissionPreset(kind: string, settings: ComposerSettings): PermissionPreset {
  if (kind !== "codex") {
    if (settings.permissionMode === "acceptEdits") return "acceptEdits";
    if (settings.permissionMode === "plan") return "plan";
    if (settings.permissionMode === "bypassPermissions") return "fullAccess";
    return "ask";
  }
  if (!settings.sandbox && !settings.approvalPolicy || settings.sandbox === "workspace-write" && settings.approvalPolicy === "on-request") return "guarded";
  if (settings.sandbox === "read-only" && (!settings.approvalPolicy || settings.approvalPolicy === "on-request")) return "readOnly";
  if (settings.sandbox === "danger-full-access" && settings.approvalPolicy === "never") return "fullAccess";
  return "custom";
}

export const rulesPolicy: ApprovalPolicy = { granular: {
  sandbox_approval: false, rules: true, skill_approval: false, request_permissions: false, mcp_elicitations: true,
} };

export function requestSettings(kind: string, settings: ComposerSettings): ComposerSettings {
  if (kind === "agy") return {};
  const { model, effort, approvalPolicy, sandbox, permissionMode } = settings;
  const deepseek = kind === "claude" && settings.profile === "deepseek";
  return {
    ...(!deepseek && model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}),
    ...(kind === "codex" ? { ...(approvalPolicy !== undefined ? { approvalPolicy } : {}), ...(sandbox !== undefined ? { sandbox } : {}) }
      : permissionMode !== undefined ? { permissionMode } : {}),
    ...(deepseek ? { profile: "deepseek" } : {}),
  };
}

type ComposerDefaults = { kind?: JobKind; profile?: ClaudeProfile } & Partial<Record<JobKind, ComposerSettings>>;

export function defaultSettings(kind: JobKind): ComposerSettings {
  return {};
}

export function rememberSettings(kind: JobKind, settings: ComposerSettings) {
  savePreference("composerDefaults", { kind, ...(kind === "claude" && settings.profile === "deepseek" ? { profile: "deepseek" } : {}) });
}

export function effectiveComposerSettings(settings: ComposerSettings, configuration?: ComposerConfiguration, session?: SessionMeta): ComposerSettings {
  const effective = { ...configuration?.effective };
  const details = session?.details;
  if (details?.model?.id) effective.model = details.model.id;
  if (details?.effort) effective.effort = details.effort;
  if (details?.permissionMode) effective.permissionMode = details.permissionMode;
  if (isApprovalPolicy(details?.approvalPolicy)) effective.approvalPolicy = details.approvalPolicy;
  if (isSandboxMode(details?.sandbox)) effective.sandbox = details.sandbox;
  for (const [key, value] of Object.entries({ ...session?.controlSettings, ...settings })) Object.assign(effective, { [key]: value ?? configuration?.defaults[key as keyof ComposerSettings] });
  return effective;
}

export function composerModel(model: string | null | undefined, models: ComposerModel[]): ComposerModel | undefined {
  return models.find(value => value.id === model) ?? models.find(value => model?.startsWith(`claude-${value.id}-`));
}

export function lastAgent(): JobKind {
  const kind = readPreference<ComposerDefaults>("composerDefaults", {}).kind;
  return kind === "claude" ? kind : "codex";
}

function lastAgentProfile(): ClaudeProfile | undefined {
  const defaults = readPreference<ComposerDefaults>("composerDefaults", {});
  return defaults.kind === "claude" && defaults.profile === "deepseek" ? "deepseek" : undefined;
}

export function newConversationHash(cwd = "", kind?: JobKind, machine?: string, profile?: ClaudeProfile): string {
  const resolvedKind = kind ?? lastAgent();
  const resolvedProfile = profile ?? (kind === undefined ? lastAgentProfile() : undefined);
  const query = `#/new?cwd=${encodeURIComponent(cwd)}&kind=${resolvedKind}${resolvedKind === "claude" && resolvedProfile === "deepseek" ? "&profile=deepseek" : ""}`;
  return withMachineQuery(query, machine);
}

export function newConversationFromHash(hash: string): { cwd: string; kind: JobKind; machine?: string; profile?: ClaudeProfile } | undefined {
  if (!/^#\/new(?:\?|$)/.test(hash)) return undefined;
  const params = new URLSearchParams(hash.split("?")[1]);
  const kind = params.get("kind");
  const machine = params.get("machine");
  const resolvedKind = kind === "claude" ? kind : "codex";
  const profile = resolvedKind === "claude" && params.get("profile") === "deepseek" ? "deepseek" : undefined;
  return { cwd: params.get("cwd") ?? "", kind: resolvedKind, ...(machine ? { machine } : {}), ...(profile ? { profile } : {}) };
}

export function directoryName(cwd: string): string {
  return cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd || t.cwd;
}

function normalizedDirectory(path = ""): string {
  return /^[a-z]:|^\\\\/i.test(path)
    ? path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : path.replace(/\/+$/, "");
}

export function sameDirectory(a: string | undefined, b: string | undefined): boolean {
  return normalizedDirectory(a) === normalizedDirectory(b);
}

export function recentDirectories(sessions: SessionMeta[], machines: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const sorted = sessions.filter(session => machines.includes(session.machine));
  sorted.sort((a, b) => (b.lastPromptAt || b.startedAt || b.updatedAt || "").localeCompare(a.lastPromptAt || a.startedAt || a.updatedAt || ""));
  for (const { cwd } of sorted) {
    if (!cwd) continue;
    const key = normalizedDirectory(cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cwd);
    if (result.length === 12) break;
  }
  return result;
}

export interface ComposerKey {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export function sendsPrompt(event: ComposerKey): boolean {
  return event.key === "Enter" && !event.shiftKey && !event.altKey && !event.isComposing && event.keyCode !== 229;
}

export interface ComposerToken {
  id: string;
  name: string;
  item?: InputItem;
  src?: string;
  size?: number;
  external?: boolean;
  uploading?: boolean;
  progress?: number;
  error?: string;
}
export type Draft = { text: string; items?: InputItem[]; tokens?: ComposerToken[] };

export function inputItemToken(item: InputItem, id: string): ComposerToken {
  if ("name" in item) return { id, name: item.type === "file" ? item.name + lineSuffix(messageFile(item).lines) : item.name, item };
  const upload = /(?:^|[/\\])uploads[/\\]\d{4}-\d{2}-\d{2}[/\\]([a-f0-9-]{36})-([^/\\]+)$/i.exec(item.path);
  return { id, name: upload?.[2] ?? directoryName(item.path), item, src: upload ? "/api/uploads/" + upload[1] : undefined };
}

export function draftKey(sessionId: string | undefined, cwd: string, machine?: string): string {
  return sessionId ?? (machine ? `new-peer:${encodeURIComponent(machine)}:${cwd}` : `new:${cwd}`);
}

export function loadDraft(key: string): Draft {
  if (pendingDrafts.size) flushDrafts();
  const draft = readPreference<Record<string, Draft>>("drafts", {})[key] ?? { text: "" };
  const tokens = draft.tokens ?? draft.items?.map((item, index) => inputItemToken(item, "legacy-" + index));
  // A rewound prompt comes back as the text the agent received, with its excerpts inline.
  const { text, items } = splitExcerpts(draft.text);
  const excerpts = items.map(item => inputItemToken(item, newClientId()));
  return { text, tokens: tokens || excerpts.length ? [...(tokens ?? []).map(token => ({ ...token,
    src: token.src?.startsWith("blob:") ? undefined : token.src,
    ...(token.uploading ? { uploading: false, error: a.uploadInterrupted } : {}),
  })), ...excerpts] : undefined };
}

// Typing updates the draft on every keystroke. Rewriting the whole drafts record to
// localStorage each time is synchronous work on the input path, so keystrokes are
// coalesced and written shortly after typing pauses, or when the page is hidden.
const pendingDrafts = new Map<string, Draft>();
let draftTimer: ReturnType<typeof setTimeout> | undefined;

export function flushDrafts() {
  clearTimeout(draftTimer);
  draftTimer = undefined;
  const entries = [...pendingDrafts];
  pendingDrafts.clear();
  for (const [key, draft] of entries) storeDraft(key, draft);
}

export function storeDraftLater(key: string, draft: Draft) {
  pendingDrafts.set(key, draft);
  draftTimer ??= setTimeout(flushDrafts, 400);
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  window.addEventListener("pagehide", flushDrafts);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushDrafts(); });
}

export function storeDraft(key: string, draft: Draft) {
  pendingDrafts.delete(key);
  const drafts = readPreference<Record<string, Draft>>("drafts", {});
  if (draft.text || draft.items?.length || draft.tokens?.length) drafts[key] = draft;
  else delete drafts[key];
  savePreference("drafts", drafts);
}

// Consent lasts until the page is reloaded, independently of persisted drafts.
const terminalConsent = new Set<string>();

export function terminalNeedsConfirmation(session: SessionMeta): boolean {
  return session.terminal?.state === "open" && !session.terminal.busy && !terminalConsent.has(session.sessionId);
}

export function rememberTerminalConsent(sessionId: string) {
  terminalConsent.add(sessionId);
}
