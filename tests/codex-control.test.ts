import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { CodexSource } from "../src/sources/codex/index.ts";
import { ControlError, type ApprovalDecision, type HubEvent, type SessionMeta } from "../src/model/index.ts";
import { FakeAppServer, waitFor, type RpcMessage } from "./codex-support.ts";
import { JobRunner } from "../src/core/jobs.ts";
import { HubStore } from "../src/core/store.ts";

async function setup(t: TestContext, controlRecoverMs?: number, locks: Record<string, "held" | "free" | "unknown"> = {}, probe = false, probeFailure = false, startup: { idleDuringDefaults?: boolean; rejectTurn?: boolean; rejectCompact?: boolean; steerError?: string; finishBeforeSteerReply?: boolean; nativeQueue?: boolean; unloadDuringPromotion?: boolean; rejectQueuedThread?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-control-"));
  const sessionsDir = join(root, "sessions"); await mkdir(sessionsDir);
  await writeFile(join(sessionsDir, "rollout-only.jsonl"), JSON.stringify({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: "rollout-only", cwd: root } }) + "\n");
  let turns = 0;
  let unloadedBeforeFirstTurn = false;
  let finishedBeforeSteerReply = false;
  const queued: Array<{ id: string; clientUserMessageId: unknown; input: unknown }> = [];
  const queueTurns: Array<{ id: string; status: string; items: unknown[]; error: unknown }> = [];
  let unloaded = false;
  let nextQueueId = 0;
  const server = new FakeAppServer((message, peer) => {
    const threadId = String(message.params?.threadId ?? "dispatched");
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "regular-idle", cwd: root, status: { type: "idle" } }, { id: "regular-active", status: { type: "active" } }], nextCursor: null } });
    if (message.method === "thread/loaded/list") peer.send({ id: message.id, result: { data: ["regular-active"], nextCursor: null } });
    if (message.method === "model/list") peer.send({ id: message.id, result: { data: probe && !probeFailure ? [] : [{ id: "model-id", model: "model-name", displayName: "Test model", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }], nextCursor: null } });
    if (message.method === "config/read") {
      if (startup.idleDuringDefaults) peer.send({ method: "thread/status/changed", params: { threadId: "dispatched", status: { type: "idle" } } });
      peer.send({ id: message.id, result: { config: probe && !probeFailure ? { approval_policy: "never" } : { model: "model-name", model_reasoning_effort: null, approval_policy: "never", ...(probeFailure ? {} : { sandbox_mode: "read-only" }) } } });
    }
    if (message.method === "skills/list") peer.send({ id: message.id, result: { data: [{ cwd: root, skills: [{ name: "inspect", path: join(root, "SKILL.md"), description: "Inspect files", enabled: true }] }] } });
    if (message.method === "thread/fork") peer.send({ id: message.id, result: { thread: { id: "forked" } } });
    if (message.method === "thread/compact/start") {
      if (startup.rejectCompact) peer.send({ id: message.id, error: { message: "Compaction unavailable" } });
      else peer.send({ id: message.id, result: {} });
    }
    if (["review/start", "thread/name/set", "thread/revert", "thread/goal/set", "thread/goal/clear"].includes(message.method ?? "")) peer.send({ id: message.id, result: {} });
    if (message.method === "thread/turns/list") peer.send({ id: message.id, result: { data: [{ id: "external-turn" }] } });
    if (message.method === "thread/resume") {
      if (threadId === "dispatched" && unloadedBeforeFirstTurn) peer.send({ id: message.id, error: { message: `no rollout found for thread id ${threadId}` } });
      else {
        if (threadId === "dispatched") unloaded = false;
        peer.send({ id: message.id, result: { thread: { id: threadId, status: { type: threadId === "regular-active" ? "active" : "idle" } } } });
      }
    }
    if (message.method === "thread/read") peer.send({ id: message.id, result: { thread: { id: threadId, turns: startup.nativeQueue && threadId === "dispatched" ? queueTurns : finishedBeforeSteerReply
      ? [{ id: "external-turn", status: "completed", items: [{ type: "agentMessage", text: "reply emitted before attachment" }] },
        { id: "later-turn", status: "completed", items: [{ type: "agentMessage", text: "unrelated reply" }] }]
      : [{ id: "external-turn", status: "inProgress" }] } } });
    if (message.method === "thread/start") {
      if (message.params?.ephemeral === true) {
        if (probeFailure) {
          peer.send({ id: message.id, error: { message: "ephemeral starts unavailable" } });
          return;
        }
        const thread = { id: "ephemeral-probe", ephemeral: true, cwd: root, status: { type: "idle" } };
        peer.send({ method: "thread/started", params: { thread } });
        peer.send({ id: message.id, result: { thread, model: "probed-model", reasoningEffort: "xhigh", approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } } });
        return;
      }
      const thread = { id: "dispatched", cwd: root, status: { type: "idle" } };
      peer.send({ method: "thread/started", params: { thread } }); peer.send({ id: message.id, result: { thread } });
    }
    if (message.method === "turn/start") {
      if (startup.rejectTurn) { peer.send({ id: message.id, error: { message: "Unsupported model" } }); return; }
      const turn = { id: `turn-${++turns}`, status: "inProgress", items: [], error: null };
      if (startup.nativeQueue) queueTurns.push(turn);
      peer.send({ method: "turn/started", params: { threadId, turn } }); peer.send({ id: message.id, result: { turn } });
    }
    if (message.method === "turn/interrupt") {
      if (startup.unloadDuringPromotion && threadId === "dispatched") {
        const turn = queueTurns.find(turn => turn.id === message.params?.turnId)!;
        turn.status = "interrupted";
        peer.send({ method: "turn/completed", params: { threadId, turn } });
        unloaded = true;
      }
      peer.send({ id: message.id, result: {} });
    }
    if (message.method === "thread/queue/add") {
      if (threadId === startup.rejectQueuedThread) peer.send({ id: message.id, error: { message: `ephemeral thread does not support queued submissions: ${threadId}` } });
      else if (!startup.nativeQueue) peer.send({ id: message.id, error: { message: "unknown method thread/queue/add" } });
      else {
        const input = { id: "queue-" + ++nextQueueId, clientUserMessageId: message.params?.clientUserMessageId, input: message.params?.input };
        queued.push(input);
        peer.send({ id: message.id, result: { queuedSubmission: input } });
      }
    }
    if (message.method === "thread/queue/list") peer.send({ id: message.id, result: { data: queued, nextCursor: null } });
    if (message.method === "thread/queue/start") {
      if (unloaded) {
        peer.send({ id: message.id, error: { code: -32600, message: "resume the thread before starting a queued message" } });
        return;
      }
      const index = queued.findIndex(input => input.id === message.params?.queuedSubmissionId);
      if (index < 0) {
        peer.send({ id: message.id, error: { code: -32600, message: "queued submission not found" } });
        return;
      }
      const [input] = queued.splice(index, 1);
      const turn = { id: "turn-" + ++turns, status: "inProgress", items: [], error: null };
      queueTurns.push(turn);
      peer.send({ method: "thread/queue/changed", params: { threadId } });
      peer.send({ method: "turn/started", params: { threadId, turn } });
      peer.send({ id: message.id, result: { turn } });
      peer.send({ method: "item/started", params: { threadId, turnId: turn.id, item: { type: "userMessage", id: "input-" + turn.id, clientId: input!.clientUserMessageId,
        content: input!.input } } });
    }
    if (message.method === "thread/queue/delete") {
      const index = queued.findIndex(input => input.id === message.params?.queuedSubmissionId);
      if (index < 0) peer.send({ id: message.id, error: { message: "queued submission not found" } });
      else { queued.splice(index, 1); peer.send({ id: message.id, result: { deleted: true } }); }
    }
    if (message.method === "turn/steer") {
      if (startup.finishBeforeSteerReply) {
        finishedBeforeSteerReply = true;
        peer.send({ method: "turn/completed", params: { threadId, turn: { id: message.params?.expectedTurnId, status: "completed", items: [] } } });
      }
      peer.send(startup.steerError ? { id: message.id, error: { message: startup.steerError } } : { id: message.id, result: { turnId: message.params?.expectedTurnId } });
    }
    if (message.method === "thread/unsubscribe") {
      if (threadId === "dispatched" && !turns) unloadedBeforeFirstTurn = true;
      if (threadId === "dispatched" && startup.unloadDuringPromotion) unloaded = true;
      peer.send({ id: message.id, result: {} });
    }
  });
  await server.start();
  const events: HubEvent[] = [], upserts: SessionMeta[] = [];
  const lockBatches: string[][] = [];
  // The runtime only probes ids that have a lock file, so held fixtures need one on disk.
  await mkdir(join(root, "thread-writer-locks"), { recursive: true });
  for (const id of Object.keys(locks)) await writeFile(join(root, "thread-writer-locks", `${id}.lock`), "");
  const source = new CodexSource("test", { homeDir: root, sessionsDir, terminalPlatform: "win32", lockProcesses: async () => ({}),
    lockStates: async paths => { lockBatches.push(paths); return Object.fromEntries(paths.map(path => [path, locks[basename(path, ".lock")] ?? "free"])); }, statePath: ":memory:", appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 60_000, reconnectMs: 60_000, controlConnectGraceMs: 300, ...(controlRecoverMs !== undefined ? { controlRecoverMs } : {}), debug: () => {} });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event), meta => upserts.push(structuredClone(meta)));
  await waitFor(() => source.control!.controllable("regular-idle"));
  const peer = server.peers[0]!;
  const complete = (threadId: string, turnId: string, status = "completed", error: unknown = null, items: unknown[] = []) => {
    const turn = { id: turnId, status, error, items };
    const recorded = startup.nativeQueue ? queueTurns.find(item => item.id === turnId) : undefined;
    if (recorded) Object.assign(recorded, turn);
    peer.send({ method: "turn/completed", params: { threadId, turn } });
  };
  return { root, source, control: source.control!, peer, events, upserts, complete, lockBatches };
}

