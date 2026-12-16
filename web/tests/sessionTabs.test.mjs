import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";

test("session tabs and close buttons stay still while other buttons retain press feedback", { timeout: 30000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "tabs-press", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const sessionId = "tabs-press:codex:one";
  store.upsertSession({ sessionId, nativeId: "one", machine: "tabs-press", kind: "codex", title: "Tab press", status: "idle", updatedAt: new Date().toISOString(), capabilities: { control: false } });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1200, height: 800 }, reducedMotion: "no-preference" });
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(sessionId)}`);
  const item = page.locator(".session-tab-item").first();
  await item.waitFor();
  await item.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  for (const button of await item.locator("button").all()) {
    await button.hover();
    await page.mouse.down();
    try {
      await expect(button).toHaveCSS("transform", "none");
      await expect(item).toHaveCSS("transform", "none");
    } finally {
      await page.mouse.move(1100, 700);
      await page.mouse.up();
    }
  }
  const other = page.getByRole("button", { name: "New conversation", exact: true });
  await other.hover();
  await page.mouse.down();
  try { await expect(other).toHaveCSS("transform", "matrix(0.96, 0, 0, 0.96, 0, 0)"); }
  finally { await page.mouse.move(1100, 700); await page.mouse.up(); }
});

test("session tabs persist, close without releasing, and filter agy sessions", { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "tabs-test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const session = (kind, id, status, title) => ({ sessionId: `tabs-test:${kind}:${id}`, machine: "tabs-test", kind, nativeId: id, title, cwd: "D:/tabs-test", status, updatedAt: new Date().toISOString(), capabilities: { liveDelta: false, status: true, control: false } });
  const agy = session("agy", "agy-1", "running", "agy review");
  const codex = session("codex", "codex-1", "waiting_approval", "codex approval");
  store.upsertSession(agy);
  store.upsertSession(codex);
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1200, height: 800 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const agyId = encodeURIComponent(agy.sessionId);
  let releaseRequests = 0;
  page.on("request", request => { if (request.method() === "POST" && request.url().includes("/close")) releaseRequests++; });
  try {
    await page.goto(`http://127.0.0.1:${port}/#/s/${agyId}`);
    await page.locator(".session-tabs").waitFor();
    assert.equal(await page.locator(".session-tab").count(), 1);
    await page.locator(".session-row[data-session^='tabs-test:codex']").click();
    assert.equal(await page.locator(".session-tab").count(), 2);
    assert.equal(await page.locator(".session-tab.selected .kind-icon").getAttribute("aria-label"), "codex");
    await page.getByRole("tab", { name: /agy review/ }).focus();
    await page.keyboard.press("ArrowRight");
    assert.match(page.url(), /tabs-test%3Acodex%3Acodex-1/);
    await page.getByRole("button", { name: /Filter by agent type · All agents/ }).click();
    assert.match(await page.getByRole("menu", { name: "Filter by agent type" }).innerText(), /All\s+2/);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /Filter by agent type · All agents/ }).click();
    await page.getByRole("menuitem", { name: /^agy/ }).click();
    await page.getByRole("button", { name: /Filter by agent type · agy/ }).click();
    await page.mouse.click(900, 700);
    assert.equal(await page.getByRole("menu").count(), 0);
    assert.equal(await page.locator(".session-row[data-session^='tabs-test:agy']").count(), 1);
    assert.equal(await page.locator(".session-row[data-session^='tabs-test:codex']").count(), 0);
    await page.getByRole("button", { name: /Filter by agent type · agy/ }).click();
    await page.getByRole("menuitem", { name: /^All\s+2$/ }).click();
    await page.getByRole("tab", { name: /agy review/ }).click();
    await page.locator("[data-tab-session^='tabs-test:agy'] .tab-close").click();
    assert.equal(await page.locator(".session-header .session-tab.selected .tab-title").innerText(), "codex approval");
    await page.locator(".session-row[data-session^='tabs-test:agy']").click();
    await page.getByRole("tab", { name: /agy review/ }).click({ button: "middle" });
    assert.equal(await page.locator(".session-tab").count(), 1);
    assert.equal(await page.locator(".session-header .session-tab.selected .tab-title").innerText(), "codex approval");
    assert.equal(await page.evaluate(id => localStorage.getItem("hub.sessionTabs")?.includes(id), agy.sessionId), false);
    assert.equal(releaseRequests, 0);
    await page.reload();
    await page.locator(".session-tabs").waitFor();
    assert.equal(await page.locator(".session-tab").count(), 1);
    assert.equal(await page.locator(".session-header .session-tab.selected .tab-title").innerText(), "codex approval");
    await page.evaluate(() => {
      const tabs = JSON.parse(localStorage.getItem("hub.sessionTabs"));
      tabs.push({ sessionId: "offline-peer:agy:missing", nativeId: "missing", title: "Missing peer session", kind: "agy", machine: "offline-peer", status: "running" });
      localStorage.setItem("hub.sessionTabs", JSON.stringify(tabs));
    });
    // The tab list is initialized once per document. Reload after changing
    // localStorage so the app reads the newly persisted unavailable tab.
    await page.reload();
    await page.locator(".session-tabs").waitFor();
    await page.goto(`http://127.0.0.1:${port}/#/s/offline-peer%3Aagy%3Amissing`);
    await page.locator(".session-tab.is-unavailable").waitFor();
    assert.equal(await page.locator(".session-tab.is-unavailable .status-dot.status-unknown").count(), 1);
    assert.equal(await page.getByText("Session not found.").count(), 1);
    await page.locator(".session-tab.is-unavailable + .tab-close").click();
    assert.equal(await page.locator(".session-tab").count(), 1);
    await page.locator(".system-button").click();
    await page.locator("#system-tab-settings").click();
    const system = page.locator('.session-tabs [data-tab-session="settings"]');
    await system.locator('[aria-selected="true"]').waitFor();
    assert.equal(await system.count(), 1);
    assert.equal(await system.locator(".session-tab .tab-title").innerText(), "System");
    assert.equal(await page.locator(".session-tabs .session-tab-item").last().getAttribute("data-tab-session"), "settings");
    await page.reload();
    await system.locator('[aria-selected="true"]').waitFor();
    await page.locator("#system-tab-jobs").click();
    await system.locator(".session-tab").waitFor();
    await page.locator("#system-tab-jobs[aria-selected=true]").waitFor();
    await page.locator(".session-tabs [data-tab-session^='tabs-test:codex'] .session-tab").click();
    await page.locator(".top-spacer .header-cwd [title='D:/tabs-test']").waitFor();
    await page.setViewportSize({ width: 390, height: 780 });
    await system.locator(".session-tab").click();
    await system.locator('[aria-selected="true"]').waitFor();
    await page.locator("#system-tab-jobs[aria-selected=true]").waitFor();
    assert.equal(await system.locator(".tab-close").isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await system.locator(".session-tab").click({ button: "middle" });
    await page.locator(".session-header .tab-title", { hasText: "codex approval" }).waitFor();
    assert.equal(await system.count(), 0);
    await page.goto(`http://127.0.0.1:${port}/#/system/settings`);
    await system.locator(".tab-close").click();
    await page.locator(".session-header .session-tab.selected").waitFor();
    assert.equal(await system.count(), 0);
  } finally {
    await context.close();
    await browser.close();
    await server.close();
    store.close();
  }
});

