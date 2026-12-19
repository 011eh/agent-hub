import { copyFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname } from "node:path";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { configDefaults, configFromFile, configIssues, readConfigFile, type ConfigIssue, type HubConfig, type PeerConfig } from "../config.ts";
import { redactUrl } from "./observability.ts";
import type { ClientSettings, EditableSettings as BaseEditableSettings, PeerSettingsEntry, SettingsView as BaseSettingsView } from "../model/system.ts";
import type { MachineDevice } from "../model/index.ts";
export type { ClientSettings, PeerSettingsEntry } from "../model/system.ts";

export type EditableSettings = BaseEditableSettings & {
  dispatch: Required<NonNullable<HubConfig["dispatch"]>>;
};
export type SettingsView = Omit<BaseSettingsView, "editable"> & { editable: EditableSettings };

export const editableFields = ["machineLabel", "machineColor", "machineIcon", "peers", "directoryFilters", "contextWindows", "codexStalledMinutes", "codexSpinAction", "recentWindowHours", "olderAfterDays", "directorySessionLimit", "collapseInactiveDirectories", "dispatch", "control"] as const;
export const restartRequiredFields = ["ringSize", "logRetention", "mcpCallRetention", "port", "database", "lan", "sources", "webRoot"];

// Peer mutation operations sent as part of the peers array — peers are now full objects, not label-only.
export interface PeerPatch {
  /** Existing peer name (required). */
  name: string;
  /** New label; empty string clears. */
  label?: string;
  color?: string;
  icon?: string;
  /** New URL — must pass validation. */
  url?: string;
  /** New token; empty or absent keeps the existing stored token. */
  token?: string;
  /** Enable or disable. */
  enabled?: boolean;
}

export interface PeerAdd {
  name: string;
  url: string;
  /** Required on add. */
  token: string;
  label?: string;
  color?: string;
  icon?: string;
  enabled?: boolean;
}

export class SettingsError extends Error {
  readonly fields: Record<string, string>;
  constructor(issues: ConfigIssue[]) {
    super(issues[0]?.message ?? "Invalid settings");
    this.fields = {};
    for (const issue of issues) this.fields[issue.field] ??= issue.message;
  }
}

export function clientSettings(config: HubConfig): ClientSettings {
  return {
    directoryFilters: { collapse: [...config.directoryFilters?.collapse ?? []], hide: [...config.directoryFilters?.hide ?? []] },
    recentWindowHours: config.recentWindowHours ?? configDefaults.recentWindowHours,
    olderAfterDays: config.olderAfterDays ?? configDefaults.olderAfterDays,
    directorySessionLimit: config.directorySessionLimit ?? configDefaults.directorySessionLimit,
    collapseInactiveDirectories: config.collapseInactiveDirectories ?? configDefaults.collapseInactiveDirectories,
  };
}

/** Build a PeerSettingsEntry from a PeerConfig (never exposes the token). */
function peerEntry(peer: PeerConfig, envOverridden = false): PeerSettingsEntry {
  return {
    name: peer.name,
    label: peer.label ?? "",
    color: peer.color ?? "",
    // Empty means the peer's own icon applies.
    icon: peer.icon ?? "",
    url: redactUrl(peer.url),
    tokenSet: Boolean(peer.token?.trim()),
    enabled: peer.enabled !== false,
    envOverridden,
  };
}

