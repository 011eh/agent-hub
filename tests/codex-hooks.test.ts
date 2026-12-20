import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { HubEvent } from "../src/model/index.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { codexHookHealth } from "../src/sources/codex/hooks.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";

async function workspace(): Promise<{ root: string; sessions: string; statePath: string; spoolPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-hooks-test-"));
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  return { root, sessions, statePath: join(root, "cursors.sqlite"), spoolPath: join(root, "codex-hooks.jsonl") };
}

function hook(sessionId: string, hookEventName: string, eventId: string, receivedAt = new Date().toISOString(), extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ session_id: sessionId, cwd: "C:/synthetic/hook-project", hook_event_name: hookEventName,
    agenthub_event_id: eventId, agenthub_received_at: receivedAt, ...extra }) + "\n";
}

function rollout(at: string, type: string, payload: unknown): string {
  return JSON.stringify({ timestamp: at, type, payload }) + "\n";
}

test("Codex hooks discover terminal sessions and restore their deduplicated state after restart", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const at = new Date().toISOString();
  await writeFile(spoolPath, hook("terminal-session", "UserPromptSubmit", "stable-event", at, { prompt: "Inspect hook discovery", turn_id: "turn-1" }));
  let source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [], pollMs: 10 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const first = (await source.listSessions()).find(meta => meta.nativeId === "terminal-session");
  assert.equal(first?.cwd, "C:/synthetic/hook-project");
  assert.equal(first?.title, "Inspect hook discovery");
  assert.equal(first?.lastPromptAt, at);
  assert.equal(first?.status, "running");
  assert.deepEqual(source.codexHealth().hooks, { state: "unknown", lastReceivedAt: at });

  await source.stop();
  await appendFile(spoolPath, hook("terminal-session", "SessionEnd", "stable-event", new Date(Date.now() + 1000).toISOString()));
  source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [], pollMs: 10 });
  await source.start(() => {});
  const restored = (await source.listSessions()).find(meta => meta.nativeId === "terminal-session");
  assert.equal(restored?.status, "running", "a repeated event id must not overwrite persisted hook state");
  assert.equal(restored?.lastPromptAt, at);
  assert.equal(restored?.title, "Inspect hook discovery");
  assert.equal(source.codexHealth().hooks.lastReceivedAt, at);
});

test("Codex unchanged hook polls skip metadata upserts while new hook states publish promptly", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const at = new Date().toISOString();
  await writeFile(spoolPath, hook("stable-session", "UserPromptSubmit", "stable-event", at, { prompt: "Stable prompt" }));
  const source = new CodexSource("test", { homeDir: root, sessionsDir: sessions, statePath, spoolPath, appServerUrls: [], pollMs: 60_000, terminalPlatform: "darwin" });
  const upserts: string[] = [];
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {}, meta => upserts.push(meta.nativeId));
  upserts.length = 0;
  const refresh = async () => {
    const internal = source as unknown as { queueRefresh(): void; pending: Promise<unknown> };
    internal.queueRefresh();
    await internal.pending;
  };

  await refresh();
  assert.deepEqual(upserts, []);

  const nextAt = new Date(Date.now() + 1).toISOString();
  await appendFile(spoolPath, hook("new-session", "UserPromptSubmit", "new-event", nextAt, { prompt: "New prompt" }));
  await refresh();
  assert.deepEqual(upserts, ["new-session"]);
});

test("Codex hook status expiry still refreshes within one poll without a new spool event", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const base = Date.now();
  const at = new Date(base - 900).toISOString();
  await writeFile(spoolPath, hook("expiring-session", "UserPromptSubmit", "expiring-event", at, { prompt: "Expiring prompt" }));
  const source = new CodexSource("test", { homeDir: root, sessionsDir: sessions, statePath, spoolPath, appServerUrls: [], pollMs: 60_000, runningWindowMs: 1000, terminalPlatform: "darwin" });
  const statuses: string[] = [];
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {}, meta => statuses.push(meta.status));
  assert.equal(statuses.at(-1), "running");
  statuses.length = 0;

  t.mock.method(Date, "now", () => base + 101);
  const internal = source as unknown as { queueRefresh(): void; pending: Promise<unknown> };
  internal.queueRefresh();
  await internal.pending;
  assert.deepEqual(statuses, ["unknown"]);
});

