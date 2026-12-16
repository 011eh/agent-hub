import { ControlError, type ForwardedInput, type InputAdmission, type InputPromotion, type TurnResult } from "../../model/index.ts";
import { object, string, type JsonObject } from "./mapping.ts";

const reconciliationIntervalMs = 250;
const maxReconciliationIntervalMs = 8_000;
const missingInputGraceMs = 1_000;

interface QueuedInput extends PromiseWithResolvers<TurnResult> {
  nativeId: string;
  clientId: string;
  uuid?: string;
  turnId?: string;
  finalText?: string;
  items?: unknown[];
  updated?: (state: ForwardedInput) => void;
  uncertain?: boolean;
  missingSince?: number;
  retry?: ReturnType<typeof setTimeout>;
  retryDelay?: number;
  reconciling?: Promise<"pending" | "consumed" | "unconfirmed">;
}

export class UnsupportedCodexQueue extends Error {
  readonly threadOnly: boolean;
  constructor(message: string, threadOnly = false) { super(message); this.threadOnly = threadOnly; }
}

interface AutoStart {
  uuid: string;
  queue: string[];
  changes: number;
  turnId?: string;
  validated?: boolean;
}

/** Tracks queue identities independently of the turn that was active at admission. */
export class CodexInputQueue {
  private readonly inputs = new Map<string, QueuedInput>();
  private readonly promotions = new Map<string, Promise<InputPromotion>>();
  private readonly pendingIds = new Map<string, string[]>();
  private readonly autoStarts = new Map<string, AutoStart>();
  private readonly completed = new Map<string, JsonObject>();
  private readonly hookReplies = new Map<string, string>();
  private disconnected = false;
  private readonly rpc: (method: string, params: unknown) => Promise<JsonObject>;
  private readonly result: (turn: JsonObject, finalText?: string) => TurnResult;
  private readonly changed: (id: string) => void;
  private readonly publishInput?: (nativeId: string, turnId: string, input: unknown[]) => void;
  private readonly attach?: (nativeId: string, force?: boolean) => Promise<void>;

  constructor(
    rpc: (method: string, params: unknown) => Promise<JsonObject>,
    result: (turn: JsonObject, finalText?: string) => TurnResult,
    changed: (id: string) => void,
    publishInput?: (nativeId: string, turnId: string, input: unknown[]) => void,
    attach?: (nativeId: string, force?: boolean) => Promise<void>,
  ) { this.rpc = rpc; this.result = result; this.changed = changed; this.publishInput = publishInput; this.attach = attach; }

  has(nativeId: string): boolean { return [...this.inputs.values()].some(input => input.nativeId === nativeId); }

  private register(nativeId: string, clientId: string, uuid?: string): QueuedInput {
    const known = this.inputs.get(clientId);
    if (known) return known;
    const input = { ...Promise.withResolvers<TurnResult>(), nativeId, clientId, uuid };
    this.inputs.set(clientId, input);
    return input;
  }

  private admission(input: QueuedInput): InputAdmission {
    return { nativeQueue: true, clientId: input.clientId, uuid: input.uuid, priority: input.turnId ? "now" : !input.uncertain && input.uuid ? "later" : undefined,
      consumed: !!input.turnId, turnId: input.turnId, done: input.promise,
      uncertain: input.uncertain,
      onState: listener => { input.updated = listener; this.update(input); } };
  }

  private update(input: QueuedInput): void {
    const { done: _done, onState: _onState, ...state } = this.admission(input);
    input.updated?.(state);
  }

  private bind(input: QueuedInput, turnId: string): void {
    if (!turnId || input.turnId && input.turnId !== turnId) return;
    clearTimeout(input.retry);
    input.retry = undefined;
    input.retryDelay = undefined;
    input.turnId = turnId;
    input.uncertain = undefined;
    input.missingSince = undefined;
    this.pendingIds.set(input.nativeId, (this.pendingIds.get(input.nativeId) ?? []).filter(uuid => uuid !== input.uuid));
    const reply = this.hookReplies.get(turnId);
    if (reply) {
      input.finalText = reply;
      if (input.items) this.publishInput?.(input.nativeId, turnId, input.items);
    }
    this.update(input);
    const completed = this.completed.get(turnId);
    if (completed) this.finish(input, this.result(completed, input.finalText));
  }

