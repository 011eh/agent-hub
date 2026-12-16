import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

for (const reducedMotion of ["reduce", "no-preference"]) test(`system tabs, loading, errors and narrow log layout (motion: ${reducedMotion})`, { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", machineLabel: "开发机器", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  server.logger.info("core", "System layout fixture " + "very-long-content/".repeat(50));
  server.logger.warn("http", "Repeated system warning");
  server.logger.warn("http", "Repeated system warning");
  server.logger.error("core", "System error fixture");
  for (let index = 0; index < 45; index++) server.logger.info("core", `System batch log ${index}`);
  if (process.env.HUB_UI_REVIEW && reducedMotion === "reduce") {
    const createdAt = new Date().toISOString();
    store.saveJob({ id: "review-completed", state: "completed", kind: "codex", cwd: "D:/work/agent-hub",
      prompt: "Summarize the latest changes", createdAt, endedAt: createdAt, attempts: 1 });
    store.saveJob({ id: "review-failed", state: "failed", kind: "claude", cwd: "D:/work/agent-hub",
      prompt: "Review the latest test results", createdAt, endedAt: createdAt, attempts: 2, error: "Provider disconnected" });
  }
  for (const [method, client] of [["initialize", "claude-code/2.1.335 (sdk-cli)"], ["notifications/initialized", "claude-code/2.1.335"], ["tools/list", "claude-code/2.1.335"]]) {
    server.mcpCalls.start({ method, client })({ ok: true, responseBytes: 12 });
  }
  server.mcpCalls.start({ method: "tools/call", tool: "list_sessions", client: "claude-code/2.1.335" })({ ok: true, responseBytes: 64 });
  server.mcpCalls.start({ method: "server/discover", client: "claude-code/2.1.335 (sdk-cli)" })({ ok: false, error: "HTTP 400", responseBytes: 671 });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${port}/#/system/status`);
    await page.locator(".system-process-line").waitFor();
    await page.getByRole("heading", { name: "系统", exact: true }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "系统", exact: true }).getAttribute("class"), "sr-only");
    assert.equal(await page.locator(".system-close").count(), 0);
    await page.locator(".system-updated").waitFor();
    assert.equal(await page.getByRole("tab", { name: "状态", exact: true }).getAttribute("aria-selected"), "true");
    if (process.env.HUB_UI_REVIEW && reducedMotion === "reduce") {
      const directory = process.env.HUB_UI_REVIEW;
      await mkdir(directory, { recursive: true });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const [tab, content] of [
          ["status", ".system-process-line"], ["mcp", ".system-endpoint"], ["jobs", ".jobs-panel .jobs-list > :first-child"],
          ["logs", ".system-log-panel"], ["settings", ".settings-panel"],
        ]) {
          await page.locator(`#system-tab-${tab}`).click();
          await page.locator(content).waitFor();
          await page.screenshot({ path: join(directory, `system-${tab}-${width}.png`), animations: "disabled" });
        }
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`http://127.0.0.1:${port}/?review=done#/system/status`);
      await page.locator(".system-process-line").waitFor();
    }
    await page.route("**/api/system/mcp", async route => {
      await new Promise(resolve => setTimeout(resolve, 250));
      await route.continue();
    });
    await page.getByRole("tab", { name: "状态", exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("status", { name: "正在获取系统信息", exact: true }).waitFor();
    await page.locator(".system-endpoint").waitFor();
    assert.equal(await page.getByRole("tab", { name: "MCP", exact: true }).evaluate(element => element === document.activeElement), true);
    assert.equal(await page.locator(".system-handshake").count(), 1);
    await page.locator(".system-handshake > summary").click();
    assert.equal(await page.locator(".system-handshake-details .system-call").count(), 3);
    await page.getByText("不支持", { exact: true }).waitFor();
    await page.locator('.system-call-name code[title="list_sessions"]').waitFor();
    await page.getByRole("tab", { name: "MCP", exact: true }).focus();
    await page.keyboard.press("End");
    await page.locator(".settings-panel").waitFor();
    assert.equal(await page.locator(".system-updated").count(), 0);
    assert.equal(await page.getByRole("tab", { name: "设置", exact: true }).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("ArrowLeft");
    await page.locator(".system-log-panel").waitFor();
    await page.locator(".system-log-counts button").first().click();
    const warning = page.locator(".system-log-group").filter({ has: page.locator('summary [title="Repeated system warning"]') });
    await warning.locator("summary").click();
    assert.ok(await warning.locator(".system-log-expanded > div").count() >= 2);
    await page.getByLabel("日志来源", { exact: true }).selectOption("http");
    assert.equal(await page.locator(".system-log-group").count(), 1);
    await page.locator(".system-log-counts button").first().click();
    await page.getByLabel("日志来源", { exact: true }).selectOption("");
    const initialRows = await page.locator(".system-log-group").count();
    await page.getByRole("button", { name: "加载更多", exact: true }).click();
    assert.ok(await page.locator(".system-log-group").count() > initialRows);
    for (const [theme, width, height] of [["浅色", 1440, 900], ["深色", 1440, 900], ["浅色", 390, 860], ["深色", 390, 860]]) {
      await page.setViewportSize({ width, height });
      await page.getByRole("radio", { name: theme, exact: true }).click();
      const bounds = await page.locator(".system-log-panel").evaluate(element => {
        const toolbar = element.querySelector(".system-log-toolbar");
        const scroll = element.querySelector(".system-log-scroll");
        return { pageOverflow: document.documentElement.scrollWidth > innerWidth, toolbarOverflow: toolbar.scrollWidth > toolbar.clientWidth, logOverflow: scroll.scrollWidth > scroll.clientWidth };
      });
      assert.equal(bounds.pageOverflow, false, JSON.stringify(bounds));
      assert.equal(bounds.toolbarOverflow, false, JSON.stringify(bounds));
      assert.equal(bounds.logOverflow, false, JSON.stringify(bounds));
      const clippedLabels = await page.locator(".system-log-line :is(time, .system-log-level)")
        .evaluateAll(elements => elements.filter(element => element.scrollWidth > element.clientWidth).map(element => element.textContent));
      assert.deepEqual(clippedLabels, []);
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
    await page.waitForFunction(() => document.querySelector(".system-process-line strong")?.textContent === "开发机器");
    assert.equal(await page.locator(".system-process-line code").count(), 2);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".system-page").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); await server.close(); store.close(); }
});