test("completed tab dot is acknowledged without moving its title", { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "completion-tabs-test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const at = new Date(Date.now() - 60_000).toISOString();
  const base = { machine: "completion-tabs-test", kind: "codex", cwd: "D:/tabs-test", updatedAt: at, capabilities: { liveDelta: false, status: true, control: false } };
  const running = { ...base, sessionId: "completion-tabs-test:codex:running", nativeId: "running", title: "Current work", status: "running" };
  const completed = { ...base, sessionId: "completion-tabs-test:codex:completed", nativeId: "completed", title: "Finished work", status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at, lastPromptAt: new Date(Date.now() - 120_000).toISOString() };
  store.upsertSession(running);
  store.upsertSession(completed);
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ locale: "en-US", viewport: { width, height: 700 }, reducedMotion: "reduce" });
    try {
      await context.addInitScript(tabs => localStorage.setItem("hub.sessionTabs", JSON.stringify(tabs)), [running, completed]);
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(running.sessionId)}`);
      const completedTab = page.locator(`[data-tab-session="${completed.sessionId}"]`);
      const tab = completedTab.getByRole("tab", { name: /Finished work .* Completed$/ });
      const row = page.locator(`[data-session="${completed.sessionId}"]`);
      const green = tab.locator(".status-completed");
      const idle = tab.locator(".status-idle");
      const geometry = () => completedTab.evaluate(element => ({
        titleX: element.querySelector(".tab-title").getBoundingClientRect().x,
        tabWidth: element.getBoundingClientRect().width,
      }));

      await expect(green).toBeVisible();
      if (width === 1440) await expect(row.locator(".status-completed")).toBeVisible();
      const before = await geometry();
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await expect(idle).toHaveCSS("visibility", "hidden");
      if (width === 1440) await expect(row.locator(".status-idle")).toHaveCSS("visibility", "hidden");
      assert.deepEqual(await geometry(), before, `Tab geometry changed at ${width}px`);
    } finally {
      await context.close();
    }
  }
});


test("subsession completions stay acknowledged across tabs, sidebar and recents", { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "subsession-test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const at = new Date(Date.now() - 60_000).toISOString();
  const base = { machine: "subsession-test", kind: "codex", cwd: "D:/subsession-test", updatedAt: at, lastPromptAt: at, capabilities: { liveDelta: false, status: true, control: false } };
  const parent = { ...base, sessionId: "subsession-test:codex:parent", nativeId: "parent", title: "Completed parent", status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at };
  const child = { ...parent, sessionId: "subsession-test:codex:child", nativeId: "child", title: "Completed child", parentSessionId: parent.sessionId };
  const observer = { ...base, sessionId: "subsession-test:codex:observer", nativeId: "observer", title: "Current work", cwd: "D:/other-work", status: "running" };
  for (const session of [parent, child, observer]) store.upsertSession(session);
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 800 }, reducedMotion: "reduce" });
  t.after(() => context.close());
  // Existing saved tabs may predate parentSessionId. The catalog must refresh and persist it.
  const legacyChildTab = { ...child };
  delete legacyChildTab.parentSessionId;
  await context.addInitScript(tabs => {
    if (!localStorage.getItem("hub.sessionTabs")) localStorage.setItem("hub.sessionTabs", JSON.stringify(tabs));
    localStorage.setItem("hub.sessionFilter", JSON.stringify("all"));
  }, [observer, parent, legacyChildTab]);
  const page = await context.newPage();
  const row = session => page.locator(`[data-session="${session.sessionId}"]`);
  const tab = session => page.locator(`[data-tab-session="${session.sessionId}"] .session-tab`);
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(observer.sessionId)}`);
  await expect(tab(parent).locator(".status-completed")).toBeVisible();
  await expect(tab(child).locator(".status-idle")).toHaveCSS("visibility", "hidden");
  await expect(row(parent).locator(":scope > .status-completed")).toBeVisible();
  const delegation = row(parent).locator("..").locator(".delegation-toggle");
  await expect(delegation.locator(".status-dot")).toHaveCount(0);
  await delegation.click();
  await expect(row(child).locator(":scope > .status-idle")).toHaveCSS("visibility", "hidden");
  await expect(row(child).locator(".status-completed")).toHaveCount(0);
  await expect.poll(() => page.evaluate(id => JSON.parse(localStorage.getItem("hub.sessionTabs")).find(tab => tab.sessionId === id)?.parentSessionId, child.sessionId)).toBe(parent.sessionId);

  await page.reload();
  await expect(tab(child).locator(".status-idle")).toHaveCSS("visibility", "hidden");
  await expect(tab(parent).locator(".status-completed")).toBeVisible();
  for (const status of ["running", "error", "waiting_approval"]) {
    store.upsertSession({ ...child, status });
    await expect(tab(child).locator(`.status-${status}`)).toBeVisible();
    await expect(row(child).locator(`:scope > .status-${status}`)).toBeVisible();
  }
  store.upsertSession(child);
  await expect(tab(child).locator(".status-idle")).toHaveCSS("visibility", "hidden");
  await page.goto(`http://127.0.0.1:${port}/#/new?cwd=${encodeURIComponent(base.cwd)}&kind=codex`);
  const recents = page.locator(".new-conversation-recents");
  await expect(recents.getByRole("button", { name: /Completed parent/ }).locator(".status-completed")).toBeVisible();
  await expect(recents.getByRole("button", { name: /Completed child/ }).locator(".status-idle")).toHaveCount(1);
  await expect(recents.getByRole("button", { name: /Completed child/ }).locator(".status-completed")).toHaveCount(0);
});

