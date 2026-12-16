import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

async function fixture(t, machines, options = {}) {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, {
    machine: "local", machineLabel: "Local workstation", port: 0, database: ":memory:",
    ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist"),
  });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const { settingsView, ...contextOptions } = options;
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1200, height: 850 }, ...contextOptions });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => {
    await context.close();
    await browser.close();
    await server.close();
    store.close();
    assert.deepEqual(errors, []);
  });
  await page.route("**/api/machines", route => route.fulfill({ json: machines }));
  await page.route("**/api/machines/*/settings", route => settingsView
    ? route.fulfill({ json: settingsView })
    : route.fulfill({ status: 403, json: { error: "Remote unavailable" } }));
  await page.goto(`http://127.0.0.1:${port}/#/system/settings`);
  await expect(page.locator(".settings-panel")).toBeVisible();
  return page;
}

test("system settings omit the machine selector without peers", { timeout: 60000 }, async t => {
  const page = await fixture(t, [{ name: "local", label: "Local workstation", local: true, online: true }]);
  await expect(page.locator(".settings-machine-tabs")).toHaveCount(0);
  await expect(page.locator(".settings-machine-banner")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Settings", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("settings fixes keep machine focus colors and end scrolling at the last card", { timeout: 90000 }, async t => {
  const machines = [
    { name: "local", label: "Local workstation", local: true, online: true, color: "teal", icon: "desktop" },
    { name: "peer", label: "Peer laptop", online: true, color: "orange", icon: "portable" },
  ];
  const settingsView = {
    path: "D:/agenthub/peer.json", writable: true,
    editable: { machineLabel: "Peer laptop", machineColor: "orange", machineIcon: "portable", peers: [], directoryFilters: { collapse: [], hide: [] }, contextWindows: {}, codexStalledMinutes: 10, recentWindowHours: 24, olderAfterDays: 7, directorySessionLimit: 20, collapseInactiveDirectories: false, control: { lan: false } },
    readOnly: { machine: "peer", hostname: "peer-laptop", device: "portable", ringSize: 100, logRetention: 1000, mcpCallRetention: 20000, port: 4712, database: "D:/agenthub/peer.sqlite", lan: null, sources: ["codex", "claude"], peers: [], webRoot: "D:/agenthub/web" },
    peers: [], envOverrides: {}, restartRequired: [],
  };
  const page = await fixture(t, machines, { settingsView, locale: "zh-CN", viewport: { width: 1082, height: 718 } });
  const cards = page.locator(".settings-machine-tab");
  const scrollport = page.locator(".settings-scrollport");
  const nav = page.locator(".settings-sections-nav");
  const readonly = page.locator("#settings-section-readonly");
  const directory = process.env.HUB_UI_REVIEW;
  if (directory) await mkdir(directory, { recursive: true });

  for (const [theme, label] of [["light", "浅色"], ["dark", "深色"]]) {
    await page.getByRole("radio", { name: label, exact: true }).click();
    for (const width of [1082, 390]) {
      await page.setViewportSize({ width, height: 718 });
      for (const index of [0, 1]) {
        const card = cards.nth(index);
        await card.click();
        await expect(page.locator(".settings-panel")).toBeVisible();
        await expect(card).toHaveAttribute("aria-selected", "true");
        await expect(card).toHaveCSS("outline-style", "none");
        const machineColor = await card.locator(".machine-icon").evaluate(element => getComputedStyle(element).color);
        await expect(card).toHaveCSS("border-bottom-color", machineColor);
        await page.keyboard.press("ArrowRight");
        await page.keyboard.press("ArrowLeft");
        await expect(card).toBeFocused();
        await expect(card).toHaveCSS("outline-color", machineColor);
        await expect(card).toHaveCSS("outline-style", "solid");
        const ring = await card.evaluate(element => {
          const bounds = element.getBoundingClientRect();
          const clip = element.parentElement.getBoundingClientRect();
          const style = getComputedStyle(element);
          const extent = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
          return { left: bounds.left - extent - clip.left, right: clip.right - bounds.right - extent, top: bounds.top - extent - clip.top, bottom: clip.bottom - bounds.bottom - extent };
        });
        assert.ok(Object.values(ring).every(gap => gap >= -1), JSON.stringify({ theme, width, index, ring }));
        if (directory) await page.screenshot({ path: join(directory, `settings-fix-${theme}-${width}-${index ? "peer" : "local"}-keyboard.png`), animations: "disabled" });
      }

      for (const expanded of [false, true]) {
        if (await readonly.evaluate(element => element.open) !== expanded) await readonly.locator("summary").click();
        for (const id of ["security", "readonly"]) {
          const button = nav.locator(`[aria-controls="settings-section-${id}"]`);
          await button.click();
          await expect(button).toHaveAttribute("aria-current", "location");
          await expect.poll(async () => page.locator(`#settings-section-${id}`).evaluate(element => {
            const port = document.querySelector(".settings-scrollport");
            const top = Math.max(0, Math.min(port.scrollHeight - port.clientHeight, port.scrollTop + element.getBoundingClientRect().top - port.getBoundingClientRect().top - 4));
            return Math.abs(port.scrollTop - top) <= 1;
          })).toBe(true);
          const heading = page.locator(`#settings-section-${id} h2`).first();
          await expect.poll(async () => heading.evaluate(element => {
            const port = document.querySelector(".settings-scrollport").getBoundingClientRect();
            const bounds = element.getBoundingClientRect();
            return bounds.top >= port.top && bounds.bottom <= port.bottom;
          })).toBe(true);
          await page.waitForFunction(() => {
            const port = document.querySelector(".settings-scrollport");
            return port.scrollTop > 0;
          });
          await expect(button).toHaveAttribute("aria-current", "location");
        }
        await scrollport.evaluate(element => { element.scrollTo({ top: 0, behavior: "instant" }); });
        await expect(nav.locator('[aria-controls="settings-section-appearance"]')).toHaveAttribute("aria-current", "location");
        await scrollport.evaluate(element => { element.scrollTo({ top: element.scrollHeight, behavior: "instant" }); });
        await expect(nav.locator('[aria-controls="settings-section-readonly"]')).toHaveAttribute("aria-current", "location");
        const layout = await scrollport.evaluate(element => {
          const last = document.querySelector("#settings-section-readonly").getBoundingClientRect();
          const bounds = element.getBoundingClientRect();
          const ancestors = [];
          for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
            if (ancestor.scrollHeight > ancestor.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(ancestor).overflowY)) ancestors.push(ancestor.className);
          }
          return { blank: bounds.bottom - last.bottom, padding: parseFloat(getComputedStyle(element).paddingBottom), remaining: element.scrollHeight - element.clientHeight - element.scrollTop, ancestors, pageOverflow: document.documentElement.scrollWidth > innerWidth };
        });
        assert.ok(Math.abs(layout.blank - layout.padding) <= 1, JSON.stringify({ theme, width, expanded, layout }));
        assert.ok(layout.remaining <= 1);
        assert.deepEqual(layout.ancestors, []);
        assert.equal(layout.pageOverflow, false);
        if (directory) await page.screenshot({ path: join(directory, `settings-fix-${theme}-${width}-${expanded ? "expanded" : "collapsed"}.png`), animations: "disabled" });
      }
    }
  }
});

