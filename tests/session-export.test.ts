import "./codex-env.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentSource, HubEvent } from "../src/model/index.ts";
import { sessionExportHeader } from "../src/core/session-export.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { CodexSource } from "../src/sources/codex/index.ts";
import { config, fixture, message } from "./helpers.ts";

const at = "2026-12-08T00:00:00.000Z";

async function workspace(): Promise<string> {
  const temp = resolve("data", "session-export-tests");
  await mkdir(temp, { recursive: true });
  return mkdtemp(join(temp, "fixture-"));
}

async function localExport(t: TestContext, source: AgentSource, root: string): Promise<string> {
  const store = new HubStore(":memory:", [source]);
  const server = new HubHttpServer(store, config({ fake: false }));
  t.after(async () => {
    await server.close();
    await source.stop();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await source.start(event => { store.append(event); }, meta => { store.upsertSession(meta); });
  for (const meta of await source.listSessions()) store.upsertSession(meta);
  const { port } = await server.listen();
  return `http://127.0.0.1:${port}/api/sessions/local:${source.kind}:main`;
}

test("session export starts at the first event and crosses history page boundaries", async t => {
  const hub = await fixture({ ringSize: 2 });
  t.after(() => hub.close());
  for (let seq = 1; seq <= 505; seq++) hub.store.append(message(hub.id, seq, `record-${seq}`));
  const response = await fetch(`${hub.url}/api/sessions/${hub.id}/export`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /^text\/markdown/);
  assert.match(response.headers.get("content-disposition")!, /\.md"$/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  assert.deepEqual([...text.matchAll(/^record-(\d+)$/gm)].map(match => Number(match[1])), Array.from({ length: 505 }, (_, i) => i + 1));
  assert.equal((await fetch(`${hub.url}/api/sessions/missing/export`)).status, 404);
});

test("Codex export restores long rollout text and shows bounded fallback when the rollout is missing", async t => {
  const root = await workspace();
  const path = join(root, "rollout-main.jsonl");
  const row = (type: string, payload: unknown) => JSON.stringify({ timestamp: at, type, payload });
  const item = (payload: unknown) => row("response_item", payload);
  const source = new CodexSource("local", { homeDir: root, sessionsDir: root, statePath: ":memory:", spoolPath: join(root, "hooks.jsonl"), appServerUrls: [], pollMs: 60_000 });
  const output = "First output line\n````\n\n\n" + "x".repeat(16_500) + " full output end";
  const toolCallText = ' to=clock.sleep 代号 code\n{"duration_ms":60000}';
  await writeFile(path, [
    row("session_meta", { id: "main", cwd: root }),
    item({ type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>Synthetic injection</environment_context>\nFirst prompt" }, { type: "image", image_url: "data:image/png;base64,SyntheticImage" }, { type: "mention", name: "notes.txt", path: "C:/notes.txt" }] }),
    item({ type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "old reasoning" }] }),
    item({ type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "new reasoning" }], encrypted_content: "SyntheticEncrypted" }),
    item({ type: "function_call", call_id: "tool-1", name: "request_user_input", arguments: JSON.stringify({ questionPadding: "i".repeat(4_100) + " full input end", questions: [{ id: "q1", question: "Pick a color", options: [{ label: "Blue", description: "Option description" }] }] }) }),
    item({ type: "function_call_output", call_id: "tool-1", output }),
    item({ type: "function_call_output", call_id: "tool-image", output: [{ type: "input_image", image_url: "data:image/png;base64,SyntheticToolImage" }] }),
    item({ type: "function_call_output", call_id: "answer-1", output: JSON.stringify({ answers: { q1: { answers: ["Blue", "user_note: note text"] } } }) }),
    item({ type: "message", id: "tool-text", role: "assistant", content: [{ type: "output_text", text: toolCallText }] }),
    item({ type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: "a".repeat(16_200) + " full assistant end" }] }),
    row("event_msg", { type: "plan_update", plan: Array.from({ length: 101 }, (_, i) => ({ step: `plan-step-${i}` })) }),
    row("compacted", { message: "Synthetic compaction", window_id: "compaction-1" }),
    row("event_msg", { type: "task_complete", status: "failed", error: { message: "Synthetic error" } }),
  ].join("\n") + "\n");
  const url = await localExport(t, source, root);
  const text = await fetch(`${url}/export`).then(response => response.text());
  const expected = ["Injected context", "First prompt", "[Embedded image]", "C:/notes.txt", "new reasoning", "Pick a color", "Option description", "full input end", "full output end", "[Image: embedded image]", "Answer (q1): Blue", "note text", "full assistant end", "plan-step-100", "Synthetic compaction", "Synthetic error"];
  for (const value of expected) assert.ok(text.includes(value), value);
  assert.ok(text.includes(toolCallText));
  assert.ok(!/old reasoning|SyntheticEncrypted|SyntheticImage|SyntheticToolImage|Synthetic injection/.test(text));
  assert.match(text, /\n`````\nFirst output line\n````\n\n\nx/);
  const conversation = await fetch(`${url}/export?content=messages`).then(response => response.text());
  for (const value of ["First prompt", "[Embedded image]", "C:/notes.txt", "full assistant end"]) assert.ok(conversation.includes(value), value);
  assert.doesNotMatch(conversation, /Injected context|reasoning|full input end|full output end|Pick a color|plan-step|Synthetic compaction|Synthetic error/);
  assert.ok(!conversation.includes(toolCallText));
  const compactCodex = await fetch(`${url}/export?content=compact`).then(response => response.text());
  assert.match(compactCodex, /^### U\n\nFirst prompt$/m);
  assert.match(compactCodex, /^### A\n\na+ full assistant end$/m);
  assert.doesNotMatch(compactCodex, /### (?!U|A)|Agent:|\d{4}-\d{2}-\d{2}/);
  const page = await fetch(`${url}/events`).then(response => response.json()) as { items: { text?: string; output?: string }[] };
  assert.ok(page.items.some(event => event.output?.endsWith("[truncated]")));
  await unlink(path);
  const fallback = await fetch(`${url}/export`).then(response => response.text());
  assert.match(fallback, /\[truncated\]/);
  assert.match(fallback, /Plan may be truncated/);
});

test("Claude export recovers transcript input, output and errors beyond cached display limits", async t => {
  const root = await workspace();
  const projectsRoot = join(root, "projects");
  await mkdir(projectsRoot);
  const source = new ClaudeSource("local", { homeDir: root, projectsRoot, dataDir: join(root, "cache"), spoolPath: join(root, "hooks.jsonl"), pollIntervalMs: 60_000 });
  const row = (type: string, uuid: string, content: unknown, extra = {}) => JSON.stringify({ type, uuid, timestamp: at, sessionId: "main", cwd: root, message: { role: type, content }, ...extra });
  await writeFile(join(projectsRoot, "main.jsonl"), [
    row("user", "u1", "Claude first prompt"),
    row("assistant", "a1", [{ type: "thinking", thinking: "Claude reasoning", signature: "SyntheticSignature" }, { type: "redacted_thinking", data: "SyntheticCiphertext" }, { type: "tool_use", id: "c1", name: "Bash", input: { command: "x".repeat(8_400) + " Claude input end" } }]),
    row("user", "r1", [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "o".repeat(24_100) + " Claude output end" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "SyntheticToolImage" } }] }]),
    row("assistant", "a2", [{ type: "text", text: "e".repeat(8_100) + " Claude error end" }], { isApiErrorMessage: true }),
  ].join("\n") + "\n");
  const url = await localExport(t, source, root);
  const text = await fetch(`${url}/export`).then(response => response.text());
  for (const value of ["Claude first prompt", "Claude reasoning", "Claude input end", "Claude output end", "[Image: embedded image]", "Claude error end"]) assert.ok(text.includes(value), value);
  assert.ok(!/SyntheticSignature|SyntheticCiphertext|SyntheticToolImage/.test(text));
  const conversation = await fetch(`${url}/export?content=messages`).then(response => response.text());
  assert.match(conversation, /Claude first prompt/);
  assert.doesNotMatch(conversation, /Claude reasoning|Claude input end|Claude output end|Synthetic/);
  const compactResponse = await fetch(`${url}/export?content=compact`);
  assert.equal(compactResponse.headers.get("x-agenthub-export-content"), "compact");
  assert.match(compactResponse.headers.get("content-disposition")!, /-compact\.md"$/);
  const compact = await compactResponse.text();
  assert.match(compact, /^### U\n\nClaude first prompt$/m);
  assert.doesNotMatch(compact, /### (?!U|A)|Agent:|Started:|\d{4}-\d{2}-\d{2}|Claude reasoning|Claude input end/);
  assert.match(text, /### User · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\n/);
  assert.match(text, /- Started: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/m);
});

test("session export selects messages from source history and validates content for GET and HEAD", async t => {
  const hub = await fixture();
  t.after(() => hub.close());
  const base = { sessionId: hub.id, ts: at };
  const events: HubEvent[] = [
    { ...base, seq: 1, type: "message", role: "user", text: "Source prompt" },
    { ...base, seq: 2, type: "message_delta", itemId: "one", text: "Fragment-only " },
    { ...base, seq: 3, type: "reasoning", text: "Source reasoning" },
    { ...base, seq: 4, type: "message_delta", itemId: "one", text: "answer" },
    { ...base, seq: 5, type: "message_delta", itemId: "two", text: "Interim" },
    { ...base, seq: 6, type: "message", itemId: "two", role: "assistant", text: "Final answer" },
  ];
  Object.assign(hub.source, { async *exportEvents(nativeId: string, signal: AbortSignal) {
    assert.equal(nativeId, "scripted");
    signal.throwIfAborted();
    yield* events;
  } });
  const path = `${hub.url}/api/sessions/${hub.id}/export`;
  const response = await fetch(path + "?content=messages");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-agenthub-export-content"), "messages");
  assert.match(response.headers.get("content-disposition")!, /-messages\.md"$/);
  const text = await response.text();
  assert.ok(text.startsWith(sessionExportHeader(hub.store.sessions.get(hub.id)!)));
  assert.match(text, /Source prompt[\s\S]*Fragment-only answer[\s\S]*Final answer/);
  assert.equal(text.match(/Final answer/g)?.length, 1);
  assert.doesNotMatch(text, /Source reasoning|Interim|streamed fragment/);
  const full = await fetch(path);
  const explicit = await fetch(path + "?content=full");
  assert.equal(full.headers.get("content-disposition"), explicit.headers.get("content-disposition"));
  assert.doesNotMatch(full.headers.get("content-disposition")!, /-messages/);
  const fullText = await full.text();
  assert.equal(fullText, await explicit.text());
  assert.match(fullText, /Source reasoning|streamed fragment/);
  const head = await fetch(path + "?content=messages", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("x-agenthub-export-content"), "messages");
  assert.match(head.headers.get("content-disposition")!, /-messages\.md"$/);
  assert.equal(await head.text(), "");
  for (const method of ["GET", "HEAD"]) {
    const invalid = await fetch(path + "?content=invalid", { method });
    assert.equal(invalid.status, 400);
    await invalid.text();
  }
});

test("conversation export includes core-persisted fragment-only replies", async t => {
  const hub = await fixture({ ringSize: 1 });
  t.after(() => hub.close());
  hub.store.append({ sessionId: hub.id, seq: 1, ts: at, type: "message_delta", itemId: "partial", text: "Stored " });
  hub.store.append({ sessionId: hub.id, seq: 2, ts: at, type: "message_delta", itemId: "partial", text: "reply" });
  hub.store.append({ sessionId: hub.id, seq: 3, ts: at, type: "tool_call", callId: "hidden", name: "Hidden activity" });
  const response = await fetch(`${hub.url}/api/sessions/${hub.id}/export?content=messages`);
  assert.equal(response.status, 200);
  const markdown = await response.text();
  assert.equal(markdown.match(/Stored reply/g)?.length, 1);
  assert.doesNotMatch(markdown, /Hidden activity/);
});
