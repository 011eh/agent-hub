import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { JobRunner } from "../src/core/jobs.ts";
import type { AgentSource, HubEvent, SessionMeta, TerminalState, TurnPolicy } from "../src/model/index.ts";
import { transcriptEvents } from "../src/sources/claude/mapping.ts";
import { mapItem } from "../src/sources/codex/mapping.ts";
import { claudeCommands, markdownCommands } from "../src/sources/claude/commands.ts";
import { claudeDefaults, claudeEnvironment } from "../src/sources/claude/settings.ts";
import { ComposerService } from "../src/core/composer.ts";
import { config } from "./helpers.ts";
import { readFrames } from "./helpers.ts";
import { waitFor } from "./codex-support.ts";

async function fixture(t: TestContext, kind = "codex") {
  const root = await mkdtemp(join(tmpdir(), "hub-composer-"));
  let terminal: TerminalState = { state: "closed" };
  const sends: { text: string; settings?: TurnPolicy }[] = [];
  const actions: unknown[] = [];
  const source: AgentSource = {
    kind, capabilities: { status: true, control: true, liveDelta: false },
    start: async () => {}, stop: async () => {}, listSessions: async () => [], readEvents: async () => ({ items: [], nextCursor: 0, hasMore: false }),
    refreshTerminal: async () => terminal,
    control: {
      controllable: () => true, start: async () => ({ nativeId: "new", done: Promise.resolve({ outcome: "completed" }) }),
      send: async (nativeId, text, settings) => { sends.push({ text, settings }); return { nativeId, done: Promise.resolve({ outcome: "completed" }) }; },
      interrupt: async () => {}, respond: async () => {},
      commands: async () => [{ name: "inspect", description: "Inspect files", source: "skill", group: "skill", path: join(root, "SKILL.md") }],
      models: async () => [{ id: "model", label: "Test model", efforts: ["low", "high"] }],
      action: async (nativeId, action, args) => { actions.push({ nativeId, action, args }); return action === "fork" ? { nativeId: "forked" } : {}; },
    },
  };
  const options = config({ fake: false, database: join(root, "hub.sqlite"), lan: { listen: "127.0.0.1:0", token: "test-token" } });
  const store = new HubStore(options.database, [source]);
  const session: SessionMeta = { sessionId: `local:${kind}:external`, nativeId: "external", machine: "local", kind, cwd: root, status: "idle", updatedAt: new Date().toISOString(), capabilities: source.capabilities };
  store.upsertSession(session);
  const server = new HubHttpServer(store, options);
  const { port, lanPort } = await server.listen();
  const url = `http://127.0.0.1:${port}`;
  const lan = `http://127.0.0.1:${lanPort}`;
  const post = (path: string, body: unknown) => fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  t.after(async () => { await server.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, store, source, server, url, lan, session, sends, actions, post, terminal: (state: TerminalState) => { terminal = state; } };
}

test("follow-up HTTP checks terminal state on demand and returns terminal_open until confirmed", async t => {
  const f = await fixture(t);
  f.terminal({ state: "open", pid: 123, busy: false, holder: "terminal" });
  const rejected = await f.post("/api/jobs", { sessionId: f.session.sessionId, prompt: "next" });
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, "terminal_open");
  assert.equal(f.server.jobs.list().length, 0);
  const accepted = await f.post("/api/jobs", { sessionId: f.session.sessionId, prompt: "next", confirmTerminal: true, model: "model", effort: "high", approvalPolicy: "on-request", sandbox: "workspace-write" });
  assert.equal(accepted.status, 201);
  const job = await accepted.json();
  assert.equal(job.confirmTerminal, true);
  assert.equal(job.model, "model");
  const meta = await (await fetch(`${f.url}/api/sessions/${encodeURIComponent(f.session.sessionId)}`)).json();
  assert.deepEqual(meta.controlSettings, { model: "model", effort: "high", approvalPolicy: "on-request", sandbox: "workspace-write" });
  f.terminal({ state: "unknown" });
  assert.equal((await f.post("/api/jobs", { sessionId: f.session.sessionId, prompt: "again" })).status, 201);
});

