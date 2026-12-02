import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { SourceRuntime } from "../../src/core/runtime.ts";
import { buildSources } from "../../src/sources/index.ts";
import { join, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";

async function hub(machine, peers = []) {
  const config = {
    machine,
    port: 0,
    database: ":memory:",
    ringSize: 1000,
    fake: true,
    sources: {},
    peers,
    webRoot: resolve("dist"),
  };
  const sources = await buildSources(config);
  const store = new HubStore(":memory:", sources);
  const runtime = new SourceRuntime(sources, store);
  await runtime.start();
  const server = new HubHttpServer(store, config);
  const { port } = await server.listen();
  return {
    store,
    server,
    sources,
    url: `http://127.0.0.1:${port}`,
    async close() {
      await runtime.stop();
      await server.close();
      store.close();
    },
  };
}

// Scroll up until follow mode is off. Under parallel test load a re-render can land
// between the scroll and the next animation frame and re-apply the tail position once,
// so retry the user scroll instead of failing on that single-frame race.
async function scrollAwayFromTail(page, distance = 1400) {
  await page.waitForFunction(distance => {
    if (document.querySelector(".new-content")) return true;
    const element = document.querySelector(".timeline-scroll");
    element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - distance);
    return false;
  }, distance, { polling: 250, timeout: 10000 });
}

