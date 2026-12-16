import { hubLogger, log } from "./core/observability.ts";
import { configDefaults, loadConfig } from "./config.ts";
import { buildSources } from "./sources/index.ts";
import { HubStore } from "./core/store.ts";
import { SourceRuntime } from "./core/runtime.ts";
import { SessionLinkReader } from "./core/session-links.ts";
import { HubHttpServer } from "./http/server.ts";
import { ListenerError, describeListenerError, listenerInUse } from "./http/listen-error.ts";
import { removeRuntimeFile, writeRuntimeFile } from "./runtime-file.ts";
import { readFile } from "node:fs/promises";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { HubConfig } from "./config.ts";
import type { AgentSource } from "./model/index.ts";
import { JobRunner } from "./core/jobs.ts";
import { LifecycleController, waitForRestartParent } from "./core/lifecycle.ts";

await waitForRestartParent();

// Keep the hub alive on stray errors and leave a persistent trace; give up only on an error storm.
const faultTimes: number[] = [];
function recordFault(kind: string, error: unknown): void {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  try {
    const directory = !config || config.database === ":memory:" ? resolve("data") : dirname(resolve(config.database));
    mkdirSync(directory, { recursive: true });
    appendFileSync(resolve(directory, "crash.log"), `${new Date().toISOString()} pid=${process.pid} ${kind}: ${text}\n`);
  } catch { /* logging must never throw */ }
  try { log.error("core", `${kind}: ${text}`); } catch { /* ignore */ }
  const now = Date.now();
  faultTimes.push(now);
  while (faultTimes.length && now - faultTimes[0]! > 60_000) faultTimes.shift();
  if (faultTimes.length > 20) process.exit(1);
}
process.on("uncaughtException", error => recordFault("uncaughtException", error));
process.on("unhandledRejection", reason => recordFault("unhandledRejection", reason));
// Leave a trace for exits that bypass the handlers above (process.exit, fatal signals, OOM is not covered).
process.on("exit", code => {
  // A diagnostic report (JS + native stack, heap, handles) for abnormal exits; clean exits stay quiet.
  if (code !== 0) {
    try { process.report.writeReport(resolve(config && config.database !== ":memory:" ? dirname(resolve(config.database)) : "data", "reports", `exit-${process.pid}-${Date.now()}.json`)); } catch { /* ignore */ }
  }
  try { appendFileSync(resolve(config && config.database !== ":memory:" ? dirname(resolve(config.database)) : "data", "crash.log"), `${new Date().toISOString()} pid=${process.pid} exit: code=${code} closing=${closing !== undefined}\n`); } catch { /* ignore */ }
});
for (const signal of ["SIGHUP", "SIGBREAK"] as const) {
  try { process.on(signal, () => { recordFault(`signal ${signal}`, new Error(`Received ${signal}`)); if (signal === "SIGHUP" || signal === "SIGBREAK") shutdown(); }); } catch { /* unsupported on this platform */ }
}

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

// One line every 30s so memory/handle growth is visible before a crash; the file rolls over at 5 MB.
function startResourceSampler(database: string): void {
  const directory = database === ":memory:" ? resolve("data") : dirname(resolve(database));
  const file = resolve(directory, "resource.log");
  const timer = setInterval(() => {
    try {
      mkdirSync(directory, { recursive: true });
      if (existsSync(file) && statSync(file).size > 5_000_000) renameSync(file, resolve(directory, "resource.prev.log"));
      const memory = process.memoryUsage();
      const mb = (bytes: number) => Math.round(bytes / 1048576);
      appendFileSync(file, `${new Date().toISOString()} pid=${process.pid} rss=${mb(memory.rss)}MB heapUsed=${mb(memory.heapUsed)}MB heapTotal=${mb(memory.heapTotal)}MB external=${mb(memory.external)}MB handles=${process.getActiveResourcesInfo().length} uptime=${Math.round(process.uptime())}s\n`);
    } catch { /* sampling must never throw */ }
  }, 30_000);
  timer.unref();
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
  // Before anything touches the shared database. Port 0 (tests) never conflicts.
  if (config.port && await listenerInUse("127.0.0.1", config.port)) {
    throw new ListenerError(Object.assign(new Error(`listen EADDRINUSE: address already in use 127.0.0.1:${config.port}`), { code: "EADDRINUSE" }), "127.0.0.1", config.port, false);
  }
  sources = await buildSources(config);
  store = new HubStore(config.database, sources, config.ringSize, config.mcpCallRetention ?? configDefaults.mcpCallRetention);
  links = new SessionLinkReader(store, config.machine, config.sessionLinksPath, error => log.error("core", String(error)));
  await links.start();
  runtime = new SourceRuntime(sources, store);
  jobs = new JobRunner(store, config);
  const restartAvailable = Boolean(process.argv[1]) && !process.execArgv.some(argument => ["-e", "--eval", "-p", "--print"].includes(argument));
  const lifecycle = new LifecycleController(config.database, close, error => log.error("core", `AgentHub lifecycle request failed. ${error instanceof Error ? error.message : String(error)}`), restartAvailable);
  http = new HubHttpServer(store, config, () => runtime!.health(), jobs, lifecycle);
  const { port, lanPort } = await http.listen();
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const lanListen = config.lan?.listen.replace(/\d+$/, String(lanPort));
  await writeRuntimeFile({ pid: process.pid, port, lanListen, machine: config.machine, startedAt: new Date().toISOString(), version });
  published = true;
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  log.info("core", `AgentHub listening at http://localhost:${port}`);
  startResourceSampler(config.database);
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
