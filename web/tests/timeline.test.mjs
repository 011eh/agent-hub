import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEvents, emptyTimeline, groupBlocks, isHookFeedback, timelineAnchorIndex } from "../src/timeline.ts";
import { mergeToolRows, mergedToolLabel } from "../src/toolRows.ts";
import { commonDirectory, relativeToolPath } from "../src/toolPaths.ts";
import { dismissErrors, effectiveStatus, inheritErrorAcknowledgment, isErrorDismissed } from "../src/errorAcknowledgment.ts";
import { initialLocale } from "../src/strings.ts";
import { processSummarySteps } from "../src/toolSummary.ts";
import { hasVisibleText, hasSessionContent } from "../../src/model/session.ts";

const event = (seq, record) => ({
  sessionId: "test:fake:session",
  seq,
  ts: "2026-11-27T12:00:00.000Z",
  ...record,
});

test("completion order survives equal timestamps, late output, compaction and history replay", () => {
  let timeline = applyEvents(emptyTimeline(), [
    event(1, { type: "tool_call", callId: "slow", name: "exec" }),
    event(2, { type: "tool_call", callId: "fast", name: "Read" }),
    event(3, { type: "tool_call_update", callId: "fast", status: "completed" }),
    event(4, { type: "tool_call_update", callId: "slow", status: "failed" }),
  ]);
  const order = value => processSummarySteps(value.blocks.filter(block => block.k === "tool")).completed.map(block => block.key);
  assert.deepEqual(order(timeline), ["t:fast", "t:slow"]);
  timeline = applyEvents(timeline, Array.from({ length: 5001 }, (_, index) => event(index + 5, {
    type: "tool_call_update", callId: "fast", status: "completed", outputDelta: "x", ts: "2026-11-27T12:00:20.000Z",
  })));
  assert.deepEqual(order(timeline), ["t:fast", "t:slow"]);
  timeline = applyEvents(timeline, [event(0, { type: "message", role: "user", text: "Earlier prompt" })], "older");
  assert.deepEqual(order(timeline), ["t:fast", "t:slow"]);
  assert.equal(timeline.blocks.find(block => block.key === "t:fast").endSeq, 3);
  assert.equal(timeline.blocks.find(block => block.key === "t:fast").endTs, "2026-11-27T12:00:00.000Z");
  timeline = applyEvents(timeline, [event(5006, { type: "tool_call_update", callId: "fast", status: "running" })]);
  assert.equal(timeline.blocks.find(block => block.key === "t:fast").endSeq, undefined);
  timeline = applyEvents(timeline, [event(5007, { type: "tool_call_update", callId: "fast", status: "completed" })]);
  assert.deepEqual(order(timeline), ["t:slow", "t:fast"]);
});

test("running output streamed after a result does not reopen the call", () => {
  const records = [
    event(1, { type: "tool_call", callId: "bg", name: "command" }),
    event(2, { type: "tool_call_update", callId: "bg", status: "running", outputDelta: "live" }),
    event(3, { type: "tool_call_update", callId: "bg", status: "completed", output: "final" }),
    event(4, { type: "tool_call_update", callId: "bg", status: "running", outputDelta: "late" }),
  ];
  const live = records.reduce((timeline, record) => applyEvents(timeline, [record]), emptyTimeline());
  for (const timeline of [live, applyEvents(emptyTimeline(), records)]) {
    const block = timeline.blocks.find(block => block.key === "t:bg");
    assert.equal(block.status, "completed");
    assert.equal(block.output, "final");
    assert.equal(block.endSeq, 3);
  }
});

test("blank messages do not split a process group", () => {
  const tool = key => ({ key, k: "tool", name: "exec" });
  const message = (key, text, extra = {}) => ({ key, k: "msg", role: "assistant", text, ...extra });
  const rows = groupBlocks([tool("t:1"), message("blank", " "), message("zero-width", "\u200b"), tool("t:2"), message("image", "", { images: [{}] }), tool("t:3")]);
  assert.deepEqual(rows.map(row => row.blocks.map(block => block.key)), [["t:1", "t:2"], ["image"], ["t:3"]]);
});