test("session tabs and actions fit all review widths in Chinese and English", { timeout: 90000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "layout-test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const cwd = "D:/workspaces/teams/developer-tools/agent-hub";
  const now = new Date().toISOString();
  const base = { machine: "layout-test", kind: "codex", cwd, updatedAt: now, capabilities: { liveDelta: false, status: true, control: true } };
  const parent = { ...base, sessionId: "layout-test:codex:parent", nativeId: "parent", title: "Review the session header and long parent title", status: "running" };
  const child = { ...base, sessionId: "layout-test:codex:child", nativeId: "child", title: "Verify a deliberately long session title across viewport sizes",
    status: "error", loaded: true, parentSessionId: parent.sessionId, lastError: { at: now, message: "Synthetic session error" },
    compactError: "Synthetic compaction error", context: { used: 84000, window: 120000, updatedAt: now, source: "codex_rollout" } };
  store.upsertSession(parent);
  store.upsertSession(child);
  store.upsertSession({ ...base, sessionId: "layout-test:codex:waiting", nativeId: "waiting", title: "Waiting for approval", status: "waiting_approval" });
  store.append({ sessionId: child.sessionId, seq: 0, ts: now, type: "message", role: "user", text: "Check the tab strip and session controls at each viewport size." });
  const { port } = await server.listen();
  const url = "http://127.0.0.1:" + port;
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
    const screenshots = process.env.HUB_UI_REVIEW === "1" ? resolve("../data/ui-review") : undefined;
    if (screenshots) await mkdir(screenshots, { recursive: true });
    for (const [language, locale, connected, pathLabel, idLabel, resumeLabel] of [
      ["zh", "zh-CN", "已连接", "复制路径", "复制会话 ID", "复制恢复命令"],
      ["en", "en-US", "Connected", "Copy path", "Copy session ID", "Copy resume command"],
    ]) {
      const context = await browser.newContext({ locale, reducedMotion: "reduce", viewport: { width: 1920, height: 900 } });
      try {
        await context.addInitScript(tabs => {
          localStorage.setItem("hub.sessionTabs", JSON.stringify(tabs));
          localStorage.setItem("hub.settingsTab", "true");
          localStorage.setItem("hub.activityDetail", JSON.stringify("detailed"));
          window.layoutCopies = [];
          Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => { window.layoutCopies.push(value); } } });
        }, [parent, child]);
        const page = await context.newPage();
        await page.goto(url + "/#/s/" + encodeURIComponent(child.sessionId));
        const topSlot = page.locator(".top-spacer");
        const header = page.locator(".session-header");
        const childTab = page.getByRole("tab", { name: /Verify a deliberately long session title/ });
        const settingsTab = page.locator('[data-tab-session="settings"] .session-tab');
        const geometry = () => page.locator(".session-tabs").evaluate(tabs => ({
          scroll: tabs.scrollLeft,
          bounds: [...tabs.querySelectorAll(".session-tab-item")].map(tab => {
            const { left, width } = tab.getBoundingClientRect();
            return [left, width];
          }),
        }));
        for (const width of [1920, 1440, 1024, 720, 390]) {
          const description = language + " " + width;
          await page.setViewportSize({ width, height: 900 });
          const toolbar = (width > 720 ? topSlot : header).locator(".header-actions");
          await expect(toolbar).toBeVisible();
          await expect(toolbar.locator(".header-machine")).toBeVisible();
          await expect(toolbar.locator(".header-close-button")).toBeVisible();
          await expect(toolbar.locator(".clear-error")).toBeVisible();
          await expect(toolbar.locator(".parent-link")).toBeVisible();
          await expect(toolbar.getByRole("switch")).toHaveCount(2);
          await expect(toolbar.locator(".header-cwd-label")).toHaveAttribute("title", cwd);
          assert.equal(await toolbar.locator(".header-cwd-label").innerText(), width > 1550 ? cwd : "agent-hub", description);
          await expect(page.locator(".counter-label").first())[width > 1550 ? "toBeVisible" : "toBeHidden"]();
          assert.equal(await page.locator(".counter-filter:visible").count(), 3, description);
          const connection = page.locator(".connection.connected");
          await expect(connection).toHaveText(connected);
          const overlaps = await page.evaluate(() => {
            const problems = [];
            for (const row of document.querySelectorAll(".top-bar, .header-actions")) {
              const bounds = row.getBoundingClientRect();
              const children = [...row.children].filter(child => child.getClientRects().length);
              let right = bounds.left;
              let top = bounds.top;
              for (const child of children) {
                const rect = child.getBoundingClientRect();
                if (rect.top >= top + 20) { top = rect.top; right = bounds.left; }
                if (rect.left < right - 0.5 || rect.right > Math.min(bounds.right, innerWidth) + 0.5 ||
                    rect.top < bounds.top - 0.5 || rect.bottom > bounds.bottom + 0.5) problems.push(child.className);
                right = rect.right;
              }
            }
            const connection = document.querySelector(".connection");
            const range = document.createRange();
            range.selectNodeContents(connection);
            if (range.getBoundingClientRect().right > Math.min(connection.getBoundingClientRect().right, innerWidth)) problems.push("connection label");
            return problems;
          });
          assert.deepEqual(overlaps, [], description);
          assert.equal((await page.locator(".top-bar").boundingBox()).height, 48, description);
          const directoryBounds = await toolbar.locator(".header-cwd-label span:visible").evaluate(label => ({
            actual: label.clientWidth, required: label.scrollWidth,
            toolbar: [...label.closest(".header-actions").children].map(control => [control.className, control.getBoundingClientRect().width]),
          }));
          assert.ok(directoryBounds.actual >= directoryBounds.required, description + " directory name " + JSON.stringify(directoryBounds));
          await expect(page.locator(".compaction-error")).toHaveText("Synthetic compaction error");
          await settingsTab.evaluate(tab => tab.parentElement.scrollIntoView({ block: "nearest", inline: "nearest" }));
          const before = await geometry();
          await settingsTab.click();
          await expect(settingsTab).toHaveAttribute("aria-selected", "true");
          await expect(topSlot).toBeEmpty();
          assert.deepEqual(await geometry(), before, description + " selected settings");
          await childTab.click();
          await expect(childTab).toHaveAttribute("aria-selected", "true");
          assert.deepEqual(await geometry(), before, description + " selected session");

          if (screenshots) await page.screenshot({ path: resolve(screenshots, "session-header-" + language + "-" + width + ".png"), clip: { x: 0, y: 0, width, height: 430 } });
          const more = toolbar.locator(".header-icon-button[aria-haspopup=dialog]");
          const ring = toolbar.locator(".context-button");
          const dialog = page.getByRole("dialog");
          const copyActions = width <= 1300 ? dialog.locator(".detail-session-meta") : toolbar.locator(".header-copy-action");
          if (width <= 1300) await expect(toolbar.locator(".header-copy-action").first()).toBeHidden();
          await more.click();
          await expect(dialog.locator(".details-heading h2")).toBeFocused();
          const panelBounds = await dialog.boundingBox();
          const triggerBounds = await more.boundingBox();
          assert.ok(panelBounds.x >= 0 && panelBounds.x + panelBounds.width <= width && panelBounds.y >= triggerBounds.y + triggerBounds.height, description);
          const path = copyActions.getByRole("button", { name: pathLabel, exact: true });
          const id = copyActions.getByRole("button", { name: idLabel, exact: true });
          const resume = copyActions.getByRole("button", { name: resumeLabel, exact: true });
          await expect(path).toBeVisible();
          const icons = await Promise.all([path, id, resume].map(button => button.locator("path").getAttribute("d")));
          assert.equal(new Set(icons).size, 3, description);
          if (screenshots && [1024, 390].includes(width)) await page.screenshot({ path: resolve(screenshots, "session-details-" + language + "-" + width + ".png"), clip: { x: 0, y: 0, width, height: 640 } });
          if (width <= 1300) {
            await id.click();
            await expect(dialog).toBeVisible();
            assert.equal(await page.evaluate(() => window.layoutCopies.at(-1)), "child");
          }
          await page.keyboard.press("Escape");
          await expect(dialog).toHaveCount(0);
          await expect(more).toBeFocused();
          await ring.click();
          await expect(dialog.locator(".details-heading h2")).toBeFocused();
          await dialog.locator(".header-icon-button").click();
          await expect(ring).toBeFocused();
          await more.click();
          await page.locator(".brand-mark").click();
          await expect(dialog).toHaveCount(0);
          await expect(more).toBeFocused();
        }
        for (const hash of ["#/system/status", "#/new", "#/"]) {
          await page.goto(url + "/" + hash);
          await expect(page.locator(".top-spacer")).toBeEmpty();
          await expect(page.locator(".session-header .header-actions")).toHaveCount(0);
        }
      } finally { await context.close(); }
    }
  } finally {
    await browser?.close();
    await server.close();
    store.close();
  }
});

