import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { continuationPrompt } from "../src/core/jobs.ts";
import { readSseFrames } from "../src/http/sse.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import type { ComposerCommand, ComposerModel, ComposerConfiguration, HubEvent, InputItem, Job, SessionMeta, SourceControl } from "../src/model/index.ts";
import { config } from "./helpers.ts";

async function fixture(machine: string, options: { kind?: "claude" | "codex"; lan?: boolean; controlLan?: boolean; peers?: ReturnType<typeof config>["peers"] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "hub-peer-uploads-"));
  const source = new FakeSource(machine, 1000, false, options.kind ?? "codex");
  const store = new HubStore(":memory:", [source]);
  for (const session of await source.listSessions()) store.upsertSession(session);
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  const server = new HubHttpServer(store, config({
    machine,
    database: join(root, "hub.db"),
    fake: true,
    ...(options.peers ? { peers: options.peers } : {}),
    ...(options.lan ? { lan: { listen: "127.0.0.1:0", token: "peer-lan-token" }, control: { lan: options.controlLan ?? true } } : {}),
  }));
  const address = await server.listen();
  return {
    source,
    root,
    store,
    server,
    url: `http://127.0.0.1:${address.port}`,
    lanUrl: options.lan ? `http://127.0.0.1:${address.lanPort}` : undefined,
    async close() { await server.close(); await source.stop(); store.close(); await rm(root, { recursive: true, force: true }); },
  };
}

async function until<T>(read: () => Promise<T | undefined>, timeoutMs = 8000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for remote control state");
}

