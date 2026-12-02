import type { AgentMessageDeltaNotification } from "./protocol/v2/AgentMessageDeltaNotification.ts";
import type { CommandExecutionOutputDeltaNotification } from "./protocol/v2/CommandExecutionOutputDeltaNotification.ts";
import type { ReasoningSummaryTextDeltaNotification } from "./protocol/v2/ReasoningSummaryTextDeltaNotification.ts";
import { clip, mapItem, object, plan, statusFrom, string, turnStatus, withTurn, type JsonObject, type MappedEvent, type EventBody } from "./mapping.ts";
import type { AccountLimits, ApprovalDecision, SessionContext, SessionDetails, SessionStatus } from "../../model/index.ts";
import { codexContext } from "../context.ts";
import { accountLimits, codexDetails } from "../details.ts";
import { redact } from "../../core/observability.ts";
import type { CodexAppServerManager } from "./appServer.ts";

export interface ObserverSink {
  details?(url: string, id: string, details: SessionDetails): void;
  limits?(url: string, limits: AccountLimits): void;
  prompt(url: string, id: string, at: string): void;
  turn(url: string, id: string, event: Extract<EventBody, { type: "status_changed" }>, at: string): void;
  thread(url: string, id: string, metadata: JsonObject, status: SessionStatus): void;
  attached(url: string, id: string, value: boolean): void;
  disconnected(url: string): void;
  event(url: string, id: string, event: MappedEvent): void;
  context(url: string, id: string, context: SessionContext): void;
  approval?(url: string, id: string, requestId: string, method: string, params: JsonObject): void;
  approvalResolved?(url: string, id: string, requestId: string): void;
}
interface Subscription {
  active: boolean;
  attached: boolean;
  resuming: boolean;
  controlled?: boolean;
  detached?: boolean;
  approvals: Set<string>;
}
interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
export interface ControlObserverSink {
  approval(url: string, id: string, requestId: string, method: string, params: JsonObject): void;
  resolved(url: string, id: string, requestId: string): void;
  notification(method: string, params: JsonObject): void;
  disconnected(): void;
  /** The connection is ready again after a disconnect or at first connect. */
  reconnected?(): void;
}

export class CodexObserver {
  private readonly url: string;
  private readonly sink: ObserverSink;
  private readonly debug: (message: string) => void;
  private readonly reconnectMs: number;
  private readonly appServer?: CodexAppServerManager;
  private socket?: WebSocket;
  private ready = false;
  private stopped = true;
  private missingLogged = false;
  private connectedLogged = false;
  private lastError?: string;
  private backoff: number;
  private nextId = 1;
  private timer?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private listTimer?: ReturnType<typeof setTimeout>;
  private readonly pending = new Map<number, Pending>();
  private readonly threads = new Map<string, Subscription>();
  private readonly reasoning = new Map<string, string>();
  private readonly promptTurns = new Map<string, string>();
  private controlSink?: ControlObserverSink;
  private readonly serverIds = new Map<string, string | number>();

  constructor(url: string, sink: ObserverSink, debug: (message: string) => void, reconnectMs: number, appServer?: CodexAppServerManager) {
    this.url = url; this.sink = sink; this.debug = debug; this.reconnectMs = reconnectMs; this.backoff = reconnectMs; this.appServer = appServer;
  }
  health() {
    return { url: redact(this.url), connected: this.ready, lastError: this.lastError, threads: [...this.threads].filter(([, state]) => state.attached).map(([id]) => id), ...this.appServer?.health() };
  }
  connected(): boolean { return this.ready && this.socket?.readyState === WebSocket.OPEN; }
  setControlSink(sink: typeof this.controlSink): void { this.controlSink = sink; }
  controllable(id: string): boolean { return this.connected() && this.threads.has(id); }
  attached(id: string): boolean { return !!this.threads.get(id)?.attached; }
  controlAttached(id: string): boolean { const state = this.threads.get(id); return this.connected() && !!state?.attached && state.controlled === true; }
  busy(id: string): boolean { return !!this.threads.get(id)?.active; }
  rpc(method: string, params: unknown): Promise<unknown> { if (!this.connected()) return Promise.reject(new Error("Codex app-server unavailable")); return this.request(method, params); }
  response(requestId: string, result: unknown, decision?: ApprovalDecision): void {
    if (!this.connected()) throw new Error("Codex app-server unavailable");
    this.send({ jsonrpc: "2.0", id: this.serverIds.get(requestId) ?? requestId, result });
    this.serverIds.delete(requestId);
    for (const [id, state] of this.threads) if (state.approvals.delete(requestId)) {
      this.sink.event(this.url, id, { body: { type: "approval_resolved", requestId, ...(decision ? { decision } : {}) }, aliases: [] });
      this.controlSink?.resolved(this.url, id, requestId);
      if (state.active) this.status(id, state.approvals.size ? "waiting_approval" : "running");
    }
  }
  attachControlThread(id: string): void {
    const state = this.threads.get(id) ?? { active: false, attached: false, resuming: false, approvals: new Set<string>() };
    state.attached = true; state.controlled = true; state.detached = false; state.resuming = false; this.threads.set(id, state); this.sink.attached(this.url, id, true);
  }
  detachControlThread(id: string): void {
    const state = this.threads.get(id);
    if (!state) return;
    state.attached = false; state.controlled = false; state.detached = true; state.resuming = false;
    const active = state.active;
    state.active = false;
    for (const requestId of state.approvals) this.serverIds.delete(requestId);
    state.approvals.clear();
    this.sink.attached(this.url, id, false);
    if (active) this.sink.turn(this.url, id, { type: "status_changed", status: "idle", marker: "interrupted" }, new Date().toISOString());
  }
  observeControlThread(thread: JsonObject): void { this.observe(thread); }

