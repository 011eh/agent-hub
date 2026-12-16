import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

test("Claude cache notice expires while idle, clears on requests and respects hour TTL", { timeout: 30000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const now = Date.now();
  const updatedAt = new Date(now).toISOString();
  const context = { used: 99000, updatedAt, source: "claude_transcript", usage: { input: 1000, cachedInput: 98000 },
    cache: { updatedAt: new Date(now - 299000).toISOString(), ttlMs: 300000 } };
  const session = { sessionId: "test:claude:cache", nativeId: "cache", machine: "test", kind: "claude", status: "idle", cwd: "D:/work/cache",
    title: "Cache test", startedAt: updatedAt, updatedAt, context, capabilities: { liveDelta: false, status: true, control: false } };
  store.upsertSession(session);
  store.append({ sessionId: session.sessionId, seq: 0, ts: updatedAt, type: "message", role: "user", text: "Cache test" });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => { await browser.close(); await server.close(); store.close(); assert.deepEqual(errors, []); });
  await page.clock.install({ time: new Date(now) });
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(session.sessionId)}`);
  await expect(page.locator(".composer")).toBeVisible();
  const notice = page.locator(".composer-cache-notice");
  await expect(notice).toHaveCount(0);
  await page.clock.fastForward(1500);
  await expect(notice).toContainText("~99k uncached");
  await expect(notice).toHaveAttribute("title", /5 minutes/);
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  }
  store.upsertSession({ ...session, status: "running" });
  await expect(notice).toHaveCount(0);
  store.upsertSession({ ...session, context: { ...context, cache: { updatedAt, ttlMs: 3600000 } } });
  await page.reload();
  await expect(page.locator(".composer")).toBeVisible();
  await expect(notice).toHaveCount(0);
  await page.clock.fastForward(3600000);
  await expect(notice).toContainText("~99k uncached");
  await expect(notice).toHaveAttribute("title", /60 minutes/);
  store.upsertSession({ ...session, context: { ...context, cache: { updatedAt: new Date(now + 3602000).toISOString(), ttlMs: 300000 } } });
  await expect(notice).toHaveCount(0);
  store.upsertSession({ ...session, context: undefined });
  await page.reload();
  await expect(page.locator(".composer")).toBeVisible();
  await expect(notice).toHaveCount(0);
});
