import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { basename, resolve } from "node:path";
import { defaultSessionLinksPath } from "./core/session-links.ts";
import { defaultCodexJobsDirectory, defaultCodexResultCommand } from "./core/codex-results.ts";
import { readEnv } from "./env.ts";
import { log } from "./core/observability.ts";
import { isApprovalPolicy, isMachineColor, isMachineIcon, isSandboxMode, type ApprovalPolicy, type MachineColor, type MachineIcon, type SandboxMode } from "./model/index.ts";

export interface PeerConfig {
  name: string;
  url: string;
  token: string;
  label?: string;
  color?: MachineColor;
  icon?: MachineIcon;
  /** When false the peer is not polled and shows as "Disabled" rather than offline. */
  enabled?: boolean;
}

export interface HubConfig {
  machine: string;
  machineLabel?: string;
  machineColor?: MachineColor;
  machineIcon?: MachineIcon;
  port: number;
  database: string;
  ringSize: number;
  fake: boolean;
  dispatch?: { maxConcurrent?: number; retry?: number; claudeIdleMinutes?: number; directReportMinutes?: number; codexResultCommand?: string; codex?: { approvalPolicy?: ApprovalPolicy; sandbox?: SandboxMode } };
  /** Retained for older configuration files. The LAN token grants full access. */
  control?: { lan?: boolean };
  sources: Record<string, boolean | Record<string, unknown>>;
  lan?: { listen: string; token: string };
  peers: PeerConfig[];
  contextWindows?: Record<string, number>;
  directoryFilters?: { collapse?: string[]; hide?: string[] };
  sessionLinksPath?: string;
  codexJobsDirectory?: string;
  allowedOrigins?: string[];
  webRoot: string;
  /** Minutes without rollout activity before an open Codex turn is reported as possibly stalled. */
  codexStalledMinutes?: number;
  /** Automatic handling of controllable Codex turns reported as spinning. */
  codexSpinAction?: "flag" | "interrupt";
  /** Hours of activity covered by the sidebar Recent filter and Active directory zone. */
  recentWindowHours?: number;
  olderAfterDays?: number;
  directorySessionLimit?: number;
  collapseInactiveDirectories?: boolean;
  /** Entries kept in the in-memory hub log shown on the system page. */
  logRetention?: number;
  /** AgentHub MCP tool calls tracked for per-session usage. */
  mcpCallRetention?: number;
  /** Resolved path of the configuration file; set by loadConfig. */
  configPath?: string;
  /** Configuration fields replaced by AGENTHUB_* variables, mapped to the variable name; set by loadConfig. */
  envOverrides?: Record<string, string>;
}

export const configDefaults = {
  codexStalledMinutes: 10, codexSpinAction: "flag", recentWindowHours: 24, logRetention: 1000, mcpCallRetention: 20000,
  olderAfterDays: 7, directorySessionLimit: 3, collapseInactiveDirectories: true,
  dispatch: { maxConcurrent: 0, retry: 3, claudeIdleMinutes: 30, directReportMinutes: 30, codexResultCommand: defaultCodexResultCommand },
} as const;

export interface ConfigIssue { field: string; message: string }

export class ConfigError extends Error {
  readonly issues: ConfigIssue[];
  constructor(issues: ConfigIssue[]) {
    super(issues[0]?.message ?? "Invalid configuration");
    this.issues = issues;
  }
}

const singleLine = (value: unknown) => typeof value === "string" && !!value.trim() && value.length <= 100 && !/[\r\n\0]/.test(value);
const integerIn = (value: unknown, min: number, max: number) => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;

