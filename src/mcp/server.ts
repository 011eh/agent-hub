import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { HubTools, truncate, localizeTimestamps, MAX_TEXT } from "./tools.ts";
import type { HubAggregator } from "../core/aggregator.ts";

export const mcpToolDescriptions = {
  list_sessions: "List summarized sessions and machine availability, including offline peers' lastError. Sessions are ordered by latest activity. Empty sessions are excluded unless includeEmpty is true. Narrow with query (title, directory or id), kind, status or machine.",
  get_session_tree: "Find the sessions a session started (Codex workers, subagents, forks) or its parents, and read each one's latest reply; use it to judge whether delegated work is finished. Default output is an indented text tree: one line per session (kind:nativeId, status; indent = depth, ancestors above the root) with u:/a: lines for the latest user and assistant message. Ids are usable as-is in other tools. Defaults to all descendants of rootId; format \"json\" returns structured entries with parentSessionId and depth. Use direction \"up\"/\"both\" to find parents, status [\"running\",\"waiting_approval\"] to check in-flight work before dispatching, preview 0 for ids only, tasks \"all\" for task detail.",
  get_session: "Session event pager with a de-duplicated digest by default. Pass view=raw for raw events. Returns the newest records, pages older with before=olderBefore, or moves forward with since (since=0 starts at the beginning). Long fields are marked [truncated].",
  get_resume_context: "Default first call whenever you are given a session id (pasted, copied or found via list_sessions) and asked to continue, check, review or summarize that session. Returns the session status, the latest user request, the latest assistant reply and a compact window of recent events from the latest 500 durable events. When the session delegated work, it also lists childSessions: call get_session_tree for their latest replies before judging completion. Then use dispatch with the session id to continue work. Use get_session only for details missing from this context.",
  tail_output: "Read up to 200 lines from the latest 500 durable events. Reports omitted older events and text truncation.",
  wait_for: "Wait for an observed session status. Defaults to 30 seconds, clamped to 50 seconds. Timeout returns matched:false and the current session status. Call again to keep waiting.",
  dispatch: "Queue a new agent session or a follow-up turn. Before continuing an existing session, call get_resume_context with its id to refresh context. Returns a job immediately. A job with a local parent session that finishes within dispatch.directReportMinutes is reported automatically to the parent, so polling is not required during that window. Use get_job to inspect the result or for longer jobs; see the server instructions.",
  get_job: "Read a dispatch job and its result. Reading it after a final state suppresses the automatic report to its parent. Polling is unnecessary while the automatic report window is active. Use the hub-dispatch CLI for long waits.",
  cancel_job: "Cancel a queued or running dispatch job.",
  close_session: "Release a local session's agent process or control thread, stopping its current task and cancelling queued messages. History is kept and the next message resumes it.",
};