test("Codex dispatch starts exact text input, follows up, rejects busy and interrupts", async t => {
  const f = await setup(t);
  const first = await f.control.start({ cwd: f.root, prompt: "First prompt", model: "synthetic-model", effort: "high" });
  assert.equal(first.nativeId, "dispatched");
  assert.deepEqual(f.peer.received.find(message => message.method === "thread/start")?.params, { cwd: f.root, model: "synthetic-model", config: { model_reasoning_effort: "high" } });
  assert.deepEqual(f.peer.received.find(message => message.method === "turn/start")?.params, { threadId: first.nativeId, input: [{ type: "text", text: "First prompt", text_elements: [] }], model: "synthetic-model", effort: "high" });
  await assert.rejects(f.control.send(first.nativeId, "Busy"), { code: "busy" });
  f.peer.send({ method: "item/completed", params: { threadId: first.nativeId, turnId: "turn-1", item: { type: "agentMessage", id: "answer", text: "Final answer" } } });
  f.complete(first.nativeId, "turn-1");
  assert.deepEqual(await first.done, { outcome: "completed", finalText: "Final answer" });
  await waitFor(async () => !(await f.source.listSessions()).find(meta => meta.nativeId === first.nativeId)?.capabilities.liveDelta);
  const second = await f.control.send(first.nativeId, "Follow-up");
  assert.ok(f.peer.received.some(message => message.method === "thread/resume" && message.params?.threadId === first.nativeId));
  for (const message of f.peer.received.filter(message => ["thread/start", "thread/resume", "turn/start"].includes(message.method ?? ""))) {
    for (const field of ["approvalPolicy", "sandbox", "sandboxPolicy"]) assert.equal(Object.hasOwn(message.params!, field), false);
  }
  await f.control.interrupt(first.nativeId);
  assert.deepEqual(f.peer.received.find(message => message.method === "turn/interrupt")?.params, { threadId: first.nativeId, turnId: "turn-2" });
  f.complete(first.nativeId, "turn-2", "interrupted");
  assert.equal((await second.done).outcome, "interrupted");
  await assert.rejects(f.control.interrupt(first.nativeId), { code: "not_found" });
});

test("Codex steer appends input to the current turn and preserves its completion", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "Inspect project" });
  const image = join(f.root, "screenshot.png");
  const file = join(f.root, "src.ts");
  await f.control.steer(turn.nativeId, "Check Windows paths first", [{ type: "image", path: image }, { type: "file", name: "src.ts", path: file }], "turn-1");
  assert.deepEqual(f.peer.received.find(message => message.method === "turn/steer")?.params, {
    threadId: turn.nativeId, expectedTurnId: "turn-1",
    input: [{ type: "text", text: "Check Windows paths first", text_elements: [] }, { type: "text", text: `<agenthub_attached_files>\n${file}\n</agenthub_attached_files>`, text_elements: [] }, { type: "localImage", path: image }, { type: "mention", name: "src.ts", path: file }],
  });
  assert.equal(f.peer.received.filter(message => message.method === "turn/start").length, 1);
  assert.equal(f.peer.received.some(message => message.method === "turn/interrupt"), false);
  f.complete(turn.nativeId, "turn-1", "completed", null, [{ type: "agentMessage", id: "answer", text: "Checked Windows paths" }]);
  assert.deepEqual(await turn.done, { outcome: "completed", finalText: "Checked Windows paths" });
  await assert.rejects(f.control.steer(turn.nativeId, "Too late"), { code: "not_found" });
});

test("JobRunner forwards normal follow-ups to Codex native input before the current turn finishes", async t => {
  const f = await setup(t);
  const store = new HubStore(":memory:", [f.source]);
  const jobs = new JobRunner(store, { machine: "test", dispatch: { maxConcurrent: 1 } });
  t.after(async () => { await jobs.stop(); store.close(); });
  jobs.start();
  const first = jobs.dispatch({ kind: "codex", cwd: f.root, prompt: "Inspect project" });
  await waitFor(() => !!jobs.get(first.id).sessionId);
  const meta = (await f.source.listSessions()).find(meta => meta.nativeId === "dispatched")!;
  store.upsertSession(meta);
  const next = await jobs.dispatchChecked({ sessionId: meta.sessionId, prompt: "Check Windows paths first" });
  await waitFor(() => f.peer.received.some(message => message.method === "turn/steer"));
  await waitFor(() => jobs.get(next.id).forwardedInput);
  assert.equal(jobs.get(next.id).state, "running");
  assert.equal(jobs.get(next.id).mergedInto, first.id);
  assert.equal(f.peer.received.filter(message => message.method === "turn/start").length, 1);
  assert.equal(f.peer.received.some(message => message.method === "turn/interrupt"), false);
  f.complete("dispatched", "turn-1", "completed", null, [{ type: "agentMessage", id: "answer", text: "Checked Windows paths" }]);
  await waitFor(() => jobs.get(next.id).state === "completed");
  assert.equal(jobs.get(next.id).finalText, "Checked Windows paths");
  assert.equal(jobs.get(first.id).finalText, "Checked Windows paths");
});

test("Codex steer guards empty input, stale turns, pending approvals and interruption", async t => {
  const f = await setup(t);
  await assert.rejects(f.control.steer("regular-idle", "  "), { code: "invalid" });
  await assert.rejects(f.control.steer("regular-idle", "Check"), { code: "not_found" });
  const turn = await f.control.start({ cwd: f.root, prompt: "Inspect project" });
  await assert.rejects(f.control.steer(turn.nativeId, "Check", undefined, ""), { code: "invalid" });
  await assert.rejects(f.control.steer(turn.nativeId, "Check", undefined, "previous-turn"), { code: "busy" });
  f.peer.send({ id: "steer-approval", method: "item/commandExecution/requestApproval", params: { threadId: turn.nativeId, reason: "Approve command" } });
  await waitFor(() => f.control.pendingApprovals(turn.nativeId).length);
  await assert.rejects(f.control.steer(turn.nativeId, "Check"), { code: "busy" });
  await f.control.respond(turn.nativeId, "steer-approval", "decline");
  await f.control.interrupt(turn.nativeId);
  await assert.rejects(f.control.steer(turn.nativeId, "Check"), { code: "busy" });
  assert.equal(f.peer.received.some(message => message.method === "turn/steer"), false);
  f.complete(turn.nativeId, "turn-1", "interrupted");
  await turn.done;
});