test("language switch, compact Read/exec/Edit rows, error acknowledgment and newer errors", { timeout: 90000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "r18", port: 0, database: ":memory:", ringSize: 500, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const id = "r18:codex:timeline";
  const other = "r18:codex:other-error";
  const now = Date.now();
  let tick = 0;
  const at = () => new Date(now + tick++ * 1000).toISOString();
  for (const [sessionId, title] of [[id, "Inspect adapter sources"], [other, "Review build failure"]]) {
    store.upsertSession({ sessionId, nativeId: sessionId.split(":").at(-1), title, cwd: "D:\\work\\agenthub", machine: "r18", kind: "codex", status: "idle", updatedAt: at(), empty: false, capabilities: { liveDelta: false, status: true, control: false } });
  }
  const append = (record, sessionId = id) => store.append({ sessionId, seq: 0, ts: at(), ...record });
  const tool = (callId, name, input, changes = {}) => {
    append({ type: "tool_call", callId, name, input });
    append({ type: "tool_call_update", callId, status: "completed", output: "Done", ...changes });
  };
  append({ type: "message", role: "user", text: "Inspect source paths and verify the build." });
  ["codex\\mapping.ts", "claude\\index.ts", "codex\\observer.ts", "claude\\metadata.ts", "codex\\rollout.ts"].forEach((path, index) => tool(`read-${index}`, index === 4 ? "View" : "Read", { file_path: `D:\\work\\agenthub\\src\\sources\\${path}` }));
  tool("missing", "Read", { file_path: "D:\\work\\agenthub\\src\\sources\\codex\\missing.ts" }, { status: "failed", output: "File not found" });
  append({ type: "message", role: "assistant", text: "Check the build and source types." });
  for (let index = 0; index < 3; index++) tool(`exec-${index}`, index === 1 ? "command" : "exec", { command: `npm run check -- --stage=${index + 1}\n--verbose` });
  tool("failed-exec", "exec", { command: "node missing-script.mjs" }, { exitCode: 2, output: "Script not found" });
  append({ type: "message", role: "assistant", text: "Apply the reviewed edits." });
  for (let index = 0; index < 3; index++) tool(`edit-${index}`, "Edit", { file_path: `D:\\work\\agenthub\\src\\sources\\codex\\edit-${index}.ts` });
  tool("notable-edit", "Edit", { file_path: "D:\\work\\agenthub\\src\\sources\\codex\\conflict.ts" }, { output: "Warning: review the replacement" });
  append({ type: "status_changed", status: "error", marker: "error", error: "Build verification failed. Review the missing script and retry." });
  append({ type: "status_changed", status: "error", marker: "error", error: "Second session failure" }, other);
  const { port } = await server.listen();
  const url = `http://127.0.0.1:${port}/#/s/${encodeURIComponent(id)}`;
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const shots = join(tmpdir(), "agenthub-codex", "shots");
  async function shot(name) {
    if (!process.env.TOOL_SCREENSHOTS) return;
    await mkdir(shots, { recursive: true });
    await page.screenshot({ path: join(shots, `r18-${name}.png`) });
  }
  try {
    // A saved preference takes precedence over the English browser locale.
    await page.addInitScript(() => {
      if (!localStorage.getItem("hub.language")) localStorage.setItem("hub.language", JSON.stringify("zh"));
      localStorage.setItem("hub.theme", JSON.stringify("light"));
      window.copies = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async value => window.copies.push(value) } });
    });
    await page.goto(url);
    await page.getByRole("button", { name: "全部标为已处理", exact: true }).waitFor();
    assert.equal(await page.locator("html").getAttribute("lang"), "zh");
    assert.equal(await page.locator(".counter-error b").innerText(), "2");
    const groups = page.locator(".tool-group");
    assert.match(await groups.nth(0).locator("summary").innerText(), /Read ×6/);
    assert.match(await groups.nth(1).locator("summary").innerText(), /exec ×4/);
    assert.match(await groups.nth(2).locator("summary").innerText(), /Edit ×4/);
    const failureCounts = groups.locator("summary .group-failed");
    assert.deepEqual(await failureCounts.allTextContents(), ["1 失败", "1 失败"]);
    assert.equal(await page.locator(".tool-failed").count(), 0);
    await shot("light-timeline-zh");
    await groups.nth(0).locator("summary").click();
    await groups.nth(0).locator(".tool-failed").waitFor();
    const entries = groups.nth(0).locator(".tool-entry");
    assert.equal(await entries.count(), 3);
    assert.equal(await entries.nth(0).locator(".tool-target-path").textContent(), "codex\\mapping.ts");
    assert.equal(await entries.nth(1).locator(".tool-target-path").textContent(), "claude\\index.ts");
    await entries.nth(0).focus();
    await page.keyboard.press("Enter");
    await groups.nth(0).getByRole("region", { name: "Read 调用详情" }).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await entries.nth(0).evaluate(element => element === document.activeElement), true);
    await groups.nth(0).getByRole("button", { name: "显示其余 2 个调用", exact: true }).click();
    assert.equal(await entries.count(), 5);
    await groups.nth(1).locator("summary").click();
    assert.equal(await groups.nth(1).locator(".tool-entry").count(), 3);
    assert.match(await groups.nth(1).locator(".tool-entry-target").first().innerText(), /stage=1 --verbose/);
    await groups.nth(1).locator(".tool-failed").waitFor();
    await groups.nth(1).locator("summary").click();
    await groups.nth(0).locator("summary").click();
    assert.equal(await page.locator(".tool-failed").count(), 0);
    await page.getByRole("radio", { name: "English", exact: true }).click();
    await page.getByRole("button", { name: "Mark all errors handled", exact: true }).waitFor();
    assert.equal(await page.locator("html").getAttribute("lang"), "en");
    assert.deepEqual(await failureCounts.allTextContents(), ["1 failed", "1 failed"]);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("hub.language"))), "en");
    assert.equal(await page.getByRole("button", { name: "All", exact: true }).count(), 1);
    assert.equal(await page.locator(".session-header").getByRole("button", { name: "Mark handled", exact: true }).count(), 1);
    await shot("light-timeline-en");
    const marker = page.locator(".status-error-marker");
    await marker.getByRole("button", { name: "Mark handled", exact: true }).click();
    await marker.getByText("Handled", { exact: true }).waitFor();
    assert.equal(await page.locator(`[data-session="${id}"] .status-error`).count(), 0);
    assert.match(await page.locator(`[data-session="${id}"]`).getAttribute("aria-label"), /Completed/);
    assert.equal(await page.locator(".counter-error b").innerText(), "1");
    assert.equal(await page.locator(".session-header .clear-error").count(), 0);
    await marker.getByRole("button", { name: "Copy error details", exact: true }).click();
    assert.match(await page.evaluate(() => window.copies.at(-1)), /Build verification failed/);
    await shot("cleared-error");
    await page.reload();
    await page.locator(".error-cleared").waitFor();
    assert.equal(await page.locator(".counter-error b").innerText(), "1");
    append({ type: "status_changed", status: "error", marker: "error", error: "Build verification failed. Review the missing script and retry." });
    await page.locator(`[data-session="${id}"] .status-error`).waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".status-error-marker").length === 2);
    assert.equal(await page.locator(".status-error-marker:not(.error-cleared)").count(), 1);
    assert.equal(await page.locator(".counter-error b").innerText(), "2");
    await page.locator(".session-header").getByRole("button", { name: "Mark handled", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".counter-error b")?.textContent === "1");
    await page.getByRole("button", { name: "Mark all errors handled", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".counter-error b")?.textContent === "0");
    assert.equal(await page.getByRole("button", { name: "Mark all errors handled", exact: true }).count(), 0);
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    assert.equal(await page.title(), "AgentHub");
    await page.locator(".counter-running .counter-filter").click();
    assert.equal(await page.locator(`[data-session="${id}"]`).count(), 0);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.setViewportSize({ width: 420, height: 900 });
    await groups.nth(0).locator("summary").click();
    await entries.first().waitFor();
    await page.locator(".timeline-scroll").evaluate(element => element.scrollTop = 0);
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await page.locator(".timeline-scroll").evaluate(element => element.scrollWidth <= element.clientWidth), true);
    const positions = await entries.evaluateAll(elements => elements.map(element => ({
      name: element.querySelector(".tool-entry-name").getBoundingClientRect().left,
      path: element.querySelector(".tool-target-path").getBoundingClientRect().left,
      height: element.getBoundingClientRect().height,
    })));
    assert.equal(new Set(positions.map(position => position.name)).size, 1);
    assert.equal(new Set(positions.map(position => position.path)).size, 1);
    assert.ok(positions.every(position => position.height >= 32));
    await shot("narrow-tool-rows");
    assert.deepEqual(errors, []);
    // An unsaved English browser also defaults to English.
    const fresh = await browser.newContext({ locale: "en-GB" });
    try {
      const freshPage = await fresh.newPage();
      await freshPage.goto(url);
      await freshPage.getByRole("button", { name: "Mark all errors handled", exact: true }).waitFor();
      assert.equal(await freshPage.locator("html").getAttribute("lang"), "en");
    } finally { await fresh.close(); }
  } finally {
    await context.close();
    await browser.close();
    await server.close();
    store.close();
  }
});

