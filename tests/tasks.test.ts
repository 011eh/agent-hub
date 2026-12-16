import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { parseTaskNotification, taskLaunch, transcriptEvents, userPrompt } from "../src/sources/claude/mapping.ts";
import { readTaskOutput } from "../src/sources/claude/taskOutput.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { mapItem, mapRecord } from "../src/sources/codex/mapping.ts";
import { HubStore } from "../src/core/store.ts";
import { HubAggregator } from "../src/core/aggregator.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { HubTools } from "../src/mcp/tools.ts";
import { updateTask } from "../src/model/tasks.ts";
import { PeerManager } from "../src/lan/peers.ts";
import type { HubEvent, SessionMeta, SessionTask, TaskOutput } from "../src/model/index.ts";
import { config } from "./helpers.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";

type Row = Record<string, unknown>;
const fixture = async (name: string) => JSON.parse(await readFile(new URL(`./fixtures/claude/${name}.json`, import.meta.url), "utf8"));
const at = (second: number) => `2026-11-01T00:00:${String(second).padStart(2, "0")}.000Z`;
const launch = (id: string, name = "Bash", input: Row = { command: "<command>", run_in_background: true }) => ({ type: "assistant", uuid: `launch-${id}`, timestamp: at(0), message: { content: [{ type: "tool_use", id, name, input }] } });
async function append(path: string, rows: Row[]) { await mkdir(dirname(path), { recursive: true }); await appendFile(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n"); }

async function claude(t: TestContext, rows: Row[] = []) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-task-test-"));
  const path = join(root, "projects", "project", "session-example.jsonl");
  await append(path, rows);
  const options = { homeDir: join(root, "claude"), dataDir: join(root, "data"), projectsRoot: join(root, "projects"), spoolPath: join(root, "hooks.jsonl"), pollIntervalMs: 60_000, processStarts: async (): Promise<Record<string, string>> => ({}) };
  const source = new ClaudeSource("test", options);
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const meta = async () => (await source.listSessions()).find(meta => meta.nativeId === "session-example")!;
  return { root, path, options, source, meta };
}

test("reapplying an unchanged task update preserves task state", () => {
  const meta = { tasks: [] } as unknown as SessionMeta;
  const update = { id: "task", kind: "subagent" as const, label: "Worker", background: false, status: "running" as const, startedAt: at(1) };
  const task = updateTask(meta, update, at(1));
  const before = JSON.stringify(meta.tasks);
  assert.equal(updateTask(meta, update, at(1)), task);
  assert.equal(JSON.stringify(meta.tasks), before);
  updateTask(meta, { id: "task", status: "completed" }, at(2));
  assert.equal(task.status, "completed");
  assert.equal(task.lastActivityAt, at(2));
});

test("reapplying an unchanged task still prunes legacy excess completed tasks", () => {
  const input = { id: "finished-0", kind: "subagent" as const, label: "Worker", background: false, status: "completed" as const, startedAt: at(0) };
  const meta = { tasks: Array.from({ length: 21 }, (_, index) => ({ ...input, id: `finished-${index}`, lastActivityAt: at(index), endedAt: at(index) })) } as unknown as SessionMeta;
  updateTask(meta, input, at(0));
  assert.equal(meta.tasks?.length, 20);
  assert.equal(meta.tasks?.some(task => task.id === "finished-0"), false);
});

test("sanitized real launch formats handle structured results and text from eligible calls", async t => {
  for (const [name, tool, kind] of [["background-shell", "PowerShell", "shell"], ["background-agent", "Agent", "subagent"]] as const) {
    const row = await fixture(name);
    const content = row.message.content[0].content;
    const parsed = taskLaunch(row, content);
    assert.equal(parsed.background, true);
    assert.ok(parsed.taskId);
    assert.ok(parsed.outputPath?.endsWith(".output"));
    const textOnly = { ...row, toolUseResult: undefined };
    assert.equal(taskLaunch(textOnly, content).background, false);
    const f = await claude(t, [launch(row.message.content[0].tool_use_id, tool), textOnly]);
    assert.equal((await f.meta()).tasks?.[0]?.kind, kind);
    const update = (await f.source.readEvents("session-example")).items.find(event => event.type === "tool_call_update");
    assert.equal(update?.status, "running");
    assert.equal(update?.background, true);
    assert.equal(update?.taskId, parsed.taskId);
  }
  const foreground = await fixture("foreground-agent");
  assert.equal(taskLaunch(foreground, foreground.message.content[0].content).background, false);
  assert.equal(transcriptEvents(foreground)[0]!.body.type === "tool_call_update" && (transcriptEvents(foreground)[0]!.body as { status: string }).status, "completed");
});

test("Grep results that quote background launch or completion text are ordinary tool output", async t => {
  const launchText = (await fixture("background-shell")).message.content[0].content;
  const notification = (await fixture("notification-completed")).message.content;
  const callId = "grep-call";
  const content = `${launchText}\n${notification}`;
  const result = { type: "user", uuid: "grep-result", timestamp: at(1), toolUseResult: { content }, message: { content: [{ type: "tool_result", tool_use_id: callId, content }] } };
  const f = await claude(t, [launch(callId, "Grep", { pattern: "background" }), result]);
  assert.deepEqual((await f.meta()).tasks ?? [], []);
  const update = (await f.source.readEvents("session-example")).items.find(event => event.type === "tool_call_update");
  assert.equal(update?.status, "completed");
  assert.equal(update.background, undefined);
  assert.equal(update.taskId, undefined);

  await f.source.stop();
  const db = new DatabaseSync(join(f.options.dataDir, "claude.sqlite"));
  try {
    const { body } = db.prepare("SELECT body FROM sessions WHERE id=?").get("session-example")!;
    const state = JSON.parse(body as string);
    updateTask(state.meta, { id: "shell-example", toolUseId: callId, kind: "shell", background: true, status: "running" }, at(1));
    db.prepare("UPDATE sessions SET body=? WHERE id=?").run(JSON.stringify(state), "session-example");
    db.prepare("UPDATE events SET body=? WHERE session=? AND seq=?").run(JSON.stringify({ ...update, status: "running", background: true, taskId: "shell-example" }), "session-example", update.seq);
  } finally { db.close(); }
  const restarted = new ClaudeSource("test", f.options);
  try {
    await restarted.start(() => {});
    assert.deepEqual((await restarted.listSessions()).find(meta => meta.nativeId === "session-example")?.tasks ?? [], []);
    assert.deepEqual((await restarted.readEvents("session-example", update.seq - 1)).items[0], update);
  } finally { await restarted.stop(); }
});

test("Claude Poll results and recorded task attachments complete known tasks by native id", async t => {
  const shell = await fixture("background-shell");
  const nativeCallId = shell.message.content[0].tool_use_id;
  shell.message.content[0].content = "";
  const f = await claude(t, [launch(nativeCallId, "PowerShell", { command: "<command>" }), shell]);
  assert.equal((await f.meta()).tasks?.[0]?.id, "shell-example");
  const notification = (await fixture("notification-completed")).message.content;
  const unknown = notification.replace("<task-id>shell-example</task-id>", "<task-id>untracked</task-id>");
  const known = notification.replace(/<tool-use-id>.*?<\/tool-use-id>\n/, "");
  const poll = { type: "user", uuid: "poll-result", timestamp: at(3), message: { content: [{ type: "tool_result", tool_use_id: "poll", content: [{ type: "text", text: `<event kind="task-notification">\n${unknown}\n${known}\n</event>` }] }] } };
  await append(f.path, [launch("poll", "Poll", {}), poll]); await f.source.refresh();
  assert.deepEqual((await f.meta()).tasks?.map(task => [task.id, task.status, task.endedAt]), [["shell-example", "completed", at(3)]]);
  const updates = (await f.source.readEvents("session-example")).items.filter(event => event.type === "tool_call_update");
  assert.deepEqual(updates.map(event => [event.callId, event.taskId, event.status]), [[nativeCallId, "shell-example", "running"], ["poll", undefined, "completed"], [nativeCallId, "shell-example", "completed"]]);

  const secondCall = "second-shell-call";
  const secondTask = "second-shell";
  const secondResult = { ...shell, uuid: "second-shell-result", timestamp: at(4), toolUseResult: { backgroundTaskId: secondTask }, message: { content: [{ type: "tool_result", tool_use_id: secondCall, content: "" }] } };
  const prompt = notification.replaceAll("shell-example", secondTask).replace(nativeCallId, secondCall);
  const attachment = { type: "attachment", uuid: "task-attachment", timestamp: at(5), attachment: { type: "queued_command", commandMode: "task-notification", prompt } };
  await append(f.path, [{ ...launch(secondCall, "PowerShell", { command: "<command>" }), timestamp: at(4) }, secondResult, attachment]);
  await f.source.refresh();
  assert.deepEqual((await f.meta()).tasks?.map(task => [task.id, task.status, task.endedAt]), [["shell-example", "completed", at(3)], [secondTask, "completed", at(5)]]);
});

for (const status of ["completed", "failed", "killed", "stopped"]) test(`Claude background launch remains running until ${status} notification without adding a message`, async t => {
  const f = await claude(t, [
    { type: "user", uuid: "prompt", timestamp: at(0), message: { content: "<prompt>" } },
    launch("call-background-shell"), await fixture("background-shell"),
    { type: "assistant", uuid: "end", timestamp: at(1), message: { content: "<answer>", stop_reason: "end_turn" } },
  ]);
  assert.equal((await f.meta()).tasks?.[0]?.status, "running");
  assert.equal((await f.meta()).status, "idle");
  const notification = await fixture(`notification-${status}`);
  notification.timestamp = at(2);
  assert.equal(userPrompt(notification), "");
  assert.equal(parseTaskNotification(notification.message.content)?.status, status === "stopped" ? "killed" : status);
  await append(f.path, [notification]); await f.source.refresh();
  const meta = await f.meta();
  assert.equal(meta.tasks?.length, 1);
  assert.equal(meta.tasks?.[0]?.id, "shell-example");
  assert.equal(meta.tasks?.[0]?.status, status === "stopped" ? "killed" : status);
  assert.equal(meta.tasks?.[0]?.endedAt, at(2));
  assert.equal(meta.lastPromptAt, at(0));
  assert.equal(meta.status, "idle");
  const events = (await f.source.readEvents("session-example", 0, 500)).items;
  assert.deepEqual(events.filter(event => event.type === "message").map(event => event.text), ["<prompt>", "<answer>"]);
  const updates = events.filter(event => event.type === "tool_call_update");
  assert.deepEqual(updates.map(event => event.status), ["running", status === "stopped" ? "killed" : status]);
  await f.source.stop();
  const restarted = new ClaudeSource("test", f.options);
  try {
    await restarted.start(() => {});
    assert.equal((await restarted.listSessions()).find(meta => meta.nativeId === "session-example")?.tasks?.[0]?.status, status === "stopped" ? "killed" : status);
    assert.deepEqual((await restarted.readEvents("session-example", 0, 500)).items, events);
  } finally { await restarted.stop(); }
});

test("Claude foreground tasks and async subagents retain child transcripts and links", async t => {
  const f = await claude(t, [launch("call-background-agent", "Agent", { description: "<task>", subagent_type: "Explore", prompt: "<prompt>", run_in_background: true }), await fixture("background-agent")]);
  const childPath = join(f.root, "projects", "project", "session-example", "subagents", "agent-agent-example.jsonl");
  await append(childPath, await fixture("sidechain")); await f.source.refresh();
  const task = (await f.meta()).tasks?.[0];
  assert.equal(task?.status, "running");
  assert.equal(task?.childSessionId, "test:claude:session-example:agent:agent-example");
  assert.equal(task?.agentType, "Explore");
  assert.equal(task?.summary, "<assistant response>");
  const child = (await f.source.listSessions()).find(meta => meta.subagentOf);
  assert.equal(child?.parentSessionId, "test:claude:session-example");
  assert.equal(child?.capabilities.control, false);
  assert.deepEqual((await f.source.readEvents(child!.nativeId)).items.filter(event => event.type === "message").map(event => event.text), ["<prompt>", "<assistant response>"]);
  assert.equal((await f.source.readEvents("session-example")).items.some(event => event.type === "message"), false);
  await append(f.path, [launch("foreground", "Task", { description: "Foreground", prompt: "<prompt>" })]); await f.source.refresh();
  assert.equal((await f.meta()).tasks?.find(task => task.toolUseId === "foreground")?.status, "running");
  const result = await fixture("foreground-agent"); result.uuid = "foreground-done"; result.timestamp = at(3); result.message.content[0].tool_use_id = "foreground";
  await append(f.path, [result]); await f.source.refresh();
  assert.equal((await f.meta()).tasks?.find(task => task.toolUseId === "foreground")?.status, "completed");
});

test("successful TaskStop kills a task and SessionEnd marks remaining background tasks unknown", async t => {
  const f = await claude(t, [launch("call-background-shell"), await fixture("background-shell")]);
  await append(f.path, [
    { ...launch("stop", "TaskStop", { task_id: "shell-example" }), timestamp: at(3) },
    { type: "user", uuid: "stopped", timestamp: at(4), message: { content: [{ type: "tool_result", tool_use_id: "stop", content: "Stopped" }] } },
  ]); await f.source.refresh();
  assert.equal((await f.meta()).tasks?.[0]?.status, "killed");
  await append(f.path, [{ ...launch("other"), timestamp: at(5) }]); await f.source.refresh();
  await append(f.options.spoolPath, [{ session_id: "session-example", hook_event_name: "SessionEnd", agenthub_received_at: at(6) }]); await f.source.refresh();
  assert.equal((await f.meta()).tasks?.find(task => task.id === "other")?.status, "unknown");
  await f.source.stop();
  const restarted = new ClaudeSource("test", f.options);
  try {
    await restarted.start(() => {});
    const tasks = async () => (await restarted.listSessions()).find(meta => meta.nativeId === "session-example")?.tasks;
    assert.equal((await tasks())?.find(task => task.id === "other")?.status, "unknown");
    await restarted.readEvents("session-example");
    assert.equal((await tasks())?.find(task => task.id === "other")?.status, "unknown");
  } finally { await restarted.stop(); }
});

test("task retention keeps running tasks and the twenty most recent finished tasks", () => {
  const meta = { tasks: [] } as unknown as SessionMeta;
  for (let n = 0; n < 30; n++) updateTask(meta, { id: `finished-${n}`, status: "completed" }, new Date(n * 1000).toISOString());
  updateTask(meta, { id: "running", status: "running" }, at(0));
  assert.equal(meta.tasks!.length, 21);
  assert.ok(meta.tasks!.some(task => task.id === "running"));
  assert.ok(!meta.tasks!.some(task => task.id === "finished-0"));
});

test("tail HTTP endpoint enforces task lookup, roots, junctions, local sessions, byte limits and public path privacy", async t => {
  const f = await claude(t, [launch("call-background-shell"), await fixture("background-shell")]);
  const outputPath = join(f.root, "tasks", "shell-example.output");
  await mkdir(dirname(outputPath)); await writeFile(outputPath, "前".repeat(30000) + "\nend");
  const meta = await f.meta(); meta.tasks![0]!.outputPath = outputPath;
  const store = new HubStore(":memory:", [f.source]); store.upsertSession(meta);
  const originalRead = f.source.readTaskOutput.bind(f.source);
  f.source.readTaskOutput = (nativeId, taskId, since = 0, limit = 65536) => readTaskOutput(store.sessions.get(meta.sessionId)?.tasks?.find(task => task.id === taskId), taskId, f.options.homeDir, since, limit);
  const peers = new PeerManager([]);
  const hub = new HubAggregator(store, peers, "test");
  const server = new HubHttpServer(store, config()); const { port } = await server.listen();
  t.after(async () => { f.source.readTaskOutput = originalRead; await server.close(); store.close(); });
  const base = `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(meta.sessionId)}`;
  const get = (id: string, query = "") => fetch(`${base}/tasks/${encodeURIComponent(id)}/output${query}`);
  let response = await get("shell-example", "?limit=65536");
  assert.equal(response.status, 200); const page = await response.json() as TaskOutput;
  assert.equal(page.size, 90004); assert.equal(page.truncatedHead, true); assert.equal(page.offset, page.size); assert.equal(page.done, false); assert.ok(Buffer.byteLength(page.text) <= 65536); assert.ok(!page.text.includes("�")); assert.ok(page.text.endsWith("end"));
  assert.equal((await get("shell-example", `?since=${page.offset}`)).status, 200);
  for (const id of ["missing", "..", "../shell-example", "shell-example/.."]) assert.equal((await get(id)).status, 404);
  assert.equal((await get("shell-example", "?since=-1")).status, 400);
  const remote = await fetch(`http://127.0.0.1:${port}/api/sessions/remote%3Aclaude%3Atest/tasks/shell-example/output`);
  assert.equal(remote.status, 404); assert.equal((await remote.json() as { code: string }).code, "unavailable");
  for (const bad of ["relative/tasks/shell-example.output", join(f.root, "shell-example.output"), join(f.root, "tasks", "other.output")]) {
    meta.tasks![0]!.outputPath = bad; store.upsertSession(meta); assert.equal((await get("shell-example")).status, 404);
  }
  const outside = await mkdtemp(join(homedir(), "agenthub-task-escape-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(join(outside, "tasks")); await writeFile(join(outside, "tasks", "shell-example.output"), "private");
  for (const bad of [join(outside, "tasks", "shell-example.output"), join(f.root, "escape", "tasks", "shell-example.output")]) {
    if (bad.includes("escape\\tasks") || bad.includes("escape/tasks")) await symlink(outside, join(f.root, "escape"), process.platform === "win32" ? "junction" : "dir");
    meta.tasks![0]!.outputPath = bad; store.upsertSession(meta); assert.equal((await get("shell-example")).status, 404);
  }
  meta.tasks![0]!.outputPath = outputPath; meta.tasks![0]!.status = "completed"; store.upsertSession(meta);
  response = await get("shell-example", `?since=${page.offset}`); assert.equal((await response.json() as TaskOutput).done, true);
  const event: HubEvent = { type: "tool_call_update", sessionId: meta.sessionId, seq: 1, ts: at(1), callId: "call-background-shell", output: `Output is being written to: ${outputPath}`, raw: { outputPath, toolUseResult: { outputFile: outputPath } } };
  store.append(event);
  for (const value of [await hub.sessions(), await hub.session(meta.sessionId), store.publicEvent(event), await new HubTools(hub).getSession(meta.sessionId), await (await fetch(base)).json(), await (await fetch(`${base}/events`)).json()]) {
    const text = JSON.stringify(value); assert.ok(!text.includes("outputPath")); assert.ok(!text.includes(outputPath.replaceAll("\\", "\\\\")));
  }
});

test("Codex protocol task statuses, collab receivers, activity and unifiedExec shells map to tasks", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-codex-tasks-")); const sessions = join(root, "sessions"); await mkdir(sessions);
  const file = join(sessions, "rollout-tasks.jsonl");
  const record = (payload: Row, type = "response_item", second = 0) => JSON.stringify({ timestamp: at(second), type, payload }) + "\n";
  const collab = { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed", receiverThreadIds: ["child-a", "child-b"], prompt: "<task>", agentsStates: { "child-a": { status: "running", message: null }, "child-b": { status: "pendingInit", message: null } } };
  const shell = { type: "commandExecution", id: "shell-call", command: "<command>", processId: "process", source: "unifiedExecStartup", status: "inProgress" };
  await writeFile(file, record({ id: "parent" }, "session_meta") + record(collab) + record(shell));
  const childFile = join(sessions, "rollout-child.jsonl");
  await writeFile(childFile, record({ id: "child-a", source: { subagent: { thread_spawn: { parent_thread_id: "parent", agent_role: "explorer" } } } }, "session_meta"));
  const source = new CodexSource("test", { sessionsDir: sessions, statePath: join(root, "state.sqlite"), appServerUrls: [], pollMs: 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); }); await source.start(() => {});
  const meta = async () => (await source.listSessions()).find(meta => meta.nativeId === "parent")!;
  assert.equal((await meta()).tasks?.length, 3); assert.ok((await meta()).tasks?.every(task => task.status === "running"));
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === "child-a")?.parentSessionId, "test:codex:parent");
  await source.readEvents("parent");
  await appendFile(file, record({ ...collab, id: "wait", tool: "wait", agentsStates: { "child-a": { status: "completed", message: "<summary>" }, "child-b": { status: "interrupted", message: null } } }, "response_item", 2) + record({ ...shell, status: "failed", exitCode: 2 }, "response_item", 2));
  await source.readEvents("parent");
  assert.deepEqual((await meta()).tasks?.map(task => [task.id, task.status]), [["child-a", "completed"], ["child-b", "killed"], ["process", "failed"]]);
  await appendFile(file, record({ type: "subAgentActivity", id: "interacted", kind: "interacted", agentThreadId: "child-a", agentPath: "worker" }, "response_item", 3)); await source.readEvents("parent");
  assert.equal((await meta()).tasks?.[0]?.status, "completed"); assert.equal((await meta()).tasks?.[0]?.lastActivityAt, at(3));
  for (const [native, expected] of [["pendingInit", "running"], ["running", "running"], ["completed", "completed"], ["shutdown", "completed"], ["errored", "failed"], ["notFound", "failed"], ["interrupted", "killed"]]) assert.equal(mapItem({ ...collab, agentsStates: { "child-a": { status: native } } }, true)[0]?.taskUpdates?.[0]?.status, expected);
  for (const [kind, expected] of [["started", "running"], ["completed", "completed"], ["interrupted", "killed"]]) assert.equal(mapItem({ type: "subAgentActivity", id: kind, kind, agentThreadId: "child", agentPath: "worker" }, true)[0]?.taskUpdates?.[0]?.status, expected);
});

