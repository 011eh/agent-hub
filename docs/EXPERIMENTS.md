# Pre-implementation experiments

These experiments were run on Windows 11 with Node 24.15.0, Codex CLI 0.172.0, and Claude Code 2.1.332. The Codex test server listened only on `ws://127.0.0.1:4510`. The server process was started from `%TEMP%\agenthub-exp` and was stopped after the experiments.

The scripts remain in `experiments/` for review. They use only Node built-ins and the built-in WebSocket implementation. Raw RPC logs and generated summaries are in `%TEMP%\agenthub-exp` and are not part of the repository deliverable.

## 1. Codex observer connections

### Commands and scripts

```powershell
New-Item -ItemType Directory -Force "$env:TEMP\agenthub-exp"
codex app-server --listen ws://127.0.0.1:4510
codex app-server --listen ws://127.0.0.1:4510 -c model_reasoning_effort=low
node experiments/codex-observer.mjs
node experiments/codex-approvals.mjs decline
node experiments/codex-approvals.mjs passive 01a21d55-15da-7661-8b03-6b34c6fc6c5a
```

`experiments/codex-observer.mjs` opens three independently initialized clients. A starts a thread and turn, B lists, reads, and resumes it, and C never resumes it. A is disconnected after command output begins. The same script starts `codex exec --remote ws://127.0.0.1:4510` in a separate process and has B attach to that thread. `experiments/codex-approvals.mjs` uses `approvalPolicy: "on-request"` and a read-only sandbox so the app-server emits a command approval request.

### VERIFIED

- A second initialized connection receives broadcast notifications for threads started by another connection without first calling `thread/resume`. In the observer run, B and C both received `thread/started` and `thread/status/changed` for A's thread. They did not receive the item's deltas before B resumed the thread.
- B discovered the active thread through `thread/list {cwd, limit}`. The returned thread had `status.type: "active"`, `cwd`, `path`, `sessionId`, and an empty `turns` array. `thread/read {threadId, includeTurns:true}` succeeded while the turn was in progress and returned an `inProgress` turn.
- `thread/resume {threadId, excludeTurns:true}` succeeded while the turn was active. The response retained `status.type: "active"` and returned opaque backwards cursors. B then received `item/started`, `item/completed`, `item/agentMessage/delta`, `item/commandExecution/outputDelta`, `thread/tokenUsage/updated`, and `turn/completed` for the resumed thread.
- Resuming did not start a second turn or interrupt A's turn. A's turn completed after 91.4 seconds with the expected final agent message. The `thread/resume` response is a subscription/reattachment mechanism, not a new execution request.
- After A disconnected at approximately 37.7 seconds, B continued receiving notifications and received `turn/completed` at approximately 91.6 seconds. The server kept the turn running after the owner connection closed.
- C, which never resumed the thread, received thread-level notifications but no item deltas or command output. In the same run C saw `remoteControl/status/changed`, `thread/started`, `thread/status/changed`, and `thread/goal/cleared`.
- A thread created by `codex exec --remote ws://127.0.0.1:4510` was visible to B through the same broadcast and `thread/list` mechanisms. B's `thread/read` and `thread/resume` calls succeeded. The remote process exited with code 0 and B received its `turn/completed` notification.
- Server approval requests are broadcast to every connection that is attached to the active thread. In the approval run both A and B received `item/commandExecution/requestApproval` with the same request id and command. The payload included `threadId`, `turnId`, `itemId`, `reason`, `command`, `cwd`, `commandActions`, and `availableDecisions`.
- A specific owner response with `{decision:"decline"}` completed the request and emitted `serverRequest/resolved` to both clients. The turn then completed with a declined command. In the passive run B sent no response and A's decline completed the request. This shows that a passive observer can see approval traffic, but it must not answer it unless it is deliberately taking ownership of the decision.

### ASSUMED / design interpretation

