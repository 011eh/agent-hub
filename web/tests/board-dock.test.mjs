import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

test("board replies keep per-session drafts and send Enter and Ctrl+Enter to the selected card", { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100,
    fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const now = new Date().toISOString();
  const sessions = ["one", "two", "read-only"].map(nativeId => ({
    sessionId: `test:claude:${nativeId}`, machine: "test", nativeId, kind: "claude", title: `Card ${nativeId}`,
    cwd: "D:/work", status: "running", updatedAt: now, lastPromptAt: now,
    capabilities: { status: true, control: nativeId !== "read-only", liveDelta: false },
  }));
  for (const session of sessions) store.upsertSession(session);
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 390, height: 820 }, reducedMotion: "reduce" });
  const posts = [];
  await page.route("**/api/jobs", route => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    posts.push(body);
    return route.fulfill({ json: { ...body, id: String(posts.length), kind: "claude", state: "queued", createdAt: now, attempts: 0 } });
  });
  await page.goto(`http://127.0.0.1:${port}/#/board`);
  const card = index => page.locator(`[data-card-id="${sessions[index].sessionId}"]`);
  const dock = page.locator(".board-dock");
  const input = dock.locator(".composer textarea");
  await expect(dock).toHaveRole("status");
  await expect(dock).toHaveText("Select a card to reply here");
  await card(0).click();
  await expect(dock).toHaveAccessibleName("Reply to Card one");
  await expect(dock.locator(".machine-badge:visible")).toHaveCount(0);
  await expect(input).toBeEnabled();
  await expect(dock.locator(".composer")).toHaveAttribute("data-variant", "embedded");
  await expect(dock.locator(".composer")).toHaveCSS("border-top-width", "0px");
  await expect(dock.locator(".composer-send[type=submit]")).toBeInViewport();
  assert.ok(await dock.evaluate(node => node.scrollWidth <= node.clientWidth));
  await input.fill("first draft");
  await card(1).press("Enter");
  await expect(input).toHaveValue("");
  await input.fill("second draft");
  await input.press("Escape");
  await expect(dock).toHaveRole("status");
  await card(2).click();
  await expect(input).toBeDisabled();
  await card(0).click();
  await expect(input).toHaveValue("first draft");
  await input.press("Enter");
  await expect.poll(() => posts.length).toBe(1);
  await card(1).click();
  await expect(input).toHaveValue("second draft");
  await input.press("Control+Enter");
  await expect.poll(() => posts.length).toBe(2);
  assert.deepEqual(posts.map(post => [post.sessionId, post.prompt, Boolean(post.interrupt)]), [
    [sessions[0].sessionId, "first draft", false],
    [sessions[1].sessionId, "second draft", true],
  ]);
});