test("follow-up overrides persist independently and survive a store and runner restart", async t => {
  let restored: HubStore | undefined;
  let runner: JobRunner | undefined;
  t.after(async () => { await runner?.stop(); restored?.close(); });
  const f = await fixture(t);
  const first = await f.server.jobs.dispatchChecked({ sessionId: f.session.sessionId, prompt: "one", model: "original", effort: "low", approvalPolicy: "on-request", sandbox: "workspace-write" });
  const second = await f.server.jobs.dispatchChecked({ sessionId: f.session.sessionId, prompt: "two", effort: "high", sandbox: "read-only" });
  assert.equal(first.model, "original");
  assert.equal(second.model, "original");
  assert.equal(second.approvalPolicy, "on-request");
  assert.equal(second.sandbox, "read-only");
  restored = new HubStore(join(f.root, "hub.sqlite"), [f.source]);
  runner = new JobRunner(restored, { machine: "local" });
  restored.upsertSession(f.session);
  const third = runner.dispatch({ sessionId: f.session.sessionId, prompt: "three" });
  assert.equal(third.model, "original");
  assert.equal(third.effort, "high");
  assert.equal(third.sandbox, "read-only");
  assert.deepEqual(restored.sessions.get(f.session.sessionId)?.controlSettings, { model: "original", effort: "high", approvalPolicy: "on-request", sandbox: "read-only" });
  const reset = await f.post("/api/jobs", { sessionId: f.session.sessionId, prompt: "defaults", model: null, effort: null, approvalPolicy: null, sandbox: null });
  assert.equal(reset.status, 201);
  const cleared = await reset.json();
  for (const key of ["model", "effort", "approvalPolicy", "sandbox"]) assert.equal(cleared[key], null);
  const next = await f.server.jobs.dispatchChecked({ sessionId: f.session.sessionId, prompt: "still defaults" });
  for (const key of ["model", "effort", "approvalPolicy", "sandbox"] as const) assert.equal(next[key], null);
  assert.deepEqual(f.store.sessions.get(f.session.sessionId)?.controlSettings, { model: null, effort: null, approvalPolicy: null, sandbox: null });
  const reboot = new JobRunner(restored, { machine: "local" });
  t.after(() => reboot.stop());
  const afterRestart = reboot.dispatch({ sessionId: f.session.sessionId, prompt: "after reset restart" });
  assert.equal(afterRestart.model, null);
  assert.equal(afterRestart.effort, null);
});

test("busy terminals reject follow-up HTTP requests with and without consent on every turn", async t => {
  const f = await fixture(t, "claude");
  const body = { sessionId: f.session.sessionId, prompt: "next", confirmTerminal: true };
  f.terminal({ state: "open", busy: false });
  const accepted = await f.post("/api/jobs", body);
  assert.equal(accepted.status, 201);
  const job = await accepted.json();
  await waitFor(() => f.server.jobs.get(job.id).state === "completed");
  f.terminal({ state: "open", busy: true });
  for (const confirmTerminal of [false, true]) {
    const response = await f.post("/api/jobs", { ...body, confirmTerminal });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "busy");
  }
  assert.equal(f.sends.length, 1);
});

test("uploads round-trip bytes and MIME, survive new service instances and enforce size and LAN authentication", async t => {
  const f = await fixture(t);
  const bytes = Buffer.from("synthetic PNG bytes");
  const uploaded = await fetch(`${f.url}/api/uploads?name=..%2Fphoto.png`, { method: "POST", headers: { "content-type": "image/png" }, body: bytes });
  assert.equal(uploaded.status, 201);
  const upload = await uploaded.json();
  assert.equal(upload.name, "photo.png");
  assert.equal(upload.image, true);
  assert.equal(upload.size, bytes.length);
  const restarted = new ComposerService(f.store, f.server.jobs, f.root);
  assert.deepEqual(await restarted.uploaded(upload.id), upload);
  assert.ok(upload.path.startsWith(join(f.root, "uploads")));
  const response = await fetch(`${f.url}/api/uploads/${upload.id}`);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.deepEqual(Buffer.from(await (await fetch(`${f.lan}/api/uploads/${upload.id}?token=test-token`)).arrayBuffer()), bytes);
  assert.equal((await fetch(`${f.lan}/api/uploads/${upload.id}`)).status, 401);
  const large = await fetch(`${f.url}/api/uploads?name=large.bin`, { method: "POST", body: Buffer.alloc(20 * 1024 * 1024 + 1) });
  assert.equal(large.status, 413);
  assert.equal((await fetch(`${f.url}/api/uploads/missing`)).status, 404);
  const text = await (await fetch(`${f.url}/api/uploads?name=file.txt`, { method: "POST", headers: { "content-type": "text/plain" }, body: "text" })).json();
  assert.equal(text.image, false);
  assert.equal((await fetch(`${f.url}/api/uploads/${text.id}`)).headers.get("content-type"), "text/plain");
  assert.equal((await fetch(`${f.lan}/api/uploads`, { method: "POST", body: "denied" })).status, 401);
});

