import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import type { HubConfig } from "../src/config.ts";
import type { HubEvent, SessionMeta } from "../src/model/index.ts";

export function config(overrides: Partial<HubConfig> = {}): HubConfig {
  return { machine: "local", port: 0, database: ":memory:", ringSize: 20, fake: true, sources: {}, peers: [], webRoot: "tests/no-web-build", ...overrides };
}

export function meta(machine = "local", nativeId = "scripted"): SessionMeta {
  return { sessionId: `${machine}:fake:${nativeId}`, machine, nativeId, kind: "fake", status: "unknown", capabilities: { liveDelta: true, status: true, control: false } };
}

export function message(sessionId: string, seq: number, text = `message ${seq}`): HubEvent {
  return { sessionId, seq, ts: new Date().toISOString(), type: "message", role: "assistant", text };
}

export async function fixture(overrides: Partial<HubConfig> = {}) {
  const options = config(overrides);
  const source = new FakeSource(options.machine);
  const store = new HubStore(options.database, [source], options.ringSize);
  for (const session of await source.listSessions()) store.upsertSession(session);
  const server = new HubHttpServer(store, options);
  const address = await server.listen();
  return { source, store, server, ...address, url: `http://127.0.0.1:${address.port}`, id: source.meta.sessionId,
    async close() { await source.stop(); await server.close(); store.close(); } };
}

export async function readFrames(url: string, count: number, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("SSE test timed out")), 5000);
  const response = await fetch(url, { headers, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames: { id: string; event: HubEvent }[] = [];
  let buffer = "";
  try {
    while (frames.length < count) {
      const next = await reader.read();
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = block.split("\n").find(line => line.startsWith("data: "))?.slice(6);
        const id = block.split("\n").find(line => line.startsWith("id: "))?.slice(4);
        if (data && id) frames.push({ id, event: JSON.parse(data) as HubEvent });
        if (frames.length === count) break;
      }
    }
    return frames;
  } finally { clearTimeout(timeout); controller.abort(); await reader.cancel().catch(() => {}); }
}
