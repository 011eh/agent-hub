import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { machineTabLayout } from "../src/machineTabLayout.ts";

async function hub(machine, extra = {}) {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine, port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist"), ...extra });
  const { port } = await server.listen();
  return { store, server, url: `http://127.0.0.1:${port}`, async close() { await server.close(); store.close(); } };
}

const session = (machine, nativeId, title, status = "idle") => ({
  sessionId: `${machine}:codex:${nativeId}`, machine, kind: "codex", nativeId, title, cwd: "D:/work/project", status,
  updatedAt: new Date().toISOString(), lastPromptAt: new Date().toISOString(), capabilities: { liveDelta: false, status: true, control: false },
});

test("machine tabs filter the sidebar, headings use the configured color and rows copy the native ID", { timeout: 90000 }, async () => {
  const remote = await hub("remote-node", { machineLabel: "Remote workstation" });
  remote.server.hub.setDevice({ os: "windows", device: "portable" });
  const local = await hub("desktop-a", { machineColor: "teal", peers: [{ name: "remote-node", url: remote.url, token: "test" }] });
  remote.store.upsertSession(session("remote-node", "r1", "Remote one", "running"));
  local.store.upsertSession(session("desktop-a", "l1", "Local one"));
  const endpoint = process.env.HUB_BROWSER_CDP;
  const browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const errors = [];
  try {
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1366, height: 900 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: local.url });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    const row = id => page.locator(`[data-session="${id}"]`);
    await page.goto(local.url);
    await row("remote-node:codex:r1").waitFor();
    await row("desktop-a:codex:l1").waitFor();

    const tabs = page.locator(".machine-tabs .machine-tab");
    await expect(tabs.nth(0)).toHaveText(/^全部1$/);
    await expect(tabs.nth(1)).toHaveText(hostname());
    await expect(tabs.nth(1)).toHaveAttribute("title", hostname());
    await expect(tabs.nth(2)).toHaveText(/^Remote workstation1$/);
    const heading = page.locator(".machine-heading").filter({ hasText: hostname() });
    await expect(heading.locator("strong")).toHaveText(hostname());
    await expect(heading.locator("small")).toHaveCount(0);
    const remoteHeading = page.locator(".machine-heading").filter({ hasText: "Remote workstation" });
    await expect(remoteHeading.locator("small")).toHaveCount(0);
    await expect(tabs.nth(2)).toHaveAttribute("title", "Remote workstation");
    const colors = await heading.evaluate(element => [getComputedStyle(element.querySelector(".machine-icon")).color, (() => {
      const probe = document.createElement("span"); probe.style.color = "var(--machine-teal)"; document.body.append(probe);
      const value = getComputedStyle(probe).color; probe.remove(); return value;
    })()]);
    assert.equal(colors[0], colors[1], "local heading icon uses the configured color");

    await tabs.filter({ hasText: "Remote workstation" }).click();
    await row("desktop-a:codex:l1").waitFor({ state: "detached" });
    assert.equal(await page.locator(".machine-heading").count(), 0);
    await page.reload();
    await row("remote-node:codex:r1").waitFor();
    assert.equal(await row("desktop-a:codex:l1").count(), 0);
    await expect(tabs.filter({ hasText: "Remote workstation" })).toHaveAttribute("aria-pressed", "true");
    await tabs.filter({ has: page.locator(".machine-icon") }).first().click();
    await row("desktop-a:codex:l1").waitFor();
    assert.equal(await page.locator(".machine-heading").count(), 2);

    // Narrow names retain their full accessible name and tooltip, and collapse only below the readable minimum.
    const bar = page.locator(".machine-tabs");
    await page.locator(".session-sidebar").evaluate(element => element.style.setProperty("--sidebar-width", "240px"));
    await expect.poll(() => bar.locator("[data-icon-only]").count()).toBeGreaterThanOrEqual(1);
    const fit = await bar.evaluate(element => element.scrollWidth <= element.clientWidth);
    assert.equal(fit, true, "tabs fit the narrow sidebar");
    await expect(tabs.filter({ hasText: "Remote workstation" })).toHaveAttribute("title", /Remote workstation/);
    await page.locator(".session-sidebar").evaluate(element => element.style.setProperty("--sidebar-width", "480px"));
    await expect(bar.locator("[data-icon-only]")).toHaveCount(0);

    // One 32px line; copy replaces the time on hover.
    const entry = page.locator(".session-entry").filter({ has: row("desktop-a:codex:l1") });
    assert.equal(Math.round((await row("desktop-a:codex:l1").boundingBox()).height), 32);
    const copy = entry.getByRole("button", { name: "复制会话 ID · Local one", exact: true });
    await expect(copy).toHaveCSS("opacity", "0");
    await entry.hover();
    await expect(copy).toHaveCSS("opacity", "1");
    await expect(entry.locator("time")).toHaveCSS("visibility", "hidden");
    await copy.click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "l1");

    // Touch screens have no hover: a ⋯ menu next to the time holds the same actions.
    const touch = await browser.newContext({ locale: "zh-CN", viewport: { width: 420, height: 800 }, hasTouch: true, isMobile: true });
    await touch.grantPermissions(["clipboard-read", "clipboard-write"], { origin: local.url });
    const mobile = await touch.newPage();
    mobile.on("pageerror", error => errors.push(error.message));
    await mobile.goto(local.url);
    const mobileEntry = mobile.locator(".session-entry").filter({ has: mobile.locator('[data-session="desktop-a:codex:l1"]') });
    const newConversation = mobile.getByRole("button", { name: "新建对话", exact: true });
    await expect(newConversation).toBeEnabled();
    assert.ok((await newConversation.boundingBox()).height >= 44);
    await expect(mobile.getByRole("button", { name: "在此目录新建对话 · D:/work/project", exact: true })).toHaveCSS("opacity", "1");
    await newConversation.tap();
    await expect(mobile.locator(".new-conversation-header")).toHaveCount(0);
    await expect(mobile.getByRole("heading", { name: "在 project 中开始" })).toBeVisible();
    await mobile.locator(".new-conversation > .mobile-back").tap();
    await expect(mobileEntry.getByRole("button", { name: "复制会话 ID · Local one", exact: true })).toBeHidden();
    await expect(mobileEntry.locator("time")).toBeVisible();
    await mobileEntry.getByRole("button", { name: "更多操作 · Local one", exact: true }).tap();
    await mobileEntry.getByRole("menuitem", { name: "复制会话 ID" }).tap();
    await expect(mobileEntry.getByRole("menu")).toHaveCount(0);
    assert.equal(await mobile.evaluate(() => navigator.clipboard.readText()), "l1");
    await touch.close();

    await page.evaluate(() => localStorage.setItem("hub.machineFilter", JSON.stringify("removed-machine")));
    await page.reload();
    await row("remote-node:codex:r1").waitFor();
    await row("desktop-a:codex:l1").waitFor();
    assert.equal(await page.locator(".machine-heading").count(), 2);

    await page.goto(`${local.url}/#/system/status`);
    await expect(page.locator(".system-process-line strong")).toHaveText(hostname());
    await expect(page.locator(".system-process-line code")).toHaveCount(2);
    assert.deepEqual(errors, []);
  } finally {
    if (endpoint) await browser._channel.close({ reason: "Machine test disconnect" });
    else await browser.close();
    await local.close(); await remote.close();
  }
});

