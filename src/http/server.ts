import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, extname, resolve, sep } from "node:path";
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
import { listenerRejection } from "./origin.ts";
import { handleMcpRequest } from "../mcp/http.ts";
import { hubLogger, McpCallLog, redact } from "../core/observability.ts";
import { hostname } from "node:os";
import { mcpToolDescriptions } from "../mcp/server.ts";
import { readFileSync } from "node:fs";
import { clientSettings, saveSettings, settingsView, SettingsError } from "../core/settings.ts";
import type { PeerTestResult } from "../model/system.ts";
import { ControlError } from "../model/index.ts";
import { JobRunner } from "../core/jobs.ts";
import { ComposerService } from "../core/composer.ts";
import { imageMime } from "../core/inputs.ts";
const version = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".woff2": "font/woff2",
};
const placeholder = '<!doctype html><meta charset="utf-8"><title>AgentHub</title><h1>AgentHub</h1><p>Build the frontend in web/ to display the dashboard. The API is available under /api.</p>';

function json(res: ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

function isLoopback(address = ""): boolean {
  return address === "::1" || /^(::ffff:)?127\./.test(address);
}

function tokenMatches(req: IncomingMessage, token: string): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  const supplied = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? url.searchParams.get("token") ?? "";
  const expected = Buffer.from(token);
  const actual = Buffer.from(supplied);
  return expected.length > 0 && actual.length === expected.length && timingSafeEqual(expected, actual);
}

class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function readJson(req: IncomingMessage, allowEmpty = false): Promise<unknown> {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) throw new RequestError(415, "JSON required");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new RequestError(413, "payload too large");
    chunks.push(Buffer.from(chunk));
  }
  if (allowEmpty && !size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new RequestError(400, "invalid JSON"); }
}

export class HubHttpServer {
  readonly jobs: JobRunner;
  private composer: ComposerService;
  private ownsJobs: boolean;
  private local?: Server;
  private lan?: Server;
  private peerTimer?: ReturnType<typeof setInterval>;
  private hub: HubAggregator;
  private config: HubConfig;
  private streams: EventStreams;
  private healthProvider?: () => SourceHealth[];
  private store: HubStore;
  private unsubscribePeerJobs?: () => void;
  private settingsQueue: Promise<unknown> = Promise.resolve();
  private closed = false;
  readonly peers: PeerManager;
  readonly logger = hubLogger;
  readonly mcpCalls = new McpCallLog(500, this.logger);

