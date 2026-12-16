import test from "node:test";
import assert from "node:assert/strict";
import { CodexInputQueue, UnsupportedCodexQueue } from "../src/sources/codex/input-queue.ts";
import { codexTurnResult } from "../src/sources/codex/control.ts";
import { ControlError, type ForwardedInput, type TurnResult } from "../src/model/index.ts";
import { object, type JsonObject } from "../src/sources/codex/mapping.ts";
import { waitFor } from "./codex-support.ts";

function fixture() {
  const calls: Array<{ method: string; params: JsonObject }> = [];
  const pending: JsonObject[] = [];
  let turns: JsonObject[] = [{ id: "original", status: "inProgress", items: [] }];
  let failAdmission = false;
  let failReads = false;
  let unsupported = false;
  let earlyHook = false;
  let winCompletionRace = false;
  let consumeBeforeDelete = false;
  let consumeBeforeList = false;
  let queue: CodexInputQueue;
  const rpc = async (method: string, value: unknown): Promise<JsonObject> => {
    const params = object(value);
    calls.push({ method, params });
    if (method === "thread/queue/add") {
      if (unsupported) throw new ControlError("invalid", "unknown method thread/queue/add");
      const item = { id: `queue-${params.clientUserMessageId}`, clientUserMessageId: params.clientUserMessageId, input: params.input };
      pending.push(item);
      if (failAdmission) throw new ControlError("unavailable", "admission acknowledgement timed out");
      return { queuedSubmission: item };
    }
    if (method === "thread/queue/list") {
      if (failReads) throw new ControlError("unavailable", "Codex disconnected");
      if (consumeBeforeList) {
        consumeBeforeList = false;
        const input = pending.shift()!;
        const turn = { id: "won-before-list", status: "inProgress", items: [{ type: "userMessage", clientId: input.clientUserMessageId }] };
        turns[0]!.status = "completed";
        turns.push(turn);
        queue.notification("item/started", { threadId: "thread", turnId: turn.id, item: turn.items[0] });
      }
      return { data: [...pending], nextCursor: null };
    }
    if (method === "thread/read") return { thread: { turns } };
    if (method === "thread/queue/delete") {
      if (consumeBeforeDelete) {
        consumeBeforeDelete = false;
        const input = pending.shift()!;
        const turn = { id: "consumed-before-delete", status: "inProgress", items: [{ type: "userMessage", clientId: input.clientUserMessageId }] };
        turns[0]!.status = "completed";
        turns.push(turn);
        queue.notification("item/started", { threadId: "thread", turnId: turn.id, item: turn.items[0] });
        return { deleted: false };
      }
      const index = pending.findIndex(item => item.id === params.queuedSubmissionId);
      if (index < 0) throw new ControlError("not_found", "queued submission not found");
      pending.splice(index, 1);
      return { deleted: true };
    }
    if (method === "turn/interrupt") {
      if (winCompletionRace) {
        winCompletionRace = false;
        const original = turns.find(turn => turn.id === params.turnId)!;
        original.status = "completed";
        queue.notification("turn/completed", { threadId: "thread", turn: original });
        const input = pending.shift()!;
        const replacement = { id: "replacement", status: "inProgress", items: [{ type: "userMessage", clientId: input.clientUserMessageId }] };
        turns.push(replacement);
        queue.notification("turn/started", { threadId: "thread", turn: replacement });
        queue.notification("item/started", { threadId: "thread", turnId: replacement.id, item: replacement.items[0] });
      }
      const turn = turns.find(turn => turn.id === params.turnId && turn.status === "inProgress");
      if (!turn) throw new ControlError("not_found", "no active turn to interrupt");
      turn.status = "interrupted";
      queue.notification("turn/completed", { threadId: "thread", turn });
      return {};
    }
    if (method === "thread/queue/start") {
      if (turns.some(turn => turn.status === "inProgress")) throw new ControlError("busy", "thread already has an active or pending turn");
      const index = pending.findIndex(item => item.id === params.queuedSubmissionId);
      if (index < 0) throw new ControlError("not_found", "queued submission not found");
      const [input] = pending.splice(index, 1);
      const turn = { id: `turn-${input!.clientUserMessageId}`, status: "inProgress", items: [] };
      turns.push(turn);
      if (earlyHook) {
        queue.hookInput("thread", turn.id, "native hook reply");
        turn.status = "completed";
        queue.notification("turn/completed", { threadId: "thread", turn });
        return { turn };
      }
      queue.notification("turn/started", { threadId: "thread", turn });
      queue.notification("item/started", { threadId: "thread", turnId: turn.id,
        item: { type: "userMessage", clientId: input!.clientUserMessageId } });
      return { turn };
    }
    throw new Error(`Unexpected RPC ${method}`);
  };
  queue = new CodexInputQueue(rpc, (turn, text) => codexTurnResult(turn as never, text), () => {});
  const complete = (id: string, finalText: string) => {
    const turn = { id, status: "completed", items: [{ type: "agentMessage", text: finalText }] };
    turns = turns.map(next => next.id === id ? turn : next);
    queue.notification("turn/completed", { threadId: "thread", turn });
  };
  return { queue, calls, pending, complete, setTurns: (value: JsonObject[]) => { turns = value; },
    failReads: (fail: boolean) => { failReads = fail; },
    loseAcknowledgement: () => { failAdmission = true; }, unsupported: () => { unsupported = true; },
    earlyHook: () => { earlyHook = true; }, winCompletionRace: () => { winCompletionRace = true; },
    consumeBeforeDelete: () => { consumeBeforeDelete = true; }, consumeBeforeList: () => { consumeBeforeList = true; } };
}

