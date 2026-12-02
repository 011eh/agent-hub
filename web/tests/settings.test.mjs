import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

async function fixture(machineIcon) {
  const dir = await mkdtemp(join(tmpdir(), "agenthub-web-settings-"));
  const configPath = join(dir, "agenthub.config.json");
  const initial = { machine: "test", sources: {}, peers: [], ...(machineIcon ? { machineIcon } : {}), extra: { keep: true } };
  await writeFile(configPath, JSON.stringify(initial));
  const store = new HubStore(":memory:", []);
  for (const [name, directory, hours] of [["alpha", "alpha", 0], ["alpha-extra", "alpha", 1], ["beta", "beta", 0], ["gamma", "gamma", 49], ["delta", "delta", 120]]) {
    const time = new Date(Date.now() - hours * 3600_000).toISOString();
    store.upsertSession({ sessionId: `test:codex:${name}`, machine: "test", kind: "codex", nativeId: name, title: `Session ${name}`, cwd: `D:/work/${directory}`, status: "idle", startedAt: time, updatedAt: time, capabilities: { liveDelta: true, status: true, control: false } });
  }
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist"), configPath, envOverrides: {}, ...(machineIcon ? { machineIcon } : {}) });
  const { port } = await server.listen();
  return { url: `http://127.0.0.1:${port}`, configPath, async close() { await server.close(); store.close(); await rm(dir, { recursive: true, force: true }); } };
}

