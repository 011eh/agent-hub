import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";
import { gutterMarkers, markersByLine, pairRows, sideText } from "../src/fileDiff.ts";

const keep = text => ({ type: "context", text });
const add = text => ({ type: "add", text });
const del = text => ({ type: "del", text });

test("diff pairs replacements, pads either side and preserves hunk offsets and highlighting indices", () => {
  const hunks = [
    { oldStart: 1, newStart: 1, lines: [keep("header"), del("a"), del("b"), add("A"), keep(""), add("B")] },
    { oldStart: 10, newStart: 10, lines: [del("c"), add("C"), add("D"), keep("end")] },
  ];
  const { rows, changes, additions, deletions, digits } = pairRows(hunks);
  assert.deepEqual([changes, additions, deletions, digits], [3, 4, 3, 2]);
  assert.deepEqual(rows.map(row => row.gap ?? [row.left?.number, row.right?.number, row.change, Boolean(row.first)]), [
    [1, 1, undefined, false], [2, 2, 0, true], [3, undefined, 0, false], [4, 3, undefined, false], [undefined, 4, 1, true],
    5, [10, 10, 2, true], [undefined, 11, 2, false], [11, 12, undefined, false],
  ]);
  for (const row of rows) for (const side of ["left", "right"]) {
    const cell = row[side];
    if (cell) assert.equal(sideText(hunks[cell.hunk], side).split("\n")[cell.index], cell.text);
  }
  assert.deepEqual(gutterMarkers(hunks), [
    { kind: "modified", start: 2, end: 2, original: ["a", "b"] },
    { kind: "added", start: 4, end: 4, original: [] },
    { kind: "modified", start: 10, end: 11, original: ["c"] },
  ]);
  assert.equal(markersByLine(hunks, 11, true).get(11)[0].first, false);
});

test("gutter distinguishes deletions before and after the only surviving line and defers partial EOF", () => {
  const hunks = [{ oldStart: 1, newStart: 1, lines: [del("before"), keep("kept"), del("after")] }];
  const marks = markersByLine(hunks, 1, true).get(1);
  assert.deepEqual(marks.map(mark => [mark.after, mark.marker.original]), [[false, ["before"]], [true, ["after"]]]);
  assert.equal(markersByLine(hunks, 1, false).get(1).length, 1);
  const deletion = [{ oldStart: 4, newStart: 3, lines: [del("gone")] }];
  assert.equal(pairRows(deletion).rows[0].gap, 3);
  assert.equal(gutterMarkers(deletion)[0].start, 4);
  assert.equal(gutterMarkers([{ oldStart: 1, newStart: 0, lines: [del("only")] }])[0].start, 1);
  assert.equal(pairRows([{ oldStart: 0, newStart: 1, lines: [add("new")] }]).rows[0].left, undefined);
  assert.deepEqual(pairRows([]).rows, []);
});

const start = [
  keep('import { readConfig } from "./config";'), keep(""), keep("export function loadSettings() {"),
  del('  const theme = "light";'), add('  const theme = readConfig("appearance.theme") ?? "system";'),
  keep('  const locale = readConfig("locale");'), keep(""),
  del('  console.log("Opening settings for", locale);'),
  keep("  return {"), keep("    theme,"), keep("    locale,"),
  add('    wrapLines: readConfig("editor.wrapLines") ?? true,'), add('    tabSize: 2,'),
  keep("  };"), keep("}"), keep(""),
];
const middle = Array.from({ length: 12 }, (_, i) => [
  keep(`export function getOption${i + 1}() {`), keep(`  return readConfig("editor.option${i + 1}");`), keep("}"), keep(""),
]).flat();
const end = [keep(""), keep("export function saveSettings() {"), keep('  const name = "editor";'),
  del("  return name;"), add("  return name.trim();"), keep("}")];
const count = (lines, skip) => lines.filter(line => line.type !== skip).length;
const hunks = [
  { oldStart: 1, newStart: 1, lines: start },
  { oldStart: count(start, "add") + middle.length + 1, newStart: count(start, "del") + middle.length + 1, lines: end },
];
const all = [{ oldStart: 1, newStart: 1, lines: [...start, ...middle, ...end] }];
const currentText = all[0].lines.filter(line => line.type !== "del").map(line => line.text).join("\n");

