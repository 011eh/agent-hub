import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

for (const reducedMotion of ["reduce", "no-preference"]) test(`sidebar filters, stable order, row limits, focus and selection (motion: ${reducedMotion})`, { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const time = index => new Date(Date.now() - index * 60_000).toISOString();
  const meta = index => ({ sessionId: `test:codex:s${index}`, machine: "test", kind: "codex", nativeId: `s${index}`, title: `Session ${index}`, cwd: "D:/work/project", status: index === 8 ? "running" : index === 9 ? "waiting_approval" : index === 10 ? "unknown" : "idle", stale: index === 10, startedAt: time(index + 1), lastPromptAt: time(index), updatedAt: time(0), capabilities: { liveDelta: true, status: true, control: false } });
  for (let index = 0; index < 12; index++) store.upsertSession(meta(index));
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
  const page = await context.newPage();
  const row = index => page.locator(`[data-session="test:codex:s${index}"]`);
  const ids = () => page.locator(".session-row").evaluateAll(rows => rows.map(row => row.dataset.session));
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent("test:codex:s7")}`);
    await row(7).waitFor();
    assert.equal(await page.locator(".session-row").count(), 6);
    assert.equal(await row(0).locator(":scope > .status-dot.status-idle").count(), 1);
    assert.match(await row(0).getAttribute("aria-label"), /已完成/);
    assert.equal(await row(8).locator(".status-dot").count(), 1);
    const more = page.getByRole("button", { name: "查看更多（6）", exact: true });
    await more.waitFor();
    await more.click();
    assert.equal(await page.locator(".session-row").count(), 12);
    await page.reload();
    await row(11).waitFor();
    assert.equal(await page.getByRole("button", { name: "收起", exact: true }).getAttribute("aria-expanded"), "true");
    await page.getByRole("button", { name: "收起", exact: true }).click();
    await page.locator(".sidebar-search input").fill("Session");
    assert.equal(await page.locator(".session-row").count(), 12);
    await page.keyboard.press("Escape");
    const before = await ids();
    store.upsertSession({ ...meta(8), updatedAt: new Date(Date.now() + 60000).toISOString(), status: "waiting_approval" });
    await page.waitForFunction(() => document.querySelector('[data-session="test:codex:s8"] .status-waiting_approval'));
    assert.deepEqual(await ids(), before);
    const directory = page.locator(".directory-heading");
    assert.equal(await directory.locator("..").locator(".status-dot").count(), 0);
    const width = await directory.evaluate(element => element.getBoundingClientRect().height);
    await directory.click();
    assert.equal(await directory.locator("..").locator(".status-waiting_approval").count(), 1);
    assert.match(await directory.locator(".directory-summary").innerText(), /^12 · \d+s$/);
    assert.equal(await directory.evaluate(element => element.getBoundingClientRect().height), width);
    await directory.click();
    await row(7).focus();
    store.upsertSession({ ...meta(4), lastPromptAt: new Date(Date.now() + 120000).toISOString() });
    await page.waitForTimeout(150);
    assert.equal(await row(7).evaluate(element => element === document.activeElement), true);
    assert.deepEqual(await ids(), before);
    { await page.locator(".counter-running .counter-filter").click(); await page.locator(".counter-waiting_approval .counter-filter").click(); }
    assert.deepEqual((await ids()).sort(), ["test:codex:s8", "test:codex:s9"]);
    await page.locator(".sidebar-search input").fill("Session 0");
    await page.getByText("没有进行中的会话", { exact: true }).waitFor();
    assert.equal(await page.locator(".session-row").count(), 0);
    await page.locator(".empty-state").getByRole("button", { name: "近期", exact: true }).click();
    await row(0).waitFor();
    await page.keyboard.press("Escape");
    { await page.locator(".counter-running .counter-filter").click(); await page.locator(".counter-waiting_approval .counter-filter").click(); }
    await row(8).click();
    store.upsertSession({ ...meta(8), updatedAt: new Date(Date.now() + 61000).toISOString(), status: "idle" });
    await row(8).waitFor({ state: "detached" });
    assert.equal(await page.locator(".session-header h1").innerText(), "Session 8");
    store.upsertSession({ ...meta(9), status: "idle" });
    await page.getByText("没有进行中的会话", { exact: true }).waitFor();
    await page.reload();
    await page.getByText("没有进行中的会话", { exact: true }).waitFor();
    assert.equal(await page.locator(".counter-running .counter-filter").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".counter-waiting_approval .counter-filter").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".counter-running").evaluate(element => element.classList.contains("selected")), true);
    await page.locator(".empty-state").getByRole("button", { name: "近期", exact: true }).click();
    await page.keyboard.press("j");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("session-row")), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); await server.close(); store.close(); }
});

for (const reducedMotion of ["reduce", "no-preference"]) test(`sidebar own status and directory dot alignment (${reducedMotion})`, { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const now = new Date().toISOString();
  const meta = (nativeId, status, extra = {}) => ({
    sessionId: `test:codex:${nativeId}`, machine: "test", kind: "codex", nativeId,
    title: nativeId, cwd: "D:/other_projects/agenthub", status, updatedAt: now, lastPromptAt: now,
    capabilities: { liveDelta: false, status: true, control: false }, ...extra,
  });
  const parent = meta("parent", "running", { title: "Repository: D:\\other_projects\\agenthub" });
  const idle = meta("idle-parent", "idle");
  for (const session of [parent, idle, meta("child", "waiting_approval", { parentSessionId: parent.sessionId }), meta("running-child", "running", { parentSessionId: idle.sessionId })]) store.upsertSession(session);
  const { port } = await server.listen();
  const endpoint = process.env.HUB_BROWSER_CDP;
  const browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
  const page = await context.newPage();
  const row = session => page.locator(`[data-session="${session.sessionId}"]`);
  const entry = session => row(session).locator("..");
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await row(parent).locator(":scope > .status-dot.status-running").waitFor();
    assert.equal(await row(parent).locator(":scope > .status-slot").count(), 0);
    await entry(parent).locator(".delegation-toggle .status-waiting_approval").waitFor();
    await row(idle).locator(":scope > .status-dot.status-idle").waitFor({ state: "attached" });
    assert.equal(await row(idle).locator(":scope > .status-dot.status-idle").count(), 1);
    await entry(idle).locator(".delegation-toggle .status-running").waitFor();
    const directory = page.locator(".directory-header");
    for (const width of [1440, 420, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const layout = await directory.evaluate(element => {
        const rect = selector => element.querySelector(selector).getBoundingClientRect();
        // Expanded heading keeps an empty slot in the dot column.
        const dot = rect(".directory-heading > .status-slot");
        const add = rect(".directory-new-button");
        const menu = rect(".directory-menu-button");
        const rows = [...element.parentElement.querySelectorAll(".session-row > .status-dot")].map(dot => {
          const bounds = dot.getBoundingClientRect();
          return bounds.x + bounds.width / 2;
        });
        return { center: dot.x + dot.width / 2, rows, add: { x: add.x, right: add.right, y: add.y + add.height / 2 }, menu: { x: menu.x, right: menu.right, y: menu.y + menu.height / 2 }, right: element.getBoundingClientRect().right };
      });
      for (const center of layout.rows) assert.ok(Math.abs(center - layout.center) <= 0.5, `${width}px folder center ${layout.center}, row center ${center}`);
      assert.ok(layout.add.right <= layout.menu.x && layout.menu.x - layout.add.right <= 8, `${width}px directory buttons stay together`);
      assert.ok(Math.abs(layout.add.y - layout.menu.y) <= 0.5 && layout.right - layout.menu.right <= 8, `${width}px directory buttons align on the right`);
      t.diagnostic(`${width}px folder and row dot centers ${layout.center}, ${layout.rows.join(", ")}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator(".counter-waiting_approval .counter-filter").click();
    await page.waitForFunction(id => document.querySelector(`[data-session="${id}"]`)?.classList.contains("context-parent"), parent.sessionId);
    await row(parent).locator(":scope > .status-dot.status-running").waitFor();
    assert.equal(await entry(parent).locator(".delegation-toggle .status-dot").count(), 0);
    await entry(parent).locator(".delegation-toggle").click();
    await entry(parent).locator(".delegation-toggle .status-waiting_approval").waitFor();
    assert.equal(await row(parent).locator(":scope > .status-dot.status-running").count(), 1);
  } finally {
    await context.close();
    if (endpoint) await browser._channel.close({ reason: "Sidebar test disconnect" });
    else await browser.close();
    await server.close();
    store.close();
  }
});
