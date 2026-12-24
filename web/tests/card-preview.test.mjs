import assert from "node:assert/strict";
import test from "node:test";
import { createCardPreviewStore, derivePreview, isCollectPrompt, splitActionPath } from "../src/cardPreview.ts";

const ts = n => new Date(Date.UTC(2026, 0, 1, 12, 0, n)).toISOString();
const event = (seq, type, fields) => ({ sessionId: "desk:codex:test", seq, ts: ts(seq), type, ...fields });
const message = (seq, role, text, extra) => event(seq, "message", { role, text, ...extra });
const status = (seq, status, marker) => event(seq, "status_changed", { status, marker });
const tool = (seq, name, input) => event(seq, "tool_call", { callId: String(seq), name, input });

test("preview orders the tail, skips injected context and formats the last reply and actions", () => {
  const events = [
    message(1, "user", "Earlier"), status(2, "idle", "completed"),
    status(3, "running"), message(4, "user", " Check\n the   tests "),
    message(5, "user", "instructions", { injected: { kind: "context", label: "Injected" } }),
    message(6, "assistant", "Checking."), tool(7, "Read", { file_path: "src/main.ts" }),
    event(8, "tool_call_update", { callId: "7", status: "completed", output: "contents" }),
    status(9, "waiting_approval"), status(10, "running"),
    tool(11, "Grep", { pattern: "describe", path: "src" }),
    tool(12, "exec_command", { cmd: "npm\n  test" }),
    message(13, "assistant", "# **Done**\n> Passed | `all`\n```ts\nconst n = 4\n```"),
    status(14, "idle", "completed"), status(15, "running"),
  ].reverse();
  assert.deepEqual(derivePreview(Object.freeze(events)), {
    lastPrompt: "Check the tests", finalReply: "Done Passed all const n = 4",
    fullPrompt: " Check\n the   tests ", fullPromptAt: ts(4), fullReply: events.find(event => event.seq === 13).text,
    replyMarkdown: events.find(event => event.seq === 13).text,
    currentAction: "exec_command  npm test", turnDurationMs: 11000,
    recent: [
      { at: ts(7), text: "Read  src/main.ts" }, { at: ts(11), text: "Grep  describe" },
      { at: ts(12), text: "exec_command  npm test" },
    ],
  });
});

test("delegated report messages do not become the card's user prompt", () => {
  const report = "A delegated hub job finished. Job id: child-1. State: completed. finalText: done\nCall get_job with id child-1 for the full result. This agy job has no child session context.";
  assert.equal(derivePreview([message(1, "user", report, { injected: { kind: "delegated_report", label: "任务回报" } })]).lastPrompt, undefined);
});

test("the eight most recent calls stay chronological, including calls without a target", () => {
  const calls = Array.from({ length: 10 }, (_, i) => tool(i, "Bash", { command: "echo " + i }));
  const preview = derivePreview([...calls, tool(10, "List")]);
  assert.equal(preview.recent.length, 8);
  assert.deepEqual(preview.recent.map(call => call.at), [3, 4, 5, 6, 7, 8, 9, 10].map(ts));
  assert.equal(preview.recent[0].text, "Bash  echo 3");
  assert.equal(preview.currentAction, "List");
});

test("shell and agent calls read as their own description; other tools keep their target", () => {
  const actions = derivePreview([
    tool(1, "Bash", { command: "npm test", description: "Run the tests" }),
    tool(2, "PowerShell", { command: "git status", description: "  " }),
    tool(3, "Agent", { description: "Scan the logs", prompt: "..." }),
    tool(4, "create_issue", { path: "a.md", description: "Long issue body" }),
  ]).recent.map(call => call.text);
  assert.deepEqual(actions, ["Bash  Run the tests", "PowerShell  git status", "Agent  Scan the logs", "create_issue  a.md"]);
});

test("the hub's collect follow-up is recognised and keeps its full text for retries", () => {
  const prompt = "The following delegated jobs finished and their results remain uncollected. Collect each result as instructed, then continue the original task.\n- job";
  const preview = derivePreview([message(1, "user", prompt)]);
  assert.equal(isCollectPrompt(preview.lastPrompt), true);
  assert.equal(preview.fullPrompt, prompt);
  assert.equal(isCollectPrompt("Why did the following delegated jobs finished?"), false);
  assert.equal(isCollectPrompt(undefined), false);
});

