import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { appendFile, mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ClaudeControl, claudeTurnResult, resultContextWindow } from "../src/sources/claude/control.ts";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import type { HubEvent, SessionMeta } from "../src/model/index.ts";
import { waitFor } from "./codex-support.ts";
import { claudeInput } from "../src/core/inputs.ts";
import { HubStore } from "../src/core/store.ts";
import { JobRunner } from "../src/core/jobs.ts";

const fake = `
import { createInterface } from "node:readline";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const id = args[args.indexOf(args.includes("--resume") ? "--resume" : "--session-id") + 1];
const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
if (id === "code-mode" && settings.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE !== "1") {
  process.stderr.write("Failed to resume session: This session was started in Code Mode (experimental), which is off in this run");
  process.exit(1);
}
const send = message => process.stdout.write(JSON.stringify(message) + "\\n");
const queuedInputs = new Set();
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  appendFileSync(join(process.cwd(), "received.jsonl"), line + "\\n");
  if (message.type === "control_request") {
    if (message.request.subtype === "cancel_async_message") {
      send({ type: "control_response", response: { subtype: "success", request_id: message.request_id,
        response: { cancelled: queuedInputs.delete(message.request.message_uuid) } } });
      return;
    }
    if (message.request.subtype === "rewind_files") {
      const known = message.request.user_message_id === "11111111-2222-4333-8444-555555555555";
      send({ type: "control_response", response: known
        ? { subtype: "success", request_id: message.request_id, response: message.request.dry_run ? { canRewind: true, filesChanged: [join(process.cwd(), "a.txt")], insertions: 1, deletions: 2 } : { canRewind: true, skippedLinks: 0 } }
        : { subtype: "error", request_id: message.request_id, error: "No file checkpoint found for this message." } });
      return;
    }
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: message.request.subtype === "get_usage" ? { rate_limits: { five_hour: { utilization: 56, resets_at: "2026-12-07T17:40:00+00:00" } } } : {} } });
    if (message.request.subtype === "interrupt") send({ type: "result", subtype: "success", is_error: false, result: "interrupted" });
  } else if (message.type === "control_response") {
    send({ type: "result", subtype: "success", is_error: false, result: message.response.response.behavior });
  } else if (message.type === "user") {
    const text = message.message.content;
    if (text === "delegate status") {
      const base = { type: "system", hook_id: "native-hook", hook_event: "UserPromptSubmit" };
      send({ type: "command_lifecycle", state: "started", command_uuid: message.uuid });
      send({ ...base, subtype: "hook_started" });
      send({ ...base, subtype: "hook_response", stdout: JSON.stringify({ decision: "block", reason: "Delegate mode is on", hookSpecificOutput: { additionalContext: "private policy" } }), outcome: "success", exit_code: 0 });
      send({ type: "system", subtype: "init" });
      const project = join(process.cwd(), "projects", "fixture");
      mkdirSync(project, { recursive: true });
      appendFileSync(join(project, id + ".jsonl"), JSON.stringify({ type: "system", subtype: "informational", uuid: "native-reply", sessionId: id,
        timestamp: new Date().toISOString(), content: "UserPromptSubmit operation blocked by hook:\\nDelegate mode is on\\n\\nOriginal prompt: delegate status",
        promptSubmitEnding: { ending: { kind: "blocked_by_hook", reason: "Delegate mode is on" }, promptKept: false } }) + "\\n");
      setTimeout(() => {
        send({ type: "system", subtype: "informational", uuid: "native-reply", prompt_submit_outcome: { kind: "blocked_by_hook", prompt_kept: false, reason: "Delegate mode is on" } });
        send({ type: "result", subtype: "success", is_error: false, user_message_uuids: [message.uuid], result: "UserPromptSubmit operation blocked by hook" });
        send({ type: "command_lifecycle", state: "completed", command_uuid: message.uuid });
      }, 75);
      return;
    }
    if (message.priority) {
      if (text !== "consume immediately") queuedInputs.add(message.uuid);
      return;
    }
    if (typeof text === "string" && (text === "/compact" || text.startsWith("/compact "))) {
      send({ type: "system", subtype: "status", status: "compacting" });
      return;
    }
    if (text === "hold") return;
    if (text === "exit") { process.exit(1); return; }
    if (text === "permission") {
      const data = { type: "control_request", request_id: "permission-1", request: { subtype: "can_use_tool", tool_name: "Write", display_name: "Write", input: { file_path: "probe.txt", content: "ok" }, description: "probe.txt", tool_use_id: "toolu-1" } };
      const line = JSON.stringify(data) + "\\n";
      process.stdout.write(line.slice(0, 27)); setTimeout(() => process.stdout.write(line.slice(27)), 5); return;
    }
    if (text === "ask") {
      send({ type: "control_request", request_id: "ask-1", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", display_name: "AskUserQuestion", tool_use_id: "toolu-ask", input: { questions: [
        { question: "Which name?", header: "Name", multiSelect: false, options: [{ label: "Switchboard", description: "routes calls" }, { label: "Conductor" }] },
        { question: "Which targets?", header: "Targets", multiSelect: true, options: [{ label: "Codex" }, { label: "Claude" }] },
      ] } } });
      return;
    }
    if (text === "error") { send({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["synthetic failure"] }); return; }
    if (text === "quota") { send({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["usage limit exceeded"] }); return; }
    if (text === "transient") { send({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["overloaded"], api_error_status: 503 }); return; }
    if (text === "usage") { send({ type: "system", subtype: "init", model: "claude-test-5" }); send({ type: "result", subtype: "success", is_error: false, session_id: id, result: text, modelUsage: { "claude-mini": { inputTokens: 900, contextWindow: 200000 }, "claude-test-5": { inputTokens: 10, cacheReadInputTokens: 50, contextWindow: 1000000 } } }); return; }
    send({ type: "result", subtype: "success", is_error: false, session_id: id, result: text });
  }
});
`;

async function setup(t: TestContext, idleMinutes = 30) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-control-"));
  const script = join(root, "fake-cli.mjs"); await writeFile(script, fake);
  const launches: string[][] = [], envs: Record<string, string>[] = [], children: ChildProcessWithoutNullStreams[] = [];
  const transcripts = new Map<string, string>();
  const forks: { id: string; path: string; cwd: string; settings?: unknown }[] = [];
  const launch = (args: string[], cwd: string, env: Record<string, string> = {}) => {
    launches.push(args); envs.push(env);
    const child = spawn(process.execPath, [script, ...args], { cwd, stdio: "pipe", windowsHide: true });
    children.push(child); return child;
  };
  const statuses: Array<{ status: string; compactError?: string }> = [];
  const hookReplies: Array<{ id: string; text: string; input?: { uuid: string; content: unknown } }> = [];
  const control = new ClaudeControl({ launch, idleMinutes, lookup: id => transcripts.has(id) ? ({ cwd: root, status: "idle", transcriptPath: transcripts.get(id) }) : undefined,
    forked: (id, path, cwd, settings) => { forks.push({ id, path, cwd, settings }); }, hookReply: (_id, reply, input) => hookReplies.push({ ...reply, input }), changed: (_id, _request, status, compactError) => statuses.push({ status, compactError }) });
  t.after(async () => {
    await control.stop();
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => { child.once("close", () => resolve()); child.kill(); })));
    await rm(root, { recursive: true, force: true });
  });
  const messages = async (): Promise<Record<string, any>[]> => (await readFile(join(root, "received.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { root, launch, launches, envs, children, control, messages, statuses, transcripts, forks, hookReplies };
}

const backgroundProtocol: Record<"shell" | "agent", { launch: Record<string, unknown>[]; completion: Record<string, unknown>[]; turn: Record<string, unknown>[]; progress?: Record<string, unknown>[] }> = JSON.parse(await readFile(new URL("./fixtures/claude/background-protocol.json", import.meta.url), "utf8"));
function emitProtocol(child: ChildProcessWithoutNullStreams, messages: Record<string, unknown>[]): void {
  child.stdout.emit("data", messages.map(message => JSON.stringify(message)).join("\n") + "\n");
}

test("Claude DeepSeek profile merges settings once, persists in metadata and resumes without account limits", async t => {
  const f = await setup(t);
  const settingsFile = join(f.root, "deepseek-settings.json");
  await writeFile(settingsFile, JSON.stringify({
    env: { ANTHROPIC_BASE_URL: "https://deepseek.invalid", ANTHROPIC_AUTH_TOKEN: "fake-test-key", AGENTHUB_CLAUDE_SPOOL: "profile-spool", CLAUDE_CODE_EFFORT_LEVEL: "high" },
    permissions: { allow: ["Read"] },
  }));
  const source = new ClaudeSource("test", { homeDir: f.root, projectsRoot: join(f.root, "projects"), dataDir: join(f.root, "data"),
    spoolPath: join(f.root, "hooks.jsonl"), deepseekSettingsFile: settingsFile, launch: f.launch, pollIntervalMs: 60_000 });
  await source.start(() => {});
  t.after(() => source.stop());

  const first = await source.control.start({ cwd: f.root, prompt: "profile turn", profile: "deepseek" });
  assert.equal((await first.done).finalText, "profile turn");
  const meta = (await source.listSessions()).find(session => session.nativeId === first.nativeId)!;
  assert.equal(meta.controlSettings?.profile, "deepseek");

  const args = f.launches[0]!;
  assert.equal(args.filter(value => value === "--settings").length, 1);
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
  assert.deepEqual(settings.permissions, { allow: ["Read"] });
  assert.equal(settings.env.ANTHROPIC_BASE_URL, "https://deepseek.invalid");
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, "fake-test-key");
  assert.equal(settings.env.AGENTHUB_CLAUDE_SPOOL, process.platform === "win32" ? "NUL" : "/dev/null");
  assert.equal(settings.env.WHEELHOUSE_CLAUDE_SPOOL, settings.env.AGENTHUB_CLAUDE_SPOOL);
  assert.equal(settings.env.AGENT_HUB_CLAUDE_SPOOL, settings.env.AGENTHUB_CLAUDE_SPOOL);
  assert.equal(settings.env.CLAUDE_CODE_EFFORT_LEVEL, "high");
  assert.equal((await f.messages()).some(message => message.type === "control_request" && message.request.subtype === "get_usage"), false);

  const changed = await source.control.send(first.nativeId, "explicit effort", { effort: "low" });
  assert.equal((await changed.done).finalText, "explicit effort");
  assert.equal(f.launches.length, 2);
  const changedArgs = f.launches[1]!;
  const changedSettings = JSON.parse(changedArgs[changedArgs.indexOf("--settings") + 1]!);
  assert.equal(changedArgs[changedArgs.indexOf("--effort") + 1], "low");
  assert.equal(changedSettings.env.CLAUDE_CODE_EFFORT_LEVEL, "low");

  await source.control.close(first.nativeId);
  await waitFor(() => f.children[1]!.exitCode !== null || f.children[1]!.signalCode !== null);
  await source.stop();
  const resumedControl = new ClaudeControl({ launch: f.launch, deepseekSettingsFile: settingsFile, lookup: () => meta });
  t.after(() => resumedControl.stop());
  const resumed = await resumedControl.send(first.nativeId, "resumed profile turn");
  assert.equal((await resumed.done).finalText, "resumed profile turn");
  const resumedArgs = f.launches[2]!;
  assert.equal(resumedArgs[resumedArgs.indexOf("--resume") + 1], first.nativeId);
  assert.equal(resumedArgs.filter(value => value === "--settings").length, 1);
  assert.equal(JSON.parse(resumedArgs[resumedArgs.indexOf("--settings") + 1]!).env.ANTHROPIC_AUTH_TOKEN, "fake-test-key");
});

test("Claude DeepSeek profile with missing settings fails unavailable before launch", async t => {
  const f = await setup(t);
  const missingFile = join(f.root, "missing-settings.json");
  const control = new ClaudeControl({ launch: f.launch, deepseekSettingsFile: missingFile });
  t.after(() => control.stop());
  const unavailable = {
    code: "unavailable", message: "DeepSeek profile is not configured; run sync-agent-config.ps1 in agent-config",
  };
  await assert.rejects(control.start({ cwd: f.root, prompt: "must not fall back", profile: "deepseek" }), unavailable);
  await writeFile(missingFile, "{invalid settings contents}");
  await assert.rejects(control.start({ cwd: f.root, prompt: "must not fall back", profile: "deepseek" }), unavailable);
  assert.equal(f.launches.length, 0);
});

test("Claude exposes the native prompt-hook reason and preserves the blocked command input", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "delegate status" });
  assert.deepEqual(await turn.done, { outcome: "completed", finalText: "Delegate mode is on" });
  assert.ok(f.launches[0]?.includes("--include-hook-events"));
  const input = (await f.messages()).find(message => message.type === "user")!;
  assert.deepEqual(f.hookReplies, [{ id: "native-reply", text: "Delegate mode is on", input: { uuid: input.uuid, content: "delegate status" } }]);
  assert.equal(f.control.status(turn.nativeId), "idle");
});