test("path stat and fuzzy file search report external paths, cap results and skip generated directories", async t => {
  const f = await fixture(t);
  await mkdir(join(f.root, "src"));
  await writeFile(join(f.root, "src", "composer.ts"), "hello");
  for (const dir of [".git", "node_modules", "dist", "build", "target", "out", ".idea"]) {
    await mkdir(join(f.root, dir));
    await writeFile(join(f.root, dir, "composer.ts"), "hidden");
  }
  const inside = await (await f.post("/api/paths/stat", { path: "src/composer.ts", cwd: f.root })).json();
  assert.deepEqual(inside, { exists: true, kind: "file", size: 5, absolute: join(f.root, "src", "composer.ts"), outsideCwd: false });
  const outside = await (await f.post("/api/paths/stat", { path: tmpdir(), cwd: f.root })).json();
  assert.equal(outside.kind, "dir");
  assert.equal(outside.outsideCwd, true);
  assert.equal((await (await f.post("/api/paths/stat", { path: "absent", cwd: f.root })).json()).exists, false);
  const query = new URLSearchParams({ cwd: f.root, q: "cmps.ts", limit: "50" });
  const files = await (await fetch(`${f.url}/api/files/search?${query}`)).json();
  assert.equal(files.length, 1);
  assert.equal(files[0].path, join(f.root, "src", "composer.ts"));
  await Promise.all(Array.from({ length: 60 }, (_, index) => writeFile(join(f.root, "src", `match-${index}.ts`), "test")));
  const capped = await (await fetch(`${f.url}/api/files/search?${new URLSearchParams({ cwd: f.root, q: "./src/match", limit: "100" })}`)).json();
  assert.equal(capped.length, 50);
  assert.equal((await fetch(`${f.url}/api/files/search?cwd=${encodeURIComponent(f.root)}&limit=0`)).status, 400);
  assert.deepEqual(await (await fetch(`${f.lan}/api/files/search?${query}`, { headers: { authorization: "Bearer test-token" } })).json(), files);
});

test("directory browsing starts at home and returns sorted, bounded folders with roots", async t => {
  const f = await fixture(t);
  const root = join(f.root, "browse");
  await mkdir(root);
  await Promise.all(Array.from({ length: 502 }, (_, index) => mkdir(join(root, `folder-${String(index).padStart(3, "0")}`))));
  const folder = join(root, "folder-000");
  const file = join(folder, "not-a-folder.txt");
  await writeFile(file, "file");

  const response = await f.post("/api/paths/list", { path: root });
  assert.equal(response.status, 200);
  const listed = await response.json() as { path: string; parent: string | null; directories: { name: string; path: string }[]; roots: { name: string; path: string }[]; truncated: boolean };
  assert.equal(listed.path, root);
  assert.equal(listed.parent, f.root);
  assert.equal(listed.directories.length, 500);
  assert.equal(listed.directories[0]?.name, "folder-000");
  assert.equal(listed.directories.at(-1)?.name, "folder-499");
  assert.equal(listed.truncated, true);
  assert.ok(listed.directories.every(directory => directory.path === join(root, directory.name)));
  assert.ok(listed.roots.some(directory => directory.path === homedir()));
  assert.ok(listed.roots.some(directory => process.platform === "win32" ? /^[A-Z]:\\$/.test(directory.path) : directory.path === "/"));

  const child = await (await f.post("/api/paths/list", { path: folder })).json() as { parent: string; directories: unknown[]; truncated: boolean };
  assert.equal(child.parent, root);
  assert.deepEqual(child.directories, []);
  assert.equal(child.truncated, false);

  for (const body of [{}, { path: "" }]) {
    const start = await (await f.post("/api/paths/list", body)).json() as { path: string };
    assert.equal(start.path, homedir());
  }
  const missing = await f.post("/api/paths/list", { path: join(f.root, "missing") });
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /does not exist/);
  const nonDirectory = await f.post("/api/paths/list", { path: file });
  assert.equal(nonDirectory.status, 400);
  assert.match((await nonDirectory.json()).error, /not a directory/);
  assert.equal((await f.post("/api/paths/list", { path: 3 })).status, 400);
  const lan = await fetch(`${f.lan}/api/paths/list`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-token" }, body: JSON.stringify({ path: root }) });
  assert.deepEqual(await lan.json(), listed);
});

