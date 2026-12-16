import { test } from "node:test";
import assert from "node:assert/strict";
import { attachments } from "../../src/sources/attachments.ts";
import { mapItem } from "../../src/sources/codex/mapping.ts";
import { transcriptEvents } from "../../src/sources/claude/mapping.ts";
import { HubStore } from "../../src/core/store.ts";
import { applyEvents, emptyTimeline, groupBlocks } from "../src/timeline.ts";
import { composerImages, pendingUserMessages } from "../src/sessionSends.ts";

test("Codex and Claude image sources reach visible messages through public event normalization", () => {
  const src = "data:image/png;base64,YQ==";
  for (const content of [
    [{ type: "input_image", image_url: src }],
    [{ type: "image_url", image_url: { url: src } }],
    [{ type: "image", source: { type: "base64", media_type: "image/png", data: "YQ==" } }],
  ]) assert.deepEqual(attachments(content).images, [{ src }]);
  const context = "<environment_context>\n  <cwd>D:/work/images</cwd>\n</environment_context>";
  const codex = mapItem({ type: "message", id: "codex", role: "user", content: [
    { type: "input_text", text: context }, { type: "input_text", text: "Inspect the image" },
    { type: "local_image", path: "D:/work/images/clipboard.png" },
  ] }, true).map(event => event.body);
  const visible = codex.find(event => event.type === "message" && !event.injected);
  assert.equal(visible?.text, "Inspect the image");
  assert.deepEqual(visible.images, [{ src: "D:/work/images/clipboard.png" }]);
  assert.ok(codex.filter(event => event.injected).every(event => !event.images));
  const imageOnly = mapItem({ type: "message", role: "user", content: [
    { type: "input_text", text: context }, { type: "image_url", image_url: { url: src } },
  ] }, true).map(event => event.body);
  assert.deepEqual(imageOnly.find(event => !event.injected)?.images, [{ src }]);
  const claude = transcriptEvents({ type: "user", uuid: "claude", message: { content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "YQ==" } },
  ] } }).map(event => event.body);
  const store = new HubStore(":memory:", []);
  try {
    for (const [kind, events] of [["codex", codex], ["claude", claude]]) {
      const sessionId = `test:${kind}:images`, ts = new Date().toISOString();
      store.upsertSession({ sessionId, nativeId: "images", machine: "test", kind, title: "Images", status: "idle", updatedAt: ts });
      const publicEvents = events.map((event, index) => store.publicEvent({ ...event, sessionId, ts, seq: index + 1 }));
      const blocks = groupBlocks(applyEvents(emptyTimeline(), publicEvents).blocks).flatMap(row => row.blocks);
      const image = blocks.find(block => block.k === "msg" && !block.injected && block.images?.length)?.images[0];
      assert.equal(image?.src, kind === "codex" ? `/api/sessions/${encodeURIComponent(sessionId)}/images/0` : src);
    }
  } finally { store.close(); }
});

test("restored upload items supply previews and matched batched sends retain every image", () => {
  const upload = "12345678-1234-1234-1234-123456789abc";
  const tokens = [{ id: "restored", name: "image.png", item: { type: "image", path: `D:/data/uploads/2026-12-13/${upload}-image.png` } }];
  assert.deepEqual(composerImages(tokens), [{ src: `/api/uploads/${upload}` }]);
  const ts = "2026-12-13T01:00:00Z";
  const job = { id: "leader", kind: "codex", state: "running", prompt: "First", createdAt: ts };
  const merged = { ...job, id: "merged", prompt: "Second", mergedInto: job.id };
  const sends = [job, merged].map(job => ({ id: job.id, job, tokens, baseSeq: 0, queued: false }));
  assert.deepEqual(pendingUserMessages(sends, [job, merged], []).echoes[0].images, composerImages(tokens));
  const block = { key: "m:confirmed", k: "msg", role: "user", text: "First\n\nSecond", seq: 1, ts };
  const delivery = pendingUserMessages(sends, [job, merged], [block]);
  assert.equal(delivery.echoes.length, 0);
  assert.deepEqual(delivery.rowImages.get(block.key), [...composerImages(tokens), ...composerImages(tokens)]);
});
