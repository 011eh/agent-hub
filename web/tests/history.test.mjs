import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

async function historyFixture(t, { peer = false, records = [], readBefore, lastError, compactError } = {}) {
  const machine = peer ? "remote" : "local";
  const id = `${machine}:codex:history`;
  const at = new Date().toISOString();
  const events = records.map((record, index) => ({ sessionId: id, seq: index + 1, ts: at, ...record }));
  const requests = [];
  const source = {
    kind: "codex", durableHistory: true,
    capabilities: { liveDelta: true, status: true, control: false },
    async readBefore(_id, before, limit) {
      requests.push(before);
      if (readBefore) return readBefore(before, events, limit);
      const eligible = events.filter(event => event.seq < before);
      const items = eligible.slice(-limit);
      return { items, nextCursor: items[0]?.seq ?? before, hasMore: eligible.length > items.length };
    },
    async readEvents(_id, since = 0, limit = 300) {
      const eligible = events.filter(event => event.seq > since);
      const items = eligible.slice(0, limit);
      return { items, nextCursor: items.at(-1)?.seq ?? since, hasMore: eligible.length > items.length };
    },
  };
  const store = new HubStore(":memory:", [source]);
  store.upsertSession({ sessionId: id, nativeId: "history", machine, kind: "codex", title: "History fixture", cwd: "D:/work/history",
    startedAt: at, updatedAt: at, lastPromptAt: at, status: lastError ? "error" : "idle", empty: false,
    capabilities: source.capabilities, lastError, compactError });
  const config = { machine, port: 0, database: ":memory:", ringSize: 200, fake: false, sources: {}, peers: [], webRoot: fileURLToPath(new URL("../dist", import.meta.url)) };
  const server = new HubHttpServer(store, config);
  const { port } = await server.listen();
  let local;
  let localStore;
  let url = `http://127.0.0.1:${port}`;
  if (peer) {
    localStore = new HubStore(":memory:", []);
    local = new HubHttpServer(localStore, { ...config, machine: "local", peers: [{ name: "remote", url, token: "fixture" }] });
    const address = await local.listen();
    url = `http://127.0.0.1:${address.port}`;
  }
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => {
    await browser.close();
    await local?.close(); localStore?.close();
    await server.close(); store.close();
    assert.deepEqual(errors, []);
  });
  return { page, id, events, store, requests, go: () => page.goto(`${url}/#/s/${encodeURIComponent(id)}`) };
}

for (const peer of [false, true]) test(`short history drains hidden and grouped pages through ${peer ? "a peer" : "the local hub"}`, { timeout: 30000 }, async t => {
  const records = [
    { type: "message", role: "user", text: "Oldest prompt" },
    ...Array.from({ length: 350 }, () => ({ type: "tool_call_update", callId: "single-tool", status: "completed", output: "done" })),
    ...Array.from({ length: 900 }, () => ({ type: "reasoning", itemId: "hidden", text: "hidden reasoning" })),
  ];
  const hub = await historyFixture(t, { peer, records });
  await hub.go();
  await expect(hub.page.getByText("Oldest prompt", { exact: true })).toBeVisible();
  await expect(hub.page.locator(".history-control")).toHaveText("已到最早记录");
  assert.ok(hub.requests.length >= 5);
  assert.ok(hub.requests.every((before, index) => index === 0 || before < hub.requests[index - 1]), JSON.stringify(hub.requests));
  assert.equal(await hub.page.getByRole("button", { name: "加载更早", exact: true }).count(), 0);
});

test("history follows an empty advancing page, exposes failures, retries the same cursor and detects a stalled cursor", { timeout: 30000 }, async t => {
  let phase = "empty";
  const hub = await historyFixture(t, { readBefore(before) {
    if (before === Number.MAX_SAFE_INTEGER) return { items: [{ sessionId: "local:codex:history", seq: 100, ts: new Date().toISOString(), type: "status_changed", status: "idle" }], nextCursor: 100, hasMore: true };
    if (before === 100) return { items: [], nextCursor: 50, hasMore: true };
    if (phase === "empty") throw new Error("synthetic history failure");
    if (phase === "stalled") return { items: [], nextCursor: before, hasMore: true };
    return { items: [{ sessionId: "local:codex:history", seq: 1, ts: new Date().toISOString(), type: "message", role: "user", text: "Recovered history" }], nextCursor: 1, hasMore: false };
  } });
  await hub.go();
  const control = hub.page.locator(".history-control");
  await expect(control).toContainText("历史记录加载失败");
  assert.deepEqual(hub.requests, [Number.MAX_SAFE_INTEGER, 100, 50]);
  // A successful forward gap fill must not erase the backward paging failure.
  await hub.page.getByRole("button", { name: /已连接.*点击重连/ }).click();
  await expect(control).toContainText("历史记录加载失败");
  phase = "stalled";
  await control.getByRole("button", { name: "重试", exact: true }).click();
  await expect(control).toContainText("历史游标没有前进");
  const count = hub.requests.length;
  await hub.page.locator(".timeline-scroll").dispatchEvent("scroll");
  await hub.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(hub.requests.length, count);
  phase = "success";
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await hub.page.route("**/api/sessions/*/events?before=50&**", async route => { await held; await route.continue(); });
  const request = hub.page.waitForRequest(request => new URL(request.url()).searchParams.get("before") === "50");
  await control.getByRole("button", { name: "重试", exact: true }).click();
  await request;
  await expect(control).toHaveAttribute("aria-busy", "true");
  await expect(control).toContainText("加载中");
  release();
  await expect(hub.page.getByText("Recovered history", { exact: true })).toBeVisible();
  await expect(control).toHaveText("已到最早记录");
  assert.deepEqual(hub.requests.slice(-2), [50, 50]);
});

