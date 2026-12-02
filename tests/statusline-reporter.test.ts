import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

test("statusline reporter exports a silent function and enforces a short request deadline", async () => {
  const root = await mkdtemp(join(tmpdir(), "hub-reporter-"));
  let received = "";
  const server = createServer(async (req) => {
    for await (const chunk of req) received += chunk;
    // Deliberately leave the response pending to verify the timeout.
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const runtimePath = join(root, "hub.json");
  await writeFile(runtimePath, JSON.stringify({ port }));
  const script = `const {reportStatusline}=await import(${JSON.stringify(pathToFileURL(resolve("scripts/claude-statusline-report.mjs")).href)}); await reportStatusline({session_id:"test"},{runtimePath:${JSON.stringify(runtimePath)}});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const start = performance.now();
  try {
    const code = await new Promise<number | null>(done => child.once("exit", done));
    assert.equal(code, 0);
    assert.equal(output, "");
    assert.match(received, /"session_id":"test"/);
    assert.ok(performance.now() - start < 1500);
  } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await rm(root, { recursive: true, force: true }); }
});

test("standalone statusline reporter accepts malformed stdin silently and exits quickly", async () => {
  const child = spawn(process.execPath, ["scripts/claude-statusline-report.mjs"], { windowsHide: true });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  child.stdin.end("invalid JSON");
  assert.equal(await new Promise<number | null>(done => child.once("exit", done)), 0);
  assert.equal(output, "");
});

test("imported statusline reporter exits silently when the hub is down and swallows serialization failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "hub-reporter-down-"));
  const server = createServer();
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(done => server.close(() => done()));
  const runtimePath = join(root, "hub.json");
  await writeFile(runtimePath, JSON.stringify({ port }));
  const script = `const {reportStatusline}=await import(${JSON.stringify(pathToFileURL(resolve("scripts/claude-statusline-report.mjs")).href)}); const options={runtimePath:${JSON.stringify(runtimePath)}}; await reportStatusline({session_id:"test"},options); const circular={}; circular.self=circular; await reportStatusline(circular,options);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const started = performance.now();
  try {
    assert.equal(await new Promise<number | null>(done => child.once("exit", done)), 0);
    assert.equal(output, "");
    assert.ok(performance.now() - started < 1500);
  } finally { await rm(root, { recursive: true, force: true }); }
});