  async add(nativeId: string, items: unknown[], clientId: string): Promise<InputAdmission> {
    const existing = this.inputs.get(clientId);
    if (existing) return this.admission(existing);
    const input = this.register(nativeId, clientId);
    input.items = items;
    try { await this.attach?.(nativeId); }
    catch (error) {
      this.inputs.delete(clientId);
      this.changed(nativeId);
      // The hub still owns this input because no admission was sent.
      if (error instanceof ControlError && (error.code === "unavailable" || error.code === "invalid")) throw new ControlError("busy", error.message);
      throw error;
    }
    try {
      const queued = object((await this.rpc("thread/queue/add", { threadId: nativeId, input: items, clientUserMessageId: clientId })).queuedSubmission);
      input.uuid = string(queued.id) || input.uuid;
    } catch (error) {
      if (error instanceof ControlError && ["invalid", "not_found"].includes(error.code) && /(?:unknown|unsupported|unrecognized|not found).*method|method.*(?:unknown|unsupported|not found)|experimental|ephemeral thread does not support queued/i.test(error.message)) {
        this.inputs.delete(clientId);
        this.changed(nativeId);
        throw new UnsupportedCodexQueue(error.message, /ephemeral thread/i.test(error.message));
      }
      // queue/add is not idempotent, even with the same clientUserMessageId.
    }
    if (this.inputs.get(clientId) === input) await this.reconcile(input);
    return this.admission(input);
  }