  start(): void { this.stopped = false; this.appServer?.start(); this.connect(); }
  stop(): void {
    this.stopped = true;
    this.appServer?.stop();
    clearTimeout(this.timer); clearTimeout(this.connectTimer);
    this.timer = undefined; this.connectTimer = undefined;
    if (this.ready) for (const [id, state] of this.threads) if (state.attached || state.resuming) this.unsubscribe(id, state);
    this.socket?.close(); this.disconnect();
  }

  private unavailable(): void {
    this.lastError ||= `Codex app-server unavailable at ${redact(this.url)}`;
    if (!this.stopped && !this.missingLogged) {
      this.debug(`Codex app-server unavailable at ${this.url}; ${this.appServer?.autoStart ? "starting it" : "waiting for it; autoStart is off"}.`);
      this.missingLogged = true;
    }
    this.appServer?.unavailable();
  }

  private connect(): void {
    if (this.stopped) return;
    try {
      const socket = new WebSocket(this.url);
      this.socket = socket;
      this.connectTimer = setTimeout(() => socket.close(), 10_000);
      this.connectTimer.unref();
      socket.addEventListener("open", () => { clearTimeout(this.connectTimer); void this.initialize(socket); });
      socket.addEventListener("message", event => { if (this.socket === socket) this.receive(String(event.data)); });
      socket.addEventListener("error", () => this.unavailable());
      socket.addEventListener("close", () => {
        if (this.socket !== socket) return;
        const wasReady = this.ready;
        if (!this.stopped) this.lastError = "Codex app-server disconnected";
        if (wasReady && !this.stopped) this.debug(`Codex app-server disconnected at ${this.url}.`);
        this.disconnect(); this.retry();
      });
    } catch { this.unavailable(); this.disconnect(); this.retry(); }
  }

