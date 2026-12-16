import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, appendFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { SessionLinkReader } from "../../src/core/session-links.ts";

for (const reducedMotion of ["reduce", "no-preference"]) test(`delegation disclosure, persistence, active hierarchy, flat search, keyboard and parent header link (${reducedMotion})`, { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-delegation-"));
  const linksPath = join(dir, "session-links.jsonl");
  const logPath = join(dir, "hub.log");
  const store = new HubStore(join(dir, "hub.sqlite"), []);
  const server = new HubHttpServer(store, { machine: "desktop", machineLabel: "开发工作站", port: 0, database: join(dir, "hub.sqlite"), ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist"), sessionLinksPath: linksPath });
  const links = new SessionLinkReader(store, "desktop", linksPath);
  const stamp = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
  const parentTitle = "优化会话聚合与委派任务展示";
  const meta = (kind, nativeId, title, minutes, overrides = {}) => ({ sessionId: `desktop:${kind}:${nativeId}`, machine: "desktop", kind, nativeId, title, cwd: "D:/other_projects/agenthub", status: "idle", startedAt: stamp(minutes), lastPromptAt: stamp(minutes), updatedAt: stamp(0), capabilities: { liveDelta: true, status: true, control: false }, ...overrides });
  const parent = meta("claude", "parent", parentTitle, 2, { status: "running" });
  const older = meta("codex", "older-child", "检查精确链接读取与会话发现顺序", 1, { cwd: "D:/other_projects/launcher", status: "running" });
  const child = meta("codex", "newer-child", "验证界面布局、键盘导航与深浅主题", 0, { status: "waiting_approval" });
  const record = child => JSON.stringify({ ts: stamp(0), parent: { kind: parent.kind, nativeId: parent.nativeId }, child: { kind: child.kind, nativeId: child.nativeId }, cwd: child.cwd, tag: "delegation-smoke" });
  await writeFile(linksPath, `${record(older)}\n${record(child)}\n`);
  await links.start();
  for (const session of [parent, older, child, ...Array.from({ length: 7 }, (_, i) => meta(i % 2 ? "codex" : "claude", `ordinary-${i}`, ["检查状态同步与事件分页", "整理上下文使用量展示", "修复日志游标恢复", "补充接口验证", "检查目录筛选", "核对工具组默认展开", "整理只读监控文档"][i], i + 1))]) store.upsertSession(session);
  for (const session of [parent, older, child]) {
    store.append({ sessionId: session.sessionId, seq: 0, ts: stamp(2), type: "message", role: "user", text: "将记录了精确链接的委派会话归入父会话，保持侧栏清晰，便于追踪进行中的工作。" });
    store.append({ sessionId: session.sessionId, seq: 0, ts: stamp(1), type: "message", role: "assistant", text: "已完成会话关系接入。\n\n- 从链接文件读取父子关系\n- 委派会话在侧栏按开始时间排序\n- 搜索与进行中视图显示匹配的任务\n\n接下来验证事件更新与键盘导航。" });
  }
  const { port } = await server.listen();
  const url = `http://127.0.0.1:${port}`;
  await writeFile(logPath, `delegation smoke hub listening at ${url}\nlinks ${linksPath}\n`);
  t.diagnostic(`agenthub-delegation log ${logPath}`);
  const endpoint = process.env.HUB_BROWSER_CDP;
  const browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const row = session => page.locator(`[data-session="${session.sessionId}"]`);
  const disclosure = page.getByRole("button", { name: "2 个子会话", exact: true });
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  try {
    await page.goto(`${url}/#/s/${encodeURIComponent(parent.sessionId)}`);
    await disclosure.waitFor();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
    assert.equal(await row(child).count(), 0);
    assert.match(await disclosure.getAttribute("title"), /待审批/);
    assert.equal(await disclosure.locator(".status-waiting_approval").count(), 1);
    store.upsertSession({ ...child, status: "idle" });
    // The running parent's own dot already shows this status.
    await disclosure.locator(".status-dot").waitFor({ state: "detached" });
    assert.match(await disclosure.getAttribute("title"), /执行中/);
    store.upsertSession(child);
    await disclosure.locator(".status-waiting_approval").waitFor();
    assert.equal(await page.locator(".session-row").count(), 3);
    await page.getByRole("button", { name: "查看更多（5）", exact: true }).waitFor();
    await disclosure.click();
    await row(child).waitFor();
    assert.equal(await disclosure.locator(".status-dot").count(), 0);
    assert.deepEqual(await page.locator(".delegated-child .session-row").evaluateAll(rows => rows.map(row => row.dataset.session)), [child.sessionId, older.sessionId]);
    assert.equal(await page.locator(".session-row").count(), 5);
    await page.reload();
    await row(child).waitFor();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
    await row(parent).focus();
    await page.keyboard.press("j");
    assert.equal(await row(child).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("Enter");
    const parentLink = page.getByRole("button", { name: `父会话：${parentTitle}`, exact: true });
    await parentLink.waitFor();
    assert.equal(await parentLink.getAttribute("title"), `父会话：${parentTitle}`);
    // A group holding the selected subsession can be folded; the selection and timeline stay.
    await disclosure.click();
    await row(child).waitFor({ state: "detached" });
    assert.equal(await page.locator(".session-header .session-tab.selected .tab-title").count(), 1);
    assert.equal(await row(parent).evaluate(element => element.classList.contains("holds-selection")), true);
    assert.equal(await disclosure.evaluate(element => element.classList.contains("holds-selection")), true);
    await disclosure.click();
    await row(child).waitFor();
    await page.reload();
    await parentLink.waitFor();
    await row(child).waitFor();
    await parentLink.click();
    await page.waitForFunction(title => document.querySelector(".session-header .session-tab.selected .tab-title")?.textContent === title, parentTitle);
    await disclosure.click();
    await row(child).waitFor({ state: "detached" });
    await page.reload();
    await disclosure.waitFor();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
    await page.locator(".counter-running .counter-filter").click();
    await page.locator(".counter-waiting_approval .counter-filter").click();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator(".delegated-child").count(), 0);
    await disclosure.click();
    await row(child).waitFor();
    assert.equal(await page.locator(".delegated-child").count(), 2);
    assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem("hub.foldedActiveDelegations"))[id], parent.sessionId), false);
    await page.reload();
    await row(child).waitFor();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true");

    const grandchild = meta("codex", "grandchild", "实时创建的子会话", 0, { status: "running", parentSessionId: child.sessionId });
    const nestedDisclosure = row(child).locator("..").locator(".delegation-toggle");
    assert.equal(await nestedDisclosure.count(), 0);
    await page.locator(".connection.connected").waitFor();
    store.upsertSession(grandchild);
    await nestedDisclosure.waitFor();
    assert.equal(await nestedDisclosure.getAttribute("aria-expanded"), "false");
    assert.equal(await row(grandchild).count(), 0);
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
    store.upsertSession({ ...grandchild, status: "idle" });
    await nestedDisclosure.waitFor({ state: "detached" });

    await disclosure.click();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
    assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem("hub.foldedActiveDelegations"))[id], parent.sessionId), true);
    assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem("hub.expandedDelegations"))[id], parent.sessionId), false);
    await page.reload();
    await disclosure.waitFor();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
    assert.equal(await row(child).count(), 0);
    // Selecting a child opens its saved active fold once, then permits another manual fold.
    await page.locator(`[data-tab-session="${child.sessionId}"] .session-tab`).click();
    await row(child).waitFor();
    assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem("hub.foldedActiveDelegations"))[id], parent.sessionId), false);
    await disclosure.click();
    await row(child).waitFor({ state: "detached" });
    assert.equal(await row(parent).evaluate(element => element.classList.contains("holds-selection")), true);
    await disclosure.click();
    await row(child).waitFor();
    await parentLink.click();
    store.upsertSession({ ...parent, status: "idle" });
    // The finished parent was seen running, so the view holds it as a regular row.
    await row(parent).locator(":scope > .status-dot.status-idle").waitFor({ state: "attached" });
    assert.equal(await row(parent).evaluate(element => element.classList.contains("context-parent")), false);
    store.upsertSession({ ...older, status: "idle" });
    await row(older).waitFor({ state: "detached" });
    await page.getByRole("button", { name: "1 个子会话", exact: true }).waitFor();
    await row(parent).click();
    assert.equal(await page.locator(".session-header .session-tab.selected .tab-title").innerText(), parentTitle);
    store.upsertSession(parent);
    store.upsertSession(older);
    await page.getByRole("button", { name: "近期", exact: true }).click();
    await page.locator(".sidebar-search input").fill("验证界面");
    await row(child).waitFor();
    assert.equal(await page.locator(".session-row").count(), 1);
    assert.equal(await page.locator(".delegated-child").count(), 0);
    await page.keyboard.press("Escape");
    await disclosure.waitFor();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false");

    const third = meta("codex", "appended-child", "验证链接追加后实时嵌套", 0, { cwd: "D:/elsewhere" });
    store.upsertSession(third);
    await appendFile(linksPath, `${record(third)}\n`);
    await links.refresh();
    await page.getByRole("button", { name: "3 个子会话", exact: true }).waitFor();
    await page.getByRole("button", { name: "3 个子会话", exact: true }).click();
    await row(third).waitFor();

    const shots = process.env.HUB_DELEGATION_SHOTS;
    if (shots && reducedMotion === "reduce") {
      await mkdir(shots, { recursive: true });
      for (const theme of ["light", "dark"]) {
        await page.getByRole("radio", { name: theme === "light" ? "浅色" : "深色", exact: true }).click();
        await row(child).click();
        await parentLink.waitFor();
        assert.equal(await overflow(), false);
        await page.screenshot({ path: join(shots, `delegation-${theme}-1440x900.png`) });
      }
      await page.setViewportSize({ width: 420, height: 860 });
      await parentLink.waitFor();
      assert.equal(await overflow(), false);
      const headerSize = await parentLink.evaluate(element => ({ height: element.getBoundingClientRect().height, width: element.getBoundingClientRect().width }));
      assert.ok(headerSize.height >= 32 && headerSize.width > 0);
      await page.screenshot({ path: join(shots, "delegation-dark-420x860.png") });
      await page.getByRole("radio", { name: "浅色", exact: true }).click();
      await page.screenshot({ path: join(shots, "delegation-light-420x860.png") });
      await page.getByRole("radio", { name: "深色", exact: true }).click();
      await page.getByRole("button", { name: "返回会话列表", exact: true }).click();
      await row(child).waitFor();
      assert.equal(await overflow(), false);
      await page.screenshot({ path: join(shots, "delegation-sidebar-420x860.png") });
    }
    const longTitle = parentTitle.repeat(20);
    store.upsertSession({ ...parent, title: longTitle });
    await page.setViewportSize({ width: 420, height: 860 });
    // Deep-link selection must expand the parent even with a saved collapsed preference.
    await page.goto(`${url}/#/s/${encodeURIComponent(child.sessionId)}`);
    const longLink = page.getByRole("button", { name: `父会话：${longTitle}`, exact: true });
    await longLink.waitFor();
    assert.equal(await longLink.getAttribute("title"), `父会话：${longTitle}`);
    assert.equal(await overflow(), false);
    const parentLabel = longLink.locator("span");
    assert.equal(await parentLabel.isVisible(), false);
    await page.setViewportSize({ width: 1440, height: 900 });
    await longLink.locator("span").waitFor();
    // Resizing remounts header actions into the desktop portal. Resolve the live label
    // each frame because an element handle can retain the detached mobile label.
    await page.waitForFunction(title => {
      const label = document.querySelector(".top-spacer .parent-link > span");
      return label?.textContent === title && label.clientWidth > 0 && label.scrollWidth > label.clientWidth;
    }, `父会话：${longTitle}`);
    assert.deepEqual(await parentLabel.evaluate(element => {
      const style = getComputedStyle(element);
      return { overflow: style.overflow, textOverflow: style.textOverflow };
    }), { overflow: "hidden", textOverflow: "ellipsis" });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    if (endpoint) await browser._channel.close({ reason: "Delegation test disconnect" });
    else await browser.close();
    await links.stop();
    await server.close();
    store.close();
  }
});
