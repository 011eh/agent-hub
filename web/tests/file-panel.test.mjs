import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

test("file panel opens from the session header, previews tree and tool paths, isolates sessions, and overlays at 390px", { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-file-panel-"));
  const firstCwd = join(root, "first-session");
  const secondCwd = join(root, "second-session");
  const nestedDir = join(firstCwd, "nested");
  const sourceCwd = join(root, "development", "agent-hub", "packages", "interface", "workspace");
  const sourceDir = join(sourceCwd, "src", "features", "files", "components");
  await Promise.all([mkdir(firstCwd), mkdir(secondCwd)]);
  await mkdir(nestedDir);
  await mkdir(sourceDir, { recursive: true });
  const firstFile = join(firstCwd, "first.txt");
  const traceFile = join(firstCwd, "trace.txt");
  const mediaFile = join(firstCwd, "preview.mp4");
  const brokenFile = join(firstCwd, "missing-association.mp4");
  const scriptFile = join(firstCwd, "safe.ps1");
  const outsideFile = join(root, "outside.txt");
  const secondFile = join(secondCwd, "second.txt");
  const needleFile = join(nestedDir, "needle.txt");
  const sourceFile = join(sourceDir, "FilePreview.tsx");
  await writeFile(firstFile, "first file content\nsecond line\n");
  await writeFile(traceFile, Array.from({ length: 100 }, (_, index) => `trace line ${index + 1}`).join("\n"));
  await writeFile(mediaFile, Buffer.from("00000018667479706d703432", "hex"));
  await writeFile(brokenFile, Buffer.from("00000018667479706d703432", "hex"));
  await writeFile(scriptFile, "Write-Output 'safe to inspect'\n");
  await writeFile(outsideFile, "outside cwd content\n");
  await writeFile(secondFile, "second session content\n");
  await writeFile(needleFile, "loaded nested match\n");
  await writeFile(sourceFile, Array.from({ length: 240 }, (_, index) => `export const fileRow${String(index + 1).padStart(3, "0")} = { path: "src/features/files/components/FilePreview.tsx", label: "预览第 ${index + 1} 行", readOnly: true };`).join("\n"));
  const store = new HubStore(":memory:", []);
  const webRoot = process.env.AGENTHUB_TEST_WEB_ROOT || fileURLToPath(new URL("../dist", import.meta.url));
  const launches = [];
  const server = new HubHttpServer(store, { machine: "file-ui", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot }, undefined, undefined, undefined, async request => { launches.push(request); if (request.path === brokenFile) throw new Error("No associated app"); });
  const firstId = "file-ui:codex:first";
  const secondId = "file-ui:codex:second";
  const now = new Date().toISOString();
  const meta = (sessionId, nativeId, title, cwd) => ({ sessionId, nativeId, machine: "file-ui", kind: "codex", title, cwd, status: "idle", updatedAt: now, capabilities: { liveDelta: true, status: true, control: false } });
  store.upsertSession(meta(firstId, "first", "File browser session one", firstCwd));
  store.upsertSession(meta(secondId, "second", "File browser session two", secondCwd));
  const append = (sessionId, seq, event) => store.append({ sessionId, seq, ts: now, ...event });
  append(firstId, 0, { type: "message", role: "user", text: "Attached a file.", files: [{ name: "first.txt", path: firstFile }] });
  append(firstId, 0, { type: "message", role: "assistant", text: "Trace path `trace.txt:70`, media `preview.mp4`, broken media `missing-association.mp4`, script `safe.ps1`, and outside path `../outside.txt` are available below." });
  append(firstId, 0, { type: "tool_call", callId: "read-trace", name: "Read", input: { file_path: traceFile, offset: 70 } });
  append(firstId, 0, { type: "tool_call_update", callId: "read-trace", status: "completed", output: "trace read" });
  append(secondId, 0, { type: "message", role: "user", text: "Open the second session file.", files: [{ name: "second.txt", path: secondFile }] });
  const { port } = await server.listen();
  const browser = process.env.HUB_BROWSER_CDP
    ? await chromium.connectOverCDP(process.env.HUB_BROWSER_CDP)
    : await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const waitForFileOpen = () => page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/files/open") && response.request().method() === "POST");
  const screenshots = process.env.AGENTHUB_FILE_PANEL_SCREENSHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const screenshot = async (target, name) => {
    assert.equal(await target.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${name} has no page overflow`);
    assert.equal(await target.locator(".file-panel").evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && element.scrollWidth <= element.clientWidth;
    }), true, `${name} keeps the panel and its contents inside the viewport`);
    if (screenshots) await target.screenshot({ path: join(screenshots, name), fullPage: true });
  };
  try {
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(firstId)}`);
    const toggle = page.getByRole("button", { name: "Files", exact: true });
    await toggle.waitFor();
    const temporaryBucket = page.getByRole("button", { name: "Temporary and tool directories" });
    if (await temporaryBucket.count() && !await page.locator(`[data-session="${firstId}"]`).isVisible()) await temporaryBucket.click();
    assert.equal(await toggle.getAttribute("aria-pressed"), "false");
    await toggle.click();
    const panel = page.locator(".file-panel");
    await panel.waitFor();
    const firstChip = page.getByRole("button", { name: `Preview file in the file panel: ${firstFile}` });
    await firstChip.waitFor();
    const chipDefault = firstChip.locator("xpath=..").getByRole("button", { name: `Open file with the default app: ${firstFile}` });
    await chipDefault.hover();
    await page.waitForFunction(element => getComputedStyle(element).pointerEvents === "auto", await chipDefault.elementHandle());
    const chipOpen = waitForFileOpen();
    await chipDefault.click();
    assert.equal((await chipOpen).status(), 200);
    assert.deepEqual(launches[0], { path: firstFile, action: "open", text: false });
    await firstChip.click();
    await page.getByText("first file content", { exact: true }).waitFor();
    const tree = panel.getByRole("tree");
    const treePane = panel.locator(".file-tree-pane");
    const previewPane = panel.locator(".file-preview");
    assert.equal(await treePane.isVisible(), true, "wide layout keeps the directory tree visible during preview");
    assert.equal(await previewPane.isVisible(), true, "wide layout shows the preview beside the tree");
    const split = await page.evaluate(() => {
      const treeBounds = document.querySelector(".file-tree-pane").getBoundingClientRect();
      const previewBounds = document.querySelector(".file-preview").getBoundingClientRect();
      return { treeRight: treeBounds.right, previewLeft: previewBounds.left, treeWidth: treeBounds.width, previewWidth: previewBounds.width };
    });
    assert.ok(split.treeRight <= split.previewLeft + 1, "tree and preview occupy separate columns");
    assert.ok(split.treeWidth >= 190 && split.previewWidth >= 280, "both split panes remain usable");
    assert.ok((await page.locator(".conversation-pane").boundingBox()).width >= 480, "default panel width reserves 480px for the conversation");
    const treeFirst = panel.locator(".file-tree-item").filter({ hasText: "first.txt" });
    assert.equal(await treeFirst.locator("button").count(), 1, "default-app action remains separate from tree selection");
    const treeOpen = waitForFileOpen();
    await treeFirst.getByRole("button", { name: `Open file with the default app: ${firstFile}` }).click();
    assert.equal((await treeOpen).status(), 200);
    assert.deepEqual(launches[1], { path: firstFile, action: "open", text: false });
    await treeFirst.locator(".file-tree-row").click();
    await page.getByText("first file content", { exact: true }).waitFor();
    assert.equal(await panel.locator(".file-preview-header .file-preview-path > strong").innerText(), "first.txt");
    assert.equal(await panel.locator(".file-preview-line").first().locator("b").innerText(), "1");
    assert.equal(await panel.locator(".file-preview-relative").count(), 0, "a file in the working directory only shows its name once");
    assert.equal(await panel.locator(".file-preview-scroll").evaluate(element => {
      const preview = element.closest(".file-preview");
      const code = element.firstElementChild.getBoundingClientRect();
      return code.height >= element.clientHeight - 1
        && getComputedStyle(element).backgroundColor === getComputedStyle(element.firstElementChild).backgroundColor
        && Math.abs(element.getBoundingClientRect().bottom - preview.getBoundingClientRect().bottom) <= 1;
    }), true, "the code background fills the preview below a short file");

    const rootRow = tree.getByRole("treeitem", { name: "first-session", exact: true });
    const nestedRow = tree.getByRole("treeitem", { name: "nested", exact: true });
    const needleRow = tree.getByRole("treeitem", { name: "needle.txt", exact: true });
    const firstRow = tree.getByRole("treeitem", { name: "first.txt", exact: true });
    const traceRow = tree.getByRole("treeitem", { name: "trace.txt", exact: true });
    const assertRovingFocus = async row => {
      await expect(row).toBeFocused();
      assert.equal(await tree.locator('[role="treeitem"][tabindex="0"]').count(), 1, "the tree has one Tab entry point after a re-render");
      assert.equal(await row.getAttribute("tabindex"), "0");
    };
    await rootRow.focus();
    await rootRow.press("ArrowRight");
    await assertRovingFocus(nestedRow);
    await nestedRow.press("ArrowRight");
    await needleRow.waitFor();
    await assertRovingFocus(nestedRow);
    await nestedRow.press("ArrowRight");
    await assertRovingFocus(needleRow);
    await needleRow.press("ArrowDown");
    await assertRovingFocus(firstRow);
    await firstRow.press("ArrowUp");
    await assertRovingFocus(needleRow);
    await needleRow.press("ArrowLeft");
    await assertRovingFocus(nestedRow);
    await nestedRow.press("ArrowLeft");
    await expect(nestedRow).toHaveAttribute("aria-expanded", "false");
    await assertRovingFocus(nestedRow);
    await nestedRow.press("ArrowLeft");
    await assertRovingFocus(rootRow);
    await rootRow.press("ArrowLeft");
    await expect(rootRow).toHaveAttribute("aria-expanded", "false");
    await rootRow.press("ArrowRight");
    await expect(rootRow).toHaveAttribute("aria-expanded", "true");
    await rootRow.press("End");
    await assertRovingFocus(traceRow);
    await traceRow.press("Home");
    await assertRovingFocus(rootRow);
    await rootRow.press("ArrowRight");
    await nestedRow.press("Enter");
    await expect(nestedRow).toHaveAttribute("aria-expanded", "true");
    await nestedRow.press("ArrowRight");
    await assertRovingFocus(needleRow);
    await needleRow.press("Enter");
    await panel.getByText("loaded nested match", { exact: true }).waitFor();
    await expect(previewPane).toBeFocused();
    await firstRow.focus();
    await firstRow.press("Enter");
    await panel.getByText("first file content", { exact: true }).waitFor();

    const rowGeometry = () => tree.locator(".file-tree-row").evaluateAll(rows => rows.map(row => {
      const bounds = row.getBoundingClientRect();
      return { y: bounds.y, height: bounds.height };
    }));
    const compactRows = await rowGeometry();
    assert.ok(compactRows.length >= 8, "pitch check includes directories, a loaded child and file actions");
    for (let index = 0; index < compactRows.length; index++) {
      assert.equal(compactRows[index].height, 29, "directories and files have the same compact row height");
      if (index) assert.equal(compactRows[index].y - compactRows[index - 1].y, 29, "each row starts exactly 29px after the preceding row");
    }
    const rowAction = firstRow.getByRole("button", { name: `Open file with the default app: ${firstFile}` });
    await firstRow.focus();
    await expect(rowAction).toHaveCSS("opacity", "1");
    await page.keyboard.press("Tab");
    await expect(rowAction).toBeFocused();
    assert.deepEqual(await rowGeometry(), compactRows, "keyboard access to the open action leaves row positions unchanged");
    const actionBounds = await rowAction.boundingBox();
    const rowBounds = await treeFirst.boundingBox();
    assert.ok(actionBounds.x >= rowBounds.x + rowBounds.width - 32 && actionBounds.y >= rowBounds.y && actionBounds.y + actionBounds.height <= rowBounds.y + rowBounds.height);
    assert.equal(await firstRow.locator(".file-tree-row").evaluate(element => {
      const selected = getComputedStyle(element);
      const session = getComputedStyle(document.querySelector(".session-row.selected"));
      return selected.backgroundColor === session.backgroundColor && selected.boxShadow === session.boxShadow;
    }), true, "selected file rows use the session sidebar's full-row fill and border");
    const filter = panel.getByRole("searchbox", { name: "Filter loaded files" });
    await filter.fill("needle");
    await panel.getByRole("treeitem", { name: "needle.txt" }).waitFor();
    assert.equal(await panel.getByRole("treeitem", { name: "first.txt" }).count(), 0, "filter only shows loaded matches and their parent path");
    await filter.fill("not-loaded");
    await panel.getByText("No loaded files match", { exact: true }).waitFor();
    await filter.fill("");
    assert.equal(await panel.locator(".file-tree-filter label").evaluate(element => element.getBoundingClientRect().width <= 1), true, "the field has one visible label and a separate accessible name");
    const rootPathText = await panel.locator(".file-panel-root").innerText();
    assert.equal((rootPathText.match(/…/g) ?? []).length, 1, "middle truncation has exactly one ellipsis");
    assert.equal(rootPathText.includes("..."), false);
    assert.ok(rootPathText.endsWith("first-session"));

    const wrap = panel.locator(".file-preview-wrap");
    await expect(wrap).toHaveAccessibleName("Turn line wrapping on");
    await wrap.click();
    await expect(wrap).toHaveAttribute("aria-pressed", "true");
    assert.equal(await wrap.evaluate(element => getComputedStyle(element).backgroundColor !== "rgba(0, 0, 0, 0)"), true, "wrapping has a visible pressed fill");
    assert.equal(await panel.locator(".file-preview-code").getAttribute("class").then(value => value.includes("is-wrapped")), true);
    await screenshot(page, "filepanel-1440-light.png");
    await panel.getByRole("button", { name: "Turn line wrapping off" }).click();

    await page.getByRole("radio", { name: "Dark" }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    await screenshot(page, "filepanel-1440-dark.png");
    await page.getByRole("radio", { name: "Light" }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await page.setViewportSize({ width: 1000, height: 820 });
    const mediumBounds = await panel.boundingBox();
    assert.ok(mediumBounds && mediumBounds.width > 0 && mediumBounds.width <= 1000, "1000px layout keeps the panel within the viewport");
    if (mediumBounds.width >= 561) {
      assert.equal(await treePane.isVisible(), true);
      assert.equal(await previewPane.isVisible(), true);
      const mediumSplit = await page.evaluate(() => {
        const treeBounds = document.querySelector(".file-tree-pane").getBoundingClientRect();
        const previewBounds = document.querySelector(".file-preview").getBoundingClientRect();
        return { treeRight: treeBounds.right, previewLeft: previewBounds.left, treeWidth: treeBounds.width, previewWidth: previewBounds.width };
      });
      assert.ok(mediumSplit.treeRight <= mediumSplit.previewLeft + 1 && mediumSplit.treeWidth >= 190 && mediumSplit.previewWidth >= 280);
    } else {
      assert.equal(await treePane.isVisible(), false, "narrow panel width falls back to the single preview column");
      assert.equal(await previewPane.isVisible(), true);
    }
    await screenshot(page, "filepanel-1000.png");
    await page.setViewportSize({ width: 1250, height: 900 });
    await expect(treePane).toBeHidden();
    assert.ok((await page.locator(".conversation-pane").boundingBox()).width >= 480, "resizing keeps 480px for the conversation and switches the panel to one column");
    assert.equal(Number(await panel.getByRole("separator").getAttribute("aria-valuenow")), Math.round((await panel.boundingBox()).width), "the resize control reports the current constrained width");
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.locator(".tool-group > summary").click();
    const toolPath = page.locator(".tool-file-preview-path");
    await toolPath.waitFor();
    await toolPath.click();
    await page.getByText("trace line 70", { exact: true }).waitFor();
    assert.equal(await panel.locator(".file-preview-header .file-preview-path > strong").innerText(), "trace.txt");
    const scrollTop = await panel.locator(".file-preview-scroll").evaluate(element => element.scrollTop);
    assert.ok(scrollTop > 0, `expected tool offset to scroll preview, got ${scrollTop}`);
    const toolOpen = waitForFileOpen();
    await page.locator(".tool-file-path-actions").getByRole("button", { name: `Open file with the default app: ${traceFile}` }).click();
    assert.equal((await toolOpen).status(), 200);
    assert.deepEqual(launches[2], { path: traceFile, action: "open", text: false });

    const markdownPath = page.locator(".markdown-file-reference").filter({ hasText: "trace.txt:70" });
    await markdownPath.click();
    await page.getByText("trace line 70", { exact: true }).waitFor();
    assert.equal(await panel.locator(".file-preview-header .file-preview-path > strong").innerText(), "trace.txt");
    await page.locator(".markdown-file-reference").filter({ hasText: "../outside.txt" }).click();
    await page.getByText("outside cwd content", { exact: true }).waitFor();
    assert.equal(await panel.locator(".file-preview-relative").innerText(), "..");
    assert.equal(await panel.locator(".file-preview-relative").getAttribute("title"), outsideFile);
    const mediaReference = page.locator(".markdown-file-reference-wrap").filter({ hasText: "preview.mp4" });
    const markdownOpen = waitForFileOpen();
    await mediaReference.getByRole("button", { name: "Open file with the default app: preview.mp4" }).click();
    assert.equal((await markdownOpen).status(), 200);
    assert.deepEqual(launches[3], { path: mediaFile, action: "open", text: false });
    await mediaReference.getByRole("button", { name: "Preview file in the file panel: preview.mp4" }).click();
    await panel.locator(".file-preview-header .file-preview-path > strong").filter({ hasText: "preview.mp4" }).waitFor();
    await panel.getByText("This file type cannot be previewed in the panel", { exact: true }).waitFor();
    assert.ok(await panel.locator(".file-open-prominent").isVisible());
    assert.match(await panel.locator(".file-binary-size").innerText(), /\d+ B/);
    const binaryOpen = waitForFileOpen();
    await panel.locator(".file-open-prominent").click();
    assert.equal((await binaryOpen).status(), 200);
    assert.deepEqual(launches[4], { path: mediaFile, action: "open", text: false });
    const scriptReference = page.locator(".markdown-file-reference-wrap").filter({ hasText: "safe.ps1" });
    const scriptOpen = waitForFileOpen();
    await scriptReference.getByRole("button", { name: "Open file with the default app: safe.ps1" }).click();
    assert.equal((await scriptOpen).status(), 200);
    assert.deepEqual(launches[5], { path: scriptFile, action: "open", text: true });
    await scriptReference.locator(".file-open-feedback[role=status]").getByText("Opened in a text editor").waitFor();
    const brokenReference = page.locator(".markdown-file-reference-wrap").filter({ hasText: "missing-association.mp4" });
    const failedOpen = waitForFileOpen();
    await brokenReference.getByRole("button", { name: "Open file with the default app: missing-association.mp4" }).click();
    assert.equal((await failedOpen).status(), 500);
    await brokenReference.locator(".file-open-feedback[role=alert]").getByText(/Could not open this file/).waitFor();

    const separator = panel.getByRole("separator", { name: "Resize file panel" });
    await separator.press("Home");
    await separator.press("ArrowLeft");
    await expect(treePane).toBeHidden();
    await panel.getByRole("button", { name: "Close file panel" }).click();
    await toggle.click();
    assert.equal(Math.round((await panel.boundingBox()).width), 370, "a saved user width takes precedence over the calculated default");

    await page.route(`**/api/sessions/${encodeURIComponent(secondId)}/files/access`, route => route.fulfill({ json: { openAllowed: false } }));
    if (await temporaryBucket.count() && !await page.locator(`[data-session="${secondId}"]`).isVisible()) await temporaryBucket.click();
    await page.locator(`[data-session="${secondId}"]`).click();
    await page.waitForFunction(id => location.hash.includes(encodeURIComponent(id)), secondId);
    await page.locator(".file-panel-tree").waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".file-open-default").length === 0);
    assert.equal(await panel.locator(".file-preview.is-active").count(), 0);
    assert.equal(await panel.getByText("first.txt", { exact: true }).count(), 0);
    const secondChip = page.getByRole("button", { name: `Preview file in the file panel: ${secondFile}` });
    await secondChip.waitFor();
    assert.equal(await page.getByRole("button", { name: `Open file with the default app: ${secondFile}` }).count(), 0);
    const secondTreeRow = panel.locator(".file-tree-item").filter({ hasText: "second.txt" }).locator(".file-tree-row");
    await secondTreeRow.click();
    await panel.getByText("second session content", { exact: true }).waitFor();
    assert.equal(await panel.locator(".file-preview-actions .header-icon-button").count(), 2, "restricted sessions retain wrap and copy controls");
    assert.equal(await panel.locator(".file-open-prominent").count(), 0);
    await page.getByRole("radio", { name: "Light" }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");

    await page.setViewportSize({ width: 390, height: 800 });
    await page.waitForTimeout(100);
    const bounds = await panel.boundingBox();
    assert.ok(bounds);
    assert.equal(Math.round(bounds.width), 390);
    assert.equal(Math.round(bounds.x), 0);
    assert.ok(await panel.getByRole("button", { name: "Back to conversation" }).isVisible());
    assert.equal(await panel.locator(".file-tree-pane").isVisible(), false, "narrow layout uses a single preview column");
    assert.equal(await panel.locator(".file-preview").isVisible(), true);
    assert.equal(await panel.getByRole("button", { name: "Back to directory tree" }).isVisible(), true);
    await screenshot(page, "filepanel-390.png");
    await panel.getByRole("button", { name: "Back to conversation" }).click();
    assert.equal(await page.locator(".file-panel").count(), 0);

    const sourceId = "file-ui:codex:source";
    store.upsertSession(meta(sourceId, "source", "只读文件浏览器 · 长路径", sourceCwd));
    append(sourceId, 0, { type: "message", role: "user", text: "检查文件预览的路径、行号与自动换行。" });
    const chineseContext = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    try {
      await chineseContext.addInitScript(() => localStorage.setItem("hub.language", JSON.stringify("zh")));
      const chinesePage = await chineseContext.newPage();
      chinesePage.on("pageerror", error => errors.push(error.message));
      await chinesePage.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(sourceId)}`);
      await chinesePage.getByRole("button", { name: "文件", exact: true }).click();
      const chinesePanel = chinesePage.locator(".file-panel");
      for (const directory of ["src", "features", "files", "components"]) {
        await chinesePanel.getByRole("treeitem", { name: directory, exact: true }).locator(":scope > .file-tree-item").click();
      }
      await chinesePanel.getByRole("treeitem", { name: "FilePreview.tsx", exact: true }).press("Enter");
      await chinesePanel.locator('[data-file-line="240"]').waitFor();
      assert.equal(await chinesePanel.locator(".file-preview-line").count(), 240, "the long-source fixture includes 240 numbered lines");
      assert.equal(await chinesePanel.locator(".file-preview-relative").getAttribute("aria-label"), "src\\features\\files\\components");
      assert.equal(await chinesePanel.locator(".file-preview-relative").getAttribute("title"), sourceFile);
      const chineseRoot = await chinesePanel.locator(".file-panel-root").innerText();
      assert.equal((chineseRoot.match(/…/g) ?? []).length, 1);
      assert.ok(chineseRoot.endsWith("interface\\workspace"), "middle truncation retains the last two complete path segments when they fit");
      await chinesePanel.getByRole("button", { name: "开启自动换行" }).click();
      await chinesePanel.locator('[data-file-line="120"]').evaluate(element => element.scrollIntoView({ block: "start" }));
      assert.equal(await chinesePanel.locator(".file-preview-scroll").evaluate(element => element.scrollWidth <= element.clientWidth), true, "wrapped long lines stay within the preview");
      assert.equal(await chinesePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "Chinese UI has no page overflow");
      await screenshot(chinesePage, "filepanel-1440-zh-long-path.png");
    } finally { await chineseContext.close(); }

    const touchContext = await browser.newContext({ locale: "en-US", viewport: { width: 390, height: 800 }, hasTouch: true, reducedMotion: "reduce" });
    try {
      const touchPage = await touchContext.newPage();
      await touchPage.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(firstId)}`);
      await touchPage.getByRole("button", { name: "Files", exact: true }).tap();
      const touchAction = touchPage.getByRole("treeitem", { name: "first.txt", exact: true }).getByRole("button", { name: `Open file with the default app: ${firstFile}` });
      await expect(touchAction).toHaveCSS("opacity", "1");
      const touchOpen = touchPage.waitForResponse(response => new URL(response.url()).pathname.endsWith("/files/open") && response.request().method() === "POST");
      await touchAction.tap();
      assert.equal((await touchOpen).status(), 200, "touch users can activate the row's open action without hover");
    } finally { await touchContext.close(); }
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await browser.close();
    await server.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