test("Codex rollout shell completions accept native field names and envelope timestamps", () => {
  for (const [source, toolUseId] of [["unified_exec_startup", "shell-call"], ["unified_exec_interaction", undefined]]) {
    for (const [status, exitCode, expected] of [["completed", 0, "completed"], ["failed", -1, "failed"], ["interrupted", null, "killed"]]) {
      const mapped = mapRecord({ type: "event_msg", payload: {
        type: "item_completed", started_at_ms: Date.parse(at(0)), completed_at_ms: Date.parse(at(2)),
        item: { type: "CommandExecution", id: "shell-call", process_id: "process", source, status, exit_code: exitCode, command: ["pwsh", "-Command", "<command>"], aggregated_output: "<output>" },
      } });
      assert.deepEqual(mapped[0]?.taskUpdates, [{ id: "process", kind: "shell", toolUseId, label: "pwsh\n-Command\n<command>", background: true, status: expected, ...(typeof exitCode === "number" ? { exitCode } : {}), startedAt: at(0), endedAt: at(2) }]);
      assert.equal(mapped[1]?.body.type, "tool_call_update");
      assert.equal((mapped[1]?.body as { status: string }).status, expected);
    }
  }
});

test("Codex native rollout completion settles a live shell task and survives restart", async t => {
  const fake = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "parent", status: { type: "active", activeFlags: [] } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: "parent", status: { type: "active", activeFlags: [] } } } });
  });
  await fake.start();
  const root = await mkdtemp(join(tmpdir(), "agenthub-task-completion-"));
  const sessionsDir = join(root, "sessions");
  const file = join(sessionsDir, "rollout-shell.jsonl");
  await append(file, [{ type: "session_meta", timestamp: at(0), payload: { id: "parent" } }]);
  const options = { sessionsDir, statePath: join(root, "state.sqlite"), appServerUrls: [fake.url], appServer: { autoStart: false }, pollMs: 60_000, debug: () => {} };
  const source = new CodexSource("test", options);
  t.after(async () => { await source.stop(); await fake.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  await waitFor(async () => (await source.listSessions()).find(meta => meta.capabilities.liveDelta));
  const startedAtMs = Date.now();
  fake.peers[0]!.send({ method: "item/completed", params: { threadId: "parent", turnId: "turn", item: {
    type: "commandExecution", id: "shell-call", processId: "process", source: "unifiedExecStartup", status: "inProgress", command: "<command>", startedAtMs,
  } } });
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "parent")?.tasks?.[0]?.status === "running");
  const completedAtMs = Date.now() + 1000;
  await append(file, [{ type: "event_msg", timestamp: new Date(completedAtMs).toISOString(), payload: {
    type: "item_completed", started_at_ms: startedAtMs, completed_at_ms: completedAtMs,
    item: { type: "CommandExecution", id: "shell-call", process_id: "process", source: "unified_exec_startup", status: "failed", exit_code: -1, command: ["pwsh", "-Command", "<command>"], aggregated_output: "<output>" },
  } }]);
  const events = (await source.readEvents("parent", 0, 500)).items;
  const checkTask = async (current: CodexSource) => {
    const tasks = (await current.listSessions()).find(meta => meta.nativeId === "parent")?.tasks;
    assert.equal(tasks?.length, 1);
    assert.equal(tasks?.[0]?.status, "failed");
    assert.equal(tasks?.[0]?.exitCode, -1);
    assert.equal(tasks?.[0]?.toolUseId, "shell-call");
    assert.equal(tasks?.[0]?.startedAt, new Date(startedAtMs).toISOString());
    assert.equal(tasks?.[0]?.endedAt, new Date(completedAtMs).toISOString());
  };
  await checkTask(source);
  assert.ok(events.some(event => event.type === "tool_call_update" && event.taskId === "process" && event.callId === "shell-call" && event.status === "failed"));
  await source.stop();
  const restarted = new CodexSource("test", { ...options, appServerUrls: [] });
  try {
    await restarted.start(() => {});
    await checkTask(restarted);
    assert.deepEqual((await restarted.readEvents("parent", 0, 500)).items, events);
  } finally { await restarted.stop(); }
});