async function assertAligned(panel) {
  await expect.poll(() => panel.locator(".file-diff-pane").evaluateAll(panes => {
    if (panes.length !== 2 || panes[0].getBoundingClientRect().right > panes[1].getBoundingClientRect().left) return false;
    const [a, b] = panes.map(pane => Array.from(pane.querySelectorAll(".file-diff-row"), row => row.getBoundingClientRect()));
    return a.length > 0 && a.length === b.length && a.every((rect, i) => Math.abs(rect.y - b[i].y) < 0.1 && Math.abs(rect.height - b[i].height) < 0.1);
  })).toBe(true);
}

test("file changes, gutter originals, two-pane diff, scrolling, wrap, refresh and preferences across session and cwd browsing", { timeout: 60000 }, async t => {
  const screenshots = resolve("../data/tmp/ui");
  await mkdir(screenshots, { recursive: true });
  const cwd = resolve("../data/tmp/demo-project");
  const file = (relative, status, additions, deletions, extra) => ({ path: join(cwd, relative), relative, status, additions, deletions, binary: false, ...extra });
  const files = [
    file("src/settings.ts", "modified", 4, 3), file("src/theme.ts", "added", 1, 0), file("src/legacy.ts", "deleted", 0, 1),
    file("docs/guide.md", "renamed", 0, 0, { oldRelative: "docs/intro.md" }), file("notes.md", "untracked", 1, 0),
    file("images/logo.png", "modified", null, null, { binary: true }), file("data/items.json", "untracked", null, null),
  ];
  const [settings, theme, deleted, renamed, notes, binary, large] = files;
  const sessionId = "diff-ui:codex:demo";
  const store = new HubStore(":memory:", []);
  const server = new HubHttpServer(store, { machine: "diff-ui", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot: resolve("dist") });
  store.upsertSession({ sessionId, nativeId: "demo", machine: "diff-ui", kind: "codex", title: "编辑器设置", cwd, status: "idle", updatedAt: new Date().toISOString(), capabilities: { liveDelta: true, status: true, control: false } });
  const { port } = await server.listen();
  const browser = process.env.HUB_BROWSER_CDP ? await chromium.connectOverCDP(process.env.HUB_BROWSER_CDP)
    : await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1720, height: 880 }, reducedMotion: "reduce" });
  t.after(async () => { await context.close(); await browser.close(); await server.close(); store.close(); });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [], requests = [];
  page.on("pageerror", error => errors.push(error.message));
  let state = "outside";
  await page.route(/\/api\/(?:sessions\/[^/]+\/)?files\/(?:list|changes|diff|content)(?:\?|$)/, route => {
    const url = new URL(route.request().url());
    const op = url.pathname.split("/").at(-1);
    const path = url.searchParams.get("path");
    const context = url.searchParams.get("context");
    requests.push({ op, path, context, url });
    const ok = json => route.fulfill({ json });
    if (op === "list") {
      const src = join(cwd, "src");
      return ok({ path: path ?? cwd, entries: path === src ? [{ path: settings.path, name: "settings.ts", kind: "file", size: currentText.length }]
        : [{ path: src, name: "src", kind: "directory", size: null }], truncated: false });
    }
    if (state === "old") return route.fulfill({ status: 501 });
    if (op === "changes") return ok({ repo: state !== "outside", root: state === "outside" ? null : cwd, files: state === "ready" ? files : [], truncated: false });
    if (op === "content" && path === settings.path) return ok({ path, size: currentText.length, offset: 0, nextOffset: null, binary: false, content: currentText });
    const changed = files.find(file => file.path === path);
    if (!changed || op !== "diff") { errors.push(`Unexpected request ${url}`); return route.fulfill({ status: 404 }); }
    const blocks = changed === settings ? (context === "all" ? all : hunks)
      : changed === deleted ? [{ oldStart: 1, newStart: 0, lines: [del("export const old = true;")] }]
      : changed === renamed && context === "all" ? [{ oldStart: 1, newStart: 1, lines: [keep("# Guide")] }]
      : changed === theme || changed === notes ? [{ oldStart: 0, newStart: 1, lines: [add("new")] }] : [];
    return ok({ ...changed, tooLarge: changed === large, hunks: blocks });
  });
  const base = `http://127.0.0.1:${port}`;
  await page.goto(`${base}/#/s/${encodeURIComponent(sessionId)}`);
  await page.locator(".file-panel-toggle").click();
  const panel = page.locator(".file-panel");
  const button = name => panel.getByRole("button", { name, exact: true });
  const item = file => panel.locator(".file-change").filter({ hasText: file.relative.split("/").at(-1) });
  const shot = async name => {
    assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth), true);
    await panel.screenshot({ path: join(screenshots, `file-diff-${name}.png`) });
  };
  await button("改动").click();
  await expect(panel.getByText("当前目录不在 Git 仓库中")).toBeVisible();
  state = "empty";
  await button("刷新改动").click();
  await expect(panel.getByText("当前没有改动")).toBeVisible();
  state = "old";
  await button("刷新改动").click();
  await expect(panel.getByRole("alert")).toContainText("不支持查看 Git 改动");
  state = "ready";
  await button("刷新改动").click();
  await expect(panel.locator(".file-change")).toHaveCount(files.length);
  await expect(panel.locator(".file-change-status")).toHaveText(["M", "A", "D", "R", "U", "M", "U"]);
  await expect(item(settings).locator(".file-change-directory")).toHaveText("src");
  await expect(item(settings).locator(".file-change-counts")).toHaveText("+4 −3");
  await expect(item(renamed)).toHaveAttribute("title", /docs\/intro.md → docs\/guide.md/);
  await expect(item(binary)).toContainText("二进制");
  await expect(item(large).locator(".file-change-counts")).toHaveCount(0);
  await item(settings).press("ArrowDown");
  await expect(item(theme)).toBeFocused();
  await item(settings).click();
  const left = panel.locator('.file-diff-side[data-side="left"] .file-diff-pane');
  const right = panel.locator('.file-diff-side[data-side="right"] .file-diff-pane');
  await expect(left.locator(".is-del")).toHaveCount(3);
  await expect(right.locator(".is-add")).toHaveCount(4);
  await expect(left.locator(".is-del").first().locator("b")).toHaveText("4");
  await expect(left.locator(".is-del").first().locator("code")).toHaveText('const theme = "light";');
  await expect(right.locator(".is-add").first().locator("code")).toContainText("appearance.theme");
  await expect(left.locator(".file-syntax-token").first()).toBeVisible();
  await expect(left).toContainText("getOption12");
  assert.equal(requests.at(-1).context, "all");
  assert.equal(requests.at(-1).path, settings.path);
  assert.equal(requests.at(-1).url.pathname, `/api/sessions/${encodeURIComponent(sessionId)}/files/diff`);
  assert.equal(requests.some(request => request.op === "content"), false);
  await assertAligned(panel);
  await shot("full");
  const beforeRefresh = requests.filter(req => req.op === "diff").length;
  await button("刷新改动").click();
  await expect.poll(() => requests.filter(req => req.op === "diff").length).toBe(beforeRefresh + 1);
  await expect(left).toContainText("getOption12");
  await button("下一处改动").click();
  await expect(panel.locator(".file-diff-position")).toHaveText("2/4");
  await button("上一处改动").click();
  await expect(panel.locator(".file-diff-position")).toHaveText("1/4");
  await right.evaluate(pane => { pane.scrollTop = 215; });
  await expect.poll(() => left.evaluate(pane => pane.scrollTop)).toBe(215);
  await left.evaluate(pane => { pane.scrollTop = 95; });
  await expect.poll(() => right.evaluate(pane => pane.scrollTop)).toBe(95);
  await button("只看改动").click();
  await expect(left.locator(".is-gap")).toContainText("48");
  await expect(left).not.toContainText("getOption12");
  assert.equal(requests.at(-1).context, "3");
  await button("开启自动换行").click();
  await page.setViewportSize({ width: 1440, height: 820 });
  await expect(panel).toHaveAttribute("data-expanded", "true");
  await button("恢复停靠视图").click();
  await expect.poll(() => right.locator(".is-add").first().evaluate(row => row.clientHeight > parseFloat(getComputedStyle(row).lineHeight) * 1.5)).toBe(true);
  await assertAligned(panel);
  await page.evaluate(() => document.documentElement.style.setProperty("--text-sm", "16px"));
  await expect(left.locator("code").first()).toHaveCSS("font-size", "15px");
  await assertAligned(panel);
  await button("展开对比视图").click();
  await assertAligned(panel);
  await shot("changes");
  await button("返回文件预览").click();
  await expect(panel.locator(".file-preview-code")).toHaveClass(/is-wrapped/);
  await expect(panel.locator(".file-gutter-mark.is-added")).toHaveCount(2);
  const modified = panel.locator('[data-file-line="4"] .file-gutter-mark.is-modified');
  await modified.click();
  await expect(panel.locator(".file-gutter-original code")).toHaveText('const theme = "light";');
  await shot("gutter");
  await modified.press("Escape");
  await expect(panel.locator(".file-gutter-original")).toHaveCount(0);
  await panel.locator(".file-gutter-mark.is-added").last().click();
  await expect(panel.locator(".file-gutter-empty")).toContainText("新增内容");
  await panel.locator(".file-gutter-mark.is-deleted").click();
  await expect(panel.locator(".file-gutter-original code")).toContainText("Opening settings");
  await panel.locator(".file-gutter-diff").click();
  await expect(panel.locator(".file-diff-position")).toHaveText("2/4");
  await expect(panel.getByRole("tab")).toHaveCount(1);
  await button("目录树").click();
  await panel.getByRole("treeitem", { name: "src", exact: true }).press("Enter");
  await panel.getByRole("treeitem", { name: "settings.ts", exact: true }).press("Enter");
  await expect(modified).toBeVisible();
  await button("查看差异").click();
  await expect(panel.getByRole("tab")).toHaveCount(1);
  await button("改动").click();
  await item(deleted).click();
  await expect(left).toContainText("export const old");
  await expect(right.locator(".is-filler")).toHaveCount(1);
  assert.ok(!requests.some(req => req.op === "content" && req.path === deleted.path));
  await expect(panel.locator(".file-preview-diff")).toBeDisabled();
  await item(binary).click();
  await expect(panel.locator(".file-diff")).toContainText("无法对比二进制文件");
  await item(large).click();
  await expect(panel.locator(".file-diff")).toContainText("文件过大");
  await item(renamed).click();
  await expect(panel.locator(".file-diff")).toContainText("没有文本改动");
  await button("只看改动").click();
  await expect(left).toContainText("# Guide");
  await expect(right).toContainText("# Guide");
  await button("只看改动").click();
  await item(notes).click();
  await expect(right.locator(".is-add code")).toHaveText("new");
  await expect(left.locator(".is-filler")).toHaveCount(1);
  await expect(button("只看改动")).toHaveAttribute("aria-pressed", "true");
  await page.goto(`${base}/#/new?cwd=${encodeURIComponent(cwd)}&kind=codex`);
  await page.reload();
  await page.setViewportSize({ width: 390, height: 820 });
  await page.locator(".new-conversation-file-toggle").click();
  await button("改动").click();
  await item(settings).click();
  await expect(left.locator(".is-gap")).toHaveCount(1);
  assert.equal(requests.at(-1).url.pathname, "/api/files/diff");
  assert.equal(requests.at(-1).url.searchParams.get("cwd"), cwd);
  assert.ok(requests.some(req => req.url.pathname === "/api/files/changes" && req.url.searchParams.get("cwd") === cwd));
  await expect(button("关闭自动换行")).toBeVisible();
  await expect(button("只看改动")).toHaveAttribute("aria-pressed", "true");
  await assertAligned(panel);
  await shot("mobile");
  await button("关闭自动换行").click();
  await right.evaluate(pane => { pane.scrollLeft = 35; });
  assert.equal(await right.evaluate(pane => pane.scrollLeft), 35);
  assert.equal(await left.evaluate(pane => pane.scrollLeft), 0);
  await assertAligned(panel);
  await button("返回改动列表").click();
  await expect(item(settings)).toBeVisible();
  await item(notes).click();
  await expect(right.locator(".is-add code")).toHaveText("new");
  await expect(panel.getByRole("tab")).toHaveCount(2);
  await button("返回改动列表").click();
  await expect(item(settings)).toBeVisible();
  assert.deepEqual(errors, []);
});
