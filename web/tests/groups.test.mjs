import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

test("directory zones, collapse defaults and pins survive a reload", { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  for (const [id, cwd, hours] of [["recent", "/work/recent", 3], ["other", "/work/other", 49], ["old", "/work/old", 240], ["temp", "/tmp/tool", 1]]) {
    store.upsertSession({
      sessionId: `test:fake:${id}`, machine: "test", kind: "fake", nativeId: id, title: id, cwd, status: "idle",
      updatedAt: new Date(Date.now() - hours * 3600_000).toISOString(), capabilities: { liveDelta: false, status: true, control: false },
    });
  }
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const heading = path => page.locator(`.directory-heading[title="${path}"]`);
  const menu = path => page.getByRole("button", { name: `Directory menu · ${path}`, exact: true });
  const row = id => page.locator(`[data-session="test:fake:${id}"]`);
  const zones = page.locator(".directory-zone");
  const other = heading("/work/other");
  const old = heading("/work/old");
  const olderBucket = page.getByRole("button", { name: "Older directories", exact: true });
  const selectAll = () => page.getByRole("button", { name: "All", exact: true }).click();
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await row("recent").waitFor();
    assert.equal(await zones.count(), 0);
    await selectAll();
    assert.deepEqual(await zones.allTextContents(), ["Active", "Other"]);
    assert.equal(await other.getAttribute("aria-expanded"), "false");
    assert.equal(await other.locator(".directory-summary").innerText(), "1 · 2d");
    assert.equal(await row("other").count(), 0);
    await other.click();
    await row("other").waitFor();
    await olderBucket.click();
    await row("old").waitFor();
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await menu("/work/old").click();
    await page.getByRole("menuitem", { name: "Copy path" }).click();
    await page.getByRole("status").filter({ hasText: "Copied" }).waitFor({ state: "attached" });
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "/work/old");
    await menu("/work/old").click();
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.getByRole("menuitem", { name: "Pin" }).evaluate(item => item === document.activeElement), true);
    await page.keyboard.press("Enter");
    assert.deepEqual(await zones.allTextContents(), ["Pinned", "Active", "Other"]);
    assert.equal(await page.locator(".directory-heading").first().getAttribute("title"), "/work/old");
    assert.equal(await olderBucket.count(), 0);
    assert.equal(await old.getAttribute("aria-expanded"), "true");
    await old.click();
    await page.reload();
    await selectAll();
    await old.waitFor();
    assert.equal(await page.locator(".directory-heading").first().getAttribute("title"), "/work/old");
    assert.equal(await old.getAttribute("aria-expanded"), "false");
    assert.equal(await other.getAttribute("aria-expanded"), "true");
    await page.locator(".sidebar-search input").fill("old");
    await row("old").waitFor();
    assert.equal(await old.getAttribute("aria-expanded"), "true");
    await page.keyboard.press("Escape");
    assert.equal(await old.getAttribute("aria-expanded"), "false");
    await menu("/work/old").click();
    await page.getByRole("menuitem", { name: "Unpin" }).click();
    await olderBucket.waitFor();
    assert.deepEqual(await zones.allTextContents(), ["Active", "Other"]);
    assert.equal(await old.getAttribute("aria-expanded"), "false");
    assert.deepEqual(await page.locator(".bucket-heading").allTextContents(), ["Older directories", "Temporary and tool directories"]);
  } finally { await context.close(); await browser.close(); await server.close(); store.close(); }
});