test("Codex queued input keeps its own subsequent result and native attachment payload", async () => {
  const f = fixture();
  const items = [{ type: "text", text: "follow up", text_elements: [] }, { type: "localImage", path: "C:\\image.png" }];
  const admission = await f.queue.add("thread", items, "client");
  assert.equal(admission.priority, "later");
  assert.equal(admission.uuid, "queue-client");
  assert.deepEqual(f.calls[0]!.params.input, items);
  let result: TurnResult | undefined;
  void admission.done!.then(value => { result = value; });
  f.complete("original", "old result");
  await Promise.resolve();
  assert.equal(result, undefined);
  f.pending.splice(0, 1);
  f.queue.notification("turn/started", { threadId: "thread", turn: { id: "followup", status: "inProgress" } });
  f.queue.notification("item/started", { threadId: "thread", turnId: "followup", item: { type: "userMessage", clientId: "client" } });
  f.complete("followup", "own result");
  assert.deepEqual(await admission.done, { outcome: "completed", finalText: "own result" });
});

test("Codex promotion interrupts once and starts the existing native queue head", async () => {
  const f = fixture();
  const first = await f.queue.add("thread", [], "first");
  await f.queue.add("thread", [], "second");
  const promotions = await Promise.all([f.queue.promote("thread", first.uuid!), f.queue.promote("thread", first.uuid!)]);
  assert.deepEqual(promotions, [{ status: "promoted", uuid: first.uuid }, { status: "promoted", uuid: first.uuid }]);
  assert.equal(f.calls.filter(call => call.method === "turn/interrupt").length, 1);
  assert.deepEqual(f.calls.find(call => call.method === "thread/queue/start")!.params, { threadId: "thread", queuedSubmissionId: first.uuid });
  assert.deepEqual(f.pending.map(item => item.clientUserMessageId), ["second"]);
  assert.deepEqual(await f.queue.promote("thread", first.uuid!), { status: "consumed" });
  assert.equal(f.calls.filter(call => call.method === "thread/queue/add").length, 2);
  f.complete("turn-first", "first result");
  assert.equal((await first.done)!.finalText, "first result");
});

test("an interrupted prior turn retains native input without binding it to an unrelated replacement", async () => {
  const f = fixture();
  const admission = await f.queue.add("thread", [], "client");
  let settled = false;
  void admission.done!.then(() => { settled = true; });
  f.queue.notification("turn/completed", { threadId: "thread", turn: { id: "original", status: "interrupted", items: [] } });
  f.queue.notification("turn/started", { threadId: "thread", turn: { id: "unrelated", status: "inProgress" } });
  f.complete("unrelated", "other result");
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(f.pending.length, 1);
  assert.equal(await f.queue.cancel("thread", admission.uuid!), true);
  assert.deepEqual(await admission.done, { outcome: "interrupted" });
  assert.equal(await f.queue.cancel("thread", admission.uuid!), false);
});

test("a lost Codex admission acknowledgement reconciles the client identity without replay", async () => {
  const f = fixture();
  f.loseAcknowledgement();
  const admission = await f.queue.add("thread", [], "client");
  assert.equal(admission.uuid, "queue-client");
  assert.equal(admission.uncertain, undefined);
  assert.equal(f.calls.filter(call => call.method === "thread/queue/add").length, 1);
});

test("Codex reconciles a lost queue acknowledgement after the connection recovers without repeating queue/add", async () => {
  const f = fixture();
  f.loseAcknowledgement();
  f.failReads(true);
  const admission = await f.queue.add("thread", [], "client");
  assert.equal(admission.uncertain, true);
  assert.equal(admission.uuid, undefined);
  assert.equal(f.queue.has("thread"), true);
  f.queue.disconnect();
  f.failReads(false);
  const states: ForwardedInput[] = [];
  admission.onState!(state => states.push(state));
  await f.queue.recover();
  const pending = states.at(-1);
  assert.equal(pending?.uuid, "queue-client");
  assert.equal(pending?.priority, "later");
  assert.equal(pending?.uncertain, undefined);
  assert.equal(f.calls.filter(call => call.method === "thread/queue/add").length, 1);
  assert.equal(await f.queue.cancel("thread", "queue-client"), true);
  assert.equal((await admission.done)!.outcome, "interrupted");
});

