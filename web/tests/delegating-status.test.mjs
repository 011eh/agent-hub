import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

for (const [locale, label, reducedMotion, colorScheme] of [
  ["en-US", "Completed · subsessions running", "no-preference", "light"],
  ["zh-CN", "已完成 · 子会话运行中", "reduce", "dark"],
]) test(`completed parent waits for active descendants in rows, header tabs and recents (${locale})`, { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const at = new Date(Date.now() - 60_000).toISOString();
  const parent = {
    sessionId: "test:codex:parent", machine: "test", nativeId: "parent", kind: "codex", title: "Parent work",
    cwd: "D:/parent", updatedAt: at, lastPromptAt: at, status: "idle", stale: false,
    lastTurnMarker: "completed", lastTurnMarkerAt: at, capabilities: { liveDelta: false, status: true, control: false },
  };
  const child = { ...parent, kind: "claude", sessionId: "test:claude:child", nativeId: "child", title: "Child", cwd: "D:/child", parentSessionId: parent.sessionId };
  const leaf = { ...child, sessionId: "test:claude:leaf", nativeId: "leaf", title: "Leaf", parentSessionId: child.sessionId, status: "running" };
  for (const session of [parent, child, leaf]) store.upsertSession(session);
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale, reducedMotion, colorScheme, viewport: { width: 1440, height: 900 } });
  await page.addInitScript(tabs => {
    localStorage.setItem("hub.sessionTabs", JSON.stringify(tabs));
    localStorage.setItem("hub.sessionFilter", JSON.stringify("all"));
    // The active grandchild is outside the sidebar filter and the recent directory.
    localStorage.setItem("hub.sessionKindFilter", JSON.stringify("codex"));
  }, [parent, leaf]);
  await page.goto(`http://127.0.0.1:${port}/#/new?cwd=${encodeURIComponent(parent.cwd)}&kind=codex`);
  const row = page.locator(`[data-session="${parent.sessionId}"]`);
  const entry = row.locator("..");
  const tab = page.locator(`.session-header [data-tab-session="${parent.sessionId}"] .session-tab`);
  const leafTab = page.locator(`[data-tab-session="${leaf.sessionId}"] .session-tab`);
  const recent = page.locator(".new-conversation-recents button").filter({ hasText: parent.title });
  const dot = row.locator(":scope > .status-dot");
  const geometry = () => page.locator(".session-row .row-title, .session-tab .tab-title").evaluateAll(nodes =>
    nodes.map(node => [node.offsetLeft, node.offsetHeight]));
  await expect(dot).toHaveClass(/status-delegating/);
  await expect(page.locator(".connection.connected")).toBeVisible();
  for (const target of [row, tab, recent]) {
    const icon = target.getByRole("img", { name: label, exact: true });
    await expect(icon).toBeVisible();
    await expect(icon).toHaveAttribute("title", label);
    if (target !== recent) {
      await expect(target).toHaveAccessibleName(new RegExp(label));
      await expect(target).toHaveAttribute("title", new RegExp(label));
    }
  }
  const before = await geometry();
  await expect(dot).toHaveCSS("width", "8px");
  await expect(dot.locator("svg")).toHaveCSS("width", "16px");
  const orbit = dot.locator(".delegating-orbit");
  if (reducedMotion === "reduce") {
    await expect(orbit).toHaveCSS("animation-name", "none");
    const center = await dot.boundingBox();
    const point = await orbit.boundingBox();
    assert.ok(point.x + point.width / 2 > center.x + center.width / 2 && point.y + point.height / 2 < center.y + center.height / 2);
  } else {
    await expect(orbit).toHaveCSS("animation-duration", "1.6s");
    await expect(orbit).toHaveCSS("animation-timing-function", "linear");
    await expect(orbit).toHaveCSS("animation-iteration-count", "infinite");
  }

  for (const status of ["error", "waiting_approval", "running"]) {
    store.upsertSession({ ...parent, status });
    await expect(dot).toHaveClass(`status-dot status-${status}`);
    await expect(tab.locator(`.status-${status}`)).toBeVisible();
  }
  store.upsertSession({ ...parent, stale: true });
  await expect(dot).toHaveClass(/status-unknown/);
  store.upsertSession(parent);
  await expect(dot).toHaveClass(/status-delegating/);
  await expect(entry).not.toHaveClass(/completion-wave/);
  store.upsertSession({ ...leaf, status: "waiting_approval" });
  await expect(leafTab.locator(".status-waiting_approval")).toBeVisible();
  await expect(dot.locator(".completion-ring")).toHaveCSS("fill-opacity", "0");
  await dot.locator(".completion-ring").evaluate(ring => {
    window.ring = ring;
    window.filled = false;
    ring.addEventListener("transitionend", event => {
      if (event.propertyName === "fill-opacity") window.filled = event.elapsedTime;
    });
  });
  store.upsertSession({ ...leaf, status: "idle" });
  await expect(entry).toHaveClass(/completion-wave/);
  for (const target of [row, tab, recent]) await expect(target.locator(".status-completed")).toBeVisible();
  const ring = dot.locator(".completion-ring");
  await expect(ring).toHaveCSS("fill-opacity", "1");
  assert.equal(await ring.evaluate(element => element === window.ring), true);
  await expect.poll(() => page.evaluate(() => window.filled)).toBe(reducedMotion === "reduce" ? false : 0.3);
  assert.deepEqual(await geometry(), before);
  await row.click();
  await expect(dot).toHaveClass(/status-idle/);
  await expect(dot).toBeHidden();

  // Open a new completion while delegation is active, then leave before the child stops.
  await leafTab.click();
  store.upsertSession(leaf);
  const next = new Date().toISOString();
  store.upsertSession({ ...parent, updatedAt: next, lastPromptAt: next, lastTurnMarkerAt: next });
  await expect(tab.locator(".status-delegating")).toBeVisible();
  await tab.click();
  await expect.poll(() => page.evaluate(at => Object.keys(localStorage).some(key =>
    key.startsWith("hub.seenCompletions.") && localStorage.getItem(key) === at), next)).toBe(true);
  await leafTab.click();
  await expect(leafTab).toHaveAttribute("aria-selected", "true");
  store.upsertSession({ ...leaf, stale: true });
  await expect(dot).toHaveClass(/status-idle/);
  await expect(entry).not.toHaveClass(/completion-wave/);
  await expect(tab.locator(".status-idle")).toBeHidden();
});
