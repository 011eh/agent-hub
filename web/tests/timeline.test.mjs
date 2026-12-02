import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEvents, emptyTimeline, groupBlocks, timelineAnchorIndex } from "../src/timeline.ts";
import { mergeToolRows, mergedToolLabel } from "../src/toolRows.ts";
import { commonDirectory, relativeToolPath } from "../src/toolPaths.ts";
import { effectiveStatus, isErrorDismissed } from "../src/errorAcknowledgment.ts";
import { initialLocale } from "../src/strings.ts";

const event = (seq, record) => ({
  sessionId: "test:fake:session",
  seq,
  ts: "2026-11-27T12:00:00.000Z",
  ...record,
});

test("history anchors survive a singleton tool becoming a group and a group gaining earlier tools", () => {
  const tool = index => ({ key: `t:${index}`, k: "tool", name: "shell" });
  const rows = groupBlocks([tool(1), tool(2), tool(3), { key: "reply", k: "msg", role: "assistant", text: "Reply" }]);
  assert.equal(timelineAnchorIndex(rows, "t:3"), 0);
  assert.equal(timelineAnchorIndex(rows, "group:t:2"), 0);
  assert.equal(timelineAnchorIndex(rows, "reply"), 1);
  assert.equal(timelineAnchorIndex(rows, "missing"), -1);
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

test("a second consecutive tool forms a group whose identity survives streaming and failures", () => {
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
  assert.equal(standalone.key, "t:d");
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