test("Claude source stores a blocked command and hook reply once across transcript replay and restart", async t => {
  const f = await setup(t);
  const projectsRoot = join(f.root, "projects"), project = join(projectsRoot, "fixture");
  await mkdir(project, { recursive: true });
  const options = { homeDir: f.root, projectsRoot, dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch, pollIntervalMs: 10 };
  let source = new ClaudeSource("test", options);
  t.after(() => source.stop());
  await source.start(() => {});
  const turn = await source.control.start({ cwd: f.root, prompt: "delegate status" });
  await turn.done;
  const history = await waitFor(async () => {
    const page = await source.readEvents(turn.nativeId);
    return page.items.some(event => event.type === "message" && event.itemId === "hook:native-reply") ? page : undefined;
  });
  const messages = history.items.filter(event => event.type === "message");
  assert.deepEqual(messages.map(event => [event.role, event.text]), [["user", "delegate status"], ["system", "Delegate mode is on"]]);
  assert.equal(messages[1]?.injected, undefined);
  assert.equal(JSON.stringify(history).includes("private policy"), false);
  const original = (await f.messages()).find(message => message.type === "user")!;
  const at = new Date().toISOString();
  await writeFile(join(project, `${turn.nativeId}.jsonl`), [
    { type: "user", sessionId: turn.nativeId, uuid: original.uuid, timestamp: at, message: { role: "user", content: "delegate status" } },
    { type: "system", subtype: "informational", sessionId: turn.nativeId, uuid: "native-reply", timestamp: at,
      promptSubmitEnding: { ending: { kind: "blocked_by_hook", reason: "Delegate mode is on" }, promptKept: false } },
  ].map(value => JSON.stringify(value)).join("\n") + "\n");
  await source.stop();
  source = new ClaudeSource("test", options);
  await source.start(() => {});
  const restored = (await source.readEvents(turn.nativeId)).items.filter(event => event.type === "message");
  assert.deepEqual(restored, messages);
  await source.stop();
});

test("Claude correlates a blocked queued command whose result omits message UUIDs", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const queued = await f.control.steer(turn.nativeId, "handled by prompt hook", undefined, undefined, "later");
  const initial = await waitFor(async () => (await f.messages()).find(message => message.type === "user"));
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [initial.uuid], result: "original response" },
    { type: "command_lifecycle", command_uuid: queued.uuid, state: "started" },
    { type: "system", subtype: "hook_started", hook_id: "queued-hook", hook_event: "UserPromptSubmit" },
    { type: "system", subtype: "hook_response", hook_id: "queued-hook", hook_event: "UserPromptSubmit", output: JSON.stringify({ decision: "block", reason: "Delegate mode enabled" }) },
    { type: "system", subtype: "informational", uuid: "queued-reply", prompt_submit_outcome: { kind: "blocked_by_hook", reason: "Delegate mode enabled" } },
    { type: "result", subtype: "success", result: "blocked wrapper" },
    { type: "command_lifecycle", command_uuid: queued.uuid, state: "completed" }]);
  assert.deepEqual(await turn.done, { outcome: "completed", finalText: "Delegate mode enabled" });
  assert.equal(f.hookReplies[0]?.input?.uuid, queued.uuid);
  assert.equal(f.children[0]?.exitCode, null);
  assert.equal(f.launches.length, 1);
});

test("a Claude hook consumes queued input without finishing an unrelated active response", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const queued = await f.control.steer(turn.nativeId, "handled by prompt hook", undefined, undefined, "later");
  let settled = false;
  void turn.done.then(() => { settled = true; });
  emitProtocol(f.children[0]!, [{ type: "command_lifecycle", command_uuid: queued.uuid, state: "started" },
    { type: "system", subtype: "hook_started", hook_id: "busy-hook", hook_event: "UserPromptSubmit" },
    { type: "system", subtype: "hook_response", hook_id: "busy-hook", hook_event: "UserPromptSubmit", stdout: JSON.stringify({ decision: "block", reason: "Delegate mode disabled" }) },
    { type: "system", subtype: "informational", uuid: "busy-reply", prompt_submit_outcome: { kind: "blocked_by_hook", reason: "Delegate mode disabled" } },
    { type: "command_lifecycle", command_uuid: queued.uuid, state: "completed" }]);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(f.control.status(turn.nativeId), "running");
  const initial = await waitFor(async () => (await f.messages()).find(message => message.type === "user"));
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [initial.uuid], result: "original finished" }]);
  assert.deepEqual(await turn.done, { outcome: "completed", finalText: "original finished" });
  assert.equal(f.launches.length, 1);
});

test("Claude settles a consumed hook command from its lifecycle when an earlier failure was the last result", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const queued = await f.control.steer(turn.nativeId, "handled by prompt hook", undefined, undefined, "later");
  const initial = await waitFor(async () => (await f.messages()).find(message => message.type === "user"));
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "error_during_execution", is_error: true, user_message_uuids: [initial.uuid], errors: ["earlier response failed"] },
    { type: "command_lifecycle", command_uuid: queued.uuid, state: "started" },
    { type: "system", subtype: "hook_started", hook_id: "lifecycle-hook", hook_event: "UserPromptSubmit" },
    { type: "system", subtype: "hook_response", hook_id: "lifecycle-hook", hook_event: "UserPromptSubmit", stdout: JSON.stringify({ decision: "block", reason: "Native command handled" }) },
    { type: "system", subtype: "informational", uuid: "lifecycle-reply", prompt_submit_outcome: { kind: "blocked_by_hook", reason: "Native command handled" } },
    { type: "command_lifecycle", command_uuid: queued.uuid, state: "completed" }]);
  assert.deepEqual(await turn.done, { outcome: "completed", finalText: "Native command handled" });
  assert.equal(f.control.status(turn.nativeId), "idle");
  assert.equal(f.children[0]?.exitCode, null);
});

test("Claude steering sends attachments into the active turn and completes its original handle", async t => {
  const f = await setup(t);
  const image = join(f.root, "image.png");
  await writeFile(image, Buffer.from([137, 80, 78, 71]));
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await f.control.steer(turn.nativeId, "Inspect this", [{ type: "image", path: image }, { type: "file", name: "source.ts", path: join(f.root, "source.ts") }]);
  const messages = await waitFor(async () => {
    const inputs = (await f.messages()).filter(message => message.type === "user");
    return inputs.length === 2 ? inputs : undefined;
  });
  const [initial, followup] = messages;
  assert.equal(followup!.priority, "next");
  assert.deepEqual(followup!.origin, { kind: "human" });
  assert.notEqual(followup!.uuid, initial!.uuid);
  assert.deepEqual(followup!.message.content, [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw==" } },
    { type: "text", text: `Inspect this\n@${join(f.root, "source.ts")}` },
  ]);
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: messages.map(message => message.uuid), result: "both handled" }]);
  assert.deepEqual(await turn.done, { outcome: "completed", finalText: "both handled" });
  assert.equal(f.launches.length, 1);
  assert.equal(f.control.status(turn.nativeId), "idle");
});

for (const priority of ["next", "now", "later"] as const) test(`Claude ${priority} input waits for its correlated result across native turns`, async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await f.control.steer(turn.nativeId, "follow-up", undefined, undefined, priority);
  const messages = await waitFor(async () => {
    const inputs = (await f.messages()).filter(message => message.type === "user");
    return inputs.length === 2 ? inputs : undefined;
  });
  assert.equal(messages[1]!.priority, priority);
  let completed = false;
  void turn.done.then(() => { completed = true; });
  emitProtocol(f.children[0]!, [{ type: "result", subtype: priority === "now" ? "error_during_execution" : "success", user_message_uuids: [messages[0]!.uuid], result: "first response" }]);
  await Promise.resolve();
  assert.equal(completed, false);
  assert.equal(f.control.status(turn.nativeId), "running");
  emitProtocol(f.children[0]!, [{ type: "system", subtype: "init" }, { type: "result", subtype: "success", user_message_uuids: [messages[1]!.uuid], result: "follow-up handled" }]);
  assert.deepEqual(await turn.done, { outcome: "completed", finalText: "follow-up handled" });
  assert.equal(f.launches.length, 1);
});

test("Claude steering supports merged results with only the last message UUID", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await f.control.steer(turn.nativeId, "follow-up");
  const followup = await waitFor(async () => (await f.messages()).find(message => message.priority));
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuid: followup.uuid, result: "merged response" }]);
  assert.equal((await turn.done).finalText, "merged response");
});

test("Claude single-UUID results keep deferred input pending when immediate input overtakes it", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await f.control.steer(turn.nativeId, "deferred", undefined, undefined, "later");
  await f.control.steer(turn.nativeId, "immediate", undefined, undefined, "now");
  const inputs = await waitFor(async () => {
    const messages = (await f.messages()).filter(message => message.type === "user");
    return messages.length === 3 ? messages : undefined;
  });
  let completed = false;
  void turn.done.then(() => { completed = true; });
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuid: inputs[2]!.uuid, result: "immediate response" }]);
  await Promise.resolve();
  assert.equal(completed, false);
  emitProtocol(f.children[0]!, [{ type: "system", subtype: "init" }, { type: "result", subtype: "success", user_message_uuid: inputs[1]!.uuid, result: "deferred response" }]);
  assert.equal((await turn.done).finalText, "deferred response");
});

test("Claude bounds pending native input to the result correlation capacity", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  for (let index = 1; index < 64; index++) await f.control.steer(turn.nativeId, `follow-up ${index}`);
  await assert.rejects(f.control.steer(turn.nativeId, "excess input"), { code: "busy" });
  const inputs = await waitFor(async () => {
    const messages = (await f.messages()).filter(message => message.type === "user");
    return messages.length === 64 ? messages : undefined;
  });
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: inputs.map(message => message.uuid), result: "all 64 handled" }]);
  assert.equal((await turn.done).finalText, "all 64 handled");
  const next = await f.control.send(turn.nativeId, "next group");
  assert.equal((await next.done).finalText, "next group");
});

test("Claude steering guards commands, approvals, stale turns and compaction", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await assert.rejects(f.control.steer(turn.nativeId, " "), { code: "invalid" });
  await assert.rejects(f.control.steer(turn.nativeId, "input", undefined, ""), { code: "invalid" });
  await assert.rejects(f.control.steer(turn.nativeId, "input", undefined, "stale-turn"), { code: "busy" });
  for (const command of ["/compact", "! echo hello", "delegate status", " Delegate max 3 ", "delegate fallback self"]) await assert.rejects(f.control.steer(turn.nativeId, command), { code: "invalid" });
  for (const type of ["command", "skill"] as const) {
    await assert.rejects(f.control.steer(turn.nativeId, "inspect", [{ type, name: "inspect", path: join(f.root, "skill.md") }]), { code: "invalid" });
  }
  emitProtocol(f.children[0]!, [{ type: "control_request", request_id: "steer-approval", request: { subtype: "can_use_tool", tool_name: "Write", input: {} } }]);
  await assert.rejects(f.control.steer(turn.nativeId, "input"), { code: "busy" });
  emitProtocol(f.children[0]!, [{ type: "control_cancel_request", request_id: "steer-approval" }, { type: "system", subtype: "status", status: "compacting" }]);
  await assert.rejects(f.control.steer(turn.nativeId, "input"), { code: "busy" });
  await f.control.interrupt(turn.nativeId);
  await turn.done;
  await assert.rejects(f.control.steer(turn.nativeId, "too late"), { code: "not_found" });
  await assert.rejects(f.control.steer("external", "input"), { code: "not_controllable" });
});