- A read-only observer should initialize, use `thread/list` and `thread/read` for discovery, then call `thread/resume` only for threads whose approval routing is intentionally safe for the observer. A pure monitor cannot rely on `thread/resume` as a no-side-effect operation because it also receives server requests.
- If an attached observer receives `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, or another server request, it should never accept. The protocol-specific safe result is `decision:"decline"` for command and file requests, or `decision:"cancel"` where that decision is offered. The source should log the request and make the owner connection responsible for the answer. Returning a generic JSON-RPC method-not-found error is a fallback for unknown request types, not a normal approval response.
- For threads with active approval prompts, the source should prefer the owner connection or rollout polling. If a future app-server version exposes an explicit read-only subscription, use that method instead of resuming.

## 2. Codex delta granularity

### Commands and scripts

```powershell
node experiments/analyze-rpc.mjs
node experiments/analyze-rpc.mjs "$env:TEMP\agenthub-exp\codex-all-rpc.jsonl" "$env:TEMP\agenthub-exp\codex-all-statistics.json"
```

`experiments/codex-rpc.mjs` records every inbound and outbound message with `process.hrtime.bigint()` milliseconds. The primary observer log contains 118 inbound notifications. The approval log adds reasoning deltas and approval-specific events. The statistics below use the primary observer run unless stated otherwise.

### VERIFIED

Observed notification methods and one representative truncated payload shape are listed here.

| Method | Count | Example payload shape |
|---|---:|---|
| `remoteControl/status/changed` | 3 | `{status:"disabled", serverName:"DESKTOP-83ULKTD", installationId:"…"}` |
| `thread/started` | 5 | `{thread:{id:"01a21d4f…", sessionId:"01a21d4f…", cwd:"…", status:{type:"idle"}}}` |
| `mcpServer/startupStatus/updated` | 6 | `{threadId:"…", name:"rider", status:"starting", error:null}` |
| `thread/status/changed` | 9 | `{threadId:"…", status:{type:"active", activeFlags:[]}}` |
| `turn/started` | 1 | `{threadId:"…", turn:{id:"…", status:"inProgress"}}` |
| `item/started` | 11 | `{item:{type:"commandExecution", id:"exec-…", command:"…", cwd:"…", status:"inProgress"}, threadId:"…", turnId:"…"}` |
| `item/completed` | 11 | `{item:{type:"commandExecution", status:"failed", exitCode:1, aggregatedOutput:"…"}, threadId:"…"}` |
| `item/agentMessage/delta` | 41 | `{threadId:"…", turnId:"…", itemId:"msg_…", delta:"I"}` |
| `item/commandExecution/outputDelta` | 9 | `{threadId:"…", turnId:"…", itemId:"exec-…", delta:"\\r\\nPinging 127.0.0.1 "}` |
| `item/commandExecution/terminalInteraction` | 1 in the initial attempt | `{threadId:"…", turnId:"…", itemId:"exec-…", interaction:{…}}` |
| `hook/started` | 2 | `{threadId:"…", turnId:"…", run:{eventName:"preToolUse", status:"running", durationMs:null}}` |
| `hook/completed` | 2 | `{threadId:"…", turnId:"…", run:{eventName:"preToolUse", status:"completed", durationMs:855}}` |
| `item/reasoning/summaryPartAdded` | 6 across approval runs | `{threadId:"…", turnId:"…", itemId:"rs_…", summaryIndex:0}` |
| `item/reasoning/summaryTextDelta` | 6 across approval runs | `{threadId:"…", turnId:"…", itemId:"rs_…", delta:"**Preparing escalation execution**", summaryIndex:0}` |
| `serverRequest/resolved` | 4 across approval runs | `{threadId:"…", requestId:0}` |
| `thread/goal/cleared` | 5 | `{threadId:"…"}` |
| `thread/tokenUsage/updated` | 5 | `{threadId:"…", turnId:"…", tokenUsage:{total:{totalTokens:17746, inputTokens:17613, outputTokens:133, reasoningOutputTokens:41}}}` |
| `account/rateLimits/updated` | 5 | `{rateLimits:{limitId:"codex", planType:null, rateLimitReachedType:null}}` |
| `turn/completed` | 2 | `{threadId:"…", turn:{status:"completed", durationMs:91433, items:[{type:"agentMessage", text:"…"}]}}` |
| `thread/closed` | 2 across approval runs | `{threadId:"…"}` |

No reasoning delta appeared in the primary low-effort ping run. The two approval attempts emitted `item/reasoning/summaryPartAdded` and `item/reasoning/summaryTextDelta` six times each total across both attached clients, three per method per client. A representative summary delta was a 26–38 character text fragment. `item/reasoning/textDelta` was not observed.

For `item/agentMessage/delta` in the primary run, A saw 10 fragments and B saw 31 fragments. Fragment sizes were 1–13 UTF-16 characters, with a B median of 2 characters and a maximum of 13. B's within-item inter-arrival times had a median of 0.26 ms and a maximum of 40.5 ms. A's median was 3.94 ms because A was also handling the owner connection.

For `item/commandExecution/outputDelta`, A saw two fragments of 20–24 characters. B saw seven fragments of 20–94 characters. B's within-item gaps had a median of 5,005 ms and a maximum of 5,006 ms because the six-ping command produced output around the one-second ping cadence. Immediate adjacent fragments can arrive below 1 ms.

The delta protocol is therefore a stream of small, variable-sized fragments. It does not guarantee token boundaries, line boundaries, or a fixed interval. The command output stream can contain multi-line chunks and can be silent while the process is still running.

### ASSUMED / design interpretation

- The Codex source should append every delta in arrival order and use `itemId` plus `turnId` as the aggregation key. It should also persist `item/completed` because rollout records may contain the final aggregate even when a live stream was missed.
- The source should forward deltas immediately to the HubEvent emitter. No coalescing interval is required for correctness. UI batching can happen after the source boundary.
- A poll fallback should use `thread/read` for status and paginated `thread/turns/list` plus `thread/items/list` for history. The server emitted a deprecation notice for `includeTurns:true` on paginated history, so new code should use the paginated endpoints.

## 3. Codex rollout JSONL

### Commands and scripts

```powershell
node experiments/inspect-jsonl.mjs C:\Users\13956\.codex\sessions\2026\11\27\rollout-2026-11-27T22-01-42-01a21d4f-dab4-74d2-9759-01b547e535a2.jsonl
```

The file was tailed during the active turn and inspected again after completion. It grew from 19 records and 116,636 bytes during execution to 40 records and 143,393 bytes after completion.

### VERIFIED

The rollout record envelope has `timestamp`, `ordinal`, `type`, and `payload`. The experiment observed these record types.

- `session_meta` records `payload.session_id`, `payload.id`, `payload.cwd`, `runtime_workspace_roots`, `originator`, `cli_version`, `source`, `model_provider`, `history_mode`, and context-window metadata. These fields map to `SessionMeta.nativeId`, `cwd`, `startedAt`, model metadata, and capabilities.
- `turn_context` and `event_msg/thread_settings_applied` record `turn_id`, `root_turn_id`, `cwd`, model, effort, approval policy, sandbox policy, collaboration mode, and runtime workspace roots. These map to session status and per-turn metadata.
- `response_item` with `payload.type:"message"` contains `id`, `role`, `content[].text`, and passthrough `turn_id`. User messages map to `message` with role `user`. Assistant messages map to `message` with role `assistant`.
- `response_item` with `payload.type:"reasoning"` contains the reasoning item id, summary, encrypted content, and turn metadata. `event_msg/item_completed` gives the corresponding completed item and timestamps. The HubEvent `reasoning` event should use the summary text when present and keep encrypted content in `raw` only if needed.
- `response_item` with `payload.type:"custom_tool_call"` contains `id`, `call_id`, `name`, `input`, and status. `response_item/custom_tool_call_output` contains the matching `call_id` and output. These map to `tool_call` and `tool_call_update`.
- `response_item/function_call` and `response_item/function_call_output` use `call_id`, `name`, `arguments`, and output content. They are an additional tool representation and should map to the same HubEvent tool types.
- `event_msg/item_completed` contains the normalized item. The observed item kinds were `UserMessage`, `Reasoning`, `AgentMessage`, and `CommandExecution`. `CommandExecution` includes command argv, cwd, parsed command, status, aggregated output, exit code, and duration. These map to message, reasoning, tool call, and tool output events.
- `token_usage_record` contains `thread_id`, `turn_id`, `session_id`, `response_id`, and `usage`, `turn_token_usage`, and `thread_token_usage`. Each usage object has input, cached input, cache-write input, output, reasoning-output, and total token counts. This maps to a source-level status or `raw` metadata event because HubEvent has no dedicated token-count variant.
- `event_msg/token_count` repeats total and last usage, rate limits, and model context window. It is suitable for live token metadata.
- `event_msg/task_started` and `event_msg/task_complete` provide turn start and finish timestamps, duration, last agent message, and time to first token. `task_complete` is the strongest completion marker in the rollout file.

The rollout's `payload.session_id`, the top-level `session_meta.payload.id`, the app-server `thread.id`, and the rollout filename suffix were the same UUID in the experiment. The app-server `Thread` schema also documents `sessionId` as the identifier shared by a thread tree. The Hub native id can therefore use this UUID directly.

The file alone has no continuously updated `active` flag. A growing file or a recent final write suggests activity, but a process can terminate without a final record. A `task_complete` event with `completed_at` proves that the recorded turn finished. It does not prove the session process exited or will not start another turn. When `task_complete` is absent, file contents alone cannot distinguish a live session from an interrupted one. Use file activity only as a heuristic and reconcile through app-server `thread/read` when available.

### ASSUMED / design interpretation

- Use the file byte offset as the low-level tail cursor and assign a monotonic Hub `seq` after parsing each complete newline-delimited record. Preserve incomplete trailing bytes between polls.
- Store the rollout path from `session_meta` and the app-server thread id from `thread/start` or `thread/list`. Do not derive a Hub id by parsing the UUID. Use `sessionId` as the native id and build `machine:codex:<nativeId>` in the registry.
- Do not load the whole rollout into memory. Parse new records in bounded batches and truncate large `raw` strings before storing them.

## 4. Claude Code transcript and hooks

### Commands and scripts

The existing Claude transcript was inspected for structure only.

```powershell
node experiments/inspect-jsonl.mjs C:\Users\13956\.claude\projects\D--Java-projects-empty\eae445d1-569e-4a51-a926-b8d393224289.jsonl
node experiments/claude-hooks.mjs
node experiments/hook-benchmark.mjs
```

`experiments/claude-hooks.mjs` generated a per-run settings file under `%TEMP%\agenthub-exp`, installed command hooks for the requested events, and ran two short print sessions. It used `claude -p`, a low-effort Haiku model, and a temporary hook script. It did not modify `~/.claude/settings.json`.

The hook script launched fresh print sessions using this CLI form, with settings generated at runtime.

```powershell
claude -p "reply with the word ok" --settings "$env:TEMP\agenthub-exp\claude-hooks-settings.json" --effort low --model haiku --output-format json --strict-mcp-config
```

### VERIFIED

The inspected Claude JSONL contains structural records including `mode`, `repl-mode`, `session-owner`, `derived-from`, `file-history-snapshot`, `user`, `assistant`, `attachment`, `system`, `data-flow-records`, `last-prompt`, `atis-latch`, `cost-state`, `api-request`, `api-request-blob`, `api-request-shape`, `tools-used`, `queue-operation`, and `file-history-delta`.

- `user` records carry `uuid`, `parentUuid`, `timestamp`, `cwd`, `sessionId`, version, git branch, and `message.role` plus content. User text maps to HubEvent `message` with role `user`.
- `assistant` records carry `uuid`, `parentUuid`, `timestamp`, `sessionId`, model, request ids, effort, `message.content`, and usage. Content entries include `text`, `thinking`, `tool_use`, and `tool_result`. Text maps to assistant messages, thinking maps to reasoning, and tool content maps to tool calls and updates.
- Assistant usage contains input tokens, cache creation and read tokens, output tokens, thinking tokens, model usage, duration, and request identifiers. These fields map to token metadata and `raw`.
- `attachment` records contain the working directory, worktree and Git flags, platform, shell, OS version, and scratchpad path. They map to session cwd and metadata.
- `system` records include local command and turn-duration subtypes. They map to status or `other` events.
- `file-history-snapshot` and `file-history-delta` describe file backups and are not conversation content. They can be retained as `other` events or ignored by the first source.
- The two fresh sessions emitted hooks for `SessionStart`, `UserPromptSubmit`, `Stop`, and `SessionEnd`. The second session also emitted `PreToolUse` and `PostToolUse` for a `Read` call. No `Notification` was emitted because no matching notification occurred.
- Common hook fields observed were `session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `effort`, and `hook_event_name`.
- `SessionStart` added `source:"startup"`. `UserPromptSubmit` added `prompt`. `PreToolUse` added `tool_name`, `tool_input`, and `tool_use_id`. `PostToolUse` added `tool_name`, `tool_input`, `tool_response`, `tool_use_id`, and `duration_ms`. `Notification` was not triggered in the run. The official input schema adds `message`, optional `title`, and `notification_type`. `Stop` added `stop_hook_active`, `last_assistant_message`, `background_tasks`, and `session_crons`. `SessionEnd` added `reason`.
- The hook command received one JSON object on stdin, appended it to a temporary JSONL file, printed nothing, and exited 0. All observed Claude sessions completed normally.