test("Codex backs off ongoing queue reconciliation and restarts it immediately on reconnect", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  f.failReads(true);
  const admission = await f.queue.add("thread", [], "client");
  const reads = () => f.calls.filter(call => call.method === "thread/queue/list").length;
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  assert.equal(admission.uncertain, true);
  assert.equal(reads(), 1);
  for (const delay of [250, 500, 1000, 2000, 4000, 8000, 8000]) {
    const before = reads();
    await advance(delay - 1);
    assert.equal(reads(), before);
    await advance(1);
    assert.equal(reads(), before + 1);
  }
  f.queue.disconnect();
  const disconnected = reads();
  await advance(8_000);
  assert.equal(reads(), disconnected);
  assert.equal(f.queue.has("thread"), true);
  f.failReads(false);
  const states: ForwardedInput[] = [];
  admission.onState!(state => states.push(state));
  await f.queue.recover();
  assert.equal(reads(), disconnected + 1);
  assert.equal(states.at(-1)?.priority, "later");
  assert.equal(states.at(-1)?.uncertain, undefined);
  assert.equal(f.calls.filter(call => call.method === "thread/queue/add").length, 1);
});

test("Codex completion reconciles an input removed from the queue before its recorded client ID appears", async () => {
  const f = fixture();
  f.loseAcknowledgement();
  f.failReads(true);
  const admission = await f.queue.add("thread", [], "client");
  f.pending.splice(0);
  f.setTurns([{ id: "queued-turn", status: "inProgress", items: [] }]);
  f.failReads(false);
  await f.queue.recover();
  assert.equal(f.queue.has("thread"), true);
  f.queue.notification("turn/completed", { threadId: "thread", turn: { id: "queued-turn", status: "completed", items: [
    { type: "userMessage", clientId: "client" }, { type: "agentMessage", text: "its own reply" },
  ] } });
  assert.deepEqual(await admission.done, { outcome: "completed", finalText: "its own reply" });
  assert.equal(f.calls.filter(call => call.method === "thread/queue/add").length, 1);
});

test("Codex queue restoration finds pending and consumed inputs and reports an unknown outcome honestly", async () => {
  const f = fixture();
  f.pending.push({ id: "native", clientUserMessageId: "pending", input: [] });
  assert.equal((await f.queue.restore("thread", { clientId: "pending", uuid: "native" })).priority, "later");
  f.setTurns([{ id: "finished", status: "completed", items: [{ type: "userMessage", clientId: "consumed" }, { type: "agentMessage", text: "saved reply" }] }]);
  const consumed = await f.queue.restore("thread", { clientId: "consumed", uuid: "old" });
  assert.equal(consumed.consumed, true);
  assert.equal((await consumed.done)!.finalText, "saved reply");
  const unknown = await f.queue.restore("thread", { clientId: "unknown", uuid: "missing" });
  assert.equal(unknown.uncertain, true);
  assert.equal(unknown.priority, undefined);
  let unknownResult: TurnResult | undefined;
  void unknown.done!.then(result => { unknownResult = result; });
  assert.equal((await waitFor(() => unknownResult)).outcome, "failed");
  assert.equal(f.calls.some(call => call.method === "thread/queue/add"), false);
});

test("only an explicit unsupported Codex queue permits legacy steering fallback", async () => {
  const f = fixture();
  f.unsupported();
  await assert.rejects(f.queue.add("thread", [], "client"), UnsupportedCodexQueue);
  assert.equal(f.queue.has("thread"), false);
});

test("Codex promotion preserves the turn that wins the completion race and never starts consumed input twice", async () => {
  const f = fixture();
  const input = await f.queue.add("thread", [], "first");
  await f.queue.add("thread", [], "second");
  f.winCompletionRace();
  assert.deepEqual(await f.queue.promote("thread", input.uuid!), { status: "consumed" });
  assert.deepEqual(f.calls.filter(call => call.method === "turn/interrupt").map(call => call.params.turnId), ["original"]);
  assert.equal(f.calls.some(call => call.method === "thread/queue/start"), false);
  assert.deepEqual(f.pending.map(item => item.clientUserMessageId), ["second"]);
  f.complete("replacement", "already running result");
  assert.equal((await input.done)!.finalText, "already running result");
});

