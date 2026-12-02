import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { composerDisabledReason, composerModel, defaultSettings, effectiveComposerSettings, healthAllowsControl, machineAllowsSessionControl, queuedSessionJobs, sortJobs, permissionPreset, presetSettings, requestSettings, newConversationFromHash, newConversationHash, sendsPrompt, sameDirectory, sessionJobError } from "../src/controlState.ts";
import { applyEvents, emptyTimeline } from "../src/timeline.ts";
import { absolutePath, filterCommands, fuzzyPositions, slashTrigger, sortSuggestions } from "../src/composerSuggestions.ts";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=", "base64");

test("failed job errors hide once dismissed or superseded by a later prompt", () => {
  const job = { id: "j1", kind: "claude", state: "failed", prompt: "x", createdAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:02Z", error: "boom" };
  assert.equal(sessionJobError(job, undefined), "boom");
  assert.equal(sessionJobError(job, undefined, "2026-01-01T00:00:01Z"), "boom");
  assert.equal(sessionJobError(job, "j1"), undefined);
  assert.equal(sessionJobError(job, undefined, "2026-01-01T00:00:40Z"), undefined);
  assert.equal(sessionJobError({ ...job, state: "completed" }, undefined), undefined);
});

test("slash boundaries, fuzzy matching and trigger-specific filtering", () => {
  assert.equal(slashTrigger("https://example", 15), undefined);
  assert.equal(slashTrigger("word/compact", 12), undefined);
  assert.deepEqual(slashTrigger("hello\n/cmp", 10), { start: 6, end: 10, prefix: "/", query: "cmp" });
  assert.deepEqual(fuzzyPositions("Compact", "cpt"), [0, 3, 6]);
  assert.equal(fuzzyPositions("compact", "xyz"), undefined);
  const commands = [{ name: "compact", group: "session" }, { name: "coding", group: "skill" }, { name: "check", group: "command" }];
  assert.deepEqual(filterCommands(commands, { prefix: "/", query: "cp" }).map(row => row.name), ["compact"]);
  assert.deepEqual(filterCommands(commands, { prefix: "$", query: "c" }).map(row => row.name), ["coding"]);
  assert.deepEqual(filterCommands(commands, { prefix: "@", query: "" }), []);
  for (const path of ["D:\\outside\\file.png", "D:/outside/file.png", "/tmp/file.png", "\\\\host\\share\\file"]) assert.equal(absolutePath(path), true);
  assert.equal(absolutePath("src/composer.ts"), false);
  const discovered = [{ name: "tools:check", source: "plugin" }, { name: "init", source: "builtin" }, { name: "check", source: "user" }, { name: "new", source: "hub" }, { name: "project", source: "project" }];
  assert.deepEqual(sortSuggestions(discovered).map(row => row.source), ["hub", "builtin", "project", "user", "plugin"]);
});

test("effective composer labels resolve settings and session defaults without storing permission presets", () => {
  const configuration = { defaults: { permissionMode: "bypassPermissions", model: "sonnet", effort: "medium" }, effective: { permissionMode: "plan", model: "sonnet", effort: "high" } };
  assert.deepEqual(defaultSettings("claude"), {});
  assert.deepEqual(effectiveComposerSettings({}, configuration), configuration.effective);
  assert.equal(effectiveComposerSettings({ model: null, effort: null }, configuration).effort, "medium");
  assert.equal(effectiveComposerSettings({}, undefined, { details: { model: { id: "external" }, effort: "high" } }).model, "external");
  assert.equal(permissionPreset("codex", effectiveComposerSettings({}, undefined, { details: { sandbox: "danger-full-access", approvalPolicy: "never" } })), "fullAccess");
  assert.equal(composerModel("claude-sonnet-4-6", [{ id: "sonnet", label: "Sonnet" }]).label, "Sonnet");
});

test("effective Claude defaults, fixed attachment sizes, responsive toolbar, menu placement and send focus", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.defaults = { permissionMode: "bypassPermissions", model: "sonnet", effort: "medium" };
  state.sessions[0].status = "running";
  state.models = [{ id: "sonnet", label: "Sonnet", efforts: ["low", "medium", "high"] }];
  state.commands = Array.from({ length: 60 }, (_, index) => ({ name: `tools:check-${index}`, source: index < 30 ? "plugin" : "project", group: "command", description: "Discovered command" }));
  try {
    await page.addInitScript(() => localStorage.setItem("hub.composerDefaults", JSON.stringify({ claude: { permissionMode: "default" } })));
    await page.goto(`${hub.url}/#/new?cwd=D%3A%2Fwork%2Fcomposer&kind=claude`);
    const input = page.getByRole("textbox", { name: "任务内容", exact: true });
    await page.getByRole("button", { name: "权限 · 完全访问", exact: true }).waitFor();
    await expect(page.getByRole("button", { name: "模型", exact: true })).toHaveText("Sonnet · 中");
    const directory = page.locator(".directory-header").filter({ has: page.getByRole("button", { name: "在此目录新建对话 · D:/work/composer", exact: true }) });
    const positions = () => directory.evaluate(element => ({ dot: element.querySelector(".directory-heading > .status-dot, .directory-heading > .status-slot").getBoundingClientRect().x,
      add: element.querySelector(".directory-new-button").getBoundingClientRect().x, menu: element.querySelector(".directory-menu-button").getBoundingClientRect().x }));
    const beforeHover = await positions();
    await directory.hover(); assert.deepEqual(await positions(), beforeHover);
    assert.ok(beforeHover.dot < beforeHover.add && beforeHover.add < beforeHover.menu);
    await directory.locator(".directory-heading").click(); assert.deepEqual(await positions(), beforeHover);
    await page.locator('input[type="file"]').setInputFiles([{ name: "pixel.png", mimeType: "image/png", buffer: png }, { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") }]);
    await page.locator(".attachment-progress").first().waitFor({ state: "detached" });
    for (const width of [1440, 420, 320]) {
      await page.setViewportSize({ width, height: 860 });
      await input.fill("Wrapped text ".repeat(55));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const layout = await page.locator(".composer").evaluate(form => {
        const input = form.querySelector("textarea"), image = form.querySelector(".attachment-image img"), strip = form.querySelector(".attachment-strip");
        const rect = input.getBoundingClientRect();
        return { imageWidth: image.getBoundingClientRect().width, imageHeight: image.getBoundingClientRect().height, attachmentsAbove: strip.getBoundingClientRect().bottom <= rect.top,
          height: rect.height, overflow: document.documentElement.scrollWidth > innerWidth, clipped: form.scrollWidth > form.clientWidth };
      });
      assert.equal(layout.imageWidth, 72); assert.equal(layout.imageHeight, 72); assert.equal(layout.attachmentsAbove, true);
      assert.ok(layout.height > 24 && layout.height <= 241); assert.equal(layout.overflow, false); assert.equal(layout.clipped, false);
      await page.getByRole("button", { name: "模型", exact: true }).click();
      const menu = page.getByRole("menu", { name: "模型", exact: true }); await menu.waitFor();
      const bounds = await menu.boundingBox(), form = await page.locator(".composer").boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 860);
      assert.ok(bounds.y + bounds.height <= form.y || bounds.y >= form.y + form.height);
      await page.keyboard.press("Escape");
      await input.fill("/"); await page.getByRole("option").first().waitFor();
      assert.equal(await page.locator(".slash-menu").evaluate(element => element.scrollHeight > element.clientHeight), true);
      await input.press("End"); await expect(page.getByRole("option", { selected: true })).toContainText("tools:check-29");
      const slashBounds = await page.getByRole("listbox").boundingBox();
      assert.ok(slashBounds.y >= 0 && slashBounds.y + slashBounds.height <= 860);
      await input.press("Escape");
    }
    await page.getByRole("button", { name: "移除 pixel.png", exact: true }).click();
    await expect(page.locator(".attachment-image")).toHaveCount(0);
    await input.fill("Ready"); await input.press("Shift+Enter"); await input.type("Send");
    assert.equal(await input.inputValue(), "Ready\nSend");
    const posted = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await page.getByRole("button", { name: "发送", exact: true }).click(); await posted;
    await expect(input).toHaveValue(""); await expect(input).toBeFocused();
    assert.equal(Object.hasOwn(state.requests[0], "permissionMode"), false);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("message attachments survive timeline replay and event compaction", () => {
  const base = { sessionId: "local:codex:one", ts: new Date().toISOString() };
  const attachment = { ...base, seq: 1, type: "message", role: "user", text: "", images: [{ src: "/api/sessions/one/images/0" }], files: [{ path: "D:/file.txt", name: "file.txt" }] };
  let timeline = applyEvents(emptyTimeline(), [attachment]);
  timeline = applyEvents(timeline, Array.from({ length: 5001 }, (_, index) => ({ ...base, seq: index + 2, type: "message_delta", itemId: "answer", text: "x" })));
  timeline = applyEvents(timeline, [{ ...base, seq: 0, type: "message", role: "assistant", text: "Earlier" }], "older");
  const block = timeline.blocks.find(value => value.k === "msg" && value.role === "user");
  assert.deepEqual(block.images, attachment.images);
  assert.deepEqual(block.files, attachment.files);
});

test("composer keyboard shortcuts, route encoding and permission request fields", () => {
  assert.equal(sendsPrompt({ key: "Enter" }), true);
  assert.equal(sendsPrompt({ key: "Enter", shiftKey: true }), false);
  assert.equal(sendsPrompt({ key: "Enter", ctrlKey: true }), true);
  assert.equal(sendsPrompt({ key: "Enter", metaKey: true }), true);
  assert.equal(sendsPrompt({ key: "Enter", ctrlKey: true, isComposing: true }), false);
  assert.equal(sendsPrompt({ key: "Enter", metaKey: true, keyCode: 229 }), false);
  const cwd = "D:\\work\\a #&中文";
  assert.deepEqual(newConversationFromHash(newConversationHash(cwd, "claude")), { cwd, kind: "claude" });
  assert.equal(newConversationFromHash("#/s/example"), undefined);
  assert.equal(sameDirectory("D:\\Work\\project\\", "d:/work/project"), true);
  assert.equal(sameDirectory("/work/Project", "/work/project"), false);
  for (const [kind, preset, expected] of [
    ["codex", "guarded", { sandbox: "workspace-write", approvalPolicy: "on-request" }],
    ["codex", "readOnly", { sandbox: "read-only", approvalPolicy: "on-request" }],
    ["codex", "fullAccess", { sandbox: "danger-full-access", approvalPolicy: "never" }],
    ["claude", "ask", { permissionMode: "default" }], ["claude", "acceptEdits", { permissionMode: "acceptEdits" }],
    ["claude", "plan", { permissionMode: "plan" }], ["claude", "fullAccess", { permissionMode: "bypassPermissions" }],
  ]) {
    assert.deepEqual(presetSettings(kind, preset), expected);
    assert.deepEqual(requestSettings(kind, expected), expected);
    assert.equal(permissionPreset(kind, expected), preset);
  }
  assert.deepEqual(requestSettings("agy", { model: "x", effort: "high", permissionMode: "plan", sandbox: "read-only" }), {});
  assert.deepEqual(requestSettings("codex", { model: null, effort: null, approvalPolicy: null, sandbox: null }), { model: null, effort: null, approvalPolicy: null, sandbox: null });
  const session = { sessionId: "local:codex:one", status: "idle", capabilities: { control: true } };
  assert.equal(composerDisabledReason(session, true), undefined);
  assert.equal(composerDisabledReason({ ...session, terminal: { state: "open", busy: true } }, true), "终端执行中");
  assert.equal(composerDisabledReason({ ...session, status: "running" }, true), undefined);
  assert.equal(composerDisabledReason({ ...session, status: "waiting_approval" }, true), "请先处理待审批请求");
  assert.equal(composerDisabledReason({ ...session, status: "running", pendingApprovals: [{}] }, true), "请先处理待审批请求");
  assert.ok(composerDisabledReason({ ...session, capabilities: { control: false } }, true));
  assert.ok(composerDisabledReason(session, false));
  assert.ok(composerDisabledReason({ ...session, stale: true }, true));
  assert.equal(composerDisabledReason(session, true, { local: false, allowed: true }), undefined);
  assert.ok(composerDisabledReason(session, false, { local: false, allowed: true }));
  assert.ok(composerDisabledReason({ ...session, stale: true }, true, { local: false, allowed: true }));
  assert.ok(composerDisabledReason(session, true, { local: true, allowed: false }));
  assert.equal(machineAllowsSessionControl(session, { name: "peer", online: true }), true);
  assert.equal(machineAllowsSessionControl(session, { name: "peer", online: false }), false);
  assert.equal(machineAllowsSessionControl({ ...session, stale: true }, { name: "peer", online: true }), false);
  assert.equal(healthAllowsControl({ controlAllowed: false, directoryFilters: {} }, "localhost"), false);
  assert.equal(healthAllowsControl({ controlAllowed: true }, "192.168.1.2"), true);
  const jobs = Array.from({ length: 110 }, (_, i) => ({ id: String(i), state: "completed", createdAt: String(i).padStart(3, "0") }));
  jobs.push({ id: "old-active", state: "queued", createdAt: "000" });
  assert.equal(sortJobs(jobs).length, 101);
  const job = { sessionId: session.sessionId, state: "queued", createdAt: "2026-01-01T00:00:00Z" };
  const queued = [{ ...job, id: "a", queueOrder: 2 }, { ...job, id: "z", queueOrder: 1 },
    { ...job, id: "running", state: "running" }, { ...job, id: "other", sessionId: "other" }];
  assert.deepEqual(queuedSessionJobs(queued, session.sessionId).map(job => job.id), ["z", "a"]);
});

test("approval identity and options survive timeline folding and older-page replay", () => {
  const approval = { sessionId: "test:codex:one", seq: 1, ts: "2026-11-29T01:00:00Z", type: "approval_request", requestId: "request", callId: "tool", options: ["accept", "accept_session", "decline", "cancel"], text: "Allow execution?" };
  let timeline = applyEvents(emptyTimeline(), [approval]);
  const records = Array.from({ length: 5001 }, (_, i) => ({ sessionId: approval.sessionId, seq: i + 2, ts: approval.ts, type: "message_delta", itemId: "answer", text: "x" }));
  timeline = applyEvents(timeline, records);
  timeline = applyEvents(timeline, [{ ...approval, seq: 0, type: "message", role: "user", text: "Earlier" }], "older");
  const block = timeline.blocks.find(block => block.k === "approval");
  assert.equal(block.requestId, "request");
  assert.equal(block.callId, "tool");
  assert.deepEqual(block.options, approval.options);
  timeline = applyEvents(timeline, [{ sessionId: approval.sessionId, seq: 5003, ts: approval.ts, type: "approval_resolved", requestId: "request", decision: "decline" }]);
  timeline = applyEvents(timeline, Array.from({ length: 5001 }, (_, i) => ({ sessionId: approval.sessionId, seq: i + 5004, ts: approval.ts, type: "message_delta", itemId: "later", text: "y" })));
  const settled = timeline.blocks.find(block => block.k === "approval");
  assert.equal(settled?.resolved, true);
  assert.equal(settled?.decision, "decline");
});

test("session close is shown only for loaded local control, closes idle immediately and confirms busy work", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state, update } = hub;
  try {
    await page.goto(`${hub.url}/#/s/${encodeURIComponent(state.sessions[0].sessionId)}`);
    const button = page.locator('.header-actions button[aria-label="关闭会话"]');
    await page.locator(".session-header h1").waitFor();
    const copyId = page.locator('.header-actions button[aria-label="复制会话 ID"]');
    await expect(copyId).toBeVisible();
    assert.equal(await copyId.getAttribute("title"), "复制会话 ID\none");
    await expect(button).toHaveCount(0);
    update({ loaded: true }); await expect(button).toBeVisible();
    assert.equal(await button.getAttribute("title"), "结束 agent 进程，记录保留，再次发送消息即可恢复");
    assert.equal(await button.evaluate(element => element.nextElementSibling?.getAttribute("aria-haspopup")), "dialog");
    await button.click();
    await expect(page.getByText("已关闭，发送消息即可恢复", { exact: true })).toBeVisible();
    await expect(button).toHaveCount(0);
    assert.equal(state.closes.length, 1);
    assert.equal(await page.locator(".session-close-confirm").count(), 0);
    await expect(page.locator(".session-header h1")).toHaveText("Existing conversation");

    for (const status of ["running", "waiting_approval", "idle"]) {
      if (status === "idle") hub.sendJob({ id: "queued-close", sessionId: state.sessions[0].sessionId, kind: "codex", state: "queued", prompt: "queued", createdAt: new Date().toISOString() });
      update({ loaded: true, status }); await expect(button).toBeVisible();
      await button.click();
      const confirm = page.getByRole("group", { name: "会话正在运行，关闭会停止当前任务并取消排队的消息。", exact: true });
      await expect(confirm).toBeVisible();
      const titleBounds = await page.locator(".session-header .title-row").boundingBox(), confirmBounds = await confirm.boundingBox();
      assert.ok(confirmBounds.y >= titleBounds.y + titleBounds.height);
      const before = state.closes.length;
      await confirm.getByRole("button", { name: "取消", exact: true }).click();
      assert.equal(state.closes.length, before);
      await button.click();
      await confirm.getByRole("button", { name: "关闭会话", exact: true }).click();
      await expect(button).toHaveCount(0);
      assert.equal(state.closes.length, before + 1);
    }

    update({ loaded: true, terminal: { state: "open", holder: "terminal" } }); await expect(button).toHaveCount(0);
    update({ terminal: { state: "closed" }, capabilities: { control: false } }); await expect(button).toHaveCount(0);
    update({ capabilities: { liveDelta: true, status: true, control: true }, machine: "peer" }); await expect(button).toHaveCount(0);
    state.controlAllowed = false; update({ machine: "local" });
    await page.reload(); await expect(button).toHaveCount(0);
    hub.sendJob({ ...state.jobs.find(job => job.id === "queued-close"), state: "cancelled" });
    state.controlAllowed = true; await page.reload(); await expect(button).toBeVisible();
    state.closeFailure = true;
    await button.click();
    await expect(page.getByRole("status").filter({ hasText: "synthetic close failure" })).toBeVisible();
    await expect(button).toBeEnabled();
    state.closeFailure = false;
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    await page.route("**/api/sessions/*/close", async route => { await pending; await route.continue(); });
    await button.click(); await expect(button).toBeDisabled();
    release(); await expect(button).toHaveCount(0);
  } finally { await hub.close(); }
});

test("sidebar rows close loaded local sessions without selecting them and confirm busy work inline", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state, update } = hub;
  try {
    await page.goto(`${hub.url}/#/`);
    const row = page.locator(".session-entry").filter({ has: page.locator('[data-session="local:codex:one"]') });
    const button = row.getByRole("button", { name: "关闭会话 · Existing conversation", exact: true });
    await row.waitFor();
    await expect(button).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^关闭会话 · (Peer|Terminal) conversation$/ })).toHaveCount(0);
    update({ loaded: true }); await expect(button).toHaveCount(1);
    assert.equal(await button.evaluate(element => getComputedStyle(element).opacity), "0");
    await row.hover(); await expect(button).toHaveCSS("opacity", "1");
    const rowBounds = await row.locator(".session-row").boundingBox(), buttonBounds = await button.boundingBox();
    assert.ok(buttonBounds.x + buttonBounds.width <= rowBounds.x + rowBounds.width && buttonBounds.y >= rowBounds.y && buttonBounds.y + buttonBounds.height <= rowBounds.y + rowBounds.height);
    await button.click();
    await expect(button).toHaveCount(0);
    assert.equal(state.closes.length, 1);
    assert.equal(new URL(page.url()).hash, "#/");

    update({ loaded: true, status: "running" });
    await row.hover(); await button.click();
    const confirm = row.getByRole("group", { name: "会话正在运行，关闭会停止当前任务并取消排队的消息。", exact: true });
    await expect(confirm).toBeVisible();
    await page.keyboard.press("Escape"); await expect(confirm).toHaveCount(0);
    await button.click();
    await confirm.getByRole("button", { name: "关闭会话", exact: true }).click();
    await expect(button).toHaveCount(0);
    assert.equal(state.closes.length, 2);

    state.closeFailure = true; update({ loaded: true, status: "idle" });
    await row.hover(); await button.click();
    await expect(row.getByRole("status").filter({ hasText: "synthetic close failure" })).toBeVisible();
    await expect(button).toBeEnabled();
  } finally { await hub.close(); }
});

