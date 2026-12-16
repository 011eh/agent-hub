import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";

async function fixture(t) {
  const now = new Date().toISOString();
  const sessions = ["one", "two"].map(nativeId => ({ sessionId: `local:codex:${nativeId}`, nativeId, title: `Composer ${nativeId}`,
    machine: "local", kind: "codex", cwd: "D:/work/composer-layout", status: "running", empty: false, startedAt: now,
    updatedAt: now, lastPromptAt: now, capabilities: { control: true, liveDelta: true, status: true } }));
  const records = new Map(sessions.map(session => [session.sessionId, Array.from({ length: 100 }, (_, index) => ({
    sessionId: session.sessionId, seq: index + 1, ts: now, type: "message", role: index % 2 ? "assistant" : "user",
    text: `Message ${index + 1}\n${"A long conversation provides stable rows for the composer regression. ".repeat(3)}`,
  }))]));
  const streams = new Set();
  const frame = (response, event, value) => response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const json = value => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (url.pathname === "/api/stream" || url.pathname === "/api/sessions/stream") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); response.write(": connected\n\n");
      const stream = { response, id: url.searchParams.get("session") }; streams.add(stream);
      request.on("close", () => streams.delete(stream)); return;
    }
    if (url.pathname === "/api/sessions") return json(sessions);
    if (url.pathname === "/api/machines") return json([{ name: "local", local: true, online: true }]);
    if (url.pathname === "/api/health") return json({ sources: ["codex"], controlAllowed: true });
    if (url.pathname === "/api/models") return json([{ id: "fixture", label: "Fixture model" }]);
    if (url.pathname === "/api/composer/configuration") return json({ defaults: { sandbox: "workspace-write", approvalPolicy: "on-request" } });
    if (url.pathname === "/api/commands") return json([{ name: "compact", group: "session", source: "hub", description: "Compact context" }]);
    if (url.pathname.endsWith("/events")) {
      const id = decodeURIComponent(url.pathname.split("/")[3]);
      const since = Number(url.searchParams.get("since") ?? -1), before = Number(url.searchParams.get("before") ?? Infinity);
      const eligible = (records.get(id) ?? []).filter(record => record.seq > since && record.seq < before);
      return json({ items: eligible, nextCursor: eligible.at(-1)?.seq ?? since, hasMore: false });
    }
    if (url.pathname.startsWith("/api/")) return json([]);
    try {
      const file = resolve("dist", url.pathname === "/" ? "index.html" : `.${url.pathname}`);
      if (!file.startsWith(resolve("dist"))) { response.writeHead(404); response.end(); return; }
      const bytes = await readFile(file);
      response.writeHead(200, { "content-type": ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css" })[extname(file)] ?? "application/octet-stream" }); response.end(bytes);
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  t.after(async () => {
    await browser.close();
    for (const { response } of streams) response.end();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    assert.deepEqual(errors, []);
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/#/s/${encodeURIComponent(sessions[0].sessionId)}`);
  await expect(page.locator(".composer textarea")).toBeEnabled();
  await expect(page.locator(".timeline-scroll")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator(".connection.connected")).toBeVisible();
  await frames(page, 5);
  return { page, input: page.locator(".composer textarea"), sessions, stream() {
    const id = sessions[0].sessionId, events = records.get(id);
    const event = { sessionId: id, seq: events.length + 1, ts: new Date().toISOString(), type: "message", role: "assistant", text: `Streamed update ${events.length + 1}` };
    events.push(event);
    for (const stream of streams) if (stream.id === id) frame(stream.response, "event", event);
  } };
}

async function frames(page, count = 3) {
  await page.evaluate(count => new Promise(resolve => {
    const next = () => --count <= 0 ? resolve() : requestAnimationFrame(next);
    requestAnimationFrame(next);
  }), count);
}

async function sample(page, mode, action) {
  await page.evaluate(() => {
    const scroll = document.querySelector(".timeline-scroll");
    const bounds = scroll.getBoundingClientRect();
    const anchor = [...scroll.querySelectorAll("[data-row-key]")].find(row => row.getBoundingClientRect().top >= bounds.top && row.getBoundingClientRect().height);
    const initial = anchor?.getBoundingClientRect().top - bounds.top;
    const samples = [];
    let running = true;
    window.stopComposerSampling = () => { running = false; return samples; };
    // A task scheduled from each animation frame reads the viewport after
    // that frame's layout and ResizeObserver notifications have finished.
    const capture = () => {
      if (!running) return;
      const value = { top: scroll.scrollTop, height: scroll.clientHeight, gap: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
        anchor: anchor?.isConnected ? anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - initial : null };
      samples.push(value);
    };
    const next = () => {
      if (!running) return;
      setTimeout(capture, 0);
      requestAnimationFrame(next);
    };
    requestAnimationFrame(next);
  });
  await action();
  await frames(page, 5);
  const values = await page.evaluate(() => window.stopComposerSampling());
  assert.ok(values.length >= 4, "every-frame sampler must observe the edit");
  const failures = values.filter(value => mode === "following" ? Math.abs(value.gap) > 1 : value.anchor === null || Math.abs(value.anchor) > 1);
  assert.equal(failures.length, 0, `${mode} first failed frames ${JSON.stringify(failures.slice(0, 5))}`);
}

async function paste(input, text) {
  await input.evaluate((element, text) => {
    element.focus();
    const clipboardData = new DataTransfer(); clipboardData.setData("text/plain", text);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    document.execCommand("insertText", false, text);
  }, text);
}

test("multiline Codex drafts preserve the timeline on every frame while typing and streaming", { timeout: 60000 }, async t => {
  const hub = await fixture(t), { page, input } = hub;
  await input.fill("First draft line\nSecond draft line\nThird draft line\nFourth draft line");
  await frames(page, 5);
  await sample(page, "following", () => input.pressSequentially(" steady typing", { delay: 30 }));
  await sample(page, "following", async () => { await input.press("Shift+Enter"); await input.pressSequentially("new line", { delay: 30 }); });
  assert.equal((await input.inputValue()).split("\n").length, 5);
  await sample(page, "following", async () => { await input.press("Control+Home"); await input.press("End"); await input.press("Delete"); await input.press("Control+End"); });
  assert.equal((await input.inputValue()).split("\n").length, 4);
  await sample(page, "following", async () => {
    await input.press("Shift+Enter"); await input.pressSequentially("/");
    await expect(page.locator(".slash-menu")).toBeVisible();
    await input.press("Backspace"); await expect(page.locator(".slash-menu")).toHaveCount(0);
    await input.press("Backspace");
  });
  const timer = setInterval(() => hub.stream(), 65);
  try { await sample(page, "following", () => input.pressSequentially(" typing with streaming events", { delay: 30 })); }
  finally { clearInterval(timer); }
  await expect(page.getByText(/^Streamed update \d+$/).last()).toBeVisible();
  const wrapBoundary = await input.evaluate(element => {
    const style = getComputedStyle(element), context = document.createElement("canvas").getContext("2d");
    context.font = style.font;
    const width = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return Math.floor(width / context.measureText("x").width) - 1;
  });
  await input.fill("A multiline draft\n" + "x".repeat(wrapBoundary)); await frames(page);
  const beforeWrap = await input.evaluate(element => element.clientHeight);
  await sample(page, "following", () => input.pressSequentially("xxxx", { delay: 40 }));
  assert.ok(await input.evaluate(element => element.clientHeight) > beforeWrap, "typing crosses a visual wrap boundary");
  await sample(page, "following", async () => { for (let index = 0; index < 4; index++) await input.press("Backspace"); });
  assert.equal(await input.evaluate(element => element.clientHeight), beforeWrap);
  await page.locator(".timeline-scroll").evaluate(element => { element.scrollTop -= 900; element.dispatchEvent(new Event("scroll")); });
  await frames(page, 6);
  await expect(page.locator(".new-content")).toBeVisible();
  const historyTimer = setInterval(() => hub.stream(), 65);
  try { await sample(page, "anchored", async () => { await input.pressSequentially(" while reading history", { delay: 25 }); await input.press("Shift+Enter"); await input.press("Backspace"); }); }
  finally { clearInterval(historyTimer); }
  await sample(page, "anchored", async () => {
    await input.press("Shift+Enter"); await input.pressSequentially("/");
    await expect(page.locator(".slash-menu")).toBeVisible();
    await input.press("Backspace"); await expect(page.locator(".slash-menu")).toHaveCount(0);
    await input.press("Backspace");
  });
  await sample(page, "anchored", async () => {
    await input.press("Control+A");
    await paste(input, Array.from({ length: 40 }, (_, index) => `History draft line ${index + 1}`).join("\n"));
  });
  assert.equal(await input.evaluate(element => element.clientHeight), await input.evaluate(element => parseFloat(getComputedStyle(element).maxHeight)));
  await sample(page, "anchored", async () => { await input.press("Control+A"); await input.pressSequentially("Short history draft"); });
  assert.ok(await input.evaluate(element => element.clientHeight < 50));
});

test("composer handles paste, shrinking, restored drafts and width changes", { timeout: 60000 }, async t => {
  const hub = await fixture(t), { page, input, sessions } = hub;
  const pasted = Array.from({ length: 40 }, (_, index) => `Pasted line ${index + 1}`).join("\n");
  await sample(page, "following", () => paste(input, pasted));
  await expect(input).toHaveValue(pasted);
  const maximum = await input.evaluate(element => ({ height: element.clientHeight, content: element.scrollHeight, max: parseFloat(getComputedStyle(element).maxHeight) }));
  assert.ok(maximum.height <= maximum.max && maximum.content > maximum.height);
  await input.press("Control+Home"); await input.press("Control+End"); await frames(page);
  assert.ok(await input.evaluate(element => element.scrollTop > 0));
  await sample(page, "following", async () => { await input.press("Control+A"); await input.pressSequentially("Short draft"); });
  assert.ok(await input.evaluate(element => element.clientHeight < 50));
  const restored = "Restore this multiline draft\n" + "wrapped text ".repeat(35);
  await input.fill(restored); await frames(page);
  await page.evaluate(id => { location.hash = `#/s/${encodeURIComponent(id)}`; }, sessions[1].sessionId);
  await expect(input).toHaveValue("");
  await page.evaluate(id => { location.hash = `#/s/${encodeURIComponent(id)}`; }, sessions[0].sessionId);
  await expect(input).toHaveValue(restored); await frames(page, 5);
  for (const width of [390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 }); await frames(page, 6);
    await expect(input).toHaveValue(restored);
    const layout = await input.evaluate(element => ({ height: element.clientHeight, scroll: element.scrollHeight,
      max: parseFloat(getComputedStyle(element).maxHeight), overflow: document.documentElement.scrollWidth - innerWidth }));
    assert.ok(layout.height > 24 && layout.height <= layout.max);
    assert.ok(layout.height === layout.scroll || layout.height === layout.max, JSON.stringify(layout));
    assert.ok(layout.overflow <= 1);
    await sample(page, "following", () => input.pressSequentially(" x"));
    await input.press("Backspace"); await input.press("Backspace");
  }
  for (const key of ["End", "Home"]) {
    await page.locator(".sidebar-resize").press(key); await frames(page, 5);
    const layout = await input.evaluate(element => ({ height: element.clientHeight, content: element.scrollHeight,
      max: parseFloat(getComputedStyle(element).maxHeight) }));
    assert.ok(layout.height === layout.content || layout.height === layout.max, JSON.stringify(layout));
    await sample(page, "following", () => input.pressSequentially(" x"));
    await input.press("Backspace"); await input.press("Backspace");
  }
});
