import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { chromium, expect } from "@playwright/test";

function png(width, height) {
  const chunk = (type, bytes) => {
    const name = Buffer.from(type), size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length); checksum.writeUInt32BE(crc32(Buffer.concat([name, bytes])));
    return Buffer.concat([size, name, bytes, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const pixels = Buffer.alloc((width * 3 + 1) * height, 120);
  for (let row = 0; row < height; row++) pixels[row * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

const pictures = [png(320, 180), png(120, 160)];
const bitmap = Buffer.alloc(70);
bitmap.write("BM");
bitmap.writeUInt32LE(bitmap.length, 2);
bitmap.writeUInt32LE(54, 10);
bitmap.writeUInt32LE(40, 14);
bitmap.writeInt32LE(2, 18);
bitmap.writeInt32LE(2, 22);
bitmap.writeUInt16LE(1, 26);
bitmap.writeUInt16LE(24, 28);
bitmap.writeUInt32LE(16, 34);
bitmap.fill(120, 54);
const referenceFiles = [
  { path: "D:/work/images/src/images with spaces/picture.png", name: "picture.png", mime: "image/png", bytes: pictures[0] },
  { path: "D:/work/images/src/diagram.svg", name: "diagram.svg", mime: "image/svg+xml", bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="64" height="48" fill="blue"/></svg>') },
  { path: "D:/work/images/src/bitmap.bmp", name: "bitmap.bmp", mime: "image/bmp", bytes: bitmap },
  { path: "D:/work/images/src/notes.txt", name: "notes.txt", mime: "text/plain", bytes: Buffer.from("Reference notes") },
  { path: "D:/work/images/src/missing.png", name: "missing.png" },
];
const webRoot = fileURLToPath(new URL("../dist/", import.meta.url));

// The same sessions/jobs/uploads/SSE contract as control.test.mjs, on an isolated ephemeral port.
async function fixture(t, peer = false, token = "") {
  const machine = peer ? "peer-alias" : "local";
  const now = new Date().toISOString();
  const session = nativeId => ({
    sessionId: `${machine}:codex:${nativeId}`, nativeId, title: `Image send ${nativeId}`,
    machine, kind: "codex", cwd: "D:/work/images", status: "idle", empty: false,
    startedAt: now, updatedAt: now, lastPromptAt: now, capabilities: { liveDelta: true, status: true, control: true },
  });
  const sessions = [session("existing")], jobs = [], records = new Map(), streams = new Set(), uploads = [];
  const submitted = Promise.withResolvers(), responseGate = Promise.withResolvers(), requests = [], imageRequests = [];
  const frame = (response, event, value) => response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  const broadcast = (event, value) => { for (const stream of streams) if (!stream.id) frame(stream.response, event, value); };
  const sendJob = job => {
    const index = jobs.findIndex(value => value.id === job.id);
    if (index < 0) jobs.push(job); else jobs[index] = job;
    broadcast("job", job);
  };
  const emit = (id, body) => {
    const items = records.get(id) ?? [];
    const record = { sessionId: id, seq: items.length + 1, ts: new Date().toISOString(), ...body };
    items.push(record); records.set(id, items);
    for (const stream of streams) if (stream.id === id) frame(stream.response, "event", record);
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const json = (value, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
    if (url.pathname === "/api/files/image") imageRequests.push({ url, authorization: request.headers.authorization });
    if (token && url.pathname.startsWith("/api/") && (request.headers.authorization !== `Bearer ${token}` || url.searchParams.has("token"))) return json({ error: "Bearer token required" }, 401);
    if (url.pathname === "/api/stream" || url.pathname === "/api/sessions/stream") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); response.write(": connected\n\n");
      const stream = { response, id: url.searchParams.get("session") };
      streams.add(stream); request.on("close", () => streams.delete(stream)); return;
    }
    if (url.pathname === "/api/sessions") return json(sessions);
    if (url.pathname === "/api/machines") return json([{ name: "local", local: true, online: true }, ...(peer ? [{ name: machine, online: true, controlAllowed: true }] : [])]);
    if (url.pathname === "/api/health") return json({ sources: ["codex"], controlAllowed: true });
    if (url.pathname === "/api/models" || url.pathname === "/api/peer-conversation/models") return json([{ id: "fixture", label: "Fixture model" }]);
    if (url.pathname === "/api/composer/configuration" || url.pathname === "/api/peer-conversation/composer/configuration") return json({ defaults: { sandbox: "workspace-write", approvalPolicy: "on-request" } });
    if (url.pathname === "/api/files/search") return json(referenceFiles.filter(file => file.path.includes(url.searchParams.get("q") ?? ""))
      .map(file => ({ path: file.path, relative: `src/${file.name}`, kind: "file" })));
    if (url.pathname === "/api/paths/stat" && request.method === "POST") {
      let raw = ""; for await (const part of request) raw += part;
      const { path } = JSON.parse(raw), file = referenceFiles.find(file => file.path === path);
      return json({ exists: Boolean(file?.bytes), kind: "file", absolute: path, outsideCwd: false });
    }
    if (url.pathname === "/api/files/image") {
      const sessionId = url.searchParams.get("sessionId"), jobId = url.searchParams.get("jobId"), clientRequestId = url.searchParams.get("clientRequestId");
      const contextSession = sessions.find(session => session.sessionId === sessionId);
      if (sessionId && !contextSession) return json({ error: "Session not found" }, 404);
      let contextJob = jobId ? jobs.find(job => job.id === jobId) : jobs.find(job => job.clientRequestId === clientRequestId);
      if (jobId && !contextJob) return json({ error: "Job not found" }, 404);
      if (!contextJob && clientRequestId) {
        await Promise.race([submitted.promise, new Promise(resolve => setTimeout(resolve, 2_000))]);
        contextJob = jobs.find(job => job.clientRequestId === clientRequestId);
      }
      if (clientRequestId && !contextJob) return json({ error: "Submission not found" }, 404);
      if (contextJob && sessionId && contextJob.sessionId !== sessionId) return json({ error: "Job does not belong to this session" }, 404);
      const requestedCwd = url.searchParams.get("cwd");
      const knownCwd = sessions.some(session => session.cwd === requestedCwd) || jobs.some(job => job.cwd === requestedCwd);
      if (!contextSession && !contextJob && !knownCwd) return json({ error: "Image preview context not found" }, 404);
      const file = referenceFiles.find(file => file.path === url.searchParams.get("path"));
      if (!file?.bytes || !file.mime.startsWith("image/")) return json({ error: "Image unavailable" }, 404);
      response.writeHead(200, { "content-type": file.mime, "cache-control": "no-store" }); response.end(file.bytes); return;
    }
    if (url.pathname.endsWith("/events")) {
      const items = records.get(decodeURIComponent(url.pathname.split("/")[3])) ?? [];
      return json({ items, nextCursor: items.at(-1)?.seq ?? 0, hasMore: false });
    }
    if (url.pathname === "/api/uploads" && request.method === "POST") {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const id = `upload-${uploads.length}`, name = url.searchParams.get("name"), bytes = Buffer.concat(chunks);
      uploads.push(bytes);
      const mime = request.headers["content-type"] || "application/octet-stream";
      return json({ id, name, path: `D:/uploads/${id}-${name}`, size: bytes.length, mime, image: mime.startsWith("image/") }, 201);
    }
    if (url.pathname.startsWith("/api/uploads/") || /\/images\/\d+$/.test(url.pathname)) {
      const index = url.pathname.startsWith("/api/uploads/") ? Number(url.pathname.split("upload-")[1]) : Number(url.pathname.split("/").at(-1));
      response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }); response.end(url.pathname.startsWith("/api/uploads/") ? uploads[index] : pictures[index]); return;
    }
    if ((url.pathname === "/api/jobs" || url.pathname === "/api/peer-conversation/jobs") && request.method === "POST") {
      let raw = ""; for await (const part of request) raw += part;
      const body = JSON.parse(raw), job = { ...body, id: peer ? "peer-alias:job:image-job" : "image-job", kind: "codex", state: "queued", createdAt: now };
      requests.push({ path: url.pathname, machine: url.searchParams.get("machine"), body });
      // Persist accepted input before withholding its acknowledgement and job frame.
      jobs.push(job);
      submitted.resolve(job);
      await responseGate.promise;
      sendJob(job); return json(job, 201);
    }
    if (url.pathname === "/api/jobs") return json(jobs);
    if (url.pathname.startsWith("/api/jobs/")) return json(jobs[0]);
    if (url.pathname.startsWith("/api/")) return json([]);
    try {
      const file = resolve(webRoot, url.pathname === "/" ? "index.html" : `.${url.pathname}`);
      if (!file.startsWith(webRoot)) { response.writeHead(404); response.end(); return; }
      const bytes = await readFile(file);
      response.writeHead(200, { "content-type": ({ ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" })[extname(file)] ?? "application/octet-stream" }); response.end(bytes);
    } catch { response.writeHead(404); response.end(); }
  });
  const lanAddress = token && Object.values(networkInterfaces()).flat().find(item => item && !item.internal && item.family === "IPv4")?.address;
  const address = lanAddress || "127.0.0.1";
  await new Promise(resolve => server.listen(0, address, resolve));
  const url = `http://${address}:${server.address().port}`;
  const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL || "msedge", headless: true });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  if (token && !lanAddress) await page.addInitScript(() => Object.defineProperty(crypto, "randomUUID", { configurable: true, value: undefined }));
  page.setDefaultTimeout(10_000);
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  t.after(async () => {
    responseGate.resolve(); await browser.close();
    for (const { response } of streams) response.end();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    assert.deepEqual(errors, []);
  });
  const id = sessions[0].sessionId;
  emit(id, { type: "message", role: "user", text: "Earlier prompt" });
  emit(id, { type: "message", role: "assistant", text: "Earlier response" });
  await page.goto(`${url}/${token ? `?token=${encodeURIComponent(token)}` : ""}#/s/${encodeURIComponent(id)}`);
  await expect(page.locator(".composer textarea")).toBeEnabled();
  await expect(page.locator(".timeline-scroll")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator(".connection.connected")).toBeVisible();
  return { page, id, url, submitted, responseGate, emit, sendJob, requests, uploads, imageRequests,
    create() { const created = session("created"); created.status = "running"; sessions.push(created); broadcast("session", created); return created.sessionId; },
  };
}

async function frames(page, count = 6) {
  await page.evaluate(count => new Promise(resolve => {
    const next = () => --count <= 0 ? resolve() : requestAnimationFrame(next);
    requestAnimationFrame(next);
  }), count);
}

async function attachReference(page, file) {
  const input = page.locator(".composer textarea");
  await input.fill(`@${file.name}`);
  await page.getByRole("listbox").getByRole("option").filter({ hasText: `src/${file.name}` }).waitFor();
  await input.press("Tab");
  await expect(page.locator(".attachment-name")).toHaveText(`src/${file.name}`);
}

for (const first of [false, true]) for (const typed of [false, true]) test(`image ${typed ? "typed @path" : "file token"} survives ${first ? "new conversation" : "follow-up"} send stages and reload`, { timeout: 60000 }, async t => {
  const hub = await fixture(t), { page } = hub, file = referenceFiles[0];
  if (first) await page.getByRole("button", { name: "新建对话", exact: true }).click();
  const previewGate = Promise.withResolvers();
  t.after(() => previewGate.resolve());
  await page.route("**/api/files/image**", async route => {
    const response = await route.fetch();
    await previewGate.promise;
    await route.fulfill({ response });
  });
  const input = page.locator(".composer textarea"), prompt = typed ? `Inspect the image\n@${file.path}` : "";
  if (!typed) await attachReference(page, file);
  await input.fill(prompt);
  await input.press("Escape");
  const imageRequest = page.waitForRequest(request => new URL(request.url()).pathname === "/api/files/image");
  await input.press("Control+Enter");
  const submitted = await hub.submitted.promise;
  assert.equal(submitted.prompt, prompt);
  assert.deepEqual(submitted.items ?? [], typed ? [] : [{ type: "file", path: file.path, name: file.name }]);
  const bubble = page.locator(".message-user").last(), images = bubble.locator(".message-images img");
  const visibleReference = async () => {
    await expect(bubble.locator(".message-file")).toHaveText(file.name);
    await expect(bubble.locator(".message-file")).toHaveAttribute("title", file.path);
    await expect(bubble.locator(".message-text")).toHaveText(prompt);
    await expect(images).toHaveCount(1);
    await expect.poll(() => images.evaluateAll(images => images.length === 1 && images[0].complete && images[0].naturalWidth === 320)).toBe(true);
  };
  await imageRequest;
  const thumbnail = bubble.getByRole("button", { name: "查看图片 1", exact: true });
  await expect(thumbnail).toBeVisible();
  const reserved = await thumbnail.boundingBox();
  assert.ok(reserved && reserved.width > 0 && reserved.width <= 240 && reserved.height > 0 && reserved.height <= 160);
  const before = await bubble.boundingBox();
  assert.ok(before && before.height > 0);
  previewGate.resolve();
  await visibleReference();
  await expect(images).toHaveCSS("object-fit", "contain");
  const after = await bubble.boundingBox();
  assert.ok(after && Math.abs(after.height - before.height) < 1, `reserved preview changed bubble height ${before.height} -> ${after.height}`);
  assert.ok(hub.imageRequests.length > 0);
  if (first) {
    assert.ok(submitted.clientRequestId);
    assert.ok(hub.imageRequests.some(({ url }) => url.searchParams.get("clientRequestId") === submitted.clientRequestId));
    assert.ok(hub.imageRequests.every(({ url }) => !url.searchParams.has("jobId")), "pre-response previews must use the client request ID until the accepted job ID is available");
  }
  else assert.ok(hub.imageRequests.some(({ url }) => url.searchParams.get("sessionId") === hub.id));
  const accepted = page.waitForResponse(response => new URL(response.url()).pathname === "/api/jobs" && response.request().method() === "POST");
  hub.responseGate.resolve();
  assert.equal((await accepted).status(), 201);
  await frames(page);
  await visibleReference();
  const id = first ? hub.create() : hub.id;
  hub.sendJob({ ...submitted, sessionId: id, state: "running", startedAt: new Date().toISOString() });
  await page.waitForURL(`**#/s/${encodeURIComponent(id)}`);
  await expect(page.locator(".timeline-scroll")).toHaveAttribute("aria-busy", "false");
  await visibleReference();
  await images.evaluate(image => { window.referenceThumbnail = image; });
  hub.emit(id, { type: "message", role: "user", itemId: "recorded-image-reference", text: prompt,
    ...(!typed ? { files: [{ path: file.path, name: file.name }] } : {}) });
  hub.sendJob({ ...submitted, sessionId: id, state: "completed", endedAt: new Date().toISOString() });
  await frames(page, 12);
  await visibleReference();
  await expect.poll(() => images.evaluateAll(images => images.length === 1 && images[0] === window.referenceThumbnail)).toBe(true);
  await expect(page.locator(".timeline-scroll .message-user")).toHaveCount(first ? 1 : 2);
  await page.reload();
  await expect(page.locator(".timeline-scroll")).toHaveAttribute("aria-busy", "false");
  await visibleReference();
  await bubble.getByRole("button", { name: "查看图片 1", exact: true }).click();
  const viewer = page.getByRole("dialog", { name: "图片查看器", exact: true });
  await expect.poll(() => viewer.locator("img").evaluate(image => image.complete && image.naturalWidth === 320)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
});

for (const missing of [false, true]) test(`${missing ? "missing image" : "non-image"} file references retain their chip through send and reload`, { timeout: 60000 }, async t => {
  const hub = await fixture(t), { page } = hub, file = referenceFiles[missing ? 4 : 3];
  await attachReference(page, file);
  const failedPreview = missing ? page.waitForResponse(response => new URL(response.url()).pathname === "/api/files/image" && new URL(response.url()).searchParams.get("path") === file.path) : undefined;
  await page.locator(".composer textarea").press("Control+Enter");
  const submitted = await hub.submitted.promise;
  if (failedPreview) assert.equal((await failedPreview).status(), 404);
  const bubble = page.locator(".message-user").last();
  await expect(bubble.locator(".message-file")).toHaveText(file.name);
  await expect(bubble.locator(".message-images img")).toHaveCount(0);
  if (!missing) assert.equal(hub.imageRequests.length, 0);
  hub.responseGate.resolve();
  await frames(page);
  hub.sendJob({ ...submitted, sessionId: hub.id, state: "running", startedAt: new Date().toISOString() });
  hub.emit(hub.id, { type: "message", role: "user", itemId: "recorded-file-fallback", text: "", files: [{ path: file.path, name: file.name }] });
  hub.sendJob({ ...submitted, sessionId: hub.id, state: "completed", endedAt: new Date().toISOString() });
  await frames(page, 12);
  await expect(bubble.locator(".message-file")).toHaveText(file.name);
  await expect(bubble.locator(".message-images img")).toHaveCount(0);
  await expect(page.locator(".timeline-scroll .message-user")).toHaveCount(2);
  await page.reload();
  await expect(page.locator(".timeline-scroll")).toHaveAttribute("aria-busy", "false");
  await expect(bubble.locator(".message-file")).toHaveText(file.name);
  await expect(bubble.locator(".message-images img")).toHaveCount(0);
});

test("SVG and BMP file references authenticate thumbnails and the image viewer", { timeout: 60000 }, async t => {
  const hub = await fixture(t, false, "file-preview-token"), { page } = hub;
  const files = referenceFiles.slice(1, 3).map(({ path, name }) => ({ path, name }));
  hub.emit(hub.id, { type: "message", role: "user", itemId: "authenticated-image-files", text: "Review the files", files });
  const bubble = page.locator(".message-user").last(), images = bubble.locator(".message-images img");
  await expect(bubble.locator(".message-file")).toHaveText(files.map(file => file.name));
  await expect(images).toHaveCount(2);
  await expect.poll(() => images.evaluateAll(images => images.length === 2 && images.every(image => image.complete && image.naturalWidth > 0))).toBe(true);
  for (const image of await images.all()) await expect(image).toHaveAttribute("loading", "lazy");
  await bubble.getByRole("button", { name: "查看图片 1", exact: true }).click();
  const viewer = page.getByRole("dialog", { name: "图片查看器", exact: true });
  await expect.poll(() => viewer.locator("img").evaluate(image => image.complete && image.naturalWidth === 64)).toBe(true);
  await viewer.getByRole("button", { name: "下一张图片", exact: true }).click();
  await expect.poll(() => viewer.locator("img").evaluate(image => image.complete && image.naturalWidth === 2)).toBe(true);
  assert.ok(hub.imageRequests.length >= 2);
  assert.ok(hub.imageRequests.every(({ authorization, url }) => authorization === "Bearer file-preview-token" && !url.searchParams.has("token")));
  await page.keyboard.press("Escape");
});

for (const first of [false, true]) test(`clipboard, dropped and picked images survive a text-only ${first ? "first transcript" : "follow-up transcript"}`, { timeout: 60000 }, async t => {
  const hub = await fixture(t), { page } = hub;
  if (first) await page.getByRole("button", { name: "新建对话", exact: true }).click();
  const input = page.locator(".composer textarea");
  await input.evaluate((element, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(bytes)], "clipboard.png", { type: "image/png" }));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [...pictures[0]]);
  await page.locator(".composer").evaluate((element, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(bytes)], "dropped.png", { type: "image/png" }));
    element.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  }, [...pictures[1]]);
  await page.locator('input[type="file"]').setInputFiles({ name: "picked.png", mimeType: "image/png", buffer: pictures[0] });
  await expect(page.locator(".attachment-image img")).toHaveCount(3);
  await expect(page.locator(".attachment-progress")).toHaveCount(0);
  await input.press("Control+Enter");
  const submitted = await hub.submitted.promise;
  const images = page.locator(".message-user .message-images img");
  const decoded = () => page.locator(".message-user .message-images img").evaluateAll(images =>
    images.length === 3 && images.every(image => image.complete && image.naturalWidth > 0));
  await expect.poll(decoded).toBe(true);
  hub.responseGate.resolve();
  await frames(page);
  const id = first ? hub.create() : hub.id;
  hub.sendJob({ ...submitted, sessionId: id, state: "running", startedAt: new Date().toISOString() });
  await page.waitForURL(`**#/s/${encodeURIComponent(id)}`);
  await expect(page.locator(".timeline-scroll")).toHaveAttribute("aria-busy", "false");
  await expect.poll(decoded).toBe(true);
  await images.first().evaluate(image => image.dataset.previewIdentity = "sent");
  hub.emit(id, { type: "message", role: "user", itemId: "image-only-confirmation", text: "" });
  hub.sendJob({ ...submitted, sessionId: id, state: "completed", endedAt: new Date().toISOString() });
  await frames(page, 12);
  await expect(images).toHaveCount(3);
  await expect.poll(decoded).toBe(true);
  await expect(images.first()).toHaveAttribute("data-preview-identity", "sent");
  await expect(page.locator(".timeline-scroll .message-user")).toHaveCount(first ? 1 : 2);
  hub.emit(id, { type: "message", role: "user", itemId: "image-only-confirmation", text: "", images: [
    { src: `data:image/png;base64,${pictures[0].toString("base64")}` },
    { src: `/api/sessions/${encodeURIComponent(id)}/images/1` },
    { src: `/api/uploads/upload-2` },
  ] });
  await expect.poll(() => images.first().getAttribute("src")).toMatch(/^data:image\/png/);
  await expect.poll(decoded).toBe(true);
  // A later text-only replay of the same native item must retain its recorded images.
  hub.emit(id, { type: "message", role: "user", itemId: "image-only-confirmation", text: "" });
  await frames(page, 12);
  await expect(images).toHaveCount(3);
  await expect.poll(decoded).toBe(true);
  await expect(images.first()).toHaveAttribute("src", /^data:image\/png/);
});

