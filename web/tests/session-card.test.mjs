import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

// The automatic layout stretches a few cards to fill the board; layout assertions need the minimum height.
const minimumHeight = page => page.addStyleTag({ content: ".board-cell { --board-cell-h: 186px !important; }" });

async function fixture(t, populate) {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 100,
    fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const at = new Date(Date.now() - 20_000).toISOString();
  const add = (nativeId, values) => store.upsertSession({
    machine: "test", nativeId, sessionId: "test:codex:" + nativeId, title: nativeId, kind: "codex", cwd: "D:/project/cards",
    updatedAt: at, lastPromptAt: at, capabilities: { liveDelta: false, status: true, control: true }, ...values,
  });
  populate({ add, at, store });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US", reducedMotion: "reduce", viewport: { width: 390, height: 910 } });
  const posts = [];
  await page.route("**/api/**", route => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    const path = decodeURIComponent(new URL(request.url()).pathname);
    const body = request.postData() ? request.postDataJSON() : {};
    posts.push({ path, body });
    if (path === "/api/jobs") return route.fulfill({ json: { ...body, id: "job", kind: "codex", state: "queued", createdAt: at, attempts: 0 } });
    return route.fulfill({ status: 204 });
  });
  await page.goto("http://127.0.0.1:" + port + "/#/board");
  await expect(page.locator(".connection.connected")).toBeVisible();
  const card = name => page.locator('[data-card-id="test:codex:' + name + '"]');
  return { page, posts, card, store };
}

test("running action updates stay steady and completion uses the list wave once", { timeout: 60000 }, async t => {
  const { page, card, store } = await fixture(t, ({ add }) => {
    add("live", { status: "running" });
    add("reduced", { status: "running" });
  });
  const live = card("live");
  await expect(live.locator(".sc-action")).toBeVisible();
  const titleOffset = () => live.evaluate(node => node.querySelector("h2").offsetLeft);
  const runningOffset = await titleOffset();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const action = await live.locator(".sc-action .sc-mono").elementHandle();
  const sessionId = "test:codex:live";
  const append = event => store.append({ sessionId, seq: 0, ts: new Date().toISOString(), ...event });
  append({ type: "tool_call", callId: "1", name: "Read", input: { file_path: "report.md" } });
  await expect(live.locator(".sc-action")).toContainText("report.md", { timeout: 10000 });
  assert.equal(await action.evaluate(node => node.isConnected), true);
  await expect(live.locator(".sc-body")).toHaveCSS("animation-name", "none");
  await expect(live.locator(".sc-action .sc-mono")).toHaveCSS("animation-name", "none");
  append({ type: "status_changed", status: "idle", marker: "completed" });
  const wave = page.locator(".board-wave").filter({ has: live });
  await expect(wave).toHaveCount(1);
  assert.deepEqual(await wave.evaluate(node => {
    const style = getComputedStyle(node, "::after");
    return [style.animationName, style.animationDuration, style.maskSize];
  }), ["completion-wave", "1.7s", "360% 100%"]);
  await expect(live.locator(".sc-body")).toHaveCSS("animation-name", "sc-appear");
  await expect(wave).toHaveCount(0);
  await live.getByRole("button", { name: "Mark as read" }).click();
  await expect(live.locator(".sc-heading .status-slot")).toBeVisible();
  assert.equal(await titleOffset(), runningOffset);
  await page.emulateMedia({ reducedMotion: "reduce" });
  append({ sessionId: "test:codex:reduced", type: "status_changed", status: "idle", marker: "completed" });
  await expect(card("reduced")).toHaveClass(/is-unread/);
  await expect(page.locator(".board-wave")).toHaveCount(0);
  await expect(card("reduced").locator(".sc-body")).toHaveCSS("animation-name", "none");
});