test("Codex Stop hooks without an approval stay advisory and permission requests wait before display", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const at = new Date().toISOString();
  await writeFile(spoolPath, hook("stopped-session", "Stop", "stop-event", at, { turn_id: "turn-1" }) +
    hook("permission-session", "PermissionRequest", "permission-event", at, { turn_id: "turn-2", tool_name: "Bash" }));
  const events: HubEvent[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [], pollMs: 10, hookApprovalDelayMs: 75 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  const sessionsById = new Map((await source.listSessions()).map(meta => [meta.nativeId, meta]));
  assert.equal(sessionsById.get("stopped-session")?.status, "unknown");
  assert.equal(sessionsById.get("permission-session")?.status, "running");
  assert.equal(sessionsById.get("permission-session")?.pendingApprovals, undefined);
  assert.equal((await source.readEvents("permission-session")).items.some(event => event.type === "approval_request"), false);
  assert.equal(events.some(event => event.type === "approval_request"), false);
  await waitFor(() => events.find(event => event.type === "approval_request"));
  const permission = (await source.listSessions()).find(meta => meta.nativeId === "permission-session");
  assert.equal(permission?.status, "waiting_approval");
  assert.equal(permission?.pendingApprovals, undefined);
  const request = events.find(event => event.type === "approval_request");
  assert.ok(request && request.type === "approval_request");
  assert.equal(request.readOnly, true);
  assert.match(request.requestId ?? "", /^hook:/);
  assert.match(request.text, /Bash/);
  assert.equal(request.options, undefined);
  assert.equal((await source.readEvents("permission-session")).items.filter(event => event.type === "approval_request").length, 1);
});

test("Codex permission hooks resolved before the delay never display an approval", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const at = new Date().toISOString();
  const events: HubEvent[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [], pollMs: 10, hookApprovalDelayMs: 80 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  await appendFile(spoolPath, hook("fast", "PermissionRequest", "fast-request", at, { turn_id: "turn-1", tool_name: "Bash", tool_use_id: "call-1" }) +
    hook("fast", "PostToolUse", "fast-response", at, { turn_id: "turn-1", tool_use_id: "call-1" }));
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "fast")?.status === "running");
  await delay(110);
  assert.equal(events.some(event => event.type === "approval_request" || event.type === "approval_resolved"), false);
  assert.equal((await source.readEvents("fast")).items.some(event => event.type === "approval_request"), false);
});

for (const [completion, expectedStatus] of [["PostToolUse", "running"], ["Stop", "idle"], ["Interrupt", "idle"], ["PreToolUse", "running"], ["UserPromptSubmit", "running"]] as const) {
  test(`Codex hook approval resolves on ${completion} and restores ${expectedStatus}`, async t => {
    const { root, sessions, statePath, spoolPath } = await workspace();
    const events: HubEvent[] = [];
    const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [], pollMs: 10, hookApprovalDelayMs: 20 });
    t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
    await source.start(event => events.push(event));
    await appendFile(spoolPath, hook("held", "PermissionRequest", "ask", new Date().toISOString(), {
      turn_id: "turn-one", tool_use_id: "command-1", tool_name: "Bash", tool_input: { command: `git status ${"x".repeat(750)}` },
    }));
    const request = await waitFor(() => events.find(event => event.type === "approval_request"));
    assert.ok(request.type === "approval_request");
    assert.equal(request.readOnly, true);
    assert.match(request.text, /^Bash: git status/);
    assert.ok(request.text.length < 700);
    assert.equal((await source.listSessions()).find(meta => meta.nativeId === "held")?.status, "waiting_approval");
    await appendFile(spoolPath, hook("held", completion, "completed", new Date().toISOString(), {
      turn_id: completion === "UserPromptSubmit" ? "next-turn" : "turn-one", tool_use_id: completion === "PreToolUse" || completion === "PostToolUse" ? "command-2" : "command-1",
    }));
    const resolved = await waitFor(() => events.find(event => event.type === "approval_resolved"));
    assert.ok(resolved.type === "approval_resolved");
    assert.equal(resolved.requestId, request.requestId);
    assert.equal(resolved.decision, undefined);
    assert.equal((await source.listSessions()).find(meta => meta.nativeId === "held")?.status, expectedStatus);
    assert.equal((await source.readEvents("held")).items.filter(event => event.type === "approval_resolved").length, 1);
  });
}

