# AgentHub design (v1)

Read docs/HANDOFF.zh.md for requirements and verified facts. This file fixes the extension points so more agent kinds (Gemini CLI, Antigravity, ...) can be added later by adding one directory.

## Roles
- Backend (src/ except src/web, tests, MCP): implemented by Codex.
- Frontend (web/, React + Vite SPA): implemented by Claude. It depends ONLY on the shared types in src/model/ and the HTTP/SSE API.

## Rule: sources are adapters
Every agent kind is an `AgentSource` under `src/sources/<kind>/`. Core modules (store, http, sse, mcp, lan proxy) must not import anything from `src/sources/*` except through the registry (`src/sources/index.ts`) and the `AgentSource` interface.

```ts
interface AgentSource {
  kind: string;                         // "claude" | "codex" | later others
  capabilities: SourceCapabilities;
  start(emit: (e: HubEvent) => void): Promise<void>;
  stop(): Promise<void>;
  listSessions(): Promise<SessionMeta[]>;
  readEvents(nativeSessionId: string, since?: Cursor, limit?: number): Promise<Page<HubEvent>>;
}
interface SourceCapabilities {
  liveDelta: boolean;   // token-level streaming available
  status: boolean;      // reliable live status
  control: boolean;     // per session: true while the hub can control it (docs/DISPATCH.md)
}
```

## Session identity
`sessionId = "<machine>:<kind>:<nativeId>"`. machine = configured machine name (default: hostname). Never parse nativeId in core.

Delegated sessions use the exact links recorded one JSON object per line in the configured `sessionLinksPath` file. Each object has `parent` and `child` references with `kind` and `nativeId` fields. The default is `%USERPROFILE%\\.agenthub\\session-links.jsonl`. The hub reads the file at startup and follows complete appended lines. Missing files, duplicate links, malformed records and an incomplete last line are tolerated. A link is the only source of parentage. The hub never infers delegation from timing, cwd or text. A local child exposes `parentSessionId` in its session metadata and peers pass that field through unchanged.

```json
{"ts":"2026-11-28T06:27:13.274Z","parent":{"kind":"claude","nativeId":"cd0e5344-..."},"child":{"kind":"codex","nativeId":"01a220d6-..."},"cwd":"C:\\work\\project","tag":"linktest"}
```

The core link reader is independent of all source adapters. It polls for appends every second and retains pending links regardless of session discovery order. Unknown parents do not create synthetic sessions. The most recently recorded valid parent for a child wins and self-links or cycles are ignored. Parent metadata is held in memory and is never restored from the session database, so an old database cannot establish an unrecorded relationship. HTTP, metadata SSE and MCP share the same enriched session metadata.

## Unified status
`"running" | "idle" | "waiting_approval" | "error" | "unknown"`. Each source maps its native states (e.g. Codex notLoaded -> unknown, systemError -> error).

Session metadata exposes `empty`. It stays true until a real user prompt, assistant message, reasoning item or tool call has been recorded. Hooks that only describe lifecycle, metadata, injected context and local slash commands do not establish content. Sources compute this during lazy discovery independently of event cursor checkpoints and publish the transition through metadata SSE. MCP `list_sessions` excludes empty sessions unless `includeEmpty` is true. Direct session lookup remains available.

## MCP

The hub serves `/mcp` on its loopback listener using the SDK `StreamableHTTPServerTransport`. Every POST creates a fresh `McpServer` and transport with `sessionIdGenerator: undefined` and JSON responses enabled. GET and DELETE return 405 with `Allow: POST`. The LAN listener returns 404 for `/mcp`, including authenticated requests.

The four read-only tools share the HTTP API's in-process store and peer aggregator. `list_sessions` supports kind, status and machine filters, offset/limit paging, and machine online state with an offline `lastError`. `get_session` pages events using `since` and `nextCursor` with at most 100 events per call. `tail_output` reads up to 200 lines from the latest 500 durable events. Serialized tool text is capped at 24,000 characters and clipped fields carry `[truncated]`. Session pages preserve advancing cursors. A machine list that exceeds its response budget reports `machinesTruncated`.

