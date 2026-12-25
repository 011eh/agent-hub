import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

const lines = Array.from({ length: 40 }, (_, index) => `const row${index + 1} = ${index + 1};`);

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-file-actions-"));
  const cwd = join(root, "project");
  const otherCwd = join(root, "other");
  await Promise.all([mkdir(cwd), mkdir(otherCwd)]);
  const source = join(cwd, "source.ts");
  const notes = join(cwd, "notes.md");
  const huge = join(cwd, "huge.txt");
  await writeFile(source, `${lines.join("\n")}\n`);
  await writeFile(notes, "# Notes\n\nSee `source.ts` here.\n");
  await writeFile(huge, `${"x".repeat(70_000)}\nshort\n`);
  await writeFile(join(otherCwd, "other.txt"), "other\n");
  execFileSync("git", ["init", "-q"], { cwd });
  const store = new HubStore(":memory:", []);
  const webRoot = process.env.AGENTHUB_TEST_WEB_ROOT || fileURLToPath(new URL("../dist", import.meta.url));
  const server = new HubHttpServer(store, { machine: "actions", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot });
  const now = new Date().toISOString();
  const session = (nativeId, title, directory) => {
    const sessionId = `actions:codex:${nativeId}`;
    store.upsertSession({ sessionId, nativeId, machine: "actions", kind: "codex", title, cwd: directory, status: "idle", updatedAt: now, capabilities: { liveDelta: true, status: true, control: false } });
    return sessionId;
  };
  const first = session("first", "Actions session", cwd);
  const other = session("other", "Other session", otherCwd);
  const append = event => store.append({ sessionId: first, seq: 0, ts: now, ...event });
  append({ type: "message", role: "user", text: "Attached.", files: [{ name: "source.ts", path: source }] });
  append({ type: "message", role: "assistant", text: "Look at `source.ts` for details." });
  append({ type: "tool_call", callId: "read", name: "Read", input: { file_path: source } });
  append({ type: "tool_call_update", callId: "read", status: "completed", output: "read" });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  t.after(async () => {
    await browser.close();
    await server.close();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const errors = [];
  const open = async (hash, { realComposer = false, ...options } = {}) => {
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", ...options });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    // Records and accepts every offered file, ahead of whichever composer is mounted.
    if (!realComposer) await context.addInitScript(() => {
      window.offered = [];
      window.addEventListener("agenthub:file-context", event => {
        event.stopImmediatePropagation();
        event.preventDefault();
        window.offered.push(event.detail);
      }, true);
    });
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/${hash}`);
    return page;
  };
  return { cwd, source, notes, huge, first, other, store, session, open, errors };
}

const offered = page => page.evaluate(() => window.offered.at(-1));
const clipboard = page => page.evaluate(() => navigator.clipboard.readText());
const sessionHash = id => `#/s/${encodeURIComponent(id)}`;
const screenshots = process.env.AGENTHUB_FILE_ACTIONS_SCREENSHOTS;
const shot = async (page, name) => { if (screenshots) { await mkdir(screenshots, { recursive: true }); await page.screenshot({ path: join(screenshots, name) }); } };

test("copy path and add to context work from references, tool rows, the tree, changes and the preview", { timeout: 90000 }, async t => {
  const { source, first, open, errors } = await setup(t);
  const page = await open(sessionHash(first));
  const message = page.locator(".message-assistant .file-actions").first();
  await message.waitFor();
  const group = message.locator(".file-actions-group");
  await expect(group).toHaveCSS("opacity", "0");
  const reference = message.locator(".markdown-file-reference");
  const before = await reference.boundingBox();
  await reference.hover();
  await expect(group).toHaveCSS("opacity", "1");
  assert.deepEqual(await reference.boundingBox(), before, "revealing the actions does not move the reference");
  await shot(page, "reference.png");
  await group.getByRole("button", { name: `Copy path: ${source}` }).click();
  await expect(message.getByRole("status")).toHaveText("Path copied");
  assert.equal(await clipboard(page), source);
  await group.getByRole("button", { name: `Add to conversation context: ${source}` }).click();
  await expect(message.getByRole("status")).toHaveText("Added to context");
  assert.deepEqual(await offered(page), { sessionId: first, file: { path: source, name: "source.ts" } });
  await expect(page.locator(".file-panel")).toHaveCount(0);

  // The tool row keeps its collapse button free of nested buttons and does not toggle.
  const summary = page.locator(".tool-group > summary");
  if (await summary.count() && await summary.getAttribute("aria-expanded") === "false") await summary.click();
  const tool = page.locator(".tool-block.has-file-actions");
  const toggle = tool.locator(":scope > .block-toggle");
  await toggle.waitFor();
  const expanded = await toggle.getAttribute("aria-expanded");
  assert.equal(await page.locator("button button").count(), 0);
  await toggle.hover();
  await expect(tool.locator(".file-actions-group")).toHaveCSS("opacity", "1");
  await shot(page, "tool.png");
  await tool.getByRole("button", { name: /^Add to conversation context/ }).click();
  assert.equal((await offered(page)).file.path, source);
  assert.equal(await toggle.getAttribute("aria-expanded"), expanded);

  await page.getByRole("button", { name: "Files", exact: true }).click();
  const panel = page.locator(".file-panel");
  const entry = panel.getByRole("treeitem", { name: "source.ts" });
  await entry.hover();
  await shot(page, "tree.png");
  await entry.getByRole("button", { name: /^Add to conversation context/ }).click();
  assert.equal((await offered(page)).file.path, source);
  await expect(panel.getByRole("tab")).toHaveCount(0);

  await panel.getByRole("button", { name: "Changes", exact: true }).click();
  const change = panel.locator(".file-changes li").filter({ hasText: "source.ts" });
  await change.hover();
  await change.getByRole("button", { name: /^Copy path/ }).click();
  await expect(change.getByRole("status")).toBeVisible();
  assert.equal((await clipboard(page)).replaceAll("\\", "/"), source.replaceAll("\\", "/"));
  await expect(panel.getByRole("tab")).toHaveCount(0);
  await change.locator(".file-change").focus();
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement.classList.contains("file-change")), true);

  await panel.getByRole("button", { name: "File tree", exact: true }).click();
  await panel.getByRole("treeitem", { name: "notes.md" }).locator(".file-tree-name").click();
  const rendered = panel.locator(".file-markdown-preview .file-actions");
  await rendered.locator(".markdown-file-reference").hover();
  await rendered.getByRole("button", { name: /^Add to conversation context/ }).click();
  assert.equal((await offered(page)).file.path, source);
  const header = panel.locator(".file-preview-header .file-actions");
  await header.hover();
  await header.getByRole("button", { name: /^Add to conversation context/ }).click();
  assert.equal((await offered(page)).file.name, "notes.md");

  const touch = await open(sessionHash(first), { viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  const always = touch.locator(".message-assistant .file-actions-group").first();
  await expect(always).toHaveCSS("opacity", "1");
  await expect(always).toHaveCSS("position", "static");
  const chip = touch.locator(".message-file-item");
  const openButton = await chip.locator(".message-file-open-default").boundingBox();
  const chipActions = await chip.locator(".file-actions-group").boundingBox();
  assert.ok(chipActions.x + chipActions.width <= openButton.x + 1, "the attachment's default-app button does not cover its actions");
  await shot(touch, "touch.png");
  assert.deepEqual(errors, []);
});

test("source lines are selected by gutter or text selection and offered as an excerpt", { timeout: 90000 }, async t => {
  const { source, first, open, errors } = await setup(t);
  const page = await open(sessionHash(first));
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const panel = page.locator(".file-panel");
  await panel.getByRole("treeitem", { name: "source.ts" }).locator(".file-tree-name").click();
  const row = line => panel.locator(`.file-preview-line[data-file-line="${line}"]`);
  const gutter = line => row(line).locator("b");
  const bar = panel.locator(".file-line-bar");
  const selected = panel.locator(".file-preview-line.is-selected-line");
  await gutter(2).click();
  await expect(selected).toHaveCount(1);
  await gutter(4).click({ modifiers: ["Shift"] });
  await expect(selected).toHaveCount(3);
  await shot(page, "lines.png");
  await bar.getByRole("button", { name: "Add to context: line(s) 2-4" }).click();
  await expect(bar.getByRole("status")).toHaveText("Added to context");
  assert.deepEqual(await offered(page), { sessionId: first, file: { path: source, name: "source.ts", excerpt: { start: 2, end: 4, text: lines.slice(1, 4).join("\n") } } });
  await bar.getByRole("button", { name: "Copy path with lines" }).click();
  await expect.poll(() => clipboard(page)).toBe(`${source}:2-4`);
  await page.keyboard.press("Escape");
  await expect(bar).toHaveCount(0);
  await expect(panel.getByRole("tab")).toHaveCount(1);

  const from = await gutter(8).boundingBox(), to = await gutter(5).boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect(bar.getByRole("button", { name: "Add to context: line(s) 5-8" })).toBeVisible();
  await bar.getByRole("button", { name: "Clear selection" }).click();
  await expect(selected).toHaveCount(0);

  // Text ending at the start of line 13 covers lines 10 to 12 only.
  await panel.locator(".file-preview-code").evaluate(element => {
    const code = line => element.querySelector(`[data-file-line="${line}"] > code`);
    const range = document.createRange();
    range.setStart(code(10), 0);
    range.setEnd(code(13), 0);
    document.getSelection().removeAllRanges();
    document.getSelection().addRange(range);
  });
  await expect(bar.getByRole("button", { name: "Add to context: line(s) 10-12" })).toBeVisible();
  await expect(selected).toHaveCount(3);

  await panel.getByRole("treeitem", { name: "huge.txt" }).locator(".file-tree-name").click();
  await expect(bar).toHaveCount(0);
  await gutter(1).click();
  await expect(bar.getByRole("alert")).toHaveText("Selection is too large; select fewer lines");
  await expect(bar.getByRole("button", { name: "Add to context: line(s) 1" })).toBeDisabled();
  await panel.getByRole("tab", { name: "source.ts" }).click();
  await expect(selected).toHaveCount(0);

  // Markdown files reach line selection through the source view.
  await panel.getByRole("treeitem", { name: "notes.md" }).locator(".file-tree-name").click();
  await panel.getByRole("button", { name: "View source", exact: true }).click();
  await gutter(3).click();
  await expect(bar.getByRole("button", { name: "Add to context: line(s) 3" })).toBeVisible();
  assert.deepEqual(errors, []);
});

test("a sidebar directory opens the file panel beside its session or a new conversation", { timeout: 90000 }, async t => {
  const { cwd, source, first, other, open, errors } = await setup(t);
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 800 }]) {
    const page = await open("", { viewport });
    const browse = async () => {
      const bucket = page.getByRole("button", { name: "Temporary and tool directories" });
      const menu = page.getByRole("button", { name: `Directory menu · ${cwd}`, exact: true });
      await menu.or(bucket).first().waitFor();
      if (!await menu.isVisible()) await bucket.click();
      await menu.click();
      await page.getByRole("menuitem", { name: "Browse files" }).click();
    };
    await browse();
    await expect(page).toHaveURL(/#\/new/);
    const panel = page.locator(".file-panel");
    const entry = panel.getByRole("treeitem", { name: "source.ts" });
    await entry.locator(".file-tree-name").click();
    await panel.locator('.file-preview-line[data-file-line="1"] b').click();
    await panel.locator(".file-line-add").click();
    assert.deepEqual(await offered(page), { sessionId: undefined, file: { path: source, name: "source.ts", excerpt: { start: 1, end: 1, text: lines[0] } } });
    const bounds = await panel.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width + 1, `panel fits ${viewport.width}px`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await shot(page, `browse-${viewport.width}.png`);

    // With a session of the directory open the panel stays on it.
    await page.goto(new URL(sessionHash(first), page.url()).href);
    if (viewport.width > 900) {
      await browse();
      await expect(page).toHaveURL(new RegExp(encodeURIComponent(first)));
      await expect(panel).toBeVisible();
      await page.goto(new URL(sessionHash(other), page.url()).href);
      await browse();
      await expect(page).toHaveURL(/#\/new/);
      await expect(panel.getByRole("treeitem", { name: "source.ts" })).toBeVisible();
    }
  }
  assert.deepEqual(errors, []);
});

test("selected lines reach the composer of a session and of a new conversation", { timeout: 90000 }, async t => {
  const { cwd, first, session, store, open, errors } = await setup(t);
  store.upsertSession({ sessionId: session("first", "Actions session", cwd), nativeId: "first", machine: "actions", kind: "codex", title: "Actions session", cwd, status: "idle", updatedAt: new Date().toISOString(), capabilities: { liveDelta: true, status: true, control: true } });
  for (const hash of [sessionHash(first), `#/new?cwd=${encodeURIComponent(cwd)}`]) {
    const page = await open(hash, { realComposer: true });
    await page.getByRole("button", { name: "Files", exact: true }).click();
    const panel = page.locator(".file-panel");
    await panel.getByRole("treeitem", { name: "source.ts" }).locator(".file-tree-name").click();
    await panel.locator('.file-preview-line[data-file-line="2"] b').click();
    await panel.locator('.file-preview-line[data-file-line="4"] b').click({ modifiers: ["Shift"] });
    await panel.locator(".file-line-add").click();
    await expect(panel.locator(".file-line-bar").getByRole("status")).toHaveText("Added to context");
    await expect(page.locator(".attachment-strip .attachment-name")).toHaveText(["source.ts:2-4"]);
    await shot(page, hash.startsWith("#/new") ? "composer-new.png" : "composer-session.png");
    await page.close();
  }
  assert.deepEqual(errors, []);
});
