import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

async function fixture(t, detail = "standard", messages = {}, holdGap = false) {
  const id = "test:codex:scroll-jump";
  const other = "test:codex:scroll-other";
  const ts = new Date().toISOString();
  const store = new HubStore(":memory:", []);
  store.upsertSession({ sessionId: id, nativeId: "scroll-jump", machine: "test", kind: "codex", title: "Scroll fixture", status: "idle", updatedAt: ts, empty: false,
    capabilities: { liveDelta: true, status: true, control: false } });
  store.upsertSession({ sessionId: other, nativeId: "scroll-other", machine: "test", kind: "codex", title: "Other fixture", status: "idle", updatedAt: ts, empty: false,
    capabilities: { liveDelta: true, status: true, control: false } });
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 200, fake: false, sources: {}, peers: [],
    webRoot: process.env.HUB_SCROLL_WEB_ROOT ?? fileURLToPath(new URL("../dist", import.meta.url)) });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(async () => {
    await browser.close();
    await server.close();
    store.close();
    assert.deepEqual(errors, []);
  });
  await page.addInitScript(level => {
    localStorage.setItem("hub.language", '"en"');
    localStorage.setItem("hub.activityDetail", JSON.stringify(level));
    localStorage.setItem("hub.showReasoning", "true");
  }, detail);
  const event = (seq, record) => ({ sessionId: id, seq, ts, ...record });
  const processEvents = (start, count, prefix) => Array.from({ length: count }, (_, index) => [
    event(start + index * 4, { type: "reasoning", itemId: `${prefix}-reason-${index}`, text: `Reasoning ${prefix} ${index}\n`.repeat(30) }),
    event(start + index * 4 + 1, { type: "message", itemId: `${prefix}-text-${index}`, role: "assistant", text: ` to=functions.exec_command  .analysis\n{"cmd":"${prefix}-${index}"}`,
      injected: { kind: "tool_call_text", label: "Tool call text" } }),
    event(start + index * 4 + 2, { type: "tool_call", callId: `${prefix}-${index}`, name: "exec_command", input: { cmd: `Read ${prefix}-${index}` } }),
    event(start + index * 4 + 3, { type: "tool_call_update", callId: `${prefix}-${index}`, status: "completed", output: "Large output line\n".repeat(150) }),
  ]).flat();
  const older = [event(1, { type: "message", role: "user", text: "Original prompt" }), ...processEvents(2, 12, "older")];
  const tail = [
    ...processEvents(201, 64, "tail"),
    ...Array.from({ length: 50 }, (_, index) => event(1000 + index, { type: "message", role: index % 2 ? "assistant" : "user", text: messages[index] ?? `Later message ${index}\n\nHistory continues here.` })),
  ];
  const otherTail = tail.map(event => ({ ...event, sessionId: other }));
  let releaseOlder;
  let olderStarted;
  const requestedOlder = new Promise(resolve => { olderStarted = resolve; });
  const olderGate = new Promise(resolve => { releaseOlder = resolve; });
  let releaseGap;
  const gapGate = new Promise(resolve => { releaseGap = resolve; });
  let olderCalls = 0;
  await page.route("**/api/sessions/*/events?**", async route => {
    const url = new URL(route.request().url());
    const query = url.searchParams;
    if (decodeURIComponent(url.pathname).includes(other)) return route.fulfill({ json: query.has("tail")
      ? { items: otherTail, nextCursor: 1049, hasMore: true }
      : { items: [], nextCursor: 1049, hasMore: false } });
    if (query.has("tail")) return route.fulfill({ json: { items: tail, nextCursor: 1049, hasMore: true } });
    if (query.has("before")) {
      olderCalls++;
      olderStarted();
      await olderGate;
      return route.fulfill({ json: { items: older, nextCursor: 1, hasMore: false } });
    }
    if (holdGap && query.has("since")) {
      await gapGate;
      return route.fulfill({ json: { items: [], nextCursor: 1049, hasMore: false } });
    }
    return route.fulfill({ json: { items: [], nextCursor: 1049, hasMore: false } });
  });
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(id)}`);
  if (!holdGap) await expect(page.getByText("Later message 49", { exact: false })).toBeVisible();
  const timeline = page.locator(".timeline-scroll");
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const load = async () => {
    await page.locator(".history-control button").evaluate(element => element.click());
    await requestedOlder;
  };
  const switchTo = sessionId => page.evaluate(value => { location.hash = `/s/${encodeURIComponent(value)}`; }, sessionId);
  return { page, timeline, settle, load, releaseOlder, releaseGap, id, other, switchTo, get olderCalls() { return olderCalls; } };
}

function offset(element) {
  return element.getBoundingClientRect().top - element.closest(".timeline-scroll").getBoundingClientRect().top;
}

test("cached history remains visible while the event gap request is pending", { timeout: 30000 }, async t => {
  const f = await fixture(t, "standard", {}, true);
  await expect(f.page.getByText("Later message 49", { exact: false })).toBeVisible();
  await expect(f.timeline).toHaveCSS("visibility", "visible");
  await expect(f.timeline).toHaveAttribute("aria-busy", "false");
  f.releaseGap();
});

test("switching between two long sessions stays responsive while both gap requests are pending", { timeout: 30000 }, async t => {
  const f = await fixture(t, "standard", {}, true);
  const own = f.page.getByText("Later message 49", { exact: false }).first();
  await expect(own).toBeVisible();
  await f.timeline.evaluate(element => { element.scrollTop = 500; });
  await f.settle();
  const top = await f.timeline.evaluate(element => element.scrollTop);
  await f.switchTo(f.other);
  await expect(f.page.getByText("Later message 49", { exact: false }).first()).toBeVisible();
  await f.timeline.evaluate(element => { element.scrollTop = 700; });
  await f.settle();
  await f.switchTo(f.id);
  await expect(f.timeline).toHaveCSS("visibility", "visible");
  await expect.poll(() => f.timeline.evaluate(element => element.scrollTop)).toBe(top);
});

test("scrolling up past a wrapping prompt and Markdown keeps the visible message steady on every frame", { timeout: 30000 }, async t => {
  const f = await fixture(t, "standard", {
    30: "a long prompt without newlines ".repeat(220),
    31: "```text\n" + "a long line of code ".repeat(150) + "\n```",
  });
  await f.settle();
  const jumps = await f.timeline.evaluate(async element => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const result = [];
    for (let step = 0; step < 10; step++) {
      const top = element.getBoundingClientRect().top;
      const row = [...element.querySelectorAll(".virtual-content > [data-row-key]")].find(row => row.getBoundingClientRect().bottom > top);
      const before = row.getBoundingClientRect().top;
      element.scrollTop -= 300;
      for (let i = 0; i < 4; i++) {
        await frame();
        const delta = row.getBoundingClientRect().top - before;
        if (!row.isConnected || Math.abs(delta - 300) >= 2) result.push({ step, i, delta });
      }
    }
    return result;
  });
  assert.deepEqual(jumps, []);
});

test("a small upward scroll leaves follow mode even when the tail resizes", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.settle();
  await f.timeline.evaluate(element => { element.scrollTop -= 32; });
  await f.settle();
  await f.timeline.evaluate(element => { element.querySelector(".virtual-content > :last-child .message").style.marginBottom = "30px"; });
  await f.settle();
  await f.settle();
  const gap = await f.timeline.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);
  assert.ok(Math.abs(gap - 62) < 2, `distance from bottom was ${gap}px`);
  await f.timeline.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(f.page.locator(".new-content")).toHaveCount(0);
});

test("an upward scroll wins over a tail resize in the same frame", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.settle();
  await f.timeline.evaluate(element => {
    element.scrollTop -= 32;
    element.querySelector(".virtual-content > :last-child .message").style.marginBottom = "30px";
  });
  await f.settle();
  await f.settle();
  const gap = await f.timeline.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);
  assert.ok(Math.abs(gap - 62) < 2, `distance from bottom was ${gap}px`);
});

test("resizing multiple rows above the viewport preserves each frame of an upward scroll", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.timeline.evaluate(element => { element.scrollTop -= 500; });
  await f.page.locator(".new-content").waitFor();
  await f.settle();
  const deltas = await f.timeline.evaluate(async element => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const top = element.getBoundingClientRect().top;
    const rows = [...element.querySelectorAll(".virtual-content > [data-row-key]")];
    const index = rows.findIndex(row => row.getBoundingClientRect().bottom > top);
    const row = rows[index];
    const before = row.getBoundingClientRect().top;
    await frame();
    const result = [];
    for (let i = 1; i <= 4; i++) {
      element.scrollTop -= 20;
      rows[index - 3].querySelector(".message").style.marginBottom = `${i * 10}px`;
      rows[index - 2].querySelector(".message").style.marginBottom = `${i * 20}px`;
      await frame();
      result.push(row.getBoundingClientRect().top - before);
    }
    return result;
  });
  assert.deepEqual(deltas, [20, 40, 60, 80]);
});

for (const detail of ["compact", "standard", "detailed"]) test(`Codex ${detail} expanded history keeps the visible tool when older steps join its group`, { timeout: 30000 }, async t => {
  const f = await fixture(t, detail);
  await f.timeline.evaluate(element => { element.scrollTop = 180; });
  await f.page.locator(".new-content").waitFor();
  await f.page.locator(".tool-group > summary").first().evaluate(element => element.click());
  const tool = f.page.locator(".tool-block").filter({ has: f.page.locator('.tool-summary[title="Read tail-60"]') });
  await tool.waitFor();
  await tool.evaluate(element => {
    const scroller = element.closest(".timeline-scroll");
    scroller.scrollTop += element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 9;
  });
  await f.settle();
  const before = await tool.evaluate(offset);
  assert.ok(Math.abs(before + 9) < 2, `initial offset ${before}`);
  await f.load();
  f.releaseOlder();
  await expect(f.page.locator(".history-control")).toHaveText("Beginning of history");
  await f.settle();
  const after = await tool.evaluate(offset);
  assert.ok(Math.abs(after - before) < 2, `prepending process steps moved the tool ${after - before}px`);
  assert.equal(await f.page.locator(".tool-group").first().evaluate(element => element.open), true);
  assert.equal(f.olderCalls, 1);
  await f.switchTo(f.other);
  await expect(f.page.locator(".timeline-scroll")).toHaveAttribute("aria-busy", "false");
  await f.switchTo(f.id);
  await tool.waitFor();
  await f.settle();
  const restored = await tool.evaluate(offset);
  assert.ok(Math.abs(restored - before) < 2, `returning to the session moved the tool ${restored - before}px`);
  await f.page.keyboard.press("End");
  await expect.poll(() => f.timeline.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
});

test("Codex history respects scrolling while an older page is still loading", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.timeline.evaluate(element => { element.scrollTop = 240; });
  await f.page.locator(".new-content").waitFor();
  await f.settle();
  await f.load();
  const initialTop = await f.timeline.evaluate(element => element.scrollTop);
  await f.timeline.evaluate(element => { element.scrollTop += 700; });
  await f.settle();
  assert.ok(await f.timeline.evaluate(element => element.scrollTop) > initialTop + 500, "the pending request must allow further scrolling");
  const reading = await f.timeline.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const row = [...element.querySelectorAll(".virtual-content > [data-row-key]")].find(row => row.getBoundingClientRect().bottom > top);
    return { key: row.dataset.rowKey, offset: row.getBoundingClientRect().top - top };
  });
  f.releaseOlder();
  await expect(f.page.locator(".history-control")).toHaveText("Beginning of history");
  await f.settle();
  const after = await f.page.locator(`[data-row-key="${reading.key}"]`).evaluate(offset);
  assert.ok(Math.abs(after - reading.offset) < 2, `completion reset the reading position by ${after - reading.offset}px`);
});
