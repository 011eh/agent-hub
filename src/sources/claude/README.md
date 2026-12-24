# Claude source

`createSource({ machine, options })` implements the shared `AgentSource` contract with kind `claude` and maximum capabilities `{ liveDelta: false, status: true, control: true }`. Local discovered sessions support follow-ups through the control driver.

## Configuration

| Option | Default | Meaning |
| --- | --- | --- |
| `homeDir` | `~/.claude` | Agent home for settings, projects, commands, skills and terminal sessions |
| `projectsRoot` | `~/.claude/projects` | Recursive transcript discovery root |
| `dataDir` | `data`, resolved from the hub working directory | Hub-owned cursor and event cache directory |
| `spoolPath` | `~/.agenthub/spool/claude-hooks.jsonl` | Hook append spool |
| `initialWindowDays` | `7` | Discover untracked files with mtime within this many days |
| `pollIntervalMs` | `2000` | Polling fallback, also used with recursive `fs.watch` |
| `runningWindowMs` | `15000` | Recent transcript write heuristic window |
| `maxSpoolBytes` | `8388608` | Rename active spool after it grows beyond this size |

The registry defaults `dataDir` to the directory containing the configured hub database. Existing tracked transcripts and paths received through hooks continue to be tailed beyond the initial discovery window.

## Context window

Terminal sessions get the window size from the statusLine report. Hub-started `claude -p` sessions read it from `modelUsage` in the stream-json `result`. They also refresh account limits with the experimental `get_usage` control request while output streams (at most every 5 seconds) and after every turn. Otherwise it falls back to the `contextWindows` setting.

## Transcripts and sequence cursors

Startup reads at most 256 KiB of head metadata and 64 KiB of tail metadata per transcript. It publishes session metadata progressively and leaves timeline history lazy. Opening history or a file change after startup imports the missing prefix in 64 KiB chunks and batches of about 1 MiB. Complete JSONL records advance the persisted byte offset immediately after the last complete newline. An unfinished line is retained on disk and reread from its first byte on the next poll or restart. UTF-8 decoding occurs after line assembly. Malformed records and lines larger than 8 MiB are skipped. This accommodates a base64-encoded 5 MiB image in a transcript record. Conversation text and reasoning are preserved. Raw records and tool input snapshots are capped at 8192 characters, tool output at 24000 characters, and titles at 160 characters.

`dataDir/claude.sqlite` is the single durable Claude event store and also contains session metadata, UUID dedupe keys, and file byte offsets. Each file batch commits these together in one SQLite transaction. Each new event receives the next numeric sequence for its session. `(session, event-key)` is unique, with tool IDs shared between hooks and transcripts. Restarting with the same cache preserves numeric cursors and does not replay hook statuses. `readEvents` imports missing history once, then queries the indexed cache with `limit + 1`, with a maximum page size of 500. Backward paging queries the same index directly. Core delegates these reads and broadcasts live events directly to SSE. Retain the cache to retain sequence identity.

The observation adapter reads agent files and writes its cache and spool files. `source.control` provides dispatch and control through a Claude child process. Follow-ups to sessions started elsewhere launch the child with `--resume` and the session's cwd.

## Sidechains and titles

The machine check on Claude Code 2.1.x found subagent transcripts at `<project>/<session-id>/subagents/agent-<id>.jsonl`. These records contain the parent `sessionId`, `agentId`, and `isSidechain: true`. Legacy `agent-*.jsonl` files and inline `isSidechain` records are also recognized.

Main-chain records populate the parent session timeline. Records of each subagent, or inline sidechain agent ID, go into a hidden child session `<parent native id>:agent:<agent id>` with `subagentOf` and `parentSessionId` set to the parent hub id and `capabilities.control` false. The web sidebar excludes Claude children; they are reachable from the launching task row. Their text is excluded from the parent's main conversation and status heuristic. Earlier caches may still contain `sidechain:*` `Subagent activity` rows; they are kept and never renumbered.

## Subagents and background tasks

`SessionMeta.tasks` holds every running task plus the 20 most recently finished ones (`src/model/tasks.ts`). Derivation (`tasks.ts`, `mapping.ts`):

- Launch: `tool_use` `Task`/`Agent` creates a `subagent` task, `Bash` with `input.run_in_background === true` a `shell` task, keyed temporarily by the call id. The launch prompt is remembered to link an unnamed sidechain.
- Result: a background result keeps the row `running` with `background: true` and renames the task to its native id. Verified Claude Code 2.1.x formats: shell text `Command running in background with ID: <id>. Output is being written to: <path>.output` with `toolUseResult.backgroundTaskId`; async agent text `Async agent launched successfully. ... agentId: <id> ... output_file: <path>.output` with `toolUseResult.{isAsync: true, status: "async_launched", agentId, outputFile}`. Foreground agents return `toolUseResult.status: "completed"` and finish the task; `is_error` means failed.
- Notification: a user record whose text is exactly `<task-notification>` with `task-id`, `tool-use-id`, optional `output-file`, `status` and `summary` becomes a `tool_call_update` on the launching call (`completed`, `failed`/`error` -> failed, `killed`/`stopped` -> killed). It never becomes a user message, injected row, prompt timestamp or status heuristic input. Notifications without `tool-use-id` or an unknown status stay injected context.
- A successful `TaskStop`/`KillShell` result kills the referenced task. `SessionEnd` or a closed terminal marks remaining running background tasks `unknown`.
- Sidechain records update the parent task's `childSessionId`, `lastActivityAt` and `summary` (last assistant text), matched by agent id or else by the launch prompt.

