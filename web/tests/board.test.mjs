import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

test("Running counts every executing session, shows an idle parent for its running worker and drops a selected root on completion", { timeout: 30000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100,
    fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const at = new Date().toISOString();
  const session = (id, extra = {}) => ({ machine: "test", kind: "codex", sessionId: "test:codex:" + id, nativeId: id,
    title: id, cwd: "D:/project", status: "running", updatedAt: at, lastPromptAt: at,
    capabilities: { status: true, control: false, liveDelta: false }, ...extra });
  const live = Array.from({ length: 5 }, (_, i) => session("live-" + i));
  for (const item of [...live, session("inactive", { stale: true, staleReason: "inactive", status: "unknown" }),
    session("stale-running", { stale: true, staleReason: "inactive" }),
    session("spinning", { stale: true, staleReason: "spinning" }),
    session("delegating", { status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at }),
    session("worker", { parentSessionId: "test:codex:delegating" }), session("error", { status: "error" })]) store.upsertSession(item);
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US", reducedMotion: "reduce", viewport: { width: 1440, height: 900 } });
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(live[0].sessionId)}`);
  const running = page.locator(".counter-running");
  const ids = live.map(item => item.sessionId);
  const delegating = "test:codex:delegating", worker = "test:codex:worker";
  await expect(running.locator("b")).toHaveText("6");
  await running.locator("button").click();
  const roots = page.locator(".session-sidebar [data-session]");
  await expect.poll(() => roots.evaluateAll(rows => rows.map(row => row.dataset.session).sort())).toEqual([...ids, delegating, worker].sort());
  const bounds = () => page.locator(".counters, .counter-filter, .view-switch").evaluateAll(elements =>
    elements.map(el => { const { x, y, width, height } = el.getBoundingClientRect(); return { x, y, width, height }; }));
  const toggle = page.locator(".view-switch button");
  await expect(page.locator(".top-spacer .header-actions")).toBeVisible();
  const before = await bounds();
  await toggle.last().click();
  await expect(page.locator(".board-grid")).toBeVisible();
  assert.deepEqual(await bounds(), before, "removing the conversation actions must not move the switch");
  await running.locator("button").click();
  const grid = page.locator(".board-grid [data-card-id]");
  await expect.poll(() => grid.evaluateAll(cards => cards.map(card => card.dataset.cardId).sort())).toEqual([...ids, delegating, worker].sort());
  await grid.first().click();
  store.upsertSession({ ...live[0], status: "idle" });
  await expect(running.locator("b")).toHaveText("5");
  await expect(grid).toHaveCount(6);
  await toggle.first().click();
  await expect(roots).toHaveCount(6);
});

test("board routing, keyboard, attention, paging, search and shared unread state", { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100,
    fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const sessions = Array.from({ length: 26 }, (_, i) => {
    const at = new Date(Date.now() - (i + 1) * 61000).toISOString();
    return {
      machine: "test", kind: "codex", sessionId: "test:codex:" + i, nativeId: String(i), cwd: "D:/project",
      title: ["Build plugin", "Review rollout", "Index files", "Test reports"][i] ?? "Task " + i,
      status: i === 0 ? "running" : i === 25 ? "error" : "idle", updatedAt: at, lastPromptAt: at,
      ...(i === 1 || i === 3 ? { lastTurnMarker: "completed", lastTurnMarkerAt: at } : {}),
      capabilities: { status: true, control: false, liveDelta: false },
    };
  });
  const child = { ...sessions[0], sessionId: "test:codex:child", parentSessionId: sessions[1].sessionId,
    nativeId: "child", title: "Review worker", status: "waiting_approval" };
  for (const session of [...sessions, child]) store.upsertSession(session);
  store.append({ sessionId: sessions[3].sessionId, seq: 1, ts: sessions[3].updatedAt,
    type: "message", role: "assistant", text: "All **checks** passed." });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
  const errors = [], requests = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => { if (request.url().includes("events?tail=1&limit=40")) requests.push(request.url()); });
  const base = "http://127.0.0.1:" + port + "/";
  await page.goto(base + "#/");
  const card = i => page.locator(`[data-card-id="${sessions[i].sessionId}"]`);
  const grid = page.locator(".board-grid");
  await page.locator(".view-switch button").last().click();
  await expect(page).toHaveURL(base + "#/board");
  await expect(page.locator(".session-sidebar")).toBeHidden();
  // The first page fills the viewport instead of a fixed 24. Finished failures page like history
  // and stay reachable from "Needs you".
  const firstPage = await grid.locator("[data-card-id]").count();
  assert.ok(firstPage >= 6 && firstPage < 26, "first page " + firstPage);
  await expect(card(0)).toBeVisible();
  await expect(card(3)).toContainText("All checks passed.");
  await expect(card(1)).toHaveAttribute("data-state", "delegating");
  await expect(card(1)).toContainText("Review worker");
  assert.ok(requests.length > 0 && requests.length < 24);
  assert.equal(await page.evaluate(() => localStorage.getItem("hub.view")), '"board"');
  await expect(page.locator(".counter-running b")).toHaveText("1");
  await expect(page.locator(".board-attention button")).toHaveCount(2);
  await page.locator(".board-layout-trigger").click();
  await page.locator('.board-layout-grid [data-cell="3-2"]').click();
  await card(0).press("ArrowRight");
  await expect(card(1)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(card(4)).toBeFocused(); // three columns: one screen is three by two cards
  await page.keyboard.press("/");
  await expect(page.locator(".board-search input")).toBeFocused();
  await page.keyboard.type("rollout");
  await expect(grid.locator("[data-card-id]")).toHaveCount(1);
  await page.locator(".board-attention button").filter({ hasText: "Task 25" }).click();
  await expect(card(25)).toBeFocused();
  await expect(card(25)).toBeInViewport();
  await expect(page.locator(".board-dock-target")).toContainText("Task 25");
  await page.keyboard.press("Escape");
  await page.locator(".counter-running button").click();
  await expect(grid.locator("[data-card-id]")).toHaveCount(1);
  await expect(card(0)).toBeVisible();
  await page.locator(".board-filters:not(.board-scope) button").click();
  await expect(grid.locator("[data-card-id]")).toHaveCount(1);
  await card(3).press("Space");
  await expect(page.locator(".board-panel")).toBeVisible();
  await expect(card(3)).not.toHaveClass(/is-unread/);
  await page.keyboard.press("Escape");
  await expect(card(3)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(grid.locator("[data-card-id]")).toHaveCount(0);
  store.upsertSession({ ...child, status: "idle" });
  await expect(card(1)).toHaveClass(/is-unread/);
  await page.locator(".board-sidebar-button").click();
  await expect(page.locator(".session-sidebar")).toBeVisible();
  await expect(page.locator('[data-session="test:codex:1"] .status-completed')).toBeVisible();
  await card(1).getByRole("button", { name: "Mark as read" }).click();
  await expect(page.locator('[data-session="test:codex:1"] .status-completed')).toHaveCount(0);
  await page.locator(".view-switch button").first().click();
  await expect(grid).toHaveCount(0);
  await page.goBack();
  await expect(grid).toBeVisible();
  await page.reload();
  await expect(grid).toBeVisible();
  await expect(card(3)).not.toHaveClass(/is-unread/);
  while (await page.locator(".board-more").count()) await page.locator(".board-more").click();
  await expect(grid.locator("[data-card-id]")).toHaveCount(26);
  await page.setViewportSize({ width: 390, height: 820 });
  await expect.poll(() => grid.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  const controls = () => page.locator(".top-bar").evaluate(bar => {
    const bounds = [...bar.querySelectorAll(".counters, .counter-filter, .view-switch")].map(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    });
    return { bounds, fits: bar.scrollWidth <= bar.clientWidth };
  });
  for (const width of [380, 390, 430, 560, 720, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 820 });
    const cards = await controls();
    const [filters, ...buttons] = cards.bounds;
    assert.ok(filters.width > 0 && buttons.at(-1).x > filters.x + filters.width, String(width));
    assert.ok(cards.fits, String(width));
    await page.locator(".view-switch button").first().click();
    await expect(grid).toHaveCount(0);
    assert.deepEqual(await controls(), cards, String(width));
    await page.locator(".view-switch button").last().click();
    await expect(grid).toBeVisible();
    assert.deepEqual(await controls(), cards, String(width));
  }
  await page.goto(base);
  await expect(page).toHaveURL(base + "#/board");
  assert.deepEqual(errors, []);
});

test("older attention is listed on request and its chip reveals a paged-out card", { timeout: 30000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100,
    fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const session = (id, hours, extra = {}) => {
    const at = new Date(Date.now() - hours * 3600_000).toISOString();
    return { machine: "test", kind: "codex", sessionId: "test:codex:" + id, nativeId: id, title: id, cwd: "D:/project",
      status: "idle", updatedAt: at, lastPromptAt: at, capabilities: { status: true, control: false, liveDelta: false }, ...extra };
  };
  for (let i = 0; i < 14; i++) store.upsertSession(session("task-" + i, i / 60));
  store.upsertSession(session("results", 30));
  store.setUncollectedCodexResults("test:codex:results", [{ job: "job", code: 0, finished: Date.now() - 30 * 3600_000 }]);
  store.upsertSession(session("failed", 2, { status: "error" }));
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US", reducedMotion: "reduce", viewport: { width: 1440, height: 900 } });
  await page.goto(`http://127.0.0.1:${port}/#/board`);
  await page.locator(".board-scope button").last().click();
  const chips = page.locator(".board-attention button:not(.board-older)");
  const older = page.locator(".board-older");
  const results = page.locator('[data-card-id="test:codex:results"]');
  await expect(older).toHaveText("1 older");
  await expect(chips).toHaveCount(1);
  await expect(results).toHaveCount(0);
  await older.click();
  await expect(chips.locator("span:not(.status-dot)")).toHaveText(["failed", "results"]);
  await chips.last().click();
  await expect(results).toBeFocused();
  await expect(results).toBeInViewport();
  await older.click();
  await expect(chips).toHaveCount(1);
});

