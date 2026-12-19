import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import type { ControlStartRequest, Job, TurnResult } from "../src/model/index.ts";
import { config } from "./helpers.ts";

const scriptPath = fileURLToPath(new URL("../scripts/hub-dispatch.mjs", import.meta.url));

async function fixture(t: TestContext, kind = "codex") {
  const source = new FakeSource("local", 10, false, kind);
  const store = new HubStore(":memory:", [source]);
  for (const session of await source.listSessions()) store.upsertSession(session);
  await source.start(event => store.append(event), session => store.upsertSession(session));
  const server = new HubHttpServer(store, config({ fake: false }));
  const { port } = await server.listen();
  const url = `http://127.0.0.1:${port}`;
  const home = await mkdtemp(join(tmpdir(), "agenthub-dispatch-"));
  await writeFile(join(home, "hub.json"), JSON.stringify({ port, machine: "local" }));
  t.after(async () => {
    await server.close();
    await source.stop();
    store.close();
    await rm(home, { recursive: true, force: true });
  });
  return { source, store, server, url, home };
}

function cli(args: string[], options: { home: string; url?: string; input?: string; extraEnv?: Record<string, string | undefined> }) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, AGENTHUB_HOME: options.home };
    delete env.AGENTHUB_URL;
    delete env.AGENT_HUB_URL;
    delete env.CLAUDE_CODE_SESSION_ID;
    if (options.url) env.AGENTHUB_URL = options.url;
    for (const [key, value] of Object.entries(options.extraEnv ?? {})) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const child = spawn(process.execPath, [scriptPath, ...args], { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"], timeout: 10_000 });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", chunk => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", chunk => stderr.push(Buffer.from(chunk)));
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }));
    child.stdin.end(options.input ?? "");
  });
}

function jobIdFrom(stderr: string): string {
  const match = /^job ([^ ]+)/m.exec(stderr);
  assert.ok(match, `expected a job ID in stderr, got: ${stderr}`);
  return match[1]!;
}

test("run waits for completion and send starts a follow-up turn", async t => {
  const hub = await fixture(t);
  const run = await cli(["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "first task"], {
    home: hub.home, extraEnv: { CLAUDE_CODE_SESSION_ID: "claude-parent" },
  });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, "Fake response: first task");
  assert.match(run.stderr, /state completed/);
  const first = hub.server.jobs.get(jobIdFrom(run.stderr));
  assert.equal(first.parentSessionId, "local:claude:claude-parent");
  assert.match(first.sessionId!, /^local:codex:/);

  const send = await cli(["send", "--session", first.sessionId!, "--prompt", "follow up", "--no-parent"], {
    home: hub.home, extraEnv: { CLAUDE_CODE_SESSION_ID: "claude-parent" },
  });
  assert.equal(send.code, 0, send.stderr);
  assert.equal(send.stdout, "Fake response: follow up");
  assert.match(send.stderr, /state completed/);
  assert.equal(hub.server.jobs.get(jobIdFrom(send.stderr)).parentSessionId, undefined);
});

test("prompt files and stdin preserve UTF-8 text", async t => {
  const hub = await fixture(t);
  const filePrompt = "检查这个项目的配置";
  const promptPath = join(hub.home, "prompt.txt");
  await writeFile(promptPath, filePrompt, "utf8");
  const fromFile = await cli(["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt-file", promptPath], { home: hub.home });
  assert.equal(fromFile.code, 0, fromFile.stderr);
  assert.equal(fromFile.stdout, `Fake response: ${filePrompt}`);

  const stdinPrompt = "修复中文输入";
  const fromStdin = await cli(["run", "--kind", "codex", "--cwd", process.cwd(), "-"], { home: hub.home, input: stdinPrompt });
  assert.equal(fromStdin.code, 0, fromStdin.stderr);
  assert.equal(fromStdin.stdout, `Fake response: ${stdinPrompt}`);
});

