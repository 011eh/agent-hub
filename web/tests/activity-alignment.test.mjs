import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

test("standard and detailed activity align timestamps and elapsed time across tools, reasoning and tasks", { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "alignment", port: 0, database: ":memory:", ringSize: 100, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const sessionId = "alignment:codex:rows", ts = "2026-12-13T01:00:00Z";
  store.upsertSession({ sessionId, nativeId: "rows", machine: "alignment", kind: "codex", title: "Activity alignment", cwd: "D:/work", status: "idle", updatedAt: ts, empty: false,
    capabilities: { liveDelta: false, status: true, control: false } });
  const append = event => store.append({ sessionId, seq: 0, ts, ...event });
  append({ type: "message", role: "user", text: "Check activity alignment" });
  append({ type: "reasoning", itemId: "reasoning", text: "Choose an implementation" });
  for (const [index, name] of ["Read", "exec", "Agent"].entries()) {
    append({ type: "tool_call", callId: `tool-${index}`, name, input: name === "Read" ? { file_path: "D:/work/a.ts" } : { command: "Inspect a much longer command and its output" } });
    append({ type: "tool_call_update", callId: `tool-${index}`, ts: `2026-12-13T01:00:${String(index + 1).padStart(2, "0")}Z`, status: "completed", output: "Done" });
  }
  append({ type: "message", role: "assistant", text: "Checked" });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 1100 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(10000);
  await page.addInitScript(() => localStorage.setItem("hub.showReasoning", "true"));
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(sessionId)}`);
  const summary = page.locator(".tool-group > summary");
  await summary.click();
  for (const detail of ["standard", "detailed"]) {
    await page.locator(".activity-detail-quick").selectOption(detail);
    const rows = page.locator(".tool-list > .timeline-block > .block-toggle");
    await expect(rows).toHaveCount(4);
    const bounds = await rows.evaluateAll(rows => rows.map(row => {
      const end = selector => { const bounds = row.querySelector(selector).getBoundingClientRect(); return bounds.right; };
      return { time: end(".block-time"), elapsed: end(".tool-duration, .task-elapsed"), right: row.getBoundingClientRect().right };
    }));
    for (const value of bounds) {
      assert.ok(Math.abs(value.time - bounds[0].time) < 1, JSON.stringify({ detail, bounds }));
      assert.ok(Math.abs(value.elapsed - bounds[0].elapsed) < 1, JSON.stringify({ detail, bounds }));
      assert.ok(value.time <= value.right, JSON.stringify({ detail, bounds }));
    }
    const groupElapsed = await summary.locator(".group-duration").boundingBox();
    assert.ok(Math.abs(groupElapsed.x + groupElapsed.width - bounds[0].elapsed) < 1, JSON.stringify({ detail, groupElapsed, bounds }));
    assert.equal(await page.locator(".timeline-scroll").evaluate(element => element.scrollWidth <= element.clientWidth), true);
  }
});
