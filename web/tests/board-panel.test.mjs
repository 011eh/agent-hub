import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { currentReply, derivePreview } from "../src/cardPreview.ts";

test("panel reply follows the turn boundaries even while the event tail is cached", () => {
  const at = seconds => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
  const answer = { seq: 1, ts: at(2), type: "message", role: "assistant", text: "Current answer" };
  const preview = derivePreview([answer]);
  assert.equal(currentReply({ lastPromptAt: at(3) }, preview), undefined);
  assert.equal(currentReply({ lastPromptAt: at(1), lastTurnStartedAt: at(3) }, preview), undefined);
  assert.equal(currentReply({ lastTurnMarkerAt: at(2) }, preview), undefined);
  assert.equal(currentReply({ lastTurnMarkerAt: at(1) }, preview), answer.text);
  assert.equal(currentReply({ lastPromptAt: at(1), lastTurnMarker: "completed", lastTurnMarkerAt: at(3) }, preview), answer.text);
  const next = derivePreview([answer, { seq: 2, ts: at(2), type: "message", role: "user", text: "New request" }]);
  assert.equal(currentReply({ lastPromptAt: at(2) }, next), undefined);
});

for (const [locale, width, reducedMotion, openLabel] of [
  ["en-US", 1440, "no-preference", "Open full conversation"],
  ["zh-CN", 390, "reduce", "打开完整对话"],
]) test(`board expands in place, maximizes above the dock and opens the conversation (${locale})`, { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100, fake: false,
    sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const ts = new Date(Date.now() - 30000).toISOString();
  const sessionId = "test:codex:parent";
  const parent = {
    sessionId, machine: "test", nativeId: "parent", kind: "codex", title: "Parent conversation",
    cwd: "D:/parent", updatedAt: ts, lastPromptAt: ts, status: "idle", stale: false,
    lastTurnMarker: "completed", lastTurnMarkerAt: ts, capabilities: { liveDelta: false, status: true, control: false },
  };
  store.upsertSession(parent);
  const child = (id, title, status = "idle", lastError) => {
    const childId = "test:codex:" + id;
    store.upsertSession({ ...parent, parentSessionId: sessionId, sessionId: childId, nativeId: id, title, status, lastError });
    return childId;
  };
  const finished = child("child", "Child conversation");
  const running = child("active", "Still working", "running");
  child("empty", "No preview");
  child("failed", "Failed worker", "error", { at: ts, message: '{"error":{"message":"Request timed out"}}' });
  store.append({ sessionId: finished, seq: 1, ts, type: "tool_call", callId: "1", name: "Read", title: "obsolete.md" });
  store.append({ sessionId: finished, seq: 2, ts, type: "message", role: "assistant", text: "**Report ready**\nOmit this detail." });
  store.append({ sessionId: running, seq: 1, ts, type: "message", role: "assistant", text: "Earlier update" });
  store.append({ sessionId: running, seq: 2, ts, type: "tool_call", callId: "2", name: "Read", input: { file_path: "active-" + "x".repeat(150) } });
  const append = (seq, event) => store.append({ sessionId, seq, ts, ...event });
  append(1, { type: "message", role: "user", text: "Check these tasks" });
  for (let i = 0; i < 9; i++) append(i + 2, { type: "tool_call", callId: String(i), name: "Read", title: `task-${i}` });
  append(11, { type: "message", role: "assistant", text: "**Complete.**\n\n```ts\n" + "x".repeat(300) + "\n```\n\nLast line." });

  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale, reducedMotion, viewport: { width, height: 900 } });
  const base = `http://127.0.0.1:${port}/`;
  await page.goto(base + "#/board");
  const card = page.locator(`[data-card-id="${sessionId}"]`);
  const panel = page.getByRole("dialog", { name: parent.title });
  const settle = () => panel.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)).then(() => {}));
  await expect(page.locator(".board-attention small")).toHaveText(locale === "zh-CN" ? "子会话出错" : "Child error");
  await expect(card).toHaveAttribute("data-state", "delegating");
  await expect(card.locator(".sc-reply")).toContainText("Complete.");
  await expect(card.locator(".sc-child-error")).toHaveText("Failed worker · Request timed out");
  await card.press("e");
  await expect(panel).toBeFocused();
  await expect(panel).toContainText("Last line.");
  await expect(panel.locator(".board-panel-reply .markdown strong")).toHaveText("Complete.");
  await expect(panel.locator(".board-panel-reply .code-fence")).toBeVisible();
  await expect(panel.locator(".board-panel-meta")).toContainText(locale === "zh-CN" ? "提问于" : "Asked at");
  // Eight of the nine calls, oldest first; child output stays out.
  const actions = panel.locator(".board-panel-actions li");
  await expect(actions.locator(".sc-mono")).toHaveText(Array.from({ length: 8 }, (_, i) => `Read task-${i + 1}`));
  await expect(actions.locator("time")).toHaveCount(8);
  await expect(panel).toContainText(locale === "zh-CN" ? "最近操作" : "Recent actions");
  await expect(panel).not.toContainText(/task-0|obsolete.md|Omit this detail|Earlier update/);
  const children = panel.locator(".board-panel-child");
  await expect(children).toHaveCount(4);
  await expect(children.locator(".status-dot")).toHaveCount(4);
  await expect(children.filter({ hasText: "Failed worker" }).locator(".sc-line")).toHaveText("Request timed out");
  await expect(children.filter({ hasText: "Child conversation" }).locator(".sc-line")).toHaveText("Report ready");
  const action = children.filter({ hasText: "Still working" }).locator(".sc-line");
  await expect(action).toContainText("active-");
  await expect(action).toHaveCSS("text-overflow", "ellipsis");
  await expect(children.filter({ hasText: "No preview" }).locator(".sc-line")).toHaveText(locale === "zh-CN" ? "已完成" : "Completed");
  await expect(card).toHaveAttribute("aria-expanded", "true");
  await settle();
  const rect = await panel.boundingBox();
  assert.ok(rect.height <= 900 * 0.7 && rect.x >= 0 && rect.x + rect.width <= width);
  assert.ok(rect.y + rect.height <= (await page.locator(".board-dock").boundingBox()).y);
  assert.equal(await panel.locator(".board-panel-scroll").evaluate(el => el.scrollWidth - el.clientWidth), 0);

  await page.keyboard.press("m");
  await expect(panel).toHaveAttribute("data-maximized", "true");
  await settle();
  assert.deepEqual(await panel.boundingBox(), await page.locator(".board-stage").boundingBox());
  assert.ok((await panel.locator(".board-panel-content").boundingBox()).width <= 880);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveAttribute("data-maximized", "false");
  await settle();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(card).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".board-dock")).toHaveRole("status");

  await card.press("Space");
  await panel.getByRole("button", { name: openLabel }).click();
  await expect(page).toHaveURL(base + "#/s/" + encodeURIComponent(sessionId));
  await expect(panel).toHaveCount(0);
});