test("Claude approval card names the command when the request has no description", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const send = (id: string, request: Record<string, unknown>) => emitProtocol(f.children[0]!, [{ type: "control_request", request_id: id, request: { subtype: "can_use_tool", ...request } }]);
  send("shell", { tool_name: "PowerShell", display_name: "PowerShell", input: { command: "\n  git reset --hard\nsecond line" } });
  send("long", { tool_name: "Bash", input: { command: "x".repeat(200) } });
  send("bare", { tool_name: "Write", input: {} });
  send("reason", { tool_name: "PowerShell", input: { command: "git reset --hard" }, decision_reason: "Guard：危险命令 · Git 破坏性操作（command:git）" });
  send("reason-description", { tool_name: "Write", description: "probe.txt", input: {}, decision_reason: "outside the working directory" });
  const text = (id: string) => f.control.pendingApprovals(turn.nativeId).find(value => value.requestId === id)!.text;
  assert.equal(text("shell"), "PowerShell: git reset --hard");
  assert.equal(text("long"), `Bash: ${"x".repeat(119)}…`);
  assert.equal(text("bare"), "Write");
  assert.equal(text("reason"), "Guard：危险命令 · Git 破坏性操作（command:git） | PowerShell: git reset --hard");
  assert.equal(text("reason-description"), "outside the working directory | probe.txt");
  await f.control.interrupt(turn.nativeId);
  await turn.done;
});

test("Claude steering rechecks the turn after loading an attachment", async t => {
  const f = await setup(t);
  const image = join(f.root, "image.png");
  await writeFile(image, "image");
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const adding = f.control.steer(turn.nativeId, "old turn", [{ type: "image", path: image }]);
  const rejected = assert.rejects(adding, (error: { code?: string }) => error.code === "busy" || error.code === "not_found");
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", result: "done" }]);
  await turn.done;
  const next = await f.control.send(turn.nativeId, "hold");
  await rejected;
  assert.equal((await f.messages()).some(message => message.priority), false);
  await f.control.interrupt(next.nativeId);
  await next.done;
});

test("Claude cancels a later input by its returned UUID while preserving the active turn", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const input = await f.control.steer(turn.nativeId, "queued input", undefined, undefined, "later");
  const inputs = await waitFor(async () => {
    const messages = (await f.messages()).filter(message => message.type === "user");
    return messages.length === 2 ? messages : undefined;
  });
  assert.equal(input.uuid, inputs[1]!.uuid);
  assert.equal(inputs[1]!.priority, "later");
  assert.equal(await f.control.cancelInput(turn.nativeId, input.uuid), true);
  const cancellation = (await f.messages()).find(message => message.request?.subtype === "cancel_async_message");
  assert.deepEqual(cancellation!.request, { subtype: "cancel_async_message", message_uuid: input.uuid });
  assert.equal(f.control.status(turn.nativeId), "running");
  assert.equal(f.control.loaded(turn.nativeId), true);
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", result: "original handled" }]);
  assert.equal((await turn.done).finalText, "original handled");
  assert.equal(await f.control.cancelInput(turn.nativeId, input.uuid), false);
  assert.equal(await f.control.cancelInput("released-session", input.uuid), false);
});

test("Claude retains a consumed input until its own result when native cancellation returns false", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const input = await f.control.steer(turn.nativeId, "consume immediately", undefined, undefined, "later");
  assert.equal(await f.control.cancelInput(turn.nativeId, input.uuid), false);
  const inputs = (await f.messages()).filter(message => message.type === "user");
  let completed = false;
  void turn.done.then(() => { completed = true; });
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [inputs[0]!.uuid], result: "original handled" }]);
  await Promise.resolve();
  assert.equal(completed, false);
  assert.equal(f.control.status(turn.nativeId), "running");
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [input.uuid], result: "consumed input handled" }]);
  assert.equal((await turn.done).finalText, "consumed input handled");
});

test("Claude promotion preserves submitted attachments and the turn result while cancellation is pending", async t => {
  const f = await setup(t);
  const image = join(f.root, "queued.png");
  await writeFile(image, "submitted bytes");
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const input = await f.control.steer(turn.nativeId, "inspect", [{ type: "image", path: image }], undefined, "later");
  const inputs = await waitFor(async () => {
    const users = (await f.messages()).filter(message => message.type === "user");
    return users.length === 2 ? users : undefined;
  });
  await rm(image);
  const promotion = f.control.promoteInput(turn.nativeId, input.uuid);
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [inputs[0]!.uuid], result: "original result" }]);
  const replacement = await promotion;
  assert.equal(replacement.status, "promoted");
  assert.notEqual(replacement.uuid, input.uuid);
  assert.equal(f.control.status(turn.nativeId), "running");
  const wire = await waitFor(async () => (await f.messages()).find(message => message.uuid === replacement.uuid));
  assert.deepEqual(wire.message.content, inputs[1]!.message.content);
  assert.equal(wire.priority, "now");
  assert.deepEqual(await f.control.promoteInput(turn.nativeId, input.uuid), { status: "consumed" });
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [replacement.uuid], result: "expedited result" }]);
  assert.equal((await turn.done).finalText, "expedited result");
});

test("Claude promotion never resends a message the native consumer already took", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const input = await f.control.steer(turn.nativeId, "consume immediately", undefined, undefined, "later");
  assert.deepEqual(await f.control.promoteInput(turn.nativeId, input.uuid), { status: "consumed" });
  const inputs = (await f.messages()).filter(message => message.type === "user");
  assert.equal(inputs.length, 2);
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: inputs.map(message => message.uuid), result: "already handled" }]);
  assert.equal((await turn.done).finalText, "already handled");
});

test("Claude cancelling the last later input releases the saved result and its watchdog", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const input = await f.control.steer(turn.nativeId, "queued input", undefined, undefined, "later");
  const inputs = await waitFor(async () => {
    const messages = (await f.messages()).filter(message => message.type === "user");
    return messages.length === 2 ? messages : undefined;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [inputs[0]!.uuid], result: "original handled" }]);
  assert.equal(await f.control.cancelInput(turn.nativeId, input.uuid), true);
  assert.equal((await turn.done).finalText, "original handled");
  t.mock.timers.tick(120_000);
  t.mock.timers.reset();
  assert.equal(f.control.status(turn.nativeId), "idle");
  assert.equal(f.control.loaded(turn.nativeId), true);
});

test("Claude cancels later input queued during an autonomous turn without a hub turn handle", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hello" });
  await turn.done;
  emitProtocol(f.children[0]!, backgroundProtocol.shell.turn.slice(0, -1));
  const input = await f.control.steer(turn.nativeId, "queued input", undefined, undefined, "later");
  emitProtocol(f.children[0]!, backgroundProtocol.shell.turn.slice(-1));
  assert.equal(f.control.status(turn.nativeId), "running");
  assert.equal(await f.control.cancelInput(turn.nativeId, input.uuid), true);
  assert.equal(f.control.status(turn.nativeId), "idle");
  assert.equal(f.control.loaded(turn.nativeId), true);
});

test("Claude cancellation releases the process so unread native input cannot run afterwards", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await f.control.steer(turn.nativeId, "queued input");
  await waitFor(async () => (await f.messages()).some(message => message.priority));
  await f.control.interrupt(turn.nativeId);
  assert.equal((await turn.done).outcome, "interrupted");
  assert.equal(f.control.loaded(turn.nativeId), false);
  const next = await f.control.send(turn.nativeId, "resumed input");
  assert.equal((await next.done).finalText, "resumed input");
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1]![f.launches[1]!.indexOf("--resume") + 1], turn.nativeId);
});

test("Claude cancelling an approval drains pending native messages and keeps the session idle", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await f.control.steer(turn.nativeId, "queued input");
  emitProtocol(f.children[0]!, [{ type: "control_request", request_id: "pending-input-approval", request: { subtype: "can_use_tool", tool_name: "Write", input: {} } }]);
  await f.control.respond(turn.nativeId, "pending-input-approval", "cancel");
  assert.equal((await turn.done).outcome, "interrupted");
  assert.equal(f.control.loaded(turn.nativeId), false);
  assert.equal(f.control.status(turn.nativeId), "idle");
});

test("Claude steering detects a dropped queued input without completing it from an earlier result", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await f.control.steer(turn.nativeId, "dropped input");
  const inputs = await waitFor(async () => {
    const messages = (await f.messages()).filter(message => message.type === "user");
    return messages.length === 2 ? messages : undefined;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [inputs[0]!.uuid], result: "earlier response" }]);
  t.mock.timers.tick(60_000);
  t.mock.timers.reset();
  const result = await turn.done;
  assert.equal(result.outcome, "failed");
  assert.match(result.error!, /queued input/);
  assert.equal(f.control.loaded(turn.nativeId), false);
});

test("Claude pending input can spend longer than the admission timeout generating its response", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await f.control.steer(turn.nativeId, "long response");
  const inputs = await waitFor(async () => {
    const messages = (await f.messages()).filter(message => message.type === "user");
    return messages.length === 2 ? messages : undefined;
  });
  assert.ok(f.launches[0]!.includes("--include-partial-messages"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  emitProtocol(f.children[0]!, [
    { type: "result", subtype: "success", user_message_uuids: [inputs[0]!.uuid] },
    { type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: null },
  ]);
  t.mock.timers.tick(120_000);
  assert.equal(f.control.loaded(turn.nativeId), true);
  t.mock.timers.reset();
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [inputs[1]!.uuid], result: "long response handled" }]);
  assert.equal((await turn.done).finalText, "long response handled");
});

test("Claude stop clears the pending-input watchdog without publishing a later error", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await f.control.steer(turn.nativeId, "queued input");
  const inputs = await waitFor(async () => {
    const messages = (await f.messages()).filter(message => message.type === "user");
    return messages.length === 2 ? messages : undefined;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [inputs[0]!.uuid] }]);
  await f.control.stop();
  const statuses = structuredClone(f.statuses);
  t.mock.timers.tick(120_000);
  t.mock.timers.reset();
  assert.deepEqual(f.statuses, statuses);
  assert.equal((await turn.done).outcome, "interrupted");
});

test("Claude accepts input during a held autonomous turn and waits for its own response", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hello" });
  await turn.done;
  emitProtocol(f.children[0]!, backgroundProtocol.shell.turn.slice(0, -1));
  await f.control.steer(turn.nativeId, "follow-up");
  const followup = await waitFor(async () => (await f.messages()).find(message => message.priority));
  emitProtocol(f.children[0]!, backgroundProtocol.shell.turn.slice(-1));
  assert.equal(f.control.status(turn.nativeId), "running");
  emitProtocol(f.children[0]!, [{ type: "system", subtype: "init" }, { type: "result", subtype: "success", user_message_uuids: [followup.uuid], result: "follow-up handled" }]);
  assert.equal(f.control.status(turn.nativeId), "idle");
});

