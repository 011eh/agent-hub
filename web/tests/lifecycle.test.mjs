import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

async function fixture(t) {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, {
    machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false,
    sources: {}, peers: [], webRoot: resolve("dist"),
  });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1120, height: 800 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); await server.close(); store.close(); });
  return { page, port };
}

function systemHealth(pid = 700, startedAt = "2026-12-05T12:00:00.000Z") {
  return {
    ok: true, pid, machine: "test", machineLabel: "Test hub", hostname: "test-host", version: "test", startedAt,
    sources: [], peers: [], codexAppServer: [], uptimeMs: 1000, rss: 1024 * 1024,
  };
}

async function prepareStatus(page, port, healthRef) {
  await page.route("**/api/health", route => route.fulfill({ json: healthRef.value }));
  await page.route(/\/api\/jobs(?:\?.*)?$/, route => {
    const url = new URL(route.request().url());
    const jobs = [
      { id: "local-running", state: "running", kind: "codex", prompt: "local running", createdAt: healthRef.value.startedAt },
      { id: "local-queued", state: "queued", kind: "claude", prompt: "local queued", createdAt: healthRef.value.startedAt },
      ...Array.from({ length: 3 }, (_, index) => ({ id: `peer-running-${index}`, state: "running", kind: "codex", prompt: "peer running", createdAt: healthRef.value.startedAt })),
      ...Array.from({ length: 4 }, (_, index) => ({ id: `peer-queued-${index}`, state: "queued", kind: "claude", prompt: "peer queued", createdAt: healthRef.value.startedAt })),
    ].filter(job => !url.searchParams.has("state") || job.state === url.searchParams.get("state"));
    const visible = url.searchParams.get("local") === "1" ? jobs.filter(job => job.id.startsWith("local-")) : jobs;
    return route.fulfill({ json: visible });
  });
  await page.goto(`http://127.0.0.1:${port}/#/system/status`);
  await page.locator(".system-process-line").waitFor();
  await page.getByRole("button", { name: "Restart", exact: true }).waitFor();
}

test("local process controls confirm, restart, reconnect, and shut down", { timeout: 60000 }, async t => {
  const { page, port } = await fixture(t);
  const healthRef = { value: systemHealth() };
  await prepareStatus(page, port, healthRef);
  await page.route("**/api/system/restart", route => route.fulfill({ status: 202, json: { state: "restarting", logs: { stdout: "hub.out.log", stderr: "hub.err.log" } } }));
  await page.route("**/api/system/shutdown", route => route.fulfill({ status: 202, json: { state: "shutting-down", logs: { stdout: "hub.out.log", stderr: "hub.err.log" } } }));

  await page.getByRole("button", { name: "Restart", exact: true }).click();
  let dialog = page.getByRole("dialog");
  await dialog.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel");
  await dialog.getByText("2 local jobs are still running or queued.").waitFor();
  assert.equal(await dialog.getByText(/7 local jobs/).count(), 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  await page.getByRole("button", { name: "Restart", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.waitFor();
  await page.mouse.click(3, 3);
  await dialog.waitFor({ state: "hidden" });

  await page.getByRole("button", { name: "Restart", exact: true }).click();
  dialog = page.getByRole("dialog");
  const box = await dialog.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(3, 3);
  await page.mouse.up();
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "Restart hub", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Restarting…" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Restart", exact: true }).isDisabled(), true);

  healthRef.value = systemHealth(701, "2026-12-05T12:01:00.000Z");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByRole("status").filter({ hasText: "The hub restarted and reconnected." }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Restart", exact: true }).isDisabled(), false);

  await page.getByRole("button", { name: "Shut down", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByText("After shutdown, open AgentHub from the Start menu on the hub's machine to start it again.").waitFor();
  await dialog.getByRole("button", { name: "Shut down hub", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "The hub has stopped." }).waitFor();
  await page.getByText("To start it again, open AgentHub from the Start menu on the hub's machine.").waitFor();
  assert.equal(await page.getByRole("button", { name: "Shut down", exact: true }).isDisabled(), true);
});

test("older hubs report unsupported lifecycle actions clearly", { timeout: 60000 }, async t => {
  const { page, port } = await fixture(t);
  await prepareStatus(page, port, { value: systemHealth() });
  await page.route("**/api/system/restart", route => route.fulfill({ status: 405, body: "" }));
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Restart hub", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "This hub version does not support web restart or shutdown." }).waitFor();
});

test("restart timeout displays the replacement process log paths", { timeout: 60000 }, async t => {
  const { page, port } = await fixture(t);
  await page.clock.install();
  await prepareStatus(page, port, { value: systemHealth() });
  await page.route("**/api/system/restart", route => route.fulfill({
    status: 202,
    json: { state: "restarting", logs: { stdout: "C:/temp/hub.out.log", stderr: "C:/temp/hub.err.log" } },
  }));
  await page.getByRole("button", { name: "Restart", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Restart hub", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Restarting…" }).waitFor();
  await page.clock.fastForward(60_001);
  const timeout = page.getByRole("status").filter({ hasText: "Restart timed out." });
  await timeout.waitFor();
  await timeout.getByText("C:/temp/hub.out.log · C:/temp/hub.err.log").waitFor();
});