test("Codex hook approval expires without a resolving hook", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const events: HubEvent[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [], pollMs: 10, hookApprovalDelayMs: 15, hookApprovalMaxLifetimeMs: 160 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  await appendFile(spoolPath, hook("expired", "PermissionRequest", "ask", new Date().toISOString(), { turn_id: "turn-one", tool_name: "Bash" }));
  await waitFor(() => events.find(event => event.type === "approval_request"));
  await waitFor(() => events.find(event => event.type === "approval_resolved"));
  assert.notEqual((await source.listSessions()).find(meta => meta.nativeId === "expired")?.status, "waiting_approval");
});

test("Codex hook-derived approval request IDs cannot be answered through the control API", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "external", status: { type: "idle", activeFlags: [] } }], nextCursor: null } });
  });
  await server.start();
  const events: HubEvent[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 10, hookApprovalDelayMs: 15 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  await waitFor(() => source.control?.controllable("external"));
  await appendFile(spoolPath, hook("external", "PermissionRequest", "ask", new Date().toISOString(), { turn_id: "turn-one", tool_name: "Bash" }));
  const request = await waitFor(() => events.find(event => event.type === "approval_request"));
  assert.ok(request.type === "approval_request");
  assert.equal(request.readOnly, true);
  await assert.rejects(source.control!.respond("external", request.requestId!, "accept"), { code: "not_found" });
  assert.deepEqual(source.control!.pendingApprovals("external"), []);
});

test("a later matching app-server approval closes its read-only hook record", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "external-late", status: { type: "active", activeFlags: [] } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: "external-late", status: { type: "active", activeFlags: [] } } } });
  });
  await server.start();
  const events: HubEvent[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 10, hookApprovalDelayMs: 15 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  await waitFor(() => source.control?.controllable("external-late"));
  await appendFile(spoolPath, hook("external-late", "PermissionRequest", "ask", new Date().toISOString(), { turn_id: "turn-one", tool_use_id: "command-1", tool_name: "Bash" }));
  const hookRequest = await waitFor(() => events.find(event => event.type === "approval_request" && event.readOnly));
  assert.ok(hookRequest.type === "approval_request");
  server.peers[0]!.send({ id: "native-request", method: "item/commandExecution/requestApproval", params: { threadId: "external-late", turnId: "turn-one", itemId: "command-1", command: "git status" } });
  await waitFor(() => events.find(event => event.type === "approval_resolved" && event.requestId === hookRequest.requestId));
  const nativeRequest = await waitFor(() => events.find(event => event.type === "approval_request" && event.requestId === "native-request"));
  assert.ok(nativeRequest.type === "approval_request");
  assert.equal(nativeRequest.readOnly, undefined);
  assert.deepEqual(source.control!.pendingApprovals("external-late").map(approval => approval.requestId), ["native-request"]);
});

test("Codex hook permission requests do not duplicate app-server approvals on a hub-held turn", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const threadId = "hub-held";
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [], nextCursor: null } });
    if (message.method === "thread/start") peer.send({ id: message.id, result: { thread: { id: threadId } } });
    if (message.method === "turn/start") peer.send({ id: message.id, result: { turn: { id: "turn-held", status: "inProgress" } } });
    if (message.method === "hooks/list") peer.send({ id: message.id, result: { data: [] } });
  });
  await server.start();
  const events: HubEvent[] = [];
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 10, hookApprovalDelayMs: 25 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(event => events.push(event));
  await source.control!.start({ cwd: root, prompt: "Check permissions" });
  const peer = server.peers[0]!;
  peer.send({ method: "turn/started", params: { threadId, turn: { id: "turn-held", status: "inProgress" } } });
  await appendFile(spoolPath, hook(threadId, "PermissionRequest", "ask", new Date().toISOString(), { turn_id: "turn-held", tool_use_id: "command-1", tool_name: "Bash" }));
  await delay(65);
  assert.equal(events.some(event => event.type === "approval_request"), false);
  peer.send({ id: "server-request", method: "item/commandExecution/requestApproval", params: { threadId, turnId: "turn-held", itemId: "command-1", command: "git status" } });
  const request = await waitFor(() => events.find(event => event.type === "approval_request"));
  assert.ok(request.type === "approval_request");
  assert.equal(request.requestId, "server-request");
  assert.equal(request.readOnly, undefined);
  assert.ok(request.options?.includes("accept"));
  assert.equal(events.filter(event => event.type === "approval_request").length, 1);
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === threadId)?.pendingApprovals?.length, 1);
});