/** Every problem in a configuration, keyed by field path. */
export function configIssues(config: HubConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const add = (field: string, message: string) => { issues.push({ field, message }); };
  if (typeof config.machine !== "string" || !config.machine || config.machine.includes(":")) add("machine", "machine must be nonempty and contain no colon");
  if (config.machineLabel !== undefined && !singleLine(config.machineLabel)) add("machineLabel", "machineLabel must be a nonempty single-line string up to 100 characters");
  if (config.machineColor !== undefined && !isMachineColor(config.machineColor)) add("machineColor", "machineColor must be a preset name or a #rrggbb color");
  if (config.machineIcon !== undefined && !isMachineIcon(config.machineIcon)) add("machineIcon", "machineIcon must be a built-in name or up to 4 graphemes on one line without control characters");
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) add("port", "port must be 0..65535");
  if (!Number.isInteger(config.ringSize) || config.ringSize < 1) add("ringSize", "ringSize must be positive");
  if (config.lan) {
    if (!config.lan.token?.trim()) add("lan.token", "lan.listen requires a nonempty token");
    else {
      try { parseListen(config.lan.listen); }
      catch (error) { add("lan.listen", (error as Error).message); }
    }
  }
  if (!Array.isArray(config.peers)) add("peers", "peers must be an array");
  if (config.contextWindows !== undefined && (!config.contextWindows || typeof config.contextWindows !== "object" || Array.isArray(config.contextWindows) || Object.entries(config.contextWindows).some(([key, value]) => !key.trim() || !Number.isSafeInteger(value) || value < 1))) add("contextWindows", "contextWindows must map nonempty model keys to positive integer token counts");
  if (config.directoryFilters !== undefined) {
    if (!config.directoryFilters || typeof config.directoryFilters !== "object" || Array.isArray(config.directoryFilters)) add("directoryFilters", "directoryFilters must be an object");
    else for (const key of ["collapse", "hide"] as const) {
      const patterns = config.directoryFilters[key];
      if (patterns !== undefined && (!Array.isArray(patterns) || patterns.some(value => typeof value !== "string"))) add(`directoryFilters.${key}`, `directoryFilters.${key} must be a string array`);
    }
  }
  if (config.codexStalledMinutes !== undefined && !integerIn(config.codexStalledMinutes, 1, 1440)) add("codexStalledMinutes", "codexStalledMinutes must be an integer from 1 to 1440");
  if (config.codexSpinAction !== undefined && config.codexSpinAction !== "flag" && config.codexSpinAction !== "interrupt") add("codexSpinAction", "codexSpinAction must be flag or interrupt");
  if (config.recentWindowHours !== undefined && !integerIn(config.recentWindowHours, 1, 720)) add("recentWindowHours", "recentWindowHours must be an integer from 1 to 720");
  if (config.olderAfterDays !== undefined && !integerIn(config.olderAfterDays, 1, 365)) add("olderAfterDays", "olderAfterDays must be an integer from 1 to 365");
  if (config.directorySessionLimit !== undefined && !integerIn(config.directorySessionLimit, 1, 50)) add("directorySessionLimit", "directorySessionLimit must be an integer from 1 to 50");
  if (config.collapseInactiveDirectories !== undefined && typeof config.collapseInactiveDirectories !== "boolean") add("collapseInactiveDirectories", "collapseInactiveDirectories must be a boolean");
  if (config.logRetention !== undefined && !integerIn(config.logRetention, 1, 1_000_000)) add("logRetention", "logRetention must be an integer from 1 to 1000000");
  if (config.mcpCallRetention !== undefined && !integerIn(config.mcpCallRetention, 1, 10_000_000)) add("mcpCallRetention", "mcpCallRetention must be an integer from 1 to 10000000");
  if (config.dispatch !== undefined) {
    if (!config.dispatch || typeof config.dispatch !== "object" || Array.isArray(config.dispatch)) add("dispatch", "dispatch must be an object");
    else {
      for (const key of ["maxConcurrent", "retry", "claudeIdleMinutes", "directReportMinutes"] as const) {
        const value = config.dispatch[key];
        const min = key === "maxConcurrent" || key === "retry" ? 0 : 1;
        if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) add(`dispatch.${key}`, `dispatch.${key} must be a safe integer >= ${min}`);
      }
      if (config.dispatch.codexResultCommand !== undefined && !singleLine(config.dispatch.codexResultCommand)) add("dispatch.codexResultCommand", "dispatch.codexResultCommand must be a nonempty single-line string up to 100 characters");
      const codex = config.dispatch.codex;
      if (codex !== undefined) {
        if (!codex || typeof codex !== "object" || Array.isArray(codex)) add("dispatch.codex", "dispatch.codex must be an object");
        else {
          if (codex.approvalPolicy !== undefined && !isApprovalPolicy(codex.approvalPolicy)) add("dispatch.codex.approvalPolicy", "dispatch.codex.approvalPolicy must be untrusted, on-request, never, or granular with exactly five boolean approval keys");
          if (codex.sandbox !== undefined && !isSandboxMode(codex.sandbox)) add("dispatch.codex.sandbox", "dispatch.codex.sandbox must be read-only, workspace-write, or danger-full-access");
        }
      }
    }
  }
  if (config.control !== undefined && (!config.control || typeof config.control !== "object" || Array.isArray(config.control))) add("control", "control must be an object");
  else if (config.control?.lan !== undefined && typeof config.control.lan !== "boolean") add("control.lan", "control.lan must be a boolean");
  if (config.sessionLinksPath !== undefined && (typeof config.sessionLinksPath !== "string" || !config.sessionLinksPath.trim())) add("sessionLinksPath", "sessionLinksPath must be a nonempty string");
  if (config.codexJobsDirectory !== undefined && (typeof config.codexJobsDirectory !== "string" || !config.codexJobsDirectory.trim())) add("codexJobsDirectory", "codexJobsDirectory must be a nonempty string");
  if (config.allowedOrigins !== undefined && (!Array.isArray(config.allowedOrigins) || config.allowedOrigins.some(origin => typeof origin !== "string"))) {
    add("allowedOrigins", "allowedOrigins must be a string array");
  }
  if (!config.sources || typeof config.sources !== "object" || Array.isArray(config.sources)) add("sources", "sources must be an object");
  const names = new Set<string>([config.machine]);
  for (const peer of Array.isArray(config.peers) ? config.peers : []) {
    const field = `peers.${typeof peer?.name === "string" ? peer.name : "?"}`;
    let url: URL | undefined;
    try { url = new URL(peer.url); } catch { /* reported below */ }
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) add(`${field}.url`, "Invalid peer URL");
    if (!peer.name || typeof peer.name !== "string" || peer.name.includes(":") || names.has(peer.name) || !peer.token?.trim()) add(field, "Peers need unique machine names without colons and nonempty tokens");
    if (peer.label !== undefined && !singleLine(peer.label)) add(`${field}.label`, "peer label must be a nonempty single-line string up to 100 characters");
    if (peer.color !== undefined && !isMachineColor(peer.color)) add(`${field}.color`, "peer color must be a preset name or a #rrggbb color");
    if (peer.icon !== undefined && !isMachineIcon(peer.icon)) add(`${field}.icon`, "peer icon must be a built-in name or up to 4 graphemes on one line without control characters");
    if (peer.enabled !== undefined && typeof peer.enabled !== "boolean") add(`${field}.enabled`, "peer enabled must be a boolean");
    names.add(peer.name);
  }
  return issues;
}

