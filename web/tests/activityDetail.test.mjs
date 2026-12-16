import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { normalizeActivityDetail } from "../src/activityDetail.ts";
import { processKindCounts } from "../src/toolSummary.ts";
import { text } from "../src/strings.ts";

test("activity detail validation and text counts preserve every kind with an explicit overflow cue", () => {
  for (const value of [null, undefined, "", "verbose", {}, 2, false, "STANDARD"]) assert.equal(normalizeActivityDetail(value), "standard");
  for (const value of ["compact", "standard", "detailed"]) assert.equal(normalizeActivityDetail(value), value);
  const blocks = ["Read", "Read", "Grep", "Bash", "Edit", "Agent"].map(name => ({ k: "tool", name }));
  assert.equal(processKindCounts(blocks, 3), `${text.activityKinds.read} 2 · ${text.activityKinds.search} 1 · ${text.activityKinds.command} 1 · …`);
  assert.equal(processKindCounts(blocks).endsWith(`${text.activityKinds.agent} 1`), true);
});

test("Codex tool call text is collapsed in history and live messages", { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const id = "test:codex:malformed-tool-text";
  const now = new Date().toISOString();
  store.upsertSession({ sessionId: id, machine: "test", kind: "codex", nativeId: "malformed-tool-text", title: "Tool text fixture", status: "running", updatedAt: now, empty: false, capabilities: { liveDelta: true, status: true, control: false } });
  const append = record => store.append({ sessionId: id, seq: 0, ts: now, ...record });
  const malformed = ' to=clock.sleep 代号  奇米影视json\n{"duration_ms":60000}';
  append({ type: "message", role: "user", text: "Wait for the result" });
  append({ type: "message", role: "assistant", text: malformed });
  append({ type: "message", role: "assistant", text: "Still working." });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(10000);
  try {
    await page.addInitScript(() => {
      localStorage.setItem("hub.activityDetail", '"detailed"');
      localStorage.setItem("hub.expandInjected", "true");
    });
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(id)}`);
    const activity = page.locator("details.injected").filter({ hasText: "异常工具调用文本" });
    await activity.first().waitFor();
    assert.equal(await activity.first().evaluate(element => element.open), false);
    assert.equal(await page.locator(".message-assistant").count(), 1);
    await activity.first().locator(":scope > summary").click();
    assert.equal(await activity.first().locator("pre").innerText(), malformed);
    append({ type: "message_delta", itemId: "live", text: " to=functions.exec 代号 code\n" });
    append({ type: "message_delta", itemId: "live", text: "text(await tools.clock__curr_time({}));" });
    await activity.nth(1).waitFor();
    assert.equal(await activity.nth(1).evaluate(element => element.open), false);
    append({ type: "message", role: "assistant", itemId: "live", text: " to=functions.exec 代号 code\ntext(await tools.clock__curr_time({}));" });
    await page.waitForFunction(() => document.querySelectorAll(".message-assistant").length === 1);
    assert.equal(await activity.count(), 2);
  } finally { await browser.close(); await server.close(); store.close(); }
});

test("compact activity expands initial context, agent messages and completed delegation with retained choices", { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const id = "test:codex:compact-expansion";
  const now = new Date().toISOString();
  store.upsertSession({ sessionId: id, machine: "test", kind: "codex", nativeId: "compact-expansion", title: "Compact expansion", status: "idle", updatedAt: now, empty: false, capabilities: { liveDelta: false, status: true, control: false } });
  const append = record => store.append({ sessionId: id, seq: 0, ts: now, ...record });
  append({ type: "message", role: "user", text: "Initial environment instructions", injected: { kind: "environment", label: "Initial context" } });
  append({ type: "message", role: "user", text: "Inspect compact activity" });
  append({ type: "message", role: "user", text: "Additional context instructions", injected: { kind: "environment", label: "Additional context" } });
  append({ type: "subagent_message", sender: "/root", recipient: "/root/worker", text: "Delegated inspection details" });
  append({ type: "tool_call", callId: "delegate", name: "Agent", input: { prompt: "Inspect the implementation" } });
  append({ type: "tool_call_update", callId: "delegate", status: "completed", output: "Inspection complete" });
  append({ type: "message", role: "user", text: "Skill instructions", injected: { kind: "skill", label: "Skill context" } });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 1100 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.addInitScript(() => localStorage.setItem("hub.activityDetail", '"compact"'));
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(id)}`);
    const select = page.getByRole("combobox", { name: "活动详情" });
    const groups = page.locator(".tool-group");
    await page.waitForFunction(() => document.querySelectorAll(".tool-group").length === 1);
    const context = page.locator("details.injected").filter({ has: page.locator(".injected-label", { hasText: "Initial context" }) });
    assert.equal(await context.evaluate(element => element.open), false);
    await context.locator(":scope > summary").focus();
    await page.keyboard.press("Enter");
    await context.getByText("Initial environment instructions", { exact: true }).waitFor();
    assert.equal(await context.evaluate(element => element.open), true);
    const mixed = groups.nth(0);
    assert.equal(await mixed.locator(".process-counts").innerText(), "已完成");
    assert.equal(await mixed.locator(".group-duration").innerText(), "用时 0 秒");
    assert.equal(await mixed.locator(":scope > summary > .chevron").count(), 0);
    await mixed.locator(":scope > summary").click();
    assert.equal(await mixed.locator(".tool-list > .timeline-block").count(), 4);
    const additional = mixed.locator("details.injected").filter({ has: page.locator(".injected-label", { hasText: "Additional context" }) });
    await additional.locator(":scope > summary").click();
    await mixed.getByText("Additional context instructions", { exact: true }).waitFor();
    await mixed.locator("details.subagent-message > summary").click();
    await mixed.getByText("Delegated inspection details", { exact: true }).waitFor();
    const delegate = mixed.locator(".task-row");
    await delegate.locator(".block-toggle").click();
    await delegate.getByText(/Inspect the implementation/).waitFor();
    const skill = mixed.locator("details.injected").filter({ has: page.locator(".injected-label", { hasText: "Skill context" }) });
    await skill.locator(":scope > summary").click();
    await skill.getByText("Skill instructions", { exact: true }).waitFor();
    await mixed.locator(":scope > summary").click();
    await mixed.locator(":scope > summary").click();
    assert.equal(await additional.evaluate(element => element.open), true);
    await select.selectOption("standard");
    assert.equal(await context.evaluate(element => element.open), true);
    await context.locator(":scope > summary").click();
    await select.selectOption("compact");
    assert.equal(await context.evaluate(element => element.open), false);
    await context.locator(":scope > summary").click();
    await select.selectOption("detailed");
    assert.equal(await context.evaluate(element => element.open), true);
    append({ type: "tool_call_update", callId: "delegate", status: "failed", output: "Inspection failed" });
    for (const detail of ["compact", "standard"]) {
      await select.selectOption(detail);
      const failed = page.locator(".tool-group").last();
      await page.waitForFunction(() => [...document.querySelectorAll(".tool-group")].at(-1)?.querySelector(".process-counts")?.textContent === "失败");
      assert.equal(await failed.locator("summary .process-counts.group-failed").innerText(), "失败");
      assert.equal(await failed.locator("summary .process-status path").getAttribute("d"), "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm0-14v4m0 4h.01");
      assert.match(await failed.locator("summary .group-duration").innerText(), /^用时 \d+ 秒$/);
    }
    await select.selectOption("detailed");
    assert.equal(await mixed.locator("summary .group-failed").innerText(), "失败 1");
    assert.equal(await mixed.locator("summary .process-counts.group-failed").count(), 0);
    assert.equal(await mixed.locator("summary .process-status path").getAttribute("d"), "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm0-14v4m0 4h.01");
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await server.close(); store.close(); }
});

