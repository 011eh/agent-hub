import assert from "node:assert/strict";
import test from "node:test";
import { applyEvents, emptyTimeline, groupBlocks, pendingAsyncQuestion } from "../src/timeline.ts";
import { transcriptEvents, storedEvent } from "../../src/sources/claude/mapping.ts";
import { mapRecord } from "../../src/sources/codex/mapping.ts";

const questions = [{ id: "format", question: "Which formats?", multiSelect: true, options: [{ label: "JSON" }, { label: "CSV" }] },
  { id: "where", question: "Where?", options: [] }];
const answers = { "Which formats?": "JSON, CSV", "Where?": "Other: synthetic storage\nwith Unicode 字段" };
const notes = { "Which formats?": "Keep the headers\nand ordering" };
const event = (seq, body) => ({ sessionId: "local:claude:synthetic", seq, ts: new Date(1000 * seq).toISOString(), ...body });
const card = timeline => {
  const cards = timeline.blocks.filter(block => block.k === "approval");
  assert.equal(cards.length, 1);
  assert.equal(timeline.blocks.filter(block => block.k === "tool").length, 0);
  return cards[0];
};

test("web answers, transcript notes and sparse later resolutions merge into one question card", () => {
  const events = [
    event(1, { type: "tool_call", name: "AskUserQuestion", callId: "call", input: { questions } }),
    event(2, { type: "approval_request", requestId: "request", callId: "call", text: "Which formats?\nWhere?", questions }),
    event(3, { type: "approval_resolved", requestId: "request", decision: "accept", answers }),
    event(4, { type: "tool_call_update", callId: "call", status: "completed", questionResponse: { decision: "accept", answers, notes } }),
    event(5, { type: "approval_resolved", requestId: "request" }),
  ];
  let timeline = emptyTimeline();
  for (const item of events) timeline = applyEvents(timeline, [item]);
  assert.deepEqual(card(timeline).answers, answers);
  assert.deepEqual(card(timeline).notes, notes);
  assert.equal(card(timeline).decision, "accept");
  assert.equal(card(timeline).resolved, true);
  for (const incoming of [events, events.map(item => ({ ...item, sessionId: "peer-alias:claude:synthetic" }))]) {
    const reloaded = applyEvents(emptyTimeline(), incoming.slice(2));
    assert.deepEqual(card(applyEvents(reloaded, incoming.slice(0, 2), "older")).answers, answers);
  }
  const many = Array.from({ length: 5001 }, (_, i) => event(i + 6, { type: "message_delta", itemId: "later", text: "." }));
  const compact = applyEvents(timeline, many);
  const replay = applyEvents(emptyTimeline(), [...compact.events.values()]);
  assert.deepEqual(card(replay).answers, answers);
  assert.deepEqual(card(replay).notes, notes);
});

test("Claude terminal answers hydrate older cached events including annotations and free text", () => {
  const call = event(1, { type: "tool_call", callId: "call", name: "AskUserQuestion", input: { questions } });
  const result = event(2, { type: "tool_call_update", callId: "call", status: "completed", output: "Summary only",
    raw: { toolUseResult: { questions, answers, annotations: { "Which formats?": { notes: notes["Which formats?"] } } } } });
  const timeline = applyEvents(emptyTimeline(), [storedEvent(call), storedEvent(result)]);
  assert.deepEqual(card(timeline).answers, answers);
  assert.deepEqual(card(timeline).notes, notes);
  const textual = event(2, { type: "tool_call_update", callId: "call", status: "completed",
    output: 'User has answered your questions: "Which formats?"="JSON, CSV", "Where?"="Other: a synthetic bucket". You can now continue.' });
  assert.equal(card(applyEvents(emptyTimeline(), [call, textual])).answers["Where?"], "Other: a synthetic bucket");
});