`wait_for` polls current session metadata, defaults to 30 seconds, and clamps `timeoutSec` to 50 seconds. A timeout returns `matched:false`, `timedOut:true` and the session's current status. Callers must call again to keep waiting. HTTP disconnects abort the wait, release its delay, and cancel an in-flight peer metadata request. Response close disposes the per-request server and transport.

All local routes, including static assets, API, SSE and MCP, require a loopback `Host` with the actual bound port. Supplied origins must match an HTTP loopback origin at that port or an exact configured `allowedOrigins` entry. Requests without an origin are accepted. The optional string array defaults to empty and can allow the Vite dev origin, with its proxy rewriting `Host` to the hub. Rejected headers receive plain text 403 responses. LAN requests keep Bearer/query-token authentication and accept supplied origins only for that listener's own HTTP origin. Cross-machine MCP results use authenticated peer HTTP aggregation.

## LAN peers and SSE

Both SSE endpoints flush response headers and send an opening comment immediately after request validation, before history replay or peer requests. Idle streams send heartbeat comments every 15 seconds.

A successful REST response, SSE connection or SSE activity marks a peer online. A failed REST request marks it offline and retains cached sessions. When an SSE connection fails, the peer manager checks authenticated `/api/health` before updating availability. Stream retries use their own exponential backoff, so stream failures cannot defer REST polling. The hub polls local peer sessions every 10 seconds and refreshes them when aggregated sessions or machines are requested. A peer with working REST remains online and its sessions keep updating while streaming is unavailable.

Peer REST requests time out after 5 seconds. Each offline peer carries `error` (raw, redacted text) and `errorCategory` (`timeout`, `refused`, `unauthorized` or `bad_response`) in `MachineMeta`. The Status tab shows only the localized category and keeps the raw text in the tooltip. It shows "last success <relative time>" or, before the first success, only "no successful connection yet". A peer with `"enabled": false` is neither polled nor streamed and is reported with `disabled: true` and no error; the UI shows it as Disabled rather than offline.

## Configuration and runtime settings

The hub reads `AGENTHUB_CONFIG` or `./agenthub.config.json`. `AGENTHUB_MACHINE`, `AGENTHUB_PORT`, `AGENTHUB_DATABASE`, `AGENTHUB_RING_SIZE`, `AGENTHUB_FAKE`, `AGENTHUB_SOURCES`, `AGENTHUB_PEERS`, `AGENTHUB_WEB_ROOT`, `AGENTHUB_LAN_LISTEN` and `AGENTHUB_LAN_TOKEN` override the matching fields. `validateConfig` reports each problem with its field path.

Environment overrides use `AGENTHUB_*`, then `WHEELHOUSE_*`, then `AGENT_HUB_*`. The first defined value wins, including an empty string. Without a home override, the first existing directory among `~/.agenthub`, `~/.wheelhouse` and `~/.agent-hub` is used, defaulting to `~/.agenthub` when none exists. The override report records the variable actually used. Config lookup tries `agenthub.config.json`, `wheelhouse.config.json` and `agent-hub.config.json` in that order and warns when a legacy file is loaded.

| Field | Default | Rule | Applied |
|-------|---------|------|---------|
| `machineLabel` | none | single line, at most 100 characters | live |
| `machineColor`, `machineIcon` | neutral, desktop | preset or `#rrggbb` (the settings view reports an unset color as empty, meaning auto); icon is a built-in name or up to 4 graphemes of single-line text | live |
| `peers[]` add / delete | | name unique, no colon, not this machine; http(s) URL without credentials; nonempty token | live |
| `peers[].label`, `.color`, `.icon`, `.url`, `.token`, `.enabled` | label none, deterministic color, server, enabled `true` | label single line up to 100 characters; color preset or `#rrggbb`; icon is a built-in name or up to 4 graphemes of single-line text; URL as above | live |
| `directoryFilters.collapse` / `.hide` | `[]` | glob strings | live |
| `contextWindows` | `{}` | model key to positive integer tokens | live, at the next usage report |
| `codexStalledMinutes` | 10 | integer 1..1440 | live |
| `recentWindowHours` | 24 | integer 1..720, Recent filter and Active directory zone | live |
| `olderAfterDays` | 7 | integer 1..365, age threshold for the Older directories bucket | live |
| `directorySessionLimit` | 3 | integer 1..50, number of sessions shown before the sidebar offers more | live |
| `collapseInactiveDirectories` | true | boolean, collapse directories in the Other zone by default | live |
| `ringSize` | 1000 | positive integer | restart |
| `logRetention` | 1000 | integer 1..1000000, entries in the system log ring | restart |
| `mcpCallRetention` | 20000 | integer 1..10000000, AgentHub MCP calls tracked for per-session usage | restart |
| `port`, `database`, `lan`, `sources`, `webRoot` | | | restart |

