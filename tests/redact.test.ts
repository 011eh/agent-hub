import { test } from "node:test";
import assert from "node:assert/strict";
import { redactOutputPaths } from "../src/core/store.ts";

test("redactOutputPaths hides task output paths", () => {
  assert.equal(redactOutputPaths("written to: C:\\Users\\me\\tasks\\b1.output now"), "written to: [task output] now");
  assert.equal(redactOutputPaths("<output-file>/tmp/claude/tasks/shell-example.output</output-file>"), "<output-file>[task output]</output-file>");
  assert.equal(redactOutputPaths("/a/b.output/c/d.output tail"), "[task output] tail");
  assert.equal(redactOutputPaths("no paths here"), "no paths here");
});

test("redactOutputPaths stays linear on long slash-separated text", () => {
  const text = "/ab".repeat(100000) + " x.output";
  const started = Date.now();
  redactOutputPaths(text);
  assert.ok(Date.now() - started < 1000);
});