/** Sent at initialize so clients know how dispatch and waiting fit together. */
export const mcpInstructions = [
  "AgentHub observes Codex, Claude and agy sessions on this machine and its peers, and dispatches work to the local ones.",
  "Session id given? When the user pastes or mentions a session id and asks you to continue, check or review it, call get_resume_context with that id first, not get_session.",
  "Preferred delegation path: when you hand work to Codex or Claude (a worker, a review, a parallel task or a follow-up to an existing session), use this server's dispatch. Dispatch links the child to your session, so a result that arrives within dispatch.directReportMinutes comes back to you automatically. Pick one of two modes. Non-blocking: call dispatch, continue other work and do not poll. Blocking: run node ~/.agenthub/bin/hub-dispatch.mjs run --kind <codex|claude> --cwd <dir> --tag <short task name> --prompt-file <file> in a shell, which prints finalText and exits with the job exitCode. When the parent is a Codex session, pass --parent <sessionId> to the CLI.",
  "Call dispatch with {kind, cwd, prompt, tag} for a new session or {sessionId, prompt} for a follow-up. Always set tag on a new session to a short task name (up to 40 characters): it becomes the session title in the sidebar, which otherwise shows the start of the prompt. Follow-ups to running hub-started Codex and Claude tasks use native input when settings match and no approval is pending, sharing the task's result and cancellation. Codex uses turn/steer. Claude uses stream-json input at tool boundaries and waits for all admitted messages' correlated results. Commands, settings changes and other busy sessions wait in order. A busy terminal-held session can reject dispatch. The call returns a job immediately, and new jobs get their sessionId when the agent starts. For a local parent session, a child job that reaches a final state within dispatch.directReportMinutes (30 by default) is automatically sent as a follow-up prompt to the parent. The follow-up is queued while the parent is busy. Polling is not required for jobs that finish within this window. Reading a finished job with get_job suppresses its automatic report. Longer jobs are surfaced as a web reminder. get_job returns state (queued, running, completed, failed, cancelled), finalText, error and exitCode. cancel_job stops a job. By default a follow-up to a running session is queued and delivered at the next opportunity; pass interrupt:true only when the user explicitly asks to send immediately or the message must change the work in progress, because it can interrupt the running turn. Check forwardedInput.consumed in get_job to see whether a queued follow-up was read.",
  "Codex jobs and follow-ups accept approvalPolicy and sandbox. Omit both by default. For a new session, Codex uses its own configuration unless the hub has a dispatch.codex default. Pass per-job values only when the user explicitly asks for an override. A follow-up that omits them retains the session's effective settings, including overrides, across hub restarts. To clear a prior override, explicitly pass null. Codex and Claude accept model and effort. Claude accepts permissionMode and the optional deepseek profile. Terminal-held sessions require confirmTerminal:true. Approval requests put the session in waiting_approval; a person answers them in the web UI.",
  "Waiting: MCP calls are short (wait_for waits at most 50 seconds per call). Jobs with a local parent session that finish within dispatch.directReportMinutes (30 by default) report automatically, so polling is unnecessary for those jobs. For work that may take longer, run the blocking CLI in a shell instead of looping on MCP: node ~/.agenthub/bin/hub-dispatch.mjs run --kind codex --cwd <dir> --prompt <text> (or send --session <id> --prompt <text>) blocks until the job ends, prints finalText to stdout and exits with the job exitCode; wait <jobId> waits for an existing job; wait-session <sessionId> [--until idle,waiting_approval,error] [--timeout <seconds>] waits for any session, including ones the hub did not start, and prints its last reply (exit 0 matched, 1 error, 124 timeout). Without a shell, use get_job or wait_for for jobs that exceed the report window.",
  "Reading: use list_sessions with query to find sessions. When given a session id to review progress or continue work, call get_resume_context first, including when refreshing previously read context. It returns the session summary, latest user and assistant messages, and a bounded recent event window. If this leaves a specific detail unresolved, use get_session to read the relevant events. To read one truncated event in full, call get_session with since=<seq-1>, limit=1 and maxFieldChars. Use tail_output for plain latest output.",
  "Delegated work: to judge whether a session's task is finished, or to find the sessions it started, call get_session_tree with its id after get_resume_context. A session that dispatched Codex workers or subagents is not done until its children are. get_resume_context lists childSessions when there are any.",
  "After reviewing the context, use dispatch with the session id for a follow-up.",
  "close_session with {sessionId} releases the hub's session resources, stops current work and cancels queued messages. History stays available and a later dispatch resumes the session.",
].join("\n\n");