for (const kind of ["shell", "agent"] as const) test(`Claude defers idle release for a background ${kind} and restarts idle time after its autonomous result`, async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const child = f.children[0]!;
  const protocol = backgroundProtocol[kind];
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  emitProtocol(child, protocol.launch);
  assert.equal((await turn.done).finalText, "launched");
  t.mock.timers.tick(31 * 60_000);
  assert.equal(f.control.loaded(turn.nativeId), true);
  assert.equal(f.control.status(turn.nativeId), "idle");
  if (protocol.progress) emitProtocol(child, protocol.progress);
  assert.equal(f.control.status(turn.nativeId), "idle", "subagent messages must not start a main turn");
  emitProtocol(child, protocol.completion);
  t.mock.timers.tick(29 * 60_000);
  assert.equal(f.control.loaded(turn.nativeId), true, "completion starts a fresh idle period");
  emitProtocol(child, protocol.turn.slice(0, -1));
  assert.equal(f.control.status(turn.nativeId), "running");
  f.control.configure({ idleMinutes: 30 });
  t.mock.timers.tick(7 * 60 * 60_000);
  assert.equal(f.control.loaded(turn.nativeId), true, "an autonomous turn outlives both idle and task deadlines");
  emitProtocol(child, protocol.turn.slice(-1));
  assert.equal(f.control.status(turn.nativeId), "idle");
  t.mock.timers.tick(30 * 60_000 - 1);
  assert.equal(f.control.loaded(turn.nativeId), true);
  t.mock.timers.tick(1);
  assert.equal(f.control.loaded(turn.nativeId), false);
  t.mock.timers.reset();
});

test("Claude bounds background task retention at six hours despite repeated snapshots and progress", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const child = f.children[0]!;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  emitProtocol(child, backgroundProtocol.agent.launch);
  await turn.done;
  t.mock.timers.tick(5 * 60 * 60_000);
  emitProtocol(child, backgroundProtocol.agent.launch.slice(1, 3));
  emitProtocol(child, backgroundProtocol.agent.progress!);
  f.control.configure({ idleMinutes: 30 });
  t.mock.timers.tick(60 * 60_000 - 1);
  assert.equal(f.control.loaded(turn.nativeId), true);
  t.mock.timers.tick(1);
  assert.equal(f.control.loaded(turn.nativeId), false);
  t.mock.timers.reset();
});

test("Claude retains other background tasks when one completes or fails", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const child = f.children[0]!;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  emitProtocol(child, backgroundProtocol.shell.launch);
  await turn.done;
  emitProtocol(child, [{ type: "system", subtype: "task_started", task_id: "another-task", is_backgrounded: true, task_type: "local_agent" }]);
  emitProtocol(child, backgroundProtocol.shell.completion.slice(0, 2));
  t.mock.timers.tick(31 * 60_000);
  assert.equal(f.control.loaded(turn.nativeId), true);
  emitProtocol(child, [{ type: "system", subtype: "task_notification", task_id: "another-task", status: "failed" }]);
  t.mock.timers.tick(30 * 60_000 - 1);
  assert.equal(f.control.loaded(turn.nativeId), true);
  t.mock.timers.tick(1);
  assert.equal(f.control.loaded(turn.nativeId), false);
  t.mock.timers.reset();
});

for (const kind of ["shell", "agent"] as const) test(`Claude tracks ${kind} launch results and notification XML without system task events`, async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  const child = f.children[0]!;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  emitProtocol(child, backgroundProtocol[kind].launch.filter(message => message.type !== "system"));
  await turn.done;
  t.mock.timers.tick(31 * 60_000);
  assert.equal(f.control.loaded(turn.nativeId), true);
  emitProtocol(child, [{ type: "user", message: { role: "user", content: `<task-notification><task-id>${kind}-task</task-id><status>completed</status></task-notification>` } }]);
  t.mock.timers.tick(30 * 60_000);
  assert.equal(f.control.loaded(turn.nativeId), false);
  t.mock.timers.reset();
});

test("Claude rewind keeps background tasks held while explicit restart, close and stop release them", async t => {
  const f = await setup(t);
  const first = await f.control.start({ cwd: f.root, prompt: "hold" });
  emitProtocol(f.children[0]!, backgroundProtocol.shell.launch);
  await first.done;
  await f.control.action(first.nativeId, "rewind", { userMessageId: "11111111-2222-4333-8444-555555555555", dryRun: true });
  assert.equal(f.control.loaded(first.nativeId), true);
  assert.equal(f.launches.length, 1);
  const restarted = await f.control.send(first.nativeId, "changed settings", { model: "haiku", permissionMode: "plan" });
  assert.equal((await restarted.done).finalText, "changed settings");
  assert.equal(f.launches.length, 2);
  f.control.configure({ idleMinutes: 0.001 });
  await waitFor(() => !f.control.loaded(first.nativeId));
  f.control.configure({ idleMinutes: 30 });
  const resumed = await f.control.send(first.nativeId, "hold");
  emitProtocol(f.children[2]!, backgroundProtocol.agent.launch);
  await resumed.done;
  await f.control.close(first.nativeId);
  assert.equal(f.control.loaded(first.nativeId), false);
  const last = await f.control.send(first.nativeId, "hold");
  emitProtocol(f.children[3]!, backgroundProtocol.shell.launch);
  await last.done;
  await f.control.stop();
  assert.equal(f.control.loaded(first.nativeId), false);
  assert.equal(f.control.owns(first.nativeId), false);
});

test("Claude autonomous failures and process exits update status and preserve interrupt and close", async t => {
  const f = await setup(t);
  const first = await f.control.start({ cwd: f.root, prompt: "hello" });
  await first.done;
  const child = f.children[0]!;
  emitProtocol(child, backgroundProtocol.shell.turn.slice(0, -1));
  await assert.rejects(f.control.action(first.nativeId, "rewind", { userMessageId: "11111111-2222-4333-8444-555555555555" }), { code: "busy" });
  emitProtocol(child, [{ type: "result", subtype: "error_during_execution", is_error: true, errors: ["autonomous failure"], origin: { kind: "task-notification" } }]);
  assert.equal(f.control.status(first.nativeId), "error");
  emitProtocol(child, backgroundProtocol.shell.turn.slice(0, -1));
  await f.control.interrupt(first.nativeId);
  await waitFor(() => f.control.status(first.nativeId) === "idle");
  emitProtocol(child, backgroundProtocol.shell.turn.slice(0, -1));
  child.kill();
  await waitFor(() => f.control.status(first.nativeId) === "error");
  const second = await f.control.send(first.nativeId, "hello again");
  assert.equal((await second.done).finalText, "hello again");
  emitProtocol(f.children[1]!, backgroundProtocol.shell.turn.slice(0, -1));
  await f.control.close(first.nativeId);
  assert.equal(f.control.loaded(first.nativeId), false);
});

for (const autonomousFirst of [false, true]) test(`Claude keeps follow-up results separate when the autonomous init arrives ${autonomousFirst ? "before" : "after"} the send`, async t => {
  const f = await setup(t);
  const first = await f.control.start({ cwd: f.root, prompt: "hello" });
  await first.done;
  const child = f.children[0]!;
  const { turn } = backgroundProtocol.shell;
  if (autonomousFirst) emitProtocol(child, turn.slice(0, -1));
  const next = await f.control.send(first.nativeId, "hold");
  let settled = false;
  void next.done.then(() => { settled = true; });
  emitProtocol(child, autonomousFirst ? turn.slice(-1) : turn);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(f.control.status(first.nativeId), "running");
  emitProtocol(child, [{ type: "system", subtype: "init" }, { type: "result", subtype: "success", is_error: false, result: "follow-up result" }]);
  assert.equal((await next.done).finalText, "follow-up result");
});

test("Claude correlated user results complete when an autonomous turn absorbs the prompt", async t => {
  const f = await setup(t);
  const first = await f.control.start({ cwd: f.root, prompt: "hello" });
  await first.done;
  emitProtocol(f.children[0]!, backgroundProtocol.shell.turn.slice(0, -1));
  const next = await f.control.send(first.nativeId, "hold");
  const input = await waitFor(async () => (await f.messages()).find(message => message.type === "user" && message.message.content === "hold"));
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", origin: { kind: "task-notification" }, user_message_uuids: [input.uuid], result: "absorbed prompt handled" }]);
  assert.equal((await next.done).finalText, "absorbed prompt handled");
  assert.equal(f.control.status(first.nativeId), "idle");
});

test("Claude autonomous results preserve the confirmation required by a queued compact command", async t => {
  const f = await setup(t);
  const first = await f.control.start({ cwd: f.root, prompt: "hello" });
  await first.done;
  const next = await f.control.send(first.nativeId, "/compact");
  await waitFor(() => f.control.status(first.nativeId) === "compacting");
  emitProtocol(f.children[0]!, backgroundProtocol.shell.turn);
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", is_error: false, result: "", local_command: "compact" }]);
  assert.equal((await next.done).outcome, "failed", "an autonomous result cannot confirm the queued compact command");
});

test("Claude forwards hub follow-ups during autonomous turns and completes only their own jobs", async t => {
  t.after(async () => { await jobs.stop(); await source.stop(); store.close(); });
  const f = await setup(t);
  const source = new ClaudeSource("test", { homeDir: f.root, projectsRoot: join(f.root, "projects"), dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch, pollIntervalMs: 60_000 });
  const store = new HubStore(":memory:", [source]);
  const jobs = new JobRunner(store, { machine: "test" });
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  jobs.start();
  const first = await jobs.dispatchChecked({ kind: "claude", cwd: f.root, prompt: "hello" });
  await waitFor(() => jobs.get(first.id).state === "completed");
  const sessionId = jobs.get(first.id).sessionId!;
  emitProtocol(f.children[0]!, backgroundProtocol.shell.turn.slice(0, -1));
  await waitFor(() => store.sessions.get(sessionId)?.status === "running");
  const next = await jobs.dispatchChecked({ sessionId, prompt: "follow-up" });
  const forwarded = await waitFor(() => jobs.get(next.id).forwardedInput?.uuid);
  const input = await waitFor(async () => (await f.messages()).find(message => message.uuid === forwarded));
  assert.equal(input.priority, "later");
  assert.equal(jobs.get(next.id).state, "running");
  emitProtocol(f.children[0]!, backgroundProtocol.shell.turn.slice(-1));
  assert.equal(jobs.get(next.id).state, "running");
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [forwarded], result: "follow-up reply" }]);
  await waitFor(() => jobs.get(next.id).state === "completed");
  assert.equal(jobs.get(next.id).finalText, "follow-up reply");
  assert.equal(jobs.get(first.id).finalText, "hello");
  assert.equal(f.launches.length, 1);
});

for (const immediate of [false, true]) test(`Claude source and jobs correlate ${immediate ? "immediate" : "normal"} follow-ups across native responses`, async t => {
  t.after(async () => { await jobs.stop(); await source.stop(); store.close(); });
  const f = await setup(t);
  const source = new ClaudeSource("test", { homeDir: f.root, projectsRoot: join(f.root, "projects"), dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch, pollIntervalMs: 60_000 });
  const store = new HubStore(":memory:", [source]);
  const jobs = new JobRunner(store, { machine: "test" });
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  jobs.start();
  const first = await jobs.dispatchChecked({ kind: "claude", cwd: f.root, prompt: "hold" });
  const leader = await waitFor(() => {
    const job = jobs.get(first.id);
    return job.sessionId && store.sessions.has(job.sessionId) ? job : undefined;
  });
  const followup = await jobs.dispatchChecked({ sessionId: leader.sessionId, prompt: "follow-up", ...(immediate ? { interrupt: true } : {}) });
  await waitFor(() => jobs.get(followup.id).mergedInto === first.id);
  const inputs = await waitFor(async () => {
    const messages = (await f.messages()).filter(message => message.type === "user");
    return messages.length === 2 ? messages : undefined;
  });
  assert.equal(inputs[1]!.priority, immediate ? "now" : "later");
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [inputs[0]!.uuid], result: "first only" }]);
  await Promise.resolve();
  assert.equal(jobs.get(first.id).state, "running");
  assert.equal(jobs.get(followup.id).state, "running");
  emitProtocol(f.children[0]!, [{ type: "system", subtype: "init" }, { type: "result", subtype: "success", user_message_uuids: [inputs[1]!.uuid], result: "all handled" }]);
  await waitFor(() => jobs.get(followup.id).state === "completed");
  assert.equal(jobs.get(first.id).state, "completed");
  assert.equal(jobs.get(followup.id).finalText, "all handled");
  assert.equal(jobs.get(first.id).finalText, "all handled");
  assert.equal(f.launches.length, 1);
  assert.equal((await f.messages()).some(message => message.request?.subtype === "interrupt"), false);
});

