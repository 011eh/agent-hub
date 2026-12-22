import type { AccountLimits, AppServerHealth, ClaudeHealth, CodexHealth, MachineDevice, MachineMeta, MachineOs } from "./index.ts";

export type LogLevel = "info" | "warn" | "error";
export type LogComponent = "core" | "claude" | "codex" | "peers" | "http" | "mcp" | "browser";
export interface HubLogEntry { time: string; level: LogLevel; component: LogComponent; message: string }
export interface McpCallEntry {
  id: number;
  time: string;
  method: string;
  tool?: string;
  args?: string;
  client?: string;
  remote?: string;
  durationMs: number;
  ok: boolean;
  error?: string;
  responseBytes: number;
}
export interface McpSessionEntry { sessionId: string; lastCall: string; count: number; call?: string; seq?: number }
export interface SourceHealth { kind: string; state: "starting" | "ready" | "error"; sessions: number; error?: string }
export interface SystemHealth {
  ok: boolean;
  pid: number;
  machine: string;
  machineLabel?: string;
  machineColor?: string;
  machineIcon?: string;
  hostname: string;
  os?: MachineOs;
  device?: MachineDevice;
  version: string;
  startedAt: string;
  sources: SourceHealth[];
  uptimeMs: number;
  rss: number;
  peers: MachineMeta[];
  codexAppServer: AppServerHealth[];
  claude?: ClaudeHealth;
  codex?: CodexHealth;
  limits?: AccountLimits[];
  directoryFilters?: { collapse: string[]; hide: string[] };
  recentWindowHours?: number;
  olderAfterDays?: number;
  directorySessionLimit?: number;
  collapseInactiveDirectories?: boolean;
}
/** Values the settings page may change; each applies without a restart. */
export interface EditableSettings extends ClientSettings {
  machineLabel: string;
  /** Empty when unset: the color is assigned automatically. */
  machineColor: string;
  /** Empty when unset: the icon follows the detected device type. */
  machineIcon: string;
  /** `color` is empty when unset: the color is assigned automatically. */
  peers: { name: string; label: string; color: string; icon: string; enabled: boolean }[];
  contextWindows: Record<string, number>;
  codexStalledMinutes: number;
  codexSpinAction: "flag" | "interrupt";
  /** Absent in settings returned by older hubs. */
  dispatch?: { directReportMinutes: number };
  /** Present in settings returned by older hubs with a separate LAN control switch. */
  control?: { lan: boolean };
}

/** A peer entry as shown in the settings view (URL shown redacted, token never sent). */
export interface PeerSettingsEntry {
  name: string;
  label: string;
  color: string;
  icon: string;
  url: string;
  tokenSet: boolean;
  enabled: boolean;
  envOverridden?: boolean;
}

export interface SettingsView {
  path: string | null;
  writable: boolean;
  editable: EditableSettings;
  readOnly: {
    machine: string;
    /** OS hostname; the sidebar and empty machine-label field use it by default. */
    hostname: string;
    /** Detected form factor; the icon used while machineIcon is empty. */
    device: MachineDevice;
    ringSize: number;
    logRetention: number;
    mcpCallRetention: number;
    port: number;
    database: string;
    lan: { listen: string; tokenSet: boolean } | null;
    sources: string[];
    peers: { name: string; url: string }[];
    webRoot: string;
  };
  /** Rich peer entries for the management UI. */
  peers: PeerSettingsEntry[];
  envOverrides: Record<string, string>;
  restartRequired: string[];
}

/** Settings pushed to web clients through /api/health and the metadata stream. */
export interface ClientSettings {
  directoryFilters: { collapse: string[]; hide: string[] };
  recentWindowHours: number;
  olderAfterDays: number;
  directorySessionLimit: number;
  collapseInactiveDirectories: boolean;
}
/** 400 response of PUT /api/system/settings. */
export interface SettingsErrorResponse { error: string; fields: Record<string, string> }
export interface McpInfo { url: string; requiresToken?: boolean; tools: { name: string; description: string }[] }

/** Categories for peer connection test results. */
export type PeerErrorCategory = "timeout" | "refused" | "unauthorized" | "bad_response" | "ok";
/** Response of POST /api/system/peers/test; raw is a redacted reason for tooltips and never contains a token. */
export interface PeerTestResult { ok: boolean; category: PeerErrorCategory; raw?: string; machine?: string }
/** Body of POST /api/system/peers/test; an empty token with the name of a configured peer uses its stored token. */
export interface PeerTestRequest { url: string; token?: string; name?: string }
