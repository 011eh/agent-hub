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
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const id = args[args.indexOf(args.includes("--resume") ? "--resume" : "--session-id") + 1];
const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
if (id === "code-mode" && settings.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE !== "1") {
  process.stderr.write("Failed to resume session: This session was started in Code Mode (experimental), which is off in this run");
  process.exit(1);
}
const send = message => process.stdout.write(JSON.stringify(message) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  appendFileSync(join(process.cwd(), "received.jsonl"), line + "\\n");
  if (message.type === "control_request") {
    if (message.request.subtype === "rewind_files") {
      const known = message.request.user_message_id === "11111111-2222-4333-8444-555555555555";
      send({ type: "control_response", response: known
        ? { subtype: "success", request_id: message.request_id, response: message.request.dry_run ? { canRewind: true, filesChanged: [join(process.cwd(), "a.txt")], insertions: 1, deletions: 2 } : { canRewind: true, skippedLinks: 0 } }
        : { subtype: "error", request_id: message.request_id, error: "No file checkpoint found for this message." } });
      return;
    }
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
    if (message.request.subtype === "interrupt") send({ type: "result", subtype: "success", is_error: false, result: "interrupted" });
  } else if (message.type === "control_response") {
    send({ type: "result", subtype: "success", is_error: false, result: message.response.response.behavior });
  } else if (message.type === "user") {
    const text = message.message.content;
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
  const launch = (args: string[], cwd: string, env: Record<string, string> = {}) => {
    launches.push(args); envs.push(env);
    const child = spawn(process.execPath, [script, ...args], { cwd, stdio: "pipe", windowsHide: true });
    children.push(child); return child;
  };
  const statuses: Array<{ status: string; compactError?: string }> = [];
  const control = new ClaudeControl({ launch, idleMinutes, changed: (_id, _request, status, compactError) => statuses.push({ status, compactError }) });
  t.after(async () => {
    await control.stop();
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => { child.once("close", () => resolve()); child.kill(); })));
    await rm(root, { recursive: true, force: true });
  });
  const messages = async (): Promise<Record<string, any>[]> => (await readFile(join(root, "received.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { root, launch, launches, envs, children, control, messages, statuses };
}

test("Claude rewinds files through the rewind_files control request and keeps the session as loaded as it was", async t => {
  const f = await setup(t);
  const checkpoint = "11111111-2222-4333-8444-555555555555";
  const first = await f.control.start({ cwd: f.root, prompt: "hello" });
  await first.done;
  assert.equal(f.envs[0]!.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING, "true");
  const preview = await f.control.action(first.nativeId, "rewind", { userMessageId: checkpoint, dryRun: true });
  assert.deepEqual(preview, { rewind: { canRewind: true, filesChanged: [join(f.root, "a.txt")], insertions: 1, deletions: 2 } });
  assert.equal(f.control.loaded(first.nativeId), true);
  assert.equal(f.launches.length, 1);
  const requests = (await f.messages()).filter(message => message.request?.subtype === "rewind_files");
  assert.deepEqual(requests.map(message => message.request), [{ subtype: "rewind_files", user_message_id: checkpoint, dry_run: true }]);

  await assert.rejects(f.control.action(first.nativeId, "rewind", { userMessageId: "11111111-2222-4333-8444-000000000000" }), { code: "invalid", message: "No file checkpoint found for this message." });
  await assert.rejects(f.control.action(first.nativeId, "rewind", { userMessageId: "not-a-uuid" }), { code: "invalid" });
  await assert.rejects(f.control.action(first.nativeId, "compact"), { code: "invalid" });

  // A closed session is resumed only for the rewind and closed again.
  await f.control.close(first.nativeId);
  assert.deepEqual(await f.control.action(first.nativeId, "rewind", { userMessageId: checkpoint }), { rewind: { canRewind: true, skippedLinks: 0 } });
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
  assert.deepEqual(messages[1], { type: "user", session_id: first.nativeId, message: { role: "user", content: "hello" }, parent_tool_use_id: null });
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
  await f.control.respond(first.nativeId, "ask-1", "accept", { "Which name?": "Conductor", "Which targets?": "Codex, Claude" });
  assert.equal((await first.done).finalText, "allow");
  const response = (await f.messages()).find(message => message.type === "control_response")?.response.response;
  assert.deepEqual(response.updatedInput.answers, { "Which name?": "Conductor", "Which targets?": "Codex, Claude" });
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
  assert.ok(events.some(event => event.type === "approval_request" && event.requestId === "permission-1" && event.options?.includes("accept")));
  await source.control.respond(turn.nativeId, "permission-1", "accept"); await turn.done;
  await waitFor(async () => (await source.listSessions()).find(meta => meta.nativeId === turn.nativeId)?.status === "idle");
  assert.ok(upserts.some(meta => meta.pendingApprovals?.length));
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === turn.nativeId)?.pendingApprovals?.length, 0);
  const history = await source.readEvents(turn.nativeId);
  await source.control.close(turn.nativeId);
  assert.equal((await source.listSessions()).find(meta => meta.nativeId === turn.nativeId)?.loaded, false);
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
  const control = new ClaudeControl({ launch: (args, cwd) => { const child = spawn(process.execPath, [script, ...args], { cwd, stdio: "pipe", windowsHide: true }); children.push(child); return child; }, usage: (id, usage) => reports.push({ id, ...usage }) });
  t.after(async () => {
    await control.stop();
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => { child.once("close", () => resolve()); child.kill(); })));
    await rm(root, { recursive: true, force: true });
  });
  const turn = await control.start({ cwd: root, prompt: "usage" });
  await turn.done;
  assert.deepEqual(reports, [{ id: turn.nativeId, model: "claude-test-5", contextWindow: 1000000 }]);
});
