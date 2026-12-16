import test from "node:test";
import assert from "node:assert/strict";
import { contextOverflowFailure, failureMessage, sameFailure } from "../src/model/failures.ts";

test("context overflow detection parses nested failures and matches Codex variants", () => {
  for (const message of ["context_length_exceeded", "context_too_large", "Input exceeds the context window", "CONTEXT_LENGTH_EXCEEDED"]) {
    assert.equal(contextOverflowFailure(message), true);
    assert.equal(contextOverflowFailure(JSON.stringify({ error: { message: JSON.stringify({ message }) } })), true);
  }
  assert.equal(contextOverflowFailure("rate limit exceeded"), false);
  assert.equal(contextOverflowFailure("Turn failed"), false);
  assert.equal(contextOverflowFailure(""), false);
});

test("failure matching normalizes nested errors and correlates only the same turn or delivery time", () => {
  const at = "2026-12-04T12:00:00.000Z";
  const raw = JSON.stringify({ error: { code: "fixture", message: JSON.stringify({ message: "Failure detail" }) } });
  assert.equal(failureMessage(raw), "Failure detail");
  const failure = { message: raw, at, turnId: "one" };
  assert.equal(sameFailure(failure, { message: "Failure detail", at: "2026-12-04T12:00:00.031Z" }), true);
  assert.equal(sameFailure(failure, { message: "Codex thread failed", at }), true);
  assert.equal(sameFailure(failure, { message: "Different failure", at, turnId: "one" }), false);
  assert.equal(sameFailure(failure, { message: "Failure detail", at, turnId: "two" }), false);
  assert.equal(sameFailure(failure, { message: "Failure detail", at: "2026-12-04T12:00:01.000Z" }), false);
  const refined = { message: "Failure detail", at: "2026-12-04T12:00:01.000Z", acknowledgmentAt: at };
  assert.equal(sameFailure(failure, refined), true);
  assert.equal(sameFailure({ ...failure, at: refined.at }, refined), true);
  assert.equal(sameFailure(failure, { ...refined, turnId: "two" }), false);
  assert.equal(sameFailure(failure, { message: "Failure detail", at: "2026-12-04T12:00:01.000Z", turnId: "one" }), true);
  assert.equal(sameFailure(failure, { message: "Failure detail", at: "invalid" }), false);
});
