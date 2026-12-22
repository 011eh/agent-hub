# Dispatch and control

AgentHub can start agent work (dispatch) and control sessions it can reach: send follow-up prompts, interrupt turns and answer approvals. Observation of all other sessions stays read-only.

Types live in `src/model/index.ts`: `SourceControl`, `TurnHandle`, `TurnResult`, `ControlError`, `Job`, `PendingApproval`, `ApprovalDecision`.

## What is controllable

| Session | Start | Follow-up | Interrupt | Approvals |
|---|---|---|---|---|
| Codex thread on the configured app-server (dispatched or regular, e.g. IDE/desktop) | yes | yes (idle) | yes | yes |
| Codex TUI/exec session seen only through rollout files | no | yes (idle): `thread/resume` by thread id on the configured app-server, then it is an app-server thread | after resume | after resume |
| Claude session started by the hub (stream-json child process) | yes | yes (idle) | yes | yes |
| Claude session started elsewhere (terminal, IDE) | no | yes (idle): the hub spawns the stream-json child with `--resume <id>`, then it is a hub session | after resume | after resume |
| agy job | yes | no | yes (kill) | no |
| Session of an enabled, online peer | no | yes (idle, forwarded) | yes (forwarded) | yes (forwarded) |

Follow-ups to sessions not started by the hub are subject to the terminal check below.

Codex approvals use one mechanism for dispatched and regular threads: the hub is a client of the same app-server and answers the server request; the first answer wins (`serverRequest/resolved`). Regular Claude sessions are excluded because a blocking permission hook would hold the terminal's own dialog.

`SessionMeta.capabilities.control` is per session and reflects `SourceControl.controllable(nativeId)`. `SessionMeta.pendingApprovals` lists unanswered requests of controllable sessions; `approval_request` events carry `requestId` and `options`.

## Source drivers

### Codex (`src/sources/codex/control.ts`)

- Uses the first `sources.codex.appServerUrls` entry. A loopback first URL starts a detached app-server automatically by default. Set `sources.codex.appServer.autoStart` to `false` when another process owns its lifecycle. If no connection becomes available, control returns `ControlError("unavailable")`.
- start uses `thread/start` with cwd, model, effort, approvalPolicy and sandbox when given, then `turn/start` with the prompt. Follow-up uses `thread/resume` when not attached, then `turn/start`. The driver remembers explicit approval and sandbox settings per hub-started thread and sends them on resume and every turn. Thread requests use the `sandbox` mode string. Turn requests use `sandboxPolicy`, mapped to `readOnly` with network access disabled, `workspaceWrite` with network access disabled, no extra writable roots and both temporary-directory exclusions false, or `dangerFullAccess`. A running turn → `busy`.
- interrupt: `turn/interrupt` for the running turn.
- Approvals: the observer records server requests with their JSON-RPC id as `requestId`; `respond` sends the JSON-RPC result mapped from the decision for that request method (command execution, file change, permissions; `requestUserInput`/elicitation answer `cancel` or `decline` only). Unknown server requests stay unanswered.
- TurnResult from `turn/completed`: final agent message, status `failed` with error info; transient = disconnect/429/5xx-class error info; quota = usage-limit class.
- Connection drops: the app-server usually keeps running turns when the hub's WebSocket drops, so a running turn is not failed at once. It waits up to `sources.codex.controlRecoverMs` (default 60 s; 0 fails at once). After the reconnect the driver calls `thread/resume`: an active thread is re-attached and the turn keeps waiting for `turn/completed`; an idle thread settles with the turn's result from `thread/read` (`includeTurns`), or as transient when the turn is missing. Without a reconnect inside the window the turn fails as transient and the job retry applies. Pending approvals are dropped from the hub on disconnect; whether the app-server re-sends an open request to the reconnected client has not been verified.
- Thread listing: the observer lists threads after `initialize`. A failed or slow `thread/list` page keeps the connection and is retried with backoff; only a failed `initialize` closes the socket.

Codex context-length turn failures expose `lastError.kind="context_overflow"`, and MCP `get_session` and `list_sessions` include a hint to start a new session with a summary of progress because the failed session cannot be resumed. Stale Codex sessions expose `staleReason="inactive"` for a silent open turn or `staleReason="spinning"` when repeated empty reasoning or token-count records keep arriving without visible progress. The reason clears when the session makes progress or leaves the stale state.

