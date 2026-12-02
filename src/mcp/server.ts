import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { HubTools, truncate, MAX_TEXT } from "./tools.ts";
import type { HubAggregator } from "../core/aggregator.ts";

export const mcpToolDescriptions = {
  list_sessions: "List summarized sessions and machine availability, including offline peers' lastError. Empty sessions are excluded unless includeEmpty is true. Filter by kind, status or machine to narrow large results.",
  get_session: "Read session metadata and a bounded page of events. Continue with nextCursor. Long fields are marked [truncated].",
  tail_output: "Read up to 200 lines from the latest 500 durable events. Reports omitted older events and text truncation.",
  wait_for: "Wait for an observed session status. Defaults to 30 seconds, clamped to 50 seconds. Timeout returns matched:false and the current session status. Call again to keep waiting.",
  dispatch: "Queue a new agent session or a follow-up turn. Returns a job immediately. Wait with the hub-dispatch CLI (run/send/wait/wait-session) or by repeating get_job; see the server instructions.",
  get_job: "Read a dispatch job and its result. Use the hub-dispatch CLI for long waits.",
  cancel_job: "Cancel a queued or running dispatch job.",
  close_session: "Release a local session's agent process or control thread, stopping its current task and cancelling queued messages. History is kept and the next message resumes it.",
};

/** Sent at initialize so clients know how dispatch and waiting fit together. */
export const mcpInstructions = [
  "AgentHub observes Codex, Claude and agy sessions on this machine and its peers, and dispatches work to the local ones.",
  "Dispatch: call dispatch with {kind, cwd, prompt} for a new session or {sessionId, prompt} for a follow-up. Follow-ups wait in order while the session is busy, and a busy terminal-held session can reject dispatch. The call returns a job immediately, and new jobs get their sessionId when the agent starts. get_job returns state (queued, running, completed, failed, cancelled), finalText, error and exitCode; cancel_job stops a job.",
  "Codex jobs and follow-ups accept approvalPolicy and sandbox (workspace-write with on-request is the guarded pair). Codex and Claude accept model and effort. Claude accepts permissionMode. Omitted follow-up fields retain effective settings across hub restarts. Terminal-held sessions require confirmTerminal:true. Approval requests put the session in waiting_approval; a person answers them in the web UI.",
  "Waiting: MCP calls are short (wait_for waits at most 50 seconds per call). For work that takes minutes, run the blocking CLI in a shell instead of looping on MCP: node ~/.agenthub/bin/hub-dispatch.mjs run --kind codex --cwd <dir> --prompt <text> (or send --session <id> --prompt <text>) blocks until the job ends, prints finalText to stdout and exits with the job exitCode; wait <jobId> waits for an existing job; wait-session <sessionId> [--until idle,waiting_approval,error] [--timeout <seconds>] waits for any session, including ones the hub did not start, and prints its last reply (exit 0 matched, 1 error, 124 timeout). Without a shell, repeat get_job or wait_for until the state is final.",
  "Reading: list_sessions to find sessions, get_session for paged events, tail_output for the latest output.",
  "close_session with {sessionId} releases the hub's session resources, stops current work and cancels queued messages. History stays available and a later dispatch resumes the session.",
].join("\n\n");

export function createMcpServer(hub: HubAggregator, requestSignal: AbortSignal): McpServer {
  const server = new McpServer({ name: "agenthub", version: "0.1.0" }, { instructions: mcpInstructions });
  const tools = new HubTools(hub);
  const status = z.enum(["running", "idle", "waiting_approval", "error", "unknown"]);
  const respond = async (action: () => Promise<string>) => {
    try { return { content: [{ type: "text" as const, text: await action() }] }; }
    catch (error) { return { isError: true, content: [{ type: "text" as const, text: truncate(error instanceof Error ? error.message : "Hub request failed", MAX_TEXT) }] }; }
  };
  server.registerTool("dispatch", {
    description: mcpToolDescriptions.dispatch,
    inputSchema: {
      kind: z.enum(["codex", "claude", "agy"]).optional(), cwd: z.string().optional(), sessionId: z.string().optional(), prompt: z.string(),
      parentSessionId: z.string().optional(), tag: z.string().optional(), model: z.string().optional(), effort: z.string().optional(),
      approvalPolicy: z.union([z.string(), z.record(z.string(), z.unknown())]).optional().describe("Codex approval policy for new jobs and follow-ups. Use untrusted, on-request, never, or granular with five boolean approval keys."),
      sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
      permissionMode: z.enum(["default", "acceptEdits", "plan", "bypassPermissions"]).optional(),
      confirmTerminal: z.boolean().optional(),
      items: z.array(z.discriminatedUnion("type", [
        z.object({ type: z.literal("image"), path: z.string() }),
        z.object({ type: z.literal("file"), path: z.string(), name: z.string() }),
        z.object({ type: z.literal("skill"), name: z.string(), path: z.string() }),
        z.object({ type: z.literal("command"), name: z.string() }),
      ])).optional(),
    },
  }, args => respond(() => tools.dispatch(args)));
  server.registerTool("get_job", { description: mcpToolDescriptions.get_job, inputSchema: { id: z.string() } }, args => respond(() => tools.getJob(args.id)));
  server.registerTool("cancel_job", { description: mcpToolDescriptions.cancel_job, inputSchema: { id: z.string() } }, args => respond(() => tools.cancelJob(args.id)));
  server.registerTool("close_session", { description: mcpToolDescriptions.close_session, inputSchema: { sessionId: z.string() } }, args => respond(() => tools.closeSession(args.sessionId)));
  server.registerTool("list_sessions", {
    description: mcpToolDescriptions.list_sessions,
    inputSchema: {
      kind: z.string().optional(), status: status.optional(), machine: z.string().optional(),
      includeEmpty: z.boolean().optional(),
      offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(100).optional(),
    },
  }, args => respond(() => tools.listSessions(args)));
  server.registerTool("get_session", {
    description: mcpToolDescriptions.get_session,
    inputSchema: { id: z.string(), since: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(100).optional() },
  }, args => respond(() => tools.getSession(args.id, args.since, args.limit)));
  server.registerTool("tail_output", {
    description: mcpToolDescriptions.tail_output,
    inputSchema: { id: z.string(), lines: z.number().int().min(1).max(200).default(40) },
  }, args => respond(() => tools.tailOutput(args.id, args.lines)));
  server.registerTool("wait_for", {
    description: mcpToolDescriptions.wait_for,
    inputSchema: { id: z.string(), status, timeoutSec: z.number().min(0).default(30) },
  }, (args, extra) => respond(() => tools.waitFor(args.id, args.status, args.timeoutSec, AbortSignal.any([requestSignal, extra.signal]))));
  return server;
}
