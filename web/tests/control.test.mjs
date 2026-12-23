import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { composerDisabledReason, composerModel, defaultSettings, effectiveComposerSettings, healthAllowsControl, machineAllowsSessionControl, queuedSessionJobs, sortJobs, permissionPreset, presetSettings, requestSettings, newConversationFromHash, newConversationHash, sendsPrompt, sameDirectory, sessionJobError } from "../src/controlState.ts";
import { applyEvents, emptyTimeline, withoutFileMentions } from "../src/timeline.ts";
import { pendingUserMessages } from "../src/sessionSends.ts";
import { codexInput } from "../../src/core/inputs.ts";
import { mapItem, MAX_TEXT } from "../../src/sources/codex/mapping.ts";
import { transcriptEvents } from "../../src/sources/claude/mapping.ts";
import { absolutePath, filterCommands, fuzzyPositions, hubActionText, slashTrigger, sortSuggestions } from "../src/composerSuggestions.ts";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=", "base64");
const webDist = resolve(process.env.AGENTHUB_TEST_WEB_DIST ?? fileURLToPath(new URL("../dist", import.meta.url)));

async function captureSidebarScreenshots(page, url, directory, phase) {
  await mkdir(directory, { recursive: true });
  await page.goto(url);
  await page.locator(".session-sidebar .directory-header").first().waitFor();
  const measurements = [];
  for (const width of [1440, 390]) for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const label = theme === "light" ? "浅色" : "深色";
    await page.getByRole("radio", { name: label, exact: true }).evaluate(button => button.click());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.locator(".session-sidebar").screenshot({ path: join(directory, `${phase}-${width}-${theme}.png`) });
    measurements.push(await page.evaluate(({ width, theme }) => {
      const box = selector => {
        const element = document.querySelector(selector);
        if (!element) return undefined;
        const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, fontSize: style.fontSize, lineHeight: style.lineHeight, padding: style.padding, gap: style.gap };
      };
      return { viewport: width, theme, sidebar: box(".session-sidebar"), heading: box(".sidebar-heading"), row: box(".sidebar-title"), title: box(".sidebar-title h2"), button: box(".sidebar-title .new-conversation-button"), filters: box(".sidebar-heading .segmented"), search: box(".sidebar-search"), firstDirectory: box(".directory-header") };
    }, { width, theme }));
  }
  await writeFile(join(directory, `${phase}-measurements.json`), JSON.stringify(measurements, null, 2));
  await page.setViewportSize({ width: 1440, height: 900 });
}