The top-level `codexSpinAction` setting defaults to `"flag"`, which preserves the stale flag behavior. Set it to `"interrupt"` in the configuration file or through `/api/system/settings` to automatically interrupt a hub-controllable spinning turn once per turn ID and record the session and reason in the hub log. Automatic interruption applies only while `staleReason="spinning"` and approvals are clear.

The source option can be added to the example configuration as `"appServer": { "autoStart": false }` under `sources.codex` when the Codex app-server is started separately. `command` and `args` are optional overrides for the detached process.

### Claude (`src/sources/claude/control.ts`)

- start: spawn `claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio [--model] [--effort]` in cwd with a generated `--session-id`; the prompt is written as a stream-json user message. The process stays alive for follow-ups; it exits after `dispatch.claudeIdleMinutes` idle (default 30) and a later follow-up respawns with `--resume <id>`.
- Approvals arrive as `control_request` `can_use_tool` on stdout and are answered with `control_response` allow/deny on stdin. interrupt sends a `control_request` `interrupt`.
- The child inherits user settings and hooks, so the transcript tailer and hooks report it like any session.
- TurnResult from the `result` message (`is_error`, `subtype`, final `result` text).

### agy (`src/core/agy.ts`)

- `agy -p <prompt>` in cwd; stdout is the final text; interrupt kills the process tree. No session in the hub.

## Jobs (`src/core/jobs.ts`)

A job is one unit of work: a new session (`kind`, `cwd`, `prompt`) or a follow-up turn (`sessionId`, `prompt`; kind taken from the session). Jobs persist in the hub database (`jobs` table). On restart, jobs waiting to retry resume from their saved deadline. Other running jobs become `failed` with error `hub restarted`.

New Codex jobs accept optional `approvalPolicy`. Values are `"never"`, `"on-request"`, `"untrusted"`, or an object with exactly one `granular` property containing exactly five boolean keys, `sandbox_approval`, `rules`, `skill_approval`, `request_permissions`, and `mcp_elicitations`. Policies on Claude or agy jobs return HTTP 400 (`invalid`). Follow-ups on Codex sessions may override the policy (see "Web composer support"); without an override they retain the thread's policy.

Codex jobs and follow-ups accept an optional `sandbox` of `"read-only"`, `"workspace-write"`, or `"danger-full-access"`. Claude and agy reject sandbox values with HTTP 400 (`invalid`). For a new job the effective mode is the job value or current `dispatch.codex.sandbox` default, saved when dispatched and returned by GET. Omitting both values leaves the `sandbox` and `sandboxPolicy` protocol fields absent. Approval and sandbox defaults resolve independently.

When a new Codex job is dispatched, its explicit policy takes precedence over the current `dispatch.codex.approvalPolicy` default. The effective value is saved on the job immediately and returned by GET, including while queued. Later default changes apply to newly submitted jobs. If both are absent, the protocol omits `approvalPolicy` and the app-server configuration decides. The global Codex `approval_policy` can stay `"never"` while individual dispatched threads use a policy supplied by the hub.

