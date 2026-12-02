import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

for (const reducedMotion of ["reduce", "no-preference"]) test(`system tabs, loading, errors and narrow log layout (motion: ${reducedMotion})`, { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", machineLabel: "开发机器", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  server.logger.info("core", "System layout fixture " + "very-long-content/".repeat(50));
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${port}/#/system/status`);
    await page.locator(".system-metrics").waitFor();
    assert.equal(await page.getByRole("tab", { name: "状态", exact: true }).getAttribute("aria-selected"), "true");
    await page.route("**/api/system/mcp", async route => {
      await new Promise(resolve => setTimeout(resolve, 250));
      await route.continue();
    });
    await page.getByRole("tab", { name: "状态", exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("status", { name: "正在获取系统信息", exact: true }).waitFor();
    await page.locator(".system-endpoint").waitFor();
    assert.equal(await page.getByRole("tab", { name: "MCP", exact: true }).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("End");
    await page.locator(".settings-panel").waitFor();
    assert.equal(await page.getByRole("tab", { name: "设置", exact: true }).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("ArrowLeft");
    await page.locator(".system-log-panel").waitFor();
    for (const [theme, width, height] of [["浅色", 1440, 900], ["深色", 1440, 900], ["浅色", 420, 860], ["深色", 420, 860]]) {
      await page.setViewportSize({ width, height });
      await page.getByRole("radio", { name: theme, exact: true }).click();
      const bounds = await page.locator(".system-log-panel").evaluate(element => {
        const toolbar = element.querySelector(".system-log-toolbar");
        const scroll = element.querySelector(".system-log-scroll");
        return { pageOverflow: document.documentElement.scrollWidth > innerWidth, toolbarOverflow: toolbar.scrollWidth > toolbar.clientWidth, logOverflow: scroll.scrollWidth > scroll.clientWidth };
      });
      assert.deepEqual(bounds, { pageOverflow: false, toolbarOverflow: false, logOverflow: false });
    }
    await page.getByRole("button", { name: "自动跟随", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "已暂停", exact: true }).getAttribute("aria-pressed"), "false");
    await page.getByRole("searchbox", { name: "搜索日志", exact: true }).fill("no-match");
    await page.getByText("没有匹配的日志", { exact: true }).waitFor();
    await page.unroute("**/api/system/mcp");
    await page.route("**/api/system/mcp", route => route.fulfill({ status: 503, body: "unavailable" }));
    await page.getByRole("tab", { name: "MCP", exact: true }).click();
    await page.locator(".system-page .inline-error").waitFor();
    assert.match(await page.locator(".system-page .inline-error").innerText(), /无法获取系统信息 · HTTP 503/);
    await page.unroute("**/api/system/mcp");
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await page.locator(".system-endpoint").waitFor();
    await page.route("**/api/health", route => route.fulfill({ json: { ok: true, pid: 1, machine: "test", sources: [], uptimeMs: 1000, rss: 1000000 } }));
    await page.getByRole("tab", { name: "状态", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".system-process-meta strong")?.textContent === "开发机器");
    assert.ok((await page.locator(".system-process-meta code").innerText()).endsWith(" · test"));
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".system-page").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); await server.close(); store.close(); }
});
