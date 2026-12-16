import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

test("a frozen foreground page leaves a browser log before recovery and its logs survive a reload", { timeout: 45_000 }, async t => {
  const store = new HubStore(":memory:");
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", sources: {}, peers: [],
    ringSize: 100, fake: false, webRoot: fileURLToPath(new URL("../dist", import.meta.url)) });
  const { port } = await server.listen();
  t.after(async () => { await server.close(); store.close(); });
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const reader = await context.newPage();
  const page = await context.newPage();
  const url = `http://127.0.0.1:${port}`;
  await page.goto(url);
  await page.bringToFront();
  await expect(page.locator(".connection.connected")).toBeVisible();
  assert.equal(await page.evaluate(() => document.visibilityState), "visible");

  // Pause only the page's JavaScript. The worker has to commit its warning while this debugger is stopped.
  const debuggerSession = await context.newCDPSession(page);
  await debuggerSession.send("Debugger.enable");
  const paused = new Promise(resolve => debuggerSession.once("Debugger.paused", resolve));
  await debuggerSession.send("Debugger.pause");
  await paused;
  try {
    // Browser diagnostics are still available when the Hub's log endpoint fails.
    await reader.route("**/api/system/logs", route => route.fulfill({ status: 503, body: "" }));
    await reader.goto(`${url}/#/system/logs`);
    await reader.bringToFront();
    const messages = reader.locator(".system-log-message");
    await expect(messages.filter({ hasText: /main thread unresponsive.*view=sessions/ })).toHaveCount(1, { timeout: 15_000 });
    await expect(messages.filter({ hasText: "main thread responded" })).toHaveCount(0);
  } finally {
    await debuggerSession.send("Debugger.resume");
    await debuggerSession.detach();
  }
  await page.bringToFront();
  await page.evaluate(() => dispatchEvent(new ErrorEvent("error", { error: new TypeError("private conversation"), lineno: 42, colno: 3 })));
  await reader.bringToFront();
  await reader.reload();
  await expect(reader.locator(".system-log-message").filter({ hasText: /main thread responded.*view=sessions/ })).toHaveCount(1, { timeout: 12_000 });
  await expect(reader.locator(".system-log-message").filter({ hasText: "Uncaught TypeError at line 42:3" })).toHaveCount(1);
  assert.doesNotMatch(await reader.locator(".system-log-panel").innerText(), /private conversation/);
});
