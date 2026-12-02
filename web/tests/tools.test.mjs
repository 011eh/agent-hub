import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

for (const reducedMotion of ["reduce", "no-preference"]) test(
  `compact tools, failure counts and expanded failed rows, running target, inline chips and row limits (${reducedMotion})`,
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
    const append = record => store.append({ sessionId: id, seq: 0, ts: now, ...record });
    const tool = (callId, name, input, status = "completed", output = "file contents") => {
      append({ type: "tool_call", callId, name, input });
      append({ type: "tool_call_update", callId, status, output, ...(status === "failed" ? { exitCode: 1 } : {}) });
    };
    append({ type: "message", role: "user", text: "检查临时诊断文件，定位缺失资源并验证构建。" });
    const files = ["a.json", "sub\\b.txt", "notes.md", ...Array.from({ length: 11 }, (_, index) => `diagnostic-${index + 1}.json`)];
    files.forEach((file, index) => tool(`read-${index}`, "Read", { file_path: `${scratch}\\${file}` }));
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
      const failureCount = mixedSummary.locator(".group-failed");
      const failed = mixedGroup.locator(".tool-failed");
      assert.equal(await mixed.locator(".tool-failed").count(), 0);
      assert.equal(await failureCount.isVisible(), true);
      assert.equal(await failureCount.innerText(), "1 失败");
      assert.equal(await failureCount.locator("svg").count(), 0);
      assert.equal(await mixedSummary.locator(".group-icon.failed svg path").getAttribute("d"), "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm0-14v4m0 4h.01");
      assert.equal(await groups.last().locator(".group-current").innerText(), "正在读取 player.gd");
      assert.equal(await groups.last().locator("summary .spinner").count(), 1);
      const reads = groups.first();
      await reads.locator(":scope > summary").click();
      assert.equal(await reads.locator(".tool-merged").count(), 1);
      assert.equal(await reads.locator(".tool-entry").count(), 3);
      assert.equal(await reads.locator(".tool-common-path").innerText(), "· scratchpad\\");
      assert.match(await reads.locator(".tool-entry").nth(1).textContent(), /sub\\b.txt/);
      assert.equal(await reads.locator(".tool-entry-list > .tool-rows-more").innerText(), "显示其余 11 个调用");
      assert.equal(await reads.locator(".tool-entry .tool-target-path").first().getAttribute("title"), `${scratch}\\a.json`);
      assert.equal(await reads.locator("details, summary").count(), 1);
      const rail = await reads.evaluate(element => {
        const icon = element.querySelector(".group-icon").getBoundingClientRect();
        return { center: icon.left + icon.width / 2, left: element.querySelector(".tool-list").getBoundingClientRect().left };
      });
      assert.ok(Math.abs(rail.center - rail.left) <= 1, JSON.stringify(rail));
      const first = reads.locator(".tool-entry").first();
      await first.focus();
      await page.keyboard.press("Enter");
      await reads.getByRole("region", { name: "Read 调用详情" }).waitFor();
      assert.match(await reads.locator(".tool-body pre").first().innerText(), /scratchpad/);
      await reads.locator(".tool-section").first().getByRole("button", { name: "复制", exact: true }).click();
      assert.match(await page.evaluate(() => window.copies.at(-1)), /a\.json/);
      await first.focus();
      await page.keyboard.press("Escape");
      assert.equal(await reads.locator(".tool-body").count(), 0);
      assert.equal(await first.evaluate(element => document.activeElement === element), true);
      const before = await reads.evaluate(element => element.getBoundingClientRect().top);
      await reads.locator(".tool-entry-list > .tool-rows-more").focus();
      await page.keyboard.press("Space");
      await page.waitForTimeout(120);
      assert.equal(await reads.locator(".tool-entry").count(), 14);
      assert.ok(Math.abs(await reads.evaluate(element => element.getBoundingClientRect().top) - before) < 3);
      await reads.locator(".tool-entry").last().click();
      assert.match(await reads.locator(".tool-body pre").first().innerText(), /diagnostic-11/);
      await page.keyboard.press("Escape");
      await mixedSummary.click();
      await failed.waitFor();
      assert.equal(await mixed.locator(".tool-failed").count(), 1);
      assert.equal(await failed.locator(".tool-body").count(), 0);
      await failed.locator(".block-toggle").click();
      await failed.locator(".tool-body").getByText("Error: file does not exist", { exact: true }).waitFor();
      assert.equal(await failed.locator(".tool-target-path").textContent(), "./assets\\missing.png");
      await failed.locator(".block-toggle").click();
      const mergedCommands = mixed.locator(".tool-merged");
      assert.equal(await mergedCommands.count(), 2);
      assert.match(await mergedCommands.first().locator(".tool-name").innerText(), /Bash ×4/);
      await mergedCommands.first().locator(".tool-merged-line").click();
      assert.match(await mergedCommands.first().locator(".tool-entry-target").first().innerText(), /stage=3/);
      assert.equal(await mergedCommands.first().locator(".tool-entry").count(), 3);
      await mergedCommands.first().getByRole("button", { name: "显示其余 1 个调用", exact: true }).click();
      assert.equal(await mergedCommands.first().locator(".tool-entry").count(), 4);
      assert.equal(await mixed.locator(".tool-failed").count(), 1);
      await mixedSummary.click();
      assert.equal(await mixed.locator(".tool-failed").count(), 0);
      assert.equal(await failureCount.innerText(), "1 失败");
      append({ type: "tool_call_update", callId: "live-c", status: "completed", output: "Player script loaded" });
      await page.waitForFunction(() => !document.querySelector(".group-current"));
      tool("live-d", "Read", { file_path: "D:\\projects\\game\\scripts\\player.gd" }, "running", "");
      await groups.last().getByText("正在读取 player.gd", { exact: true }).waitFor();
      assert.equal(await reads.locator(".tool-entry").count(), 14);
      await page.locator('[data-session="test:codex:other"]').click();
      await page.locator(`[data-session="${id}"]`).click();
      await reads.locator(".tool-entry").last().waitFor();
      assert.equal(await groups.first().evaluate(element => element.open), true);
      assert.equal(await mixedGroup.evaluate(element => element.open), false);
      await page.keyboard.press("j");
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("session-row")), true);
      // Reset only this fixture's view cache for the overview screenshots.
      await page.reload();
      await groups.last().locator(".group-current").waitFor();
      assert.deepEqual(await groups.evaluateAll(elements => elements.map(element => element.open)), [false, false, false]);
      await reads.locator(":scope > summary").click();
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
        assert.equal(await reads.locator(".tool-entry").first().isVisible(), true);
        assert.ok(await groups.first().locator("summary .chevron").evaluate(element => element.getBoundingClientRect().width > 0));
        assert.equal(await groups.first().locator("summary .chevron path").getAttribute("d"), "m9 18 6-6-6-6");
        assert.equal(await failureCount.isVisible(), true);
        assert.equal(await mixed.locator(".tool-failed").count(), 0);
        await mixedSummary.hover();
        assert.equal(await mixedSummary.evaluate(element => getComputedStyle(element).backgroundColor), "rgba(0, 0, 0, 0)");
        const summaryStyles = await mixedSummary.locator(".group-description").evaluate(element => ({ whiteSpace: getComputedStyle(element).whiteSpace, textOverflow: getComputedStyle(element).textOverflow }));
        assert.deepEqual(summaryStyles, { whiteSpace: "nowrap", textOverflow: "ellipsis" });
        if (width === 420) assert.ok(await first.evaluate(element => element.getBoundingClientRect().height >= 32));
        if (process.env.TOOL_SCREENSHOTS && reducedMotion === "reduce") await page.screenshot({ path: join(shots, `tools-${theme}-${width}x${height}.png`) });
        await mixedSummary.click();
        await failed.waitFor();
        const activity = await mixed.evaluate(element => {
          const styles = getComputedStyle(document.documentElement);
          const faint = styles.getPropertyValue("--faint").trim();
          const sample = document.createElement("span"); sample.style.color = faint; element.append(sample);
          const faintColor = getComputedStyle(sample).color; sample.remove();
          return { faint, faintColor, failures: [...element.querySelectorAll(".group-icon.failed, .group-failed, .tool-failed .tool-icon, .exit-chip, .tool-failure-preview")].map(item => getComputedStyle(item).color),
            borders: [...element.querySelectorAll(".tool-group, .tool-block")].map(item => getComputedStyle(item).borderTopWidth) };
        });
        assert.ok(activity.failures.every(color => color === activity.faintColor), JSON.stringify(activity));
        assert.ok(activity.borders.every(width => width === "0px"));
        if (theme !== "light") assert.equal(activity.faint, "#858591");
        await mixedSummary.click();
      }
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