for (const reducedMotion of ["reduce", "no-preference"]) test(
  `directory collapse and tool group defaults survive reload, streaming and navigation (motion: ${reducedMotion})`,
  { timeout: 60000 },
  async () => {
    const store = new HubStore(":memory:", []);
    const server = new HubHttpServer(store, {
      machine: "test", port: 0, database: ":memory:", ringSize: 1000,
      fake: false, sources: {}, peers: [], webRoot: resolve("dist"),
      directoryFilters: { collapse: ["**/configured-tool"], hide: ["**/configured-hide"] },
    });
    const toolSession = "test:fake:tools";
    const now = new Date().toISOString();
    for (const [id, cwd, status] of [["tools", "D:/projects/one", "idle"], ["waiting", "D:/projects/one", "waiting_approval"], ["other", "D:/projects/two", "running"], ["manual-hide", "D:/projects/three", "idle"], ["no-cwd", undefined, "idle"]]) {
      store.upsertSession({ sessionId: `test:fake:${id}`, machine: "test", kind: "fake", nativeId: id, title: id, cwd, status, updatedAt: now, capabilities: { liveDelta: false, status: true, control: false } });
    }
    const append = (record) => store.append({ sessionId: toolSession, seq: 0, ts: new Date().toISOString(), ...record });
    const appendTool = (id, status = "completed") => {
      append({ type: "tool_call", callId: id, name: "shell", input: `command-${id}` });
      if (status !== "running") append({ type: "tool_call_update", callId: id, status, output: `output-${id}` });
    };
    for (const id of ["old-a", "old-b", "old-c"]) appendTool(id);
    append({ type: "message", role: "assistant", text: "separator" });
    for (const id of ["new-a", "new-b"]) appendTool(id);
    appendTool("new-c", "failed");
    append({ type: "message", role: "assistant", text: "last pair" });
    appendTool("pair-a");
    appendTool("pair-b");
    const { port } = await server.listen();
    const browser = await chromium.launch({ channel: "msedge", headless: true });
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.goto(`http://127.0.0.1:${port}`);
      await page.locator(".session-row").last().waitFor();
      assert.equal(await page.locator(".directory-heading").count(), 4);
      assert.match(await page.locator(".directory-heading").last().innerText(), /无工作目录/);
      const directory = page.locator('.directory-heading[title="D:/projects/one"]');
      assert.equal(await directory.locator(".status-dot, .status-slot").count(), 0);
      await directory.locator(".chevron.status-tone-waiting_approval").waitFor();
      await directory.click();
      await directory.locator(".chevron.status-tone-waiting_approval").waitFor();
      assert.equal(await directory.locator("../..").locator(".session-row").count(), 0);
      await page.reload();
      await directory.waitFor();
      assert.equal(await directory.getAttribute("aria-expanded"), "false");
      await directory.click();
      assert.equal(await directory.locator("../..").locator(".session-row").count(), 2);
      const hideTarget = page.locator('.directory-heading[title="D:/projects/three"]');
      await page.getByRole("button", { name: "目录菜单 · D:/projects/three" }).click();
      await page.getByRole("menuitem", { name: "隐藏此目录" }).click();
      assert.equal(await hideTarget.count(), 0);
      await page.getByRole("button", { name: "显示已隐藏" }).waitFor();
      await page.reload();
      await page.getByRole("button", { name: "显示已隐藏" }).waitFor();
      await page.getByRole("button", { name: "显示已隐藏" }).click();
      const hiddenDirectory = page.locator('.directory-hidden .directory-heading[title="D:/projects/three"]');
      await hiddenDirectory.waitFor();
      await page.getByRole("button", { name: "目录菜单 · D:/projects/three" }).click();
      await page.getByRole("menuitem", { name: "取消隐藏" }).waitFor();
      await page.keyboard.press("Escape");
      assert.equal(await page.getByRole("menuitem", { name: "取消隐藏" }).count(), 0);
      await page.getByRole("button", { name: "目录菜单 · D:/projects/three" }).click();
      await page.getByRole("menuitem", { name: "取消隐藏" }).click();
      assert.equal(await page.getByRole("button", { name: "显示已隐藏" }).count(), 0);
      await page.getByRole("button", { name: "目录菜单 · D:/projects/one" }).click();
      assert.equal(await page.getByRole("menuitem", { name: "隐藏此目录" }).getAttribute("aria-disabled"), "true");
      await page.keyboard.press("Escape");
      for (const [id, cwd, updatedAt] of [
        ["old-directory", "D:/projects/old", "2020-01-01T00:00:00Z"],
        ["temporary", "C:/Users/test/AppData/Local/Temp/check", now],
        ["configured-tool", "D:/work/configured-tool", now],
        ["configured-hide", "D:/work/configured-hide", now],
      ]) store.upsertSession({ sessionId: `test:fake:${id}`, machine: "test", kind: "fake", nativeId: id, title: id, cwd, status: "idle", updatedAt, capabilities: { liveDelta: false, status: true, control: false } });
      await page.getByRole("button", { name: "全部", exact: true }).click();
      const temporaryBucket = page.getByRole("button", { name: "临时与工具目录", exact: true });
      const olderBucket = page.getByRole("button", { name: "更早的目录", exact: true });
      await temporaryBucket.waitFor();
      await olderBucket.waitFor();
      assert.equal(await temporaryBucket.getAttribute("aria-expanded"), "false");
      assert.equal(await olderBucket.getAttribute("aria-expanded"), "false");
      await temporaryBucket.click();
      await page.reload();
      await page.getByRole("button", { name: "全部", exact: true }).click();
      await temporaryBucket.waitFor();
      assert.equal(await temporaryBucket.getAttribute("aria-expanded"), "true");
      await page.locator(".sidebar-search input").fill("configured-hide");
      await page.locator('[data-session="test:fake:configured-hide"]').waitFor();
      await page.keyboard.press("Escape");
      assert.equal(await page.locator('[data-session="test:fake:configured-hide"]').count(), 0);
      await page.locator(".sidebar-search input").fill("D:/projects/one");
      await page.waitForFunction(() => document.querySelectorAll(".session-row").length === 2);
      await page.keyboard.press("Escape");
      await page.keyboard.press("j");
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("session-row")), true);
      await page.locator(`[data-session="${toolSession}"]`).click();
      const groups = page.locator(".tool-group");
      const openStates = () => groups.evaluateAll((elements) => elements.map((element) => element.open));
      await page.waitForFunction(() => document.querySelectorAll(".tool-group").length === 3);
      assert.deepEqual(await openStates(), [false, false, false]);
      assert.equal(await groups.last().locator("summary .process-status").count(), 1);
      assert.equal(await groups.nth(1).locator("summary .process-counts").innerText(), "已完成");
      assert.equal(await groups.nth(1).locator("summary .group-failed").count(), 0);
      assert.equal(await groups.nth(1).locator("summary .process-status path").getAttribute("d"), "M20 6 9 17l-5-5");
      assert.equal(await page.locator(".tool-failed").count(), 0);
      appendTool("pair-c", "running");
      await groups.last().getByText("正在运行 command-pair-c", { exact: true }).waitFor();
      assert.equal(await groups.last().locator("summary .process-status").count(), 1);
      assert.deepEqual(await openStates(), [false, false, false]);
      assert.equal(await page.locator(".tool-running").count(), 0);
      assert.equal(await groups.last().locator(".tool-list").count(), 0);
      await groups.last().locator(":scope > summary").click();
      assert.equal(await page.locator(".tool-running .block-toggle").getAttribute("aria-expanded"), "false");
      await groups.last().locator(":scope > summary").click();
      appendTool("pair-d");
      assert.equal(await groups.last().evaluate((element) => element.open), false);
      await page.waitForFunction(() => {
        const element = document.querySelector(".timeline-scroll");
        return element.scrollHeight - element.scrollTop - element.clientHeight < 8;
      });
      await groups.last().locator(":scope > summary").click();
      await groups.last().getByText("command-pair-d", { exact: true }).waitFor();
      assert.equal(await groups.last().locator(".tool-list > .timeline-block").count(), 4);
      appendTool("pair-e");
      await groups.last().getByText("command-pair-e", { exact: true }).waitFor();
      assert.equal(await groups.last().locator(".tool-list > .timeline-block").count(), 5);
      assert.equal(await groups.last().evaluate((element) => element.open), true);
      await groups.last().locator(":scope > summary").click();
      assert.equal(await groups.last().evaluate((element) => element.open), false);
      await groups.first().locator(":scope > summary").click();
      append({ type: "message", role: "assistant", text: "another group" });
      for (const id of ["tail-a", "tail-b", "tail-c"]) appendTool(id);
      await page.waitForFunction(() => document.querySelectorAll(".tool-group").length === 4);
      assert.deepEqual(await openStates(), [true, false, false, false]);
      await page.locator('[data-session="test:fake:other"]').click();
      await page.locator(`[data-session="${toolSession}"]`).click();
      await page.waitForFunction(() => document.querySelectorAll(".tool-group").length === 4);
      assert.deepEqual(await openStates(), [true, false, false, false]);
      append({ type: "tool_call_update", callId: "tail-c", status: "failed", output: "Command failed", exitCode: 1 });
      assert.equal(await groups.last().locator("summary .process-counts").innerText(), "已完成");
      assert.equal(await groups.last().locator("summary .group-failed").count(), 0);
      assert.equal(await groups.last().evaluate(element => element.open), false);
      assert.equal(await page.locator(".tool-failed").count(), 0);
      await groups.last().locator(":scope > summary").click();
      const groupedFailure = groups.last().locator(".tool-failed");
      await groupedFailure.waitFor();
      assert.equal(await groups.last().locator("summary .process-counts").innerText(), "已完成");
      assert.equal(await groups.last().locator("summary .group-failed").count(), 0);
      assert.equal(await groupedFailure.locator(".block-toggle").getAttribute("aria-expanded"), "false");
      assert.equal(await groupedFailure.locator(".tool-body").count(), 0);
      await groups.last().locator(":scope > summary").click();
      append({ type: "message", role: "assistant", text: "One last command" });
      appendTool("standalone-failure", "failed");
      const singletonGroup = page.locator('[data-row-key="group:t:standalone-failure"] .tool-group');
      await singletonGroup.waitFor();
      assert.equal(await singletonGroup.locator("summary").getAttribute("aria-expanded"), "false");
      assert.equal(await singletonGroup.locator("summary .process-counts.group-failed").innerText(), "失败");
      assert.equal(await singletonGroup.locator("summary .process-status path").getAttribute("d"), "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm0-14v4m0 4h.01");
      assert.equal(await singletonGroup.locator(".tool-failed").count(), 0);
      await singletonGroup.locator("summary").click();
      const standalone = singletonGroup.locator(".tool-failed");
      assert.equal(await standalone.locator(".block-toggle").getAttribute("aria-expanded"), "false");
      assert.equal(await standalone.locator(".tool-body").count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await browser.close();
      await server.close();
      store.close();
    }
  },
);