Background tasks never keep the session `running`; an `end_turn` with an open background task is idle. Fixtures in `tests/fixtures/claude/` (`background-*`, `foreground-agent`, `notification-*`, `sidechain`) are sanitized real records.

`readTaskOutput(nativeId, taskId, since, limit)` serves `GET /api/sessions/:id/tasks/:taskId/output?since=&limit=` (local sessions only; remote returns 404 `unavailable`). The client never sends a path: the task is looked up by id, its `outputPath` must be absolute, named `<taskId>.output` inside a `tasks` directory, resolve with `realpath` under the real `os.tmpdir()` or `homeDir`, and be a regular file. `since=0` beyond `limit` (max 65536) returns the last `limit` bytes cut at a UTF-8 boundary with `truncatedHead`. `outputPath` is stripped from public session metadata, SSE frames, events and MCP output.

Native `ai-title` records use `aiTitle`. `summary`, `custom-title`, and `title` records are also supported. They take precedence over the first real user prompt. `claude -p` writes no title by itself, so a hub-started session without a dispatch tag sends one `generate_session_title` control request (`persist: true`) with its first prompt; this is one extra small-model call, and a failure leaves the prompt as the title. Command output, command wrappers, caveats, system reminders, metadata prompts, compaction summaries, and tool-result-only user records do not supply fallback titles. Structural records such as file history, API requests, cost, and queue records are skipped. Compaction boundaries produce one folded `other` event.

## Hooks and spool rotation

`scripts/claude-hook.mjs` reads one stdin JSON object, adds `agenthub_received_at`, and appends one line. It uses `--spool <path>` or `AGENTHUB_CLAUDE_SPOOL` to override the default spool. It has no output and exits zero on errors, with a 1.5 second deadline and a 1 MiB stdin cap.

The reader prefers `agenthub_received_at`, then `wheelhouse_received_at`, then `agent_hub_received_at`. Environment overrides use `AGENTHUB_*`, then `WHEELHOUSE_*`, then `AGENT_HUB_*`. The first defined value wins, including an empty string. Without a home override, the first existing directory among `~/.agenthub`, `~/.wheelhouse` and `~/.agent-hub` is used, defaulting to `~/.agenthub` when none exists. The default spool follows that runtime home. Reinstallation and uninstallation recognize `--agenthub-claude-hook`, `--wheelhouse-claude-hook` and `--agent-hub-claude-hook`.

The source maps prompt and tool hooks to `running`, permission notifications to `waiting_approval` plus `approval_request`, and Stop/SessionEnd to `idle`. Hook timestamps govern hook ordering. A newer transcript conversation can supersede a stale hook status. SessionStart registers metadata and `transcript_path`, including sessions excluded by the initial discovery window. Without newer hooks, an assistant `end_turn` with no pending tool IDs means `idle`, a recent write means `running`, and older incomplete activity means `unknown`. Running sessions receive a grace window before becoming unknown. Heuristic changes update metadata only. Hooks and definitive `end_turn` transitions can emit status timeline events. `updatedAt` uses record/hook timestamps with file mtime as fallback. Legacy heuristic timeline rows are removed without renumbering the remaining events.

Only the source rotates the spool. It renames the active spool to `.rotated-<timestamp>-<uuid>` and creates the active path in append mode. Every poll also tails retired files so a hook that opened before rename can finish its append. Byte cursors follow the renamed file. Fully consumed retired spools are deleted after a five-second grace period, longer than the hook's 1.5-second deadline. Prefix checks detect in-place truncation and rewriting.

## Hook installer

Run `node scripts/install-claude-hooks.mjs` or add `--dry-run` to print the proposed settings diff. `--apply` backs up an existing file and writes the merged settings. `--uninstall` proposes removal of only marked AgentHub commands, and requires `--apply` to write that removal. `--settings <path>` supports fixture testing and an alternate settings path.

The installer appends its entries after existing hooks, including any PreToolUse guard. It preserves foreign hook values and ordering and registers all seven requested events with `async: true`. Installation is explicit. The adapter never invokes it.

## Dispatch and control

`close(id)` interrupts an active turn, terminates the child process tree and clears timers, approvals and live session state. `SessionMeta.loaded` becomes false through the normal metadata upsert path, including idle expiry and child exit. The transcript and session metadata remain, and the next `send` launches `--resume <id>` with the recorded control settings.