**VERIFIED on 2026-11-27.** Hooks added to user settings, synced from the user's config repo, were picked up by an already-running interactive Claude Code session without restart. The spool received `PreToolUse` events from that session.

The official hooks reference for Claude Code 2.1.332 says that direct edits to hooks in settings files are normally picked up automatically by a file watcher. It also says `SessionStart` runs at startup and again on resume, `/clear`, and compaction. The fresh-session experiments verified `--settings` payloads, and the interactive-session observation above verified settings hot reload for this installation. Source read on 2026-11-27 at https://code.claude.com/docs/en/hooks.md.

The HTTP POST benchmark used `experiments/hook-post.mjs` with an unused loopback port, a 50 ms request deadline, no stdout, no stderr, and exit code 0 for every failure. Twenty spawned no-op Node processes measured 46.1–72.6 ms, median 53.1 ms, and p95 68.6 ms. Twenty runs of the POST hook measured 67.1–84.9 ms, median 70.9 ms, and p95 84.7 ms. The median difference was 17.7 ms beyond Node process startup, with no output and exit code 0 in every run. A persistent local receiver or an asynchronous hook avoids adding process and request latency to every foreground prompt and tool event.

### ASSUMED / design interpretation

- The Claude source should use `session_id` as `nativeId`, `transcript_path` as its tail source, and `cwd` from the hook payload or transcript record. It should emit session metadata immediately on `SessionStart`.
- Install hooks with `async:true` where the event does not need to block, redirect child stdout and stderr, and use a short HTTP timeout. The POST helper should catch DNS, connection, timeout, and parse errors, exit 0, and never print to stdout. The synchronous fallback measured here is acceptable for a low-rate event but is too costly for every delta.
- Tail Claude JSONL by byte offset, preserve a partial final line, and assign Hub sequence numbers after complete records. Deduplicate records by `uuid` when present because resume and derived sessions can repeat structural records.
- A session that started before a hook is added should be treated as version-dependent. The official current behavior says direct settings edits are normally picked up automatically. The source should still run a transcript tailer for already-running sessions and use a fresh `SessionStart` hook as the reliable bootstrap path.

