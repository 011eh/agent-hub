import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { chromium, expect } from "@playwright/test";

async function fixture(t, language, peer = false) {
  const now = new Date().toISOString();
  const machine = peer ? "peer-alias" : "local";
  const session = {
    sessionId: `${machine}:claude:parent`, nativeId: "parent", machine, kind: "claude", title: "Delegated work", cwd: "D:/work/results",
    status: "idle", startedAt: now, updatedAt: now, lastPromptAt: now,
    capabilities: { control: true, liveDelta: true, status: true },
    uncollectedCodexResults: [
      { job: "job-success", tag: "Review API", nativeId: "codex-thread-one", code: 0, finished: Date.now() - 60000 },
      { job: "job-failed", nativeId: "codex-thread-two", code: 2, finished: Date.now() - 50000 },
    ],
  };
  const machines = [{ name: "local", local: true, online: true }, ...(peer ? [{ name: machine, online: true, controlAllowed: true }] : [])];
  const state = { requests: [], jobs: [], failure: undefined, gate: undefined, controlAllowed: true };
  const streams = new Set();
  const broadcast = (event, value) => {
    for (const stream of streams) if (!stream.id) stream.response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  };
  const vite = await createViteServer({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "error", server: { middlewareMode: true, hmr: false } });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const json = (value, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (url.pathname === "/api/stream" || url.pathname === "/api/sessions/stream") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); response.write(": connected\n\n");
      const stream = { response, id: url.searchParams.get("session") };
      streams.add(stream); request.on("close", () => streams.delete(stream)); return;
    }
    if (url.pathname === "/api/sessions") return json([session]);
    if (url.pathname === "/api/machines") return json(machines);
    if (url.pathname === "/api/health") return json({ sources: ["claude"], controlAllowed: state.controlAllowed });
    if (url.pathname.endsWith("/events")) return json({ items: [], nextCursor: 0, hasMore: false });
    if (url.pathname === "/api/jobs") return json(state.jobs);
    if (url.pathname === "/api/models") return json([{ id: "fixture", label: "Fixture model" }]);
    if (url.pathname === "/api/composer/configuration") return json({ defaults: { permissionMode: "default" } });
    if (url.pathname.includes("/codex-results/")) {
      let raw = ""; for await (const part of request) raw += part;
      const body = JSON.parse(raw), action = url.pathname.split("/").at(-1);
      state.requests.push({ path: url.pathname, action, body });
      if (state.gate) await state.gate;
      if (state.failure) return json(state.failure.body, state.failure.status);
      session.uncollectedCodexResults = session.uncollectedCodexResults.filter(result => !body.jobs.includes(result.job));
      broadcast("session", session);
      if (action === "dismiss") return json({ handled: true });
      const job = { id: `${machine}:job:continue`, sessionId: session.sessionId, kind: "claude", prompt: "Collect finished Codex results", state: "queued", attempts: 0, createdAt: now };
      state.jobs.push(job); broadcast("job", job); return json(job, 201);
    }
    if (url.pathname.startsWith("/api/")) return json([]);
    vite.middlewares(request, response);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const page = await browser.newPage({ locale: language === "zh" ? "zh-CN" : "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => {
    await browser.close();
    for (const stream of streams) stream.response.end();
    server.closeAllConnections();
    await Promise.all([new Promise(resolve => server.close(resolve)), vite.close()]);
    assert.deepEqual(errors, []);
  });
  await page.addInitScript(language => localStorage.setItem("hub.language", JSON.stringify(language)), language);
  await page.goto(`http://127.0.0.1:${server.address().port}/#/s/${encodeURIComponent(session.sessionId)}`);
  const notice = page.locator(".codex-results-notice");
  await expect(notice).toBeVisible();
  await expect(page.locator(".connection.connected")).toBeVisible();
  return { page, session, state, machines, notice,
    updateSession(patch) { Object.assign(session, patch); broadcast("session", session); },
    publishChild(child) { broadcast("session", { ...session, uncollectedCodexResults: undefined, parentSessionId: session.sessionId,
      sessionId: machine + ":codex:worker", nativeId: "worker", kind: "codex", title: "Worker", ...child }); },
    updateMachine(patch) { Object.assign(machines.at(-1), patch); broadcast("machine", machines.at(-1)); },
    updateSettings(patch) { Object.assign(state, patch); broadcast("settings", patch); },
  };
}