- Queue: `dispatch.maxConcurrent` running jobs across kinds (0 = unlimited, default 0); FIFO.
- Whenever the next turn of a session starts, after normal completion or an interrupt, all follow-ups queued for it are sent as one prompt in queue order, separated by a blank line. Their attachments are combined, the newest queued job's settings apply, and every merged job reports the shared turn result. Slash session commands are never merged and split the queue.
- An immediate follow-up (`interrupt: true`) includes earlier queued messages for the same session before the new message. The hub reclaims still-pending native Codex and Claude inputs when the source can safely withdraw them, then batches compatible messages in their original queue order. Inputs already consumed by the agent are left in place and are never submitted again. Commands and settings changes that cannot be sent into the current turn stay in queue order and are delivered when a fresh turn can start. With no queued messages, immediate delivery keeps its existing behavior.
- Retry: a transient TurnResult sends a continuation turn to the same session (`The previous run was interrupted by a transient error. Continue the same task from where you stopped; do not redo finished steps.`) after 30 s, 2 min, 5 min, up to `dispatch.retry` attempts (default 3). Quota or exhausted retries → `failed`, exitCode 75. Other failures → exitCode 1.
- During backoff, the running job includes `retry` with `attempt`, `maxAttempts`, `nextRetryAt`, and `lastError`. Retry now or sending a new follow-up skips the wait. The follow-up joins the queue in order behind the retried turn. Interrupt or cancel stops the retry.
- Parent: `parentSessionId` is stored on the job and applied with `store.setSessionParent` once the child session id is known, also at startup for persisted jobs. An MCP `dispatch` without `parentSessionId` is linked to the calling session, identified from the request metadata: Codex sends its thread id, and Claude Code sends the tool use id, which is matched to the caller's event stream within 5 seconds. Clients that send neither are matched by prompt with the same limit. If that finds no caller, the job id in the caller's `dispatch` result links the job and child session when that event arrives. An existing parent is never replaced. A job that finished within `dispatch.directReportMinutes` before the link was made is still reported.
- Completion reports: a hub job with a local parent session that reaches a final state within `dispatch.directReportMinutes` (default 30), measured from its dispatch/queue creation time (`Job.createdAt`), sends the parent a short follow-up containing the job id, child session id, state, exit code and final text. Long text is truncated, with instructions to use `get_job` or `get_resume_context` for the rest. The follow-up uses the existing queued/native-input path when the parent is busy, preserving message order. A parent that has already read the final job through `get_job` does not receive another report. The reported marker is persisted with the job state so a hub restart does not duplicate delivery. Jobs that finish after the window are added to the existing uncollected-results reminder channel for Continue or Dismiss in the web UI. Continue for hub jobs tells the parent to collect the result with AgentHub's `get_job`.
- Terminal-held parents: automatic reports are never sent into a parent session whose terminal is still open, whether its terminal turn is idle or busy. The result appears as a web reminder instead. Continue lets the user explicitly confirm the terminal. If the terminal later closes, AgentHub retries the automatic report. A closed or unknown terminal state permits delivery, and a busy parent turn still waits in the normal queue.
- Subscriptions (`src/core/subscriptions.ts`): MCP `subscribe({id, subscriberId?})` tells a session once when a job or session it did not dispatch finishes, for example when the parent already dismissed the reminder. The subscriber defaults to the calling session. A job id waits for that job. A session id waits until the session has no running turn, no queued or running hub job, no running child job or sub-agent, and stays that way for 5 seconds; background shells are ignored. `dispatch.directReportMinutes` counts from the subscription: work ending inside it is sent to the subscriber, later work appears there as a web reminder with Continue and Dismiss. Terminal-held subscribers follow the same rule as terminal-held parents. Subscriptions are stored in `task_subscriptions`, survive a restart and never change the parent link or the parent's own report. A parent that subscribes to its own child gets one report. Subscribing again while waiting restarts the window. If nothing is running the call returns `subscribed: false` with the final state. Only work on this machine can be subscribed to.
- Wrapper result reminders: `CodexResultNotices` also reads wrapper result files and keeps their reminder path. Its Continue command prefix is `dispatch.codexResultCommand`, which defaults to `node "$HOME/.claude/skills/cli-agents/scripts/codex-run.mjs" --wait`; the job id is appended. This configurable command still relies at runtime on the `~/.agent-state/codex-run/jobs/<job>/result.json` convention and the external wrapper that writes it.
- cancel: queued → `cancelled`; running → interrupt, then `cancelled` (130).
- Every job change is broadcast as an SSE `job` frame on the sessions stream.

### Approvals for dispatched Codex sessions

For MCP dispatches, omit `approvalPolicy` and `sandbox` by default. With no `dispatch.codex` hub defaults configured, Codex reads its own configuration for a new session. Pass per-job values only when the user explicitly asks for an override. A follow-up that omits these fields keeps the session's effective settings, so an earlier override remains in effect until explicitly changed or cleared with `null`. The CLI `--guarded` preset and the new-task form's Guarded button remain available when the caller intentionally chooses `sandbox="workspace-write"` with `approvalPolicy="on-request"`.

Avoid global execpolicy `prompt` rules for this workflow. A `prompt` rule rejects matching commands in every session using `approval_policy="never"`, including `codex exec` delegation sessions. Explicit hub or per-job settings are sent through the app-server protocol. When no value is supplied by either, the protocol field is omitted and Codex resolves its configured default.

A follow-up job (`{sessionId, prompt}`) copies `approvalPolicy` and `sandbox` from the newest stored job of that session that recorded either, and passes them to `SourceControl.send`. The settings therefore reach `thread/resume` and `turn/start` after a hub restart too, when the driver's in-memory thread map is empty. A follow-up that supplies these fields overrides them for that turn and later turns (see "Web composer support").

