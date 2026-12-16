import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

for (const reducedMotion of ["reduce", "no-preference"]) test(`status, value updates and tab exits (motion: ${reducedMotion})`, { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "motion", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const now = new Date().toISOString();
  const session = {
    sessionId: "motion:codex:primary", nativeId: "primary", machine: "motion", kind: "codex",
    title: "Motion primary", cwd: "D:/motion", status: "error", updatedAt: now,
    capabilities: { liveDelta: true, status: true, control: false },
    context: { used: 40, window: 100, updatedAt: now },
  };
  store.upsertSession(session);
  store.upsertSession({ ...session, sessionId: "motion:codex:other", nativeId: "other", title: "Motion other", status: "idle" });
  store.upsertSession({ ...session, sessionId: "motion:codex:third", nativeId: "third", title: "Motion third", status: "idle" });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1200, height: 850 }, reducedMotion });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); await server.close(); store.close(); });
  await page.addInitScript(() => {
    window.statusShakes = [];
    window.valueTransitions = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      if (this.matches(".status-dot")) window.statusShakes.push({ classes: this.className, duration: options.duration, frames });
      return animate.call(this, frames, options);
    };
    document.addEventListener("transitionrun", event => {
      if (event.target.matches(".context-ring-value, .quota-track > span")) window.valueTransitions.push(event.propertyName);
    });
  });
  let remaining = 68;
  await page.route("**/api/limits", route => route.fulfill({ json: [{ machine: "motion", kind: "codex", updatedAt: now, primary: { usedPercent: 100 - remaining, windowMinutes: 300 } }] }));
  const row = page.locator(`[data-session="${session.sessionId}"]`);
  const dot = row.locator(":scope > .status-dot");
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(session.sessionId)}`);
  await expect(dot).toHaveClass(/status-error/);
  const ring = page.locator(".top-spacer .context-ring-value");
  await ring.waitFor();
  assert.equal(await page.evaluate(() => window.statusShakes.length), 0, "initial error is still");
  assert.deepEqual(await page.evaluate(() => window.valueTransitions), [], "initial context value has no entrance transition");
  assert.equal(await dot.evaluate(element => getComputedStyle(element).transitionProperty), "color, background-color");
  assert.equal(await dot.evaluate(element => getComputedStyle(element).transitionDuration), reducedMotion === "reduce" ? "0.16s" : "0.16s, 0.16s");

  for (const status of ["running", "waiting_approval", "error"]) {
    store.upsertSession({ ...session, status });
    await expect(dot).toHaveClass(new RegExp(`status-${status}`));
  }
  await expect.poll(() => page.evaluate(() => window.statusShakes.length)).toBe(reducedMotion === "reduce" ? 0 : 4);
  const shakes = await page.evaluate(() => window.statusShakes);
  assert.ok(shakes.every(shake => shake.duration <= 220 && shake.frames.every(frame => Object.keys(frame).every(key => key === "transform"))));
  store.upsertSession({ ...session, title: "Motion primary updated" });
  await expect(row.locator(".row-title")).toHaveText("Motion primary updated");
  assert.equal(await page.evaluate(() => window.statusShakes.length), shakes.length, "unchanged status does not shake again");
  await page.locator(".sidebar-search input").fill("no-such-session");
  await expect(row).toHaveCount(0);
  await page.locator(".sidebar-search input").fill("");
  await expect(dot).toHaveClass(/status-error/);
  assert.equal(await page.evaluate(() => window.statusShakes.length), shakes.length, "remounting an error does not shake");

  await ring.evaluate(element => {
    window.ringNode = element;
    window.valueTransitions = [];
  });
  store.upsertSession({ ...session, context: { ...session.context, used: 80 } });
  await expect(page.locator(".top-spacer .context-label")).toHaveText(/80%/);
  assert.equal(await ring.evaluate(element => element === window.ringNode), true);
  if (reducedMotion === "reduce") {
    assert.equal(await ring.evaluate(element => getComputedStyle(element).transitionDuration), "0s");
  } else {
    await expect.poll(() => page.evaluate(() => window.valueTransitions.includes("stroke-dashoffset"))).toBe(true);
    assert.equal(await ring.evaluate(element => getComputedStyle(element).transitionDuration), "0.18s, 0.18s");
  }
  await expect.poll(() => ring.evaluate(element => Math.abs(parseFloat(getComputedStyle(element).strokeDashoffset) - Number(element.getAttribute("stroke-dashoffset"))))).toBeLessThan(0.01);

  await page.locator('.top-spacer .header-icon-button[aria-controls="session-details"]').click();
  const quota = page.locator(".session-details-panel .quota-track > span").first();
  await quota.waitFor();
  assert.equal(await quota.evaluate(element => element.getAnimations().length), 0, "initial quota has no growth animation");
  remaining = 22;
  await page.evaluate(() => { window.valueTransitions = []; document.dispatchEvent(new Event("visibilitychange")); });
  await expect(quota.locator("..")).toHaveAttribute("aria-valuenow", "22");
  if (reducedMotion === "reduce") {
    assert.equal(await quota.evaluate(element => getComputedStyle(element).transitionDuration), "0s");
  } else {
    await expect.poll(() => page.evaluate(() => window.valueTransitions.includes("transform"))).toBe(true);
    assert.equal(await quota.evaluate(element => getComputedStyle(element).transitionDuration), "0.18s, 0.16s");
  }
  await page.keyboard.press("Escape");

  await page.locator('[data-session="motion:codex:other"]').click();
  const tab = page.locator(`[data-tab-session="${session.sessionId}"]`);
  await page.evaluate(id => {
    window.tabExit = [];
    document.addEventListener("animationstart", event => {
      if (event.animationName !== "motion-tab-out") return;
      const item = event.target;
      const animation = item.getAnimations().find(animation => animation.animationName === "motion-tab-out");
      window.tabExit.push({ id: item.dataset.tabSession, connected: item.isConnected, inert: item.inert, duration: animation.effect.getTiming().duration });
    });
    document.querySelector(`[data-tab-session="${CSS.escape(id)}"] .tab-close`).click();
  }, session.sessionId);
  await expect(tab).toHaveCount(0);
  const exit = await page.evaluate(() => window.tabExit);
  assert.deepEqual(exit, reducedMotion === "reduce" ? [] : [{ id: session.sessionId, connected: true, inert: true, duration: 160 }]);
  assert.equal(await page.evaluate(id => localStorage.getItem("hub.sessionTabs").includes(id), session.sessionId), false);
  await expect(page.locator(".session-tab.selected .tab-title")).toHaveText("Motion other");

  if (reducedMotion === "no-preference") {
    await row.click();
    await page.locator('[data-session="motion:codex:third"]').click();
    await row.click();
    // Finish adjacent exits together when the preference changes mid-animation.
    await page.evaluate(() => {
      for (const id of ["motion:codex:primary", "motion:codex:other"]) {
        document.querySelector(`[data-tab-session="${CSS.escape(id)}"] .tab-close`).click();
      }
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(page.locator(".session-tab-item")).toHaveCount(1);
    await expect(page.locator(".session-tab.selected .tab-title")).toHaveText("Motion third");
    assert.match(page.url(), /motion%3Acodex%3Athird/);
  }
});