test("the hub folder dialog is single-instance across listeners and reports cancellation", async t => {
  const f = await fixture(t);
  const composer = (f.server as unknown as { composer: ComposerService }).composer;
  const initials: (string | undefined)[] = [];
  let finish!: (path: string | null) => void;
  composer.pickFolder = initial => { initials.push(initial); return new Promise(resolve => { finish = resolve; }); };
  const first = f.post("/api/paths/pick", { path: f.root });
  await waitFor(() => initials.length === 1);
  assert.equal((await f.post("/api/paths/pick", {})).status, 409);
  finish(f.root);
  assert.deepEqual(await (await first).json(), { path: f.root });
  const cancelled = fetch(`${f.lan}/api/paths/pick`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-token" }, body: "{}" });
  await waitFor(() => initials.length === 2);
  finish(null);
  assert.deepEqual(await (await cancelled).json(), { path: null });
  assert.deepEqual(initials, [f.root, undefined]);
  assert.equal((await fetch(`${f.lan}/api/paths/pick`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
});

test("composer catalogs and session actions expose supported operations and preserve access rules", async t => {
  const f = await fixture(t);
  const commands = await (await fetch(`${f.url}/api/commands?kind=codex&cwd=${encodeURIComponent(f.root)}`)).json();
  for (const name of ["compact", "review", "fork", "rename", "undo", "model", "permission", "new", "inspect"]) assert.ok(commands.some((command: { name: string }) => command.name === name));
  const models = await (await fetch(`${f.url}/api/models?kind=codex`)).json();
  assert.deepEqual(models, [{ id: "model", label: "Test model", efforts: ["low", "high"] }]);
  for (const action of ["compact", "review", "fork", "rename", "undo"]) {
    const response = await f.post(`/api/sessions/${encodeURIComponent(f.session.sessionId)}/actions`, { action, args: { name: "title" } });
    assert.equal(response.status, 202);
    if (action === "fork") assert.equal((await response.json()).sessionId, "local:codex:forked");
    if (action === "compact" || action === "review") {
      const { jobId } = await response.json();
      await waitFor(() => f.server.jobs.get(jobId).state === "completed");
    }
  }
  assert.equal(f.actions.length, 5);
  assert.equal((await f.post(`/api/sessions/${encodeURIComponent(f.session.sessionId)}/actions`, { action: "invalid" })).status, 400);
  const remoteCommands = await fetch(`${f.lan}/api/commands?kind=codex&cwd=${encodeURIComponent(f.root)}`, { headers: { authorization: "Bearer test-token" } });
  assert.deepEqual(await remoteCommands.json(), commands);
  assert.equal((await f.post("/api/jobs", { sessionId: f.session.sessionId, prompt: "", items: [{ type: "command", name: "check" }] })).status, 201);
  assert.equal((await f.post("/api/jobs", { sessionId: f.session.sessionId, prompt: "", items: [{ type: "image", path: "relative.png" }] })).status, 400);
});

test("goal actions bypass the job queue on a busy session and /init sends the AGENTS.md prompt", async t => {
  const f = await fixture(t);
  const sessionId = f.session.sessionId;
  const commands = await (await fetch(`${f.url}/api/commands?kind=codex&cwd=${encodeURIComponent(f.root)}`)).json();
  for (const name of ["goal", "init"]) assert.ok(commands.some((command: { name: string }) => command.name === name));
  const init = await (await f.post("/api/jobs", { sessionId, prompt: "/init" })).json();
  await waitFor(() => f.server.jobs.get(init.id).state === "completed");
  assert.match(f.sends[0]!.text, /AGENTS\.md/);
  f.store.upsertSession({ ...f.session, status: "running" });
  const response = await f.post(`/api/sessions/${encodeURIComponent(sessionId)}/actions`, { action: "goal", args: "pause" });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {});
  assert.deepEqual(f.actions, [{ nativeId: "external", action: "goal", args: "pause" }]);
});

test("typed Codex session commands dispatch actions and preserve ordinary slash prompts", async t => {
  const f = await fixture(t);
  const sessionId = f.session.sessionId;
  for (const prompt of [" /compact  ", "/rename New title", "/review Check the changes", "/undo", "/fork", "/usr/bin", "/unrecognized", "Inspect /compact"]) {
    const response = await f.post("/api/jobs", { sessionId, prompt });
    assert.equal(response.status, 201);
    const { id } = await response.json();
    await waitFor(() => f.server.jobs.get(id).state === "completed");
  }
  assert.deepEqual(f.actions, [
    { nativeId: "external", action: "compact", args: undefined },
    { nativeId: "external", action: "rename", args: "New title" },
    { nativeId: "external", action: "review", args: "Check the changes" },
    { nativeId: "external", action: "undo", args: undefined },
    { nativeId: "external", action: "fork", args: undefined },
  ]);
  assert.deepEqual(f.sends.map(send => send.text), ["/usr/bin", "/unrecognized", "Inspect /compact"]);
  assert.equal((await f.post("/api/jobs", { sessionId, prompt: "/rename" })).status, 400);
  assert.equal((await f.post("/api/jobs", { sessionId, prompt: "/compact unexpected" })).status, 400);
});

test("typed and action-menu commands queue on a busy session and retain editable command text", async t => {
  const f = await fixture(t);
  const sessionId = f.session.sessionId;
  f.store.upsertSession({ ...f.session, status: "running" });
  const typed = await f.post("/api/jobs", { sessionId, prompt: "/compact" });
  assert.equal(typed.status, 201);
  assert.equal((await typed.json()).state, "queued");
  for (const action of ["compact", "review", "fork", "rename", "undo"]) {
    const response = await f.post(`/api/sessions/${encodeURIComponent(sessionId)}/actions`, { action, ...(action === "rename" ? { args: "Queued title" } : {}) });
    assert.equal(response.status, 202);
    const job = f.server.jobs.get((await response.json()).jobId);
    assert.equal(job.state, "queued");
    assert.equal(job.action, action);
    assert.equal(job.prompt, action === "rename" ? "/rename Queued title" : `/${action}`);
  }
  assert.deepEqual(f.actions, []);
  assert.deepEqual(f.sends, []);
});

test("Codex attached file paths reach the model without showing in the user message", () => {
  const block = "<agenthub_attached_files>\nD:\\uploads\\hooks.json\n</agenthub_attached_files>";
  const live = mapItem({ type: "userMessage", id: "live", content: [{ type: "text", text: "name?" }, { type: "text", text: block }, { type: "mention", name: "hooks.json", path: "D:\\uploads\\hooks.json" }] }, true);
  const stored = mapItem({ type: "message", id: "stored", role: "user", content: [{ type: "input_text", text: "name?" }, { type: "input_text", text: block }] }, true);
  for (const events of [live, stored]) assert.equal(events.length === 1 && events[0]!.body.type === "message" && events[0]!.body.text, "name?");
  assert.equal(live[0]!.body.type === "message" && live[0]!.body.files?.[0]?.name, "hooks.json");
});

test("message attachments from both transcript formats and job items use stable local image routes", async t => {
  const f = await fixture(t);
  const imagePath = join(f.root, "image.png");
  await writeFile(imagePath, "image-bytes");
  const claude = transcriptEvents({ type: "user", uuid: "image", message: { content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "YQ==" } }] } });
  assert.equal(claude[0]?.body.type, "message");
  assert.equal(claude[0]?.body.type === "message" && claude[0].body.images?.[0]?.src, "data:image/png;base64,YQ==");
  const codex = mapItem({ type: "userMessage", id: "image", content: [{ type: "localImage", path: imagePath }, { type: "mention", name: "file", path: imagePath }] }, true);
  assert.equal(codex[0]?.body.type, "message");
  const event = { ...codex[0]!.body, sessionId: f.session.sessionId, seq: 1, ts: new Date().toISOString() } as HubEvent;
  f.store.append(event);
  const page = await (await fetch(`${f.url}/api/sessions/${encodeURIComponent(f.session.sessionId)}/events`)).json();
  const src = page.items[0].images[0].src;
  assert.match(src, /^\/api\/sessions\/.+\/images\/0$/);
  assert.equal(await (await fetch(`${f.url}${src}`)).text(), "image-bytes");
  assert.equal((await fetch(`${f.url}${src.replace(/0$/, "99")}`)).status, 404);
  assert.equal(await (await fetch(`${f.lan}${src}?token=test-token`)).text(), "image-bytes");
  const publicAgain = f.store.publicEvent(event);
  assert.equal(publicAgain.type === "message" && publicAgain.images?.[0]?.src, src);
  const job = await f.server.jobs.dispatchChecked({ sessionId: f.session.sessionId, prompt: "file prompt", items: [{ type: "file", path: imagePath, name: "file.png" }] });
  assert.ok(job.items?.length);
  const fromJob = f.store.publicEvent({ sessionId: f.session.sessionId, seq: 2, ts: new Date().toISOString(), type: "message", role: "user", text: "file prompt" });
  assert.deepEqual(fromJob.type === "message" && fromJob.files, [{ name: "file.png", path: imagePath }]);
});

