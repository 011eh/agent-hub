import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

// Exercise the source module without producing or depending on web/dist.
const sourceRoot = new URL("../src/", import.meta.url).href;
const dataUrl = new URL("data.ts", sourceRoot).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("./") && !specifier.endsWith(".ts") && context.parentURL?.startsWith(sourceRoot)) {
      const candidate = new URL(specifier + ".ts", context.parentURL);
      if (existsSync(candidate)) return nextResolve(candidate.href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(dataUrl + "?")) {
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform" }),
      };
    }
    return nextLoad(url, context);
  },
});

const deferred = () => Promise.withResolvers();
const json = value => ({ ok: true, json: async () => value });
const settle = async () => {
  // Bounded microtask turns, independent of elapsed wall time.
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
const session = (id, extra = {}) => ({
  sessionId: id, nativeId: id, machine: "test", source: "codex", status: "idle",
  startedAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  ...extra,
});
const message = (text, extra = {}) => ({ type: "message", role: "user", text, ...extra });
const page = (items = [], nextCursor = 0, hasMore = false) => ({ items, nextCursor, hasMore });
const sse = (data, id, type = "session") =>
  (id ? `id: ${id}\n` : "") + `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

let moduleId = 0;
async function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const frames = new Map(), handlers = new Map(), requests = [], streams = [], deadlines = [];
  const liveStreams = [];
  let frameId = 0, route = () => { throw new Error("Unexpected request"); };
  const originals = new Map();
  function install(key, value) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  install("window", {
    location: new URL("http://localhost/"),
    addEventListener(type, handler) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(handler);
    },
    removeEventListener(type, handler) { handlers.get(type)?.delete(handler); },
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: timer => clearTimeout(timer),
  });
  install("localStorage", { length: 0, key: () => null, getItem: () => null, setItem() {}, removeItem() {} });
  install("requestAnimationFrame", callback => { frames.set(++frameId, callback); return frameId; });
  install("cancelAnimationFrame", id => frames.delete(id));
  t.mock.method(AbortSignal, "timeout", milliseconds => {
    deadlines.push(milliseconds);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), milliseconds);
    return controller.signal;
  });
  install("fetch", (path, options = {}) => {
    requests.push({ path, ...options });
    if (path.includes("/stream")) {
      const ready = deferred();
      let controller;
      const body = new ReadableStream({
        start(value) { controller = value; },
      });
      const stream = {
        options,
        open() { ready.resolve({ ok: true, body }); },
        push(text) { controller.enqueue(new TextEncoder().encode(text)); },
        end() { controller.close(); },
      };
      options.signal.addEventListener("abort", () => {
        ready.reject(options.signal.reason);
        controller.error(options.signal.reason);
      }, { once: true });
      streams.push(stream);
      return ready.promise;
    }
    return Promise.resolve(route(path, options));
  });
  const data = await import(`../src/data.ts?catalog-load=${++moduleId}`);
  t.after(async () => {
    data.stopCatalog();
    for (const stream of liveStreams) stream.close();
    await settle();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return {
    data, requests, streams, deadlines,
    route(handler) { route = handler; },
    liveStream(...args) {
      const stream = new data.LiveStream("/api/test/stream", ...args);
      liveStreams.push(stream);
      return stream;
    },
    count(path) { return requests.filter(request => request.path === path).length; },
    raf() {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(0);
    },
    get scheduledFrames() { return frames.size; },
    async tick(milliseconds = 50) { t.mock.timers.tick(milliseconds); await settle(); },
    dispatch(type) { for (const handler of handlers.get(type) ?? []) handler(); },
  };
}

function catalogRoute(snapshot, events = () => json(page())) {
  return (path, options) => {
    if (path === "/api/sessions") return typeof snapshot === "function" ? snapshot(options) : json(snapshot);
    if (path === "/api/machines") return json([{ name: "test", local: true }]);
    if (path === "/api/health") return json({ sources: [] });
    if (path.startsWith("/api/jobs?")) return json([]);
    return events(path, options);
  };
}

test("cached rows precede machines, stay quiet through discovery, and reconcile on readiness", async t => {
  const f = await fixture(t);
  const machines = deferred(), catchup = deferred();
  let state = "starting", snapshots = 0;
  const cached = session("old", { title: "Cached", stale: true, staleReason: "cached" });
  const fresh = session("old", { title: "Confirmed", updatedAt: "2026-11-30T00:00:00.000Z" });
  const removed = session("missing", { title: "Removed" });
  const route = catalogRoute(() => {
    if (++snapshots === 2) return catchup.promise;
    return json(state === "starting" ? [cached, removed] : [fresh]);
  });
  f.route((path, options) => {
    if (path === "/api/health") return json({ sources: [{ kind: "codex", state }] });
    if (path === "/api/machines") return machines.promise;
    return route(path, options);
  });
  await f.data.startCatalog();
  const { catalog } = f.data;
  assert.equal(catalog.value.sessions[0].title, "Cached");
  assert.equal(catalog.value.sourcesReady, false);
  assert.equal(catalog.value.loading, true);
  f.streams[0].open();
  await settle();
  f.streams[0].push(sse({ sessionId: "missing" }, undefined, "session_removed") +
    sse(session("discovered", { status: "error", title: "Discovered" })));
  await settle();
  await f.tick();
  catchup.resolve(json([cached, removed]));
  await settle();
  assert.deepEqual(catalog.value.sessions.map(row => row.sessionId), ["old", "discovered"]);
  assert.deepEqual(catalog.value.highlighted, {});
  state = "ready";
  await f.tick(500);
  assert.equal(catalog.value.sourcesReady, true);
  assert.equal(catalog.value.loading, false);
  assert.deepEqual(catalog.value.sessions, [fresh]);
  machines.resolve(json([{ name: "test", local: true }]));
  await settle();
  assert.equal(catalog.value.machines[0].name, "test");
});

test("a stalled or failed source releases the empty sidebar without seeding a partial scan", async t => {
  const f = await fixture(t);
  let state = "starting";
  const route = catalogRoute([]);
  f.route((path, options) => path === "/api/health" ? json({ sources: [{ kind: "codex", state }] }) : route(path, options));
  await f.data.startCatalog();
  assert.equal(f.data.catalog.value.loading, true);
  await f.tick(30_000);
  assert.equal(f.data.catalog.value.loading, false);
  assert.equal(f.data.catalog.value.sourcesReady, false);
  state = "error";
  await f.tick(5000);
  assert.equal(f.data.catalog.value.loading, false);
  assert.equal(f.data.catalog.value.sourcesReady, true);
});

test("session opening settles after every gap page, including a cached reopen", async t => {
  const f = await fixture(t);
  const cache = new f.data.SessionCache("s");
  t.after(() => cache.close());
  const event = seq => message(String(seq), { sessionId: "s", seq, role: "assistant", ts: new Date(seq).toISOString() });
  let gap = deferred();
  f.route(path => {
    if (path.includes("tail=1")) return json(page([event(1)], 1));
    if (path.includes("since=1")) return json(page([event(2)], 2, true));
    return gap.promise;
  });
  const first = cache.open();
  await settle();
  assert.equal(cache.value.timeline.lastSeq, 2);
  assert.equal(cache.value.loading, false);
  assert.equal(cache.value.settled, false);
  gap.resolve(json(page([event(3)], 3)));
  await first;
  assert.equal(cache.value.settled, true);
  cache.close();
  gap = deferred();
  const second = cache.open();
  assert.equal(cache.value.settled, false);
  gap.resolve(json(page([event(4)], 4)));
  await second;
  assert.equal(cache.value.timeline.lastSeq, 4);
  assert.equal(cache.value.settled, true);
  cache.close();
});

test("concurrent older-page callers wait for the same request instead of returning early", async t => {
  const f = await fixture(t);
  const cache = new f.data.SessionCache("s");
  t.after(() => cache.close());
  const response = deferred();
  let requests = 0;
  f.route(path => {
    if (path.includes("before=")) {
      requests++;
      return response.promise;
    }
    throw new Error(`Unexpected request ${path}`);
  });
  cache.olderCursor = 9;
  cache.update({ ...cache.value, hasOlder: true });
  const first = cache.older();
  const concurrent = cache.older();
  assert.strictEqual(concurrent, first);
  await settle();
  assert.equal(requests, 1);
  let settled = false;
  first.then(() => { settled = true; });
  await settle();
  assert.equal(settled, false);
  response.resolve(json(page([message("older", { sessionId: "s", seq: 1, ts: new Date(1).toISOString() })], 1, false)));
  await Promise.all([first, concurrent]);
  assert.equal(settled, true);
  assert.equal(cache.value.olderRevision, 1);
  assert.equal(cache.value.olderLoading, false);
});

test("catalog takes an independent snapshot, catches up only after subscription, and refreshes on reconnect", async t => {
  const f = await fixture(t);
  const catchup = deferred();
  let snapshots = 0;
  f.route(catalogRoute(() => {
    snapshots++;
    if (snapshots === 2) return catchup.promise;
    return json([snapshots === 1
      ? session("existing", { title: "Initial" })
      : session("existing", { title: "Reconnected", updatedAt: "2026-12-03T00:00:00.000Z" })]);
  }));
  await f.data.startCatalog();
  await settle();
  assert.equal(f.count("/api/sessions"), 1);
  assert.equal(f.data.catalog.value.sessions[0].title, "Initial");
  assert.equal(f.requests.filter(request => request.path.startsWith("/api/jobs?")).length, 3);
  assert.equal(f.streams.length, 1);

  f.streams[0].open();
  await settle();
  assert.equal(f.count("/api/sessions"), 2);
  f.streams[0].push(sse(session("existing", { title: "Live", updatedAt: "2026-12-02T00:00:00.000Z" })) +
    sse(session("new", { title: "New during catch-up" })));
  await settle();
  await f.tick();
  catchup.resolve(json([session("existing", { title: "Stale" })]));
  await settle();
  assert.deepEqual(f.data.catalog.value.sessions.map(meta => meta.title), ["Live", "New during catch-up"]);
  assert.equal(f.count("/api/sessions"), 2);
  assert.equal(f.requests.filter(request => request.path.startsWith("/api/jobs?")).length, 6);
  for (const state of ["", "queued", "running"]) {
    const matching = f.requests.filter(request => request.path.startsWith("/api/jobs?") &&
      (new URL(request.path, "http://localhost").searchParams.get("state") ?? "") === state);
    assert.equal(matching.length, 2);
  }

  f.streams[0].end();
  await settle();
  assert.equal(f.data.catalog.value.connection.state, "reconnecting");
  await f.tick(1000);
  assert.equal(f.streams.length, 2);
  assert.equal(f.count("/api/sessions"), 2);
  f.streams[1].open();
  await settle();
  assert.equal(f.count("/api/sessions"), 3);
  assert.equal(f.requests.filter(request => request.path.startsWith("/api/jobs?")).length, 9);
  assert.equal(f.data.catalog.value.sessions[0].title, "Reconnected");
});

test("two title slots deduplicate snapshots and frames, time out hung reads, and yield between older peer pages", async t => {
  const f = await fixture(t), reads = [];
  let active = 0, peak = 0;
  const metas = [
    session("hung-a"), session("hung-b"), session("paged"), session("real-race"),
    session("native", { title: "Native title" }), session("empty", { empty: true }),
    ...Array.from({ length: 24 }, (_, i) => session(`fallback-${i}`)),
  ];
  f.route(catalogRoute(metas, (path, { signal }) => {
    const result = deferred();
    const url = new URL(path, "http://localhost");
    const id = decodeURIComponent(url.pathname.split("/")[3]);
    active++;
    peak = Math.max(peak, active);
    const read = { id, since: Number(url.searchParams.get("since")), signal, resolve: result.resolve };
    reads.push(read);
    signal.addEventListener("abort", () => result.reject(signal.reason), { once: true });
    return result.promise.finally(() => { active--; });
  }));
  await f.data.startCatalog();
  assert.deepEqual(reads.map(read => read.id), ["hung-a", "hung-b"]);
  assert.equal(peak, 2);
  f.streams[0].open();
  f.streams[0].push(metas.map(meta => sse(meta)).join(""));
  await settle();
  await f.tick();
  assert.equal(reads.length, 2);
  assert.equal(f.count("/api/sessions"), 2);
  await f.tick(29_949);
  assert.equal(reads.length, 2);
  await f.tick(1);
  assert.deepEqual(reads.map(read => read.id), ["hung-a", "hung-b", "paged", "real-race"]);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(active, 2);

  reads[2].resolve(json(page([
    message("Injected title", { injected: true }), message("Assistant title", { role: "assistant" }), message("   "),
  ], 10, true)));
  await settle();
  assert.equal(reads[4].id, "fallback-0");
  f.streams[0].push(sse(session("real-race", { title: "Real title" })) +
    sse(session("paged")) + sse(session("paged")));
  await settle();
  await f.tick();
  reads[3].resolve(json(page([message("Must not replace the real title")], 1)));
  await settle();
  assert.equal(f.data.catalog.value.sessions.find(meta => meta.sessionId === "real-race").title, "Real title");

  let handled = 4;
  while (handled < reads.length && handled < 30) {
    const read = reads[handled++];
    if (read.id === "paged" && read.since === 10) {
      // An older peer can advance an opaque cursor through an empty page.
      read.resolve(json(page([], 20, true)));
    } else if (read.id === "paged") {
      assert.equal(read.since, 20);
      read.resolve(json(page([message("  First\n user    prompt " + "x".repeat(200))], 21)));
    } else if (read.id === "fallback-0") {
      read.resolve(json(page([], 0, true)));
    } else {
      read.resolve(json(page([message(`Title for ${read.id}`)], 1)));
    }
    await settle();
  }
  assert.equal(active, 0);
  assert.equal(peak, 2);
  assert.deepEqual(reads.filter(read => read.id === "paged").map(read => read.since), [0, 10, 20]);
  assert.ok(reads.findIndex(read => read.id === "paged" && read.since === 10) >
    reads.findIndex(read => read.id === "fallback-23"));
  assert.equal(reads.length, 30);
  // Resolved titles are applied to the catalog in one batched update.
  assert.ok(f.deadlines.filter(milliseconds => milliseconds !== 300).every(milliseconds => milliseconds === 30_000));
  await f.tick(300);
  const title = f.data.catalog.value.sessions.find(meta => meta.sessionId === "paged").title;
  assert.equal(title, (" First user prompt " + "x".repeat(200)).slice(0, 160));
  assert.equal(f.data.catalog.value.sessions.find(meta => meta.sessionId === "native").title, "Native title");
});

test("stop and restart abort stale snapshots and title reads, clear queued work, and retain resolved titles", async t => {
  const f = await fixture(t), staleSnapshot = deferred(), reads = [];
  let snapshots = 0;
  f.route(catalogRoute(() => {
    if (++snapshots === 1) return staleSnapshot.promise;
    const sessions = [session("cached"), session("blocked"), session("queued")];
    if (snapshots === 2) sessions.push(session("discarded"));
    return json(sessions);
  }, (path, { signal }) => {
    const result = deferred();
    reads.push({ path, signal, resolve: result.resolve });
    signal.addEventListener("abort", () => result.reject(signal.reason), { once: true });
    return result.promise;
  }));
  const firstStart = f.data.startCatalog();
  const firstSignal = f.requests.find(request => request.path === "/api/sessions").signal;
  f.data.stopCatalog();
  assert.equal(firstSignal.aborted, true);
  staleSnapshot.resolve(json([session("stale")]));
  await firstStart;
  assert.equal(f.streams.length, 0);
  assert.equal(f.data.catalog.value.sessions.length, 0);

  await f.data.startCatalog();
  assert.equal(reads.length, 2);
  reads[0].resolve(json(page([message("Cached title")], 1)));
  await settle();
  assert.equal(reads.length, 3);
  f.data.stopCatalog();
  assert.equal(reads[1].signal.aborted, true);
  assert.equal(reads[2].signal.aborted, true);
  const snapshotAtStop = f.data.catalog.value;
  await settle();
  assert.equal(f.data.catalog.value, snapshotAtStop);
  await f.data.startCatalog();
  await settle();
  assert.equal(reads.length, 5);
  assert.ok(reads.slice(3).every(read => !read.path.includes("/cached/")));
  assert.ok(reads.every(read => !read.path.includes("/discarded/")));
  assert.equal(f.data.catalog.value.sessions.find(meta => meta.sessionId === "cached").title, "Cached title");
  f.data.stopCatalog();
  await settle();
  await f.tick(30_000);
  assert.equal(reads.length, 5);
});

test("SSE delivers bounded ordered batches with suspended rAF, limits reads, and resumes without a burst", async t => {
  const f = await fixture(t), batches = [], states = [];
  const stream = f.liveStream(batch => batches.push(batch), state => states.push(state), async () => {});
  f.streams[0].open();
  await settle();
  const items = Array.from({ length: 205 }, (_, i) => sse({ seq: i + 1 }, `opaque-${i + 1}`, "message"));
  f.streams[0].push(items.slice(0, 200).join(""));
  f.streams[0].push(items.slice(200).join(""));
  await settle();
  assert.equal(batches.length, 0);
  assert.equal(f.scheduledFrames, 1);
  // The second chunk stays unread while the first batch awaits delivery.
  for (let i = 0; i < 3; i++) {
    await f.tick();
    assert.equal(batches.length, i + 1);
    assert.equal(batches[i].length, 64);
  }
  assert.deepEqual(batches.flat().map(frame => frame.data.seq), Array.from({ length: 192 }, (_, i) => i + 1));
  f.raf();
  await settle();
  assert.equal(batches.at(-1).length, 13);
  assert.deepEqual(batches.flat().map(frame => frame.data.seq), Array.from({ length: 205 }, (_, i) => i + 1));
  await f.tick();
  assert.equal(batches.length, 4);
  assert.equal(f.scheduledFrames, 0);
  stream.retry();
  assert.equal(f.streams[1].options.headers["Last-Event-ID"], "opaque-205");
  f.streams[1].open();
  await settle();
  f.streams[1].push(sse({ seq: 206 }, "opaque-206", "message"));
  await settle();
  stream.close();
  assert.equal(batches.at(-1)[0].data.seq, 206);
  assert.equal(f.scheduledFrames, 0);
  await f.tick(60_000);
  f.dispatch("online");
  assert.equal(f.streams.length, 2);
  assert.equal(states.at(-1).state, "connected");
});

test("SSE retry during a suspended batch keeps the parsed cursor and close flushes only the bounded remainder", async t => {
  const f = await fixture(t), batches = [];
  const stream = f.liveStream(batch => batches.push(batch), () => {}, async () => {});
  f.streams[0].open();
  await settle();
  const frames = Array.from({ length: 130 }, (_, i) => sse({ seq: i + 1 }, `cursor-${i + 1}`, "message"));
  f.streams[0].push(frames.join(""));
  await settle();
  stream.retry();
  assert.equal(f.streams[1].options.headers["Last-Event-ID"], "cursor-64");
  f.streams[1].open();
  f.streams[1].push(frames.slice(64).join(""));
  await settle();
  assert.equal(batches.length, 0);
  await f.tick();
  assert.deepEqual(batches.map(batch => batch.length), [64]);
  await f.tick();
  stream.close();
  assert.deepEqual(batches.map(batch => batch.length), [64, 64, 2]);
  assert.deepEqual(batches.flat().map(frame => frame.data.seq), Array.from({ length: 130 }, (_, i) => i + 1));
  await f.tick(60_000);
  assert.equal(f.streams.length, 2);
  assert.equal(batches.length, 3);
});

test("SSE bounds batch characters, accepts a single large frame, and keeps cursors across automatic retry", async t => {
  const f = await fixture(t), batches = [];
  let fills = 0;
  f.liveStream(batch => batches.push(batch), () => {}, async () => { fills++; });
  f.streams[0].open();
  await settle();
  const large = "x".repeat(6 * 1024 * 1024);
  const largeFrame = sse({ seq: 3, text: large }, "large", "message");
  f.streams[0].push(sse({ seq: 1, text: "x".repeat(150_000) }, "one", "message") +
    sse({ seq: 2, text: "x".repeat(150_000) }, "two", "message") +
    largeFrame.slice(0, 3 * 1024 * 1024));
  f.streams[0].push(largeFrame.slice(3 * 1024 * 1024) + sse({ seq: 4 }, "four", "message"));
  await settle();
  for (let i = 0; i < 4; i++) await f.tick();
  assert.deepEqual(batches.map(batch => batch.map(frame => frame.data.seq)), [[1], [2], [3], [4]]);
  assert.equal(batches[2][0].data.text, large);
  f.streams[0].end();
  await settle();
  await f.tick(1000);
  assert.equal(f.streams.length, 2);
  assert.equal(f.streams[1].options.headers["Last-Event-ID"], "four");
  f.streams[1].open();
  await settle();
  assert.equal(fills, 2);
  f.streams[1].push(sse({ seq: 5 }, "five", "message"));
  await settle();
  await f.tick();
  assert.equal(batches.at(-1)[0].data.seq, 5);
});