async function request(url: string, path: string, method = "GET", body?: unknown): Promise<Response> {
  return fetch(`${url}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
}

async function session(url: string, id: string): Promise<SessionMeta> {
  const response = await request(url, `/api/sessions/${encodeURIComponent(id)}`);
  if (!response.ok) throw new Error(`Session lookup returned ${response.status}`);
  return response.json() as Promise<SessionMeta>;
}

async function job(url: string, id: string): Promise<Job> {
  const response = await request(url, `/api/jobs/${encodeURIComponent(id)}`);
  if (!response.ok) throw new Error(`Job lookup returned ${response.status}`);
  return response.json() as Promise<Job>;
}

for (const first of [false, true]) test(`peer ${first ? "new conversation" : "follow-up"} transfers uploaded images and files before the agent reads them`, { timeout: 15000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  t.after(async () => { await local.close(); await peer.close(); });
  const initial = await peer.server.jobs.dispatchChecked({ kind: "codex", cwd: peer.root, prompt: "initial" });
  const existing = await until(async () => {
    const current = peer.server.jobs.get(initial.id);
    return current.state === "completed" ? current : undefined;
  });
  const sessionId = existing.sessionId!.replace("peer-host:", "peer-alias:");
  const files = [{ name: "paste.png", bytes: Buffer.from("image bytes"), type: "image/png" }, { name: "notes.txt", bytes: Buffer.from("file bytes"), type: "text/plain" }];
  const uploaded = [];
  for (const file of files) {
    const response = await fetch(`${local.url}/api/uploads?name=${file.name}`, { method: "POST", headers: { "content-type": file.type }, body: file.bytes });
    assert.equal(response.status, 201);
    uploaded.push(await response.json() as { id: string; path: string; name: string });
  }
  assert.deepEqual(Buffer.from(await (await request(local.url, `/api/uploads/${uploaded[0]!.id}`)).arrayBuffer()), files[0]!.bytes);
  const reads: { path: string; bytes: Buffer }[] = [];
  const driver: SourceControl = peer.source.control;
  const start = driver.start!.bind(driver), send = driver.send.bind(driver);
  const inspect = async (items: InputItem[] = []) => {
    for (const item of items) {
      if (item.type === "image" || item.type === "file") reads.push({ path: item.path, bytes: await readFile(item.path) });
    }
  };
  driver.start = async input => { await inspect(input.items); return start(input); };
  driver.send = async (nativeId, text, options) => { await inspect(options?.items); return send(nativeId, text, options); };
  const items: InputItem[] = [{ type: "image", path: uploaded[0]!.path }, { type: "file", path: uploaded[1]!.path, name: uploaded[1]!.name }];
  const response = await request(local.url, first ? "/api/peer-conversation/jobs?machine=peer-alias" : "/api/jobs", "POST", {
    ...(first ? { kind: "codex", cwd: peer.root } : { sessionId }), prompt: "inspect peer attachments", items,
  });
  assert.equal(response.status, 201);
  const created = await response.json() as Job;
  const completed = await until(async () => {
    const current = await job(local.url, created.id);
    return current.state === "completed" || current.state === "failed" ? current : undefined;
  });
  assert.equal(completed.state, "completed", completed.error);
  assert.equal(reads.length, 2);
  for (let index = 0; index < reads.length; index++) {
    const received = reads[index]!;
    assert.notEqual(received.path, uploaded[index]!.path, "the peer agent must receive a path stored by its own hub");
    assert.ok(relative(join(peer.root, "uploads"), received.path).split(sep).every(part => part !== ".."), received.path);
    assert.deepEqual(received.bytes, files[index]!.bytes);
  }
  const events = await request(local.url, `/api/sessions/${encodeURIComponent(completed.sessionId!)}/events`).then(response => response.json()) as { items: HubEvent[] };
  const message = events.items.find(event => event.type === "message" && event.role === "user" && event.text === "inspect peer attachments");
  assert.ok(message?.type === "message");
  const src = message.images?.[0]?.src;
  assert.equal(src, `/api/sessions/${encodeURIComponent(completed.sessionId!)}/images/0`);
  const image = await request(local.url, src!);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), files[0]!.bytes);
  const head = await request(local.url, src!, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(files[0]!.bytes.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal((await request(local.url, src!.replace(/0$/, "999"))).status, 404);

  const stream = new AbortController();
  const streamed = Promise.withResolvers<HubEvent>();
  const responseStream = await fetch(`${local.url}/api/stream?session=${encodeURIComponent(completed.sessionId!)}`, { signal: stream.signal });
  const reading = readSseFrames(responseStream.body!, (_type, value) => {
    const event = value as HubEvent;
    if (event.type === "message" && event.role === "user" && event.text === "inspect peer attachments") streamed.resolve(event);
  }).catch(error => { if (!stream.signal.aborted) throw error; });
  try {
    const event = await Promise.race([streamed.promise, new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for peer image SSE")), 4000);
      timer.unref();
    })]);
    assert.equal(event.type === "message" && event.images?.[0]?.src, src);
  } finally { stream.abort(); await reading; }
});

test("peer Codex steer transfers uploaded attachments to the peer before appending them", { timeout: 12000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  t.after(async () => { await local.close(); await peer.close(); });

  const turn = await peer.source.control.start({ cwd: peer.root, prompt: "external active turn" });
  const sessionId = `peer-alias:codex:${turn.nativeId}`;
  const bytes = Buffer.from("steer image bytes");
  const upload = await fetch(`${local.url}/api/uploads?name=steer.png`, { method: "POST", headers: { "content-type": "image/png" }, body: bytes });
  assert.equal(upload.status, 201);
  const item = await upload.json() as { path: string };

  let received: InputItem[] | undefined;
  const driver: SourceControl = peer.source.control;
  driver.steer = async (_nativeId, _prompt, items) => { received = items; };
  const response = await request(local.url, `/api/sessions/${encodeURIComponent(sessionId)}/steer`, "POST", {
    prompt: "look at this image", items: [{ type: "image", path: item.path }],
  });
  assert.equal(response.status, 204);
  assert.equal(received?.[0]?.type, "image");
  assert.notEqual(received?.[0]?.path, item.path);
  assert.deepEqual(await readFile(received?.[0]?.path ?? ""), bytes);
});

test("peer image and file reads require a token with either legacy control setting", { timeout: 12000 }, async t => {
  for (const controlLan of [true, false]) {
    const peer = await fixture("peer-host", { lan: true, controlLan });
    const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
    t.after(async () => { await local.close(); await peer.close(); });
    const path = join(peer.root, "session.png");
    await writeFile(path, "session image");
    peer.store.append({ sessionId: peer.source.meta.sessionId, seq: 1, ts: new Date().toISOString(), type: "message", role: "user", text: "picture", images: [{ src: path }] });
    const route = `/api/sessions/${encodeURIComponent(peer.source.meta.sessionId)}/images/0`;
    assert.equal((await request(peer.lanUrl!, route)).status, 401);
    assert.equal((await fetch(`${peer.lanUrl}${route}`, { headers: { authorization: "Bearer wrong-token" } })).status, 401);
    assert.equal(await (await request(peer.lanUrl!, route + "?token=peer-lan-token")).text(), "session image");
    const headers = { authorization: "Bearer peer-lan-token" };
    const image = await fetch(`${peer.lanUrl}${route}`, { headers });
    assert.equal(image.status, 200);
    assert.equal(await image.text(), "session image");
    const publicRoute = route.replace(encodeURIComponent("peer-host:"), encodeURIComponent("peer-alias:"));
    assert.equal(await (await request(local.url, publicRoute)).text(), "session image");
    const response = await fetch(`${peer.url}/api/uploads?name=preview.png`, { method: "POST", body: "preview" });
    const upload = await response.json() as { id: string };
    assert.equal(await (await fetch(`${peer.lanUrl}/api/uploads/${upload.id}`, { headers })).text(), "preview");
    assert.equal((await fetch(`${peer.lanUrl}/api/files/search?cwd=${encodeURIComponent(peer.root)}`, { headers })).status, 200);
  }
});

test("typed file paths for a peer retain path semantics instead of copying local files", { timeout: 12000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  t.after(async () => { await local.close(); await peer.close(); });
  const path = join(local.root, "typed-local.txt");
  await writeFile(path, "Do not transfer this path");
  // Both machines can use the same absolute uploads root. This UUID exists only on the peer.
  const peerOnlyPath = join(local.root, "uploads", "2026-12-05", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa-remote.png");
  const items = [{ type: "file", path, name: "typed-local.txt" }, { type: "file", path, name: "typed-local.txt", excerpt: { start: 1, end: 9, text: "x".repeat(60_000) + "\n\"quoted\"" } },
    { type: "image", path: peerOnlyPath }];
  const response = await request(local.url, "/api/peer-conversation/jobs?machine=peer-alias", "POST", {
    kind: "codex", cwd: peer.root, prompt: "typed path", items,
  });
  assert.equal(response.status, 201);
  const created = await response.json() as Job;
  assert.deepEqual(created.items, items);
});

test("peer attachment transfer fails when the configured peer token is wrong", { timeout: 12000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "wrong-token" }] });
  t.after(async () => { await local.close(); await peer.close(); });
  const uploaded = await fetch(`${local.url}/api/uploads?name=paste.png`, { method: "POST", body: "image" }).then(response => response.json()) as { path: string };
  const response = await request(local.url, "/api/peer-conversation/jobs?machine=peer-alias", "POST", {
    kind: "codex", cwd: peer.root, prompt: "denied", items: [{ type: "image", path: uploaded.path }],
  });
  assert.equal(response.status, 502);
  assert.equal(local.server.peers.machines()[0]?.errorCategory, "unauthorized");
  assert.deepEqual(peer.server.jobs.list(), []);
});

test("editing a queued peer job transfers newly attached uploads", { timeout: 12000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  t.after(async () => { await local.close(); await peer.close(); });
  const initial = await peer.server.jobs.dispatchChecked({ kind: "codex", cwd: peer.root, prompt: "[approval] hold" });
  const running = await until(async () => {
    const current = peer.server.jobs.get(initial.id);
    return current.sessionId ? current : undefined;
  });
  const sessionId = running.sessionId!.replace("peer-host:", "peer-alias:");
  const queued = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "queued" }).then(response => response.json()) as Job;
  assert.equal(queued.state, "queued");
  const uploaded = await fetch(`${local.url}/api/uploads?name=edit.png`, { method: "POST", body: "edited image" }).then(response => response.json()) as { path: string };
  const response = await request(local.url, `/api/jobs/${encodeURIComponent(queued.id)}`, "PATCH", { items: [{ type: "image", path: uploaded.path }] });
  assert.equal(response.status, 200);
  const edited = await response.json() as Job;
  const image = edited.items?.[0];
  assert.ok(image?.type === "image");
  assert.notEqual(image.path, uploaded.path);
  assert.equal(await readFile(image.path, "utf8"), "edited image");
});

test("an older peer without upload support fails clearly before a job is forwarded", { timeout: 12000 }, async t => {
  let postedJobs = 0;
  const older = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/api/health")) { res.end(JSON.stringify({ machine: "older-peer", controlAllowed: true })); return; }
    if (req.url?.startsWith("/api/sessions") || req.method === "GET" && req.url?.startsWith("/api/jobs")) { res.end("[]"); return; }
    if (req.method === "POST" && req.url === "/api/jobs") { postedJobs++; res.end("{}"); return; }
    res.writeHead(404); res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>(resolve => older.listen(0, "127.0.0.1", resolve));
  const address = older.address() as { port: number };
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: `http://127.0.0.1:${address.port}`, token: "older-token" }] });
  t.after(async () => { await local.close(); older.closeAllConnections(); await new Promise<void>(resolve => older.close(() => resolve())); });
  const uploaded = await fetch(`${local.url}/api/uploads?name=paste.png`, { method: "POST", body: "pasted bytes" }).then(response => response.json()) as { path: string };
  const response = await request(local.url, "/api/peer-conversation/jobs?machine=peer-alias", "POST", {
    kind: "codex", cwd: local.root, prompt: "read image", items: [{ type: "image", path: uploaded.path }],
  });
  assert.equal(response.ok, false);
  assert.match((await response.json() as { error: string }).error, /upgrad.*peer|peer.*upgrad/i);
  assert.equal(postedJobs, 0);
});

