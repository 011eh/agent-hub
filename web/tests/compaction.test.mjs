import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEvents, emptyTimeline, groupBlocks, isCompaction, timelineAnchorIndex } from "../src/timeline.ts";
import { compactionBlocks } from "../src/compaction.ts";
import { transcriptEvents } from "../../src/sources/claude/mapping.ts";

const id = "fixture:codex:compaction";
const at = seconds => new Date(Date.UTC(2026, 11, 1) + seconds * 1000).toISOString();
const event = (seq, body, seconds = seq) => ({ sessionId: id, seq, ts: at(seconds), ...body });
const session = { sessionId: id, status: "idle", updatedAt: at(12) };
const job = changes => ({ id: "job", sessionId: id, action: "compact", prompt: "/compact", state: "running", createdAt: at(8), startedAt: at(9), ...changes });

test("compaction updates merge metrics and remain independent of process groups at every detail", () => {
  const timeline = applyEvents(emptyTimeline(), [
    event(1, { type: "tool_call", name: "exec", callId: "command" }),
    event(2, { type: "tool_call", name: "context_compaction", callId: "compact", compaction: { trigger: "auto" } }),
    event(3, { type: "tool_call_update", callId: "compact", status: "completed", compaction: { beforeTokens: 141764, afterTokens: 10228, durationMs: 31642 } }),
    event(4, { type: "tool_call", name: "Read", callId: "read" }),
  ]);
  assert.deepEqual(timeline.blocks.find(isCompaction).compaction, { trigger: "auto", beforeTokens: 141764, afterTokens: 10228, durationMs: 31642 });
  for (const compact of [false, true]) {
    const rows = groupBlocks(timeline.blocks, false, compact);
    assert.deepEqual(rows.map(row => row.kind), ["process", undefined, "process"]);
    assert.equal(groupBlocks([timeline.blocks.find(isCompaction)], false, compact).length, 1);
  }
});

test("compaction references accumulate across updates without duplicates", () => {
  const file = { kind: "file", name: "a.ts", path: "D:/a.ts" };
  const base = { sessionId: "s", ts: "2026-12-05T01:02:38.333Z" };
  const timeline = applyEvents(emptyTimeline(), [
    { ...base, seq: 1, type: "tool_call", callId: "c", name: "context_compaction", compaction: {} },
    { ...base, seq: 2, type: "tool_call_update", callId: "c", status: "completed", compaction: { references: [file] } },
    { ...base, seq: 3, type: "tool_call_update", callId: "c", status: "completed", compaction: { summary: "Done" } },
    { ...base, seq: 4, type: "tool_call_update", callId: "c", status: "completed", compaction: { references: [file, { kind: "skill", name: "demo" }] } },
  ]);
  const block = timeline.blocks.find(isCompaction);
  assert.deepEqual(block.compaction, { references: [file, { kind: "skill", name: "demo" }], summary: "Done" });
});

test("job feedback is replaced by its native record once and keeps its row identity", () => {
  const pending = compactionBlocks([], [job()], session);
  assert.equal(pending.length, 1);
  const timeline = applyEvents(emptyTimeline(), [
    event(1, { type: "tool_call", name: "context_compaction", callId: "native", compaction: {} }, 10),
    event(2, { type: "tool_call_update", callId: "native", status: "completed", compaction: { summary: "Kept the active task", afterTokens: 18000 } }, 12),
  ]);
  const done = compactionBlocks(timeline.blocks, [job({ state: "completed", endedAt: at(12) })], session);
  assert.equal(done.length, 1);
  assert.equal(done[0].key, pending[0].key);
  assert.equal(done[0].compaction.afterTokens, 18000);
  assert.equal(done[0].compaction.trigger, "manual");
  assert.equal(done[0].ts, at(9));
});

const claudeSession = { ...session, kind: "claude", sessionId: "fixture:claude:compaction" };
const claudeEvent = (seq, body, seconds) => event(seq, { sessionId: claudeSession.sessionId, ...body }, seconds);
const claudeMessage = (seq, uuid, parentUuid, text, seconds) => {
  const raw = { type: "user", uuid, parentUuid, message: { content: text } };
  return transcriptEvents(raw).map(({ body }, index) => claudeEvent(seq + index, { ...body, raw }, seconds));
};

