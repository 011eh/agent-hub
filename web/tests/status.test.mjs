import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

const rawError = JSON.stringify({ error: { code: "session_turn_limit_exceeded", message: `This conversation has reached 105 model turns. Run /compact to continue with a summarized context, or /new to start a new session. ${"Synthetic detail. ".repeat(12)}`, type: "invalid_request_error" } });
const readable = JSON.parse(rawError).error.message.trim();

for (const reducedMotion of ["reduce", "no-preference"]) test(`turn markers, error callout, sidebar error state, context popover and fixed row height (motion: ${reducedMotion})`, { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 200, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const caps = { liveDelta: true, status: true, control: false };
  const now = Date.now();
  const at = seconds => new Date(now - 600_000 + seconds * 1000).toISOString();
  const base = { machine: "test", kind: "codex", cwd: "D:/work/project", capabilities: caps, startedAt: at(0), updatedAt: at(0) };
  const errorId = "test:codex:failing";
  const runningId = "test:codex:busy";
  store.upsertSession({ ...base, sessionId: errorId, nativeId: "failing", title: "Failing turn", status: "idle", lastPromptAt: at(1) });
  store.upsertSession({ ...base, sessionId: runningId, nativeId: "busy", title: "Busy turn", status: "running", lastPromptAt: at(2), context: { used: 342000, window: 475000, updatedAt: at(3), source: "codex_rollout", usage: { input: 342000, cachedInput: 300000, output: 1800 }, messageTokens: 60000, systemToolTokens: 282000 } });
  store.upsertSession({ ...base, sessionId: "test:codex:untitled", nativeId: "untitled", title: "", status: "idle", lastPromptAt: at(3) });
  store.upsertSession({ ...base, sessionId: "test:codex:nested", nativeId: "nested", title: "Nested path", cwd: "D:/work/project/deep/nested/folder", status: "idle", lastPromptAt: at(4) });
  let seconds = 10;
  const append = (sessionId, body) => store.append({ sessionId, seq: 0, ts: at(seconds += 10), ...body });
  append(errorId, { type: "message", role: "user", text: "First prompt" });
  append(errorId, { type: "status_changed", status: "running" });
  append(errorId, { type: "message", role: "assistant", text: "First answer" });
  append(errorId, { type: "status_changed", status: "idle", marker: "completed" });
  append(errorId, { type: "status_changed", status: "idle", marker: "completed" });
  append(errorId, { type: "message", role: "user", text: "Second prompt" });
  append(errorId, { type: "status_changed", status: "running" });
  append(errorId, { type: "status_changed", status: "idle", marker: "interrupted" });
  append(errorId, { type: "message", role: "user", text: "Third prompt" });
  append(errorId, { type: "status_changed", status: "running" });
  append(errorId, { type: "status_changed", status: "error", marker: "error", error: rawError });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    window.copies = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async value => window.copies.push(value) } });
  });
  const row = id => page.locator(`[data-session="${id}"]`);
  try {
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(errorId)}`);
    const callout = page.locator(".status-error-marker");
    await callout.waitFor();

    // Markers: no start, "completed" or "interrupted" divider; only the error callout remains.
    const markers = await page.locator(".status-marker").evaluateAll(nodes => nodes.map(node => node.innerText.replace(/\s+/g, " ").trim()));
    assert.equal(markers.length, 1, JSON.stringify(markers));
    assert.match(markers[0], /^出错 · \d{2}:\d{2}/);
    assert.equal(await page.getByText(/执行中 · \d/).count(), 0);
    assert.equal(await page.getByText(/已中断 · \d/).count(), 0);

    // Error callout: readable message clamped to two lines, expand and copy the raw message.
    assert.equal(await page.getByRole("group", { name: /^出错 · \d{2}:\d{2}$/ }).count(), 1);
    assert.equal(await callout.locator("svg").first().isVisible(), true);
    const message = callout.locator(".status-error-message");
    assert.equal(await message.innerText(), readable);
    const clamped = await message.evaluate(element => element.scrollHeight > element.clientHeight + 1);
    assert.equal(clamped, true);
    const toggle = callout.getByRole("button", { name: "查看更多", exact: true });
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await toggle.click();
    await callout.getByRole("button", { name: "收起", exact: true }).waitFor();
    assert.equal(await message.evaluate(element => element.scrollHeight <= element.clientHeight + 1), true);
    await callout.getByRole("button", { name: "复制错误详情", exact: true }).click();
    await page.waitForFunction(() => window.copies.length === 1);
    assert.equal(await page.evaluate(() => window.copies[0]), rawError);

    // Sidebar: error dot with the message in its tooltip; error sessions are not 进行中.
    const errorDot = row(errorId).locator(".status-dot.status-error");
    assert.equal(await errorDot.getAttribute("aria-label"), "出错");
    assert.equal(await errorDot.getAttribute("title"), `出错：${readable}`);
    assert.match(await row(errorId).getAttribute("title"), /出错：This conversation has reached 105 model turns/);
    assert.match(await row(errorId).getAttribute("aria-label"), /出错/);
    assert.equal(await page.locator(".session-header .status-dot.status-error").count(), 1);
    await page.locator(".counter-running .counter-filter").click();
    await row(runningId).waitFor();
    assert.equal(await row(errorId).count(), 0);
    await page.getByRole("button", { name: "全部", exact: true }).click();
    await row(errorId).waitFor();

    // A new turn clears the error state.
    append(errorId, { type: "message", role: "user", text: "Retry" });
    append(errorId, { type: "status_changed", status: "running" });
    await row(errorId).locator(".status-dot.status-running").waitFor();
    assert.doesNotMatch(await row(errorId).getAttribute("title"), /出错/);

    // Every sidebar row is one 32px line, with or without title, path or context ring; the relative path moves to the tooltip.
    const heights = async () => [...new Set(await page.locator(".session-row").evaluateAll(rows => rows.map(row => Math.round(row.getBoundingClientRect().height))))];
    assert.deepEqual(await heights(), [32]);
    assert.equal(await row("test:codex:untitled").locator(".row-title").innerText(), "无标题会话");
    assert.match(await row("test:codex:nested").getAttribute("title"), /nested.folder/);
    assert.equal(await row(runningId).locator(".context-indicator").count(), 1);
    assert.equal(await page.locator(".session-row .row-meta").evaluateAll(lines => lines.every(line => line.textContent.trim().length > 0 && line.querySelector("time"))), true);

    // Context popover opens from the header ring and closes with Escape, returning focus.
    await row(runningId).click();
    const ring = page.locator(".session-header .context-indicator");
    await ring.click();
    const popover = page.getByRole("dialog", { name: "上下文用量" });
    await popover.waitFor();
    assert.match(await popover.locator(".context-total").innerText(), /已使用 72%/);
    assert.equal(await popover.locator(".context-estimates .context-usage-row").count(), 2);
    assert.match(await popover.locator(".context-estimates").innerText(), /≈ 对话消息/);
    const width = await popover.evaluate(element => element.getBoundingClientRect().width);
    assert.ok(width >= 300 && width <= 340, String(width));
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "detached" });
    assert.equal(await ring.evaluate(element => element === document.activeElement), true);

    await page.setViewportSize({ width: 420, height: 860 });
    await page.getByRole("button", { name: "返回会话列表", exact: true }).click();
    await row(errorId).waitFor();
    assert.deepEqual(await heights(), [32]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await browser.close();
    await server.close();
    store.close();
  }
});