  private async list(nativeId: string): Promise<JsonObject[]> {
    const submissions: JsonObject[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.rpc("thread/queue/list", { threadId: nativeId, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(page.data)) throw new ControlError("unavailable", "Invalid Codex queued input list");
      submissions.push(...page.data.map(object));
      cursor = string(page.nextCursor) || undefined;
    } while (cursor);
    this.pendingIds.set(nativeId, submissions.map(item => string(item.id)));
    return submissions;
  }

  private async turns(nativeId: string): Promise<JsonObject[]> {
    const thread = object((await this.rpc("thread/read", { threadId: nativeId, includeTurns: true })).thread);
    if (!Array.isArray(thread.turns)) throw new ControlError("unavailable", "Codex returned no turn history for queued input");
    return thread.turns.map(object);
  }

  async restore(nativeId: string, saved: ForwardedInput): Promise<InputAdmission> {
    if (!saved.clientId) throw new ControlError("invalid", "Native queued input has no client identity");
    const input = this.register(nativeId, saved.clientId, saved.uuid);
    input.turnId ??= saved.turnId;
    await this.reconcile(input);
    return this.admission(input);
  }

  private reconcile(input: QueuedInput): NonNullable<QueuedInput["reconciling"]> {
    if (input.reconciling) return input.reconciling;
    const checking = this.inspect(input).catch(() => {
      input.missingSince = undefined;
      return this.checkAgain(input);
    }).finally(() => { input.reconciling = undefined; });
    input.reconciling = checking;
    return checking;
  }

  private async inspect(input: QueuedInput): Promise<"pending" | "consumed" | "unconfirmed"> {
    await this.attach?.(input.nativeId);
    const queued = (await this.list(input.nativeId)).find(item => item.id === input.uuid || item.clientUserMessageId === input.clientId);
    if (queued && !input.turnId) {
      clearTimeout(input.retry);
      input.retry = undefined;
      input.retryDelay = undefined;
      input.uncertain = undefined;
      input.missingSince = undefined;
      input.uuid = string(queued.id);
      if (Array.isArray(queued.input)) input.items = queued.input;
      this.update(input);
      return "pending";
    }
    const turns = await this.turns(input.nativeId);
    const turn = turns.find(turn => turn.id === input.turnId || Array.isArray(turn.items) &&
      turn.items.some(value => object(value).type === "userMessage" && object(value).clientId === input.clientId));
    if (turn) {
      if (this.inputs.get(input.clientId) === input) {
        this.bind(input, string(turn.id));
        if (turn.status !== "inProgress") this.finish(input, this.result(turn, input.finalText));
      }
      return "consumed";
    }
    // A dequeued turn can be active before it has a userMessage in its history.
    if (turns.some(turn => turn.status === "inProgress")) input.missingSince = undefined;
    else input.missingSince ??= Date.now();
    if (input.missingSince !== undefined && Date.now() - input.missingSince >= missingInputGraceMs) {
      this.unconfirmed(input, "Native queued input is absent from both the queue and its recorded turns. Its outcome is unconfirmed and it has not been resubmitted.");
      return "unconfirmed";
    }
    return this.checkAgain(input);
  }

  private checkAgain(input: QueuedInput): "unconfirmed" {
    if (this.inputs.get(input.clientId) === input) {
      if (!input.uncertain) {
        input.uncertain = true;
        this.update(input);
      }
      if (!this.disconnected && !input.retry) {
        const backoff = input.retryDelay ?? reconciliationIntervalMs;
        const wait = input.missingSince === undefined ? backoff : Math.min(backoff, input.missingSince + missingInputGraceMs - Date.now());
        input.retryDelay = Math.min(backoff * 2, maxReconciliationIntervalMs);
        input.retry = setTimeout(() => {
          input.retry = undefined;
          void this.reconcile(input);
        }, wait);
        input.retry.unref();
      }
    }
    return "unconfirmed";
  }

  private unconfirmed(input: QueuedInput, error: string): void {
    input.uncertain = true;
    this.update(input);
    this.finish(input, { outcome: "failed", error });
  }

  disconnect(): void {
    this.disconnected = true;
    this.pendingIds.clear();
    this.autoStarts.clear();
    for (const input of this.inputs.values()) {
      clearTimeout(input.retry);
      input.retry = undefined;
      input.retryDelay = undefined;
      input.missingSince = undefined;
    }
  }

  async recover(): Promise<void> {
    this.disconnected = false;
    await Promise.all([...this.inputs.values()].map(input => this.reconcile(input)));
  }

  async cancel(nativeId: string, uuid: string): Promise<boolean> {
    if (!(await this.list(nativeId)).some(item => item.id === uuid)) {
      const state = await this.consumption(nativeId, uuid);
      if (state.status === "unconfirmed") throw new ControlError("unavailable", state.reason);
      return false;
    }
    try {
      const result = await this.rpc("thread/queue/delete", { threadId: nativeId, queuedSubmissionId: uuid });
      if (result.deleted !== true) return this.confirmConsumed(nativeId, uuid);
    } catch (error) {
      if (!(error instanceof ControlError && error.code === "not_found")) throw error;
      return this.confirmConsumed(nativeId, uuid);
    }
    const input = [...this.inputs.values()].find(input => input.nativeId === nativeId && input.uuid === uuid);
    if (input) this.finish(input, { outcome: "interrupted" });
    return true;
  }

  private async confirmConsumed(nativeId: string, uuid: string): Promise<false> {
    const state = await this.consumption(nativeId, uuid);
    if (state.status === "unconfirmed") throw new ControlError("unavailable", state.reason);
    return false;
  }

  promote(nativeId: string, uuid: string): Promise<InputPromotion> {
    const existing = this.promotions.get(nativeId);
    if (existing) return existing;
    const task = this.promotePending(nativeId, uuid).finally(() => {
      if (this.promotions.get(nativeId) === task) this.promotions.delete(nativeId);
    });
    this.promotions.set(nativeId, task);
    return task;
  }

  private async promotePending(nativeId: string, uuid: string): Promise<InputPromotion> {
    await this.attach?.(nativeId);
    const active = (await this.turns(nativeId)).find(turn => turn.status === "inProgress");
    let pending = await this.list(nativeId);
    if (!pending.some(item => item.id === uuid)) return this.consumption(nativeId, uuid);
    if (active) {
      // This turn id prevents interrupting a replacement that wins the completion race.
      try { await this.rpc("turn/interrupt", { threadId: nativeId, turnId: active.id }); }
      catch (error) {
        if (!(error instanceof ControlError && ["not_found", "busy", "invalid"].includes(error.code))) throw error;
      }
    }
    let resumed = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      pending = await this.list(nativeId);
      if (!pending.some(item => item.id === uuid)) return this.consumption(nativeId, uuid);
      // Start the current head, including an earlier input submitted by another client.
      const head = string(pending[0]?.id);
      try {
        const turn = object((await this.rpc("thread/queue/start", { threadId: nativeId, queuedSubmissionId: head })).turn);
        const input = [...this.inputs.values()].find(input => input.nativeId === nativeId && input.uuid === head);
        if (input && string(turn.id)) {
          this.bind(input, string(turn.id));
          if (turn.status && turn.status !== "inProgress") this.finish(input, this.result(turn, input.finalText));
        }
        return { status: "promoted", uuid, ...(head !== uuid ? { pending: true } : {}) };
      } catch (error) {
        if (!resumed && this.attach && error instanceof ControlError && error.code === "invalid" &&
          error.message === "resume the thread before starting a queued message") {
          resumed = true;
          await this.attach(nativeId, true);
          continue;
        }
        if (!(error instanceof ControlError && error.code === "busy")) {
          // A queue/start timeout may already have consumed the native queue item.
          if (error instanceof ControlError && error.code === "unavailable" &&
            !(await this.list(nativeId)).some(item => item.id === head)) {
            const state = await this.consumption(nativeId, head);
            return state.status === "consumed" && head !== uuid ? { status: "promoted", uuid, pending: true } : state;
          }
          if (error instanceof ControlError && error.code === "not_found") {
            if ((await this.list(nativeId)).some(item => item.id === uuid)) throw new ControlError("busy", "The native queue changed before promotion. The input remains pending.");
            return this.consumption(nativeId, uuid);
          }
          throw error;
        }
        const current = (await this.turns(nativeId)).find(turn => turn.status === "inProgress");
        if (current && current.id !== active?.id) return { status: "promoted", uuid, pending: true };
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    throw new ControlError("busy", "Codex is still completing the interrupted turn. The native queued input remains pending.");
  }

  private async consumption(nativeId: string, uuid: string): Promise<InputPromotion> {
    const input = [...this.inputs.values()].find(input => input.nativeId === nativeId && input.uuid === uuid);
    if (!input || input.turnId) return { status: "consumed" };
    const state = await this.reconcile(input);
    return state === "consumed" || input.turnId ? { status: "consumed" }
      : { status: "unconfirmed", reason: "Codex input consumption is unconfirmed. Its text has not been submitted again." };
  }

  notification(method: string, params: JsonObject): void {
    const nativeId = string(params.threadId);
    if (!nativeId || !this.has(nativeId)) return;
    if (method === "turn/started") {
      const candidate = this.autoStarts.get(nativeId);
      if (candidate) candidate.turnId = string(object(params.turn).id);
    }
    if (method === "turn/completed" && object(params.turn).status === "completed") {
      const queue = this.pendingIds.get(nativeId) ?? [], head = queue[0];
      if (head) this.autoStarts.set(nativeId, { uuid: head, queue: [...queue], changes: 0 });
    }
    if (method === "thread/queue/changed") {
      const candidate = this.autoStarts.get(nativeId);
      if (candidate) {
        candidate.changes++;
        if (candidate.changes > 1) candidate.validated = false;
        else void this.validateAutoStart(nativeId, candidate).catch(() => {});
      }
    }
    if (method === "turn/completed") {
      const turn = object(params.turn), turnId = string(turn.id);
      const items = Array.isArray(turn.items) ? turn.items.map(object) : [];
      if (turnId) {
        this.completed.set(turnId, { id: turn.id, status: turn.status, error: turn.error, items: items.filter(item => item.type === "agentMessage") });
        for (const item of items) this.bindMessage(nativeId, turnId, item);
      }
      if (this.completed.size > 64) this.completed.delete(this.completed.keys().next().value!);
    }
    const item = object(params.item);
    if (method === "item/started" || method === "item/completed") this.bindMessage(nativeId, string(params.turnId), item);
    for (const input of this.inputs.values()) {
      if (input.nativeId !== nativeId || !input.turnId) continue;
      if (method === "item/completed" && params.turnId === input.turnId && item.type === "agentMessage") input.finalText = string(item.text);
      if (method === "turn/completed" && object(params.turn).id === input.turnId) this.finish(input, this.result(object(params.turn), input.finalText));
    }
  }

  private bindMessage(nativeId: string, turnId: string, item: JsonObject): void {
    if (item.type !== "userMessage" || !turnId) return;
    const input = this.inputs.get(string(item.clientId));
    if (input?.nativeId !== nativeId || input.turnId === turnId) return;
    this.bind(input, turnId);
    this.changed(nativeId);
  }

  hookInput(nativeId: string, turnId: string, finalText: string): unknown[] | undefined {
    if (!this.has(nativeId)) return;
    this.hookReplies.set(turnId, finalText);
    if (this.hookReplies.size > 64) this.hookReplies.delete(this.hookReplies.keys().next().value!);
    const candidate = this.autoStarts.get(nativeId);
    if (candidate?.turnId === turnId && candidate.changes === 1 && candidate.validated) {
      const pending = [...this.inputs.values()].find(input => input.nativeId === nativeId && input.uuid === candidate.uuid && !input.turnId);
      if (pending) this.bind(pending, turnId);
    }
    const input = [...this.inputs.values()].find(input => input.nativeId === nativeId && input.turnId === turnId);
    if (input) input.finalText = finalText;
    return input?.items;
  }

  private async validateAutoStart(nativeId: string, candidate: AutoStart): Promise<void> {
    const remaining = (await this.list(nativeId)).map(item => string(item.id));
    if (candidate.changes !== 1) return;
    // Hook-blocked turns contain no userMessage/clientId in Codex 0.173. Require the
    // observed FIFO removal as well as its immediate successor turn before binding.
    candidate.validated = remaining.length === candidate.queue.length - 1 && remaining.every((id, index) => id === candidate.queue[index + 1]);
    const reply = candidate.turnId && this.hookReplies.get(candidate.turnId);
    if (candidate.validated && candidate.turnId && reply) {
      const input = [...this.inputs.values()].find(input => input.nativeId === nativeId && input.uuid === candidate.uuid && !input.turnId);
      if (input) this.bind(input, candidate.turnId);
    }
    if (!candidate.validated && !remaining.includes(candidate.uuid)) {
      const input = [...this.inputs.values()].find(input => input.nativeId === nativeId && input.uuid === candidate.uuid && !input.turnId);
      if (input && reply) this.checkAgain(input);
    }
  }

  async stop(nativeId: string, saved: ForwardedInput): Promise<void> {
    const state = await this.restore(nativeId, saved);
    if (!state.consumed || !state.turnId) throw new ControlError("unavailable", "The native input has no confirmed active turn to stop");
    const turn = (await this.turns(nativeId)).find(turn => turn.id === state.turnId);
    if (!turn || turn.status !== "inProgress") return;
    try { await this.rpc("turn/interrupt", { threadId: nativeId, turnId: state.turnId }); }
    catch (error) {
      if (!(error instanceof ControlError && ["not_found", "busy", "invalid"].includes(error.code))) throw error;
      const current = (await this.turns(nativeId)).find(turn => turn.id === state.turnId);
      if (current?.status === "inProgress") throw error;
    }
  }

  private finish(input: QueuedInput, result: TurnResult): void {
    if (this.inputs.get(input.clientId) !== input) return;
    this.inputs.delete(input.clientId);
    clearTimeout(input.retry);
    if (!this.has(input.nativeId)) {
      this.pendingIds.delete(input.nativeId);
      this.autoStarts.delete(input.nativeId);
    }
    input.resolve(result);
    this.changed(input.nativeId);
  }
}
