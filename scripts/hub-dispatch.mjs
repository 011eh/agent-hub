import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// These scripts also run as standalone copies in the runtime bin directory.
function readEnv(name) {
  return process.env[`AGENTHUB_${name}`] ?? process.env[`WHEELHOUSE_${name}`] ?? process.env[`AGENT_HUB_${name}`];
}
function agenthubHome() {
  const override = readEnv("HOME");
  if (override !== undefined) return override;
  const home = join(homedir(), ".agenthub");
  return [home, join(homedir(), ".wheelhouse"), join(homedir(), ".agent-hub")].find(existsSync) ?? home;
}


const terminalStates = new Set(["completed", "failed", "cancelled"]);
const valueOptions = new Set(["kind", "cwd", "session", "parent", "tag", "model", "effort", "approval", "sandbox", "permission-mode", "prompt", "prompt-file", "until", "timeout"]);

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

class HubUnavailable extends CliError {
  constructor(message) {
    super(`AgentHub is unavailable: ${message}`, 69);
  }
}

function parseArgs(args) {
  const values = new Map();
  const flags = new Set();
  let stdinPrompt = false;

  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "-") {
      if (stdinPrompt) throw new CliError("Prompt source was specified more than once", 2);
      stdinPrompt = true;
      continue;
    }
    if (!argument.startsWith("--")) throw new CliError(`Unexpected argument: ${argument}`, 2);

    const equals = argument.indexOf("=");
    const name = argument.slice(2, equals === -1 ? undefined : equals);
    if (name === "no-wait" || name === "no-parent" || name === "guarded" || name === "confirm-terminal" || name === "interrupt") {
      if (equals !== -1 || flags.has(name)) throw new CliError(`Invalid or repeated option: --${name}`, 2);
      flags.add(name);
      continue;
    }
    if (!valueOptions.has(name)) throw new CliError(`Unknown option: --${name}`, 2);
    if (values.has(name)) throw new CliError(`Repeated option: --${name}`, 2);
    const value = equals === -1 ? args[++index] : argument.slice(equals + 1);
    if (value === undefined) throw new CliError(`Missing value for --${name}`, 2);
    values.set(name, value);
  }

  const promptSources = [values.has("prompt"), values.has("prompt-file"), stdinPrompt].filter(Boolean).length;
  if (promptSources > 1) throw new CliError("Choose only one of --prompt, --prompt-file, or -", 2);
  return { values, flags, stdinPrompt };
}

async function readPrompt(parsed) {
  if (parsed.values.has("prompt")) return parsed.values.get("prompt");
  if (parsed.values.has("prompt-file")) return readFile(parsed.values.get("prompt-file"), "utf8");
  if (parsed.stdinPrompt) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  }
  throw new CliError("A prompt is required through --prompt, --prompt-file, or -", 2);
}

function requiredOption(parsed, name) {
  const value = parsed.values.get(name);
  if (typeof value !== "string" || value.trim().length === 0) throw new CliError(`--${name} is required`, 2);
  return value;
}

async function loadHub() {
  const home = agenthubHome();
  let runtime;
  try {
    runtime = JSON.parse(await readFile(join(home, "hub.json"), "utf8"));
  } catch (error) {
    if (!readEnv("URL")) throw new HubUnavailable(error instanceof Error ? error.message : String(error));
  }

  let baseUrl;
  if (readEnv("URL")) {
    try {
      const parsed = new URL(readEnv("URL"));
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("URL must use HTTP or HTTPS");
      baseUrl = parsed.origin;
    } catch (error) {
      throw new HubUnavailable(error instanceof Error ? error.message : String(error));
    }
  } else if (Number.isInteger(runtime?.port) && runtime.port > 0 && runtime.port <= 65535) {
    baseUrl = `http://127.0.0.1:${runtime.port}`;
  } else {
    throw new HubUnavailable("hub.json has no valid port");
  }

  return { baseUrl, machine: typeof runtime?.machine === "string" ? runtime.machine : undefined };
}

function endpoint(hub, path) {
  return `${hub.baseUrl}${path}`;
}

async function request(hub, path, options = {}) {
  let response;
  try {
    response = await fetch(endpoint(hub, path), options);
  } catch (error) {
    throw new HubUnavailable(error instanceof Error ? error.message : String(error));
  }

  let body;
  let text;
  try { text = await response.text(); }
  catch (error) { throw new HubUnavailable(error instanceof Error ? error.message : String(error)); }
  try { body = JSON.parse(text); }
  catch { if (response.ok) throw new CliError("Hub returned invalid JSON"); }
  if (!response.ok) {
    const reason = body && typeof body.error === "string" ? body.error : `HTTP ${response.status}`;
    throw new CliError(reason);
  }
  return body;
}

function jobPath(jobId) {
  return `/api/jobs/${encodeURIComponent(jobId)}`;
}

async function getJob(hub, jobId) {
  return request(hub, jobPath(jobId));
}

function isTerminal(job) {
  return job && terminalStates.has(job.state);
}