test("custom machine icon renders in the badge and is editable as text", { timeout: 60000 }, async () => {
  const hub = await fixture("🚀");
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  try {
    await page.goto(`${hub.url}/#/s/${encodeURIComponent("test:codex:beta")}`);
    await page.locator(".session-header .machine-badge-text-icon").waitFor();
    assert.equal(await page.locator(".session-header .machine-badge-text-icon").textContent(), "🚀");
    await page.goto(`${hub.url}/#/system/settings`);
    const icon = page.getByLabel("Custom icon", { exact: true }).first();
    await icon.waitFor();
    assert.equal(await icon.inputValue(), "🚀");
    await icon.fill("界");
    assert.equal(await icon.inputValue(), "界");
    const builtIn = page.getByRole("button", { name: "Laptop", exact: true }).first();
    await builtIn.click();
    assert.equal(await builtIn.getAttribute("aria-pressed"), "true");
    assert.equal(await icon.inputValue(), "");

    const colors = page.getByRole("radiogroup", { name: "Machine color", exact: true }).first();
    assert.equal(await colors.getByRole("radio", { name: "Default", exact: true }).getAttribute("aria-checked"), "true");
    await colors.getByRole("radio", { name: "teal", exact: true }).click();
    assert.equal(await colors.getByRole("radio", { name: "teal", exact: true }).getAttribute("aria-checked"), "true");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Saved and applied" }).waitFor();
    const saved = JSON.parse(await readFile(hub.configPath, "utf8"));
    assert.deepEqual({ color: saved.machineColor, icon: saved.machineIcon }, { color: "teal", icon: "laptop" });
    await colors.getByRole("radio", { name: "Default", exact: true }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Saved and applied" }).waitFor();
    assert.equal("machineColor" in JSON.parse(await readFile(hub.configPath, "utf8")), false);
  } finally { await context.close(); await browser.close(); await hub.close(); }
});

test("settings tab saves a label and a collapse pattern and the sidebar updates live", { timeout: 60000 }, async () => {
  const hub = await fixture();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(`${hub.url}/#/system/settings`);
    await page.locator('[data-session="test:codex:beta"]').waitFor();
    await page.getByRole("button", { name: "全部", exact: true }).click();
    const gamma = page.locator('.directory-heading[title="D:/work/gamma"]');
    await gamma.waitFor();
    assert.equal(await gamma.getAttribute("aria-expanded"), "false");
    await page.locator('[data-session="test:codex:alpha-extra"]').waitFor();
    assert.equal(await page.getByRole("tab", { name: "设置", exact: true }).getAttribute("aria-selected"), "true");
    const label = page.getByLabel("本机显示名称", { exact: true });
    await label.waitFor();
    assert.equal(await label.getAttribute("placeholder"), "test");
    const machineRow = page.locator(".settings-readonly-row").filter({ hasText: "机器名" });
    assert.equal(await machineRow.locator("strong").textContent(), "test");
    const save = page.getByRole("button", { name: "保存", exact: true });
    assert.equal(await save.isDisabled(), true);
    await label.fill("工作站");
    await page.getByLabel("收起的目录", { exact: true }).fill("**/beta\n");
    await page.getByLabel("更早目录的时限", { exact: true }).fill("3");
    await page.getByLabel("每个目录的会话数", { exact: true }).fill("1");
    const collapseInactive = page.getByRole("checkbox", { name: "默认收起不活跃目录", exact: true });
    assert.equal(await collapseInactive.isChecked(), true);
    await collapseInactive.uncheck();
    await page.getByText("有未保存的更改", { exact: true }).waitFor();
    await save.click();
    await page.getByRole("status").filter({ hasText: "已保存并生效" }).waitFor();
    await page.locator(".machine-heading strong", { hasText: "工作站" }).waitFor();
    assert.equal(await machineRow.locator("strong").textContent(), "工作站");
    await page.route("**/api/health", route => route.fulfill({ json: { ok: true, pid: 1, machine: "test", machineLabel: "过期名称", hostname: "old-host", version: "test", startedAt: new Date().toISOString(), sources: [], uptimeMs: 1000, rss: 1000000, peers: [], codexAppServer: [] } }));
    await page.getByRole("tab", { name: "状态", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".system-process-meta strong")?.textContent === "工作站");
    assert.ok((await page.locator(".system-process-meta code").innerText()).includes("test"));
    await page.unroute("**/api/health");
    await page.getByRole("tab", { name: "设置", exact: true }).click();
    await page.locator(".bucket-heading", { hasText: "临时与工具目录" }).waitFor();
    await page.locator(".bucket-heading", { hasText: "更早的目录" }).waitFor();
    await page.locator('[data-session="test:codex:gamma"]').waitFor();
    assert.equal(await gamma.getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator('.directory-heading[title="D:/work/delta"]').count(), 0);
    await page.locator('[data-session="test:codex:alpha-extra"]').waitFor({ state: "detached" });
    await page.locator('[data-session="test:codex:beta"]').waitFor({ state: "detached" });
    assert.equal(await page.locator('[data-session="test:codex:alpha"]').count(), 1);
    const saved = JSON.parse(await readFile(hub.configPath, "utf8"));
    assert.equal(saved.machineLabel, "工作站");
    assert.deepEqual(saved.directoryFilters.collapse, ["**/beta"]);
    assert.equal(saved.olderAfterDays, 3);
    assert.equal(saved.directorySessionLimit, 1);
    assert.equal(saved.collapseInactiveDirectories, false);
    assert.deepEqual(saved.extra, { keep: true });
    assert.equal(await save.isDisabled(), true);

    const before = await readFile(hub.configPath, "utf8");
    const stalled = page.getByLabel("Codex 停滞判定", { exact: true });
    await stalled.fill("0");
    await save.click();
    await page.getByText("须为 1–1440 的整数", { exact: true }).waitFor();
    await page.getByRole("status").filter({ hasText: "请修正标出的字段" }).waitFor();
    assert.equal(await stalled.getAttribute("aria-invalid"), "true");
    assert.equal(await readFile(hub.configPath, "utf8"), before);
    await page.getByRole("button", { name: "还原", exact: true }).click();
    assert.equal(await stalled.inputValue(), "10");
    await page.getByText("修改配置文件后重启生效", { exact: true }).waitFor();

    await page.route("**/api/system/settings", route => route.fulfill({ status: 403, json: { error: "local only" } }));
    await page.getByRole("tab", { name: "日志", exact: true }).click();
    await page.getByRole("tab", { name: "设置", exact: true }).click();
    await page.getByText("设置只能在 Hub 所在机器上", { exact: false }).waitFor();
    assert.equal(await page.getByRole("button", { name: "保存", exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); await hub.close(); }
});

test("settings tab uses English strings and shows validation errors", { timeout: 60000 }, async () => {
  const hub = await fixture();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 420, height: 860 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(`${hub.url}/#/system/settings`);
    await page.getByLabel("Machine label", { exact: true }).waitFor();
    assert.equal(await page.getByRole("tab", { name: "Settings", exact: true }).getAttribute("aria-selected"), "true");
    for (const text of ["Runtime settings", "Settings that need a restart", "Edit the config file and restart to apply", "Collapsed directories", "Hidden directories", "Context windows"]) await page.getByText(text, { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "Add model", exact: false }).click();
    await page.getByLabel("Model key 1", { exact: true }).fill("claude-test");
    await page.getByLabel("Tokens 1", { exact: true }).fill("-5");
    await page.getByLabel("Recent filter window", { exact: true }).fill("721");
    const older = page.getByLabel("Older directory threshold", { exact: true });
    const limit = page.getByLabel("Sessions per directory", { exact: true });
    await older.fill("366");
    await limit.fill("1.5");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText("Must be a whole number from 1 to 720", { exact: true }).waitFor();
    await page.getByText("Must be a whole number from 1 to 365", { exact: true }).waitFor();
    await page.getByText("Must be a whole number from 1 to 50", { exact: true }).waitFor();
    assert.equal(await older.getAttribute("aria-invalid"), "true");
    assert.equal(await limit.getAttribute("aria-invalid"), "true");
    await page.getByText("Model keys must not be empty and tokens must be positive whole numbers", { exact: true }).waitFor();
    await page.getByLabel("Recent filter window", { exact: true }).fill("48");
    await older.fill("7");
    await limit.fill("3");
    await page.getByLabel("Tokens 1", { exact: true }).fill("200000");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Saved and applied" }).waitFor();
    const saved = JSON.parse(await readFile(hub.configPath, "utf8"));
    assert.deepEqual(saved.contextWindows, { "claude-test": 200000 });
    assert.equal(saved.recentWindowHours, 48);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); await hub.close(); }
});