test("card Y/A/N require request focus or expansion and respect the 110 character limit", { timeout: 60000 }, async t => {
  const { page, posts, card } = await fixture(t, ({ add, at }) => {
    for (const [name, length] of [["once", 110], ["session", 110], ["long", 111], ["expand", 111]]) {
      const request = { requestId: name, text: "w".repeat(length), options: ["accept", "accept_session", "decline"], at };
      add(name, { status: "waiting_approval", pendingApprovals: [request] });
    }
  });
  await card("long").press("Enter");
  await expect(card("long").locator(".approval-accept")).toBeDisabled();
  await expect(card("long").locator(".approval-accept_session")).toBeDisabled();
  await expect(card("long").locator(".approval-decline")).toBeEnabled();
  await expect(page.locator(".board-dock .approval-action")).toHaveCount(0);
  await card("once").press("y");
  await card("session").press("a");
  await card("long").press("n");
  const request = name => card(name).locator(".sc-command");
  await request("long").press("y");
  await request("long").press("a");
  assert.equal(posts.length, 0);
  await request("long").press("n");
  await expect.poll(() => posts.length).toBe(1);
  await request("once").press("y");
  await expect.poll(() => posts.length).toBe(2);
  await request("session").press("a");
  await expect.poll(() => posts.length).toBe(3);
  await card("expand").press("e");
  const panel = page.getByRole("dialog", { name: "expand" });
  await expect(panel.locator(".approval-accept")).toBeEnabled();
  await panel.press("a");
  await expect.poll(() => posts.length).toBe(4);
  assert.deepEqual(posts.map(({ path, body }) => [path.split("/")[3], body.requestId, body.decision]), [
    ["test:codex:long", "long", "decline"], ["test:codex:once", "once", "accept"],
    ["test:codex:session", "session", "accept_session"], ["test:codex:expand", "expand", "accept_session"],
  ]);
});

test("a panel targets its focused child request and leaves read-only approvals alone", { timeout: 60000 }, async t => {
  const { page, posts, card } = await fixture(t, ({ add, at }) => {
    add("parent", { status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at });
    const waiting = id => ({ status: "waiting_approval", pendingApprovals: [
      { requestId: id, text: "Approval " + id, options: ["accept", "decline"], at },
    ] });
    add("read-only", { ...waiting("locked"), capabilities: { status: true, liveDelta: false, control: false } });
    for (const child of ["first", "second"]) add(child, { ...waiting(child), parentSessionId: "test:codex:parent" });
  });
  await expect(card("read-only").locator(".approval-action")).toHaveCount(0);
  await card("read-only").press("y");
  await expect(card("parent").locator(".status-delegating")).toBeVisible();
  // The waiting children are listed in the card body; a delegating card has no status footer.
  await expect(card("parent").locator('.sc-child[data-waiting="true"]')).toContainText(["Waiting for approval", "Waiting for approval"]);
  await card("parent").press("e");
  const panel = page.getByRole("dialog", { name: "parent" });
  await expect(panel).toBeFocused();
  await expect(panel.locator(".sc-request")).toHaveCount(2);
  await panel.press("y");
  const second = panel.locator(".sc-request").filter({ hasText: "Approval second" });
  await expect(second.locator(".approval-decline")).toBeEnabled();
  await second.press("a");
  await expect(second).toBeFocused();
  await second.press("n");
  await expect.poll(() => posts.length).toBe(1);
  assert.deepEqual(posts[0], { path: "/api/sessions/test:codex:second/approvals", body: { requestId: "second", decision: "decline" } });
});

test("error cards retry only the matching full prompt and stalled cards interrupt only on request", { timeout: 60000 }, async t => {
  const prompt = "Preserve spacing\n  " + "long user prompt ".repeat(20) + "end.";
  const { posts, card } = await fixture(t, ({ add, at, store }) => {
    for (const name of ["failed", "stale-preview"]) {
      add(name, { status: "error", lastError: { at, message: '{"error":{"message":"Connection lost"}}' } });
      const ts = name === "failed" ? at : new Date(Date.parse(at) - 10000).toISOString();
      store.append({ sessionId: "test:codex:" + name, seq: 1, ts, type: "message", role: "user", text: prompt });
    }
    add("stalled", { status: "unknown", stale: true, staleReason: "inactive" });
  });
  await expect(card("failed")).toContainText("Connection lost");
  const retry = name => card(name).getByRole("button", { name: "Retry last message" });
  await expect(retry("failed")).toBeEnabled();
  await expect(retry("stale-preview")).toBeDisabled();
  await retry("failed").click();
  await expect.poll(() => posts.length).toBe(1);
  assert.equal(posts[0].body.prompt, prompt);
  assert.equal(posts[0].body.sessionId, "test:codex:failed");
  await expect(retry("failed")).toBeDisabled();
  await card("stalled").getByRole("button", { name: "Keep waiting" }).click();
  await expect(card("stalled")).toContainText("Waiting for new output");
  await card("stalled").getByRole("button", { name: "Interrupt" }).click();
  await expect.poll(() => posts.length).toBe(2);
  assert.equal(posts[1].path, "/api/sessions/test:codex:stalled/interrupt");
});