test("zero-width-only messages are not visible session content", () => {
  assert.equal(hasVisibleText(" \n\u200b\u2060\ufeff "), false);
  assert.equal(hasVisibleText("hello \u200b world"), true);
  assert.equal(hasVisibleText("👩‍💻"), true);
  assert.equal(hasSessionContent({ type: "message", role: "assistant", text: "\u200b" }), false);
  assert.equal(hasSessionContent({ type: "message", role: "assistant", text: "", images: [{ src: "/image" }] }), true);
});

test("native Hook feedback keeps its identity through compaction and older history without folding or failure suppression", () => {
  const records = [
    event(1, { type: "tool_call", callId: "before", name: "Read" }),
    event(2, { type: "message", role: "system", itemId: "hook:native-command", text: "Native response" }),
    event(3, { type: "tool_call", callId: "after", name: "Read" }),
    event(4, { type: "status_changed", status: "error", error: "Native response" }),
  ];
  const live = applyEvents(emptyTimeline(), records);
  const compacted = applyEvents(live, Array.from({ length: 5001 }, (_, index) => event(index + 5, {
    type: "tool_call_update", callId: "after", status: "completed", outputDelta: "x",
  })));
  const replay = applyEvents(applyEvents(emptyTimeline(), records.slice(2)), records.slice(0, 2), "older");
  for (const timeline of [live, compacted, replay]) {
    const rows = groupBlocks(timeline.blocks, false, true);
    const row = rows.find(row => row.blocks.some(isHookFeedback));
    assert.equal(row.key, "m:hook:native-command");
    assert.equal(row.blocks.length, 1);
    assert.equal(row.kind, undefined);
    assert.equal(row.blocks[0].text, "Native response");
    assert.equal(isHookFeedback({ ...row.blocks[0], injected: { label: "Context" } }), false);
    assert.equal(isHookFeedback({ ...row.blocks[0], key: "m:ordinary" }), false);
    assert.equal(isHookFeedback({ ...row.blocks[0], role: "user" }), false);
  }
});

test("Codex tool call text folds into activity without creating tool calls", () => {
  const codex = (seq, record) => event(seq, { sessionId: "test:codex:session", ...record });
  const samples = [
    ' to=clock.sleep 代号  奇米影视json\n{"duration_ms":60000}',
    ' to=clock.sleep 代号 码\n{"duration_ms":60000}',
    ' to=functions.exec 代号  code\nconst r = await tools.exec_command({cmd:"Get-Date"}); text(r.output);',
    ' to=clock__curr_time 代号  code\n{}',
    ' to=functions.exec code\ntext(await tools.clock__curr_time({}));',
  ];
  const records = [
    codex(1, { type: "reasoning", text: "Wait for the result" }),
    ...samples.map((text, index) => codex(index + 2, { type: "message", role: "assistant", text })),
    codex(7, { type: "tool_call", callId: "real", name: "command" }),
    codex(8, { type: "message", role: "assistant", text: "Done." }),
    codex(9, { type: "message", role: "user", text: samples[0] }),
    codex(10, { type: "message", role: "assistant", text: `Example:\n\`\`\`text\n${samples[0]}\n\`\`\`` }),
    codex(11, { type: "message", role: "assistant", text: "to=clock.sleep code\nThis is a description." }),
    event(12, { type: "message", role: "assistant", text: samples[0] }),
  ];
  const timeline = applyEvents(emptyTimeline(), records);
  assert.deepEqual(timeline.blocks.filter(block => block.injected?.kind === "tool_call_text").map(block => block.text), samples);
  assert.deepEqual(timeline.blocks.filter(block => block.k === "tool").map(block => block.key), ["t:real"]);
  const rows = groupBlocks(timeline.blocks);
  assert.equal(rows[0].kind, "process");
  assert.equal(rows[0].blocks.length, 7);
  assert.equal(rows.length, 6);
});