test("board results fit the card, keep button focus separate from selection and share the panel actions", { timeout: 60000 }, async t => {
  const { page, session, state, updateSession, updateMachine, publishChild } = await fixture(t, "en", true);
  const results = session.uncollectedCodexResults;
  await page.locator(".view-switch button").last().click();
  const card = page.locator(".session-card");
  const line = card.locator(".sc-codex-results");
  const attention = page.locator(".board-attention button");
  await expect(attention.locator("small")).toHaveText("Codex results ready");
  await expect(attention).toHaveAttribute("data-error", "false");
  await expect(line).toContainText("2 Codex results ready");
  const proceed = line.getByRole("button", { name: "Continue" });
  const dismiss = line.getByRole("button", { name: "Dismiss" });
  updateMachine({ controlAllowed: false });
  await expect(proceed).toBeDisabled();
  await expect(dismiss).toBeDisabled();
  updateMachine({ controlAllowed: true });
  await expect(proceed).toBeEnabled();
  await page.setViewportSize({ width: 360, height: 900 });
  for (const [expected, patch] of [
    ["idle", {}], ["completed", { lastTurnMarker: "completed" }], ["running", { status: "running" }],
    ["stalled", { stale: true, staleReason: "inactive" }],
    ["waiting", { stale: false, status: "waiting_approval", pendingApprovals: [
      { requestId: "req", text: "Long request ".repeat(20), at: session.updatedAt, options: ["accept", "decline"] },
    ] }],
    ["error", { status: "error", pendingApprovals: [], lastError: { message: "Long error ".repeat(30), at: session.updatedAt } }],
  ]) {
    updateSession(patch);
    await expect(card).toHaveAttribute("data-state", expected);
    assert.deepEqual(await card.evaluate(node => {
      const line = node.querySelector(".sc-codex-results");
      const summary = line.querySelector(".sc-warning");
      const body = node.querySelector(".sc-body");
      return [node.offsetHeight, node.scrollHeight - node.clientHeight, line.scrollWidth - line.clientWidth,
        summary.scrollWidth - summary.clientWidth, summary.offsetHeight, body.scrollHeight - body.clientHeight];
    }), [186, 0, 0, 0, 16, 0], expected);
  }
  updateSession({ status: "idle", lastError: undefined, terminal: { state: "open", busy: false, holder: "other" } });
  await expect(card).toHaveAttribute("data-state", "completed");
  await proceed.press("Enter");
  await page.locator("dialog").getByRole("button", { name: "Cancel" }).click();
  assert.equal(state.requests.length, 0);
  state.failure = { status: 503, body: { error: "try again" } };
  await dismiss.click();
  await expect(line.getByRole("alert")).toContainText("try again");
  await expect(card).not.toHaveClass(/is-selected/);
  await expect(page.locator(".board-panel")).toHaveCount(0);
  state.failure = undefined;
  await dismiss.press("Space");
  await expect(line).toHaveCount(0);
  await expect(attention).toHaveCount(0);
  await expect(card).not.toHaveClass(/is-selected/);
  assert.deepEqual(state.requests.map(request => request.action), ["dismiss", "dismiss"]);

  updateSession({ uncollectedCodexResults: results, terminal: undefined });
  await attention.click();
  await expect(card).toBeFocused();
  await expect(card).toHaveClass(/is-selected/);
  await expect(page.locator(".board-dock .codex-results-notice")).toHaveCount(0);
  publishChild({ status: "running" });
  await expect(card).toHaveAttribute("data-state", "delegating");
  await expect(line).toBeVisible();
  publishChild({ status: "error", lastError: { message: "Worker failed", at: session.updatedAt } });
  await expect(card.locator(".sc-child-error")).toContainText("Worker failed");
  await expect(line).toHaveCount(0);
  await expect(attention.locator("small")).toHaveText("Child error");
  await card.press("e");
  const panel = page.locator(".board-panel");
  const section = panel.locator(".codex-results-notice");
  await expect(panel.locator(".board-panel-child")).toContainText("Worker failed");
  await expect(section.locator(".codex-result-name")).toHaveText(["Review API", "job-failed"]);
  await expect(section.locator(".codex-result-success")).toHaveText("Succeeded");
  await expect(section.locator(".codex-result-failure")).toHaveText("Failed (exit 2)");
  await expect(section.getByRole("button", { name: "Copy session ID · Review API" })).toBeVisible();
  await expect(section.getByRole("button", { name: "Dismiss" })).toBeEnabled();
  await section.getByRole("button", { name: "Continue" }).click();
  await expect(section).toHaveCount(0);
  assert.deepEqual(state.requests.at(-1), { path: `/api/sessions/${encodeURIComponent(session.sessionId)}/codex-results/continue`,
    action: "continue", body: { jobs: ["job-success", "job-failed"] } });
});

test("Chinese board hides results when the parent goes offline", { timeout: 60000 }, async t => {
  const { page, updateMachine } = await fixture(t, "zh", true);
  await page.locator(".view-switch button").last().click();
  const card = page.locator(".session-card");
  await expect(page.locator(".board-attention small")).toHaveText("Codex 结果待收取");
  await expect(card).toContainText("2 个 Codex 结果待收取");
  await card.press("e");
  await expect(page.locator(".board-panel .codex-results-notice")).toContainText("失败（退出码 2）");
  updateMachine({ online: false });
  await expect(card).toHaveAttribute("data-state", "offline");
  await expect(page.locator(".board-attention button, .sc-codex-results, .codex-results-notice")).toHaveCount(0);
});