async function readJobFrames(body, jobId) {
  return readFrames(body, "job", job => job?.id === jobId && isTerminal(job), "Hub sent an invalid job event");
}

/** Reads SSE frames of one event type until accept returns true for a parsed frame; undefined when the stream ends. */
async function readFrames(body, type, accept, invalidMessage) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return undefined;
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (!block.split("\n").some(line => line === `event: ${type}`)) continue;
        const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        let frame;
        try { frame = JSON.parse(data); }
        catch { throw new CliError(invalidMessage); }
        if (accept(frame)) return frame;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const reconnectDelay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function waitForJob(hub, jobId) {
  return waitOnStream(hub, () => getJob(hub, jobId), isTerminal, body => readJobFrames(body, jobId));
}

const sessionStatuses = ["running", "idle", "waiting_approval", "error", "unknown"];

/**
 * Follows the session stream until the session reaches one of the statuses; resolves undefined at the deadline.
 * The stream is subscribed before each snapshot, so frames cover the gap; drops reconnect after a short delay.
 */
async function waitForSession(hub, sessionId, statuses, deadline) {
  const matches = meta => meta?.sessionId === sessionId && statuses.has(meta.status);
  const read = body => readFrames(body, "session", matches, "Hub sent an invalid session event");
  const signal = deadline === undefined ? undefined : AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  return waitOnStream(hub, () => request(hub, `/api/sessions/${encodeURIComponent(sessionId)}`), matches, read, signal);
}

/** Resolves undefined once signal aborts; the open stream is closed so the process can exit. */
async function waitOnStream(hub, snapshot, done, read, signal) {
  while (!signal?.aborted) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      let response;
      try {
        response = await fetch(endpoint(hub, "/api/sessions/stream"), {
          headers: { accept: "text/event-stream" }, signal: controller.signal,
        });
      } catch { /* Re-check the job after a failed connection as well as a stream drop. */ }

      if (response) {
        if (!response.ok) throw new CliError(`Cannot open job stream: HTTP ${response.status}`);
        if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
          throw new CliError("Hub did not return an SSE stream");
        }
        // The stream is subscribed before the snapshot, so later frames cover the remaining gap.
        const current = await snapshot();
        if (done(current)) {
          // Close the unread body before the abort below; aborting an unread socket can crash Node at exit on Windows.
          await response.body.cancel().catch(() => {});
          return current;
        }

        try {
          const frame = await read(response.body);
          if (frame) return frame;
        } catch (error) {
          if (error instanceof CliError) throw error;
        }
      } else {
        const current = await snapshot();
        if (done(current)) return current;
      }
    } finally { signal?.removeEventListener("abort", stop); controller.abort(); }

    if (!signal?.aborted) await reconnectDelay(250);
  }
  return undefined;
}

function printJobStatus(job) {
  process.stderr.write(`job ${job.id} session ${job.sessionId ?? "-"} state ${job.state}\n`);
}

function finishJob(job) {
  printJobStatus(job);
  if (typeof job.finalText === "string") process.stdout.write(job.finalText);
  return Number.isInteger(job.exitCode) ? job.exitCode : 1;
}

function parentSessionId(parsed, hub) {
  if (parsed.flags.has("no-parent")) {
    if (parsed.values.has("parent")) throw new CliError("--parent and --no-parent cannot be used together", 2);
    return undefined;
  }
  if (parsed.values.has("parent")) return requiredOption(parsed, "parent");
  const claudeSessionId = process.env.CLAUDE_CODE_SESSION_ID;
  return hub.machine && claudeSessionId ? `${hub.machine}:claude:${claudeSessionId}` : undefined;
}

function approvalPolicy(value) {
  if (value === "ask-rules") return { granular: { sandbox_approval: false, rules: true, mcp_elicitations: true, request_permissions: false, skill_approval: false } };
  if (["never", "on-request", "untrusted"].includes(value)) return value;
  try { return JSON.parse(value); }
  catch { throw new CliError("--approval must be never, on-request, untrusted, ask-rules, or granular JSON", 2); }
}