test("Codex streamed tool call text stays folded and final messages replace deltas", () => {
  const codex = (seq, record) => event(seq, { sessionId: "test:codex:session", itemId: "answer", ...record });
  let timeline = emptyTimeline();
  const fragments = [" to=functions.", "exec 代号 code\n", "text(await tools.", "clock__curr_time({}));"];
  fragments.forEach((text, index) => {
    timeline = applyEvents(timeline, [codex(index + 1, { type: "message_delta", text })]);
  });
  assert.equal(timeline.blocks.length, 1);
  assert.equal(timeline.blocks[0].injected?.kind, "tool_call_text");
  assert.equal(timeline.blocks[0].text, fragments.join(""));
  timeline = applyEvents(timeline, [codex(5, { type: "message", role: "assistant", text: fragments.join("") })]);
  assert.equal(timeline.blocks[0].injected?.kind, "tool_call_text");
  assert.equal(timeline.blocks[0].streaming, false);
  timeline = applyEvents(timeline, [codex(6, { type: "message", role: "assistant", text: "The current time is 12:00." })]);
  assert.equal(timeline.blocks[0].injected, undefined);
  assert.equal(timeline.blocks[0].text, "The current time is 12:00.");
});

test("history anchors survive a singleton tool becoming a group and a group gaining earlier tools", () => {
  const tool = index => ({ key: `t:${index}`, k: "tool", name: "shell" });
  const rows = groupBlocks([tool(1), tool(2), tool(3), { key: "reply", k: "msg", role: "assistant", text: "Reply" }]);
  assert.equal(timelineAnchorIndex(rows, "t:3"), 0);
  assert.equal(timelineAnchorIndex(rows, "group:t:2"), 0);
  assert.equal(timelineAnchorIndex(rows, "reply"), 1);
  assert.equal(timelineAnchorIndex(rows, "missing"), -1);
});

test("process groups span reasoning and every tool kind in timeline order", () => {
  const tool = (key, changes = {}) => ({ key, k: "tool", name: "exec", status: "completed", ...changes });
  const reasoning = (key) => ({ key, k: "reasoning", text: "Consider the next step" });
  const steps = [reasoning("r:start"), tool("t:read", { name: "Read" }), reasoning("r:middle"), tool("t:agent", { name: "Agent" }), tool("t:background", { background: true, taskId: "task", status: "running" })];
  const row = groupBlocks(steps)[0];
  assert.equal(row.kind, "process");
  assert.equal(row.key, "group:r:start");
  assert.deepEqual(row.blocks, steps);
  const hidden = groupBlocks(steps, false);
  assert.equal(hidden.length, 1);
  assert.equal(hidden[0].key, row.key);
  assert.equal(timelineAnchorIndex(hidden, "r:middle"), 0);
  assert.equal(timelineAnchorIndex(hidden, "group:r:start"), 0);
  assert.equal(timelineAnchorIndex(hidden, "group:t:read"), 0);
});

test("reasoning-only groups disappear when reasoning is hidden and singleton identities stay stable", () => {
  const reasoning = { key: "r:first", k: "reasoning", text: "Think" };
  const first = groupBlocks([reasoning])[0];
  assert.equal(first.key, "group:r:first");
  assert.equal(first.blocks.length, 1);
  assert.equal(groupBlocks([reasoning, { ...reasoning, key: "r:second" }])[0].key, first.key);
  assert.deepEqual(groupBlocks([reasoning], false), []);
  assert.deepEqual(groupBlocks([reasoning, { ...reasoning, key: "r:second" }], false), []);
  const tool = { key: "t:first", k: "tool", name: "exec" };
  assert.equal(groupBlocks([tool])[0].key, groupBlocks([tool, reasoning])[0].key);
});

