import assert from "node:assert/strict";
import test from "node:test";
import { unseenTimelineRowKeys } from "../src/timelineMotion.ts";

test("only unseen timeline row keys are eligible to enter", () => {
  const seenRowKeys = new Set(["message:first", "group:tools"]);
  const currentRowKeys = ["message:first", "message:live", "group:tools", "message:live"];

  assert.deepEqual(unseenTimelineRowKeys(seenRowKeys, currentRowKeys), ["message:live"]);
  assert.equal(seenRowKeys.has("message:live"), false);
});