test("peer upload transfer preserves the 20 MiB limit", { timeout: 20000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  t.after(async () => { await local.close(); await peer.close(); });
  const bytes = Buffer.alloc(20 * 1024 * 1024, 97);
  const uploaded = await fetch(`${local.url}/api/uploads?name=large.txt`, { method: "POST", body: bytes }).then(response => response.json()) as { path: string };
  const body = { kind: "codex", cwd: peer.root, prompt: "limit file", items: [{ type: "file", path: uploaded.path, name: "large.txt" }] };
  const response = await request(local.url, "/api/peer-conversation/jobs?machine=peer-alias", "POST", body);
  assert.equal(response.status, 201);
  const created = await response.json() as Job;
  const remotePath = created.items?.find(item => item.type === "file");
  assert.ok(remotePath?.type === "file");
  assert.notEqual(remotePath.path, uploaded.path);
  assert.deepEqual(await readFile(remotePath.path), bytes);
  await writeFile(uploaded.path, Buffer.concat([bytes, Buffer.from("x")]));
  const rejected = await request(local.url, "/api/peer-conversation/jobs?machine=peer-alias", "POST", body);
  assert.equal(rejected.ok, false);
  assert.match((await rejected.json() as { error: string }).error, /20 MiB/);
  const oversized = await fetch(`${peer.lanUrl}/api/uploads?name=large.txt`, { method: "POST", headers: { authorization: "Bearer peer-lan-token" }, body: Buffer.alloc(bytes.length + 1) });
  assert.equal(oversized.status, 413);
});

