import { readdir, access } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { join, dirname, resolve } from "node:path";
import type { AgentSource } from "../model/index.ts";
import { configDefaults, type HubConfig } from "../config.ts";

export interface SourceContext {
  machine: string;
  options: Record<string, unknown>;
}

export type SourceFactory = (context: SourceContext) => AgentSource | Promise<AgentSource>;

// A new adapter needs only <kind>/index.ts exporting createSource and a config entry.
export async function buildSources(config: HubConfig): Promise<AgentSource[]> {
  const root = fileURLToPath(new URL("./", import.meta.url));
  const directories = await readdir(root, { withFileTypes: true });
  const enabled: HubConfig["sources"] = { ...config.sources, ...(config.fake ? { fake: true } : {}) };
  const sources: AgentSource[] = [];
  for (const [kind, options] of Object.entries(enabled)) {
    if (!options) continue;
    if (!directories.some(entry => entry.isDirectory() && entry.name === kind)) throw new Error(`Unknown source: ${kind}`);
    const entry = join(root, kind, "index.ts");
    await access(entry);
    const module = await import(pathToFileURL(entry).href) as { createSource?: SourceFactory };
    if (typeof module.createSource !== "function") throw new Error(`Source ${kind} must export createSource`);
    const sourceOptions: Record<string, unknown> = options === true ? {} : { ...options };
    const dataDir = config.database === ":memory:" ? resolve("data") : dirname(resolve(config.database));
    if (kind === "claude" && sourceOptions.dataDir === undefined) sourceOptions.dataDir = dataDir;
    if (kind === "claude") sourceOptions.contextWindows = config.contextWindows ?? {};
    if (kind === "codex") {
      sourceOptions.stalledMinutes = config.codexStalledMinutes ?? configDefaults.codexStalledMinutes;
      sourceOptions.spinAction = config.codexSpinAction ?? configDefaults.codexSpinAction;
      sourceOptions.recentWindowHours = config.recentWindowHours ?? configDefaults.recentWindowHours;
    }
    if (kind === "codex" && sourceOptions.statePath === undefined) sourceOptions.statePath = join(dataDir, "codex.sqlite");
    const source = await module.createSource({ machine: config.machine, options: sourceOptions });
    if (source.kind !== kind) throw new Error(`Invalid source: ${kind}`);
    sources.push(source);
  }
  return sources;
}