test("collapsed strings fit the limits including ellipses", () => {
  const preview = derivePreview([message(1, "user", "a".repeat(161)), message(2, "assistant", "b".repeat(421))]);
  assert.equal(preview.lastPrompt, "a".repeat(159) + "…");
  assert.equal(preview.finalReply, "b".repeat(419) + "…");
  assert.equal(preview.fullPrompt, "a".repeat(161));
  assert.equal(preview.fullReply, "b".repeat(421));
  assert.equal(derivePreview([message(1, "user", "a".repeat(160))]).lastPrompt, "a".repeat(160));
});

test("empty and partial events, timestamp fallback, and missing or mismatched turn boundaries", () => {
  assert.deepEqual(derivePreview([]), { recent: [] });
  assert.deepEqual(derivePreview([{ type: "message", role: "user" }, { type: "tool_call" }, status(1, "idle", "completed")]), { recent: [] });
  const prompt = { ...message(2, "user", "latest"), seq: undefined };
  const end = { ...status(9, "idle", "completed"), seq: undefined };
  assert.deepEqual(derivePreview([end, prompt, message(1, "user", "earlier")]), {
    recent: [], lastPrompt: "latest", fullPrompt: "latest", fullPromptAt: ts(2), turnDurationMs: 7000,
  });
  assert.equal(derivePreview([{ ...status(1, "running"), turnId: "A" }, { ...end, turnId: "B" }]).turnDurationMs, undefined);
  assert.equal(derivePreview([message(1, "user", "try"), status(2, "error", "error"), end]).turnDurationMs, undefined);
});

const session = (sessionId, revision = 0) => ({ sessionId, updatedAt: ts(revision) });
const preview = text => ({ recent: [], lastPrompt: text });

function harness(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const requests = [];
  const snapshots = [];
  const show = createCardPreviewStore(map => snapshots.push(map), (id, signal) => {
    const pending = Promise.withResolvers();
    requests.push({ id, signal, ...pending });
    return pending.promise;
  });
  t.after(() => show([]));
  return { requests, snapshots, show };
}

test("loads at most four unique sessions and aborts departed sessions and queued work", async t => {
  const { requests, show, snapshots } = harness(t);
  const list = ["a", "b", "a", "c", "d", "e", "f"].map(id => session(id));
  show(list);
  show([...list]);
  assert.deepEqual(requests.map(r => r.id), ["a", "b", "c", "d"]);
  show(list.filter(item => item.sessionId !== "a"));
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve(preview("late"));
  await Promise.resolve();
  assert.deepEqual(requests.map(r => r.id), ["a", "b", "c", "d", "e"]);
  show([]);
  assert.ok(requests.every(r => r.signal.aborted));
  requests[1].reject(new Error("aborted"));
  await Promise.resolve();
  t.mock.timers.tick(6000);
  assert.equal(requests.length, 5);
  assert.equal(snapshots.length, 0);
});

test("coalesces changes during a fetch, throttles by session, and publishes only content changes", async t => {
  const { requests, show, snapshots } = harness(t);
  show([session("a")]);
  show([session("a", 1)]);
  requests[0].resolve(preview("before"));
  await Promise.resolve();
  const initial = snapshots[0];
  assert.equal(initial.get("a").lastPrompt, "before");
  t.mock.timers.tick(2999);
  show([session("a", 2)]);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  assert.equal(requests.length, 2);
  assert.equal(snapshots.at(-1), initial);
  requests[1].resolve(preview("before"));
  await Promise.resolve();
  assert.equal(snapshots.length, 1);
  t.mock.timers.tick(3000);
  show([session("a", 2)]);
  assert.equal(requests.length, 2);
  show([{ ...session("a", 2), lastTurnMarkerAt: ts(3) }]);
  requests[2].resolve(preview("after"));
  await Promise.resolve();
  assert.equal(snapshots.at(-1).get("a").lastPrompt, "after");
  assert.equal(initial.get("a").lastPrompt, "before");
  show([]);
  assert.equal(snapshots.at(-1).size, 0);
});

