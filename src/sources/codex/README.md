# Codex source

`createSource({ machine, options })` exports the standard adapter factory. The existing directory registry discovers it with `sources.codex` enabled.

| Option | Default |
| --- | --- |
| `homeDir` | `join(homedir(), ".codex")` |
| `sessionsDir` | `join(homedir(), ".codex", "sessions")` |
| `discoveryWindowDays` | `7` |
| `pollMs` | `2000` |
| `runningWindowMs` | `30000` |
| `spoolPath` | `<agenthubHome>/spool/codex-hooks.jsonl` |
| `maxSpoolBytes` | `8388608` |
| `appServerUrls` | `["ws://127.0.0.1:4500"]` |
| `appServer.autoStart` | `true` for a first URL on `ws://127.0.0.1`, `localhost` or `ws://[::1]`, otherwise `false` |
| `appServer.command` | `codex` |
| `appServer.args` | `["app-server", "--listen", <first appServerUrls entry>]` |
| `reconnectMs` | `500`, exponentially increases to `30000` |
| `statePath` | `codex.sqlite` beside the configured hub database, or `data/codex.sqlite` for standalone construction |

Set `appServerUrls` to `[]` to use rollouts alone. `debug` accepts an optional logging function when constructing the source directly. For a loopback first URL, the source starts a detached Codex app-server when it cannot connect. Hub shutdown stops the process tree it started. Servers already listening on that port keep their existing ownership. Its output is appended to `data/codex-app-server.log`, and an exited child is restarted with bounded backoff. Set `appServer.autoStart` to `false` when the server is managed outside the hub. `command` and `args` can point to a compatible app-server command. Missing app-servers produce one debug message per outage and retry in the background.

The example configuration can disable this behavior with `"appServer": { "autoStart": false }` under `sources.codex`.

Codex lifecycle hooks can report activity for sessions started in the terminal. The hook command is configured separately in the user Codex configuration and appends bounded JSONL records to `spoolPath`. AgentHub tails the spool incrementally, persists byte checkpoints and event IDs, and rotates a full spool while allowing a short late-writer grace period. Hooks supplement rollout and App Server state. A terminal `Stop` is advisory, and a permission hook is treated as activity because another hook may auto-approve it. Transcript paths received from hooks are accepted only when they resolve below `sessionsDir` and their metadata contains the same native thread ID.

Discovery stats eligible rollout files and stores versioned JSON summaries in the hub-owned SQLite index. Matching file identity, size and mtime allow startup to reuse a summary without opening its rollout. For growth, discovery checks the old prefix and newline boundary with short reads, then summarizes from the last complete newline. This includes any previously partial record once it is complete. A cache miss or a failed validation streams the rollout to rebuild the summary. The first real prompt supplies the title. The watcher and polling update summaries as files grow, including on Windows when mtime stays fixed.

Bump `SUMMARY_FORMAT_VERSION` when rollout summarization changes. The summary cache can be rebuilt independently of the history checkpoints and event sequences.

History ingestion streams each requested file in 64 KiB byte batches. Partial UTF-8 and partial JSON lines stay buffered. Lines exceeding 8 MiB are skipped to bound memory. Message, reasoning and tool output text is capped at 16000 characters, tool input at 4000 characters, and plans at 100 entries. Encrypted reasoning content and noisy records are omitted.

The hub-owned SQLite cursor index is the single durable Codex event store and contains file byte locations, bounded mapped events and item aliases. Core delegates history reads and broadcasts live events directly to SSE. Each session gets consecutive integer sequences in ingestion order from both inputs in one transaction. File identity, byte offset, record hash and event slot form the rollout event key. Observer events receive unique keys. A file checkpoint advances only past a complete newline. Restart replay uses the same keys and keeps existing sequences. If the new path is absent, the former hashed index under `~/.agenthub` is imported with SQLite backup. Keep `statePath` with the hub database to preserve cursors across restarts. `:memory:` is available for disposable callers. No generated protocol file or Codex-owned file is written.

The former hashed index follows the selected runtime home. Environment overrides use `AGENTHUB_*`, then `WHEELHOUSE_*`, then `AGENT_HUB_*`. The first defined value wins, including an empty string. Without a home override, the first existing directory among `~/.agenthub`, `~/.wheelhouse` and `~/.agent-hub` is used, defaulting to `~/.agenthub` when none exists.

Initial discovery leaves history lazy. The first history request or live update streams the unindexed prefix before assigning new sequences. `readEvents` then pages the index and reads only the indexed record slices for returned file events. Cached bounded events preserve history if a rollout disappears or is rewritten.

Message and reasoning completions deduplicate by item ID. User messages also correlate by turn ID and text because the normalized UserMessage can use a different ID from its response_item. Identical prompts in different turns remain distinct. Tool calls and final results have separate alias categories so both lifecycle events remain visible. Item and call IDs are linked when both are present, and updates use the original call ID. Live deltas precede the aggregate completion. Reasoning summaries are emitted as cumulative `reasoning` text with the same item ID because the shared model has no reasoning delta variant. Repeated prompts without item IDs or turn context remain distinct.

The observer initializes, lists all discovery pages and resumes only threads reported as active. Resume completion enables that session's `liveDelta`. Idle status, turn completion, close or disconnect disables its attachment. Multiple URLs share one stream owner per session, with another attached observer taking over after disconnect. The observer records server requests and answers an approval only after an explicit `source.control.respond` call. The JSON-RPC response uses the original connection and preserves numeric or string request ids. A `serverRequest/resolved` notification removes requests already answered by another client. Unknown server requests remain unanswered.

