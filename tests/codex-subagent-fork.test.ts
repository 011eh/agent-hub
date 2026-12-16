import "./codex-env.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { SourceRuntime } from "../src/core/runtime.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import type { SessionMeta } from "../src/model/index.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { findSessionPath, groupSessions } from "../web/src/sessionGrouping.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";
import { config } from "./helpers.ts";

const parent = "01a24f99-19c9-76d2-8330-e99c8dc9ad05";
const child = "01a24fbe-479f-7d10-bd7b-030693cce4cd";
const at = new Date().toISOString();
const line = (type: string, payload: object) => JSON.stringify({ timestamp: at, type, payload }) + "\n";
const message = (role: string, text: string) => line("response_item", { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] });

test("a forked Codex subagent omits the copied parent history and does not list its parent as a subagent", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-hub-fork-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const path = join(sessionsDir, "rollout-child.jsonl");
  const spawn = { parent_thread_id: parent, agent_path: "/root/gz_more_c" };
  await writeFile(path,
    line("session_meta", { id: child, forked_from_id: parent, source: { subagent: { thread_spawn: spawn } } }) +
    line("session_meta", { id: parent, source: "vscode" }) +
    line("event_msg", { type: "task_started", turn_id: "01a24f99-1a2d-7961-bf17-7e68c9b28885" }) +
    message("user", "parent prompt") +
    line("event_msg", { type: "task_started", turn_id: "01a24fbe-486e-7082-86d1-7a536615d5ed" }) +
    message("assistant", "child answer") +
    line("response_item", { type: "subAgentActivity", id: "report", kind: "interacted", agentThreadId: parent, agentPath: "/root" }));
  const source = new CodexSource("test", { sessionsDir, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});

  const events = (await source.readEvents(child)).items;
  assert.deepEqual(events.flatMap(event => event.type === "message" ? [event.text] : []), ["child answer"]);
  const meta = (await source.listSessions()).find(meta => meta.nativeId === child)!;
  assert.equal(meta.title, "gz_more_c");
  assert.equal(meta.parentSessionId, `test:codex:${parent}`);
  assert.equal(meta.tasks?.length ?? 0, 0);
});

test("Codex native parent metadata nests historical and live subagents in the sidebar catalog", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-hub-parentage-"));
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir);
  const historical = "historical-child";
  const live = "live-child";
  const liveFromSource = "source-child";
  const fork = "plain-fork";
  const cwd = "/work/project";
  const threads = [
    { id: live, sessionId: parent, parentThreadId: historical, source: "appServer", cwd, status: { type: "active" } },
    { id: liveFromSource, sessionId: parent, source: { subAgent: { thread_spawn: { parent_thread_id: parent } } }, cwd, status: { type: "active" } },
  ];
  const app = new FakeAppServer((request, peer) => {
    if (request.method === "initialize") peer.send({ id: request.id, result: {} });
    if (request.method === "thread/list") peer.send({ id: request.id, result: { data: [], nextCursor: null } });
    if (request.method === "thread/resume") peer.send({ id: request.id, result: { thread: threads.find(thread => thread.id === request.params?.threadId) } });
    if (request.method === "hooks/list") peer.send({ id: request.id, result: { data: [] } });
  });
  await app.start();
  const source = new CodexSource("test", { homeDir: root, sessionsDir, statePath: ":memory:", appServerUrls: [app.url], appServer: { autoStart: false } });
  const store = new HubStore(":memory:", [source]);
  const runtime = new SourceRuntime([source], store);
  const server = new HubHttpServer(store, config({ machine: "test", fake: false }));
  t.after(async () => {
    await runtime.stop();
    await server.close();
    await app.stop();
    store.close();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([
    writeFile(join(sessionsDir, "rollout-parent.jsonl"), line("session_meta", { id: parent, cwd }) + message("user", "parent prompt")),
    writeFile(join(sessionsDir, "rollout-child.jsonl"), line("session_meta", { id: historical, session_id: parent, parent_thread_id: parent, cwd }) + message("assistant", "child answer")),
    writeFile(join(sessionsDir, "rollout-fork.jsonl"), line("session_meta", { id: fork, session_id: parent, forked_from_id: parent, cwd }) + message("user", "parallel fork")),
  ]);
  await runtime.start();
  const { port } = await server.listen();
  const catalog = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions`);
    assert.equal(response.status, 200);
    return response.json() as Promise<SessionMeta[]>;
  };
  const peer = await waitFor(() => app.peers.find(peer => peer.received.some(request => request.method === "thread/list")));
  for (const thread of threads) peer.send({ method: "thread/started", params: { thread } });
  const sessions = await waitFor(async () => {
    const sessions = await catalog();
    return sessions.length === 5 ? sessions : undefined;
  });
  const id = (nativeId: string) => `test:codex:${nativeId}`;
  const expectedParents = new Map([[historical, parent], [live, historical], [liveFromSource, parent]]);
  for (const session of sessions) {
    const parent = expectedParents.get(session.nativeId);
    assert.equal(session.parentSessionId, parent ? id(parent) : undefined, session.nativeId);
    assert.equal(session.subagentOf, session.parentSessionId, session.nativeId);
  }
  const groups = groupSessions(sessions, "test", undefined, { filter: "all" });
  assert.deepEqual(findSessionPath(groups, id(live))?.parents, [id(parent), id(historical)]);
  assert.deepEqual(findSessionPath(groups, id(liveFromSource))?.parents, [id(parent)]);
  assert.deepEqual(findSessionPath(groups, id(fork))?.parents, []);
});