test("composer and timeline previews authenticate with a LAN token on a narrow screen", { timeout: 60000 }, async t => {
  const hub = await fixture(t, false, "preview-token"), { page } = hub;
  await page.setViewportSize({ width: 390, height: 744 });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  const uploadPreview = page.waitForResponse(response => new URL(response.url()).pathname === "/api/uploads/upload-0");
  await page.locator('input[type="file"]').setInputFiles(pictures.map((buffer, index) => ({ name: `preview-${index}.png`, mimeType: "image/png", buffer })));
  assert.equal((await uploadPreview).status(), 200);
  const trigger = page.getByRole("button", { name: "预览 preview-0.png", exact: true });
  await expect(trigger).toHaveCSS("cursor", "pointer");
  await trigger.focus();
  await page.keyboard.press("Enter");
  const viewer = page.getByRole("dialog", { name: "图片查看器", exact: true });
  const viewport = viewer.locator(".viewer-viewport");
  const scale = viewer.locator("output");
  await expect(viewer.getByRole("img", { name: "preview-0.png" })).toBeVisible();
  await expect.poll(() => viewer.locator("img").evaluate(img => img.naturalWidth)).toBe(320);
  await expect(viewer.locator("img")).toHaveCSS("cursor", "pointer");
  await viewer.locator("img").click();
  await expect(scale).toHaveText("200%");
  await expect(viewer.locator("img")).toHaveCSS("cursor", "grab");
  await viewer.getByRole("button", { name: "重置缩放" }).click();
  await expect(scale).toHaveText("100%");
  const fitWidth = (await viewer.locator("img").boundingBox()).width;
  const zoomIn = viewer.getByRole("button", { name: "放大图片" });
  await zoomIn.click();
  await zoomIn.click();
  await expect(scale).toHaveText("150%");
  assert.ok((await viewer.locator("img").boundingBox()).width > fitWidth);
  const box = await viewport.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -120);
  await expect(scale).toHaveText("175%");
  await expect.poll(() => viewport.evaluate(pane => pane.scrollLeft)).toBeGreaterThan(0);
  const before = await viewport.evaluate(pane => pane.scrollLeft);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 50, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => viewport.evaluate(pane => pane.scrollLeft)).toBeLessThan(before);
  await viewer.getByRole("button", { name: "缩小图片" }).click();
  await expect(scale).toHaveText("150%");
  await viewer.getByRole("button", { name: "重置缩放" }).click();
  await expect(scale).toHaveText("100%");
  await viewer.getByRole("button", { name: "下一张图片" }).click();
  await expect(viewer.getByRole("img", { name: "preview-1.png" })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(viewer.getByRole("status").filter({ hasText: "1 / 2" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  const external = "https://images.example.test/preview.png";
  const externalImage = page.waitForRequest(external);
  await page.route(external, route => route.fulfill({ contentType: "image/png", body: pictures[0] }));
  hub.emit(hub.id, { type: "message", role: "assistant", text: "Images", images: [
    { src: external }, { src: `/api/sessions/${encodeURIComponent(hub.id)}/images/1` },
  ] });
  assert.equal(await (await externalImage).headerValue("authorization"), null);
  const attachment = page.locator(".message-assistant").getByRole("button", { name: "查看图片 2" });
  await expect(attachment).toHaveCSS("cursor", "pointer");
  await attachment.click();
  await expect(viewer.getByRole("img", { name: "图片 2" })).toBeVisible();
  await expect.poll(() => viewer.locator("img").evaluate(img => img.naturalWidth)).toBe(120);
  await viewer.getByRole("button", { name: "关闭图片查看器" }).click();
  await expect(attachment).toBeFocused();
  await attachment.click();
  await viewer.click({ position: { x: 5, y: 5 } });
  await expect(viewer).toHaveCount(0);
});

async function startSampling(page) {
  await page.evaluate(() => {
    const nodes = new WeakMap(); let nextId = 0, active = true, started = false;
    const nodeId = node => { if (!nodes.has(node)) nodes.set(node, ++nextId); return nodes.get(node); };
    window.imageSamples = [];
    window.imagePhase = "pending";
    window.stopImageSampling = () => { active = false; return window.imageSamples; };
    const sample = () => {
      if (!active) return;
      const images = [...document.querySelectorAll(".message-user .message-images img")];
      if (!started && !images.length) return;
      started = true;
      const bubble = images[0]?.closest(".message-main"), row = images[0]?.closest("[data-row-key]");
      const scroll = images[0]?.closest(".timeline-scroll");
      window.imageSamples.push({ phase: window.imagePhase, row: row?.dataset.rowKey, bubble: bubble ? nodeId(bubble) : null,
        width: bubble?.getBoundingClientRect().width ?? 0, height: bubble?.getBoundingClientRect().height ?? 0,
        gap: scroll ? scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop : 0,
        images: images.map(image => ({ id: nodeId(image), src: image.getAttribute("src"), loaded: image.complete && image.naturalWidth > 0,
          width: image.getBoundingClientRect().width, height: image.getBoundingClientRect().height })),
      });
    };
    const tick = () => { if (active) { setTimeout(sample, 0); requestAnimationFrame(tick); } };
    sample(); requestAnimationFrame(tick);
  });
}

for (const first of [false, true]) for (const failure of [false, true]) test(`sent images stay decoded and sized through ${first ? "new conversation" : "follow-up"} delivery${failure ? " with a failed final image" : ""}`, { timeout: 60000 }, async t => {
  const hub = await fixture(t), { page } = hub;
  if (first) await page.getByRole("button", { name: "新建对话", exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles(pictures.map((buffer, index) => ({ name: `picture-${index}.png`, mimeType: "image/png", buffer })));
  await page.waitForFunction(() => {
    const images = [...document.querySelectorAll(".attachment-image img")];
    return images.length === 2 && images.every(image => image.complete && image.naturalWidth > 0 && image.src.includes("/api/uploads/")) && !document.querySelector(".attachment-progress");
  });
  const input = page.locator(".composer textarea"), prompt = first ? "" : "Review these images";
  await input.fill(prompt); await startSampling(page); await input.press("Control+Enter");
  const submitted = await hub.submitted.promise;
  const images = page.locator(".message-user .message-images img");
  await expect(images).toHaveCount(2);
  await expect(page.locator(".message-user .message-files")).toHaveCount(0);
  await page.waitForFunction(() => [...document.querySelectorAll(".message-user .message-images img")].every(image => image.complete && image.naturalWidth > 0));
  await frames(page);
  await page.evaluate(() => window.imagePhase = "job");
  hub.responseGate.resolve(); await frames(page);
  const id = first ? hub.create() : hub.id;
  hub.sendJob({ ...submitted, sessionId: id, state: "running", startedAt: new Date().toISOString() });
  await page.waitForURL(`**#/s/${encodeURIComponent(id)}`);
  await expect(page.locator(".timeline-scroll")).toHaveAttribute("aria-busy", "false");
  await frames(page);
  const finalReady = [Promise.withResolvers(), Promise.withResolvers()], releaseImages = Promise.withResolvers(), requests = [0, 0];
  await page.route("**/api/sessions/*/images/*", async route => {
    const index = Number(new URL(route.request().url()).pathname.split("/").at(-1));
    requests[index]++;
    finalReady[index].resolve(); await releaseImages.promise;
    // Production image responses are no-store. Also expose any second request during the swap.
    await new Promise(resolve => setTimeout(resolve, 120));
    await route.fulfill(failure && index === 1
      ? { status: 503, contentType: "text/plain", headers: { "cache-control": "no-store" }, body: "Image unavailable" }
      : { contentType: "image/png", headers: { "cache-control": "no-store" }, body: pictures[index] });
  });
  t.after(() => releaseImages.resolve());
  await page.evaluate(() => window.imagePhase = "recorded-loading");
  hub.emit(id, { type: "message", role: "user", itemId: "recorded-image-prompt", text: prompt,
    images: pictures.map((_, index) => ({ src: `/api/sessions/${encodeURIComponent(id)}/images/${index}` })) });
  await Promise.all(finalReady.map(value => value.promise));
  await frames(page, 12);
  releaseImages.resolve();
  await page.waitForFunction(failure => {
    const images = [...document.querySelectorAll(".timeline-scroll .message-user .message-images img")];
    return images.length === 2 && images.every((image, index) => image.src.includes(failure && index === 1 ? "/api/uploads/" : "/images/") && image.complete && image.naturalWidth > 0);
  }, failure);
  await page.evaluate(() => window.imagePhase = "recorded-loaded");
  await frames(page);
  const samples = await page.evaluate(() => window.stopImageSampling());
  const broken = samples.filter(sample => sample.images.length !== 2 || sample.images.some(image => !image.loaded || image.width < 1 || image.height < 1));
  t.diagnostic(JSON.stringify({ flow: first ? "new" : "follow-up", failure, requests, samples: samples.length,
    brokenFrames: broken.length, bubbles: [...new Set(samples.map(sample => sample.bubble))],
    heights: [...new Set(samples.map(sample => sample.height))], firstBroken: broken.slice(0, 2) }));
  assert.equal(broken.length, 0, `sent images disappeared or lost decoded pixels ${JSON.stringify(broken.slice(0, 3))}`);
  for (const phase of ["pending", "job", "recorded-loading", "recorded-loaded"]) {
    assert.ok(samples.filter(sample => sample.phase === phase).length >= 4, `must sample the ${phase} phase`);
  }
  const timeline = samples.filter(sample => sample.row);
  assert.equal(new Set(timeline.map(sample => sample.bubble)).size, 1, "the timeline bubble must keep its DOM identity");
  for (let index = 0; index < pictures.length; index++) {
    assert.equal(new Set(timeline.map(sample => sample.images[index].id)).size, 1, "the thumbnail must keep its DOM identity");
    assert.ok(Math.max(...timeline.map(sample => sample.images[index].width)) - Math.min(...timeline.map(sample => sample.images[index].width)) < 1, "thumbnail width changed");
    assert.ok(Math.max(...timeline.map(sample => sample.images[index].height)) - Math.min(...timeline.map(sample => sample.images[index].height)) < 1, "thumbnail height changed");
  }
  assert.ok(Math.max(...timeline.map(sample => sample.height)) - Math.min(...timeline.map(sample => sample.height)) < 1, "bubble height changed");
  assert.ok(Math.max(...timeline.map(sample => sample.width)) - Math.min(...timeline.map(sample => sample.width)) < 1, "bubble width changed");
  assert.ok(timeline.every(sample => Math.abs(sample.gap) < 2), "following the send must keep the scroll at the bottom");
});

for (const first of [false, true]) test(`peer composer sends clipboard, dropped and picked attachments in a ${first ? "new conversation" : "follow-up"}`, { timeout: 60000 }, async t => {
  const hub = await fixture(t, true), { page } = hub;
  if (first) await page.goto(`${hub.url}/#/new?cwd=D%3A%2Fwork%2Fimages&kind=codex&machine=peer-alias`);
  const input = page.locator(".composer textarea");
  await expect(input).toBeEnabled();
  await input.evaluate((element, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(bytes)], "pasted.png", { type: "image/png" }));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [...pictures[0]]);
  await expect(page.locator(".attachment-image img")).toHaveCount(1);
  await expect(page.locator(".attachment-progress")).toHaveCount(0);
  await expect(page.locator('input[type="file"]')).toHaveCount(1);
  await page.locator(".composer").evaluate((element, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(bytes)], "dropped.png", { type: "image/png" }));
    element.dispatchEvent(new DragEvent("dragenter", { dataTransfer: data, bubbles: true, cancelable: true }));
  }, [...pictures[1]]);
  await expect(page.locator(".composer-dragging")).toHaveCount(1);
  await page.locator(".composer").evaluate((element, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(bytes)], "dropped.png", { type: "image/png" }));
    element.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  }, [...pictures[1]]);
  await expect(page.locator(".attachment-progress")).toHaveCount(0);
  await page.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Peer notes") });
  await expect(page.locator(".attachment")).toHaveCount(3);
  await page.waitForFunction(() => {
    const images = [...document.querySelectorAll(".attachment-image img")];
    return images.length === 2 && images.every(image => image.complete && image.naturalWidth > 0 && image.src.includes("/api/uploads/")) && !document.querySelector(".attachment-progress");
  });
  await input.press("Control+Enter");
  const submitted = await hub.submitted.promise;
  assert.equal(submitted.items.filter(item => item.type === "image").length, 2);
  assert.deepEqual(submitted.items.find(item => item.type === "file"), { type: "file", path: "D:/uploads/upload-2-notes.txt", name: "notes.txt" });
  assert.equal(hub.requests[0].path, first ? "/api/peer-conversation/jobs" : "/api/jobs");
  assert.equal(hub.requests[0].machine, first ? "peer-alias" : null);
  assert.equal(submitted.sessionId, first ? undefined : hub.id);
  assert.deepEqual(hub.uploads, [...pictures, Buffer.from("Peer notes")]);
  const images = page.locator(".message-user .message-images img");
  await expect(images).toHaveCount(2);
  await page.waitForFunction(() => [...document.querySelectorAll(".message-user .message-images img")].every(image => image.complete && image.naturalWidth > 0));
  hub.responseGate.resolve(); await frames(page);
  const id = first ? hub.create() : hub.id;
  hub.sendJob({ ...submitted, sessionId: id, state: "running", startedAt: new Date().toISOString() });
  await page.waitForURL(`**#/s/${encodeURIComponent(id)}`);
  hub.emit(id, { type: "message", role: "user", itemId: "recorded-peer-images", text: "",
    images: pictures.map((_, index) => ({ src: `/api/sessions/${encodeURIComponent(id)}/images/${index}` })),
    files: submitted.items.filter(item => item.type === "file").map(({ name, path }) => ({ name, path })) });
  try {
    await page.waitForFunction(() => {
      const images = [...document.querySelectorAll(".timeline-scroll .message-user .message-images img")];
      return images.length === 2 && images.every(image => image.src.includes("peer-alias%3Acodex%3A") && image.src.includes("/images/") && image.complete && image.naturalWidth > 0);
    });
  } catch (error) {
    const state = await page.locator(".timeline-scroll .message-user .message-images img").evaluateAll(images => images.map(image => ({ src: image.getAttribute("src"), resolved: image.src, complete: image.complete, naturalWidth: image.naturalWidth })));
    throw new Error(`${error.message}; peer image state: ${JSON.stringify(state)}`);
  }
});