test("creates a session on the selected peer and exposes its job through the local hub", { timeout: 15000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const local = await fixture("local-host", { lan: true, controlLan: false, peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  t.after(async () => { await local.close(); await peer.close(); });
  const remoteControl: SourceControl = peer.source.control;
  remoteControl.models = async () => [{ id: "peer-model", label: "Peer model" }];
  const cwd = process.cwd();
  const target = (route: string) => `/api/peer-conversation/${route}?machine=peer-alias`;
  assert.deepEqual(await request(local.url, target("models") + "&kind=codex").then(response => response.json()), [{ id: "peer-model", label: "Peer model" }]);
  const path = await request(local.url, target("paths/stat"), "POST", { path: cwd });
  assert.equal((await path.json() as { kind: string }).kind, "dir");
  const browsing = await request(local.url, target("paths/list"), "POST", { path: cwd });
  assert.equal(browsing.status, 200);
  assert.equal((await browsing.json() as { path: string }).path, cwd);

  const body = { kind: "codex", cwd, prompt: "Start on the peer" };
  assert.equal((await request(local.url, "/api/peer-conversation/jobs?machine=unknown", "POST", body)).status, 404);
  const headers = { authorization: "Bearer peer-lan-token", "content-type": "application/json" };
  const created = await fetch(local.lanUrl! + target("jobs"), { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal(created.status, 201);
  const remote = await created.json() as Job;
  assert.match(remote.id, /^peer-alias:job:/);
  const finished = await until(async () => {
    const current = await job(local.url, remote.id);
    return current.state === "completed" ? current : undefined;
  });
  assert.match(finished.sessionId!, /^peer-alias:codex:/);
  assert.equal((await session(local.url, finished.sessionId!)).machine, "peer-alias");
  assert.deepEqual(await request(local.url, "/api/jobs?local=1").then(response => response.json()), []);
});

test("loaded remote sessions forward close and protect terminal-held sessions", { timeout: 15000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  t.after(() => peer.close());
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  t.after(() => local.close());
  const driver: SourceControl = peer.source.control;
  const started = await request(peer.url, "/api/jobs", "POST", { kind: "codex", cwd: process.cwd(), prompt: "Close this conversation" });
  assert.equal(started.status, 201);
  const { id } = await started.json() as Job;
  const completed = await until(async () => {
    const current = await job(peer.url, id);
    return current.state === "completed" ? current : undefined;
  });
  const meta = peer.store.sessions.get(completed.sessionId!)!;
  const publicId = meta.sessionId.replace("peer-host:", "peer-alias:");
  const path = `/api/sessions/${encodeURIComponent(publicId)}/close`;
  const closed: string[] = [];
  driver.close = async nativeId => {
    closed.push(nativeId);
    peer.store.upsertSession({ ...meta, loaded: false });
  };
  peer.store.upsertSession({ ...meta, loaded: true, terminal: { state: "open", holder: "other" } });
  await local.server.peers.refresh();
  assert.equal((await session(local.url, publicId)).loaded, true);
  assert.equal((await request(local.url, path, "POST", {})).status, 409);
  assert.deepEqual(closed, []);
  peer.store.upsertSession({ ...meta, loaded: true, terminal: { state: "closed" } });
  assert.equal((await request(local.url, path, "POST", {})).status, 204);
  assert.deepEqual(closed, [meta.nativeId]);
  assert.equal((await session(local.url, publicId)).loaded, false);
});

test("remote sessions forward composer reads, follow-ups, approvals, actions, job reads and interrupts", { timeout: 25000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const remoteControl = peer.source.control as SourceControl;
  remoteControl.commands = async () => [{ name: "peer-command", description: "Peer command", group: "command", source: "project" } satisfies ComposerCommand];
  remoteControl.models = async () => [{ id: "peer-model", label: "Peer model" } satisfies ComposerModel];
  remoteControl.defaults = async () => ({ model: "peer-default" });
  const actions: string[] = [];
  remoteControl.action = async (nativeId, action) => { actions.push(action); return { nativeId }; };
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  t.after(async () => { await local.close(); await peer.close(); });

  const created = await request(peer.url, "/api/jobs", "POST", { kind: "codex", cwd: process.cwd(), prompt: "[approval] initial" });
  assert.equal(created.status, 201);
  const firstJob = await created.json() as Job;
  const runningFirstJob = await until(async () => {
    const value = await job(peer.url, firstJob.id);
    return value.sessionId ? value : undefined;
  });
  const remoteSessionId = runningFirstJob.sessionId!;
  const sessionId = remoteSessionId.replace("peer-host:", "peer-alias:");
  await local.server.peers.refresh();

  const listed = await request(local.url, "/api/sessions").then(response => response.json()) as SessionMeta[];
  assert.ok(listed.some(meta => meta.sessionId === sessionId && meta.machine === "peer-alias"));
  const machines = await request(local.url, "/api/machines").then(response => response.json()) as { name: string; controlAllowed?: boolean }[];
  assert.equal(machines.find(machine => machine.name === "peer-alias")?.controlAllowed, true);

  const commands = await request(local.url, `/api/commands?${new URLSearchParams({ kind: "codex", cwd: process.cwd(), sessionId })}`).then(response => response.json()) as ComposerCommand[];
  assert.ok(commands.some(command => command.name === "peer-command"));
  const models = await request(local.url, `/api/models?${new URLSearchParams({ kind: "codex", sessionId })}`).then(response => response.json()) as ComposerModel[];
  assert.deepEqual(models.map(model => model.id), ["peer-model"]);
  const configuration = await request(local.url, `/api/composer/configuration?${new URLSearchParams({ kind: "codex", cwd: process.cwd(), sessionId })}`).then(response => response.json()) as ComposerConfiguration;
  assert.equal(configuration.effective.model, "peer-default");

  const firstApproval = await until(async () => (await session(local.url, sessionId)).pendingApprovals?.[0]);
  const firstPublicJobId = `peer-alias:job:${firstJob.id}`;
  assert.equal((await job(local.url, firstPublicJobId)).sessionId, sessionId);
  const jobs = await request(local.url, "/api/jobs?state=running").then(response => response.json()) as Job[];
  assert.ok(jobs.some(value => value.id === firstPublicJobId));
  const queuedResponse = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "queued follow-up" });
  assert.equal(queuedResponse.status, 201);
  const queuedJob = await queuedResponse.json() as Job;
  assert.equal(queuedJob.state, "queued");
  const queuedJobs = await request(local.url, "/api/jobs?state=queued").then(response => response.json()) as Job[];
  assert.ok(queuedJobs.some(value => value.id === queuedJob.id));
  const unqueuedResponse = await request(local.url, `/api/jobs/${encodeURIComponent(queuedJob.id)}/unqueue`, "POST", {});
  assert.equal(unqueuedResponse.status, 200);
  assert.equal((await unqueuedResponse.json() as Job).state, "cancelled");
  const firstApprovalResponse = await request(local.url, `/api/sessions/${encodeURIComponent(sessionId)}/approvals`, "POST", { requestId: firstApproval.requestId, decision: "accept" });
  assert.equal(firstApprovalResponse.status, 204);
  await until(async () => (await job(local.url, firstPublicJobId)).state === "completed" ? true : undefined);

  const action = await request(local.url, `/api/sessions/${encodeURIComponent(sessionId)}/actions`, "POST", { action: "compact" });
  assert.equal(action.status, 202);
  const { jobId } = await action.json() as { jobId: string };
  assert.match(jobId, /^peer-alias:job:/);
  await until(async () => (await job(local.url, jobId)).state === "completed" ? true : undefined);
  const typed = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "/rename Remote title" });
  assert.equal(typed.status, 201);
  const { id: typedJob } = await typed.json() as Job;
  await until(async () => (await job(local.url, typedJob)).state === "completed" ? true : undefined);
  assert.deepEqual(actions, ["compact", "rename"]);

  const followupResponse = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "[approval] follow-up" });
  assert.equal(followupResponse.status, 201);
  const followup = await followupResponse.json() as Job;
  assert.equal(followup.sessionId, sessionId);
  const followupApproval = await until(async () => (await session(local.url, sessionId)).pendingApprovals?.[0]);
  assert.equal((await job(local.url, followup.id)).id, followup.id);
  const approvalResponse = await request(local.url, `/api/sessions/${encodeURIComponent(sessionId)}/approvals`, "POST", { requestId: followupApproval.requestId, decision: "accept" });
  assert.equal(approvalResponse.status, 204);
  await until(async () => (await job(local.url, followup.id)).state === "completed" ? true : undefined);

  const interruptResponse = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "interrupt this turn" });
  assert.equal(interruptResponse.status, 201);
  const interruptJob = await interruptResponse.json() as Job;
  await until(async () => (await session(local.url, sessionId)).status === "running" ? true : undefined);
  const queuedFirst = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "first after interrupt" }).then(response => response.json()) as Job;
  const queuedSecond = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "second after interrupt" }).then(response => response.json()) as Job;
  assert.equal(queuedFirst.state, "queued");
  assert.equal(queuedSecond.state, "queued");
  const interrupted = await request(local.url, `/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, "POST", {});
  assert.equal(interrupted.status, 204);
  await until(async () => (await job(local.url, interruptJob.id)).state === "cancelled" ? true : undefined);
  const merged = await until(async () => {
    const value = await job(local.url, queuedSecond.id);
    return value.state === "completed" ? value : undefined;
  });
  assert.equal(merged.mergedInto, queuedFirst.id);
  assert.equal(merged.finalText, "Fake response: first after interrupt\n\nsecond after interrupt");

  const beforeImmediate = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "[approval] turn before immediate message" }).then(response => response.json()) as Job;
  await until(async () => (await session(local.url, sessionId)).pendingApprovals?.[0]);
  const directResponse = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "send immediately through peer", interrupt: true });
  assert.equal(directResponse.status, 201);
  const directJob = await directResponse.json() as Job;
  const directResult = await until(async () => {
    const value = await job(local.url, directJob.id);
    return value.state === "completed" ? value : undefined;
  });
  assert.equal((await job(local.url, beforeImmediate.id)).state, "cancelled");
  assert.equal(directResult.sessionId, sessionId);
  assert.equal(directResult.finalText, "Fake response: send immediately through peer");

  const beforeSendQueued = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "[approval] turn before sending the queue" }).then(response => response.json()) as Job;
  await until(async () => (await session(local.url, sessionId)).pendingApprovals?.[0]);
  const queued = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "send existing queue through peer" }).then(response => response.json()) as Job;
  assert.equal(queued.state, "queued");
  const sentQueued = await request(local.url, `/api/sessions/${encodeURIComponent(sessionId)}/send-queued`, "POST", {});
  assert.equal(sentQueued.status, 204);
  const queuedResult = await until(async () => {
    const value = await job(local.url, queued.id);
    return value.state === "completed" ? value : undefined;
  });
  assert.equal((await job(local.url, beforeSendQueued.id)).state, "cancelled");
  assert.equal(queuedResult.finalText, "Fake response: send existing queue through peer");

  const cancelResponse = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "cancel this turn" });
  assert.equal(cancelResponse.status, 201);
  const cancelJob = await cancelResponse.json() as Job;
  await until(async () => (await job(local.url, cancelJob.id)).state === "running" ? true : undefined);
  const cancelledResponse = await request(local.url, `/api/jobs/${encodeURIComponent(cancelJob.id)}/cancel`, "POST", {});
  assert.equal(cancelledResponse.status, 200);
  assert.equal((await cancelledResponse.json() as Job).state, "cancelled");
});

test("peer retry state and controls preserve follow-up order on the target hub", { timeout: 15000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  const stream = new AbortController();
  let read: Promise<void> | undefined;
  t.after(async () => {
    stream.abort();
    await read;
    await local.close();
    await peer.close();
  });
  const initial = await request(peer.url, "/api/jobs", "POST", { kind: "codex", cwd: process.cwd(), prompt: "start" }).then(response => response.json()) as Job;
  const completed = await until(async () => {
    const current = await job(peer.url, initial.id);
    return current.state === "completed" ? current : undefined;
  });
  const sessionId = completed.sessionId!.replace("peer-host:", "peer-alias:");
  const retryEvents = new Map<string, Job>();
  const events = await fetch(`${local.url}/api/sessions/stream`, { signal: stream.signal });
  assert.equal(events.status, 200);
  read = readSseFrames(events.body!, (type, value) => {
    if (type === "job" && (value as Job).retry) retryEvents.set((value as Job).id, value as Job);
  }).catch(error => { if (!stream.signal.aborted) throw error; });

  const calls: string[] = [];
  const remoteControl: SourceControl = peer.source.control;
  remoteControl.send = async (nativeId, text) => {
    calls.push(text);
    return { nativeId, done: Promise.resolve(text.startsWith("fail")
      ? { outcome: "failed", transient: true, error: "temporary" }
      : { outcome: "completed" }) };
  };
  const send = async (prompt: string) => {
    const response = await request(local.url, "/api/jobs", "POST", { sessionId, prompt });
    assert.equal(response.status, 201);
    return response.json() as Promise<Job>;
  };
  const backoff = (id: string) => until(async () => retryEvents.get(id));
  const first = await send("fail first turn");
  const waiting = await backoff(first.id);
  assert.equal(waiting.sessionId, sessionId);
  assert.equal(waiting.retry?.lastError, "temporary");
  assert.equal(waiting.retry?.attempt, 1);
  assert.equal((await request(local.url, `/api/jobs/${encodeURIComponent(first.id)}/retry`, "POST", {})).status, 200);
  await until(async () => (await job(local.url, first.id)).state === "completed" ? true : undefined);

  const second = await send("fail second turn");
  await backoff(second.id);
  const followUp = await send("follow-up");
  await until(async () => (await job(local.url, followUp.id)).state === "completed" ? true : undefined);
  assert.equal((await job(local.url, second.id)).state, "completed");

  const third = await send("fail before stop");
  await backoff(third.id);
  assert.equal((await request(local.url, `/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, "POST", {})).status, 204);
  assert.equal((await job(local.url, third.id)).state, "cancelled");
  assert.deepEqual(calls, ["fail first turn", continuationPrompt, "fail second turn", continuationPrompt, "follow-up", "fail before stop"]);
});

