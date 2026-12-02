import type { ApprovalPolicy, ComposerConfiguration, ComposerModel, ComposerSettings, InputItem, Job, JobKind, MachineMeta, SessionMeta } from "./model";
import { isApprovalPolicy, isSandboxMode } from "./model.ts";
import { attachmentText as a, composerText as c, controlText as t } from "./strings.ts";
import { readPreference, savePreference } from "./utils.ts";

export function activeJob(job: Job): boolean {
  return job.state === "queued" || job.state === "running";
}

export function sortJobs(jobs: Job[]): Job[] {
  const sorted = [...jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  let recent = 0;
  return sorted.filter(job => activeJob(job) || recent++ < 100);
}

export function queuedSessionJobs(jobs: Job[], sessionId: string): Job[] {
  return jobs.filter(job => job.sessionId === sessionId && job.state === "queued").sort((a, b) =>
    (a.queueOrder ?? 0) - (b.queueOrder ?? 0) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function sessionJobError(job: Job | undefined, dismissedId: string | undefined, lastPromptAt?: string, shownError?: string): string | undefined {
  if (job?.state !== "failed" || job.id === dismissedId) return undefined;
  // The timeline already renders the session's own error card; repeating it under the composer is noise.
  if (shownError && job.error && shownError.trim() === job.error.trim()) return undefined;
  // A prompt sent after the failure (e.g. from the terminal) makes the failure history, not current state.
  const ended = Date.parse(job.endedAt ?? job.createdAt), prompted = lastPromptAt ? Date.parse(lastPromptAt) : NaN;
  if (prompted > ended) return undefined;
  return job.error || t.failed;
}

export function composerDisabledReason(session: SessionMeta, online: boolean,
  access: { local: boolean; allowed: boolean } = { local: true, allowed: true }): string | undefined {
  if (!access.local && (!online || session.stale || !session.capabilities?.control)) return c.remoteReason;
  if (!access.allowed) return t.denied;
  if (!session.capabilities?.control) return c.notControllable;
  if (!online || session.stale) return t.disconnected;
  if (session.status === "waiting_approval" || session.pendingApprovals?.length) return t.approvalFirst;
  if (session.terminal?.state === "open" && session.terminal.busy) return c.terminalRunning;
  return undefined;
}

export function machineAllowsSessionControl(session: SessionMeta, machine: MachineMeta | undefined): boolean {
  return machine?.local === true || machine?.online === true && session.capabilities?.control === true && !session.stale;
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
  return {
    ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}),
    ...(kind === "codex" ? { ...(approvalPolicy !== undefined ? { approvalPolicy } : {}), ...(sandbox !== undefined ? { sandbox } : {}) }
      : permissionMode !== undefined ? { permissionMode } : {}),
  };
}

type ComposerDefaults = { kind?: JobKind } & Partial<Record<JobKind, ComposerSettings>>;

export function defaultSettings(kind: JobKind): ComposerSettings {
  return {};
}

export function rememberSettings(kind: JobKind, settings: ComposerSettings) {
  savePreference("composerDefaults", { kind });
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
  return kind === "claude" || kind === "agy" ? kind : "codex";
}

export function newConversationHash(cwd = "", kind = lastAgent()): string {
  return `#/new?cwd=${encodeURIComponent(cwd)}&kind=${kind}`;
}

export function newConversationFromHash(hash: string): { cwd: string; kind: JobKind } | undefined {
  if (!/^#\/new(?:\?|$)/.test(hash)) return undefined;
  const params = new URLSearchParams(hash.split("?")[1]);
  const kind = params.get("kind");
  return { cwd: params.get("cwd") ?? "", kind: kind === "claude" || kind === "agy" ? kind : "codex" };
}

export function directoryName(cwd: string): string {
  return cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd || t.cwd;
}

export function sameDirectory(a: string | undefined, b: string | undefined): boolean {
  const normalize = (path = "") => /^[a-z]:|^\\\\/i.test(path)
    ? path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : path.replace(/\/+$/, "");
  return normalize(a) === normalize(b);
}

export function recentLocalDirectories(sessions: SessionMeta[], localMachines: string[]): string[] {
  const result: string[] = [];
  const sorted = [...sessions].sort((a, b) => (b.lastPromptAt || b.startedAt || b.updatedAt || "").localeCompare(a.lastPromptAt || a.startedAt || a.updatedAt || ""));
  for (const session of sorted) {
    if (localMachines.includes(session.machine) && session.cwd && !result.some(cwd => sameDirectory(cwd, session.cwd))) result.push(session.cwd);
  }
  return result.slice(0, 12);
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
  if ("name" in item) return { id, name: item.name, item };
  const upload = /(?:^|[/\\])uploads[/\\]\d{4}-\d{2}-\d{2}[/\\]([a-f0-9-]{36})-([^/\\]+)$/i.exec(item.path);
  return { id, name: upload?.[2] ?? directoryName(item.path), item, src: upload ? "/api/uploads/" + upload[1] : undefined };
}

export function draftKey(sessionId: string | undefined, cwd: string): string {
  return sessionId ?? `new:${cwd}`;
}

export function loadDraft(key: string): Draft {
  const draft = readPreference<Record<string, Draft>>("drafts", {})[key] ?? { text: "" };
  const tokens = draft.tokens ?? draft.items?.map((item, index) => inputItemToken(item, "legacy-" + index));
  return { text: draft.text, tokens: tokens?.map(token => ({ ...token,
    src: token.src?.startsWith("blob:") ? undefined : token.src,
    ...(token.uploading ? { uploading: false, error: a.uploadInterrupted } : {}),
  })) };
}

export function storeDraft(key: string, draft: Draft) {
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
