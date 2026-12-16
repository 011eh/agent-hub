import assert from "node:assert/strict";
import { test } from "node:test";
import type { HubEvent } from "../src/model/index.ts";
import { meta } from "./helpers.ts";
import { conversationMarkdown, exportFilename, formatExportEvent } from "../src/core/session-export.ts";

test("session export replaces embedded tool media and encrypted fields with references", () => {
  const output = JSON.stringify({
    content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "SyntheticBase64" } },
      { type: "encrypted_content", text: "SyntheticCiphertext" },
    ],
    signature: "function signature",
    reference: "data:application/pdf;base64,SyntheticPdf",
  });
  const markdown = formatExportEvent({
    sessionId: "local:test", seq: 1, ts: "2026-12-08T00:00:00.000Z",
    type: "tool_call_update", callId: "tool-1", output,
  });
  assert.match(markdown, /attachment reference/);
  assert.match(markdown, /\[Embedded attachment\]/);
  assert.match(markdown, /\[Encrypted content omitted\]/);
  assert.match(markdown, /function signature/);
  assert.doesNotMatch(markdown, /SyntheticBase64|SyntheticCiphertext|SyntheticPdf/);
});

async function conversation(events: HubEvent[], sourceKind?: string): Promise<string> {
  async function* source() { yield* events; }
  let markdown = "";
  for await (const part of conversationMarkdown(source(), sourceKind)) markdown += part;
  return markdown;
}