test("Claude renders the linked manual compact command inside its compaction row", () => {
  const invocation = "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>";
  const records = [
    claudeEvent(1, { type: "message", role: "user", text: "Before" }, 1),
    claudeEvent(2, { type: "tool_call", name: "context_compaction", callId: "compact", compaction: { trigger: "manual" } }, 9),
    claudeEvent(3, { type: "tool_call_update", callId: "compact", status: "completed", compaction: { summary: "Kept the active work." } }, 96),
    ...claudeMessage(4, "caveat", "earlier-summary", "<local-command-caveat>Ran directly in Claude Code.</local-command-caveat>", 9),
    ...claudeMessage(5, "invoke", "caveat", invocation, 9),
    ...claudeMessage(8, "out", "invoke", "<local-command-stdout>Compacted </local-command-stdout>", 96.1),
    claudeEvent(9, { type: "message", role: "assistant", text: "After" }, 97),
  ];
  const beforePaging = applyEvents(emptyTimeline(), records.slice(4));
  assert.equal(compactionBlocks(beforePaging.blocks, [], claudeSession).length, beforePaging.blocks.length);
  const live = applyEvents(emptyTimeline(), records);
  const replay = applyEvents(beforePaging, records.slice(0, 4), "older");
  const compacted = applyEvents(live, Array.from({ length: 5001 }, (_, index) =>
    claudeEvent(index + 10, { type: "message_delta", itemId: "later", text: "x" }, 100)));
  for (const timeline of [live, replay, compacted]) {
    const displayed = compactionBlocks(timeline.blocks, [], claudeSession);
    const rows = groupBlocks(displayed);
    assert.deepEqual(rows.slice(0, 3).map(row => row.key), ["e:1", "t:compact", "e:9"]);
    assert.equal(displayed.find(isCompaction).compaction.summary, "Kept the active work.");
    assert.deepEqual(displayed.find(isCompaction).compactionCommand, {
      invocation: "/compact", context: "Ran directly in Claude Code.", output: "Compacted",
      blockKeys: ["m:caveat:0", "m:invoke:0", "m:invoke:0:part:1", "m:invoke:0:part:2", "m:out:0"],
    });
    assert.equal(timelineAnchorIndex(rows, "group:m:caveat:0"), 1);
    assert.equal(timeline.blocks.some(block => block.key === "m:out:0"), true);
  }
});

test("Claude compact stdout links a terminal boundary while nearby commands and automatic compactions stay separate", () => {
  // Some older transcripts stored the invocation as one unsplit event.
  const invocation = claudeEvent(3, { type: "message", role: "user", itemId: "invoke:0",
    text: "<command-name>/compact</command-name><command-message>Keep current work</command-message><command-args>focus</command-args>",
    injected: { kind: "command", label: "Command context" }, raw: { uuid: "invoke" } }, 9);
  const records = [
    claudeEvent(1, { type: "tool_call_update", callId: "terminal", status: "completed", compaction: { trigger: "manual" } }, 96),
    claudeEvent(2, { type: "tool_call_update", callId: "auto", status: "completed", compaction: { trigger: "auto" } }, 96),
    invocation,
    ...claudeMessage(4, "out", "invoke", "<local-command-stdout>Compacted at terminal</local-command-stdout>", 96.1),
    ...claudeMessage(5, "model", "out", "<command-name>/model</command-name>", 96.1),
    ...claudeMessage(6, "model-out", "model", "<local-command-stdout>Selected Sonnet</local-command-stdout>", 96.1),
  ];
  const displayed = compactionBlocks(applyEvents(emptyTimeline(), records).blocks, [], claudeSession);
  assert.deepEqual(displayed.map(block => block.key), ["t:terminal", "t:auto", "m:model:0", "m:model-out:0"]);
  assert.deepEqual(displayed[0].compactionCommand, {
    invocation: "/compact focus", context: "Keep current work", output: "Compacted at terminal", blockKeys: ["m:invoke:0", "m:out:0"],
  });
  assert.equal(displayed[1].compactionCommand, undefined);
});

test("automatic compaction does not consume a manual request and queued actions stay queued", () => {
  const block = { k: "tool", name: "context_compaction", key: "t:auto", ts: at(10), status: "running", output: "", compaction: { trigger: "auto" } };
  assert.equal(compactionBlocks([block], [job()], session).length, 2);
  assert.equal(compactionBlocks([], [job({ state: "queued" })], session).length, 0);
});