for (const [text, status, decision] of [
  ["The user doesn't want to proceed with this tool use.", "failed", "decline"],
  ["Cancelled by user", "failed", "cancel"],
]) test(`Claude terminal question ${decision} is retained`, () => {
  const bodies = [
    ...transcriptEvents({ type: "assistant", message: { content: [{ type: "tool_use", id: "call", name: "AskUserQuestion", input: { questions } }] } }),
    ...transcriptEvents({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call", is_error: status === "failed", content: text }] } }),
  ];
  const result = card(applyEvents(emptyTimeline(), bodies.map((item, index) => event(index + 1, item.body))));
  assert.equal(result.decision, decision);
  assert.equal(result.resolved, true);
});

test("Codex terminal outputs associate native question IDs with all selected values", () => {
  const records = [
    { type: "function_call", call_id: "call", name: "request_user_input", arguments: JSON.stringify({ questions }) },
    { type: "function_call_output", call_id: "call", output: JSON.stringify({ answers: {
      format: { answers: ["JSON", "CSV"] }, where: { answers: ["Other: synthetic storage\nwith Unicode 字段"] },
    } }) },
  ];
  const events = records.flatMap(payload => mapRecord({ type: "response_item", payload })).map((mapped, index) => event(index + 1, mapped.body));
  assert.deepEqual(card(applyEvents(emptyTimeline(), events)).answers, answers);
  const cancelled = { ...events[1], output: "request_user_input was cancelled before receiving a response", questionResponse: undefined };
  assert.equal(card(applyEvents(emptyTimeline(), [events[0], cancelled])).decision, "cancel");
  const noted = mapRecord({ type: "response_item", payload: { ...records[1], output: [{ type: "input_text", text: JSON.stringify({
    answers: { format: { answers: ["JSON", "CSV", `user_note: ${notes["Which formats?"]}`] }, where: { answers: ["Other", "user_note: synthetic storage"] } },
  }) }] } })[0].body;
  const notedCard = card(applyEvents(emptyTimeline(), [events[0], event(2, noted)]));
  assert.deepEqual(notedCard.notes, { "Which formats?": notes["Which formats?"], "Where?": "synthetic storage" });
  assert.deepEqual(notedCard.answers, { "Which formats?": "JSON, CSV", "Where?": "Other" });
});

for (const name of ["request_user_input_async", "functions.request_user_input_async"]) {
  test(`async question ${name} survives delivery acknowledgement and old-backend message replay`, () => {
    const input = { questions: [{ title: "Which database?", options: ["Postgres", "SQLite"] }, { title: "Anything else?" }] };
    const call = event(1, { type: "tool_call", name, callId: "async-call", input: JSON.stringify(input) });
    const message = event(2, { type: "message", role: "assistant", itemId: "async-call", text: "Which database?\n- Postgres\n- SQLite" });
    const accepted = event(3, { type: "tool_call_update", callId: "async-call", status: "completed", output: '{"accepted":true}' });
    let timeline = emptyTimeline();
    for (const item of [call, message, accepted]) timeline = applyEvents(timeline, [item]);
    assert.equal(timeline.blocks.length, 1);
    assert.equal(timeline.blocks[0].k, "msg");
    assert.deepEqual(pendingAsyncQuestion(timeline.blocks)?.questions, [
      { question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] },
      { question: "Anything else?", options: [] },
    ]);
    const injected = event(4, { type: "message", role: "user", text: "environment", injected: { kind: "environment", label: "Environment" } });
    timeline = applyEvents(timeline, [injected]);
    assert.ok(pendingAsyncQuestion(timeline.blocks));
    const answer = event(5, { type: "message", role: "user", text: "SQLite" });
    timeline = applyEvents(timeline, [answer]);
    assert.equal(pendingAsyncQuestion(timeline.blocks), undefined);
    assert.equal(pendingAsyncQuestion(applyEvents(emptyTimeline(), [call, message, accepted, injected, answer]).blocks), undefined);

    const formatted = { ...answer, text: "Which database?\nSQLite\nUse WAL\n\nAnything else?\nRun the tests" };
    timeline = applyEvents(timeline, [formatted]);
    const rows = groupBlocks(timeline.blocks);
    assert.deepEqual(rows[0].blocks[0].answers, { "Which database?": "SQLite\nUse WAL", "Anything else?": "Run the tests" });
    assert.equal(rows.some(row => row.blocks.some(block => block.seq === answer.seq)), false);
    const replay = applyEvents(emptyTimeline(), [...timeline.events.values()]);
    assert.deepEqual(groupBlocks(replay.blocks)[0].blocks[0].answers, rows[0].blocks[0].answers);
  });
}

test("native async question-only messages remain visible, deduplicate tool copies and survive compaction", () => {
  const asyncQuestions = [{ question: "Choose a format", options: [{ label: "JSON" }, { label: "CSV" }] }];
  const message = event(1, { type: "message", role: "assistant", itemId: "native-ask", text: "", questions: asyncQuestions });
  const call = event(2, { type: "tool_call", name: "request_user_input_async", callId: "tool-ask", input: { questions: [{ title: "Choose a format", options: ["JSON", "CSV"] }] } });
  const accepted = event(3, { type: "tool_call_update", callId: "tool-ask", status: "completed", output: '{"accepted":true}' });
  let timeline = applyEvents(emptyTimeline(), [message, call, accepted]);
  assert.equal(timeline.blocks.length, 1);
  assert.equal(groupBlocks(timeline.blocks).length, 1);
  assert.equal(pendingAsyncQuestion(timeline.blocks)?.questions[0].question, "Choose a format");
  const many = Array.from({ length: 5001 }, (_, index) => event(index + 4, { type: "message_delta", itemId: "later", text: "." }));
  timeline = applyEvents(timeline, many);
  const replay = applyEvents(emptyTimeline(), [...timeline.events.values()]);
  assert.deepEqual(pendingAsyncQuestion(replay.blocks)?.questions, asyncQuestions);
  assert.equal(groupBlocks(replay.blocks).filter(row => row.blocks.some(block => block.k === "msg" && block.questions?.length)).length, 1);
});

test("cancelled async questions stay resolved through replay and compaction", () => {
  const questions = [{ question: "Choose a format", options: [{ label: "JSON" }] }];
  const ask = event(1, { type: "message", role: "assistant", itemId: "ask-1", text: "", delivery: "async", questions });
  const cancelled = event(2, { type: "async_question_resolved", requestId: "m:ask-1", decision: "cancel" });
  let timeline = applyEvents(emptyTimeline(), [ask, cancelled]);
  assert.equal(pendingAsyncQuestion(timeline.blocks), undefined);
  assert.equal(timeline.blocks[0].questionDecision, "cancel");
  const nextAsk = event(3, { type: "message", role: "assistant", itemId: "ask-2", text: "", delivery: "async", questions });
  timeline = applyEvents(timeline, [nextAsk]);
  assert.equal(pendingAsyncQuestion(timeline.blocks)?.key, "m:ask-2");
  assert.equal(timeline.blocks.length, 2);

  const many = Array.from({ length: 5001 }, (_, index) => event(index + 4, { type: "message_delta", itemId: "later", text: "." }));
  const compact = applyEvents(timeline, many);
  const replay = applyEvents(emptyTimeline(), [...compact.events.values()]);
  assert.equal(replay.blocks.find(block => block.k === "msg" && block.questionRequestId === "m:ask-1")?.questionDecision, "cancel");
  assert.equal(pendingAsyncQuestion(replay.blocks)?.key, "m:ask-2");
});

test("Codex async free-text replies share the question card while later prompts and attachments stay visible", () => {
  const question = "你说的特效是哪一种？";
  const call = event(1, { type: "tool_call", name: "request_user_input_async", callId: "ask", input: { questions: [{ title: question, options: ["状态点跳动"] }] } });
  const reply = event(2, { type: "message", role: "user", text: `${question}\n出现红色的扫光` });
  const followUp = event(3, { type: "message", role: "user", text: "只修改需要修改的部分" });
  const timeline = applyEvents(emptyTimeline(), [call, reply, followUp]);
  const rows = groupBlocks(timeline.blocks);
  assert.deepEqual(rows[0].blocks[0].answers, { [question]: "出现红色的扫光" });
  assert.equal(rows.length, 2);
  assert.equal(rows[1].blocks[0].text, followUp.text);
  assert.equal(timeline.blocks[1].text, reply.text);
  for (const other of [followUp, { ...reply, files: [{ name: "details.txt", path: "D:/details.txt" }] }]) {
    const unmatched = groupBlocks(applyEvents(emptyTimeline(), [call, other]).blocks);
    assert.equal(unmatched[0].blocks[0].answers, undefined);
    assert.equal(unmatched[1].blocks[0].text, other.text);
  }
});

test("only echoes of an answer to the current async question close its form", () => {
  const questions = [{ question: "Continue?", options: [{ label: "Yes" }] }];
  const ask = seq => event(seq, { type: "message", role: "assistant", itemId: `ask-${seq}`, text: "", delivery: "async", questions });
  const first = applyEvents(emptyTimeline(), [ask(1)]);
  const echo = { k: "msg", key: "send:answer", role: "user", streaming: false, seq: first.lastSeq, ts: first.blocks[0].ts, text: "Continue?\nYes" };
  const unrelated = { ...echo, key: "send:other", text: "An unrelated prompt" };
  assert.equal(pendingAsyncQuestion(first.blocks, [unrelated])?.key, "m:ask-1");
  assert.equal(pendingAsyncQuestion(first.blocks, [{ ...echo, files: [{ name: "details.txt", path: "D:/details.txt" }] }])?.key, "m:ask-1");
  assert.equal(pendingAsyncQuestion(first.blocks, [unrelated, echo]), undefined);
  assert.deepEqual(groupBlocks([...first.blocks, unrelated, echo])[0].blocks[0].answers, { "Continue?": "Yes" });

  const reply = event(2, { type: "message", role: "user", text: echo.text });
  const next = applyEvents(first, [reply, ask(3)]);
  assert.equal(pendingAsyncQuestion(next.blocks, [echo])?.key, "m:ask-3");
  const cards = groupBlocks([...next.blocks, echo]).flatMap(row => row.blocks).filter(block => block.questions);
  assert.deepEqual(cards.map(({ key, answers }) => [key, answers]), [
    ["m:ask-1", { "Continue?": "Yes" }],
    ["m:ask-3", undefined],
  ]);
});