`GET /api/system/settings` returns `{ path, writable, editable, readOnly, peers, envOverrides, restartRequired }`. The LAN token appears only as `readOnly.lan.tokenSet`; each entry of `peers` is `{ name, label, color, icon, url, tokenSet, enabled, envOverridden }` with a redacted URL. No response, SSE frame, log line or error message contains a token. `PUT /api/system/settings` accepts only the live fields above. `peers` is a list of changes, applied in order: `{ _action: "add", name, url, token, label?, color?, icon? }` adds a peer; `{ _action: "delete", name }` removes it from the file (sessions already stored in the database stay); `{ name, label?, color?, icon?, url?, token?, enabled? }` edits an existing peer. The token is write-only: an empty or missing token keeps the stored one. A peer cannot be renamed because its name is part of session IDs; delete and add it instead. Field errors use `peers.<name>.name`, `.url`, `.token`, `.label`, `.color` and `.icon`. Both routes exist only on the loopback listener and return 403 on the LAN listener. Peers are read-only while `AGENTHUB_PEERS` is set.

`POST /api/system/peers/test` with `{ url, token?, name? }` requests `<url>/api/health` with a 5-second timeout and returns `{ ok, category, raw? }`, where `category` is `ok`, `timeout`, `refused`, `unauthorized` or `bad_response` and `raw` is a redacted reason. An empty token with the name of a configured peer uses that peer's stored token on the server. The route serves only loopback clients of the local listener; the LAN listener returns 404.

Peer changes apply without a restart: added peers are polled at once and followed by open metadata and event streams; a new URL or token, or disabling, aborts the peer's streams and reconnects (or stops) them; deleted peers stop being polled and followed, and local metadata streams receive `machine_removed` `{ name }` next to the updated `machine` frames.

Top-level `contextWindows` and `codexStalledMinutes` take precedence over `sources.claude.contextWindows` and `sources.codex.stalledMinutes` at startup and during live saves. Their defaults (`{}` and 10 minutes) also apply when the top-level fields are absent. The Settings view reports these effective values. Claude's reported statusline window continues to take precedence over the configured context window map.

A PUT reads the configuration file, changes only the submitted fields and keeps every other key and value, including tokens and unknown keys. An empty label removes the key. The merged file plus the current environment must pass `validateConfig`. Otherwise the response is 400 `{ error, fields }` with messages keyed by field path and nothing is written. A valid result is written to a temporary file and renamed over the configuration file. The previous file is first copied to a separate temporary backup, then renamed over `<config>.bak` after the copy succeeds. A failed backup copy preserves the existing backup and configuration file, and temporary files are cleaned up. A missing configuration file is created. Saves are serialized. The hub then updates its running configuration, peer labels and the aggregator's local label, passes `contextWindows` and `codexStalledMinutes` to sources through `AgentSource.configure`, and sends `machine` and `settings` frames on local metadata streams. `/api/health` on the loopback listener includes `directoryFilters`, `recentWindowHours`, `olderAfterDays`, `directorySessionLimit` and `collapseInactiveDirectories`. The web client applies `settings` frames to the sidebar without a reload. The system page shows these values in its Settings tab.