  private disconnect(): void {
    clearTimeout(this.connectTimer); clearTimeout(this.listTimer); this.listTimer = undefined;
    this.ready = false; this.socket = undefined;
    this.connectedLogged = false;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error("observer disconnected")); }
    this.pending.clear(); this.threads.clear(); this.reasoning.clear(); this.serverIds.clear();
    this.controlSink?.disconnected();
    this.sink.disconnected(this.url);
  }

  private retry(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.connect(); }, this.backoff);
    this.timer.unref(); this.backoff = Math.min(this.backoff * 2, 30_000);
  }

  private send(value: unknown): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(value));
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, 10_000);
      timer.unref(); this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private async initialize(socket: WebSocket): Promise<void> {
    try {
      await this.request("initialize", { clientInfo: { name: "agenthub_observer", version: "0.1.0" }, capabilities: { experimentalApi: true } });
      if (socket !== this.socket || this.stopped) return;
      this.send({ jsonrpc: "2.0", method: "initialized" }); this.ready = true;
      this.appServer?.connected();
      this.missingLogged = false;
      if (!this.connectedLogged) { this.debug(`Codex app-server connected at ${this.url}.`); this.connectedLogged = true; }
      this.controlSink?.reconnected?.();
    } catch (error) {
      this.lastError = redact(error instanceof Error ? error.message : String(error));
      if (this.socket === socket && !this.stopped) { this.unavailable(); socket.close(); }
      return;
    }
    await this.listThreads(socket);
  }

  /**
   * Lists threads on a ready connection. A slow or failed listing keeps the connection: closing it would settle
   * every dispatched turn as failed while the app-server keeps running them. The listing is retried with backoff.
   */
  private async listThreads(socket: WebSocket, delayMs = this.reconnectMs): Promise<void> {
    try {
      let cursor: string | undefined;
      do {
        const page = object(await this.request("thread/list", { limit: 100, sourceKinds: [], ...(cursor ? { cursor } : {}) }));
        if (socket !== this.socket || this.stopped) return;
        for (const thread of Array.isArray(page.data) ? page.data : []) this.observe(object(thread));
        const next = string(page.nextCursor);
        if (next === cursor) break;
        cursor = next || undefined;
      } while (cursor);
      this.backoff = this.reconnectMs;
      this.lastError = undefined;
    } catch (error) {
      if (socket !== this.socket || this.stopped) return;
      const message = redact(error instanceof Error ? error.message : String(error));
      this.lastError = message;
      this.debug(`Codex thread/list failed at ${redact(this.url)}: ${message}. Retrying in ${Math.round(delayMs / 1000)}s on the same connection.`);
      clearTimeout(this.listTimer);
      this.listTimer = setTimeout(() => { this.listTimer = undefined; void this.listThreads(socket, Math.min(delayMs * 2, 30_000)); }, delayMs);
      this.listTimer.unref();
    }
  }

  private receive(raw: string): void {
    let message: JsonObject;
    try { message = object(JSON.parse(raw)); } catch { return; }
    // Inspect methods before response IDs. A server request may reuse our ID.
    if (typeof message.method === "string") {
      if (message.id !== undefined) { this.serverRequest(message); return; }
      if (this.ready) this.notification(message.method, object(message.params));
      return;
    }
    const pending = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
    if (!pending) return;
    this.pending.delete(message.id as number); clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(string(object(message.error).message) || "RPC failed"));
    else pending.resolve(message.result);
  }

  private observe(thread: JsonObject): void {
    const id = string(thread.id);
    if (!id) return;
    const state = this.threads.get(id) ?? { active: false, attached: false, resuming: false, approvals: new Set<string>() };
    this.threads.set(id, state);
    const nativeStatus = object(thread.status);
    state.active = nativeStatus.type === "active";
    const status = state.active && state.approvals.size ? "waiting_approval" : statusFrom(thread.status);
    this.sink.thread(this.url, id, thread, status);
    if (state.active && !state.attached && !state.resuming && !state.detached) {
      state.resuming = true;
      const socket = this.socket;
      void this.request("thread/resume", { threadId: id, excludeTurns: true }).then(result => {
        if (this.socket !== socket || this.stopped) return;
        state.resuming = false;
        const resumed = object(object(result).thread);
        if (!state.active || object(resumed.status).type !== "active") {
          if (state.active) { state.active = false; this.sink.thread(this.url, id, resumed, statusFrom(resumed.status)); }
          this.unsubscribe(id, state); return;
        }
        state.attached = true; this.sink.attached(this.url, id, true);
      }).catch(() => { state.resuming = false; });
    } else if (!state.active && state.attached) this.unsubscribe(id, state);
  }

  private unsubscribe(id: string, state: Subscription): void {
    state.attached = false; state.controlled = false;
    this.sink.attached(this.url, id, false);
    this.send({ jsonrpc: "2.0", id: this.nextId++, method: "thread/unsubscribe", params: { threadId: id } });
  }

  private status(id: string, value: SessionStatus): void {
    this.sink.thread(this.url, id, {}, value);
  }

  private notification(method: string, params: JsonObject): void {
    this.controlSink?.notification(method, params);
    if (method === "thread/started") { this.observe(object(params.thread)); return; }
    if (method === "account/rateLimits/updated") {
      this.sink.limits?.(this.url, accountLimits(params.rateLimits, "", "codex", new Date().toISOString()));
      return;
    }
    const id = string(params.threadId);
    if (!id) return;
    if (method === "turn/started") {
      const state = this.threads.get(id);
      if (state) state.active = true;
      this.prompt(id, string(object(params.turn).id));
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      const at = new Date().toISOString();
      const details = codexDetails("token_count", params.tokenUsage, at, true);
      if (details) this.sink.details?.(this.url, id, details);
      const context = codexContext(params.tokenUsage, at, true);
      if (context) this.sink.context(this.url, id, context);
      return;
    }
    if (method === "thread/status/changed") { this.observe({ id, status: params.status }); return; }
    const state = this.threads.get(id);
    if (method === "turn/completed" || method === "thread/closed") {
      if (method === "turn/completed") for (const item of Array.isArray(object(params.turn).items) ? object(params.turn).items as unknown[] : []) this.items(id, item, true, string(object(params.turn).id));
      if (state) {
        state.active = false;
        for (const requestId of state.approvals) this.serverIds.delete(requestId);
        state.approvals.clear();
        if (state.attached || state.resuming) this.unsubscribe(id, state);
      }
      if (method === "turn/completed") this.sink.turn(this.url, id, turnStatus(object(params.turn)), new Date().toISOString());
      else this.status(id, "unknown");
      for (const key of this.reasoning.keys()) if (key.startsWith(id + ":")) this.reasoning.delete(key);
      return;
    }
    if (method === "serverRequest/resolved") {
      // Answered by another client of the app-server; the hub's own answers were already removed in response().
      if (state?.approvals.delete(String(params.requestId))) this.sink.event(this.url, id, { body: { type: "approval_resolved", requestId: String(params.requestId) }, aliases: [] });
      this.serverIds.delete(String(params.requestId));
      this.controlSink?.resolved(this.url, id, String(params.requestId)); this.sink.approvalResolved?.(this.url, id, String(params.requestId));
      if (state?.active) this.status(id, state.approvals.size ? "waiting_approval" : "running");
      return;
    }
    if (!state?.active || !state.attached && !state.resuming) return;
    if (method === "item/started" || method === "item/completed") {
      if (mapItem(params.item, true).some(event => event.body.type === "message" && event.body.role === "user" && !event.body.injected && event.body.text.trim())) this.prompt(id, string(params.turnId) || string(object(params.item).id));
      this.items(id, params.item, method === "item/completed", string(params.turnId));
    }
    else if (method === "item/agentMessage/delta") {
      const delta = params as unknown as AgentMessageDeltaNotification;
      this.sink.event(this.url, id, { body: { type: "message_delta", itemId: delta.itemId, text: clip(string(delta.delta)) }, aliases: [] });
    } else if (method === "item/commandExecution/outputDelta") {
      const delta = params as unknown as CommandExecutionOutputDeltaNotification;
      this.sink.event(this.url, id, { body: { type: "tool_call_update", callId: delta.itemId, outputDelta: clip(string(delta.delta)), status: "running" }, aliases: [] });
    } else if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const delta = params as unknown as ReasoningSummaryTextDeltaNotification;
      const key = `${id}:${string(params.turnId)}:${delta.itemId}`;
      const summary = clip((this.reasoning.get(key) ?? "") + string(delta.delta));
      this.reasoning.set(key, summary);
      this.sink.event(this.url, id, { body: { type: "reasoning", itemId: delta.itemId, text: summary }, aliases: [] });
    } else if (method === "turn/plan/updated") this.sink.event(this.url, id, { body: plan(params.plan), aliases: [] });
  }

  private items(id: string, item: unknown, completed: boolean, turnId: string): void {
    for (const event of withTurn(mapItem(item, completed), turnId)) this.sink.event(this.url, id, event);
  }

  private prompt(id: string, turn: string): void {
    if (turn && this.promptTurns.get(id) === turn) return;
    this.promptTurns.set(id, turn);
    this.sink.prompt(this.url, id, new Date().toISOString());
  }

  private serverRequest(message: JsonObject): void {
    const params = object(message.params);
    const id = string(params.threadId ?? params.conversationId);
    if (id && /approval|requestUserInput|elicitation/i.test(string(message.method))) {
      this.serverIds.set(String(message.id), message.id as string | number);
      this.threads.get(id)?.approvals.add(String(message.id));
      const options = /requestUserInput|elicitation/i.test(string(message.method)) ? ["decline", "cancel"] as const : ["accept", "accept_session", "decline", "cancel"] as const;
      this.sink.event(this.url, id, { body: { type: "approval_request", callId: string(params.itemId ?? params.callId) || undefined, text: clip(string(params.reason) || string(params.command) || string(message.method)), requestId: String(message.id), options: [...options] }, aliases: [] });
      this.sink.approval?.(this.url, id, String(message.id), string(message.method), params);
      this.controlSink?.approval(this.url, id, String(message.id), string(message.method), params);
      this.status(id, "waiting_approval");
    }
    // Requests are answered only by an explicit control operation.
  }
}
