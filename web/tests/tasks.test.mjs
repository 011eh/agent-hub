import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { visibleTasks } from "../src/taskState.ts";
import { compactTool, mergeToolRows, toolKind } from "../src/toolRows.ts";
import { applyEvents, emptyTimeline, groupBlocks } from "../src/timeline.ts";

const task = (id, status, extra = {}) => ({ id, kind: "shell", label: id, background: true, status, startedAt: "2026-11-01T00:00:00.000Z", ...extra });

test("strip keeps running tasks and finished tasks for ten seconds unless motion is reduced", () => {
  const now = Date.parse("2026-11-01T00:01:00.000Z");
  const tasks = [task("running", "running"), task("recent", "failed", { endedAt: "2026-11-01T00:00:55.000Z" }), task("old", "completed", { endedAt: "2026-11-01T00:00:40.000Z" })];
  assert.deepEqual(visibleTasks(tasks, now, false).map(task => task.id), ["running", "recent"]);
  assert.deepEqual(visibleTasks(tasks, now, true).map(task => task.id), ["running"]);
  assert.deepEqual(visibleTasks([], now, false), []);
});

test("task calls share process groups and notifications update the launching row", () => {
  const ts = "2026-11-01T00:00:00.000Z";
  let seq = 0;
  const event = body => ({ sessionId: "s", seq: ++seq, ts, ...body });
  const timeline = applyEvents(emptyTimeline(), [
    event({ type: "tool_call", callId: "read-1", name: "Read", input: { file_path: "a" } }), event({ type: "tool_call_update", callId: "read-1", status: "completed", output: "" }),
    event({ type: "tool_call", callId: "bg", name: "Bash", input: { command: "npm run watch", run_in_background: true } }),
    event({ type: "tool_call_update", callId: "bg", status: "running", background: true, taskId: "shell-1", output: "Command running in background" }),
    event({ type: "tool_call", callId: "read-2", name: "Read", input: { file_path: "b" } }), event({ type: "tool_call_update", callId: "read-2", status: "completed", output: "" }),
    event({ type: "tool_call", callId: "agent", name: "Agent", input: { description: "Explore", prompt: "p" } }),
    event({ type: "tool_call_update", callId: "late", status: "killed", taskId: "shell-2", background: true, outputDelta: "\nstopped" }),
  ]);
  const tools = timeline.blocks.filter(block => block.k === "tool");
  const background = tools.find(block => block.key === "t:bg");
  assert.equal(background.status, "running"); assert.equal(background.taskId, "shell-1"); assert.equal(compactTool(background), false);
  assert.equal(toolKind("Agent"), "agent"); assert.equal(toolKind("spawn_agent"), "agent"); assert.equal(toolKind("Task"), "agent");
  const shell = (key, extra) => ({ key, k: "tool", ts, seq: 1, name: "Bash", input: { command: "echo" }, status: "completed", output: "", ...extra });
  assert.equal(mergeToolRows([shell("t:a"), shell("t:b")]).length, 1);
  assert.equal(mergeToolRows([shell("t:a", { background: true }), shell("t:b", { background: true })]).length, 2);
  assert.equal(mergeToolRows([shell("t:a", { taskId: "x" }), shell("t:b")]).length, 2);
  const rows = groupBlocks(timeline.blocks);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].blocks.map(block => block.key), tools.map(block => block.key));
  assert.equal(tools.find(block => block.key === "t:late").status, "killed");
  assert.equal(timeline.blocks.some(block => block.k === "msg"), false);
  const finished = applyEvents(timeline, [event({ type: "tool_call_update", callId: "bg", status: "completed", taskId: "shell-1", background: true, outputDelta: "\nTask completed" })]);
  const done = finished.blocks.find(block => block.key === "t:bg");
  assert.equal(done.status, "completed"); assert.ok(done.output.endsWith("Task completed")); assert.ok(done.endTs);
  assert.deepEqual(groupBlocks(finished.blocks)[0].blocks.map(block => block.key), tools.map(block => block.key));
  const grouped = groupBlocks([
    shell("t:1"), shell("t:2", { background: true, taskId: "x" }),
    ...["Task", "Agent", "spawn_agent"].map(name => shell(`t:${name}`, { name })),
  ]);
  assert.deepEqual(grouped.map(row => row.key), ["group:t:1"]);
  assert.deepEqual(grouped[0].blocks.map(block => block.key), ["t:1", "t:2", "t:Task", "t:Agent", "t:spawn_agent"]);
  for (const marker of [{ background: true }, { taskId: "x" }]) {
    const running = groupBlocks([shell("t:1"), shell("t:2", { ...marker, status: "running" }), shell("t:3")]);
    assert.deepEqual(running.map(row => row.key), ["group:t:1"]);
    assert.deepEqual(running[0].blocks.map(block => block.key), ["t:1", "t:2", "t:3"]);
  }
});