test("failed job errors hide once dismissed or superseded by a later prompt", () => {
  const job = { id: "j1", kind: "claude", state: "failed", prompt: "x", createdAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:02Z", error: "boom" };
  assert.equal(sessionJobError(job, undefined), "boom");
  assert.equal(sessionJobError(job, undefined, { lastPromptAt: "2026-01-01T00:00:01Z" }), "boom");
  assert.equal(sessionJobError(job, "j1"), undefined);
  assert.equal(sessionJobError(job, undefined, { lastPromptAt: "2026-01-01T00:00:40Z" }), undefined);
  assert.equal(sessionJobError({ ...job, state: "completed" }, undefined), undefined);
  assert.equal(sessionJobError(job, undefined, undefined, [{ message: JSON.stringify({ error: { message: "boom" } }), at: "2026-01-01T00:00:02.025Z" }]), undefined);
  assert.equal(sessionJobError(job, undefined, undefined, [{ message: "boom", at: "2026-01-01T00:00:01Z" }]), "boom");
});

test("restart notices follow native completion and ongoing work instead of recovery time", () => {
  const job = { id: "restart", kind: "codex", state: "failed", prompt: "task", attempts: 1,
    createdAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:01Z", endedAt: "2026-01-01T00:00:40Z", error: "hub restarted" };
  const session = { status: "idle", lastPromptAt: "2026-01-01T00:00:02Z", lastTurnMarker: "completed", lastTurnMarkerAt: "2026-01-01T00:00:30Z" };
  assert.equal(sessionJobError(job, undefined, session), undefined, "completion before restart settles the notice");
  assert.equal(sessionJobError(job, undefined, { ...session, lastTurnMarkerAt: "2026-01-01T00:00:50Z" }), undefined, "completion after restart settles the notice");
  assert.equal(sessionJobError({ ...job, startedAt: undefined }, undefined, session), undefined, "older records can use creation time");
  assert.equal(sessionJobError({ ...job, attempts: 0, startedAt: undefined }, undefined, session), "hub restarted", "undelivered input cannot inherit a native completion");
  assert.equal(sessionJobError({ ...job, attempts: undefined, startedAt: undefined }, undefined, session), "hub restarted", "unknown delivery stays unconfirmed");
  assert.equal(sessionJobError(job, undefined, { ...session, lastTurnMarkerAt: "2026-01-01T00:00:00Z" }), "hub restarted", "a previous completion cannot settle the new input");
  assert.equal(sessionJobError(job, undefined, { ...session, lastTurnMarkerAt: "2026-01-01T00:00:01Z" }), "hub restarted", "completion preceding the current prompt is stale");
  assert.equal(sessionJobError(job, undefined, { ...session, lastTurnMarker: "interrupted" }), "hub restarted");
  assert.equal(sessionJobError(job, undefined, { ...session, lastTurnMarker: "error" }), "hub restarted");
  assert.equal(sessionJobError(job, undefined), "hub restarted");
  for (const status of ["running", "compacting", "waiting_approval"]) {
    const active = { status, lastPromptAt: session.lastPromptAt };
    assert.equal(sessionJobError(job, undefined, active), undefined, `${status} native work remains active`);
    assert.equal(sessionJobError(job, undefined, { ...active, stale: true }), "hub restarted", "stale activity cannot confirm ongoing work");
    assert.equal(sessionJobError(job, undefined, { ...active, lastPromptAt: job.createdAt }), "hub restarted", "earlier work cannot confirm delivery");
  }
  assert.equal(sessionJobError(job, undefined, { status: "waiting_approval", lastPromptAt: session.lastPromptAt, pendingAsyncQuestion: { turnActive: false } }), "hub restarted");
  assert.equal(sessionJobError({ ...job, error: "boom" }, undefined, session), "boom", "ordinary failures remain visible");
});

test("slash boundaries, fuzzy matching and trigger-specific filtering", () => {
  assert.equal(slashTrigger("https://example", 15), undefined);
  assert.equal(slashTrigger("word/compact", 12), undefined);
  assert.deepEqual(slashTrigger("hello\n/cmp", 10), { start: 6, end: 10, caret: 10, prefix: "/", query: "cmp" });
  assert.deepEqual(slashTrigger("hello /compact", 14), { start: 6, end: 14, caret: 14, prefix: "/", query: "compact" });
  assert.deepEqual(slashTrigger("first\nsecond /rev", 17), { start: 13, end: 17, caret: 17, prefix: "/", query: "rev" });
  assert.deepEqual(slashTrigger("  /cmp", 6), { start: 2, end: 6, caret: 6, prefix: "/", query: "cmp" });
  assert.deepEqual(slashTrigger("open @src/main", 14), { start: 5, end: 14, caret: 14, prefix: "@", query: "src/main" });
  assert.equal(slashTrigger("run /usr/bin", 12), undefined);
  assert.equal(slashTrigger("http://example.test", 19), undefined);
  assert.deepEqual(slashTrigger("/compact", 4), { start: 0, end: 8, caret: 4, prefix: "/", query: "com" });
  assert.deepEqual(hubActionText("/ReName New project title", "codex"), { action: "rename", args: "New project title" });
  assert.deepEqual(hubActionText("/review inspect the staged changes", "codex"), { action: "review", args: "inspect the staged changes" });
  assert.equal(hubActionText("/usr/bin", "codex"), undefined);
  assert.equal(hubActionText("/unknown", "codex"), undefined);
  assert.equal(hubActionText("/review instructions", "claude"), undefined);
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
    const positions = () => directory.evaluate(element => ({ chevron: element.querySelector(".directory-heading > .chevron").getBoundingClientRect().x,
      add: element.querySelector(".directory-new-button").getBoundingClientRect().x, menu: element.querySelector(".directory-menu-button").getBoundingClientRect().x }));
    const beforeHover = await positions();
    await directory.hover(); assert.deepEqual(await positions(), beforeHover);
    assert.ok(beforeHover.chevron < beforeHover.add && beforeHover.add < beforeHover.menu);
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
      const chip = page.getByRole("button", { name: "模型", exact: true }); await chip.click();
      const menu = page.getByRole("menu", { name: "模型", exact: true }); await menu.waitFor();
      const bounds = await menu.boundingBox(), anchor = await chip.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 860);
      const gap = Math.min(Math.abs(anchor.y - bounds.y - bounds.height), Math.abs(bounds.y - anchor.y - anchor.height));
      assert.ok(gap <= 9, `menu is ${gap}px from its chip`);
      await page.keyboard.press("Escape");
      await input.fill("/"); await page.getByRole("listbox").getByRole("option").first().waitFor();
      assert.equal(await page.locator(".slash-menu").evaluate(element => element.scrollHeight > element.clientHeight), true);
      await input.press("End"); await expect(page.getByRole("listbox").getByRole("option", { selected: true })).toContainText("tools:check-29");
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

test("merged follow-ups reconcile as separate replies or one native batch", () => {
  const sessionId = "local:claude:one";
  const jobs = [
    { id: "leader", kind: "claude", state: "running", sessionId, clientRequestId: "send-a", prompt: "First request", createdAt: "2026-12-10T10:00:00Z" },
    { id: "merged", kind: "claude", state: "running", sessionId, clientRequestId: "send-b", prompt: "Second request", mergedInto: "leader", queueOrder: 2, createdAt: "2026-12-10T10:00:01Z" },
  ];
  const sends = jobs.map((job, index) => ({ id: `send-${index === 0 ? "a" : "b"}`, jobId: job.id, job, baseSeq: 4, queued: false, tokens: [] }));
  const message = (seq, text) => ({ key: `m:${seq}`, seq, k: "msg", role: "user", text });

  const separate = pendingUserMessages(sends, jobs, [message(5, "First request"), message(6, "Second request")]);
  assert.equal(separate.echoes.length, 0);
  assert.deepEqual([...separate.rowKeys.values()].sort(), ["send:send-a", "send:send-b"]);

  const stillDelivering = pendingUserMessages(sends, jobs, [message(5, "First request")]);
  assert.deepEqual(stillDelivering.echoes.map(block => block.text), ["Second request"]);
  assert.deepEqual([...stillDelivering.rowKeys.values()], ["send:send-a"]);

  const batched = pendingUserMessages(sends, jobs, [message(5, "First request\n\nSecond request")]);
  assert.equal(batched.echoes.length, 0);
  assert.deepEqual([...batched.rowKeys.values()], ["send:send-a"]);
});

test("a slash command typed across lines reconciles with its single-line transcript form", () => {
  const sessionId = "local:claude:one";
  const job = { id: "command", kind: "claude", state: "running", sessionId, clientRequestId: "send-a", prompt: "/aistudio\n安排 搜索\n第二行", createdAt: "2026-12-10T10:00:00Z" };
  const sends = [{ id: "send-a", jobId: job.id, job, baseSeq: 4, queued: false, tokens: [] }];
  // The transcript keeps the line breaks inside the arguments; only the separator after the name is lost.
  const message = { key: "m:5", seq: 5, k: "msg", role: "user", text: "/aistudio 安排 搜索\n第二行" };

  const delivery = pendingUserMessages(sends, [job], [message]);
  assert.equal(delivery.echoes.length, 0);
  assert.deepEqual([...delivery.rowKeys.values()], ["send:send-a"]);
});

test("Claude queued inputs flushed into one transcript entry all leave the queue", () => {
  const sessionId = "local:claude:one";
  const base = { kind: "claude", sessionId, state: "running", mergedInto: "leader", createdAt: "2026-12-16T07:50:00Z" };
  const first = { ...base, id: "first", prompt: "First queued", queueOrder: 2, forwardedInput: { uuid: "uuid-first", priority: "later" } };
  const second = { ...base, id: "second", prompt: "Second queued", queueOrder: 3, forwardedInput: { uuid: "uuid-second", priority: "later" } };
  // Claude writes one entry named after the second input; the first input's text is its first block.
  const block = (suffix, text, seq) => ({ key: `m:uuid-second:${suffix}`, seq, ts: "2026-12-16T07:51:00Z", k: "msg", role: "user", text });
  const blocks = [block(0, "First queued", 10), block(2, "Second queued", 11)];
  const delivery = pendingUserMessages([], [second, first], blocks);
  assert.deepEqual(delivery.queued, []);
  assert.deepEqual([...delivery.delivered].sort(), ["first", "second"]);
  // Until the flush appears the follow-ups remain queued.
  assert.equal(pendingUserMessages([], [second, first], []).queued.length, 2);
});

test("Claude queued inputs merged into one text block all leave the queue", () => {
  const sessionId = "local:claude:one", ts = "2026-12-22T13:13:50.685Z";
  const base = { kind: "claude", sessionId, state: "running", mergedInto: "leader", createdAt: "2026-12-22T13:05:08Z" };
  const first = { ...base, id: "first", prompt: "First queued", queueOrder: 2, forwardedInput: { uuid: "uuid-first", priority: "later" } };
  const second = { ...base, id: "second", prompt: "Second queued", queueOrder: 3, forwardedInput: { uuid: "uuid-second", priority: "later" } };
  const third = { ...base, id: "third", prompt: "Third queued", queueOrder: 4, forwardedInput: { uuid: "uuid-third", priority: "later" } };
  const [event] = transcriptEvents({ type: "user", uuid: "uuid-second", timestamp: ts, mergedSendUuids: ["uuid-first"], message: { role: "user", content: "First queued\nSecond queued" } });
  const { blocks } = applyEvents(emptyTimeline(), [{ ...event.body, seq: 10, ts, sessionId }]);
  const delivery = pendingUserMessages([], [third, second, first], blocks);
  assert.deepEqual([...delivery.delivered].sort(), ["first", "second"]);
  assert.deepEqual(delivery.queued.map(({ job }) => job.id), ["third"], "a message that was not merged stays queued");
  // The tab that sent them must not repeat the first text below the merged message.
  const sends = [first, second].map(job => ({ id: `send-${job.id}`, jobId: job.id, job, baseSeq: 4, queued: true, tokens: [] }));
  const consumed = [first, second].map(job => ({ ...job, forwardedInput: { ...job.forwardedInput, consumed: true } }));
  const sent = pendingUserMessages(sends, consumed, blocks);
  assert.deepEqual([sent.queued, sent.echoes], [[], []]);
  // Consumption is reported before the transcript arrives: the texts move from the queue into the conversation.
  const early = pendingUserMessages(sends, consumed, []);
  assert.deepEqual([early.queued.length, early.echoes.length], [0, 2]);
});

test("forwarded Codex batches use one native echo per submission after reload", () => {
  const createdAt = "2026-12-10T10:00:01Z";
  const base = { kind: "codex", sessionId: "local:codex:one", state: "running", mergedInto: "leader", createdAt };
  const first = { ...base, id: "first", prompt: "One", queueOrder: 1, forwardedInput: { batchId: "first" } };
  const second = { ...base, id: "second", prompt: "Two", queueOrder: 2, forwardedInput: { batchId: "first" } };
  const third = { ...base, id: "third", prompt: "One\n\nTwo", queueOrder: 3, forwardedInput: {} };
  const message = (seq, ts) => ({ key: `m:${seq}`, seq, ts, k: "msg", role: "user", text: third.prompt });
  const blocks = [message(1, "2026-12-10T10:00:00Z"), message(2, createdAt)];
  const jobs = [third, second, first];
  const firstBatch = pendingUserMessages([], jobs, blocks);
  assert.deepEqual([...firstBatch.delivered], ["first", "second"]);
  assert.deepEqual(firstBatch.echoes, []);
  const both = pendingUserMessages([], jobs, [...blocks, message(3, createdAt)]);
  assert.deepEqual([...both.delivered], ["first", "second", "third"]);
});

test("forwarded Codex inputs reconcile clipped native prompts and prefer exact text", () => {
  const createdAt = "2026-12-10T10:00:01Z";
  const base = { kind: "codex", sessionId: "local:codex:one", state: "running", createdAt, forwardedInput: {} };
  const prefix = "a".repeat(MAX_TEXT);
  for (const length of [100, 200_000]) {
    const long = { ...base, id: "long", queueOrder: 1, prompt: " \n" + prefix + "x".repeat(length) + " \n" };
    const [native] = mapItem({ type: "userMessage", id: "native", content: codexInput(long.prompt) }, true);
    const block = applyEvents(emptyTimeline(), [{ ...native.body, seq: 1, ts: createdAt, sessionId: base.sessionId }]).blocks[0];
    assert.equal(block.text, prefix + " [truncated]");
    assert.deepEqual([...pendingUserMessages([], [long], [block]).delivered], ["long"]);
    const exact = { ...base, id: "exact", queueOrder: 2, prompt: block.text };
    assert.deepEqual([...pendingUserMessages([], [long, exact], [block]).delivered], ["exact"]);
  }
});

test("forwarded inputs distinguish attachments with the same display name and prompt", () => {
  const createdAt = "2026-12-10T10:00:01Z";
  const item = path => ({ type: "file", name: "note.txt", path });
  for (const prompt of ["", "read the file"]) {
    const base = { kind: "codex", sessionId: "local:codex:one", state: "running", createdAt, prompt, forwardedInput: {} };
    const first = { ...base, id: "first", queueOrder: 1, items: [item("D:/first/note.txt")] };
    const second = { ...base, id: "second", queueOrder: 2, items: [item("D:/second/note.txt")] };
    const [native] = mapItem({ type: "userMessage", id: "native", content: codexInput(prompt, [item("D:\\SECOND\\note.txt")]) }, true);
    const block = applyEvents(emptyTimeline(), [{ ...native.body, seq: 1, ts: createdAt, sessionId: base.sessionId }]).blocks[0];
    assert.deepEqual([...pendingUserMessages([], [first, second], [block]).delivered], ["second"]);
    const legacy = { ...block, text: [prompt, "@D:/second/note.txt"].filter(Boolean).join("\n"), files: undefined };
    assert.deepEqual([...pendingUserMessages([], [first, second], [legacy]).delivered], ["second"]);
  }
});

test("file mention suffixes preserve typed paths and empty transcript placeholders keep their echoes", () => {
  const file = { name: "note.txt", path: "D:/work/note.txt" };
  assert.equal(withoutFileMentions(`@${file.path}\n@${file.path}`, [file]), `@${file.path}`);
  assert.equal(withoutFileMentions("Inspect\n@D:/other/note.txt", [file]), "Inspect\n@D:/other/note.txt");
  assert.equal(withoutFileMentions("Inspect\n@d:\\WORK\\note.txt", [file]), "Inspect");
  const job = { id: "file-only", kind: "claude", state: "running", prompt: "", createdAt: "2026-12-13T10:00:00Z",
    items: [{ type: "file", ...file }], forwardedInput: { uuid: "file-native" } };
  const send = { id: "file-send", job, jobId: job.id, baseSeq: 0, queued: false, tokens: [] };
  const record = { sessionId: "test:claude:file", seq: 1, ts: job.createdAt, type: "message", role: "user", itemId: "file-native:0", text: "" };
  let timeline = applyEvents(emptyTimeline(), [record]);
  const pending = pendingUserMessages([send], [job], timeline.blocks);
  assert.equal(pending.delivered.has(job.id), false);
  assert.equal(pending.echoes.length, 1);
  timeline = applyEvents(timeline, [{ ...record, seq: 2, files: [file] }]);
  assert.equal(pendingUserMessages([send], [job], timeline.blocks).delivered.has(job.id), true);
  timeline = applyEvents(timeline, [{ ...record, seq: 3 }]);
  assert.deepEqual(timeline.blocks[0].files, [file]);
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
  assert.equal(composerDisabledReason({ ...session, stale: true, staleReason: "inactive" }, true), undefined);
  assert.ok(composerDisabledReason({ ...session, stale: true, staleReason: "spinning" }, true));
  assert.ok(composerDisabledReason({ ...session, stale: true, staleReason: "inactive" }, true, { local: false, allowed: true }));
  assert.equal(composerDisabledReason(session, true, { local: false, allowed: true }), undefined);
  assert.ok(composerDisabledReason(session, false, { local: false, allowed: true }));
  assert.ok(composerDisabledReason({ ...session, stale: true }, true, { local: false, allowed: true }));
  assert.ok(composerDisabledReason(session, true, { local: true, allowed: false }));
  assert.equal(machineAllowsSessionControl(session, { name: "peer", online: true }), true);
  assert.equal(machineAllowsSessionControl(session, { name: "peer", online: true, controlAllowed: false }), false);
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

test("DeepSeek profile is preserved for new Claude routes and sent without model overrides", () => {
  const cwd = "D:\\work\\a #&中文";
  const route = newConversationHash(cwd, "claude", "peer", "deepseek");
  assert.deepEqual(newConversationFromHash(route), { cwd, kind: "claude", machine: "peer", profile: "deepseek" });
  assert.deepEqual(newConversationFromHash(newConversationHash(cwd, "claude", undefined, "deepseek")), { cwd, kind: "claude", profile: "deepseek" });
  assert.deepEqual(newConversationFromHash(newConversationHash(cwd, "claude")), { cwd, kind: "claude" });
  assert.deepEqual(newConversationFromHash(newConversationHash(cwd, "codex", undefined, "deepseek")), { cwd, kind: "codex" });
  assert.deepEqual(newConversationFromHash("#/new?cwd=D%3A%5Cwork&kind=codex&profile=deepseek&machine=peer"), { cwd: "D:\\work", kind: "codex", machine: "peer" });

  assert.deepEqual(requestSettings("claude", { profile: "deepseek", model: "ignored", effort: "high", permissionMode: "plan" }), { effort: "high", permissionMode: "plan", profile: "deepseek" });
  assert.deepEqual(requestSettings("claude", { profile: "deepseek", model: "ignored", permissionMode: "plan" }), { permissionMode: "plan", profile: "deepseek" });
  assert.deepEqual(requestSettings("claude", { model: "sonnet", effort: "high" }), { model: "sonnet", effort: "high" });
  assert.deepEqual(requestSettings("codex", { profile: "deepseek", model: "gpt-5", effort: "high" }), { model: "gpt-5", effort: "high" });
  assert.deepEqual(requestSettings("agy", { profile: "deepseek", model: "ignored" }), {});
});

test("approval identity, options and details survive timeline folding and older-page replay", () => {
  const approval = { sessionId: "test:codex:one", seq: 1, ts: "2026-11-29T01:00:00Z", type: "approval_request", requestId: "request", callId: "tool", options: ["accept", "accept_session", "decline", "cancel"], text: "Allow execution?", details: "{\"command\":\"git status\"}" };
  let timeline = applyEvents(emptyTimeline(), [approval]);
  const records = Array.from({ length: 5001 }, (_, i) => ({ sessionId: approval.sessionId, seq: i + 2, ts: approval.ts, type: "message_delta", itemId: "answer", text: "x" }));
  timeline = applyEvents(timeline, records);
  timeline = applyEvents(timeline, [{ ...approval, seq: 0, type: "message", role: "user", text: "Earlier" }], "older");
  const block = timeline.blocks.find(block => block.k === "approval");
  assert.equal(block.requestId, "request");
  assert.equal(block.callId, "tool");
  assert.deepEqual(block.options, approval.options);
  assert.equal(block.details, approval.details);
  timeline = applyEvents(timeline, [{ sessionId: approval.sessionId, seq: 5003, ts: approval.ts, type: "approval_resolved", requestId: "request", decision: "decline" }]);
  timeline = applyEvents(timeline, Array.from({ length: 5001 }, (_, i) => ({ sessionId: approval.sessionId, seq: i + 5004, ts: approval.ts, type: "message_delta", itemId: "later", text: "y" })));
  const settled = timeline.blocks.find(block => block.k === "approval");
  assert.equal(settled?.resolved, true);
  assert.equal(settled?.decision, "decline");
  assert.equal(settled?.details, approval.details);
});

test("hook and later app-server approval reports for the same call share one timeline card", () => {
  const sessionId = "test:codex:external";
  const timeline = applyEvents(emptyTimeline(), [
    { sessionId, seq: 1, ts: "2026-11-29T01:00:00Z", type: "approval_request", requestId: "hook:request", callId: "command-1", readOnly: true, text: "Bash: git status" },
    { sessionId, seq: 2, ts: "2026-11-29T01:00:01Z", type: "approval_resolved", requestId: "hook:request" },
    { sessionId, seq: 3, ts: "2026-11-29T01:00:02Z", type: "approval_request", requestId: "native-request", callId: "command-1", options: ["accept", "decline"], text: "Allow command?" },
  ]);
  const approvals = timeline.blocks.filter(block => block.k === "approval");
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].requestId, "native-request");
  assert.equal(approvals[0].readOnly, undefined);
  assert.equal(approvals[0].resolved, false);
});

test("Codex hook approvals stay display-only when the session is controllable", { timeout: 60000 }, async () => {
  const hub = await fixture();
  const { page, state } = hub;
  const session = state.sessions[0];
  const requestId = "hook:read-only";
  session.status = "waiting_approval";
  session.pendingApprovals = [];
  hub.event(session.sessionId, { type: "approval_request", requestId, readOnly: true, text: "Bash: git status --short" });
  try {
    await hub.go();
    const record = page.locator(".timeline-block.approval");
    await record.getByText("等待审批（在原客户端中处理）", { exact: true }).waitFor();
    await expect(record).toContainText("Bash: git status --short");
    assert.equal(await record.locator(".approval-actions button").count(), 0);
    assert.equal(await page.locator(".approval-lost").count(), 0);
    assert.equal(state.approvals.length, 0);
  } finally { await hub.close(); }
});

test("a new Claude conversation uses a generic default when no model is configured", { timeout: 60000 }, async () => {
  const hub = await fixture();
  try {
    await hub.page.route("**/api/composer/configuration?*", route => route.fulfill({
      json: { defaults: { permissionMode: "default" }, effective: { permissionMode: "default" }, defaultModel: "sonnet" },
    }));
    const configured = hub.page.waitForResponse(response => new URL(response.url()).pathname === "/api/composer/configuration");
    await hub.page.goto(`${hub.url}/#/new?cwd=D%3A%2Fwork%2Fcomposer&kind=claude`);
    await configured;
    const model = hub.page.getByRole("button", { name: "模型", exact: true });
    await expect(model).toHaveText("默认模型");
    await captureReview(hub.page, "new-default-model");
    await model.click();
    const defaultModel = hub.page.getByRole("menu", { name: "模型", exact: true })
      .locator(':scope > [role="menuitemradio"]').filter({ hasText: /^默认$/ });
    await expect(defaultModel).toHaveAttribute("aria-checked", "true");
  } finally { await hub.close(); }
});

test("session close requires loaded control, closes idle immediately and confirms busy work", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state, update, broadcast } = hub;
  try {
    await page.goto(`${hub.url}/#/s/${encodeURIComponent(state.sessions[0].sessionId)}`);
    const button = page.locator('.header-actions button[aria-label="关闭会话"]');
    await page.locator(".session-header .session-tab.selected .tab-title").waitFor();
    const copyId = page.locator('.header-actions button[aria-label="复制会话 ID"]');
    const copyDirectory = page.locator('.header-actions button[aria-label="复制路径"]');
    await expect(copyId).toBeVisible();
    await expect(copyDirectory).toBeVisible();
    assert.notEqual(await copyDirectory.locator("path").getAttribute("d"), await copyId.locator("path").getAttribute("d"));
    assert.equal(await copyId.getAttribute("title"), "复制会话 ID\none");
    await expect(button).toHaveCount(0);
    update({ loaded: true }); await expect(button).toBeVisible();
    assert.equal(await button.getAttribute("title"), "结束 agent 进程，记录保留，再次发送消息即可恢复");
    assert.equal(await button.evaluate(element => element.nextElementSibling?.classList.contains("session-favorite-toggle")), true);
    await button.click();
    await expect(page.getByText("已关闭，发送消息即可恢复", { exact: true })).toBeVisible();
    await expect(button).toHaveCount(0);
    assert.equal(state.closes.length, 1);
    assert.equal(await page.locator(".session-close-confirm").count(), 0);
    await expect(page.locator(".session-header .session-tab.selected .tab-title")).toHaveText("Existing conversation");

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
    state.machines[1].controlAllowed = false;
    broadcast("machine", state.machines[1]);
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

test("peer close is available in the header and sidebar when the remote session is loaded", { timeout: 60000 }, async () => {
  const hub = await fixture();
  const { page, state, broadcast } = hub;
  const remote = state.sessions[1];
  const update = patch => { Object.assign(remote, patch); broadcast("session", remote); };
  try {
    await hub.go("remote");
    const header = page.locator('.header-actions button[aria-label="关闭会话"]');
    const sidebar = page.locator(".session-entry").filter({ has: page.locator('[data-session="local:codex:remote"]') }).locator('[aria-label^="关闭会话"]');
    await expect(header).toHaveCount(0);
    update({ loaded: true, terminal: { state: "open", holder: "other" } });
    await expect(header).toHaveCount(0);
    update({ terminal: { state: "closed" }, stale: true });
    await expect(header).toHaveCount(0);
    update({ stale: false });
    await expect(header).toBeVisible();
    await expect(sidebar).toHaveCount(1);
    await header.click();
    await expect(header).toHaveCount(0);
    await expect(sidebar).toHaveCount(0);
    assert.deepEqual(state.closes, [`/api/sessions/${encodeURIComponent(remote.sessionId)}/close`]);
  } finally { await hub.close(); }
});

test("retry backoff shows the attempt and countdown and keeps follow-ups and stop available", { timeout: 60000 }, async () => {
  const hub = await fixture();
  const { page, state, sendJob } = hub;
  const job = { id: "retrying", kind: "codex", sessionId: state.sessions[0].sessionId, state: "running",
    prompt: "Original prompt", attempts: 1, createdAt: new Date().toISOString() };
  const wait = attempt => sendJob({ ...job, retry: { attempt, maxAttempts: 3, nextRetryAt: new Date(Date.now() + 45_000).toISOString(), lastError: "Provider disconnected" } });
  try {
    hub.update({ stale: true, capabilities: { liveDelta: true, status: true, control: false } });
    wait(1);
    await hub.go();
    const banner = page.locator(".composer-retry");
    const draft = page.locator(".composer textarea");
    await expect(banner.getByRole("status")).toHaveText("重试中 (1/3)");
    await expect(banner).toContainText("Provider disconnected");
    const timer = banner.locator(".muted");
    await expect(timer).toHaveText(/^\d+s$/);
    await captureReview(page, "retry-in-progress");
    await expect(timer).not.toHaveText(await timer.innerText());
    await draft.fill("Later prompt");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
    await draft.press("Control+Enter");
    await expect(banner).toHaveCount(0);
    await expect(page.locator(".queued-messages")).toContainText("Later prompt");
    assert.equal(state.requests.length, 1);
    assert.equal(state.requests[0].prompt, "Later prompt");
    assert.equal(state.requests[0].interrupt, undefined);

    wait(2);
    await expect(banner.getByRole("status")).toHaveText("重试中 (2/3)");
    await banner.getByRole("button", { name: "立即重试", exact: true }).click();
    await expect(banner).toHaveCount(0);
    assert.deepEqual(state.retries, ["retrying"]);

    wait(3);
    await banner.waitFor();
    await page.getByRole("button", { name: "停止", exact: true }).click();
    await expect(banner).toHaveCount(0);
    assert.equal(state.jobs.find(value => value.id === job.id).state, "cancelled");
    assert.equal(state.interrupts.length, 1);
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

async function captureReview(page, name) {
  const directory = process.env.HUB_UI_REVIEW;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: join(directory, `${name}-${width}.png`), animations: "disabled" });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

// Contract fixture stays independent of the backend worker's in-progress implementation.
async function fixture() {
  const now = new Date().toISOString();
  const session = (id, title, extra = {}) => ({ sessionId: `local:codex:${id}`, nativeId: id, title, machine: "local", kind: "codex", cwd: "D:/work/composer", status: "idle", empty: false, startedAt: now, updatedAt: now, lastPromptAt: now, capabilities: { liveDelta: true, status: true, control: true }, ...extra });
  const state = {
    sessions: [session("one", "Existing conversation"), session("remote", "Peer conversation", { machine: "peer" }), session("terminal", "Terminal conversation", { terminal: { state: "open", pid: 24784, busy: false } })],
    machines: [{ name: "local", local: true, online: true }, { name: "peer", online: true, controlAllowed: true }],
    jobs: [], events: new Map(), requests: [], steers: [], approvals: [], interrupts: [], closes: [], retries: [], unqueueRequests: [], models: [{ id: "test-model", label: "Test model", efforts: ["low", "medium", "high", "xhigh"] }],
    controlAllowed: true, failure: undefined, pathValid: true, streams: new Set(), details: new Map(), configurations: new Map(), questionCancellations: [],
    commands: [
      ...["compact", "review", "fork", "rename", "undo", "model", "permission", "new"].map(name => ({ name, description: `Run ${name}`, group: "session", source: "hub" })),
      { name: "coding", description: "Coding skill", group: "skill", source: "skill", path: "D:/skills/coding/SKILL.md" },
      { name: "check", description: "Check project", args: "[target]", group: "command", source: "project" },
    ],
    files: [{ path: "D:/work/composer/src/main.ts", relative: "src/main.ts", kind: "file" }],
    uploads: [], uploadFailure: false, paths: new Map(), pathRequests: [], directoryRequests: [], actions: [],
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
      if (url.pathname === "/api/paths/list") {
        state.directoryRequests.push(body);
        const path = body.path || "D:/work/composer";
        const directories = path === "D:/work/composer" ? [{ name: "src", path: "D:/work/composer/src" }]
          : path === "D:/work/composer/src" ? Array.from({ length: 40 }, (_, index) => ({ name: `folder-${index + 1}`, path: `D:/work/composer/src/folder-${index + 1}` })) : [];
        return json({ path, parent: path === "D:/" ? null : path === "D:/work/composer" ? "D:/work" : "D:/work/composer", directories,
          roots: [{ name: "D:/", path: "D:/" }], truncated: false });
      }
      if (url.pathname === "/api/paths/pick") return json({ path: state.picked ?? null });
      if (url.pathname === "/api/paths/stat") { state.pathRequests.push(body); return json(state.paths.get(body.path) ?? { exists: state.pathValid, kind: state.pathValid ? "dir" : "file", absolute: body.path, outsideCwd: true }); }
      if (url.pathname.endsWith("/actions")) {
        state.actions.push({ path: url.pathname, ...body });
        if (state.actionsWithJobs) {
          const sessionId = decodeURIComponent(url.pathname.split("/")[3]);
          const job = { id: "action-" + state.actions.length, kind: "codex", prompt: "/" + body.action, state: "queued", createdAt: now, sessionId };
          sendJob(job); return json({ jobId: job.id }, 202);
        }
        return json(body.action === "fork" ? { sessionId: "local:codex:forked-action" } : {}, 202);
      }
      if (url.pathname.endsWith("/approvals")) {
        const id = decodeURIComponent(url.pathname.split("/")[3]);
        const meta = state.sessions.find(value => value.sessionId === id);
        if (body.decision === "cancel" && meta.pendingAsyncQuestion?.requestId === body.requestId) {
          state.questionCancellations.push(body);
          meta.pendingAsyncQuestion = undefined; meta.status = "idle"; broadcast("session", meta);
          event(id, { type: "async_question_resolved", requestId: body.requestId, decision: "cancel" }); return json({}, 204);
        }
        state.approvals.push(body);
        meta.pendingApprovals = []; meta.status = "idle"; broadcast("session", meta); return json({}, 204);
      }
      if (url.pathname.endsWith("/steer")) {
        state.steers.push({ path: url.pathname, ...body });
        if (state.failure) return json(state.failure.body, state.failure.status);
        return json({}, 204);
      }
      if (url.pathname.endsWith("/interrupt") || url.pathname.endsWith("/send-queued")) {
        const id = decodeURIComponent(url.pathname.split("/")[3]);
        const retrying = state.jobs.find(job => job.sessionId === id && job.retry);
        if (retrying) sendJob({ ...retrying, state: url.pathname.endsWith("/interrupt") ? "cancelled" : "running", retry: undefined });
        state.interrupts.push(url.pathname); update({ status: "idle", pendingApprovals: [] }); return json({}, 204);
      }
      if (url.pathname.endsWith("/close")) {
        state.closes.push(url.pathname);
        if (state.closeFailure) return json({ error: "synthetic close failure" }, 503);
        const id = decodeURIComponent(url.pathname.split("/")[3]);
        const meta = state.sessions.find(value => value.sessionId === id);
        Object.assign(meta, { loaded: false, status: "idle", pendingApprovals: [] });
        broadcast("session", meta); return json({}, 204);
      }
      if (url.pathname.endsWith("/retry")) {
        const id = decodeURIComponent(url.pathname.split("/")[3]);
        const job = state.jobs.find(value => value.id === id);
        if (!job?.retry) return json({ code: "not_retrying" }, 409);
        state.retries.push(id);
        const resumed = { ...job, retry: undefined };
        sendJob(resumed); return json(resumed);
      }
      if (url.pathname.endsWith("/unqueue") || url.pathname.endsWith("/cancel")) {
        const job = state.jobs.find(value => value.id === url.pathname.split("/")[3]);
        if (url.pathname.endsWith("/unqueue")) {
          state.unqueueRequests.push(job.id);
          if (state.startOnUnqueue === job.id) sendJob({ ...job, state: "running" });
          if (job.forwardedInput) {
            if (job.kind === "codex" && !job.forwardedInput.nativeQueue) return json({ code: "input_not_cancellable" }, 409);
            if (state.consumeOnUnqueue === job.id || job.forwardedInput.consumed) {
              sendJob({ ...job, forwardedInput: { ...job.forwardedInput, consumed: true } });
              return json({ code: "input_consumed" }, 409);
            }
          } else if (state.startOnUnqueue === job.id || job.state !== "queued") return json({ code: "not_queued" }, 409);
        }
        const cancelled = { ...job, state: "cancelled" }; sendJob(cancelled); return json(cancelled);
      }
      if (url.pathname === "/api/jobs") {
        state.requests.push(body);
        if (state.failure) return json(state.failure.body, state.failure.status);
        const retrying = state.jobs.find(job => job.sessionId === body.sessionId && job.retry);
        if (retrying) sendJob({ ...retrying, retry: undefined });
        const job = { id: `job-${state.requests.length}`, kind: body.kind ?? state.sessions.find(session => session.sessionId === body.sessionId)?.kind ?? "codex", cwd: body.cwd, prompt: body.prompt, items: body.items, clientRequestId: body.clientRequestId, state: "queued", createdAt: new Date().toISOString(), sessionId: body.sessionId };
        if (state.responseFirst) { json({ ...job, queueOrder: state.requests.length }, 201); await state.jobFrame; sendJob({ ...job, queueOrder: state.requests.length }); return; }
        sendJob({ ...job, queueOrder: state.requests.length });
        await state.jobResponse;
        return json({ ...job, queueOrder: state.requests.length }, 201);
      }
    }
    if (url.pathname === "/api/jobs") {
      const filter = url.searchParams.get("state"); return json(state.jobs.filter(job => !filter || job.state === filter));
    }
    if (request.method === "GET" && /^\/api\/jobs\/[^/]+$/.test(url.pathname)) {
      const job = state.jobs.find(value => value.id === decodeURIComponent(url.pathname.split("/")[3]));
      return job ? json(job) : json({ code: "not_found" }, 404);
    }
    if (url.pathname.startsWith("/api/")) return json([]);
    try {
      const file = resolve(webDist, url.pathname === "/" ? "index.html" : `.${url.pathname}`);
      if (!file.startsWith(webDist)) return json({}, 404);
      const bytes = await readFile(file);
      response.writeHead(200, { "content-type": ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" })[extname(file)] ?? "application/octet-stream" }); response.end(bytes);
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

test("new conversations can start with Claude on DeepSeek and choose an effort", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    await hub.go();
    await page.keyboard.press("n");
    await page.waitForURL("**#/new?**kind=codex");
    await page.getByRole("button", { name: "代理", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "DeepSeek", exact: true }).click();
    await page.waitForURL("**#/new?**kind=claude&profile=deepseek");
    await expect(page.locator(".composer-toolbar .composer-chip").filter({ hasText: "DeepSeek" })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "权限", exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "模型", exact: true })).toHaveCount(0);
    const effortChip = page.getByRole("button", { name: /推理强度/ });
    await expect(effortChip).toContainText("默认强度");
    await effortChip.click();
    await page.getByRole("menuitemradio", { name: "高", exact: true }).click();
    await expect(page.getByRole("button", { name: "推理强度 · 高", exact: true })).toBeVisible();

    const prompt = page.getByRole("textbox", { name: "任务内容", exact: true });
    await prompt.fill("Use the DeepSeek profile");
    const post = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await prompt.press("Enter");
    await post;
    assert.deepEqual(state.requests[0], { kind: "claude", cwd: "D:/work/composer", prompt: "Use the DeepSeek profile", effort: "high", profile: "deepseek" });
    assert.equal("model" in state.requests[0], false);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("new conversations remember the selected DeepSeek profile", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    if (process.env.AGENTHUB_SIDEBAR_SCREENSHOTS && process.env.AGENTHUB_SIDEBAR_PHASE)
      await captureSidebarScreenshots(page, hub.url, process.env.AGENTHUB_SIDEBAR_SCREENSHOTS, process.env.AGENTHUB_SIDEBAR_PHASE);
    await hub.go();
    await page.keyboard.press("n");
    await page.waitForURL("**#/new?**kind=codex");
    await page.getByRole("button", { name: "代理", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "DeepSeek", exact: true }).click();
    await page.waitForURL("**#/new?**kind=claude&profile=deepseek");
    const agentLabel = () => page.locator('.composer-toolbar .composer-chip[aria-label="代理"]').evaluate(element => element.lastChild?.textContent?.trim());
    assert.equal(await agentLabel(), "DeepSeek");

    await page.locator(".sidebar-title .new-conversation-button").click({ timeout: 5000 });
    assert.match(new URL(page.url()).hash, /kind=claude&profile=deepseek/);
    assert.equal(await agentLabel(), "DeepSeek");
    await page.reload();
    assert.equal(await agentLabel(), "DeepSeek");

    const deepseekSession = { ...state.sessions[0], kind: "claude", controlSettings: { profile: "deepseek" } };
    state.sessions[0] = deepseekSession; hub.broadcast("session", deepseekSession);
    await page.locator('[data-session="local:codex:one"]').click();
    await page.waitForURL(`**#/s/${encodeURIComponent(deepseekSession.sessionId)}`);
    const followUp = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await followUp.fill("/new"); await followUp.press("Enter");
    await page.waitForURL("**#/new?**kind=claude&profile=deepseek");

    await page.locator(".machine-tabs").getByRole("button", { name: "peer", exact: true }).click();
    const remoteDirectory = page.getByRole("button", { name: "在此目录新建对话 · D:/work/composer · peer", exact: true });
    await remoteDirectory.click();
    assert.match(new URL(page.url()).hash, /kind=claude&profile=deepseek&machine=peer/);
    await page.reload();
    assert.equal(await agentLabel(), "DeepSeek");

    await page.getByRole("button", { name: "代理", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Claude", exact: true }).click();
    assert.doesNotMatch(new URL(page.url()).hash, /profile=deepseek/);
    assert.equal(await agentLabel(), "Claude");
    await page.locator(".sidebar-title .new-conversation-button").click();
    assert.doesNotMatch(new URL(page.url()).hash, /profile=deepseek/);

    await page.getByRole("button", { name: "代理", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Codex", exact: true }).click();
    assert.match(new URL(page.url()).hash, /kind=codex/);
    await page.getByRole("button", { name: "代理", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "DeepSeek", exact: true }).click();
    assert.match(new URL(page.url()).hash, /kind=claude&profile=deepseek/);
    await page.getByRole("button", { name: "代理", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Claude", exact: true }).click();
    assert.doesNotMatch(new URL(page.url()).hash, /profile=deepseek/);

    await page.evaluate(() => localStorage.setItem("hub.composerDefaults", JSON.stringify({ kind: "claude" })));
    await page.evaluate(() => { location.hash = "#/s/local%3Acodex%3Aone"; });
    await page.waitForURL(`**#/s/${encodeURIComponent("local:codex:one")}`);
    await page.locator(".sidebar-title .new-conversation-button").click();
    assert.match(new URL(page.url()).hash, /kind=claude/);
    assert.doesNotMatch(new URL(page.url()).hash, /profile=deepseek/);
    assert.equal(await agentLabel(), "Claude");
  } finally { await hub.close(); }
});

test("agent menu icons align in a fixed column and centre with labels", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page } = hub;
  try {
    await hub.go();
    await page.keyboard.press("n");
    await page.waitForURL("**#/new?**kind=codex");
    await page.getByRole("button", { name: "代理", exact: true }).click();
    const rows = [];
    assert.equal(await page.locator('.composer-toolbar .composer-chip[aria-label="代理"]').evaluate(element => element.lastChild?.textContent?.trim()), "Codex");
    for (const name of ["Codex", "Claude", "DeepSeek"]) {
      const item = page.getByRole("menuitemradio", { name, exact: true });
      const icon = await item.locator(".kind-icon").boundingBox();
      assert.ok(icon, `icon missing for ${name}`);
      const text = await item.evaluate(el => {
        const label = el.querySelector(".menu-item-copy > span");
        const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT, {
          acceptNode: node => node.parentElement?.closest('[aria-hidden="true"]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
        });
        const rects = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent.trim()) continue;
          const range = document.createRange(); range.selectNodeContents(node);
          rects.push(...range.getClientRects());
        }
        if (!rects.length) throw new Error("label text not found");
        const top = Math.min(...rects.map(rect => rect.top));
        const bottom = Math.max(...rects.map(rect => rect.bottom));
        return { centerY: (top + bottom) / 2 };
      });
      rows.push({ name, icon, text });
    }
    const xs = rows.map(row => row.icon.x);
    assert.ok(Math.max(...xs) - Math.min(...xs) <= 0.5, `icon left edges differ: ${JSON.stringify(xs)}`);
    for (const row of rows) {
      const iconCenterY = row.icon.y + row.icon.height / 2;
      assert.ok(Math.abs(iconCenterY - row.text.centerY) <= 1, `${row.name} icon centre ${iconCenterY} vs text centre ${row.text.centerY}`);
    }
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("existing DeepSeek sessions show effort controls and omit model and profile from follow-ups", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  Object.assign(state.sessions[0], { kind: "claude", controlSettings: { profile: "deepseek", effort: "medium" }, details: { ...state.sessions[0].details, model: { id: "deepseek-test-model" }, effort: "high" } });
  try {
    await hub.go();
    await expect(page.locator(".composer-profile-badge > span").last()).toHaveText("DeepSeek");
    await expect(page.getByRole("button", { name: "代理", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "模型", exact: true })).toHaveCount(0);
    const effortChip = page.getByRole("button", { name: "推理强度 · 中", exact: true });
    await expect(effortChip).toBeVisible();

    const prompt = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await prompt.fill("Continue this DeepSeek session");
    const post = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await prompt.press("Enter");
    await post;
    assert.equal(state.requests[0].sessionId, state.sessions[0].sessionId);
    assert.equal("profile" in state.requests[0], false);
    assert.equal("model" in state.requests[0], false);
    assert.equal(state.requests[0].effort, "medium");

    await effortChip.click();
    await page.getByRole("menuitemradio", { name: "极高", exact: true }).click();
    await prompt.fill("Continue with an explicit effort");
    const secondPost = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await prompt.press("Enter");
    await secondPost;
    assert.equal(state.requests[1].sessionId, state.sessions[0].sessionId);
    assert.equal(state.requests[1].effort, "xhigh");
    assert.equal("profile" in state.requests[1], false);
    assert.equal("model" in state.requests[1], false);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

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
    await expect(page.locator(".composer textarea")).toBeFocused();
    await expect(rows.first().locator(".queued-message-actions button").first()).toBeEnabled();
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

for (const language of ["zh", "en"]) test(`forwarded Claude inputs support recall and consumed feedback (${language})`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0]; session.status = "running"; session.kind = "claude";
  const at = new Date().toISOString();
  const first = { id: "forwarded-first", kind: "claude", sessionId: session.sessionId, state: "running", prompt: "first native input", createdAt: at, queueOrder: 1, forwardedInput: { uuid: "first-native-uuid" } };
  const second = { ...first, id: "forwarded-second", prompt: "second native input", queueOrder: 2, forwardedInput: { uuid: "second-native-uuid" } };
  state.jobs = [second, first];
  try {
    await page.addInitScript(language => localStorage.setItem("hub.language", JSON.stringify(language)), language);
    await hub.go();
    const input = page.locator(".composer textarea");
    const rows = page.locator(".queued-message");
    await expect(rows).toHaveCount(2);
    await expect(rows.getByRole("button", { name: language === "zh" ? "编辑" : "Edit", exact: true })).toHaveCount(0);
    await input.press("ArrowUp");
    await expect(input).toHaveValue(second.prompt);
    await expect(rows).toHaveCount(1);
    assert.deepEqual(state.unqueueRequests, [second.id]);
    assert.equal(state.jobs.find(job => job.id === second.id).state, "cancelled");
    await input.fill("");
    state.consumeOnUnqueue = first.id;
    await input.press("ArrowUp");
    await expect(input).toHaveValue("");
    await expect(page.locator(".composer-error")).toContainText(language === "zh" ? "已被代理处理" : "already consumed");
    await expect(rows).toHaveCount(0);
    assert.deepEqual(state.interrupts, []);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const language of ["zh", "en"]) test(`forwarded Codex inputs show withdrawal limitation and retain hub queue recall (${language})`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0]; session.status = "running";
  const at = new Date().toISOString();
  const forwarded = { id: "forwarded-codex", kind: "codex", sessionId: session.sessionId, state: "running", prompt: "native Codex input", createdAt: at, queueOrder: 2, forwardedInput: {} };
  const queued = { ...forwarded, id: "hub-queued", state: "queued", prompt: "still in the hub", queueOrder: 1, forwardedInput: undefined };
  state.jobs = [forwarded, queued];
  try {
    await page.addInitScript(language => localStorage.setItem("hub.language", JSON.stringify(language)), language);
    await hub.go();
    const input = page.locator(".composer textarea");
    const row = page.locator(".queued-message").filter({ hasText: forwarded.prompt });
    await expect(row).toContainText(language === "zh" ? "无法撤回" : "cannot be withdrawn");
    await expect(row.getByRole("button")).toHaveCount(0);
    await input.press("ArrowUp");
    await expect(input).toHaveValue(queued.prompt);
    assert.deepEqual(state.unqueueRequests, [queued.id]);
    await input.fill(""); await input.press("ArrowUp");
    await expect(input).toHaveValue("");
    assert.deepEqual(state.unqueueRequests, [queued.id]);
    assert.deepEqual(state.interrupts, []);
    await page.evaluate(() => { location.hash = "#/system/jobs"; });
    const jobRow = page.locator(`[data-job="${forwarded.id}"]`);
    await expect(jobRow.getByRole("button", { name: language === "zh" ? "停止当前任务" : "Stop current turn", exact: true })).toBeVisible();
    await expect(jobRow.getByRole("button", { name: language === "zh" ? "取消任务" : "Cancel job", exact: true })).toHaveCount(0);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const kind of ["claude", "codex"]) test(`forwarded ${kind} follow-ups appear once through native echo and reload`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0]; Object.assign(session, { kind, status: "running" });
  const prompt = "repeat this message";
  const nativeId = uuid => kind === "claude" ? uuid + ":0" : uuid;
  const forwarded = uuid => kind === "claude" ? { uuid, priority: "later" } : {};
  hub.event(session.sessionId, { type: "message", role: "user", text: prompt, itemId: nativeId("historical"), ts: new Date(Date.now() - 60_000).toISOString() });
  try {
    await hub.go();
    const input = page.locator(".composer textarea");
    const messages = page.locator(".message-user").filter({ hasText: prompt });
    const rows = page.locator(".queued-message").filter({ hasText: prompt });
    await expect(messages).toHaveCount(1);
    await input.fill(prompt); await input.press("Enter");
    await expect(rows).toHaveCount(1);
    await expect.poll(() => state.jobs.length).toBe(1);
    const first = state.jobs[0];
    hub.sendJob({ ...first, state: "running", forwardedInput: forwarded("first-input") });
    await expect(rows).toContainText(kind === "claude" ? "代理队列中" : "已交给代理");
    await expect(messages).toHaveCount(1);

    const second = { ...first, id: "other-tab", clientRequestId: "other-tab-request", createdAt: new Date().toISOString(),
      state: "running", queueOrder: 2, forwardedInput: forwarded("second-input") };
    hub.sendJob(second);
    await expect(rows).toHaveCount(2);
    await expect(messages).toHaveCount(1);
    // Claude can consume the second UUID first. Codex exposes no ID, so reconcile identical prompts in send order.
    const echoed = kind === "claude" ? "second-input" : "first-input";
    hub.event(session.sessionId, { type: "message", role: "user", text: prompt, itemId: nativeId(echoed), ts: new Date().toISOString() });
    await expect(messages).toHaveCount(2);
    await expect(rows).toHaveCount(1);
    await page.reload();
    await expect(messages).toHaveCount(2);
    await expect(rows).toHaveCount(1);
    await input.press("ArrowUp");
    if (kind === "claude") {
      await expect(input).toHaveValue(prompt);
      assert.deepEqual(state.unqueueRequests, [first.id]);
      await expect(rows).toHaveCount(0);
      await input.fill(""); await input.press("ArrowUp");
      assert.deepEqual(state.unqueueRequests, [first.id]);
      await input.press("Control+Enter");
      assert.deepEqual(state.interrupts, []);
    } else {
      await expect(input).toHaveValue("");
      assert.deepEqual(state.unqueueRequests, []);
      hub.event(session.sessionId, { type: "message", role: "user", text: prompt, itemId: "second-input", ts: new Date().toISOString() });
      await expect(rows).toHaveCount(0);
      await expect(messages).toHaveCount(3);
    }
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const language of ["zh", "en"]) test(`forwarded Codex native queue supports recall and deletion with actual cancellation feedback (${language})`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0]; session.status = "running";
  const at = new Date().toISOString();
  const native = (id, order) => ({ id, kind: "codex", sessionId: session.sessionId, state: "running", prompt: id,
    createdAt: at, queueOrder: order, forwardedInput: { nativeQueue: true, uuid: `native-${id}`, priority: "later" } });
  const first = native("first-native-prompt", 1), second = native("second-native-prompt", 2);
  state.jobs = [second, first];
  try {
    await page.addInitScript(language => localStorage.setItem("hub.language", JSON.stringify(language)), language);
    await hub.go();
    const input = page.locator(".composer textarea"), rows = page.locator(".queued-message");
    const remove = language === "zh" ? "删除" : "Delete";
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText(language === "zh" ? "代理队列中" : "Queued in agent");
    await expect(rows.getByRole("button", { name: language === "zh" ? "编辑" : "Edit", exact: true })).toHaveCount(0);
    await expect(rows.locator(".queued-message-error")).toHaveCount(0);
    await input.press("ArrowUp");
    await expect(input).toHaveValue(second.prompt);
    assert.deepEqual(state.unqueueRequests, [second.id]);
    await input.fill("");
    state.consumeOnUnqueue = first.id;
    await input.press("ArrowUp");
    await expect(rows).toHaveCount(0);
    await expect(input).toHaveValue("");
    await expect(page.locator(".composer-error")).toContainText(language === "zh" ? "已被代理处理" : "already consumed");
    assert.deepEqual(state.unqueueRequests, [second.id, first.id]);
    assert.deepEqual(state.interrupts, []);

    const deleted = native("delete-only-this-input", 3);
    hub.sendJob(deleted);
    await rows.getByRole("button", { name: remove, exact: true }).click();
    await expect(rows).toHaveCount(0);
    const third = native("cancel-only-this-input", 4);
    hub.sendJob(third);
    await page.evaluate(() => { location.hash = "#/system/jobs"; });
    const jobRow = page.locator(`[data-job="${third.id}"]`);
    await jobRow.getByRole("button", { name: language === "zh" ? "取消任务" : "Cancel job", exact: true }).click();
    await expect.poll(() => state.jobs.find(job => job.id === third.id).state).toBe("cancelled");
    assert.deepEqual(state.unqueueRequests, [second.id, first.id, deleted.id, third.id]);
    assert.deepEqual(state.interrupts, []);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("confirmed Codex queued IDs reconcile separate transcript IDs without duplicated prompts", () => {
  const at = new Date().toISOString();
  const job = { id: "native-queued", kind: "codex", state: "running", prompt: "same prompt", createdAt: at,
    forwardedInput: { nativeQueue: true, uuid: "queued-submission-id", priority: "later" } };
  const send = { id: "client-request", jobId: job.id, job, baseSeq: 0, queued: true, tokens: [] };
  const timeline = applyEvents(emptyTimeline(), [{ sessionId: "local:codex:one", seq: 1, ts: at,
    type: "message", role: "user", text: job.prompt, itemId: "transcript-user-message:0" }]);
  for (const sends of [[], [send]]) {
    const delivery = pendingUserMessages(sends, [job], timeline.blocks);
    assert.deepEqual([...delivery.delivered], [job.id]);
    assert.deepEqual(delivery.echoes, []);
  }
});

for (const kind of ["codex", "claude"]) test(`running ${kind} sessions use the job queue without a separate steer button`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.sessions[0].kind = kind;
  state.sessions[0].status = "running";
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await expect(page.getByRole("button", { name: "追加到当前任务", exact: true })).toHaveCount(0);
    await input.fill("queue this while the turn runs");
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect.poll(() => state.requests.length).toBe(1);
    assert.equal(state.requests[0].prompt, "queue this while the turn runs");
    assert.equal(state.requests[0].interrupt, undefined);
    assert.deepEqual(state.steers, []);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("a busy Enter remains in the timeline across reload, consumption and a delayed transcript", { timeout: 30000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0];
  session.status = "running";
  const prompt = "follow up once";
  try {
    await hub.go();
    const input = page.locator(".composer textarea");
    const message = page.locator(".timeline-scroll .message-user .message-text").filter({ hasText: prompt });
    const queued = page.locator(".queued-message");
    await input.fill(prompt);
    await input.press("Enter");
    // A busy send waits above the composer, not in the conversation.
    await expect(queued.locator(".queued-message-prompt")).toBeInViewport();
    await expect(message).toHaveCount(0);
    await expect(queued.getByRole("button").first()).toBeEnabled();
    const job = state.jobs[0];
    await page.reload();
    await expect(queued).toContainText(prompt);
    const forwardedInput = { nativeQueue: true, uuid: "native-id", priority: "later" };
    hub.sendJob({ ...job, state: "running", forwardedInput });
    await expect(queued).toContainText("代理队列中");
    const consumed = { ...job, state: "running", forwardedInput: { ...forwardedInput, consumed: true } };
    hub.sendJob(consumed);
    await expect(queued).toHaveCount(0);
    await expect(message).toHaveCount(1);
    hub.sendJob({ ...consumed, state: "completed" });
    hub.update({ status: "idle" });
    await page.waitForTimeout(400);
    await expect(message).toHaveCount(1);
    await page.reload();
    await expect(message).toHaveCount(1);
    hub.event(session.sessionId, { type: "message", role: "user", itemId: "transcript-id", text: prompt, ts: new Date().toISOString() });
    await expect(page.locator(".message-user .rewind-button, .message-user .copy-button").first()).toBeAttached();
    await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("hub.pendingQueuedJobs")))).toEqual([]);
    await expect(message).toHaveCount(1);
    await page.reload();
    await expect(message).toHaveCount(1);
    assert.equal(state.requests.length, 1);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("Ctrl+Enter requests immediate sending while Enter keeps normal queueing", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.sessions[0].status = "running";
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await input.fill("queued"); await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect.poll(() => state.requests.length).toBe(1);
    assert.equal(state.requests[0].interrupt, undefined);
    await input.fill("send now");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
    await input.press("Control+Enter");
    await expect(input).toHaveValue("");
    await expect.poll(() => state.requests.length).toBe(2);
    assert.equal(state.requests[1].interrupt, true);
    assert.equal(state.requests[1].sessionId, "local:codex:one");
    await hub.go("remote");
    await expect(page.locator(".session-header .session-tab.selected .tab-machine")).toHaveText("peer");
    await expect(page.locator(".session-header .session-tab.selected .tab-machine small")).toHaveCount(0);
    state.failure = { status: 503, body: { error: "interrupt failed" } };
    await input.fill("retain failed message"); await input.press("Control+Enter");
    await expect(page.locator(".composer-error")).toContainText("interrupt failed");
    await expect(input).toHaveValue("retain failed message");
    assert.equal(state.requests[2].interrupt, true);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("Claude Ctrl+Enter shows an immediate message and reconciles the transcript echo", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.sessions[0].kind = "claude";
  state.sessions[0].status = "running";
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await input.fill("sent through the active Claude turn");
    await input.press("Control+Enter");
    await expect.poll(() => state.requests.length).toBe(1);
    assert.equal(state.requests[0].interrupt, true);
    const sent = page.locator(".message-user").filter({ hasText: "sent through the active Claude turn" });
    await expect(sent).toHaveCount(1);
    hub.event(state.sessions[0].sessionId, { type: "message", role: "user", text: "sent through the active Claude turn" });
    await expect(sent).toHaveCount(1);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("Ctrl+Enter in an empty composer sends the existing queue", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0];
  session.status = "running";
  hub.sendJob({ id: "queued", kind: session.kind, sessionId: session.sessionId, prompt: "already queued", state: "queued", createdAt: new Date().toISOString() });
  try {
    await hub.go();
    await expect(page.locator(".queued-message-prompt")).toHaveText("already queued");
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await input.press("Enter");
    await input.press("Control+Enter");
    await expect.poll(() => state.interrupts).toEqual([`/api/sessions/${encodeURIComponent(session.sessionId)}/send-queued`]);
    assert.deepEqual(state.requests, []);
    await expect(input).toHaveValue("");
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const kind of ["claude", "codex"]) test(`empty Ctrl+Enter promotes later ${kind} inputs and keeps the active turn controllable`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0];
  Object.assign(session, { kind, status: "running" });
  const input = page.locator(".composer textarea");
  const stop = page.getByRole("button", { name: "停止", exact: true });
  const hint = page.locator(".composer-hint");
  const enqueue = id => hub.sendJob({ id, kind: session.kind, sessionId: session.sessionId, state: "running", prompt: id,
    createdAt: new Date().toISOString(), forwardedInput: { uuid: id, priority: "later" } });
  const promoted = [];
  enqueue("first");
  await page.route("**/api/sessions/*/send-queued", async route => {
    const pending = state.jobs.filter(job => job.forwardedInput.priority === "later");
    for (const job of pending) {
      promoted.push(job.id);
      hub.sendJob({ ...job, forwardedInput: { uuid: job.id + "-now", priority: "now" } });
    }
    await route.fulfill({ status: 204 });
  });
  try {
    await hub.go();
    for (const id of ["first", "second"]) {
      if (id === "second") enqueue(id);
      await expect(hint).toContainText("Ctrl+Enter 发送排队消息");
      await input.press("Control+Enter");
      await expect.poll(() => promoted.at(-1)).toBe(id);
      await expect(hint).not.toContainText("Ctrl+Enter 发送排队消息");
      await expect(stop).toBeEnabled();
    }
    await input.press("Control+Enter");
    await stop.click();
    await expect.poll(() => state.interrupts).toEqual([`/api/sessions/${encodeURIComponent(session.sessionId)}/interrupt`]);
    assert.deepEqual(promoted, ["first", "second"]);
    assert.deepEqual(state.requests, []);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const kind of ["claude", "codex"]) test(`empty Ctrl+Enter on a native-only ${kind} queue never interrupts an older hub`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0];
  Object.assign(session, { kind, status: "running" });
  hub.sendJob({ id: "native", kind: session.kind, sessionId: session.sessionId, state: "running",
    prompt: "deferred", createdAt: new Date().toISOString(), forwardedInput: { uuid: "later-uuid", priority: "later" } });
  await page.route("**/api/sessions/*/send-queued", route => route.fulfill({ status: 405, json: { error: "unsupported" } }));
  try {
    await hub.go();
    await expect(page.locator(".composer-hint")).toContainText("Ctrl+Enter 发送排队消息");
    await page.locator(".composer textarea").press("Control+Enter");
    await expect(page.locator(".composer-error")).toContainText("unsupported");
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeEnabled();
    assert.deepEqual(state.interrupts, []);
    assert.deepEqual(state.requests, []);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const kind of ["codex", "claude"]) test(`Ctrl+Enter during ${kind} handoff waits for acknowledgement and sends each prompt once`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0]; Object.assign(session, { kind, status: "running" });
  let pending;
  let queueRequests = 0;
  await page.route("**/api/jobs", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const held = pending;
    const response = await route.fetch();
    const job = await response.json();
    hub.sendJob({ ...job, state: "running", forwardedInput: { uuid: `native-${job.id}`, priority: "later" } });
    held.ready.resolve();
    await held.release.promise;
    await route.fulfill({ response });
  });
  await page.route("**/api/sessions/*/send-queued", async route => {
    queueRequests++;
    for (const job of state.jobs.filter(job => job.forwardedInput?.priority === "later")) {
      hub.sendJob({ ...job, forwardedInput: { ...job.forwardedInput, priority: "now" } });
    }
    await route.fulfill({ status: 204 });
  });
  try {
    await hub.go();
    const input = page.locator(".composer textarea");
    pending = { ready: Promise.withResolvers(), release: Promise.withResolvers() };
    await input.fill("first pending input"); await input.press("Enter");
    await pending.ready.promise;
    await expect(input).toHaveValue("");
    await input.press("Control+Enter");
    await input.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, repeat: true });
    assert.equal(queueRequests, 0);
    assert.equal(state.requests.length, 1);
    pending.release.resolve();
    await expect.poll(() => queueRequests).toBe(1);
    assert.equal(state.requests[0].interrupt, undefined);
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeEnabled();
    await input.press("Control+Enter");
    assert.equal(queueRequests, 1);

    // A later draft shortcut must wait for its predecessor's admission too.
    pending = { ready: Promise.withResolvers(), release: Promise.withResolvers() };
    await input.fill("second pending input"); await input.press("Enter");
    await pending.ready.promise;
    await input.fill("immediate draft after handoff"); await input.press("Control+Enter");
    assert.equal(state.requests.length, 2);
    const lastPending = pending;
    pending = { ready: Promise.withResolvers(), release: Promise.withResolvers() };
    lastPending.release.resolve();
    await pending.ready.promise;
    assert.equal(state.requests.length, 3);
    assert.equal(state.requests[2].prompt, "immediate draft after handoff");
    assert.equal(state.requests[2].interrupt, true);
    pending.release.resolve();
    await expect(input).toHaveValue("");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
    assert.equal(queueRequests, 1);
    assert.deepEqual(state.steers, []);
    assert.deepEqual(hub.errors, []);
  } finally { pending?.release.resolve(); await hub.close(); }
});

const pendingAdmissions = [["codex", "native"], ["claude", "native"], ["claude", "merged"]];
for (const [kind, admission] of pendingAdmissions) for (const timing of ["before", "after"]) test(`empty Ctrl+Enter promotes ${kind} ${admission} admission ${timing} POST acknowledgement`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0]; Object.assign(session, { kind, status: "running" });
  const pending = Promise.withResolvers(), acknowledge = Promise.withResolvers(), admit = Promise.withResolvers();
  const promoted = [];
  const active = { id: "active-leader", kind, sessionId: session.sessionId, state: "running", prompt: "active task", createdAt: new Date().toISOString() };
  state.jobs = [active];
  let submitted;
  await page.route("**/api/jobs", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON();
    state.requests.push(body);
    submitted = { id: "admitting-input", kind, sessionId: session.sessionId, prompt: body.prompt,
      clientRequestId: body.clientRequestId, state: "running", attempts: 1, createdAt: new Date().toISOString(),
      ...(admission === "native" ? { nativeAdmission: { clientId: "admitting-input" } } : { mergedInto: active.id }) };
    // The POST is the only source of admission metadata. No forwardedInput frame arrives.
    state.jobs = [submitted, active];
    pending.resolve();
    await acknowledge.promise;
    await route.fulfill({ status: 201, json: submitted });
  });
  await page.route("**/api/sessions/*/send-queued", async route => {
    promoted.push(route.request().url());
    await admit.promise;
    await route.fulfill({ status: 204 });
  });
  try {
    await hub.go();
    const input = page.locator(".composer textarea");
    await input.fill("pending native follow-up");
    const posted = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await input.press("Enter");
    await pending.promise;
    await expect(input).toHaveValue("");
    if (timing === "before") await input.press("Control+Enter");
    acknowledge.resolve();
    assert.equal((await (await posted).json()).state, "running");
    if (timing === "after") await input.press("Control+Enter");
    await expect.poll(() => promoted.length).toBe(1);
    await input.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, repeat: true });
    await input.press("ArrowUp");
    await expect(input).toHaveValue("");
    await expect(page.locator(".queued-message-status").filter({ hasText: "代理队列中" })).toHaveCount(0);
    assert.equal(submitted.forwardedInput, undefined);
    assert.deepEqual(state.unqueueRequests, []);
    assert.deepEqual(state.interrupts, []);
    assert.equal(state.requests.length, 1);
    assert.equal(state.requests[0].prompt, "pending native follow-up");
    assert.equal(state.requests[0].interrupt, undefined);
    admit.resolve();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeEnabled();
    assert.deepEqual(promoted, [hub.url + `/api/sessions/${encodeURIComponent(session.sessionId)}/send-queued`]);
    assert.equal(new URL(page.url()).hash, `#/s/${encodeURIComponent(session.sessionId)}`);
    assert.deepEqual(hub.errors, []);
  } finally { acknowledge.resolve(); admit.resolve(); await hub.close(); }
});

for (const [kind, admission] of pendingAdmissions) for (const hubQueued of [false, true]) test(`empty Ctrl+Enter during ${kind} ${admission} admission preserves the 405 fallback guard${hubQueued ? " with a Hub queue" : ""}`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0]; Object.assign(session, { kind, status: "running" });
  state.jobs = [{ id: "pending-input", kind, sessionId: session.sessionId, state: "running", prompt: "admission pending", createdAt: new Date().toISOString(),
    ...(admission === "native" ? { nativeAdmission: { clientId: "pending-input" } } : { mergedInto: "active-leader" }) }];
  if (hubQueued) state.jobs.push({ id: "hub-queued-input", kind, sessionId: session.sessionId, state: "queued", prompt: "Hub pending", createdAt: new Date().toISOString() });
  let queuedRequests = 0;
  await page.route("**/api/sessions/*/send-queued", async route => {
    queuedRequests++;
    await route.fulfill({ status: 405, json: { error: "unsupported admission promotion" } });
  });
  try {
    await hub.go();
    const input = page.locator(".composer textarea");
    await expect(page.locator(".composer-hint")).toContainText("Ctrl+Enter 发送排队消息");
    if (!hubQueued) {
      await expect(page.locator(".composer-hint")).not.toContainText("↑");
      await input.press("ArrowUp");
    }
    await input.press("Control+Enter");
    await expect(page.locator(".composer-error")).toContainText("unsupported admission promotion");
    await expect(input).toHaveValue("");
    assert.equal(queuedRequests, 1);
    assert.deepEqual(state.unqueueRequests, []);
    assert.deepEqual(state.interrupts, []);
    assert.deepEqual(state.requests, []);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("identical Codex transcript text keeps a later owned native input available for promotion", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0]; session.status = "running";
  const prompt = "repeat this queued input";
  const at = offset => new Date(Date.now() - 30_000 + offset).toISOString();
  const first = { id: "first-client", kind: "codex", sessionId: session.sessionId, state: "completed", prompt,
    createdAt: at(0), startedAt: at(0), queueOrder: 1,
    forwardedInput: { nativeQueue: true, clientId: "first-client", uuid: "first-queue-id", priority: "now", consumed: true } };
  const pending = { ...first, id: "second-client", state: "running", createdAt: at(1), startedAt: at(1), queueOrder: 2,
    forwardedInput: { nativeQueue: true, clientId: "second-client", uuid: "second-queue-id", priority: "later" } };
  state.jobs = [pending, first];
  hub.event(session.sessionId, { type: "message", role: "user", itemId: "unrelated-transcript-item", text: prompt, ts: at(100) });
  const promoted = [];
  await page.route("**/api/sessions/*/send-queued", async route => {
    promoted.push(pending.id);
    hub.sendJob({ ...pending, forwardedInput: { ...pending.forwardedInput, priority: "now" } });
    await route.fulfill({ status: 204 });
  });
  try {
    await hub.go();
    const input = page.locator(".composer textarea");
    await expect(page.locator(".message-user").filter({ hasText: prompt })).toHaveCount(1);
    await expect(page.locator(".queued-message").filter({ hasText: prompt })).toHaveCount(1);
    await expect(page.locator(".composer-hint")).toContainText("Ctrl+Enter 发送排队消息");
    await input.press("Control+Enter");
    await expect.poll(() => promoted).toEqual([pending.id]);
    await expect(page.locator(".composer-hint")).not.toContainText("Ctrl+Enter 发送排队消息");
    await expect(page.locator(".message-user").filter({ hasText: prompt })).toHaveCount(2);
    assert.deepEqual(state.requests, []);
    assert.deepEqual(state.interrupts, []);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const kind of ["codex", "claude"]) test(`empty ${kind} shortcuts ignore consumed or unconfirmed native input identities and IME repeats`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0]; Object.assign(session, { kind, status: "running" });
  const base = { kind, sessionId: session.sessionId, state: "running", createdAt: new Date().toISOString() };
  state.jobs = [
    { ...base, id: "old", prompt: "legacy forwarded input", forwardedInput: {} },
    { ...base, id: "missing", prompt: "missing native ID", forwardedInput: { priority: "later", ...(kind === "codex" ? { nativeQueue: true, clientId: "missing", uncertain: true } : {}) } },
    { ...base, id: "consumed", prompt: "already consumed", forwardedInput: { priority: "later", uuid: "consumed", consumed: true } },
    { ...base, id: "now", prompt: "already immediate", forwardedInput: { priority: "now", uuid: "now" } },
    { ...base, id: "leader", prompt: "active leader" },
    { ...base, id: "consumed-merged", prompt: "consumed merged follower", mergedInto: "leader", forwardedInput: { consumed: true } },
    { ...base, id: "immediate-merged", prompt: "immediate merged follower", mergedInto: "leader", forwardedInput: { priority: "now" } },
    { ...base, id: "other-session-admission", sessionId: state.sessions[1].sessionId, prompt: "another session", nativeAdmission: { clientId: "other-session-admission" } },
  ];
  if (kind === "codex") hub.event(session.sessionId, { type: "message", role: "user", text: "missing native ID", ts: new Date(Date.parse(base.createdAt) + 1000).toISOString() });
  try {
    await hub.go();
    if (kind === "codex") {
      const uncertain = page.locator(".queued-message").filter({ hasText: "missing native ID" });
      await expect(uncertain).toContainText("等待 Codex 确认");
      await expect(uncertain.getByRole("button")).toHaveCount(0);
    }
    const input = page.locator(".composer textarea");
    await input.press("Control+Enter");
    await input.fill("keep draft");
    for (const event of [
      { key: "Enter", ctrlKey: true, repeat: true },
      { key: "Enter", repeat: true },
      { key: "Enter", ctrlKey: true, isComposing: true },
      { key: "Enter", ctrlKey: true, keyCode: 229 },
    ]) await input.dispatchEvent("keydown", event);
    await expect(input).toHaveValue("keep draft");
    assert.deepEqual(state.requests, []);
    assert.deepEqual(state.interrupts, []);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("Ctrl+Enter falls back on an older hub only while the message is still queued", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const session = state.sessions[0];
  session.status = "running";
  const queued = { id: "queued", kind: session.kind, sessionId: session.sessionId, prompt: "already queued", state: "queued", createdAt: new Date().toISOString() };
  hub.sendJob(queued);
  let queueDrained = false;
  await page.route("**/api/sessions/*/send-queued", async route => {
    if (queueDrained) hub.sendJob({ ...queued, state: "running" });
    await route.fulfill({ status: 405, json: { error: "read-only API" } });
  });
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await expect(page.locator(".queued-message-prompt")).toHaveText(queued.prompt);
    await input.press("Control+Enter");
    await expect.poll(() => state.interrupts).toEqual([`/api/sessions/${encodeURIComponent(session.sessionId)}/interrupt`]);
    await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
    await expect(page.locator(".composer-error")).toHaveCount(0);

    queueDrained = true;
    hub.update({ status: "running" });
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeEnabled();
    const statusCheck = page.waitForResponse(response => response.url().endsWith("/api/jobs/queued"));
    await input.press("Control+Enter");
    assert.equal((await (await statusCheck).json()).state, "running");
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeEnabled();
    assert.equal(state.interrupts.length, 1);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("Enter clears the submitted draft before the response and preserves later edits across routes", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  let pending = { ready: Promise.withResolvers(), release: Promise.withResolvers() };
  await page.route("**/api/jobs", async route => {
    const held = pending;
    const response = await route.fetch();
    held.ready.resolve();
    await held.release.promise;
    await route.fulfill({ response });
  });
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await input.fill("submitted message"); await input.press("Enter");
    await pending.ready.promise;
    await expect(input).toHaveValue("");
    await input.fill("next draft");
    await page.locator('[data-session="local:codex:remote"]').click();
    await input.fill("other session draft");
    pending.release.resolve();
    await page.locator('[data-session="local:codex:one"]').click();
    await expect(input).toHaveValue("next draft");
    await page.reload();
    await expect(input).toHaveValue("next draft");

    pending = { ready: Promise.withResolvers(), release: Promise.withResolvers() };
    state.failure = { status: 503, body: { error: "send failed" } };
    await input.fill("unsent message"); await input.press("Enter");
    await pending.ready.promise;
    await expect(input).toHaveValue("");
    await input.fill("edits during request");
    pending.release.resolve();
    await expect(page.locator(".composer-error")).toContainText("send failed");
    await expect(input).toHaveValue("unsent message\nedits during request");
    assert.deepEqual(hub.errors, []);
  } finally { pending.release.resolve(); await hub.close(); }
});

for (const busy of [false, true]) test(`follow-up stays continuous through ${busy ? "queue and delivery" : "idle delivery"} across animation frames`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const release = Promise.withResolvers();
  state.sessions[0].status = busy ? "running" : "idle";
  state.responseFirst = !busy;
  if (busy) state.jobResponse = release.promise;
  else state.jobFrame = release.promise;
  const id = state.sessions[0].sessionId;
  const prompt = "after the last turn\na second line";
  const previous = "Previous last message";
  for (let i = 0; i < 24; i++) hub.event(id, { type: "message", role: "assistant", text: `History ${i}` });
  hub.event(id, { type: "message", role: "assistant", text: previous });
  try {
    await hub.go();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    if (busy) await page.evaluate(() => Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true }));
    const input = page.locator(".composer textarea");
    await expect(page.getByText(previous, { exact: true })).toBeVisible();
    await input.fill(prompt);
    const row = page.locator(".message-user .message-text").filter({ hasText: "after the last turn" });
    const queued = page.locator(".queued-message-prompt");
    await page.evaluate(({ prompt, previous }) => {
      const ids = new WeakMap();
      let sequence = 0, seen = false;
      window.sendFrames = [];
      function frame() {
        const scroll = document.querySelector(".timeline-scroll");
        const old = [...scroll.querySelectorAll(".message-main")].find(el => el.textContent === previous);
        const matches = [...document.querySelectorAll(".message-user .message-text, .queued-message-prompt")].filter(el => el.textContent === prompt);
        const [element] = matches;
        if (element && !ids.has(element)) ids.set(element, ++sequence);
        if (element || !document.querySelector(".composer textarea").value) seen = true;
        if (seen) window.sendFrames.push({
          count: matches.length, id: ids.get(element), queue: element?.matches(".queued-message-prompt"),
          previousTop: old?.getBoundingClientRect().top, top: element?.getBoundingClientRect().top,
          scroll: scroll.scrollTop, bottom: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
        });
        if (!window.stopSendFrames) requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    }, { prompt, previous });
    await input.press("Enter");
    await expect(busy ? queued : row).toHaveCount(1);
    if (busy) await expect(queued).toBeInViewport();
    await expect(input).toHaveValue("");
    await page.waitForFunction(() => window.sendFrames.length >= 4);
    release.resolve();
    await expect.poll(() => state.jobs.length).toBe(1);
    await page.waitForFunction(() => window.sendFrames.length >= 8);
    if (busy) await expect(queued).toHaveCount(1);
    hub.sendJob({ ...state.jobs[0], state: "running" });
    await expect(row).toHaveCount(1);
    if (busy) await expect(queued).toHaveCount(0);
    await page.waitForFunction(() => window.sendFrames.filter(f => !f.queue).length >= 4);
    hub.update({ status: "idle" });
    hub.sendJob({ ...state.jobs[0], state: "completed" });
    const count = await page.evaluate(() => window.sendFrames.length);
    await page.waitForFunction(n => window.sendFrames.length >= n + 4, count);
    hub.event(id, { type: "message", role: "user", itemId: "confirmed", text: prompt });
    const deliveredAt = await page.evaluate(() => window.sendFrames.length);
    await page.waitForFunction(n => window.sendFrames.length >= n + 6, deliveredAt);
    const frames = await page.evaluate(() => { window.stopSendFrames = true; return window.sendFrames; });
    assert.ok(frames.every(frame => frame.count === 1 && Math.abs(frame.bottom) <= 1), JSON.stringify(frames));
    const timeline = frames.filter(frame => !frame.queue);
    assert.equal(new Set(timeline.map(frame => frame.id)).size, 1);
    const queueFrames = frames.filter(frame => frame.queue);
    assert.equal(new Set(queueFrames.map(frame => frame.id)).size, busy ? 1 : 0);
    for (const phase of [timeline, queueFrames]) {
      for (const frame of phase) {
        assert.ok(Math.abs(frame.previousTop + frame.scroll - phase[0].previousTop - phase[0].scroll) <= 1);
        if (!frame.queue) assert.ok(Math.abs(frame.top + frame.scroll - phase[0].top - phase[0].scroll) <= 1);
        else assert.ok(Math.abs(frame.top - phase[0].top) <= 1);
      }
    }
    assert.deepEqual(hub.errors, []);
  } finally { release.resolve(); await hub.close(); }
});

for (const attachment of ["typed path", "file token", "file token only", "legacy file token only", "typed and attached path", "Claude typed and attached path"]) test(`file mentions keep the user bubble through delivery (${attachment})`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const imageRequests = [];
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/files/image") imageRequests.push(request.url()); });
  const release = Promise.withResolvers();
  state.responseFirst = true;
  state.jobFrame = release.promise;
  const claude = attachment.startsWith("Claude");
  if (claude) state.sessions[0].kind = "claude";
  const id = state.sessions[0].sessionId;
  const file = { name: "main.ts", path: "D:/work/composer/src/main.ts" };
  const prompt = attachment === "typed path" ? `Inspect @${file.path}` : attachment.includes("typed and attached") ? `@${file.path}` : attachment.includes("only") ? "" : "Inspect the attached file";
  hub.event(id, { type: "message", role: "assistant", text: "Previous answer" });
  try {
    await hub.go();
    const input = page.locator(".composer textarea");
    if (attachment !== "typed path") {
      await input.fill("@src/ma");
      await page.getByRole("listbox").getByRole("option").first().waitFor();
      await input.press("Tab");
      await expect(page.locator(".attachment-name")).toHaveText("src/main.ts");
    }
    await input.fill(prompt);
    await input.press("Escape");
    await input.press("Control+Enter");
    const bubble = page.locator(".timeline-scroll .message-user");
    await expect(bubble).toHaveCount(1);
    await expect(bubble.locator(".message-main")).toBeVisible();
    await expect(bubble.locator(".message-text")).toHaveText(prompt);
    if (attachment !== "typed path") await expect(bubble.locator(".message-file")).toHaveText(file.name);
    await expect(bubble.locator(".message-images")).toHaveCount(0);
    await bubble.evaluate(element => { window.fileMentionBubble = element; });
    release.resolve();
    await expect.poll(() => state.jobs.length).toBe(1);
    hub.sendJob({ ...state.jobs[0], state: "running" });
    const legacy = attachment.startsWith("legacy");
    hub.event(id, { type: "message", role: "user", itemId: "confirmed-file-mention", ts: new Date().toISOString(),
      text: legacy ? `@${file.path}` : claude ? `${prompt}\n@${file.path}` : prompt,
      ...(attachment !== "typed path" && !legacy ? { files: [file] } : {}) });
    hub.update({ status: "idle" });
    hub.sendJob({ ...state.jobs[0], state: "completed" });
    await page.waitForTimeout(350);
    await expect(bubble).toHaveCount(1);
    await expect(bubble.locator(".message-main")).toBeVisible();
    await expect(bubble.locator(".message-text")).toHaveText(legacy ? `@${file.path}` : prompt);
    await expect(bubble.locator(".message-images")).toHaveCount(0);
    assert.deepEqual(imageRequests, []);
    await expect.poll(() => bubble.evaluateAll(elements => elements.length === 1 && elements[0] === window.fileMentionBubble)).toBe(true);
    assert.deepEqual(hub.errors, []);
  } finally { release.resolve(); await hub.close(); }
});

test("attachment-only follow-up keeps its echo until the transcript contains visible content", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const id = state.sessions[0].sessionId;
  const file = { name: "main.ts", path: "D:/work/composer/src/main.ts" };
  try {
    await hub.go();
    const input = page.locator(".composer textarea");
    await input.fill("@src/ma");
    await page.getByRole("listbox").getByRole("option").first().waitFor();
    await input.press("Tab");
    await input.press("Control+Enter");
    const bubble = page.locator(".timeline-scroll .message-user");
    await expect(bubble.locator(".message-file")).toHaveText(file.name);
    await expect.poll(() => state.jobs.length).toBe(1);
    hub.sendJob({ ...state.jobs[0], state: "running" });
    hub.event(id, { type: "message", role: "user", itemId: "file-stream", text: "", ts: new Date().toISOString() });
    await page.waitForTimeout(100);
    await expect(bubble.locator(".message-file")).toHaveText(file.name);
    hub.event(id, { type: "message", role: "user", itemId: "file-stream", text: "", files: [file], ts: new Date().toISOString() });
    hub.sendJob({ ...state.jobs[0], state: "completed" });
    await page.waitForTimeout(350);
    await expect(bubble).toHaveCount(1);
    await expect(bubble.locator(".message-file")).toHaveText(file.name);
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
    await expect(page.locator(".session-header .session-tab.selected .tab-title")).toHaveText("Changed after the other job failed");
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
    await expect(toolbar.locator(".composer-hint")).toHaveText("Enter 发送 · Ctrl+Enter 直接发送 · Shift+Enter 换行");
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

test("slash Tab completes text while Enter executes, with tokens, IME and native undo preserved", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    const options = page.getByRole("listbox").getByRole("option");
    await input.fill("/c"); await options.first().waitFor();
    assert.equal(await options.count(), 3);
    assert.equal(await page.locator(".slash-match").count(), 3);
    await input.press("ArrowDown");
    await expect(page.getByRole("listbox").getByRole("option", { selected: true })).toContainText("coding");
    await input.press("Tab");
    await page.locator(".attachment-name", { hasText: "coding" }).waitFor();
    await expect(input).toHaveValue(""); await expect(input).toBeFocused();
    assert.equal(state.requests.length, 0);
    await input.press("Backspace"); await expect(page.locator(".attachment")).toHaveCount(0);
    await input.fill("$co"); await options.first().waitFor();
    await input.press("Enter"); await page.getByRole("button", { name: "移除 coding", exact: true }).focus();
    await page.keyboard.press("Delete"); await expect(page.locator(".attachment")).toHaveCount(0);
    await input.fill("native undo"); await input.press("End"); await input.type("!"); await input.press("Control+z");
    await expect(input).toHaveValue("native undo"); await input.press("Control+y"); await expect(input).toHaveValue("native undo!");
    await input.fill("/"); await input.dispatchEvent("compositionstart");
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    assert.equal(state.actions.length, 0); assert.equal(state.requests.length, 0);
    await input.dispatchEvent("compositionend");
    for (const [query, command] of [["cmp", "compact"], ["model", "model"], ["permission", "permission"], ["new", "new"], ["check", "check"]]) {
      const before = page.url();
      await input.fill(`/${query}`); await options.first().waitFor(); await input.press("Tab");
      await expect(input).toHaveValue(`/${command} `);
      await expect(input).toBeFocused();
      await expect(page.getByRole("listbox")).toHaveCount(0);
      await expect(page.getByRole("menu")).toHaveCount(0);
      assert.equal(page.url(), before);
      assert.equal(state.actions.length, 0); assert.equal(state.requests.length, 0);
    }
    await input.press("Enter"); await expect(input).toHaveValue("");
    assert.equal(state.requests[0].prompt, "/check ");
    for (const [command, label] of [["model", "模型"], ["permission", "权限"]]) {
      await input.fill(`/${command}`); await expect(page.locator(".composer-send[type=submit]")).toBeEnabled(); await input.click();
      await options.first().waitFor(); await input.press("Tab"); await input.press("Enter");
      const menu = page.getByRole("menu", { name: label, exact: true });
      await menu.waitFor(); await page.keyboard.press("Escape"); await menu.waitFor({ state: "detached" });
    }
    await input.fill("/compact"); await options.first().waitFor(); await input.press("Enter");
    await expect(page.locator(".composer-action-status")).toHaveText("上下文压缩已排队");
    assert.equal(state.requests[1].prompt, "/compact ");
    await input.fill("/rename"); await options.first().waitFor();
    page.once("dialog", dialog => dialog.accept("Renamed title")); await input.press("Enter");
    await expect(input).toHaveValue(""); assert.equal(state.requests[2].prompt, "/rename Renamed title");
    await input.fill("/new"); await options.first().waitFor(); await input.press("Tab"); await input.press("Enter");
    await page.waitForURL("**#/new?**");
    assert.deepEqual(state.actions, []); assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("sub-agent routing and payload survive timeline compaction and older-page replay", () => {
  const base = { sessionId: "local:codex:parent", ts: "2026-12-04T00:00:00Z" };
  const message = { ...base, seq: 1, type: "subagent_message", itemId: "worker", sender: "/root/worker", recipient: "/root", messageType: "FINAL_ANSWER", text: "Worker result" };
  let timeline = applyEvents(emptyTimeline(), [message]);
  timeline = applyEvents(timeline, Array.from({ length: 5001 }, (_, index) => ({ ...base, seq: index + 2, type: "message_delta", itemId: "main", text: "x" })));
  timeline = applyEvents(timeline, [{ ...base, seq: 0, type: "message", role: "user", text: "Earlier prompt" }], "older");
  const block = timeline.blocks.find(block => block.key === "m:worker");
  assert.equal(block.k, "subagent_message");
  assert.equal(block.sender, message.sender); assert.equal(block.recipient, message.recipient);
  assert.equal(block.messageType, message.messageType); assert.equal(block.text, message.text);
});

test("a second-line slash token completes in place and stays on screen at 390px", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    await page.setViewportSize({ width: 390, height: 770 });
    const value = "First line\n/comp tail\nThird line";
    for (const location of [`${hub.url}/#/new?cwd=D%3A%2Fwork%2Fcomposer&kind=codex`, `${hub.url}/#/s/local%3Acodex%3Aone`]) {
      await page.goto(location);
      const input = page.locator(".composer textarea");
      await input.fill(value);
      await input.evaluate(element => element.setSelectionRange(14, 14));
      await input.dispatchEvent("click");
      const popup = page.getByRole("listbox");
      const compact = popup.getByRole("option").filter({ hasText: "compact" });
      await compact.waitFor();
      const bounds = await popup.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390 && bounds.y >= 0 && bounds.y + bounds.height <= 770);
      await compact.click();
      await expect(input).toHaveValue("First line\n/compact tail\nThird line");
      assert.equal(await input.evaluate(element => element.selectionStart), 19);
      assert.equal(state.requests.length, 0);
      for (const path of ["https://example.test/path", "D:/work/composer", "/usr/local/bin"]) {
        await input.fill(`First line\n${path}`);
        await expect(popup).toHaveCount(0);
      }
    }
    const input = page.locator(".composer textarea");
    await input.fill("First line\n/compact");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => state.requests.length).toBe(1);
    assert.equal(state.requests[0].prompt, "First line\n/compact");
    assert.deepEqual(state.actions, []);
  } finally { await hub.close(); }
});

test("busy session commands queue from the menu or text and support recall, edit, deletion and Ctrl+Enter", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.sessions[0].status = "running";
  try {
    await hub.go();
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    const notice = page.locator(".composer-action-status");
    await input.fill("/compact"); await page.getByRole("option", { name: /compact/ }).waitFor(); await input.press("Enter");
    await expect(notice).toHaveText("上下文压缩已排队");
    await expect(page.locator(".queued-message-prompt")).toHaveText("/compact");
    assert.equal(state.requests[0].interrupt, undefined);
    await input.press("ArrowUp"); await expect(input).toHaveValue("/compact ");
    assert.deepEqual(state.unqueueRequests, ["job-1"]);
    await input.fill("/review check the current changes"); await input.press("Enter");
    await expect(page.locator(".queued-message-prompt")).toHaveText("/review check the current changes");
    const row = page.locator(".queued-message");
    await row.getByRole("button", { name: "编辑", exact: true }).click();
    const editor = row.getByRole("textbox", { name: "编辑排队消息", exact: true });
    await editor.fill("/rename Edited title"); await editor.press("Enter");
    await expect(page.locator(".queued-message-prompt")).toHaveText("/rename Edited title");
    await row.getByRole("button", { name: "删除", exact: true }).click();
    await expect(page.locator(".queued-message")).toHaveCount(0);
    await input.dispatchEvent("compositionstart"); await input.fill("/compact ");
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    assert.equal(state.requests.length, 2);
    await input.dispatchEvent("compositionend"); await input.press("ArrowLeft"); await input.press("Enter");
    await expect(notice).toHaveText("上下文压缩已排队");
    hub.sendJob({ ...state.jobs[0], state: "running", startedAt: new Date().toISOString() }); await expect(page.locator(".compaction-row")).toContainText("正在压缩上下文…");
    await expect(notice).toHaveCount(0);
    hub.sendJob({ ...state.jobs[0], state: "completed", endedAt: new Date().toISOString() }); await expect(page.locator(".compaction-row")).toContainText("上下文已压缩");
    await input.fill("/undo"); await page.getByRole("option", { name: /undo/ }).waitFor(); await input.press("Control+Enter");
    await expect(input).toHaveValue(""); assert.equal(state.requests.at(-1).interrupt, true);
    hub.sendJob({ ...state.jobs[0], state: "failed", error: "synthetic Codex RPC failure" });
    await expect(page.locator(".composer-error")).toHaveText("synthetic Codex RPC failure");
    assert.deepEqual(state.actions, []); assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("compaction summaries render only in their dropdown and old jobs stay out of the latest position", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const id = state.sessions[0].sessionId;
  const now = Date.now();
  const at = seconds => new Date(now + seconds * 1000).toISOString();
  const summary = "## Task and user expectations\n\nPreserve the active task and recorded progress.";
  const preamble = "Another language model started to solve this problem and produced a summary of its thinking process. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:\n";
  state.jobs = [-100, -50].map(seconds => ({ id: `old-${seconds}`, sessionId: id, kind: "codex", action: "compact", prompt: "/compact", state: "completed",
    createdAt: at(seconds), startedAt: at(seconds), endedAt: at(seconds + 5) }));
  hub.event(id, { type: "message", role: "user", text: "Continue the task", ts: at(-20) });
  hub.event(id, { type: "tool_call", name: "context_compaction", callId: "compact", compaction: {}, ts: at(-10) });
  hub.event(id, { type: "message", role: "assistant", itemId: "summary-copy", text: summary, ts: at(-9) });
  hub.event(id, { type: "tool_call_update", callId: "compact", status: "completed", compaction: { summary: preamble + summary }, ts: at(-8) });
  hub.event(id, { type: "message", role: "assistant", text: "Work resumed after compaction", ts: at(-5) });
  try {
    for (let visit = 0; visit < 2; visit++) {
      await hub.go();
      await expect(page.locator(".compaction-row")).toHaveCount(1);
      await expect(page.getByText("Work resumed after compaction", { exact: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Task and user expectations", exact: true })).toHaveCount(0);
      const toggle = page.locator(".compaction-row button");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await toggle.click();
      await expect(page.locator(".compaction-summary").getByRole("heading", { name: "Task and user expectations", exact: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Task and user expectations", exact: true })).toHaveCount(1);
      await toggle.click();
      await expect(page.getByRole("heading", { name: "Task and user expectations", exact: true })).toHaveCount(0);
      const order = await page.locator(".timeline-block").evaluateAll(elements => elements.map(element => element.textContent));
      assert.ok(order.findIndex(text => text.includes("上下文已压缩")) < order.findIndex(text => text.includes("Work resumed after compaction")));
    }
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const language of ["zh", "en"]) test(`native Hook feedback is visible in compact and default timelines with live updates and replay (${language})`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const id = state.sessions[0].sessionId;
  const label = language === "zh" ? "Hook 反馈" : "Hook feedback";
  const historyText = "Native command response\nResult supplied by the installed hook.";
  const liveText = "Another native response\nThe hook selected its own wording.";
  hub.event(id, { type: "tool_call", callId: "before-hook", name: "Read" });
  hub.event(id, { type: "message", role: "system", itemId: "hook:history-native", text: historyText });
  hub.event(id, { type: "tool_call", callId: "after-hook", name: "Read" });
  hub.event(id, { type: "message", role: "system", itemId: "ordinary", text: "Ordinary system notice" });
  hub.event(id, { type: "message", role: "system", itemId: "hook:injected-native", text: "Injected context stays collapsed", injected: { kind: "other", label: "Context" } });
  try {
    await page.addInitScript(language => {
      localStorage.setItem("hub.language", JSON.stringify(language));
      localStorage.setItem("hub.activityDetail", JSON.stringify("compact"));
      localStorage.setItem("hub.showInjected", "false");
    }, language);
    await hub.go();
    const feedback = page.getByRole("article", { name: label, exact: true });
    await expect(feedback).toHaveCount(1);
    await expect(feedback.locator(".message-text")).toHaveText(historyText);
    await expect(feedback.locator(".message-text")).toBeVisible();
    await expect(page.getByText("Ordinary system notice", { exact: true })).toBeVisible();
    await expect(page.getByText("Injected context stays collapsed", { exact: true })).not.toBeVisible();
    hub.event(id, { type: "message", role: "system", itemId: "hook:live-native", text: liveText });
    await expect(feedback).toHaveCount(2);
    await expect(feedback.filter({ hasText: liveText }).locator(".message-text")).toBeVisible();
    hub.event(id, { type: "message", role: "system", itemId: "hook:live-native", text: liveText });
    await expect(feedback).toHaveCount(2);
    for (const detail of ["standard", "detailed", "compact"]) {
      await page.evaluate(detail => {
        localStorage.setItem("hub.activityDetail", JSON.stringify(detail));
        window.dispatchEvent(new StorageEvent("storage", { key: "hub.activityDetail" }));
      }, detail);
      await expect(feedback).toHaveCount(2);
      await expect(feedback.filter({ hasText: historyText }).locator(".message-text")).toBeVisible();
      await expect(feedback.filter({ hasText: liveText }).locator(".message-text")).toBeVisible();
    }
    await page.reload();
    await expect(feedback).toHaveCount(2);
    await expect(feedback.filter({ hasText: liveText }).locator(".message-text")).toHaveText(liveText);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("sub-agent messages render routing and payload separately from main replies and survive replay", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const sessionId = state.sessions[0].sessionId;
  hub.event(sessionId, { type: "message", role: "assistant", text: "Main agent reply" });
  hub.event(sessionId, { type: "subagent_message", sender: "/root/worker", recipient: "/root", messageType: "MESSAGE", text: "Worker payload" });
  hub.event(sessionId, { type: "subagent_message", sender: "/root/reviewer", recipient: "/root", messageType: "FINAL_ANSWER", text: "Review payload" });
  hub.event(sessionId, { type: "subagent_message", sender: "/root", recipient: "/root/slash_commands", messageType: "NEW_TASK", text: "", encrypted: true });
  hub.event(sessionId, { type: "message", role: "user", injected: { kind: "skill", label: "Skill content" }, text: "Full skill content" });
  hub.event(sessionId, { type: "message", role: "user", injected: { kind: "environment", label: "Injected context" }, text: "Full injected context" });
  hub.event(sessionId, { type: "status_changed", status: "error", marker: "error", error: "Actionable failure" });
  try {
    await hub.go();
    const select = page.locator(".activity-detail-quick");
    const rows = page.locator(".subagent-message");
    await expect(rows).toHaveCount(3);
    await expect(rows.first().locator(".markdown")).toBeHidden();
    await expect(page.locator("details.injected")).toHaveCount(2);
    await select.selectOption("compact");
    await expect(rows).toHaveCount(0);
    await expect(page.locator("details.injected")).toHaveCount(0);
    await page.locator(".tool-group > summary").click();
    await expect(page.locator(".tool-group details.injected")).toHaveCount(2);
    await page.locator(".tool-group > summary").click();
    await expect(page.locator(".status-error-card")).toContainText("Actionable failure");
    await select.selectOption("detailed");
    await expect(rows.first()).toContainText("Worker payload");
    await expect(rows.nth(1)).toContainText("Review payload");
    await expect(rows.nth(2).locator(".subagent-message-heading")).toContainText("root → root/slash_commands · NEW_TASK");
    await expect(rows.nth(2).locator("p, pre, .message-meta")).toHaveCount(0);
    await expect(rows.nth(2).locator("small")).toBeVisible();
    await expect(page.getByText("Full skill content", { exact: true })).toBeHidden();
    await expect(page.getByText("Full injected context", { exact: true })).toBeHidden();
    await expect(rows.first().locator(".markdown")).toBeHidden();
    await rows.first().locator("summary").click();
    await expect(rows.first().locator(".markdown")).toBeVisible();
    await rows.first().locator("summary").click();
    await expect(rows.first().locator(".markdown")).toBeHidden();
    await expect(page.locator(".message-assistant")).toHaveCount(1);
    await expect(page.locator(".message-assistant")).toContainText("Main agent reply");
    await page.reload();
    await expect(rows).toHaveCount(3);
    assert.equal(state.sessions[0].title, "Existing conversation");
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
    await input.fill("@src/ma"); await page.getByRole("listbox").getByRole("option").first().waitFor(); await input.press("Tab");
    await page.locator(".attachment-name", { hasText: "src/main.ts" }).waitFor();
    await input.fill("@D:\\outside\\report.txt"); await page.getByRole("listbox").getByRole("option").first().waitFor();
    assert.match(await page.getByRole("listbox").getByRole("option").innerText(), /外部/);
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
    const panel = await viewer.boundingBox(), screen = page.viewportSize();
    assert.ok(panel.width <= screen.width * 0.8 && panel.height <= screen.height * 0.8, `viewer is ${panel.width}x${panel.height}`);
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
    // The echo stays after loading ends and gives way to the recorded prompt.
    const timeline = page.locator(".timeline-scroll");
    await expect(timeline).toHaveAttribute("aria-busy", "false");
    await expect(timeline.locator(".message-user")).toHaveCount(1);
    await expect(timeline.locator(".empty-state")).toHaveCount(0);
    hub.event("local:codex:image-created", { type: "message", role: "user", text: "Recorded prompt" });
    await timeline.getByText("Recorded prompt", { exact: true }).waitFor();
    await expect(timeline.locator(".message-user")).toHaveCount(1);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("new conversation follows the selected peer from both sidebar buttons", { timeout: 30000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.sessions[1].cwd = "E:/remote/project";
  try {
    await hub.go();
    await page.locator(".machine-tabs").getByRole("button", { name: "peer", exact: true }).click({ timeout: 5000 });
    await page.locator(".sidebar-heading .segmented").getByRole("button", { name: "全部", exact: true }).click();
    const directoryButton = page.getByRole("button", { name: "在此目录新建对话 · E:/remote/project · peer", exact: true });
    await expect(directoryButton).toHaveCSS("opacity", "1");
    await directoryButton.click();
    await page.waitForURL("**#/new?cwd=E%3A%2Fremote%2Fproject&kind=codex&machine=peer");
    await page.getByRole("button", { name: "新建对话", exact: true }).click();
    await expect(page.locator(".new-conversation .machine-badge")).toHaveText("peer");

    await page.route("**/api/peer-conversation/paths/list?machine=peer", route => route.fulfill({ status: 404, json: { error: "Not found" } }));
    await page.route("**/api/peer-conversation/paths/stat?machine=peer", async route => {
      assert.deepEqual(route.request().postDataJSON(), { path: "E:/manual/path", cwd: "E:/remote/project" });
      await route.fulfill({ status: 200, json: { exists: true, kind: "dir", absolute: "E:/manual/path", outsideCwd: true } });
    });
    await page.getByRole("button", { name: "选择目录", exact: true }).click();
    const directoryDialog = page.getByRole("dialog", { name: "选择目录", exact: true });
    await expect(directoryDialog.locator(".directory-error")).toBeVisible();
    await page.getByLabel("目录路径", { exact: true }).fill("E:/manual/path");
    await page.getByRole("button", { name: "使用此目录", exact: true }).click();
    await page.waitForURL("**#/new?cwd=E%3A%2Fmanual%2Fpath&kind=codex&machine=peer");

    await page.route("**/api/peer-conversation/jobs?machine=peer", async route => {
      const id = "peer:job:created";
      const sessionId = "peer:codex:created";
      const body = route.request().postDataJSON();
      assert.deepEqual(body, { kind: "codex", cwd: "E:/manual/path", prompt: "Run remotely" });
      const created = hub.session("created", "Remote session", { machine: "peer", cwd: body.cwd, sessionId, status: "running" });
      state.sessions.push(created);
      hub.broadcast("session", created);
      await route.fulfill({ status: 201, json: { id, sessionId, ...body, state: "running", createdAt: new Date().toISOString() } });
    });
    const prompt = page.getByRole("textbox", { name: "任务内容", exact: true });
    await prompt.fill("Run remotely");
    await prompt.press("Enter");
    await page.waitForURL(`**#/s/${encodeURIComponent("peer:codex:created")}`, { timeout: 5000 });
    assert.deepEqual(state.requests, []);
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
    await expect(page.locator(".new-conversation-header")).toHaveCount(0);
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
    // The menu sits over the textarea next to its chip, so press near the far edge.
    await prompt.click({ position: { x: (await prompt.boundingBox()).width - 4, y: 4 } });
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
    await followUp.press("Enter");
    await expect(page.locator(".queued-message-prompt")).toHaveText("editable while running");
    assert.equal(state.requests.at(-1).sessionId, created.sessionId);
    await page.getByRole("button", { name: "权限 · 受控", exact: true }).click();
    await page.getByText("下一轮生效", { exact: true }).waitFor(); await page.keyboard.press("Escape");
    const interrupted = page.waitForResponse(response => response.url().endsWith("/interrupt"));
    await page.getByRole("button", { name: "停止", exact: true }).click(); await interrupted;
    assert.equal(state.interrupts.length, 1);
    await page.getByRole("button", { name: "新建对话", exact: true }).click();
    await page.getByRole("button", { name: "代理", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Claude", exact: true }).click();
    // The picked agent survives leaving the page before anything is sent.
    await page.locator('[data-session="local:codex:one"]').click();
    await page.getByRole("button", { name: "新建对话", exact: true }).click();
    await page.waitForURL("**#/new?**kind=claude");
    assert.equal(await page.locator('.composer-toolbar .composer-chip[aria-label="代理"]').evaluate(element => element.lastChild?.textContent?.trim()), "Claude");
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
    const dialog = page.getByRole("dialog", { name: "选择目录", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".directory-current-path")).toHaveText("D:/work/composer");
    assert.deepEqual(state.directoryRequests.at(-1), { path: "D:/work/composer" });
    await expect(dialog.getByRole("button", { name: "D:/", exact: true })).toBeVisible();
    const src = dialog.locator(".directory-folder").first(); await src.focus(); await src.press("Enter");
    await expect(dialog.locator(".directory-current-path")).toHaveText("D:/work/composer/src");
    await expect(dialog.locator(".directory-folder")).toHaveCount(40);
    await dialog.getByRole("button", { name: "上一级", exact: true }).click();
    await expect(dialog.locator(".directory-current-path")).toHaveText("D:/work/composer");
    const address = dialog.getByLabel("目录路径", { exact: true });
    await address.fill("D:/work/composer/src"); await address.press("Enter");
    await expect(dialog.locator(".directory-current-path")).toHaveText("D:/work/composer/src");
    hub.update({ title: "Updated while browsing" });
    await dialog.getByRole("heading", { name: "选择目录" }).click();
    await expect(dialog).toBeVisible();
    const list = dialog.locator(".directory-list");
    assert.ok(await list.evaluate(element => element.scrollHeight > element.clientHeight));
    const footerY = await dialog.locator(".directory-dialog-footer").evaluate(element => element.getBoundingClientRect().y);
    await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
    assert.equal(await dialog.locator(".directory-dialog-footer").evaluate(element => element.getBoundingClientRect().y), footerY);
    await list.evaluate(element => { element.scrollTop = 0; });
    await captureReview(page, "directory-dialog");
    await address.hover(); await page.mouse.down(); await page.mouse.move(2, 2); await page.mouse.up();
    await expect(dialog).toBeVisible();
    await page.mouse.click(2, 2);
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "选择目录", exact: true }).click();
    const reopenedDialog = page.getByRole("dialog", { name: "选择目录", exact: true });
    await expect(reopenedDialog.locator(".directory-current-path")).toHaveText("D:/work/composer");
    await expect(reopenedDialog.getByRole("button", { name: "D:/", exact: true })).toBeVisible();
    await page.route("**/api/paths/list", route => route.fulfill({ status: 403, json: { error: "temporary access change" } }));
    await reopenedDialog.getByRole("button", { name: "D:/", exact: true }).click();
    await expect(reopenedDialog).toBeVisible();
    await expect(page.getByRole("button", { name: "选择目录", exact: true })).toHaveCount(0);
    await page.unroute("**/api/paths/list");
    await reopenedDialog.getByRole("button", { name: "上一级", exact: true }).click();
    await expect(reopenedDialog.locator(".directory-current-path")).toHaveText("D:/work");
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
    const cancelledTail = page.waitForEvent("requestfailed", request => new URL(request.url()).searchParams.has("tail"));
    await page.locator('[data-session="local:codex:terminal"]').click();
    await cancelledTail;
    await page.locator(".session-header .session-tab.selected .tab-title", { hasText: "Terminal conversation" }).waitFor();
    await page.locator('[data-session="local:codex:one"]').click();
    await page.getByText("Initial reply", { exact: true }).waitFor();
    hub.event(id, { type: "message_delta", itemId: "reply", text: " with new text" });
    await page.getByText("Initial reply with new text", { exact: true }).waitFor();
    await oldTail.fulfill({ json: { items: oldEvents, nextCursor: 1, hasMore: false } });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.getByText("Initial reply with new text", { exact: true }).count(), 1);

    const oldSessions = structuredClone(state.sessions);
    let holdSnapshot;
    const snapshotStarted = new Promise(resolve => { holdSnapshot = resolve; });
    await page.route("**/api/sessions", route => { holdSnapshot(route); });
    await page.evaluate(() => { dispatchEvent(new Event("offline")); dispatchEvent(new Event("online")); });
    const snapshot = await snapshotStarted;
    hub.update({ terminal: { state: "unknown" }, controlSettings: { sandbox: "read-only", approvalPolicy: "on-request" } });
    await page.getByText("无法确认是否有 Codex 进程仍在使用此会话", { exact: true }).waitFor();
    const lateSnapshot = page.waitForResponse(response => new URL(response.url()).pathname === "/api/sessions");
    await snapshot.fulfill({ json: oldSessions }); await lateSnapshot;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.getByText("无法确认是否有 Codex 进程仍在使用此会话", { exact: true }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "权限 · 只读", exact: true }).count(), 1);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("Enter confirms terminal use while Ctrl+Enter resumes directly and terminal errors retain drafts", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    await hub.go("terminal");
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await page.getByText("终端仍打开着此会话（PID 24784 · 空闲）", { exact: true }).waitFor();
    await input.fill("terminal prompt"); await input.press("Enter");
    const dialog = page.getByRole("dialog", { name: "终端仍打开着此会话", exact: true });
    await dialog.waitFor(); assert.equal(state.requests.length, 0);
    assert.equal(await dialog.getByRole("button", { name: "取消", exact: true }).evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("Escape"); assert.equal(await input.inputValue(), "terminal prompt");
    state.failure = { status: 503, body: { error: "recovering" } };
    await input.press("Control+Enter");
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
    await input.press("Control+Enter");
    await page.locator(".composer-error", { hasText: "会话忙碌或无法控制" }).waitFor(); assert.equal(await input.inputValue(), "metadata was stale");
    await hub.go(); hub.update({ terminal: { state: "unknown" } }); await page.getByText("无法确认是否有 Codex 进程仍在使用此会话", { exact: true }).waitFor();
    hub.update({ terminal: { state: "closed" } }); await page.locator(".terminal-hint").waitFor({ state: "detached" });
    hub.update({ terminal: { state: "open", busy: true }, status: "running" }); await page.getByText("终端执行中", { exact: true }).waitFor(); assert.equal(await page.getByRole("button", { name: "停止", exact: true }).count(), 0);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const [language, text] of [
  ["zh", { exec: "后台 codex exec 任务正在使用此会话", child: "父会话运行结束后可在此继续。", parent: "打开父会话", other: "另一个 Codex 进程正在使用此会话", send: "发送" }],
  ["en", { exec: "A background codex exec task is using this session", child: "You can continue here after the parent finishes.", parent: "Open parent session", other: "Another Codex process is using this session", send: "Send" }],
]) test(`Codex lock hints identify the writer and clear when released (${language})`, { timeout: 60000 }, async () => {
  const hub = await fixture();
  const { page, update, state } = hub;
  try {
    await page.addInitScript(language => localStorage.setItem("hub.language", JSON.stringify(language)), language);
    await hub.go();
    const hint = page.locator(".terminal-hint");
    const input = page.locator(".composer textarea");
    const send = page.getByRole("button", { name: text.send, exact: true });
    const parent = state.sessions[2];
    await input.fill("continue");
    update({ terminal: { state: "open", holder: "other", codexSource: "exec", busy: true } });
    await expect(hint).toHaveText(text.exec);
    await expect(send).toBeDisabled();
    await expect(page.locator(".composer .composer-blocked")).toHaveText(text.exec);
    await expect(input).toBeHidden();
    await expect(input).toBeDisabled();
    await expect(page.locator(".composer-hint")).toContainText("Ctrl+Enter");
    await page.keyboard.press("Control+Enter");
    assert.equal(state.requests.length, 0);
    update({ parentSessionId: parent.sessionId, terminal: { state: "open", holder: "other", codexSource: "subagent", busy: true } });
    await expect(hint).toContainText(text.child);
    const link = hint.getByRole("link", { name: text.parent, exact: true });
    await expect(link).toHaveAttribute("href", `#/s/${encodeURIComponent(parent.sessionId)}`);
    await expect(send).toBeDisabled();
    update({ terminal: { state: "open", holder: "other", pid: 12345 } });
    await expect(hint).toContainText(text.other);
    await expect(hint).toContainText("PID 12345");
    update({ terminal: { state: "closed" } });
    await expect(hint).toHaveCount(0);
    await expect(send).toBeEnabled();
    await expect(input).toHaveValue("continue");
  } finally { await hub.close(); }
});

test("the browse button opens the system folder dialog and keeps the chooser on cancel", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    await hub.go();
    await page.getByRole("button", { name: "新建对话", exact: true }).click();
    await page.getByRole("button", { name: "选择目录", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "选择目录", exact: true });
    const browse = dialog.getByRole("button", { name: "浏览…", exact: true });
    const cancelled = page.waitForResponse(response => response.url().endsWith("/api/paths/pick"));
    await browse.click(); await cancelled; await expect(browse).toBeEnabled();
    await expect(dialog).toBeVisible();
    state.picked = "D:/native"; await browse.click();
    await page.waitForURL("**#/new?cwd=D%3A%2Fnative**");
    await expect(dialog).toHaveCount(0);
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

test("Ctrl+Enter resumes a Codex fork directly while busy terminals block sending", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  Object.assign(state.sessions[2].terminal, { holder: "other", codexSource: "cli" });
  const terminal = patch => {
    state.sessions[2] = { ...state.sessions[2], terminal: { ...state.sessions[2].terminal, ...patch } };
    hub.broadcast("session", state.sessions[2]);
  };
  try {
    await hub.go("terminal");
    const input = page.getByRole("textbox", { name: "发送后续消息", exact: true });
    await input.fill("continue in fork"); await input.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Codex 正在使用此会话", exact: true });
    await dialog.waitFor();
    terminal({ busy: true });
    await page.getByText("终端执行中", { exact: true }).first().waitFor();
    await dialog.waitFor({ state: "detached" });
    assert.equal(await page.getByRole("button", { name: "发送", exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "停止", exact: true }).count(), 0);
    await page.keyboard.press("Control+Enter"); assert.equal(state.requests.length, 0);
    terminal({ busy: false });
    await page.waitForFunction(() => !document.querySelector('.composer button[type="submit"]')?.disabled);
    await input.press("Control+Enter");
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
    const { clientRequestId, ...followUp } = state.requests[0];
    assert.match(clientRequestId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(followUp, { sessionId: "local:codex:one", prompt: "full access follow-up", sandbox: "danger-full-access", approvalPolicy: "never", model: "test-model", effort: "medium", confirmTerminal: true, interrupt: true });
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
  const approvalDetails = JSON.stringify({ command: "git status --short", cwd: "D:/work/project", sandbox: "workspace-write" }, null, 2);
  const pending = { requestId: "request", text: "请允许这条需要审批的命令".repeat(6), details: approvalDetails, options: ["accept", "accept_session", "decline", "cancel"], at: new Date().toISOString() };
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
    await expect(page.locator(".approval-details-content")).toContainText("git status --short");
    await page.setViewportSize({ width: 1440, height: 900 });
    await input.focus(); await input.press("y"); await page.locator(".pending-approvals").waitFor({ state: "detached" });
    assert.deepEqual(state.approvals, [{ requestId: "request", decision: "accept" }]); assert.equal(await page.locator(".timeline-block.approval .approval-actions").count(), 0);
    hub.event(state.sessions[0].sessionId, { type: "approval_resolved", requestId: "request", decision: "accept" });
    await record.getByText("已允许", { exact: true }).waitFor(); assert.equal(await record.count(), 1);
    await record.locator(".approval-details summary").click();
    await expect(record.locator(".approval-details pre")).toContainText("D:/work/project");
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
    await hub.go("remote"); assert.equal(await input.isEnabled(), true);
    await input.fill("remote follow-up"); await input.press("Control+Enter");
    await expect.poll(() => state.requests.length).toBe(1);
    assert.equal(state.requests[0].sessionId, "local:codex:remote");
    state.machines[1].controlAllowed = false;
    await hub.go("remote"); assert.equal(await input.isDisabled(), true);
    assert.equal(await input.getAttribute("placeholder"), "远程机器未启用控制，请在远端开启 control.lan");
    state.controlAllowed = false; await hub.go(); assert.equal(await input.isDisabled(), true); assert.equal(await input.getAttribute("placeholder"), "当前客户端没有控制权限");
    await expect(page.getByRole("button", { name: "新建对话", exact: true })).toBeDisabled();
    state.controlAllowed = true; await hub.go(); state.failure = { status: 403, body: { error: "denied" } };
    await input.fill("denied text"); await input.press("Control+Enter"); await page.locator(".control-access-error").waitFor();
    await expect(page.locator(".composer")).toHaveCount(0); await expect(page.getByRole("button", { name: "新建对话", exact: true })).toBeDisabled();
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("approval and question buttons stay visible while long content scrolls", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const at = new Date().toISOString();
  const long = { requestId: "long", text: "Run a long script", details: Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\n"), options: ["accept", "accept_session", "decline", "cancel"], at };
  const questions = Array.from({ length: 4 }, (_, i) => ({ question: `Question ${i}?`, multiSelect: false, options: ["A", "B", "C"].map(label => ({ label, description: "Description of this option" })) }));
  const ask = { requestId: "ask", text: "Questions", options: ["accept", "decline"], questions, at };
  state.sessions[0] = { ...state.sessions[0], status: "waiting_approval", pendingApprovals: [long] };
  const panel = page.locator(".pending-approvals");
  const checkVisible = async () => {
    for (const end of [false, true]) {
      await panel.evaluate((element, bottom) => { element.scrollTop = bottom ? element.scrollHeight : 0; }, end);
      const result = await panel.evaluate(element => {
        const box = element.getBoundingClientRect();
        return { scrolls: element.scrollHeight > element.clientHeight, buttons: [...element.querySelectorAll(".approval-actions button")].map(button => {
          const rect = button.getBoundingClientRect();
          return rect.top >= box.top && rect.bottom <= box.bottom && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        }) };
      });
      assert.equal(result.scrolls, true);
      assert.ok(result.buttons.length && result.buttons.every(Boolean), JSON.stringify(result));
    }
  };
  try {
    await hub.go();
    await panel.getByRole("button", { name: "查看更多", exact: true }).click();
    for (const viewport of [{ width: 1440, height: 900 }, { width: 420, height: 860 }]) { await page.setViewportSize(viewport); await checkVisible(); }
    // Collapse shares the sticky footer, so it is reachable from either end of the request.
    await panel.getByRole("button", { name: "收起", exact: true }).click();
    await expect(panel.locator(".approval-details-content")).toHaveCount(0);
    await panel.getByRole("button", { name: "查看更多", exact: true }).click();
    if (process.env.APPROVAL_SHOTS) await page.screenshot({ path: join(process.env.APPROVAL_SHOTS, "approval-420.png") });
    hub.update({ status: "waiting_approval", pendingApprovals: [ask] });
    await panel.locator(".approval-questions").waitFor();
    await checkVisible();
    await page.setViewportSize({ width: 1440, height: 900 }); await checkVisible();
    await panel.evaluate(element => { element.scrollTop = 0; });
    if (process.env.APPROVAL_SHOTS) await page.screenshot({ path: join(process.env.APPROVAL_SHOTS, "questions-1440.png") });
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("long approval details stay in place when opened and collapse from below", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const sessionId = state.sessions[0].sessionId;
  const request = { requestId: "done", text: "Run a long script", details: Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\n"), options: ["accept"] };
  const chat = label => { for (let i = 0; i < 30; i++) hub.event(sessionId, { type: "message", role: "assistant", itemId: `${label}-${i}`, text: `${label} ${i}\n\nmore text` }); };
  chat("before");
  hub.event(sessionId, { type: "approval_request", ...request });
  hub.event(sessionId, { type: "approval_resolved", requestId: "done", decision: "accept" });
  try {
    await hub.go();
    const details = page.locator(".approval-record .approval-details"), summary = details.locator("summary");
    const top = () => summary.evaluate(element => element.getBoundingClientRect().top - element.closest(".timeline-scroll").getBoundingClientRect().top);
    await summary.waitFor();
    const before = await top();
    await summary.click();
    const collapse = details.getByRole("button", { name: "收起", exact: true });
    await collapse.waitFor(); await page.waitForTimeout(200);
    assert.ok(Math.abs(await top() - before) < 3, `opened at ${await top()}, was ${before}`);
    await collapse.scrollIntoViewIfNeeded(); await page.waitForTimeout(100);
    assert.ok(await top() < 0);
    await collapse.click(); await page.waitForTimeout(200);
    assert.equal(await details.evaluate(element => element.open), false);
    const after = await top(), height = await page.locator(".timeline-scroll").evaluate(element => element.clientHeight);
    assert.ok(after >= 0 && after < height, `summary at ${after}`);
    assert.equal(await summary.evaluate(element => element === document.activeElement), true);
    await expect(collapse).toHaveCount(0);
    // The same holds with a conversation below the block.
    chat("after");
    await expect(page.locator(".timeline-scroll")).toContainText("after 0");
    await summary.click(); await collapse.waitFor();
    await collapse.scrollIntoViewIfNeeded(); await page.waitForTimeout(100);
    assert.ok(await top() < 0);
    await collapse.click(); await page.waitForTimeout(200);
    assert.ok(await top() >= 0 && await top() < 60, `summary at ${await top()}`);
    assert.equal(await summary.evaluate(element => element === document.activeElement), true);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("unsent question answers survive switching to another conversation", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const questions = [{ question: "Which database?", header: "DB", multiSelect: false, options: [{ label: "Postgres" }, { label: "SQLite" }] },
    { question: "Anything else?", multiSelect: true, options: [{ label: "Docs" }, { label: "Tests" }] }];
  const pending = { requestId: "ask", text: "Which database?\nAnything else?", options: ["accept", "decline", "cancel"], questions, at: new Date().toISOString() };
  state.sessions[0] = { ...state.sessions[0], status: "waiting_approval", pendingApprovals: [pending] };
  const sessionId = state.sessions[0].sessionId;
  hub.event(sessionId, { type: "approval_request", ...pending, callId: "question-tool" });
  try {
    await hub.go(); const form = page.locator(".pending-approvals .approval-questions");
    await form.getByLabel("SQLite").check(); await form.getByLabel("Tests").check();
    await form.locator(".approval-other").nth(1).fill("lint too");
    await form.getByRole("textbox", { name: "Which database? · 备注", exact: true }).fill("Use WAL");
    const other = state.sessions.find(meta => meta.nativeId === "terminal").sessionId;
    await page.evaluate(id => { location.hash = `#/s/${encodeURIComponent(id)}`; }, other);
    await expect(page.locator(".session-header .session-tab.selected .tab-title")).toHaveText("Terminal conversation"); await expect(form).toHaveCount(0);
    await page.evaluate(id => { location.hash = `#/s/${encodeURIComponent(id)}`; }, state.sessions[0].sessionId);
    await expect(form.getByLabel("SQLite")).toBeChecked(); await expect(form.getByLabel("Tests")).toBeChecked();
    await expect(form.locator(".approval-other").nth(1)).toHaveValue("lint too");
    await form.getByRole("button", { name: "提交回答", exact: true }).click(); await page.locator(".pending-approvals").waitFor({ state: "detached" });
    assert.deepEqual(state.approvals, [{ requestId: "ask", decision: "accept", answers: { "Which database?": "SQLite", "Anything else?": "Tests, lint too" }, notes: { "Which database?": "Use WAL" } }]);
    hub.event(sessionId, { ...state.approvals[0], type: "approval_resolved" });
    const card = page.locator(".approval-record");
    await expect(card.getByText("已回答", { exact: true })).toBeVisible();
    await expect(card.locator(".approval-answer").filter({ hasText: "Which database?" })).toContainText("SQLite");
    await expect(card.locator(".approval-answer").filter({ hasText: "Which database?" })).toContainText("Use WAL");
    await page.reload();
    await expect(card.getByText("已回答", { exact: true })).toBeVisible();
    await expect(card.locator(".approval-answer").filter({ hasText: "Anything else?" })).toContainText("Tests, lint too");
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});
test("async questions support keyboard choices, free text, retry identity and idle follow-up delivery", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  await page.addInitScript(() => Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true }));
  const sessionId = state.sessions[0].sessionId;
  const questions = [{ id: "database", title: "Which database?", options: ["Postgres", "SQLite"] }, { id: "follow-up", title: "Anything else?", options: null }];
  const messageQuestions = [{ id: "database", question: "Which database should we use?", options: [{ label: "Postgres" }, { label: "SQLite" }] },
    { id: "follow-up", question: "Any other requirements?", options: [] }];
  state.sessions[0] = { ...state.sessions[0], status: "waiting_approval", pendingAsyncQuestion: { turnActive: false, questions: [
    ...messageQuestions,
  ] } };
  hub.event(sessionId, { type: "tool_call", callId: "async-idle", name: "functions.request_user_input_async", input: JSON.stringify({ questions }) });
  hub.event(sessionId, { type: "message", role: "assistant", itemId: "async-question-message", text: "We need a database before the migration.\n\nWhich database should we use?\n- Postgres\n- SQLite\n\nAny other requirements?", delivery: "async", questions: messageQuestions });
  hub.event(sessionId, { type: "tool_call_update", callId: "async-idle", status: "completed", output: '{"accepted":true}' });
  let acknowledge;
  try {
    await hub.go();
    const form = page.locator(".pending-approvals .approval-questions");
    await expect(form).toHaveCount(1);
    await expect(page.locator(".approval-lost")).toHaveCount(0);
    await expect(form.getByLabel("Postgres", { exact: true })).toBeChecked();
    await expect(form.getByLabel("Postgres", { exact: true })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(form.getByLabel("SQLite", { exact: true })).toBeChecked();
    await expect(page.locator(".timeline-block.approval-record")).toHaveCount(1);
    await expect(page.getByText("We need a database before the migration.", { exact: true })).toBeVisible();
    await form.locator(".approval-other").nth(1).fill("Run the tests");
    await form.getByRole("textbox", { name: "Which database should we use? · 备注", exact: true }).fill("Use WAL");
    state.failure = { status: 503, body: { error: "synthetic async answer failure" } };
    await form.locator(".approval-other").nth(1).press("Enter");
    await expect(form.locator(".inline-error")).toContainText("synthetic async answer failure");
    const submissionId = state.requests[0].clientRequestId;
    assert.ok(submissionId);
    state.failure = undefined;
    state.jobResponse = new Promise(resolve => { acknowledge = resolve; });
    const response = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.status() === 201);
    const card = page.locator(".approval-record-accept");
    await form.getByRole("button", { name: "提交回答", exact: true }).click();
    await expect(card.getByText("已回答", { exact: true })).toBeVisible();
    await expect(form).toHaveCount(0);
    acknowledge();
    await response;
    assert.equal(state.requests.length, 2);
    assert.equal(state.requests[1].clientRequestId, submissionId);
    assert.equal(state.requests[1].sessionId, sessionId);
    assert.equal(state.requests[1].prompt, "Which database should we use?\nSQLite\nUse WAL\n\nAny other requirements?\nRun the tests");
    assert.deepEqual(state.approvals, []);
    assert.deepEqual(state.steers, []);
    await expect(page.locator(".timeline-block.approval-record")).toHaveCount(1);
    await expect(card.locator(".approval-answer").filter({ hasText: "Which database should we use?" })).toContainText("Use WAL");
    await expect(page.locator(".message-user").filter({ hasText: "Run the tests" })).toHaveCount(0);
    hub.event(sessionId, { type: "message", role: "user", text: state.requests[1].prompt });
    await page.reload();
    await expect(page.locator(".pending-approvals .approval-questions")).toHaveCount(0);
    await expect(page.locator(".timeline-block.approval-record")).toHaveCount(1);
    await expect(card.locator(".approval-answer").filter({ hasText: "Any other requirements?" })).toContainText("Run the tests");
    await expect(page.locator(".approval-lost")).toHaveCount(0);
    const approval = { requestId: "separate", text: "Allow this command?", options: ["accept", "decline"], at: new Date().toISOString() };
    hub.update({ pendingApprovals: [approval] });
    hub.event(sessionId, { type: "approval_request", ...approval });
    const approvalActions = page.locator(".pending-approvals .control-approval").filter({ hasText: approval.text }).locator(".approval-action");
    await expect(approvalActions).toHaveCount(2);
    await expect(form).toHaveCount(0);
    hub.event(sessionId, { type: "tool_call", callId: "async-next", name: "request_user_input_async", input: { questions } });
    await expect(form).toHaveCount(1);
    await expect(approvalActions).toHaveCount(2);
    hub.update({ pendingApprovals: [], status: "running" });
    await expect(form.getByLabel("Postgres", { exact: true })).toBeEnabled();
    await page.reload();
    await expect(form.getByLabel("Postgres", { exact: true })).toBeEnabled();
    await expect(card.getByText("已回答", { exact: true })).toHaveCount(1);
    assert.deepEqual(hub.errors, []);
  } finally { acknowledge?.(); await hub.close(); }
});

test("an idle async question can be cancelled without interrupting a turn or creating a follow-up", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const sessionId = state.sessions[0].sessionId;
  const questions = [{ question: "Which format?", options: [{ label: "JSON" }, { label: "CSV" }] }];
  state.sessions[0] = { ...state.sessions[0], status: "waiting_approval", pendingAsyncQuestion: { turnActive: false, requestId: "m:cancel-ask", questions } };
  hub.event(sessionId, { type: "message", role: "assistant", itemId: "cancel-ask", text: "", delivery: "async", questions });
  try {
    await hub.go();
    const form = page.locator(".pending-approvals .approval-questions");
    await expect(form).toHaveCount(1);
    await expect(page.getByRole("button", { name: "停止当前任务", exact: true })).toHaveCount(0);
    await form.getByRole("button", { name: "取消提问", exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(page.locator(".approval-record-cancel").getByText("提问已取消", { exact: true })).toBeVisible();
    assert.deepEqual(state.questionCancellations, [{ requestId: "m:cancel-ask", decision: "cancel" }]);
    assert.deepEqual(state.interrupts, []);
    assert.deepEqual(state.requests, []);
    assert.deepEqual(state.approvals, []);

    await page.reload();
    await expect(page.locator(".pending-approvals .approval-questions")).toHaveCount(0);
    await expect(page.locator(".approval-record-cancel").getByText("提问已取消", { exact: true })).toBeVisible();
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("async questions without delivery metadata render when empty and steer active turns", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const sessionId = state.sessions[0].sessionId;
  state.sessions[0].status = "running";
  state.sessions[0].stale = true;
  hub.event(sessionId, { type: "message", role: "assistant", itemId: "async-running", text: "", questions: [{ question: "Which format?", options: [{ label: "JSON" }, { label: "CSV" }] }] });
  try {
    await hub.go();
    const form = page.locator(".pending-approvals .approval-questions");
    await expect(page.locator(".timeline-block.approval-record").getByText("Which format?", { exact: true })).toBeVisible();
    await expect(form.getByRole("button", { name: "取消提问", exact: true })).toHaveCount(0);
    await expect(form.getByRole("button", { name: "提交回答", exact: true })).toBeDisabled();
    hub.update({ stale: false });
    await expect(form.getByRole("button", { name: "提交回答", exact: true })).toBeEnabled();
    await form.getByLabel("JSON", { exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(form).toHaveCount(0);
    assert.deepEqual(state.steers, [{ path: `/api/sessions/${encodeURIComponent(sessionId)}/steer`, prompt: "Which format?\nJSON" }]);
    assert.deepEqual(state.requests, []);
    assert.deepEqual(state.approvals, []);
    await expect(page.locator(".approval-record-accept .approval-answer")).toContainText("JSON");
    hub.event(sessionId, { type: "message", role: "user", text: "Which format?\nJSON" });
    state.controlAllowed = false;
    await hub.go();
    await expect(page.locator(".approval-questions")).toHaveCount(0);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("async questions retain terminal confirmation before sending an idle answer", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  state.sessions[0].terminal = { state: "open", busy: false, holder: "other", codexSource: "cli" };
  hub.event(state.sessions[0].sessionId, { type: "message", role: "assistant", itemId: "async-terminal", text: "", delivery: "async", questions: [{ question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }] });
  try {
    await hub.go();
    const submit = page.locator(".approval-questions").getByRole("button", { name: "提交回答", exact: true });
    await submit.click();
    await expect(page.locator("dialog.terminal-confirm")).toBeVisible();
    assert.equal(state.requests.length, 0);
    await page.locator("dialog.terminal-confirm").getByRole("button", { name: "取消", exact: true }).click();
    await expect(submit).toBeEnabled();
    await submit.click();
    await page.locator("dialog.terminal-confirm .composer-primary").click();
    await expect(page.locator(".approval-questions")).toHaveCount(0);
    assert.equal(state.requests.length, 1);
    assert.equal(state.requests[0].confirmTerminal, true);
    assert.equal(state.requests[0].prompt, "Continue?\nYes");
    const forked = hub.session("async-forked", "Async answer fork");
    state.sessions.push(forked);
    hub.broadcast("session", forked);
    hub.sendJob({ ...state.jobs[0], sessionId: forked.sessionId, state: "running" });
    await expect.poll(() => page.url()).toContain(encodeURIComponent(forked.sessionId));
    await expect(page.locator(".message-user")).toContainText("Continue?\nYes");
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

test("a job without a session stays in the conversation with final text, jobs remain reachable, narrow themes and English labels", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  try {
    // agy is not offered for new conversations, so an old link falls back to codex.
    await page.goto(`${hub.url}/#/new?cwd=D%3A%2Fwork%2Fcomposer&kind=agy`);
    const prompt = page.getByRole("textbox", { name: "任务内容", exact: true });
    await page.waitForFunction(() => document.querySelector(".connection.connected")); await prompt.fill("new task");
    const jobPost = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await prompt.press("Control+Enter"); await jobPost;
    await page.getByText("启动中…", { exact: true }).waitFor(); const job = state.jobs[0];
    hub.sendJob({ ...job, state: "completed", finalText: "Final **answer**" }); await page.getByText("answer", { exact: true }).waitFor();
    assert.ok(page.url().includes("#/new")); assert.deepEqual(state.requests[0], { kind: "codex", cwd: "D:/work/composer", prompt: "new task" });
    for (const theme of ["浅色", "深色"]) {
      await page.getByRole("radio", { name: theme, exact: true }).click(); await page.setViewportSize({ width: 420, height: 860 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
    hub.sendJob({ ...job, state: "failed", error: "synthetic failure", finalText: "partial" }); await page.getByText("synthetic failure", { exact: true }).waitFor();
    hub.sendJob({ ...job, id: "linked-running", sessionId: state.sessions[0].sessionId, cwd: "D:/work/composer", prompt: "Linked running job", state: "running" });
    await page.evaluate(() => { location.hash = "#/system/jobs"; }); await page.locator(`[data-job="${job.id}"]`).waitFor();
    const runningRow = page.locator('[data-job="linked-running"]');
    await page.getByRole("group", { name: "筛选任务", exact: true }).locator("select").nth(1).focus();
    await page.keyboard.press("Tab");
    await expect(runningRow.locator(".job-row-link")).toBeFocused();
    await page.keyboard.press("Tab");
    const cancelJob = runningRow.getByRole("button", { name: "取消任务", exact: true });
    await expect(cancelJob).toBeFocused();
    const cancelled = page.waitForResponse(response => response.url().endsWith("/api/jobs/linked-running/cancel") && response.request().method() === "POST");
    await page.keyboard.press("Enter");
    assert.equal((await cancelled).status(), 200);
    await expect(cancelJob).toHaveCount(0);
    assert.equal(state.jobs.find(value => value.id === "linked-running").state, "cancelled");
    await expect(page.locator(".jobs-panel")).toBeVisible();
    await runningRow.locator(".job-row-link").focus(); await page.keyboard.press("Enter");
    await expect(page.locator(".session-header .session-tab.selected .tab-title")).toHaveText("Existing conversation");
    await page.evaluate(() => { location.hash = "#/system/jobs"; }); await page.locator(`[data-job="${job.id}"]`).waitFor();
    assert.equal(await page.locator(".jobs-filters").count(), 1, await page.locator(".system-page").innerText());
    const filters = page.getByRole("group", { name: "筛选任务", exact: true });
    await filters.locator("select").nth(0).selectOption("failed");
    await page.locator(`[data-job="${job.id}"]`).waitFor(); await expect(runningRow).toHaveCount(0);
    await filters.locator("select").nth(1).selectOption("D:/work/composer");
    const result = page.locator(`[data-job="${job.id}"] .job-result`);
    await filters.locator("select").nth(1).focus(); await page.keyboard.press("Tab");
    await expect(result.locator("summary")).toBeFocused();
    await page.keyboard.press("Enter"); await expect(result).toHaveAttribute("open", "");
    await expect(result.locator("pre")).toHaveText(["partial", "synthetic failure"]);
    await page.keyboard.press("Space"); await expect(result).not.toHaveAttribute("open", "");
    await page.getByRole("radio", { name: "English", exact: true }).click(); await page.getByRole("tab", { name: "Jobs", exact: true }).waitFor();
    await page.locator(".session-tabs").getByRole("button", { name: "Close tab · System", exact: true }).click();
    await expect(page.locator(".session-header .session-tab.selected .tab-title")).toHaveText("Existing conversation");
    await page.setViewportSize({ width: 1440, height: 900 }); await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await page.getByRole("textbox", { name: "Prompt", exact: true }).waitFor();
    const agentChip = page.getByRole("button", { name: "Agent", exact: true });
    assert.equal(await agentChip.evaluate(element => element.lastChild?.textContent?.trim()), "Codex");
    await agentChip.click(); await page.getByRole("menuitemradio", { name: "Codex", exact: true }).click();
    state.models = []; await page.reload();
    await page.getByRole("button", { name: "Model", exact: true }).click(); assert.equal(await page.getByRole("menuitemradio").count(), 2);
    await page.getByRole("group", { name: "Reasoning effort", exact: true }).getByRole("menuitemradio", { name: "Default", exact: true }).waitFor();
    await page.keyboard.press("Escape"); assert.equal(await page.getByRole("button", { name: "Model", exact: true }).evaluate(element => element === document.activeElement), true);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});


test("composer blank space focuses the textarea and interactive controls keep focus", { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page } = hub;
  try {
    await hub.go();
    const input = page.locator(".composer textarea");
    const model = page.getByRole("button", { name: "模型", exact: true });
    await input.fill("Keep this draft");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const target of [page.locator(".composer"), page.locator(".composer-input-row"), page.locator(".composer-hint")]) {
        await model.focus();
        await expect(input).not.toBeFocused();
        await target.click({ position: { x: 3, y: 3 } });
        await expect(input).toBeFocused();
        await expect(input).toHaveValue("Keep this draft");
      }
      await model.focus();
      const gap = await page.locator(".composer-toolbar").evaluate(toolbar => {
        const chips = toolbar.querySelector(".composer-chips").getBoundingClientRect();
        const actions = toolbar.querySelector(".composer-actions").getBoundingClientRect();
        const x = (chips.right + actions.left) / 2, y = actions.top + actions.height / 2;
        return { x, y, blank: document.elementFromPoint(x, y) === toolbar };
      });
      assert.equal(gap.blank, true, "the click lands in the toolbar blank area");
      await page.mouse.click(gap.x, gap.y);
      await expect(input).toBeFocused();
    }
    await model.click();
    await expect(page.getByRole("menu", { name: "模型", exact: true })).toBeVisible();
    await expect(input).not.toBeFocused();
    await page.getByRole("menu", { name: "模型", exact: true }).getByRole("menuitemradio", { name: "Test model", exact: true }).click();
    await expect(page.getByRole("menu", { name: "模型", exact: true })).toHaveCount(0);
    await expect(model).toBeFocused();
    await expect(model).toContainText("Test model");
    await page.getByRole("button", { name: /^权限/ }).click();
    await expect(page.getByRole("menu", { name: "权限", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: /^权限/ })).toBeFocused();
    assert.equal(hub.state.requests.length, 0);
    const posted = page.waitForResponse(response => response.url().endsWith("/api/jobs") && response.request().method() === "POST");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await posted;
    await expect(input).toHaveValue("");
    assert.equal(hub.state.requests[0].prompt, "Keep this draft");
    assert.equal(hub.state.requests[0].model, "test-model");
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const language of ["zh", "en"]) test(`restart notices clear for completed or ongoing native work (${language})`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const at = offset => new Date(Date.now() - 60_000 + offset).toISOString();
  const job = { id: "recovered", sessionId: state.sessions[0].sessionId, kind: "codex", state: "failed", prompt: "task",
    attempts: 1, createdAt: at(0), startedAt: at(1000), endedAt: at(40_000), error: "hub restarted" };
  const lastPromptAt = at(2000), completedBeforeRestart = at(30_000), completedAfterRestart = at(50_000);
  state.sessions[0] = { ...state.sessions[0], lastPromptAt, lastTurnMarker: "completed", lastTurnMarkerAt: completedBeforeRestart };
  state.jobs = [job];
  try {
    await page.addInitScript(language => localStorage.setItem("hub.language", JSON.stringify(language)), language);
    await hub.go();
    const notice = page.locator(".composer-error");
    await expect(notice).toHaveCount(0);
    hub.update({ lastTurnMarker: undefined, lastTurnMarkerAt: undefined });
    await expect(notice).toContainText(language === "zh" ? "执行结果尚未确认" : "outcome has not been confirmed");
    for (const status of ["running", "compacting", "waiting_approval"]) {
      hub.update({ status });
      await expect(notice).toHaveCount(0);
      hub.update({ stale: true });
      await expect(notice).toBeVisible();
      hub.update({ stale: false });
      await expect(notice).toHaveCount(0);
    }
    hub.update({ status: "unknown" });
    await expect(notice).toBeVisible();
    hub.update({ status: "idle", lastTurnMarker: "completed", lastTurnMarkerAt: completedAfterRestart });
    await expect(notice).toHaveCount(0);
    await hub.go();
    await expect(notice).toHaveCount(0);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});

for (const language of ["zh", "en"]) test(`composer notices stay above the input without moving it (${language})`, { timeout: 60000 }, async () => {
  const hub = await fixture(); const { page, state } = hub;
  const restart = language === "zh" ? "AgentHub 已重启，这条消息的执行结果尚未确认" : "AgentHub restarted. This message's outcome has not been confirmed.";
  const dismiss = language === "zh" ? "关闭提示" : "Dismiss notice";
  const resend = language === "zh" ? "重新发送" : "Resend";
  try {
    await page.addInitScript(language => localStorage.setItem("hub.language", JSON.stringify(language)), language);
    await hub.go();
    const form = page.locator(".composer"), notice = page.locator(".composer-error");
    const before = await form.boundingBox();
    const endedAt = new Date(Date.now() + 1000).toISOString();
    const job = { id: "restart-notice", sessionId: state.sessions[0].sessionId, kind: "codex", state: "failed", prompt: "interrupted prompt", attempts: 1, createdAt: endedAt, startedAt: endedAt, endedAt, error: "hub restarted" };
    hub.sendJob(job);
    await expect(notice).toContainText(restart);
    await expect(notice).toHaveAttribute("title", "hub restarted");
    await expect(notice.getByRole("button", { name: resend, exact: true })).toHaveCount(0);
    const bounds = await notice.boundingBox(), shown = await form.boundingBox();
    assert.equal(shown.y, before.y);
    assert.equal(bounds.x, shown.x); assert.equal(bounds.width, shown.width);
    assert.ok(bounds.y + bounds.height <= shown.y && shown.y - bounds.y - bounds.height <= 4);
    if (process.env.TOOL_SCREENSHOTS) {
      await mkdir(process.env.TOOL_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.TOOL_SCREENSHOTS, `restart-notice-${language}.png`) });
    }
    await notice.getByRole("button", { name: dismiss, exact: true }).click();
    await expect(notice).toHaveCount(0);
    assert.equal((await form.boundingBox()).y, before.y);
    hub.sendJob({ ...job, id: "legacy-unknown", createdAt: new Date(Date.parse(endedAt) + 1).toISOString(), attempts: undefined, startedAt: undefined });
    await expect(notice).toContainText(restart);
    await expect(notice.getByRole("button", { name: resend, exact: true })).toHaveCount(0);
    hub.sendJob({ ...job, id: "undelivered", createdAt: new Date(Date.parse(endedAt) + 2).toISOString(), attempts: 0, startedAt: undefined, error: "Failed before delivery", items: [{ type: "file", path: "D:/work/note.txt", name: "note.txt" }], model: "test-model" });
    await expect(notice).toContainText("Failed before delivery");
    assert.equal((await form.boundingBox()).y, before.y);
    await page.locator(".composer textarea").fill("Unsent draft");
    await expect(notice.getByRole("button", { name: resend, exact: true })).toHaveCount(0);
    await page.locator(".composer textarea").fill("");
    await notice.getByRole("button", { name: resend, exact: true }).click();
    await expect(notice).toHaveCount(0);
    assert.equal(state.requests.length, 1);
    assert.equal(state.requests[0].prompt, job.prompt);
    assert.equal(state.requests[0].model, "test-model");
    assert.deepEqual(state.requests[0].items, [{ type: "file", path: "D:/work/note.txt", name: "note.txt" }]);
    assert.deepEqual(hub.errors, []);
  } finally { await hub.close(); }
});