test("Claude jobs merged into one native turn are all marked consumed when it starts", async t => {
  t.after(async () => { await jobs.stop(); await source.stop(); store.close(); });
  const f = await setup(t);
  const source = new ClaudeSource("test", { homeDir: f.root, projectsRoot: join(f.root, "projects"), dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch, pollIntervalMs: 60_000 });
  const store = new HubStore(":memory:", [source]);
  const jobs = new JobRunner(store, { machine: "test" });
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  jobs.start();
  const first = await jobs.dispatchChecked({ kind: "claude", cwd: f.root, prompt: "hold" });
  const sessionId = await waitFor(() => {
    const id = jobs.get(first.id).sessionId;
    return id && store.sessions.has(id) ? id : undefined;
  });
  const queued: string[] = [];
  for (const prompt of ["one", "two", "three"]) queued.push((await jobs.dispatchChecked({ sessionId, prompt })).id);
  const uuids = await waitFor(() => {
    const ids = queued.map(id => jobs.get(id).forwardedInput?.uuid);
    return ids.every(Boolean) ? ids : undefined;
  });
  const consumed = () => queued.map(id => !!jobs.get(id).forwardedInput?.consumed);
  assert.deepEqual(consumed(), [false, false, false]);
  emitProtocol(f.children[0]!, uuids.slice(0, 2).map(command_uuid => ({ type: "command_lifecycle", state: "started", command_uuid })));
  await waitFor(() => consumed()[1]);
  assert.deepEqual(consumed(), [true, true, false]);
  assert.equal(jobs.get(queued[0]!).state, "running");
  await assert.rejects(jobs.unqueue(queued[0]!), { code: "input_consumed" });
  assert.equal((await f.messages()).some(message => message.request?.subtype === "cancel_async_message"), false, "a consumed batch is never cancelled");
});

for (const consumed of [false, true]) test(`Claude jobs recall ${consumed ? "reports consumed native input" : "returns native queued input after the earlier result"}`, async t => {
  t.after(async () => { await jobs.stop(); await source.stop(); store.close(); });
  const f = await setup(t);
  const source = new ClaudeSource("test", { homeDir: f.root, projectsRoot: join(f.root, "projects"), dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch, pollIntervalMs: 60_000 });
  const store = new HubStore(":memory:", [source]);
  const jobs = new JobRunner(store, { machine: "test" });
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  jobs.start();
  const first = await jobs.dispatchChecked({ kind: "claude", cwd: f.root, prompt: "hold" });
  const sessionId = await waitFor(() => {
    const id = jobs.get(first.id).sessionId;
    return id && store.sessions.has(id) ? id : undefined;
  });
  const prompt = consumed ? "consume immediately" : "queued input";
  const next = await jobs.dispatchChecked({ sessionId, prompt });
  const uuid = await waitFor(() => jobs.get(next.id).forwardedInput?.uuid);
  const inputs = await waitFor(async () => {
    const messages = (await f.messages()).filter(message => message.type === "user");
    return messages.length === 2 ? messages : undefined;
  });
  emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [inputs[0]!.uuid], result: "earlier result" }]);
  assert.equal(jobs.get(first.id).state, "running");
  if (consumed) {
    await assert.rejects(jobs.unqueue(next.id), { code: "input_consumed" });
    assert.equal(jobs.get(next.id).state, "running");
    assert.equal(jobs.get(next.id).forwardedInput?.consumed, true);
    emitProtocol(f.children[0]!, [{ type: "result", subtype: "success", user_message_uuids: [uuid], result: "consumed input handled" }]);
    await waitFor(() => jobs.get(next.id).state === "completed");
  } else {
    const recalled = await jobs.unqueue(next.id);
    assert.equal(recalled.prompt, prompt);
    assert.equal(recalled.state, "cancelled");
    assert.equal(recalled.mergedInto, undefined);
  }
  await waitFor(() => jobs.get(first.id).state === "completed");
  assert.equal(jobs.get(next.id).state, consumed ? "completed" : "cancelled");
  assert.equal((await f.messages()).some(message => message.request?.subtype === "interrupt"), false);
  assert.equal(f.launches.length, 1);
});

const rewindIds = {
  previous: "aaaaaaaa-2222-4333-8444-555555555555",
  assistant: "bbbbbbbb-2222-4333-8444-555555555555",
  checkpoint: "11111111-2222-4333-8444-555555555555",
  noFiles: "22222222-2222-4333-8444-555555555555",
  noCheckpoint: "33333333-2222-4333-8444-555555555555",
  later: "cccccccc-2222-4333-8444-555555555555",
};