test("standalone dispatch discovers legacy home and URL variables with new variables taking precedence", async t => {
  const hub = await fixture(t);
  const args = ["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "environment compatibility"];
  const legacy = await cli(args, { home: hub.home, extraEnv: {
    AGENTHUB_HOME: undefined, AGENT_HUB_HOME: hub.home, AGENT_HUB_URL: hub.url,
  } });
  assert.equal(legacy.code, 0, legacy.stderr);
  assert.equal(legacy.stdout, "Fake response: environment compatibility");
  const modern = await cli(args, { home: hub.home, url: hub.url, extraEnv: {
    AGENT_HUB_HOME: join(hub.home, "missing"), AGENT_HUB_URL: "http://127.0.0.1:1",
  } });
  assert.equal(modern.code, 0, modern.stderr);
  assert.equal(modern.stdout, "Fake response: environment compatibility");
});

test("run propagates ordinary failure and quota exit codes", async t => {
  const hub = await fixture(t);
  const start = hub.source.control.start.bind(hub.source.control);
  t.mock.method(hub.source.control, "start", async (request: ControlStartRequest) => {
    const handle = await start(request);
    const done: Promise<TurnResult> = handle.done.then(result => ({
      ...result, outcome: "failed", error: "fake failure", quota: request.prompt === "quota case",
    }));
    return { ...handle, done };
  });
  const result = await cli(["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "failure case"], { home: hub.home });
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "Fake response: failure case");
  assert.match(result.stderr, /state failed/);
  const quota = await cli(["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "quota case"], { home: hub.home });
  assert.equal(quota.code, 75, quota.stderr);
  assert.equal(quota.stdout, "Fake response: quota case");
  assert.match(quota.stderr, /state failed/);
});

test("cancel cancels a running job and wait returns its exit code", async t => {
  const hub = await fixture(t);
  const created = await cli(["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "[approval] hold", "--no-wait"], { home: hub.home });
  assert.equal(created.code, 0, created.stderr);
  const job = JSON.parse(created.stdout) as Job;
  const cancelled = await cli(["cancel", job.id], { home: hub.home });
  assert.equal(cancelled.code, 130, cancelled.stderr);
  assert.match(cancelled.stderr, /state cancelled/);
  const waited = await cli(["wait", job.id], { home: hub.home });
  assert.equal(waited.code, 130, waited.stderr);
  assert.match(waited.stderr, /state cancelled/);
});

test("--no-wait prints the created job JSON", async t => {
  const hub = await fixture(t);
  const result = await cli([
    "run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "deferred", "--no-wait",
    "--parent", "local:codex:explicit-parent", "--tag", "review", "--model", "example-model", "--effort", "high",
  ], { home: hub.home, extraEnv: { CLAUDE_CODE_SESSION_ID: "claude-parent" } });
  assert.equal(result.code, 0, result.stderr);
  const job = JSON.parse(result.stdout) as Job;
  assert.equal(job.prompt, "deferred");
  assert.ok(job.id);
  assert.equal(job.parentSessionId, "local:codex:explicit-parent");
  assert.equal(job.tag, "review");
  assert.equal(job.model, "example-model");
  assert.equal(job.effort, "high");
  assert.equal(result.stderr, "");
  await hub.server.jobs.cancel(job.id);
});

test("send accepts model, effort, approval, sandbox and terminal confirmation overrides", async t => {
  const hub = await fixture(t);
  const created = await cli(["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "first"], { home: hub.home });
  assert.equal(created.code, 0, created.stderr);
  const initial = hub.server.jobs.get(jobIdFrom(created.stderr));
  assert.ok(initial.sessionId);
  const result = await cli(["send", "--session", initial.sessionId!, "--prompt", "next", "--model", "next-model", "--effort", "high", "--approval", "on-request", "--sandbox", "workspace-write", "--confirm-terminal", "--no-wait"], { home: hub.home });
  assert.equal(result.code, 0, result.stderr);
  const job = JSON.parse(result.stdout) as Job;
  assert.equal(job.model, "next-model");
  assert.equal(job.effort, "high");
  assert.equal(job.approvalPolicy, "on-request");
  assert.equal(job.sandbox, "workspace-write");
  assert.equal(job.confirmTerminal, true);
});

test("run and send accept Claude permission-mode overrides", async t => {
  const hub = await fixture(t, "claude");
  const first = await cli(["run", "--kind", "claude", "--cwd", process.cwd(), "--prompt", "first", "--permission-mode", "plan"], { home: hub.home });
  assert.equal(first.code, 0, first.stderr);
  const job = hub.server.jobs.get(jobIdFrom(first.stderr));
  assert.equal(job.permissionMode, "plan");
  const next = await cli(["send", "--session", job.sessionId!, "--prompt", "next", "--permission-mode", "acceptEdits", "--no-wait"], { home: hub.home });
  assert.equal(next.code, 0, next.stderr);
  assert.equal((JSON.parse(next.stdout) as Job).permissionMode, "acceptEdits");
});

test("--approval parses Codex presets and granular JSON and rejects invalid uses", async t => {
  const hub = await fixture(t);
  const granular = { sandbox_approval: false, rules: true, mcp_elicitations: true, request_permissions: false, skill_approval: false };
  const run = ["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "policy task", "--no-wait"];
  for (const [argument, expected] of [
    ["ask-rules", { granular }], [JSON.stringify({ granular }), { granular }],
    ["never", "never"], ["on-request", "on-request"], ["untrusted", "untrusted"],
    ["null", null],
  ]) {
    const result = await cli([...run, "--approval", argument as string], { home: hub.home });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual((JSON.parse(result.stdout) as Job).approvalPolicy, expected);
  }
  for (const kind of ["claude", "agy"]) {
    const result = await cli(["run", "--kind", kind, "--cwd", process.cwd(), "--prompt", "x", "--approval", "never"], { home: hub.home });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /requires --kind codex/);
  }
  const followup = await cli(["send", "--session", "existing", "--prompt", "x", "--approval", "never"], { home: hub.home });
  assert.equal(followup.code, 1);
  assert.match(followup.stderr, /Session not found/);
  for (const value of ["always", "{invalid"]) assert.equal((await cli([...run, "--approval", value], { home: hub.home })).code, 2);
  for (const value of ["false", JSON.stringify({ granular: { ...granular, extra: true } })]) {
    const result = await cli([...run, "--approval", value], { home: hub.home });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /approvalPolicy/);
  }
});

test("--sandbox and --guarded apply per-job modes with explicit options taking precedence", async t => {
  const hub = await fixture(t);
  const run = ["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "sandbox task", "--no-wait"];
  for (const sandbox of ["read-only", "workspace-write", "danger-full-access"]) {
    const result = await cli([...run, "--sandbox", sandbox], { home: hub.home });
    assert.equal(result.code, 0, result.stderr);
    const job = JSON.parse(result.stdout) as Job;
    assert.equal(job.sandbox, sandbox);
    assert.equal(job.approvalPolicy, undefined);
  }
  const guarded = await cli([...run, "--guarded"], { home: hub.home });
  assert.equal(guarded.code, 0, guarded.stderr);
  const job = JSON.parse(guarded.stdout) as Job;
  assert.equal(job.sandbox, "workspace-write");
  assert.equal(job.approvalPolicy, "on-request");
  for (const options of [["--guarded", "--sandbox", "read-only", "--approval", "never"], ["--approval", "never", "--sandbox", "read-only", "--guarded"]]) {
    const result = await cli([...run, ...options], { home: hub.home });
    assert.equal(result.code, 0, result.stderr);
    const override = JSON.parse(result.stdout) as Job;
    assert.equal(override.sandbox, "read-only");
    assert.equal(override.approvalPolicy, "never");
  }
  for (const kind of ["claude", "agy"]) {
    for (const options of [["--sandbox", "workspace-write"], ["--guarded"]]) {
      const result = await cli(["run", "--kind", kind, "--cwd", process.cwd(), "--prompt", "invalid", ...options], { home: hub.home });
      assert.equal(result.code, 2);
      assert.match(result.stderr, /requires --kind codex/);
    }
  }
  const missing = await cli(["send", "--session", "existing", "--prompt", "invalid", "--sandbox", "read-only"], { home: hub.home });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Session not found/);
  assert.equal((await cli(["send", "--session", "existing", "--prompt", "invalid", "--guarded"], { home: hub.home })).code, 2);
  for (const sandbox of ["workspaceWrite", "", " workspace-write", "null"]) {
    assert.equal((await cli([...run, "--sandbox", sandbox], { home: hub.home })).code, 2);
  }
  assert.equal((await cli([...run, "--guarded", "--guarded"], { home: hub.home })).code, 2);
});

test("send --interrupt posts interrupt true and run --interrupt exits 2", async t => {
  const hub = await fixture(t);
  const created = await cli(["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "first"], { home: hub.home });
  assert.equal(created.code, 0, created.stderr);
  const initial = hub.server.jobs.get(jobIdFrom(created.stderr));
  assert.ok(initial.sessionId);
  const calls: Record<string, unknown>[] = [];
  const original = hub.server.jobs.dispatchChecked.bind(hub.server.jobs);
  t.mock.method(hub.server.jobs, "dispatchChecked", async (input: Parameters<typeof original>[0], action?: Parameters<typeof original>[1]) => {
    calls.push(input as Record<string, unknown>);
    return original(input, action);
  });
  const result = await cli(["send", "--session", initial.sessionId!, "--prompt", "now", "--interrupt", "--no-parent", "--no-wait"], { home: hub.home });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(calls.at(-1)!.sessionId, initial.sessionId);
  assert.equal(calls.at(-1)!.interrupt, true);
  const rejected = await cli(["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "x", "--interrupt"], { home: hub.home });
  assert.equal(rejected.code, 2);
  assert.match(rejected.stderr, /--interrupt requires send/);
});

test("missing hub exits 69 with one stderr line", async t => {
  const home = await mkdtemp(join(tmpdir(), "agenthub-dispatch-missing-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = await cli(["wait", "missing-job"], { home });
  assert.equal(result.code, 69);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^AgentHub is unavailable: .+\n$/);
  assert.equal(result.stderr.trimEnd().split("\n").length, 1);

  const unusedListener = createServer();
  await new Promise<void>(resolve => unusedListener.listen(0, "127.0.0.1", resolve));
  const port = (unusedListener.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => unusedListener.close(error => error ? reject(error) : resolve()));
  await writeFile(join(home, "hub.json"), JSON.stringify({ port, machine: "local" }));
  const unreachable = await cli(["wait", "missing-job"], { home });
  assert.equal(unreachable.code, 69);
  assert.equal(unreachable.stderr.trimEnd().split("\n").length, 1);
});

test("wait reconnects after the first SSE stream drops", async t => {
  const hub = await fixture(t);
  let streamRequests = 0;
  let jobReads = 0;
  const proxy = createServer((incoming, outgoing) => {
    const target = new URL(incoming.url ?? "/", hub.url);
    if (target.pathname === "/api/sessions/stream" && streamRequests++ === 0) {
      outgoing.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      outgoing.end(": connected\n\n");
      return;
    }
    const upstream = httpRequest(target, {
      method: incoming.method,
      headers: { ...incoming.headers, host: target.host },
    }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
      if (incoming.method === "GET" && target.pathname.startsWith("/api/jobs/")) {
        jobReads++;
      }
      if (streamRequests === 2 && incoming.method === "GET" && target.pathname.startsWith("/api/jobs/")) {
        // This snapshot is still running. Completion must arrive over the reopened SSE stream.
        const job = hub.server.jobs.list()[0]!;
        const session = hub.store.sessions.get(job.sessionId!)!;
        void hub.source.control.respond(session.nativeId, session.pendingApprovals![0]!.requestId, "accept");
      }
    });
    upstream.on("error", () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); });
    incoming.pipe(upstream);
    outgoing.on("close", () => upstream.destroy());
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = (proxy.address() as { port: number }).port;
  t.after(() => new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve())));

  const result = await cli(["run", "--kind", "codex", "--cwd", process.cwd(), "--prompt", "[approval] reconnect"], {
    home: hub.home, url: `http://127.0.0.1:${proxyPort}`,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "Fake response: [approval] reconnect");
  assert.equal(streamRequests, 2);
  assert.equal(jobReads, 2);
});

test("wait-session blocks until the session leaves running, prints the last reply, and honours --until and --timeout", async t => {
  const hub = await fixture(t);
  const capabilities = { liveDelta: true, status: true, control: false };
  const meta = { sessionId: "local:codex:watched", machine: "local", kind: "codex", nativeId: "watched", status: "running" as const, capabilities };
  hub.store.upsertSession(meta);
  const waiting = cli(["wait-session", meta.sessionId], { home: hub.home });
  await new Promise(resolve => setTimeout(resolve, 500));
  hub.store.append({ sessionId: meta.sessionId, seq: 0, ts: new Date().toISOString(), type: "message", role: "assistant", text: "watched reply" });
  hub.store.upsertSession({ ...meta, status: "idle" });
  const done = await waiting;
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stderr, /^session local:codex:watched status idle$/m);
  assert.equal(done.stdout, "watched reply");

  hub.store.upsertSession({ ...meta, status: "running" });
  const timedOut = await cli(["wait-session", meta.sessionId, "--until", "error", "--timeout", "0.3"], { home: hub.home });
  assert.equal(timedOut.code, 124);
  assert.match(timedOut.stderr, /status running timed out/);

  hub.store.upsertSession({ ...meta, status: "error" });
  const failed = await cli(["wait-session", meta.sessionId], { home: hub.home });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /status error/);

  const invalid = await cli(["wait-session", meta.sessionId, "--until", "finished"], { home: hub.home });
  assert.equal(invalid.code, 2);
  const misplaced = await cli(["run", "--kind", "codex", "--cwd", ".", "--until", "idle", "--prompt", "x"], { home: hub.home });
  assert.equal(misplaced.code, 2);
});
