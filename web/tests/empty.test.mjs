import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { SourceRuntime } from "../../src/core/runtime.ts";
import { ClaudeSource } from "../../src/sources/claude/index.ts";

test("empty session visibility, direct links, metadata SSE and status count in both themes and sizes", { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-empty-smoke-"));
  const projectsRoot = join(root, "projects");
  await mkdir(projectsRoot);
  const spoolPath = join(root, "hooks.jsonl");
  await writeFile(spoolPath, JSON.stringify({ session_id: "hook-only", hook_event_name: "SessionEnd", cwd: "D:/work/empty-only", agenthub_received_at: new Date().toISOString() }) + "\n");
  const source = new ClaudeSource("test", { projectsRoot, dataDir: root, spoolPath, pollIntervalMs: 60000 });
  const store = new HubStore(join(root, "hub.sqlite"), [source]);
  const runtime = new SourceRuntime([source], store);
  const log = join(root, "hub.log");
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: join(root, "hub.sqlite"), ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") }, () => runtime.health());
  const now = new Date().toISOString();
  const meta = (id, status = "idle", empty = true, cwd = "D:/work/project") => ({ sessionId: `test:codex:${id}`, machine: "test", kind: "codex", nativeId: id, title: id, cwd, status, empty, updatedAt: now, startedAt: now, capabilities: { liveDelta: false, status: true, control: false } });
  await runtime.start();
  for (const value of [meta("No content", "idle", true, "D:/work/hidden-empty"), meta("Starting", "running"), meta("Approval", "waiting_approval"), meta("Inspect session metadata", "idle", false)]) store.upsertSession(value);
  const { port } = await server.listen();
  await writeFile(log, `Throwaway hub listening at http://127.0.0.1:${port}\n`);
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const base = `http://127.0.0.1:${port}`;
  const row = id => page.locator(`.session-row[data-session="${id}"]`);
  try {
    await page.goto(base);
    await row("test:codex:Starting").waitFor();
    for (const label of ["全部", "近期", "进行中"]) {
      if (label === "进行中") { await page.locator(".counter-running .counter-filter").click(); await page.locator(".counter-waiting_approval .counter-filter").click(); }
      else await page.getByRole("button", { name: label, exact: true }).click();
      assert.equal(await row("test:codex:No content").count(), 0);
      assert.equal(await row("test:claude:hook-only").count(), 0);
      assert.equal(await row("test:codex:Starting").count(), 1);
      assert.equal(await row("test:codex:Approval").count(), 1);
    }
    await page.getByRole("button", { name: "全部", exact: true }).click();
    await page.getByRole("searchbox", { name: "搜索会话", exact: true }).fill("No content");
    assert.equal(await page.locator(".session-row").count(), 0);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator('.directory-heading[title*="hidden-empty"]').count(), 0);
    await page.goto(`${base}/#/s/${encodeURIComponent("test:claude:hook-only")}`);
    await page.locator(".session-header .session-tab.selected .tab-title").waitFor();
    assert.equal(await page.locator(".session-header .session-tab.selected .tab-title").innerText(), "hook-only");
    await page.goto(`${base}/#/system/status`);
    await page.getByText("已隐藏 2 个空会话", { exact: true }).waitFor();
    await writeFile(join(projectsRoot, "hook-only.jsonl"), JSON.stringify({ type: "user", uuid: "new-prompt", timestamp: new Date().toISOString(), cwd: "D:/work/empty-only", message: { content: "Review incoming metadata" } }) + "\n");
    await source.refresh();
    await page.getByText("已隐藏 1 个空会话", { exact: true }).waitFor();
    await row("test:claude:hook-only").waitFor();
    assert.match(await row("test:claude:hook-only").innerText(), /Review incoming metadata/);
    for (const [theme, width, height] of [["浅色", 1440, 900], ["深色", 1440, 900], ["浅色", 420, 860], ["深色", 420, 860]]) {
      await page.setViewportSize({ width, height });
      await page.getByRole("radio", { name: theme, exact: true }).click();
      await page.getByText("已隐藏 1 个空会话", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await browser.close();
    await server.close();
    await runtime.stop();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
