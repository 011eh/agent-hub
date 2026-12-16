import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

test("both session export contents copy and download from every entry point with keyboard support", { timeout: 90000 }, async t => {
  const store = new HubStore(":memory:", []);
  const token = "test-export-token";
  const lanAddress = Object.values(networkInterfaces()).flat().find(address => address?.family === "IPv4" && !address.internal)?.address;
  const host = lanAddress ?? "127.0.0.1";
  const server = new HubHttpServer(store, {
    machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false,
    sources: {}, peers: [], webRoot: resolve("dist"), lan: { listen: `${host}:0`, token },
  });
  const now = new Date().toISOString();
  const sessionId = "test:claude:export";
  store.upsertSession({
    sessionId, nativeId: "export", title: "Session export", kind: "claude", machine: "test", cwd: "D:/work/project",
    status: "idle", startedAt: now, updatedAt: now, lastPromptAt: now,
    capabilities: { liveDelta: false, status: true, control: false },
  });
  store.append({ sessionId, seq: 0, ts: now, type: "message", role: "user", text: "Latest message" });
  const { lanPort } = await server.listen();
  const browser = await chromium.launch({
    channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true,
    args: ["--no-proxy-server"],
  });
  t.after(async () => { await browser.close(); await server.close(); store.close(); });
  const base = `http://${host}:${lanPort}/?token=${token}`;
  const exports = {
    full: { markdown: `# Session export\n\nOldest message 原始消息\n\n${"Tool output\n".repeat(1800)}`, filename: "session-export.md" },
    messages: { markdown: "# Session export\n\nOldest message 原始消息\n\nAssistant reply\n", filename: "session-export-messages.md" },
    compact: { markdown: "# Session export\n\nU: Oldest message 原始消息\n\nA: Assistant reply\n", filename: "session-export-compact.md" },
  };
  const match = new RegExp(`/api/sessions/${encodeURIComponent(sessionId)}/export(?:\\?content=(?:messages|compact))?$`);
  const requests = [];
  function respond(route) {
    assert.equal(route.request().method(), "GET");
    assert.equal(route.request().headers().authorization, `Bearer ${token}`);
    const url = new URL(route.request().url());
    const content = url.searchParams.get("content") ?? "full";
    const result = exports[content];
    assert.ok(result);
    requests.push(content);
    return route.fulfill({
      contentType: "text/markdown; charset=utf-8",
      headers: { "content-disposition": `attachment; filename="${result.filename}"`, "x-agenthub-export-content": content },
      body: result.markdown,
    });
  }
  async function captureCopies(page) {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      const execCommand = document.execCommand.bind(document);
      document.execCommand = (command, ...args) => {
        const value = document.activeElement.value;
        const copied = execCommand(command, ...args);
        window.exportCopy = { value, copied };
        return copied;
      };
    });
  }
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
  const ready = Promise.withResolvers();
  await page.route(match, async route => { await ready.promise; return respond(route); });
  await captureCopies(page);
  await page.goto(`${base}#/s/${encodeURIComponent(sessionId)}`);
  assert.equal(await page.evaluate(() => isSecureContext), lanAddress === undefined);
  assert.equal(await page.evaluate(() => Boolean(navigator.clipboard)), false);
  const trigger = page.getByRole("button", { name: "Export session", exact: true });
  const menu = page.getByRole("menu", { name: "Export session", exact: true });
  await trigger.focus();
  await page.keyboard.press("ArrowUp");
  await expect(menu.locator('[role="menuitem"], [role="menuitemradio"]').last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(menu.locator('[role="menuitem"], [role="menuitemradio"]').first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(menu.locator('[role="menuitem"], [role="menuitemradio"]').last()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.locator('[role="menuitem"], [role="menuitemradio"]').first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.locator('[role="menuitem"], [role="menuitemradio"]').last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Copy session ID", exact: true })).toBeFocused();
  await trigger.click();
  await page.locator(".timeline-container").click({ position: { x: 10, y: 10 } });
  await expect(menu).toHaveCount(0);

  try {
    await trigger.click();
    await expect(menu.getByRole("menuitemradio", { name: "Full record", exact: true })).toHaveAttribute("aria-checked", "true");
    await menu.getByRole("menuitem", { name: "Copy as Markdown", exact: true }).click();
    await expect(page.getByText("Exporting session…", { exact: true })).toBeVisible();
    await expect(trigger).toHaveAttribute("aria-disabled", "true");
    await expect(trigger).toBeFocused();
    await page.waitForFunction(() => !navigator.userActivation.isActive, { timeout: 10000 });
  } finally {
    ready.resolve();
  }
  await expect(page.getByText("Session copied", { exact: true })).toBeVisible();
  assert.deepEqual(await page.evaluate(() => window.exportCopy), { value: exports.full.markdown, copied: true });

  const wording = {
    en: { export: "Export session", full: "Full record", messages: "Conversation only", compact: "Compact", copy: "Copy as Markdown", save: "Save as Markdown", copied: "Session copied", saved: "Markdown download started", details: "Show session details", row: "More actions · Session export" },
    zh: { export: "导出会话", full: "完整记录", messages: "仅对话", compact: "精简", copy: "复制为 Markdown", save: "保存为 Markdown", copied: "会话已复制", saved: "已开始下载 Markdown", details: "显示会话详情", row: "更多操作 · Session export" },
  };
  async function checkActions(target, words, place) {
    for (const content of ["full", "messages", "compact"]) {
      for (const action of ["copy", "save"]) {
        let scope;
        let feedback;
        let menuTrigger;
        if (place === "header") {
          menuTrigger = target.getByRole("button", { name: words.export, exact: true });
          await menuTrigger.click();
          scope = target.getByRole("menu", { name: words.export, exact: true });
          feedback = target.locator(".session-export-copy").getByRole("status");
        } else {
          menuTrigger = target.getByRole("button", { name: words.row, exact: true });
          await menuTrigger.click();
          scope = target.getByRole("menu");
          feedback = target.locator(".session-entry").filter({ has: menuTrigger }).locator(".row-close-status");
        }
        const radio = scope.getByRole("menuitemradio", { name: words[content], exact: true });
        await radio.click();
        await expect(radio).toHaveAttribute("aria-checked", "true");
        await expect(scope).toBeVisible();
        const button = scope.getByRole("menuitem", { name: words[action], exact: true });
        const before = requests.length;
        if (action === "copy") {
          await target.evaluate(() => { window.exportCopy = null; });
          await button.click();
          await expect(feedback).toHaveText(words.copied);
          assert.deepEqual(await target.evaluate(() => window.exportCopy), { value: exports[content].markdown, copied: true });
        } else {
          const [download] = await Promise.all([target.waitForEvent("download"), button.click()]);
          assert.equal(download.suggestedFilename(), exports[content].filename);
          assert.equal(await readFile(await download.path(), "utf8"), exports[content].markdown);
          await expect(feedback).toHaveText(words.saved);
        }
        assert.equal(requests.length, before + 1);
        assert.equal(requests.at(-1), content);
        if (menuTrigger) {
          await expect(scope).toHaveCount(0);
          await expect(menuTrigger).toBeFocused();
        }
      }
    }
  }
  await checkActions(page, wording.en, "header");
  await page.getByRole("button", { name: wording.en.details, exact: true }).click();
  const details = page.getByRole("dialog");
  await expect(details).toBeVisible();
  await expect(details.getByRole("group", { name: wording.en.export, exact: true })).toHaveCount(0);
  await expect(details.getByRole("button", { name: wording.en.copy, exact: true })).toHaveCount(0);
  await expect(details.getByRole("button", { name: wording.en.save, exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  // The last checkActions iteration left "Compact" selected; selection is remembered across reloads.
  await page.reload();
  await trigger.click();
  await expect(menu.getByRole("menuitemradio", { name: wording.en.compact, exact: true })).toHaveAttribute("aria-checked", "true");
  await menu.getByRole("menuitemradio", { name: wording.en.messages, exact: true }).click();
  const conversationSave = menu.getByRole("menuitem", { name: wording.en.save, exact: true });
  await page.keyboard.press("Escape");
  const exportFeedback = page.locator(".session-export-copy").getByRole("status");
  await page.unroute(match);
  await page.route(match, route => route.fulfill({ status: 503 }));
  await trigger.click();
  await conversationSave.click();
  await expect(exportFeedback).toHaveText("Session export failed");
  await expect(trigger).toHaveAttribute("aria-disabled", "false");
  await page.unroute(match);
  await page.route(match, route => route.fulfill({ contentType: "text/markdown", body: exports.full.markdown }));
  const downloads = [];
  page.on("download", download => downloads.push(download));
  await trigger.click();
  await expect(conversationSave).toBeEnabled();
  await conversationSave.click();
  await expect(exportFeedback).toHaveText("Session export failed");
  await expect(trigger).toHaveAttribute("aria-disabled", "false");
  assert.equal(downloads.length, 0);
  await page.unroute(match);
  await page.route(match, respond);
  await checkActions(page, wording.en, "sidebar");
  const rowTrigger = page.getByRole("button", { name: wording.en.row, exact: true });
  await rowTrigger.focus();
  await page.keyboard.press("ArrowDown");
  const rowMenu = page.getByRole("menu");
  await expect(rowMenu.locator('[role="menuitem"], [role="menuitemradio"]').first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(rowMenu.locator('[role="menuitem"], [role="menuitemradio"]').last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(rowTrigger).toBeFocused();

  const mobile = await browser.newPage({ locale: "zh-CN", viewport: { width: 420, height: 800 }, hasTouch: true, isMobile: true });
  await mobile.route(match, respond);
  await captureCopies(mobile);
  await mobile.goto(base);
  await checkActions(mobile, wording.zh, "sidebar");
  await mobile.locator(".session-row").filter({ hasText: "Session export" }).click();
  await checkActions(mobile, wording.zh, "header");
  await mobile.getByRole("button", { name: wording.zh.details, exact: true }).click();
  const mobileDetails = mobile.getByRole("dialog");
  await expect(mobileDetails).toBeVisible();
  await expect(mobileDetails.getByRole("group", { name: wording.zh.export, exact: true })).toHaveCount(0);
  await expect(mobileDetails.getByRole("button", { name: wording.zh.copy, exact: true })).toHaveCount(0);
  await expect(mobileDetails.getByRole("button", { name: wording.zh.save, exact: true })).toHaveCount(0);
  assert.equal(requests.length, 25);
});