test("an older peer that denies LAN control returns an actionable 403", { timeout: 12000 }, async t => {
  const writes: string[] = [];
  const older = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer peer-lan-token");
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") {
      writes.push(decodeURIComponent(req.url!));
      res.writeHead(403); res.end(JSON.stringify({ error: "Control access denied" }));
    } else if (req.url?.startsWith("/api/health")) res.end(JSON.stringify({ machine: "peer-host", controlAllowed: false }));
    else res.end("[]");
  });
  await new Promise<void>(resolve => older.listen(0, "127.0.0.1", resolve));
  const address = older.address() as { port: number };
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: `http://127.0.0.1:${address.port}`, token: "peer-lan-token" }] });
  t.after(async () => { await local.close(); older.closeAllConnections(); await new Promise<void>(resolve => older.close(() => resolve())); });
  const machines = await request(local.url, "/api/machines").then(response => response.json()) as { name: string; controlAllowed?: boolean }[];
  assert.equal(machines.find(machine => machine.name === "peer-alias")?.controlAllowed, false);
  const response = await request(local.url, `/api/sessions/${encodeURIComponent("peer-alias:codex:held")}/interrupt`, "POST", {});
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, "peer_control_denied");
  assert.deepEqual(writes, ["/api/sessions/peer-host:codex:held/interrupt"]);
});