## 5. Generated Codex protocol types

### Commands

```powershell
codex app-server generate-ts --help
codex app-server generate-ts --out src/sources/codex/protocol
codex app-server generate-json-schema --help
codex app-server generate-json-schema --out src/sources/codex/protocol
```

### VERIFIED

The exact CLI flags are `--out <DIR>` for both commands. `generate-ts` accepts `--experimental` and writes generated `.ts` files. `generate-json-schema` accepts `--experimental` and writes schema JSON files. The generated output currently contains 1,131 files, 800 TypeScript files, 331 JSON files, and 4,543,289 bytes total. The generated files include the v2 request and notification types needed for `thread/resume`, `thread/list`, `thread/items/list`, `thread/turns/list`, approval requests, token usage, and all observed delta methods.

The generated `Thread` type documents `id` and `sessionId`, `status`, `path`, `cwd`, `source`, and `turns`. `ThreadResumeResponse` documents opaque backwards cursors. `ThreadItemsListParams` and `ThreadTurnsListParams` document cursor, limit, sort direction, and item-view pagination. `InitializeCapabilities` includes `optOutNotificationMethods`, but no capability for a read-only approval-safe subscription was observed.

### ASSUMED / design interpretation

- Keep the generated protocol directory as the source adapter's protocol boundary. Regenerate it with the pinned Codex CLI when the CLI version changes, then review schema changes before adapting the source.
- Store opaque cursors exactly as returned. Do not parse or construct cursor JSON in the source.