test("merged follow-up events recover attachments from every persisted member job", async t => {
  const f = await fixture(t);
  const firstPath = join(f.root, "first.png");
  const secondPath = join(f.root, "second.txt");
  await writeFile(firstPath, "first image");
  await writeFile(secondPath, "second file");
  const ts = new Date().toISOString();
  f.store.saveJob({ id: "merge-leader", kind: "codex", state: "completed", prompt: "first", sessionId: f.session.sessionId,
    items: [{ type: "image", path: firstPath }], attempts: 1, createdAt: ts, startedAt: ts, endedAt: ts, exitCode: 0 });
  f.store.saveJob({ id: "merge-follower", kind: "codex", state: "completed", prompt: "second", sessionId: f.session.sessionId,
    mergedInto: "merge-leader", items: [{ type: "file", path: secondPath, name: "second.txt" }], attempts: 1, createdAt: ts, startedAt: ts, endedAt: ts, exitCode: 0 });
  const event = { sessionId: f.session.sessionId, seq: 33, ts, type: "message", role: "user", text: "first\n\nsecond" } as HubEvent;
  const publicEvent = f.store.publicEvent(event);
  assert.deepEqual(publicEvent.type === "message" && publicEvent.files, [{ name: "second.txt", path: secondPath }]);
  assert.match(publicEvent.type === "message" ? publicEvent.images?.[0]?.src ?? "" : "", /^\/api\/sessions\/.+\/images\/0$/);
  assert.equal(await f.store.imagePath(f.session.sessionId, 0), firstPath);
});

