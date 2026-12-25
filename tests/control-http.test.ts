import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import { ControlError, type Job, type ControlErrorCode } from "../src/model/index.ts";
import { config, fixture as fakeFixture } from "./helpers.ts";

async function fixture(t: TestContext) {
  const source = new FakeSource("local", 10, false, "codex");
  const store = new HubStore(":memory:", [source]);
  for (const meta of await source.listSessions()) store.upsertSession(meta);
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  const options = config({ fake: false, lan: { listen: "127.0.0.1:0", token: "control-secret" },
    peers: [{ name: "remote", url: "http://127.0.0.1:9", token: "peer-secret", enabled: false }] });
  const server = new HubHttpServer(store, options);
  const { port, lanPort } = await server.listen();
  t.after(async () => { await server.close(); await source.stop(); store.close(); });
  const url = `http://127.0.0.1:${port}`;
  const post = (path: string, body: unknown = {}) => fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const patch = (id: string, body: unknown) => fetch(`${url}/api/jobs/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { source, store, server, options, url, lanUrl: `http://127.0.0.1:${lanPort}`, post, patch };
}

test("HTTP accepts and exposes Codex policies and rejects policies on other kinds", async t => {
  const hub = await fixture(t);
  hub.server.jobs.configure({ codex: { approvalPolicy: "on-request", sandbox: "workspace-write" } });
  const created = await hub.post("/api/jobs", { kind: "codex", cwd: process.cwd(), prompt: "[approval] inherited" });
  assert.equal(created.status, 201);
  const inherited = await created.json() as Job;
  assert.equal(inherited.approvalPolicy, "on-request");
  assert.equal(inherited.sandbox, "workspace-write");
  const found = await (await fetch(`${hub.url}/api/jobs/${inherited.id}`)).json() as Job;
  assert.equal(found.approvalPolicy, "on-request");
  assert.equal(found.sandbox, "workspace-write");
  const explicit = await hub.post("/api/jobs", { kind: "codex", cwd: process.cwd(), prompt: "explicit", approvalPolicy: "never", sandbox: "read-only" });
  assert.equal(explicit.status, 201);
  const override = await explicit.json() as Job;
  assert.equal(override.approvalPolicy, "never");
  assert.equal(override.sandbox, "read-only");
  for (const body of [
    { kind: "claude", cwd: process.cwd(), prompt: "x", approvalPolicy: "never" },
    { kind: "agy", cwd: process.cwd(), prompt: "x", approvalPolicy: "never" },
    { kind: "codex", cwd: process.cwd(), prompt: "x", approvalPolicy: { granular: { rules: true } } },
    { kind: "claude", cwd: process.cwd(), prompt: "x", sandbox: "workspace-write" },
    { kind: "agy", cwd: process.cwd(), prompt: "x", sandbox: "workspace-write" },
    { kind: "codex", cwd: process.cwd(), prompt: "x", sandbox: false },
    { kind: "codex", cwd: process.cwd(), prompt: "x", sandbox: "workspaceWrite" },
  ]) assert.equal((await hub.post("/api/jobs", body)).status, 400);
  const defaults = await hub.post("/api/jobs", { kind: "codex", cwd: process.cwd(), prompt: "defaults", approvalPolicy: null, sandbox: null });
  assert.equal(defaults.status, 201);
  const effective = await defaults.json() as Job;
  assert.equal(effective.approvalPolicy, "on-request");
  assert.equal(effective.sandbox, "workspace-write");
});

test("HTTP creates, lists, reads and cancels jobs and streams every state change", async t => {
  const hub = await fixture(t);
  hub.server.jobs.configure({ maxConcurrent: 1 });
  const controller = new AbortController();
  const response = await fetch(`${hub.url}/api/sessions/stream`, { signal: controller.signal });
  const reader = response.body!.getReader();
  t.after(async () => { controller.abort(); await reader.cancel().catch(() => {}); });
  const first = await hub.post("/api/jobs", { kind: "codex", cwd: process.cwd(), prompt: "[approval] first" });
  assert.equal(first.status, 201);
  const job = await first.json() as Job;
  const second = await hub.post("/api/jobs", { kind: "codex", cwd: process.cwd(), prompt: "second" });
  const queued = await second.json() as Job;
  assert.equal(queued.state, "queued");
  assert.equal((await hub.patch(queued.id, { prompt: "edited second" })).status, 200);
  const listed = await (await fetch(`${hub.url}/api/jobs?state=queued&limit=1`)).json() as Job[];
  assert.deepEqual(listed.map(value => value.id), [queued.id]);
  assert.equal((await fetch(`${hub.url}/api/jobs?state=invalid`)).status, 400);
  assert.equal((await fetch(`${hub.url}/api/jobs?limit=0`)).status, 400);
  assert.equal((await fetch(`${hub.url}/api/jobs/missing`)).status, 404);
  const cancelled = await hub.post(`/api/jobs/${job.id}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json() as Job).exitCode, 130);
  const frames: Job[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    while (!frames.some(value => value.id === queued.id && value.state === "completed")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (block.includes("event: job\n")) frames.push(JSON.parse(block.split("\n").find(line => line.startsWith("data: "))!.slice(6)));
      }
    }
  } finally { clearTimeout(timeout); }
  assert.deepEqual([...new Set(frames.filter(value => value.id === job.id).map(value => value.state))], ["queued", "running", "cancelled"]);
  assert.deepEqual([...new Set(frames.filter(value => value.id === queued.id).map(value => value.state))], ["queued", "running", "completed"]);
  assert.ok(frames.some(value => value.id === queued.id && value.state === "queued" && value.prompt === "edited second"));
  const result = await (await fetch(`${hub.url}/api/jobs/${queued.id}`)).json() as Job;
  assert.equal(result.finalText, "Fake response: edited second");
});

test("queued jobs can be edited or pulled back, and both operations conflict after start", async t => {
  const { source, server, post, patch } = await fixture(t);
  server.jobs.configure({ maxConcurrent: 2 });
  const turn = await source.control.start({ cwd: process.cwd(), prompt: "[approval] external turn" });
  const sessionId = `local:codex:${turn.nativeId}`;
  const queue = async (prompt: string) => {
    const response = await post("/api/jobs", { sessionId, prompt });
    assert.equal(response.status, 201);
    const job = await response.json() as Job;
    assert.equal(job.state, "queued");
    return job;
  };
  const first = await queue("pending");
  const pulled = await queue("pull me back");
  const items = [{ type: "command", name: "inspect" }];
  assert.equal((await patch(pulled.id, { prompt: "" })).status, 400);
  assert.equal((await patch(pulled.id, { items: [{ type: "file", name: "bad path", path: "relative" }] })).status, 400);
  const edited = await patch(pulled.id, { prompt: "", items });
  assert.equal(edited.status, 200);
  assert.deepEqual((await edited.json() as Job).items, items);
  const unqueue = await post(`/api/jobs/${pulled.id}/unqueue`);
  assert.equal(unqueue.status, 200);
  assert.deepEqual(await unqueue.json(), { ...server.jobs.get(pulled.id), state: "cancelled", prompt: "", items, exitCode: 130 });
  const conflict = async (response: Response) => {
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "not_queued");
  };
  await conflict(await patch(pulled.id, { prompt: "cannot change cancelled job" }));
  await conflict(await post(`/api/jobs/${pulled.id}/unqueue`));

  assert.equal((await patch(first.id, { prompt: "[approval] edited follow-up" })).status, 200);
  await source.control.interrupt(turn.nativeId);
  await conflict(await post(`/api/jobs/${first.id}/unqueue`));
  await conflict(await patch(first.id, { prompt: "too late" }));
  assert.equal(server.jobs.get(first.id).state, "running");
  assert.equal(server.jobs.get(first.id).prompt, "[approval] edited follow-up");
});

test("LAN control requires the token even on a loopback connection with legacy settings", async t => {
  const hub = await fixture(t);
  const body = JSON.stringify({ kind: "codex", cwd: process.cwd(), prompt: "task" });
  const post = (token?: string) => fetch(`${hub.lanUrl}/api/jobs`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body });
  assert.equal((await post()).status, 401);
  assert.equal((await post("wrong")).status, 401);
  assert.equal((await post("control-secret")).status, 201);
  const legacy = await fetch(`${hub.lanUrl}/api/jobs?token=control-secret`, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal(legacy.status, 201);
  assert.equal((await hub.post("/api/jobs", { kind: "codex", cwd: process.cwd(), prompt: "local" })).status, 201);
  hub.server.applySettings({ ...hub.options, control: { lan: false } });
  assert.equal((await post("control-secret")).status, 201);
});

test("health reports controlAllowed with the same rule as the write routes", async t => {
  const hub = await fixture(t);
  const health = async (base: string) => (await (await fetch(`${base}/api/health`, { headers: { authorization: "Bearer control-secret" } })).json() as { controlAllowed: boolean }).controlAllowed;
  assert.equal(await health(hub.url), true);
  assert.equal(await health(hub.lanUrl), true);
  hub.server.applySettings({ ...hub.options, control: { lan: false } });
  assert.equal(await health(hub.lanUrl), true);
});

test("approval responses route to SourceControl.respond and session interrupts route to the native ID", async t => {
  const { source, store, post } = await fixture(t);
  const handle = await source.control.start({ cwd: process.cwd(), prompt: "[approval] task" });
  const id = `local:codex:${handle.nativeId}`;
  const approval = store.sessions.get(id)!.pendingApprovals![0]!;
  const respond = t.mock.method(source.control, "respond");
  assert.equal((await post(`/api/sessions/${encodeURIComponent(id)}/approvals`, { requestId: approval.requestId, decision: "accept" })).status, 204);
  assert.deepEqual(respond.mock.calls[0]!.arguments, [handle.nativeId, approval.requestId, "accept", undefined]);
  assert.equal((await handle.done).outcome, "completed");
  const next = await source.control.send(handle.nativeId, "[approval] next");
  const interrupt = t.mock.method(source.control, "interrupt");
  assert.equal((await post(`/api/sessions/${encodeURIComponent(id)}/interrupt`)).status, 204);
  assert.deepEqual(interrupt.mock.calls[0]!.arguments, [handle.nativeId]);
  assert.equal((await next.done).outcome, "interrupted");
  assert.equal((await post(`/api/sessions/${encodeURIComponent(id)}/approvals`, { requestId: 1, decision: "allow" })).status, 400);
});

test("HTTP cancel responses dismiss retained Codex questions through SourceControl", async t => {
  const { source, store, post } = await fixture(t);
  const handle = await source.control.start({ cwd: process.cwd(), prompt: "completed turn" });
  await handle.done;
  const id = `local:codex:${handle.nativeId}`;
  const question = { question: "Which format?", options: [{ label: "JSON" }] };
  store.upsertSession({ ...store.sessions.get(id)!, status: "waiting_approval", pendingAsyncQuestion: { questions: [question], turnActive: false, requestId: "m:question" } });
  const calls: unknown[] = [];
  Object.assign(source.control, { cancelAsyncQuestion: async (...args: unknown[]) => { calls.push(args); } });
  const response = await post(`/api/sessions/${encodeURIComponent(id)}/approvals`, { requestId: "m:question", decision: "cancel" });
  assert.equal(response.status, 204);
  assert.deepEqual(calls, [[handle.nativeId, "m:question"]]);
});

test("HTTP close releases the native session, rejects terminal holders and applies control authorization", async t => {
  const { source, store, post, lanUrl } = await fixture(t);
  const handle = await source.control.start({ cwd: process.cwd(), prompt: "[approval] close" });
  const id = `local:codex:${handle.nativeId}`;
  const path = `/api/sessions/${encodeURIComponent(id)}/close`;
  const closed: string[] = [];
  Object.assign(source.control, { close: async (nativeId: string) => { closed.push(nativeId); await source.control.interrupt(nativeId); } });
  const denied = await fetch(`${lanUrl}${path}`, { method: "POST", headers: { "x-forwarded-for": "127.0.0.1" } });
  assert.equal(denied.status, 401);
  const meta = store.sessions.get(id)!;
  store.upsertSession({ ...meta, terminal: { state: "open", holder: "terminal" } });
  const terminal = await post(path);
  assert.equal(terminal.status, 409);
  assert.equal((await terminal.json()).code, "terminal_open");
  assert.deepEqual(closed, []);
  store.upsertSession({ ...meta, terminal: { state: "closed" } });
  assert.equal((await fetch(`${lanUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer control-secret" } })).status, 204);
  assert.deepEqual(closed, [handle.nativeId]);
  assert.equal((await handle.done).outcome, "interrupted");
  assert.equal(store.sessions.has(id), true);
  assert.equal((await post("/api/sessions/missing/close")).status, 404);
});

test("HTTP steers an active Codex turn without creating a job", async t => {
  const { source, store, server, url, post } = await fixture(t);
  const handle = await source.control.start({ cwd: process.cwd(), prompt: "[approval] steer" });
  const id = `local:codex:${handle.nativeId}`;
  const calls: unknown[] = [];
  Object.assign(source.control, {
    steer: async (...args: unknown[]) => { calls.push(args); },
  });
  store.upsertSession({ ...store.sessions.get(id)!, status: "running", stale: false, pendingApprovals: [] });
  const response = await post(`/api/sessions/${encodeURIComponent(id)}/steer`, { prompt: "check the failing test", expectedTurnId: "turn-1" });
  assert.equal(response.status, 204);
  assert.deepEqual(calls, [[handle.nativeId, "check the failing test", undefined, "turn-1"]]);
  assert.equal(server.jobs.list(undefined, Number.MAX_SAFE_INTEGER).length, 0);
  assert.equal((await fetch(`${url}/api/jobs`)).status, 200);
});

test("HTTP steer validates JSON input and source capability", async t => {
  const { source, store, post } = await fixture(t);
  const handle = await source.control.start({ cwd: process.cwd(), prompt: "[approval] steer validation" });
  const id = `local:codex:${handle.nativeId}`;
  store.upsertSession({ ...store.sessions.get(id)!, status: "running", stale: false, pendingApprovals: [] });
  assert.equal((await post(`/api/sessions/${encodeURIComponent(id)}/steer`, { prompt: "" })).status, 400);
  assert.equal((await post(`/api/sessions/${encodeURIComponent(id)}/steer`, { prompt: "x", model: "unsafe" })).status, 400);
  assert.equal((await post(`/api/sessions/${encodeURIComponent(id)}/steer`, { prompt: "x" })).status, 409);
});

test("ControlError codes map to the specified HTTP statuses", async t => {
  const { source, post } = await fixture(t);
  const handle = await source.control.start({ cwd: process.cwd(), prompt: "[approval] task" });
  const id = encodeURIComponent(`local:codex:${handle.nativeId}`);
  for (const [code, status] of [["unavailable", 503], ["not_controllable", 409], ["busy", 409], ["not_found", 404], ["invalid", 400]] as [ControlErrorCode, number][]) {
    const mock = t.mock.method(source.control, "interrupt", async () => { throw new ControlError(code, code); });
    assert.equal((await post(`/api/sessions/${id}/interrupt`)).status, status, code);
    mock.mock.restore();
  }
  assert.equal((await post("/api/sessions/local%3Acodex%3Ascripted/interrupt")).status, 409);
  assert.equal((await post("/api/sessions/missing/interrupt")).status, 404);
});

test("cancel propagates interrupt failure and accepts an empty JSON body on retry", async t => {
  const { source, server, url, post } = await fixture(t);
  const job = await (await post("/api/jobs", { kind: "codex", cwd: process.cwd(), prompt: "[approval] cancel" })).json() as Job;
  const mock = t.mock.method(source.control, "interrupt", async () => { throw new ControlError("unavailable", "offline"); });
  assert.equal((await post(`/api/jobs/${job.id}/cancel`)).status, 503);
  assert.equal(server.jobs.get(job.id).state, "running");
  mock.mock.restore();
  const response = await fetch(`${url}/api/jobs/${job.id}/cancel`, { method: "POST", headers: { "content-type": "application/json" } });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as Job).state, "cancelled");
});

test("peer session control is forwarded and fails with 503 when the peer is not configured or reachable", async t => {
  const { post } = await fixture(t);
  const sessionId = "remote:codex:thread:opaque";
  for (const action of ["interrupt", "close", "approvals"]) assert.equal((await post(`/api/sessions/${encodeURIComponent(sessionId)}/${action}`)).status, 503);
  assert.equal((await post("/api/jobs", { sessionId, prompt: "follow up" })).status, 503);
});

test("control bodies require JSON, obey the size limits and reject invalid inputs", async t => {
  const { url, post } = await fixture(t);
  assert.equal((await fetch(`${url}/api/jobs`, { method: "POST", body: "{}" })).status, 415);
  assert.equal((await fetch(`${url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status, 400);
  assert.equal((await post("/api/jobs", { kind: "codex", cwd: process.cwd(), prompt: "x".repeat(1024 * 1024) })).status, 413);
  assert.equal((await post(`/api/sessions/${encodeURIComponent("local:codex:missing")}/approvals`, { padding: "x".repeat(65536) })).status, 413);
  for (const body of [null, [], {}, { kind: "unknown", cwd: "x", prompt: "x" }, { kind: { toString: "x" }, cwd: "x", prompt: "x" }, { kind: "codex", prompt: "x" }]) assert.equal((await post("/api/jobs", body)).status, 400);
  assert.equal((await post("/api/jobs", { kind: "claude", cwd: process.cwd(), prompt: "x" })).status, 503);
});

test("fake mode simulates Codex dispatch and follow-up through the public API", async t => {
  const hub = await fakeFixture();
  await hub.source.start(event => hub.store.append(event), meta => hub.store.upsertSession(meta));
  t.after(async () => { await hub.server.close(); await hub.source.stop(); hub.store.close(); });
  const post = (body: unknown) => fetch(`${hub.url}/api/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const response = await post({ kind: "codex", cwd: process.cwd(), prompt: "[approval] development" });
  assert.equal(response.status, 201);
  const job = await response.json() as Job;
  const sessionId = hub.server.jobs.get(job.id).sessionId!;
  assert.match(sessionId, /^local:codex:/);
  await hub.server.jobs.cancel(job.id);
  const followup = await post({ sessionId, prompt: "[approval] follow up" });
  assert.equal(followup.status, 201);
  assert.equal((await followup.json() as Job).kind, "codex");
});