test("a stalled card whose interrupt finds no running turn is dismissed instead of failing", { timeout: 60000 }, async t => {
  const { page, card } = await fixture(t, ({ add }) => add("ghost", { status: "unknown", stale: true, staleReason: "inactive" }));
  await page.route(/\/interrupt$/, route => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "No running Codex turn" } } }));
  await expect(card("ghost")).toHaveAttribute("data-state", "stalled");
  await card("ghost").getByRole("button", { name: "Interrupt" }).click();
  await expect(card("ghost")).toHaveAttribute("data-state", "idle");
  await expect(card("ghost")).not.toContainText("No running Codex turn");
  // The dismissal belongs to that turn: a reload keeps it.
  await page.reload();
  await expect(card("ghost")).toHaveAttribute("data-state", "idle");
});

test("expanded recovery shows only the last two actions and keeps confirmation and control checks", { timeout: 60000 }, async t => {
  const prompt = "Retry this\n  exactly";
  const { page, posts, card } = await fixture(t, ({ add, at, store }) => {
    add("problem", { status: "error", lastError: { at, message: '{"error":{"message":"Connection lost"}}' },
      terminal: { state: "open", busy: false } });
    add("quiet", { status: "unknown", stale: true, staleReason: "inactive" });
    add("old", { status: "error" });
    store.append({ sessionId: "test:codex:old", seq: 1, ts: new Date(Date.parse(at) - 5000).toISOString(),
      type: "message", role: "user", text: "Old prompt" });
    for (const name of ["problem", "quiet"]) {
      const sessionId = "test:codex:" + name;
      store.append({ sessionId, seq: 1, ts: at, type: "message", role: "user", text: prompt });
      for (let i = 1; i <= 3; i++) store.append({ sessionId, seq: i + 1, ts: at, type: "tool_call",
        callId: String(i), name: "Read", input: { file_path: "file-" + i } });
    }
  });
  const panel = page.locator(".board-panel");
  const recovery = panel.locator(".board-panel-content > :first-child");
  const retry = recovery.getByRole("button", { name: "Retry last message" });
  await card("old").press("e");
  await expect(panel).toContainText("Old prompt");
  await expect(retry).toBeDisabled();
  await page.keyboard.press("Escape");
  await card("problem").press("e");
  await expect(recovery).toContainText("Connection lost");
  await expect(recovery.locator("code")).toHaveText(["Read file-2", "Read file-3"]);
  // The recovery block holds the last two; the recent actions section only adds the older one.
  await expect(panel.locator(".board-panel-actions .sc-mono")).toHaveText(["Read file-1"]);
  await retry.click();
  await expect(recovery.locator("dialog")).toBeVisible();
  assert.equal(posts.length, 0);
  await recovery.locator("dialog .composer-primary").click();
  await expect.poll(() => posts.length).toBe(1);
  assert.equal(posts[0].body.prompt, prompt);
  assert.equal(posts[0].body.confirmTerminal, true);
  await expect(retry).toBeDisabled();
  await page.keyboard.press("Escape");
  await card("quiet").press("e");
  await expect(recovery).toContainText(/Possibly stalled · No output for \d+s/);
  await expect(recovery.locator("code")).toHaveText(["Read file-2", "Read file-3"]);
  await recovery.getByRole("button", { name: "Keep waiting" }).click();
  await expect(recovery).toContainText("Waiting for new output");
  assert.equal(posts.length, 1);
  await recovery.getByRole("button", { name: "Interrupt" }).click();
  await expect.poll(() => posts.length).toBe(2);
  assert.equal(posts[1].path, "/api/sessions/test:codex:quiet/interrupt");
});