test("Codex hook spool waits for complete UTF-8 JSON lines before discovering a session", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const record = hook("utf8-session", "UserPromptSubmit", "unicode-event", new Date().toISOString(), { prompt: "检查合成项目 🧪" });
  const bytes = Buffer.from(record, "utf8");
  const marker = Buffer.from("合");
  const split = bytes.indexOf(marker) + 1;
  await writeFile(spoolPath, bytes.subarray(0, split));
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [], pollMs: 10 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal((await source.listSessions()).length, 0);

  await appendFile(spoolPath, bytes.subarray(split, bytes.length - 1));
  await delay(30);
  assert.equal((await source.listSessions()).length, 0);
  await appendFile(spoolPath, "\n");
  const meta = await waitFor(async () => (await source.listSessions()).find(session => session.nativeId === "utf8-session"));
  assert.equal(meta.title, "检查合成项目 🧪");
});

test("Codex spool rotation accepts late writes to a retired spool", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const large = hook("rotation-session", "UserPromptSubmit", "rotation-event", new Date().toISOString(), { prompt: "Rotate this spool" });
  await writeFile(spoolPath, large);
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, maxSpoolBytes: 100, appServerUrls: [], pollMs: 10 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const rotatedName = await waitFor(async () => (await readdir(root)).find(name => name.startsWith("codex-hooks.jsonl.rotated-")));
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === "rotation-session")?.status, "running");
  await appendFile(join(root, rotatedName), hook("late-writer-session", "UserPromptSubmit", "late-event", new Date().toISOString(), { prompt: "Late append" }));
  const late = await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "late-writer-session"));
  assert.equal(late.title, "Late append");
});

test("Codex App Server status and a definitive rollout terminal marker take precedence over hook state", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  const finishedAt = new Date(Date.now() - 1000).toISOString();
  await writeFile(join(sessions, "rollout-finished.jsonl"), rollout(finishedAt, "session_meta", { id: "rollout-session", cwd: "C:/synthetic/project" }) +
    rollout(finishedAt, "event_msg", { type: "task_complete", turn_id: "turn-finished" }));
  const hookAt = new Date().toISOString();
  await writeFile(spoolPath, hook("rollout-session", "UserPromptSubmit", "rollout-hook", hookAt, { prompt: "A stale duplicate prompt", turn_id: "turn-finished" }) +
    hook("appserver-session", "SessionEnd", "appserver-hook", hookAt, { turn_id: "turn-live" }));
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "appserver-session", status: { type: "active", activeFlags: [] } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: "appserver-session", status: { type: "active", activeFlags: [] } } } });
  });
  await server.start();
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 10 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  await waitFor(async () => {
    const metas = new Map((await source.listSessions()).map(meta => [meta.nativeId, meta]));
    return metas.get("appserver-session")?.status === "running" && metas.get("rollout-session")?.status === "idle";
  });
  const metas = new Map((await source.listSessions()).map(meta => [meta.nativeId, meta]));
  assert.equal(metas.get("appserver-session")?.status, "running");
  assert.equal(metas.get("rollout-session")?.status, "idle");
});