for (const language of ["en", "zh"]) test(`uncollected Codex notices show outcomes, confirm Continue once and retain rejected jobs (${language})`, { timeout: 60000 }, async t => {
  const { page, session, state, notice, updateSession } = await fixture(t, language, language === "en");
  const continueLabel = language === "zh" ? "继续" : "Continue";
  const dismissLabel = language === "zh" ? "忽略" : "Dismiss";
  const proceed = notice.getByRole("button", { name: continueLabel, exact: true });
  const dismiss = notice.getByRole("button", { name: dismissLabel, exact: true });
  await expect(notice).toContainText(language === "zh" ? "Codex 结果待收取" : "Uncollected Codex results");
  await expect(notice).toContainText("Review API");
  await expect(notice).toContainText("job-failed");
  await expect(notice).toContainText(language === "zh" ? "成功" : "Succeeded");
  await expect(notice).toContainText(language === "zh" ? "失败（退出码 2）" : "Failed (exit 2)");
  await page.evaluate(() => {
    window.copies = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => window.copies.push(value) } });
  });
  const copyLabel = language === "zh" ? "复制会话 ID" : "Copy session ID";
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const name = width === 390 ? "Review API" : "job-failed";
    const copy = notice.getByRole("button", { name: copyLabel + " · " + name });
    await copy.click();
    await expect(copy).toHaveClass(/copy-success/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  }
  assert.deepEqual(await page.evaluate(() => window.copies), ["codex-thread-one", "codex-thread-two"]);
  assert.equal(state.requests.length, 0);
  updateSession({ uncollectedCodexResults: session.uncollectedCodexResults.map(({ nativeId, ...legacy }) => legacy) });
  await expect(notice.locator(".copy-button")).toHaveCount(0);
  state.failure = { status: 409, body: { code: "busy", error: "parent is busy" } };
  await proceed.click();
  await expect(notice.getByRole("alert")).toContainText("parent is busy");
  await expect(notice).toBeVisible();
  await expect(proceed).toBeEnabled();
  state.failure = undefined;
  updateSession({ terminal: { state: "open", busy: false, holder: "other" } });
  await proceed.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  assert.equal(state.requests.length, 1);
  await dialog.getByRole("button", { name: language === "zh" ? "取消" : "Cancel", exact: true }).click();
  assert.equal(state.requests.length, 1);
  await proceed.click();
  let release;
  state.gate = new Promise(resolve => { release = resolve; });
  await dialog.getByRole("button", { name: language === "zh" ? "仍然发送" : "Send anyway", exact: true }).click();
  await expect.poll(() => state.requests.length).toBe(2);
  await expect(proceed).toBeDisabled();
  await expect(dismiss).toBeDisabled();
  await proceed.dispatchEvent("click");
  assert.equal(state.requests.length, 2);
  assert.deepEqual(state.requests[1], { path: `/api/sessions/${encodeURIComponent(session.sessionId)}/codex-results/continue`, action: "continue",
    body: { jobs: ["job-success", "job-failed"], confirmTerminal: true } });
  release();
  await expect(notice).toHaveCount(0);
});

test("uncollected Codex Dismiss remains available without model control and respects peer permissions", { timeout: 60000 }, async t => {
  const { page, session, state, notice, updateSession, updateMachine, updateSettings } = await fixture(t, "en", true);
  const proceed = notice.getByRole("button", { name: "Continue", exact: true });
  const dismiss = notice.getByRole("button", { name: "Dismiss", exact: true });
  updateMachine({ controlAllowed: false });
  await expect(proceed).toBeDisabled();
  await expect(dismiss).toBeDisabled();
  updateMachine({ controlAllowed: true });
  updateSettings({ controlAllowed: false });
  await expect(dismiss).toBeDisabled();
  updateSettings({ controlAllowed: true });
  updateSession({ capabilities: { ...session.capabilities, control: false } });
  await expect(proceed).toBeDisabled();
  await expect(dismiss).toBeEnabled();
  state.failure = { status: 503, body: { error: "try again" } };
  await dismiss.click();
  await expect(notice.getByRole("alert")).toContainText("try again");
  await expect(notice).toBeVisible();
  state.failure = undefined;
  await dismiss.click();
  await expect(notice).toHaveCount(0);
  assert.deepEqual(state.requests.map(request => request.action), ["dismiss", "dismiss"]);
  assert.deepEqual(state.requests[1].body, { jobs: ["job-success", "job-failed"] });
  await page.reload();
  await expect(page.locator(".composer")).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test("Continue opens terminal confirmation when the server reports a new terminal holder", { timeout: 60000 }, async t => {
  const { page, state, notice } = await fixture(t, "en");
  state.failure = { status: 409, body: { code: "terminal_open", error: "Terminal still holds this session" } };
  await notice.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].body.confirmTerminal, undefined);
  state.failure = undefined;
  await page.getByRole("dialog").getByRole("button", { name: "Send anyway", exact: true }).click();
  await expect(notice).toHaveCount(0);
  assert.equal(state.requests.length, 2);
  assert.equal(state.requests[1].body.confirmTerminal, true);
});
