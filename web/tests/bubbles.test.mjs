import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

for (const reducedMotion of ["reduce", "no-preference"]) test(
  `bubbles, clipboard fallback, resume commands and tool section anchors (motion: ${reducedMotion})`,
  { timeout: 60000 },
  async () => {
    const store = new HubStore(":memory:", []);
    const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
    const id = "test:codex:bubbles";
    const now = new Date().toISOString();
    const session = { sessionId: id, machine: "test", kind: "codex", nativeId: "bubbles", cwd: "D:\\work\\O'Brien", title: "Message fixture", status: "idle", updatedAt: now, capabilities: { liveDelta: false, status: true, control: false } };
    store.upsertSession(session);
    store.upsertSession({ ...session, sessionId: "test:other:other", nativeId: "other", kind: "other", title: "Other fixture" });
    const append = record => store.append({ sessionId: id, seq: 0, ts: now, ...record });
    const user = "请检查这个实现。";
    const long = Array.from({ length: 36 }, (_, index) => `第 ${index + 1} 行，请核对长消息展开与收起后的阅读位置。`).join("\n");
    const markdown = "实现已检查。\n\n```ts\nconst value = 42;\n```\n\n**结果**已就绪。";
    append({ type: "message", role: "user", text: user });
    append({ type: "message", role: "user", itemId: "long", text: long });
    append({ type: "message", role: "assistant", itemId: "answer", text: markdown });
    for (const [callId, name, status] of [["read", "read_file", "completed"], ["failed", "shell", "failed"], ["running", "exec_command", "running"]]) {
      append({ type: "tool_call", callId, name, input: { command: `echo ${"a-long-path/".repeat(40)}` } });
      append({ type: "tool_call_update", callId, status, exitCode: status === "failed" ? 2 : undefined, output: Array.from({ length: 120 }, (_, index) => `output ${index}`).join("\n") });
    }
    const { port } = await server.listen();
    const browser = await chromium.launch({ channel: "msedge", headless: true });
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
    context.setDefaultTimeout(10_000);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.addInitScript(() => {
        window.copies = [];
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async value => window.copies.push(value) } });
      });
      await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(id)}`);
      const shortBubble = page.locator(".message-user").first();
      await shortBubble.locator(".message-main").waitFor();
      await shortBubble.locator(".copy-button").click();
      assert.equal(await page.evaluate(() => window.copies.at(-1)), user);
      const sizes = await shortBubble.evaluate(element => ({ bubble: element.querySelector(".message-main").getBoundingClientRect().width, row: element.getBoundingClientRect().width }));
      assert.ok(sizes.bubble < sizes.row / 2);
      const longBubble = page.locator(".message-user").nth(1);
      const toggle = longBubble.getByRole("button", { name: "查看更多", exact: true });
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      await longBubble.locator(".copy-button").click();
      assert.equal(await page.evaluate(() => window.copies.at(-1)), long);
      await page.locator(".timeline-scroll").evaluate(element => element.scrollTop = 0);
      await page.waitForTimeout(150);
      const top = await longBubble.locator(".message-main").evaluate(element => element.getBoundingClientRect().top);
      await toggle.focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      assert.equal(await longBubble.getByRole("button", { name: "收起", exact: true }).getAttribute("aria-expanded"), "true");
      assert.ok(Math.abs(await longBubble.locator(".message-main").evaluate(element => element.getBoundingClientRect().top) - top) < 3);
      append({ type: "message_delta", itemId: "answer", text: "\n追加内容。" });
      await page.waitForTimeout(200);
      assert.equal(await longBubble.getByRole("button", { name: "收起", exact: true }).count(), 1);
      await page.locator('[data-session="test:other:other"]').click();
      assert.equal(await page.getByRole("button", { name: "复制恢复命令" }).count(), 0);
      await page.locator(`[data-session="${id}"]`).click();
      await longBubble.getByRole("button", { name: "收起", exact: true }).waitFor();
      const assistant = page.locator(".message-assistant");
      // Assistant metadata starts at the reply's left text edge.
      const metaLeft = await assistant.evaluate(element => ({ meta: element.querySelector(".message-meta > :first-child").getBoundingClientRect().left, content: element.querySelector(".message-main").getBoundingClientRect().left }));
      assert.ok(Math.abs(metaLeft.meta - metaLeft.content) < 2, JSON.stringify(metaLeft));
      assert.ok(await page.locator(".session-header").evaluate(element => element.getBoundingClientRect().height <= 56));
      await assistant.locator(".message-meta .copy-button").click();
      assert.equal(await page.evaluate(() => window.copies.at(-1)), markdown + "\n追加内容。");
      await assistant.locator(".code-toolbar .copy-button").click();
      assert.equal(await page.evaluate(() => window.copies.at(-1)), "const value = 42;");
      const resume = page.getByRole("button", { name: "复制恢复命令", exact: true });
      const command = "cd 'D:\\work\\O''Brien'; codex resume bubbles";
      assert.equal(await resume.getAttribute("title"), "复制恢复命令\n" + command);
      await resume.click();
      assert.equal(await page.evaluate(() => window.copies.at(-1)), command);
      assert.equal(await page.locator(".avatar, .block-label, .machine-name, .live-chip").count(), 0);
      const failed = page.locator(".tool-failed").first();
      const running = page.locator(".tool-running");
      assert.equal(await page.locator(".tool-body").count(), 0);
      const group = page.locator(".tool-group");
      assert.equal(await group.evaluate(element => element.open), false);
      assert.equal(await group.locator(".tool-list").count(), 0);
      await group.locator(":scope > summary").click();
      await failed.waitFor();
      assert.equal(await running.locator(".tool-icon svg").count(), 1);
      assert.equal(await failed.locator(".exit-chip").innerText(), "exit 2");
      const processSummary = page.locator(".tool-group > summary");
      assert.equal(await processSummary.locator(".process-step-icon, .process-running-icon").count(), 0);
      assert.equal(await processSummary.locator(".process-status .spinner").count(), 1);
      assert.equal(await processSummary.locator(".process-counts").innerText(), "执行中");
      assert.equal(await processSummary.locator(".group-failed").count(), 0);
      assert.match(await processSummary.locator(".group-current").innerText(), /^正在运行 /);
      assert.equal(await processSummary.locator(".group-duration").count(), 1);
      const counts = await processSummary.locator(".process-counts").innerText();
      append({ type: "tool_call_update", callId: "read", status: "completed", outputDelta: "\nlate repeated completion" });
      assert.equal(await processSummary.locator(".process-counts").innerText(), counts);
      await failed.locator(".block-toggle").click();
      const output = failed.locator(".tool-section").last();
      const input = failed.locator(".tool-section").first();
      assert.equal(await input.locator("pre").innerText(), `echo ${"a-long-path/".repeat(40)}`);
      assert.equal(await input.locator("pre").evaluate(element => element.scrollWidth <= element.clientWidth), true);
      const expand = output.getByRole("button", { name: "展开全部", exact: true });
      assert.equal(await output.locator(".output-heading .text-button + .copy-control").count(), 1);
      await expand.click();
      await page.waitForTimeout(200);
      assert.equal(await output.locator(".output-heading").evaluate(element => getComputedStyle(element).position), "sticky");
      for (const theme of ["light", "dark", "system"]) {
        await page.emulateMedia({ colorScheme: "dark" });
        await page.evaluate(value => document.documentElement.dataset.theme = value, theme);
        const background = await output.locator(".output-heading").evaluate(element => {
          const sample = document.createElement("span"); sample.style.background = "var(--surface)"; element.append(sample);
          const expected = getComputedStyle(sample).backgroundColor; sample.remove();
          return { actual: getComputedStyle(element).backgroundColor, expected };
        });
        assert.equal(background.actual, background.expected);
      }
      await output.evaluate(element => {
        const scroll = element.closest(".timeline-scroll");
        scroll.scrollTop += element.getBoundingClientRect().top - scroll.getBoundingClientRect().top + 500;
      });
      await page.waitForTimeout(200);
      const sticky = await output.locator(".output-heading").evaluate(element => {
        const scroll = element.closest(".timeline-scroll");
        return { top: element.getBoundingClientRect().top, scroll: scroll.getBoundingClientRect().top + parseFloat(getComputedStyle(scroll).paddingTop) };
      });
      assert.ok(Math.abs(sticky.top - sticky.scroll) < 3, JSON.stringify(sticky));
      await output.getByRole("button", { name: "收起", exact: true }).click();
      await page.waitForTimeout(200);
      const headerTop = await failed.locator(".block-toggle").evaluate(element => element.getBoundingClientRect().top - element.closest(".timeline-scroll").getBoundingClientRect().top);
      assert.ok(headerTop >= 0 && headerTop < 400, `card top ${headerTop}`);
      append({ type: "tool_call_update", callId: "failed", status: "failed", outputDelta: "\nmore output" });
      await page.waitForTimeout(150);
      assert.equal(await failed.locator(".block-toggle").getAttribute("aria-expanded"), "true");
      await running.locator(".block-toggle").click();
      const runningOutput = running.locator(".tool-section").last().locator("pre");
      append({ type: "tool_call_update", callId: "running", outputDelta: "\nlatest running output" });
      await page.waitForFunction(() => {
        const output = document.querySelector(".tool-running .tool-section:last-child pre");
        return output?.textContent.endsWith("latest running output") && output.scrollHeight - output.scrollTop - output.clientHeight < 2;
      });
      assert.match(await runningOutput.innerText(), /latest running output$/);
      append({ type: "tool_call_update", callId: "running", status: "failed", exitCode: 1 });
      await page.waitForTimeout(150);
      const last = page.locator(".tool-block").last();
      assert.equal(await last.locator(".block-toggle").getAttribute("aria-expanded"), "true");
      await last.locator(".block-toggle").click();
      await page.locator('[data-session="test:other:other"]').click();
      await page.locator(`[data-session="${id}"]`).click();
      await failed.locator(".tool-body").waitFor();
      assert.equal(await last.locator(".block-toggle").getAttribute("aria-expanded"), "false");
      const toolTop = await failed.evaluate(element => {
        const scroll = element.closest(".timeline-scroll");
        return scroll.scrollTop + element.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      });
      for (let index = 0; index < 100; index++) append({ type: "message", role: "assistant", text: `history ${index}\n${"detail\n".repeat(5)}` });
      await page.keyboard.press("End");
      await page.waitForTimeout(350);
      assert.equal(await page.locator(".message-user").count(), 0);
      await page.locator(".timeline-scroll").evaluate(element => element.scrollTop = 0);
      await longBubble.getByRole("button", { name: "收起", exact: true }).waitFor();
      await page.locator(".timeline-scroll").evaluate((element, top) => element.scrollTop = top, toolTop);
      await failed.locator(".tool-body").waitFor();
      assert.equal(await last.locator(".block-toggle").getAttribute("aria-expanded"), "false");
      // Exercise actual DOM fallback, preserving a text selection and focused control.
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
        document.execCommand = command => { window.copies.push(document.activeElement.value); return command === "copy"; };
        // Draggable tabs are not selectable, and timeline rows can be off screen.
        const text = document.body.appendChild(Object.assign(document.createElement("p"), { textContent: "Selection fixture" }));
        const range = document.createRange(); range.selectNodeContents(text);
        window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
      });
      await resume.focus();
      await page.keyboard.press("Enter");
      assert.equal(await page.evaluate(() => window.copies.at(-1)), command);
      assert.equal(await resume.evaluate(element => document.activeElement === element), true);
      assert.equal(await page.evaluate(() => window.getSelection().toString()), "Selection fixture");
      await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("denied"); } } }));
      await resume.click();
      await resume.locator("..").getByText("已复制", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.copies.at(-1)), command);
      await page.evaluate(() => document.execCommand = () => false);
      await resume.click();
      await resume.locator("..").getByText("复制失败，可选择文本复制", { exact: true }).waitFor();
      await page.setViewportSize({ width: 420, height: 860 });
      await page.getByRole("button", { name: "返回会话列表", exact: true }).waitFor();
      await page.locator(".timeline-scroll").evaluate(element => element.scrollTop = 0);
      await page.waitForTimeout(200);
      assert.equal(await page.locator(".message-meta").first().evaluate(element => getComputedStyle(element).opacity), "1");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
    } finally {
      await context.close(); await browser.close(); await server.close(); store.close();
    }
  },
);