test("running panel hides an earlier reply until the current turn responds", { timeout: 60000 }, async t => {
  const sessionId = "test:codex:running";
  const { card, page, store } = await fixture(t, ({ add, at, store }) => {
    const earlier = new Date(Date.parse(at) - 90_000).toISOString();
    add("running", { status: "running", lastPromptAt: earlier, lastTurnStartedAt: at });
    store.append({ sessionId, seq: 1, ts: earlier, type: "message", role: "user", text: "Initial prompt" });
    store.append({ sessionId, seq: 2, ts: earlier, type: "message", role: "assistant", text: "Previous answer" });
    store.append({ sessionId, seq: 3, ts: earlier, type: "status_changed", status: "idle", marker: "completed" });
    store.append({ sessionId, seq: 4, ts: at, type: "status_changed", status: "running" });
    store.append({ sessionId, seq: 5, ts: at, type: "tool_call", callId: "1", name: "Read", input: { file_path: "notes.md" } });
  });
  const panel = page.locator(".board-panel");
  await card("running").press("e");
  await expect(panel).toContainText("Initial prompt");
  await expect(panel.locator(".board-panel-meta")).toContainText(/Running for \d+s/);
  await expect(panel).not.toContainText(/Latest reply|Previous answer|Latest turn duration/);
  await expect(panel.locator(".board-panel-actions")).toContainText("notes.md");
  await expect(panel.locator(".board-panel-reply")).toHaveCount(0);
  store.append({ sessionId, seq: 6, ts: new Date().toISOString(), type: "message", role: "assistant", text: "**New answer**" });
  await expect(panel.locator(".board-panel-reply strong")).toHaveText("New answer", { timeout: 10000 });
  await expect(panel).toContainText("Latest reply");
});