export function validateConfig(config: HubConfig): HubConfig {
  const issues = configIssues(config);
  if (issues.length) throw new ConfigError(issues);
  return config;
}

export function parseListen(value: string): { host: string; port: number } {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(value);
  const port = Number(match?.[2]);
  if (!match || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error("lan.listen must be host:port (IPv6 in brackets)");
  return { host: match[1]!.replace(/^\[|\]$/g, ""), port };
}

export function configPath(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  const explicit = readEnv("AGENTHUB_CONFIG", env).value;
  if (explicit !== undefined) return resolve(cwd, explicit);
  const path = resolve(cwd, "agenthub.config.json");
  return [path, resolve(cwd, "wheelhouse.config.json"), resolve(cwd, "agent-hub.config.json")].find(existsSync) ?? path;
}

const envVariables: Record<string, `AGENTHUB_${string}`> = {
  machine: "AGENTHUB_MACHINE", port: "AGENTHUB_PORT", database: "AGENTHUB_DATABASE", ringSize: "AGENTHUB_RING_SIZE",
  fake: "AGENTHUB_FAKE", sources: "AGENTHUB_SOURCES", peers: "AGENTHUB_PEERS", webRoot: "AGENTHUB_WEB_ROOT",
  codexJobsDirectory: "AGENTHUB_CODEX_JOBS_DIRECTORY",
  "lan.listen": "AGENTHUB_LAN_LISTEN", "lan.token": "AGENTHUB_LAN_TOKEN",
};

/** Configuration fields replaced by AGENTHUB_* variables in this environment. */
export function envOverrides(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(envVariables).flatMap(([field, name]) => {
    const used = readEnv(name, env);
    return used.value === undefined ? [] : [[field, used.name]];
  }));
}