## Interfaces

`POST /api/sessions/:id/close` follows interrupt authorization and returns 204. MCP exposes `close_session({sessionId})`. Close cancels queued follow-ups and the current job, then releases the hub's Claude child or Codex control subscription. `SessionMeta.loaded` reports these live control resources through session upserts. Transcript and sidebar entry remain available, and a later message resumes the session. Terminal-held sessions are rejected, peer control is forwarded when enabled, and agy has no session to close.

HTTP (JSON bodies, `content-type: application/json` required, 64 KiB limit):

| Method | Path | Body / result |
|---|---|---|
| GET | `/api/jobs?state=&limit=` | Job[] newest first |
| POST | `/api/jobs` | `{kind, cwd, prompt, parentSessionId?, tag?, model?, effort?, approvalPolicy?, sandbox?}` or `{sessionId, prompt, parentSessionId?, tag?}` → 201 Job |
| GET | `/api/jobs/:id` | Job |
| POST | `/api/jobs/:id/cancel` | Job |
| POST | `/api/jobs/:id/retry` | Job |
| POST | `/api/sessions/:id/interrupt` | 204 |
| POST | `/api/sessions/:id/close` | 204 |
| POST | `/api/sessions/:id/approvals` | `{requestId, decision}` → 204 |

ControlError maps to HTTP: unavailable 503, not_controllable 409, busy 409, not_found 404, invalid 400. Offline peers return an unavailable error.

Both listeners support the same dispatch and control operations. Send the hub's LAN token in the `Authorization: Bearer <token>` header when using its LAN port.

### Remote peer control

For an existing session on a configured, enabled peer, the local hub forwards follow-ups, interrupt, close, approval responses, session actions and session-scoped composer reads to that peer using its configured URL and LAN token. Session IDs are mapped from the local peer alias to the machine name reported by the peer. Forwarded job IDs are namespaced by the peer alias so job reads and cancellation continue through the local API.

To start a new session in a remote directory, use the directory's plus button or select the peer and use the plus button at the top of the sidebar. The hub accepts the same new-job body at `POST /api/peer-conversation/jobs?machine=<peer-alias>`. The peer runs the job in its own working directory.

The peer must expose its LAN listener, and the local peer entry's token must match the peer's LAN token. Older peers with a separate `control.lan` setting still require it to be enabled for dispatch.

### MCP dispatch

Use `dispatch` with `{kind, prompt, tag}` to start a local session or `{sessionId, prompt}` to follow up. `cwd` defaults to the calling session's current directory, and the result then includes the directory used. Pass `cwd` when the work belongs elsewhere. The call fails if `cwd` is omitted and the caller cannot be identified. A tag is a sidebar title of up to 40 characters. Read the job with `get_job` or cancel it with `cancel_job`. Approval responses use HTTP.

- Codex accepts `approvalPolicy` and `sandbox` on new jobs and follow-ups. The Jobs section lists the supported modes and granular policy keys. Omit both unless the user requests an override. Follow-ups retain overrides across restarts. Pass `null` to clear one.
- Claude accepts `profile: "deepseek"` to use the DeepSeek settings file. Omit it to keep the current profile or pass `null` to clear it.
- Follow-ups wait for the next delivery opportunity by default. Use judgment whether to set `interrupt: true` with `sessionId` for immediate delivery, considering urgency and whether current work should be interrupted or redirected. This may stop the current turn. An immediate follow-up sends earlier queued messages first, then the new message, in queue order. For native input, `get_job` shows `forwardedInput.consumed` as false while queued and true once read. Queued messages are sent in order. Claude can merge several queued messages into one turn: each is marked consumed when Claude reports it as started, and the transcript message lists the merged input UUIDs in `mergedInputs`.

`dispatch`, `get_job` and `cancel_job` return compact job summaries with the id, state and available session, exit, error, queued-input and retry details. They omit the prompt and other job internals. `get_job` includes `finalText`, capped at 4,000 characters by default. Set `maxChars` up to 23,000 for a longer excerpt. Reading a finished job still suppresses its automatic report. `wait_for` returns only the session id, status, error if present and pending approval/question flags. `close_session` returns the session id and close status.

### Compact MCP session output