test("needs-you chips stay on one line and the rest open from a keyboard accessible +N list", { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100,
    fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const add = (id, minutes, extra) => {
    const at = new Date(Date.now() - minutes * 60_000).toISOString();
    store.upsertSession({ machine: "test", kind: "codex", sessionId: "test:codex:" + id, nativeId: id, title: id, cwd: "D:/project",
      status: "error", updatedAt: at, lastPromptAt: at, capabilities: { status: true, control: false, liveDelta: false }, ...extra });
  };
  const names = Array.from({ length: 12 }, (_, i) => "failed-session-" + i);
  names.forEach((name, i) => add(name, i + 1));
  add("old-failure", 30 * 60);
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US", reducedMotion: "reduce", viewport: { width: 1440, height: 900 } });
  await page.goto(`http://127.0.0.1:${port}/#/board`);
  await page.locator(".board-scope button").last().click();
  const row = page.locator(".board-attention-row");
  const shown = row.locator("button[data-chip]:not(.is-overflow)");
  const more = page.locator(".board-attention-more");
  const older = page.locator(".board-older");
  const menu = page.getByRole("menu", { name: "Needs you" });
  const items = menu.getByRole("menuitem");
  // Every visible control sits inside the row and on the same line.
  const oneLine = () => row.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    const boxes = [...node.children].filter(child => getComputedStyle(child).visibility !== "hidden").map(child => child.getBoundingClientRect());
    const middle = box => (box.top + box.bottom) / 2;
    return boxes.every(box => box.left >= bounds.left - .5 && box.right <= bounds.right + .5 && Math.abs(middle(box) - middle(boxes[0])) < 2);
  });
  for (const width of [1440, 720, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(oneLine, String(width)).toBe(true);
    await expect.poll(async () => await shown.count() + Number((await more.textContent()).slice(1)), String(width)).toBe(12);
    await expect(older).toBeInViewport({ ratio: 1 });
  }
  // The visible chips and the list together keep the urgency order.
  const listed = async () => {
    await more.click();
    const all = [...await shown.locator("span:not(.status-dot)").allTextContents(), ...await items.locator("span:not(.status-dot)").allTextContents()];
    await page.keyboard.press("Escape");
    return all;
  };
  assert.deepEqual(await listed(), names);
  await more.press("Enter");
  await expect(items.first()).toBeFocused();
  await expect(menu).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowUp");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(more).toBeFocused();
  await more.press("Enter");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(page.locator('[data-card-id="test:codex:failed-session-11"]')).toBeFocused();
  await older.click();
  await more.click();
  await expect(items.last()).toContainText("old-failure");
});