test("double-click reveals hidden sessions and session tabs reorder by drag and keyboard", { timeout: 60000 }, async t => {
  const machine = "tabs-reveal";
  const peerName = "tabs-peer";
  const cwd = "C:/Users/test/AppData/Local/Temp/reveal";
  const directoryKey = `directory:${JSON.stringify([machine, cwd.toLowerCase()])}`;
  const bucketKey = `directory-bucket:${JSON.stringify([machine, "temporary"])}`;
  const store = new HubStore(":memory:", []);
  const peerStore = new HubStore(":memory:", []);
  const peerServer = new HubHttpServer(peerStore, { machine: peerName, machineLabel: peerName, port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  let server;
  t.after(async () => { await server?.close(); await peerServer.close(); store.close(); peerStore.close(); });
  const peer = await peerServer.listen();
  peerStore.upsertSession({ sessionId: `${peerName}:codex:peer`, machine: peerName, kind: "codex", nativeId: "peer", title: "Peer session", cwd: "D:/peer", status: "running", updatedAt: new Date().toISOString(), capabilities: { liveDelta: false, status: true, control: false } });
  server = new HubHttpServer(store, { machine, port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [{ name: peerName, url: `http://127.0.0.1:${peer.port}`, token: "tabs-test" }], webRoot: resolve("dist") });
  const old = new Date(Date.now() - 30 * 86400_000).toISOString();
  const base = { machine, kind: "codex", cwd, status: "idle", updatedAt: old, lastPromptAt: old, capabilities: { liveDelta: false, status: true, control: false } };
  const parent = { ...base, sessionId: `${machine}:codex:parent`, nativeId: "parent", title: "Archive parent" };
  const child = { ...base, sessionId: `${machine}:codex:target`, nativeId: "target", title: "Target session", parentSessionId: parent.sessionId };
  const observer = { ...base, sessionId: `${machine}:codex:observer`, nativeId: "observer", title: "Observer session", cwd: "D:/work/current", status: "running", updatedAt: new Date().toISOString(), lastPromptAt: new Date().toISOString() };
  const extra = { ...observer, sessionId: `${machine}:codex:extra`, nativeId: "extra", title: "Extra session" };
  store.upsertSession(parent);
  store.upsertSession(child);
  store.upsertSession(observer);
  store.upsertSession(extra);
  for (let index = 0; index < 5; index++) {
    const at = new Date(Date.now() - (29 - index) * 86400_000).toISOString();
    store.upsertSession({ ...base, sessionId: `${machine}:codex:archive-${index}`, nativeId: `archive-${index}`, title: `Archive ${index}`, updatedAt: at, lastPromptAt: at });
  }
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const preferences = {
    sessionTabs: [observer, child, extra],
    settingsTab: true,
    sessionFilter: "active",
    sessionKindFilter: "agy",
    statusFilters: ["error"],
    machineFilter: peerName,
    groups: { [machine]: true, [bucketKey]: true, [directoryKey]: true },
    hiddenDirectories: [directoryKey],
    expandedDirectories: { [directoryKey]: false },
    expandedDelegations: { [parent.sessionId]: false },
    foldedActiveDelegations: { [parent.sessionId]: true },
  };
  await context.addInitScript(values => {
    if (!localStorage.getItem("hub.sessionTabs")) {
      for (const [key, value] of Object.entries(values)) localStorage.setItem(`hub.${key}`, JSON.stringify(value));
    }
  }, preferences);
  const row = session => page.locator(`[data-session="${session.sessionId}"]`);
  const tab = session => page.locator(`[data-tab-session="${session.sessionId}"] .session-tab`);
  const tabOrder = () => page.locator(".session-tab-item").evaluateAll(items => items.map(item => item.dataset.tabSession));
  try {
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(observer.sessionId)}`);
    await expect(tab(child)).toBeVisible();
    await expect(row(child)).toHaveCount(0);
    await page.locator(".sidebar-search input").fill("no matching session");
    await tab(child).dispatchEvent("dblclick", { bubbles: true });
    await expect(row(child)).toBeVisible();
    await expect(page.locator(`.directory-hidden [data-session="${child.sessionId}"]`)).toBeVisible();
    await expect(page.locator(".delegated-child").locator(`[data-session="${child.sessionId}"]`)).toBeVisible();
    await expect(page.locator(`[data-session="${parent.sessionId}"]`).locator("..").locator(".delegation-toggle")).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".session-entry.reveal-flash").locator(`[data-session="${child.sessionId}"]`)).toBeVisible();
    await expect(page.locator(".sidebar-search input")).toHaveValue("");
    await expect(page.locator(".kind-filter-trigger")).toHaveAttribute("aria-label", /All agents/);
    await expect(page.locator(".machine-tabs button[title='All machines']")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".counter-error .counter-filter")).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".sidebar-heading .segmented button").nth(1)).toHaveAttribute("aria-pressed", "true");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("hub.machineFilter"))), "");
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("hub.groups"))), { [machine]: false, [bucketKey]: false, [directoryKey]: false });
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("hub.expandedDirectories"))), { [directoryKey]: true });
    assert.equal(await page.locator(".session-tab-item").last().getAttribute("data-tab-session"), "settings");

    const current = new Date().toISOString();
    store.upsertSession({ ...parent, status: "running", updatedAt: current, lastPromptAt: current });
    store.upsertSession({ ...child, status: "running", updatedAt: current, lastPromptAt: current });
    await expect(row(parent).locator(".status-dot.status-running")).toBeVisible();
    await page.locator(".counter-running .counter-filter").click();
    const delegation = row(parent).locator("..").locator(".delegation-toggle");
    await expect(delegation).toHaveAttribute("aria-expanded", "false");
    await expect(row(child)).toHaveCount(0);
    assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem("hub.expandedDelegations"))[id], parent.sessionId), true);
    assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem("hub.foldedActiveDelegations"))[id], parent.sessionId), true);
    await tab(child).dblclick();
    await expect(row(child)).toBeVisible();
    await expect(delegation).toHaveAttribute("aria-expanded", "true");
    assert.equal(await page.evaluate(id => JSON.parse(localStorage.getItem("hub.foldedActiveDelegations"))[id], parent.sessionId), false);
    await expect(page.locator(".counter-running .counter-filter")).toHaveAttribute("aria-pressed", "true");
    await delegation.click();
    await expect(row(child)).toHaveCount(0);
    await expect(delegation).toHaveAttribute("aria-expanded", "false");
    await tab(child).dblclick();
    await expect(row(child)).toBeVisible();

    await tab(child).focus();
    await page.keyboard.press("Control+Shift+ArrowRight");
    assert.deepEqual(await tabOrder(), [observer.sessionId, extra.sessionId, child.sessionId, "settings"]);
    await page.locator(`[data-tab-session="${extra.sessionId}"]`).dragTo(page.locator(`[data-tab-session="${observer.sessionId}"]`), { targetPosition: { x: 1, y: 1 } });
    assert.deepEqual(await tabOrder(), [extra.sessionId, observer.sessionId, child.sessionId, "settings"]);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("hub.sessionTabs")).map(tab => tab.sessionId)), [extra.sessionId, observer.sessionId, child.sessionId]);
    await page.reload();
    assert.deepEqual(await tabOrder(), [extra.sessionId, observer.sessionId, child.sessionId, "settings"]);

    await page.locator(".sidebar-search input").fill("remain filtered");
    await page.locator(`[data-tab-session="${child.sessionId}"] .tab-close`).dispatchEvent("dblclick", { bubbles: true });
    await expect(page.locator(".sidebar-search input")).toHaveValue("remain filtered");
    await page.setViewportSize({ width: 390, height: 780 });
    await tab(child).dblclick();
    await expect(page.locator(".session-sidebar")).not.toHaveClass(/has-selection/);
    await expect(row(child)).toBeVisible();
    assert.equal(await row(child).evaluate(element => element === document.activeElement), true);
  } finally {
    await context.close();
    await browser.close();
  }
});
