import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";

async function fixture(t, language = "en", kind = "codex", eventCount = 100) {
  const now = new Date().toISOString();
  const sessions = ["one", "two"].map(nativeId => ({
    sessionId: `local:${kind}:${nativeId}`, nativeId, title: `Action status ${nativeId}`,
    machine: "local", kind, cwd: "D:/work/action-status", status: "idle",
    startedAt: now, updatedAt: now, lastPromptAt: now,
    capabilities: { control: true, liveDelta: true, status: true },
  }));
  const records = new Map(sessions.map(session => [session.sessionId, Array.from({ length: eventCount }, (_, index) => ({
    sessionId: session.sessionId, seq: index + 1, ts: now, type: "message", role: index % 2 ? "assistant" : "user",
    text: `Message ${index + 1}\n${"A long conversation makes scroll position changes visible. ".repeat(3)}`,
  }))]));
  const jobs = new Map(), streams = new Set();
  let submitHandler;
  const broadcast = (event, value) => {
    for (const stream of streams) if (!stream.id) stream.response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  };
  const sendJob = job => { jobs.set(job.id, job); broadcast("job", job); };
  const updateSession = patch => { Object.assign(sessions[0], patch); broadcast("session", sessions[0]); };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const json = value => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (url.pathname === "/api/stream" || url.pathname === "/api/sessions/stream") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.write(": connected\n\n");
      const stream = { response, id: url.searchParams.get("session") };
      streams.add(stream); request.on("close", () => streams.delete(stream)); return;
    }
    if (url.pathname === "/api/sessions") return json(sessions);
    if (url.pathname === "/api/machines") return json([{ name: "local", local: true, online: true }]);
    if (url.pathname === "/api/health") return json({ sources: [kind], controlAllowed: true });
    if (url.pathname === "/api/models") return json([{ id: "fixture", label: "Fixture model" }]);
    if (url.pathname === "/api/composer/configuration") return json({ defaults: { sandbox: "workspace-write", approvalPolicy: "on-request" } });
    if (url.pathname === "/api/commands") return json(["compact", "review"].map(name => ({ name, group: "session", source: "hub", description: name })));
    if (url.pathname === "/api/jobs" && request.method === "POST" && submitHandler) {
      let body = ""; for await (const part of request) body += part;
      return submitHandler(JSON.parse(body), json);
    }
    if (url.pathname === "/api/jobs") return json([...jobs.values()].filter(job => !url.searchParams.has("state") || job.state === url.searchParams.get("state")));
    if (url.pathname.endsWith("/events")) {
      const id = decodeURIComponent(url.pathname.split("/")[3]);
      const since = Number(url.searchParams.get("since") ?? -1), before = Number(url.searchParams.get("before") ?? Infinity);
      const items = (records.get(id) ?? []).filter(record => record.seq > since && record.seq < before);
      return json({ items, nextCursor: items.at(-1)?.seq ?? since, hasMore: false });
    }
    if (url.pathname.startsWith("/api/")) return json([]);
    try {
      const file = resolve("dist", url.pathname === "/" ? "index.html" : `.${url.pathname}`);
      if (!file.startsWith(resolve("dist"))) { response.writeHead(404); response.end(); return; }
      const bytes = await readFile(file);
      response.writeHead(200, { "content-type": ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" })[extname(file)] ?? "application/octet-stream" });
      response.end(bytes);
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const page = await browser.newPage({ locale: language === "zh" ? "zh-CN" : "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  await page.addInitScript(language => localStorage.setItem("hub.language", JSON.stringify(language)), language);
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
  await frames(page, 6);
  return { page, sessions, sendJob, updateSession,
    onSubmit(handler) { submitHandler = handler; },
    clearEvents() { records.set(sessions[0].sessionId, []); },
    emit(body, ts = new Date().toISOString()) {
      const items = records.get(sessions[0].sessionId);
      const record = { sessionId: sessions[0].sessionId, seq: (items.at(-1)?.seq ?? 0) + 1, ts, ...body };
      items.push(record);
      for (const stream of streams) if (stream.id === record.sessionId) stream.response.write(`event: event\ndata: ${JSON.stringify(record)}\n\n`);
      return record;
    },
    job(patch = {}) {
      return { id: "compact-action", kind, sessionId: sessions[0].sessionId, prompt: "/compact", action: "compact",
        state: "queued", createdAt: new Date().toISOString(), ...patch };
    },
  };
}

async function frames(page, count = 4) {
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
    window.stopActionSampling = () => { running = false; return samples; };
    const capture = () => {
      if (!running) return;
      samples.push({ top: scroll.scrollTop, height: scroll.clientHeight,
        gap: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
        anchor: anchor?.isConnected ? anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - initial : null });
    };
    const next = () => {
      if (!running) return;
      // Read after this frame's layout and ResizeObserver notifications.
      setTimeout(capture, 0);
      requestAnimationFrame(next);
    };
    requestAnimationFrame(next);
  });
  await action(); await frames(page, 5);
  const values = await page.evaluate(() => window.stopActionSampling());
  assert.ok(values.length >= 4, "the sampler must observe status transitions on every frame");
  const failures = values.filter(value => mode === "following" ? Math.abs(value.gap) > 1 : value.anchor === null || Math.abs(value.anchor) > 1);
  assert.equal(failures.length, 0, `${mode} failed frames ${JSON.stringify(failures.slice(0, 5))}`);
}

async function aboveComposer(page) {
  const placement = await page.locator(".composer-action-status").evaluate(element => {
    const form = document.querySelector(".composer"), status = element.getBoundingClientRect(), box = form.getBoundingClientRect();
    return { above: status.bottom <= box.top, before: Boolean(element.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING),
      overflow: document.documentElement.scrollWidth - innerWidth, width: status.width, formWidth: box.width,
      legacy: document.querySelectorAll(".composer-notice").length };
  });
  assert.equal(placement.above, true);
  assert.equal(placement.before, true);
  assert.ok(placement.overflow <= 1);
  assert.equal(placement.width, placement.formWidth);
  assert.equal(placement.legacy, 0);
}


for (const language of ["zh", "en"]) test(`compaction moves from queued strip to timeline and keeps scroll stable (${language})`, { timeout: 60000 }, async t => {
  const hub = await fixture(t, language), { page } = hub;
  const status = page.locator(".composer-action-status"), row = page.locator(".compaction-row");
  const queued = language === "zh" ? "上下文压缩已排队" : "Context compaction queued";
  const running = language === "zh" ? "正在压缩上下文…" : "Compacting context…";
  const done = language === "zh" ? "上下文已压缩" : "Context compacted";
  let job = hub.job();
  await sample(page, "following", async () => { hub.sendJob(job); await expect(status).toHaveText(queued); });
  await expect(row).toHaveCount(0); await aboveComposer(page);
  await page.reload(); await expect(status).toHaveText(queued);
  await expect(page.locator(".timeline-scroll")).toHaveAttribute("aria-busy", "false"); await frames(page, 6);
  job = { ...job, state: "running", startedAt: new Date().toISOString() };
  await sample(page, "following", async () => { hub.sendJob(job); await expect(row).toContainText(running); });
  await expect(status).toHaveCount(0); await expect(row.locator(".spinner")).toHaveCount(1);
  assert.equal(await row.locator(".spinner").evaluate(element => getComputedStyle(element).animationName), "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  assert.equal(await row.locator(".spinner").evaluate(element => getComputedStyle(element).animationName), "spin");
  await page.emulateMedia({ reducedMotion: "reduce" });
  const elapsed = row.locator(".compaction-elapsed"), firstElapsed = await elapsed.innerText();
  await expect.poll(() => elapsed.innerText()).not.toBe(firstElapsed);
  for (const session of [hub.sessions[1], hub.sessions[0]]) {
    await page.evaluate(id => { location.hash = `#/s/${encodeURIComponent(id)}`; }, session.sessionId);
    await expect(page.locator(".session-tab.selected .tab-title")).toHaveText(session.title);
    if (session === hub.sessions[1]) await expect(row).toHaveCount(0);
    else await expect(row).toContainText(running);
  }
  await page.reload(); await expect(row).toContainText(running);
  await expect(page.locator(".timeline-scroll")).toHaveAttribute("aria-busy", "false"); await frames(page, 6);
  hub.updateSession({ status: "compacting" });
  hub.emit({ type: "tool_call", callId: "compact-native", name: "context_compaction", compaction: {} });
  await expect(row).toHaveCount(1);
  await expect(row.locator("button")).toHaveCount(0);
  hub.emit({ type: "tool_call_update", callId: "compact-native", status: "completed", compaction: { beforeTokens: 141764, afterTokens: 10228, durationMs: 31642, trigger: "manual" } });
  hub.updateSession({ status: "idle" });
  job = { ...job, state: "completed", endedAt: new Date().toISOString() };
  await sample(page, "following", async () => { hub.sendJob(job); await expect(row).toContainText(done); });
  await expect(row).toHaveCount(1); await expect(row).toContainText("141,764 → 10,228 tokens");
  await expect(row).toContainText("31s"); await expect(status).toHaveCount(0);
  await page.reload(); await expect(row).toHaveCount(1); await expect(row).toContainText(done);
  await frames(page, 6);
  await page.locator(".timeline-scroll").evaluate(element => { element.scrollTop -= 900; element.dispatchEvent(new Event("scroll")); });
  await frames(page, 6); await expect(page.locator(".new-content")).toBeVisible();
  const next = hub.job({ id: "second-compaction", state: "running", createdAt: new Date().toISOString(), startedAt: new Date(Date.now() + 2000).toISOString() });
  await sample(page, "anchored", async () => { hub.sendJob(next); await frames(page, 4); });
  await sample(page, "anchored", async () => { hub.sendJob({ ...next, state: "failed", error: "Compaction timed out", endedAt: new Date(Date.now() + 3000).toISOString() }); await frames(page, 4); });
  await expect(page.locator(".composer-error")).toHaveCount(0);
});

test("manual compaction has immediate timeline feedback before the POST and native records complete", { timeout: 60000 }, async t => {
  const hub = await fixture(t, "en", "codex", 0), { page } = hub;
  let requestBody, respond;
  hub.onSubmit((body, json) => { requestBody = body; respond = json; });
  await page.locator(".composer textarea").fill("/compact");
  await page.locator(".composer textarea").press("Enter");
  const row = page.locator(".compaction-row");
  await expect(row).toContainText("Compacting context…");
  await expect.poll(() => Boolean(respond)).toBe(true);
  const job = hub.job({ id: "accepted", clientRequestId: requestBody.clientRequestId, state: "running", startedAt: new Date().toISOString() });
  respond(job); hub.sendJob(job);
  hub.emit({ type: "tool_call", callId: "native", name: "context_compaction", compaction: {} });
  await expect(row).toHaveCount(1);
  const end = new Date().toISOString();
  hub.emit({ type: "tool_call_update", callId: "native", status: "failed", output: "{\"error\":{\"message\":\"Context service unavailable\"}}", compaction: {} }, end);
  hub.emit({ type: "status_changed", status: "error", error: "Context service unavailable" }, end);
  hub.updateSession({ status: "error", compactError: "Context service unavailable", lastError: { message: "Context service unavailable", at: end } });
  hub.sendJob({ ...job, state: "failed", error: "Context service unavailable", endedAt: end });
  await expect(row).toContainText("Context compaction failed");
  await expect(page.getByText("Context service unavailable", { exact: true })).toHaveCount(1);
  await expect(page.locator(".composer-error, .status-error-marker, .session-close-status")).toHaveCount(0);
  await page.reload(); await expect(row).toHaveCount(1);
  await expect(page.getByText("Context service unavailable", { exact: true })).toHaveCount(1);
});

test("external and legacy compaction rows stay visible at every activity detail and disclose only summary content", { timeout: 60000 }, async t => {
  const hub = await fixture(t, "en", "claude", 0), { page } = hub;
  const row = page.locator(".compaction-row");
  hub.updateSession({ status: "compacting" });
  await expect(row).toHaveCount(1); await expect(row).toContainText("Compacting context…");
  await expect(page.locator(".composer-action-status")).toHaveCount(0);
  hub.emit({ type: "tool_call", callId: "auto", name: "context_compaction", compaction: { trigger: "auto" } });
  await expect(row).toHaveCount(1);
  hub.emit({ type: "tool_call_update", callId: "auto", status: "completed", compaction: { summary: "Preserved the active implementation task.", beforeTokens: 200000, afterTokens: 19000 } });
  hub.updateSession({ status: "idle" });
  hub.emit({ type: "tool_call", callId: "boundary-copy", name: "context_compaction", compaction: { beforeTokens: 200000 } });
  await expect(row).toHaveCount(2);
  hub.emit({ type: "tool_call_update", callId: "auto", status: "completed", compaction: { mergedCallIds: ["boundary-copy"] } });
  await expect(row).toHaveCount(1);
  for (const detail of ["compact", "standard", "detailed"]) {
    await page.getByRole("combobox", { name: "Activity detail" }).selectOption(detail);
    await expect(row).toBeVisible();
    await expect(row.locator("button")).toHaveAttribute("aria-expanded", "false");
    assert.equal(await row.evaluate(element => Boolean(element.closest(".tool-group"))), false);
  }
  await row.locator("button").click(); await expect(row).toContainText("Preserved the active implementation task.");
  if (process.env.HUB_UI_REVIEW) {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.getByRole("radio", { name: "Dark", exact: true }).click();
    await frames(page, 4);
    await mkdir(process.env.HUB_UI_REVIEW, { recursive: true });
    await page.screenshot({ path: join(process.env.HUB_UI_REVIEW, "compaction-row-en-dark-390-summary-expanded.png") });
  }
  hub.emit({ type: "other", label: "Context compaction", raw: { compactMetadata: { preTokens: 100000, postTokens: 5000, trigger: "manual", durationMs: 45000 }, replacement_history: ["NEVER SHOW RAW HISTORY"] } });
  await expect(row).toHaveCount(2); await expect(row.last()).toContainText("100,000 → 5,000 tokens");
  await expect(row.last().locator("button")).toHaveCount(0);
  await expect(page.getByText("NEVER SHOW RAW HISTORY")).toHaveCount(0);
});

test("Claude manual compact keeps its command, explanation and output in one expandable row", { timeout: 60000 }, async t => {
  const hub = await fixture(t, "en", "claude", 0), { page } = hub;
  const start = new Date(Date.now() - 87500).toISOString(), end = new Date().toISOString();
  const tag = (itemId, uuid, parentUuid, wrapper, value, ts) => hub.emit({
    type: "message", role: "user", itemId, raw: { uuid, parentUuid },
    injected: { kind: "command", label: "Native command context" },
    text: `<${wrapper}>${value}</${wrapper}>`,
  }, ts);
  hub.emit({ type: "tool_call", name: "context_compaction", callId: "manual", compaction: { trigger: "manual" } }, start);
  hub.emit({ type: "tool_call_update", callId: "manual", status: "completed", compaction: { summary: "Kept the active task." } }, end);
  tag("caveat:0", "caveat", "earlier-summary", "local-command-caveat", "Ran directly in Claude Code.", start);
  tag("invoke:0", "invoke", "caveat", "command-name", "/compact", start);
  tag("invoke:0:part:1", "invoke", "caveat", "command-message", "compact", start);
  tag("invoke:0:part:2", "invoke", "caveat", "command-args", "", start);
  tag("out:0", "out", "invoke", "local-command-stdout", "Compacted", end);
  hub.emit({ type: "message", role: "assistant", text: "Continuing after compaction." }, end);

  await page.reload();
  const row = page.locator(".compaction-row");
  await expect(row).toHaveCount(1);
  await expect(page.getByText("Continuing after compaction.", { exact: true })).toBeVisible();
  await expect(page.locator(".timeline-scroll .injected")).toHaveCount(0);
  const toggle = row.getByRole("button");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  const details = row.locator(".compaction-command");
  for (const value of ["/compact", "Ran directly in Claude Code.", "Compacted"]) {
    await expect(details.getByText(value, { exact: true })).toBeVisible();
  }
  await expect(row.getByText("Kept the active task.", { exact: true })).toBeVisible();
});

test("other slash actions retain composer status and failures", { timeout: 60000 }, async t => {
  const hub = await fixture(t), { page } = hub;
  const status = page.locator(".composer-action-status");
  hub.sendJob({ ...hub.job(), id: "legacy-review", action: undefined, prompt: "/review inspect changes", state: "running", startedAt: new Date().toISOString() });
  await expect(status).toContainText("Running /review"); await aboveComposer(page);
  hub.sendJob({ ...hub.job(), id: "legacy-review", action: undefined, prompt: "/review inspect changes", state: "failed", endedAt: new Date().toISOString(), error: "Fixture action failed" });
  await expect(status).toHaveCount(0);
  await expect(page.locator(".composer-error")).toContainText("Fixture action failed");
  await expect(page.getByText("Fixture action failed", { exact: true })).toHaveCount(1);
});

test("Claude legacy compact jobs derive timeline status from their prompt", { timeout: 60000 }, async t => {
  const hub = await fixture(t, "en", "claude", 0), { page } = hub;
  const row = page.locator(".compaction-row");
  const job = hub.job({ action: undefined, state: "running", startedAt: new Date().toISOString() });
  hub.sendJob(job); await expect(row).toContainText("Compacting context…");
  await page.reload(); await expect(row).toContainText("Compacting context…");
  hub.sendJob({ ...job, state: "completed", endedAt: new Date().toISOString() });
  await expect(row).toContainText("Context compacted"); await expect(page.locator(".composer-action-status")).toHaveCount(0);
});

test("compaction rows fit both languages, themes and 390px layouts", { timeout: 60000 }, async t => {
  for (const language of ["zh", "en"]) {
    const hub = await fixture(t, language, "claude", 0), { page } = hub;
    const row = page.locator(".compaction-row");
    for (const state of ["running", "completed", "failed"]) {
      hub.clearEvents();
      const callId = `visual-${state}`;
      hub.emit({ type: "tool_call", callId, name: "context_compaction", compaction: { trigger: "manual" } }, new Date(Date.now() - 5000).toISOString());
      if (state !== "running") hub.emit({ type: "tool_call_update", callId, status: state,
        ...(state === "failed" ? { output: "The context service is temporarily unavailable. Please try again." }
          : { compaction: { beforeTokens: 141764, afterTokens: 10228, durationMs: 31642 } }) });
      await page.reload();
      await expect(row).toHaveClass(new RegExp(`tool-${state}`));
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const theme of ["light", "dark"]) {
          await page.getByRole("radio", { name: language === "zh" ? theme === "light" ? "浅色" : "深色" : theme === "light" ? "Light" : "Dark", exact: true }).click();
          await frames(page, 4);
          const layout = await row.evaluate(element => ({ overflow: document.documentElement.scrollWidth - innerWidth, clipped: element.scrollWidth - element.clientWidth,
            icon: element.querySelector(".tool-icon").getBoundingClientRect().width, time: getComputedStyle(element.querySelector(".block-time")).display }));
          assert.ok(layout.overflow <= 1 && layout.clipped <= 1, JSON.stringify(layout));
          assert.equal(layout.icon, 14); assert.notEqual(layout.time, "none");
          if (process.env.HUB_UI_REVIEW) {
            await mkdir(process.env.HUB_UI_REVIEW, { recursive: true });
            await page.screenshot({ path: join(process.env.HUB_UI_REVIEW, `compaction-row-${language}-${theme}-${width}-${state}.png`) });
          }
        }
      }
    }
  }
});