test("an offline peer returns an unavailable error instead of running control locally", { timeout: 12000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  t.after(async () => { await local.close(); await peer.close(); });

  const created = await request(peer.url, "/api/jobs", "POST", { kind: "codex", cwd: process.cwd(), prompt: "[approval] held" });
  assert.equal(created.status, 201);
  const remoteJob = await created.json() as Job;
  const runningJob = await until(async () => {
    const value = await job(peer.url, remoteJob.id);
    return value.sessionId ? value : undefined;
  });
  await local.server.peers.refresh();
  const sessionId = runningJob.sessionId!.replace("peer-host:", "peer-alias:");
  await peer.server.close();

  const response = await request(local.url, `/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, "POST", {});
  assert.equal(response.status, 502);
  assert.match((await response.json() as { error: string }).error, /Peer peer-alias (?:is offline|unavailable)/);
});

for (const kind of ["claude", "codex"] as const) test(`peer ${kind} question answers and notes survive forwarding and public identity mapping`, async t => {
  const peer = await fixture("peer-host", { lan: true, kind });
  const local = await fixture("local-host", { peers: [{ name: "peer-alias", url: peer.lanUrl!, token: "peer-lan-token" }] });
  t.after(async () => { await local.close(); await peer.close(); });
  const driver: SourceControl = peer.source.control;
  const turn = await driver.start({ cwd: peer.root, prompt: "[approval] Synthetic question" });
  const remoteId = `peer-host:${kind}:${turn.nativeId}`;
  const publicId = remoteId.replace("peer-host:", "peer-alias:");
  const meta = peer.store.sessions.get(remoteId)!;
  const questions = [{ question: "Which formats?", multiSelect: true, options: [{ label: "JSON" }, { label: "CSV" }] }, { question: "Where?", options: [] }];
  const pending = { ...meta.pendingApprovals![0]!, callId: "synthetic-question", text: "Which formats?\nWhere?", questions };
  peer.store.upsertSession({ ...meta, previousSessionId: `old-peer:${kind}:${turn.nativeId}`, pendingApprovals: [pending] });
  peer.store.append({ sessionId: remoteId, seq: 0, ts: pending.at, type: "approval_request", ...pending });
  const answers = { "Which formats?": "JSON, CSV", "Where?": "Other: synthetic destination" };
  const notes = { "Where?": "Keep the folder structure" };
  const originalRespond = driver.respond.bind(driver);
  let forwarded: unknown;
  let forwardedNotes: unknown;
  driver.respond = async (nativeId, requestId, decision, supplied, suppliedNotes) => {
    forwarded = supplied;
    forwardedNotes = suppliedNotes;
    await originalRespond(nativeId, requestId, decision, supplied, suppliedNotes);
    peer.store.append({ sessionId: remoteId, seq: 0, ts: new Date().toISOString(), type: "approval_resolved", requestId, decision, answers: supplied, notes: suppliedNotes });
  };
  await local.server.peers.refresh();
  const exposed = await session(local.url, publicId);
  assert.deepEqual(exposed.pendingApprovals?.[0]?.questions, questions);
  assert.equal(exposed.previousSessionId, undefined);
  const response = await request(local.url, `/api/sessions/${encodeURIComponent(publicId)}/approvals`, "POST", { requestId: pending.requestId, decision: "accept", answers, notes });
  assert.equal(response.status, 204);
  assert.deepEqual(forwarded, answers);
  assert.deepEqual(forwardedNotes, notes);
  const path = `/api/sessions/${encodeURIComponent(publicId)}/events?since=0&limit=500`;
  for (let reload = 0; reload < 2; reload++) {
    const history = await request(local.url, path).then(response => response.json()) as { items: HubEvent[] };
    assert.ok(history.items.every(event => event.sessionId === publicId));
    const resolved = history.items.findLast(event => event.type === "approval_resolved");
    assert.ok(resolved?.type === "approval_resolved");
    assert.deepEqual(resolved.answers, answers);
    assert.deepEqual(resolved.notes, notes);
  }
});