/** A peer that accepts connections and never answers, so every request times out. */
async function silentPeer() {
  const sockets = new Set();
  const server = createServer(() => {});
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(done => { for (const socket of sockets) socket.destroy(); server.close(done); }) };
}

test("peers are added, shown on the status tab live, disabled and deleted with confirmation", { timeout: 90000 }, async () => {
  const hub = await fixture();
  const peer = await silentPeer();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(`${hub.url}/#/system/settings`);
    await page.getByRole("heading", { name: "节点管理", exact: true }).waitFor();
    await page.getByText("未配置节点", { exact: true }).waitFor();
    await page.getByRole("button", { name: "+ 添加节点", exact: true }).click();
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByText("须为 http/https URL，不含凭证", { exact: true }).waitFor();
    await page.getByText("添加节点时必须填写 token", { exact: true }).waitFor();
    await page.getByLabel("名称", { exact: true }).fill("slow");
    await page.getByLabel("URL", { exact: true }).fill(peer.url);
    await page.getByLabel("Token", { exact: true }).fill("peer-token-abc123");
    await page.getByLabel("显示名称（选填）", { exact: true }).fill("慢节点");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    const row = page.locator(".peer-row", { hasText: "慢节点" });
    await row.waitFor();
    await row.getByText("Token · 已设置", { exact: true }).waitFor();
    assert.equal(await page.locator("body").evaluate(body => body.innerHTML.includes("peer-token-abc123")), false);
    let saved = JSON.parse(await readFile(hub.configPath, "utf8"));
    assert.deepEqual(saved.peers, [{ name: "slow", url: peer.url, token: "peer-token-abc123", label: "慢节点", icon: "server" }]);

    // The status tab shows the new peer without a reload, with a localized timeout and no raw exception text.
    await page.getByRole("tab", { name: "状态", exact: true }).click();
    const card = page.locator(".system-peer", { hasText: "慢节点" });
    await card.waitFor();
    await card.getByText("连接超时（5 秒内无响应）", { exact: true }).waitFor({ timeout: 30000 });
    await card.getByText("尚无成功记录", { exact: true }).waitFor();
    const cardText = await card.innerText();
    assert.equal(cardText.includes("aborted"), false);
    assert.equal(cardText.includes("最近成功"), false);
    assert.match(await card.locator(".system-error-message").getAttribute("title"), /timeout|aborted/i);

    await page.getByRole("tab", { name: "设置", exact: true }).click();
    await row.getByRole("button", { name: "停用", exact: true }).click();
    await row.getByText("已停用", { exact: true }).waitFor();
    saved = JSON.parse(await readFile(hub.configPath, "utf8"));
    assert.equal(saved.peers[0].enabled, false);
    await page.getByRole("tab", { name: "状态", exact: true }).click();
    await card.locator(".system-state", { hasText: "已停用" }).waitFor();
    assert.equal(await card.locator(".system-error-message").count(), 0);
    assert.equal(await card.locator(".system-state", { hasText: "离线" }).count(), 0);

    await page.getByRole("tab", { name: "设置", exact: true }).click();
    await row.getByRole("button", { name: "删除", exact: true }).click();
    await page.getByText("此操作不会删除该节点已缓存的会话记录", { exact: false }).waitFor();
    await page.getByRole("button", { name: "确认删除", exact: true }).click();
    await page.getByText("未配置节点", { exact: true }).waitFor();
    saved = JSON.parse(await readFile(hub.configPath, "utf8"));
    assert.deepEqual(saved.peers, []);
    assert.deepEqual(saved.extra, { keep: true });
    await page.getByRole("tab", { name: "状态", exact: true }).click();
    await page.locator(".system-peer", { hasText: "慢节点" }).waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); await peer.close(); await hub.close(); }
});