  constructor(store: HubStore, config: HubConfig, healthProvider?: () => SourceHealth[], jobs?: JobRunner) {
    this.store = store;
    this.config = validateConfig(config);
    this.peers = new PeerManager(config.peers);
    this.jobs = jobs ?? new JobRunner(store, config);
    this.composer = new ComposerService(store, this.jobs, config.database === ":memory:" ? resolve("data") : dirname(resolve(config.database)));
    this.ownsJobs = !jobs;
    this.hub = new HubAggregator(store, this.peers, config.machine, config.machineLabel, this.jobs, config.machineColor, config.machineIcon);
    this.streams = new EventStreams(store, this.peers);
    this.unsubscribePeerJobs = this.peers.subscribe(() => {}, () => {}, job => this.streams.broadcast("job", job));
    this.healthProvider = healthProvider;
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
      if (this.ownsJobs) this.jobs.start();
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
      if (url.pathname === "/api/claude/statusline") {
        if (lan || !isLoopback(req.socket.remoteAddress)) { json(res, { error: "not found" }, 404); return; }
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
        await this.settings(req, res, lan);
        return;
      }
      if (url.pathname === "/api/system/peers/test") {
        await this.testPeer(req, res, lan);
        return;
      }
      if (url.pathname === "/mcp") {
        if (lan) { json(res, { error: "not found" }, 404); return; }
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          json(res, { error: "MCP requires POST" }, 405);
          return;
        }
        await handleMcpRequest(req, res, this.hub, this.mcpCalls);
        return;
      }
      if (await this.jobsRoute(req, res, url, lan)) return;
      if (await this.composerRoute(req, res, url, lan)) return;
      // Static frontend files carry no session data; only /api requires the LAN token.
      if (lan && url.pathname.startsWith("/api/") && !isLoopback(req.socket.remoteAddress) && !tokenMatches(req, this.config.lan!.token)) {
        json(res, { error: "unauthorized" }, 401);
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        json(res, { error: "read-only API" }, 405);
        return;
      }
      const localOnly = url.searchParams.get("local") === "1";
      switch (url.pathname) {
        case "/api/health":
          // Mirrors the write rule in jobsRoute: LAN clients need control.lan (the token was already checked above).
          json(res, { ok: true, controlAllowed: lan ? !!this.config.control?.lan : isLoopback(req.socket.remoteAddress), pid: process.pid, machine: this.config.machine, machineLabel: this.config.machineLabel, machineColor: this.config.machineColor, machineIcon: this.config.machineIcon, hostname: hostname(), os: this.hub.deviceInfo()?.os, device: this.hub.deviceInfo()?.device, limits: this.store.accountLimits(), version, startedAt, sources: (this.healthProvider?.() ?? []).map(source => ({ ...source, error: source.error ? redact(source.error) : undefined })), uptimeMs: Math.round(process.uptime() * 1000), rss: process.memoryUsage().rss, ...(!lan ? { peers: this.peers.machines(), codexAppServer: this.store.sourceDiagnostics(), ...clientSettings(this.config) } : {}) });
          return;
        case "/api/system/mcp":
          if (lan) { json(res, { error: "not found" }, 404); return; }
          json(res, { url: `http://127.0.0.1:${(this.local!.address() as { port: number }).port}/mcp`, tools: Object.entries(mcpToolDescriptions).map(([name, description]) => ({ name, description })) }); return;
        case "/api/system/mcp/calls":
          if (lan) { json(res, { error: "not found" }, 404); return; }
          json(res, this.mcpCalls.list()); return;
        case "/api/system/mcp/sessions":
          if (lan) { json(res, { error: "not found" }, 404); return; }
          json(res, [...this.store.sessions.values(), ...this.peers.sessions()].filter(meta => meta.mcpUsage).map(meta => ({ sessionId: meta.sessionId, ...meta.mcpUsage })).sort((a, b) => Date.parse(b.lastCall!) - Date.parse(a.lastCall!)).slice(0, 500)); return;
        case "/api/system/logs":
          if (lan) { json(res, { error: "not found" }, 404); return; }
          json(res, this.logger.list()); return;
        case "/api/limits":
          json(res, await this.hub.limits(localOnly));
          return;
        case "/api/machines":
          json(res, await this.hub.machines());
          return;
        case "/api/sessions":
          json(res, await this.hub.sessions(url.searchParams, localOnly));
          return;
        case "/api/stream":
        case "/api/sessions/stream":
          if (req.method === "HEAD") { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(); return; }
          if (url.pathname === "/api/sessions/stream" || url.searchParams.get("scope") === "sessions") this.streams.openSessions(req, res, localOnly, lan);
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
      const status = error instanceof ControlError ? { unavailable: 503, not_controllable: 409, busy: 409, terminal_open: 409, not_queued: 409, not_found: 404, invalid: 400 }[error.code]
        : error instanceof PeerUnavailable || error instanceof RequestError ? error.status : error instanceof RangeError || error instanceof URIError ? 400 : 500;
      json(res, { error: error instanceof Error ? error.message : "request failed", ...(error instanceof ControlError ? { code: error.code } : {}) }, status);
    }
  }

  private async jobsRoute(req: IncomingMessage, res: ServerResponse, url: URL, lan: boolean): Promise<boolean> {
    const collection = url.pathname === "/api/jobs";
    const job = /^\/api\/jobs\/([^/]+)(?:\/(cancel|unqueue))?$/.exec(url.pathname);
    const session = /^\/api\/sessions\/([^/]+)\/(interrupt|close|approvals)$/.exec(url.pathname);
    if (!collection && !job && !session) return false;
    const read = req.method === "GET" || req.method === "HEAD";
    const edit = req.method === "PATCH" && job && !job[2];
    const allow = collection ? "GET, HEAD, POST" : job && !job[2] ? "GET, HEAD, PATCH" : "POST";
    if (!read) {
      if (lan ? !this.config.control?.lan || !tokenMatches(req, this.config.lan!.token) : !isLoopback(req.socket.remoteAddress)) throw new RequestError(403, "Control access denied");
      if (req.method !== "POST" && !edit) { res.setHeader("Allow", allow); throw new RequestError(405, "Method not allowed"); }
    } else if (lan && !isLoopback(req.socket.remoteAddress) && !tokenMatches(req, this.config.lan!.token)) throw new RequestError(401, "unauthorized");
    if (read && collection) {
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
      const body = await readJson(req);
      if (this.hub.ownsPeerJob(id)) this.writePeerResponse(res, await this.hub.forwardJob(id, "", "PATCH", body));
      else json(res, this.jobs.edit(id, body));
    } else if (!read && collection) {
      const body = await readJson(req);
      if (body && typeof body === "object" && "sessionId" in body && typeof body.sessionId === "string" && this.hub.isPeerSession(body.sessionId)) {
        this.writePeerResponse(res, await this.hub.forwardSession(body.sessionId, "/api/jobs", "POST", body));
      } else json(res, await this.jobs.dispatchChecked(body), 201);
    } else if (!read && job?.[2]) {
      await readJson(req, true);
      const id = decodeURIComponent(job[1]!);
      if (this.hub.ownsPeerJob(id)) this.writePeerResponse(res, await this.hub.forwardJob(id, `/${job[2]}` as "/cancel" | "/unqueue", "POST", {}));
      else json(res, job[2] === "unqueue" ? this.jobs.unqueue(id) : await this.jobs.cancel(id));
    } else if (!read && session) {
      const body = await readJson(req, session[2] !== "approvals");
      const id = decodeURIComponent(session[1]!);
      if (this.hub.isPeerSession(id)) {
        this.writePeerResponse(res, await this.hub.forwardSession(id, `/api/sessions/{sessionId}/${session[2]}`, "POST", body));
        return true;
      }
      if (session[2] === "interrupt") await this.jobs.interrupt(id);
      else if (session[2] === "close") await this.jobs.close(id);
      else {
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new ControlError("invalid", "Approval response must be a JSON object");
        const approval = body as Record<string, unknown>;
        await this.jobs.respond(id, approval.requestId, approval.decision, approval.answers);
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

  private async composerRoute(req: IncomingMessage, res: ServerResponse, url: URL, lan: boolean): Promise<boolean> {
    const upload = /^\/api\/uploads(?:\/([^/]+))?$/.exec(url.pathname);
    const image = /^\/api\/sessions\/([^/]+)\/images\/(\d+)$/.exec(url.pathname);
    const action = /^\/api\/sessions\/([^/]+)\/actions$/.exec(url.pathname);
    const pathStat = url.pathname === "/api/paths/stat";
    const files = url.pathname === "/api/files/search";
    const commands = url.pathname === "/api/commands";
    const models = url.pathname === "/api/models";
    const configuration = url.pathname === "/api/composer/configuration";
    if (!upload && !image && !action && !pathStat && !files && !commands && !models && !configuration) return false;
    const read = req.method === "GET" || req.method === "HEAD";
    if (read) {
      const peerComposerRead = models || configuration || commands && url.searchParams.has("sessionId");
      if (lan && (!peerComposerRead || !isLoopback(req.socket.remoteAddress) && !tokenMatches(req, this.config.lan!.token))) throw new RequestError(403, "Local file access requires the local listener");
    } else {
      if (lan ? !this.config.control?.lan || !tokenMatches(req, this.config.lan!.token) : !isLoopback(req.socket.remoteAddress)) throw new RequestError(403, "Control access denied");
    }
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
      this.hub.assertLocalControl(id);
      if (!this.store.sessions.has(id)) throw new ControlError("not_found", "Session not found");
      const path = await this.store.imagePath(id, Number(image[2]));
      if (!path) throw new ControlError("not_found", "Image not found");
      const mime = imageMime[extname(path).toLowerCase()];
      if (!mime) throw new ControlError("not_found", "Unsupported image");
      await this.composerFile(req, res, path, mime);
    } else if (pathStat && req.method === "POST") json(res, await this.composer.pathStat(await readJson(req)));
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

  private async composerFile(req: IncomingMessage, res: ServerResponse, path: string, type: string): Promise<void> {
    let info;
    try { info = await stat(path); } catch { throw new ControlError("not_found", "File not found"); }
    if (!info.isFile()) throw new ControlError("not_found", "File not found");
    res.writeHead(200, { "content-type": type, "content-length": info.size, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", ...(type.startsWith("image/") ? {} : { "content-disposition": "attachment" }) });
    if (req.method === "HEAD") { res.end(); return; }
    const stream = createReadStream(path);
    stream.on("error", () => res.destroy());
    res.once("close", () => stream.destroy());
    stream.pipe(res);
  }

  /** GET and PUT /api/system/settings. Only the loopback listener serves them. */
  private async settings(req: IncomingMessage, res: ServerResponse, lan: boolean): Promise<void> {
    if (lan) { json(res, { error: "settings are only available on the local listener" }, 403); return; }
    if (req.method === "GET" || req.method === "HEAD") { json(res, settingsView(this.config, this.hub.deviceInfo()?.device)); return; }
    if (req.method !== "PUT") { res.setHeader("Allow", "GET, HEAD, PUT"); json(res, { error: "GET or PUT required" }, 405); return; }
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) { json(res, { error: "JSON required" }, 415); return; }
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 256 * 1024) { json(res, { error: "payload too large" }, 413); return; }
      chunks.push(Buffer.from(chunk));
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { json(res, { error: "invalid JSON" }, 400); return; }
    const path = this.config.configPath;
    if (!path) { json(res, { error: "this hub was started without a configuration file path" }, 409); return; }
    const task = this.settingsQueue.then(() => saveSettings(path, body, process.env, this.config.envOverrides ?? {}, this.config));
    this.settingsQueue = task.catch(() => undefined);
    try {
      this.applySettings(await task);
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
    // Push the updated peer list to local web clients; removed peers disappear from their machine lists.
    for (const machine of this.peers.machines()) this.streams.broadcast("machine", machine);
    for (const name of removed) this.streams.broadcast("machine_removed", { name });
    if (this.peerTimer) void this.peers.refresh();
  }

  private configureSources(): void {
    this.store.configureSources({ contextWindows: { ...this.config.contextWindows }, codexStalledMinutes: this.config.codexStalledMinutes ?? configDefaults.codexStalledMinutes,
      claudeIdleMinutes: this.config.dispatch?.claudeIdleMinutes ?? configDefaults.dispatch.claudeIdleMinutes });
  }

  /** POST /api/system/peers/test — local-only endpoint to probe a peer's health endpoint. */
  private async testPeer(req: IncomingMessage, res: ServerResponse, lan: boolean): Promise<void> {
    if (lan || !isLoopback(req.socket.remoteAddress)) { json(res, { error: "not found" }, 404); return; }
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); json(res, { error: "POST required" }, 405); return; }
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) { json(res, { error: "JSON required" }, 415); return; }
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) { json(res, { error: "payload too large" }, 413); return; }
      chunks.push(Buffer.from(chunk));
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { json(res, { error: "invalid JSON" }, 400); return; }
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
    this.unsubscribePeerJobs?.();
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