test("anchors move to a visible neighbor when a reasoning-only group is hidden", () => {
  const reasoning = { key: "r:only", k: "reasoning", text: "Think" };
  const message = { key: "reply", k: "msg", role: "assistant", text: "Reply" };
  const source = groupBlocks([reasoning, message]);
  const hidden = groupBlocks([reasoning, message], false);
  assert.equal(timelineAnchorIndex(hidden, "group:r:only", source), 0);
  assert.equal(hidden[0].key, "reply");
  const tail = groupBlocks([message, reasoning]);
  assert.equal(timelineAnchorIndex(groupBlocks([message, reasoning], false), "r:only", tail), 0);
  assert.equal(timelineAnchorIndex([], "r:only", groupBlocks([reasoning])), -1);
});

test("messages, injections, approvals, plans and status errors break process groups", () => {
  const tool = { key: "t:before", k: "tool", name: "exec" };
  for (const boundary of [
    { key: "message", k: "msg", role: "assistant", text: "Next" },
    { key: "injection", k: "msg", role: "user", text: "Context", injected: { label: "Context" } },
    { key: "approval", k: "approval", text: "Allow?" },
    { key: "plan", k: "plan", entries: [] },
    { key: "error", k: "status", status: "error", error: "Failed" },
  ]) {
    const rows = groupBlocks([tool, boundary, { ...tool, key: "t:after" }]);
    assert.deepEqual(rows.map(row => row.key), ["group:t:before", boundary.key, "group:t:after"]);
  }
});

test("invisible status updates are transparent to process grouping", () => {
  const tool = { key: "t:first", k: "tool", name: "exec" };
  const reasoning = { key: "r:middle", k: "reasoning", text: "Think" };
  const hiddenStatuses = [
    { key: "start", k: "status", status: "running" },
    { key: "complete", k: "status", status: "idle", marker: "completed" },
    { key: "interrupt", k: "status", status: "idle", marker: "interrupted" },
  ];
  const steps = [tool, hiddenStatuses[0], reasoning, hiddenStatuses[1], { ...tool, key: "t:second" }, hiddenStatuses[2]];
  const rows = groupBlocks(steps);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].blocks.map(block => block.key), ["t:first", "r:middle", "t:second"]);
  assert.deepEqual(groupBlocks(hiddenStatuses), []);
  for (const error of [
    { key: "error-status", k: "status", status: "error" },
    { key: "error-marker", k: "status", status: "idle", marker: "error" },
  ]) {
    assert.deepEqual(groupBlocks([tool, error, reasoning]).map(row => row.key), ["group:t:first", error.key, "group:r:middle"]);
  }
});

test("merged labels count calls, commands and edits merge, failures split rows, and paths keep sibling directories", () => {
  const call = (key, name, changes = {}) => ({ key, seq: 1, ts: "2026-11-28T01:00:00Z", k: "tool", name, status: "completed", output: "ok", ...changes });
  assert.equal(mergedToolLabel([call("a", "View"), call("b", "Read"), call("c", "Read")]), "Read ×3");
  const calls = [call("a", "exec"), call("b", "command"), call("c", "exec"), call("d", "bash", { exitCode: 1 }), call("e", "exec"), call("f", "exec", { status: "failed" }), call("g", "Edit"), call("h", "Edit")];
  assert.deepEqual(mergeToolRows(calls).map(row => row.calls.length), [3, 1, 1, 1, 2]);
  assert.equal(mergedToolLabel(mergeToolRows(calls)[0].calls), "exec ×3");
  const paths = ["./src\\sources\\codex\\mapping.ts", "./src\\sources\\claude\\index.ts"];
  const directory = commonDirectory(paths);
  assert.deepEqual(paths.map(path => relativeToolPath(path, directory)), ["codex\\mapping.ts", "claude\\index.ts"]);
});

test("locale detection respects the saved preference and English counts use singular and plural", async () => {
  assert.equal(initialLocale("en", "zh-CN"), "en");
  assert.equal(initialLocale(undefined, "zh-TW"), "zh");
  assert.equal(initialLocale("invalid", "de-DE"), "en");
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { language: "en-US" } });
  try {
    const english = await import("../src/strings.ts?english-counts");
    assert.equal(english.toolCount("toolsRead", 1), "Read 1 file");
    assert.equal(english.toolCount("toolsRead", 3), "Read 3 files");
  } finally {
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    else delete globalThis.navigator;
  }
});

