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
  const syntaxFile = join(firstCwd, "syntax.ts");
  const largeSyntaxFile = join(firstCwd, "large.ts");
  const imageFile = join(firstCwd, "preview.png");
  const markdownFile = join(firstCwd, "README.md");
  const traceFile = join(firstCwd, "trace.txt");
  const mediaFile = join(firstCwd, "preview.mp4");
  const brokenFile = join(firstCwd, "missing-association.mp4");
  const scriptFile = join(firstCwd, "safe.ps1");
  const outsideFile = join(root, "outside.txt");
  const secondFile = join(secondCwd, "second.txt");
  const needleFile = join(nestedDir, "needle.txt");
  const sourceFile = join(sourceDir, "FilePreview.tsx");
  await writeFile(firstFile, "first file content\nsecond line\n");
  await writeFile(syntaxFile, "export const answer: number = 42;\n// highlighted source\nfunction greet(name: string) { return `Hello ${name}`; }\n");
  await writeFile(largeSyntaxFile, `const large = "${"x".repeat(1_100_000)}";\n`);
  await writeFile(imageFile, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64"));
  await writeFile(markdownFile, "# Preview markdown\n\nThis is **formatted** markdown.\n\n- first item\n- second item\n");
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
  append(firstId, 0, { type: "message", role: "assistant", text: "Trace path `trace.txt:70`, media `preview.mp4`, broken media `missing-association.mp4`, script `safe.ps1`, outside path `../outside.txt`, duplicate `first.txt`, Markdown `README.md`, source `README.md:2`, and TypeScript `syntax.ts:2` are available below." });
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
    const chipDefault = page.locator(".message-file-item").filter({ has: firstChip }).getByRole("button", { name: `Open file with the default app: ${firstFile}` });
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
    const grip = panel.locator(".file-panel-grip");
    const geometry = () => page.evaluate(() => {
      const rect = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON();
      return { panel: rect(".file-panel"), conversation: rect(".conversation-pane"), sidebar: rect(".session-sidebar"), view: rect(".session-view") };
    });
    const rightDock = await geometry();
    assert.ok(rightDock.panel.left >= rightDock.conversation.right - 1, "the panel starts docked to the right of the conversation");
    const gripBox = await grip.boundingBox();
    const titleBox = await panel.locator(".file-panel-header h2").boundingBox();
    await page.mouse.move(titleBox.x + titleBox.width / 2, titleBox.y + titleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(rightDock.view.left + 20, titleBox.y + 120, { steps: 5 });
    await expect(page.locator(".file-panel-drop")).toHaveCount(0);
    await page.mouse.up();
    const startDrag = async targetX => {
      await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(targetX, gripBox.y + 120, { steps: 5 });
    };
    const leftTarget = rightDock.view.left + rightDock.view.width * 0.2;
    const rightTarget = rightDock.view.left + rightDock.view.width * 0.8;
    await startDrag(leftTarget);
    await expect(page.locator(".file-panel-drop")).toHaveAttribute("data-side", "left");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(page.locator(".file-panel-drop")).toHaveCount(0);
    assert.equal(await panel.count(), 1, "Escape aborts the drag without closing the panel");
    assert.equal(await panel.getByRole("tab").count(), 1, "Escape during a drag does not close the preview tab");
    assert.ok((await geometry()).panel.left >= (await geometry()).conversation.right - 1, "Escape keeps the right dock");
    await startDrag(leftTarget);
    await grip.dispatchEvent("pointercancel", { pointerId: 1, bubbles: true });
    await page.mouse.up();
    await expect(page.locator(".file-panel-drop")).toHaveCount(0);
    assert.ok((await geometry()).panel.left >= (await geometry()).conversation.right - 1, "pointer cancel keeps the right dock");
    await startDrag(leftTarget);
    await expect(page.locator(".file-panel-drop")).toHaveAttribute("data-side", "left");
    await page.mouse.up();
    await expect(page.locator(".file-panel-drop")).toHaveCount(0);
    const leftDock = await geometry();
    assert.ok(leftDock.panel.right <= leftDock.conversation.left + 1, `left dock sits before the conversation: ${JSON.stringify(leftDock)}`);
    assert.ok(leftDock.panel.left >= leftDock.sidebar.right - 1, `left dock sits after the sidebar: ${JSON.stringify(leftDock)}`);
    const dockSeparator = panel.getByRole("separator", { name: "Resize file panel" });
    const separatorBox = await dockSeparator.boundingBox();
    assert.ok(separatorBox.x + separatorBox.width / 2 > leftDock.panel.left + leftDock.panel.width - 4 && separatorBox.x + separatorBox.width / 2 <= leftDock.panel.right + 4,
      "left dock keeps the resize handle on the panel's right edge");
    assert.equal(await panel.evaluate(element => getComputedStyle(element).borderRightWidth), "1px", "left dock puts the border on the right");
    const leftWidth = leftDock.panel.width;
    await dockSeparator.press("ArrowLeft");
    const narrowed = (await geometry()).panel.width;
    assert.ok(narrowed <= leftWidth - 9, `ArrowLeft narrows a left-docked panel: ${leftWidth} -> ${narrowed}`);
    await dockSeparator.press("ArrowRight");
    assert.ok(Math.abs((await geometry()).panel.width - leftWidth) <= 1, "ArrowRight restores the left-docked panel width");
    const handle = await dockSeparator.boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 - 40, handle.y + handle.height / 2, { steps: 4 });
    await page.mouse.up();
    assert.ok((await geometry()).panel.width <= leftWidth - 35, "dragging the left-docked handle left narrows the panel");
    await page.mouse.move(handle.x + handle.width / 2 - 40, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2, { steps: 4 });
    await page.mouse.up();
    assert.ok(Math.abs((await geometry()).panel.width - leftWidth) <= 1, "dragging the left-docked handle right widens the panel");
    await toggle.click();
    await toggle.click();
    const reopened = await geometry();
    assert.ok(reopened.panel.right <= reopened.conversation.left + 1 && reopened.panel.left >= reopened.sidebar.right - 1, "the left dock is restored after reopening");
    await page.reload();
    await toggle.waitFor();
    await toggle.click();
    await panel.waitFor();
    const reloaded = await geometry();
    assert.ok(reloaded.panel.right <= reloaded.conversation.left + 1 && reloaded.panel.left >= reloaded.sidebar.right - 1, "the left dock is restored after a reload");
    await panel.getByRole("button", { name: "Dock to the right" }).click();
    const backRight = await geometry();
    assert.ok(backRight.panel.left >= backRight.conversation.right - 1 && backRight.panel.right <= backRight.view.right + 1, "the side button docks the panel back to the right");
    await expect(panel.getByRole("button", { name: "Dock to the left" })).toBeVisible();
    await toggle.click();
    await page.locator(`[data-sidebar-session="${firstId}"]`).hover();
    await page.getByRole("button", { name: /· File browser session one$/ }).and(page.locator(".row-more-button")).click();
    await page.getByRole("menuitem", { name: "Open file window" }).click();
    await panel.waitFor();
    await firstChip.click();
    const treeFirst = panel.locator(".file-tree-item").filter({ hasText: "first.txt" });
    assert.equal(await treeFirst.locator(".file-tree-row button").count(), 0, "row actions remain separate from tree selection");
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

    const previewTabs = panel.getByRole("tablist");
    await previewTabs.waitFor();
    assert.equal(await previewTabs.getByRole("tab").count(), 1, "opening a file creates one preview tab");
    await expect(previewTabs.getByRole("tab").first()).toHaveAttribute("aria-selected", "true");
    const syntaxRow = panel.getByRole("treeitem", { name: "syntax.ts", exact: true });
    await syntaxRow.locator(".file-tree-row").click();
    await panel.getByText(/highlighted source/).waitFor();
    assert.equal(await previewTabs.getByRole("tab").count(), 2, "a second file adds a second tab");
    assert.ok(await panel.locator(".file-preview-code .file-syntax-token").count() > 0, "source text contains syntax tokens");
    const syntaxColors = await panel.locator(".file-preview-code").evaluate(element => {
      const keyword = element.querySelector(".hljs-keyword");
      const number = element.querySelector(".hljs-number");
      const base = element.querySelector("code");
      return { keyword: keyword && getComputedStyle(keyword).color, number: number && getComputedStyle(number).color, base: base && getComputedStyle(base).color };
    });
    assert.ok(syntaxColors.keyword && syntaxColors.number && syntaxColors.keyword !== syntaxColors.number && syntaxColors.keyword !== syntaxColors.base,
      "syntax token colors differ from each other and from the plain source color");
    const largeSyntaxRow = panel.getByRole("treeitem", { name: "large.ts", exact: true });
    await largeSyntaxRow.locator(".file-tree-row").click();
    await expect(panel.locator(".file-preview-scroll")).toContainText("const large");
    assert.equal(await panel.locator(".file-preview-code .file-syntax-token").count(), 0, "large source skips syntax parsing to keep the preview responsive");
    await expect(panel.getByRole("button", { name: "Load more content" })).toBeVisible();
    await panel.getByRole("button", { name: "Load more content" }).click();
    await expect(panel.getByRole("button", { name: "Load more content" })).toHaveCount(0);
    assert.ok(await panel.locator(".file-preview-code").evaluate(element => element.textContent.length > 1_048_576), "load more appends content to the active tab");
    assert.equal(await previewTabs.getByRole("tab").count(), 3, "large files also remain available as tabs");
    const imageRow = panel.getByRole("treeitem", { name: "preview.png", exact: true });
    await imageRow.locator(".file-tree-row").click();
    await page.waitForFunction(() => { const image = document.querySelector(".file-image-preview img"); return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0; });
    assert.equal(await panel.locator(".file-image-preview img").getAttribute("alt"), "preview.png", "image files keep the image preview path");
    assert.equal(await previewTabs.getByRole("tab").count(), 4, "image previews also use a tab");
    await previewTabs.getByRole("tab", { name: /syntax\.ts/ }).click();
    await panel.getByText(/highlighted source/).waitFor();
    await previewTabs.getByRole("tab", { name: /first\.txt/ }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(previewTabs.getByRole("tab", { name: /syntax\.ts/ })).toBeFocused();
    await expect(previewTabs.getByRole("tab", { name: /syntax\.ts/ })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowLeft");
    await expect(previewTabs.getByRole("tab", { name: /first\.txt/ })).toBeFocused();
    await previewTabs.getByRole("tab", { name: /first\.txt/ }).click();
    await panel.getByText("first file content", { exact: true }).waitFor();
    assert.equal(await previewTabs.getByRole("tab", { name: /first\.txt/ }).getAttribute("aria-selected"), "true");
    await previewTabs.getByRole("tab", { name: /syntax\.ts/ }).click();
    await panel.getByText(/highlighted source/).waitFor();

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
    const filter = panel.getByRole("searchbox", { name: "Search files" });
    await filter.fill("needle");
    await panel.getByRole("option", { name: "needle.txt" }).waitFor();
    assert.equal(await panel.getByRole("option", { name: "first.txt" }).count(), 0, "search lists only matching files");
    await filter.fill("not-loaded");
    await panel.getByText("No matching files", { exact: true }).waitFor();
    await filter.fill("");
    assert.equal(await panel.locator(".file-tree-filter label").evaluate(element => element.getBoundingClientRect().width <= 1), true, "the field has one visible label and a separate accessible name");
    const currentLevel = panel.locator(".file-panel-root [aria-current]");
    assert.equal(await currentLevel.innerText(), "first-session");
    assert.equal(await currentLevel.evaluate(element => element.scrollWidth <= element.clientWidth), true, "the current directory is not truncated");
    const parentLevel = panel.locator(".file-panel-root button").nth(-2);
    const parentPath = await parentLevel.getAttribute("title");
    await parentLevel.click();
    await panel.locator(".file-tree-row").filter({ hasText: "first-session" }).first().waitFor();
    assert.equal(await panel.locator(".file-panel-root").getAttribute("aria-label"), parentPath);
    await expect(panel.locator(".file-panel-root button").last()).toHaveAttribute("title", parentPath);
    await panel.getByRole("button", { name: "Back to working directory" }).click();
    await expect(currentLevel).toHaveText("first-session");

    const wrap = panel.locator(".file-preview-wrap");
    await expect(wrap).toHaveAccessibleName("Turn line wrapping on");
    await wrap.click();
    await expect(wrap).toHaveAttribute("aria-pressed", "true");
    assert.equal(await wrap.evaluate(element => getComputedStyle(element).backgroundColor !== "rgba(0, 0, 0, 0)"), true, "wrapping has a visible pressed fill");
    assert.equal(await panel.locator(".file-preview-code").getAttribute("class").then(value => value.includes("is-wrapped")), true);
    await previewTabs.getByRole("tab", { name: /syntax\.ts/ }).click();
    await panel.getByText(/highlighted source/).waitFor();
    await expect(wrap).toHaveAttribute("aria-pressed", "true"); // wrapping applies to every file
    await screenshot(page, "filepanel-1440-light-highlighted.png");
    await panel.getByRole("button", { name: "Turn line wrapping off" }).click();

    await page.getByRole("radio", { name: "Dark" }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    await screenshot(page, "filepanel-1440-dark-highlighted.png");
    await page.getByRole("radio", { name: "Light" }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
    await previewTabs.getByRole("tab", { name: /first\.txt/ }).click();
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
    await page.waitForFunction(() => { const panel = document.querySelector(".file-panel"); const separator = panel?.querySelector('[role="separator"]'); return Number(separator?.getAttribute("aria-valuenow")) === Math.round(panel?.getBoundingClientRect().width ?? -1); });
    assert.equal(Number(await panel.getByRole("separator").getAttribute("aria-valuenow")), Math.round((await panel.boundingBox()).width), "the resize control reports the current constrained width");
    await page.setViewportSize({ width: 1440, height: 900 });

    const markdownPath = page.locator(".markdown-file-reference").filter({ hasText: "trace.txt:70" });
    await markdownPath.click();
    await page.getByText("trace line 70", { exact: true }).waitFor();
    assert.equal(await panel.locator(".file-preview-header .file-preview-path > strong").innerText(), "trace.txt");
    await expect(panel.locator('[data-file-line="70"]')).toHaveClass(/is-target/);
    assert.ok(await panel.locator(".file-preview-scroll").evaluate(element => element.scrollTop > 0), "line references scroll the active tab to the target line");
    const duplicateReference = page.locator(".markdown-file-reference").filter({ hasText: "first.txt" });
    await duplicateReference.click();
    await page.getByText("first file content", { exact: true }).waitFor();
    assert.equal(await previewTabs.getByRole("tab").count(), 6, "a relative timeline reference focuses the resolved existing tab");
    assert.equal(await previewTabs.getByRole("tab", { name: /first\.txt/ }).getAttribute("aria-selected"), "true");
    const markdownReference = page.locator(".markdown-file-reference").filter({ hasText: "README.md" }).filter({ hasNotText: ":2" });
    await markdownReference.click();
    await panel.getByRole("heading", { name: "Preview markdown", exact: true }).waitFor();
    assert.equal(await panel.locator("strong").filter({ hasText: "formatted" }).count(), 1, "Markdown previews render formatted text by default");
    assert.equal(await previewTabs.getByRole("tab").count(), 7, "opening Markdown adds one tab");
    const markdownToggle = panel.locator(".file-markdown-toggle");
    await markdownToggle.waitFor();
    await expect(markdownToggle).toHaveAccessibleName(/source/i);
    await markdownToggle.click();
    await panel.locator('[data-file-line="1"]').waitFor();
    assert.equal(await panel.getByRole("heading", { name: "Preview markdown", exact: true }).count(), 0, "the Markdown source toggle hides rendered content");
    assert.ok(await panel.locator(".file-preview-code .file-syntax-token").count() > 0, "Markdown source uses syntax highlighting");
    await markdownToggle.click();
    await panel.getByRole("heading", { name: "Preview markdown", exact: true }).waitFor();
    const markdownSourceReference = page.locator(".markdown-file-reference").filter({ hasText: "README.md:2" });
    await markdownSourceReference.click();
    await panel.locator('[data-file-line="2"]').waitFor();
    assert.equal(await panel.getByRole("heading", { name: "Preview markdown", exact: true }).count(), 0, "a Markdown reference with a line number opens source view");
    const syntaxReference = page.locator(".markdown-file-reference").filter({ hasText: "syntax.ts:2" });
    await syntaxReference.click();
    await panel.getByText(/highlighted source/).waitFor();
    assert.equal(await previewTabs.getByRole("tab").count(), 7, "a relative TypeScript reference focuses the existing resolved tab");
    await panel.locator('[data-file-line="2"]').waitFor();
    await page.locator(".markdown-file-reference").filter({ hasText: "../outside.txt" }).click();
    await page.getByText("outside cwd content", { exact: true }).waitFor();
    assert.equal(await panel.locator(".file-preview-relative").innerText(), "..");
    assert.equal(await panel.locator(".file-preview-relative").getAttribute("title"), outsideFile);
    const mediaReference = page.locator(".markdown-file-reference").filter({ hasText: "preview.mp4" });
    await mediaReference.click();
    await panel.locator(".file-preview-header .file-preview-path > strong").filter({ hasText: "preview.mp4" }).waitFor();
    await panel.getByText("This file type cannot be previewed in the panel", { exact: true }).waitFor();
    assert.ok(await panel.locator(".file-open-prominent").isVisible());
    assert.match(await panel.locator(".file-binary-size").innerText(), /\d+ B/);
    const reveal = waitForFileOpen();
    await panel.getByRole("button", { name: "Show in folder" }).click();
    assert.equal((await reveal).status(), 200);
    assert.deepEqual(launches[2], { path: mediaFile, action: "reveal", text: false });
    const binaryOpen = waitForFileOpen();
    await panel.locator(".file-open-prominent").click();
    assert.equal((await binaryOpen).status(), 200);
    assert.deepEqual(launches[3], { path: mediaFile, action: "open", text: false });

    const tabCloseButtons = panel.locator(".file-preview-tab-close");
    const tabsBeforeClose = await previewTabs.getByRole("tab").count();
    assert.ok(tabsBeforeClose >= 1, "preview tabs remain available after timeline actions");
    await tabCloseButtons.first().click();
    await expect(previewTabs.getByRole("tab")).toHaveCount(tabsBeforeClose - 1);
    for (let index = 1; index < tabsBeforeClose; index++) {
      if (!await tabCloseButtons.count()) break;
      await tabCloseButtons.first().click();
    }
    await expect(previewTabs.getByRole("tab")).toHaveCount(0);
    await expect(previewPane).toBeHidden();
    await expect(treePane).toBeVisible();

    const separator = panel.getByRole("separator", { name: "Resize file panel" });
    await separator.press("Home");
    await separator.press("ArrowLeft");
    await expect(treePane).toBeVisible();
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
      assert.equal(await chinesePanel.locator(".file-panel-root [aria-current]").innerText(), "workspace");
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

test("new-conversation file browsing, tree/preview widths, splitter, selection chrome, and tree indentation", { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-file-panel-extra-"));
  const firstCwd = join(root, "work-one");
  const secondCwd = join(root, "work-two");
  await Promise.all([mkdir(firstCwd), mkdir(secondCwd), mkdir(join(firstCwd, "nested"), { recursive: true })]);
  const firstFile = join(firstCwd, "first.txt");
  const nestedFile = join(firstCwd, "nested", "deep.txt");
  const secondFile = join(secondCwd, "second.txt");
  await writeFile(firstFile, "first file content\n");
  await writeFile(nestedFile, "nested file content\n");
  await writeFile(secondFile, "second file content\n");
  const store = new HubStore(":memory:", []);
  const webRoot = process.env.AGENTHUB_TEST_WEB_ROOT || fileURLToPath(new URL("../dist", import.meta.url));
  const server = new HubHttpServer(store, { machine: "file-ui", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot }, undefined, undefined, undefined, async () => {});
  const baseId = "file-ui:codex:extra-base";
  const now = new Date().toISOString();
  store.upsertSession({ sessionId: baseId, nativeId: "extra-base", machine: "file-ui", kind: "codex", title: "Extra file panel base", cwd: firstCwd, status: "idle", updatedAt: now, capabilities: { liveDelta: true, status: true, control: false } });
  const { port } = await server.listen();
  const browser = process.env.HUB_BROWSER_CDP
    ? await chromium.connectOverCDP(process.env.HUB_BROWSER_CDP)
    : await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const fileRequests = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/files/")) fileRequests.push(url);
  });
  const base = `http://127.0.0.1:${port}`;
  const geometry = () => page.evaluate(() => {
    const rect = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON();
    return { panel: rect(".file-panel"), conversation: rect(".conversation-pane"), tree: rect(".file-tree-pane"), preview: rect(".file-preview"), splitter: rect(".file-tree-resize") };
  });
  try {
    await page.goto(`${base}/#/new?cwd=&kind=codex`);
    const newToggle = page.locator(".new-conversation-file-toggle");
    await newToggle.waitFor();
    assert.equal(await newToggle.isDisabled(), true, "the new-conversation file toggle is disabled without a directory");
    assert.equal(await page.locator(".file-panel").count(), 0);
    await page.evaluate(cwd => { location.hash = `#/new?cwd=${encodeURIComponent(cwd)}&kind=codex`; }, firstCwd);
    await page.waitForFunction(() => !document.querySelector(".new-conversation-file-toggle")?.disabled);
    await newToggle.click();
    const panel = page.locator(".file-panel");
    await panel.waitFor();
    await panel.locator(".file-tree-row").filter({ hasText: "first.txt" }).waitFor();
    assert.equal(await panel.locator(".file-panel-root").getAttribute("aria-label"), firstCwd);
    assert.ok(fileRequests.some(url => url.pathname === "/api/files/list" && url.searchParams.get("cwd") === firstCwd), "new-conversation browsing uses the cwd file API");
    await panel.locator(".file-tree-row").filter({ hasText: "first.txt" }).click();
    await page.getByText("first file content", { exact: true }).waitFor();
    assert.ok(fileRequests.some(url => url.pathname === "/api/files/content" && url.searchParams.get("cwd") === firstCwd && url.searchParams.get("path") === firstFile), "new-conversation previews use the cwd file API");
    assert.equal(await panel.locator(".file-open-default").count(), 0, "new-conversation browsing hides session-scoped default-app actions");
    await page.evaluate(cwd => { location.hash = `#/new?cwd=${encodeURIComponent(cwd)}&kind=codex`; }, secondCwd);
    await panel.locator(".file-tree-row").filter({ hasText: "second.txt" }).waitFor();
    assert.equal(await panel.locator(".file-tree-row").filter({ hasText: "first.txt" }).count(), 0, "the panel follows a directory change");
    assert.equal(await panel.locator(".file-panel-root").getAttribute("aria-label"), secondCwd);
    assert.ok(fileRequests.some(url => url.pathname === "/api/files/list" && url.searchParams.get("cwd") === secondCwd));
    await page.evaluate(cwd => { location.hash = `#/new?cwd=${encodeURIComponent(cwd)}&kind=codex&machine=remote-machine`; }, secondCwd);
    await page.waitForFunction(() => document.querySelector(".new-conversation-file-toggle")?.disabled === true);
    assert.equal(await page.locator(".file-panel").count(), 0, "remote machines do not expose the file panel");
    assert.equal(await newToggle.getAttribute("title"), "File browsing on remote machines is unavailable from the new-conversation page");

    await page.goto(`${base}/#/s/${encodeURIComponent(baseId)}`);
    await page.locator(".conversation-pane").waitFor();
    const toggle = page.locator(".file-panel-toggle");
    await toggle.waitFor();
    await toggle.click();
    const sessionPanel = page.locator(".file-panel");
    await sessionPanel.waitFor();
    await sessionPanel.locator(".file-tree-row").filter({ hasText: "first.txt" }).waitFor();

    const treeOnlyWidth = Math.round((await geometry()).panel.width);
    assert.ok(treeOnlyWidth <= 400, `tree-only panel is narrow: ${treeOnlyWidth}`);
    assert.equal(await sessionPanel.locator(".file-preview.is-active").count(), 0);
    await sessionPanel.locator(".file-tree-row").filter({ hasText: "first.txt" }).click();
    await page.getByText("first file content", { exact: true }).waitFor();
    const previewDefaultWidth = Math.round((await geometry()).panel.width);
    assert.ok(previewDefaultWidth > treeOnlyWidth + 100, `opening a file widens the panel: ${treeOnlyWidth} -> ${previewDefaultWidth}`);
    const panelSeparator = sessionPanel.getByRole("separator", { name: "Resize file panel" });
    assert.ok(Number(await panelSeparator.getAttribute("aria-valuemax")) >= 500, "the desktop fixture has room for a 500px preview");
    await panelSeparator.press("Home");
    for (let index = 0; index < 14; index++) await panelSeparator.press("ArrowLeft");
    assert.equal(Math.round((await geometry()).panel.width), 500);
    assert.equal(await page.evaluate(() => localStorage.getItem("hub.filePanelPreviewWidth")), "500");
    await sessionPanel.locator(".file-preview-tab-close").click();
    await expect(sessionPanel.locator(".file-preview.is-active")).toHaveCount(0);
    assert.equal(Math.round((await geometry()).panel.width), treeOnlyWidth, "closing the last tab shrinks back to the tree width");
    for (let index = 0; index < 3; index++) await panelSeparator.press("ArrowLeft");
    assert.equal(Math.round((await geometry()).panel.width), treeOnlyWidth + 30);
    assert.equal(await page.evaluate(() => localStorage.getItem("hub.filePanelTreeWidth")), String(treeOnlyWidth + 30));
    await sessionPanel.locator(".file-tree-row").filter({ hasText: "first.txt" }).click();
    await page.getByText("first file content", { exact: true }).waitFor();
    assert.equal(Math.round((await geometry()).panel.width), 500, "opening a file restores the saved preview width");
    await sessionPanel.locator(".file-preview-tab-close").click();
    await expect(sessionPanel.locator(".file-preview.is-active")).toHaveCount(0);
    assert.equal(Math.round((await geometry()).panel.width), treeOnlyWidth + 30, "closing the last tab restores the saved tree width");
    await sessionPanel.locator(".file-tree-row").filter({ hasText: "first.txt" }).click();
    await page.getByText("first file content", { exact: true }).waitFor();

    await panelSeparator.press("Home");
    assert.equal(Math.round((await geometry()).panel.width), 360);
    assert.equal(await sessionPanel.locator(".file-tree-pane").isVisible(), false, "below a 480px container the workspace uses one column");
    for (let index = 0; index < 12; index++) await panelSeparator.press("ArrowLeft");
    assert.equal(Math.round((await geometry()).panel.width), 480);
    assert.equal(await sessionPanel.locator(".file-tree-pane").isVisible(), false, "a 480px panel keeps a 479px container in one column");
    await panelSeparator.press("ArrowLeft");
    assert.equal(Math.round((await geometry()).panel.width), 490);
    assert.equal(await sessionPanel.locator(".file-tree-pane").isVisible(), true, "side-by-side layout starts at a 480px container width");
    await panelSeparator.press("End");
    const wideWidth = Math.round((await geometry()).panel.width);
    assert.ok(wideWidth >= 600, `the desktop fixture has room for a wide panel: ${wideWidth}`);

    const splitter = sessionPanel.getByRole("separator", { name: "Resize file tree" });
    await expect(splitter).toBeVisible();
    const initialSplit = await geometry();
    assert.ok(initialSplit.tree.width >= 190 && initialSplit.preview.width >= 280, "both split panes remain usable");
    assert.ok(initialSplit.splitter.width >= 6 && Math.abs(initialSplit.splitter.left + initialSplit.splitter.width / 2 - initialSplit.tree.right) <= 4, "the splitter hit area straddles the tree boundary");
    const splitBox = await splitter.boundingBox();
    await page.mouse.move(splitBox.x + splitBox.width / 2, splitBox.y + 100);
    await page.mouse.down();
    await page.mouse.move(splitBox.x + splitBox.width / 2 + 40, splitBox.y + 100, { steps: 4 });
    await page.mouse.up();
    const draggedSplit = await geometry();
    assert.ok(draggedSplit.tree.width >= initialSplit.tree.width + 35, "dragging the splitter widens the tree");
    assert.ok(Math.abs(draggedSplit.panel.width - initialSplit.panel.width) <= 1, "dragging the splitter does not resize the panel");
    const draggedTreeWidth = Math.round(draggedSplit.tree.width);
    assert.equal(await page.evaluate(() => localStorage.getItem("hub.filePanelTreePaneWidth")), String(draggedTreeWidth));
    assert.equal(await page.evaluate(() => getSelection().toString()), "", "dragging the splitter leaves no text selection");
    await splitter.press("ArrowLeft");
    assert.ok(Math.abs((await geometry()).tree.width - (draggedTreeWidth - 10)) <= 1, "ArrowLeft narrows the tree pane");
    await splitter.press("ArrowRight");
    assert.ok(Math.abs((await geometry()).tree.width - draggedTreeWidth) <= 1, "ArrowRight widens the tree pane");
    await splitter.press("Home");
    assert.ok(Math.abs((await geometry()).tree.width - 200) <= 1, "Home sets the tree pane minimum");
    await splitter.press("End");
    const maxSplit = await geometry();
    assert.ok(maxSplit.preview.width >= 279, "the tree pane maximum keeps the preview usable");
    assert.ok(Math.abs(maxSplit.tree.width - (maxSplit.panel.width - 1 - 280)) <= 2, "End fills the panel up to the preview minimum");
    await splitter.press("Home");
    for (let index = 0; index < 5; index++) await splitter.press("ArrowRight");
    assert.equal(Math.round((await geometry()).tree.width), 250);
    assert.equal(await page.evaluate(() => localStorage.getItem("hub.filePanelTreePaneWidth")), "250");

    await sessionPanel.getByRole("button", { name: "Dock to the left" }).click();
    await expect(sessionPanel).toHaveAttribute("data-side", "left");
    const leftBefore = await geometry();
    const leftBox = await splitter.boundingBox();
    await page.mouse.move(leftBox.x + leftBox.width / 2, leftBox.y + 100);
    await page.mouse.down();
    await page.mouse.move(leftBox.x + leftBox.width / 2 + 20, leftBox.y + 100, { steps: 4 });
    await page.mouse.up();
    const leftAfter = await geometry();
    assert.ok(leftAfter.tree.width >= leftBefore.tree.width + 15, "the splitter works when the panel is docked left");
    assert.ok(Math.abs(leftAfter.panel.width - leftBefore.panel.width) <= 1);

    const nestedRow = sessionPanel.locator(".file-tree-row").filter({ hasText: "nested" });
    await nestedRow.click();
    await sessionPanel.locator(".file-tree-row").filter({ hasText: "deep.txt" }).waitFor();
    const chrome = await sessionPanel.evaluate(panel => {
      const style = selector => getComputedStyle(panel.querySelector(selector));
      const panelStyle = getComputedStyle(panel);
      const children = style(".file-tree-children");
      return {
        userSelect: {
          header: style(".file-panel-header").userSelect,
          row: style(".file-tree-row").userSelect,
          tab: style(".file-preview-tab").userSelect,
          toolbar: style(".file-preview-actions").userSelect,
          panelResize: style(".file-panel-resize").userSelect,
          treeResize: style(".file-tree-resize").userSelect,
          code: style(".file-preview-code").userSelect,
          rootPath: style(".file-panel-root").userSelect,
          previewPath: style(".file-preview-path").userSelect,
        },
        indent: { borderLeftWidth: children.borderLeftWidth, marginLeft: children.marginLeft, paddingLeft: children.paddingLeft },
        borders: { left: panelStyle.borderLeftWidth, right: panelStyle.borderRightWidth },
        splitterWidth: panel.querySelector(".file-tree-resize").getBoundingClientRect().width,
      };
    });
    for (const key of ["header", "row", "tab", "toolbar", "panelResize", "treeResize", "rootPath"]) {
      assert.equal(chrome.userSelect[key], "none", `${key} chrome is not text-selectable`);
    }
    for (const key of ["code", "previewPath"]) {
      assert.equal(chrome.userSelect[key], "text", `${key} remains selectable for copying`);
    }
    assert.equal(chrome.indent.borderLeftWidth, "0px", "the tree has no vertical indent guide line");
    assert.equal(chrome.indent.marginLeft, "11px");
    assert.equal(chrome.indent.paddingLeft, "7px");
    assert.equal(Math.max(parseFloat(chrome.borders.left), parseFloat(chrome.borders.right)), 1, "the panel keeps its border");
    assert.ok(chrome.splitterWidth >= 6, "the splitter hit area remains");

    const rowA = await sessionPanel.locator(".file-tree-row").filter({ hasText: "nested" }).boundingBox();
    const rowB = await sessionPanel.locator(".file-tree-row").filter({ hasText: "deep.txt" }).boundingBox();
    await page.mouse.move(rowA.x + 20, rowA.y + rowA.height / 2);
    await page.mouse.down();
    await page.mouse.move(rowB.x + 40, rowB.y + rowB.height / 2, { steps: 5 });
    await page.mouse.up();
    assert.equal(await page.evaluate(() => getSelection().toString()), "", "dragging across tree rows leaves no text selection");
    const headingBox = await sessionPanel.locator(".file-panel-header h2").boundingBox();
    await page.mouse.move(headingBox.x + 1, headingBox.y + headingBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(headingBox.x + headingBox.width - 1, headingBox.y + headingBox.height / 2, { steps: 4 });
    await page.mouse.up();
    assert.equal(await page.evaluate(() => getSelection().toString()), "", "dragging the header leaves no text selection");
    await expect(sessionPanel).toHaveAttribute("data-side", "left");
    const tabBox = await sessionPanel.locator(".file-preview-tab").first().boundingBox();
    await page.mouse.move(tabBox.x + 2, tabBox.y + tabBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(tabBox.x + tabBox.width - 2, tabBox.y + tabBox.height / 2, { steps: 4 });
    await page.mouse.up();
    assert.equal(await page.evaluate(() => getSelection().toString()), "", "dragging tabs leaves no text selection");
    await nestedRow.click();
    await page.mouse.move(5, 5);
    await page.waitForTimeout(50);
    const clickState = await sessionPanel.evaluate(panel => ({
      selection: getSelection().toString(),
      focusVisible: Boolean(document.activeElement?.matches(":focus-visible")),
      directoryBackground: getComputedStyle(panel.querySelector(".file-tree-row")).backgroundColor,
      nestedBackground: getComputedStyle([...panel.querySelectorAll(".file-tree-row")].find(row => row.textContent.includes("nested"))).backgroundColor,
      nestedOutline: getComputedStyle([...panel.querySelectorAll(".file-tree-row")].find(row => row.textContent.includes("nested"))).outlineStyle,
    }));
    assert.equal(clickState.selection, "");
    assert.equal(clickState.focusVisible, false, "mouse clicks do not leave keyboard focus styling");
    assert.equal(clickState.directoryBackground, "rgba(0, 0, 0, 0)");
    assert.equal(clickState.nestedBackground, "rgba(0, 0, 0, 0)");
    assert.equal(clickState.nestedOutline, "none");
    await splitter.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await splitter.evaluate(element => element.matches(":focus-visible") && getComputedStyle(element).outlineStyle !== "none"), true, "keyboard focus styles remain on the splitter");
    await page.keyboard.press("ArrowLeft");
    assert.ok(Math.abs((await geometry()).tree.width - leftAfter.tree.width) <= 1);

    await page.reload();
    await page.locator(".conversation-pane").waitFor();
    const reloadToggle = page.locator(".file-panel-toggle");
    await reloadToggle.waitFor();
    await reloadToggle.click();
    const reloadPanel = page.locator(".file-panel");
    await reloadPanel.waitFor();
    await reloadPanel.locator(".file-tree-row").filter({ hasText: "first.txt" }).waitFor();
    assert.equal(Math.round((await geometry()).panel.width), treeOnlyWidth + 30, "the tree-only width persists after reload");
    await reloadPanel.locator(".file-tree-row").filter({ hasText: "first.txt" }).click();
    await page.getByText("first file content", { exact: true }).waitFor();
    assert.equal(Math.round((await geometry()).panel.width), wideWidth, "the preview width persists after reload");
    assert.ok(Math.abs((await geometry()).tree.width - leftAfter.tree.width) <= 1, "the splitter width persists after reload");
    const reloadSplitter = reloadPanel.getByRole("separator", { name: "Resize file tree" });
    await page.setViewportSize({ width: 700, height: 800 });
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".file-panel")).position === "absolute");
    assert.ok((await geometry()).panel.width >= 690, "the narrow layout overlays the panel");
    await expect(reloadSplitter).toBeVisible();
    const overlayBefore = await geometry();
    const overlayBox = await reloadSplitter.boundingBox();
    await page.mouse.move(overlayBox.x + overlayBox.width / 2, overlayBox.y + 100);
    await page.mouse.down();
    await page.mouse.move(overlayBox.x + overlayBox.width / 2 + 30, overlayBox.y + 100, { steps: 4 });
    await page.mouse.up();
    const overlayAfter = await geometry();
    assert.ok(overlayAfter.tree.width >= overlayBefore.tree.width + 25, "the splitter works in the overlay layout");
    assert.ok(overlayAfter.preview.width >= 279);
    await page.setViewportSize({ width: 390, height: 800 });
    await page.waitForTimeout(100);
    await expect(reloadSplitter).toBeHidden();
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await browser.close();
    await server.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});


test("clicking a directory path expands it in the file tree without opening a tab", { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-file-directory-"));
  const cwd = join(root, "session"), inside = join(cwd, "out", "layers"), outside = join(root, "elsewhere");
  await mkdir(inside, { recursive: true });
  await mkdir(outside);
  await writeFile(join(inside, "frame.txt"), "frame\n");
  await writeFile(join(outside, "other.txt"), "other\n");
  const store = new HubStore(":memory:", []);
  const webRoot = process.env.AGENTHUB_TEST_WEB_ROOT || fileURLToPath(new URL("../dist", import.meta.url));
  const server = new HubHttpServer(store, { machine: "file-ui", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot });
  const sessionId = "file-ui:codex:directory", now = new Date().toISOString();
  store.upsertSession({ sessionId, nativeId: "directory", machine: "file-ui", kind: "codex", title: "Directory paths", cwd, status: "idle", updatedAt: now, capabilities: { liveDelta: true, status: true, control: false } });
  store.append({ sessionId, seq: 0, ts: now, type: "message", role: "assistant", text: `Inside \`${inside}\` and outside \`${outside}\`.` });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  try {
    const page = await (await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 } })).newPage();
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(sessionId)}`);
    const reference = page.getByRole("button", { name: `Preview file in the file panel: ${inside}` });
    await reference.hover();
    await page.mouse.down();
    assert.equal(await reference.evaluate(element => getComputedStyle(element).transform), "none", "conversation buttons do not shrink when pressed");
    await page.mouse.up();
    const panel = page.locator(".file-panel");
    await expect(panel.getByRole("treeitem", { name: "layers" })).toHaveAttribute("aria-expanded", "true");
    await expect(panel.getByRole("treeitem", { name: "frame.txt" })).toBeVisible();
    await expect(panel.getByRole("tab")).toHaveCount(0);
    await page.getByRole("button", { name: `Preview file in the file panel: ${outside}` }).click();
    await expect(panel.getByRole("treeitem", { name: "other.txt" })).toBeVisible();
    await expect(panel.getByRole("tab")).toHaveCount(0);
  } finally {
    await browser.close();
    await server.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a session still waiting for its source keeps the composer at the bottom", { timeout: 60000 }, async t => {
  const store = new HubStore(":memory:", []);
  const webRoot = process.env.AGENTHUB_TEST_WEB_ROOT || fileURLToPath(new URL("../dist", import.meta.url));
  const server = new HubHttpServer(store, { machine: "file-ui", port: 0, database: ":memory:", ringSize: 1000, fake: false, sources: {}, peers: [], webRoot });
  const sessionId = "file-ui:codex:pending", now = new Date().toISOString();
  store.upsertSession({ sessionId, nativeId: "pending", machine: "file-ui", kind: "codex", title: "Pending", cwd: tmpdir(), status: "idle", stale: true, staleReason: "cached", updatedAt: now, capabilities: { liveDelta: true, status: true, control: false } });
  const { port } = await server.listen();
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  try {
    const page = await (await browser.newContext({ locale: "en-US", viewport: { width: 1200, height: 800 } })).newPage();
    await page.goto(`http://127.0.0.1:${port}/#/s/${encodeURIComponent(sessionId)}`);
    const pending = page.locator(".session-pending");
    await pending.waitFor();
    const view = await page.locator(".conversation-pane").boundingBox(), box = await pending.boundingBox();
    assert.ok(box.height > view.height / 2, "the placeholder fills the space above the composer");
  } finally {
    await browser.close();
    await server.close();
    store.close();
  }
});