test("a promoted Codex hook result arriving before queue/start replies keeps its own feedback", async () => {
  const f = fixture();
  const input = await f.queue.add("thread", [{ type: "text", text: "subagent status" }], "hook");
  f.earlyHook();
  await f.queue.promote("thread", input.uuid!);
  assert.equal((await input.done)!.finalText, "native hook reply");
});

test("an automatically drained Codex hook input keeps its command and native reply without a userMessage item", async () => {
  const f = fixture();
  const items = [{ type: "text", text: "subagent status" }];
  const input = await f.queue.add("thread", items, "hook");
  f.complete("original", "prior result");
  f.pending.shift();
  f.queue.notification("thread/queue/changed", { threadId: "thread" });
  f.queue.notification("turn/started", { threadId: "thread", turn: { id: "hook-turn", status: "inProgress" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.queue.hookInput("thread", "hook-turn", "native command feedback"), items);
  f.queue.notification("turn/completed", { threadId: "thread", turn: { id: "hook-turn", status: "completed", items: [] } });
  assert.equal((await input.done)!.finalText, "native command feedback");
});

test("Codex withdrawal reports a missing uncorrelated input as unconfirmed", async () => {
  const f = fixture();
  const input = await f.queue.add("thread", [], "missing");
  f.pending.splice(0);
  f.setTurns([]);
  await assert.rejects(f.queue.cancel("thread", input.uuid!), /unconfirmed/i);
  let unknownResult: TurnResult | undefined;
  void input.done!.then(result => { unknownResult = result; });
  assert.equal((await waitFor(() => unknownResult)).outcome, "failed");
  assert.equal(f.calls.filter(call => call.method === "thread/queue/add").length, 1);
});

test("Codex promotion preserves an earlier native input submitted by another client", async () => {
  const f = fixture();
  f.pending.push({ id: "foreign", clientUserMessageId: "another-client", input: [] });
  const input = await f.queue.add("thread", [], "owned");
  assert.deepEqual(await f.queue.promote("thread", input.uuid!), { status: "promoted", uuid: input.uuid, pending: true });
  assert.deepEqual(f.calls.find(call => call.method === "thread/queue/start")!.params,
    { threadId: "thread", queuedSubmissionId: "foreign" });
  assert.deepEqual(f.pending.map(item => item.clientUserMessageId), ["owned"]);
});

test("Codex delete false after a consumption race preserves the actual turn result", async () => {
  const f = fixture();
  const input = await f.queue.add("thread", [], "client");
  f.consumeBeforeDelete();
  assert.equal(await f.queue.cancel("thread", input.uuid!), false);
  f.complete("consumed-before-delete", "consumed reply");
  assert.equal((await input.done)!.finalText, "consumed reply");
});

test("Codex promotion rechecks membership after reading the original active turn", async () => {
  const f = fixture();
  const input = await f.queue.add("thread", [], "client");
  f.consumeBeforeList();
  assert.deepEqual(await f.queue.promote("thread", input.uuid!), { status: "consumed" });
  assert.equal(f.calls.some(call => call.method === "turn/interrupt"), false);
  assert.equal(f.calls.some(call => call.method === "thread/queue/start"), false);
});

test("an unrelated hook turn cannot consume a stale Codex queue head that remains pending", async () => {
  const f = fixture();
  const input = await f.queue.add("thread", [], "client");
  let finished = false;
  void input.done!.then(() => { finished = true; });
  f.complete("original", "prior result");
  f.queue.notification("thread/queue/changed", { threadId: "thread" });
  f.queue.notification("turn/started", { threadId: "thread", turn: { id: "unrelated", status: "inProgress" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.queue.hookInput("thread", "unrelated", "unrelated feedback"), undefined);
  f.queue.notification("turn/completed", { threadId: "thread", turn: { id: "unrelated", status: "completed", items: [] } });
  await Promise.resolve();
  assert.equal(finished, false);
  assert.equal(f.pending[0]!.id, input.uuid);
});

test("stopping consumed Codex input interrupts its accepted turn and preserves a replacement", async () => {
  const f = fixture();
  const input = await f.queue.add("thread", [], "client");
  await f.queue.promote("thread", input.uuid!);
  await f.queue.stop("thread", { uuid: input.uuid, clientId: "client", nativeQueue: true, turnId: "turn-client" });
  assert.deepEqual(f.calls.filter(call => call.method === "turn/interrupt").map(call => call.params.turnId), ["original", "turn-client"]);
  f.setTurns([{ id: "turn-client", status: "interrupted", items: [{ type: "userMessage", clientId: "client" }] }, { id: "replacement", status: "inProgress", items: [] }]);
  await f.queue.stop("thread", { uuid: input.uuid, clientId: "client", nativeQueue: true, turnId: "turn-client" });
  assert.equal(f.calls.filter(call => call.method === "turn/interrupt").length, 2);
});
