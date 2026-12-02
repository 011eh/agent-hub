import { test } from "node:test";
import assert from "node:assert/strict";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import type { ComposerCommand, ComposerModel, ComposerConfiguration, Job, SessionMeta, SourceControl } from "../src/model/index.ts";
import { config } from "./helpers.ts";

async function fixture(machine: string, options: { lan?: boolean; controlLan?: boolean; peers?: ReturnType<typeof config>["peers"] } = {}) {
  const source = new FakeSource(machine, 1000, false, "codex");
  const store = new HubStore(":memory:", [source]);
  for (const session of await source.listSessions()) store.upsertSession(session);
  await source.start(event => store.append(event), meta => store.upsertSession(meta));
  const server = new HubHttpServer(store, config({
    machine,
    fake: true,
    ...(options.peers ? { peers: options.peers } : {}),
    ...(options.lan ? { lan: { listen: "127.0.0.1:0", token: "peer-lan-token" }, control: { lan: options.controlLan ?? true } } : {}),
  }));
  const address = await server.listen();
  return {
    source,
    store,
    server,
    url: `http://127.0.0.1:${address.port}`,
    lanUrl: options.lan ? `http://127.0.0.1:${address.lanPort}` : undefined,
    async close() { await server.close(); await source.stop(); store.close(); },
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

test("remote sessions forward composer reads, follow-ups, approvals, actions, job reads and interrupts", { timeout: 25000 }, async t => {
  const peer = await fixture("peer-host", { lan: true });
  const remoteControl = peer.source.control as SourceControl;
  remoteControl.commands = async () => [{ name: "peer-command", description: "Peer command", group: "command", source: "project" } satisfies ComposerCommand];
  remoteControl.models = async () => [{ id: "peer-model", label: "Peer model" } satisfies ComposerModel];
  remoteControl.defaults = async () => ({ model: "peer-default" });
  remoteControl.action = async nativeId => ({ nativeId });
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
  assert.equal((await action.json() as { sessionId: string }).sessionId, sessionId);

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
  const interrupted = await request(local.url, `/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, "POST", {});
  assert.equal(interrupted.status, 204);
  await until(async () => (await job(local.url, interruptJob.id)).state === "cancelled" ? true : undefined);

  const cancelResponse = await request(local.url, "/api/jobs", "POST", { sessionId, prompt: "cancel this turn" });
  assert.equal(cancelResponse.status, 201);
  const cancelJob = await cancelResponse.json() as Job;
  await until(async () => (await job(local.url, cancelJob.id)).state === "running" ? true : undefined);
  const cancelledResponse = await request(local.url, `/api/jobs/${encodeURIComponent(cancelJob.id)}/cancel`, "POST", {});
  assert.equal(cancelledResponse.status, 200);
  assert.equal((await cancelledResponse.json() as Job).state, "cancelled");
});

test("a peer that disables LAN control returns an actionable 403", { timeout: 12000 }, async t => {
  const peer = await fixture("peer-host", { lan: true, controlLan: false });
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
  const response = await request(local.url, `/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, "POST", {});
  assert.equal(response.status, 403);
  assert.match((await response.json() as { error: string }).error, /control\.lan/);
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