async function addRewindTranscript(f: Awaited<ReturnType<typeof setup>>, nativeId: string): Promise<string> {
  const path = join(f.root, `${nativeId}.jsonl`);
  const records = [
    { type: "user", uuid: rewindIds.previous, parentUuid: null, sessionId: nativeId, cwd: f.root, timestamp: "2026-12-02T10:00:00.000Z", message: { role: "user", content: "previous prompt" } },
    { type: "assistant", uuid: rewindIds.assistant, parentUuid: rewindIds.previous, sessionId: nativeId, timestamp: "2026-12-02T10:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "previous reply" }], stop_reason: "end_turn" } },
    { type: "user", uuid: rewindIds.checkpoint, parentUuid: rewindIds.assistant, sessionId: nativeId, timestamp: "2026-12-02T10:00:02.000Z", message: { role: "user", content: "restore checkpoint" } },
    { type: "user", uuid: rewindIds.noFiles, parentUuid: rewindIds.checkpoint, sessionId: nativeId, timestamp: "2026-12-02T10:00:03.000Z", message: { role: "user", content: "rewind without files" } },
    { type: "user", uuid: rewindIds.noCheckpoint, parentUuid: rewindIds.noFiles, sessionId: nativeId, timestamp: "2026-12-02T10:00:04.000Z", message: { role: "user", content: "rewind without checkpoint" } },
    { type: "assistant", uuid: rewindIds.later, parentUuid: rewindIds.noCheckpoint, sessionId: nativeId, timestamp: "2026-12-02T10:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "later response" }], stop_reason: "end_turn" } },
  ];
  await writeFile(path, records.map(record => JSON.stringify(record)).join("\n") + "\n");
  f.transcripts.set(nativeId, path);
  return path;
}

test("Claude rewinds files through the rewind_files control request and keeps the session as loaded as it was", async t => {
  const f = await setup(t);
  const checkpoint = "11111111-2222-4333-8444-555555555555";
  const first = await f.control.start({ cwd: f.root, prompt: "hello", model: "sonnet", effort: "high" });
  await first.done;
  const originalPath = await addRewindTranscript(f, first.nativeId);
  const original = await readFile(originalPath, "utf8");
  assert.equal(f.envs[0]!.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING, "true");
  const preview = await f.control.action(first.nativeId, "rewind", { userMessageId: checkpoint, dryRun: true });
  assert.deepEqual(preview, { rewind: { canRewind: true, filesChanged: [join(f.root, "a.txt")], insertions: 1, deletions: 2 } });
  assert.equal(f.control.loaded(first.nativeId), true);
  assert.equal(f.launches.length, 1);
  assert.equal(f.forks.length, 0, "dry run must not create a fork");
  const requests = (await f.messages()).filter(message => message.request?.subtype === "rewind_files");
  assert.deepEqual(requests.map(message => message.request), [{ subtype: "rewind_files", user_message_id: checkpoint, dry_run: true }]);

  const rewound = await f.control.action(first.nativeId, "rewind", { userMessageId: checkpoint });
  assert.ok(rewound.nativeId);
  assert.equal(rewound.rewind.draft, "restore checkpoint");
  assert.equal(rewound.rewind.filesChanged?.length, undefined);
  assert.equal(await readFile(originalPath, "utf8"), original, "the original transcript is left untouched");
  const forkPath = f.forks.find(fork => fork.id === rewound.nativeId)?.path;
  assert.ok(forkPath);
  assert.deepEqual(f.forks.find(fork => fork.id === rewound.nativeId)?.settings, { model: "sonnet", effort: "high" }, "the fork keeps the model, effort and profile of the rewound session");
  const forkRecords = (await readFile(forkPath!, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.ok(forkRecords.some(record => record.uuid === rewindIds.previous));
  assert.ok(forkRecords.some(record => record.uuid === rewindIds.assistant));
  assert.ok(!forkRecords.some(record => record.uuid === rewindIds.checkpoint || record.uuid === rewindIds.later));
  assert.ok(forkRecords.filter(record => record.sessionId).every(record => record.sessionId === rewound.nativeId));
  assert.equal(forkRecords.find(record => record.subtype === "agenthub_rewind")?.rewoundFrom, first.nativeId);

  const withoutCheckpoint = await f.control.action(first.nativeId, "rewind", { userMessageId: rewindIds.noCheckpoint });
  assert.ok(withoutCheckpoint.nativeId, "missing file checkpoints still create a conversation fork");
  assert.equal(withoutCheckpoint.rewind.draft, "rewind without checkpoint");
  const withoutFiles = await f.control.action(first.nativeId, "rewind", { userMessageId: rewindIds.noFiles, dryRun: true });
  assert.equal(withoutFiles.rewind.canRewind, true, "no file changes still allow conversation rewind confirmation");
  assert.deepEqual(withoutFiles.rewind.filesChanged, []);
  const beforeNoFilesFork = f.forks.length;
  const noFilesFork = await f.control.action(first.nativeId, "rewind", { userMessageId: rewindIds.noFiles });
  assert.ok(noFilesFork.nativeId);
  assert.equal(noFilesFork.rewind.draft, "rewind without files");
  assert.equal(f.forks.length, beforeNoFilesFork + 1);

  await assert.rejects(f.control.action(first.nativeId, "rewind", { userMessageId: "not-a-uuid" }), { code: "invalid" });
  await assert.rejects(f.control.action(first.nativeId, "compact"), { code: "invalid" });

  // A closed session is resumed only for the rewind and closed again.
  await f.control.close(first.nativeId);
  const resumedRewind = await f.control.action(first.nativeId, "rewind", { userMessageId: checkpoint });
  assert.ok(resumedRewind.nativeId);
  assert.equal(resumedRewind.rewind.draft, "restore checkpoint");
  assert.equal(f.launches.length, 2);
  assert.ok(f.launches[1]!.includes("--resume"));
  assert.equal(f.envs[1]!.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING, "true");
  assert.equal(f.control.loaded(first.nativeId), false);
  const resumed = await f.control.send(first.nativeId, "after rewind");
  assert.deepEqual(await resumed.done, { outcome: "completed", finalText: "after rewind" });
});

test("Claude refuses to rewind files while a turn runs", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await assert.rejects(f.control.action(turn.nativeId, "rewind", { userMessageId: "11111111-2222-4333-8444-555555555555" }), { code: "busy" });
  await f.control.interrupt(turn.nativeId);
  await turn.done;
});

test("Claude initializes stream-json, starts and follows up on the same process", async t => {
  const f = await setup(t);
  const first = await f.control.start({ cwd: f.root, prompt: "hello", model: "haiku", effort: "low" });
  assert.deepEqual(await first.done, { outcome: "completed", finalText: "hello" });
  assert.equal(f.control.controllable(first.nativeId), true);
  const args = f.launches[0]!;
  assert.deepEqual(args.slice(0, 9), ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio", "--session-id"]);
  assert.ok(args.includes("haiku")); assert.ok(args.includes("low"));
  const second = await f.control.send(first.nativeId, "follow-up");
  assert.deepEqual(await second.done, { outcome: "completed", finalText: "follow-up" });
  assert.equal(f.launches.length, 1);
  const messages = await f.messages();
  assert.equal(messages[0]!.type, "control_request");
  assert.deepEqual(messages[0]!.request, { subtype: "initialize", hooks: {} });
  assert.equal(typeof messages[1]!.uuid, "string");
  assert.deepEqual(messages[1], { type: "user", uuid: messages[1]!.uuid, session_id: first.nativeId, message: { role: "user", content: "hello" }, parent_tool_use_id: null });
});

test("Claude idle exit retains ownership and follow-up respawns with --resume", async t => {
  const f = await setup(t, 0.001);
  const first = await f.control.start({ cwd: f.root, prompt: "first" });
  await first.done;
  await waitFor(() => f.children[0]!.exitCode !== null || f.children[0]!.signalCode !== null);
  assert.equal(f.control.controllable(first.nativeId), true);
  const second = await f.control.send(first.nativeId, "second");
  assert.equal((await second.done).finalText, "second");
  assert.equal(f.launches.length, 2);
  const args = f.launches[1]!;
  assert.equal(args[args.indexOf("--resume") + 1], first.nativeId);
  assert.equal(args.includes("--session-id"), false);
});

test("Claude close releases its child and resumes the same conversation with recorded flags", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "first", model: "sonnet", effort: "high" });
  await turn.done;
  assert.equal(f.control.loaded(turn.nativeId), true);
  await f.control.close(turn.nativeId);
  await waitFor(() => f.children[0]!.exitCode !== null || f.children[0]!.signalCode !== null);
  assert.equal(f.control.loaded(turn.nativeId), false);
  assert.equal(f.control.controllable(turn.nativeId), true);
  await f.control.close(turn.nativeId);
  const resumed = await f.control.send(turn.nativeId, "resumed");
  assert.equal((await resumed.done).finalText, "resumed");
  assert.equal(f.launches.length, 2);
  const args = f.launches[1]!;
  assert.equal(args[args.indexOf("--resume") + 1], turn.nativeId);
  for (const flag of ["sonnet", "high"]) assert.ok(args.includes(flag));
  const running = await f.control.send(turn.nativeId, "hold");
  await f.control.close(turn.nativeId);
  assert.equal((await running.done).outcome, "interrupted");
  assert.equal(f.control.loaded(turn.nativeId), false);
});

test("Claude approvals allow with original input, deny and clear pending metadata", async t => {
  const f = await setup(t);
  const first = await f.control.start({ cwd: f.root, prompt: "permission" });
  await waitFor(() => f.control.pendingApprovals(first.nativeId).length);
  assert.deepEqual(f.control.pendingApprovals(first.nativeId)[0]!.options, ["accept", "decline", "cancel"]);
  assert.equal(f.control.pendingApprovals(first.nativeId)[0]!.text, "probe.txt");
  assert.equal(f.control.pendingApprovals(first.nativeId)[0]!.details, JSON.stringify({ subtype: "can_use_tool", tool_name: "Write", display_name: "Write", input: { file_path: "probe.txt", content: "ok" }, description: "probe.txt", tool_use_id: "toolu-1" }, null, 2));
  await f.control.respond(first.nativeId, "permission-1", "accept");
  assert.equal((await first.done).finalText, "allow");
  assert.equal(f.control.pendingApprovals(first.nativeId).length, 0);
  let messages = await f.messages();
  assert.deepEqual(messages.find(message => message.type === "control_response")?.response, { subtype: "success", request_id: "permission-1", response: { behavior: "allow", updatedInput: { file_path: "probe.txt", content: "ok" } } });
  const second = await f.control.send(first.nativeId, "permission");
  await waitFor(() => f.control.pendingApprovals(first.nativeId).length);
  await assert.rejects(f.control.respond(first.nativeId, "permission-1", "accept_session"), { code: "invalid" });
  await f.control.respond(first.nativeId, "permission-1", "decline");
  assert.equal((await second.done).finalText, "deny");
  messages = await f.messages();
  assert.deepEqual(messages.filter(message => message.type === "control_response").at(-1)?.response.response, { behavior: "deny", message: "Declined by user" });
  await assert.rejects(f.control.respond(first.nativeId, "permission-1", "accept"), { code: "not_found" });
});

test("Claude AskUserQuestion exposes questions and returns answers in updatedInput", async t => {
  const f = await setup(t);
  const first = await f.control.start({ cwd: f.root, prompt: "ask" });
  await waitFor(() => f.control.pendingApprovals(first.nativeId).length);
  const pending = f.control.pendingApprovals(first.nativeId)[0]!;
  assert.equal(pending.text, "Which name?\nWhich targets?");
  assert.deepEqual(pending.questions, [
    { question: "Which name?", header: "Name", options: [{ label: "Switchboard", description: "routes calls" }, { label: "Conductor" }] },
    { question: "Which targets?", header: "Targets", multiSelect: true, options: [{ label: "Codex" }, { label: "Claude" }] },
  ]);
  await assert.rejects(f.control.respond(first.nativeId, "ask-1", "accept"), { code: "invalid" });
  await assert.rejects(f.control.respond(first.nativeId, "ask-1", "accept", { "Which name?": "Conductor" }), { code: "invalid" });
  await f.control.respond(first.nativeId, "ask-1", "accept", { "Which name?": "Conductor", "Which targets?": "Codex, Claude" }, { "Which targets?": "Keep both adapters" });
  assert.equal((await first.done).finalText, "allow");
  const response = (await f.messages()).find(message => message.type === "control_response")?.response.response;
  assert.deepEqual(response.updatedInput.answers, { "Which name?": "Conductor", "Which targets?": "Codex, Claude" });
  assert.deepEqual(response.updatedInput.annotations, { "Which targets?": { notes: "Keep both adapters" } });
  assert.equal(response.updatedInput.questions.length, 2);
  const second = await f.control.send(first.nativeId, "ask");
  await waitFor(() => f.control.pendingApprovals(first.nativeId).length);
  await f.control.respond(first.nativeId, "ask-1", "decline");
  assert.equal((await second.done).finalText, "deny");
  assert.deepEqual((await f.messages()).filter(message => message.type === "control_response").at(-1)?.response.response, { behavior: "deny", message: "User declined to answer the questions" });
});

test("Claude rejects busy and external sessions, interrupts and parses error results", async t => {
  const f = await setup(t);
  await assert.rejects(f.control.send("external", "prompt"), { code: "not_controllable" });
  const turn = await f.control.start({ cwd: f.root, prompt: "hold" });
  await assert.rejects(f.control.send(turn.nativeId, "busy"), { code: "busy" });
  await f.control.interrupt(turn.nativeId);
  assert.equal((await turn.done).outcome, "interrupted");
  await assert.rejects(f.control.interrupt(turn.nativeId), { code: "not_found" });
  assert.ok((await f.messages()).some(message => message.type === "control_request" && message.request.subtype === "interrupt"));
  const failure = await f.control.send(turn.nativeId, "error");
  assert.deepEqual(await failure.done, { outcome: "failed", finalText: undefined, error: "synthetic failure", quota: false, transient: false });
  const quota = await f.control.send(turn.nativeId, "quota");
  assert.equal((await quota.done).quota, true);
  const transient = await f.control.send(turn.nativeId, "transient");
  assert.equal((await transient.done).transient, true);
  // An unexplained process exit is a plain failure; only transient-looking errors are retried.
  const exit = await f.control.send(turn.nativeId, "exit");
  assert.deepEqual([(await exit.done).outcome, (await exit.done).transient], ["failed", false]);
});

test("Claude source upserts controlled sessions and approval events while passive sessions remain read-only", async t => {
  const f = await setup(t);
  const upserts: SessionMeta[] = [], events: HubEvent[] = [];
  const source = new ClaudeSource("test", { projectsRoot: join(f.root, "projects"), dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch, pollIntervalMs: 60_000 });
  t.after(() => source.stop());
  await source.start(event => events.push(event), meta => upserts.push(structuredClone(meta)));
  const turn = await source.control.start({ cwd: f.root, prompt: "permission" });
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === turn.nativeId)?.pendingApprovals?.length);
  const meta = (await source.listSessions()).find(meta => meta.nativeId === turn.nativeId)!;
  assert.equal(meta.capabilities.control, true); assert.equal(meta.status, "waiting_approval");
  assert.equal(meta.loaded, true);
  assert.equal(meta.cwd, f.root);
  assert.deepEqual(source.diagnostics().sessions, [{ sessionId: meta.sessionId, title: "permission", status: "waiting_approval", terminalOpen: false, loaded: true }]);
  assert.ok(events.some(event => event.type === "approval_request" && event.requestId === "permission-1" && event.options?.includes("accept")));
  const approval = events.find(event => event.type === "approval_request" && event.requestId === "permission-1");
  assert.ok(approval?.type === "approval_request");
  assert.equal(approval.details, JSON.stringify({ subtype: "can_use_tool", tool_name: "Write", display_name: "Write", input: { file_path: "probe.txt", content: "ok" }, description: "probe.txt", tool_use_id: "toolu-1" }, null, 2));
  assert.equal(meta.pendingApprovals?.[0]?.details, approval.details);
  await source.control.respond(turn.nativeId, "permission-1", "accept"); await turn.done;
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === turn.nativeId)?.status === "idle");
  assert.ok(upserts.some(meta => meta.pendingApprovals?.length));
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === turn.nativeId)?.pendingApprovals?.length, 0);
  assert.equal(source.diagnostics().sessions[0]?.status, "idle");
  assert.equal(source.diagnostics().sessions[0]?.loaded, true);
  const history = await source.readEvents(turn.nativeId);
  assert.equal(history.items.find(event => event.type === "approval_request")?.details, approval.details);
  await source.control.close(turn.nativeId);
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === turn.nativeId)?.loaded, false);
  assert.deepEqual(source.diagnostics().sessions, []);
  assert.ok(upserts.some(meta => meta.nativeId === turn.nativeId && meta.loaded === false));
  assert.deepEqual(await source.readEvents(turn.nativeId), history);
  await (await source.control.send(turn.nativeId, "after close")).done;
  assert.equal(f.launches.at(-1)![f.launches.at(-1)!.indexOf("--resume") + 1], turn.nativeId);
  await source.stop();
});

test("Claude loaded metadata clears on idle expiry and unexpected child exit", async t => {
  const f = await setup(t);
  const upserts: SessionMeta[] = [];
  const source = new ClaudeSource("test", { homeDir: f.root, projectsRoot: join(f.root, "projects"), dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch, pollIntervalMs: 60_000 });
  t.after(() => source.stop());
  await source.start(() => {}, meta => upserts.push(structuredClone(meta)));
  const first = await source.control.start({ cwd: f.root, prompt: "first" });
  await first.done;
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === first.nativeId)?.loaded, true);
  source.control.configure({ idleMinutes: 0.001 });
  await waitFor(() => upserts.some(meta => meta.nativeId === first.nativeId && meta.loaded === false));
  source.control.configure({ idleMinutes: 30 });
  await (await source.control.send(first.nativeId, "after expiry")).done;
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === first.nativeId)?.loaded, true);
  const before = upserts.length;
  f.children.at(-1)!.kill();
  await waitFor(() => upserts.slice(before).some(meta => meta.nativeId === first.nativeId && meta.loaded === false));
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === first.nativeId)?.loaded, false);
  await source.stop();
});

test("Claude protocol fixture records the real CLI's initialize, permission and result shapes", async () => {
  const messages = JSON.parse(await readFile(new URL("./fixtures/claude/protocol.json", import.meta.url), "utf8"));
  assert.equal(messages[0].request.subtype, "initialize");
  assert.equal(messages[1].response.response.claude_code_version, "2.1.332");
  assert.equal(messages[2].message.role, "user");
  assert.equal(messages[3].request.subtype, "can_use_tool");
  assert.equal(messages[4].response.response.behavior, "allow");
  assert.deepEqual(claudeTurnResult(messages[5]), { outcome: "completed", finalText: "done" });
});