async function runCommand(command, parsed) {
  const prompt = await readPrompt(parsed);
  if (!prompt.trim()) throw new CliError("Prompt must not be empty", 2);
  const hub = await loadHub();
  const body = command === "run"
    ? { kind: requiredOption(parsed, "kind"), cwd: resolve(requiredOption(parsed, "cwd")), prompt }
    : { sessionId: requiredOption(parsed, "session"), prompt };
  if (command === "run" && !["codex", "claude", "agy"].includes(body.kind)) throw new CliError("--kind must be codex, claude, or agy", 2);
  if (parsed.flags.has("guarded")) {
    if (body.kind !== "codex") throw new CliError("--guarded requires --kind codex", 2);
    body.sandbox = "workspace-write";
    body.approvalPolicy = "on-request";
  }
  if (parsed.values.has("approval")) {
    if (command === "run" && body.kind !== "codex") throw new CliError("--approval requires --kind codex", 2);
    body.approvalPolicy = approvalPolicy(requiredOption(parsed, "approval"));
  }
  if (parsed.values.has("sandbox")) {
    if (command === "run" && body.kind !== "codex") throw new CliError("--sandbox requires --kind codex", 2);
    const sandbox = requiredOption(parsed, "sandbox");
    if (!["read-only", "workspace-write", "danger-full-access"].includes(sandbox)) throw new CliError("--sandbox must be read-only, workspace-write, or danger-full-access", 2);
    body.sandbox = sandbox;
  }

  const parent = parentSessionId(parsed, hub);
  if (parent) body.parentSessionId = parent;
  for (const name of ["tag", "model", "effort"]) {
    if (parsed.values.has(name)) body[name] = requiredOption(parsed, name);
  }
  if (parsed.values.has("permission-mode")) body.permissionMode = requiredOption(parsed, "permission-mode");
  if (parsed.flags.has("confirm-terminal")) body.confirmTerminal = true;
  if (parsed.flags.has("interrupt")) {
    if (command === "run") throw new CliError("--interrupt requires send (a follow-up to an existing session)", 2);
    body.interrupt = true;
  }

  const job = await request(hub, "/api/jobs", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (parsed.flags.has("no-wait")) {
    process.stdout.write(`${JSON.stringify(job, null, 2)}\n`);
    return 0;
  }
  return finishJob(await waitForJob(hub, job.id));
}

/** The text of the newest assistant message among the latest events, or undefined. */
async function lastReply(hub, sessionId) {
  const page = await request(hub, `/api/sessions/${encodeURIComponent(sessionId)}/events?tail=1&limit=300`);
  const items = Array.isArray(page?.items) ? page.items : [];
  return items.findLast(event => event?.type === "message" && event.role === "assistant" && typeof event.text === "string")?.text;
}

async function waitSessionCommand(args) {
  const sessionId = args[0];
  if (!sessionId || sessionId.startsWith("-")) throw new CliError("wait-session requires a session ID", 2);
  const parsed = parseArgs(args.slice(1));
  for (const name of parsed.values.keys()) if (!["until", "timeout"].includes(name)) throw new CliError(`Option --${name} is not valid for wait-session`, 2);
  if (parsed.flags.size || parsed.stdinPrompt) throw new CliError("wait-session accepts only --until and --timeout", 2);
  const statuses = new Set((parsed.values.get("until") ?? "idle,waiting_approval,error").split(",").map(value => value.trim()).filter(Boolean));
  if (!statuses.size || [...statuses].some(status => !sessionStatuses.includes(status))) throw new CliError(`--until must list statuses from ${sessionStatuses.join(", ")}`, 2);
  let deadline;
  if (parsed.values.has("timeout")) {
    const seconds = Number(parsed.values.get("timeout"));
    if (!Number.isFinite(seconds) || seconds < 0) throw new CliError("--timeout must be a nonnegative number of seconds", 2);
    deadline = Date.now() + seconds * 1000;
  }
  const hub = await loadHub();
  const meta = await waitForSession(hub, sessionId, statuses, deadline);
  if (!meta) {
    const current = await request(hub, `/api/sessions/${encodeURIComponent(sessionId)}`);
    process.stderr.write(`session ${sessionId} status ${current?.status ?? "unknown"} timed out\n`);
    return 124;
  }
  process.stderr.write(`session ${sessionId} status ${meta.status}\n`);
  const reply = await lastReply(hub, sessionId);
  if (reply) process.stdout.write(reply);
  return meta.status === "error" ? 1 : 0;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "wait-session") return waitSessionCommand(args);
  if (!["run", "send", "wait", "cancel"].includes(command)) throw new CliError("Usage: hub-dispatch.mjs <run|send|wait|wait-session|cancel> ... (send --interrupt sends immediately)", 2);
  if (command === "wait" || command === "cancel") {
    if (args.length !== 1 || args[0].startsWith("-")) throw new CliError(`${command} requires exactly one job ID`, 2);
    const hub = await loadHub();
    const jobId = args[0];
    if (command === "cancel") {
      const job = await request(hub, `${jobPath(jobId)}/cancel`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      });
      return finishJob(job);
    }
    return finishJob(await waitForJob(hub, jobId));
  }

  const parsed = parseArgs(args);
  const allowed = command === "run"
    ? new Set(["kind", "cwd", "parent", "tag", "model", "effort", "approval", "sandbox", "permission-mode", "prompt", "prompt-file"])
    : new Set(["session", "parent", "tag", "model", "effort", "approval", "sandbox", "permission-mode", "prompt", "prompt-file"]);
  for (const name of parsed.values.keys()) if (!allowed.has(name)) throw new CliError(`Option --${name} is not valid for ${command}`, 2);
  if (command !== "run" && parsed.flags.has("guarded")) throw new CliError(`Option --guarded is not valid for ${command}`, 2);
  return runCommand(command, parsed);
}

try {
  process.exitCode = await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message.replace(/[\r\n]+/g, " ")}\n`);
  process.exitCode = error instanceof CliError ? error.exitCode : 1;
}