test("machine name allocation water-fills, prioritizes selection and has hysteresis", () => {
  const names = [0, 105, 105, 29];
  assert.deepEqual(machineTabLayout(names, 159, 0, new Set()).widths, [0, 65, 65, 29]);
  assert.deepEqual(machineTabLayout(names, 190, 1, new Set()).widths, [0, 105, 56, 29]);
  const narrow = machineTabLayout(names, 118, 0, new Set());
  assert.deepEqual([...narrow.collapsed], [2]);
  assert.deepEqual(machineTabLayout(names, 124, 0, narrow.collapsed).collapsed, narrow.collapsed);
  assert.equal(machineTabLayout(names, 125, 0, narrow.collapsed).collapsed.size, 0);
  const short = machineTabLayout([0, 24, 29], 23, 0, new Set());
  assert.equal(short.collapsed.size, 2);
  assert.equal(machineTabLayout([0, 24, 29], 29, 0, short.collapsed).collapsed.size, 2);
  assert.equal(machineTabLayout([0, 24, 29], 30, 0, short.collapsed).collapsed.size, 1);
  const selected = machineTabLayout(names, 20, 1, new Set());
  assert.deepEqual([...machineTabLayout(names, 40, 1, selected.collapsed).collapsed].sort(), [1, 2, 3]);
  assert.deepEqual(machineTabLayout(names, 51, 1, selected.collapsed).widths, [0, 51, 0, 0]);
});

