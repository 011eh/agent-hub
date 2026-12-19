import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

for (const reducedMotion of ["reduce", "no-preference"]) test(`sidebar filters, stable order, row limits, focus and selection (motion: ${reducedMotion})`, { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const time = index => new Date(Date.now() - index * 60_000).toISOString();
  const meta = index => ({ sessionId: `test:codex:s${index}`, machine: "test", kind: "codex", nativeId: `s${index}`, title: `Session ${index}`, cwd: "D:/work/project", status: index === 8 ? "running" : index === 9 ? "waiting_approval" : index === 10 ? "unknown" : "idle", stale: index === 10, startedAt: time(index + 1), lastPromptAt: time(index), updatedAt: time(0), capabilities: { liveDelta: true, status: true, control: false } });
  for (let index = 0; index < 12; index++) store.upsertSession(meta(index));
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
  const page = await context.newPage();
  const row = index => page.locator(`[data-session="test:codex:s${index}"]`);
  const ids = () => page.locator(".session-row").evaluateAll(rows => rows.map(row => row.dataset.session));
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent("test:codex:s7")}`);
    await row(7).waitFor();
    assert.equal(await page.locator(".session-row").count(), 6);
    assert.equal(await row(0).locator(":scope > .status-dot.status-idle").count(), 1);
    assert.match(await row(0).getAttribute("aria-label"), /已完成/);
    assert.equal(await row(8).locator(".status-dot").count(), 1);
    const more = page.getByRole("button", { name: "查看更多（6）", exact: true });
    await more.waitFor();
    await more.click();
    assert.equal(await page.locator(".session-row").count(), 12);
    await page.reload();
    await row(11).waitFor();
    assert.equal(await page.getByRole("button", { name: "收起", exact: true }).getAttribute("aria-expanded"), "true");
    await page.getByRole("button", { name: "收起", exact: true }).click();
    await page.locator(".sidebar-search input").fill("Session");
    assert.equal(await page.locator(".session-row").count(), 12);
    await page.keyboard.press("Escape");
    const before = await ids();
    store.upsertSession({ ...meta(8), updatedAt: new Date(Date.now() + 60000).toISOString(), status: "waiting_approval" });
    await page.waitForFunction(() => document.querySelector('[data-session="test:codex:s8"] .status-waiting_approval'));
    assert.deepEqual(await ids(), before);
    const directory = page.locator(".directory-heading");
    assert.equal(await directory.locator(".status-dot, .status-slot").count(), 0);
    await directory.locator(".chevron.status-tone-waiting_approval").waitFor();
    const size = await directory.evaluate(element => ({ height: element.offsetHeight, width: element.offsetWidth }));
    await directory.click();
    await directory.locator(".chevron.status-tone-waiting_approval").waitFor();
    assert.match(await directory.locator(".directory-summary").innerText(), /^12 · \d+s$/);
    assert.deepEqual(await directory.evaluate(element => ({ height: element.offsetHeight, width: element.offsetWidth })), size);
    await directory.click();
    await row(7).focus();
    store.upsertSession({ ...meta(4), lastPromptAt: new Date(Date.now() + 120000).toISOString() });
    await page.waitForTimeout(150);
    assert.equal(await row(7).evaluate(element => element === document.activeElement), true);
    assert.deepEqual(await ids(), before);
    { await page.locator(".counter-running .counter-filter").click(); await page.locator(".counter-waiting_approval .counter-filter").click(); }
    assert.deepEqual((await ids()).sort(), ["test:codex:s8", "test:codex:s9"]);
    await page.locator(".sidebar-search input").fill("Session 0");
    await page.getByText("没有进行中的会话", { exact: true }).waitFor();
    assert.equal(await page.locator(".session-row").count(), 0);
    await page.locator(".empty-state").getByRole("button", { name: "近期", exact: true }).click();
    await row(0).waitFor();
    await page.keyboard.press("Escape");
    { await page.locator(".counter-running .counter-filter").click(); await page.locator(".counter-waiting_approval .counter-filter").click(); }
    await row(8).click();
    store.upsertSession({ ...meta(8), updatedAt: new Date(Date.now() + 61000).toISOString(), status: "idle" });
    // A finished session stays while it is open and leaves once another one is selected.
    await row(8).locator(".status-dot.status-idle").waitFor({ state: "attached" });
    assert.equal(await page.locator(".session-header .session-tab.selected .tab-title").innerText(), "Session 8");
    await row(9).click();
    await row(8).waitFor({ state: "detached" });
    store.upsertSession({ ...meta(9), status: "idle" });
    await row(9).locator(".status-dot.status-idle").waitFor({ state: "attached" });
    await page.reload();
    await page.getByText("没有进行中的会话", { exact: true }).waitFor();
    assert.equal(await page.locator(".counter-running .counter-filter").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".counter-waiting_approval .counter-filter").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".counter-running").evaluate(element => element.classList.contains("selected")), true);
    await page.locator(".empty-state").getByRole("button", { name: "近期", exact: true }).click();
    await page.keyboard.press("j");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("session-row")), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); await server.close(); store.close(); }
});

for (const reducedMotion of ["reduce", "no-preference"]) test(`sidebar session dots and directory chevron layout (${reducedMotion})`, { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const now = new Date().toISOString();
  const meta = (nativeId, status, extra = {}) => ({
    sessionId: `test:codex:${nativeId}`, machine: "test", kind: "codex", nativeId,
    title: nativeId, cwd: "D:/other_projects/agenthub", status, updatedAt: now, lastPromptAt: now,
    capabilities: { liveDelta: false, status: true, control: false }, ...extra,
  });
  const parent = meta("parent", "running", { title: "Repository: D:\\other_projects\\agenthub" });
  const idle = meta("idle-parent", "idle");
  const child = meta("child", "waiting_approval", { parentSessionId: parent.sessionId });
  for (const session of [parent, idle, child, meta("running-child", "running", { parentSessionId: idle.sessionId })]) store.upsertSession(session);
  const { port } = await server.listen();
  const endpoint = process.env.HUB_BROWSER_CDP;
  const browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion });
  const page = await context.newPage();
  const row = session => page.locator(`[data-session="${session.sessionId}"]`);
  const entry = session => row(session).locator("..");
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await row(parent).locator(":scope > .status-dot.status-running").waitFor();
    assert.equal(await row(parent).locator(":scope > .status-slot").count(), 0);
    await entry(parent).locator(".delegation-toggle").waitFor();
    assert.equal(await entry(parent).locator(".delegation-toggle .status-dot").count(), 0);
    await row(idle).locator(":scope > .status-dot.status-idle").waitFor({ state: "attached" });
    assert.equal(await row(idle).locator(":scope > .status-dot.status-idle").count(), 1);
    await entry(idle).locator(".delegation-toggle").waitFor();
    assert.equal(await entry(idle).locator(".delegation-toggle .status-dot").count(), 0);
    const directory = page.locator(".directory-header");
    for (const width of [1440, 420, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const layout = await directory.evaluate(element => {
        const rect = selector => element.querySelector(selector).getBoundingClientRect();
        const chevron = rect(".directory-heading > .chevron");
        const path = rect(".directory-path");
        const add = rect(".directory-new-button");
        const menu = rect(".directory-menu-button");
        return { gap: path.x - chevron.right, add: { right: add.right, y: add.y + add.height / 2 }, menu: { x: menu.x, right: menu.right, y: menu.y + menu.height / 2 }, right: element.getBoundingClientRect().right };
      });
      assert.ok(layout.gap >= 0 && layout.gap <= 8, `${width}px folder path follows the chevron`);
      assert.ok(layout.add.right <= layout.menu.x && layout.menu.x - layout.add.right <= 8, `${width}px directory buttons stay together`);
      assert.ok(Math.abs(layout.add.y - layout.menu.y) <= 0.5 && layout.right - layout.menu.right <= 8, `${width}px directory buttons align on the right`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator(".counter-waiting_approval .counter-filter").click();
    await page.waitForFunction(id => document.querySelector(`[data-session="${id}"]`)?.classList.contains("context-parent"), parent.sessionId);
    await row(parent).locator(":scope > .status-dot.status-running").waitFor();
    const disclosure = entry(parent).locator(".delegation-toggle");
    await disclosure.waitFor();
    assert.equal(await disclosure.locator(".status-dot").count(), 0);
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
    assert.equal(await row(child).count(), 0);
    await disclosure.click();
    await row(child).waitFor();
    assert.equal(await disclosure.locator(".status-dot").count(), 0);
    assert.equal(await row(parent).locator(":scope > .status-dot.status-running").count(), 1);
    // The folded disclosure never carries a status dot, whatever the child's status.
    await disclosure.click();
    assert.equal(await disclosure.locator(".status-dot").count(), 0);
    await page.locator(".counter-running .counter-filter").click();
    store.upsertSession({ ...child, status: "running" });
    assert.equal(await disclosure.locator(".status-dot").count(), 0);
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
  } finally {
    await context.close();
    if (endpoint) await browser._channel.close({ reason: "Sidebar test disconnect" });
    else await browser.close();
    await server.close();
    store.close();
  }
});

test("completion waves stay consumed while kind, machine, search and recent filters change", { timeout: 90000 }, async () => {
  const localStore = new HubStore(":memory:", []);
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 48 * 3600_000).toISOString();
  const localId = "desktop-a:codex:wave";
  const session = (sessionId, machine, kind, title, status) => ({ sessionId, machine, kind, nativeId: sessionId.split(":").at(-1), title, cwd: "D:/work/project", status, updatedAt: now, lastPromptAt: now, capabilities: { liveDelta: false, status: true, control: false } });
  const waveSession = { ...session(localId, "desktop-a", "codex", "Completion wave", "running"), updatedAt: old, lastPromptAt: old };
  localStore.upsertSession(waveSession);
  localStore.upsertSession(session("desktop-a:claude:other", "desktop-a", "claude", "Claude session", "idle"));
  const peerStore = new HubStore(":memory:", []);
  peerStore.upsertSession(session("other:codex:machine", "other", "codex", "Other machine", "running"));
  const peerServer = new HubHttpServer(peerStore, { machine: "other", machineLabel: "other", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const peer = await peerServer.listen();
  const localServer = new HubHttpServer(localStore, { machine: "desktop-a", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [{ name: "other", url: `http://127.0.0.1:${peer.port}`, token: "test" }], webRoot: resolve("dist") });
  const local = await localServer.listen();
  const endpoint = process.env.HUB_BROWSER_CDP;
  const browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const row = page.locator(`[data-session="${localId}"]`);
  const entry = () => page.locator(".session-entry").filter({ has: row });
  const assertNoWave = async () => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await entry().evaluate(element => element.classList.contains("completion-wave")), false);
  };
  try {
    await page.addInitScript(() => localStorage.setItem("hub.sessionFilter", JSON.stringify("all")));
    await page.goto(`http://127.0.0.1:${local.port}`);
    await row.locator(".status-dot.status-running").waitFor();
    await page.locator(".connection.connected").waitFor();
    const kindFilter = page.locator(".kind-filter-trigger");
    const menu = page.getByRole("menu", { name: "Filter by agent type", exact: true });
    await kindFilter.click();
    localStore.upsertSession({ ...waveSession, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: new Date().toISOString() });
    await expect(entry()).toHaveClass(/completion-wave/);
    await row.locator(".status-dot.status-completed").waitFor();
    await menu.getByRole("menuitem", { name: "Claude" }).click();
    await row.waitFor({ state: "detached" });
    await kindFilter.click();
    await menu.getByRole("menuitem", { name: "All" }).click();
    await row.waitFor();
    await assertNoWave();

    assert.equal(await page.locator(".sidebar-search .kind-filters").count(), 1);
    assert.equal(await page.locator(".kind-filters").count(), 1);
    await kindFilter.focus(); await page.keyboard.press("ArrowDown");
    await expect(menu.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("End"); await expect(menu.getByRole("menuitem").last()).toBeFocused();
    await page.keyboard.press("Home"); await expect(menu.getByRole("menuitem").first()).toBeFocused();
    assert.deepEqual(await menu.locator("b").allTextContents(), ["3", "2", "1", "0"]);
    await page.keyboard.press("Escape"); await expect(kindFilter).toBeFocused();
    await expect(menu).toHaveCount(0);
    await kindFilter.click(); await page.keyboard.press("Shift+Tab");
    await expect(page.locator(".sidebar-search input")).toBeFocused();
    await expect(menu).toHaveCount(0);
    await kindFilter.click(); await page.locator(".sidebar-search input").click();
    await expect(menu).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const tabs = page.locator(".machine-tabs .machine-tab");
      await expect(tabs.first().locator(".machine-tab-name")).toHaveText("All");
      const sizes = await tabs.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height));
      assert.ok(sizes.every(height => height === sizes[0]));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
    if (process.env.TOOL_SCREENSHOTS) {
      await mkdir(process.env.TOOL_SCREENSHOTS, { recursive: true });
      await page.locator(".sidebar-search input").blur();
      await page.screenshot({ path: join(process.env.TOOL_SCREENSHOTS, "sidebar-390.png") });
      await page.setViewportSize({ width: 1440, height: 900 });
      for (const theme of ["Light", "Dark"]) {
        await page.getByRole("radio", { name: theme, exact: true }).click();
        await page.locator(".session-sidebar").screenshot({ path: join(process.env.TOOL_SCREENSHOTS, `sidebar-${theme.toLowerCase()}.png`) });
      }
      await kindFilter.click();
      await page.locator(".session-sidebar").screenshot({ path: join(process.env.TOOL_SCREENSHOTS, "sidebar-dropdown.png") });
      await page.keyboard.press("Escape");
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await kindFilter.click();
    await page.getByRole("menuitem", { name: "Claude" }).click();
    await row.waitFor({ state: "detached" });
    await kindFilter.click();
    await page.getByRole("menuitem", { name: "All" }).click();
    await row.waitFor();
    await assertNoWave();

    await page.locator(".machine-tabs").getByRole("button", { name: "other", exact: true }).click();
    await row.waitFor({ state: "detached" });
    await page.locator(".machine-tabs").getByRole("button", { name: "All", exact: true }).click();
    await row.waitFor();
    await assertNoWave();

    const clear = page.getByRole("button", { name: "Clear search", exact: true });
    await expect(clear).toHaveCount(0);
    await page.locator(".sidebar-search input").fill("does-not-match");
    await row.waitFor({ state: "detached" });
    await clear.click();
    await row.waitFor();
    await expect(page.locator(".sidebar-search input")).toHaveValue("");
    await expect(page.locator(".sidebar-search input")).toBeFocused();
    await expect(clear).toHaveCount(0);
    await assertNoWave();

    await page.locator(".sidebar-heading .segmented").getByRole("button", { name: "Recent", exact: true }).click();
    await row.waitFor({ state: "detached" });
    await page.locator(".sidebar-heading .segmented").getByRole("button", { name: "All", exact: true }).click();
    await row.waitFor();
    await assertNoWave();
  } finally {
    await context.close();
    if (endpoint) await browser._channel.close({ reason: "Completion wave test disconnect" });
    else await browser.close();
    await localServer.close();
    await peerServer.close();
    localStore.close();
    peerStore.close();
  }
});