test("conversation export joins fragment-only replies and replaces fragments with final messages in order", async () => {
  const base = { sessionId: "local:test", ts: "2026-12-08T00:00:00.000Z" };
  const events: HubEvent[] = [
    { ...base, seq: 1, type: "message", role: "user", text: "First question" },
    { ...base, seq: 2, type: "message_delta", itemId: "stream-only", text: "Fragment-only " },
    { ...base, seq: 3, type: "message", role: "user", text: "Second question" },
    { ...base, seq: 4, type: "message_delta", itemId: "complete", text: "Provisional text" },
    { ...base, seq: 5, type: "message_delta", itemId: "stream-only", text: "reply" },
    { ...base, seq: 6, type: "message", role: "assistant", itemId: "complete", text: "Final reply" },
    { ...base, seq: 7, type: "message_delta", itemId: "complete", text: "Final reply" },
    { ...base, seq: 8, type: "message", role: "assistant", text: "Repeated text" },
    { ...base, seq: 9, type: "message", role: "assistant", text: "Repeated text" },
  ];
  const markdown = await conversation(events);
  assert.match(markdown, /First question[\s\S]*Fragment-only reply[\s\S]*Second question[\s\S]*Final reply/);
  assert.equal(markdown.match(/### Assistant/g)?.length, 4);
  assert.equal(markdown.match(/Final reply/g)?.length, 1);
  assert.equal(markdown.match(/Repeated text/g)?.length, 2);
  assert.doesNotMatch(markdown, /Provisional text|streamed fragment/);
});

test("conversation export drops Codex tool call text while full records retain it", async () => {
  const base = { sessionId: "local:codex:main", ts: "2026-12-08T00:00:00.000Z", type: "message", role: "assistant" } as const;
  const samples = [
    ' to=clock.sleep 代号  奇米影视json\n{"duration_ms":60000}',
    ' to=clock.sleep 代号 码\n{"duration_ms":60000}',
    ' to=functions.exec 代号  code\nconst r = await tools.exec_command({cmd:"Get-Date"}); text(r.output);',
    ' to=clock__curr_time 代号  code\n{}',
    ' to=functions.exec code\ntext(await tools.clock__curr_time({}));',
  ];
  const events = samples.map((text, index) => ({ ...base, seq: index + 1, text }));
  const answer: HubEvent = { ...base, seq: events.length + 1, text: "The result is ready." };
  assert.equal(await conversation([...events, answer]), formatExportEvent(answer));
  for (const event of events) assert.ok(formatExportEvent(event).includes(event.text));
});

test("conversation export preserves quotations and the timeline's Codex message restrictions", async () => {
  const sample = ' to=clock.sleep 代号 code\n{"duration_ms":60000}';
  const base = { sessionId: "local:codex:main", ts: "2026-12-08T00:00:00.000Z", type: "message", role: "assistant" } as const;
  const events: HubEvent[] = [
    { ...base, seq: 1, text: `Example:\n\`\`\`text\n${sample}\n\`\`\`` },
    { ...base, seq: 2, text: `> ${sample.replaceAll("\n", "\n> ")}` },
    { ...base, seq: 3, text: "to=clock.sleep code\nThis is a description." },
    { ...base, seq: 4, text: 'to=clock.sleep\n{"duration_ms":60000}' },
    { ...base, seq: 5, role: "user", text: sample },
    { ...base, seq: 6, sessionId: "local:claude:main", text: sample },
    { ...base, seq: 7, sessionId: "codex:fake:main", text: sample },
    { ...base, seq: 8, text: sample, questions: [{ question: "Wait for the result?", options: [] }] },
    { ...base, seq: 9, text: sample, images: [{ src: "image.png" }] },
    { ...base, seq: 10, text: sample, files: [{ name: "notes.txt", path: "notes.txt" }] },
  ];
  assert.equal(await conversation(events, "codex"), events.map(event => formatExportEvent(event)).join(""));
  const emptyLists: HubEvent = { ...base, seq: 11, text: sample, questions: [], images: [], files: [] };
  assert.equal(await conversation([emptyLists], "claude"), "");
});

test("conversation export judges assembled Codex replies and their final replacements", async () => {
  const fragments = [" to=functions.", "exec 代号 code\n", "text(await tools.", "clock__curr_time({}));"];
  const sample = fragments.join("");
  const quoted = `Example:\n\`\`\`text\n${sample}\n\`\`\``;
  const cases = [
    { name: "fragment-only tool call", fragments, output: "" },
    { name: "empty final uses assembled text", fragments, final: "", output: "" },
    { name: "tool call final replaces normal fragments", fragments: ["Working on the result"], final: sample, output: "" },
    { name: "normal final replaces tool call fragments", fragments, final: "The time is 12:00.", output: "The time is 12:00." },
    { name: "a later payload invalidates a matching header", fragments: ["to=clock.sleep code\n", "This is a description."], output: "to=clock.sleep code\nThis is a description." },
    { name: "quotation assembled from fragments", fragments: ["Example:\n```text\n", ...fragments, "\n```"], output: quoted },
    { name: "non-Codex streamed tool text", sessionId: "local:claude:main", fragments, sourceKind: "codex", output: sample },
    { name: "Codex session ID controls filtering", fragments, sourceKind: "claude", output: "" },
  ];
  for (const example of cases) {
    const base = { sessionId: example.sessionId ?? "local:codex:main", ts: "2026-12-08T00:00:00.000Z", itemId: "reply" };
    const events: HubEvent[] = example.fragments.map((text, index) => ({ ...base, seq: index + 1, type: "message_delta", text }));
    if (example.final !== undefined) events.push({ ...base, seq: events.length + 1, type: "message", role: "assistant", text: example.final });
    const expected = example.output ? formatExportEvent({ ...base, seq: 1, type: "message", role: "assistant", text: example.output }) : "";
    assert.equal(await conversation(events, example.sourceKind), expected, example.name);
  }
});

test("conversation export keeps message questions and attachments while excluding context and activity", async () => {
  const base = { sessionId: "local:test", seq: 1, ts: "2026-12-08T00:00:00.000Z" };
  const events: HubEvent[] = [
    { ...base, type: "message", role: "user", text: "Visible prompt", images: [{ src: "data:image/png;base64,PrivateImage" }], files: [{ name: "notes.txt", path: "C:/notes.txt" }] },
    { ...base, type: "message", role: "assistant", text: "", questions: [{ id: "color", question: "Pick a color", options: [{ label: "Blue", description: "Blue description" }] }] },
    { ...base, type: "message", role: "system", text: "Private system" },
    { ...base, type: "message", role: "user", text: "Private injected", injected: { kind: "context", label: "Private context" } },
    { ...base, type: "reasoning", text: "Private reasoning" },
    { ...base, type: "tool_call", callId: "tool", name: "Private tool", questions: [{ question: "Private tool question", options: [] }] },
    { ...base, type: "tool_call_update", callId: "tool", output: "Private output" },
    { ...base, type: "plan", entries: [{ text: "Private plan", status: "pending" }] },
    { ...base, type: "approval_request", text: "Private approval" },
    { ...base, type: "approval_resolved", requestId: "Private resolved", decision: "accept" },
    { ...base, type: "status_changed", status: "running", error: "Private status" },
    { ...base, type: "other", label: "Private other" },
    { ...base, type: "message_delta", itemId: "agent", text: "Private streamed subagent" },
    { ...base, type: "subagent_message", itemId: "agent", sender: "a", recipient: "b", text: "Private subagent" },
    { ...base, type: "message_delta", itemId: "injected", text: "Private streamed injection" },
    { ...base, type: "message", itemId: "injected", role: "assistant", text: "Private injection", injected: { kind: "context", label: "Private" } },
    { ...base, type: "message", role: "assistant", text: "Visible answer" },
  ];
  const markdown = await conversation(events);
  for (const value of ["Visible prompt", "Pick a color", "Blue description", "[Embedded image]", "notes.txt (C:/notes.txt)", "Visible answer"]) assert.ok(markdown.includes(value), value);
  assert.doesNotMatch(markdown, /Private|streamed fragment/);
  assert.equal(markdown.match(/### Assistant/g)?.length, 2);
});

test("conversation export restores attachments only to the visible part of a split Codex user message", async () => {
  const base = { sessionId: "local:codex:main", ts: "2026-12-08T00:00:00.000Z", type: "message", role: "user" } as const;
  const injected = { kind: "context", label: "Private" };
  const events: HubEvent[] = [
    { ...base, seq: 1, itemId: "split", text: "Private context", injected, images: [{ src: "image.png" }] },
    { ...base, seq: 2, itemId: "split:part:1", text: "More private context", injected },
    { ...base, seq: 3, itemId: "split:part:2", text: "Visible prompt" },
    { ...base, seq: 4, itemId: "standalone", text: "Private standalone", injected, files: [{ name: "private.txt", path: "private.txt" }] },
    { ...base, seq: 5, itemId: "different", text: "Another prompt" },
  ];
  const markdown = await conversation(events, "codex");
  assert.match(markdown, /Visible prompt[\s\S]*Image: image\.png[\s\S]*Another prompt/);
  assert.doesNotMatch(markdown, /[Pp]rivate/);
  assert.equal(markdown.match(/### User/g)?.length, 2);
});

test("conversation export filenames distinguish the two contents", () => {
  assert.equal(exportFilename(meta()), "scripted.md");
  assert.equal(exportFilename(meta(), "full"), "scripted.md");
  assert.equal(exportFilename(meta(), "messages"), "scripted-messages.md");
});