for (const reducedMotion of ["reduce", "no-preference"]) test(`machine labels resize continuously and collapse individually (${reducedMotion})`, { timeout: 120000 }, async () => {
  const local = await hub("desktop", { machineLabel: "DESKTOP-83ULK-WORKSTATION" });
  const machines = [
    { name: "desktop", label: "DESKTOP-83ULK-WORKSTATION", local: true, online: true, device: "desktop", color: "teal" },
    { name: "laptop", label: "LAPTOP-BLVIP896", online: true, device: "portable", color: "purple" },
    { name: "nas", label: "NAS", online: false, device: "server", color: "orange" },
  ];
  for (const machine of machines) local.store.upsertSession(session(machine.name, "one", `${machine.label} session`, "running"));
  for (let index = 0; index < 11; index++) local.store.upsertSession(session("desktop", `extra-${index}`, `Desktop task ${index}`, "running"));
  const endpoint = process.env.HUB_BROWSER_CDP;
  const browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.route("**/api/machines", route => route.fulfill({ json: machines }));
    await page.addInitScript(() => {
      localStorage.setItem("hub.sidebarWidth", "480");
      window.machineNameTransitions = [];
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        if (this.classList.contains("machine-tab-name")) window.machineNameTransitions.push({ frames: args[0], options: args[1] });
        return animate.apply(this, args);
      };
    });
    await page.goto(local.url);
    const bar = page.locator(".machine-tabs");
    await expect(bar.locator("button")).toHaveCount(4);
    await expect.poll(() => bar.locator("button").first().evaluate(element => element.style.minWidth)).not.toBe("");
    assert.equal(await page.evaluate(() => window.machineNameTransitions.length), 0, "first layout never animates");
    const result = await page.evaluate(async () => {
      const sidebar = document.querySelector(".session-sidebar");
      const bar = document.querySelector(".machine-tabs");
      sidebar.style.minWidth = "0";
      sidebar.style.maxWidth = "none";
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const buttons = [...bar.children];
      const measure = [...document.querySelector(".machine-tabs-measure").children];
      const bases = [...measure[1].children].map(element => element.getBoundingClientRect().width);
      const natural = [...measure[0].children].map((element, index) => element.getBoundingClientRect().width - bases[index]);
      const fixed = bases.reduce((total, width) => total + width, 0) + 5 * (buttons.length - 1);
      const snapshot = () => ({
        available: bar.clientWidth, overflow: bar.scrollWidth - bar.clientWidth,
        widths: buttons.map(button => button.querySelector(".machine-tab-name").getBoundingClientRect().width),
        targets: buttons.map(button => parseFloat(button.querySelector(".machine-tab-name").style.width) || 0),
        collapsed: buttons.map(button => button.hasAttribute("data-icon-only")),
        chips: buttons.map(button => button.getBoundingClientRect().width),
        fixed: buttons.map(button => [...button.querySelectorAll(".machine-icon, .machine-tab-state, .machine-tab-count")].map(element => element.getBoundingClientRect().width)),
        animations: bar.getAnimations({ subtree: true }).length,
        animationDetails: bar.getAnimations({ subtree: true }).map(animation => ({ target: animation.effect.target.className, type: animation.constructor.name, property: animation.transitionProperty })),
        reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
      });
      const resize = async width => {
        sidebar.style.setProperty("--sidebar-width", `${width}px`);
        // ResizeObserver delivery and the subsequent paint both finish before sampling.
        await frame(); await frame();
        return snapshot();
      };
      const scans = [];
      for (const selected of [0, 1, 2]) {
        await resize(640);
        buttons[selected].click();
        await frame(); await frame();
        // Finish selection animations before measuring the next independent sweep.
        for (const animation of bar.getAnimations({ subtree: true })) animation.finish();
        const down = [], up = [];
        for (let width = 640; width >= 200; width -= 2) down.push({ sidebar: width, ...await resize(width) });
        for (const animation of bar.getAnimations({ subtree: true })) animation.finish();
        for (let width = 200; width <= 640; width += 2) up.push({ sidebar: width, ...await resize(width) });
        scans.push({ selected, down, up });
      }
      return { scans, natural, fixed, transitions: window.machineNameTransitions };
    });
    assert.ok(result.natural[3] < 45, "fixture contains a short natural label");
    for (const { selected, down, up } of result.scans) {
      for (const samples of [down, up]) {
        let gradual = 0;
        let changes = 0;
        for (let index = 0; index < samples.length; index++) {
          const current = samples[index], previous = samples[index - 1];
          if (current.available >= result.fixed) assert.equal(current.overflow, 0, `${selected}/${current.sidebar}: fixed icons fit without overflow`);
          assert.equal(current.collapsed[0], false, "All always keeps its label");
          current.chips.forEach(width => assert.ok(width <= 168.02, "chips retain their maximum width"));
          assert.deepEqual(current.fixed, samples[0].fixed, "icons, state dots and counts never shrink");
          current.targets.forEach((width, tab) => {
            if (tab > 0 && !current.collapsed[tab]) assert.ok(width >= Math.min(result.natural[tab], 45) - 0.02, "labels keep at least 40px of text or their shorter natural width");
          });
          const unselected = current.targets.filter((_, tab) => tab > 0 && tab !== selected && !current.collapsed[tab]);
          const long = current.targets.filter((width, tab) => tab > 0 && tab !== selected && !current.collapsed[tab] && width < result.natural[tab] - 0.02);
          if (long.length > 1) assert.ok(Math.max(...long) - Math.min(...long) <= 0.02, "long labels share an equal cap");
          if (unselected.length && selected > 0) assert.ok(Math.abs(current.targets[selected] - result.natural[selected]) < 0.02, `${selected}/${current.sidebar}: selected name receives its full allocation first (${current.targets})`);
          assert.equal(current.reducedMotion, reducedMotion === "reduce", "browser retains its motion preference throughout the sweep");
          if (reducedMotion === "reduce") assert.equal(current.animations, 0, `reduced motion disables transitions ${JSON.stringify(current.animationDetails)}`);
          if (!previous) continue;
          const toggles = current.collapsed.filter((value, tab) => value !== previous.collapsed[tab]).length;
          assert.ok(toggles <= 1, `${selected}/${current.sidebar}: only one chip changes label mode in a 2px step`);
          changes += toggles;
          // Ordinary resizing updates its allocation immediately, without a width transition.
          if (toggles === 0 && previous.animations === 0 && current.animations === 0) current.widths.forEach((width, tab) => {
            assert.ok(Math.abs(width - previous.widths[tab]) <= 2.05, `${selected}/${current.sidebar}: visible names shrink gradually`);
            if (tab > 0) assert.ok(Math.abs(width - current.targets[tab]) <= 0.05, "ellipsis width tracks the current allocation without animation lag");
            if (Math.abs(width - previous.widths[tab]) > 0.1) gradual++;
          });
        }
        assert.ok(gradual > 20, "sweep exercises continuous ellipsis sizing");
        assert.equal(changes, 3, "each machine independently collapses or expands once");
      }
      for (let tab = 1; tab <= 3; tab++) {
        const collapsedAt = down.find(sample => sample.collapsed[tab]).sidebar;
        const expandedAt = up.find(sample => !sample.collapsed[tab]).sidebar;
        assert.ok(expandedAt - collapsedAt >= 6, "expansion has several pixels of hysteresis");
      }
    }
    if (reducedMotion === "no-preference") {
      assert.ok(result.transitions.length >= 18, "collapsing and expanding both animate");
      result.transitions.forEach(({ frames, options }) => {
        assert.equal(options.duration, 150);
        assert.notEqual(frames[0].width, frames[1].width, "name width animates");
        assert.notEqual(String(frames[0].opacity), String(frames[1].opacity), "name opacity animates");
      });
    } else assert.equal(result.transitions.length, 0);
    await bar.locator("button").first().click();
    for (let index = 0; index < machines.length; index++) {
      const tab = bar.locator("button").nth(index + 1);
      await expect(tab).toHaveAccessibleName(machines[index].label);
      await expect(tab).toHaveAccessibleDescription(new RegExp(`${index === 0 ? 12 : 1} in progress`));
      await expect(tab).toHaveAttribute("title", new RegExp(machines[index].label));
    }
    await page.locator(".session-sidebar").evaluate(element => element.style.setProperty("--sidebar-width", "640px"));
    await expect(bar.locator("[data-icon-only]")).toHaveCount(0);
    await page.waitForTimeout(180);
    const before = await bar.locator("button").evaluateAll(elements => elements.map(element => element.getBoundingClientRect().width));
    await bar.locator("button").nth(2).click();
    assert.deepEqual(await bar.locator("button").evaluateAll(elements => elements.map(element => element.getBoundingClientRect().width)), before, "bold selection does not change chip widths");
    const sidebar = page.locator(".session-sidebar");
    const setWidth = width => sidebar.evaluate((element, width) => element.style.setProperty("--sidebar-width", `${width}px`), width);
    if (reducedMotion === "no-preference" && process.env.MACHINE_ROW_SCREENSHOTS) {
      const directory = resolve(process.env.MACHINE_ROW_SCREENSHOTS);
      await mkdir(directory, { recursive: true });
      await bar.locator("button").first().click();
      for (const width of [480, 420, 360, 300, 240, 200]) {
        if (width === 360) await bar.locator("button").nth(2).click();
        await setWidth(width);
        await page.waitForTimeout(180);
        const { x, y, width: actualWidth } = await sidebar.boundingBox();
        await page.screenshot({ clip: { x, y, width: actualWidth, height: 235 }, path: resolve(directory, `machine-row-${width}.png`) });
      }
    }
    await setWidth(200);
    await expect(bar.locator("[data-icon-only]")).toHaveCount(3);
    const overflow = await bar.evaluate(element => element.scrollWidth > element.clientWidth);
    assert.equal(overflow, true, "icon chips scroll when even their fixed footprints do not fit");
    await bar.evaluate(element => { element.scrollLeft = element.scrollWidth; });
    assert.ok(await bar.evaluate(element => element.scrollLeft) > 0, "overflow remains horizontally scrollable");
    await expect(bar.locator("button").nth(3)).toHaveAccessibleDescription(/Offline/);
    for (let index = 0; index < machines.length; index++) {
      const tab = bar.locator("button").nth(index + 1);
      await expect(tab).toHaveAccessibleName(machines[index].label);
      await expect(tab).toHaveAccessibleDescription(new RegExp(`${index === 0 ? 12 : 1} in progress`));
    }
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await browser.close();
    await local.close();
  }
});