test("status surfaces low quota, offline peers, failed jobs and titled Codex subscriptions", { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", machineLabel: "开发机器", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const now = new Date().toISOString();
  const sessionId = "test:codex:attached-thread";
  store.upsertSession({ sessionId, nativeId: "attached-thread", machine: "test", kind: "codex", title: "Subscribed thread title", status: "idle", capabilities: { liveDelta: true, status: true, control: false } });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1200, height: 850 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); await server.close(); store.close(); });
  const failedJob = { id: "failed-status-job", kind: "codex", state: "failed", prompt: "Recent failed status job\n".repeat(100), sessionId, attempts: 1, createdAt: now, endedAt: now };
  const unlinkedJob = { ...failedJob, id: "unlinked", sessionId: undefined, prompt: "x".repeat(2000) };
  const health = {
    ok: true, pid: 100, machine: "test", machineLabel: "开发机器", hostname: "test-host", version: "test-version", startedAt: now,
    sources: [], uptimeMs: 1000, rss: 1024 * 1024, limits: [{ machine: "test", kind: "codex", primary: { usedPercent: 85, windowMinutes: 300 }, secondary: { usedPercent: 30, windowMinutes: 10080 }, updatedAt: now }],
    peers: [{ name: "offline-a", label: "Offline node", online: false, errorCategory: "timeout" }, { name: "offline-b", label: "Offline node", online: false }],
    codexAppServer: [{ url: "http://127.0.0.1:5000", connected: true, threads: ["attached-thread", "attached-thread"] }],
    codex: { hooks: { state: "untrusted", trusted: 0, untrusted: 2, disabled: 0, lastReceivedAt: now } },
  };
  await page.route("**/api/health", route => route.fulfill({ json: health }));
  await page.route("**/api/limits", route => route.fulfill({ json: health.limits }));
  await page.route(/\/api\/jobs(?:\?.*)?$/, route => route.fulfill({ json: [failedJob, unlinkedJob] }));
  await page.goto(`http://127.0.0.1:${port}/#/system/status`);
  await page.getByRole("heading", { name: "需要注意", exact: true }).waitFor();
  await page.locator(".system-attention li").nth(3).waitFor();
  assert.equal(await page.locator(".system-attention li").count(), 4);
  assert.match(await page.locator(".system-attention").innerText(), /额度低于 20%.*开发机器.*15\.0%/);
  const linked = page.locator(".system-attention li > a");
  const unlinked = page.locator(".system-attention li > span");
  assert.equal(await linked.getAttribute("href"), `#/s/${encodeURIComponent(sessionId)}`);
  for (const width of [1200, 390]) {
    await page.setViewportSize({ width, height: 850 });
    for (const [notice, job] of [[linked, failedJob], [unlinked, unlinkedJob]]) {
      assert.ok((await notice.getAttribute("title")).endsWith(job.prompt));
      assert.ok(await notice.evaluate(element => {
        const style = getComputedStyle(element);
        return style.textOverflow === "ellipsis" && element.scrollWidth > element.clientWidth
          && element.clientHeight <= Math.ceil(parseFloat(style.lineHeight))
          && element.getBoundingClientRect().right <= innerWidth;
      }));
    }
  }
  await page.locator(".quota-low").waitFor();
  const peers = page.locator(".system-section").filter({ has: page.getByRole("heading", { name: "节点", exact: true }) });
  await peers.locator(".system-peer").waitFor();
  assert.equal(await peers.locator(".system-peer").count(), 1);
  const threadLink = page.locator(".system-thread-list a");
  await threadLink.waitFor();
  assert.equal(await threadLink.innerText(), "Subscribed thread title");
  assert.equal(await threadLink.getAttribute("href"), `#/s/${encodeURIComponent(sessionId)}`);
  assert.match(await page.locator(".system-codex .system-state.is-error").innerText(), /未信任/);
  assert.match(await page.locator(".system-two-columns").last().innerText(), /在 Codex 中运行 \/hooks/);
  assert.match(await page.locator(".system-process-line").innerText(), /PID 100[\s\S]*运行时间 0分 1秒[\s\S]*RSS 内存 1 MB/);
});