test("Claude resumes external sessions and restarts idle children only when effective flags change", async t => {
  let source: ClaudeSource;
  t.after(() => source?.stop());
  const f = await setup(t);
  const projectsRoot = join(f.root, "projects");
  await mkdir(join(projectsRoot, "fake"), { recursive: true });
  await writeFile(join(projectsRoot, "fake", "external.jsonl"), JSON.stringify({ type: "user", uuid: "original", sessionId: "external", cwd: f.root, timestamp: new Date().toISOString(), message: { content: "old prompt" } }) + "\n" + JSON.stringify({ type: "assistant", uuid: "answer", sessionId: "external", timestamp: new Date().toISOString(), message: { content: "old answer", stop_reason: "end_turn" } }) + "\n");
  source = new ClaudeSource("test", { homeDir: f.root, projectsRoot, dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch, pollIntervalMs: 60_000 });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.capabilities.control, true);
  const session = (await source.listSessions())[0]!;
  session.status = "running";
  const busy = new ClaudeControl({ launch: f.launch, lookup: () => session });
  await assert.rejects(busy.send("external", "busy"), { code: "busy" });
  await busy.stop();
  const first = await source.control.send("external", "one", { model: "sonnet", effort: "low", permissionMode: "plan" });
  await first.done;
  assert.equal(f.launches[0]![f.launches[0]!.indexOf("--resume") + 1], "external");
  assert.ok(f.launches[0]!.includes("plan"));
  assert.equal(JSON.parse(f.launches[0]![f.launches[0]!.indexOf("--settings") + 1]!).env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE, undefined);
  await (await source.control.send("external", "two")).done;
  assert.equal(f.launches.length, 1);
  await (await source.control.send("external", "three", { model: "opus", effort: "high", permissionMode: "acceptEdits" })).done;
  assert.equal(f.launches.length, 2);
  for (const flag of ["--resume", "opus", "high", "acceptEdits"]) assert.ok(f.launches[1]!.includes(flag));
  await (await source.control.send("external", "defaults", { model: null, effort: null, permissionMode: null })).done;
  assert.equal(f.launches.length, 3);
  for (const flag of ["--model", "--effort", "--permission-mode"]) assert.equal(f.launches[2]!.includes(flag), false);
  await (await source.control.send("external", "keep defaults")).done;
  assert.equal(f.launches.length, 3);
});

test("Claude restores Code Mode from a session transcript on resume and respawn", async t => {
  let source: ClaudeSource;
  t.after(() => source?.stop());
  const f = await setup(t);
  const projectsRoot = join(f.root, "projects");
  await mkdir(projectsRoot);
  const sessionId = "code-mode";
  const records = [
    { type: "user", sessionId, cwd: f.root, message: { content: "original prompt" } },
    { type: "repl-mode", sessionId, replMode: true },
    { type: "assistant", sessionId, message: { content: "original answer", stop_reason: "end_turn" } },
  ];
  await writeFile(join(projectsRoot, `${sessionId}.jsonl`), records.map(record => JSON.stringify(record)).join("\n") + "\n");
  source = new ClaudeSource("test", { homeDir: f.root, projectsRoot, dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch });
  await source.start(() => {});

  for (const model of ["sonnet", "opus"]) {
    const handle = await source.control.send(sessionId, model, { model });
    assert.deepEqual(await handle.done, { outcome: "completed", finalText: model });
  }
  assert.equal(f.launches.length, 2);
  for (const args of f.launches) {
    assert.equal(args[args.indexOf("--resume") + 1], sessionId);
    const { env } = JSON.parse(args[args.indexOf("--settings") + 1]!);
    assert.equal(env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE, "1");
    assert.equal(env.AGENTHUB_CLAUDE_SPOOL, process.platform === "win32" ? "NUL" : "/dev/null");
    assert.equal(env.AGENT_HUB_CLAUDE_SPOOL, env.AGENTHUB_CLAUDE_SPOOL);
  }
});

test("Claude rechecks an external terminal on every send and isolates child hooks and session files", async t => {
  let source: ClaudeSource;
  t.after(() => source?.stop());
  const f = await setup(t);
  const projectsRoot = join(f.root, "projects");
  await mkdir(join(projectsRoot, "fake"), { recursive: true });
  await mkdir(join(f.root, "sessions"));
  const start = Date.now() - 10_000;
  const procStart = String(BigInt(start) * 10_000n + 116_444_736_000_000_000n);
  const terminal = { pid: 123, sessionId: "external", procStart, status: "idle", kind: "terminal" };
  const terminalFile = join(f.root, "sessions", "123.json");
  await writeFile(terminalFile, JSON.stringify(terminal));
  await writeFile(join(projectsRoot, "fake", "external.jsonl"), JSON.stringify({ type: "assistant", sessionId: "external", cwd: f.root, message: { content: "done", stop_reason: "end_turn" } }) + "\n");
  source = new ClaudeSource("test", { homeDir: f.root, projectsRoot, dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch, processStarts: async () => ({ 123: procStart }), pollIntervalMs: 60_000 });
  await source.start(() => {});
  await assert.rejects(source.control.send("external", "needs consent"), { code: "terminal_open" });
  await (await source.control.send("external", "first", { confirmTerminal: true })).done;
  await writeFile(terminalFile, JSON.stringify({ ...terminal, status: "busy" }));
  for (const confirmTerminal of [false, true]) await assert.rejects(source.control.send("external", "second", { confirmTerminal }), { code: "busy" });
  await writeFile(terminalFile, JSON.stringify(terminal));
  await (await source.control.send("external", "second", { confirmTerminal: true })).done;
  const childPid = f.children[0]!.pid!;
  await writeFile(join(f.root, "sessions", `${childPid}.json`), "{");
  await appendFile(join(f.root, "hooks.jsonl"), JSON.stringify({ session_id: "external", pid: childPid, hook_event_name: "SessionEnd" }) + "\n");
  await source.refresh();
  assert.equal((await source.refreshTerminal("external"))?.state, "open");
  const settings = JSON.parse(f.launches[0]![f.launches[0]!.indexOf("--settings") + 1]!);
  const hook = spawnSync(process.execPath, [resolve("scripts/claude-hook.mjs")], { cwd: f.root, env: { ...process.env, ...settings.env }, input: JSON.stringify({ session_id: "external", hook_event_name: "SessionEnd" }), encoding: "utf8", windowsHide: true });
  assert.equal(hook.status, 0);
  await source.refresh();
  assert.equal((await source.refreshTerminal("external"))?.state, "open");
  // A terminal-origin hook still closes the terminal while the resumed child exists.
  await appendFile(join(f.root, "hooks.jsonl"), JSON.stringify({ session_id: "external", hook_event_name: "SessionEnd" }) + "\n");
  await source.refresh();
  assert.equal((await source.refreshTerminal("external"))?.state, "closed");
});

test("Claude sends attachment-only image blocks and maps file, skill and command tokens", async t => {
  const f = await setup(t);
  const path = join(f.root, "image.png");
  await writeFile(path, Buffer.from("fake-image"));
  const turn = await f.control.start({ cwd: f.root, prompt: "", items: [{ type: "image", path }, { type: "file", path, name: "image.png" }, { type: "skill", path, name: "inspect" }, { type: "command", name: "check" }] });
  await turn.done;
  const content = (await f.messages()).find(message => message.type === "user")!.message.content;
  assert.deepEqual(content[0], { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("fake-image").toString("base64") } });
  assert.equal(content[1].text, `/inspect\n/check\n@${path}`);
  await writeFile(join(f.root, "large.png"), Buffer.alloc(5 * 1024 * 1024 + 1));
  await assert.rejects(f.control.send(turn.nativeId, "", { items: [{ type: "image", path: join(f.root, "large.png") }] }), { code: "invalid" });
});

test("Claude caps inline image bytes at four MiB per message and references overflow by path", async t => {
  const f = await setup(t);
  const paths = ["first.png", "overflow.png", "fits.png", "last.png"].map(name => join(f.root, name));
  const sizes = [3 * 1024 * 1024, 2 * 1024 * 1024, 1024 * 1024, 1];
  for (let index = 0; index < paths.length; index++) await writeFile(paths[index]!, Buffer.alloc(sizes[index]!, index));
  const content = await claudeInput("look", paths.map(path => ({ type: "image", path }))) as { type: string; source?: { data: string }; text?: string }[];
  const images = content.filter(block => block.type === "image");
  assert.equal(images.length, 2);
  assert.equal(images.reduce((total, block) => total + Buffer.from(block.source!.data, "base64").length, 0), 4 * 1024 * 1024);
  assert.equal(content.at(-1)?.text, `look\n@${paths[1]}\n@${paths[3]}`);
  const next = await claudeInput("", [{ type: "image", path: paths[1]! }]) as unknown[];
  assert.equal(next.length, 1);
  await writeFile(paths[0]!, Buffer.alloc(5 * 1024 * 1024));
  assert.deepEqual(await claudeInput("", [{ type: "image", path: paths[0]! }]), [{ type: "text", text: `@${paths[0]}` }]);
});

test("a terminal killed mid-turn without Stop or SessionEnd ends its running hook status once no process holds it", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-orphan-"));
  const source = new ClaudeSource("test", { homeDir: root, projectsRoot: join(root, "projects"), dataDir: join(root, "data"), spoolPath: join(root, "hooks.jsonl"), processStarts: async () => ({ 123: procStart }), pollIntervalMs: 60_000 });
  t.after(async () => { await source.stop(); await rm(root, { recursive: true, force: true }); });
  const started = Date.now() - 60_000;
  const procStart = String(BigInt(started) * 10_000n + 116_444_736_000_000_000n);
  const iso = (offset: number) => new Date(started + offset).toISOString();
  await mkdir(join(root, "projects", "p"), { recursive: true });
  await mkdir(join(root, "sessions"));
  await writeFile(join(root, "projects", "p", "orphan.jsonl"), JSON.stringify({ type: "user", uuid: "u1", timestamp: iso(4_000), cwd: root, message: { role: "user", content: "say 1" } }) + "\n");
  await utimes(join(root, "projects", "p", "orphan.jsonl"), new Date(started + 4_000), new Date(started + 4_000));
  await writeFile(join(root, "hooks.jsonl"), ["SessionStart", "UserPromptSubmit"].map((name, index) => JSON.stringify({ session_id: "orphan", hook_event_name: name, cwd: root, agenthub_received_at: iso(index * 5_000) })).join("\n") + "\n");
  // While the terminal process is alive the turn keeps running, however long it has been quiet.
  const terminalFile = join(root, "sessions", "123.json");
  await writeFile(terminalFile, JSON.stringify({ pid: 123, sessionId: "orphan", procStart, status: "busy", kind: "interactive" }));
  await source.start(() => {});
  const status = async () => (await source.listSessions()).find(meta => meta.nativeId === "orphan")?.status;
  assert.equal((await source.refreshTerminal("orphan"))?.state, "open");
  assert.equal(await status(), "running");
  await rm(terminalFile);
  assert.equal((await source.refreshTerminal("orphan"))?.state, "closed");
  assert.equal(await status(), "idle");
  const markers = (await source.readEvents("orphan")).items.filter(event => event.type === "status_changed" && event.marker === "interrupted");
  assert.deepEqual(markers.map(event => event.ts), [iso(5_000)]);
  await source.refresh();
  await source.refreshTerminal("orphan");
  assert.equal(await status(), "idle");
  assert.equal((await source.readEvents("orphan")).items.filter(event => event.type === "status_changed" && event.marker === "interrupted").length, 1);
  // A later prompt in a new terminal runs again.
  await appendFile(join(root, "hooks.jsonl"), JSON.stringify({ session_id: "orphan", hook_event_name: "UserPromptSubmit", cwd: root, agenthub_received_at: new Date().toISOString() }) + "\n");
  await source.refresh();
  await source.refreshTerminal("orphan");
  assert.equal(await status(), "running");
});