test("Claude fallback commands scan project and user commands and skills with descriptions", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-commands-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  for (const path of [join(home, "commands", "check.md"), join(root, ".claude", "skills", "inspect", "SKILL.md")]) {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "---\ndescription: Inspect the files\n---\nbody");
  }
  const commands = await claudeCommands(home, root);
  assert.ok(commands.some(command => command.name === "check" && command.source === "user" && command.description === "Inspect the files"));
  assert.ok(commands.some(command => command.name === "inspect" && command.group === "skill"));
  await writeFile(join(root, ".claude", "skills", "inspect", "SKILL.md"), "---\nname: declared-name\ndescription: >\n  Inspect files\n  in this directory\nargument-hint: '[path]'\n---\nbody");
  const folded = (await claudeCommands(home, root)).find(command => command.name === "declared-name");
  assert.equal(folded?.description, "Inspect files in this directory");
  assert.equal(folded?.args, "[path]");
  const running = await claudeCommands(home, root, ["plugin:check", "compact"]);
  assert.ok(running.some(command => command.name === "plugin:check" && command.source === "plugin"));
  assert.ok(running.some(command => command.name === "check" && command.source === "user"));
  assert.ok(running.some(command => command.name === "compact" && command.source === "builtin"));
});

test("Claude permission modes persist on jobs, follow-ups and session metadata and compact creates a turn", async t => {
  const f = await fixture(t, "claude");
  const first = await f.server.jobs.dispatchChecked({ sessionId: f.session.sessionId, prompt: "one", permissionMode: "plan", model: "sonnet", effort: "low" });
  assert.equal(first.permissionMode, "plan");
  const next = await f.server.jobs.dispatchChecked({ sessionId: f.session.sessionId, prompt: "two", permissionMode: "acceptEdits" });
  assert.equal(next.model, "sonnet");
  assert.equal(next.effort, "low");
  assert.equal(next.permissionMode, "acceptEdits");
  assert.equal(f.store.sessions.get(f.session.sessionId)?.controlSettings?.permissionMode, "acceptEdits");
  const commands = await (await fetch(`${f.url}/api/commands?sessionId=${encodeURIComponent(f.session.sessionId)}`)).json();
  assert.ok(commands.some((command: { name: string }) => command.name === "compact"));
  assert.ok(!commands.some((command: { name: string }) => command.name === "fork"));
  const action = await f.post(`/api/sessions/${encodeURIComponent(f.session.sessionId)}/actions`, { action: "compact" });
  assert.equal(action.status, 202);
  const result = await action.json();
  assert.equal(f.server.jobs.get(result.jobId).prompt, "/compact");
  assert.equal((await f.post(`/api/sessions/${encodeURIComponent(f.session.sessionId)}/actions`, { action: "fork" })).status, 400);
  assert.equal((await f.post("/api/jobs", { sessionId: f.session.sessionId, prompt: "bad", permissionMode: "unknown" })).status, 400);
});

