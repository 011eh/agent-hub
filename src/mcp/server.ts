import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { HubTools, truncate, localizeTimestamps, MAX_TEXT } from "./tools.ts";
import type { HubAggregator, McpCaller } from "../core/aggregator.ts";
import { maxExcerptChars } from "../model/index.ts";

export const mcpToolDescriptions = {
  list_sessions: "Find sessions, newest first. Query matches title, directory or id. Compact mode omits cwd and healthy machines.",
  get_session_tree: "Show related sessions, statuses and latest replies. Indentation shows depth. +N counts hidden children.",
  get_session: "Page through a 15-record digest. Tool calls are one line, with output only on failure. Pass seq to expand one record. Use before=olderBefore or since=nextCursor.",
  get_resume_context: "Read status, latest messages, children and recent events. Use limit=0 for a brief summary or sinceSeq=nextCursor for updates. Optional includeTimestamps, includeToolDetails, includeReasoning, includeStatusEvents and includeNote.",
  tail_output: "Read the last lines of output from up to 500 recent events.",
  wait_for: "Wait up to 50 seconds for a status. Returns id, status, lastError and pending flags when present.",
  dispatch: "Start local work or queue a follow-up. Returns a compact job summary.",
  get_job: "Read a compact job summary and finalText, capped at 4,000 characters by default.",
  subscribe: "Get notified once when a job or session you did not dispatch finishes. Use it when the user gives you an id to follow.",
  cancel_job: "Cancel a queued or running job and return its compact state.",
  close_session: "Stop work, cancel queued messages and release local resources. History remains available for resume.",
};

/** Sent at initialize so clients know how dispatch and waiting fit together. */
export const mcpInstructions = [
  "AgentHub observes Codex, Claude and agy sessions here and on peers. Given a session id, call get_resume_context first. If work was delegated, check child replies with get_session_tree before judging completion. For missing details, use get_session, then its seq option to expand one record.",
  "Use dispatch to delegate locally. Start with {kind, prompt, tag} or follow up with {sessionId, prompt}. cwd defaults to your session's directory; pass it when the work belongs elsewhere. Give each new session a short task name as its tag. Follow-ups to busy sessions are queued for the next delivery opportunity by default. Use your judgment whether to set interrupt:true for immediate delivery, considering urgency and whether the current work should be interrupted or redirected. This may stop the current turn. Terminal-held sessions require confirmTerminal:true. A person handles waiting_approval in the web UI.",
  "Omit Codex approvalPolicy and sandbox unless the user requests an override. Follow-ups retain prior settings. Pass null to clear an override.",
  "After dispatch, continue other work without polling. Jobs finishing within dispatch.directReportMinutes (default 30) automatically report to a local parent unless its terminal is open. Reading a finished job with get_job suppresses that report. Late results appear as web reminders. To follow work another session started, call subscribe with its id. The same window then counts from the subscription.",
  "To block in a shell, run node ~/.agenthub/bin/hub-dispatch.mjs run --kind <codex|claude> --cwd <dir> --tag <name> --prompt-file <file> (Codex parents add --parent <sessionId>); its send, wait and wait-session commands handle follow-ups and status. Without a shell, use get_job or wait_for after the report window.",
].join("\n\n");

