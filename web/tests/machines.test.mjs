import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { hostname } from "node:os";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

async function hub(machine, extra = {}) {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine, port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist"), ...extra });
  const { port } = await server.listen();
  return { store, server, url: `http://127.0.0.1:${port}`, async close() { await server.close(); store.close(); } };
}

const session = (machine, nativeId, title, status = "idle") => ({
  sessionId: `${machine}:codex:${nativeId}`, machine, kind: "codex", nativeId, title, cwd: "D:/work/project", status,
  updatedAt: new Date().toISOString(), lastPromptAt: new Date().toISOString(), capabilities: { liveDelta: false, status: true, control: false },
});

test("machine tabs filter the sidebar, headings use the configured color and rows copy the native ID", { timeout: 90000 }, async () => {
  const remote = await hub("laptop-b", { machineLabel: "Build laptop" });
  const local = await hub("desktop-a", { machineColor: "teal", peers: [{ name: "laptop-b", url: remote.url, token: "test" }] });
  remote.store.upsertSession(session("laptop-b", "r1", "Remote one", "running"));
  local.store.upsertSession(session("desktop-a", "l1", "Local one"));
  const endpoint = process.env.HUB_BROWSER_CDP;
  const browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const errors = [];
  try {
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1366, height: 900 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: local.url });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    const row = id => page.locator(`[data-session="${id}"]`);
    await page.goto(local.url);
    await row("laptop-b:codex:r1").waitFor();
    await row("desktop-a:codex:l1").waitFor();

    const tabs = page.locator(".machine-tabs .machine-tab");
    await expect(tabs).toHaveText([/^全部机器1$/, /^desktop-a$/, /^Build laptop1$/]);
    const heading = page.locator(".machine-heading").filter({ hasText: "desktop-a" });
    await expect(heading.locator("small")).toHaveText(/^本机 · (Windows|macOS|Linux) · (台式机|笔记本|服务器)$/);
    const colors = await heading.evaluate(element => [getComputedStyle(element.querySelector(".machine-icon")).color, (() => {
      const probe = document.createElement("span"); probe.style.color = "var(--machine-teal)"; document.body.append(probe);
      const value = getComputedStyle(probe).color; probe.remove(); return value;
    })()]);
    assert.equal(colors[0], colors[1], "local heading icon uses the configured color");

    await tabs.filter({ hasText: "Build laptop" }).click();
    await row("desktop-a:codex:l1").waitFor({ state: "detached" });
    assert.equal(await page.locator(".machine-heading").count(), 0);
    await page.reload();
    await row("laptop-b:codex:r1").waitFor();
    assert.equal(await row("desktop-a:codex:l1").count(), 0);
    await expect(tabs.filter({ hasText: "Build laptop" })).toHaveAttribute("aria-pressed", "true");
    await tabs.filter({ hasText: "全部机器" }).click();
    await row("desktop-a:codex:l1").waitFor();
    assert.equal(await page.locator(".machine-heading").count(), 2);

    // A narrow sidebar drops tab names (kept for tooltips and screen readers) instead of scrolling them out of view.
    const bar = page.locator(".machine-tabs");
    await page.locator(".session-sidebar").evaluate(element => element.style.setProperty("--sidebar-width", "240px"));
    await expect(bar).not.toHaveClass(/is-full/);
    assert.ok(await page.locator(".machine-tab.is-icon").count() >= 1);
    const fit = await bar.evaluate(element => element.scrollWidth <= element.clientWidth);
    assert.equal(fit, true, "tabs fit the narrow sidebar");
    await expect(tabs.filter({ hasText: "Build laptop" })).toHaveAttribute("title", /Build laptop/);
    await page.locator(".session-sidebar").evaluate(element => element.style.setProperty("--sidebar-width", "480px"));
    await expect(bar).toHaveClass(/is-full/);

    // One 32px line; copy replaces the time on hover.
    const entry = page.locator(".session-entry").filter({ has: row("desktop-a:codex:l1") });
    assert.equal(Math.round((await row("desktop-a:codex:l1").boundingBox()).height), 32);
    const copy = entry.getByRole("button", { name: "复制会话 ID · Local one", exact: true });
    await expect(copy).toHaveCSS("opacity", "0");
    await entry.hover();
    await expect(copy).toHaveCSS("opacity", "1");
    await expect(entry.locator("time")).toHaveCSS("visibility", "hidden");
    await copy.click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "l1");

    // Touch screens have no hover: a ⋯ menu next to the time holds the same actions.
    const touch = await browser.newContext({ locale: "zh-CN", viewport: { width: 420, height: 800 }, hasTouch: true, isMobile: true });
    await touch.grantPermissions(["clipboard-read", "clipboard-write"], { origin: local.url });
    const mobile = await touch.newPage();
    mobile.on("pageerror", error => errors.push(error.message));
    await mobile.goto(local.url);
    const mobileEntry = mobile.locator(".session-entry").filter({ has: mobile.locator('[data-session="desktop-a:codex:l1"]') });
    await expect(mobileEntry.getByRole("button", { name: "复制会话 ID · Local one", exact: true })).toBeHidden();
    await expect(mobileEntry.locator("time")).toBeVisible();
    await mobileEntry.getByRole("button", { name: "更多操作 · Local one", exact: true }).tap();
    await mobileEntry.getByRole("menuitem", { name: "复制会话 ID" }).tap();
    await expect(mobileEntry.getByRole("menu")).toHaveCount(0);
    assert.equal(await mobile.evaluate(() => navigator.clipboard.readText()), "l1");
    await touch.close();

    await page.evaluate(() => localStorage.setItem("hub.machineFilter", JSON.stringify("removed-machine")));
    await page.reload();
    await row("laptop-b:codex:r1").waitFor();
    await row("desktop-a:codex:l1").waitFor();
    assert.equal(await page.locator(".machine-heading").count(), 2);

    await page.goto(`${local.url}/#/system/status`);
    await expect(page.locator(".system-process-meta strong")).toHaveText("desktop-a");
    assert.ok((await page.locator(".system-process-meta code").innerText()).includes(`${hostname()} · desktop-a`));
    assert.deepEqual(errors, []);
  } finally {
    if (endpoint) await browser._channel.close({ reason: "Machine test disconnect" });
    else await browser.close();
    await local.close(); await remote.close();
  }
});