for (const locale of ["zh-CN", "en-US"]) test(`Codex hook status, counts and older health responses (${locale})`, { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const page = await browser.newPage({ locale });
  t.after(async () => { await page.close(); await browser.close(); await server.close(); store.close(); });
  const at = "2026-12-08T00:00:00.000Z";
  const health = { ok: true, pid: 100, machine: "test", hostname: "test-host", version: "test", startedAt: at, sources: [], uptimeMs: 1000, rss: 1024, peers: [], codexAppServer: [] };
  let codex;
  await page.route("**/api/health", route => route.fulfill({ json: { ...health, codex } }));
  const zh = locale === "zh-CN";
  for (const [state, label] of [["untrusted", zh ? "未信任" : "Untrusted"], ["installed", zh ? "已安装" : "Installed"], ["disabled", zh ? "已停用" : "Disabled"], ["not_installed", zh ? "未安装" : "Not installed"], [undefined, zh ? "未知" : "Unknown"]]) {
    codex = state ? { hooks: { state, trusted: state === "installed" ? 2 : 0, untrusted: state === "untrusted" ? 2 : 0, disabled: state === "disabled" ? 2 : 0, lastReceivedAt: at } } : undefined;
    await page.goto(`http://127.0.0.1:${port}/?hookState=${state}#/system/status`);
    const card = page.locator(".system-codex");
    assert.match(await card.locator(".system-state").innerText(), new RegExp(label));
    assert.equal(await card.getByText(/\/hooks/).count(), state === "untrusted" ? 1 : 0);
    if (state) assert.equal(await card.locator("time").getAttribute("datetime"), at);
    if (["untrusted", "installed", "disabled"].includes(state)) assert.match(await card.innerText(), /2/);
  }
});

test("LAN token opens diagnostics and confirms a restart from a non-loopback IP", { timeout: 60000 }, async t => {
  const token = "mobile-system-token";
  const address = Object.values(networkInterfaces()).flat().find(item => item && !item.internal && item.family === "IPv4")?.address;
  if (!address) { t.skip("No LAN IPv4 interface available"); return; }
  const actions = [];
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, {
    machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [],
    lan: { listen: `${address}:0`, token }, webRoot: resolve("dist"),
  }, undefined, undefined, {
    restartAvailable: true,
    request: action => ({ state: action === "restart" ? "restarting" : "shutting-down" }),
    execute: async action => { actions.push(action); },
  });
  const { lanPort } = await server.listen();
  const url = `http://${address}:${lanPort}`;
  server.logger.info("core", "LAN diagnostics fixture");
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({ locale: "en-US" });
  t.after(async () => { await page.close(); await browser.close(); await server.close(); store.close(); });

  const healthResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/health");
  await page.goto(`${url}/?token=${token}#/system/status`);
  assert.equal((await healthResponse).status(), 200);
  await page.locator(".system-process-line").waitFor();
  assert.equal(new URL(page.url()).search, "");
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  assert.deepEqual(actions, []);
  const restart = page.waitForResponse(response => new URL(response.url()).pathname === "/api/system/restart");
  await page.getByRole("dialog").getByRole("button", { name: "Restart hub", exact: true }).click();
  assert.equal((await restart).status(), 202);
  assert.deepEqual(actions, ["restart"]);
  await page.getByRole("tab", { name: "Logs", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search logs", exact: true }).fill("LAN diagnostics fixture");
  await page.getByText("LAN diagnostics fixture", { exact: true }).first().waitFor();
  await page.getByRole("tab", { name: "MCP", exact: true }).click();
  await page.locator(".system-endpoint").getByText(`${url}/mcp`, { exact: true }).waitFor();
  assert.match(await page.locator(".system-config-grid").innerText(), /Authorization: Bearer <LAN_TOKEN>/);
  assert.match(await page.locator(".system-config-grid").innerText(), /bearer_token_env_var = "AGENTHUB_LAN_TOKEN"/);
  assert.equal((await page.locator("body").innerText()).includes(token), false);
});