test("Codex native queue handoff tracks the subsequent turn and retains attachments", async t => {
  const f = await setup(t, undefined, {}, false, false, { nativeQueue: true });
  const first = await f.control.start({ cwd: f.root, prompt: "original" });
  const image = join(f.root, "photo.png");
  const next = await f.control.queueInput!(first.nativeId, "queued follow-up", [{ type: "image", path: image }], "native-client");
  assert.equal(next.priority, "later");
  assert.equal(next.uuid, "queue-1");
  assert.deepEqual(f.peer.received.find(message => message.method === "thread/queue/add")!.params,
    { threadId: first.nativeId, clientUserMessageId: "native-client", input: [
      { type: "text", text: "queued follow-up", text_elements: [] }, { type: "localImage", path: image },
    ] });
  let settled = false;
  void next.done!.then(() => { settled = true; });
  f.complete(first.nativeId, "turn-1", "completed", null, [{ type: "agentMessage", text: "prior result" }]);
  await first.done;
  assert.equal(settled, false);
  assert.equal(f.control.loaded(first.nativeId), true);
  f.peer.send({ method: "turn/started", params: { threadId: first.nativeId, turn: { id: "queued-turn", status: "inProgress" } } });
  f.peer.send({ method: "item/started", params: { threadId: first.nativeId, turnId: "queued-turn", item: { type: "userMessage", id: "native-message", clientId: "native-client", content: [{ type: "text", text: "queued follow-up" }] } } });
  f.complete(first.nativeId, "queued-turn", "completed", null, [{ type: "agentMessage", text: "queued result" }]);
  assert.equal((await next.done)!.finalText, "queued result");
  assert.equal(f.control.loaded(first.nativeId), false);
  assert.equal(f.peer.received.some(message => message.method === "turn/steer"), false);
});

test("Codex Ctrl+Enter resumes an unloaded thread and promotes the same ordered native inputs", { timeout: 10_000 }, async t => {
  const f = await setup(t, undefined, {}, false, false, { nativeQueue: true, unloadDuringPromotion: true });
  const store = new HubStore(":memory:", [f.source]);
  const jobs = new JobRunner(store, { machine: "test", dispatch: { maxConcurrent: 1 } });
  t.after(async () => { await jobs.stop(); store.close(); });
  jobs.start();
  const original = jobs.dispatch({ kind: "codex", cwd: f.root, prompt: "original" });
  const sessionId = await waitFor(() => jobs.get(original.id).sessionId);
  const meta = (await f.source.listSessions()).find(meta => meta.sessionId === sessionId)!;
  store.upsertSession(meta);
  const old = await jobs.dispatchChecked({ sessionId, prompt: "older queued message" });
  const first = await waitFor(() => jobs.get(old.id).forwardedInput?.uuid);
  const path = join(f.root, "queued.png");
  const draft = await jobs.dispatchChecked({ sessionId, prompt: "Ctrl+Enter draft", items: [{ type: "image", path }], interrupt: true });
  const second = draft.forwardedInput!.uuid!;
  await waitFor(() => jobs.get(old.id).forwardedInput?.turnId === "turn-2");
  assert.equal(jobs.get(draft.id).forwardedInput?.priority, "later");
  assert.equal(f.control.loaded(meta.nativeId), true);
  const relevant = f.peer.received.filter(message => message.params?.threadId === meta.nativeId &&
    ["thread/resume", "thread/unsubscribe", "turn/interrupt", "thread/queue/start"].includes(message.method!));
  assert.deepEqual(relevant.map(message => [message.method, message.params?.queuedSubmissionId]), [
    ["turn/interrupt", undefined], ["thread/queue/start", first], ["thread/resume", undefined], ["thread/queue/start", first],
  ]);
  assert.deepEqual(f.peer.received.filter(message => message.method === "thread/queue/add").map(message => message.params?.input), [
    [{ type: "text", text: "older queued message", text_elements: [] }],
    [{ type: "text", text: "Ctrl+Enter draft", text_elements: [] }, { type: "localImage", path }],
  ]);
  f.complete(meta.nativeId, "turn-2", "completed", null, [{ type: "agentMessage", text: "older reply" }]);
  await waitFor(() => jobs.get(old.id).state === "completed");
  await jobs.interrupt(sessionId, true);
  assert.deepEqual(f.peer.received.filter(message => message.method === "thread/queue/start").map(message => message.params?.queuedSubmissionId), [first, first, second]);
  f.complete(meta.nativeId, "turn-3", "completed", null, [{ type: "agentMessage", text: "draft reply" }]);
  await waitFor(() => jobs.get(draft.id).state === "completed");
  assert.equal(jobs.get(old.id).finalText, "older reply");
  assert.equal(jobs.get(draft.id).finalText, "draft reply");
  assert.equal(f.peer.received.filter(message => message.method === "turn/start").length, 1);
});

test("Codex blocked UserPromptSubmit exposes the submitted command and native feedback result once", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "!native-command" });
  const feedback = "Subagent model gpt-6.2-sol, reasoning xhigh";
  const params = { threadId: turn.nativeId, turnId: "turn-1", run: { id: "native-hook", eventName: "userPromptSubmit", executionMode: "sync", status: "blocked",
    entries: [{ kind: "feedback", text: feedback }, { kind: "context", text: "private policy" }] } };
  f.peer.send({ method: "hook/completed", params });
  f.peer.send({ method: "hook/completed", params });
  f.complete(turn.nativeId, "turn-1");
  assert.equal((await turn.done).finalText, feedback);
  const messages = (await f.source.readEvents(turn.nativeId, 0, 500)).items.filter(event => event.type === "message");
  assert.deepEqual(messages.map(event => [event.role, event.text]), [["user", "!native-command"], ["system", feedback]]);
});

test("an ephemeral Codex queue rejection preserves native queues for other threads", async t => {
  const f = await setup(t, undefined, {}, false, false, { nativeQueue: true, rejectQueuedThread: "dispatched" });
  const first = await f.control.start({ cwd: f.root, prompt: "initial" });
  const fallback = await f.control.queueInput!(first.nativeId, "legacy steer", [], "fallback");
  assert.equal(fallback.nativeQueue, undefined);
  await assert.rejects(f.control.queueInput!(first.nativeId, "subagent status", [], "hook-command"), { code: "busy" });
  const native = await f.control.queueInput!("regular-active", "native follow-up", [], "native-client");
  assert.equal(native.nativeQueue, true);
  assert.equal(native.priority, "later");
  assert.equal(f.peer.received.filter(message => message.method === "thread/queue/add").length, 2);
  assert.equal(f.peer.received.filter(message => message.method === "turn/steer").length, 1);
});

test("Codex async answers reach owned and observed turns while a terminal poll is blocked", async t => {
  const f = await setup(t, undefined, { "regular-active": "held" });
  const owned = await f.control.start({ cwd: f.root, prompt: "Ask a question" });
  const store = new HubStore(":memory:", [f.source]);
  const jobs = new JobRunner(store, { machine: "test" });
  t.after(async () => { await jobs.stop(); store.close(); });
  jobs.start();
  const turns = [[owned.nativeId, "turn-1"], ["regular-active", "external-turn"]] as const;
  for (const [threadId, turnId] of turns) {
    f.peer.send({ method: "item/completed", params: { threadId, turnId, item: {
      type: "agentMessage", id: "ask-" + threadId, text: "", delivery: "async", questions: [{ title: "Proceed?", options: ["Yes", "No"] }],
    } } });
    const meta = await waitFor(() => f.upserts.findLast(value => value.nativeId === threadId && value.pendingAsyncQuestion?.turnActive));
    store.upsertSession(meta);
  }

  const gate = Promise.withResolvers<Set<string>>();
  const listing = t.mock.method(f.control, "loadedThreads", () => gate.promise, { times: 1 });
  const poll = f.source.refreshTerminal("regular-active");
  try {
    await waitFor(() => listing.mock.callCount() === 1);
    for (const [threadId, turnId] of turns) {
      const pending = jobs.steer("test:codex:" + threadId, { prompt: "Proceed?\nYes" });
      await waitFor(() => f.peer.received.some(message => message.method === "turn/steer" && message.params?.expectedTurnId === turnId));
      await pending;
    }
    assert.equal(f.peer.received.filter(message => message.method === "thread/loaded/list").length, 1, "only the observed turn needs a fresh ownership check");
    assert.equal(f.lockBatches.length, 1, "only the blocked poll probes locks");
    assert.equal(f.peer.received.filter(message => message.method === "turn/steer").length, 2);
  } finally {
    gate.resolve(new Set(["regular-active"]));
    await poll;
  }
  f.complete(owned.nativeId, "turn-1");
  await owned.done;
});