test("Codex observer continues unifiedExec output after startup completion and updates collab agent state", async t => {
  const fake = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "parent", status: { type: "active", activeFlags: [] } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: "parent", status: { type: "active", activeFlags: [] } } } });
  }); await fake.start();
  const root = await mkdtemp(join(tmpdir(), "agenthub-task-observer-"));
  const source = new CodexSource("test", { sessionsDir: join(root, "sessions"), statePath: ":memory:", appServerUrls: [fake.url], appServer: { autoStart: false }, pollMs: 60_000, debug: () => {} });
  const events: HubEvent[] = [];
  t.after(async () => { await source.stop(); await fake.stop(); await rm(root, { recursive: true, force: true }); }); await source.start(event => events.push(event));
  await waitFor(async () => (await source.listSessions()).find(meta => meta.capabilities.liveDelta));
  const send = (method: string, item: Row) => fake.peers[0]!.send({ method, params: { threadId: "parent", turnId: "turn", ...item } });
  const shell = { type: "commandExecution", id: "shell", processId: "process", source: "unifiedExecStartup", status: "inProgress", command: "<command>" };
  send("item/completed", { item: shell }); send("item/commandExecution/outputDelta", { itemId: "shell", delta: "still running" });
  await waitFor(() => events.some(event => event.type === "tool_call_update" && event.outputDelta === "still running"));
  send("item/completed", { item: { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "completed", receiverThreadIds: ["child"], prompt: "<task>", agentsStates: { child: { status: "running", message: null } } } });
  send("item/completed", { item: { type: "subAgentActivity", id: "activity", kind: "completed", agentThreadId: "child", agentPath: "worker" } });
  send("item/completed", { item: { ...shell, status: "completed", exitCode: 0 } });
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === "parent")?.tasks?.filter(task => task.status === "completed").length === 2);
  assert.ok(events.some(event => event.type === "tool_call_update" && event.callId === "spawn" && event.status === "completed" && event.taskId === "child"));
  send("item/commandExecution/outputDelta", { itemId: "shell", delta: "after result" });
  send("item/completed", { item: { type: "agentMessage", id: "marker", text: "<marker>" } });
  await waitFor(() => events.some(event => event.type === "message" && event.itemId === "marker"));
  assert.equal(events.some(event => event.type === "tool_call_update" && event.outputDelta === "after result"), false);
});