Call `get_resume_context` first when given a session id. It reads up to 500 recent durable events. The summary includes the session and its working directory, the latest user request and assistant reply when available, and direct children. Check delegated work with `get_session_tree` before judging completion.

`recentEvents` excludes the two latest messages and message deltas. It merges calls and updates by call id, omits empty successful calls and limits tool output to 200 characters. Messages retain their sequence numbers. Responses are bounded by `MAX_TEXT` (24,000 characters).

| Resume parameter | Default | Effect |
|---|---|---|
| `limit` | 12 | Up to 20 recent entries. Use 0 for only the session, latest messages and children, skipping event grouping and formatting. |
| `sinceSeq` | unset | Pass the previous `nextCursor` to receive only newer events and messages. Check `olderEventsOmitted` for gaps. |
| `includeTimestamps` | false | Include event and message timestamps. |
| `includeToolDetails` | false | Include call ids, titles, inputs and otherwise hidden calls. Raise the output limit to 500 characters. |
| `includeReasoning` | false | Include reasoning records. |
| `includeStatusEvents` | false | Include status changes, collapsing consecutive duplicates. |
| `includeNote` | false | Include guidance for reading older events and checking children. |

`get_session` defaults to 15 digest records. Message fields allow 1,500 characters. Each tool call is one line with its name, status and a summary of up to 160 characters; failed calls also keep up to 400 characters of output. Pass `seq` to expand one record, with 4,000 characters per field unless `maxFieldChars` says otherwise (up to 8,000), or `includeToolDetails` to show input and output for every record. `maxFieldChars` alone does not restore them. Set `includeIds` or `includeTimestamps` to restore item and call ids or event timestamps independently. Both default to false. `includeDetails` enables both by default and adds tasks, usage, model information and account limits. Raw view keeps its 30-record default and individual events. For older pages use `before=olderBefore` while `hasOlder` is true. For forward pages use `since=nextCursor` while `hasMore` is true.

`list_sessions` defaults to `compact: true`, with 120-character titles and both `includeCwd` and `includeMachines` off. Directories are still searchable. Offline machines or errors automatically bring back the machine list. Set either flag to true independently, or set `compact: false` for both and 200-character titles. Use `total`, `nextOffset` and `hasMore` to page through results.

### Blocking CLI

CLI `scripts/hub-dispatch.mjs`, deployed to `~/.agenthub/bin/` by `npm run setup:hook`:

```
node hub-dispatch.mjs run --kind codex --cwd <dir> [--parent <sessionId>] [--tag t] [--model m] [--effort e] [--approval <policy>] [--sandbox <mode>] [--guarded] (--prompt <text> | --prompt-file <f> | -)
node hub-dispatch.mjs send --session <sessionId> (--prompt ... | -)
node hub-dispatch.mjs wait <jobId>
node hub-dispatch.mjs wait-session <sessionId> [--until idle,waiting_approval,error] [--timeout <seconds>]
node hub-dispatch.mjs cancel <jobId>
```

`run`/`send` create the job and block until it ends by following the SSE stream (no polling, no time cap), print the final text to stdout and the job id/session id to stderr, and exit with the job exitCode. `--no-wait` prints the job JSON and exits 0. The hub URL comes from `~/.agenthub/hub.json`; a missing hub exits 69 with a message. The default parent is `claude:<CLAUDE_CODE_SESSION_ID>` when that variable is set.

`wait-session` blocks until a session reaches one of the `--until` statuses (default `idle,waiting_approval,error`, i.e. it is no longer running). It follows the session SSE stream with a snapshot after each (re)connect, so it works for any session the hub observes, including ones it did not start. It prints `session <id> status <status>` to stderr and the newest assistant message to stdout. Exit codes: 0 matched, 1 matched `error`, 124 `--timeout` elapsed, 2 usage error, 69 hub unavailable. It replaces repeated MCP `wait_for` calls, which stop after 50 seconds each.

`run --kind codex` accepts `--approval never`, `on-request`, `untrusted`, `ask-rules`, or a quoted granular JSON object. `ask-rules` expands to `{"granular":{"sandbox_approval":false,"rules":true,"mcp_elicitations":true,"request_permissions":false,"skill_approval":false}}`. The hub validates granular JSON with the same validator as HTTP and configuration. Omitting `--approval` uses the hub default at dispatch time. The new-task form offers these choices for Codex under Approval.