test("acknowledgment clears the current error and leaves newer errors visible", () => {
  const at = "2026-11-28T01:00:00Z";
  const entries = { session: at };
  const session = { sessionId: "session", status: "error", lastError: { at, message: "error" } };
  assert.equal(effectiveStatus(session, entries), "idle");
  assert.equal(isErrorDismissed("session", at, entries), true);
  assert.equal(effectiveStatus({ ...session, lastError: { ...session.lastError, at: "2026-11-28T01:00:01Z" } }, entries), "error");
  const timeline = applyEvents(emptyTimeline(), [event(1, { type: "status_changed", status: "error", marker: "error", error: "same" }), event(2, { type: "status_changed", status: "error", marker: "error", error: "same", ts: "2026-11-28T01:00:01Z" })]);
  assert.equal(groupBlocks(timeline.blocks).length, 2);
});

test("acknowledgment follows a confirmed local cache identity change and keeps newer failures visible", () => {
  const at = "2026-12-02T01:02:03.456Z";
  const session = { sessionId: "new-host:claude:renamed", previousSessionId: "old-host:claude:renamed", status: "error", lastError: { at, message: "same error" } };
  dismissErrors([{ sessionId: session.previousSessionId, ts: at }]);
  inheritErrorAcknowledgment(session);
  assert.equal(effectiveStatus(session), "idle");
  assert.equal(effectiveStatus({ ...session, lastError: { at: "2026-12-02T01:02:04Z", message: "same error" } }), "error");
  assert.equal(effectiveStatus({ ...session, sessionId: "another-host:claude:renamed", previousSessionId: undefined }), "error");
});

test("injected metadata survives folding, compaction and paging and only adjacent injections group", () => {
  const injection = { kind: "environment", label: "环境上下文" };
  const messages = [
    event(1, { type: "message", role: "user", text: "context A", injected: injection }),
    event(2, { type: "message", role: "user", text: "context B", injected: injection }),
    event(3, { type: "message", role: "user", text: "<typed XML>" }),
    event(4, { type: "message", role: "user", text: "context C", injected: injection }),
  ];
  const timeline = applyEvents(applyEvents(emptyTimeline(), messages.slice(2)), messages.slice(0, 2), "older");
  assert.deepEqual(groupBlocks(timeline.blocks).map(row => row.blocks.length), [2, 1, 1]);
  assert.deepEqual(timeline.blocks[0].injected, injection);
  const filler = Array.from({ length: 5000 }, (_, index) => event(index + 5, { type: "message_delta", itemId: "delta", text: "x" }));
  const compacted = applyEvents(timeline, filler);
  assert.deepEqual(compacted.events.get(1).injected, injection);
  assert.deepEqual(applyEvents(compacted, [event(0, { type: "message", role: "assistant", text: "older" })], "older").blocks[1].injected, injection);
});

test("compact activity retains injected-only and message-only groups when reasoning is hidden", () => {
  const context = { key: "m:context", k: "msg", role: "user", text: "Initial context", injected: { kind: "environment", label: "Environment" } };
  const message = { key: "m:agent", k: "subagent_message", sender: "/root", recipient: "/root/worker", text: "Inspect the source" };
  const reasoning = { key: "r:only", k: "reasoning", text: "Think" };
  for (const blocks of [[message], [reasoning, context, message]]) {
    const rows = groupBlocks(blocks, false, true);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, "process");
    assert.deepEqual(rows[0].blocks.map(block => block.key), blocks.map(block => block.key));
  }
  assert.deepEqual(groupBlocks([reasoning], false, true), []);
  assert.equal(groupBlocks([context], false, true)[0].kind, "injected");
  const skill = { ...context, key: "m:skill", injected: { kind: "skill", label: "Skill" } };
  const step = key => ({ key, k: "tool", name: "Read" });
  assert.deepEqual(groupBlocks([step("t:1"), skill, step("t:2")], false, true).map(row => row.blocks.length), [3]);
});