test("a failed descendant appears on the completed card, in the error filter and as a clickable panel row", { timeout: 60000 }, async t => {
  const summary = "Connection lost " + "while reading the response ".repeat(10);
  const { page, card } = await fixture(t, ({ add, at, store }) => {
    const done = { status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at };
    add("parent", done);
    add("child", { ...done, parentSessionId: "test:codex:parent" });
    add("worker", { status: "error", parentSessionId: "test:codex:child",
      lastError: { at, message: JSON.stringify({ error: { message: summary + "\nStack trace" } }) } });
    add("healthy", done);
    const sessionId = "test:codex:parent";
    store.append({ sessionId, seq: 1, ts: at, type: "message", role: "user", text: "Review changes" });
    store.append({ sessionId, seq: 2, ts: at, type: "message", role: "assistant", text: "Review complete. ".repeat(50) });
  });
  await minimumHeight(page);
  const parent = card("parent");
  await expect(parent).toHaveAttribute("data-state", "completed");
  await expect(parent.locator(".sc-reply")).toContainText("Review complete");
  const warning = parent.locator(".sc-child-error");
  await expect(warning).toHaveText("worker · " + summary.trim());
  await expect(warning.locator("span")).toHaveCSS("text-overflow", "ellipsis");
  assert.deepEqual(await parent.evaluate(node => {
    const style = getComputedStyle(node);
    const line = node.querySelector(".sc-child-error");
    return [node.offsetHeight, node.scrollHeight - node.clientHeight, line.offsetHeight,
      style.getPropertyValue("--sc-stripe").trim() === style.getPropertyValue("--error").trim()];
  }), [186, 0, 16, true]);
  await page.setViewportSize({ width: 1440, height: 900 });
  const counter = page.locator(".counter-error .counter-filter");
  await expect(counter.locator("b")).toHaveText("1");
  await counter.click();
  await expect(card("healthy")).toHaveCount(0);
  await expect(parent).toBeVisible();
  const attention = page.locator(".board-attention button[data-error=true]");
  await expect(attention.locator("small")).toHaveText("Child error");
  await attention.click();
  await expect(parent).toBeFocused();
  await parent.press("e");
  const row = page.locator(".board-panel-child").filter({ hasText: "worker" });
  await expect(row.locator(".sc-line")).toHaveText(summary.trim());
  await row.click();
  await expect(page).toHaveURL(/#\/s\/test%3Acodex%3Aworker$/);
});

test("completed cards fit the prompt, three reply lines, timing and footer in 186px", { timeout: 60000 }, async t => {
  const { page, card } = await fixture(t, ({ add, at, store }) => {
    const meta = { status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at };
    add("done", meta);
    add("worker", { ...meta, parentSessionId: "test:codex:done" });
    add("no-prompt", meta);
    store.append({ sessionId: "test:codex:done", seq: 1, ts: at, type: "message", role: "user", text: "Review\n" + "this ".repeat(80) });
    for (const name of ["done", "no-prompt"]) store.append({ sessionId: "test:codex:" + name, seq: 2, ts: at,
      type: "message", role: "assistant", text: "All checks passed. ".repeat(50) });
  });
  await minimumHeight(page);
  const done = card("done");
  await expect(done.locator(".sc-prompt")).toContainText("You: Review this");
  await expect(done.locator(".sc-prompt")).toHaveCSS("white-space", "nowrap");
  await expect(done.locator(".sc-prompt + .sc-reply")).toHaveCSS("-webkit-line-clamp", "3");
  await expect(done.locator(".sc-footer")).toBeVisible();
  assert.deepEqual(await done.evaluate(node => {
    const reply = node.querySelector(".sc-reply");
    const body = node.querySelector(".sc-body");
    return [node.offsetHeight, node.scrollHeight - node.clientHeight, body.scrollHeight - body.clientHeight,
      Math.floor(reply.offsetHeight / parseFloat(getComputedStyle(reply).lineHeight))];
  }), [186, 0, 0, 3]);
  await expect(card("no-prompt")).toContainText("All checks passed");
  await expect(card("no-prompt").locator(".sc-prompt")).toHaveCount(0);
});

test("running cards list whole recent actions and label the hub's collect prompt", { timeout: 60000 }, async t => {
  const { page, card } = await fixture(t, ({ add, at, store }) => {
    add("busy", { status: "running" });
    add("child", { status: "idle", parentSessionId: "test:codex:busy" });
    const sessionId = "test:codex:busy";
    store.append({ sessionId, seq: 1, ts: at, type: "message", role: "user",
      text: "The following delegated jobs finished and their results remain uncollected. Collect each result." });
    for (let i = 1; i <= 8; i++) store.append({ sessionId, seq: i + 1, ts: at, type: "tool_call",
      callId: String(i), name: "Read", input: { file_path: "step-" + i } });
  });
  await minimumHeight(page);
  const busy = card("busy");
  await expect(busy.locator(".sc-prompt")).toHaveText("Collect delegated results");
  await expect(busy.locator(".sc-action")).toContainText("step-8");
  const visible = () => busy.locator(".sc-timeline").evaluate(box => {
    const bounds = box.getBoundingClientRect();
    const rows = [...box.children].map(row => row.getBoundingClientRect()).filter(row => row.left < bounds.right - 1);
    return { count: rows.length, whole: rows.every(row => row.top >= bounds.top - .5 && row.bottom <= bounds.bottom + .5),
      newestLast: rows.every(row => row.top <= rows[0].top) };
  });
  const small = await visible();
  assert.ok(small.count >= 2 && small.count < 8, String(small.count));
  assert.deepEqual([small.whole, small.newestLast], [true, true]);
  await expect(busy.locator(".sc-details").filter({ hasText: "Running for" })).toBeInViewport({ ratio: 1 });
  await page.addStyleTag({ content: ".board-cell { --board-cell-h: 400px !important; }" });
  await expect.poll(async () => (await visible()).count).toBe(8);
});

test("completed cards show the completion time and reserve green for work in progress", { timeout: 60000 }, async t => {
  const { card } = await fixture(t, ({ add, at, store }) => {
    const asked = new Date(Date.parse(at) - 3 * 3600_000).toISOString();
    add("done", { status: "idle", lastPromptAt: asked, lastTurnMarker: "completed", lastTurnMarkerAt: at });
    store.append({ sessionId: "test:codex:done", seq: 1, ts: asked, type: "message", role: "assistant", text: "Done." });
  });
  const done = card("done");
  await expect(done.locator(".sc-meta time")).toHaveText(/just now|1 ?m/i);
  await expect(done.locator(".sc-result")).toHaveText(/^Took 3h .* · Completed at .*\d\d:\d\d$/);
  const look = () => done.evaluate(node => {
    const style = getComputedStyle(node);
    const token = name => style.getPropertyValue(name).trim();
    return [token("--sc-stripe") === token("--accent"), token("--sc-stripe") === token("--running"),
      getComputedStyle(node.querySelector("h2")).fontWeight];
  });
  await expect(done).toHaveClass(/is-unread/);
  assert.deepEqual(await look(), [true, false, "700"]);
  await done.getByRole("button", { name: "Mark as read" }).click();
  await expect(done).not.toHaveClass(/is-unread/);
  assert.deepEqual(await look(), [false, false, "400"]);
});

test("action lines shorten the directory and keep the whole file name", { timeout: 60000 }, async t => {
  const file = "D:/project/" + "a-rather-long-directory-name/".repeat(6) + "important-report.final.md";
  const { page, card } = await fixture(t, ({ add, at, store }) => {
    add("busy", { status: "running" });
    store.append({ sessionId: "test:codex:busy", seq: 1, ts: at, type: "tool_call", callId: "1", name: "Read", input: { file_path: file } });
  });
  const line = card("busy").locator(".sc-action .sc-mono");
  await expect(line).toHaveAttribute("title", "Read  " + file);
  const layout = () => line.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    const name = node.querySelector(".sc-path-name"), directory = node.querySelector(".sc-path-dir");
    return [name.textContent, name.scrollWidth <= name.clientWidth, name.getBoundingClientRect().right <= bounds.right + .5,
      directory.scrollWidth > directory.clientWidth];
  });
  assert.deepEqual(await layout(), ["/important-report.final.md", true, true, true]);
  await card("busy").press("e");
  await expect(page.getByRole("dialog", { name: "busy" }).locator(".board-panel-actions .sc-path-name")).toBeInViewport({ ratio: 1 });
});


