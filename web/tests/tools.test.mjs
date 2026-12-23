import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

for (const reducedMotion of ["reduce", "no-preference"]) test(
  `text summaries, flat steps, reasoning visibility, running target and keyboard details (${reducedMotion})`,
  { timeout: 60000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "agenthub-tools-"));
    const database = join(root, "hub.sqlite");
    const store = new HubStore(database, []);
    const server = new HubHttpServer(store, { machine: "test", port: 0, database, ringSize: 1000, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
    const id = "test:claude:tools";
    const now = new Date().toISOString();
    const scratch = "C:\\Users\\13956\\AppData\\Local\\Temp\\claude\\4c1af2509e28d0bd\\af7d3556-1234-4567-8901-123456789abc\\scratchpad";
    const meta = { sessionId: id, machine: "test", kind: "claude", nativeId: "tools", title: "Review scratchpad diagnostics", cwd: "D:\\projects\\game", status: "running", updatedAt: now, empty: false, capabilities: { liveDelta: false, status: true, control: false } };
    store.upsertSession(meta);
    store.upsertSession({ ...meta, sessionId: "test:codex:other", kind: "codex", nativeId: "other", title: "Check build output", status: "idle" });
    const reasoningId = "test:claude:reasoning-only";
    store.upsertSession({ ...meta, sessionId: reasoningId, nativeId: "reasoning-only", title: "Reasoning visibility", status: "idle" });
    for (const record of [
      { type: "reasoning", itemId: "first", text: "第一条思考。" },
      { type: "reasoning", itemId: "second", text: "第二条思考。" },
      { type: "message", role: "assistant", text: "保留普通消息边界。" },
      { type: "reasoning", itemId: "single", text: "单独一条思考。" },
    ]) store.append({ sessionId: reasoningId, seq: 0, ts: now, ...record });
    const append = record => store.append({ sessionId: id, seq: 0, ts: now, ...record });
    const tool = (callId, name, input, status = "completed", output = "file contents") => {
      append({ type: "tool_call", callId, name, input });
      append({ type: "tool_call_update", callId, status, output, ...(status === "failed" ? { exitCode: 1 } : {}) });
    };
    append({ type: "message", role: "user", text: "检查临时诊断文件，定位缺失资源并验证构建。" });
    const files = ["a.json", "sub\\b.txt", "notes.md", ...Array.from({ length: 11 }, (_, index) => `diagnostic-${index + 1}.json`)];
    files.forEach((file, index) => {
      if (index === 2) append({ type: "reasoning", itemId: "read-reasoning", text: "先检查诊断信息，再核对资源路径。" });
      tool(`read-${index}`, "Read", { file_path: `${scratch}\\${file}` });
    });
    append({ type: "message", role: "assistant", text: "诊断文件已读取，继续验证资源与构建。" });
    for (let index = 0; index < 12; index++) {
      if (index === 6) tool("failed", "Read", { file_path: "D:\\projects\\game\\assets\\missing.png" }, "failed", "Error: file does not exist");
      else if (index === 1) tool("notable", "Read", { file_path: "D:\\projects\\game\\config.json" }, "completed", "Warning: configuration is incomplete");
      else tool(`shell-${index}`, "Bash", { command: `npm run check -- --stage=${index + 1}`, cwd: "D:\\projects\\game" }, "completed", `Stage ${index + 1} passed`);
    }
    append({ type: "message", role: "assistant", text: "发现一个缺失资源，正在确认脚本中的引用。" });
    tool("live-a", "Read", { file_path: "D:\\projects\\game\\scenes\\world.tscn" });
    tool("live-b", "Read", { file_path: "D:\\projects\\game\\scripts\\input.gd" });
    tool("live-c", "Read", { file_path: "D:\\projects\\game\\scripts\\player.gd" }, "running", "");
    tool("live-after", "Edit", { file_path: "D:\\projects\\game\\scripts\\after.gd" });
    const { port } = await server.listen();
    assert.notEqual(port, 4711);
    const log = join(root, "hub.log");
    await writeFile(log, `Throwaway tools hub http://127.0.0.1:${port}\n${JSON.stringify({ session: id, calls: 29 })}\n`);
    t.diagnostic(`Throwaway log ${log}`);
    const endpoint = process.env.HUB_BROWSER_CDP;
    const browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ channel: "msedge", headless: true });
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.addInitScript(() => {
        window.copies = [];
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => window.copies.push(value) } });
      });
      await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(id)}`);
      const groups = page.locator(".tool-group");
      await page.waitForFunction(() => document.querySelectorAll(".tool-group").length === 3);
      assert.deepEqual(await groups.evaluateAll(elements => elements.map(element => element.open)), [false, false, false]);
      const mixedGroup = groups.nth(1);
      const mixed = mixedGroup.locator("..");
      const mixedSummary = mixedGroup.locator(":scope > summary");
      const failed = mixedGroup.locator(".tool-failed");
      assert.equal(await mixed.locator(".tool-failed").count(), 0);
      assert.equal(await mixedSummary.locator(".process-step-icon").count(), 0);
      assert.equal(await mixedSummary.locator(".process-counts").innerText(), "已完成");
      assert.equal(await mixedSummary.locator(".group-failed").count(), 0);
      assert.equal(await mixedSummary.locator(".process-status path").getAttribute("d"), "M20 6 9 17l-5-5");
      const reads = groups.first();
      const readSummary = reads.locator(":scope > summary");
      assert.equal(await readSummary.getAttribute("role"), "button");
      assert.equal(await readSummary.getAttribute("aria-expanded"), "false");
      assert.equal(await readSummary.locator(".process-counts").innerText(), "已完成");
      assert.equal(await readSummary.locator(".group-duration").evaluate(element => getComputedStyle(element).opacity), "1");
      const runningGroup = groups.last();
      assert.equal(await runningGroup.locator(".group-current").innerText(), "正在读取 player.gd");
      assert.equal(await runningGroup.locator("summary .spinner").count(), 1);
      assert.equal(await runningGroup.locator("summary .process-step-icon").count(), 0);
      assert.equal(await runningGroup.locator("summary .group-duration").count(), 1);
      await page.getByLabel("显示思考").check();
      assert.equal(await readSummary.locator(".process-counts").innerText(), "已完成");
      assert.equal(await groups.count(), 3);
      await readSummary.click();
      assert.equal(await reads.locator(".tool-list > .timeline-block").count(), 15);
      assert.equal(await reads.locator(".tool-merged, .tool-entry, .tool-rows-more").count(), 0);
      assert.equal(await reads.locator(".tool-block").count(), 14);
      assert.equal(await reads.locator(".tool-target-path").first().getAttribute("title"), `${scratch}\\a.json`);
      const reasoning = reads.locator(".process-reasoning");
      assert.equal(await reasoning.count(), 1);
      assert.match(await reasoning.locator(".block-toggle").innerText(), /先检查诊断信息/);
      await reasoning.locator(".block-toggle").click();
      await reasoning.locator(".reasoning-text").waitFor();
      await reasoning.locator(".block-toggle").focus();
      await page.keyboard.press("Escape");
      assert.equal(await reasoning.locator(".reasoning-text").count(), 0);
      const first = reads.locator(".tool-block .block-toggle").first();
      await first.focus();
      await page.keyboard.press("Enter");
      await reads.locator(".tool-body").waitFor();
      assert.match(await reads.locator(".tool-body pre").first().innerText(), /scratchpad/);
      await reads.locator(".tool-section").first().getByRole("button", { name: "复制", exact: true }).click();
      assert.match(await page.evaluate(() => window.copies.at(-1)), /a\.json/);
      await page.keyboard.press("Escape");
      assert.equal(await reads.locator(".tool-body").count(), 0);
      assert.equal(await first.evaluate(element => document.activeElement === element), true);
      await page.getByLabel("显示思考").uncheck();
      assert.equal(await reads.locator(".process-reasoning").count(), 0);
      assert.equal(await readSummary.locator(".process-counts").innerText(), "已完成");
      assert.equal(await reads.locator(".tool-list > .timeline-block").count(), 14);
      const firstReadRow = reads.locator(".tool-block").first();
      assert.match(await firstReadRow.locator(".tool-summary").innerText(), /a\.json$/);
      assert.equal(await firstReadRow.locator(".tool-file-preview-path, .file-open-default").count(), 0);
      assert.equal(await firstReadRow.locator(".block-toggle").getAttribute("aria-expanded"), "false");
      await firstReadRow.locator(".block-toggle").click();
      await firstReadRow.locator(".tool-body").waitFor();
      await firstReadRow.locator(".block-toggle").click();
      const last = reads.locator(".tool-block .block-toggle").last();
      await last.hover();
      await page.mouse.down();
      assert.equal(await last.evaluate(element => getComputedStyle(element).transform), "none");
      await page.mouse.up();
      assert.match(await reads.locator(".tool-body pre").first().innerText(), /diagnostic-11/);
      await page.keyboard.press("Escape");
      await mixedSummary.click();
      await failed.waitFor();
      assert.equal(await mixed.locator(".tool-list > .timeline-block").count(), 12);
      assert.equal(await failed.locator(".tool-body").count(), 0);
      await failed.locator(".block-toggle").click();
      await failed.locator(".tool-body").getByText("Error: file does not exist", { exact: true }).waitFor();
      assert.equal(await failed.locator(".tool-target-path").textContent(), "./assets\\missing.png");
      await failed.locator(".block-toggle").click();
      assert.match(await mixed.locator(".tool-block").nth(2).locator(".tool-summary").innerText(), /stage=3/);
      await mixedSummary.click();
      assert.equal(await mixed.locator(".tool-failed").count(), 0);
      append({ type: "tool_call_update", callId: "live-c", status: "completed", output: "Player script loaded" });
      await page.waitForFunction(() => !document.querySelector(".group-current"));
      assert.equal(await runningGroup.locator("summary .group-duration").count(), 1);
      tool("live-d", "Read", { file_path: "D:\\projects\\game\\scripts\\player.gd" }, "running", "");
      await groups.last().getByText("正在读取 player.gd", { exact: true }).waitFor();
      assert.equal(await reads.locator(".tool-block").count(), 14);
      await page.locator('[data-session="test:codex:other"]').click();
      await page.locator(`[data-session="${id}"]`).click();
      await reads.locator(".tool-block").last().waitFor();
      assert.equal(await groups.first().evaluate(element => element.open), true);
      assert.equal(await mixedGroup.evaluate(element => element.open), false);
      await readSummary.focus();
      await page.keyboard.press("Escape");
      assert.equal(await reads.evaluate(element => element.open), false);
      assert.equal(await readSummary.evaluate(element => document.activeElement === element), true);
      await page.reload();
      await groups.last().locator(".group-current").waitFor();
      assert.deepEqual(await groups.evaluateAll(elements => elements.map(element => element.open)), [false, false, false]);
      await readSummary.click();
      const activityDetail = page.getByRole("combobox", { name: "活动详情" });
      await activityDetail.selectOption("detailed");
      for (const toggle of await reads.locator(".tool-block > .block-toggle").all()) await toggle.click();
      const failureCount = mixedSummary.locator(".group-failed");
      assert.equal(await failureCount.innerText(), "失败 1");
      const shots = join(tmpdir(), "agenthub-codex", "shots");
      if (process.env.TOOL_SCREENSHOTS) await mkdir(shots, { recursive: true });
      for (const [theme, width, height] of [["light", 1440, 900], ["dark", 1440, 900], ["system", 1440, 900], ["light", 420, 860], ["dark", 420, 860]]) {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ colorScheme: "dark" });
        await page.evaluate(value => document.documentElement.dataset.theme = value, theme);
        await page.locator(".timeline-scroll").evaluate(element => element.scrollTop = 0);
        await page.waitForTimeout(120);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.equal(await page.locator(".timeline-scroll").evaluate(element => element.scrollWidth <= element.clientWidth), true);
        assert.equal(await reads.locator(".tool-block .block-toggle").first().isVisible(), true);
        assert.deepEqual(await reads.locator(".tool-block .tool-duration").first().evaluate(element => ({
          display: getComputedStyle(element).display,
          opacity: getComputedStyle(element).opacity,
        })), { display: "block", opacity: "1" });
        assert.ok(await groups.first().locator(":scope > summary .process-status").evaluate(element => element.getBoundingClientRect().width > 0));
        assert.equal(await readSummary.getAttribute("aria-expanded"), "true");
        assert.equal(await failureCount.isVisible(), true);
        assert.equal(await mixed.locator(".tool-failed").count(), 0);
        await mixedSummary.hover();
        assert.equal(await mixedSummary.evaluate(element => getComputedStyle(element).borderLeftWidth), "0px");
        assert.equal(await mixedSummary.locator(".process-step-icon").count(), 0);
        if (width === 420) assert.ok(await first.evaluate(element => element.getBoundingClientRect().height >= 32));
        if (process.env.TOOL_SCREENSHOTS && reducedMotion === "reduce") await page.screenshot({ path: join(shots, `tools-${theme}-${width}x${height}.png`) });
        await mixedSummary.click();
        await failed.waitFor();
        const failures = await failureCount.evaluate(element => {
          const sample = document.createElement("span");
          sample.style.color = "var(--muted)";
          element.append(sample);
          const expected = getComputedStyle(sample).color;
          sample.remove();
          return { actual: getComputedStyle(element).color, expected };
        });
        assert.equal(failures.actual, failures.expected);
        await mixedSummary.click();
      }
      await activityDetail.selectOption("standard");
      for (let index = 0; index < 60; index++) tool(`overflow-${index}`, index % 2 ? "Edit" : "Read", { file_path: `D:\\projects\\game\\diagnostics\\overflow-${index}.json` });
      await groups.last().locator(":scope > summary").click();
      await groups.last().getByText(/overflow-59.json/, { exact: false }).waitFor();
      assert.equal(await groups.last().locator(".tool-list > .timeline-block").count(), 65);
      await groups.last().locator(":scope > summary").click();
      assert.equal(await groups.last().locator("summary .process-counts").innerText(), "执行中");
      assert.equal(await groups.last().locator("summary .process-step-icon").count(), 0);
      assert.equal(await groups.last().locator("summary .spinner").count(), 1);
      await page.evaluate(id => { location.hash = `/s/${encodeURIComponent(id)}`; }, reasoningId);
      await page.getByText("保留普通消息边界。", { exact: true }).waitFor();
      assert.equal(await page.locator(".tool-group, .reasoning, .process-reasoning").count(), 0);
      await page.getByLabel("显示思考").check();
      await page.locator("details.reasoning[open]").waitFor();
      assert.equal(await page.locator(".tool-group").count(), 1);
      assert.equal(await page.locator(".tool-group .process-counts").innerText(), "已完成");
      assert.match(await page.locator("details.reasoning").innerText(), /单独一条思考/);
      await page.locator(".tool-group > summary").click();
      assert.equal(await page.locator(".tool-list > .process-reasoning").count(), 2);
      await page.getByLabel("显示思考").uncheck();
      assert.equal(await page.locator(".tool-group, .reasoning, .process-reasoning").count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      // For a CDP connection, close disconnects this client from the shared browser.
      await browser.close();
      await server.close();
      store.close();
    }
  },
);