The driver launches `claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio`, adding a generated `--session-id`, optional `--model` and optional `--effort`. It initializes the control channel before writing a stream-json user message. User settings and hooks are inherited. On Windows the driver resolves the native executable or PowerShell launcher from PATH and terminates the process tree at shutdown or idle expiry.

Follow-ups reuse the same child. After 30 idle minutes the process exits and a later follow-up launches `--resume <id>`. A main turn, including a turn triggered by a background task notification, cancels idle release until its `result` arrives. That result starts a fresh idle period and updates session status to idle or error. The hub queues follow-ups while an autonomous turn runs. A task-origin result cannot settle a hub turn admitted just before the autonomous turn's start became visible. `ClaudeSource` accepts `idleMinutes` and an optional `command` for embedding. Runtime `SourceSettings.claudeIdleMinutes` updates the timeout through `control.configure({ idleMinutes })`. Hub ownership remains in memory after idle exit and ends when the source stops.

Running background tasks launched by the held child defer idle release. Each task can extend retention until six hours after its first announcement, allowing long shells and agents to finish while bounding retention when completion is missing. Repeated snapshots and progress retain the original deadline. A turn in progress still prevents release after that deadline. Completion of the last task starts a fresh normal idle period, and a resulting main turn restarts that period again when it ends. The driver tracks only the current child's tasks. A resumed transcript's old task rows do not extend the new child's lifetime. Explicit close, source stop and changes to model, effort or permission mode still terminate the child and its running background tasks. Rewind retains the held process and its task deadlines, and refuses while a main turn runs.

Claude Code 2.1.335 was probed with disposable Haiku sessions running a background Bash sleep and an Agent that ran a sleep. The sanitized stream shapes are in `tests/fixtures/claude/background-protocol.json`.

- `system/background_tasks_changed` carries the current background task list in `tasks`, using `task_id` and `task_type` (`local_bash` or `local_agent`). `system/task_started` includes `task_id`, `run_id` and `is_backgrounded`. Foreground work inside a background agent emits `is_backgrounded: false`.
- A background launch also returns a user `tool_result` with top-level `tool_use_result.backgroundTaskId` for a shell, or `tool_use_result.{isAsync, status, agentId}` for an agent. These stream fields use snake case. The persisted transcript uses `toolUseResult`. The driver also handles the existing launch text formats, task notification XML and successful `TaskStop`/`KillShell` results.
- Completion emits `system/task_updated` with `patch.status`, then `system/task_notification` with `status`, and an updated background task snapshot. Successful tasks used `completed`. The existing transcript task parser also recognizes `failed`, `error`, `killed` and `stopped` as terminal states.
- The resulting autonomous main turn emits a fresh `system/init`, top-level assistant messages and a `result` whose `origin.kind` is `task-notification`. Messages from the running agent use `parent_tool_use_id` and leave the main session idle. Claude itself also queues a same-settings follow-up if it reaches stdin during the autonomous turn and emits a separate result for that follow-up.

Follow-ups accept model, effort and permissionMode overrides. Changes to these flags restart the child with `--resume`. Hub jobs normally wait for idle before applying those changes. An override that reaches the driver during an autonomous turn can terminate that turn. Image items become base64 content blocks with a 5 MiB limit per png, jpeg, gif or webp image. File items append `@path`, while skill and command items prefix `/name`. The command catalog uses a running child's `slash_commands`, falling back to user and project command and skill directories. The model catalog uses static Claude aliases.

Claude jobs may set `profile: "deepseek"` to load `~/.claude/delegate/deepseek-settings.json` into the child's single `--settings` argument. The profile and its settings are retained for follow-ups and resumed sessions. If the file is missing or invalid, the job fails as unavailable and does not fall back to the official connection. Set `deepseekSettingsFile` in Claude source options to use another path.

The runtime refreshes terminal metadata every five seconds for sessions updated within seven days and immediately before a follow-up. `<homeDir>/sessions/<pid>.json` requires a live PID with matching FILETIME creation time within one second. One process query handles the entire poll. Hub child PIDs are excluded. SessionEnd closes a session until a newer SessionStart or process start. Unexpected or unreadable records report unknown. `processStarts` injects the process query for tests.

`control_request` messages with subtype `can_use_tool` become pending approvals and durable `approval_request` events with `requestId` and `options`. Allow returns the original `input` as `updatedInput`. Decline returns a deny response. Cancel also requests interruption. The driver advertises `accept`, `decline` and `cancel` for these requests. `interrupt` sends a control request with subtype `interrupt`. A `result` message settles the active turn and supplies its final text or error. Unexpected child exit settles it as a transient failure.

Claude Code 2.1.332 was verified with one Haiku turn that requested Write permission for a temporary `probe.txt` and returned `done` after allow. `tests/fixtures/claude/protocol.json` preserves sanitized initialize, user input, permission request, allow response and result shapes. Unit tests spawn a temporary fake CLI script and do not invoke the real CLI.

Run `node --test tests/claude-control.test.ts tests/claude.test.ts` for the protocol and adapter tests.