test("a path in the middle of a command keeps its file name visible", { timeout: 60000 }, async t => {
  const command = "Get-Content D:\\project\\" + "a-rather-long-directory-name\\".repeat(6) + "important-report.ts -Tail 5";
  const { card } = await fixture(t, ({ add, at, store }) => {
    add("busy", { status: "running" });
    store.append({ sessionId: "test:codex:busy", seq: 1, ts: at, type: "tool_call", callId: "1", name: "Bash", input: { command } });
  });
  const line = card("busy").locator(".sc-action .sc-mono");
  await expect(line).toHaveAttribute("title", "Bash  " + command);
  assert.deepEqual(await line.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    const name = node.querySelector(".sc-path-name"), directory = node.querySelector(".sc-path-dir");
    return [name.textContent, name.scrollWidth <= name.clientWidth, name.getBoundingClientRect().right <= bounds.right + .5,
      directory.scrollWidth > directory.clientWidth];
  }), ["\\important-report.ts", true, true, true]);
});

test("the footer's subsession count carries a dot only while one is active", { timeout: 60000 }, async t => {
  let update;
  const { card } = await fixture(t, ({ add }) => {
    update = add;
    for (const [name, status] of [["busy", "running"], ["asking", "waiting_approval"], ["quiet", "idle"]]) {
      add(name, { status: "running" });
      add(name + "-child", { status, parentSessionId: "test:codex:" + name });
    }
  });
  const count = name => card(name).locator(".sc-footer > span");
  for (const name of ["busy", "asking", "quiet"]) await expect(count(name)).toHaveText("1 subsession");
  await expect(count("busy").locator(".status-running")).toBeVisible();
  await expect(count("asking").locator(".status-waiting_approval")).toBeVisible();
  await expect(count("quiet").locator(".status-dot")).toHaveCount(0);
  update("busy-child", { status: "idle", parentSessionId: "test:codex:busy" });
  await expect(count("busy").locator(".status-dot")).toHaveCount(0);
});


test("a narrow child row gives up the tool name before the file name", { timeout: 60000 }, async t => {
  const { card } = await fixture(t, ({ add, at, store }) => {
    add("parent", { status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: at });
    add("child", { title: "a child session with a long title", status: "running", parentSessionId: "test:codex:parent" });
    store.append({ sessionId: "test:codex:child", seq: 1, ts: at, type: "tool_call", callId: "1", name: "PowerShell",
      input: { command: "Get-Content D:\\project\\web\\tests\\card-preview.test.mjs -Tail 5" } });
  });
  const name = card("parent").locator(".sc-child .sc-path-name");
  await expect(name).toHaveText("\\card-preview.test.mjs");
  await expect.poll(() => name.evaluate(node => node.scrollWidth <= node.clientWidth &&
    node.getBoundingClientRect().right <= node.parentElement.getBoundingClientRect().right + .5)).toBe(true);
});
