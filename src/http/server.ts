import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { timingSafeEqual } from "node:crypto";
import type { HubConfig } from "../config.ts";
import { configDefaults, parseListen, validateConfig } from "../config.ts";
import { HubStore } from "../core/store.ts";
import { HubAggregator } from "../core/aggregator.ts";
import { localDevice } from "../core/device.ts";
import { PeerManager, PeerUnavailable } from "../lan/peers.ts";
import { EventStreams } from "./streams.ts";
import type { SourceHealth } from "../core/runtime.ts";
import { ListenerError } from "./listen-error.ts";
import { listenerHostname, listenerRejection } from "./origin.ts";
import { handleMcpRequest } from "../mcp/http.ts";
import { hubLogger, McpCallLog, redact } from "../core/observability.ts";
import { hostname } from "node:os";
import { mcpToolDescriptions } from "../mcp/server.ts";
import { readFileSync } from "node:fs";
import { clientSettings, saveSettings, settingsView, SettingsError } from "../core/settings.ts";
import type { PeerTestResult } from "../model/system.ts";
import { ControlError, type Job } from "../model/index.ts";
import { JobRunner } from "../core/jobs.ts";
import { CodexResultNotices, defaultCodexResultCommand } from "../core/codex-results.ts";
import { TaskSubscriptions } from "../core/subscriptions.ts";
import { conversationMarkdown, exportContentHeader, exportFilename, formatExportEvent, sessionExportHeader, type ExportContent } from "../core/session-export.ts";
import { ComposerService } from "../core/composer.ts";
import { imageMime } from "../core/inputs.ts";
import { FileBrowser, type FileBrowserLauncher } from "../core/file-browser.ts";
import { listGitChanges, readGitDiff } from "../core/git-changes.ts";
import type { LifecycleAction, LifecycleController } from "../core/lifecycle.ts";
const version = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".woff2": "font/woff2",
};
const previewImageMime: Record<string, string> = {
  ...imageMime,
  ".svg": "image/svg+xml", ".bmp": "image/bmp",
};
const imagePreviewLimit = 20 * 1024 * 1024;
/** Prompts can carry file excerpts of up to 64 Ki characters each. */
const promptBodyLimit = 1024 * 1024;

function insideDirectory(path: string, cwd: string): boolean {
  const child = relative(cwd, path);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function promptFilePaths(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const standalone = /^@(.+)$/.exec(line.trim());
    if (standalone) paths.push(standalone[1]!.replace(/^(?:"(.*)"|'(.*)')$/, "$1$2"));
    for (const match of line.matchAll(/(?:^|\s)@(?:"([^"]+)"|'([^']+)'|([^\s]+))/g)) {
      paths.push(match[1] ?? match[2] ?? match[3]!.replace(/[),.;!?\]}]+$/, ""));
    }
  }
  return paths;
}
const placeholder = '<!doctype html><meta charset="utf-8"><title>AgentHub</title><h1>AgentHub</h1><p>Build the frontend in web/ to display the dashboard. The API is available under /api.</p>';

function json(res: ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

function isLoopback(address = ""): boolean {
  return address === "::1" || /^(::ffff:)?127\./.test(address);
}

const peerSettingsPath = /^\/api\/machines\/([^/]+)\/settings(?:\/(peers\/test))?$/;

function tokenMatches(req: IncomingMessage, url: URL, token: string): boolean {
  const read = req.method === "GET" || req.method === "HEAD";
  // Existing dispatch and composer clients can also supply their token in the query.
  const queryControl = /^\/api\/(?:jobs(?:\/|$)|sessions\/|uploads$|paths\/(?:stat|list)$)/.test(url.pathname);
  const allowQuery = (read || queryControl) && url.pathname !== "/mcp" && url.pathname !== "/api/system/settings" && !peerSettingsPath.test(url.pathname);
  const supplied = req.headers.authorization === undefined && allowQuery
    ? url.searchParams.get("token")
    : /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!supplied) return false;
  const expected = Buffer.from(token);
  const actual = Buffer.from(supplied);
  return expected.length > 0 && actual.length === expected.length && timingSafeEqual(expected, actual);
}

class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function readJson(req: IncomingMessage, allowEmpty = false, maxBytes = 64 * 1024): Promise<unknown> {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) throw new RequestError(415, "JSON required");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new RequestError(413, "payload too large");
    chunks.push(Buffer.from(chunk));
  }
  if (allowEmpty && !size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new RequestError(400, "invalid JSON"); }
}

export class HubHttpServer {
  readonly jobs: JobRunner;
  readonly codexResults: CodexResultNotices;
  private subscriptions: TaskSubscriptions;
  private composer: ComposerService;
  private ownsJobs: boolean;
  private local?: Server;
  private lan?: Server;
  private peerTimer?: ReturnType<typeof setInterval>;
  private hub: HubAggregator;
  private config: HubConfig;
  private streams: EventStreams;
  private healthProvider?: () => SourceHealth[];
  private lifecycle?: LifecycleController;
  private store: HubStore;
  private settingsQueue: Promise<unknown> = Promise.resolve();
  private closed = false;
  readonly peers: PeerManager;
  private fileBrowser: FileBrowser;
  readonly logger = hubLogger;
  readonly mcpCalls = new McpCallLog(500, this.logger);

  constructor(store: HubStore, config: HubConfig, healthProvider?: () => SourceHealth[], jobs?: JobRunner, lifecycle?: LifecycleController, fileBrowserLauncher?: FileBrowserLauncher) {
    this.store = store;
    this.config = validateConfig(config);
    this.jobs = jobs ?? new JobRunner(store, config);
    this.codexResults = new CodexResultNotices(store, config.machine, config.codexJobsDirectory, Date.now,
      () => config.dispatch?.codexResultCommand ?? defaultCodexResultCommand);
    this.composer = new ComposerService(store, this.jobs, config.database === ":memory:" ? resolve("data") : dirname(resolve(config.database)));
    this.peers = new PeerManager(config.peers, path => this.composer.readUpload(path));
    this.fileBrowser = new FileBrowser(fileBrowserLauncher);
    this.ownsJobs = !jobs;
    this.hub = new HubAggregator(store, this.peers, config.machine, config.machineLabel, this.jobs, config.machineColor, config.machineIcon);
    this.subscriptions = this.hub.subscriptions = new TaskSubscriptions(store, this.jobs, config.machine);
    this.streams = new EventStreams(store, this.peers);
    this.healthProvider = healthProvider;
    this.lifecycle = lifecycle;
    this.configureSources();
  }