test("composer configuration resolves agent defaults, session values and explicit resets without writes", async t => {
  const f = await fixture(t, "claude");
  f.source.control!.defaults = async (_cwd, id) => ({ permissionMode: id ? "plan" : "bypassPermissions", model: "sonnet", effort: "medium" });
  const read = (params: URLSearchParams) => fetch(`${f.url}/api/composer/configuration?${params}`).then(response => response.json());
  const defaults = await read(new URLSearchParams({ kind: "claude", cwd: f.root }));
  assert.deepEqual(defaults, { defaults: { permissionMode: "bypassPermissions", model: "sonnet", effort: "medium" }, effective: { permissionMode: "bypassPermissions", model: "sonnet", effort: "medium" } });
  f.store.upsertSession({ ...f.session, details: { model: { id: "claude-opus-session" }, effort: "high", updatedAt: new Date().toISOString() }, controlSettings: { model: null, effort: "low" } });
  const session = await read(new URLSearchParams({ sessionId: f.session.sessionId }));
  assert.deepEqual(session.effective, { permissionMode: "plan", model: "sonnet", effort: "low" });
  assert.equal(f.server.jobs.list().length, 0);
  f.source.control!.defaults = async () => ({ permissionMode: "default" });
  assert.deepEqual(await read(new URLSearchParams({ kind: "claude", cwd: f.root })), {
    defaults: { permissionMode: "default" }, effective: { permissionMode: "default" },
  });
  assert.equal((await fetch(`${f.url}/api/composer/configuration?kind=unknown`)).status, 400);
  assert.equal((await fetch(`${f.lan}/api/composer/configuration?kind=claude`)).status, 401);
  assert.equal((await fetch(`${f.lan}/api/composer/configuration?kind=claude`, { headers: { authorization: "Bearer test-token" } })).status, 200);
});

test("Claude defaults merge user and project settings and expose only composer fields", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-defaults-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"), cwd = join(root, "project", "src");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(join(root, "project", ".claude"));
  const path = join(home, "settings.json");
  await writeFile(path, JSON.stringify({ model: "opus", effortLevel: "low", permissions: { defaultMode: "bypassPermissions" }, env: { ANTHROPIC_API_KEY: "hidden" } }));
  assert.deepEqual(await claudeDefaults(home, path, cwd, {}), { model: "opus", effort: "low", permissionMode: "bypassPermissions" });
  await writeFile(join(root, "project", ".claude", "settings.local.json"), JSON.stringify({ model: "sonnet", effortLevel: "medium", permissions: { defaultMode: "acceptEdits" } }));
  assert.deepEqual(await claudeDefaults(home, path, cwd, {}), { model: "sonnet", effort: "medium", permissionMode: "acceptEdits" });
  assert.deepEqual(await claudeDefaults(home, path, cwd, { ANTHROPIC_MODEL: "custom-model", CLAUDE_CODE_EFFORT_LEVEL: "high" }), { model: "custom-model", effort: "high", permissionMode: "acceptEdits" });
});