test("Codex steer falls back to one lock probe when server ownership is uncertain", async t => {
  const locks: Record<string, "held" | "free"> = { "regular-active": "held" };
  const f = await setup(t, undefined, locks);
  const store = new HubStore(":memory:", [f.source]);
  const jobs = new JobRunner(store, { machine: "test" });
  t.after(async () => { await jobs.stop(); store.close(); });
  jobs.start();
  const meta = await waitFor(() => f.upserts.findLast(value => value.nativeId === "regular-active" && value.capabilities.liveDelta));
  store.upsertSession(meta);
  const steer = () => jobs.steer(meta.sessionId, { prompt: "Answer" });
  const listing = t.mock.method(f.control, "loadedThreads", async () => new Set<string>());
  await assert.rejects(steer(), { code: "terminal_open" });
  assert.equal(f.lockBatches.length, 1);
  listing.mock.mockImplementation(async () => { throw new Error("listing unavailable"); });
  await assert.rejects(steer(), { code: "terminal_open" });
  assert.equal(f.lockBatches.length, 2);
  assert.equal(f.peer.received.some(message => message.method === "turn/steer"), false);
  locks["regular-active"] = "free";
  await steer();
  assert.equal(f.lockBatches.length, 3);
  assert.equal(listing.mock.callCount(), 3);
  assert.equal(f.peer.received.filter(message => message.method === "turn/steer").length, 1);
});

test("Codex steer rejects a replacement turn that starts during the ownership check", async t => {
  const f = await setup(t, undefined, { "regular-active": "held" });
  const threadId = "regular-active";
  await waitFor(() => f.upserts.some(meta => meta.nativeId === threadId && meta.capabilities.liveDelta));
  const list = f.control.loadedThreads.bind(f.control);
  t.mock.method(f.control, "loadedThreads", () => {
    // The observer learns the new turn id before the RPC response on the same socket.
    f.peer.send({ method: "turn/started", params: { threadId, turn: { id: "external-turn", status: "inProgress" } } });
    return list();
  });
  await assert.rejects(f.control.steer(threadId, "Answer to the old question"), { code: "busy" });
  assert.equal(f.peer.received.some(message => message.method === "turn/steer"), false);
});

test("JobRunner steers an observed Codex turn without a hub job and rejects recall", async t => {
  const f = await setup(t);
  const store = new HubStore(":memory:", [f.source]);
  const jobs = new JobRunner(store, { machine: "test" });
  t.after(async () => { await jobs.stop(); store.close(); });
  for (const meta of await f.source.listSessions()) store.upsertSession(meta);
  jobs.start();
  const job = await jobs.dispatchChecked({ sessionId: "test:codex:regular-active", prompt: "Check the active task" });
  await waitFor(() => jobs.get(job.id).forwardedInput);
  assert.deepEqual(f.peer.received.find(message => message.method === "turn/steer")?.params, {
    threadId: "regular-active", expectedTurnId: "external-turn", input: [{ type: "text", text: "Check the active task", text_elements: [] }],
  });
  await assert.rejects(jobs.unqueue(job.id), { code: "input_not_cancellable" });
  assert.equal(f.peer.received.some(message => message.method === "turn/interrupt" || message.method === "turn/start"), false);
  assert.equal(typeof f.control.cancelInput, "function");
  f.peer.send({ method: "item/completed", params: { threadId: "regular-active", turnId: "external-turn", item: { type: "agentMessage", id: "answer", text: "externally observed reply" } } });
  f.peer.send({ method: "item/completed", params: { threadId: "regular-active", turnId: "other-turn", item: { type: "agentMessage", id: "other", text: "unrelated reply" } } });
  f.complete("regular-active", "external-turn");
  await waitFor(async () => (await f.source.listSessions()).find(meta => meta.nativeId === "regular-active")?.status === "idle");
  for (const meta of await f.source.listSessions()) store.upsertSession(meta);
  await waitFor(() => jobs.get(job.id).state === "completed");
  assert.equal(jobs.get(job.id).finalText, "externally observed reply");
});

test("Codex recovers the recorded reply when an external turn completes before steer acknowledges it", async t => {
  const f = await setup(t, undefined, {}, false, false, { finishBeforeSteerReply: true });
  const admission = await f.control.steer("regular-active", "follow-up", undefined, undefined, undefined, true);
  assert.ok(admission);
  assert.deepEqual(await admission.done, { outcome: "completed", finalText: "reply emitted before attachment" });
});

test("a late external Codex result preserves the replacement turn's identity and pending approval", async t => {
  const f = await setup(t), threadId = "regular-active";
  const first = await f.control.steer(threadId, "first", undefined, undefined, undefined, true);
  assert.ok(first);
  f.peer.send({ method: "turn/started", params: { threadId, turn: { id: "replacement", status: "inProgress" } } });
  f.peer.send({ id: "replacement-approval", method: "item/commandExecution/requestApproval", params: { threadId, turnId: "replacement", reason: "Review command" } });
  await waitFor(() => f.control.pendingApprovals(threadId).length);
  f.complete(threadId, first.turnId, "completed", null, [{ type: "agentMessage", text: "first reply" }]);
  assert.equal((await first.done).finalText, "first reply");
  assert.equal(f.control.pendingApprovals(threadId)[0]?.requestId, "replacement-approval");
  await f.control.respond(threadId, "replacement-approval", "decline");
  await f.control.steer(threadId, "next", undefined, "replacement");
  assert.equal(f.peer.received.filter(message => message.method === "turn/steer").at(-1)?.params?.expectedTurnId, "replacement");
});

test("Codex steer resolves observed App Server turns and rejects independent terminal holders", async t => {
  const f = await setup(t, undefined, { "regular-active": "held", "rollout-only": "held" });
  await f.control.steer("regular-active", "Check the active task", undefined, "external-turn");
  assert.deepEqual(f.peer.received.find(message => message.method === "turn/steer")?.params, {
    threadId: "regular-active", expectedTurnId: "external-turn", input: [{ type: "text", text: "Check the active task", text_elements: [] }],
  });
  assert.ok(f.peer.received.some(message => message.method === "thread/read" && message.params?.threadId === "regular-active"));
  await assert.rejects(f.control.steer("rollout-only", "Check the terminal task"), { code: "terminal_open" });
  assert.equal(f.peer.received.filter(message => message.method === "turn/steer").length, 1);
});

test("Codex steer reports a server turn-id mismatch without retrying or replacing the turn", async t => {
  const f = await setup(t, undefined, {}, false, false, { steerError: "expectedTurnId does not match the current turn" });
  const turn = await f.control.start({ cwd: f.root, prompt: "Inspect project" });
  await assert.rejects(f.control.steer(turn.nativeId, "Check"), { code: "busy" });
  assert.equal(f.peer.received.filter(message => message.method === "turn/steer").length, 1);
  assert.equal(f.peer.received.filter(message => message.method === "turn/start").length, 1);
  assert.equal(f.peer.received.some(message => message.method === "turn/interrupt"), false);
  f.complete(turn.nativeId, "turn-1");
  assert.equal((await turn.done).outcome, "completed");
});

test("an idle notification while resolving new Codex defaults keeps the fresh thread loaded for its first turn", async t => {
  const f = await setup(t, undefined, {}, false, false, { idleDuringDefaults: true });
  const turn = await f.control.start({ cwd: f.root, prompt: "First prompt", sandbox: null });
  assert.equal(f.peer.received.some(message => message.method === "thread/unsubscribe" && message.params?.threadId === turn.nativeId), false);
  assert.equal(f.peer.received.some(message => message.method === "thread/resume" && message.params?.threadId === turn.nativeId), false);
  assert.equal(f.peer.received.find(message => message.method === "turn/start")?.params?.threadId, turn.nativeId);
  f.complete(turn.nativeId, "turn-1");
  assert.equal((await turn.done).outcome, "completed");
  await waitFor(() => f.peer.received.some(message => message.method === "thread/unsubscribe" && message.params?.threadId === turn.nativeId));
});

test("a failed first Codex turn releases its idle control subscription", async t => {
  const f = await setup(t, undefined, {}, false, false, { rejectTurn: true });
  await assert.rejects(f.control.start({ cwd: f.root, prompt: "First prompt" }), /Unsupported model/);
  await waitFor(() => f.peer.received.some(message => message.method === "thread/unsubscribe" && message.params?.threadId === "dispatched"));
  assert.equal(f.control.loaded("dispatched"), false);
});

