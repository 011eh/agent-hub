import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

for (const locale of ["zh-CN", "en-US"]) test(`Claude status card shows collection channels and linked live sessions (${locale})`, { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale, viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); await server.close(); store.close(); });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const zh = locale === "zh-CN";
  const now = new Date().toISOString();
  const yesterday = new Date(Date.now() - 86400_000).toISOString();
  const health = {
    ok: true, pid: 100, machine: "test", hostname: "test-host", version: "test", startedAt: now,
    sources: [], uptimeMs: 1000, rss: 1024 * 1024, peers: [], codexAppServer: [],
    claude: {
      hooks: { installed: true, lastReceivedAt: yesterday },
      sessions: [
        { sessionId: "test:claude:running", title: "Running Claude session", status: "running", terminalOpen: false, loaded: false },
        { sessionId: "test:claude:waiting", title: "Approval session", status: "waiting_approval", terminalOpen: true, loaded: false },
        { sessionId: "test:claude:terminal", title: "Terminal session", status: "idle", terminalOpen: true, loaded: false },
        { sessionId: "test:claude:held", title: "Hub session", status: "idle", terminalOpen: false, loaded: true },
      ],
    },
  };
  await page.route("**/api/health", route => route.fulfill({ json: health }));
  await page.goto(`http://127.0.0.1:${port}/#/system/status`);
  const card = page.locator(".system-claude");
  await card.getByRole("heading", { name: "Claude Code", exact: true }).waitFor();
  await card.locator(".system-state").filter({ hasText: zh ? "已安装" : "Installed" }).waitFor();
  assert.equal(await card.locator("time").count(), 1);
  const expectedTime = await page.evaluate(({ value, locale }) => new Date(value).toLocaleString(locale, { hour12: false }), { value: yesterday, locale });
  assert.equal(await card.locator("time").first().innerText(), expectedTime);
  assert.equal(await card.locator("time").first().getAttribute("datetime"), yesterday);
  assert.doesNotMatch(await card.innerText(), zh ? /已连接|未连接/ : /connected/i);
  assert.equal(await card.locator("details, summary, .icon-chevronRight").count(), 0);
  const states = zh ? ["执行中", "等待审批", "终端已打开", "Hub 进程持有"] : ["Running", "Waiting for approval", "Terminal open", "Held by hub process"];
  for (const [index, session] of health.claude.sessions.entries()) {
    const link = card.getByRole("link", { name: `${session.title} ${states[index]}`, exact: true });
    assert.equal(await link.getAttribute("href"), `#/s/${encodeURIComponent(session.sessionId)}`);
    const bounds = await link.evaluate(element => {
      const [title, state] = element.children;
      return { titleRight: title.getBoundingClientRect().right, stateLeft: state.getBoundingClientRect().left };
    });
    assert.ok(bounds.stateLeft - bounds.titleRight < 20, JSON.stringify(bounds));
  }
  const codex = page.locator(".system-section").filter({ has: page.getByRole("heading", { name: "Codex app-server", exact: true }) });
  const [codexBounds, claudeBounds] = await Promise.all([codex.boundingBox(), card.boundingBox()]);
  assert.equal(codexBounds.y, claudeBounds.y);
  assert.ok(codexBounds.x < claudeBounds.x);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.equal(await card.evaluate(element => element.scrollWidth > element.clientWidth), false);
  }

  health.claude = { hooks: { installed: false }, sessions: [] };
  await page.reload();
  await card.locator(".system-state").filter({ hasText: zh ? "未安装" : "Not installed" }).waitFor();
  assert.equal(await card.getByText(zh ? "尚无上报" : "No reports yet", { exact: true }).count(), 1);
  await card.getByText(zh ? "暂无活跃会话" : "No live sessions", { exact: true }).waitFor();
  assert.equal(await card.locator(".is-error, .is-pending").count(), 0);

  health.claude.hooks = {};
  await page.reload();
  await card.locator(".system-state").filter({ hasText: zh ? "无法读取设置" : "Settings unavailable" }).waitFor();
  delete health.claude;
  await page.reload();
  await card.getByText(zh ? "暂无 Claude 诊断信息" : "Claude diagnostics unavailable", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});