/** 来自请求元数据的调用方身份：Codex 发送其线程 id，Claude Code 只发送工具使用 id。 */
export function mcpCaller(meta: Record<string, unknown> | undefined): McpCaller {
  const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
  let turn = meta?.["x-codex-turn-metadata"];
  if (typeof turn === "string") { try { turn = JSON.parse(turn); } catch { turn = undefined; } }
  const codexThreadId = turn && typeof turn === "object" ? text((turn as Record<string, unknown>).thread_id) ?? text(meta?.threadId) : undefined;
  return { codexThreadId, claudeToolUseId: text(meta?.["claudecode/toolUseId"]) };
}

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
      kind: z.enum(["codex", "claude", "agy"]).optional(), cwd: z.string().optional().describe("Default: the calling session's directory."), sessionId: z.string().optional(), prompt: z.string(),
      parentSessionId: z.string().optional(), tag: z.string().optional().describe("Sidebar title, up to 40 characters."), model: z.string().optional(), effort: z.string().optional(),
      approvalPolicy: z.union([z.string(), z.record(z.string(), z.unknown())]).nullable().optional().describe("Codex untrusted, on-request, never or granular policy."),
      sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).nullable().optional().describe("Codex sandbox mode."),
      permissionMode: z.enum(["default", "acceptEdits", "plan", "bypassPermissions"]).optional(),
      profile: z.enum(["deepseek"]).nullable().optional().describe("Claude connection profile. Null clears it."),
      confirmTerminal: z.boolean().optional(),
      interrupt: z.boolean().optional().describe("Default false. See dispatch guidance before enabling."),
      items: z.array(z.discriminatedUnion("type", [
        z.object({ type: z.literal("image"), path: z.string() }),
        z.object({ type: z.literal("file"), path: z.string(), name: z.string(),
          excerpt: z.object({ start: z.number().int().min(1), end: z.number().int().min(1), text: z.string().max(maxExcerptChars) }).optional().describe("Send only these lines (1-based, inclusive) instead of the file.") }),
        z.object({ type: z.literal("skill"), name: z.string(), path: z.string() }),
        z.object({ type: z.literal("command"), name: z.string() }),
      ])).optional(),
    },
  }, (args, extra) => respond(() => tools.dispatch(args, mcpCaller(extra._meta))));
  server.registerTool("get_job", {
    description: mcpToolDescriptions.get_job,
    inputSchema: { id: z.string(), maxChars: z.number().int().min(100).max(MAX_TEXT - 1000).optional().describe("Maximum returned finalText length, up to 23,000.") },
  }, args => respond(() => tools.getJob(args.id, args.maxChars)));
  server.registerTool("subscribe", {
    description: mcpToolDescriptions.subscribe,
    inputSchema: { id: z.string().describe("Job id or session id."), subscriberId: z.string().optional().describe("Default: the calling session.") },
  }, (args, extra) => respond(() => tools.subscribe(args.id, args.subscriberId, mcpCaller(extra._meta))));
  server.registerTool("cancel_job", { description: mcpToolDescriptions.cancel_job, inputSchema: { id: z.string() } }, args => respond(() => tools.cancelJob(args.id)));
  server.registerTool("close_session", { description: mcpToolDescriptions.close_session, inputSchema: { sessionId: z.string() } }, args => respond(() => tools.closeSession(args.sessionId)));
  server.registerTool("list_sessions", {
    description: mcpToolDescriptions.list_sessions,
    inputSchema: {
      kind: z.string().optional(), status: status.optional(), machine: z.string().optional(),
      includeEmpty: z.boolean().optional(), query: z.string().optional(),
      compact: z.boolean().optional().describe("Default true. False restores longer titles, directories and machines."),
      includeCwd: z.boolean().optional(), includeMachines: z.boolean().optional().describe("Always include machines, even when healthy."),
      offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).optional().describe("Default 20, at most 100."),
    },
  }, args => respond(() => tools.listSessions(args)));
  server.registerTool("get_session_tree", {
    description: mcpToolDescriptions.get_session_tree,
    inputSchema: {
      rootId: z.string().optional().describe("Omit for all top-level sessions."),
      direction: z.enum(["down", "up", "both"]).optional().describe("Default down to descendants."),
      maxDepth: z.number().int().nonnegative().optional().describe("Default 1. Use 99 for the whole tree."),
      status: z.union([z.literal("all"), z.array(status)]).optional(),
      preview: z.number().int().min(0).max(2000).optional().describe("Reply characters, default 150. Prompts get half. 0 hides both."),
      format: z.enum(["text", "json"]).optional().describe("Default text. Use JSON for task details."),
      kind: z.string().optional(), machine: z.string().optional(),
      includeRoot: z.boolean().optional().describe("Default true."),
      tasks: z.enum(["none", "running", "all"]).optional().describe("Default none."),
      limit: z.number().int().min(1).optional().describe("Default 50, at most 500."),
    },
  }, args => respond(() => tools.sessionTree(args)));
  server.registerTool("get_session", {
    description: mcpToolDescriptions.get_session,
    inputSchema: {
      id: z.string(), since: z.number().int().nonnegative().optional(), before: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).optional().describe("Default 15 digest or 30 raw, maximum 100."),
      maxFieldChars: z.number().int().min(100).optional().describe("Per-field limit, up to 8000."),
      seq: z.number().int().positive().optional().describe("Expand only the record with this seq, including tool input and output."),
      includeToolDetails: z.boolean().optional().describe("Tool input and output for every record."),
      includeDetails: z.boolean().optional().describe("Add ids, timestamps, tasks, usage, model and limits."),
      includeIds: z.boolean().optional(), includeTimestamps: z.boolean().optional(),
      view: z.enum(["digest", "raw"]).optional().describe("Raw keeps individual deltas and tool updates."),
    },
  }, ({ id, ...options }) => respond(() => tools.getSession(id, options)));
  server.registerTool("get_resume_context", {
    description: mcpToolDescriptions.get_resume_context,
    inputSchema: {
      id: z.string(), limit: z.number().int().min(0).max(20).default(12), sinceSeq: z.number().int().nonnegative().optional(),
      includeTimestamps: z.boolean().optional(), includeToolDetails: z.boolean().optional().describe("Tool ids, titles, inputs and longer outputs."),
      includeReasoning: z.boolean().optional(), includeStatusEvents: z.boolean().optional(), includeNote: z.boolean().optional(),
    },
  }, ({ id, ...options }) => respond(() => tools.getResumeContext(id, options)));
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
