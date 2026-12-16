import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubEvent } from "../src/model/index.ts";
import { promptHookReply as claudeHookReply, transcriptEvents } from "../src/sources/claude/mapping.ts";
import { promptHookReply } from "../src/sources/codex/mapping.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { FakeAppServer, waitFor } from "./codex-support.ts";

const reason = "Subagent model gpt-6.2-sol, reasoning xhigh";
function hook(turnId = "command-turn", id = "user-prompt-submit:0:fixture-hooks.json") {
  return { threadId: "hook-thread", turnId, run: { id, eventName: "userPromptSubmit", executionMode: "sync", status: "blocked",
    entries: [{ kind: "feedback", text: reason }, { kind: "context", text: "private injected policy" }] } };
}

test("native hook mappings expose only the visible blocking reason", () => {
  const claude = { type: "system", subtype: "informational", uuid: "native-id", content: "wrapper and injected context",
    prompt_submit_outcome: { kind: "blocked_by_hook", reason, prompt_kept: false } };
  assert.deepEqual(transcriptEvents(claude), [{ key: "hook:native-id", body: { type: "message", role: "system", text: reason, itemId: "hook:native-id" } }]);
  assert.deepEqual(transcriptEvents({ ...claude, prompt_submit_outcome: undefined, promptSubmitEnding: { ending: { kind: "blocked_by_hook", reason } } }), transcriptEvents(claude));
  const prompt = "First line\n\nOriginal prompt: keep this literal suffix";
  assert.equal(claudeHookReply({ ...claude, content: `UserPromptSubmit operation blocked by hook:\n${reason}\n\nOriginal prompt: ${prompt}` })?.prompt, prompt);
  for (const record of [{ ...claude, subtype: "init" }, { ...claude, prompt_submit_outcome: {} },
    { ...claude, prompt_submit_outcome: { kind: "continue", reason } }, { ...claude, uuid: "" },
    { ...claude, prompt_submit_outcome: { additionalContext: "private injected policy" } }]) assert.deepEqual(transcriptEvents(record), []);

  const params = hook();
  const mapped = promptHookReply(params);
  assert.deepEqual(mapped[0]?.body, { type: "message", role: "system", text: reason, itemId: `hook:${params.turnId}:${params.run.id}` });
  assert.deepEqual(mapped[0]?.aliases, [`message:hook:${params.turnId}:${params.run.id}`]);
  assert.notDeepEqual(promptHookReply(hook("second-turn"))[0]?.body, mapped[0]?.body);
  for (const run of [{ ...params.run, eventName: "preToolUse" }, { ...params.run, executionMode: "async" },
    { ...params.run, status: "completed" }, { ...params.run, entries: [{ kind: "context", text: reason }] }]) assert.deepEqual(promptHookReply({ ...params, run }), []);
  assert.deepEqual(promptHookReply({ ...params, turnId: null }), []);
});

test("a passive Claude hook-only transcript restores its original command and reply once", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-hook-transcript-"));
  const projectsRoot = join(root, "projects"), project = join(projectsRoot, "fixture");
  await mkdir(project, { recursive: true });
  const nativeId = "passive-hook", prompt = "delegate status";
  await writeFile(join(project, `${nativeId}.jsonl`), JSON.stringify({ type: "system", subtype: "informational", sessionId: nativeId,
    uuid: "native-transcript-reply", cwd: root, timestamp: new Date().toISOString(),
    content: `UserPromptSubmit operation blocked by hook:\n${reason}\n\nOriginal prompt: ${prompt}`,
    promptSubmitEnding: { ending: { kind: "blocked_by_hook", reason }, promptKept: false } }) + "\n");
  const options = { homeDir: root, projectsRoot, dataDir: join(root, "data"), spoolPath: join(root, "spool.jsonl"), pollIntervalMs: 60_000 };
  let source = new ClaudeSource("test", options);
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  await source.start(() => {});
  const first = (await source.readEvents(nativeId)).items.filter(event => event.type === "message");
  assert.deepEqual(first.map(event => [event.role, event.text]), [["user", prompt], ["system", reason]]);
  assert.equal((await source.listSessions())[0]?.empty, false);
  assert.equal((await source.listSessions())[0]?.title, prompt);
  await source.stop();
  source = new ClaudeSource("test", options);
  await source.start(() => {});
  assert.deepEqual((await source.readEvents(nativeId)).items.filter(event => event.type === "message"), first);
});

test("Codex hook replies survive duplicate notifications, late completion and restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-hook-feedback-"));
  const sessions = join(root, "sessions"), file = join(sessions, "rollout.jsonl");
  await mkdir(sessions);
  const line = (type: string, payload: unknown) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n";
  await writeFile(file, line("session_meta", { id: "hook-thread", cwd: root }));
  const server = new FakeAppServer((message, peer) => {
    if (message.method === "initialize") peer.send({ id: message.id, result: {} });
    if (message.method === "thread/list") peer.send({ id: message.id, result: { data: [{ id: "hook-thread", cwd: root, status: { type: "active" } }], nextCursor: null } });
    if (message.method === "thread/resume") peer.send({ id: message.id, result: { thread: { id: "hook-thread", cwd: root, status: { type: "active" } } } });
  });
  await server.start();
  const options = { sessionsDir: sessions, statePath: join(root, "state.sqlite"), appServerUrls: [server.url], appServer: { autoStart: false }, pollMs: 10 };
  let source = new CodexSource("test", options);
  t.after(async () => { await source.stop(); await server.stop(); await rm(root, { recursive: true, force: true }); });
  const emitted: HubEvent[] = [];
  await source.start(event => emitted.push(event));
  const peer = await waitFor(() => server.peers[0]);
  await waitFor(() => peer.received.some(message => message.method === "thread/resume"));
  const params = hook();
  peer.send({ method: "hook/completed", params });
  peer.send({ method: "hook/completed", params });
  await waitFor(() => emitted.some(event => event.type === "message" && event.itemId?.startsWith("hook:")));
  assert.equal(emitted.filter(event => event.type === "message").length, 1);
  peer.send({ method: "turn/completed", params: { threadId: "hook-thread", turn: { id: "command-turn", status: "completed", items: [] } } });
  peer.send({ method: "hook/completed", params: hook("second-turn") });
  await waitFor(async () => (await source.readEvents("hook-thread")).items.filter(event => event.type === "message").length === 2);
  const first = (await source.readEvents("hook-thread")).items.filter(event => event.type === "message");
  assert.equal(first.length, 2);
  assert.ok(first.every(event => event.role === "system" && event.text === reason && !event.injected));
  await source.stop();
  source = new CodexSource("test", options);
  await source.start(() => {});
  assert.deepEqual((await source.readEvents("hook-thread")).items.filter(event => event.type === "message"), first);
});