for (const reducedMotion of ["reduce", "no-preference"]) test(
  `built UI supports navigation, safe markdown, history windowing, follow, reconnect, offline peers and themes (motion: ${reducedMotion})`,
  { timeout: 90000 },
  async () => {
    const remote = await hub("laptop-b");
    const local = await hub("desktop-a", [
      { name: "laptop-b", url: remote.url, token: "test" },
    ]);
    const endpoint = process.env.HUB_BROWSER_CDP;
    const browser = endpoint
      ? await chromium.connectOverCDP(endpoint)
      : await chromium.launch({
          channel: process.env.HUB_BROWSER_CHANNEL || "msedge",
          headless: true,
        });
    const context = await browser.newContext({ locale: "zh-CN",
      viewport: { width: 1366, height: 900 },
      reducedMotion,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      local.store.upsertSession({ sessionId: "desktop-a:fake:injected", machine: "desktop-a", kind: "fake", nativeId: "injected", title: "Injected context test", status: "idle", capabilities: { liveDelta: false, status: true, control: false }, updatedAt: new Date().toISOString() });
      local.store.upsertSession({ sessionId: "desktop-a:claude:icon-claude", machine: "desktop-a", kind: "claude", nativeId: "icon-claude", title: "Claude icon fixture", status: "waiting_approval", context: { used: 142312, updatedAt: new Date().toISOString(), source: "claude_transcript" }, capabilities: { liveDelta: false, status: true, control: false }, updatedAt: new Date().toISOString() });
      local.store.upsertSession({ sessionId: "desktop-a:codex:icon-codex", machine: "desktop-a", kind: "codex", nativeId: "icon-codex", title: "Codex icon fixture", status: "running", context: { used: 342000, window: 475000, updatedAt: new Date().toISOString(), source: "codex_rollout" }, capabilities: { liveDelta: false, status: true, control: false }, updatedAt: new Date().toISOString() });
      for (let index = 0; index < 3; index++) local.store.append({ sessionId: "desktop-a:fake:injected", seq: 0, ts: new Date().toISOString(), type: "message", role: "user", text: `injected-full-text-${index}\n${"context line\n".repeat(80)}`, injected: { kind: "environment", label: "环境上下文" } });
      local.store.append({ sessionId: "desktop-a:fake:injected", seq: 0, ts: new Date().toISOString(), type: "message", role: "user", text: "Real typed prompt <example>" });
      await page.goto(local.url);
      await page.getByRole("button", { name: "全部", exact: true }).click();
      await page.locator(".session-row").first().waitFor();
      for (const button of await page.locator(".session-more").all()) await button.click();
      assert.ok(await page.locator(".session-row").count() >= 100);
      for (const kind of ["claude", "codex"]) {
        const row = page.locator(`[data-session="desktop-a:${kind}:icon-${kind}"]`);
        const icon = row.getByRole("img", { name: kind, exact: true });
        assert.equal(await icon.count(), 1);
        assert.equal(await icon.locator("title").textContent(), kind);
        assert.equal(await icon.locator("path").getAttribute("fill"), "currentColor");
        assert.deepEqual(await icon.evaluate((element) => [element.getBoundingClientRect().width, element.getBoundingClientRect().height]), [16, 16]);
        if (kind === "claude") {
          assert.equal(await icon.evaluate((element) => getComputedStyle(element).color), "rgb(217, 119, 87)");
          await row.getByRole("img", { name: "等待审批", exact: true }).waitFor();
          assert.match(await row.locator(".status-dot").evaluate((element) => getComputedStyle(element).backgroundImage), /linear-gradient/);
        } else await row.getByRole("img", { name: "执行中", exact: true }).waitFor();
        await row.click();
        await page.locator(".session-header h1").waitFor();
        await page.locator(".session-header .machine-badge").waitFor();
        // Without a label the badge shows the configured machine name; the hostname stays secondary.
        assert.equal(await page.locator(".session-header .machine-badge").getByText("desktop-a", { exact: true }).count(), 1);
        assert.match(await page.locator(".session-header h1").getAttribute("title"), new RegExp(`${kind} · desktop-a · icon-${kind}`));
        const context = page.locator(".session-header .context-indicator");
        if (kind === "claude") {
          assert.match(await context.getAttribute("title"), /142,312 tokens.*窗口大小未知/s);
          assert.equal(await context.locator(".context-ring-value").count(), 0);
          assert.equal(await row.locator(".context-indicator").count(), 0);
        } else {
          assert.match(await context.getAttribute("aria-label"), /上下文已用 72%/);
          assert.match(await context.getAttribute("title"), /342,000 \/ 475,000 tokens.*72%/s);
          assert.equal(await row.locator(".context-indicator svg").getAttribute("width"), "12");
          assert.equal(await context.locator("circle").count(), 2);
          assert.equal(await context.locator("svg").getAttribute("width"), "18");
          const transition = await context.locator(".context-ring-value").evaluate(element => getComputedStyle(element).transitionDuration);
          assert.equal(transition, "0s");
          await page.getByRole("status", { name: "执行中", exact: true }).waitFor();
          const original = local.store.sessions.get("desktop-a:codex:icon-codex");
          local.store.upsertSession({ ...original, status: "unknown", stale: true });
          await page.getByRole("status", { name: "执行中", exact: true }).waitFor({ state: "hidden" });
          assert.match(await page.locator(".session-header .status-dot").getAttribute("title"), /10 分钟/);
          local.store.upsertSession({ ...original, context: { ...original.context, used: 450000 } });
          await page.locator(".session-header .context-critical").waitFor();
          assert.match(await context.getAttribute("aria-label"), /95%.*即将用满/);
          local.store.upsertSession(original);
        }
      }
      const fallback = page.locator('[data-session="desktop-a:fake:demo-1"]').getByRole("img", { name: "fake", exact: true });
      assert.equal(await fallback.textContent(), "F");
      assert.equal(await fallback.getAttribute("title"), "fake");
      assert.equal(
        await page
          .locator(".top-bar")
          .evaluate((element) => element.getBoundingClientRect().height),
        48,
      );
      await page.locator(".sidebar-search input").fill("demo-1");
      await page.keyboard.press("Escape");
      await page.keyboard.press("/");
      await page.waitForFunction(
        () =>
          document.activeElement ===
          document.querySelector(".sidebar-search input"),
      );
      await page.keyboard.press("Escape");
      await page.keyboard.press("j");
      assert.equal(
        await page.evaluate(() =>
          document.activeElement?.classList.contains("session-row"),
        ),
        true,
      );
      await page.keyboard.press("Enter");
      await page.locator(".session-header").waitFor();

      await page.locator('[data-session="desktop-a:fake:injected"]').click();
      const injectedGroup = page.locator("details.injected-group");
      await injectedGroup.locator("summary").waitFor();
      assert.match(await injectedGroup.innerText(), /3 条注入上下文/);
      assert.equal(await injectedGroup.evaluate(element => element.open), false);
      assert.equal(await page.locator(".message-user .message-text").innerText(), "Real typed prompt <example>");
      await injectedGroup.locator(":scope > summary").click();
      await page.waitForFunction(() => document.querySelectorAll("details.injected").length === 3);
      assert.equal(await page.locator("details.injected").count(), 3);
      await page.locator("details.injected summary").first().click();
      const injectedText = page.locator(".injected-text").first();
      assert.ok(await injectedText.isVisible());
      assert.match(await injectedText.innerText(), /injected-full-text-0/);
      assert.equal(await injectedText.evaluate(element => getComputedStyle(element).maxHeight), "360px");
      await page.getByLabel("显示注入上下文").check();
      await page.waitForFunction(() => document.querySelectorAll("details.injected[open]").length === 3);
      await page.reload();
      await page.waitForFunction(() => document.querySelectorAll("details.injected[open]").length === 3);
      assert.equal(await page.getByLabel("显示注入上下文").isChecked(), true);
      await page.getByLabel("显示注入上下文").uncheck();
      await page.waitForFunction(() => !document.querySelector("details.injected-group")?.open);

      await page.locator('[data-session="desktop-a:fake:demo-1"]').click();
      await page.waitForFunction(() =>
        document
          .querySelector(".timeline-scroll")
          ?.textContent.includes("检查完成"),
      );
      assert.equal(await page.locator(".markdown script").count(), 0);
      assert.equal(
        await page
          .locator('.markdown a[target="_blank"][rel="noopener noreferrer"]')
          .count(),
        1,
      );
      assert.match(await page.locator(".markdown").innerText(), /<script>/);
      await page.getByLabel("显示思考").check();
      await page.waitForFunction(
        () => document.querySelector("details.reasoning")?.open,
      );
      const toolGroup = page.locator(".tool-group").first();
      assert.equal(await toolGroup.evaluate((element) => element.open), false);
      await toolGroup.locator(":scope > summary").click();
      assert.equal(await page.locator(".tool-failed .tool-body").count(), 0);
      await page.locator(".tool-failed .block-toggle").click();
      await page.locator(".tool-failed .tool-body").waitFor();
      assert.match(await page.locator(".tool-failed").innerText(), /已截断/);
      for (const width of [1366, 700]) {
        await page.setViewportSize({ width, height: 900 });
        const card = page.locator(".tool-failed").first();
        await card.hover();
        const boxes = await card.locator(".block-toggle").evaluate(element => {
          const timestamp = element.querySelector(".block-time").getBoundingClientRect();
          const duration = element.querySelector(".tool-duration").getBoundingClientRect();
          const chevron = element.lastElementChild.getBoundingClientRect();
          return { timestampLeft: timestamp.left, timestampRight: timestamp.right, durationRight: duration.right, chevronLeft: chevron.left };
        });
        assert.ok(boxes.timestampLeft >= boxes.durationRight);
        assert.ok(boxes.timestampRight <= boxes.chevronLeft);
      }
      await page.setViewportSize({ width: 1366, height: 900 });

      await page
        .locator('[data-session="desktop-a:fake:long-history"]')
        .click();
      await page.waitForFunction(
        () => document.querySelector(".timeline-scroll")?.scrollTop > 1000,
      );
      assert.ok((await page.locator(".virtual-row").count()) < 100);
      await page.getByLabel("调整会话列表宽度").focus();
      await page.keyboard.press("ArrowRight");
      assert.equal(
        await page.getByLabel("调整会话列表宽度").getAttribute("aria-valuenow"),
        "330",
      );
      // Force an older-page load while retaining the first visible block as an anchor.
      await page.locator(".timeline-scroll").evaluate((element) => {
        element.scrollTop = 250;
      });
      await page.waitForTimeout(250);
      const anchor = await page
        .locator(".timeline-scroll")
        .evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const row = [...element.querySelectorAll("[data-row-key]")].find(
            (item) => item.getBoundingClientRect().bottom > bounds.top,
          );
          return {
            key: row?.dataset.rowKey,
            offset: row?.getBoundingClientRect().top - bounds.top,
          };
        });
      await page
        .getByRole("button", { name: "加载更早", exact: true })
        .evaluate((element) => element.click());
      await page.waitForTimeout(750);
      // Prepending keeps the first visible row at its previous viewport offset.
      const landed = await page.locator(".timeline-scroll").evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const row = [...element.querySelectorAll("[data-row-key]")].find(
          (item) => item.getBoundingClientRect().bottom > bounds.top,
        );
        return {
          key: row?.dataset.rowKey,
          message: Boolean(row?.querySelector(".message-assistant")),
          offset: row ? row.getBoundingClientRect().top - bounds.top : NaN,
        };
      });
      assert.equal(landed.key, anchor.key);
      assert.ok(Math.abs(landed.offset - anchor.offset) < 3, `prepend moved the row ${landed.offset - anchor.offset}px`);
      // Switching away and returning restores the reading anchor.
      await page.locator('[data-session="desktop-a:fake:demo-1"]').click();
      await page
        .locator('[data-session="desktop-a:fake:long-history"]')
        .click();
      await page.waitForTimeout(400);
      assert.ok(await page.locator(".new-content").isVisible());
      const afterSwitch = await page
        .locator(`[data-row-key="${landed.key}"]`)
        .evaluate(
          (element) =>
            element.getBoundingClientRect().top -
            element.closest(".timeline-scroll").getBoundingClientRect().top,
        );
      assert.ok(
        Math.abs(afterSwitch - landed.offset) < 8,
        `session switch moved the reading position ${afterSwitch - landed.offset}px`,
      );
      await page.keyboard.press("End");
      await page.waitForTimeout(300);

      await page.locator('[data-session="desktop-a:fake:scripted"]').click();
      await page.waitForTimeout(1000);
      // Add enough content to make scrolling away from the tail meaningful.
      for (let index = 0; index < 100; index++)
        local.store.append({
          sessionId: "desktop-a:fake:scripted",
          seq: 0,
          ts: new Date().toISOString(),
          type: "message",
          role: "assistant",
          text: `浏览器检查 ${index}\n第二行`,
        });
      // Under parallel test load the SSE batch can land late; scroll away only after it rendered.
      await page.getByText("浏览器检查 99", { exact: false }).waitFor();
      await page.waitForTimeout(400);
      await scrollAwayFromTail(page, 2000);
      local.store.append({
        sessionId: "desktop-a:fake:scripted",
        seq: 0,
        ts: new Date().toISOString(),
        type: "message",
        role: "assistant",
        text: "follow-pill-marker",
      });
      await page.locator(".new-content").waitFor();
      await page.locator(".new-content").click();
      await page.waitForTimeout(200);
      assert.equal(await page.locator(".new-content").count(), 0);

      await context.setOffline(true);
      await page.waitForFunction(() =>
        /离线|重连/.test(
          document.querySelector(".connection")?.textContent || "",
        ),
      );
      local.store.append({
        sessionId: "desktop-a:fake:scripted",
        seq: 0,
        ts: new Date().toISOString(),
        type: "message",
        role: "assistant",
        text: "gap-fill-marker",
      });
      await context.setOffline(false);
      await page.waitForFunction(() =>
        document
          .querySelector(".timeline-scroll")
          ?.textContent.includes("gap-fill-marker"),
      );

      await page.locator('[data-session="laptop-b:fake:demo-1"]').click();
      await remote.server.close();
      await local.server.peers.refresh();
      await page.locator(".offline-banner").waitFor();
      assert.ok(
        (await page.locator(".machine-offline .session-row").count()) > 0,
      );

      await page.getByRole("radio", { name: "深色", exact: true }).click();
      assert.equal(
        await page.locator("html").getAttribute("data-theme"),
        "dark",
      );
      await page.reload();
      assert.equal(
        await page.locator("html").getAttribute("data-theme"),
        "dark",
      );
      await page.setViewportSize({ width: 700, height: 800 });
      await page.getByRole("button", { name: /返回会话列表/ }).click();
      assert.equal(await page.locator(".session-sidebar").isVisible(), true);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      // CDP sessions share the user's AgentData browser. Disconnect the transport only.
      if (endpoint)
        await browser._channel.close({ reason: "Smoke test CDP disconnect" });
      else await browser.close();
      await local.close();
      await remote.close();
    }
  },
);