test("Codex close unsubscribes the control thread and next send or action resumes it", async t => {
  const f = await setup(t);
  await f.control.action("regular-idle", "rename", "held");
  await waitFor(() => f.upserts.some(meta => meta.nativeId === "regular-idle" && meta.loaded === true));
  assert.equal(f.control.loaded("regular-idle"), true);
  await f.control.close("regular-idle");
  assert.equal(f.control.loaded("regular-idle"), false);
  assert.ok(f.peer.received.some(message => message.method === "thread/unsubscribe" && message.params?.threadId === "regular-idle"));
  await waitFor(() => f.upserts.some(meta => meta.nativeId === "regular-idle" && meta.loaded === false));
  const detachedAt = f.peer.received.length;
  f.peer.send({ method: "thread/status/changed", params: { threadId: "regular-idle", status: { type: "active" } } });
  f.peer.send({ method: "thread/status/changed", params: { threadId: "regular-idle", status: { type: "idle" } } });
  await f.control.models();
  assert.equal(f.peer.received.slice(detachedAt).some(message => message.method === "thread/resume"), false);
  const before = f.peer.received.length;
  await f.control.close("regular-idle");
  assert.equal(f.peer.received.length, before);
  const next = await f.control.send("regular-idle", "resume after close");
  assert.ok(f.peer.received.slice(before).some(message => message.method === "thread/resume" && message.params?.threadId === "regular-idle"));
  await f.control.close("regular-idle");
  assert.equal((await next.done).outcome, "interrupted");
  assert.ok(f.peer.received.some(message => message.method === "turn/interrupt" && message.params?.threadId === "regular-idle"));
  const actionBefore = f.peer.received.length;
  await f.control.action("regular-idle", "rename", "resumed action");
  assert.ok(f.peer.received.slice(actionBefore).some(message => message.method === "thread/resume" && message.params?.threadId === "regular-idle"));
  assert.equal(f.control.controllable("regular-idle"), true);
});

test("hub-started Codex threads retain approval policies on resume and every turn without affecting regular threads", async t => {
  for (const approvalPolicy of ["on-request", { granular: { sandbox_approval: false, rules: true, mcp_elicitations: true, request_permissions: false, skill_approval: false } }] as const) {
    const f = await setup(t);
    const first = await f.control.start({ cwd: f.root, prompt: "Hub task", approvalPolicy, sandbox: "workspace-write" });
    assert.deepEqual(f.peer.received.find(message => message.method === "thread/start")?.params?.approvalPolicy, approvalPolicy);
    assert.deepEqual(f.peer.received.find(message => message.method === "turn/start")?.params?.approvalPolicy, approvalPolicy);
    f.complete(first.nativeId, "turn-1");
    await first.done;
    await waitFor(async () => !(await f.source.listSessions()).find(meta => meta.nativeId === first.nativeId)?.capabilities.liveDelta);
    const next = await f.control.send(first.nativeId, "Resume hub task");
    assert.deepEqual(f.peer.received.find(message => message.method === "thread/resume" && message.params?.threadId === first.nativeId)?.params?.approvalPolicy, approvalPolicy);
    assert.deepEqual(f.peer.received.filter(message => message.method === "turn/start").at(-1)?.params?.approvalPolicy, approvalPolicy);
    assert.equal(f.peer.received.find(message => message.method === "thread/start")?.params?.sandbox, "workspace-write");
    assert.equal(f.peer.received.find(message => message.method === "thread/resume" && message.params?.threadId === first.nativeId)?.params?.sandbox, "workspace-write");
    for (const message of f.peer.received.filter(message => message.method === "turn/start")) {
      assert.deepEqual(message.params?.sandboxPolicy, { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false });
      assert.equal(Object.hasOwn(message.params!, "sandbox"), false);
    }
    f.complete(first.nativeId, "turn-2");
    await next.done;
    const regular = await f.control.send("regular-idle", "Regular task");
    const messages = f.peer.received.filter(message => message.params?.threadId === "regular-idle" && ["thread/resume", "turn/start"].includes(message.method ?? ""));
    assert.ok(messages.some(message => message.method === "thread/resume"));
    assert.ok(messages.some(message => message.method === "turn/start"));
    for (const message of messages) {
      for (const field of ["approvalPolicy", "sandbox", "sandboxPolicy"]) assert.equal(Object.hasOwn(message.params!, field), false);
    }
    f.complete("regular-idle", "turn-3");
    await regular.done;
  }
});

test("Codex sandbox modes map to turn policies and survive resume independently of approvals", async t => {
  const cases = [
    ["read-only", { type: "readOnly", networkAccess: false }],
    ["workspace-write", { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }],
    ["danger-full-access", { type: "dangerFullAccess" }],
  ] as const;
  for (const [sandbox, expected] of cases) {
    const f = await setup(t);
    const first = await f.control.start({ cwd: f.root, prompt: "Sandbox task", sandbox });
    assert.equal(f.peer.received.find(message => message.method === "thread/start")?.params?.sandbox, sandbox);
    assert.deepEqual(f.peer.received.find(message => message.method === "turn/start")?.params?.sandboxPolicy, expected);
    f.complete(first.nativeId, "turn-1");
    await first.done;
    await waitFor(async () => !(await f.source.listSessions()).find(meta => meta.nativeId === first.nativeId)?.capabilities.liveDelta);
    const next = await f.control.send(first.nativeId, "Resume sandbox task");
    assert.equal(f.peer.received.find(message => message.method === "thread/resume" && message.params?.threadId === first.nativeId)?.params?.sandbox, sandbox);
    assert.deepEqual(f.peer.received.filter(message => message.method === "turn/start").at(-1)?.params?.sandboxPolicy, expected);
    for (const message of f.peer.received.filter(message => ["thread/start", "thread/resume", "turn/start"].includes(message.method ?? ""))) assert.equal(Object.hasOwn(message.params!, "approvalPolicy"), false);
    f.complete(first.nativeId, "turn-2");
    await next.done;
  }
});

test("Codex regular app-server and rollout-only sessions are controllable", async t => {
  const f = await setup(t);
  const sessions = await f.source.listSessions();
  for (const id of ["regular-idle", "regular-active"]) assert.equal(sessions.find(meta => meta.nativeId === id)?.capabilities.control, true);
  assert.equal(f.control.controllable("rollout-only"), true);
  const resumed = await f.control.send("rollout-only", "prompt");
  assert.ok(f.peer.received.some(message => message.method === "thread/resume" && message.params?.threadId === "rollout-only"));
  f.complete("rollout-only", "turn-1");
  await resumed.done;
  await assert.rejects(f.control.send("regular-active", "prompt"), { code: "busy" });
  await f.control.interrupt("regular-active");
  assert.deepEqual(f.peer.received.find(message => message.method === "turn/interrupt")?.params, { threadId: "regular-active", turnId: "external-turn" });
  const handle = await f.control.send("regular-idle", "Follow regular thread");
  f.complete("regular-idle", "turn-2", "completed", null, [{ type: "agentMessage", id: "final", text: "Regular answer" }]);
  assert.equal((await handle.done).finalText, "Regular answer");
});

test("Codex approvals map each method and decision on the observer connection", async t => {
  const f = await setup(t);
  const decisions: ApprovalDecision[] = ["accept", "accept_session", "decline", "cancel"];
  let id = 900;
  for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval", "item/tool/requestUserInput", "mcpServer/elicitation/request"]) {
    for (const decision of /UserInput|elicitation/.test(method) ? ["decline", "cancel"] as ApprovalDecision[] : decisions) {
      const requestId = id++;
      const params = { threadId: "regular-active", itemId: "call", reason: "Review request", cwd: f.root,
        ...(method.includes("commandExecution") ? { command: `echo ${"approval detail ".repeat(1500)}` } : {}),
        permissions: { network: { enabled: true }, fileSystem: null }, questions: [{ id: "question" }] };
      f.peer.send({ id: requestId, method, params });
      await waitFor(async () => (await f.source.listSessions()).find(meta => meta.nativeId === "regular-active")?.pendingApprovals?.some(approval => approval.requestId === String(requestId)));
      const event = f.events.find(event => event.type === "approval_request" && event.requestId === String(requestId));
      assert.ok(event?.type === "approval_request" && event.options?.includes(decision));
      assert.equal(event.text, "Review request");
      assert.equal(event.details, JSON.stringify(params, null, 2));
      assert.equal(f.control.pendingApprovals("regular-active").find(approval => approval.requestId === String(requestId))?.details, event.details);
      if (/UserInput|elicitation/.test(method)) await assert.rejects(f.control.respond("regular-active", String(requestId), "accept"), { code: "invalid" });
      await f.control.respond("regular-active", String(requestId), decision);
      const response = await waitFor(() => f.peer.received.find(message => !message.method && message.id === requestId));
      let expected: unknown;
      if (method.includes("permissions")) expected = { permissions: decision.startsWith("accept") ? { network: { enabled: true } } : {}, scope: decision === "accept_session" ? "session" : "turn" };
      else if (method.includes("UserInput")) expected = { answers: {} };
      else if (method.includes("elicitation")) expected = { action: decision, content: null, _meta: null };
      else expected = { decision: decision === "accept_session" ? "acceptForSession" : decision };
      assert.deepEqual(response.result, expected);
      await waitFor(async () => !(await f.source.listSessions()).find(meta => meta.nativeId === "regular-active")?.pendingApprovals?.length);
      await assert.rejects(f.control.respond("regular-active", String(requestId), decision), { code: "not_found" });
    }
  }
  f.peer.send({ id: "winner", method: "item/fileChange/requestApproval", params: { threadId: "regular-active" } });
  await waitFor(() => f.control.pendingApprovals("regular-active").length);
  f.peer.send({ method: "serverRequest/resolved", params: { threadId: "regular-active", requestId: "winner" } });
  await waitFor(() => f.control.pendingApprovals("regular-active").length === 0);
  await assert.rejects(f.control.respond("regular-active", "winner", "accept"), { code: "not_found" });
  f.peer.send({ id: "future", method: "future/request", params: { threadId: "regular-active" } });
  assert.equal(f.peer.received.some(message => !message.method && message.id === "future"), false);
  assert.ok(f.upserts.some(meta => meta.pendingApprovals?.length));
});