test("image path context is hidden and other injected context stays", () => {
  const context = (key, text) => ({ key, k: "msg", role: "user", text, injected: { kind: "other", label: "Context" } });
  const rows = groupBlocks([context("m:image", "[Image: source: C:\\tmp\\1.png]\n[Image: source: C:\\tmp\\2.png]"), context("m:note", "[Image: source: C:\\tmp\\1.png]\nKeep this note")]);
  assert.deepEqual(rows.flatMap(row => row.blocks.map(block => block.key)), ["m:note"]);
});

test("prepending reconciles partial messages and tool updates without duplicating live frames", () => {
  const tail = [
    event(3, { type: "message_delta", itemId: "answer", text: "world" }),
    event(5, {
      type: "tool_call_update",
      callId: "tool",
      status: "failed",
      output: "error",
      exitCode: 1,
    }),
  ];
  const live = applyEvents(emptyTimeline(), tail);
  const older = [
    event(1, { type: "message", role: "user", text: "hello" }),
    event(2, { type: "message_delta", itemId: "answer", text: "hello " }),
    event(4, {
      type: "tool_call",
      callId: "tool",
      name: "shell",
      input: "node test.js",
    }),
  ];
  const merged = applyEvents(live, older, "older");
  assert.deepEqual(
    merged.blocks.map((block) => block.k),
    ["msg", "msg", "tool"],
  );
  assert.equal(merged.blocks[1].text, "hello world");
  assert.equal(merged.blocks[2].name, "shell");
  assert.equal(merged.blocks[2].output, "error");
  assert.equal(merged.blocks[2].status, "failed");
  assert.equal(applyEvents(merged, tail), merged);
  const final = applyEvents(merged, [
    event(6, {
      type: "message",
      role: "assistant",
      itemId: "answer",
      text: "final",
    }),
  ]);
  assert.equal(final.blocks[1].text, "final");
  assert.equal(final.blocks[0], merged.blocks[0]);
  assert.equal(final.blocks[2], merged.blocks[2]);
});

test("long delta streams compact without losing text and history stays bounded in either direction", () => {
  const deltas = Array.from({ length: 6000 }, (_, index) =>
    event(index + 1, { type: "message_delta", itemId: "answer", text: "x" }),
  );
  let timeline = applyEvents(emptyTimeline(), deltas);
  assert.equal(timeline.blocks.length, 1);
  assert.equal(timeline.blocks[0].text.length, 6000);
  timeline = applyEvents(timeline, [
    event(6001, { type: "message_delta", itemId: "answer", text: "y" }),
  ]);
  assert.equal(timeline.blocks[0].text, "x".repeat(6000) + "y");
  timeline = applyEvents(
    timeline,
    [event(0, { type: "message", role: "user", text: "older" })],
    "older",
  );
  assert.equal(timeline.blocks[1].text, "x".repeat(6000) + "y");
  const history = Array.from({ length: 6000 }, (_, index) =>
    event(index + 10000, {
      type: "message",
      role: "assistant",
      text: `message ${index}`,
    }),
  );
  timeline = applyEvents(emptyTimeline(), history);
  assert.equal(timeline.blocks.length, 5000);
  assert.equal(timeline.trimmed, true);
  assert.equal(timeline.firstSeq, 11000);
  const previous = applyEvents(timeline, history.slice(0, 500), "older");
  assert.equal(previous.blocks.length, 5000);
  assert.equal(previous.firstSeq, 10000);
  assert.equal(previous.trimmed, true);
});