export function settingsView(config: HubConfig, device?: MachineDevice): SettingsView {
  const enabled = Object.entries(config.sources ?? {}).filter(([, value]) => value).map(([name]) => name);
  if (config.fake && !enabled.includes("fake")) enabled.push("fake");
  const peersEnvOverridden = Boolean(config.envOverrides?.peers);
  return {
    path: config.configPath ?? null,
    writable: Boolean(config.configPath),
    editable: {
      machineLabel: config.machineLabel ?? "",
      machineColor: config.machineColor ?? "",
      machineIcon: config.machineIcon ?? "",
      peers: config.peers.map(peer => ({ name: peer.name, label: peer.label ?? "", color: peer.color ?? "", icon: peer.icon ?? "", enabled: peer.enabled !== false })),
      contextWindows: { ...config.contextWindows },
      codexStalledMinutes: config.codexStalledMinutes ?? configDefaults.codexStalledMinutes,
      codexSpinAction: config.codexSpinAction ?? configDefaults.codexSpinAction,
      dispatch: {
        maxConcurrent: config.dispatch?.maxConcurrent ?? configDefaults.dispatch.maxConcurrent,
        retry: config.dispatch?.retry ?? configDefaults.dispatch.retry,
        claudeIdleMinutes: config.dispatch?.claudeIdleMinutes ?? configDefaults.dispatch.claudeIdleMinutes,
        directReportMinutes: config.dispatch?.directReportMinutes ?? configDefaults.dispatch.directReportMinutes,
        codexResultCommand: config.dispatch?.codexResultCommand ?? configDefaults.dispatch.codexResultCommand,
        codex: structuredClone(config.dispatch?.codex ?? {}),
      },
      ...clientSettings(config),
    },
    peers: config.peers.map(peer => peerEntry(peer, peersEnvOverridden)),
    readOnly: {
      machine: config.machine,
      hostname: hostname(),
      device: device ?? "desktop",
      ringSize: config.ringSize,
      logRetention: config.logRetention ?? configDefaults.logRetention,
      mcpCallRetention: config.mcpCallRetention ?? configDefaults.mcpCallRetention,
      port: config.port,
      database: config.database,
      lan: config.lan ? { listen: config.lan.listen, tokenSet: Boolean(config.lan.token) } : null,
      sources: enabled,
      peers: config.peers.map(peer => ({ name: peer.name, url: redactUrl(peer.url) })),
      webRoot: config.webRoot,
    },
    envOverrides: { ...config.envOverrides },
    restartRequired: restartRequiredFields,
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const stringList = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === "string");

/** Checks the request body shape; value rules are left to configIssues. */
function patchIssues(body: unknown, envOverrides: Record<string, string>): ConfigIssue[] {
  if (!isObject(body)) return [{ field: "body", message: "settings must be a JSON object" }];
  const issues: ConfigIssue[] = [];
  for (const key of Object.keys(body)) if (!(editableFields as readonly string[]).includes(key)) issues.push({ field: key, message: `${key} cannot be changed at runtime` });
  if ("machineLabel" in body && typeof body.machineLabel !== "string") issues.push({ field: "machineLabel", message: "machineLabel must be a string" });
  if ("machineColor" in body && typeof body.machineColor !== "string") issues.push({ field: "machineColor", message: "machineColor must be a string" });
  if ("machineIcon" in body && typeof body.machineIcon !== "string") issues.push({ field: "machineIcon", message: "machineIcon must be a string" });
  if ("peers" in body) {
    if (envOverrides.peers) issues.push({ field: "peers", message: `peers are set by ${envOverrides.peers}` });
    else if (!Array.isArray(body.peers)) {
      issues.push({ field: "peers", message: "peers must be an array" });
    } else {
      for (const peer of body.peers) {
        if (!isObject(peer) || typeof peer.name !== "string") { issues.push({ field: "peers", message: "each peer must be an object with a name string" }); break; }
        const field = `peers.${peer.name}`;
        // All known keys are allowed; unknown keys cause an error.
        const knownKeys = new Set(["name", "label", "color", "icon", "url", "token", "enabled", "_action"]);
        const unknownKeys = Object.keys(peer).filter(k => !knownKeys.has(k));
        if (unknownKeys.length) issues.push({ field, message: `unknown peer keys: ${unknownKeys.join(", ")}` });
        if (peer.label !== undefined && typeof peer.label !== "string") issues.push({ field: `${field}.label`, message: "peer label must be a string" });
        if (peer.color !== undefined && typeof peer.color !== "string") issues.push({ field: `${field}.color`, message: "peer color must be a string" });
        if (peer.icon !== undefined && typeof peer.icon !== "string") issues.push({ field: `${field}.icon`, message: "peer icon must be a string" });
        if (peer.url !== undefined && typeof peer.url !== "string") issues.push({ field: `${field}.url`, message: "peer url must be a string" });
        if (peer.token !== undefined && typeof peer.token !== "string") issues.push({ field: `${field}.token`, message: "peer token must be a string" });
        if (peer.enabled !== undefined && typeof peer.enabled !== "boolean") issues.push({ field: `${field}.enabled`, message: "peer enabled must be a boolean" });
        if (peer._action !== undefined && peer._action !== "add" && peer._action !== "delete") issues.push({ field, message: "peer _action must be add or delete" });
      }
    }
  }
  if ("directoryFilters" in body) {
    const filters = body.directoryFilters;
    if (!isObject(filters)) issues.push({ field: "directoryFilters", message: "directoryFilters must be an object" });
    else for (const key of ["collapse", "hide"]) if (!stringList(filters[key])) issues.push({ field: `directoryFilters.${key}`, message: `directoryFilters.${key} must be a string array` });
  }
  if ("contextWindows" in body && !isObject(body.contextWindows)) issues.push({ field: "contextWindows", message: "contextWindows must be an object" });
  for (const key of ["codexStalledMinutes", "recentWindowHours", "olderAfterDays", "directorySessionLimit"]) if (key in body && typeof body[key] !== "number") issues.push({ field: key, message: `${key} must be a number` });
  if ("codexSpinAction" in body && typeof body.codexSpinAction !== "string") issues.push({ field: "codexSpinAction", message: "codexSpinAction must be a string" });
  if ("collapseInactiveDirectories" in body && typeof body.collapseInactiveDirectories !== "boolean") issues.push({ field: "collapseInactiveDirectories", message: "collapseInactiveDirectories must be a boolean" });
  for (const key of ["dispatch", "control"] as const) {
    if (!(key in body)) continue;
    const value = body[key];
    if (!isObject(value)) { issues.push({ field: key, message: `${key} must be an object` }); continue; }
    const allowed = key === "dispatch" ? ["maxConcurrent", "retry", "claudeIdleMinutes", "directReportMinutes", "codexResultCommand", "codex"] : ["lan"];
    for (const field of Object.keys(value)) if (!allowed.includes(field)) issues.push({ field: `${key}.${field}`, message: `Unknown ${key} setting` });
    if (key === "dispatch" && "directReportMinutes" in value && typeof value.directReportMinutes !== "number") issues.push({ field: "dispatch.directReportMinutes", message: "dispatch.directReportMinutes must be a number" });
    if (key === "dispatch" && "codexResultCommand" in value && typeof value.codexResultCommand !== "string") issues.push({ field: "dispatch.codexResultCommand", message: "dispatch.codexResultCommand must be a string" });
    if (key === "dispatch" && "codex" in value) {
      if (!isObject(value.codex)) issues.push({ field: "dispatch.codex", message: "dispatch.codex must be an object" });
      else for (const field of Object.keys(value.codex)) if (!["approvalPolicy", "sandbox"].includes(field)) issues.push({ field: `dispatch.codex.${field}`, message: "Unknown dispatch.codex setting" });
    }
  }
  return issues;
}

function validPeerUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch { return false; }
}