test("Codex turn failures classify typed transient errors and quota, and disconnect settles running work", async t => {
  // A short recovery window: the fake server does not come back within it.
  const f = await setup(t, 200);
  const cases = [
    ["internalServerError", true, false], ["rateLimitExceeded", true, false], ["serverOverloaded", true, false],
    [{ httpConnectionFailed: { httpStatusCode: 503 } }, true, false], [{ responseStreamDisconnected: { httpStatusCode: null } }, true, false],
    [{ responseTooManyFailedAttempts: { httpStatusCode: 429 } }, true, false], [{ httpConnectionFailed: { httpStatusCode: 403 } }, false, false],
    ["usageLimitExceeded", false, true], ["apiKeySpendLimitExceeded", false, true], ["badRequest", false, false],
  ] as const;
  let n = 0;
  for (const [info, transient, quota] of cases) {
    const handle = await f.control.send("regular-idle", "Classify error");
    f.complete("regular-idle", `turn-${++n}`, "failed", { message: "Failure details", codexErrorInfo: info, additionalDetails: null, misalignment: null });
    assert.deepEqual(await handle.done, { outcome: "failed", finalText: undefined, error: "Failure details", transient, quota });
  }
  const handle = await f.control.send("regular-idle", "Disconnect"); f.peer.close();
  assert.equal((await handle.done).transient, true);
  await waitFor(() => !f.control.controllable("regular-idle"));
  await assert.rejects(f.control.start({ cwd: f.root, prompt: "Unavailable" }), { code: "unavailable" });
  await waitFor(async () => !(await f.source.listSessions()).find(meta => meta.nativeId === "regular-idle")?.capabilities.control);
});

test("Codex without a configured app-server reports unavailable", async () => {
  const source = new CodexSource("test", { appServerUrls: [], statePath: ":memory:" });
  assert.equal(source.control!.controllable("missing"), false);
  await assert.rejects(source.control!.start({ cwd: process.cwd(), prompt: "prompt" }), error => error instanceof ControlError && error.code === "unavailable");
});

test("a restarted hub reapplies persisted policies to a Codex follow-up it did not start", async t => {
  const f = await setup(t);
  // A fresh source has no in-memory thread policies, as after a hub restart.
  const next = await f.control.send("regular-idle", "Continue after restart", { approvalPolicy: "on-request", sandbox: "workspace-write" });
  const resume = f.peer.received.find(message => message.method === "thread/resume" && message.params?.threadId === "regular-idle");
  assert.equal(resume?.params?.approvalPolicy, "on-request");
  assert.equal(resume?.params?.sandbox, "workspace-write");
  const turn = f.peer.received.filter(message => message.method === "turn/start").at(-1);
  assert.equal(turn?.params?.approvalPolicy, "on-request");
  assert.deepEqual(turn?.params?.sandboxPolicy, { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false });
  f.complete("regular-idle", "turn-1");
  await next.done;
});

test("a failed thread listing keeps the app-server connection and running turns, and is retried", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-list-"));
  const sessionsDir = join(root, "sessions"); await mkdir(sessionsDir);
  let lists = 0;
  const server = new FakeAppServer((message, peer) => {
    const threadId = String(message.params?.threadId ?? "dispatched");
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") {
      // The first listing fails, as a slow app-server's listing times out.
      if (++lists === 1) peer.send({ id: message.id, error: { code: -32000, message: "thread/list timed out" } });
      else peer.send({ id: message.id, result: { data: [{ id: "regular-idle", cwd: root, status: { type: "idle" } }], nextCursor: null } });
    }
    if (message.method === "thread/start") {
      const thread = { id: "dispatched", cwd: root, status: { type: "idle" } };
      peer.send({ method: "thread/started", params: { thread } }); peer.send({ id: message.id, result: { thread } });
    }
    if (message.method === "turn/start") {
      const turn = { id: "turn-1", status: "inProgress", items: [], error: null };
      peer.send({ method: "turn/started", params: { threadId, turn } }); peer.send({ id: message.id, result: { turn } });
    }
  });
  await server.start();
  const source = new CodexSource("test", { sessionsDir, statePath: ":memory:", appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 60_000, reconnectMs: 100, controlConnectGraceMs: 2_000, debug: () => {} });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {}, () => {});
  await waitFor(() => lists >= 1 && server.peers.length === 1);
  const turn = await source.control!.start({ cwd: root, prompt: "Keep running" });
  let settled = false;
  void turn.done.then(() => { settled = true; });
  await waitFor(() => source.control!.controllable("regular-idle"));
  assert.equal(lists, 2);
  assert.equal(server.peers.length, 1, "the listing retry reuses the connection");
  assert.equal(settled, false, "the dispatched turn is still running");
});

async function reconnecting(t: TestContext, resume: (started: boolean) => unknown, read: (threadId: string) => unknown, external = false) {
  let started = false;
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-recover-"));
  const sessionsDir = join(root, "sessions"); await mkdir(sessionsDir);
  const server = new FakeAppServer((message, peer) => {
    const threadId = String(message.params?.threadId ?? "dispatched");
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "regular-idle", cwd: root, status: { type: external ? "active" : "idle" } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: threadId, status: resume(started) } } });
    if (message.method === "thread/read") peer.send({ id: message.id, result: { thread: { id: threadId, turns: read(threadId) } } });
    if (message.method === "turn/steer") peer.send({ id: message.id, result: { turnId: message.params?.expectedTurnId } });
    if (message.method === "turn/start") {
      started = true;
      const turn = { id: "turn-1", status: "inProgress", items: [], error: null };
      peer.send({ method: "turn/started", params: { threadId, turn } }); peer.send({ id: message.id, result: { turn } });
    }
  });
  await server.start();
  const source = new CodexSource("test", { sessionsDir, statePath: ":memory:", appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 60_000, reconnectMs: 50, controlConnectGraceMs: 2_000, controlRecoverMs: 5_000, debug: () => {} });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {}, () => {});
  await waitFor(() => source.control!.controllable("regular-idle"));
  return { server, control: source.control! };
}

test("a turn that is still active after an app-server reconnect keeps running and completes", async t => {
  const f = await reconnecting(t, started => ({ type: started ? "active" : "idle" }), () => []);
  const handle = await f.control.send("regular-idle", "Long task");
  let settled = false;
  void handle.done.then(() => { settled = true; });
  f.server.peers[0]!.close();
  await waitFor(() => f.server.peers.length === 2 && f.server.peers[1]!.received.some(message => message.method === "thread/resume" && message.params?.threadId === "regular-idle"));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(settled, false);
  f.server.peers[1]!.send({ method: "turn/completed", params: { threadId: "regular-idle", turn: { id: "turn-1", status: "completed", error: null, items: [{ type: "agentMessage", text: "Finished after reconnect" }] } } });
  assert.deepEqual(await handle.done, { outcome: "completed", finalText: "Finished after reconnect" });
});

test("a turn that ended while the app-server was disconnected settles with its recorded result", async t => {
  const f = await reconnecting(t, () => ({ type: "idle" }), () => [{ id: "turn-1", status: "completed", error: null, items: [{ type: "agentMessage", text: "Done while away" }] }]);
  const handle = await f.control.send("regular-idle", "Short task");
  f.server.peers[0]!.close();
  assert.deepEqual(await handle.done, { outcome: "completed", finalText: "Done while away" });
});

