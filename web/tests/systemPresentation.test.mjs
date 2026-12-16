import { test } from "node:test";
import assert from "node:assert/strict";
import { groupMcpHandshakes, groupRepeatedLogs, isUnsupportedMcpProbe, lowQuotaNotices, normalizeMcpProbeLog, recentFailedJobs, sortAndFilterSystemJobs, visibleMcpActivity } from "../src/systemPresentation.ts";

test("system jobs keep active work above recent results and filter by state and resolved directory", () => {
  const jobs = [
    { id: "finished-new", state: "completed", createdAt: "2026-12-05T12:00:00Z", sessionId: "local:codex:a" },
    { id: "queued", state: "queued", createdAt: "2026-12-05T10:00:00Z", sessionId: "local:codex:a" },
    { id: "running", state: "running", createdAt: "2026-12-05T09:00:00Z", cwd: "D:/other" },
    { id: "finished-old", state: "failed", createdAt: "2026-12-05T08:00:00Z", cwd: "D:/work" },
  ];
  const directories = new Map([["local:codex:a", "D:/work"]]);
  assert.deepEqual(sortAndFilterSystemJobs(jobs, "", "", directories).map(job => job.id), ["running", "queued", "finished-new", "finished-old"]);
  assert.deepEqual(sortAndFilterSystemJobs(jobs, "", "D:/work", directories).map(job => job.id), ["queued", "finished-new", "finished-old"]);
  assert.deepEqual(sortAndFilterSystemJobs(jobs, "failed", "", directories).map(job => job.id), ["finished-old"]);
});

test("MCP handshakes group per client, while tool calls, failures and unsupported probes remain visible", () => {
  const calls = [
    { id: 1, time: "2026-12-05T10:00:00Z", method: "initialize", client: "claude-code/2.1 (sdk-cli)", durationMs: 1, ok: true, responseBytes: 1 },
    { id: 2, time: "2026-12-05T10:00:01Z", method: "notifications/initialized", client: "claude-code/2.1", durationMs: 1, ok: true, responseBytes: 0 },
    { id: 3, time: "2026-12-05T10:00:02Z", method: "tools/list", client: "claude-code/2.1", durationMs: 1, ok: true, responseBytes: 1 },
    { id: 4, time: "2026-12-05T10:00:03Z", method: "tools/call", tool: "list_sessions", durationMs: 1, ok: true, responseBytes: 1 },
    { id: 5, time: "2026-12-05T10:00:04Z", method: "server/discover", client: "claude-code/2.1 (sdk-cli)", durationMs: 1, ok: false, error: "HTTP 400", responseBytes: 671 },
  ];
  const groups = groupMcpHandshakes(calls);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].client, "claude-code/2.1");
  assert.deepEqual(groups[0].calls.map(call => call.method), ["initialize", "notifications/initialized", "tools/list"]);
  assert.deepEqual(visibleMcpActivity(calls).map(call => call.id), [4, 5]);
  assert.equal(isUnsupportedMcpProbe(calls[4]), true);
  assert.equal(isUnsupportedMcpProbe({ ...calls[4], error: "HTTP 500" }), false);
  const oldLog = { time: calls[4].time, level: "error", component: "mcp", message: "server/discover · error: HTTP 400 · 3ms" };
  assert.deepEqual(normalizeMcpProbeLog(oldLog), { ...oldLog, level: "info", message: "server/discover · unsupported · 3ms" });
});

test("repeated log entries group in sequence and status warnings include only quotas below twenty percent", () => {
  const logs = [
    { time: "2026-12-05T10:00:00Z", level: "info", component: "mcp", message: "ready" },
    { time: "2026-12-05T10:00:01Z", level: "info", component: "mcp", message: "ready" },
    { time: "2026-12-05T10:00:02Z", level: "warn", component: "http", message: "slow" },
    { time: "2026-12-05T10:00:03Z", level: "info", component: "mcp", message: "ready" },
  ];
  assert.deepEqual(groupRepeatedLogs(logs).map(group => group.entries.length), [2, 1, 1]);
  const health = { limits: [
    { machine: "local", kind: "codex", primary: { usedPercent: 81, windowMinutes: 300 }, secondary: { usedPercent: 80, windowMinutes: 10080 } },
    { machine: "peer", kind: "claude", primary: { usedPercent: 80.1, windowMinutes: 300 } },
  ] };
  assert.deepEqual(lowQuotaNotices(health).map(notice => [notice.machine, notice.windowMinutes]), [["local", 300], ["peer", 300]]);
});

test("recent failed jobs are newest first and bounded", () => {
  const jobs = ["a", "b", "c", "d"].map((id, index) => ({ id, state: "failed", createdAt: `2026-12-05T0${index}:00:00Z`, endedAt: `2026-12-05T0${index}:01:00Z` }));
  assert.deepEqual(recentFailedJobs(jobs, 2).map(job => job.id), ["d", "c"]);
});
