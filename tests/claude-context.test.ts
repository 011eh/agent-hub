import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSource } from "../src/sources/claude/index.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "hub-context-claude-"));
  const projectsRoot = join(root, "projects");
  await mkdir(projectsRoot);
  const options = { projectsRoot, dataDir: join(root, "data"), spoolPath: join(root, "spool.jsonl"), pollIntervalMs: 60000, contextWindows: { "claude-test": 100000, "claude-test-exact": 200000 } };
  return { root, options, file: join(projectsRoot, "session.jsonl") };
}
const assistant = (at: string, used: number, extra = {}) => ({ type: "assistant", timestamp: at, uuid: `${at}-${used}`, message: { model: "claude-test-exact", usage: { input_tokens: used, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 999 }, content: [{ type: "text", text: "answer" }], stop_reason: "end_turn" }, ...extra });
const lines = (values: unknown[]) => values.map(value => JSON.stringify(value)).join("\n") + "\n";

test("Claude lists latest main-chain context, excludes sidechains, and refreshes after compaction", async t => {
  const f = await fixture();
  const at = new Date(Date.now() - 5000).toISOString();
  await writeFile(f.file, lines([assistant(at, 1000), assistant(new Date(Date.now() - 4000).toISOString(), 99999, { isSidechain: true })]));
  const source = new ClaudeSource("test", f.options);
  t.after(async () => { await source.stop(); await rm(f.root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.deepEqual((await source.listSessions())[0]?.context, { used: 1030, usage: { input: 1000, cachedInput: 20, cacheWriteInput: 10, output: 999 }, messageTokens: 2, systemToolTokens: 1028, window: 200000, updatedAt: at, source: "claude_transcript" });
  await mkdir(join(f.options.projectsRoot, "session", "subagents"), { recursive: true });
  await writeFile(join(f.options.projectsRoot, "session", "subagents", "agent-test.jsonl"), lines([assistant(new Date().toISOString(), 88888, { sessionId: "session", isSidechain: true })]));
  await source.refresh();
  assert.equal((await source.listSessions())[0]?.context?.used, 1030);
  await appendFile(f.file, lines([{ type: "system", timestamp: new Date().toISOString(), subtype: "compact_boundary" }]));
  await source.refresh();
  assert.equal((await source.listSessions())[0]?.context, undefined);
  const compacted = new Date(Date.now() + 1000).toISOString();
  await appendFile(f.file, lines([assistant(compacted, 100)]));
  await source.refresh();
  assert.equal((await source.listSessions())[0]?.context?.used, 130);
  await source.stop();
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.context?.used, 130);
});

test("Claude discovers post-compaction usage on a fresh store and retains it during history replay", async t => {
  const f = await fixture();
  const before = new Date(Date.now() - 4000).toISOString();
  const boundary = new Date(Date.now() - 3000).toISOString();
  const after = new Date(Date.now() - 2000).toISOString();
  await writeFile(f.file, lines([
    assistant(before, 90000),
    { type: "system", timestamp: boundary, subtype: "compact_boundary" },
    { type: "user", timestamp: boundary, isCompactSummary: true, message: { content: "summary" } },
    assistant(after, 100),
    assistant(new Date().toISOString(), 99999, { isSidechain: true }),
  ]));
  const source = new ClaudeSource("test", f.options);
  t.after(async () => { await source.stop(); await rm(f.root, { recursive: true, force: true }); });
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.context?.used, 130);
  await source.readEvents("session");
  assert.equal((await source.listSessions())[0]?.context?.used, 130);
  await source.stop();
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.context?.used, 130);
});

