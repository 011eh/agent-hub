import { test } from "node:test";
import assert from "node:assert/strict";
import { activeJob, queuedSessionJobs } from "../src/controlState.ts";
import { awaitingNativeInputConfirmation, canPromoteInput, canRecallInput, leadingInvocations, nativeQueuedInput, pendingNativeCodexInput, pendingUserMessages, restoreSessionSends } from "../src/sessionSends.ts";

test("busy Enter survives reload and a late identical echo, then hands off to the transcript once", () => {
  const job = { id: "job", clientRequestId: "request", kind: "claude", sessionId: "local:claude:thread",
    state: "queued", prompt: "follow up", createdAt: "2026-12-02T00:00:00Z" };
  const send = { id: job.clientRequestId, job: { ...job, id: job.clientRequestId }, baseSeq: 1, queued: true, tokens: [] };
  const earlier = { k: "msg", role: "user", key: "m:earlier:0", seq: 2, text: job.prompt, ts: job.createdAt };
  assert.equal(pendingUserMessages([send], [], []).queued[0].optimistic, true);
  const restored = restoreSessionSends([], [job], new Set());
  for (const sends of [[send], restored]) {
    const pending = pendingUserMessages(sends, [job], [earlier]);
    assert.deepEqual(pending.queued.map(row => row.key), [send.id]);
    assert.equal(pending.queued[0].optimistic, false);
    assert.equal(pending.delivered.size, 0);
  }
  const admitted = { ...job, state: "running", forwardedInput: { uuid: "native", priority: "later" } };
  assert.equal(pendingUserMessages(restored, [admitted], []).queued.length, 1);
  const completed = { ...admitted, state: "completed" };
  const reloaded = restoreSessionSends([], [completed], new Set([job.id]));
  assert.equal(pendingUserMessages(reloaded, [completed], []).echoes.length, 1);
  const result = pendingUserMessages(reloaded, [completed], [{ ...earlier, key: "m:replacement:0", seq: 3 }]);
  assert.equal(result.queued.length + result.echoes.length, 0);
  assert.equal(result.rowKeys.get("m:replacement:0"), "send:request");
});

test("a send with a Claude skill hands off to the slash-prefixed transcript row", () => {
  const createdAt = "2026-12-02T00:00:00Z";
  const item = { type: "skill", name: "edge-browser", path: "C:\\skills\\edge-browser\\SKILL.md" };
  const job = { id: "job", clientRequestId: "request", kind: "claude", sessionId: "local:claude:thread",
    state: "running", prompt: "check the page", createdAt };
  const send = { id: "request", job, baseSeq: 1, queued: false, tokens: [{ id: "token", name: item.name, item }] };
  const transcript = { k: "msg", role: "user", key: "m:entry:0", seq: 2, ts: createdAt, text: "/edge-browser check the page" };
  for (const current of [job, { ...job, items: [item] }]) {
    const delivery = pendingUserMessages([send], [current], [transcript]);
    assert.deepEqual(delivery.echoes, []);
    assert.equal(delivery.rowKeys.get(transcript.key), "send:request");
  }
  // 转录到达前的回显与转录使用同一前缀形式，渲染出同样的标签。
  const [echo] = pendingUserMessages([send], [job], []).echoes;
  assert.deepEqual(leadingInvocations(echo.text), leadingInvocations("/edge-browser\ncheck the page"));
  assert.deepEqual(leadingInvocations(transcript.text), { names: ["edge-browser"], rest: "check the page" });
  assert.deepEqual(echo.files, []);
  assert.deepEqual(leadingInvocations("/home/user/file is missing").names, []);
});

test("automatic report jobs do not reappear as queued sends or timeline echoes", () => {
  const report = { id: "report", reportForJobId: "child", kind: "claude", sessionId: "local:claude:thread",
    state: "cancelled", prompt: "A delegated hub job finished", createdAt: "2026-12-02T00:00:00Z" };
  assert.deepEqual(restoreSessionSends([], [report], new Set()), []);
  const delivery = pendingUserMessages([], [report], []);
  assert.deepEqual(delivery.queued, []);
  assert.deepEqual(delivery.echoes, []);
});