test("a tracked external Codex turn recovers its reply after another turn starts during a disconnect", async t => {
  let finished = false;
  const f = await reconnecting(t, () => ({ type: "active" }), () => finished
    ? [{ id: "external", status: "completed", items: [{ type: "agentMessage", text: "external reply" }] }, { id: "replacement", status: "inProgress" }]
    : [{ id: "external", status: "inProgress" }], true);
  const admission = await f.control.steer("regular-idle", "follow-up", undefined, undefined, undefined, true);
  assert.ok(admission);
  finished = true;
  f.server.peers[0]!.close();
  assert.deepEqual(await admission.done, { outcome: "completed", finalText: "external reply" });
});

test("external Codex jobs use terminal thread status only after the accepted turn has a recorded result", async t => {
  let reads = 0, finished = false;
  const f = await reconnecting(t, () => ({ type: "active" }), () => {
    reads++;
    return [{ id: "external", status: finished ? "completed" : "inProgress", items: [{ type: "agentMessage", text: finished ? "final reply" : "working" }] }];
  }, true);
  const admission = await f.control.steer("regular-idle", "follow-up", undefined, undefined, undefined, true);
  assert.ok(admission);
  const idle = { method: "thread/status/changed", params: { threadId: "regular-idle", status: { type: "idle" } } };
  const initialReads = reads;
  f.server.peers[0]!.send(idle);
  await waitFor(() => reads > initialReads);
  finished = true;
  f.server.peers[0]!.send(idle);
  assert.deepEqual(await admission.done, { outcome: "completed", finalText: "final reply" });
});

test("Codex follow-ups override settings, retain omitted values and map all composer items", async t => {
  const f = await setup(t);
  const first = await f.control.send("rollout-only", "", { model: "one", effort: "low", approvalPolicy: "on-request", sandbox: "workspace-write", items: [
    { type: "image", path: join(f.root, "photo.png") }, { type: "file", path: join(f.root, "file.ts"), name: "file.ts" },
    { type: "skill", name: "inspect", path: join(f.root, "SKILL.md") }, { type: "command", name: "check" },
  ] });
  const params = f.peer.received.filter(message => message.method === "turn/start").at(-1)!.params!;
  assert.deepEqual(params.input, [
    { type: "text", text: "/check", text_elements: [] },
    { type: "text", text: `<agenthub_attached_files>\n${join(f.root, "file.ts")}\n</agenthub_attached_files>`, text_elements: [] },
    { type: "localImage", path: join(f.root, "photo.png") },
    { type: "mention", name: "file.ts", path: join(f.root, "file.ts") }, { type: "skill", name: "inspect", path: join(f.root, "SKILL.md") },
  ]);
  assert.equal(params.model, "one");
  f.complete(first.nativeId, "turn-1");
  await first.done;
  const next = await f.control.send(first.nativeId, "second", { model: "two", sandbox: "read-only" });
  const second = f.peer.received.filter(message => message.method === "turn/start").at(-1)!.params!;
  assert.equal(second.model, "two");
  assert.equal(second.effort, "low");
  assert.equal(second.approvalPolicy, "on-request");
  assert.deepEqual(second.sandboxPolicy, { type: "readOnly", networkAccess: false });
  f.complete(first.nativeId, "turn-2");
  await next.done;
});

test("Codex recovery resumes with the running turn's model, effort, approval and sandbox settings", async t => {
  const f = await reconnecting(t, started => ({ type: started ? "active" : "idle" }), () => []);
  const turn = await f.control.send("regular-idle", "work", { model: "test-model", effort: "high", approvalPolicy: "on-request", sandbox: "workspace-write" });
  await assert.rejects(f.control.send("regular-idle", "busy", { model: "later", effort: "low", approvalPolicy: "never", sandbox: "read-only" }), { code: "busy" });
  f.server.peers[0]!.close();
  const recovery = await waitFor(() => f.server.peers[1]?.received.find(message => message.method === "thread/resume"));
  assert.deepEqual(recovery.params, { threadId: "regular-idle", excludeTurns: true, model: "test-model", config: { model_reasoning_effort: "high" }, approvalPolicy: "on-request", sandbox: "workspace-write" });
  f.server.peers[1]!.send({ method: "turn/completed", params: { threadId: "regular-idle", turn: { id: "turn-1", status: "completed", items: [], error: null } } });
  assert.equal((await turn.done).outcome, "completed");
});

test("Codex catalogs and session actions map to app-server RPC methods", async t => {
  const f = await setup(t);
  assert.deepEqual(await f.control.models(), [{ id: "model-name", label: "Test model", efforts: ["high"], defaultEffort: "high" }]);
  assert.equal((await f.control.commands(f.root))[0]?.name, "inspect");
  assert.deepEqual(await f.control.defaults(f.root), { model: "model-name", effort: "high", approvalPolicy: "never", sandbox: "read-only" });
  for (const action of ["compact", "review", "fork", "rename", "undo"] as const) {
    const result = await f.control.action("regular-idle", action, action === "rename" ? { name: "New title" } : undefined);
    if (action === "fork") assert.equal(result.nativeId, "forked");
    if (result.done) { f.complete("regular-idle", `action-${action}`); assert.equal((await result.done).outcome, "completed"); }
  }
  for (const method of ["thread/compact/start", "review/start", "thread/fork", "thread/name/set", "thread/revert"]) assert.ok(f.peer.received.some(message => message.method === method));
  assert.deepEqual(f.peer.received.find(message => message.method === "thread/revert")?.params, { threadId: "regular-idle", beforeTurnId: "external-turn" });
});

test("Codex resumes idle threads before compacting and reports native turn progress and errors", async t => {
  const f = await setup(t);
  const threadId = "rollout-only";
  const compact = await f.control.action(threadId, "compact");
  assert.ok(compact.done);
  const methods = f.peer.received.filter(message => message.params?.threadId === threadId).map(message => message.method);
  assert.deepEqual(methods, ["thread/resume", "thread/compact/start"]);
  await assert.rejects(f.control.action(threadId, "compact"), { code: "busy" });
  f.peer.send({ method: "turn/started", params: { threadId, turn: { id: "compact-1", status: "inProgress" } } });
  f.peer.send({ method: "item/started", params: { threadId, turnId: "compact-1", item: { id: "item-1", type: "contextCompaction" } } });
  await waitFor(() => f.upserts.find(meta => meta.nativeId === threadId && meta.status === "compacting"));
  f.peer.send({ method: "error", params: { threadId, turnId: "compact-1", willRetry: false, error: { message: "Compaction failed upstream" } } });
  f.complete(threadId, "compact-1", "failed");
  assert.equal((await compact.done).error, "Compaction failed upstream");
  await waitFor(() => f.upserts.find(meta => meta.nativeId === threadId && meta.status === "error" && meta.lastError?.message === "Compaction failed upstream"));
  assert.equal(f.control.loaded(threadId), false);

  const review = await f.control.action(threadId, "review", "Check the error handling");
  assert.deepEqual(f.peer.received.find(message => message.method === "review/start")?.params, { threadId, target: { type: "custom", instructions: "Check the error handling" } });
  f.complete(threadId, "review-1", "completed", null, [{ id: "review-item", type: "exitedReviewMode", review: "Review result" }]);
  assert.deepEqual(await review.done, { outcome: "completed", finalText: "Review result" });
  await waitFor(() => f.events.find(event => event.type === "message" && event.text === "Review result"));
});

test("Codex goal commands apply during a turn and resume the thread only to activate a goal", async t => {
  const f = await setup(t);
  const threadId = "rollout-only";
  const sent = () => f.peer.received.filter(message => message.params?.threadId === threadId);
  await f.control.action(threadId, "goal", "pause");
  await f.control.action(threadId, "goal", "clear");
  assert.deepEqual(sent().map(message => [message.method, message.params?.status]), [["thread/goal/set", "paused"], ["thread/goal/clear", undefined]]);
  await f.control.action(threadId, "goal", "Ship the release");
  assert.deepEqual(sent().slice(2).map(message => message.method), ["thread/resume", "thread/goal/set"]);
  assert.deepEqual(sent().at(-1)?.params, { threadId, status: "active", objective: "Ship the release" });
  f.peer.send({ method: "turn/started", params: { threadId, turn: { id: "goal-1", status: "inProgress" } } });
  await f.control.action(threadId, "goal", "resume");
  assert.deepEqual(sent().at(-1)?.params, { threadId, status: "active" });
});

test("a rejected compaction RPC releases the idle subscription and reports its error", async t => {
  const f = await setup(t, undefined, {}, false, false, { rejectCompact: true });
  await assert.rejects(f.control.action("regular-idle", "compact"), /Compaction unavailable/);
  await waitFor(() => f.peer.received.find(message => message.method === "thread/unsubscribe" && message.params?.threadId === "regular-idle"));
  assert.equal(f.control.loaded("regular-idle"), false);
});