for (const reducedMotion of ["reduce", "no-preference"]) test(
  `working indicator follows the conversation, preserves reading and announces once (motion: ${reducedMotion})`,
  { timeout: 60000 },
  async () => {
    const local = await hub("working-test");
    const endpoint = process.env.HUB_BROWSER_CDP;
    const browser = endpoint
      ? await chromium.connectOverCDP(endpoint)
      : await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const sessionId = "working-test:fake:working";
    const append = event => local.store.append({ sessionId, seq: 0, ts: new Date().toISOString(), ...event });
    const status = value => append({ type: "status_changed", status: value });
    try {
      local.store.upsertSession({
        sessionId, machine: "working-test", kind: "fake", nativeId: "working", title: "Working indicator fixture",
        status: "running", updatedAt: new Date().toISOString(),
        capabilities: { liveDelta: false, status: true, control: false },
      });
      append({ type: "message", role: "user", text: "检查时间线的运行状态。", itemId: "prompt" });
      await page.goto(`${local.url}/#/s/${encodeURIComponent(sessionId)}`);
      const indicator = page.locator(".working-indicator");
      const live = page.getByRole("status", { name: "执行中", exact: true });
      await indicator.waitFor();
      assert.equal(await live.count(), 1);
      assert.equal(await indicator.getAttribute("title"), "执行中");
      assert.equal(await indicator.innerText(), "");
      assert.equal(await page.locator(".activity-bar").count(), 0);
      assert.equal(await indicator.locator("i").first().evaluate(element => getComputedStyle(element).animationName === "none"), reducedMotion === "reduce");
      assert.deepEqual(await indicator.evaluate(element => [element.offsetWidth, element.offsetHeight]), [20, 20]);

      async function assertTail() {
        await page.waitForFunction(() => {
          const scroller = document.querySelector(".timeline-scroll");
          const mark = document.querySelector(".working-indicator").getBoundingClientRect();
          const content = document.querySelector(".virtual-content").getBoundingClientRect();
          const bounds = scroller.getBoundingClientRect();
          return mark.top >= content.bottom && Math.abs(mark.left - content.left) < 1 && mark.bottom <= bounds.bottom
            && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2;
        });
      }
      await assertTail();
      await page.evaluate(() => {
        window.workingStatus = document.querySelector('.timeline-tail [role="status"]');
        window.workingAnnouncements = 0;
        window.workingObserver = new MutationObserver(records => { window.workingAnnouncements += records.length; });
        window.workingObserver.observe(window.workingStatus, { characterData: true, childList: true, subtree: true });
      });
      for (const event of [
        { type: "reasoning", text: "检查布局与滚动位置。", itemId: "reasoning" },
        { type: "tool_call", callId: "read-1", name: "read_file", input: { path: "web/src/TimelineView.tsx" } },
        { type: "tool_call", callId: "read-2", name: "read_file", input: { path: "web/src/styles.css" } },
        { type: "tool_call", callId: "read-3", name: "read_file", input: { path: "web/src/strings.ts" } },
        { type: "message_delta", itemId: "reply", text: "已检查时间线。" },
        { type: "message_delta", itemId: "reply", text: "继续检查流式更新。" },
      ]) {
        append(event);
        if (event.type === "tool_call") append({ type: "tool_call_update", callId: event.callId, status: "completed", output: "" });
        if (event.type === "tool_call")
          await page.locator(`[data-row-key="t:${event.callId}"], [data-row-key="group:t:read-1"]`).first().waitFor();
        else await page.locator(".virtual-content").getByText(event.text, { exact: false }).first().waitFor({ state: "attached" });
        await assertTail();
      }
      assert.equal(await page.evaluate(() => window.workingStatus === document.querySelector('.timeline-tail [role="status"]')), true);
      assert.equal(await page.evaluate(() => window.workingAnnouncements), 0);
      // A running foreground tool shows its own spinner, so the thinking dots step aside until it ends.
      append({ type: "tool_call", callId: "cmd-1", name: "shell", input: { command: "npm test" } });
      await indicator.waitFor({ state: "hidden" });
      append({ type: "tool_call_update", callId: "cmd-1", status: "completed", output: "" });
      await indicator.waitFor();

      for (let index = 0; index < 100; index++)
        append({ type: "message", role: "assistant", text: `历史段落 ${index}\n检查跟随模式和虚拟列表。` });
      await page.getByText("历史段落 99", { exact: false }).waitFor();
      await assertTail();
      assert.ok(await page.locator(".virtual-content .virtual-row").count() < 100);
      await scrollAwayFromTail(page);
      const readingTop = await page.locator(".timeline-scroll").evaluate(element => element.scrollTop);
      append({ type: "message", role: "assistant", text: "阅读期间的新内容" });
      // Changing status also changes the measured trailing row while offscreen.
      status("idle");
      await indicator.waitFor({ state: "hidden" });
      assert.ok(Math.abs(await page.locator(".timeline-scroll").evaluate(element => element.scrollTop) - readingTop) < 2);
      status("running");
      await live.waitFor();
      assert.ok(Math.abs(await page.locator(".timeline-scroll").evaluate(element => element.scrollTop) - readingTop) < 2);
      await page.locator(".new-content").click();
      await assertTail();
      await scrollAwayFromTail(page);
      await page.keyboard.press("End");
      await assertTail();
      for (const value of ["idle", "waiting_approval", "error", "unknown"]) {
        status(value);
        await live.waitFor({ state: "hidden" });
        await indicator.waitFor({ state: "hidden" });
        if (value === "waiting_approval") {
          append({ type: "approval_request", text: "允许读取项目文件？" });
          await page.getByText("允许读取项目文件？", { exact: true }).waitFor();
          await page.getByText("等待审批（在原客户端中处理）", { exact: true }).waitFor();
        }
        status("running");
        await indicator.waitFor();
      }
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      if (endpoint) await browser._channel.close({ reason: "Working indicator test CDP disconnect" });
      else await browser.close();
      await local.close();
    }
  },
);
