import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { HubAggregator } from "../src/core/aggregator.ts";
import { HubStore } from "../src/core/store.ts";
import { PeerManager } from "../src/lan/peers.ts";
import { HubTools } from "../src/mcp/tools.ts";
import type { SessionMeta } from "../src/model/index.ts";
import { FakeSource } from "../src/sources/fake/index.ts";

function fixture(t: TestContext, overrides: Partial<SessionMeta>) {
  const source = new FakeSource("local", 10, false, "codex");
  const store = new HubStore(":memory:", [source]);
  t.after(() => store.close());
  const meta = { ...source.meta, ...overrides };
  store.upsertSession(meta);
  const tools = new HubTools(new HubAggregator(store, new PeerManager([]), "local"));
  return { tools, store, meta };
}

async function summaries(tools: HubTools, id: string) {
  const [list, detail] = await Promise.all([tools.listSessions(), tools.getSession(id)]);
  return [JSON.parse(list).sessions[0], JSON.parse(detail).session];
}

test("MCP list_sessions searches omitted directories and offers compact and expanded summaries", async t => {
  const title = "A".repeat(180);
  const cwd = "D:/work/compact-session";
  const { tools } = fixture(t, { title, cwd });
  const compact = JSON.parse(await tools.listSessions({ query: "COMPACT-SESSION" }));
  assert.equal(compact.total, 1);
  assert.equal(compact.sessions[0].title.length, 120);
  assert.match(compact.sessions[0].title, /\[truncated\]$/);
  assert.equal(compact.sessions[0].cwd, undefined);
  assert.equal(compact.machines, undefined);
  const directories = JSON.parse(await tools.listSessions({ includeCwd: true }));
  assert.equal(directories.sessions[0].cwd, cwd);
  assert.equal(directories.machines, undefined);
  const machines = JSON.parse(await tools.listSessions({ includeMachines: true }));
  assert.equal(machines.sessions[0].cwd, undefined);
  assert.equal(machines.machines[0].name, "local");
  const expanded = JSON.parse(await tools.listSessions({ compact: false }));
  assert.equal(expanded.sessions[0].title, title);
  assert.equal(expanded.sessions[0].cwd, cwd);
  assert.equal(expanded.machines[0].name, "local");
});

test("MCP list_sessions and get_session expose context overflow and recovery guidance", async t => {
  const lastError = { message: "context_length_exceeded", at: "2026-12-06T00:00:00.000Z", kind: "context_overflow" as const };
  const { tools, store, meta } = fixture(t, { status: "error", lastError });
  for (const session of await summaries(tools, meta.sessionId)) {
    assert.equal(session.status, "error");
    assert.equal(session.lastError.kind, "context_overflow");
    assert.equal(session.lastError.message, lastError.message);
    assert.equal(session.lastError.at, lastError.at);
    assert.match(session.lastError.hint, /cannot be resumed/);
    assert.match(session.lastError.hint, /new session.*summary.*progress/);
  }
  store.upsertSession({ ...meta, status: "running", lastError: undefined });
  for (const session of await summaries(tools, meta.sessionId)) assert.equal(session.lastError, undefined);
});

test("MCP ordinary failures preserve their error text without context overflow guidance", async t => {
  const lastError = { message: "Rate limit reached", at: "2026-12-06T00:00:00.000Z" };
  const { tools, meta } = fixture(t, { status: "error", lastError });
  for (const session of await summaries(tools, meta.sessionId)) assert.deepEqual(session.lastError, lastError);
});

for (const staleReason of ["inactive", "spinning"] as const) {
  test(`MCP list_sessions and get_session expose ${staleReason} stale sessions`, async t => {
    const { tools, store, meta } = fixture(t, { status: "unknown", stale: true, staleReason });
    for (const session of await summaries(tools, meta.sessionId)) {
      assert.equal(session.status, "unknown");
      assert.equal(session.stale, true);
      assert.equal(session.staleReason, staleReason);
    }
    store.upsertSession({ ...meta, status: "running", stale: false, staleReason: undefined });
    const [listed, detail] = await summaries(tools, meta.sessionId);
    assert.equal(listed.stale, undefined);
    assert.equal(listed.staleReason, undefined);
    assert.equal(detail.stale, false);
    assert.equal(detail.staleReason, undefined);
  });
}