test("the editable queue keeps insertion order and excludes messages delivered in a merged turn", () => {
  const sessionId = "local:codex:thread";
  const base = { sessionId, state: "queued", createdAt: "2026-12-02T00:00:00Z" };
  const jobs = [
    { ...base, id: "second", queueOrder: 2 },
    { ...base, id: "first", queueOrder: 1 },
    { ...base, id: "merged", queueOrder: 3, mergedInto: "leader" },
    { ...base, id: "running", queueOrder: 4, state: "running" },
    { ...base, id: "cancelled", queueOrder: 5, state: "cancelled" },
    { ...base, id: "other", sessionId: "another", queueOrder: 6 },
  ];
  assert.deepEqual(queuedSessionJobs(jobs, sessionId).map(job => job.id), ["first", "second"]);
  assert.equal(activeJob({ ...jobs[2], state: "running" }), true);
  assert.equal(activeJob({ ...jobs[2], state: "completed" }), false);
  assert.equal(activeJob({ ...jobs[2], state: "failed" }), false);
});

test("send-now moves queued messages before the new message and reconciles one merged transcript row", () => {
  const sessionId = "local:codex:immediate-batch";
  const createdAt = "2026-12-02T00:00:00Z";
  const prompts = ["q1", "q2", "new"];
  const jobs = prompts.map((prompt, index) => ({
    id: `job-${index + 1}`, clientRequestId: `request-${index + 1}`, sessionId, kind: "codex", state: "running",
    prompt, createdAt, startedAt: createdAt, queueOrder: index + 1, ...(index ? { mergedInto: "job-1" } : {}),
  }));
  const sends = jobs.map((job, index) => ({ id: job.clientRequestId, job, baseSeq: 1, queued: true, tokens: [] }));
  const optimistic = pendingUserMessages(sends, jobs, []);
  assert.deepEqual(optimistic.queued, []);
  assert.deepEqual(optimistic.echoes.map(row => row.text), prompts);

  const transcript = { k: "msg", role: "user", key: "m:merged-batch:0", seq: 2, ts: createdAt, text: prompts.join("\n\n") };
  const delivered = pendingUserMessages(sends, jobs, [transcript]);
  assert.deepEqual(delivered.queued, []);
  assert.deepEqual(delivered.echoes, []);
  assert.deepEqual([...delivered.delivered], jobs.map(job => job.id));
  assert.equal(delivered.rowKeys.get(transcript.key), `send:${jobs[0].clientRequestId}`);
});

test("an unconfirmed Codex input stays in the queue even if an earlier turn echoed identical text", () => {
  const at = "2026-12-02T00:00:00Z";
  const job = { id: "waiting", kind: "codex", sessionId: "local:codex:thread", state: "running", prompt: "same text", createdAt: at, queueOrder: 2 };
  const earlier = { ...job, id: "earlier", state: "completed", queueOrder: 1,
    forwardedInput: { nativeQueue: true, consumed: true, uuid: "old-id" } };
  const message = { k: "msg", key: "m:older-user-message", role: "user", seq: 2, ts: at, text: job.prompt };
  const pending = [
    { ...job, nativeAdmission: { clientId: job.id } },
    { ...job, forwardedInput: { nativeQueue: true, clientId: job.id, uncertain: true } },
    { ...job, forwardedInput: { nativeQueue: true, clientId: job.id, uuid: "queued-id", priority: "later", uncertain: true } },
  ];
  for (const waiting of pending) {
    const send = { id: "send", jobId: job.id, job: waiting, baseSeq: 1, queued: false, tokens: [] };
    const { delivered, echoes } = pendingUserMessages([send], [earlier, waiting], [message]);
    assert.equal(awaitingNativeInputConfirmation(waiting), true);
    assert.equal(pendingNativeCodexInput(waiting), true);
    assert.equal(nativeQueuedInput(waiting), false);
    assert.equal(canRecallInput(waiting), false);
    assert.equal(canPromoteInput(waiting, delivered), Boolean(waiting.nativeAdmission));
    assert.deepEqual([...delivered], [earlier.id]);
    assert.deepEqual(echoes, []);
  }
  const confirmed = { ...job, forwardedInput: { nativeQueue: true, clientId: job.id, uuid: "queued-id", priority: "later" } };
  assert.equal(awaitingNativeInputConfirmation(confirmed), false);
  assert.equal(nativeQueuedInput(confirmed), true);
  assert.equal(canRecallInput(confirmed), true);
  assert.equal(canPromoteInput(confirmed, new Set()), true);
});
