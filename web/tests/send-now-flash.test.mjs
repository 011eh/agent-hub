import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { pendingUserMessages } from "../src/sessionSends.ts";

const createdAt = "2026-12-12T10:00:00.000Z";
const sessionId = "local:codex:send-now";
const job = (extra = {}) => ({
  id: "job", clientRequestId: "request", sessionId, kind: "codex", state: "running",
  prompt: "Send this now", attempts: 1, createdAt, startedAt: createdAt, ...extra,
});
const send = (value, extra = {}) => ({
  id: "request", jobId: value.id, job: value, baseSeq: 10, queued: false, tokens: [], ...extra,
});
const message = (extra = {}) => ({
  k: "msg", role: "user", key: "m:transcript:0", text: "Send this now", seq: 11,
  ts: createdAt, streaming: false, ...extra,
});

test("an immediate send keeps its optimistic message during native admission", () => {
  const admitting = job({ nativeAdmission: { clientId: "job" } });
  const delivery = pendingUserMessages([send(admitting, { immediate: true })], [admitting], []);
  assert.deepEqual(delivery.echoes.map(block => block.key), ["send:request"]);
  const echoed = pendingUserMessages([send(admitting, { immediate: true })], [admitting], [message()]);
  assert.deepEqual(echoed.echoes, []);
  assert.equal(echoed.delivered.has(admitting.id), true);
});

test("terminal jobs cannot leave a duplicate optimistic message behind", () => {
  for (const state of ["completed", "failed", "cancelled"]) {
    const finished = job({ state, nativeAdmission: { clientId: "job" } });
    for (const jobs of [[finished], []]) {
      const delivery = pendingUserMessages([send(finished)], jobs, [message({ seq: 5 })]);
      assert.deepEqual(delivery.echoes, [], `${state}, catalog present: ${jobs.length > 0}`);
      assert.deepEqual(pendingUserMessages([send(finished)], jobs, []).echoes, [], `${state} without loaded history`);
    }
  }
});

test("completion waits briefly for transcript delivery and expires the unmatched echo", () => {
  const running = job();
  const completed = job({ state: "completed" });
  assert.equal(pendingUserMessages([send(running)], [completed], []).echoes.length, 1);
  assert.equal(pendingUserMessages([send(completed, { echoUntil: Date.now() + 1000 })], [completed], []).echoes.length, 1);
  assert.deepEqual(pendingUserMessages([send(completed, { echoUntil: Date.now() - 1 })], [completed], []).echoes, []);
});

test("a reconciled send cannot reappear when its job or transcript leaves the current window", () => {
  const optimistic = job({ state: "queued", startedAt: undefined });
  const delivery = pendingUserMessages([send(optimistic, { delivered: true })], [], []);
  assert.deepEqual(delivery.echoes, []);
});

test("an acknowledged job removed from the catalog cannot revive its optimistic echo", () => {
  const stale = job();
  assert.deepEqual(pendingUserMessages([send(stale)], [], [message({ seq: 1 })]).echoes, []);
  assert.deepEqual(pendingUserMessages([send(stale)], [], []).echoes, []);
});

test("new transcript messages can reconcile below the saved sequence without claiming old identical text", () => {
  const running = job();
  const pending = send(running, { baseMessageKeys: ["m:previous:0"] });
  const previous = message({ key: "m:previous:0", seq: 4 });
  assert.equal(pendingUserMessages([pending], [running], [previous]).echoes.length, 1);
  const delivery = pendingUserMessages([pending], [running], [previous, message({ seq: 5 })]);
  assert.deepEqual(delivery.echoes, []);
  assert.equal(delivery.delivered.has(running.id), true);
});

test("native transcript timestamps can precede the job start acknowledgement", () => {
  const running = job({ startedAt: "2026-12-12T10:00:00.050Z", forwardedInput: {} });
  const delivery = pendingUserMessages([], [running], [message()]);
  assert.equal(delivery.delivered.has(running.id), true);
});

test("Claude suffixed identities reconcile immediate and cancelled sends", () => {
  for (const state of ["running", "completed", "cancelled"]) {
    const forwarded = job({ kind: "claude", state, forwardedInput: { uuid: "native-input", priority: "now" } });
    const delivery = pendingUserMessages([send(forwarded, { immediate: true })], [forwarded], [
      message({ key: "m:native-input:0", seq: 1, ts: "2026-12-12T09:59:59Z" }),
    ]);
    assert.deepEqual(delivery.echoes, []);
    assert.equal(delivery.delivered.has(forwarded.id), true);
  }
});

