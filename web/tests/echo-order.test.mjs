import { test } from "node:test";
import assert from "node:assert/strict";
import { insertEchoesAtSendBoundary } from "../src/echoOrder.ts";

const tool = (key, seq) => ({ key, k: "tool", seq });
const echo = (key, seq) => ({ key, k: "msg", role: "user", seq });
const keys = blocks => blocks.map(block => block.key);

test("echo is inserted at the send sequence boundary", () => {
  const blocks = [tool("tool-9", 9), tool("tool-12", 12)];
  assert.deepEqual(keys(insertEchoesAtSendBoundary(blocks, [echo("echo-10", 10)])), [
    "tool-9", "echo-10", "tool-12",
  ]);
});

test("echoes with an equal sequence retain send order", () => {
  const blocks = [tool("tool-9", 9), tool("tool-12", 12)];
  assert.deepEqual(keys(insertEchoesAtSendBoundary(blocks, [echo("echo-first", 10), echo("echo-second", 10)])), [
    "tool-9", "echo-first", "echo-second", "tool-12",
  ]);
});

test("sequence zero echoes stay appended", () => {
  const blocks = [tool("tool-9", 9), tool("tool-12", 12)];
  assert.deepEqual(keys(insertEchoesAtSendBoundary(blocks, [echo("restored-echo", 0)])), [
    "tool-9", "tool-12", "restored-echo",
  ]);
  assert.deepEqual(keys(insertEchoesAtSendBoundary(blocks, [echo("restored-echo", 0), echo("current-echo", 10)])), [
    "tool-9", "current-echo", "tool-12", "restored-echo",
  ]);
});

test("no echoes leave the block order unchanged", () => {
  const blocks = [tool("tool-9", 9), tool("tool-12", 12)];
  assert.deepEqual(insertEchoesAtSendBoundary(blocks, []), blocks);
});