test("legacy compaction extracts bounded metadata and never retains raw history", () => {
  let timeline = applyEvents(emptyTimeline(), [event(1, { type: "other", label: "Context compaction", raw: {
    compactMetadata: { trigger: "manual", preTokens: 141764, postTokens: 10228, durationMs: 31642 }, replacement_history: ["private raw history"],
  } })]);
  assert.equal(timeline.blocks[0].name, "context_compaction");
  assert.equal(timeline.blocks[0].status, "completed");
  assert.equal(JSON.stringify(timeline.blocks).includes("private raw history"), false);
  timeline = applyEvents(timeline, Array.from({ length: 5001 }, (_, index) => event(index + 2, { type: "message", role: "assistant", itemId: "delta", text: "done" })));
  timeline = applyEvents(timeline, [event(0, { type: "message", role: "user", text: "Earlier" })], "older");
  assert.equal(timeline.blocks.find(isCompaction).status, "completed");
});

test("failed compaction owns a matching job, snapshot and error marker only once", () => {
  const native = { k: "tool", name: "context_compaction", key: "t:fail", seq: 1, ts: at(9), endTs: at(12), status: "failed", output: "Compaction timed out", compaction: {} };
  const blocks = compactionBlocks([native, { k: "status", key: "e:2", ts: at(12), status: "error", error: native.output }],
    [job({ state: "failed", endedAt: at(12), error: native.output })], { ...session, compactError: native.output });
  assert.equal(blocks.filter(isCompaction).length, 1);
  assert.equal(groupBlocks(blocks).length, 1);
});

test("historical compaction appended by migration returns to its timestamp without sorting other blocks", () => {
  const blocks = applyEvents(emptyTimeline(), [
    event(1, { type: "message", role: "user", text: "Before" }, 1),
    event(2, { type: "message", role: "assistant", text: "After" }, 20),
    event(3, { type: "message", role: "assistant", text: "Out of order ordinary message" }, 15),
    event(4, { type: "tool_call", name: "context_compaction", callId: "historical", compaction: {} }, 10),
    event(5, { type: "tool_call_update", callId: "historical", status: "completed" }, 12),
  ]).blocks;
  assert.deepEqual(compactionBlocks(blocks, [], session).map(block => block.key), ["e:1", "t:historical", "e:2", "e:3"]);
});

test("completed compaction jobs outside the loaded history do not reappear at the tail", () => {
  const blocks = applyEvents(emptyTimeline(), [event(20, { type: "message", role: "assistant", text: "Latest reply" }, 30)]).blocks;
  const completed = job({ state: "completed", endedAt: at(12) });
  assert.deepEqual(compactionBlocks(blocks, [completed], session), blocks);
  assert.equal(compactionBlocks(blocks, [job()], { ...session, status: "compacting" }).filter(isCompaction).length, 1);
  const older = applyEvents(emptyTimeline(), [
    event(1, { type: "message", role: "user", text: "Before" }, 1),
    event(2, { type: "tool_call", name: "context_compaction", callId: "native", compaction: { summary: "Summary" } }, 10),
    event(3, { type: "tool_call_update", callId: "native", status: "completed" }, 12),
    event(20, { type: "message", role: "assistant", text: "Latest reply" }, 30),
  ]).blocks;
  const replay = compactionBlocks(older, [completed], session);
  assert.deepEqual(replay.map(block => block.key), ["e:1", "compact-job:job", "e:20"]);
  assert.equal(replay[1].compaction.summary, "Summary");
});

test("job feedback stays at the compaction time before and after its native record arrives", () => {
  const records = [
    event(1, { type: "message", role: "user", text: "Before" }, 1),
    event(2, { type: "message", role: "assistant", text: "After" }, 20),
    event(3, { type: "message", role: "assistant", text: "Out of order reply" }, 15),
  ];
  const completed = job({ state: "completed", endedAt: at(12) });
  const pending = compactionBlocks(applyEvents(emptyTimeline(), records).blocks, [completed], session);
  const native = compactionBlocks(applyEvents(emptyTimeline(), [...records,
    event(4, { type: "tool_call", name: "context_compaction", callId: "native", compaction: {} }, 10),
    event(5, { type: "tool_call_update", callId: "native", status: "completed" }, 12),
  ]).blocks, [completed], session);
  for (const blocks of [pending, native]) assert.deepEqual(blocks.map(block => block.key), ["e:1", "compact-job:job", "e:2", "e:3"]);
});

const preamble = "Another language model started to solve this problem and produced a summary of its thinking process. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:\n";