test("replacement Claude transcript UUIDs reconcile queued and immediate sends using saved message identities", () => {
  for (const priority of ["later", "now"]) {
    const forwarded = job({ kind: "claude", forwardedInput: { uuid: "admitted-uuid", priority } });
    const previous = message({ key: "m:previous:0", seq: 4 });
    const pending = send(forwarded, { queued: priority === "later", immediate: priority === "now", baseMessageKeys: [previous.key] });
    const delivery = pendingUserMessages([pending], [forwarded], [previous, message({ key: "m:replacement-uuid:0" })]);
    assert.deepEqual(delivery.echoes, []);
    assert.equal(delivery.rowKeys.get("m:replacement-uuid:0"), "send:request");
  }
});

test("finished plain inputs reserve their real message before an identical later native send", () => {
  const previous = job({ id: "previous", clientRequestId: "previous-request", state: "completed", queueOrder: 1 });
  const next = job({ id: "next", queueOrder: 2, forwardedInput: { nativeQueue: true, uuid: "next-input", priority: "later" } });
  const delivery = pendingUserMessages([send(next, { queued: true })], [previous, next], [message()]);
  assert.equal(delivery.delivered.has(previous.id), true);
  assert.equal(delivery.delivered.has(next.id), false);
  assert.deepEqual(delivery.echoes, []);
});

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
async function fixture(t, kind) {
  const at = new Date().toISOString();
  const session = { sessionId, nativeId: "send-now", machine: "local", kind, title: "Send now regression", cwd: "D:/work",
    status: "running", startedAt: at, updatedAt: at, capabilities: { control: true, status: true, liveDelta: true } };
  const state = { jobs: [], posts: [], events: [], catalogStreams: new Set(), detailStreams: new Set(),
    acknowledge: Promise.withResolvers(), promote: Promise.withResolvers(), promotions: 0, failPromotion: false };
  const frame = (response, type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const publishJob = job => {
    state.jobs = [job, ...state.jobs.filter(value => value.id !== job.id)];
    for (const stream of state.catalogStreams) frame(stream, "job", job);
  };
  const publishMessage = (text, itemId) => {
    const event = { sessionId, seq: state.events.length + 1, ts: new Date().toISOString(), type: "message", role: "user", text, itemId };
    state.events.push(event);
    for (const stream of state.detailStreams) frame(stream, "event", event);
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const json = (value, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (url.pathname === "/api/stream" || url.pathname === "/api/sessions/stream") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); response.write(": connected\n\n");
      const streams = url.searchParams.has("session") ? state.detailStreams : state.catalogStreams;
      streams.add(response); request.on("close", () => streams.delete(response)); return;
    }
    if (url.pathname === "/api/sessions") return json([session]);
    if (url.pathname === "/api/machines") return json([{ name: "local", local: true, online: true }]);
    if (url.pathname === "/api/health") return json({ sources: [kind], controlAllowed: true });
    if (url.pathname === "/api/composer/configuration") return json({ defaults: {}, effective: {} });
    if (url.pathname.endsWith("/events")) return json({ items: state.events, nextCursor: state.events.length, hasMore: false });
    if (url.pathname === "/api/jobs" && request.method === "POST") {
      let raw = ""; for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw); state.posts.push(body);
      const queued = job({ id: `job-${state.posts.length}`, kind, prompt: body.prompt, clientRequestId: body.clientRequestId,
        createdAt: new Date().toISOString(), state: "queued", startedAt: undefined });
      publishJob(queued);
      await state.acknowledge.promise;
      return json(state.jobs.find(value => value.id === queued.id), 201);
    }
    if (url.pathname.endsWith("/send-queued")) {
      state.promotions++;
      await state.promote.promise;
      return state.failPromotion ? json({ error: "promotion failed" }, 503) : json({}, 204);
    }
    if (url.pathname === "/api/jobs") {
      const filter = url.searchParams.get("state"); return json(state.jobs.filter(value => !filter || value.state === filter));
    }
    if (url.pathname.startsWith("/api/")) return json([]);
    try {
      const file = resolve(dist, url.pathname === "/" ? "index.html" : `.${url.pathname}`);
      const bytes = await readFile(file);
      response.writeHead(200, { "content-type": ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css" })[extname(file)] ?? "application/octet-stream" });
      response.end(bytes);
    } catch { json({}, 404); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const page = await browser.newPage();
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  t.after(async () => {
    state.acknowledge.resolve(); state.promote.resolve();
    await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    assert.deepEqual(errors, []);
  });
  const go = async () => {
    await page.goto(`http://127.0.0.1:${server.address().port}/#/s/${encodeURIComponent(sessionId)}`);
    await page.waitForFunction(() => document.querySelector(".connection.connected") && document.querySelector(".composer textarea"));
  };
  const settleFrames = () => page.evaluate(async () => {
    for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame);
  });
  return { page, state, publishJob, publishMessage, go, settleFrames };
}

for (const kind of ["codex", "claude"]) test(`${kind} immediate sending never displays the queued strip during SSE admission`, { timeout: 30000 }, async t => {
  const f = await fixture(t, kind), { page, state } = f;
  await f.go();
  await page.evaluate(() => {
    window.queuedFlashes = [];
    new MutationObserver(() => {
      for (const row of document.querySelectorAll(".queued-message-prompt")) window.queuedFlashes.push(row.textContent);
    }).observe(document.querySelector(".session-control-footer"), { childList: true, subtree: true });
  });
  const input = page.locator(".composer textarea");
  await input.fill("Immediate regression prompt"); await input.press("Control+Enter");
  await expect.poll(() => state.posts.length).toBe(1);
  assert.equal(state.posts[0].interrupt, true);
  const sent = page.locator(".message-user").filter({ hasText: "Immediate regression prompt" });
  await expect(sent).toHaveCount(1);
  let current = state.jobs[0];
  const stages = [
    { nativeAdmission: { clientId: current.id } },
    { forwardedInput: { nativeQueue: true, uuid: "native-regression", priority: "later" } },
    { forwardedInput: { nativeQueue: true, uuid: "native-regression", priority: "now" } },
  ];
  for (const stage of stages) {
    current = { ...current, state: "running", nativeAdmission: undefined, ...stage };
    f.publishJob(current); await f.settleFrames();
    await expect(sent).toHaveCount(1);
    await expect(page.locator(".queued-message")).toHaveCount(0);
  }
  f.publishMessage(current.prompt, kind === "claude" ? "native-regression:0" : "unrelated-transcript:0");
  state.acknowledge.resolve(); await f.settleFrames();
  await expect(sent).toHaveCount(1);
  f.publishJob({ ...current, state: "completed" }); await f.settleFrames();
  await expect(sent).toHaveCount(1);
  assert.deepEqual(await page.evaluate(() => window.queuedFlashes), []);
  await page.reload(); await expect(sent).toHaveCount(1);
});

for (const kind of ["codex", "claude"]) for (const fails of [false, true]) test(`${kind} promotion hides the strip in flight and ${fails ? "restores recall after failure" : "stays hidden after acknowledgement"}`, { timeout: 30000 }, async t => {
  const f = await fixture(t, kind), { page, state } = f;
  const queued = job({ kind, prompt: "Existing native queued input", createdAt: new Date().toISOString(),
    forwardedInput: { nativeQueue: true, uuid: "native-promote", priority: "later" } });
  f.publishJob(queued); state.failPromotion = fails;
  await f.go();
  await expect(page.locator(".queued-message")).toHaveCount(1);
  await page.locator(".composer textarea").press("Control+Enter");
  await expect.poll(() => state.promotions).toBe(1);
  await expect(page.locator(".queued-message")).toHaveCount(0);
  if (!fails) f.publishJob({ ...queued, forwardedInput: { ...queued.forwardedInput, priority: "now" } });
  state.promote.resolve(); await f.settleFrames();
  await expect(page.locator(".queued-message")).toHaveCount(fails ? 1 : 0);
  if (fails) {
    await expect(page.locator(".composer-error")).toContainText("promotion failed");
    await expect(page.locator(".queued-message-actions button")).toHaveCount(1);
  }
});

test("a terminal send with an unmatched native echo renders one user message through later sends and reload", { timeout: 30000 }, async t => {
  const f = await fixture(t, "claude"), { page, state } = f;
  await f.go();
  const input = page.locator(".composer textarea");
  await input.fill("Previous duplicate regression"); await input.press("Control+Enter");
  await expect.poll(() => state.posts.length).toBe(1);
  const current = state.jobs[0];
  // The native transcript can replace the admission UUID during an immediate send.
  f.publishJob({ ...current, state: "running", forwardedInput: { uuid: "admitted-uuid", priority: "now" } });
  f.publishMessage(current.prompt, "replacement-uuid:0");
  await f.settleFrames();
  const previous = page.locator(".message-user").filter({ hasText: current.prompt });
  await expect(previous).toHaveCount(1);
  f.publishJob({ ...current, state: "completed", forwardedInput: { uuid: "admitted-uuid", priority: "now" } });
  state.acknowledge.resolve(); await f.settleFrames();
  await expect(previous).toHaveCount(1);
  await input.fill("Next prompt"); await input.press("Control+Enter");
  await expect.poll(() => state.posts.length).toBe(2);
  await expect(previous).toHaveCount(1);
  await page.reload(); await expect(previous).toHaveCount(1);
});