test("completion wave fills the parent row while child completions have no cues", { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const now = new Date().toISOString();
  const meta = (nativeId, extra = {}) => ({
    sessionId: `test:codex:${nativeId}`, machine: "test", kind: "codex", nativeId,
    title: nativeId, cwd: "D:/work/project", status: "running", updatedAt: now, lastPromptAt: now,
    capabilities: { liveDelta: false, status: true, control: false }, ...extra,
  });
  const parent = meta("parent");
  const children = [meta("child", { parentSessionId: parent.sessionId }), meta("subagent", { subagentOf: "parent" })];
  for (const session of [parent, ...children]) store.upsertSession(session);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const { port } = await server.listen();
  const endpoint = process.env.HUB_BROWSER_CDP;
  const browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "no-preference" });
  const page = await context.newPage();
  const row = session => page.locator(`[data-session="${session.sessionId}"]`);
  const entry = session => row(session).locator("..");
  const finish = session => store.upsertSession({ ...session, status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: new Date().toISOString() });
  try {
    await page.addInitScript(() => localStorage.setItem("hub.sessionFilter", JSON.stringify("all")));
    await page.goto(`http://127.0.0.1:${port}`);
    await row(parent).locator(".status-running").waitFor();
    await page.locator(".connection.connected").waitFor();
    await entry(parent).locator(".delegation-toggle").click();
    for (const child of children) {
      await row(child).locator(".status-running").waitFor();
      finish(child);
      await row(child).locator(".status-idle").waitFor({ state: "attached" });
      assert.equal(await entry(child).evaluate(element => element.classList.contains("completion-wave")), false);
      assert.equal(await row(child).locator(".status-completed").count(), 0);
    }
    finish(parent);
    await expect(entry(parent)).toHaveClass(/completion-wave/);
    await row(parent).locator(".status-completed").waitFor();
    const wave = await entry(parent).evaluate(element => {
      const animation = element.getAnimations({ subtree: true }).find(animation => animation.animationName === "completion-wave");
      if (!animation) return null;
      animation.pause();
      const sample = time => {
        animation.currentTime = time;
        const style = getComputedStyle(element, "::after");
        return { maskPosition: style.maskPosition, opacity: style.opacity, background: style.backgroundColor };
      };
      return { start: sample(0), filled: sample(850), end: sample(1699) };
    });
    assert.ok(wave, "the parent has the completion CSS animation");
    assert.equal(wave.start.maskPosition, "100% 0px");
    assert.equal(wave.filled.maskPosition, "50% 0px");
    assert.equal(wave.filled.opacity, "1");
    assert.notEqual(wave.filled.background, "rgba(0, 0, 0, 0)");
    assert.notEqual(wave.end.maskPosition, wave.filled.maskPosition);
    await expect(entry(parent)).not.toHaveClass(/completion-wave/);
    await row(parent).click();
    await row(parent).locator(".status-completed").waitFor({ state: "detached" });
  } finally {
    await context.close();
    if (endpoint) await browser._channel.close({ reason: "Parent completion test disconnect" });
    else await browser.close();
    await server.close();
    store.close();
  }
});