test("a process group identity survives appended calls, streaming and failures", () => {
  let timeline = applyEvents(emptyTimeline(), [
    event(1, { type: "tool_call", callId: "a", name: "first" }),
    event(2, { type: "tool_call_update", callId: "a", status: "completed" }),
    event(3, { type: "tool_call", callId: "b", name: "second" }),
    event(4, { type: "tool_call_update", callId: "b", status: "completed" }),
    event(5, { type: "tool_call", callId: "c", name: "third" }),
    event(6, { type: "tool_call_update", callId: "c", status: "completed" }),
  ]);
  const firstGroup = groupBlocks(timeline.blocks)[0].key;
  assert.equal(groupBlocks(timeline.blocks)[0].blocks.length, 3);
  timeline = applyEvents(timeline, [
    event(7, { type: "message", role: "assistant", text: "next step" }),
    event(8, { type: "tool_call", callId: "d", name: "fourth" }),
  ]);
  const standalone = groupBlocks(timeline.blocks).at(-1);
  assert.equal(standalone.key, "group:t:d");
  assert.equal(standalone.blocks.length, 1);
  timeline = applyEvents(timeline, [event(9, { type: "tool_call", callId: "e", name: "fifth" })]);
  const rows = groupBlocks(timeline.blocks);
  const latest = rows.at(-1);
  assert.equal(rows[0].key, firstGroup);
  assert.equal(latest.key, "group:t:d");
  assert.notEqual(latest.key, firstGroup);
  assert.deepEqual(latest.blocks.map(block => block.key), ["t:d", "t:e"]);
  timeline = applyEvents(timeline, [
    event(10, { type: "tool_call", callId: "f", name: "sixth" }),
    event(11, { type: "tool_call_update", callId: "d", status: "completed" }),
    event(12, { type: "tool_call", callId: "g", name: "seventh" }),
  ]);
  const grown = groupBlocks(timeline.blocks).at(-1);
  assert.deepEqual(grown.blocks.map(block => block.key), ["t:d", "t:e", "t:f", "t:g"]);
  assert.equal(grown.key, latest.key);
  timeline = applyEvents(timeline, [event(13, { type: "tool_call_update", callId: "f", status: "failed", exitCode: 1 })]);
  const failed = groupBlocks(timeline.blocks).at(-1);
  assert.equal(failed.key, latest.key);
  assert.equal(failed.blocks.find(block => block.key === "t:f").status, "failed");
  assert.deepEqual(groupBlocks([]), []);
});

test("persisted failure copies prefer details and remain distinct across turns, time and history compaction", () => {
  const at = offset => new Date(Date.parse("2026-11-27T12:00:00Z") + offset).toISOString();
  const raw = JSON.stringify({ error: { message: "Failure detail", code: "fixture" } });
  const records = [
    event(1, { ts: at(0), type: "status_changed", status: "error", error: "Codex thread failed" }),
    event(2, { ts: at(1), type: "status_changed", status: "error", error: raw, turnId: "one" }),
    event(3, { ts: at(25), type: "status_changed", status: "error", error: "Failure detail" }),
    event(4, { ts: at(26), type: "message", role: "system", text: "Failure detail" }),
    event(5, { ts: at(27), type: "message", role: "system", text: "Keep unrelated diagnostics" }),
    event(6, { ts: at(28), type: "status_changed", status: "error", error: "Different failure", turnId: "one" }),
    event(7, { ts: at(29), type: "status_changed", status: "error", error: raw, turnId: "two" }),
    event(8, { ts: at(1000), type: "status_changed", status: "error", error: raw }),
    event(9, { ts: at(1010), type: "status_changed", status: "running" }),
    event(10, { ts: at(1020), type: "status_changed", status: "error", error: raw }),
    event(11, { ts: at(1030), type: "message", role: "user", text: "Another prompt" }),
    event(12, { ts: at(1040), type: "status_changed", status: "error", error: raw }),
    event(13, { ts: at(5000), type: "status_changed", status: "error", error: raw, turnId: "two" }),
  ];
  const verify = timeline => {
    const visible = groupBlocks(timeline.blocks).flatMap(row => row.blocks);
    const failures = visible.filter(block => block.k === "status");
    assert.equal(failures.length, 6);
    assert.equal(failures[0].error, raw);
    assert.equal(failures[0].ts, at(25));
    assert.equal(isErrorDismissed("session", failures[0].acknowledgmentAt, { session: at(1) }), true);
    assert.equal(visible.some(block => block.k === "msg" && block.text === "Failure detail"), false);
    assert.equal(visible.some(block => block.k === "msg" && block.text === "Keep unrelated diagnostics"), true);
  };
  verify(applyEvents(emptyTimeline(), records));
  let replay = applyEvents(emptyTimeline(), records.slice(3));
  replay = applyEvents(replay, records.slice(0, 3), "older");
  verify(replay);
  const filler = Array.from({ length: 5001 }, (_, index) => event(index + 14, { type: "message_delta", itemId: "tail", text: "x" }));
  verify(applyEvents(replay, filler));
  assert.equal(replay.events.size, records.length);
});

