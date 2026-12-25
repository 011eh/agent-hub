import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeInput, codexInput } from "../../src/core/inputs.ts";
import { transcriptEvents } from "../../src/sources/claude/mapping.ts";
import { mapItem } from "../../src/sources/codex/mapping.ts";
import { inputItemToken, loadDraft, storeDraft } from "../src/controlState.ts";
import { composerImages, messageAttachments, pendingUserMessages, restoreSessionSends } from "../src/sessionSends.ts";
import { applyEvents, emptyTimeline, withoutFileMentions } from "../src/timeline.ts";

const createdAt = "2026-12-10T10:00:01Z";
const excerpt = (start, end, path = "D:\\work\\note.svg") => ({ type: "file", name: "note.svg", path, excerpt: { start, end, text: `lines ${start} to ${end}` } });
const whole = { type: "file", name: "whole.txt", path: "D:\\work\\whole.txt" };

const parse = async (kind, prompt, items) => {
  const body = kind === "codex" ? mapItem({ type: "userMessage", id: "native", content: codexInput(prompt, items) }, true)[0].body
    : transcriptEvents({ type: "user", uuid: "native", message: { content: await claudeInput(prompt, items) } })[0].body;
  return applyEvents(emptyTimeline(), [{ ...body, seq: 1, ts: createdAt, sessionId: `local:${kind}:one` }]).blocks[0];
};

for (const kind of ["codex", "claude"]) test(`${kind} echoes with excerpts hand off to the transcript message with the same ranges`, async () => {
  for (const prompt of ["", "read this"]) for (const extra of [[], [whole]]) {
    const base = { kind, sessionId: `local:${kind}:one`, state: "running", createdAt, prompt, forwardedInput: {} };
    const first = { ...base, id: "first", queueOrder: 1, items: [excerpt(1, 2), ...extra] };
    const second = { ...base, id: "second", queueOrder: 2, items: [excerpt(3, 4), ...extra] };
    const block = await parse(kind, prompt, second.items);
    assert.deepEqual([...pendingUserMessages([], [first, second], [block]).delivered], ["second"]);
    const [send] = restoreSessionSends([], [second], new Set());
    assert.deepEqual(send.tokens[0].item, second.items[0]);
    const [echo] = pendingUserMessages([{ ...send, queued: false }], [second], []).echoes;
    assert.equal(echo.text, prompt);
    assert.deepEqual(echo.files.map(file => file.lines), [{ start: 3, end: 4 }, ...extra.map(() => undefined)]);
    const files = messageAttachments({ text: block.text, files: block.files, tokens: send.tokens, sessionId: base.sessionId }).files;
    assert.equal(files.length, second.items.length, "tokens and transcript files are not listed twice");
  }
});

test("excerpts are separate attachments without image previews", () => {
  const tokens = [excerpt(1, 2), excerpt(3, 4), { type: "file", name: "note.svg", path: "D:\\work\\note.svg" }].map((item, index) => inputItemToken(item, String(index)));
  assert.deepEqual(tokens.map(token => token.name), ["note.svg:1-2", "note.svg:3-4", "note.svg"]);
  assert.equal(composerImages(tokens, { sessionId: "one" }).length, 1);
  const shown = messageAttachments({ text: "", tokens, sessionId: "one" });
  assert.equal(shown.files.length, 3);
  assert.equal(shown.images.length, 1);
  assert.equal(withoutFileMentions("Inspect\n@D:\\work\\whole.txt", [whole, { name: "note.svg", path: "D:\\work\\note.svg", lines: { start: 1, end: 2 } }]), "Inspect");
});

test("a rewound prompt restores its excerpts as draft attachments", async t => {
  const values = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) } });
  t.after(() => previous ? Object.defineProperty(globalThis, "localStorage", previous) : delete globalThis.localStorage);
  storeDraft("rewound", { text: await claudeInput("again", [excerpt(5, 6)]) });
  const draft = loadDraft("rewound");
  assert.equal(draft.text, "again");
  assert.deepEqual(draft.tokens.map(({ name, item }) => ({ name, item })), [{ name: "note.svg:5-6", item: excerpt(5, 6) }]);
  storeDraft("rewound", draft);
  assert.deepEqual(JSON.parse(JSON.stringify(loadDraft("rewound"))), JSON.parse(JSON.stringify(draft)));
  storeDraft("plain", { text: "plain" });
  assert.deepEqual(loadDraft("plain"), { text: "plain", tokens: undefined });
});