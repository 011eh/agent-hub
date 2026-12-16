import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { ClaudeSource } from "../src/sources/claude/index.ts";

const at = (seconds: number) => new Date(Date.now() - 600_000 + seconds * 1000).toISOString();
const lines = (records: unknown[]) => records.map(record => JSON.stringify(record)).join("\n") + "\n";
const user = (timestamp: string, content: unknown = "Start work") => ({ type: "user", uuid: timestamp, timestamp, message: { role: "user", content } });
const assistant = (timestamp: string) => ({ type: "assistant", uuid: timestamp, timestamp, message: { role: "assistant", content: "Finished", stop_reason: "end_turn" } });
const notification = (timestamp: string) => user(timestamp, "<task-notification><task-id>worker</task-id><status>completed</status><summary>Done</summary></task-notification>");

async function fixture(t: TestContext, launch?: (args: string[], cwd: string, env: Record<string, string>) => ChildProcessWithoutNullStreams) {
  const root = await mkdtemp(join(resolve("."), ".tmp-claude-turn-"));
  const options = { homeDir: join(root, "home"), projectsRoot: join(root, "projects"), dataDir: join(root, "cache"), spoolPath: join(root, "hooks.jsonl"), pollIntervalMs: 60_000, processStarts: async () => ({}), launch };
  await mkdir(options.projectsRoot);
  const sources: ClaudeSource[] = [];
  t.after(async () => {
    for (const source of sources) await source.stop();
    await rm(root, { recursive: true, force: true });
  });
  return { root, path: join(options.projectsRoot, "main.jsonl"), spool: options.spoolPath, make() { const source = new ClaudeSource("test", options); sources.push(source); return source; } };
}

test("Claude discovers user and task notification turn starts across lazy replay and restarts", async t => {
  const f = await fixture(t);
  const promptAt = at(1), taskAt = at(3), doneAt = at(4);
  await appendFile(f.path, lines([user(promptAt), assistant(at(2)), notification(taskAt), assistant(doneAt)]));
  const source = f.make();
  await source.start(() => {});
  const meta = async () => (await source.listSessions()).find(session => session.nativeId === "main")!;
  assert.equal((await meta()).lastPromptAt, promptAt);
  assert.equal((await meta()).lastTurnStartedAt, taskAt);
  await source.readEvents("main");
  assert.equal((await meta()).lastTurnStartedAt, taskAt);
  assert.equal((await meta()).updatedAt, doneAt);
  await source.stop();
  const laterTaskAt = at(5);
  await appendFile(f.path, lines([notification(laterTaskAt), assistant(at(6))]));
  const restarted = f.make();
  await restarted.start(() => {});
  assert.equal((await restarted.listSessions())[0]!.lastTurnStartedAt, laterTaskAt);
});

test("Claude tracks appended attachment prompts and notifications without treating tool activity as a new turn", async t => {
  const f = await fixture(t);
  const promptAt = at(1);
  await appendFile(f.path, lines([user(promptAt), assistant(at(2))]));
  const source = f.make();
  await source.start(() => {});
  const meta = async () => (await source.listSessions()).find(session => session.nativeId === "main")!;
  await source.readEvents("main");
  const toolAt = at(3);
  await appendFile(f.path, lines([
    user(toolAt, [{ type: "tool_result", tool_use_id: "call", content: "output" }]),
    { type: "attachment", uuid: "queued-notification", timestamp: toolAt, attachment: { type: "queued_command", commandMode: "task-notification", prompt: notification(toolAt).message.content } },
    { ...user(at(4)), isSidechain: true, agentId: "child" },
    assistant(at(5)),
  ]));
  await source.refresh();
  assert.equal((await meta()).lastTurnStartedAt, promptAt);
  const taskAt = at(6);
  await appendFile(f.path, lines([notification(taskAt)]));
  await source.refresh();
  assert.equal((await meta()).lastTurnStartedAt, taskAt);
  const imageAt = at(7);
  await appendFile(f.path, lines([user(imageAt, [{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } }])]));
  await source.refresh();
  assert.equal((await meta()).lastTurnStartedAt, imageAt);
});

test("Claude prompt hooks retain their start through tool hooks and restart", async t => {
  const f = await fixture(t);
  const source = f.make();
  await source.start(() => {});
  const promptAt = at(1);
  const hook = (hook_event_name: string, timestamp: string, extra = {}) => ({ session_id: "main", hook_event_name, agenthub_received_at: timestamp, cwd: f.root, ...extra });
  await appendFile(f.spool, lines([hook("UserPromptSubmit", promptAt, { prompt: "Work" }), hook("PreToolUse", at(2), { tool_use_id: "tool", tool_name: "Read" }), hook("Stop", at(3))]));
  await source.refresh();
  assert.equal((await source.listSessions())[0]!.lastTurnStartedAt, promptAt);
  await source.stop();
  const restarted = f.make();
  await restarted.start(() => {});
  assert.equal((await restarted.listSessions())[0]!.lastTurnStartedAt, promptAt);
});

test("Claude held children record autonomous main-turn starts without resetting them on compaction or approval", async t => {
  let child: ChildProcessWithoutNullStreams | undefined;
  const protocol = `import { createInterface } from 'node:readline'; createInterface({input:process.stdin}).on('line', line => { const m=JSON.parse(line); if(m.type==='control_request') process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{}}})+'\\n'); });`;
  const f = await fixture(t, (_args, cwd) => child = spawn(process.execPath, ["--input-type=module", "-e", protocol], { cwd, stdio: "pipe", windowsHide: true }));
  const source = f.make();
  await source.start(() => {});
  const turn = await source.control.start({ cwd: f.root, prompt: "Hold" });
  await source.refresh();
  const meta = async () => (await source.listSessions()).find(session => session.nativeId === turn.nativeId)!;
  const first = (await meta()).lastTurnStartedAt!;
  assert.ok(Number.isFinite(Date.parse(first)));
  const emit = (...records: unknown[]) => child!.stdout.emit("data", lines(records));
  emit({ type: "result", subtype: "success", is_error: false });
  await turn.done;
  const nextAt = Date.parse(first) + 5000;
  t.mock.timers.enable({ apis: ["Date"], now: nextAt });
  emit({ type: "assistant", parent_tool_use_id: "subagent", message: { content: [] } });
  await source.refresh();
  assert.equal((await meta()).lastTurnStartedAt, first);
  emit({ type: "system", subtype: "init" });
  await source.refresh();
  const autonomousAt = new Date(nextAt).toISOString();
  assert.equal((await meta()).lastTurnStartedAt, autonomousAt);
  t.mock.timers.tick(1000);
  emit({ type: "system", subtype: "status", status: "compacting" }, { type: "system", subtype: "status", status: null, compact_result: "success" }, { type: "control_cancel_request", request_id: "gone" });
  await source.refresh();
  assert.equal((await meta()).lastTurnStartedAt, autonomousAt);
  emit({ type: "result", subtype: "success", is_error: false, origin: { kind: "task-notification" } });
  await source.refresh();
  assert.equal((await meta()).lastTurnStartedAt, autonomousAt);
  t.mock.timers.reset();
});
