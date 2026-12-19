import { test } from "node:test";
import assert from "node:assert/strict";
import { CodexControl } from "../src/sources/codex/control.ts";

const open = (control: CodexControl, timeoutMs = 5_000, signal = new AbortController().signal) =>
  control.requestHookApproval("thread", "Guard: rule", "detail", timeoutMs, signal);

test("hook approval resolves only with the chosen answer and leaves the pending list", async () => {
  for (const decision of ["accept", "decline"] as const) {
    const changed: string[] = [];
    const control = new CodexControl(undefined, id => changed.push(id));
    const result = open(control);
    const [pending] = control.pendingApprovals("thread");
    assert.deepEqual(pending?.options, ["accept", "decline"]);
    await assert.rejects(control.respond("thread", pending!.requestId, "accept_session"), { code: "invalid" });
    await control.respond("thread", pending!.requestId, decision);
    assert.equal(await result, decision);
    assert.deepEqual(control.pendingApprovals("thread"), []);
    assert.deepEqual(changed, ["thread", "thread"]);
  }
});

test("hook approval never accepts on timeout or a dropped request", async () => {
  const control = new CodexControl(undefined, () => {});
  assert.equal(await open(control, 5), "timeout");
  const abort = new AbortController();
  const result = open(control, 5_000, abort.signal);
  abort.abort();
  assert.equal(await result, "timeout");
  assert.equal(await open(control, 5_000, abort.signal), "timeout");
  assert.deepEqual(control.pendingApprovals("thread"), []);
});
