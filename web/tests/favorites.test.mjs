import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

async function fixture(t) {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100,
    fake: false, sources: {}, peers: [], webRoot: fileURLToPath(new URL("../dist", import.meta.url)) });
  const at = new Date(Date.now() - 60_000).toISOString();
  const add = (id, title, values = {}) => {
    const sessionId = `test:codex:${id}`;
    store.upsertSession({ machine: "test", nativeId: id, sessionId, title, kind: "codex", cwd: "D:/projects/" + id,
      updatedAt: at, startedAt: at, capabilities: { liveDelta: false, status: true, control: false }, ...values });
    return sessionId;
  };
  const first = add("favorite-first", "First favorite");
  const newest = add("favorite-newest", "Newest favorite");
  const missing = add("favorite-missing", "Missing title snapshot");
  const selectable = add("selectable", "Selectable favorite");
  const sourceMissing = add("missing-source", "Source snapshot title");
  store.setFavorite(first, true);
  store.setFavorite(newest, true);
  store.setFavorite(missing, true);
  store.setFavorite(sourceMissing, true);
  store.reconcileSource("codex", new Set([first, newest, missing, selectable]));
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(async () => { await browser.close(); await server.close(); store.close(); });
  const page = await browser.newPage({ locale: "en-US", reducedMotion: "reduce", viewport: { width: 390, height: 844 } });
  await page.addInitScript(({ first, newest, missing, sourceMissing }) => {
    const now = Date.now();
    localStorage.setItem("hub.favoriteTimes", JSON.stringify({ [first]: now - 3000, [newest]: now - 1000, [missing]: now - 2000, [sourceMissing]: now - 5000 }));
  }, { first, newest, missing, sourceMissing });
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(selectable)}`);
  await expect(page.locator(".connection.connected")).toBeVisible();
  return { page, store, ids: { first, newest, missing, selectable, sourceMissing } };
}

test("top-bar Favorites dialog is focusable, ordered and keeps source-missing favorites muted", { timeout: 60000 }, async t => {
  const { page, ids } = await fixture(t);
  const trigger = page.getByRole("button", { name: "Favorites", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Favorites" });
  await expect(dialog).toBeVisible();
  await expect(page.locator("#favorites-heading")).toBeFocused();
  const bounds = await dialog.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390, `dialog bounds: ${JSON.stringify(bounds)}`);
  const rows = dialog.locator(".favorites-dialog-row");
  await expect(rows).toHaveCount(4);
  const titles = await rows.locator(".favorites-dialog-copy > strong").allTextContents();
  assert.deepEqual(titles, ["Newest favorite", "Missing title snapshot", "First favorite", "Source snapshot title"]);
  const missing = rows.filter({ hasText: "Source snapshot title" });
  await expect(missing).toHaveClass(/is-missing/);
  await expect(missing.locator(".favorites-dialog-open")).toHaveAttribute("aria-disabled", "true");
  await expect(missing.locator(".favorites-dialog-open")).not.toHaveAttribute("type", "button");
  await expect(missing.getByRole("button", { name: "Remove from favorites" })).toBeVisible();
  await expect(missing).toContainText("Source session file is missing");
  await expect(rows.first().locator("svg.kind-icon")).toBeVisible();
  await expect(rows.first().locator(".favorites-dialog-machine")).toBeVisible();
  await expect(rows.first()).toContainText("D:/projects/favorite-newest");
  await expect(rows.first().locator("time")).toBeVisible();
  assert.equal(ids.sourceMissing, "test:codex:missing-source");
});

test("dialog dismissal restores trigger focus and row selection closes it", { timeout: 60000 }, async t => {
  const { page, ids } = await fixture(t);
  const trigger = page.getByRole("button", { name: "Favorites", exact: true });
  await trigger.click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Favorites" })).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  await page.getByRole("button", { name: "Close favorites" }).click();
  await expect(page.getByRole("dialog", { name: "Favorites" })).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  await page.locator(".brand").click();
  await expect(page.getByRole("dialog", { name: "Favorites" })).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  await page.getByRole("button", { name: /First favorite/ }).click();
  await expect(page.getByRole("dialog", { name: "Favorites" })).toHaveCount(0);
  await page.waitForFunction(id => decodeURIComponent(location.hash.slice("#/s/".length)) === id, ids.first);
});

test("the session header and sidebar menu add favorites while dialog rows only remove", { timeout: 60000 }, async t => {
  const { page, store, ids } = await fixture(t);
  const headerStar = page.locator(".session-favorite-toggle");
  await expect(headerStar).toBeVisible();
  await expect(page.getByRole("button", { name: "Favorites", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1200, height: 844 });
  await page.getByRole("button", { name: "More actions · Selectable favorite" }).click();
  await page.getByRole("menuitem", { name: "Favorite session" }).click();
  assert.equal(store.isFavorite(ids.selectable), true);
  await headerStar.click();
  assert.equal(store.isFavorite(ids.selectable), false);
  await headerStar.click();
  assert.equal(store.isFavorite(ids.selectable), true);
  await page.getByRole("button", { name: "Favorites", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Favorites" });
  await dialog.locator(".favorites-dialog-row").filter({ hasText: "Selectable favorite" }).getByRole("button", { name: "Remove from favorites" }).click();
  await expect(page.locator(".favorites-dialog-row").filter({ hasText: "Selectable favorite" })).toHaveCount(0);
  assert.equal(store.isFavorite(ids.selectable), false);
});

test("the dialog shows localized empty-state copy after removing every favorite", { timeout: 60000 }, async t => {
  const { page } = await fixture(t);
  await page.getByRole("button", { name: "Favorites", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Favorites" });
  const rows = dialog.locator(".favorites-dialog-row");
  while (await rows.count()) {
    const count = await rows.count();
    await dialog.getByRole("button", { name: "Remove from favorites" }).first().click();
    await expect(rows).toHaveCount(count - 1);
  }
  await expect(dialog).toContainText("No favorite sessions");
});