/** The URL host as a peer name (IPv6 colons become dashes), suffixed until unused. */
function hostPeerName(url: string, used: Set<string>): string {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/:+/g, "-").slice(0, 96);
  let name = host;
  for (let n = 2; used.has(name); n++) name = `${host}-${n}`;
  return name;
}

/** Applies the editable fields to the parsed file; every other key and value is kept. */
function merge(file: Record<string, unknown>, patch: Partial<EditableSettings>, currentConfig: HubConfig): { merged: Record<string, unknown>; issues: ConfigIssue[] } {
  const merged = structuredClone(file) as Record<string, unknown>;
  const issues: ConfigIssue[] = [];
  if (patch.machineLabel !== undefined) {
    const label = patch.machineLabel.trim();
    if (label) merged.machineLabel = label;
    else delete merged.machineLabel;
  }
  if (patch.machineColor !== undefined) {
    const color = String(patch.machineColor).trim();
    if (color) merged.machineColor = color; else delete merged.machineColor;
  }
  if (patch.machineIcon !== undefined) {
    const icon = String(patch.machineIcon).trim();
    if (icon) merged.machineIcon = icon; else delete merged.machineIcon;
  }
  if (patch.peers) {
    const peers = Array.isArray(merged.peers) ? merged.peers as Record<string, unknown>[] : [];
    const machineName = currentConfig.machine;
    // Map: name → index in peers array for quick lookup.
    const peerIndex = new Map(peers.map((p, i) => [p.name as string, i]));
    const usedNames = new Set(peers.map(p => p.name as string));
    usedNames.add(machineName);

    for (const rawPeer of patch.peers as unknown[]) {
      if (!isObject(rawPeer)) continue;
      const peer = rawPeer as Record<string, unknown>;
      let name = peer.name as string;
      const field = `peers.${name}`;
      const action = peer._action as string | undefined;

      if (action === "add") {
        // Every problem of the new peer is reported at once, keyed by its field.
        const before = issues.length;
        const url = typeof peer.url === "string" ? peer.url.trim() : "";
        // An empty name is derived from the URL; an invalid URL is reported on its own.
        if (name === "") { if (validPeerUrl(url)) name = hostPeerName(url, usedNames); }
        else if (!name.trim() || name !== name.trim() || name.length > 100 || /[:\r\n\0]/.test(name)) issues.push({ field: `${field}.name`, message: "peer name must be a nonempty single line without colons" });
        else if (name === machineName) issues.push({ field: `${field}.name`, message: "peer name must differ from this machine" });
        else if (usedNames.has(name)) issues.push({ field: `${field}.name`, message: "a peer with this name already exists" });
        const token = typeof peer.token === "string" ? peer.token.trim() : "";
        if (!validPeerUrl(url)) issues.push({ field: `${field}.url`, message: "peer URL must be http or https without credentials" });
        if (!token) issues.push({ field: `${field}.token`, message: "token is required when adding a peer" });
        if (issues.length > before) continue;
        const newEntry: Record<string, unknown> = { name, url, token };
        if (typeof peer.label === "string" && peer.label.trim()) newEntry.label = peer.label.trim();
        if (typeof peer.color === "string") newEntry.color = peer.color;
        if (typeof peer.icon === "string" && peer.icon.trim()) newEntry.icon = peer.icon.trim();
        if (typeof peer.enabled === "boolean" && !peer.enabled) newEntry.enabled = false;
        peers.push(newEntry);
        peerIndex.set(name, peers.length - 1);
        usedNames.add(name);
      } else if (action === "delete") {
        // Delete peer.
        const idx = peerIndex.get(name);
        if (idx === undefined) { issues.push({ field, message: `peer ${name} not found` }); continue; }
        peers.splice(idx, 1);
        // Rebuild index after splice.
        peerIndex.clear();
        peers.forEach((p, i) => peerIndex.set(p.name as string, i));
        usedNames.delete(name);
      } else {
        // Edit existing peer.
        const idx = peerIndex.get(name);
        if (idx === undefined) { issues.push({ field, message: `peer ${name} not found` }); continue; }
        const existing = peers[idx]!;
        // Label: can be changed.
        if (typeof peer.label === "string") {
          const label = peer.label.trim();
          if (label) existing.label = label;
          else delete existing.label;
        }
        if (typeof peer.color === "string") { const color = peer.color.trim(); if (color) existing.color = color; else delete existing.color; }
        if (typeof peer.icon === "string") { const icon = peer.icon.trim(); if (icon) existing.icon = icon; else delete existing.icon; }
        // URL: validate if provided.
        if (typeof peer.url === "string" && peer.url.trim()) {
          if (validPeerUrl(peer.url.trim())) existing.url = peer.url.trim();
          else issues.push({ field: `${field}.url`, message: "peer URL must be http or https without credentials" });
        }
        // The token is write-only: an empty value keeps the stored one.
        if (typeof peer.token === "string" && peer.token.trim()) existing.token = peer.token.trim();
        // Enabled.
        if (typeof peer.enabled === "boolean") {
          if (!peer.enabled) existing.enabled = false;
          else delete existing.enabled; // true is the default; remove to keep JSON clean.
        }
      }
    }
    merged.peers = peers;
  }
  if (patch.directoryFilters) {
    const clean = (values: string[]) => [...new Set(values.map(value => value.trim()).filter(Boolean))];
    merged.directoryFilters = { ...(isObject(merged.directoryFilters) ? merged.directoryFilters : {}), collapse: clean(patch.directoryFilters.collapse), hide: clean(patch.directoryFilters.hide) };
  }
  if (patch.contextWindows) merged.contextWindows = Object.fromEntries(Object.entries(patch.contextWindows).map(([key, value]) => [key.trim(), value]));
  if (patch.codexStalledMinutes !== undefined) merged.codexStalledMinutes = patch.codexStalledMinutes;
  if (patch.codexSpinAction !== undefined) merged.codexSpinAction = patch.codexSpinAction;
  if (patch.recentWindowHours !== undefined) merged.recentWindowHours = patch.recentWindowHours;
  if (patch.olderAfterDays !== undefined) merged.olderAfterDays = patch.olderAfterDays;
  if (patch.directorySessionLimit !== undefined) merged.directorySessionLimit = patch.directorySessionLimit;
  if (patch.collapseInactiveDirectories !== undefined) merged.collapseInactiveDirectories = patch.collapseInactiveDirectories;
  if (patch.dispatch) {
    const previous = isObject(merged.dispatch) ? merged.dispatch : {};
    const codex = patch.dispatch.codex;
    const dispatch = { ...previous, ...patch.dispatch };
    if (codex && Object.keys(codex).length) dispatch.codex = { ...(isObject(previous.codex) ? previous.codex : {}), ...codex };
    merged.dispatch = dispatch;
  }
  // Older clients still submit control.lan when saving other settings.
  if (patch.control) merged.control = { ...(isObject(merged.control) ? merged.control : {}), ...patch.control };
  return { merged, issues };
}