test("Codex summary copies belong only to the compaction dropdown in live and paged history", () => {
  const content = "## Task and user expectations\n\nKeep the current task and progress.";
  const records = [
    event(1, { type: "message", role: "user", text: "Continue" }, 1),
    event(2, { type: "tool_call", name: "context_compaction", callId: "compact", compaction: {} }, 9),
    event(3, { type: "reasoning", text: "Finishing compaction" }, 10),
    event(4, { type: "message", role: "assistant", itemId: "summary", text: content }, 11),
    event(5, { type: "tool_call_update", callId: "compact", status: "completed", compaction: { summary: preamble + content.replaceAll("\n", "\r\n") } }, 12),
    event(6, { type: "message", role: "assistant", text: "Continuing work" }, 15),
    event(7, { type: "message", role: "user", text: content }, 16),
    event(8, { type: "message", role: "assistant", text: content }, 20),
  ];
  const live = applyEvents(emptyTimeline(), records);
  const replay = applyEvents(applyEvents(emptyTimeline(), records.slice(4)), records.slice(0, 4), "older");
  for (const timeline of [live, replay]) {
    const blocks = compactionBlocks(timeline.blocks, [], session);
    assert.equal(blocks.some(block => block.key === "m:summary"), false);
    assert.deepEqual(blocks.filter(block => block.k === "msg").map(block => block.text), ["Continue", "Continuing work", content, content]);
    assert.equal(blocks.find(isCompaction).compaction.summary, preamble + content.replaceAll("\n", "\r\n"));
    assert.equal(timeline.blocks.some(block => block.key === "m:summary"), true);
  }
});

test("summary matching handles streaming and bounded text while preserving distinct messages", () => {
  const content = "## Task\n\n" + "Current progress. ".repeat(1000);
  const timeline = applyEvents(emptyTimeline(), [
    event(1, { type: "tool_call", name: "context_compaction", callId: "compact", compaction: { summary: preamble + content.slice(0, 15000) + " [truncated]" } }, 9),
    event(2, { type: "message_delta", itemId: "delta", text: content.slice(0, 100) }, 10),
    event(3, { type: "message", role: "assistant", itemId: "bounded", text: content.slice(0, 16000) + " [truncated]" }, 11),
    event(4, { type: "message", role: "assistant", text: "A different answer" }, 11),
    event(5, { type: "message", role: "assistant", text: content, files: [{ name: "notes.txt", path: "notes.txt" }] }, 11),
    event(6, { type: "message", role: "assistant", text: content, questions: [{ question: "Continue?", options: [] }] }, 11),
    event(7, { type: "tool_call_update", callId: "compact", status: "completed" }, 12),
  ]);
  const visible = compactionBlocks(timeline.blocks, [], session);
  assert.equal(visible.some(block => block.key === "m:delta" || block.key === "m:bounded"), false);
  assert.equal(visible.filter(block => block.k === "msg").length, 3);
});

test("late native identity convergence survives older replay and timeline pruning", () => {
  const call = (seq, id, seconds, compaction = {}) => event(seq, { type: "tool_call", name: "context_compaction", callId: id, compaction }, seconds);
  const update = (seq, id, compaction) => event(seq, { type: "tool_call_update", callId: id, status: "completed", compaction }, 12);
  let timeline = applyEvents(emptyTimeline(), [call(1, "boundary", 10, { beforeTokens: 141764 }), update(2, "boundary", { summary: "Compaction summary" }), call(3, "live", 9)]);
  assert.equal(timeline.blocks.filter(isCompaction).length, 2);
  timeline = applyEvents(timeline, [update(4, "boundary", { mergedCallIds: ["live"], durationMs: 31642 })]);
  assert.equal(timeline.blocks.filter(isCompaction).length, 1);
  assert.equal(timeline.blocks[0].key, "t:boundary");
  assert.equal(timeline.blocks[0].ts, at(9));
  assert.equal(timeline.blocks[0].compaction.beforeTokens, 141764);
  assert.equal(timeline.blocks[0].compaction.summary, "Compaction summary");
  timeline = applyEvents(timeline, [call(0, "live", 8)], "older");
  assert.equal(timeline.blocks.filter(isCompaction).length, 1);
  assert.equal(timeline.blocks[0].ts, at(8));
  timeline = applyEvents(timeline, [call(5, "third", 11), update(6, "third", { mergedCallIds: ["boundary"] })]);
  assert.equal(timeline.blocks.filter(isCompaction).length, 1);
  timeline = applyEvents(timeline, Array.from({ length: 5001 }, (_, index) => event(index + 7, { type: "message", role: "assistant", itemId: "latest", text: "done" })));
  timeline = applyEvents(timeline, [call(1, "live", 8)], "older");
  assert.equal(timeline.blocks.filter(isCompaction).length, 1);
  assert.equal(timeline.blocks.find(isCompaction).key, "t:third");
  assert.equal(timeline.blocks.find(isCompaction).status, "completed");
});
