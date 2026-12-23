import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { HubStore } from "../../src/core/store.ts";
import { HubHttpServer } from "../../src/http/server.ts";

const rich = [
  "## Release verification",
  "The **Markdown renderer** handles *structured replies* and keeps `inline code` readable.",
  "",
  "| Component | Status | Checks | Duration |",
  "| :--- | :---: | ---: | ---: |",
  "| Claude Code | Ready | 48 | 1.2 s |",
  "| Codex | Ready | 128 | 0.8 s |",
  "| web/src/components/very-long-directory/markdown-renderer-with-wrapping.tsx | Reviewed | 12 | 0.4 s |",
  "",
  "> Tables preserve numeric alignment. Long paths wrap inside the conversation column.",
  "",
  "### Validation plan",
  "1. Review both agents",
  "   - Claude Code replies",
  "   - Codex replies",
  "     1. Nested ordered details",
  "2. Verify streaming updates",
  "",
  "- [x] Preserve raw Markdown when copying",
  "- [ ] Review the next reply",
  "",
  "The source reference `src/main.ts:2` opens in the file panel.",
  "",
  "#### Implementation",
  "```ts",
  'const renderer = { markdown: true, html: false };',
  "```",
  "",
  "~~Legacy parser~~ has been replaced. [Documentation](https://example.com/docs).",
].join("\n");

const unsafe = [
  "# Security examples",
  "##### Small heading five",
  "###### Small heading six",
  "---",
  '<script>window.markdownExecuted = true</script>',
  "",
  '<img src="https://example.invalid/raw.png" onerror="window.markdownExecuted = true">',
  "",
  '[Unsafe JavaScript](javascript:alert%281%29) [Unsafe data](data:text/html,test) [Relative](/local) [Protocol relative](//example.com)',
  "",
  '[HTTP](http://example.com) [HTTPS](https://example.com) [Email](mailto:dev@example.com)',
  "",
  '![Architecture image](https://example.invalid/diagram.png "Architecture") ![](https://example.invalid/unnamed.png) ![Unsafe image](javascript:alert%281%29)',
  "",
  'Inline <img src=x onerror="window.markdownExecuted = true"> remains visible.',
  "",
  "~~~",
  "code without a language",
  "~~~",
].join("\n");

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "agenthub-markdown-"));
  const store = new HubStore(join(directory, "hub.sqlite"), []);
  const server = new HubHttpServer(store, {
    machine: "markdown-review", port: 0, database: join(directory, "hub.sqlite"),
    ringSize: 1000, fake: false, sources: {}, peers: [], webRoot: resolve("dist"),
  });
  const now = new Date().toISOString();
  const sessions = new Map();
  for (const kind of ["codex", "claude"]) {
    const sessionId = `markdown-review:${kind}:markdown`;
    sessions.set(kind, sessionId);
    store.upsertSession({ sessionId, machine: "markdown-review", kind, nativeId: "markdown", title: "Markdown rendering review", cwd: "D:\\projects\\agenthub", status: "idle", updatedAt: now, capabilities: { liveDelta: true, status: true, control: false } });
  }
  const append = (kind, event) => store.append({ sessionId: sessions.get(kind), seq: 0, ts: now, ...event });
  const { port } = await server.listen();
  const log = join(directory, "hub.log");
  await appendFile(log, `Markdown fixture listening on http://127.0.0.1:${port}\n`);
  return {
    store, append, log, directory,
    url: kind => `http://127.0.0.1:${port}/#/s/${encodeURIComponent(sessions.get(kind))}`,
    async close() { await server.close(); store.close(); await rm(directory, { recursive: true, force: true }); },
  };
}

async function browserContext(options) {
  const browser = process.env.HUB_BROWSER_CDP
    ? await chromium.connectOverCDP(process.env.HUB_BROWSER_CDP)
    : await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({ ...options, locale: "zh-CN" });
  await context.addInitScript(() => {
    window.copies = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async value => window.copies.push(value) } });
  });
  return { context, async close() { await context.close(); await browser.close(); } };
}