export function createMcpServer(hub: HubAggregator, requestSignal: AbortSignal): McpServer {
  const server = new McpServer({ name: "agenthub", version: "0.1.0" }, { instructions: mcpInstructions });
  const tools = new HubTools(hub);
  const status = z.enum(["running", "idle", "waiting_approval", "error", "unknown"]);
  const respond = async (action: () => Promise<string>) => {
    try { return { content: [{ type: "text" as const, text: localizeTimestamps(await action()) }] }; }
    catch (error) { return { isError: true, content: [{ type: "text" as const, text: truncate(error instanceof Error ? error.message : "Hub request failed", MAX_TEXT) }] }; }
  };
  server.registerTool("dispatch", {
    description: mcpToolDescriptions.dispatch,
    inputSchema: {
      kind: z.enum(["codex", "claude", "agy"]).optional(), cwd: z.string().optional(), sessionId: z.string().optional(), prompt: z.string(),
      parentSessionId: z.string().optional(), tag: z.string().optional().describe("Short task name (≤40 chars). Shown as the new session's title in the sidebar; set it for every new session."), model: z.string().optional(), effort: z.string().optional(),
      approvalPolicy: z.union([z.string(), z.record(z.string(), z.unknown())]).nullable().optional().describe("Codex approval policy override. Omit by default so a new session uses the Codex config. Follow-ups retain the session's effective setting when omitted, so an override persists until changed. Pass null to clear it. Use untrusted, on-request, never, or granular with five boolean approval keys."),
      sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).nullable().optional().describe("Codex sandbox override. Omit by default so a new session uses the Codex config. Follow-ups retain the session's effective setting when omitted, so an override persists until changed. Pass null to clear it."),
      permissionMode: z.enum(["default", "acceptEdits", "plan", "bypassPermissions"]).optional(),
      profile: z.enum(["deepseek"]).nullable().optional().describe("Claude connection profile. \"deepseek\" starts the child with the DeepSeek settings file. Omit to keep the session's profile; pass null to clear it."),
      confirmTerminal: z.boolean().optional(),
      interrupt: z.boolean().optional().describe("Send immediately instead of queueing behind the target session's current turn. Follow-ups only (requires sessionId). The target session may be interrupted mid-turn, so use it only when the user explicitly asks for it or when the new message must change the work in progress. Default false: the message waits for its turn; get_job shows forwardedInput.consumed=false while it is still queued and true once the session has read it."),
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
      includeEmpty: z.boolean().optional(), query: z.string().optional(),
      offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).optional().describe("Default 20, at most 100."),
    },
  }, args => respond(() => tools.listSessions(args)));
  server.registerTool("get_session_tree", {
    description: mcpToolDescriptions.get_session_tree,
    inputSchema: {
      rootId: z.string().optional().describe("Start session (full id, kind:nativeId or native id). Omit to cover every top-level session."),
      direction: z.enum(["down", "up", "both"]).optional().describe("down = descendants (default), up = ancestor chain, both."),
      maxDepth: z.number().int().nonnegative().optional().describe("Levels walked in each direction. Default 1 (direct children, direct parent); 99 for the whole tree. +N after a session = N deeper children not shown."),
      status: z.union([z.literal("all"), z.array(status)]).optional().describe("Statuses to include. Default all; pass [\"running\",\"waiting_approval\"] for in-flight work only."),
      preview: z.number().int().min(0).max(2000).optional().describe("Max chars of the latest assistant message per session; the user message gets half. Default 150; 0 returns ids only."),
      format: z.enum(["text", "json"]).optional().describe("text (default): indented tree, one line per session plus u:/a: message lines, smallest output. json: structured entries; only json honors tasks."),
      kind: z.string().optional(), machine: z.string().optional(),
      includeRoot: z.boolean().optional().describe("Default true."),
      tasks: z.enum(["none", "running", "all"]).optional().describe("Task detail per session. Default none (running task labels only)."),
      limit: z.number().int().min(1).optional().describe("Default 50, at most 500."),
    },
  }, args => respond(() => tools.sessionTree(args)));
  server.registerTool("get_session", {
    description: mcpToolDescriptions.get_session,
    inputSchema: {
      id: z.string(), since: z.number().int().nonnegative().optional(), before: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).optional().describe("Default 30, at most 100."),
      maxFieldChars: z.number().int().min(100).optional().describe("Raise the per-field cut, at most 8000."),
      includeDetails: z.boolean().optional().describe("Add finished tasks, token usage, model details and account limits."),
      view: z.enum(["digest", "raw"]).optional().describe("Default digest removes duplicate message deltas and merges tool updates. raw returns events unchanged."),
    },
  }, ({ id, ...options }) => respond(() => tools.getSession(id, options)));
  server.registerTool("get_resume_context", {
    description: mcpToolDescriptions.get_resume_context,
    inputSchema: { id: z.string(), limit: z.number().int().min(1).max(20).default(12).describe("Recent events to include, at most 20.") },
  }, args => respond(() => tools.getResumeContext(args.id, args.limit)));
  server.registerTool("tail_output", {
    description: mcpToolDescriptions.tail_output,
    inputSchema: { id: z.string(), lines: z.number().int().min(1).default(40).describe("At most 200.") },
  }, args => respond(() => tools.tailOutput(args.id, args.lines)));
  server.registerTool("wait_for", {
    description: mcpToolDescriptions.wait_for,
    inputSchema: { id: z.string(), status, timeoutSec: z.number().min(0).default(30) },
  }, (args, extra) => respond(() => tools.waitFor(args.id, args.status, args.timeoutSec, AbortSignal.any([requestSignal, extra.signal]))));
  return server;
}