// Contract fixture stays independent of the backend worker's in-progress implementation.
async function fixture() {
  const now = new Date().toISOString();
  const session = (id, title, extra = {}) => ({ sessionId: `local:codex:${id}`, nativeId: id, title, machine: "local", kind: "codex", cwd: "D:/work/composer", status: "idle", empty: false, startedAt: now, updatedAt: now, lastPromptAt: now, capabilities: { liveDelta: true, status: true, control: true }, ...extra });
  const state = {
    sessions: [session("one", "Existing conversation"), session("remote", "Peer conversation", { machine: "peer" }), session("terminal", "Terminal conversation", { terminal: { state: "open", pid: 24784, busy: false } })],
    machines: [{ name: "local", local: true, online: true }, { name: "peer", online: true }],
    jobs: [], events: new Map(), requests: [], approvals: [], interrupts: [], closes: [], unqueueRequests: [], models: [{ id: "test-model", label: "Test model", efforts: ["low", "medium", "high", "xhigh"] }],
    controlAllowed: true, failure: undefined, pathValid: true, streams: new Set(), details: new Map(), configurations: new Map(),
    commands: [
      ...["compact", "review", "fork", "rename", "undo", "model", "permission", "new"].map(name => ({ name, description: `Run ${name}`, group: "session", source: "hub" })),
      { name: "coding", description: "Coding skill", group: "skill", source: "skill", path: "D:/skills/coding/SKILL.md" },
      { name: "check", description: "Check project", args: "[target]", group: "command", source: "project" },
    ],
    files: [{ path: "D:/work/composer/src/main.ts", relative: "src/main.ts", kind: "file" }],
    uploads: [], uploadFailure: false, paths: new Map(), pathRequests: [], actions: [],
  };
  const frame = (response, event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const broadcast = (event, data) => { for (const response of state.streams) frame(response, event, data); };
  const update = patch => {
    const meta = { ...state.sessions[0], ...patch };
    state.sessions[0] = meta; broadcast("session", meta); return meta;
  };
  const sendJob = job => { state.jobs = [job, ...state.jobs.filter(value => value.id !== job.id)]; broadcast("job", job); };
  const event = (id, value) => {
    const records = state.events.get(id) ?? [];
    const record = { sessionId: id, seq: records.length + 1, ts: now, ...value };
    records.push(record); state.events.set(id, records);
    for (const response of state.details.get(id) ?? []) frame(response, "event", record);
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const json = (body, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (url.pathname === "/api/sessions/stream" || url.pathname === "/api/stream") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); response.write(": connected\n\n");
      const id = url.searchParams.get("session");
      const group = id ? state.details.get(id) ?? new Set() : state.streams;
      if (id) state.details.set(id, group);
      group.add(response); request.on("close", () => group.delete(response)); return;
    }
    if (url.pathname === "/api/sessions") return json(state.sessions);
    if (url.pathname === "/api/machines") return json(state.machines);
    if (url.pathname === "/api/health") return json({ sources: ["codex", "claude", "agy"], controlAllowed: state.controlAllowed });
    if (url.pathname === "/api/models") return json(state.models);
    if (url.pathname === "/api/composer/configuration") {
      const kind = url.searchParams.get("kind");
      const defaults = state.defaults ?? (kind === "claude" ? { permissionMode: "default" } : { sandbox: "workspace-write", approvalPolicy: "on-request" });
      const session = state.sessions.find(value => value.sessionId === url.searchParams.get("sessionId"));
      return json({ defaults, effective: { ...defaults, ...state.configurations.get(session?.sessionId), ...session?.controlSettings } });
    }
    if (url.pathname === "/api/commands") return json(state.commands);
    if (url.pathname === "/api/files/search") return json(state.files);
    if (/^\/api\/(?:uploads\/|sessions\/.+\/images\/)/.test(url.pathname) && request.method === "GET") {
      response.writeHead(200, { "content-type": "image/png" }); response.end(png); return;
    }
    if (url.pathname.endsWith("/events")) {
      const id = decodeURIComponent(url.pathname.split("/")[3]);
      const records = state.events.get(id) ?? [];
      const since = Number(url.searchParams.get("since") ?? -1), before = Number(url.searchParams.get("before") ?? Infinity);
      const limit = Number(url.searchParams.get("limit") ?? 300);
      const eligible = records.filter(record => record.seq > since && record.seq < before);
      const items = url.searchParams.has("tail") || Number.isFinite(before) ? eligible.slice(-limit) : eligible.slice(0, limit);
      return json({ items, nextCursor: items.at(-1)?.seq ?? since, hasMore: eligible.length > items.length });
    }
    if (request.method === "PATCH" && /^\/api\/jobs\/[^/]+$/.test(url.pathname)) {
      const job = state.jobs.find(value => value.id === url.pathname.split("/")[3]);
      if (job?.state !== "queued") return json({ code: "not_queued" }, 409);
      let raw = ""; for await (const chunk of request) raw += chunk;
      const updated = { ...job, ...JSON.parse(raw) };
      sendJob(updated); return json(updated);
    }
    if (request.method === "POST") {
      if (url.pathname === "/api/uploads") {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const bytes = Buffer.concat(chunks); const name = url.searchParams.get("name");
        state.uploads.push({ name, bytes, mime: request.headers["content-type"] });
        if (state.uploadFailure) return json({ error: "synthetic upload failure" }, 503);
        const id = `upload-${state.uploads.length}`;
        return json({ id, name, path: `D:/uploads/${id}-${name}`, size: bytes.length, mime: request.headers["content-type"], image: request.headers["content-type"]?.startsWith("image/") }, 201);
      }
      let raw = ""; for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw || "{}");
      if (url.pathname === "/api/paths/stat") { state.pathRequests.push(body); return json(state.paths.get(body.path) ?? { exists: state.pathValid, kind: state.pathValid ? "dir" : "file", absolute: body.path, outsideCwd: true }); }
      if (url.pathname.endsWith("/actions")) { state.actions.push({ path: url.pathname, ...body }); return json(body.action === "fork" ? { sessionId: "local:codex:forked-action" } : {}, 202); }
      if (url.pathname.endsWith("/approvals")) {
        state.approvals.push(body);
        const id = decodeURIComponent(url.pathname.split("/")[3]);
        const meta = state.sessions.find(value => value.sessionId === id);
        meta.pendingApprovals = []; meta.status = "idle"; broadcast("session", meta); return json({}, 204);
      }
      if (url.pathname.endsWith("/interrupt")) { state.interrupts.push(url.pathname); update({ status: "idle", pendingApprovals: [] }); return json({}, 204); }
      if (url.pathname.endsWith("/close")) {
        state.closes.push(url.pathname);
        if (state.closeFailure) return json({ error: "synthetic close failure" }, 503);
        update({ loaded: false, status: "idle", pendingApprovals: [] }); return json({}, 204);
      }
      if (url.pathname.endsWith("/unqueue") || url.pathname.endsWith("/cancel")) {
        const job = state.jobs.find(value => value.id === url.pathname.split("/")[3]);
        if (url.pathname.endsWith("/unqueue")) {
          state.unqueueRequests.push(job.id);
          if (state.startOnUnqueue === job.id) sendJob({ ...job, state: "running" });
          if (state.startOnUnqueue === job.id || job.state !== "queued") return json({ code: "not_queued" }, 409);
        }
        const cancelled = { ...job, state: "cancelled" }; sendJob(cancelled); return json(cancelled);
      }
      if (url.pathname === "/api/jobs") {
        state.requests.push(body);
        if (state.failure) return json(state.failure.body, state.failure.status);
        const job = { id: `job-${state.requests.length}`, kind: body.kind ?? state.sessions.find(session => session.sessionId === body.sessionId)?.kind ?? "codex", cwd: body.cwd, prompt: body.prompt, items: body.items, state: "queued", createdAt: new Date().toISOString(), sessionId: body.sessionId };
        sendJob({ ...job, queueOrder: state.requests.length }); return json({ ...job, queueOrder: state.requests.length }, 201);
      }
    }
    if (url.pathname === "/api/jobs") {
      const filter = url.searchParams.get("state"); return json(state.jobs.filter(job => !filter || job.state === filter));
    }
    if (url.pathname.startsWith("/api/")) return json([]);
    try {
      const file = resolve("dist", url.pathname === "/" ? "index.html" : `.${url.pathname}`);
      if (!file.startsWith(resolve("dist"))) return json({}, 404);
      const bytes = await readFile(file);
      response.writeHead(200, { "content-type": ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css" })[extname(file)] ?? "application/octet-stream" }); response.end(bytes);
    } catch { json({}, 404); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  let visit = 0;
  const go = async (id = "one") => {
    const detailReady = page.waitForResponse(response => new URL(response.url()).pathname === "/api/stream");
    const sessionId = state.sessions.find(meta => meta.nativeId === id)?.sessionId ?? `local:codex:${id}`;
    await page.goto(`${url}/?visit=${++visit}#/s/${encodeURIComponent(sessionId)}`);
    await detailReady;
    await page.waitForFunction(() => document.querySelector(".connection.connected") && document.querySelector(".composer textarea"));
  };
  return { state, page, context, url, errors, update, sendJob, event, go, broadcast, session,
    async close() { await context.close(); await browser.close(); for (const response of state.streams) response.end(); for (const group of state.details.values()) for (const response of group) response.end(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

test("running sessions accept queued follow-ups that can be edited, recalled or deleted", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.sessions[0].status = "running";
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    const queue = page.getByRole("list", { name: "排队消息", exact: true });
    const rows = queue.getByRole("listitem");
    const prompts = queue.locator(".queued-message-prompt");
    await input.fill("first follow-up"); await input.press("Enter");
    await expect(prompts).toHaveText(["first follow-up"]);
    await expect(input).toHaveValue("");
    await page.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
    await input.fill("second follow-up"); await input.press("Enter");
    await expect(prompts).toHaveText(["first follow-up", "second follow-up"]);
    await expect(rows.nth(1).getByText("notes.txt", { exact: true })).toBeVisible();
    await expect(input).toHaveValue("");
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeEnabled();

    const second = rows.nth(1);
    const edit = second.getByRole("button", { name: "编辑", exact: true });
    const editor = second.getByRole("textbox", { name: "编辑排队消息", exact: true });
    await edit.click(); await editor.fill("discard this edit"); await editor.press("Escape");
    await expect(prompts).toHaveText(["first follow-up", "second follow-up"]);
    await edit.click(); await editor.fill("edited follow-up"); await editor.press("Enter");
    await expect(prompts).toHaveText(["first follow-up", "edited follow-up"]);
    await input.press("ArrowUp");
    await expect(input).toHaveValue("edited follow-up");
    await expect(page.getByRole("button", { name: "移除 notes.txt", exact: true })).toBeVisible();
    await expect(prompts).toHaveText(["first follow-up"]);
    assert.deepEqual(state.unqueueRequests, ["job-2"]);

    await input.press("Enter");
    await expect(prompts).toHaveText(["first follow-up", "edited follow-up"]);
    assert.deepEqual(state.requests[2].items, state.requests[1].items);
    await rows.nth(1).getByRole("button", { name: "删除", exact: true }).click();
    await expect(prompts).toHaveText(["first follow-up"]);
    state.startOnUnqueue = "job-1";
    await expect(input).toHaveValue("");
    await input.press("ArrowUp");
    await expect(queue).toHaveCount(0);
    await expect(input).toHaveValue("");
    await expect(page.locator(".composer-error")).toHaveCount(0);
    assert.deepEqual(state.unqueueRequests, ["job-2", "job-3", "job-1"]);
    assert.deepEqual(state.interrupts, []);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("failed follow-up jobs appear only in their conversation and clear on the next send", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const sessionId = "local:claude:resume";
  state.sessions.push(hub.session("resume", "Claude resume", { kind: "claude", sessionId }));
  const input = page.locator(".composer textarea");
  const error = page.locator(".composer-error");
  const failure = "Failed to resume session: This session was started in Code Mode (experimental)";
  try {
    await hub.go("resume");
    await input.fill("follow up");
    await input.press("Enter");
    await expect(input).toHaveValue("");
    assert.equal(state.requests[0].sessionId, sessionId);

    await page.locator('[data-session="local:codex:one"]').click();
    hub.sendJob({ ...state.jobs[0], state: "failed", error: failure });
    hub.update({ title: "Changed after the other job failed" });
    await expect(page.locator(".session-header h1")).toHaveText("Changed after the other job failed");
    await expect(error).toHaveCount(0);
    await page.locator(`[data-session="${sessionId}"]`).click();
    await expect(error).toHaveText(failure);
    await input.fill("try again");
    await expect(error).toHaveText(failure);
    state.failure = { status: 503, body: { error: "Agent recovering" } };
    await input.press("Enter");
    await expect(error).toContainText("Agent recovering");
    await page.locator('[data-session="local:codex:one"]').click();
    await page.locator(`[data-session="${sessionId}"]`).click();
    await expect(input).toHaveValue("try again");
    await expect(error).toHaveCount(0);
    state.failure = undefined;
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect(error).toHaveCount(0);
    hub.sendJob({ ...state.jobs[0], state: "failed", error: "Second failure" });
    await expect(error).toHaveText("Second failure");
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("switching sessions keeps the composer toolbar mounted and reuses catalogs", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const first = state.sessions[0];
  const second = hub.session("two", "Second conversation");
  state.sessions.push(second);
  for (const session of [first, second]) {
    state.configurations.set(session.sessionId, { model: "test-model", sandbox: "danger-full-access", approvalPolicy: "never" });
  }
  const requests = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (["/api/composer/configuration", "/api/models", "/api/commands"].includes(url.pathname)) requests.push(url);
  });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/composer/configuration?**", async route => {
    if (new URL(route.request().url()).searchParams.get("sessionId") === second.sessionId) await held;
    await route.continue();
  });
  const input = page.locator(".composer textarea");
  const toolbar = page.locator(".composer-toolbar");
  const labels = async () => {
    await expect(toolbar.getByRole("button", { name: "权限 · 完全访问" })).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "模型", exact: true })).toHaveText("Test model");
    await expect(toolbar.locator(".composer-hint")).toHaveText("Enter 发送 · Shift+Enter 换行");
  };
  const openCommands = async () => {
    await input.fill("/check");
    await page.getByRole("option", { name: /check/i }).waitFor();
    await input.press("Escape");
  };
  try {
    await hub.go();
    await labels();
    const originalToolbar = await toolbar.elementHandle();
    const bounds = await toolbar.boundingBox();
    await openCommands();
    await input.fill("first draft");

    const loading = page.waitForRequest(request => new URL(request.url()).searchParams.get("sessionId") === second.sessionId && request.url().includes("/api/composer/configuration"));
    await page.locator(`[data-session="${second.sessionId}"]`).click();
    await loading;
    await expect(input).toHaveValue("");
    await labels();
    assert.equal(await toolbar.evaluate((element, original) => element === original, originalToolbar), true);
    assert.deepEqual(await toolbar.boundingBox(), bounds);
    await openCommands();
    await input.fill("second draft");

    const loaded = page.waitForResponse(response => new URL(response.url()).searchParams.get("sessionId") === second.sessionId && response.url().includes("/api/composer/configuration"));
    release(); await loaded;
    await page.locator(`[data-session="${first.sessionId}"]`).click();
    await expect(input).toHaveValue("first draft");
    await page.locator(`[data-session="${second.sessionId}"]`).click();
    await expect(input).toHaveValue("second draft");
    await labels();
    assert.equal(requests.filter(url => url.pathname === "/api/composer/configuration").length, 2);
    assert.equal(requests.filter(url => url.pathname === "/api/models").length, 1);
    assert.equal(requests.filter(url => url.pathname === "/api/commands").length, 1);
    assert.deepEqual(hub.errors, []);
  } finally { release(); await hub.close(); }
});

test("automatic history loading keeps its visible anchor during streaming and coalesces scroll triggers", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const id = state.sessions[0].sessionId;
  for (let index = 0; index < 900; index++) hub.event(id, { type: "message", role: "assistant", text: `Reply ${index}\n${"Detail\n".repeat(index % 5)}` });
  let release, started;
  const held = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  let loads = 0;
  await page.route("**/api/sessions/*/events?**", async route => {
    if (new URL(route.request().url()).searchParams.has("before")) { loads++; started(); await held; }
    await route.continue();
  });
  const anchor = () => page.locator(".timeline-scroll").evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const row = [...element.querySelectorAll("[data-row-key]")].find(item => item.getBoundingClientRect().bottom > bounds.top);
    return { key: row?.dataset.rowKey, top: row?.getBoundingClientRect().top - bounds.top };
  });
  const anchoredPosition = key => page.locator(".timeline-scroll").evaluate((element, key) => {
    const row = [...element.querySelectorAll("[data-row-key]")].find(item => item.dataset.rowKey === key);
    return { key: row?.dataset.rowKey, top: row?.getBoundingClientRect().top - element.getBoundingClientRect().top };
  }, key);
  try {
    await hub.go();
    await page.waitForFunction(() => document.querySelector(".timeline-scroll")?.scrollTop > 1000);
    await page.locator(".timeline-scroll").evaluate(element => { element.scrollTop = 0; });
    await requested;
    const before = await anchor();
    for (let index = 0; index < 3; index++) await page.locator(".timeline-scroll").dispatchEvent("scroll");
    hub.event(id, { type: "message", role: "assistant", text: "Streaming while loading history" });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(loads, 1);
    await page.evaluate(key => {
      window.historyAnchorFrames = [];
      const measure = () => {
        const element = document.querySelector(".timeline-scroll");
        const row = [...element.querySelectorAll("[data-row-key]")].find(item => item.dataset.rowKey === key);
        window.historyAnchorFrames.push(row ? row.getBoundingClientRect().top - element.getBoundingClientRect().top : null);
        if (window.historyAnchorFrames.length < 12) requestAnimationFrame(measure);
      };
      requestAnimationFrame(measure);
    }, before.key);
    release();
    await page.waitForFunction(() => document.querySelector(".timeline-scroll").scrollTop > 1000);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const after = await anchoredPosition(before.key);
    assert.equal(after.key, before.key); assert.ok(Math.abs(after.top - before.top) < 3, JSON.stringify({ before, after }));
    await page.waitForFunction(() => window.historyAnchorFrames.length === 12);
    const frames = await page.evaluate(() => window.historyAnchorFrames);
    assert.ok(frames.every(top => top !== null && Math.abs(top - before.top) < 3), JSON.stringify(frames));
    assert.equal(loads, 1);
    await expect(page.locator(".new-content")).toBeVisible();
    const buttonResponse = page.waitForResponse(response => new URL(response.url()).searchParams.has("before"));
    await page.getByRole("button", { name: "加载更早", exact: true }).evaluate(element => element.click());
    await buttonResponse;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const buttonAnchor = await anchoredPosition(before.key);
    assert.equal(buttonAnchor.key, after.key); assert.ok(Math.abs(buttonAnchor.top - after.top) < 3);
    assert.equal(loads, 2); assert.deepEqual(hub.errors, []);
  } finally { release(); await hub.close(); }
});