test("Claude statusline window and latest usage win, survive restart, and work without configuration", async t => {
  const f = await fixture();
  const at = new Date(Date.now() - 10000).toISOString();
  await writeFile(f.file, lines([assistant(at, 1000)]));
  const source = new ClaudeSource("test", f.options);
  t.after(async () => { await source.stop(); await rm(f.root, { recursive: true, force: true }); });
  await source.start(() => {});
  const report = (usage: unknown) => source.reportContext({ session_id: "session", model: { id: "claude-test-exact" }, context_window: { context_window_size: 500000, current_usage: usage } });
  assert.ok(await report({ input_tokens: 2000, cache_creation_input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 999 }));
  assert.equal((await source.listSessions())[0]?.context?.used, 2600);
  assert.equal((await source.listSessions())[0]?.context?.window, 500000);
  await source.readEvents("session");
  assert.equal((await source.listSessions())[0]?.context?.used, 2600);
  await source.stop();
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.context?.used, 2600);
  assert.equal((await source.listSessions())[0]?.context?.window, 500000);
  assert.ok(await report(null));
  assert.equal((await source.listSessions())[0]?.context, undefined);
  await source.stop();
  source.options.contextWindows = {};
  await source.start(() => {});
  assert.equal((await source.listSessions())[0]?.context, undefined);
  await appendFile(f.file, lines([assistant(new Date(Date.now() + 2000).toISOString(), 50)]));
  await source.refresh();
  assert.equal((await source.listSessions())[0]?.context?.used, 80);
  assert.equal((await source.listSessions())[0]?.context?.window, 500000);
  assert.equal((await source.listSessions())[0]?.context?.source, "claude_transcript");
  assert.equal(await source.reportContext({ session_id: "session", context_window: { context_window_size: -1, current_usage: {} } }), undefined);
});

test("Claude unconfigured model shows tokens only and endpoint validates local JSON and emits metadata SSE", async t => {
  const f = await fixture();
  await writeFile(f.file, lines([assistant(new Date().toISOString(), 200, { message: { model: "unconfigured", usage: { input_tokens: 200 }, content: [] } })]));
  const source = new ClaudeSource("test", f.options);
  const store = new HubStore(":memory:", [source]);
  await source.start(() => {}, meta => store.upsertSession(meta));
  assert.equal((await source.listSessions())[0]?.context?.used, 200);
  assert.equal((await source.listSessions())[0]?.context?.window, undefined);
  const config = { machine: "test", port: 0, database: ":memory:", ringSize: 10, fake: false, sources: {}, peers: [], webRoot: "web/dist", lan: { listen: "127.0.0.1:0", token: "token" } };
  const server = new HubHttpServer(store, config);
  const { port, lanPort } = await server.listen();
  t.after(async () => { await server.close(); await source.stop(); store.close(); await rm(f.root, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${port}`;
  const post = (body: string, headers: Record<string, string> = { "content-type": "application/json" }) => fetch(url + "/api/claude/statusline", { method: "POST", headers, body });
  assert.equal((await post("{")).status, 400);
  assert.equal((await fetch(url + "/api/claude/statusline")).status, 405);
  assert.equal((await post(" ".repeat(65537))).status, 413);
  assert.equal((await post("{}", { "content-type": "application/json", origin: "http://example.com" })).status, 403);
  assert.equal((await post("{}", { "content-type": "text/plain" })).status, 415);
  assert.equal((await post(JSON.stringify({ session_id: "s", context_window: { context_window_size: 1, current_usage: { input_tokens: "bad" } } }))).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${lanPort}/api/claude/statusline`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 404);
  const controller = new AbortController();
  const response = await fetch(url + "/api/sessions/stream", { signal: controller.signal });
  const reader = response.body!.getReader();
  await reader.read();
  assert.equal((await post(JSON.stringify({ session_id: "session", context_window: { context_window_size: 200000, current_usage: { input_tokens: 1000 } } }))).status, 204);
  const frame = await reader.read();
  assert.match(new TextDecoder().decode(frame.value), /"used":1000/);
  controller.abort(); await reader.cancel().catch(() => {});
  const catalog = await (await fetch(url + "/api/sessions")).json() as { context: { window: number } }[];
  assert.equal(catalog[0]?.context.window, 200000);
  const peerStore = new HubStore(":memory:", []);
  const peer = new HubHttpServer(peerStore, { ...config, machine: "viewer", lan: undefined, peers: [{ name: "test", url, token: "token" }] });
  try {
    const peerAddress = await peer.listen();
    const remoteCatalog = await (await fetch(`http://127.0.0.1:${peerAddress.port}/api/sessions`)).json() as { context: { used: number; window: number } }[];
    assert.equal(remoteCatalog[0]?.context.used, 1000);
    assert.equal(remoteCatalog[0]?.context.window, 200000);
  } finally { await peer.close(); peerStore.close(); }
});