test("Claude child environment drops the parent session's connection and model overrides", async t => {
  const nested = { PATH: "/bin", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ID: "parent", CLAUDE_CODE_CHILD_NOTES_DIR: "/tmp/notes",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:8317", ANTHROPIC_AUTH_TOKEN: "token", ANTHROPIC_MODEL: "deepseek-v4.1-flash",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-v4.1-flash", CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-v4.1-flash", CLAUDE_CODE_EFFORT_LEVEL: "high",
    CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1", CLAUDE_CODE_DISABLE_CRON: "1" };
  assert.deepEqual(claudeEnvironment(nested), { PATH: "/bin", CLAUDE_CODE_DISABLE_CRON: "1" });
  const standalone = { PATH: "/bin", ANTHROPIC_API_KEY: "user-key" };
  assert.deepEqual(claudeEnvironment(standalone), standalone);
  const root = await mkdtemp(join(tmpdir(), "hub-defaults-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"); await mkdir(home, { recursive: true });
  const path = join(home, "settings.json");
  await writeFile(path, JSON.stringify({ model: "opus", permissions: { defaultMode: "acceptEdits" } }));
  assert.deepEqual(await claudeDefaults(home, path, undefined, claudeEnvironment(nested)), { model: "opus", permissionMode: "acceptEdits" });
});

test("command discovery merges namespaced commands and installed plugin skills with running commands", async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-plugin-commands-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"), plugin = join(home, "plugins", "cache", "market", "tools", "1.0");
  const files: Record<string, string> = {
    [join(home, "commands", "team", "check.md")]: "---\ndescription: User check\n---\nCheck",
    [join(root, ".claude", "commands", "team", "check.md")]: "---\ndescription: Project check\n---\nCheck",
    [join(root, ".claude", "skills", "hidden", "SKILL.md")]: "---\nuser-invocable: false\n---\nInternal",
    [join(home, "plugins", "installed_plugins.json")]: JSON.stringify({ plugins: { "tools@market": [{ scope: "user", installPath: plugin }] } }),
    [join(plugin, ".claude-plugin", "plugin.json")]: JSON.stringify({ name: "tools", commands: "extra/run.md" }),
    [join(plugin, "commands", "team", "check.md")]: "---\nargument-hint: '[path]'\n---\nCheck",
    [join(plugin, "skills", "inspect", "SKILL.md")]: "---\ndescription: Inspect plugin\n---\nInspect",
    [join(plugin, "extra", "run.md")]: "Run",
    [join(home, "prompts", "check.md")]: "---\ndescription: Codex prompt\n---\nCheck",
  };
  for (const [path, value] of Object.entries(files)) { await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, value); }
  const commands = await claudeCommands(home, root, ["tools:remote", "compact", "team:check"]);
  assert.equal(commands.find(command => command.name === "team:check")?.description, "Project check");
  for (const name of ["tools:team:check", "tools:inspect", "tools:run", "tools:remote"]) assert.equal(commands.find(command => command.name === name)?.source, "plugin");
  assert.equal(commands.find(command => command.name === "tools:inspect")?.group, "skill");
  assert.equal(commands.some(command => command.name === "hidden"), false);
  assert.equal(commands.filter(command => command.name === "compact").length, 1);
  assert.deepEqual((await markdownCommands(join(home, "prompts"), "user", false, "prompts:")).map(command => command.name), ["prompts:check"]);
});

test("SSE delivers a single base64 image larger than its ordinary backlog limit", async t => {
  const f = await fixture(t);
  const image = `data:image/png;base64,${Buffer.alloc(2 * 1024 * 1024, 1).toString("base64")}`;
  f.store.append({ sessionId: f.session.sessionId, seq: 1, ts: new Date().toISOString(), type: "message", role: "user", text: "", images: [{ src: image }] });
  const frames = await readFrames(`${f.url}/api/stream?session=${encodeURIComponent(f.session.sessionId)}`, 1);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.event.type === "message" && frames[0].event.images?.[0]?.src, image);
});