for (const theme of ["light", "dark"]) for (const width of [1440, 420]) test(
  `rich Markdown, inert HTML, safe links and copy (${theme}, ${width}px)`,
  { timeout: 60000 },
  async t => {
    const hub = await fixture();
    const browser = await browserContext({ viewport: { width, height: width === 420 ? 860 : 900 }, colorScheme: theme, reducedMotion: "reduce" });
    const page = await browser.context.newPage();
    const errors = [];
    const remoteImages = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => { if (request.url().includes("example.invalid")) remoteImages.push(request.url()); });
    try {
      await page.addInitScript(value => localStorage.setItem("hub.theme", value), theme);
      for (const kind of ["codex", "claude"]) {
        hub.append(kind, { type: "message", role: "user", text: "Review the renderer, table alignment and copy controls." });
        hub.append(kind, { type: "message", role: "assistant", itemId: "rich", text: rich });
        hub.append(kind, { type: "message", role: "assistant", itemId: "safety", text: unsafe });
        await page.goto(hub.url(kind));
        await page.locator('.timeline-scroll[aria-busy="false"]').waitFor();
        await page.locator(".timeline-scroll").evaluate(element => { element.scrollTop = 0; });
        const content = page.locator(".message-assistant").filter({ has: page.getByRole("heading", { name: "Release verification", exact: true }) });
        await content.locator("table").waitFor();
        const sourceReference = content.locator(".markdown-file-reference").filter({ hasText: "src/main.ts:2" });
        assert.equal(await sourceReference.count(), 1, await content.locator(".markdown").innerText());
        assert.equal(await content.locator(".markdown .file-open-default").count(), 0);
        assert.equal(await content.locator("table").count(), 1);
        assert.deepEqual(await content.locator("thead th").evaluateAll(cells => cells.map(cell => getComputedStyle(cell).textAlign)), ["left", "center", "right", "right"]);
        assert.equal(await content.locator("ol > li > ul > li > ol > li").innerText(), "Nested ordered details");
        assert.equal(await content.locator(".task-list-item input[disabled]").count(), 2);
        assert.equal(await content.locator("input").first().isChecked(), true);
        assert.equal(await content.locator("input").last().isChecked(), false);
        assert.match(await content.locator("blockquote").innerText(), /numeric alignment/);
        assert.equal(await content.locator("del").innerText(), "Legacy parser");
        assert.equal(await content.locator("em").innerText(), "structured replies");
        assert.equal(await content.locator("h4").innerText(), "Implementation");
        assert.equal(await content.locator(".code-toolbar > span:first-child").innerText(), "ts");
        await content.locator(".code-toolbar .copy-button").click();
        assert.equal(await page.evaluate(() => window.copies.at(-1)), 'const renderer = { markdown: true, html: false };');
        await content.locator(".message-meta .copy-button").click();
        assert.equal(await page.evaluate(() => window.copies.at(-1)), rich);
        await page.locator(".timeline-scroll").evaluate(element => { element.scrollTop = element.scrollHeight; });
        const security = page.locator(".message-assistant").filter({ has: page.getByRole("heading", { name: "Security examples", exact: true }) });
        await security.waitFor();
        assert.equal(await security.locator("script, img").count(), 0);
        assert.match(await security.innerText(), /<script>window.markdownExecuted = true<\/script>/);
        assert.match(await security.innerText(), /<img src=.*onerror=/);
        assert.equal(await page.evaluate(() => window.markdownExecuted), undefined);
        assert.equal(await security.locator("hr").count(), 1);
        for (const label of ["Unsafe JavaScript", "Unsafe data", "Relative", "Protocol relative", "Unsafe image"])
          assert.equal(await security.getByRole("link", { name: label, exact: true }).count(), 0);
        for (const label of ["HTTP", "HTTPS", "Email", "Architecture image", "https://example.invalid/unnamed.png"]) {
          const link = security.getByRole("link", { name: label, exact: true });
          assert.equal(await link.getAttribute("target"), "_blank");
          assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
        }
        await security.locator(".code-toolbar .copy-button").click();
        assert.equal(await page.evaluate(() => window.copies.at(-1)), "code without a language");
        assert.deepEqual(remoteImages, []);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.equal(await page.locator(".timeline-scroll").evaluate(element => element.scrollWidth <= element.clientWidth), true);
        const table = content.getByRole("region", { name: "表格，可横向滚动" });
        if (width === 420) {
          await page.locator(".timeline-scroll").evaluate(element => { element.scrollTop = 0; });
          await content.waitFor();
          assert.equal(await table.evaluate(element => element.scrollWidth > element.clientWidth), true);
          await table.focus();
          await page.keyboard.press("ArrowRight");
          await page.waitForFunction(() => document.querySelector(".markdown-table").scrollLeft > 0);
          await table.evaluate(element => { element.scrollTo({ left: 0, behavior: "instant" }); element.blur(); });
        }
        if (kind === "codex") {
          await page.locator(".timeline-scroll").evaluate(element => { element.scrollTop = 0; });
          await page.waitForTimeout(200);
          const shots = process.env.HUB_MARKDOWN_SHOTS;
          if (shots) {
            await mkdir(shots, { recursive: true });
            const path = join(shots, `markdown-${theme}-${width}x${width === 420 ? 860 : 900}.png`);
            await page.screenshot({ path });
            t.diagnostic(`Screenshot ${path}`);
          }
        }
      }
      assert.deepEqual(errors, []);
    } finally { await browser.close(); await hub.close(); }
  },
);