test("Codex hook diagnostics classify AgentHub trust and refresh the cached result", async t => {
  const { root, sessions, statePath, spoolPath } = await workspace();
  await writeFile(join(sessions, "rollout-hooks.jsonl"), rollout(new Date().toISOString(), "session_meta", { id: "hooks-session", cwd: "C:/synthetic/project" }));
  let trustStatus = "untrusted";
  let requests = 0;
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [], nextCursor: null } });
    if (message.method === "hooks/list") {
      requests++;
      assert.ok((message.params?.cwds as string[]).includes("C:/synthetic/project"));
      peer.send({ id: message.id, result: { data: [{ cwd: "C:/synthetic/project", hooks: [{ handlerType: "command", command: "node --agenthub-codex-hook", enabled: true, trustStatus }], warnings: [], errors: [] }] } });
    }
  });
  await server.start();
  const source = new CodexSource("test", { sessionsDir: sessions, statePath, spoolPath, appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 20 });
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  await waitFor(() => source.codexHealth().hooks.state === "untrusted");
  assert.equal(source.codexHealth().hooks.untrusted, 1);
  trustStatus = "trusted";
  await delay(80);
  assert.equal(requests, 1, "polls reuse the cached trust response");
  const receivedAt = new Date().toISOString();
  await appendFile(spoolPath, hook("hook-report", "UserPromptSubmit", "report-during-cache", receivedAt));
  await waitFor(() => source.codexHealth().hooks.lastReceivedAt === receivedAt);
  assert.equal(requests, 1, "new hook reports do not trigger another hooks/list request");
  const realNow = Date.now;
  t.mock.method(Date, "now", () => realNow() + 10_001);
  await waitFor(() => source.codexHealth().hooks.state === "installed");
  assert.equal(source.codexHealth().hooks.trusted, 1);
  assert.equal(requests, 2);
  assert.equal(server.peers.flatMap(peer => peer.received).some(message => /hooks\/(?!list)/.test(message.method ?? "")), false);
});

test("Codex hook health recognizes installer commands and all trust states", () => {
  const health = codexHookHealth({ data: [{ cwd: "C:/project", hooks: [
    { key: "a", handlerType: "command", command: "node C:/agenthub-hook.mjs --agenthub-codex-hook", enabled: true, trustStatus: "managed" },
    { key: "b", handlerType: "command", command: "node --agenthub-codex-hook", enabled: false, trustStatus: "modified" },
    { key: "c", handlerType: "command", command: "node foreign.mjs", enabled: true, trustStatus: "trusted" },
  ], warnings: [], errors: [] }] }, "2026-12-08T00:00:00.000Z");
  assert.deepEqual(health, { state: "untrusted", trusted: 1, untrusted: 1, disabled: 1, lastReceivedAt: "2026-12-08T00:00:00.000Z" });
  assert.equal(codexHookHealth({ data: [{ cwd: "C:/project", hooks: [], warnings: ["unsupported"], errors: [] }] }).state, "not_installed");
  assert.equal(codexHookHealth({ data: [{ cwd: "C:/project", hooks: [], warnings: [], errors: [{ path: "hooks.json", message: "bad" }] }] }).state, "unknown");
});

test("Codex hook health handles trusted, disabled, legacy and malformed metadata", () => {
  const legacy = { handlerType: "command", command: 'node "C:\\agenthub\\agenthub-hook.mjs"', enabled: true, trustStatus: "trusted" };
  const response = (hook: unknown) => ({ data: [{ hooks: [hook], errors: [], warnings: [] }, { hooks: [hook], errors: [], warnings: [] }] });
  assert.deepEqual(codexHookHealth(response(legacy)), { state: "installed", trusted: 1, untrusted: 0, disabled: 0 });
  assert.deepEqual(codexHookHealth(response({ ...legacy, enabled: false })), { state: "disabled", trusted: 1, untrusted: 0, disabled: 1 });
  assert.equal(codexHookHealth(response({ ...legacy, trustStatus: "future-state" })).state, "unknown");
  assert.equal(codexHookHealth(response({ ...legacy, handlerType: "prompt" })).state, "not_installed");
  for (const malformed of [null, {}, { data: [null] }, { data: [{ hooks: [null] }] }]) assert.equal(codexHookHealth(malformed).state, "unknown");
});