`run --kind codex` accepts `--sandbox read-only`, `workspace-write`, or `danger-full-access`. `--guarded` sets `--sandbox workspace-write --approval on-request`. Explicit `--sandbox` and `--approval` options override the corresponding preset values regardless of argument order. Omitting the sandbox option uses the current hub default. The new-task form offers Sandbox choices and a Guarded button that sets both fields.

```powershell
node hub-dispatch.mjs run --kind codex --cwd . --guarded --prompt "Review this project"
node hub-dispatch.mjs run --kind codex --cwd . --approval ask-rules --prompt "Review this project"
node hub-dispatch.mjs run --kind codex --cwd . --approval '{"granular":{"sandbox_approval":false,"rules":true,"mcp_elicitations":true,"request_permissions":false,"skill_approval":false}}' --prompt "Review this project"
```

## Configuration

```json
{
  "dispatch": {
    "maxConcurrent": 0, "retry": 3, "claudeIdleMinutes": 30,
    "directReportMinutes": 30,
    "codexResultCommand": "node \"$HOME/.claude/skills/cli-agents/scripts/codex-run.mjs\" --wait",
    "codex": {
      "approvalPolicy": "on-request",
      "sandbox": "workspace-write"
    }
  }
}
```

`dispatch.directReportMinutes` is the maximum elapsed time from dispatch until a final job state for automatic parent delivery. It accepts a positive integer number of minutes. Jobs that finish later use the web reminder. Subscriptions use the same value, counted from the subscription. It can be changed under **Settings > Task reports** in the web UI and applies without a restart. `dispatch.codexResultCommand` sets the command prefix shown in Continue actions for wrapper-created Codex results. AgentHub appends the wrapper job id to the configured text.

`dispatch.*` is runtime-editable through `/api/system/settings`. The system page can proxy the same settings operations to a configured peer through `/api/machines/:name/settings`.

`dispatch.codex.approvalPolicy` and `dispatch.codex.sandbox` are optional and accept the same values as jobs. They apply when a new Codex job is submitted and take precedence over the Codex configuration when the job does not supply a value. Update them with `PUT /api/system/settings` and a body such as `{"dispatch":{"codex":{"approvalPolicy":"on-request","sandbox":"workspace-write"}}}`. Each supplied setting preserves its sibling. Sending `{"dispatch":{"codex":{}}}` clears both defaults. Updates to other dispatch fields preserve the Codex defaults. The example configuration uses the guarded pair above, and this default applies to new jobs unless its setting is explicitly cleared.

## Web composer support

The web composer routes follow the same LAN token rules, including file search and image downloads. [Web composer](UX.md)

### Terminal check (`SessionMeta.terminal`)

`terminal?: { state: "open" | "closed" | "unknown"; pid?: number; busy?: boolean; holder?: "terminal" | "app-server" | "other" }`, set for local Claude and Codex sessions the hub did not start, refreshed every 5 s for sessions updated in the last 7 days and on demand before a follow-up.

- Claude: read `~/.claude/sessions/<pid>.json` (`pid`, `sessionId`, `procStart`, `status`, `kind`). A file whose `sessionId` matches, whose pid is alive and whose process creation time matches `procStart` (Windows FILETIME, 100 ns since 1601; ±1 s tolerance) means `open`; `busy` = `status === "busy"`. Files of hub-spawned children are ignored. A `SessionEnd` hook since the last start means `closed`. The file format is undocumented: unreadable or unexpected files give `unknown`, never an error.
- Codex: `~/.codex/thread-writer-locks/<threadId>.lock` is held by any process that has the thread loaded. On Windows an exclusive open (share mode none) that fails with a sharing violation means held. Held and present in the configured app-server's `thread/loaded/list` → `holder: "app-server"` and the session is controllable as an app-server thread; held otherwise → `open`, `holder: "other"`; not held → `closed`. Non-Windows platforms report `unknown`.
- A follow-up job to a session whose terminal state is `open` returns 409 with code `terminal_open` unless the body has `confirmTerminal: true`. The terminal state is re-read before every turn, not only the first: an open terminal with `busy: true` returns 409 `busy` even with `confirmTerminal`.
- Codex with `holder: "other"`: the hub cannot write the thread. With `confirmTerminal: true` the driver calls `thread/fork`, starts the turn on the new thread, and the job's `sessionId` is the forked session (parent link to the original). Without it, 409 `terminal_open`.
- `SessionEnd` hooks and session files from hub-spawned Claude children never change the terminal state of the session they resume.