## Implications for the design

### Codex source

- Open one owner connection for live turns and a separate observer connection for discovery. Initialize every connection and send `initialized` before requests.
- Use `thread/list` with a cwd filter for discovery. Poll it around 2–5 seconds for newly created sessions, with a shorter interval while the app-server is known to be active. Use `thread/read` for status and paginated `thread/turns/list` plus `thread/items/list` for repair and history.
- Call `thread/resume` to receive live item and delta notifications. Treat the connection as approval-capable after resume. Do not resume arbitrary active threads in the first read-only implementation.
- Filter notifications by `threadId` and `turnId`, aggregate deltas by `itemId`, and emit each fragment immediately. Record `item/completed` and `turn/completed` even when no delta was seen.
- Route approval requests only to a deliberate owner. If a source is observing without ownership, decline/cancel only under an explicit policy and record the decision. Never send `accept` from the monitor.
- Tail the rollout file as a durable fallback. Use a byte-offset cursor, retain an incomplete trailing line, and parse bounded batches. Treat `task_complete` as a completed-turn marker, then use app-server status to distinguish an idle session from a running session. File contents alone cannot establish process liveness.
- Map the rollout UUID directly to `nativeId`. The UUID is shared by the app-server thread, `session_meta`, and the rollout filename.

### Claude source

- Use a per-run hook settings file or project-local hook configuration. The hook script should append the raw payload to the Hub endpoint with `async:true`, a short timeout, no stdout, and exit 0 on all transport failures.
- Bootstrap on `SessionStart`, then tail `transcript_path` for complete JSONL records. Keep the tail cursor as byte offset plus partial-line buffer and deduplicate by `uuid`.
- Map `user` and assistant text to `message`, `thinking` to `reasoning`, `tool_use` to `tool_call`, and `tool_result` to `tool_call_update`. Map `PreToolUse` and `PostToolUse` payloads to live tool status when the transcript has not been flushed yet.
- Use `session_id` as the native session id and preserve `cwd`, `transcript_path`, `permission_mode`, model, effort, usage, and hook event names in session metadata or `raw`.
- Treat hook delivery and transcript tailing as complementary. A session can start before a hook is installed, hooks can be reloaded by the settings watcher, and transcript records remain the durable source for backfill.