for (const reducedMotion of ["reduce", "no-preference"]) test(`task strip and process groups retain running and finished task details (motion: ${reducedMotion})`, { timeout: 60000 }, async () => {
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "test", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  const id = "test:claude:tasks";
  const started = new Date(Date.now() - 65_000).toISOString();
  const now = new Date().toISOString();
  const tasks = [
    { id: "shell-1", kind: "shell", toolUseId: "bg", label: "npm run watch", background: true, status: "running", startedAt: started },
    { id: "agent-1", kind: "subagent", toolUseId: "agent", label: "Explore the repository", agentType: "Explore", childSessionId: "test:claude:child", background: true, status: "running", startedAt: started },
    { id: "shell-2", kind: "shell", toolUseId: "failed", label: "npm test", background: true, status: "failed", startedAt: started, endedAt: now, summary: "Exit code 1" },
    { id: "shell-3", kind: "shell", toolUseId: "killed", label: "npm run dev", background: true, status: "killed", startedAt: started, endedAt: now },
  ];
  const otherId = "test:claude:other-tasks";
  const session = { sessionId: id, machine: "test", kind: "claude", nativeId: "tasks", cwd: "D:\\work", title: "Task fixture", status: "running", updatedAt: now, empty: false, tasks, capabilities: { liveDelta: false, status: true, control: false } };
  store.upsertSession(session);
  store.upsertSession({ ...session, sessionId: otherId, nativeId: "other-tasks", title: "Other task fixture", tasks: tasks.slice(0, 1) });
  const append = record => store.append({ sessionId: id, seq: 0, ts: now, ...record });
  append({ type: "message", role: "user", text: "启动后台任务" });
  append({ type: "tool_call", callId: "bg", name: "Bash", input: { command: "npm run watch", run_in_background: true } });
  append({ type: "tool_call_update", callId: "bg", status: "running", background: true, taskId: "shell-1", output: "Command running in background with ID: shell-1." });
  append({ type: "tool_call", callId: "agent", name: "Agent", input: { description: "Explore the repository", subagent_type: "Explore", prompt: "<prompt>" } });
  append({ type: "tool_call_update", callId: "agent", status: "running", background: true, taskId: "agent-1", output: "Async agent launched successfully." });
  append({ type: "tool_call", callId: "failed", name: "Bash", input: { command: "npm test", run_in_background: true } });
  append({ type: "tool_call_update", callId: "failed", status: "failed", background: true, taskId: "shell-2", outputDelta: "\nExit code 1" });
  append({ type: "tool_call", callId: "killed", name: "Bash", input: { command: "npm run dev", run_in_background: true } });
  append({ type: "tool_call_update", callId: "killed", status: "killed", background: true, taskId: "shell-3", outputDelta: "\nTask stopped" });
  append({ type: "message", role: "assistant", text: "任务已在后台运行。" });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion, colorScheme: reducedMotion === "reduce" ? "dark" : "light" });
  context.setDefaultTimeout(10_000);
  const page = await context.newPage();
  const errors = [];
  let outputReads = 0;
  let childReads = 0;
  await page.route("**/api/sessions/**/tasks/**/output?*", route => {
    outputReads++;
    return route.fulfill({ json: { text: "background output\n".repeat(40), offset: 720, done: true } });
  });
  page.on("request", request => { if (request.url().includes("test%3Aclaude%3Achild")) childReads++; });
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.clock.setFixedTime(new Date(now));
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(id)}`);
    const rows = page.locator(".task-row");
    const finished = page.locator(".tool-group");
    const finishedSummary = finished.locator(":scope > summary");
    await finishedSummary.waitFor();
    assert.equal(await finishedSummary.getAttribute("aria-expanded"), "false");
    assert.equal(await finishedSummary.locator(".process-counts").innerText(), "执行中");
    assert.equal(await finishedSummary.locator(".group-failed").count(), 0);
    assert.equal(await finishedSummary.locator(".process-step-icon").count(), 0);
    assert.equal(await finishedSummary.locator(".process-status .spinner").count(), 1);
    assert.equal(await finishedSummary.locator(".group-current").count(), 1);
    assert.match(await finishedSummary.locator(".group-current").innerText(), /Explore the repository/);
    assert.equal(await finishedSummary.locator(".group-duration").count(), 1);
    assert.equal(await rows.count(), 0);
    assert.equal(outputReads, 0);
    assert.equal(childReads, 0);
    assert.equal(await page.locator(".message-user").count(), 1);
    await finishedSummary.click();
    const finishedRows = finished.locator(".task-row");
    assert.deepEqual(await finishedRows.evaluateAll(elements => elements.map(element => element.dataset.taskId)), ["shell-1", "agent-1", "shell-2", "shell-3"]);
    assert.deepEqual(await finishedRows.locator(".block-toggle").evaluateAll(elements => elements.map(element => element.getAttribute("aria-expanded"))), ["false", "false", "false", "false"]);
    assert.equal(await finishedRows.locator(".tool-body").count(), 0);
    assert.equal(outputReads, 0);
    assert.equal(childReads, 0);
    assert.equal(await page.locator('.task-row[data-task-id="shell-1"] .task-state').count(), 0);
    assert.equal((await page.locator('.task-row[data-task-id="agent-1"] .tool-name').textContent()).trim(), "Explore");
    assert.equal((await page.locator('.task-row[data-task-id="shell-1"] .tool-name').textContent()).trim(), "后台命令");
    const failed = finished.locator('.task-row[data-task-id="shell-2"]');
    assert.equal((await failed.locator(".task-state").textContent()).trim(), "失败");
    assert.equal((await finished.locator('.task-row[data-task-id="shell-3"] .task-state').textContent()).trim(), "已终止");
    // Failed and killed tasks stay as quiet as completed ones: no error colour on the row, icon or status word.
    const colours = await page.evaluate(() => {
      const faint = getComputedStyle(document.querySelector('.task-row[data-task-id="shell-1"] .task-elapsed')).color;
      const failed = document.querySelector('.task-row[data-task-id="shell-2"]');
      return { faint, icon: getComputedStyle(failed.querySelector(".task-icon")).color, state: getComputedStyle(failed.querySelector(".task-state")).color, border: getComputedStyle(failed).borderLeftColor, background: getComputedStyle(failed).backgroundColor };
    });
    assert.equal(colours.icon, colours.faint); assert.equal(colours.state, colours.faint);
    const plain = await page.evaluate(() => { const row = document.querySelector('.task-row[data-task-id="shell-1"]'); return { border: getComputedStyle(row).borderLeftColor, background: getComputedStyle(row).backgroundColor }; });
    assert.deepEqual({ border: colours.border, background: colours.background }, plain);
    const height = await failed.locator(".block-toggle").evaluate(element => element.getBoundingClientRect().height);
    assert.ok(height <= 32, `collapsed task row height ${height}`);
    await finishedSummary.click();
    assert.equal(await finishedRows.count(), 0);

    const strip = page.locator(".task-strip");
    await strip.waitFor();
    assert.equal(await strip.getAttribute("role"), "status");
    assert.equal((await strip.locator(".task-count").textContent()).trim(), "2 个后台任务");
    const toggle = strip.getByRole("button", { name: "2 个后台任务" });
    const chips = strip.locator(".task-chip");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await chips.count(), 0);
    const stripStyle = await strip.evaluate(element => {
      const style = getComputedStyle(element);
      const card = getComputedStyle(element.querySelector(".task-strip-card"));
      const palette = document.createElement("span");
      palette.style.backgroundColor = "var(--surface-2)";
      element.append(palette);
      const surface = getComputedStyle(palette).backgroundColor;
      palette.remove();
      return { size: style.fontSize, small: style.getPropertyValue("--text-sm").trim(), height: element.getBoundingClientRect().height, topBorder: style.borderTopWidth, radius: card.borderTopLeftRadius, background: card.backgroundColor, surface };
    });
    assert.equal(stripStyle.size, stripStyle.small); assert.ok(stripStyle.height <= 32);
    assert.equal(stripStyle.topBorder, "0px"); assert.equal(stripStyle.radius, "12px");
    assert.equal(stripStyle.background, stripStyle.surface);
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    await page.evaluate(id => { location.hash = `/s/${encodeURIComponent(id)}`; }, otherId);
    await strip.getByRole("button", { name: "1 个后台任务" }).waitFor();
    assert.equal(await strip.locator(".task-strip-toggle").getAttribute("aria-expanded"), "false");
    await page.evaluate(id => { location.hash = `/s/${encodeURIComponent(id)}`; }, id);
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    const expectedChips = reducedMotion === "reduce" ? 2 : 3;
    assert.equal(await chips.count(), expectedChips);
    assert.equal(await strip.locator(".task-more").count(), reducedMotion === "reduce" ? 0 : 1);
    assert.equal((await chips.nth(1).locator(".task-chip-kind").textContent()).trim(), "Explore");
    assert.ok(await chips.first().locator(".spinner").count() >= 1);

    await chips.first().click();
    await page.waitForFunction(() => document.querySelector('.task-row[data-task-id="shell-1"] .block-toggle')?.getAttribute("aria-expanded") === "true");
    assert.equal(await page.locator('.task-row[data-task-id="shell-1"] .tool-body').count(), 1);
    await failed.locator(".block-toggle").click();
    const arrow = failed.locator(".block-toggle > .chevron");
    assert.equal(await arrow.evaluate(element => getComputedStyle(element).transitionDuration), "0s");
    const summary = failed.locator(".task-summary").last();
    await summary.waitFor();
    assert.equal((await summary.textContent()).trim(), "Exit code 1");
    await failed.locator(".block-toggle").click();
    assert.equal(await arrow.evaluate(element => getComputedStyle(element).transitionDuration), "0s");
    assert.equal(await failed.locator(".tool-body").count(), 0);

    await page.getByRole("combobox", { name: "活动详情" }).selectOption("detailed");
    assert.equal(await failed.locator(".block-toggle").getAttribute("aria-expanded"), "false");
    await page.waitForFunction(() => document.querySelector('.task-row[data-task-id="agent-1"] .block-toggle')?.getAttribute("aria-expanded") === "true");
    assert.equal(await finishedRows.locator(".tool-body").count(), 3);
    await page.waitForFunction(() => [...document.querySelectorAll('.task-row[data-task-id="shell-3"] pre')].at(-1)?.textContent.includes("background output"));
    assert.ok(outputReads > 0);
    assert.ok(childReads > 0);
    await finishedSummary.click();
    const readsBefore = outputReads;
    await page.waitForTimeout(1200);
    assert.equal(outputReads, readsBefore);
    await finishedSummary.click();
    assert.equal(await failed.locator(".block-toggle").getAttribute("aria-expanded"), "false");
    await page.getByRole("combobox", { name: "活动详情" }).selectOption("standard");
    assert.equal(await finishedRows.locator(".tool-body").count(), 1);
    const focusedRow = finished.locator('.task-row[data-task-id="shell-1"] .block-toggle');
    await focusedRow.click();
    await finishedSummary.click();
    await finishedSummary.click();
    assert.equal(await focusedRow.getAttribute("aria-expanded"), "false");
    await chips.first().click();
    await page.waitForFunction(() => document.querySelector('.task-row[data-task-id="shell-1"] .block-toggle')?.getAttribute("aria-expanded") === "true");

    store.upsertSession({ ...store.sessions.get(id), status: "idle" });
    const unknown = strip.locator('.task-chip [aria-label="状态未知"]').first();
    await unknown.waitFor();
    assert.equal(await strip.locator(".task-chip .spinner").count(), 0);
    assert.equal((await page.locator('.task-row[data-task-id="shell-1"] .task-state').textContent()).trim(), "状态未知");
    const elapsed = await chips.first().locator(".task-elapsed").textContent();
    await page.clock.setFixedTime(new Date(Date.parse(now) + 5_000));
    await toggle.click(); await toggle.click();
    assert.equal(await chips.first().locator(".task-elapsed").textContent(), elapsed);

    store.upsertSession({ ...store.sessions.get(id), tasks: tasks.map(task => ({ ...task, status: task.status === "running" ? "completed" : task.status, endedAt: task.endedAt ?? now })) });
    if (reducedMotion === "reduce") await strip.waitFor({ state: "detached" });
    else {
      await page.waitForFunction(() => document.querySelector(".task-count")?.textContent?.trim() === "0 个后台任务");
      await page.clock.setFixedTime(new Date(Date.parse(now) + 10_001));
      await strip.waitFor({ state: "detached" });
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
    store.close();
  }
});
