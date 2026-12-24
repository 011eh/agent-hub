import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "../src/model/index.ts";
import { fixture, meta } from "./helpers.ts";

function imageUrl(url: string, context: Record<string, string>, path: string): string {
  return `${url}/api/files/image?${new URLSearchParams({ path, ...context })}`;
}

async function setup(t: test.TestContext, machine = "local") {
  const root = await mkdtemp(join(tmpdir(), "hub-file-images-"));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const hub = await fixture({ machine, lan: { listen: "127.0.0.1:0", token: "image-token" } });
  hub.store.upsertSession({ ...hub.source.meta, cwd });
  t.after(async () => { await hub.close(); await rm(root, { recursive: true, force: true }); });
  return { ...hub, root, cwd };
}

test("file image previews enforce authentication, known cwd, image MIME and size limits", async t => {
  const hub = await setup(t);
  const context = { sessionId: hub.id };
  const lan = `http://127.0.0.1:${hub.lanPort}`;
  for (const [extension, type] of [["png", "image/png"], ["svg", "image/svg+xml"], ["bmp", "image/bmp"]]) {
    const path = join(hub.cwd, `picture.${extension}`);
    await writeFile(path, extension!);
    const response = await fetch(imageUrl(hub.url, context, path));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), type);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(await response.text(), extension);
    const head = await fetch(imageUrl(hub.url, context, path), { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(extension!.length));
    assert.equal(await head.text(), "");
  }
  const route = imageUrl(lan, context, "picture.png");
  assert.equal((await fetch(route)).status, 401);
  assert.equal((await fetch(route, { headers: { authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await fetch(route, { headers: { authorization: "Bearer image-token" } })).status, 200);
  assert.equal((await fetch(`${route}&token=image-token`)).status, 200);
  assert.equal((await fetch(imageUrl(hub.url, { cwd: hub.cwd }, "picture.png"))).status, 200);
  assert.equal((await fetch(imageUrl(hub.url, { cwd: hub.root }, "project/picture.png"))).status, 404);
  assert.equal((await fetch(imageUrl(hub.url, {}, join(hub.cwd, "picture.png")))).status, 404);
  assert.equal((await fetch(imageUrl(hub.url, { cwd: hub.cwd, machine: "remote" }, "picture.png"))).status, 404);
  const noCwd = meta("local", "no-cwd");
  hub.store.upsertSession(noCwd);
  assert.equal((await fetch(imageUrl(hub.url, { sessionId: noCwd.sessionId, cwd: hub.cwd }, "picture.png"))).status, 404);
  assert.equal((await fetch(imageUrl(hub.url, context, "missing.png"))).status, 404);
  assert.equal((await fetch(imageUrl(hub.url, context, "notes.txt"))).status, 404);
  assert.equal((await fetch(imageUrl(hub.url, context, "picture.png"), { method: "POST" })).status, 405);
  const large = join(hub.cwd, "large.png");
  await writeFile(large, "");
  await truncate(large, 20 * 1024 * 1024 + 1);
  assert.equal((await fetch(imageUrl(hub.url, context, large))).status, 413);
});

test("outside-cwd image previews require exact references from the selected session", async t => {
  const hub = await setup(t);
  const context = { sessionId: hub.id };
  const outside = join(hub.root, "outside image.png");
  const hidden = join(hub.root, "hidden.png");
  await writeFile(outside, "outside");
  await writeFile(hidden, "hidden");
  assert.equal((await fetch(imageUrl(hub.url, context, outside))).status, 403);
  const second = { ...meta("local", "other"), cwd: hub.cwd };
  hub.store.upsertSession(second);
  hub.store.append({ sessionId: second.sessionId, seq: 1, ts: new Date().toISOString(), type: "message", role: "user", text: `@${hidden}` });
  assert.equal((await fetch(imageUrl(hub.url, context, hidden))).status, 403);
  hub.store.append({ sessionId: hub.id, seq: 1, ts: new Date().toISOString(), type: "message", role: "user", text: `@${outside}` });
  assert.equal(await (await fetch(imageUrl(hub.url, context, outside))).text(), "outside");
  assert.equal((await fetch(imageUrl(hub.url, { sessionId: second.sessionId }, outside))).status, 403);
  assert.equal((await fetch(imageUrl(hub.url, { cwd: hub.cwd }, outside))).status, 403);
  const linked = join(hub.cwd, "linked");
  await symlink(hub.root, linked, process.platform === "win32" ? "junction" : "dir");
  try {
    const escaped = join(linked, "hidden.png");
    hub.store.append({ sessionId: hub.id, seq: 2, ts: new Date().toISOString(), type: "message", role: "user", text: `@${escaped}` });
    assert.equal((await fetch(imageUrl(hub.url, context, escaped))).status, 403);
  } finally { await rm(linked); }
});

test("optimistic previews wait for a saved submission and preserve session isolation", async t => {
  const hub = await setup(t);
  const firstCwd = join(hub.root, "first-conversation");
  await mkdir(firstCwd);
  const path = join(firstCwd, "new.png");
  const outside = join(hub.root, "outside.png");
  await writeFile(path, "new");
  await writeFile(outside, "outside");
  const job: Job = {
    id: "new-job", clientRequestId: "new-client", kind: "codex", cwd: firstCwd,
    state: "queued", prompt: `@${outside}`, attempts: 0, createdAt: new Date().toISOString(),
  };
  const response = fetch(imageUrl(hub.url, { cwd: firstCwd, clientRequestId: "new-client" }, path));
  const save = setTimeout(() => hub.store.saveJob(job), 50);
  t.after(() => clearTimeout(save));
  assert.equal(await (await response).text(), "new");
  assert.equal(await (await fetch(imageUrl(hub.url, { jobId: job.id }, outside))).text(), "outside");
  assert.equal((await fetch(imageUrl(hub.url, { sessionId: hub.id, jobId: job.id }, outside))).status, 404);
  const pending = fetch(imageUrl(hub.url, { sessionId: hub.id, clientRequestId: "followup-client" }, outside));
  const followupSave = setTimeout(() => hub.store.saveJob({ ...job, id: "followup", cwd: undefined, sessionId: hub.id, clientRequestId: "followup-client" }), 50);
  t.after(() => clearTimeout(followupSave));
  assert.equal(await (await pending).text(), "outside");
});

test("peer file previews use the peer token and map public session and job identities", async t => {
  const peer = await setup(t, "peer-host");
  const local = await fixture({ peers: [{ name: "peer-alias", url: `http://127.0.0.1:${peer.lanPort}`, token: "image-token" }] });
  t.after(() => local.close());
  const path = join(peer.cwd, "peer.svg");
  const outside = join(peer.root, "peer-outside.bmp");
  await writeFile(path, "peer svg");
  await writeFile(outside, "peer bmp");
  const sessionId = peer.id.replace("peer-host:", "peer-alias:");
  const response = await fetch(imageUrl(local.url, { sessionId }, path));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/svg+xml");
  assert.equal(await response.text(), "peer svg");
  peer.store.saveJob({ id: "peer-job", sessionId: peer.id, clientRequestId: "peer-client", kind: "codex", state: "queued", prompt: "", items: [{ type: "file", path: outside, name: "outside" }], attempts: 0, createdAt: new Date().toISOString() });
  const image = await fetch(imageUrl(local.url, { sessionId, jobId: "peer-alias:job:peer-job", clientRequestId: "peer-client" }, outside));
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/bmp");
  assert.equal(await image.text(), "peer bmp");
  const optimisticPath = join(peer.root, "optimistic.png");
  await writeFile(optimisticPath, "peer optimistic");
  const optimistic = fetch(imageUrl(local.url, { sessionId, clientRequestId: "peer-pending" }, optimisticPath));
  const save = setTimeout(() => peer.store.saveJob({ id: "peer-pending-job", sessionId: peer.id, clientRequestId: "peer-pending", kind: "codex", state: "queued", prompt: `@${optimisticPath}`, attempts: 0, createdAt: new Date().toISOString() }), 50);
  t.after(() => clearTimeout(save));
  assert.equal(await (await optimistic).text(), "peer optimistic");
  const head = await fetch(imageUrl(local.url, { sessionId }, path), { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("the local file panel previews images outside the session directory; LAN and unmarked requests do not", async t => {
  const hub = await setup(t);
  const outside = join(hub.root, "still.png");
  await writeFile(outside, "outside");
  const panel = { sessionId: hub.id, panel: "1" };
  assert.equal((await fetch(imageUrl(hub.url, panel, outside))).status, 200);
  assert.equal((await fetch(imageUrl(hub.url, { sessionId: hub.id }, outside))).status, 403);
  assert.equal((await fetch(imageUrl(`http://127.0.0.1:${hub.lanPort}`, panel, outside), { headers: { authorization: "Bearer image-token" } })).status, 403);
  assert.equal((await fetch(imageUrl(hub.url, { cwd: hub.cwd, panel: "1" }, outside))).status, 403);
});