test("failure correlation keeps its original time and remembers a turn learned from a detailed copy", () => {
  const at = offset => new Date(Date.parse("2026-11-27T12:00:00Z") + offset).toISOString();
  const failure = (seq, offset, error, turnId) => event(seq, { ts: at(offset), type: "status_changed", status: "error", error, turnId });
  const rows = groupBlocks(applyEvents(emptyTimeline(), [
    failure(1, 0, "Codex thread failed"),
    failure(2, 1000, "Detail", "one"),
    event(3, { type: "status_changed", status: "running" }),
    failure(4, 3000, "Detail", "one"),
    failure(5, 4000, "Later"),
    failure(6, 4200, "Later"),
    failure(7, 4400, "Later"),
  ]).blocks);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].blocks[0].error, "Detail");
  assert.equal(rows[0].blocks[0].ts, at(3000));
});

test("delayed failure details replace wrapped placeholders and hide each legacy system copy", () => {
  const at = offset => new Date(Date.parse("2026-11-27T12:00:00Z") + offset).toISOString();
  const generic = JSON.stringify({ error: { message: "Codex thread failed" } });
  const records = [
    event(1, { ts: at(0), type: "status_changed", status: "error", error: generic }),
    event(2, { ts: at(1), type: "message", role: "system", text: "Codex thread failed" }),
    event(3, { ts: at(1000), type: "status_changed", status: "error", error: "Failure detail", turnId: "one" }),
    event(4, { ts: at(1001), type: "message", role: "system", text: "Failure detail" }),
  ];
  const live = applyEvents(emptyTimeline(), records);
  const replay = applyEvents(applyEvents(emptyTimeline(), records.slice(2)), records.slice(0, 2), "older");
  for (const timeline of [live, replay]) {
    const rows = groupBlocks(timeline.blocks);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].blocks[0].error, "Failure detail");
    assert.equal(rows[0].blocks[0].acknowledgmentAt, at(0));
  }
});

test("activity and recovered statuses separate untagged generic failures from later failures", () => {
  const at = offset => new Date(Date.parse("2026-11-27T12:00:00Z") + offset).toISOString();
  for (const progress of [
    { type: "status_changed", status: "idle" },
    { type: "status_changed", status: "waiting_approval" },
    { type: "message", role: "assistant", text: "Continuing work" },
    { type: "reasoning", text: "Continue" },
    { type: "tool_call", callId: "new-tool", name: "shell" },
    { type: "message", role: "user", text: "Try again" },
  ]) {
    const timeline = applyEvents(emptyTimeline(), [
      event(1, { ts: at(0), type: "status_changed", status: "error", error: "Codex thread failed" }),
      event(2, { ts: at(500), ...progress }),
      event(3, { ts: at(1000), type: "status_changed", status: "error", error: "Different failure" }),
    ]);
    const failures = groupBlocks(timeline.blocks).flatMap(row => row.blocks).filter(block => block.k === "status");
    assert.deepEqual(failures.map(block => block.error), ["Codex thread failed", "Different failure"]);
  }
});