test("activity levels retain manual choices, bounded previews, running targets and visible failures", { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const id = "test:codex:summary";
  const other = "test:codex:other-summary";
  const started = new Date(Date.now() - 120000).toISOString();
  const now = new Date().toISOString();
  const meta = { machine: "test", kind: "codex", cwd: "D:/work", status: "running", updatedAt: now, empty: false, capabilities: { liveDelta: false, status: true, control: false } };
  for (const sessionId of [id, other]) store.upsertSession({ ...meta, sessionId, status: sessionId === other ? "idle" : "running", nativeId: sessionId.split(":").at(-1), title: sessionId });
  const append = record => store.append({ sessionId: id, seq: 0, ts: now, ...record });
  append({ type: "message", role: "user", text: "Activity fixture" });
  const names = ["Read", "Read", "Grep", "exec", "Edit", "custom"];
  names.forEach((name, index) => {
    append({ type: "tool_call", callId: `call-${index}`, name, ts: index === 0 ? started : now, input: name === "exec" ? { command: "npm test" } : { file_path: `D:/work/target-${index}.ts` } });
    append({ type: "tool_call_update", callId: `call-${index}`, status: index === 3 ? "failed" : "completed", output: "preview line\n".repeat(100), ...(index === 3 ? { exitCode: 2 } : {}) });
  });
  store.append({ sessionId: id, seq: 0, ts: started, type: "tool_call", callId: "running", name: "exec", input: { command: "npm run watch" } });
  const { port } = await server.listen();
  assert.notEqual(port, 4711);
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.addInitScript(() => { if (!localStorage.getItem("hub.activityDetail")) localStorage.setItem("hub.activityDetail", '"invalid"'); });
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(id)}`);
    const select = page.getByRole("combobox", { name: "活动详情" });
    const group = page.locator(".tool-group");
    const summary = group.locator(":scope > summary");
    await summary.waitFor();
    assert.equal(await select.inputValue(), "standard");
    assert.equal(await summary.locator(".process-counts").innerText(), "执行中");
    assert.match(await summary.locator(".group-duration").innerText(), /^已用时 \d+ 分 \d+ 秒$/);
    assert.equal(await summary.locator(".group-current").innerText(), "正在运行 npm run watch");
    assert.equal(await summary.locator(".process-step-icon, .process-running-icon").count(), 0);
    assert.equal(await summary.locator(".spinner").count(), 1);
    assert.equal(await summary.locator(".group-failed").count(), 0);
    assert.equal(await group.locator(".tool-body").count(), 0);
    await select.selectOption("compact");
    assert.equal(await summary.locator(".process-counts").innerText(), "执行中");
    assert.equal(await summary.locator(".group-current").count(), 0);
    assert.equal(await summary.locator(".spinner").count(), 1);
    assert.equal(await summary.locator(".group-failed").count(), 0);
    const before = await summary.locator(".group-duration").innerText();
    await page.waitForFunction(value => document.querySelector(".group-duration")?.textContent !== value, before);
    await summary.click();
    assert.equal(await group.locator(".tool-body").count(), 0);
    const first = group.locator(".tool-block").first();
    await first.locator(".block-toggle").click();
    assert.equal(await first.locator(".tool-body").count(), 1);
    await select.selectOption("detailed");
    assert.equal(await group.locator(".tool-body").count(), 7);
    assert.match(await summary.locator(".group-latest").innerText(), /target-4.*target-5/);
    assert.match(await summary.locator(".process-counts").innerText(), /修改 1 · 工具 1/);
    assert.equal(await summary.locator(".group-failed").innerText(), "失败 1");
    assert.equal(await summary.locator(".process-counts.group-failed").count(), 0);
    assert.equal(await summary.locator(".process-status .spinner").count(), 1);
    const second = group.locator(".tool-block").nth(1);
    const preview = second.locator(".tool-section").last().locator("pre");
    assert.equal(await preview.evaluate(element => element.clientHeight <= 320 && element.scrollHeight > element.clientHeight), true);
    await second.locator(".block-toggle").click();
    await select.selectOption("standard");
    assert.equal(await first.locator(".block-toggle").getAttribute("aria-expanded"), "true");
    assert.equal(await group.locator(".tool-body").count(), 1);
    await select.selectOption("detailed");
    assert.equal(await second.locator(".block-toggle").getAttribute("aria-expanded"), "false");
    await summary.click();
    await select.selectOption("compact");
    await select.selectOption("detailed");
    assert.equal(await group.evaluate(element => element.open), false);
    assert.equal(await group.locator(".tool-body").count(), 0);
    for (const width of [320, 420, 760, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const failure = await summary.locator(".group-failed").evaluate(element => {
        const sample = document.createElement("span"); sample.style.color = "var(--error)"; element.append(sample);
        const expected = getComputedStyle(sample).color; sample.remove();
        const bounds = element.getBoundingClientRect(), parent = element.closest("summary").getBoundingClientRect();
        return { expected, actual: getComputedStyle(element).color, contained: bounds.left >= parent.left && bounds.right <= parent.right, full: element.scrollWidth <= element.clientWidth };
      });
      assert.notEqual(failure.actual, failure.expected);
      assert.equal(failure.contained && failure.full, true, JSON.stringify(failure));
      assert.equal(await page.locator(".timeline-scroll").evaluate(element => element.scrollWidth <= element.clientWidth), true);
    }
    await page.evaluate(value => { location.hash = `/s/${encodeURIComponent(value)}`; }, other);
    await page.getByText("此会话还没有事件。", { exact: true }).waitFor();
    assert.equal(await select.inputValue(), "detailed");
    await select.selectOption("compact");
    await page.evaluate(value => { location.hash = `/s/${encodeURIComponent(value)}`; }, id);
    await summary.waitFor();
    assert.equal(await select.inputValue(), "compact");
    assert.equal(await summary.locator(".process-counts").innerText(), "执行中");
    await page.reload();
    await summary.waitFor();
    assert.equal(await select.inputValue(), "compact");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("hub.activityDetail"))), "compact");
    assert.deepEqual(errors, []);
  } finally { await context.close(); await browser.close(); await server.close(); store.close(); }
});

test("switching all activity detail levels retains the first visible row and its offset", { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  t.after(async () => { await server.close(); store.close(); });
  const sessionId = "test:codex:reading-anchor";
  const ts = new Date().toISOString();
  store.upsertSession({ sessionId, machine: "test", kind: "codex", nativeId: "reading-anchor", title: "Reading anchor", status: "idle", updatedAt: ts, empty: false, capabilities: { liveDelta: false, status: true, control: false } });
  const append = record => store.append({ sessionId, seq: 0, ts, ...record });
  for (let index = 0; index < 44; index++) {
    const callId = `read-${index}`;
    append({ type: "message", role: "user", text: `Read the fixture for turn ${index}` });
    append({ type: "tool_call", callId, name: "Read", input: { file_path: `D:/work/fixture-${index}.ts` } });
    append({ type: "tool_call_update", callId, status: "completed", output: "Fixture line\n".repeat(20) });
    append({ type: "message", role: "assistant", text: `Fixture result ${index}\n\nThe transcript continues below.` });
  }

  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(10000);
  await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(sessionId)}`);
  const timeline = page.locator(".timeline-scroll");
  const select = page.getByRole("combobox", { name: "活动详情" });
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const visibleAnchor = () => timeline.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const row = [...element.querySelectorAll(".virtual-content [data-row-key]")].find(item => {
      const rect = item.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > bounds.top && rect.top < bounds.bottom;
    });
    return { key: row?.dataset.rowKey, offset: row?.getBoundingClientRect().top - bounds.top, top: element.scrollTop, remaining: element.scrollHeight - element.clientHeight - element.scrollTop };
  });

  await page.getByText("Fixture result 43", { exact: true }).waitFor();
  assert.equal(await select.inputValue(), "standard");
  await timeline.evaluate(element => { element.scrollTop = element.scrollHeight / 2; });
  await page.locator(".new-content").waitFor();
  await timeline.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const message = [...element.querySelectorAll(".message-assistant")].find(item => item.getBoundingClientRect().top >= top);
    const row = message.closest("[data-row-key]");
    element.scrollTop += row.getBoundingClientRect().top - top + 13;
  });
  await settle();
  const before = await visibleAnchor();
  assert.ok(before.key && before.top > 500 && before.remaining > 500, JSON.stringify(before));
  assert.ok(Math.abs(before.offset + 13) < 2, JSON.stringify(before));
  for (const level of ["compact", "detailed", "standard"]) {
    await select.selectOption(level);
    await page.locator(`.activity-${level}.tool-group-shell`).first().waitFor();
    await settle();
    const after = await visibleAnchor();
    assert.equal(after.key, before.key, JSON.stringify({ level, before, after }));
    assert.ok(Math.abs(after.offset - before.offset) < 2, JSON.stringify({ level, before, after }));
  }
});