App-server status takes precedence while its connection is available. Pending approvals and unanswered asynchronous questions remain `waiting_approval`. Questions are retained in session metadata until a real user message answers them or the user cancels them in the hub. Active turns accept answers through steer. Without an active turn a question counts only while it is younger than `recentWindowHours` (default 24), and never after a `codex exec` turn has ended; the timeline keeps it either way. Rollout status uses the latest task marker and a 30 second activity window, extended by two polls while already running. Heuristics and observer disconnects change metadata only. Authoritative app-server changes and task markers can add status timeline events. Initial app-server listing uses the server's activity timestamp and does not create scan-time activity. The source advertises maximum capabilities, and each session advertises its current attachment state. The System page polls `hooks/list` read-only, classifies AgentHub hook trust, and reports the latest spool receipt. Run `/hooks` in Codex when hooks are untrusted. Injected instruction/environment wrappers are skipped when selecting the first user prompt as the title.

## Subagents and background shells

`tasks.ts` maps protocol items to `SessionMeta.tasks` updates on both the rollout and the app-server path. `collabAgentToolCall` is a tool row named after its `tool`; `spawnAgent` creates one `subagent` task per `receiverThreadIds` entry with `childSessionId` set to the hub id of that thread. `agentsStates` statuses map `pendingInit`/`running` to running, `completed`/`shutdown` to completed, `errored`/`notFound` to failed and `interrupted` to killed, with `message` as the summary. `subAgentActivity` maps `started`, `completed` and `interrupted`; `interacted` only refreshes `lastActivityAt`, and `agentPath` supplies the label. `commandExecution` items with a `processId` and source `unifiedExecStartup`/`unifiedExecInteraction` are background `shell` tasks keyed by process id, with `exitCode`; `outputDelta` notifications keep appending to the launching row after the startup item completes. Codex has no output file, so live output exists only while the app-server observer is attached.

A rollout whose `session_meta.source.subagent.thread_spawn.parent_thread_id` is set becomes a child: `parentSessionId` and `subagentOf` point to the parent, and `agent_role` becomes the parent task's `agentType`. Codex children stay visible in the sidebar, indented under their parent. A child is titled by the last segment of `agent_path`. When `forked_from_id` is set, the rollout starts with a copy of the parent history; records before the first `task_started` whose `turn_id` is newer than the child thread ID are skipped. A task update without a status, such as `subAgentActivity` `interacted`, only refreshes an existing task.

Run `npm test` and `npm run typecheck` from the repository root. `node tests/codex-real-check.ts` runs the manual real-machine check, starts port 4520 from a temporary cwd, issues a short owner turn, observes its deltas, kills the temporary process tree and reports real rollout discovery counts and timing. Logs and check results stay in the temporary directory.

## Dispatch and control

`close(id)` interrupts active work and sends `thread/unsubscribe` for the hub control connection, then marks the thread detached and clears approvals. It preserves the shared detached app-server and transcript. `SessionMeta.loaded` reports the control attachment through normal metadata upserts. Closing a detached thread is a no-op. The next `send` or `action` uses `thread/resume` before continuing.

`source.control` uses the first configured app-server URL. A loopback first URL starts a detached app-server automatically unless `appServer.autoStart` is false. A start waits up to `controlConnectGraceMs` (default 20000) for the connection, then returns `ControlError("unavailable")`. Regular app-server threads, hub-started threads and local rollout-only sessions are controllable while this server is available. Rollout-only follow-ups call `thread/resume` by id. Per-session `capabilities.control` and `pendingApprovals` are updated through the normal metadata upsert callback.

`start({ cwd, prompt, model?, effort? })` creates a thread and starts its first turn. `send(id, prompt, settings?)` resumes an idle thread when needed and starts a follow-up, rejecting a running thread with `busy`. Model, effort, approval and sandbox overrides persist for subsequent turns. Running turns retain their own settings snapshot for reconnect recovery. `interrupt(id)` targets its current turn. Each handle resolves from `turn/completed`, retaining the final agent message and classifying transport, rate-limit and server failures as transient and usage/spend-limit failures as quota. Disconnect recovery resumes with the interrupted turn's settings within `controlRecoverMs`.

Image, file and skill items map to localImage, mention and skill protocol inputs. Command items prefix `/name` to the text. The driver exposes model/list, skills/list and compact, review, fork, rename and undo session operations.

The runtime refreshes terminal metadata every five seconds for sessions updated within seven days and immediately before a follow-up. On Windows one exclusive-open batch checks `<homeDir>/thread-writer-locks/<id>.lock`. Held locks listed by thread/loaded/list belong to the configured app-server. Other held locks require terminal confirmation. Other platforms report unknown. `lockStates` and `terminalPlatform` inject the probe and platform for tests.

Approval events include `requestId` and `options`. Command execution and file change map `accept_session` to `acceptForSession`. Permission approvals grant the requested profile for a turn or session, or an empty profile when denied. User-input requests return an empty answer map for decline/cancel. MCP elicitations return the requested decline/cancel action. Requests resolved elsewhere are removed immediately.

`node --test tests/codex-control.test.ts tests/codex.test.ts` exercises these paths against a fake WebSocket app-server. The control implementation requires no real Codex turn.