test("compaction failure owns one activity row and unrelated failures keep their status marker", { timeout: 30000 }, async t => {
  const at = new Date().toISOString();
  const later = new Date(Date.parse(at) + 25).toISOString();
  const raw = JSON.stringify({ error: { message: "Synthetic distinct failure", code: "fixture" } });
  const hub = await historyFixture(t, { lastError: { message: raw, at: later }, compactError: raw, records: [
    { type: "status_changed", status: "error", marker: "error", error: "Codex thread failed", ts: at },
    { type: "status_changed", status: "error", marker: "error", error: raw, ts: at, turnId: "first" },
    { type: "status_changed", status: "error", marker: "error", error: "Synthetic distinct failure", ts: later },
  ] });
  await hub.page.route("**/api/jobs?**", route => route.fulfill({ json: [{ id: "failed", sessionId: hub.id, kind: "codex", action: "compact", state: "failed", prompt: "", attempts: 1, createdAt: at, endedAt: later, error: "Synthetic distinct failure" }] }));
  await hub.go();
  await expect(hub.page.locator(".compaction-error")).toHaveText("Synthetic distinct failure");
  await expect(hub.page.locator(".status-error-message")).toHaveCount(0);
  await expect(hub.page.locator(".composer-error, .session-header .session-close-status")).toHaveCount(0);
  const nextAt = new Date(Date.parse(at) + 10_000).toISOString();
  hub.store.upsertSession({ ...hub.store.sessions.get(hub.id), status: "error", lastError: { message: "Snapshot only failure", at: nextAt }, compactError: undefined });
  await expect(hub.page.locator(".status-error-message")).toHaveText("Snapshot only failure");
  await expect(hub.page.locator(".compaction-error")).toHaveText("Synthetic distinct failure");
});

test("a legacy peer cursor and overlapping event pages still reach the beginning", { timeout: 30000 }, async t => {
  const hub = await historyFixture(t, { peer: true, readBefore(before) {
    const event = (seq, body = {}) => ({ sessionId: "remote:codex:history", seq, ts: new Date().toISOString(), type: "status_changed", status: "idle", ...body });
    if (before === Number.MAX_SAFE_INTEGER) return { items: [event(90), event(100)], nextCursor: 100, hasMore: true };
    if (before === 90) return { items: [event(40), event(50), event(90)], nextCursor: 90, hasMore: true };
    assert.equal(before, 40);
    return { items: [event(1, { type: "message", role: "user", text: "Legacy peer prompt" })], nextCursor: 1, hasMore: false };
  } });
  await hub.go();
  await expect(hub.page.getByText("Legacy peer prompt", { exact: true })).toBeVisible();
  await expect(hub.page.locator(".history-control button")).toHaveCount(0);
  assert.deepEqual(hub.requests, [Number.MAX_SAFE_INTEGER, 90, 40]);
});

test("live sequence gaps recover an omitted user message before a later reply", { timeout: 30000 }, async t => {
  const hub = await historyFixture(t, { records: [{ type: "message", role: "user", text: "Initial prompt" }] });
  const reconnect = hub.page.getByRole("button", { name: /已连接.*点击重连/ });
  const initialFill = hub.page.waitForResponse(response => new URL(response.url()).searchParams.get("since") === "1" && response.url().includes("/events?"));
  await hub.go();
  await expect(hub.page.getByText("Initial prompt", { exact: true })).toBeVisible();
  await initialFill;
  await expect(reconnect).toBeVisible();

  const append = (role, text, live = true) => {
    const event = { sessionId: hub.id, seq: hub.events.length + 1, ts: new Date().toISOString(), type: "message", role, text };
    hub.events.push(event);
    if (live) hub.store.append(event);
  };
  append("assistant", "Initial reply");
  await expect(hub.page.getByText("Initial reply", { exact: true })).toBeVisible();
  append("user", "Recover this prompt", false);
  const gapFill = hub.page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname.endsWith("/events") && url.searchParams.get("since") === "2";
  });
  append("assistant", "Later live reply");
  await gapFill;
  await expect(hub.page.getByText("Later live reply", { exact: true })).toBeVisible();
  await expect(hub.page.getByText("Recover this prompt", { exact: true })).toBeVisible();
  const messages = hub.page.locator(".timeline-scroll article p");
  await expect(messages).toHaveText(["Initial prompt", "Initial reply", "Recover this prompt", "Later live reply"]);
});