test("failed keys wait for a revision and leaving cancels a pending throttle timer", async t => {
  const { requests, show, snapshots } = harness(t);
  show([session("a")]);
  requests[0].reject(new Error("offline"));
  await Promise.resolve();
  t.mock.timers.tick(4000);
  show([session("a")]);
  assert.equal(requests.length, 1);
  assert.equal(snapshots.length, 0);
  show([session("a", 1)]);
  requests[1].resolve(preview("ok"));
  await Promise.resolve();
  show([session("a", 2)]);
  show([]);
  t.mock.timers.tick(3000);
  assert.equal(requests.length, 2);
  show([session("a", 1)]);
  assert.equal(requests.length, 2);
  assert.equal(snapshots.at(-1).get("a").lastPrompt, "ok");
});

test("the cache retains the 200 most recently used sessions", async t => {
  const { requests, show } = harness(t);
  for (let i = 0; i < 200; i++) {
    show([session(String(i))]);
    requests[i].resolve(preview(String(i)));
    await Promise.resolve();
  }
  show([session("0")]);
  show([session("new")]);
  requests[200].resolve(preview("new"));
  await Promise.resolve();
  t.mock.timers.tick(3000);
  show([session("0"), session("1")]);
  assert.deepEqual(requests.slice(200).map(request => request.id), ["new", "1"]);
});

test("a grid larger than the cache keeps its visible previews without refetching", async t => {
  const { requests, show, snapshots } = harness(t);
  const sessions = Array.from({ length: 202 }, (_, i) => session(String(i)));
  show(sessions);
  for (const { sessionId } of sessions) {
    requests[Number(sessionId)].resolve(preview(sessionId));
    await Promise.resolve();
  }
  const full = snapshots.at(-1);
  assert.equal(full.size, sessions.length);
  show(sessions);
  assert.equal(snapshots.at(-1), full);
  assert.equal(requests.length, sessions.length);
  show([]);
  show(sessions.slice(0, 3));
  t.mock.timers.tick(2999);
  assert.equal(requests.length, sessions.length);
  t.mock.timers.tick(1);
  assert.deepEqual(requests.slice(sessions.length).map(request => request.id), ["0", "1"]);
});

test("path targets split before the file name; other actions stay whole", () => {
  assert.deepEqual(splitActionPath("Read  D:/a/b/file.ts"), { lead: "Read  ", directory: "D:/a/b", name: "/file.ts" });
  assert.deepEqual(splitActionPath("Bash  cat src/a/b.ts"), { lead: "Bash  ", directory: "cat src/a", name: "/b.ts" });
  assert.deepEqual(splitActionPath("Edit  C:\\My Docs\\final report.md"), { lead: "Edit  ", directory: "C:\\My Docs", name: "\\final report.md" });
  for (const text of ["Read  notes.md", "Bash  ls src/", "Bash  grep a/b -r docs", "Running"]) assert.equal(splitActionPath(text), undefined);
});

test("a path in the middle of a command splits before its file name and keeps the arguments", () => {
  const split = text => { const { directory, name, rest } = splitActionPath(text); return [directory, name, rest]; };
  assert.deepEqual(split("Bash  Get-Content D:\\a\\b\\x.ts -Tail 5"), ["Get-Content D:\\a\\b", "\\x.ts", " -Tail 5"]);
  assert.deepEqual(split("Bash  Get-Content \"C:\\My Docs\\x y.ts\" -Tail 5"), ["Get-Content \"C:\\My Docs", "\\x y.ts", "\" -Tail 5"]);
  assert.deepEqual(split("Bash  pwsh -Command \"Get-Content D:\\a\\x.ts -Tail 5\""), ["pwsh -Command \"Get-Content D:\\a", "\\x.ts", " -Tail 5\""]);
  assert.deepEqual(split("Bash  cd D:/a/b && node scripts/run.mjs | tail -5"), ["cd D:/a/b && node scripts", "/run.mjs", " | tail -5"]);
  assert.deepEqual(split("Bash  ls D:/a/components -Recurse"), ["ls D:/a", "/components", " -Recurse"]);
});
