import { hubLogger, log } from "./core/observability.ts";
import { configDefaults, loadConfig } from "./config.ts";
import { buildSources } from "./sources/index.ts";
import { HubStore } from "./core/store.ts";
import { SourceRuntime } from "./core/runtime.ts";
import { SessionLinkReader } from "./core/session-links.ts";
import { HubHttpServer } from "./http/server.ts";
import { ListenerError, describeListenerError } from "./http/listen-error.ts";
import { removeRuntimeFile, writeRuntimeFile } from "./runtime-file.ts";
import { readFile } from "node:fs/promises";
import type { HubConfig } from "./config.ts";
import type { AgentSource } from "./model/index.ts";
import { JobRunner } from "./core/jobs.ts";

let config: HubConfig | undefined;
let store: HubStore | undefined;
let runtime: SourceRuntime | undefined;
let links: SessionLinkReader | undefined;
let http: HubHttpServer | undefined;
let published = false;
let closing: Promise<void> | undefined;
let jobs: JobRunner | undefined;
let sources: AgentSource[] = [];
function close(): Promise<void> {
  closing ??= (async () => {
    try {
      await jobs?.stop();
      await Promise.allSettled(sources.map(source => source.control?.stop?.()));
      await links?.stop();
      await runtime?.stop();
    }
    finally {
      try { await http?.close(); }
      finally {
        try { store?.close(); }
        finally { if (published) await removeRuntimeFile(); }
      }
    }
  })();
  return closing;
}

function shutdown(): void {
  void close().catch(error => {
    log.error("core", `AgentHub shutdown failed. ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

try {
  config = await loadConfig();
  hubLogger.resize(config.logRetention ?? configDefaults.logRetention);
  sources = await buildSources(config);
  store = new HubStore(config.database, sources, config.ringSize, config.mcpCallRetention ?? configDefaults.mcpCallRetention);
  links = new SessionLinkReader(store, config.machine, config.sessionLinksPath, error => log.error("core", String(error)));
  await links.start();
  runtime = new SourceRuntime(sources, store);
  jobs = new JobRunner(store, config);
  http = new HubHttpServer(store, config, () => runtime!.health(), jobs);
  const { port, lanPort } = await http.listen();
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const lanListen = config.lan?.listen.replace(/\d+$/, String(lanPort));
  await writeRuntimeFile({ pid: process.pid, port, lanListen, machine: config.machine, startedAt: new Date().toISOString(), version });
  published = true;
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  log.info("core", `AgentHub listening at http://127.0.0.1:${port}`);
  void runtime.start().then(() => jobs!.start()).catch(error => {
    log.error("core", `AgentHub source startup failed. ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    shutdown();
  });
} catch (error) {
  await close();
  if (error instanceof ListenerError) {
    const { message, exitCode } = await describeListenerError(error, config?.lan?.token);
    if (exitCode === 0) log.info("core", message);
    else log.error("core", message);
    process.exitCode = exitCode;
  } else {
    log.error("core", `AgentHub failed to start. ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