test("Codex defaults probe effective ephemeral thread settings, cache the probe, and hide its thread", async t => {
  const f = await setup(t, undefined, {}, true);
  assert.deepEqual(await f.control.defaults(f.root), { model: "probed-model", effort: "xhigh", approvalPolicy: "never", sandbox: "danger-full-access" });
  assert.deepEqual(await f.control.defaults(f.root), { model: "probed-model", effort: "xhigh", approvalPolicy: "never", sandbox: "danger-full-access" });
  assert.equal(f.peer.received.filter(message => message.method === "thread/start" && message.params?.ephemeral === true).length, 1);
  assert.equal(f.peer.received.filter(message => message.method === "thread/unsubscribe" && message.params?.threadId === "ephemeral-probe").length, 1);
  assert.equal((await f.source.listSessions()).some(meta => meta.nativeId === "ephemeral-probe"), false);
});

test("Codex defaults preserve known fields when probing effective settings fails", async t => {
  const f = await setup(t, undefined, {}, true, true);
  assert.deepEqual(await f.control.defaults(f.root), { model: "model-name", effort: "high", approvalPolicy: "never" });
});


test("confirmed jobs fork externally locked Codex threads and keep the original as parent", async t => {
  const f = await setup(t, undefined, { "rollout-only": "held" });
  const store = new HubStore(":memory:", [f.source]);
  const runner = new JobRunner(store, { machine: "test" });
  t.after(async () => { await runner.stop(); store.close(); });
  for (const meta of await f.source.listSessions()) store.upsertSession(meta);
  const sessionId = "test:codex:rollout-only";
  await assert.rejects(runner.dispatchChecked({ sessionId, prompt: "blocked" }), { code: "terminal_open" });
  await assert.rejects(f.control.send("rollout-only", "blocked"), { code: "terminal_open" });
  runner.start();
  const job = await runner.dispatchChecked({ sessionId, prompt: "continue", confirmTerminal: true, model: "new-model", effort: "high", sandbox: "workspace-write", approvalPolicy: "on-request" });
  await waitFor(() => runner.get(job.id).sessionId === "test:codex:forked");
  const running = runner.get(job.id);
  assert.equal(running.parentSessionId, sessionId);
  const fork = f.peer.received.find(message => message.method === "thread/fork")!;
  assert.equal(fork.params?.threadId, "rollout-only");
  assert.equal(fork.params?.model, "new-model");
  assert.equal(fork.params?.sandbox, "workspace-write");
  assert.equal(f.peer.received.some(message => message.method === "thread/resume" && message.params?.threadId === "rollout-only"), false);
  const turn = f.peer.received.find(message => message.method === "turn/start")!;
  assert.equal(turn.params?.threadId, "forked");
  assert.equal(turn.params?.effort, "high");
  for (const meta of await f.source.listSessions()) store.upsertSession(meta);
  assert.equal(store.sessions.get("test:codex:forked")?.parentSessionId, sessionId);
  f.complete("forked", "turn-1");
  await waitFor(() => runner.get(job.id).state === "completed");
  const next = await f.control.send("forked", "next");
  f.complete("forked", "turn-2");
  await next.done;
  assert.equal(f.peer.received.filter(message => message.method === "thread/fork").length, 1);
});

test("Codex explicit null settings use agent defaults on turn start and later resume", async t => {
  const f = await setup(t);
  const first = await f.control.start({ cwd: f.root, prompt: "first", model: "override", effort: "low", approvalPolicy: "on-request", sandbox: "workspace-write" });
  f.complete(first.nativeId, "turn-1");
  await first.done;
  const cleared = await f.control.send(first.nativeId, "defaults", { model: null, effort: null, approvalPolicy: null, sandbox: null });
  const params = f.peer.received.filter(message => message.method === "turn/start").at(-1)!.params!;
  assert.equal(params.model, "model-name");
  assert.equal(params.effort, "high");
  assert.equal(params.approvalPolicy, "never");
  assert.deepEqual(params.sandboxPolicy, { type: "readOnly", networkAccess: false });
  assert.equal(f.peer.received.find(message => message.method === "config/read")?.params?.cwd, f.root);
  f.complete(first.nativeId, "turn-2");
  await cleared.done;
  await waitFor(async () => !(await f.source.listSessions()).find(meta => meta.nativeId === first.nativeId)?.capabilities.liveDelta);
  const next = await f.control.send(first.nativeId, "keep defaults");
  const resume = f.peer.received.filter(message => message.method === "thread/resume").at(-1)!.params!;
  assert.equal(resume.model, "model-name");
  assert.deepEqual(resume.config, { model_reasoning_effort: "high" });
  assert.equal(resume.approvalPolicy, "never");
  assert.equal(resume.sandbox, "read-only");
  f.complete(first.nativeId, "turn-3");
  await next.done;
});

test("Codex explicit null settings omit new-thread overrides and use agent defaults", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "use Codex config", approvalPolicy: null, sandbox: null });
  const thread = f.peer.received.find(message => message.method === "thread/start")!;
  assert.equal(Object.hasOwn(thread.params!, "approvalPolicy"), false);
  assert.equal(Object.hasOwn(thread.params!, "sandbox"), false);
  const params = f.peer.received.filter(message => message.method === "turn/start").at(-1)!.params!;
  assert.equal(params.approvalPolicy, "never");
  assert.deepEqual(params.sandboxPolicy, { type: "readOnly", networkAccess: false });
  f.complete(turn.nativeId, "turn-1");
  await turn.done;
});

test("Codex source polls lock ownership once in five seconds and checks app-server holders on demand", async t => {
  const f = await setup(t, undefined, { "rollout-only": "held", "regular-active": "held" });
  const sessions = await f.source.listSessions();
  assert.deepEqual(sessions.find(meta => meta.nativeId === "rollout-only")?.terminal, { state: "open", holder: "other" });
  assert.equal(f.lockBatches.length, 1);
  await f.source.listSessions();
  assert.equal(f.lockBatches.length, 1);
  const active = await f.source.refreshTerminal("regular-active");
  assert.deepEqual(active, { state: "closed", holder: "app-server" });
  assert.equal(f.lockBatches.length, 2);
  assert.equal(f.peer.received.filter(message => message.method === "thread/loaded/list").length, 2);
});

test("Codex user-input questions accept every answer and persist the resolution", async t => {
  const f = await setup(t);
  const questions = [
    { id: "formats", header: "Formats", question: "Which formats?", options: [{ label: "JSON" }, { label: "CSV" }] },
    { id: "destination", question: "Where?", options: null },
  ];
  const answers = { "Which formats?": "JSON, CSV", "Where?": "Other: synthetic destination\nwith notes" };
  f.peer.send({ id: "ask-input", method: "item/tool/requestUserInput", params: { threadId: "regular-idle", itemId: "input-tool", questions } });
  await waitFor(() => f.control.pendingApprovals("regular-idle").length);
  const pending = f.control.pendingApprovals("regular-idle")[0]!;
  assert.ok(pending.options.includes("accept"));
  assert.equal(pending.questions?.[0]?.id, "formats");
  await assert.rejects(f.control.respond("regular-idle", "ask-input", "accept"), { code: "invalid" });
  await f.control.respond("regular-idle", "ask-input", "accept", answers, { "Where?": "Keep the directory" });
  await waitFor(() => f.peer.received.some(message => message.id === "ask-input"));
  assert.deepEqual(f.peer.received.find(message => message.id === "ask-input")?.result, {
    answers: { formats: { answers: ["JSON, CSV"] }, destination: { answers: ["Other: synthetic destination\nwith notes", "user_note: Keep the directory"] } },
  });
  const events = (await f.source.readEvents("regular-idle", 0, 500)).items;
  const resolved = events.find(event => event.type === "approval_resolved");
  assert.ok(resolved?.type === "approval_resolved");
  assert.deepEqual(resolved.answers, answers);
  assert.deepEqual(resolved.notes, { "Where?": "Keep the directory" });
  assert.equal(resolved.decision, "accept");
  assert.deepEqual((await f.source.readBefore("regular-idle", resolved.seq + 1, 500)).items, events);
  f.peer.send({ id: "cancel-input", method: "item/tool/requestUserInput", params: { threadId: "regular-idle", itemId: "cancel-tool", questions } });
  await waitFor(() => f.control.pendingApprovals("regular-idle").length);
  f.complete("regular-idle", "external-turn", "interrupted");
  await waitFor(async () => (await f.source.readEvents("regular-idle", 0, 500)).items.some(event => event.type === "approval_resolved" && event.requestId === "cancel-input" && event.decision === "cancel"));
});