test("streaming rich replies preserve virtual measurements and bound a 350-message timeline", { timeout: 60000 }, async t => {
  const hub = await fixture();
  const browser = await browserContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await browser.context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const sample = index => `### Reply ${index}\n\n| Check | Count |\n| --- | ---: |\n| Passed | ${index} |\n\n- Parent\n  - Child\n\n\`\`\`ts\nconst value = ${index};\n\`\`\``;
  try {
    for (let index = 0; index < 350; index++) hub.append("codex", { type: "message", role: "assistant", itemId: `reply-${index}`, text: sample(index) });
    await page.goto(hub.url("codex"));
    await page.getByRole("heading", { name: "Reply 349", exact: true }).waitFor();
    assert.ok(await page.locator(".virtual-row").count() < 50);
    // Let the initial estimated row heights settle before retaining a DOM node.
    await page.waitForFunction(() => {
      const row = document.querySelector('[data-row-key="m:reply-348"]');
      const key = [...document.querySelectorAll(".virtual-row")].map(element => `${element.dataset.rowKey}:${element.getBoundingClientRect().height}`).join("|");
      if (window.initialMarkdownRows === key && row) return true;
      window.initialMarkdownRows = key;
      return false;
    }, undefined, { polling: 100 });
    await page.evaluate(() => {
      const markdown = document.querySelector('.virtual-row[data-row-key="m:reply-348"] .markdown');
      window.unchangedMarkdown = markdown;
      window.markdownMutations = 0;
      window.markdownObserver = new MutationObserver(records => { window.markdownMutations += records.length; });
      window.markdownObserver.observe(markdown, { childList: true, characterData: true, subtree: true });
    });
    const chunks = [
      ["\n\n| Stream | Count |\n| --- | ---: |\n", "Stream"],
      ["| Partial | 1 |", "Partial"],
      ["\n| Complete | 2 |\n\n```ts\nconst streamed = true;", "const streamed = true;"],
      ["\n```\n", "const streamed = true;"],
    ];
    for (const [text, marker] of chunks) {
      hub.append("codex", { type: "message_delta", itemId: "reply-349", text });
      await page.waitForFunction(value => document.querySelector('[data-row-key="m:reply-349"]')?.textContent.includes(value), marker);
      await page.waitForFunction(() => {
        const scroller = document.querySelector(".timeline-scroll");
        return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2;
      });
    }
    await page.getByText("const streamed = true;", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.markdownMutations), 0);
    assert.equal(await page.evaluate(() => window.unchangedMarkdown.isConnected), true);
    const heights = await page.locator(".virtual-row").evaluateAll(rows => rows.map(row => [row.dataset.rowKey, row.getBoundingClientRect().height]));
    await page.waitForTimeout(250);
    assert.deepEqual(await page.locator(".virtual-row").evaluateAll(rows => rows.map(row => [row.dataset.rowKey, row.getBoundingClientRect().height])), heights);
    const performance = await page.evaluate(async () => {
      const scroller = document.querySelector(".timeline-scroll");
      const intervals = [];
      let previous = performance.now();
      for (let frame = 0; frame < 20; frame++) {
        scroller.scrollTop -= 64;
        await new Promise(requestAnimationFrame);
        const now = performance.now();
        intervals.push(now - previous);
        previous = now;
      }
      const ordered = intervals.sort((a, b) => a - b);
      return { maxRows: document.querySelectorAll(".virtual-row").length, medianFrameMs: ordered[Math.floor(ordered.length / 2)] };
    });
    assert.ok(performance.maxRows < 50);
    t.diagnostic(`350 rich messages, ${performance.maxRows} mounted rows, median scroll frame ${performance.medianFrameMs.toFixed(1)} ms`);
    const anchor = await page.locator(".timeline-scroll").evaluate(element => element.scrollTop);
    hub.append("codex", { type: "message_delta", itemId: "reply-349", text: "\nAnother streamed paragraph while reading history." });
    await page.waitForTimeout(200);
    assert.ok(Math.abs(await page.locator(".timeline-scroll").evaluate(element => element.scrollTop) - anchor) < 2);
    await page.setViewportSize({ width: 420, height: 860 });
    await page.keyboard.press("End");
    await page.getByText("Another streamed paragraph while reading history.", { exact: true }).waitFor();
    assert.equal(await page.locator(".timeline-scroll").evaluate(element => element.scrollWidth <= element.clientWidth), true);
    assert.ok(await page.locator(".virtual-row").count() < 50);
    assert.deepEqual(errors, []);
  } catch (error) {
    t.diagnostic(JSON.stringify(errors));
    t.diagnostic(await page.locator("body").innerText());
    if (await page.locator(".timeline-scroll").count()) t.diagnostic(JSON.stringify(await page.locator(".timeline-scroll").evaluate(element => ({ top: element.scrollTop, height: element.scrollHeight, keys: [...element.querySelectorAll(".virtual-row")].map(row => row.dataset.rowKey) }))));
    throw error;
  } finally { await browser.close(); await hub.close(); }
});