  async listen(): Promise<{ port: number; lanPort?: number }> {
    try {
      this.local = this.makeServer(false);
      const port = await this.bind(this.local, "127.0.0.1", this.config.port, false);
      let lanPort: number | undefined;
      if (this.config.lan) {
        const listen = parseListen(this.config.lan.listen);
        this.lan = this.makeServer(true);
        lanPort = await this.bind(this.lan, listen.host, listen.port, true);
      }
      this.peerTimer = setInterval(() => void this.peers.refresh(), 10000);
      this.peerTimer.unref();
      void localDevice().then(device => {
        if (this.closed) return;
        this.hub.setDevice(device);
        this.streams.broadcast("machine", this.hub.localMachine());
      });
      await this.peers.refresh();
      await this.codexResults.start();
      if (this.ownsJobs) this.jobs.start();
      this.subscriptions.start();
      return { port, lanPort };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private makeServer(lan: boolean): Server {
    const server = createServer((req, res) => { void this.handle(req, res, lan); });
    server.headersTimeout = 15000;
    return server;
  }

  private bind(server: Server, host: string, port: number, lan: boolean): Promise<number> {
    return new Promise((done, reject) => {
      const failed = (error: NodeJS.ErrnoException) => reject(new ListenerError(error, host, port, lan));
      server.once("error", failed);
      server.listen(port, host, () => {
        server.removeListener("error", failed);
        const address = server.address();
        done(typeof address === "object" && address ? address.port : port);
      });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse, lan: boolean): Promise<void> {
    try {
      const rejection = listenerRejection(req, lan, this.config);
      if (rejection) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end(rejection);
        return;
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      if (lan) res.setHeader("Referrer-Policy", "no-referrer");
      if (url.pathname.startsWith("/api/") || url.pathname === "/mcp") {
        if (lan && !tokenMatches(req, url, this.config.lan!.token)) {
          res.setHeader("WWW-Authenticate", 'Bearer realm="AgentHub"');
          json(res, { error: "unauthorized" }, 401);
          return;
        }
        if (!lan && !isLoopback(req.socket.remoteAddress)) { json(res, { error: "forbidden" }, 403); return; }
        // Forwarded requests use the destination peer's credentials.
        url.searchParams.delete("token");
      }
      if (url.pathname === "/api/system/restart" || url.pathname === "/api/system/shutdown") {
        await this.lifecycleRoute(req, res, url.pathname);
        return;
      }
      if (url.pathname === "/api/system/codex/app-server/restart") {
        if (req.method !== "POST") { res.setHeader("Allow", "POST"); json(res, { error: "POST required" }, 405); return; }
        const source = this.store.source("codex");
        if (!source?.restartAppServer) throw new ControlError("unavailable", "Codex app-server is unavailable");
        await source.restartAppServer();
        json(res, { state: "restarted" });
        return;
      }
      if (url.pathname === "/api/claude/statusline") {
        if (req.method !== "POST") { res.setHeader("Allow", "POST"); json(res, { error: "POST required" }, 405); return; }
        if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) { json(res, { error: "JSON required" }, 415); return; }
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 64 * 1024) { json(res, { error: "payload too large" }, 413); return; }
          chunks.push(Buffer.from(chunk));
        }
        let payload: unknown;
        try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { json(res, { error: "invalid JSON" }, 400); return; }
        if (!await this.store.reportContext("claude", payload)) { json(res, { error: "invalid statusline or source unavailable" }, 400); return; }
        res.writeHead(204); res.end(); return;
      }
      if (url.pathname === "/api/system/settings") {
        await this.settings(req, res);
        return;
      }
      if (url.pathname === "/api/system/peers/test") {
        await this.testPeer(req, res);
        return;
      }
      if (url.pathname === "/api/guard/approvals") {
        await this.guardApproval(req, res, lan);
        return;
      }
      if (await this.peerSettingsRoute(req, res, url)) return;
      if (url.pathname === "/mcp") {
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          json(res, { error: "MCP requires POST" }, 405);
          return;
        }
        await handleMcpRequest(req, res, this.hub, this.mcpCalls);
        return;
      }
      if (await this.peerConversationRoute(req, res, url)) return;
      if (await this.jobsRoute(req, res, url)) return;
      if (await this.favoriteRoute(req, res, url)) return;
      if (await this.fileBrowserRoute(req, res, url, lan)) return;
      if (await this.fileImageRoute(req, res, url, lan)) return;
      if (await this.composerRoute(req, res, url)) return;
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        json(res, { error: "read-only API" }, 405);
        return;
      }
      const localOnly = url.searchParams.get("local") === "1";
      switch (url.pathname) {
        case "/api/health":
          json(res, {
            ok: true, controlAllowed: true, pid: process.pid, machine: this.config.machine,
            machineLabel: this.config.machineLabel, machineColor: this.config.machineColor, machineIcon: this.config.machineIcon,
            hostname: hostname(), os: this.hub.deviceInfo()?.os, device: this.hub.deviceInfo()?.device,
            limits: this.store.accountLimits(), version, startedAt,
            sources: (this.healthProvider?.() ?? []).map(source => ({ ...source, error: source.error ? redact(source.error) : undefined })),
            uptimeMs: Math.round(process.uptime() * 1000), rss: process.memoryUsage().rss, peers: this.peers.machines(),
            codexAppServer: this.store.sourceDiagnostics(), codex: this.store.codexDiagnostics(), claude: this.store.claudeDiagnostics(),
            ...clientSettings(this.config),
          });
          return;
        case "/api/system/mcp":
          json(res, {
            url: `http://${listenerHostname(req)}:${req.socket.localPort}/mcp`, ...(lan ? { requiresToken: true } : {}),
            tools: Object.entries(mcpToolDescriptions).map(([name, description]) => ({ name, description })),
          }); return;
        case "/api/system/mcp/calls":
          json(res, this.mcpCalls.list()); return;
        case "/api/system/mcp/sessions":
          json(res, [...this.store.sessions.values(), ...this.peers.sessions()].filter(meta => meta.mcpUsage).map(meta => ({ sessionId: meta.sessionId, ...meta.mcpUsage })).sort((a, b) => Date.parse(b.lastCall!) - Date.parse(a.lastCall!)).slice(0, 500)); return;
        case "/api/system/logs":
          json(res, this.logger.list()); return;
        case "/api/limits":
          json(res, await this.hub.limits(localOnly));
          return;
        case "/api/machines":
          json(res, await this.hub.machines());
          return;
        case "/api/sessions":
          json(res, this.hub.sessionSnapshot(url.searchParams, localOnly));
          return;
        case "/api/stream":
        case "/api/sessions/stream":
          if (req.method === "HEAD") { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(); return; }
          if (url.pathname === "/api/sessions/stream" || url.searchParams.get("scope") === "sessions") this.streams.openSessions(res, localOnly);
          else await this.streams.open(req, res, url.searchParams, localOnly);
          return;
      }
      const taskOutput = /^\/api\/sessions\/([^/]+)\/tasks\/([^/]+)\/output$/.exec(url.pathname);
      if (taskOutput) {
        try {
          json(res, await this.hub.taskOutput(decodeURIComponent(taskOutput[1]!), decodeURIComponent(taskOutput[2]!), Number(url.searchParams.get("since") ?? 0), Number(url.searchParams.get("limit") ?? 65536)));
        } catch (error) {
          if (error instanceof PeerUnavailable && error.status === 404) json(res, { error: "Task output unavailable", code: "unavailable" }, 404);
          else throw error;
        }
        return;
      }
      const exportMatch = /^\/api\/sessions\/([^/]+)\/export$/.exec(url.pathname);
      if (exportMatch) {
        const content = url.searchParams.get("content") ?? "full";
        if (content !== "full" && content !== "messages" && content !== "compact") throw new RequestError(400, "Invalid session export content");
        await this.sessionExport(req, res, decodeURIComponent(exportMatch[1]!), localOnly, content);
        return;
      }
      const match = /^\/api\/sessions\/([^/]+)(\/events)?$/.exec(url.pathname);
      if (match) {
        const id = decodeURIComponent(match[1]!);
        json(res, match[2] ? await this.hub.events(id, url.searchParams, localOnly) : await this.hub.session(id, localOnly));
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        json(res, { error: "not found" }, 404);
        return;
      }
      await this.staticFile(req, res, url.pathname);
    } catch (error) {
      this.logger.error("http", error instanceof Error ? error.message : String(error));
      if (res.headersSent) { res.end(); return; }
      const status = error instanceof ControlError ? { unavailable: 503, not_controllable: 409, busy: 409, terminal_open: 409, not_queued: 409, input_consumed: 409, input_not_cancellable: 409, not_found: 404, invalid: 400 }[error.code]
        : error instanceof PeerUnavailable || error instanceof RequestError ? error.status : error instanceof RangeError || error instanceof URIError ? 400 : 500;
      json(res, { error: error instanceof Error ? error.message : "request failed", ...(error instanceof ControlError ? { code: error.code } : {}) }, status);
    }
  }

  private async sessionExport(req: IncomingMessage, res: ServerResponse, id: string, localOnly: boolean, content: ExportContent): Promise<void> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once("close", abort);
    try {
      const result = await this.hub.sessionExport(id, localOnly, content, controller.signal);
      const disposition = result instanceof Response
        ? result.headers.get("content-disposition") ?? `attachment; filename="${content === "full" ? "session.md" : `session-${content}.md`}"`
        : `attachment; filename="${exportFilename(result.meta, content)}"`;
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": disposition,
        ...(content !== "full" ? { [exportContentHeader]: content } : {}),
        "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" });
      if (req.method === "HEAD") {
        if (result instanceof Response) await result.body?.cancel();
        res.end();
        return;
      }
      res.flushHeaders();
      async function* markdown(meta: import("../model/index.ts").SessionMeta, events: AsyncIterable<import("../model/index.ts").HubEvent>) {
        yield sessionExportHeader(meta, content === "compact");
        if (content !== "full") yield* conversationMarkdown(events, meta.kind, content === "compact");
        else for await (const event of events) yield formatExportEvent(event);
      }
      const stream = result instanceof Response
        ? Readable.fromWeb(result.body as import("node:stream/web").ReadableStream)
        : Readable.from(markdown(result.meta, result.events));
      await pipeline(stream, res, { signal: controller.signal });
    } catch (error) {
      if (res.headersSent) res.destroy();
      else if (!controller.signal.aborted) throw error;
    } finally {
      res.off("close", abort);
    }
  }

  private async lifecycleRoute(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      json(res, { error: "POST required" }, 405);
      return;
    }
    const action: LifecycleAction = pathname.endsWith("/restart") ? "restart" : "shutdown";
    if (!this.lifecycle) {
      json(res, { error: "This embedded hub cannot restart or shut down its host process", code: "unavailable" }, 503);
      return;
    }
    if (action === "restart" && !this.lifecycle.restartAvailable) {
      json(res, { error: "This hub was started without a restartable process entry point", code: "unavailable" }, 503);
      return;
    }
    const result = this.lifecycle.request(action);
    if (!result) {
      json(res, { error: "A lifecycle request is already in progress", code: "in_progress" }, 409);
      return;
    }
    res.once("finish", () => { void this.lifecycle!.execute(action); });
    json(res, result, 202);
  }

  /** 本地 guard hook 使用的长轮询：在 Codex 会话上显示审批卡片并返回答案。 */
  private async guardApproval(req: IncomingMessage, res: ServerResponse, lan: boolean): Promise<void> {
    if (lan) { json(res, { error: "forbidden" }, 403); return; }
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); json(res, { error: "POST required" }, 405); return; }
    const body = await readJson(req) as Record<string, unknown> | null;
    const { sessionId, text, details, timeoutMs } = body ?? {};
    if (typeof sessionId !== "string" || !sessionId || typeof text !== "string" || !text || typeof details !== "string"
      || typeof timeoutMs !== "number" || !(timeoutMs > 0 && timeoutMs <= 240_000)) throw new ControlError("invalid", "Invalid hook approval request");
    const control = this.store.source("codex")?.control;
    if (!control?.requestHookApproval || !control.controllable(sessionId)) { json(res, { error: "session not available" }, 409); return; }
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const decision = await control.requestHookApproval(sessionId, text, details, timeoutMs, abort.signal);
    if (!res.destroyed) json(res, { decision });
  }

  private async jobsRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const collection = url.pathname === "/api/jobs";
    const job = /^\/api\/jobs\/([^/]+)(?:\/(cancel|unqueue|retry))?$/.exec(url.pathname);
    const session = /^\/api\/sessions\/([^/]+)\/(interrupt|send-queued|steer|close|approvals)$/.exec(url.pathname);
    const codexResults = /^\/api\/sessions\/([^/]+)\/codex-results\/(continue|dismiss)$/.exec(url.pathname);
    if (!collection && !job && !session && !codexResults) return false;
    const read = req.method === "GET" || req.method === "HEAD";
    const edit = req.method === "PATCH" && job && !job[2];
    const allow = collection ? "GET, HEAD, POST" : job && !job[2] ? "GET, HEAD, PATCH" : "POST";
    if (!read && req.method !== "POST" && !edit) { res.setHeader("Allow", allow); throw new RequestError(405, "Method not allowed"); }
    if (!read && codexResults) {
      const body = await readJson(req);
      const id = decodeURIComponent(codexResults[1]!);
      if (this.hub.isPeerSession(id)) {
        this.writePeerResponse(res, await this.hub.forwardSession(id, `/api/sessions/{sessionId}/codex-results/${codexResults[2]}`, "POST", body));
      } else {
        const result = await this.codexResults.act(id, codexResults[2] as "continue" | "dismiss", body, this.jobs);
        json(res, result, "id" in result ? 201 : 200);
      }
    } else if (read && collection) {
      const state = url.searchParams.get("state") ?? undefined;
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const peers = url.searchParams.get("local") === "1" ? [] : this.hub.peerJobs(state);
      const jobs = [...this.jobs.list(state, limit), ...peers]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)).slice(0, limit);
      json(res, jobs);
    } else if (read && job && !job[2]) {
      const id = decodeURIComponent(job[1]!);
      if (this.hub.ownsPeerJob(id)) this.writePeerResponse(res, await this.hub.forwardJob(id, "", "GET"));
      else json(res, this.jobs.get(id));
    } else if (edit) {
      const id = decodeURIComponent(job[1]!);
      const body = await readJson(req, false, promptBodyLimit);
      if (this.hub.ownsPeerJob(id)) this.writePeerResponse(res, await this.hub.forwardJob(id, "", "PATCH", body));
      else json(res, this.jobs.edit(id, body));
    } else if (!read && collection) {
      const body = await readJson(req, false, promptBodyLimit);
      if (body && typeof body === "object" && "sessionId" in body && typeof body.sessionId === "string" && this.hub.isPeerSession(body.sessionId)) {
        this.writePeerResponse(res, await this.hub.forwardSession(body.sessionId, "/api/jobs", "POST", body));
      } else json(res, await this.jobs.dispatchChecked(body), 201);
    } else if (!read && job?.[2]) {
      await readJson(req, true);
      const id = decodeURIComponent(job[1]!);
      if (this.hub.ownsPeerJob(id)) this.writePeerResponse(res, await this.hub.forwardJob(id, `/${job[2]}` as "/cancel" | "/unqueue" | "/retry", "POST", {}));
      else if (job[2] === "retry") json(res, this.jobs.retry(id));
      else json(res, job[2] === "unqueue" ? await this.jobs.unqueue(id) : await this.jobs.cancel(id));
    } else if (!read && session) {
      const body = await readJson(req, session[2] !== "approvals" && session[2] !== "steer", session[2] === "steer" ? promptBodyLimit : undefined);
      const id = decodeURIComponent(session[1]!);
      if (this.hub.isPeerSession(id)) {
        this.writePeerResponse(res, await this.hub.forwardSession(id, `/api/sessions/{sessionId}/${session[2]}`, "POST", body));
        return true;
      }
      if (session[2] === "interrupt" || session[2] === "send-queued") await this.jobs.interrupt(id, session[2] === "send-queued");
      else if (session[2] === "steer") await this.jobs.steer(id, body);
      else if (session[2] === "close") await this.jobs.close(id);
      else {
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new ControlError("invalid", "Approval response must be a JSON object");
        const approval = body as Record<string, unknown>;
        await this.jobs.respond(id, approval.requestId, approval.decision, approval.answers, approval.notes);
      }
      res.writeHead(204); res.end();
    } else {
      res.setHeader("Allow", allow);
      throw new RequestError(405, "Method not allowed");
    }
    return true;
  }

  private writePeerResponse(res: ServerResponse, response: { status: number; body?: unknown }): void {
    if (response.status === 204) { res.writeHead(204); res.end(); return; }
    json(res, response.body ?? {}, response.status);
  }

  private async favoriteRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const match = /^\/api\/sessions\/([^/]+)\/favorite$/.exec(url.pathname);
    if (!match) return false;
    if (req.method !== "PUT" && req.method !== "DELETE") {
      res.setHeader("Allow", "PUT, DELETE");
      throw new RequestError(405, "PUT or DELETE required");
    }
    const id = decodeURIComponent(match[1]!);
    const favorite = req.method === "PUT";
    if (this.hub.isPeerSession(id)) {
      this.writePeerResponse(res, await this.hub.forwardSession(id, "/api/sessions/{sessionId}/favorite", req.method!));
      return true;
    }
    if (!this.store.sessions.has(id) && !this.store.isFavorite(id)) {
      json(res, { error: "Session not found" }, 404);
      return true;
    }
    const session = this.store.setFavorite(id, favorite);
    if (!session && favorite) {
      json(res, { error: "Session not found" }, 404);
      return true;
    }
    json(res, { sessionId: id, favorite });
    return true;
  }

  private async peerConversationRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const prefix = "/api/peer-conversation/";
    if (!url.pathname.startsWith(prefix)) return false;
    const path = url.pathname.slice(prefix.length);
    const read = path === "models" || path === "composer/configuration";
    if (!read && path !== "jobs" && path !== "paths/stat" && path !== "paths/list") throw new RequestError(404, "Not found");
    if (read ? req.method !== "GET" && req.method !== "HEAD" : req.method !== "POST") throw new RequestError(405, "Method not allowed");
    const machine = url.searchParams.get("machine");
    if (!machine || url.searchParams.has("sessionId")) throw new RequestError(400, "A peer machine is required when starting a new conversation");
    const body = read ? undefined : await readJson(req, false, path === "jobs" ? promptBodyLimit : undefined);
    if (path === "jobs" && body && typeof body === "object" && "sessionId" in body) throw new RequestError(400, "Use the existing session endpoint for a follow-up");
    url.searchParams.delete("machine");
    this.writePeerResponse(res, await this.peers.forwardNewConversation(machine, `/api/${path}${read ? url.search : ""}`, req.method!, body));
    return true;
  }

  private async previewJob(clientRequestId: string, res: ServerResponse): Promise<Job | undefined> {
    const current = this.store.jobByClientRequestId(clientRequestId);
    if (current || res.destroyed) return current;
    return new Promise(done => {
      const finish = (job?: Job) => {
        clearTimeout(timeout);
        unsubscribe();
        res.off("close", closed);
        done(job);
      };
      const closed = () => finish();
      const unsubscribe = this.store.subscribeJobs(job => { if (job.clientRequestId === clientRequestId) finish(job); });
      const timeout = setTimeout(() => finish(), 2000);
      res.once("close", closed);
    });
  }

  private async sessionReferencesImage(sessionId: string, cwd: string, path: string): Promise<boolean> {
    const matches = (candidate: string) => !candidate.includes("\0") && resolve(cwd, candidate) === path;
    for (const job of this.store.listSessionJobs(sessionId)) {
      if (job.items?.some(item => (item.type === "image" || item.type === "file") && matches(item.path)) || promptFilePaths(job.prompt).some(matches)) return true;
    }
    let cursor = 0;
    for (;;) {
      const page = await this.store.readEvents(sessionId, cursor, 500);
      for (const event of page.items) {
        if (event.type !== "message" || event.role !== "user") continue;
        if (event.files?.some(file => matches(file.path)) || event.images?.some(image => matches(image.src)) || promptFilePaths(event.text).some(matches)) return true;
      }
      if (!page.hasMore || page.nextCursor <= cursor) return false;
      cursor = page.nextCursor;
    }
  }

  private async fileImageRoute(req: IncomingMessage, res: ServerResponse, url: URL, lan: boolean): Promise<boolean> {
    if (url.pathname !== "/api/files/image") return false;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      throw new RequestError(405, "Method not allowed");
    }
    const requested = url.searchParams.get("path");
    if (!requested?.trim() || requested.includes("\0")) throw new RequestError(400, "An image path is required");
    const type = previewImageMime[extname(requested).toLowerCase()];
    if (!type) throw new ControlError("not_found", "Unsupported image");
    const sessionId = url.searchParams.get("sessionId") ?? undefined;
    if (sessionId && this.hub.isPeerSession(sessionId)) {
      // The owning machine must not treat a forwarded request as its own file panel.
      url.searchParams.delete("panel");
      await this.writePeerImage(req, res, await this.peers.sessionFileImage(sessionId, url.searchParams, req.method), imagePreviewLimit);
      return true;
    }
    const machine = url.searchParams.get("machine");
    if (machine && machine !== this.config.machine) throw new ControlError("not_found", "Image preview unavailable on this machine");
    const session = sessionId ? this.store.sessions.get(sessionId) : undefined;
    if (sessionId && !session) throw new ControlError("not_found", "Session not found");
    const jobId = url.searchParams.get("jobId");
    const clientRequestId = url.searchParams.get("clientRequestId");
    let job = jobId ? this.store.getJob(jobId) : undefined;
    if (jobId && !job) throw new ControlError("not_found", "Job not found");
    if (!job && clientRequestId) job = this.store.jobByClientRequestId(clientRequestId);
    if (job && sessionId && job.sessionId !== sessionId) throw new ControlError("not_found", "Job does not belong to this session");
    let cwd = session?.cwd ?? (job?.sessionId ? this.store.sessions.get(job.sessionId)?.cwd : job?.cwd);
    const requestedCwd = url.searchParams.get("cwd");
    if (!cwd && !sessionId && !job && requestedCwd && isAbsolute(requestedCwd)) {
      const known = [...this.store.sessions.values()].find(meta => meta.cwd && resolve(meta.cwd) === resolve(requestedCwd));
      if (known || this.store.hasJobCwd(requestedCwd)) cwd = requestedCwd;
    }
    if (!cwd && clientRequestId) {
      job = await this.previewJob(clientRequestId, res);
      if (res.destroyed) return true;
      if (job && sessionId && job.sessionId !== sessionId) throw new ControlError("not_found", "Job does not belong to this session");
      cwd = job?.sessionId ? this.store.sessions.get(job.sessionId)?.cwd : job?.cwd;
    }
    if (!cwd || !isAbsolute(cwd)) throw new ControlError("not_found", "Image preview context not found");
    const path = resolve(cwd, requested);
    let actual: string, base: string;
    try { [actual, base] = await Promise.all([realpath(path), realpath(cwd)]); }
    catch { throw new ControlError("not_found", "Image not found"); }
    // The local file panel already reads any file of its session through the content API.
    const localPanel = Boolean(session) && url.searchParams.get("panel") === "1" && !lan && isLoopback(req.socket.remoteAddress);
    const lexicalChild = insideDirectory(path, resolve(cwd));
    if (!localPanel && lexicalChild && !insideDirectory(actual, base)) throw new RequestError(403, "Image is outside the session directory");
    if (!localPanel && !insideDirectory(actual, base)) {
      if (!job && clientRequestId) job = await this.previewJob(clientRequestId, res);
      if (res.destroyed) return true;
      if (job && sessionId && job.sessionId !== sessionId) throw new ControlError("not_found", "Job does not belong to this session");
      const matches = (candidate: string) => !candidate.includes("\0") && resolve(cwd, candidate) === path;
      const referenced = job?.items?.some(item => (item.type === "file" || item.type === "image") && matches(item.path)) ||
        job && promptFilePaths(job.prompt).some(matches) || sessionId && await this.sessionReferencesImage(sessionId, cwd, path);
      if (!referenced) throw new RequestError(403, "Image is outside the session directory");
    }
    await this.composerFile(req, res, actual, type, imagePreviewLimit);
    return true;
  }

  private async fileBrowserRoute(req: IncomingMessage, res: ServerResponse, url: URL, lan: boolean): Promise<boolean> {
    const cwdMatch = /^\/api\/files\/(list|content|find|changes|diff)$/.exec(url.pathname);
    if (cwdMatch) {
      if (req.method !== "GET") { res.setHeader("Allow", "GET"); throw new RequestError(405, "GET required"); }
      if (lan) throw new RequestError(403, "Working-directory file browsing is local only");
      const cwd = url.searchParams.get("cwd") ?? "";
      const path = url.searchParams.get("path") ?? "";
      if (!cwd || !isAbsolute(cwd) || cwd.includes("\0")) throw new ControlError("invalid", "A working directory is required");
      if (path.includes("\0")) throw new ControlError("invalid", "Invalid file path");
      // diff 的目标可能已删除，范围检查在 readGitDiff 内完成。
      if (cwdMatch[1] === "changes") { json(res, await listGitChanges(cwd, true)); return true; }
      if (cwdMatch[1] === "diff") { json(res, await readGitDiff(cwd, path, url.searchParams.get("context"), true)); return true; }
      let base: string, target: string;
      try {
        base = await realpath(cwd);
        target = await realpath(resolve(cwd, path || "."));
      } catch { throw new ControlError("not_found", "File or directory not found"); }
      if (!insideDirectory(target, base)) throw new RequestError(403, "Path is outside the selected working directory");
      if (cwdMatch[1] === "find") {
        json(res, await this.fileBrowser.search(cwd, url.searchParams.get("q") ?? ""));
      } else if (cwdMatch[1] === "list") {
        const listing = await this.fileBrowser.list(cwd, target);
        const entries = [];
        for (const entry of listing.entries) {
          let resolved: string;
          try { resolved = await realpath(entry.path); } catch { continue; }
          if (insideDirectory(resolved, base)) entries.push(entry);
        }
        json(res, { ...listing, entries });
      } else {
        const rawOffset = url.searchParams.get("offset");
        const offset = rawOffset === null ? 0 : Number(rawOffset);
        const content = await this.fileBrowser.content(cwd, target, offset);
        if (!insideDirectory(content.path, base)) throw new RequestError(403, "Path is outside the selected working directory");
        json(res, content);
      }
      return true;
    }
    const match = /^\/api\/sessions\/([^/]+)\/files\/(list|content|search|open|access|changes|diff)$/.exec(url.pathname);
    if (!match) return false;
    const id = decodeURIComponent(match[1]!);
    const operation = match[2]!;
    if (operation === "open") {
      if (req.method !== "POST") { res.setHeader("Allow", "POST"); throw new RequestError(405, "POST required"); }
      if (lan || !isLoopback(req.socket.remoteAddress)) throw new RequestError(403, "Opening files is available only from the local loopback listener");
      if (this.hub.isPeerSession(id)) throw new PeerUnavailable("Opening files for peer sessions is not supported", 501);
      const session = this.store.sessions.get(id);
      if (!session) throw new ControlError("not_found", "Session not found");
      const body = await readJson(req) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || typeof body.path !== "string" || (body.action !== "open" && body.action !== "reveal")) {
        throw new ControlError("invalid", "File open request must include a path and action");
      }
      json(res, await this.fileBrowser.open(session.cwd ?? "", body.path, body.action));
      return true;
    }
    if (req.method !== "GET") { res.setHeader("Allow", "GET"); throw new RequestError(405, "GET required"); }
    if (operation === "access") {
      const session = this.store.sessions.get(id);
      if (!session && !this.hub.isPeerSession(id)) throw new ControlError("not_found", "Session not found");
      json(res, { openAllowed: !this.hub.isPeerSession(id) && !lan && isLoopback(req.socket.remoteAddress) });
      return true;
    }
    const path = url.searchParams.get("path") ?? "";
    if (this.hub.isPeerSession(id)) {
      const forwarded = await this.hub.forwardSession(id, `/api/sessions/{sessionId}/files/${operation}${url.search}`, "GET");
      const error = forwarded.body && typeof forwarded.body === "object" ? (forwarded.body as { error?: unknown }).error : undefined;
      if ([405, 501].includes(forwarded.status) || forwarded.status === 404 && error === "not found") {
        throw new PeerUnavailable("Peer does not support session file browsing. Upgrade the peer hub.", 501);
      }
      const gitOperation = operation === "changes" || operation === "diff";
      const peerBody = !gitOperation && forwarded.body && typeof forwarded.body === "object" && !Array.isArray(forwarded.body)
        ? { ...forwarded.body as Record<string, unknown>, openAllowed: false } : forwarded.body;
      this.writePeerResponse(res, { ...forwarded, body: peerBody });
      return true;
    }
    const session = this.store.sessions.get(id);
    if (!session) throw new ControlError("not_found", "Session not found");
    const cwd = session.cwd ?? "";
    if (operation === "list") {
      json(res, { ...await this.fileBrowser.list(cwd, path), openAllowed: !lan && isLoopback(req.socket.remoteAddress) });
      return true;
    }
    if (operation === "search") {
      json(res, await this.fileBrowser.search(cwd && path ? resolve(cwd, path) : cwd, url.searchParams.get("q") ?? ""));
      return true;
    }
    if (operation === "changes") {
      json(res, await listGitChanges(cwd));
      return true;
    }
    if (operation === "diff") {
      json(res, await readGitDiff(cwd, path, url.searchParams.get("context")));
      return true;
    }
    const rawOffset = url.searchParams.get("offset");
    const offset = rawOffset === null ? 0 : Number(rawOffset);
    json(res, await this.fileBrowser.content(cwd, path, offset));
    return true;
  }

  private async composerRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const upload = /^\/api\/uploads(?:\/([^/]+))?$/.exec(url.pathname);
    const image = /^\/api\/sessions\/([^/]+)\/images\/(\d+)$/.exec(url.pathname);
    const action = /^\/api\/sessions\/([^/]+)\/actions$/.exec(url.pathname);
    const pathStat = url.pathname === "/api/paths/stat";
    const pathList = url.pathname === "/api/paths/list";
    const pathPick = url.pathname === "/api/paths/pick";
    const files = url.pathname === "/api/files/search";
    const commands = url.pathname === "/api/commands";
    const models = url.pathname === "/api/models";
    const configuration = url.pathname === "/api/composer/configuration";
    if (!upload && !image && !action && !pathStat && !pathList && !pathPick && !files && !commands && !models && !configuration) return false;
    const read = req.method === "GET" || req.method === "HEAD";
    if (upload && !upload[1] && req.method === "POST") {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 20 * 1024 * 1024) throw new RequestError(413, "Upload exceeds 20 MiB");
        chunks.push(Buffer.from(chunk));
      }
      json(res, await this.composer.upload(url.searchParams.get("name") ?? "file", Buffer.concat(chunks), req.headers["content-type"]), 201);
    } else if (upload?.[1] && read) {
      const file = await this.composer.uploaded(decodeURIComponent(upload[1]));
      await this.composerFile(req, res, file.path, file.mime);
    } else if (image && read) {
      const id = decodeURIComponent(image[1]!);
      if (this.hub.isPeerSession(id)) {
        await this.peerImage(req, res, id, Number(image[2]));
        return true;
      }
      if (!this.store.sessions.has(id)) throw new ControlError("not_found", "Session not found");
      const path = await this.store.imagePath(id, Number(image[2]));
      if (!path) throw new ControlError("not_found", "Image not found");
      const mime = imageMime[extname(path).toLowerCase()];
      if (!mime) throw new ControlError("not_found", "Unsupported image");
      await this.composerFile(req, res, path, mime);
    } else if (pathStat && req.method === "POST") json(res, await this.composer.pathStat(await readJson(req)));
    else if (pathList && req.method === "POST") json(res, await this.composer.pathList(await readJson(req)));
    else if (pathPick && req.method === "POST") {
      const abort = new AbortController();
      res.once("close", () => abort.abort());
      json(res, await this.composer.pathPick(await readJson(req), abort.signal));
    }
    else if (files && read) json(res, await this.composer.files(url.searchParams.get("cwd") ?? "", url.searchParams.get("q") ?? "", Number(url.searchParams.get("limit") ?? 50)));
    else if (commands && read) {
      const sessionId = url.searchParams.get("sessionId") ?? undefined;
      if (sessionId && this.hub.isPeerSession(sessionId)) this.writePeerResponse(res, await this.hub.forwardSession(sessionId, `${url.pathname}?${url.searchParams}`, "GET"));
      else json(res, await this.composer.commands(url.searchParams.get("kind") ?? "", url.searchParams.get("cwd") ?? "", sessionId));
    } else if (models && read) {
      const sessionId = url.searchParams.get("sessionId") ?? undefined;
      if (sessionId && this.hub.isPeerSession(sessionId)) this.writePeerResponse(res, await this.hub.forwardSession(sessionId, `${url.pathname}?${url.searchParams}`, "GET"));
      else json(res, await this.composer.models(url.searchParams.get("kind") ?? ""));
    }
    else if (configuration && read) {
      const sessionId = url.searchParams.get("sessionId") ?? undefined;
      if (sessionId && this.hub.isPeerSession(sessionId)) this.writePeerResponse(res, await this.hub.forwardSession(sessionId, `${url.pathname}?${url.searchParams}`, "GET"));
      else json(res, await this.composer.configuration(url.searchParams.get("kind") ?? "", url.searchParams.get("cwd") ?? "", sessionId, this.config.dispatch?.codex));
    }
    else if (action && req.method === "POST") {
      const id = decodeURIComponent(action[1]!);
      const body = await readJson(req);
      if (this.hub.isPeerSession(id)) this.writePeerResponse(res, await this.hub.forwardSession(id, "/api/sessions/{sessionId}/actions", "POST", body));
      else json(res, await this.composer.action(id, body), 202);
    } else throw new RequestError(405, "Method not allowed");
    return true;
  }

  private async peerImage(req: IncomingMessage, res: ServerResponse, id: string, index: number): Promise<void> {
    const response = await this.peers.sessionImage(id, index, req.method === "HEAD" ? "HEAD" : "GET");
    await this.writePeerImage(req, res, response);
  }

  private async writePeerImage(req: IncomingMessage, res: ServerResponse, response: Response, maxBytes?: number): Promise<void> {
    const type = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    if (!Object.values(previewImageMime).includes(type)) {
      await response.body?.cancel();
      throw new PeerUnavailable("Peer returned an unsupported image response");
    }
    const length = response.headers.get("content-length");
    if (maxBytes !== undefined && length && Number(length) > maxBytes) {
      await response.body?.cancel();
      throw new RequestError(413, "Image exceeds 20 MiB");
    }
    res.writeHead(200, { "content-type": type, ...(length ? { "content-length": length } : {}), "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" });
    if (req.method === "HEAD" || !response.body) { res.end(); return; }
    const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
    if (maxBytes !== undefined) {
      let bytes = 0;
      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) { stream.destroy(); res.destroy(); }
      });
    }
    stream.on("error", () => res.destroy());
    res.once("close", () => stream.destroy());
    stream.pipe(res);
  }

  private async composerFile(req: IncomingMessage, res: ServerResponse, path: string, type: string, maxBytes?: number): Promise<void> {
    let info;
    try { info = await stat(path); } catch { throw new ControlError("not_found", "File not found"); }
    if (!info.isFile()) throw new ControlError("not_found", "File not found");
    if (maxBytes !== undefined && info.size > maxBytes) throw new RequestError(413, "Image exceeds 20 MiB");
    res.writeHead(200, { "content-type": type, "content-length": info.size, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", ...(type.startsWith("image/") ? {} : { "content-disposition": "attachment" }) });
    if (req.method === "HEAD" || info.size === 0) { res.end(); return; }
    const stream = createReadStream(path, maxBytes !== undefined && info.size > 0 ? { end: info.size - 1 } : {});
    stream.on("error", () => res.destroy());
    res.once("close", () => stream.destroy());
    stream.pipe(res);
  }

  private async settings(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method;
    if (method !== "GET" && method !== "HEAD" && method !== "PUT") {
      res.setHeader("Allow", "GET, HEAD, PUT");
      throw new RequestError(405, "GET or PUT required");
    }
    const body = method === "PUT" ? await readJson(req, false, 256 * 1024) : undefined;
    if (method !== "PUT") { json(res, settingsView(this.config, this.hub.deviceInfo()?.device)); return; }
    const path = this.config.configPath;
    if (!path) { json(res, { error: "this hub was started without a configuration file path" }, 409); return; }
    const task = this.settingsQueue.then(async () => {
      const next = await saveSettings(path, body, process.env, this.config.envOverrides ?? {}, this.config);
      this.applySettings(next);
    });
    this.settingsQueue = task.catch(() => undefined);
    try {
      await task;
    } catch (error) {
      if (error instanceof SettingsError) { json(res, { error: error.message, fields: error.fields }, 400); return; }
      throw error;
    }
    this.logger.info("core", "Settings saved and applied");
    json(res, settingsView(this.config, this.hub.deviceInfo()?.device));
  }

  /** Applies the runtime-editable values of a validated configuration to this hub. */
  applySettings(next: HubConfig): void {
    const config = this.config;
    config.machineLabel = next.machineLabel;
    config.machineColor = next.machineColor;
    config.machineIcon = next.machineIcon;
    config.directoryFilters = next.directoryFilters;
    config.contextWindows = next.contextWindows;
    config.codexStalledMinutes = next.codexStalledMinutes;
    config.codexSpinAction = next.codexSpinAction;
    config.recentWindowHours = next.recentWindowHours;
    config.olderAfterDays = next.olderAfterDays;
    config.directorySessionLimit = next.directorySessionLimit;
    config.collapseInactiveDirectories = next.collapseInactiveDirectories;
    config.dispatch = next.dispatch;
    config.control = next.control;
    this.jobs.configure(config.dispatch);
    const removed: string[] = [];
    if (!config.envOverrides?.peers) {
      const nextNames = new Set(next.peers.map(peer => peer.name));
      for (const peer of config.peers) if (!nextNames.has(peer.name) && this.peers.removePeer(peer.name)) removed.push(peer.name);
      // New peers start polling; changed URLs, tokens and enabled flags reconnect without a restart.
      for (const peer of next.peers) if (!this.peers.updatePeer(peer)) this.peers.addPeer(peer);
      config.peers = next.peers.map(peer => ({ ...peer }));
    }
    this.hub.setMachineLabel(config.machineLabel);
    this.hub.setMachineAppearance(config.machineColor, config.machineIcon);
    this.configureSources();
    this.streams.broadcast("machine", this.hub.localMachine());
    this.streams.broadcast("settings", clientSettings(config));
    for (const machine of this.peers.machines()) this.streams.broadcast("machine", machine, true);
    for (const name of removed) this.streams.broadcast("machine_removed", { name }, true);
    if (this.peerTimer) void this.peers.refresh();
  }

  private configureSources(): void {
    this.store.configureSources({ contextWindows: { ...this.config.contextWindows }, codexStalledMinutes: this.config.codexStalledMinutes ?? configDefaults.codexStalledMinutes,
      codexSpinAction: this.config.codexSpinAction ?? configDefaults.codexSpinAction,
      recentWindowHours: this.config.recentWindowHours ?? configDefaults.recentWindowHours,
      claudeIdleMinutes: this.config.dispatch?.claudeIdleMinutes ?? configDefaults.dispatch.claudeIdleMinutes });
  }

  private async peerSettingsRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const match = peerSettingsPath.exec(url.pathname);
    if (!match) return false;
    const method = req.method ?? "GET";
    const testPeer = Boolean(match[2]);
    const allowed = testPeer ? method === "POST" : method === "GET" || method === "HEAD" || method === "PUT";
    if (!allowed) {
      res.setHeader("Allow", testPeer ? "POST" : "GET, HEAD, PUT");
      throw new RequestError(405, testPeer ? "POST required" : "GET or PUT required");
    }
    const write = method !== "GET" && method !== "HEAD";
    const name = decodeURIComponent(match[1]!);
    const path = testPeer ? "/api/system/peers/test" : "/api/system/settings";
    const body = write ? await readJson(req, false, testPeer ? 64 * 1024 : 256 * 1024) : undefined;
    this.writePeerResponse(res, await this.peers.forwardSettings(name, path, method, body));
    return true;
  }

  private async testPeer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); json(res, { error: "POST required" }, 405); return; }
    const body = await readJson(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) { json(res, { error: "body must be a JSON object" }, 400); return; }
    const { url, token, name } = body as Record<string, unknown>;
    if (typeof url !== "string" || !url.trim()) { json(res, { error: "url is required" }, 400); return; }
    // Validate URL.
    try {
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) { json(res, { error: "url must be http or https without credentials" }, 400); return; }
    } catch { json(res, { error: "invalid url" }, 400); return; }
    const tokenStr = typeof token === "string" ? token : "";
    const nameStr = typeof name === "string" ? name : undefined;
    const result: PeerTestResult = await this.peers.testConnection(url.trim(), tokenStr.trim(), nameStr);
    json(res, result);
  }

  private async staticFile(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const root = resolve(this.config.webRoot);
    const candidate = resolve(root, `.${decodeURIComponent(pathname)}`);
    if (candidate !== root && !candidate.startsWith(root + sep)) {
      json(res, { error: "forbidden" }, 403);
      return;
    }
    let file = candidate;
    if (!(await stat(file).catch(() => undefined))?.isFile()) file = resolve(root, "index.html");
    if (!(await stat(file).catch(() => undefined))?.isFile()) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : placeholder);
      return;
    }
    res.writeHead(200, { "content-type": mime[extname(file)] ?? "application/octet-stream" });
    if (req.method === "HEAD") { res.end(); return; }
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.peerTimer);
    await this.subscriptions.stop();
    await this.codexResults.stop();
    if (this.ownsJobs) await this.jobs.stop();
    this.streams.close();
    await Promise.all([this.closeServer(this.local), this.closeServer(this.lan)]);
  }

  private async closeServer(server?: Server): Promise<void> {
    if (!server) return;
    await new Promise<void>(done => {
      server.close(() => done());
      server.closeAllConnections();
    });
  }
}