test("Claude resumes directly into /compact and waits for its result before accepting another turn", async t => {
  const f = await setup(t);
  const control = new ClaudeControl({ launch: f.launch, lookup: () => ({ cwd: f.root, status: "idle" }) });
  t.after(() => control.stop());
  const turn = await control.send("compact-resumed", "/compact");
  await waitFor(() => control.status(turn.nativeId) === "compacting");
  assert.ok(f.launches[0]!.includes("--resume"));
  const messages = await f.messages();
  assert.deepEqual(messages.map(message => message.type), ["control_request", "user"]);
  assert.equal(messages[0]!.request.subtype, "initialize");
  assert.equal(messages[1]!.message.content, "/compact");
  const child = f.children[0]!;
  let settled = false;
  void turn.done.then(() => { settled = true; });
  child.stdout.emit("data", JSON.stringify({ type: "system", subtype: "status", status: null, compact_result: "success" }) + "\n");
  await Promise.resolve();
  assert.equal(settled, false);
  await assert.rejects(control.send(turn.nativeId, "too early"), { code: "busy" });
  child.stdout.emit("data", JSON.stringify({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual" } }) + "\n");
  child.stdout.emit("data", JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 0, local_command: "compact", result: "" }) + "\n");
  assert.equal((await turn.done).outcome, "completed");
  assert.equal(control.status(turn.nativeId), "idle");
  child.stdout.emit("data", JSON.stringify({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "late status" }) + "\n");
  assert.equal(control.status(turn.nativeId), "idle");
  assert.equal((await (await control.send(turn.nativeId, "next")).done).finalText, "next");
});

test("an explicit compact failure overrides a successful local-command result and a later compact clears the error", async t => {
  const f = await setup(t);
  const error = "API Error: 400 This conversation has reached 105 model turns. Run /compact to continue with a summarized context, or /clear to start a new session.";
  const turn = await f.control.start({ cwd: f.root, prompt: "/compact" });
  await waitFor(() => f.control.status(turn.nativeId) === "compacting");
  const child = f.children[0]!;
  child.stdout.emit("data", JSON.stringify({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: error }) + "\n");
  child.stdout.emit("data", JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 0, local_command: "compact", result: "" }) + "\n");
  const result = await turn.done;
  assert.equal(result.outcome, "failed");
  assert.equal(result.error, error);
  assert.equal(result.transient, false);
  assert.equal(f.control.status(turn.nativeId), "idle");
  assert.equal(f.statuses.at(-1)?.compactError, error);

  const retry = await f.control.send(turn.nativeId, "/compact keep decisions");
  await waitFor(() => f.control.status(turn.nativeId) === "compacting");
  child.stdout.emit("data", JSON.stringify({ type: "system", subtype: "status", status: null, compact_result: "success" }) + "\n");
  child.stdout.emit("data", JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", local_command: "compact" }) + "\n");
  assert.equal((await retry.done).outcome, "completed");
  assert.equal(f.statuses.at(-1)?.compactError, undefined);
  assert.equal((await (await f.control.send(turn.nativeId, "next")).done).outcome, "completed");
});

test("explicit compaction requires confirmation and accepts a compact boundary", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "/compact" });
  await waitFor(() => f.control.status(turn.nativeId) === "compacting");
  const child = f.children[0]!;
  child.stdout.emit("data", JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "" }) + "\n");
  assert.equal((await turn.done).outcome, "failed");
  assert.match((await turn.done).error!, /did not confirm compaction/);
  const retry = await f.control.send(turn.nativeId, "/compact");
  await waitFor(() => f.control.status(turn.nativeId) === "compacting");
  child.stdout.emit("data", JSON.stringify({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual" } }) + "\n");
  child.stdout.emit("data", JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "" }) + "\n");
  assert.equal((await retry.done).outcome, "completed");
  assert.equal(f.statuses.at(-1)?.compactError, undefined);
});

test("compaction process failures preserve the error and interruptions release the session", async t => {
  const f = await setup(t);
  const turn = await f.control.start({ cwd: f.root, prompt: "/compact" });
  await waitFor(() => f.control.status(turn.nativeId) === "compacting");
  f.children[0]!.stderr.emit("data", "compaction child exited");
  f.children[0]!.kill();
  assert.equal((await turn.done).outcome, "failed");
  assert.equal((await turn.done).error, "compaction child exited");
  assert.equal(f.statuses.at(-1)?.compactError, "compaction child exited");
  const retry = await f.control.send(turn.nativeId, "/compact");
  await waitFor(() => f.control.status(turn.nativeId) === "compacting");
  await f.control.interrupt(turn.nativeId);
  assert.equal((await retry.done).outcome, "interrupted");
  assert.equal(f.control.status(turn.nativeId), "idle");
  assert.equal((await (await f.control.send(turn.nativeId, "next")).done).outcome, "completed");
});

test("compact jobs expose the compaction error without retrying it as an ordinary continuation", async t => {
  t.after(async () => { await jobs.stop(); await source.stop(); store.close(); });
  const f = await setup(t);
  const source = new ClaudeSource("test", { homeDir: f.root, projectsRoot: join(f.root, "projects"), dataDir: join(f.root, "data"), spoolPath: join(f.root, "hooks.jsonl"), launch: f.launch, pollIntervalMs: 60_000 });
  const store = new HubStore(":memory:", [source]);
  const jobs = new JobRunner(store, { machine: "test", dispatch: { retry: 1 } }, { retryDelays: [0] });
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  jobs.start();
  const job = await jobs.dispatchChecked({ kind: "claude", cwd: f.root, prompt: "/compact" });
  await waitFor(() => f.children.length && source.control.status(jobs.get(job.id).sessionId?.split(":").at(-1) ?? "") === "compacting");
  const error = "API Error: 503 overloaded during compaction";
  f.children[0]!.stdout.emit("data", JSON.stringify({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: error }) + "\n");
  f.children[0]!.stdout.emit("data", JSON.stringify({ type: "result", subtype: "success", is_error: false, local_command: "compact", result: "" }) + "\n");
  await waitFor(() => jobs.get(job.id).state === "failed");
  const failed = jobs.get(job.id);
  assert.equal(failed.error, error);
  assert.equal(failed.attempts, 1);
  assert.equal(store.sessions.get(failed.sessionId!)?.compactError, error);
  assert.equal(store.sessions.get(failed.sessionId!)?.status, "idle");
  assert.deepEqual((await f.messages()).filter(message => message.type === "user").map(message => message.message.content), ["/compact"]);
  const retry = await jobs.dispatchChecked({ sessionId: failed.sessionId, prompt: "/compact" });
  await waitFor(() => source.control.status(failed.sessionId!.split(":").at(-1)!) === "compacting");
  f.children[0]!.stdout.emit("data", JSON.stringify({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual" } }) + "\n");
  f.children[0]!.stdout.emit("data", JSON.stringify({ type: "result", subtype: "success", is_error: false, local_command: "compact", result: "" }) + "\n");
  await waitFor(() => jobs.get(retry.id).state === "completed");
  assert.equal(store.sessions.get(failed.sessionId!)?.compactError, undefined);
  assert.equal(store.sessions.get(failed.sessionId!)?.status, "idle");
});

test("compacting status events move the session to compacting and back; compact failure records compactError", async t => {
  const { root, control } = await setup(t);
  const statuses: Array<{ status: string; compactError?: string }> = [];
  const changed = control as unknown as { options: { changed: (id: string, req: unknown, status: string, error?: string) => void } };
  const origChanged = changed.options.changed;
  changed.options.changed = (id, req, status, compactError) => {
    statuses.push({ status, ...(compactError ? { compactError } : {}) });
    origChanged?.(id, req, status, compactError);
  };
  const turn = await control.start({ cwd: root, prompt: "hold" });
  // Inject compacting → compact_result:success while turn is in flight.
  const child = (control as unknown as { sessions: Map<string, { child?: import("node:child_process").ChildProcessWithoutNullStreams }> }).sessions.values().next().value?.child;
  assert.ok(child, "child must be running");
  child.stdout.emit("data", JSON.stringify({ type: "system", subtype: "status", status: "compacting" }) + "\n");
  child.stdout.emit("data", JSON.stringify({ type: "system", subtype: "status", status: null, compact_result: "success" }) + "\n");
  // End the turn normally.
  child.stdout.emit("data", JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" }) + "\n");
  await turn.done;
  assert.deepEqual(statuses, [{ status: "running" }, { status: "compacting" }, { status: "running" }, { status: "idle" }]);

  // compact_result: failed case.
  const turn2 = await control.send(turn.nativeId, "hold");
  const child2 = (control as unknown as { sessions: Map<string, { child?: import("node:child_process").ChildProcessWithoutNullStreams }> }).sessions.values().next().value?.child;
  assert.ok(child2);
  child2.stdout.emit("data", JSON.stringify({ type: "system", subtype: "status", status: "compacting" }) + "\n");
  child2.stdout.emit("data", JSON.stringify({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "API Error: 400 轮次超限" }) + "\n");
  child2.stdout.emit("data", JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" }) + "\n");
  await turn2.done;
  // compact failure keeps the session running; compactError carries the message.
  const errorEntry = statuses.find(s => s.compactError?.includes("轮次超限"));
  assert.ok(errorEntry, `compactError should be set, got: ${JSON.stringify(statuses)}`);
});

test("Claude result modelUsage reports the main model's context window", async t => {
  assert.equal(resultContextWindow({ modelUsage: { a: { inputTokens: 5, contextWindow: 200000 }, b: { inputTokens: 1, contextWindow: 1000000 } } }, "b"), 1000000);
  assert.equal(resultContextWindow({ modelUsage: { a: { inputTokens: 5, contextWindow: 200000 }, b: { inputTokens: 1, contextWindow: 1000000 } } }), 200000);
  assert.equal(resultContextWindow({ modelUsage: { a: { contextWindow: 0 } } }), undefined);
  assert.equal(resultContextWindow({}), undefined);
  const root = await mkdtemp(join(tmpdir(), "agenthub-claude-usage-"));
  const script = join(root, "fake-cli.mjs"); await writeFile(script, fake);
  const children: ChildProcessWithoutNullStreams[] = [];
  const reports: { id: string; model?: string; contextWindow?: number }[] = [];
  const control = new ClaudeControl({ launch: (args, cwd) => { const child = spawn(process.execPath, [script, ...args], { cwd, stdio: "pipe", windowsHide: true }); children.push(child); return child; }, usage: (id, usage) => reports.push({ id, ...usage }), limits: value => limits.push(value) });
  const limits: Record<string, unknown>[] = [];
  t.after(async () => {
    await control.stop();
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => { child.once("close", () => resolve()); child.kill(); })));
    await rm(root, { recursive: true, force: true });
  });
  const turn = await control.start({ cwd: root, prompt: "usage" });
  await turn.done;
  assert.deepEqual(reports, [{ id: turn.nativeId, model: "claude-test-5", contextWindow: 1000000 }]);
  await waitFor(() => limits.length);
  assert.deepEqual(limits, [{ five_hour: { utilization: 56, resets_at: "2026-12-07T17:40:00+00:00" } }]);
});

test("closing Claude with an unanswered question records cancellation", async t => {
  const f = await setup(t);
  const source = new ClaudeSource("test", { homeDir: f.root, projectsRoot: join(f.root, "projects"), dataDir: join(f.root, "question-data"),
    spoolPath: join(f.root, "question-hooks.jsonl"), launch: f.launch, pollIntervalMs: 60_000 });
  try {
    await source.start(() => {});
    const turn = await source.control.start({ cwd: f.root, prompt: "ask" });
    await waitFor(() => source.control.pendingApprovals(turn.nativeId).length);
    await source.control.close(turn.nativeId);
    const events = (await source.readEvents(turn.nativeId, 0, 500)).items;
    const resolved = events.findLast(event => event.type === "approval_resolved");
    assert.ok(resolved?.type === "approval_resolved");
    assert.equal(resolved.decision, "cancel");
    const request = events.find(event => event.type === "approval_request");
    assert.ok(request?.type === "approval_request" && request.questions?.length === 2);
  } finally { await source.stop(); }
});

test("a new session without another name asks Claude for a persisted title once", async t => {
  const f = await setup(t);
  const titleRequests = async () => (await f.messages()).filter(message => message.request?.subtype === "generate_session_title").map(message => message.request);
  await (await f.control.start({ cwd: f.root, prompt: "Name already known" })).done;
  const turn = await f.control.start({ cwd: f.root, prompt: "  Shorten the sidebar time  ", generateTitle: true });
  await turn.done;
  await (await f.control.send(turn.nativeId, "follow up")).done;
  assert.deepEqual(await titleRequests(), [{ subtype: "generate_session_title", description: "Shorten the sidebar time", persist: true }]);
});