/** Builds an unvalidated configuration from parsed file contents and AGENTHUB_* variables. */
export function configFromFile(file: Partial<HubConfig>, env: NodeJS.ProcessEnv = process.env): HubConfig {
  if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error("Configuration must be a JSON object");
  const values = Object.fromEntries(Object.entries(envVariables).map(([field, name]) => [field, readEnv(name, env).value]));
  if (values.fake !== undefined && !["true", "false"].includes(values.fake)) throw new Error(`${readEnv("AGENTHUB_FAKE", env).name} must be true or false`);
  const config: HubConfig = {
    machine: values.machine ?? file.machine ?? hostname(),
    machineLabel: file.machineLabel,
    machineColor: file.machineColor,
    machineIcon: typeof file.machineIcon === "string" ? file.machineIcon.trim() : file.machineIcon,
    port: Number(values.port ?? file.port ?? 4711),
    database: values.database ?? file.database ?? "data/agenthub.sqlite",
    ringSize: Number(values.ringSize ?? file.ringSize ?? 1000),
    fake: values.fake === undefined ? file.fake ?? false : values.fake === "true",
    dispatch: file.dispatch,
    control: file.control,
    sources: values.sources ? JSON.parse(values.sources) as Record<string, boolean | Record<string, unknown>> : file.sources ?? {},
    peers: values.peers ? JSON.parse(values.peers) as PeerConfig[] : Array.isArray(file.peers) ? file.peers.map(peer => peer && typeof peer === "object" && typeof (peer as { icon?: unknown }).icon === "string" ? { ...peer, icon: (peer as { icon: string }).icon.trim() } : peer) as PeerConfig[] : (file.peers ?? []) as unknown as PeerConfig[],
    contextWindows: file.contextWindows,
    directoryFilters: file.directoryFilters,
    sessionLinksPath: file.sessionLinksPath === undefined ? defaultSessionLinksPath(env) : file.sessionLinksPath,
    codexJobsDirectory: values.codexJobsDirectory ?? (file.codexJobsDirectory === undefined ? defaultCodexJobsDirectory() : file.codexJobsDirectory),
    allowedOrigins: file.allowedOrigins,
    webRoot: values.webRoot ?? file.webRoot ?? "web/dist",
    codexStalledMinutes: file.codexStalledMinutes,
    codexSpinAction: file.codexSpinAction,
    recentWindowHours: file.recentWindowHours,
    olderAfterDays: file.olderAfterDays,
    directorySessionLimit: file.directorySessionLimit,
    collapseInactiveDirectories: file.collapseInactiveDirectories,
    logRetention: file.logRetention,
    mcpCallRetention: file.mcpCallRetention,
    envOverrides: envOverrides(env),
  };
  const listen = values["lan.listen"] ?? file.lan?.listen;
  if (listen) config.lan = { listen, token: values["lan.token"] ?? file.lan?.token ?? "" };
  return config;
}

/** Reads the configuration file; a missing default file yields an empty object. */
export async function readConfigFile(path: string, required: boolean): Promise<Record<string, unknown>> {
  let file: unknown = {};
  try { file = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || required) throw error;
  }
  if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error("Configuration must be a JSON object");
  return file as Record<string, unknown>;
}

export async function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Promise<HubConfig> {
  const path = configPath(env, cwd);
  const explicit = readEnv("AGENTHUB_CONFIG", env).value !== undefined;
  const file = await readConfigFile(path, explicit);
  if (!explicit && path !== resolve(cwd, "agenthub.config.json")) {
    log.warn("core", `AgentHub loaded legacy ${basename(path)}. Run node scripts/migrate-to-agenthub.mjs to preview migration, then add --apply.`);
  }
  return validateConfig({ ...configFromFile(file as Partial<HubConfig>, env), configPath: path });
}