### Follow-up and new-job fields

`POST /api/jobs` additionally accepts, on new jobs and follow-ups:

- `approvalPolicy`, `sandbox` (Codex), `model`, `effort` (Codex, Claude), `permissionMode` (Claude: `default` | `acceptEdits` | `plan` | `bypassPermissions`). On follow-ups they override the settings for this and later turns and are stored on the job; omitted fields keep the previous effective value; `null` clears the override and returns to the hub/agent default. Codex sends them on `turn/start`; the driver records settings per turn so `recover` resumes with the settings of the turn it recovers. Claude restarts an idle child with the new flags and `--resume` when `model`, `effort` or `permissionMode` differ from the running child.
- `items?: InputItem[]` with `InputItem = {type:"image", path} | {type:"file", path, name} | {type:"skill", name, path} | {type:"command", name}`. Codex maps image → `localImage`, file → `mention`, skill → `skill`; command → text `/name` prefix. Claude maps image → base64 image content block (png, jpeg, gif, webp; 5 MiB each, 4 MiB raw in total per message; images beyond the total are sent as file paths instead), file → path appended to the text as `@<path>`, skill/command → text `/name` prefix. The prompt may be empty when items are present.
- `confirmTerminal?: boolean` (see above).
- `interrupt?: boolean` applies to follow-ups. When true, the hub interrupts the current turn and sends the new message together with already queued messages in queue order. Ctrl+Enter selects this mode. An interrupt failure cancels the new queued job and returns the error so the composer retains the draft.

`SessionMeta.controlSettings?: { approvalPolicy?, sandbox?, model?, effort?, permissionMode? }` reports the effective settings of the newest job of the session.

### New routes

| Method | Path | Body / result |
|---|---|---|
| POST | `/api/uploads?name=<file name>` | raw body, any content type, 20 MiB limit → 201 `{id, name, path, size, mime, image}`; stored under `<dataDir>/uploads/<yyyy-mm-dd>/<id>-<sanitised name>` |
| GET | `/api/uploads/:id` | the uploaded file with its mime type |
| GET | `/api/sessions/:id/images/:index` | image `index` of that session's events when the event refers to a local path; data URLs are inlined in events instead |
| POST | `/api/paths/stat` | `{path, cwd?}` → `{exists, kind?: "file" \| "dir", size?, absolute, outsideCwd}` (`kind` omitted when the path does not exist) |
| GET | `/api/files/search?cwd=&q=&limit=` | up to 50 `{path, relative, kind}`; skips `.git`, `node_modules`, `dist`, `build`, `target`, `out`, `.idea`; fuzzy on relative path |
| GET | `/api/commands?kind=&cwd=&sessionId=` | `{name, description, args?, group: "session" \| "skill" \| "command", source: "hub" \| "skill" \| "project" \| "user" \| "plugin", path?}[]` |
| POST | `/api/sessions/:id/actions` | `{action: "compact" \| "review" \| "fork" \| "rename" \| "undo" \| "rewind", args?}` → 202 `{jobId?, sessionId?, rewind?}` |
| GET | `/api/models?kind=` | `{id, label, efforts?: string[]}[]` (Codex `model/list`; Claude a static list) |

- Claude rewind previews file restoration without changing the session. Confirmation restores available file checkpoints on the original, then creates a new session fork with the transcript truncated to just before the selected user message. If no checkpoint or changed files exist, it skips file restoration and still forks the conversation. The original transcript stays intact, and the selected message text is placed in the new session's composer draft.
- Commands: hub session actions per kind (Codex: compact → `thread/compact/start`, review → `review/start`, fork → `thread/fork`, rename → `thread/name/set`, undo → `thread/revert`; Claude: compact sends `/compact` as a turn, rewind forks before the selected user message). Codex skills from `skills/list` with cwd. Claude commands from the `slash_commands` list of a running child's `init` message when available, otherwise from `~/.claude/commands`, `<cwd>/.claude/commands`, `~/.claude/skills`, `<cwd>/.claude/skills` (front-matter `description`).
- Message events gain `images?: Array<{ src: string }>` (data URL or `/api/...` URL) and `files?: Array<{ name: string; path: string }>` for user messages, from transcripts (Claude image blocks, Codex `input_image`/`localImage`) and from job items.