test("system layout review captures status and peer settings at all target widths", { timeout: 60000 }, async t => {
  if (!process.env.HUB_UI_REVIEW) return;
  const editable = { machineLabel: "Peer laptop", machineColor: "purple", machineIcon: "portable", peers: [], directoryFilters: { collapse: [], hide: [] }, contextWindows: { "D:/work/agent-hub": 120000 }, codexStalledMinutes: 10, recentWindowHours: 24, olderAfterDays: 7, directorySessionLimit: 20, collapseInactiveDirectories: false, control: { lan: false } };
  const settingsView = { path: "D:/agenthub/peer.json", writable: true, editable, readOnly: { machine: "peer", hostname: "peer-laptop", device: "portable", ringSize: 100, logRetention: 1000, mcpCallRetention: 20000, port: 4712, database: "D:/agenthub/peer.sqlite", lan: null, sources: ["codex", "claude"], peers: [], webRoot: "D:/agenthub/web" }, peers: [], envOverrides: {}, restartRequired: [] };
  const machines = [
    { name: "local", label: "Local workstation", local: true, online: true, color: "teal", icon: "desktop" },
    { name: "peer", label: "Peer laptop", hostname: "peer-laptop", url: "http://192.168.1.42:4712", online: true, lastSuccessAt: new Date().toISOString(), color: "purple", icon: "portable" },
  ];
  const page = await fixture(t, machines, { settingsView, locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  await page.route("**/api/health", route => route.fulfill({ json: { ok: true, pid: 1, machine: "local", machineLabel: "Local workstation", hostname: "local-workstation", version: "0.1.0", startedAt: new Date().toISOString(), sources: [], peers: [machines[1]], uptimeMs: 482000, rss: 87 * 1024 * 1024, limits: [], codexAppServer: [] } }));
  const directory = process.env.HUB_UI_REVIEW;
  await mkdir(directory, { recursive: true });
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(page.url().replace(/#\/system\/settings$/, "#/system/status"));
    await page.locator(".system-process-line").waitFor();
    await page.screenshot({ path: join(directory, `layout-status-${width}.png`), animations: "disabled" });
    await page.goto(page.url().replace(/#\/system\/status$/, "#/system/settings"));
    await page.locator(".settings-panel").waitFor();
    await page.locator("#settings-machine-tab-1").click();
    await page.locator("#settings-machine-panel").waitFor();
    await page.screenshot({ path: join(directory, `layout-settings-${width}.png`), animations: "disabled" });
  }
});

for (const [locale, reducedMotion, labels] of [
  ["en-US", "no-preference", { machine: "Machine", online: "Online", offline: "Offline", disabled: "Disabled", unavailable: "Remote settings are unavailable.", light: "Light", dark: "Dark" }],
  ["zh-CN", "reduce", { machine: "机器", online: "在线", offline: "离线", disabled: "已停用", unavailable: "远端设置不可用。", light: "浅色", dark: "深色" }],
]) test(`system settings machine cards support selection, keyboard and narrow themes (${locale}, motion: ${reducedMotion})`, { timeout: 60000 }, async t => {
  const machines = [
    { name: "offline", label: "Offline laboratory workstation with a long display name", online: false, color: "#b84f94", icon: "cloud" },
    { name: "local", label: "Local workstation", local: true, online: false, color: "teal", icon: "🚀" },
    { name: "remote", label: "Remote laptop", online: true, color: "purple", icon: "portable" },
    { name: "disabled", label: "Disabled server", online: false, disabled: true, icon: "server" },
  ];
  const page = await fixture(t, machines, { locale, reducedMotion });
  const switcher = page.getByRole("tablist", { name: labels.machine, exact: true });
  const cards = switcher.getByRole("tab");
  await expect(cards).toHaveCount(4);
  await expect(cards.locator(".settings-machine-name")).toHaveText([
    "Local workstation", machines[0].label, "Remote laptop", "Disabled server",
  ]);
  await expect(cards.nth(0)).toHaveAccessibleName(`Local workstation · ${labels.online}`);
  await expect(cards.nth(1)).toHaveAccessibleName(`${machines[0].label} · ${labels.offline}`);
  await expect(cards.nth(3)).toHaveAccessibleName(`Disabled server · ${labels.disabled}`);
  await expect(cards.nth(0).locator(".machine-icon")).toHaveText("🚀");
  await expect(cards.nth(1).locator("svg.machine-icon")).toHaveCount(1);
  await expect(cards.nth(1).locator(".machine-icon")).toHaveCSS("color", "rgb(184, 79, 148)");
  await expect(page.locator(".settings-machine-banner")).toHaveCount(0);

  async function selected(index) {
    for (let card = 0; card < 4; card++) {
      await expect(cards.nth(card)).toHaveAttribute("aria-selected", String(card === index));
      await expect(cards.nth(card)).toHaveAttribute("tabindex", card === index ? "0" : "-1");
    }
    const machineColor = await cards.nth(index).locator(".machine-icon").evaluate(element => getComputedStyle(element).color);
    await expect(cards.nth(index)).toHaveCSS("border-bottom-color", machineColor);
  }
  await selected(0);
  if (reducedMotion === "reduce") {
    await expect(cards.nth(0)).toHaveCSS("transition-property", "none");
    await expect(cards.nth(0)).toHaveCSS("transition-duration", "0s");
  }
  await expect(cards.nth(1)).toBeEnabled();
  await cards.nth(1).click();
  await selected(1);
  await expect(page.locator("#settings-machine-panel")).toHaveAttribute("aria-labelledby", "settings-machine-tab-1");
  await expect(cards.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".system-page")).toContainText(labels.unavailable);
  await expect(cards.nth(1)).toHaveCSS("--machine-color", "#b84f94");

  await cards.nth(1).focus();
  await page.keyboard.press("ArrowRight");
  await selected(2);
  await expect(cards.nth(2)).toBeFocused();
  await expect(page.locator("#settings-machine-panel")).toHaveAttribute("aria-labelledby", "settings-machine-tab-2");
  const focus = await cards.nth(2).evaluate(element => {
    const style = getComputedStyle(element);
    return { width: parseFloat(style.outlineWidth), style: style.outlineStyle };
  });
  assert.ok(focus.width > 0 && focus.style !== "none", "keyboard focus has a visible outline");
  await page.keyboard.press("End");
  await selected(3);
  await expect(cards.nth(3)).toBeFocused();
  await expect(cards.nth(3)).toBeEnabled();
  await expect(page.locator("#settings-machine-panel")).toHaveAttribute("aria-labelledby", "settings-machine-tab-3");
  await page.keyboard.press("ArrowRight");
  await selected(0);
  await expect(cards.nth(0)).toBeFocused();
  await expect(page.locator(".settings-panel")).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await selected(3);
  await expect(cards.nth(3)).toBeFocused();
  await page.keyboard.press("Home");
  await selected(0);
  await expect(cards.nth(0)).toBeFocused();
  await expect(page.locator(".settings-machine-banner")).toHaveCount(0);

  for (const theme of [labels.light, labels.dark]) {
    await page.getByRole("radio", { name: theme, exact: true }).click();
    for (const width of [1200, 420, 320]) {
      await page.setViewportSize({ width, height: 850 });
      await cards.nth(1).click();
      await selected(1);
      await expect(page.locator("#settings-machine-panel")).toHaveAttribute("aria-labelledby", "settings-machine-tab-1");
      const layout = await switcher.evaluate(element => {
        const cards = [...element.querySelectorAll('[role="tab"]')];
        const top = cards[0].getBoundingClientRect().top;
        return {
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          oneRow: cards.every(card => Math.abs(card.getBoundingClientRect().top - top) < 1),
          cardVisible: cards.every(card => card.getBoundingClientRect().width > 0),
        };
      });
      assert.deepEqual(layout, { pageOverflow: false, oneRow: true, cardVisible: true });
      await expect(cards.nth(1).locator(".machine-icon")).toHaveCSS("color", "rgb(184, 79, 148)");
      if (width === 320) {
        await expect(cards.nth(1).locator(".settings-machine-name")).toHaveCSS("text-overflow", "ellipsis");
        await expect(cards.nth(1).locator(".settings-machine-state .settings-machine-dot")).toBeVisible();
      }
    }
  }
});