async function writeAtomic(path: string, text: string, backup: boolean): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const backupTemporary = `${temporary}.bak`;
  try {
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx" });
    if (backup) {
      await copyFile(path, backupTemporary, constants.COPYFILE_EXCL);
      await rename(backupTemporary, `${path}.bak`);
    }
    await rename(temporary, path);
  } finally {
    await Promise.all([rm(temporary, { force: true }), rm(backupTemporary, { force: true })]);
  }
}

/**
 * Merges editable settings into the configuration file and returns the validated configuration
 * built from the new file contents. Throws SettingsError without writing when validation fails.
 */
export async function saveSettings(path: string, body: unknown, env: NodeJS.ProcessEnv, envOverrides: Record<string, string>, currentConfig?: HubConfig): Promise<HubConfig> {
  const shape = patchIssues(body, envOverrides);
  if (!isObject(body)) throw new SettingsError(shape);
  // Fields with a wrong shape are reported together with value errors of the others.
  const patch = Object.fromEntries(Object.entries(body).filter(([key]) => !shape.some(issue => issue.field === key || issue.field.startsWith(`${key}.`)))) as Partial<EditableSettings>;
  let file: Record<string, unknown>;
  let existed = true;
  try { file = await readConfigFile(path, true); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const message = error instanceof SyntaxError ? "configuration file contains invalid JSON" : "configuration file cannot be read";
      throw new SettingsError([{ field: "file", message }]);
    }
    file = {};
    existed = false;
  }
  // Determine the current machine name for validation.
  const machineForValidation = currentConfig ?? configFromFile(file, env);
  const { merged, issues } = merge(file, patch, machineForValidation);
  issues.unshift(...shape);
  let next: HubConfig | undefined;
  try { next = configFromFile(merged, env); }
  catch { issues.push({ field: "file", message: "configuration values cannot be loaded" }); }
  if (next) issues.push(...configIssues(next));
  if (issues.length || !next) throw new SettingsError(issues);
  await writeAtomic(path, `${JSON.stringify(merged, null, 2)}\n`, existed);
  return { ...next, configPath: path };
}
