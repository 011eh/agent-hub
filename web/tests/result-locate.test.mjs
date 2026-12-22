import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { resolve } from "node:path";

test("a result reminder locates and flashes its session without leaving the open one", { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const machine = "locate-test";
  const server = new HubHttpServer(store, { machine, port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const old = new Date(Date.now() - 20 * 86400_000).toISOString(), now = new Date().toISOString();
  const session = (nativeId, title, at, cwd) => ({ sessionId: `${machine}:codex:${nativeId}`, machine, kind: "codex", nativeId, title, cwd, status: "idle", updatedAt: at, lastPromptAt: at, capabilities: { liveDelta: false, status: true, control: false } });
  const parent = session("parent", "Parent task", now, "D:/work/current"), child = session("child", "Archived child", old, "D:/work/archive");
  store.upsertSession(parent);
  store.upsertSession(child);
  const result = { kind: "codex", state: "completed", prompt: "work", attempts: 1, createdAt: old, endedAt: now, exitCode: 0, parentSessionId: parent.sessionId, parentReportState: "reminder" };
  store.saveJob({ ...result, id: "with-session", tag: "Archived child", sessionId: child.sessionId });
  store.saveJob({ ...result, id: "without-session", tag: "agy result", kind: "agy" });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(parent.sessionId)}`);
  const row = page.locator(`[data-session="${child.sessionId}"]`);
  const flash = page.locator(".session-entry.reveal-flash").locator(`[data-session="${child.sessionId}"]`);
  const notice = page.locator(".codex-results-notice");
  await expect(notice.locator("li")).toHaveCount(2);
  await expect(notice.locator(".codex-result-locate")).toHaveCount(1);
  await expect(row).toHaveCount(0);
  await notice.getByRole("button", { name: "Archived child", exact: true }).click();
  await expect(flash).toBeVisible();
  await expect(row).toBeInViewport();
  await expect(page.locator(".session-tab.selected")).toHaveText(/Parent task/);
  await expect(notice).toBeVisible();

  await page.goto(`http://127.0.0.1:${port}/#/board`);
  await page.locator(`[data-card-id="${parent.sessionId}"] .codex-result-locate`).click();
  await expect(row).toBeInViewport();
  await expect(page).toHaveURL(/#\/board$/);

  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(parent.sessionId)}`);
  await notice.getByRole("button", { name: "Archived child", exact: true }).click();
  await expect(row).toBeFocused();
});
