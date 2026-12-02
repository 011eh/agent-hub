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

async function setup(t: TestContext, controlRecoverMs?: number, locks: Record<string, "held" | "free" | "unknown"> = {}, probe = false, probeFailure = false) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-control-"));
  const sessionsDir = join(root, "sessions"); await mkdir(sessionsDir);
  await writeFile(join(sessionsDir, "rollout-only.jsonl"), JSON.stringify({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: "rollout-only", cwd: root } }) + "\n");
  let turns = 0;
  const server = new FakeAppServer((message, peer) => {
    const threadId = String(message.params?.threadId ?? "dispatched");
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "regular-idle", cwd: root, status: { type: "idle" } }, { id: "regular-active", status: { type: "active" } }], nextCursor: null } });
    if (message.method === "thread/loaded/list") peer.send({ id: message.id, result: { data: ["regular-active"], nextCursor: null } });
    if (message.method === "model/list") peer.send({ id: message.id, result: { data: probe && !probeFailure ? [] : [{ id: "model-id", model: "model-name", displayName: "Test model", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }], nextCursor: null } });
    if (message.method === "config/read") peer.send({ id: message.id, result: { config: probe && !probeFailure ? { approval_policy: "never" } : { model: "model-name", model_reasoning_effort: null, approval_policy: "never", ...(probeFailure ? {} : { sandbox_mode: "read-only" }) } } });
    if (message.method === "skills/list") peer.send({ id: message.id, result: { data: [{ cwd: root, skills: [{ name: "inspect", path: join(root, "SKILL.md"), description: "Inspect files", enabled: true }] }] } });
    if (message.method === "thread/fork") peer.send({ id: message.id, result: { thread: { id: "forked" } } });
    if (["thread/compact/start", "review/start", "thread/name/set", "thread/revert"].includes(message.method ?? "")) peer.send({ id: message.id, result: {} });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: threadId, status: { type: threadId === "regular-active" ? "active" : "idle" } } } });
    if (message.method === "thread/read") peer.send({ id: message.id, result: { thread: { id: threadId, turns: [{ id: "external-turn", status: "inProgress" }] } } });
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
      const turn = { id: `turn-${++turns}`, status: "inProgress", items: [], error: null };
      peer.send({ method: "turn/started", params: { threadId, turn } }); peer.send({ id: message.id, result: { turn } });
    }
    if (message.method === "turn/interrupt") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/unsubscribe") peer.send({ id: message.id, result: {} });
  });
  await server.start();
  const events: HubEvent[] = [], upserts: SessionMeta[] = [];
  const lockBatches: string[][] = [];
  const source = new CodexSource("test", { homeDir: root, sessionsDir, terminalPlatform: "win32", lockStates: async paths => { lockBatches.push(paths); return Object.fromEntries(paths.map(path => [path, locks[basename(path, ".lock")] ?? "free"])); }, statePath: ":memory:", appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 60_000, reconnectMs: 60_000, controlConnectGraceMs: 300, ...(controlRecoverMs !== undefined ? { controlRecoverMs } : {}), debug: () => {} });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event), meta => upserts.push(structuredClone(meta)));
  await waitFor(() => source.control!.controllable("regular-idle"));
  const peer = server.peers[0]!;
  const complete = (threadId: string, turnId: string, status = "completed", error: unknown = null, items: unknown[] = []) => peer.send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status, error, items } } });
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
      f.peer.send({ id: requestId, method, params: { threadId: "regular-active", itemId: "call", reason: "Review request", permissions: { network: { enabled: true }, fileSystem: null }, questions: [{ id: "question" }] } });
      await waitFor(async () => (await f.source.listSessions()).find(meta => meta.nativeId === "regular-active")?.pendingApprovals?.some(approval => approval.requestId === String(requestId)));
      const event = f.events.find(event => event.type === "approval_request" && event.requestId === String(requestId));
      assert.ok(event?.type === "approval_request" && event.options?.includes(decision));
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

async function reconnecting(t: TestContext, resume: (started: boolean) => unknown, read: (threadId: string) => unknown) {
  let started = false;
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-recover-"));
  const sessionsDir = join(root, "sessions"); await mkdir(sessionsDir);
  const server = new FakeAppServer((message, peer) => {
    const threadId = String(message.params?.threadId ?? "dispatched");
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "regular-idle", cwd: root, status: { type: "idle" } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: threadId, status: resume(started) } } });
    if (message.method === "thread/read") peer.send({ id: message.id, result: { thread: { id: threadId, turns: read(threadId) } } });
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

test("Codex follow-ups override settings, retain omitted values and map all composer items", async t => {
  const f = await setup(t);
  const first = await f.control.send("rollout-only", "", { model: "one", effort: "low", approvalPolicy: "on-request", sandbox: "workspace-write", items: [
    { type: "image", path: join(f.root, "photo.png") }, { type: "file", path: join(f.root, "file.ts"), name: "file.ts" },
    { type: "skill", name: "inspect", path: join(f.root, "SKILL.md") }, { type: "command", name: "check" },
  ] });
  const params = f.peer.received.filter(message => message.method === "turn/start").at(-1)!.params!;
  assert.deepEqual(params.input, [
    { type: "text", text: "/check", text_elements: [] }, { type: "localImage", path: join(f.root, "photo.png") },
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
  }
  for (const method of ["thread/compact/start", "review/start", "thread/fork", "thread/name/set", "thread/revert"]) assert.ok(f.peer.received.some(message => message.method === method));
  assert.deepEqual(f.peer.received.find(message => message.method === "thread/revert")?.params, { threadId: "regular-idle", beforeTurnId: "external-turn" });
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