## Unified event model (ACP-inspired)
```ts
type HubEvent = {
  sessionId: string; seq: number; ts: string;   // seq monotonically increasing per session -> cursor
  raw?: unknown;                                // original record, optional, may be truncated
} & (
  | { type: "message"; role: "user" | "assistant" | "system"; text: string; itemId?: string; injected?: { kind: string; label: string } }
  | { type: "message_delta"; itemId: string; text: string }
  | { type: "reasoning"; text: string; itemId?: string }
  | { type: "tool_call"; callId: string; name: string; title?: string; input?: unknown }
  | { type: "tool_call_update"; callId: string; status?: "running" | "completed" | "failed"; outputDelta?: string; output?: string; exitCode?: number }
  | { type: "plan"; entries: { text: string; status: "pending" | "in_progress" | "completed" }[] }
  | { type: "approval_request"; callId?: string; text: string }
  | { type: "status_changed"; status: SessionStatus }
  | { type: "other"; label: string }            // unknown record kinds; UI shows raw folded
);
interface SessionMeta {
  sessionId: string; machine: string; kind: string; nativeId: string;
  title?: string; cwd?: string; status: SessionStatus;
  parentSessionId?: string;
  startedAt?: string; updatedAt?: string; empty?: boolean; capabilities: SourceCapabilities;
}
```
Frontend renders only these types; it branches on `capabilities`, never on `kind`.

`message.injected` identifies context inserted by an agent under the user role. The
source supplies a kind (`agents_md`, `environment`, `system_reminder`, `command`,
`skill`, `summary`, or `other`) and a display label. Its classifier also supplies
title filtering. Complete context wrappers can split into separate events with
distinct item IDs while surrounding typed text remains a normal user message.
Ambiguous, incomplete, and quoted code stays visible as normal user text. Older
stored messages retain their sequence and text, with metadata added for wholly
recognized injections when read. The UI only consumes the optional metadata.

## Source policies (decided after docs/EXPERIMENTS.md)

### Codex
- Two inputs, merged: (1) rollout JSONL tailer over ~/.codex/sessions (always on; covers codex exec, exec --remote, app-server, IDE servers); (2) optional app-server observer at a configured ws URL (default ws://127.0.0.1:4500; absent server is normal, retry with backoff, no error spam).
- Observer is strictly passive: it NEVER sends a response to any server-initiated request (approval or otherwise). Approval requests become `approval_request` events + status `waiting_approval`; `serverRequest/resolved` clears it. Never send accept/decline/cancel. (Verified: the owner's answer resolves the request when the observer stays silent.)
- `thread/resume` only for threads whose status is active (from thread/started, thread/status/changed or thread/list); `thread/unsubscribe` after turn/completed or when idle. Never resume idle/notLoaded threads (that would load them into the server).
- nativeId = the shared UUID (thread id = rollout session id). Live deltas come from the observer; final items from whichever input arrives first; dedupe by itemId/callId so a session observed via both inputs shows each item once.
- Status: app-server status wins when available; otherwise rollout heuristic (last turn has task_complete -> idle; open turn and file written within the last N seconds -> running; else unknown).

### Claude Code
- Two inputs, merged: (1) transcript tailer over ~/.claude/projects/**/*.jsonl (always on; covers sessions without hooks); (2) hook spool: a tiny hook script appends the hook stdin JSON as one line to a spool file (default ~/.agenthub/spool/claude-hooks.jsonl); the source tails it. No network in the hook; hook is registered with async: true, prints nothing, always exits 0. Works when the hub is not running; status catches up on next start.
- Hook installation is an explicit, idempotent, merging installer (backup first); it never removes or reorders existing user hooks (e.g. the user's guard.js). It is never run automatically.
- Status from hooks: UserPromptSubmit/PreToolUse/PostToolUse -> running; Notification (permission prompt) -> waiting_approval; Stop -> idle; SessionEnd -> idle (ended). Without hooks: transcript heuristic, otherwise unknown.

### All sources
- Tailers keep byte offsets + partial trailing line; bounded batches; never read whole large files into memory for listing; raw payloads truncated before storage.
- Sources never write to the agents' own files and never send anything that could change agent state.