test("scrolling up through unmeasured rows keeps the visible row moving only by the scroll delta", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const id = state.sessions[0].sessionId;
  for (let index = 0; index < 120; index++) {
    // Every tenth prompt is long enough to render collapsed; it used to remount uncollapsed and snap the view.
    hub.event(id, { type: "message", role: "user", text: index % 10 ? `问题 ${index}` : `长问题 ${index}\n${"补充说明的一行内容\n".repeat(40)}` });
    hub.event(id, { type: "status_changed", status: "running" });
    hub.event(id, { type: "message", role: "assistant", text: `回答 ${index}：${"这是一段用于测试滚动稳定性的中文内容，".repeat(3 + index % 7)}` });
    hub.event(id, { type: "status_changed", status: "idle", marker: "completed" });
  }
  try {
    await hub.go();
    await page.waitForFunction(() => document.querySelector(".timeline-scroll")?.scrollTop > 1000);
    const jumps = await page.locator(".timeline-scroll").evaluate(async element => {
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const top = key => { const row = element.querySelector(`[data-row-key="${CSS.escape(key)}"]`); return row && row.getBoundingClientRect().top - element.getBoundingClientRect().top; };
      const result = [];
      for (let step = 0; step < 25 && element.scrollTop > 600; step++) {
        const bounds = element.getBoundingClientRect();
        const row = [...element.querySelectorAll("[data-row-key]")].find(item => item.getBoundingClientRect().bottom > bounds.top + 40);
        const key = row.dataset.rowKey, before = top(key);
        element.scrollTop -= 300;
        await frame(); await frame();
        const after = top(key);
        if (after !== null && Math.abs(after - before - 300) >= 2) result.push({ key, before, after });
      }
      return result;
    });
    assert.deepEqual(jumps, []);
    assert.equal(await page.locator(".status-marker").count(), 0);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("slash menu keyboard flow, atomic tokens, IME, text undo and hub actions", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    const options = page.getByRole("option");
    await input.fill("/c"); await options.first().waitFor();
    assert.equal(await options.count(), 3);
    assert.equal(await page.locator(".slash-match").count(), 3);
    await input.press("ArrowDown");
    assert.match(await page.getByRole("option", { selected: true }).innerText(), /coding/);
    await input.press("ArrowUp");
    assert.match(await page.getByRole("option", { selected: true }).innerText(), /compact/);
    await input.press("ArrowDown");
    await input.press("Tab");
    await page.locator(".attachment-name", { hasText: "coding" }).waitFor();
    assert.equal(await input.inputValue(), ""); assert.equal(state.requests.length, 0);
    assert.equal(await input.evaluate(element => element === document.activeElement), true);
    await input.press("Backspace"); assert.equal(await page.locator(".attachment").count(), 0);
    await input.fill("$co"); await options.first().waitFor(); assert.equal(await options.count(), 1);
    await input.press("Enter"); await page.getByRole("button", { name: "移除 coding", exact: true }).focus();
    await page.keyboard.press("Delete"); assert.equal(await page.locator(".attachment").count(), 0);
    await input.fill("/check"); await options.first().waitFor(); await input.press("Escape");
    assert.equal(await input.inputValue(), "/check"); assert.equal(await page.getByRole("listbox").count(), 0);
    assert.equal(await input.evaluate(element => element === document.activeElement), true);
    await input.fill("/check"); await input.click(); await options.first().waitFor(); await input.press("Enter");
    await page.locator(".attachment-name", { hasText: "check" }).waitFor();
    await input.fill("native undo"); await input.press("End"); await input.type("!"); await input.press("Control+z");
    assert.equal(await input.inputValue(), "native undo"); await input.press("Control+y"); assert.equal(await input.inputValue(), "native undo!");
    await input.fill("/"); await input.dispatchEvent("compositionstart");
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    assert.equal(state.actions.length, 0); assert.equal(state.requests.length, 0);
    await input.dispatchEvent("compositionend"); await input.fill("/cmp"); await options.first().waitFor();
    await input.press("Enter"); await page.getByText("已执行 /compact", { exact: true }).waitFor();
    assert.equal(state.actions[0].action, "compact"); assert.ok(state.actions[0].path.includes("local%3Acodex%3Aone"));
    await input.fill("/model"); await options.first().waitFor(); await input.press("Enter");
    await page.getByRole("menu", { name: "模型", exact: true }).waitFor(); await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("button", { name: "模型", exact: true }).evaluate(element => element === document.activeElement), true);
    await input.fill("/permission"); await options.first().waitFor(); await input.press("Enter");
    await page.getByRole("menu", { name: "权限", exact: true }).waitFor(); await page.keyboard.press("Escape");
    for (const action of ["review", "undo", "rename"]) {
      if (action === "rename") page.once("dialog", dialog => dialog.accept("Renamed title"));
      await input.fill(`/${action}`); await options.first().waitFor(); await input.press("Enter");
      await page.getByText(`已执行 /${action}`, { exact: true }).waitFor();
    }
    assert.equal(state.actions.at(-1).args, "Renamed title");
    assert.equal(await page.locator(".attachment").count(), 1);
    await input.fill("$coding"); await options.first().waitFor(); await input.press("Enter");
    const posted = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await input.press("Control+Enter"); await posted;
    assert.deepEqual(state.requests[0].items, [{ type: "command", name: "check" }, { type: "skill", name: "coding", path: "D:/skills/coding/SKILL.md" }]);
    hub.sendJob({ ...state.jobs[0], state: "completed" });
    await input.fill("/new"); await options.first().waitFor(); await input.press("Enter"); await page.waitForURL("**#/new?**");
    await hub.go(); state.sessions.push(hub.session("forked-action", "Action fork"));
    await input.fill("/fork"); await options.first().waitFor(); await input.press("Enter");
    await page.waitForURL(`**#/s/${encodeURIComponent("local:codex:forked-action")}`);
    assert.equal(state.actions.at(-1).action, "fork"); assert.equal(state.requests.length, 1);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("attachments upload immediately, send waits, retries retain items and posts structured payload", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  let release; const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/uploads?**", async route => { await held; await route.continue(); });
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    const chooser = page.waitForEvent("filechooser"); await page.getByRole("button", { name: "添加附件", exact: true }).click();
    await (await chooser).setFiles([{ name: "pixel.png", mimeType: "image/png", buffer: png }, { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") }]);
    await page.locator(".attachment-progress").first().waitFor(); assert.equal(await page.locator(".attachment-progress").count(), 2);
    const posted = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await input.press("Control+Enter"); await page.getByText("等待附件上传…", { exact: true }).waitFor();
    assert.equal(state.requests.length, 0); release(); await posted;
    await expect(page.locator(".attachment")).toHaveCount(0);
    assert.equal(state.uploads.length, 2); assert.deepEqual(state.uploads[0].bytes, png);
    assert.equal(state.requests[0].prompt, "");
    assert.deepEqual(state.requests[0].items, [{ type: "image", path: "D:/uploads/upload-1-pixel.png" }, { type: "file", path: "D:/uploads/upload-2-notes.txt", name: "notes.txt" }]);
    hub.sendJob({ ...state.jobs[0], state: "completed" });
    state.uploadFailure = true;
    await page.locator('input[type="file"]').setInputFiles({ name: "retry.txt", mimeType: "text/plain", buffer: Buffer.from("retry") });
    await page.locator(".attachment-failure", { hasText: "synthetic upload failure" }).waitFor();
    await input.fill("retain on failure");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
    await input.press("Control+Enter");
    await page.getByText("请重试或移除失败的附件", { exact: true }).waitFor(); assert.equal(state.requests.length, 1);
    state.uploadFailure = false; await page.getByRole("button", { name: "重试 retry.txt", exact: true }).click();
    await page.locator(".attachment-progress").waitFor({ state: "detached" });
    state.failure = { status: 503, body: { error: "recovering" } };
    await input.press("Control+Enter"); await page.locator(".composer-error", { hasText: "recovering" }).waitFor();
    assert.equal(await input.inputValue(), "retain on failure"); assert.equal(await page.locator(".attachment").count(), 1);
    state.failure = undefined;
    await input.press("Control+Enter"); await page.locator(".attachment").waitFor({ state: "detached" });
    assert.deepEqual(state.requests.at(-1).items, [{ type: "file", path: "D:/uploads/upload-4-retry.txt", name: "retry.txt" }]);
    hub.sendJob({ ...state.jobs[0], state: "completed" });
    await page.locator('[data-session="local:codex:terminal"]').click(); await page.locator('[data-session="local:codex:one"]').click();
    assert.equal(await page.locator(".attachment").count(), 0);
    assert.deepEqual(hub.errors, []);
  } finally { release(); await hub.close(); }
});

test("file search, pasted external paths, clipboard files, drag files and persisted token drafts", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.paths.set("D:\\outside\\report.txt", { exists: true, kind: "file", absolute: "D:\\outside\\report.txt", size: 42, outsideCwd: true });
  state.paths.set("/missing.txt", { exists: false, absolute: "/missing.txt", outsideCwd: true });
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await input.fill("@main"); await page.getByText("没有匹配项", { exact: true }).waitFor();
    await input.fill("@src/ma"); await page.getByRole("option").first().waitFor(); await input.press("Tab");
    await page.locator(".attachment-name", { hasText: "src/main.ts" }).waitFor();
    await input.fill("@D:\\outside\\report.txt"); await page.getByRole("option").first().waitFor();
    assert.match(await page.getByRole("option").innerText(), /外部/);
    await input.press("Enter"); await page.locator(".attachment-source").waitFor();
    await page.getByRole("button", { name: "移除 D:\\outside\\report.txt", exact: true }).click();
    await input.evaluate(element => { const data = new DataTransfer(); data.setData("text/plain", "D:\\outside\\report.txt"); element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); });
    await page.locator(".attachment-source", { hasText: "外部" }).waitFor();
    assert.equal(await input.inputValue(), ""); assert.deepEqual(state.pathRequests.at(-1), { path: "D:\\outside\\report.txt", cwd: "D:/work/composer" });
    await page.reload(); await input.waitFor(); await page.locator(".attachment-source").waitFor();
    assert.equal(await page.locator(".attachment").count(), 2);
    const posted = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await input.press("Control+Enter"); await posted;
    assert.deepEqual(state.requests[0].items, [{ type: "file", path: "D:/work/composer/src/main.ts", name: "main.ts" }, { type: "file", path: "D:\\outside\\report.txt", name: "report.txt" }]);
    await expect(page.locator(".attachment")).toHaveCount(0);
    hub.sendJob({ ...state.jobs[0], state: "completed" });
    await expect(page.getByRole("button", { name: "添加附件", exact: true })).toBeEnabled();
    // Register before dispatch: the local stat response can arrive during evaluate.
    const missingPath = page.waitForResponse(response => new URL(response.url()).pathname === "/api/paths/stat" && response.request().postDataJSON().path === "/missing.txt");
    await input.evaluate(element => { const data = new DataTransfer(); data.setData("text/plain", "/missing.txt"); element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); });
    await missingPath;
    assert.equal(await input.inputValue(), "/missing.txt"); assert.equal(await page.locator(".attachment").count(), 0);
    await input.fill("");
    await input.evaluate(element => { const data = new DataTransfer(); data.items.add(new File(["clipboard"], "pasted.txt", { type: "text/plain" })); element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); });
    await page.locator(".attachment-name", { hasText: "pasted.txt" }).waitFor();
    await page.locator(".composer").evaluate(element => {
      const data = new DataTransfer(); data.items.add(new File(["drag"], "dropped.txt", { type: "text/plain" }));
      element.dispatchEvent(new DragEvent("dragenter", { dataTransfer: data, bubbles: true, cancelable: true }));
    });
    await page.getByText("松开以添加附件", { exact: true }).waitFor();
    await page.locator(".composer").evaluate(element => { const data = new DataTransfer(); data.items.add(new File(["drag"], "dropped.txt", { type: "text/plain" })); element.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true })); });
    await page.locator(".attachment-name", { hasText: "dropped.txt" }).waitFor();
    await page.locator(".attachment-progress").waitFor({ state: "detached" });
    await input.evaluate((element, bytes) => { const data = new DataTransfer(); data.items.add(new File([new Uint8Array(bytes)], "pasted.png", { type: "image/png" })); element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); }, [...png]);
    await page.locator('.attachment-image img[alt="pasted.png"]').waitFor();
    await page.locator(".attachment-progress").waitFor({ state: "detached" });
    assert.equal(state.uploads.length, 3); assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("timeline images and files, viewer arrows, Escape, backdrop, focus return and optimistic new images", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const id = state.sessions[0].sessionId;
  hub.event(id, { type: "message", role: "user", text: "Review images", images: [{ src: `data:image/png;base64,${png.toString("base64")}` }, { src: `/api/sessions/${encodeURIComponent(id)}/images/1` }], files: [{ name: "report.txt", path: "D:/outside/report.txt" }] });
  hub.event(id, { type: "message", role: "assistant", text: "![remote](https://example.test/remote.png)" });
  try {
    await hub.go();
    const first = page.getByRole("button", { name: "查看图片 1", exact: true });
    await first.waitFor(); await page.getByText("report.txt", { exact: true }).waitFor();
    assert.equal(await page.locator(".message-assistant img").count(), 0);
    assert.equal(await first.locator("img").evaluate(element => element.getBoundingClientRect().height <= 160), true);
    await first.click(); const viewer = page.getByRole("dialog", { name: "图片查看器", exact: true }); await viewer.waitFor();
    await page.keyboard.press("ArrowRight"); await viewer.getByText("2 / 2", { exact: true }).waitFor();
    assert.ok((await viewer.locator("img").getAttribute("src")).includes("/images/1"));
    await page.keyboard.press("ArrowRight"); await viewer.getByText("1 / 2", { exact: true }).waitFor();
    await page.keyboard.press("ArrowLeft"); await viewer.getByText("2 / 2", { exact: true }).waitFor();
    await page.keyboard.press("Escape"); await viewer.waitFor({ state: "detached" });
    assert.equal(await first.evaluate(element => element === document.activeElement), true);
    await first.click(); await viewer.click({ position: { x: 5, y: 80 } }); await viewer.waitFor({ state: "detached" });
    assert.equal(await first.evaluate(element => element === document.activeElement), true);
    await page.getByRole("button", { name: "新建对话", exact: true }).click();
    await page.locator('input[type="file"]').setInputFiles({ name: "new.png", mimeType: "image/png", buffer: png });
    await page.locator(".attachment-progress").waitFor({ state: "detached" });
    await page.getByRole("textbox", { name: "任务内容", exact: true }).press("Control+Enter");
    await page.locator(".starting-conversation .message-images img").waitFor();
    assert.equal(state.requests.at(-1).prompt, ""); assert.equal(state.requests.at(-1).items[0].type, "image");
    await page.setViewportSize({ width: 420, height: 860 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route("**/api/sessions/*/events?**", async route => { await held; await route.continue(); });
    try {
      const created = hub.session("image-created", "Image conversation", { status: "running" });
      state.sessions.push(created); hub.broadcast("session", created);
      hub.sendJob({ ...state.jobs[0], sessionId: created.sessionId, state: "running" });
      await page.waitForURL(`**#/s/${encodeURIComponent(created.sessionId)}`);
      await page.locator(".timeline-scroll .message-images img").waitFor();
    } finally { release(); }
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("shared composer keys, presets, model menus, drafts and new-conversation entry points", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    await hub.go();
    await page.keyboard.press("n");
    await page.waitForURL("**#/new?cwd=D%3A%2Fwork%2Fcomposer&kind=codex");
    const prompt = page.getByRole("textbox", { name: "任务内容", exact: true });
    assert.equal(await prompt.evaluate(element => element === document.activeElement), true);
    await page.getByRole("heading", { name: "在 composer 中开始" }).waitFor();
    assert.equal(await page.locator(".new-conversation-recents button").count(), 2);
    await prompt.fill("first"); await prompt.press("Shift+Enter"); await prompt.type("second");
    assert.equal(await prompt.inputValue(), "first\nsecond"); assert.equal(state.requests.length, 0);
    await prompt.dispatchEvent("compositionstart");
    await prompt.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true });
    assert.equal(state.requests.length, 0); await prompt.dispatchEvent("compositionend");
    await page.getByRole("button", { name: "权限 · 受控", exact: true }).click();
    await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "权限 · 只读", exact: true }).waitFor();
    await page.getByRole("button", { name: "模型", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Test model", exact: true }).click();
    await page.getByRole("menu", { name: "模型" }).waitFor({ state: "detached" });
    await page.getByRole("button", { name: "模型", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "高", exact: true }).click();
    await page.getByRole("button", { name: "权限 · 只读", exact: true }).click();
    await page.getByRole("menu", { name: "权限" }).waitFor();
    await prompt.click();
    await page.getByRole("menu", { name: "权限" }).waitFor({ state: "detached" });
    const firstPost = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await prompt.press("Meta+Enter"); await firstPost;
    await page.getByText("启动中…", { exact: true }).waitFor();
    assert.deepEqual(state.requests[0], { kind: "codex", cwd: "D:/work/composer", prompt: "first\nsecond", sandbox: "read-only", approvalPolicy: "on-request", model: "test-model", effort: "high" });
    assert.ok(page.url().includes("#/new"));
    assert.equal(await prompt.inputValue(), "");
    await prompt.fill("next message before startup");
    const created = hub.session("created", "New session", { status: "running" });
    state.sessions.push(created); hub.broadcast("session", created); hub.sendJob({ ...state.jobs[0], sessionId: created.sessionId, state: "running" });
    await page.waitForURL(`**#/s/${encodeURIComponent(created.sessionId)}`);
    const followUp = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    assert.equal(await followUp.inputValue(), "next message before startup");
    await followUp.fill("editable while running");
    assert.equal(await followUp.isEnabled(), true);
    await followUp.press("Control+Enter");
    await expect(page.locator(".queued-message-prompt")).toHaveText("editable while running");
    assert.equal(state.requests.at(-1).sessionId, created.sessionId);
    await page.getByRole("button", { name: "权限 · 受控", exact: true }).click();
    await page.getByText("下一轮生效", { exact: true }).waitFor(); await page.keyboard.press("Escape");
    const interrupted = page.waitForResponse(response => response.url().endsWith("/interrupt"));
    await page.getByRole("button", { name: "停止", exact: true }).click(); await interrupted;
    assert.equal(state.interrupts.length, 1);
    await page.getByRole("button", { name: "新建对话", exact: true }).click();
    await page.getByRole("button", { name: "代理", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "claude", exact: true }).click();
    await page.getByRole("button", { name: "权限 · 询问", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /自动接受编辑/ }).click();
    await prompt.fill("Claude message");
    const claudePost = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await prompt.press("Control+Enter"); await claudePost;
    await page.getByText("启动中…", { exact: true }).waitFor();
    assert.equal(state.requests.at(-1).permissionMode, "acceptEdits"); assert.equal(Object.hasOwn(state.requests.at(-1), "sandbox"), false);
    await page.locator(".sidebar-title .new-conversation-button").click();
    await prompt.fill("persist directory draft");
    await page.locator('[data-session="local:codex:one"]').click();
    const directory = page.locator(".directory-header").filter({ has: page.getByRole("button", { name: "在此目录新建对话 · D:/work/composer", exact: true }) });
    await directory.hover(); await directory.getByRole("button", { name: "在此目录新建对话 · D:/work/composer", exact: true }).click();
    assert.equal(await prompt.inputValue(), "persist directory draft");
    await page.reload(); await prompt.waitFor(); assert.equal(await prompt.inputValue(), "persist directory draft");
    await page.getByRole("button", { name: "选择目录", exact: true }).click();
    state.pathValid = false; await page.getByLabel("目录路径", { exact: true }).fill("D:/missing"); await page.getByRole("button", { name: "使用此目录", exact: true }).click();
    await page.getByText("目录不存在或不是文件夹", { exact: true }).waitFor();
    state.pathValid = true; await page.getByLabel("目录路径", { exact: true }).fill("D:/other"); await page.getByRole("button", { name: "使用此目录", exact: true }).click();
    await page.waitForURL("**#/new?cwd=D%3A%2Fother&kind=claude");
    await page.waitForFunction(() => document.querySelector(".composer textarea")?.value === "");
    assert.equal(await prompt.inputValue(), "");
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("late snapshots preserve streamed conversation text, terminal state and control settings", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const id = state.sessions[0].sessionId;
  hub.event(id, { type: "message", role: "assistant", itemId: "reply", text: "Initial reply" });
  const oldEvents = structuredClone(state.events.get(id));
  let oldTail;
  let holdTail;
  const tailStarted = new Promise(resolve => { holdTail = resolve; });
  await page.route("**/api/sessions/*/events?**", route => {
    if (new URL(route.request().url()).searchParams.has("tail") && !oldTail) { oldTail = route; holdTail(); return; }
    return route.continue();
  });
  try {
    await page.goto(`${hub.url}/#/s/${encodeURIComponent(id)}`);
    await tailStarted;
    await page.locator('[data-session="local:codex:terminal"]').click();
    await page.locator(".session-header h1", { hasText: "Terminal conversation" }).waitFor();
    await page.locator('[data-session="local:codex:one"]').click();
    await page.getByText("Initial reply", { exact: true }).waitFor();
    hub.event(id, { type: "message_delta", itemId: "reply", text: " with new text" });
    await page.getByText("Initial reply with new text", { exact: true }).waitFor();
    const lateTail = page.waitForResponse(response => new URL(response.url()).searchParams.has("tail"));
    await oldTail.fulfill({ json: { items: oldEvents, nextCursor: 1, hasMore: false } }); await lateTail;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.getByText("Initial reply with new text", { exact: true }).count(), 1);

    const oldSessions = structuredClone(state.sessions);
    let holdSnapshot;
    const snapshotStarted = new Promise(resolve => { holdSnapshot = resolve; });
    await page.route("**/api/sessions", route => { holdSnapshot(route); });
    await page.evaluate(() => { dispatchEvent(new Event("offline")); dispatchEvent(new Event("online")); });
    const snapshot = await snapshotStarted;
    hub.update({ terminal: { state: "unknown" }, controlSettings: { sandbox: "read-only", approvalPolicy: "on-request" } });
    await page.getByText("无法确认终端是否仍在使用此会话", { exact: true }).waitFor();
    const lateSnapshot = page.waitForResponse(response => new URL(response.url()).pathname === "/api/sessions");
    await snapshot.fulfill({ json: oldSessions }); await lateSnapshot;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.getByText("无法确认终端是否仍在使用此会话", { exact: true }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "权限 · 只读", exact: true }).count(), 1);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("terminal confirmation, cancellation, page consent and terminal_open retries retain drafts", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    await hub.go("terminal");
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await page.getByText("终端仍打开着此会话（PID 24784 · 空闲）", { exact: true }).waitFor();
    await input.fill("terminal prompt"); await input.press("Control+Enter");
    const dialog = page.getByRole("dialog", { name: "终端仍打开着此会话", exact: true });
    await dialog.waitFor(); assert.equal(state.requests.length, 0);
    assert.equal(await dialog.getByRole("button", { name: "取消", exact: true }).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("Escape"); assert.equal(await input.inputValue(), "terminal prompt");
    await input.press("Control+Enter");
    await dialog.getByLabel("本次打开页面期间不再询问此会话", { exact: true }).check();
    state.failure = { status: 503, body: { error: "recovering" } };
    await dialog.getByRole("button", { name: "仍然发送", exact: true }).click();
    await page.locator(".composer-error").waitFor(); assert.equal(state.requests[0].confirmTerminal, true); assert.equal(await input.inputValue(), "terminal prompt");
    state.failure = { status: 409, body: { code: "terminal_open", error: "terminal still open" } };
    await input.press("Control+Enter"); await dialog.waitFor(); assert.equal(state.requests.length, 2);
    state.failure = undefined; await dialog.getByRole("button", { name: "仍然发送", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".composer textarea").value === "");
    assert.equal(state.requests[2].confirmTerminal, true);
    // A server-side recheck also opens the dialog when metadata had no terminal field.
    await hub.go(); state.failure = { status: 409, body: { code: "terminal_open", error: "terminal opened" } };
    await input.fill("metadata was stale"); await input.press("Control+Enter"); await dialog.waitFor();
    await dialog.getByRole("button", { name: "取消", exact: true }).click(); assert.equal(await input.inputValue(), "metadata was stale");
    state.failure = { status: 409, body: { error: "busy" } };
    await input.press("Control+Enter"); await dialog.getByRole("button", { name: "仍然发送", exact: true }).click();
    await page.locator(".composer-error", { hasText: "会话忙碌或无法控制" }).waitFor(); assert.equal(await input.inputValue(), "metadata was stale");
    await hub.go(); hub.update({ terminal: { state: "unknown" } }); await page.getByText("无法确认终端是否仍在使用此会话", { exact: true }).waitFor();
    hub.update({ terminal: { state: "closed" } }); await page.locator(".terminal-hint").waitFor({ state: "detached" });
    hub.update({ terminal: { state: "open", busy: true }, status: "running" }); await page.getByText("终端执行中", { exact: true }).waitFor(); assert.equal(await page.getByRole("button", { name: "停止", exact: true }).count(), 0);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("model and effort defaults send explicit null and incompatible model changes reset effort", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.models.push({ id: "limited", label: "Limited model", efforts: ["low"] });
  state.sessions[0].controlSettings = { model: "test-model", effort: "xhigh" };
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    const model = page.getByRole("button", { name: "模型", exact: true });
    const send = async prompt => {
      await input.fill(prompt);
      const posted = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
      await input.press("Control+Enter"); await posted;
      await page.waitForFunction(() => document.querySelector(".composer textarea").value === "");
      hub.sendJob({ ...state.jobs[0], state: "completed" });
    };
    await model.click(); await page.getByRole("menuitemradio", { name: "Limited model", exact: true }).click();
    await page.keyboard.press("Escape"); await send("limited");
    assert.equal(state.requests[0].model, "limited"); assert.equal(state.requests[0].effort, null);
    await model.click(); await page.getByRole("menuitemradio", { name: "低", exact: true }).click();
    await send("low"); assert.equal(state.requests[1].effort, "low");
    await model.click(); await page.getByRole("group", { name: "推理强度", exact: true }).getByRole("menuitemradio", { name: "默认", exact: true }).click();
    await send("default effort"); assert.equal(state.requests[2].effort, null); assert.equal(state.requests[2].model, "limited");
    await model.click(); await page.getByRole("menuitemradio", { name: "默认", exact: true }).first().click();
    await send("default model"); assert.equal(state.requests[3].model, null); assert.equal(state.requests[3].effort, null);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("Codex fork confirmation follows the new job session and busy terminals block the dialog", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.sessions[2].terminal.holder = "other";
  const terminal = patch => {
    state.sessions[2] = { ...state.sessions[2], terminal: { ...state.sessions[2].terminal, ...patch } };
    hub.broadcast("session", state.sessions[2]);
  };
  try {
    await hub.go("terminal");
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await input.fill("continue in fork"); await input.press("Control+Enter");
    const dialog = page.getByRole("dialog", { name: "终端正在使用此会话", exact: true });
    await dialog.waitFor();
    await dialog.getByText("Codex 不允许两个进程同时写入同一会话。可以从当前进度分叉出一个新对话继续。", { exact: true }).waitFor();
    terminal({ busy: true });
    await page.getByText("终端执行中", { exact: true }).first().waitFor();
    await dialog.waitFor({ state: "detached" });
    assert.equal(await page.getByRole("button", { name: "发送", exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "停止", exact: true }).count(), 0);
    await input.press("Control+Enter"); assert.equal(state.requests.length, 0);
    terminal({ busy: false });
    await page.waitForFunction(() => !document.querySelector('.composer button[type="submit"]')?.disabled);
    await input.press("Control+Enter"); await dialog.waitFor();
    await dialog.getByRole("button", { name: "分叉并发送", exact: true }).click();
    await page.getByText("启动中…", { exact: true }).waitFor();
    assert.equal(state.requests[0].confirmTerminal, true);
    await input.fill("next fork message");
    const forked = hub.session("forked", "Forked conversation", { parentSessionId: state.sessions[2].sessionId });
    hub.sendJob({ ...state.jobs[0], sessionId: forked.sessionId, parentSessionId: state.sessions[2].sessionId, state: "running" });
    await page.getByText("执行中，可继续编辑", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "发送", exact: true }).isDisabled(), true);
    await input.press("Control+Enter"); assert.equal(state.requests.length, 1);
    state.sessions.push(forked); hub.broadcast("session", forked);
    hub.sendJob({ ...state.jobs[0], sessionId: forked.sessionId, parentSessionId: state.sessions[2].sessionId, state: "completed" });
    await page.waitForURL(`**#/s/${encodeURIComponent(forked.sessionId)}`);
    assert.equal(await input.inputValue(), "next fork message");
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("session settings initialize from metadata and follow-ups carry menu overrides during recovery", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.sessions[0].controlSettings = { sandbox: "workspace-write", approvalPolicy: "on-request", model: "test-model", effort: "medium" };
  try {
    await hub.go(); const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await page.getByRole("button", { name: "模型", exact: true }).getByText("Test model · 中", { exact: true }).waitFor();
    await page.getByRole("button", { name: "权限 · 受控", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /完全访问/ }).click();
    await input.fill("full access follow-up");
    const firstPost = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await input.press("Control+Enter"); await firstPost;
    assert.deepEqual(state.requests[0], { sessionId: "local:codex:one", prompt: "full access follow-up", sandbox: "danger-full-access", approvalPolicy: "never", model: "test-model", effort: "medium" });
    hub.sendJob({ ...state.jobs[0], state: "completed" });
    await page.getByRole("button", { name: "权限 · 完全访问", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /自定义/ }).click();
    await page.getByRole("group", { name: "审批", exact: true }).getByRole("menuitemradio", { name: "按规则询问", exact: true }).click();
    await page.getByRole("group", { name: "沙盒", exact: true }).getByRole("menuitemradio", { name: "只读", exact: true }).click();
    await page.keyboard.press("Escape");
    await input.fill("custom follow-up");
    const customPost = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await input.press("Control+Enter"); await customPost;
    assert.equal(state.requests[1].sandbox, "read-only");
    assert.deepEqual(state.requests[1].approvalPolicy, { granular: { sandbox_approval: false, rules: true, skill_approval: false, request_permissions: false, mcp_elicitations: true } });
    hub.sendJob({ ...state.jobs[0], state: "completed" });
    hub.update({ status: "running", stale: true }); await page.getByText("连接中断，等待恢复", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "停止", exact: true }).isDisabled(), true);
    await input.fill("keep editing during recovery"); await input.press("Control+Enter"); assert.equal(state.requests.length, 2);
    hub.update({ status: "running", stale: false });
    await page.evaluate(() => dispatchEvent(new Event("offline"))); await page.getByText("连接中断，等待恢复", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "停止", exact: true }).isDisabled(), true);
    assert.equal(await input.isEnabled(), true);
    await page.evaluate(() => dispatchEvent(new Event("online"))); await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
    assert.equal(await input.inputValue(), "keep editing during recovery");
    await input.press("Escape"); assert.equal(await input.evaluate(element => element === document.activeElement), false);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("docked approvals hold the actions, the timeline records state and result, shortcuts, disconnect fallback and control access", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const pending = { requestId: "request", text: "请允许这条需要审批的命令".repeat(6), options: ["accept", "accept_session", "decline", "cancel"], at: new Date().toISOString() };
  state.sessions[0] = { ...state.sessions[0], status: "waiting_approval", pendingApprovals: [pending] };
  hub.event(state.sessions[0].sessionId, { type: "approval_request", ...pending });
  try {
    await hub.go(); const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await page.locator(".pending-approvals").waitFor(); assert.equal(await page.locator(".pending-approvals .approval-actions button").count(), 4);
    const record = page.locator(".timeline-block.approval-record");
    assert.equal(await page.locator(".timeline-block.approval .approval-actions").count(), 0);
    await record.getByText("等待审批，在输入框上方处理", { exact: true }).waitFor();
    await page.setViewportSize({ width: 420, height: 860 });
    const more = page.locator(".pending-approvals").getByRole("button", { name: "查看更多", exact: true });
    await more.click();
    assert.equal(await page.locator(".pending-approvals").getByRole("button", { name: "收起", exact: true }).getAttribute("aria-expanded"), "true");
    await page.setViewportSize({ width: 1440, height: 900 });
    await input.focus(); await input.press("y"); await page.locator(".pending-approvals").waitFor({ state: "detached" });
    assert.deepEqual(state.approvals, [{ requestId: "request", decision: "accept" }]); assert.equal(await page.locator(".timeline-block.approval .approval-actions").count(), 0);
    hub.event(state.sessions[0].sessionId, { type: "approval_resolved", requestId: "request", decision: "accept" });
    await record.getByText("已允许", { exact: true }).waitFor(); assert.equal(await record.count(), 1);
    assert.equal(await input.inputValue(), "");
    hub.update({ status: "waiting_approval", pendingApprovals: [] }); await page.getByText("审批请求因连接中断丢失", { exact: true }).waitFor();
    const interrupted = page.waitForResponse(response => response.url().endsWith("/interrupt"));
    await page.locator(".approval-lost").getByRole("button", { name: "停止", exact: true }).click(); await interrupted;
    assert.equal(state.interrupts.length, 1);
    const nextPending = { ...pending, requestId: "request-2" };
    hub.event(state.sessions[0].sessionId, { type: "approval_request", ...nextPending });
    hub.update({ status: "waiting_approval", pendingApprovals: [nextPending] }); await page.locator(".pending-approvals").waitFor();
    await page.locator(".pending-approvals .approval-decline").click(); await page.locator(".pending-approvals").waitFor({ state: "detached" });
    assert.equal(state.approvals[1].decision, "decline");
    await hub.go("remote"); assert.equal(await input.isDisabled(), true); assert.equal(await input.getAttribute("placeholder"), "远程机器的会话只能查看");
    state.controlAllowed = false; await hub.go(); assert.equal(await input.isDisabled(), true); assert.equal(await input.getAttribute("placeholder"), "当前客户端没有控制权限");
    assert.equal(await page.getByRole("button", { name: "新建对话", exact: true }).count(), 0);
    state.controlAllowed = true; await hub.go(); state.failure = { status: 403, body: { error: "denied" } };
    await input.fill("denied text"); await input.press("Control+Enter"); await page.locator(".control-access-error").waitFor();
    assert.equal(await page.locator(".composer").count(), 0); assert.equal(await page.getByRole("button", { name: "新建对话", exact: true }).count(), 0);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("unsent question answers survive switching to another conversation", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const questions = [{ question: "Which database?", header: "DB", multiSelect: false, options: [{ label: "Postgres" }, { label: "SQLite" }] },
    { question: "Anything else?", multiSelect: true, options: [{ label: "Docs" }, { label: "Tests" }] }];
  const pending = { requestId: "ask", text: "Which database?\nAnything else?", options: ["accept", "decline", "cancel"], questions, at: new Date().toISOString() };
  state.sessions[0] = { ...state.sessions[0], status: "waiting_approval", pendingApprovals: [pending] };
  try {
    await hub.go(); const form = page.locator(".pending-approvals .approval-questions");
    await form.getByLabel("SQLite").check(); await form.getByLabel("Tests").check();
    await form.locator(".approval-other").nth(1).fill("lint too");
    const other = state.sessions.find(meta => meta.nativeId === "terminal").sessionId;
    await page.evaluate(id => { location.hash = `#/s/${encodeURIComponent(id)}`; }, other);
    await expect(page.locator(".session-header h1")).toHaveText("Terminal conversation"); await expect(form).toHaveCount(0);
    await page.evaluate(id => { location.hash = `#/s/${encodeURIComponent(id)}`; }, state.sessions[0].sessionId);
    await expect(form.getByLabel("SQLite")).toBeChecked(); await expect(form.getByLabel("Tests")).toBeChecked();
    await expect(form.locator(".approval-other").nth(1)).toHaveValue("lint too");
    await form.getByRole("button", { name: "提交回答", exact: true }).click(); await page.locator(".pending-approvals").waitFor({ state: "detached" });
    assert.deepEqual(state.approvals, [{ requestId: "ask", decision: "accept", answers: { "Which database?": "SQLite", "Anything else?": "Tests, lint too" } }]);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});
test("agy stays in the conversation with final text, jobs remain reachable, narrow themes and English labels", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    await page.goto(`${hub.url}/#/new?cwd=D%3A%2Fwork%2Fcomposer&kind=agy`);
    const prompt = page.getByRole("textbox", { name: "任务内容", exact: true });
    await page.waitForFunction(() => document.querySelector(".connection.connected")); await prompt.fill("agy task");
    const agyPost = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await prompt.press("Control+Enter"); await agyPost;
    await page.getByText("启动中…", { exact: true }).waitFor(); const job = state.jobs[0];
    hub.sendJob({ ...job, state: "completed", finalText: "Agy **answer**" }); await page.getByText("answer", { exact: true }).waitFor();
    assert.ok(page.url().includes("#/new")); assert.deepEqual(state.requests[0], { kind: "agy", cwd: "D:/work/composer", prompt: "agy task" });
    for (const theme of ["浅色", "深色"]) {
      await page.getByRole("radio", { name: theme, exact: true }).click(); await page.setViewportSize({ width: 420, height: 860 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
    hub.sendJob({ ...job, state: "failed", error: "synthetic failure", finalText: "partial" }); await page.getByText("synthetic failure", { exact: true }).waitFor();
    await page.evaluate(() => { location.hash = "#/system/jobs"; }); await page.locator(`[data-job="${job.id}"]`).waitFor();
    await page.getByRole("radio", { name: "English", exact: true }).click(); await page.getByRole("tab", { name: "Jobs", exact: true }).waitFor();
    await page.getByRole("button", { name: "Close system page", exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 900 }); await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.getByRole("textbox", { name: "Prompt", exact: true }).waitFor();
    await page.getByRole("button", { name: "Agent", exact: true }).click(); await page.getByRole("menuitemradio", { name: "codex", exact: true }).click();
    state.models = []; await page.reload();
    await page.getByRole("button", { name: "Model", exact: true }).click(); assert.equal(await page.getByRole("menuitemradio").count(), 2);
    await page.getByRole("group", { name: "Reasoning effort", exact: true }).getByRole("menuitemradio", { name: "Default", exact: true }).waitFor();
    await page.keyboard.press("Escape"); assert.equal(await page.getByRole("button", { name: "Model", exact: true }).evaluate(element => element === document.activeElement), true);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});
