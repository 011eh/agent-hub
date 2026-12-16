# AgentHub

English | [简体中文](README.zh.md)

AgentHub is a local dashboard backend for agent sessions. It observes Claude and Codex sessions and can dispatch and control agent work (see [docs/DISPATCH.md](docs/DISPATCH.md)). It runs on Node.js 24 and exposes a JSON API plus an SSE stream. Session adapters implement the `AgentSource` interface in `src/model/index.ts` and are loaded through `src/sources/index.ts`.

See the [UI layout and interaction spec](docs/UX.md).

## Quick start

Requirements: Node.js 24 or newer. Codex CLI and Claude Code are optional and only needed on machines that run those agents. Verified versions are listed in [docs/UPSTREAM.md](docs/UPSTREAM.md).

```powershell
npm install
npm --prefix web install
npm run build:web
Copy-Item agenthub.config.example.json agenthub.config.json
npm start
```

Open `http://localhost:4711` when you want to view the dashboard. Starting AgentHub does not open a browser tab. With `"fake": true` (the example default) the hub shows generated demo sessions. For real data set `"fake": false` and `"sources": { "claude": true, "codex": true }` in `agenthub.config.json`, then restart. Sessions are discovered from `~/.claude/projects/**/*.jsonl` and `~/.codex/sessions/**/rollout-*.jsonl`. No cloud service is involved.

Optional setup, in order of usefulness:

| Goal | Command or setting |
|---|---|
| Accurate Claude status (running, waiting, idle) | `npm run setup:hook`, then `node scripts/install-claude-hooks.mjs --apply` (see [Claude hooks](#claude-hooks)) |
| Control Codex sessions (follow-up, interrupt, approvals) | Run `codex app-server --listen ws://127.0.0.1:4500`, or let the hub start it when `sources.codex.appServerUrls` has a loopback first entry |
| Let Claude or Codex read sessions through MCP | `claude mcp add --scope user --transport http agenthub http://127.0.0.1:4711/mcp` (see [MCP](#mcp)) |
| Dispatch tasks from a shell | `npm run setup:hook` installs `~/.agenthub/bin/hub-dispatch.mjs` (see [Dispatch CLI](#dispatch-cli)) |
| Watch another machine on the LAN | Set `lan.listen` and `lan.token` on that machine, and add `peers[]` with its `url` and `token` here (see [Configuration](#configuration)) |

Keep Codex's global `approval_policy` at `never`. The hub sets approval and sandbox per dispatched thread (see [Dispatch CLI](#dispatch-cli)).

`npm run dev` runs the hub with Node's `--watch`. `npm --prefix web run dev` starts Vite on 5173 with `/api` proxied to the hub. `npm test` and `npm run typecheck` check the backend.

## Run

The default loopback listener is `http://127.0.0.1:4711`. Set `port` to `0` for an ephemeral port when embedding the hub in tests. Node 24 executes the TypeScript files directly through its built-in type stripping.

`npm start` runs the service once. `npm test` runs the Node test suite. `npm run typecheck` runs strict TypeScript checking.

## Export a session

Use **Export session** in the session header, the sidebar row menu or the session details panel. **Full record** exports the session metadata and recorded timeline. **Conversation only** includes the metadata, user and assistant messages, and their questions and attachment references. It excludes injected context and activity such as reasoning, tool calls and results, plans, approvals, status changes and subagent messages. Both options support **Copy as Markdown** and **Save as Markdown**.

## Uncollected Codex results

When a linked Codex wrapper job finishes and its result stays uncollected for more than 30 seconds, the parent Claude session shows the job tag or ID and its success or failure when it is no longer busy. A parent turn started after the result finished suppresses the notice. **Continue** sends a follow-up asking Claude to collect the listed jobs with `codex-run.mjs --wait <job>` and continue the original task. Terminal-held sessions use the usual confirmation dialog. **Dismiss** records the choice in the hub database. Notices survive hub restarts. The hub forwards these actions to configured peers using each peer's token.

The hub reads job IDs from `~/.agenthub/session-links.jsonl` and results from `~/.agent-state/codex-run/jobs/`. Set `codexJobsDirectory` or `AGENTHUB_CODEX_JOBS_DIRECTORY` to use another jobs directory. Removing a collected job directory clears its notice. Missing or legacy links and malformed job files are ignored.

## Migrating older installations

Environment overrides use `AGENTHUB_*`, then `WHEELHOUSE_*`, then `AGENT_HUB_*`. The first defined value wins, including an empty string. Without a home override, the first existing directory among `~/.agenthub`, `~/.wheelhouse` and `~/.agent-hub` is used, defaulting to `~/.agenthub` when none exists. Config lookup tries `agenthub.config.json`, then `wheelhouse.config.json`, then `agent-hub.config.json`, and logs a migration warning when a legacy file is selected. Existing configs retain their database value.

Stop the hub, then run `node scripts/migrate-to-agenthub.mjs` to preview the migration. Run it again with `--apply` to move the home directory, rename the default project config and database with its WAL/SHM files, update Claude hook commands, and rename the Codex MCP table. The script refuses a running hub or a non-empty destination home and backs up edited Claude and Codex settings.

Run `node scripts/setup-hook.mjs` afterward to redeploy the scripts in `~/.agenthub/bin/`. Replace legacy environment variables with `AGENTHUB_*`, update any explicit home or spool paths in your configuration, and update Claude's user MCP registration using `claude mcp remove agent-hub -s user` or `claude mcp remove wheelhouse -s user` for the legacy registration, followed by `claude mcp add --scope user --transport http agenthub <url>`. The script prints these follow-up commands. When both legacy homes exist, select one with `--legacy-home`. Options `--home`, `--legacy-home`, `--project`, `--claude-settings`, and `--codex-config` support alternate locations.

## Ports

To use the dashboard from another machine, open `http://<hub-ip>:<lan-port>/?token=<lan-token>`. A valid LAN token grants the same access as the local dashboard, including sessions, diagnostics, logs, settings and process controls. Restart and shutdown act on the AgentHub process serving that address. In **System → Settings**, select a configured peer to manage its settings with its own token. After upgrading, existing LAN tokens grant full access even when an older configuration contains `"control": { "lan": false }`.

| Connection | Default or example | Configuration |
|---|---|---|
| Local web, API, SSE and MCP listener | `127.0.0.1:4711` | `port` or `AGENTHUB_PORT` |
| Optional LAN web, API, SSE and MCP listener | `0.0.0.0:4712` | `lan.listen` or `AGENTHUB_LAN_LISTEN`, with a required token |
| Outbound Codex app-server | `ws://127.0.0.1:4500` | `sources.codex.appServerUrls` |
| Outbound peers | `http://<ip>:<lan port>` | `peers[].url` and `peers[].token` |
| Development Vite listener | `5173` | Frontend development only |

Both configured listeners bind before sources start. An occupied local port is probed through `/api/health`. If it belongs to AgentHub, the new process prints the existing machine and PID and exits successfully. Other conflicts report the address and, when obtainable on Windows, the owning process PID and name. A LAN bind failure closes the local listener and exits with code 1. The hub keeps the configured ports and never chooses another port automatically.

`EACCES` reports a system-reserved port, which can occur with Windows Hyper-V/WinNAT exclusions. Run `netsh int ipv4 show excludedportrange protocol=tcp` to inspect those ranges, then change `port` or `lan.listen` using the configuration file or corresponding environment override.

After both listeners open, the hub atomically writes `~/.agenthub/hub.json` with `pid`, the actual local `port`, optional `lanListen`, `machine`, `startedAt`, and `version`. `AGENTHUB_HOME` overrides the directory for this runtime file. Graceful shutdown removes the file if it still contains that process's PID. A stale file from an exited process is tolerated and replaced on successful startup.

## Configuration

`agenthub.config.json` is optional. When `machine` is omitted, AgentHub uses the operating system hostname. The included example enables the FakeSource, which provides 51 development sessions, a 20,000-event history, long tool output, plans, approvals, reasoning and continuing live activity. The default database is `data/agenthub.sqlite`. Set `database` to `:memory:` for a process-only store.

```json
{
  "machine": "workstation",
  "port": 4711,
  "allowedOrigins": ["http://localhost:5173", "http://127.0.0.1:5173"],
  "database": "data/agenthub.sqlite",
  "ringSize": 1000,
  "fake": true,
  "sources": {},
  "lan": { "listen": "0.0.0.0:4712", "token": "replace-me" },
  "peers": [{ "name": "build-pc", "url": "http://10.0.0.20:4712", "token": "peer-token" }]
}
```

The LAN listener requires a nonempty token. Send `Authorization: Bearer <token>` on API and MCP requests to that listener, including connections from loopback. Read requests such as session history and SSE also accept `?token=<token>`. Use the Bearer header for settings and lifecycle actions. Environment overrides include `AGENTHUB_CONFIG`, `AGENTHUB_MACHINE`, `AGENTHUB_PORT`, `AGENTHUB_DATABASE`, `AGENTHUB_RING_SIZE`, `AGENTHUB_FAKE`, `AGENTHUB_SOURCES`, `AGENTHUB_LAN_LISTEN`, `AGENTHUB_LAN_TOKEN`, `AGENTHUB_PEERS`, and `AGENTHUB_WEB_ROOT`.

Every local route validates `Host` against `127.0.0.1:<port>`, `localhost:<port>` and `[::1]:<port>` using the actual bound port. A supplied `Origin` must be one of those HTTP origins or an exact entry in the optional `allowedOrigins` string array. Requests without `Origin` are allowed. Rejected headers return HTTP 403 with a plain text reason. `allowedOrigins` defaults to an empty array. Add the Vite origin shown above when developing the frontend. The Vite API proxy rewrites `Host` to the hub address and preserves the browser origin. The LAN listener accepts a supplied origin only when it matches its own HTTP origin and still enforces its token authentication.

`AGENTHUB_FAKE` accepts `true` or `false`. `AGENTHUB_PEERS` accepts a JSON array. Each peer `name` must equal that hub's configured `machine`. Peer session requests time out after three seconds, then use exponential backoff up to 60 seconds. `/api/machines` reports failed peers as offline. Internal `local=1` requests prevent recursive peer aggregation.

`contextWindows` is an optional map of model IDs or prefixes to positive integer token counts. The longest matching prefix wins. Populate it with window sizes verified for your configured models. The example leaves the map empty. Claude window precedence is the session's last reported statusline window, then this map, then an unknown window. Unknown windows display the token count and a neutral ring.

`directoryFilters` optionally configures sidebar directory groups. `collapse` globs add matching paths to the collapsed "Temporary and tool directories" group. `hide` globs omit matching directories from the list. Both arrays default to empty and match normalized paths, accepting either slash style. `*` matches within one path segment, `**` spans segments, and `?` matches one character. Built-in collapsing covers Windows local Temp and JetBrains paths, POSIX `/tmp`, `scratchpad` path segments, and user home directories. Directories with running or approval-waiting sessions remain visible despite these rules.

For example, `"directoryFilters": { "collapse": ["D:/experiments/**"], "hide": ["**/archived-project"] }` collapses experiment paths and hides an archived project. The local `/api/health` response supplies this configuration to the UI. A hub restart loads config changes. The sidebar stores manual hiding and collapse choices in browser localStorage. Search temporarily reveals matching sessions across every rule, and directories whose latest activity is over seven days old move to "Older directories".

Claude context usage adds `input_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens` from the latest main-chain assistant message. Sidechains and subagents are excluded. A newer statusline `current_usage` supersedes transcript usage. A compaction boundary clears the previous estimate until new usage is available. A null statusline usage still saves the window size. The window survives hub restarts in `claude.sqlite`. Installation is optional, and missed statusline reports leave transcript usage and the configured fallback available.

Codex context usage uses the latest request's `total_tokens`, falling back to input plus output. Cached and reasoning tokens are already included and are not added again. This follows Codex's `tokens_in_context_window()` definition. The ring shows used/window directly. Codex's native “context left” display additionally subtracts a fixed baseline from the numerator and denominator, so its rounded percentage can differ. Both rollout `token_count` and app-server `thread/tokenUsage/updated` are supported. [Codex token usage implementation](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs)

### Optional Claude statusline reporter

Keep the existing statusline output code. In your inline `node -e` command, after parsing stdin into `data`, add the following single statement. Replace `data` with the existing parsed-JSON variable if it has another name.

```js
void import('file:///D:/other_projects/agent-hub/scripts/claude-statusline-report.mjs').then(m => m.reportStatusline(data)).catch(() => {});
```

The import starts an optional local report and prints nothing. Do not replace the existing statusline output or attach another stdin reader. The standalone equivalent is `node D:\other_projects\agent-hub\scripts\claude-statusline-report.mjs`, receiving the raw statusline JSON on stdin. The reporter leaves Claude settings untouched.

The reporter discovers the port from `~/.agenthub/hub.json` and falls back to 4711. It posts to the local `POST /api/claude/statusline` route with an overall timeout of about 300 ms, swallows failures, and writes no stdout. The endpoint accepts at most 64 KiB of JSON. It updates hub metadata only. Peer machines run their own reporter against their own hub, then share the resulting metadata through the normal peer API/SSE path.

Enable additional adapters with `"sources": { "kind": true }` or an options object. Each `src/sources/<kind>/index.ts` exports `createSource({machine, options})`. Core modules use the shared `AgentSource` contract. Codex and Claude adapters are included in the root strict typecheck. The generated Codex protocol directory remains excluded because it contains generated transport declarations.

### Storage layout

The directory containing the configured `database` is the default hub data directory. Changing `database` relocates all three databases together. Explicit adapter `dataDir` and `statePath` options remain available for existing embedded callers.

| Path under the data directory | Contents |
|---|---|
| `agenthub.sqlite` | Session catalog and history for adapters that delegate persistence to core, including FakeSource |
| `claude.sqlite` | The single Claude event store, stable sequences, UUID deduplication, metadata, transcript and hook-spool byte cursors |
| `codex.sqlite` | The single Codex event store, stable sequences, rollout byte cursors and observer item aliases |
| `*-wal`, `*-shm` | SQLite WAL sidecars while the hub runs |

Core broadcasts Claude/Codex events directly to SSE and delegates history paging to their durable stores, preserving source sequence numbers. Other adapters use a bounded core ring. Startup removes old duplicate Claude/Codex event rows from the core database after HTTP opens. SQLite may retain reusable free pages in an existing database file. Keep the source databases to retain sequence identity across restarts.

When `codex.sqlite` does not exist, the source imports the former `codex-<hash>.sqlite` from the selected runtime home using SQLite backup, including WAL state. The former file is retained as an inactive migration backup. The configured Claude hook spool remains an input mailbox for installed hook scripts, defaulting to `spool/claude-hooks.jsonl` under the same runtime home.

HTTP opens before source discovery. Each adapter publishes session metadata as files are discovered. Initial listing reads bounded head/tail metadata, and opening history or a later file change ingests the transcript. Unchanged polling updates neither activity timestamps nor the timeline. Hook/app-server transitions and definitive transcript turn markers can add status timeline events. Rollout and transcript activity heuristics update metadata with a grace window.

## Dispatch CLI

Install the blocking dispatch command with `npm run setup:hook`. This copies `scripts/hub-dispatch.mjs` to `~/.agenthub/bin/hub-dispatch.mjs` beside the Claude hook. It runs on Node.js 24 with built-in modules only.

```powershell
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" run --kind codex --cwd . --prompt "Review this project"
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" run --kind codex --cwd . --approval ask-rules --prompt "Review this project"
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" run --kind codex --cwd . --guarded --prompt "Review this project"
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" send --session <sessionId> --prompt-file prompt.txt
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" wait <jobId>
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" cancel <jobId>
```

`run` accepts `--kind` (`codex`, `claude`, or `agy`), `--cwd`, optional `--tag`, `--model`, and `--effort`. Relative working directories resolve against the CLI's current directory. `send` accepts `--session` and optional `--tag`. Both commands read UTF-8 prompts from `--prompt`, `--prompt-file`, or stdin (`-`). They wait for completion by following the job SSE events, then write the final text to stdout and the job ID, session ID, and state to stderr. The process exits with the job's `exitCode`. Add `--no-wait` to print the created job JSON and exit 0 immediately. `wait` follows the same stream until the job ends. Waiting has no time cap, and dropped streams reconnect with a job state check. `cancel` requests cancellation and returns the resulting job's exit code (130 for cancellation).

For new Codex sessions, `--approval` accepts `never`, `on-request`, `untrusted`, `ask-rules`, or a quoted granular JSON object. `ask-rules` expands to `{"granular":{"sandbox_approval":false,"rules":true,"mcp_elicitations":true,"request_permissions":false,"skill_approval":false}}`. `--sandbox` accepts `read-only`, `workspace-write`, or `danger-full-access`. `--guarded` sets `workspace-write` and `on-request` together. Explicit approval and sandbox options override the corresponding preset values regardless of argument order.

Omitted options use the current `dispatch.codex.approvalPolicy` and `dispatch.codex.sandbox` defaults when the job is submitted. If a default is also absent, the app-server configuration decides. Follow-ups retain their thread's settings. Both defaults are editable through `/api/system/settings`. A partial Codex update preserves its sibling setting, and `{"dispatch":{"codex":{}}}` clears both. The example config uses `workspace-write` with `on-request`, also available through the new-task form's Guarded button.

Keep the global Codex config at `approval_policy="never"` and supply the guarded settings per job so out-of-workspace writes and network access can ask through the hub. Avoid global execpolicy `prompt` rules, which reject matching commands in every `never` session, including `codex exec` delegation. The hub passes approval and sandbox settings per thread over the app-server protocol.

The CLI reads `~/.agenthub/hub.json` for the local port and machine name. `AGENTHUB_HOME` changes that directory, and `AGENTHUB_URL` overrides the hub URL. A missing or unreachable hub produces one stderr line and exit code 69. When `CLAUDE_CODE_SESSION_ID` is set, new jobs default to parent `<machine>:claude:<CLAUDE_CODE_SESSION_ID>`. Use `--parent <sessionId>` to choose another parent or `--no-parent` to disable it.

## API

Write routes cover dispatch, session control, runtime settings, statusline updates and process lifecycle actions. [Dispatch API](docs/DISPATCH.md)

| Endpoint | Purpose |
|---|---|
| `GET /api/health` | PID, machine, uptime, RSS, source diagnostics, peers and sidebar settings |
| `POST /api/system/restart` | Gracefully restarts the addressed hub process and returns HTTP 202 with log paths |
| `POST /api/system/shutdown` | Gracefully shuts down the addressed hub process and returns HTTP 202 |
| `POST /api/claude/statusline` | Receives Claude statusline context metadata |
| `GET /api/machines` | Local and peer availability |
| `GET /api/sessions?kind=&status=&machine=` | Session metadata, with optional filters |
| `GET /api/sessions/stream` | Live `session` metadata and `machine` availability events, without history replay |
| `GET /api/sessions/:id` | One session metadata record |
| `GET /api/sessions/:id/events?since=&before=&limit=` | `{items, nextCursor, hasMore}`, with a maximum page size of 500 |
| `GET /api/sessions/:id/export` | Full session record as Markdown by default. Use `?content=messages` for conversation only, or `?content=compact` for a minimal transcript (`U:` / `A:` prefixes, no timestamps). Timestamps are formatted as local `YYYY-MM-dd HH:mm:ss`. |
| `GET /api/stream?session=` | SSE stream. `Last-Event-ID` resumes with an opaque per-session cursor |

Conversation-only exports add `-messages` before the `.md` filename extension and return `X-AgentHub-Export-Content: messages`. A conversation-only export from a LAN peer fails if the peer's version does not support it.

`since` is an exclusive numeric per-session sequence cursor, starting at zero. Native IDs are opaque and may contain colons. `tail=1` on the events endpoint selects the latest `limit` durable events in chronological order. In that mode `hasMore` indicates omitted earlier events and `nextCursor` is the latest returned sequence. The MCP tail tool uses this option.

`before=<seq>` selects the immediately preceding `limit` events in ascending order. Its `hasMore` reports older events and `nextCursor` is the earliest returned sequence. `tail=1` takes precedence. Paging works through peers. Offline machines retain cached session metadata and expose their last error on `/api/machines` and `machine` SSE events.

SSE event names match `HubEvent.type` and `data` contains the event JSON. The opaque SSE `id` encodes all observed per-session cursors. Pass it unchanged in `Last-Event-ID` on reconnect. A filtered stream also accepts a numeric `Last-Event-ID`, or `?session=<id>&since=<seq>`. Filtered streams replay available history. An unfiltered stream with no cursor starts with current activity. Heartbeat comments arrive every 15 seconds. Aggregate streams include peers and reconnect each failed peer with backoff while the client's local stream stays open.

Fetch `/api/sessions` before subscribing to `/api/sessions/stream` (also available as `/api/stream?scope=sessions`). Metadata streams send the full `SessionMeta` as `event: session` on changes and `MachineMeta` as `event: machine` when peer availability changes. They have no history replay. Refresh the session snapshot after connecting or reconnecting to cover the subscription gap.

Live `message_delta` events are retained in the in-memory ring for responsive SSE. For adapters using core persistence, SQLite stores one compact assistant `message` snapshot per session and `itemId`, using the latest delta's sequence. Snapshots flush every 250 ms, before a non-delta event, on durable reads, and during shutdown. A completed message replaces its snapshot. A hard process crash can lose up to 250 ms of pending text. Codex owns its durable observer and rollout history and retains source sequences for paging and replay. Clients should replace an existing item when a `message` with the same `itemId` arrives.

The server serves `web/dist` with SPA fallback when built. It displays a placeholder while the build is absent. SIGINT and SIGTERM stop sources, close streams and listeners, and flush SQLite.

Build and check the React frontend with `npm --prefix web install`, `npm run build:web` and `npm --prefix web run typecheck`. `npm start` serves the built UI at the hub address. `npm --prefix web run dev` starts Vite with `/api` proxied to `127.0.0.1:4711`. Frontend smoke tests run with `npm --prefix web run test:smoke` using installed Edge by default. Set `HUB_BROWSER_CDP=http://127.0.0.1:9222` to use a shared browser's isolated context. The smoke test expects `web/dist` to be built and starts two in-memory FakeSource hubs.

## MCP

Run the hub, then register its loopback Streamable HTTP endpoint with Claude Code.

```powershell
claude mcp add --scope user --transport http agenthub http://127.0.0.1:4711/mcp
```

For Codex, add this entry to `~/.codex/config.toml`.

```toml
[mcp_servers.agenthub]
url = "http://127.0.0.1:4711/mcp"
```

The hub must be running when the client connects. In Claude Code, use `/mcp` to reconnect after starting or restarting the hub. Set the URL to the configured local port if it differs from 4711. For a LAN connection, use `http://<hub-ip>:<lan-port>/mcp` and configure the client to send `Authorization: Bearer <lan-token>`. Both endpoints include data from configured peers.

The MCP tools are `list_sessions`, `get_session`, `get_resume_context`, `tail_output`, `wait_for`, `dispatch`, `get_job`, `cancel_job`, and `close_session`. Each POST uses a fresh stateless server and transport. Text responses are capped at 24,000 characters after JSON serialization. Long fields include `[truncated]`. `get_session` returns the newest 30 events by default, with `nextCursor`, `hasOlder` and `olderBefore` (pass it as `before` for the previous page). With `since` it pages forward and returns `hasMore`. Tool inputs and outputs are cut at 400 characters and other text at 1,500. `maxFieldChars` raises both up to 8,000. It lists running tasks only. `includeDetails` adds finished tasks, context, model details and account limits. `list_sessions` orders by latest activity, returns 20 sessions by default with a `runningTasks` count instead of task lists, accepts `query` (title, directory or id), `offset` and `limit`, returns `nextOffset`, and includes machine online state and offline `lastError`. Very large machine lists report `machinesTruncated`. `tail_output` returns up to 200 lines from the latest 500 durable events and reports omitted earlier events. `wait_for` defaults to 30 seconds and clamps larger timeouts to 50 seconds. On timeout it returns `matched:false` with the current session status. Call it again to keep waiting. Disconnecting the HTTP request cancels the wait.

Call `get_resume_context` first when reviewing progress or continuing a session by ID, including when refreshing previously read context. It scans the latest 500 durable events and returns the session summary, latest user and assistant messages found in that window, and 12 recent non-delta events by default (`limit` accepts 1–20). Large fields and older events are dropped to fit the response budget. `olderEventsOmitted` reports omitted history. Use `get_session` for specific details missing from the context. MCP tool descriptions and agent instructions are in English.

## Claude hooks

Claude session status (running, waiting for approval, idle) is accurate only when the Claude hooks are installed on the machine that runs Claude Code. Without hooks, transcripts are still shown and status is inferred.

1. Deploy the hook script to a stable per-user path: `npm run setup:hook` (copies `scripts/claude-hook.mjs` to `~/.agenthub/bin/claude-hook.mjs`; re-run after updating AgentHub).
2. Register the hooks in user-level Claude settings, either through your own settings management (command `node "$env:USERPROFILE/.agenthub/bin/claude-hook.mjs"`, `shell: powershell`, `async: true` for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Notification, Stop, StopFailure, SessionEnd), or with `node scripts/install-claude-hooks.mjs` (dry-run by default; `--apply`, `--uninstall`).
3. Turns that end on an API error (rate limit, overload, authentication, billing) fire Claude Code's `StopFailure` hook instead of `Stop` (present in Claude Code 2.1.x; its input carries `error`, `error_details` and `last_assistant_message`). Register it next to `Stop` so the session shows Error with the message immediately; the next `UserPromptSubmit` clears it. Existing settings need this entry under `hooks` (the installer adds it automatically):

   ```json
   "StopFailure": [
     {
       "hooks": [
         {
           "type": "command",
           "command": "node \"$env:USERPROFILE/.agenthub/bin/claude-hook.mjs\"",
           "async": true,
           "timeout": 5,
           "shell": "powershell"
         }
       ]
     }
   ]
   ```

  Without the hook, the hub still detects the error from the transcript's `isApiErrorMessage` assistant record, a little later (on the next transcript poll). Codex hooks are optional. The App Server reports definitive turn results, while project-owned Codex hooks can supplement activity and compaction state for terminal sessions. Run `npm run setup:hook`, then `node scripts/install-codex-hooks.mjs` to preview the user-level configuration, `--apply` to install it, or `--uninstall` to remove it. The installer preserves other Codex hooks. Review the registration with Codex's `/hooks` command. The System page reports installed, trusted, untrusted, disabled and unknown hook states by polling `hooks/list` read-only, and shows the latest spool report. The default spool path is `~/.agenthub/spool/codex-hooks.jsonl`, configurable with `AGENTHUB_CODEX_SPOOL` or `sources.codex.spoolPath`.

  Enter forwards eligible follow-ups to a running Codex or Claude session, including a controllable turn started outside the hub. On Codex servers that support `thread/queue/add`, each message gets a native queue ID and its own turn result. Claude queues input with `priority: "later"` and reports which messages each result covers. Once the agent echoes the input, it moves from the pending list to the timeline. Press ↑ in an empty composer to recall the last message still available for withdrawal. Session commands, settings changes, pending approvals and terminal ownership can keep a message in the hub queue.

  With an empty composer, Ctrl+Enter expedites input already waiting at the agent. Codex interrupts the current turn and starts the native queue head by ID. Claude promotes pending input from `later` to `now`. With a draft, the shortcut also submits the draft. On older Codex servers, ordinary follow-ups use `turn/steer`, where delivery is final once accepted. The hub keeps a `subagent` command for its own turn. Answers to active Codex asynchronous questions also use `turn/steer`.

  When a `UserPromptSubmit` hook handles a command such as Claude's `delegate status` or Codex's `subagent status`, the session timeline displays the command and the hook's own reply. Hook feedback is visible in compact view and after reloading the session. Codex 0.173 omits the input ID on hook-only turns. If another client changes the queue during automatic execution, the session is known but the originating job can be ambiguous.

  Claude results identify at most 64 input messages, so the hub keeps excess input queued. If a native response leaves input unanswered and no subsequent main response starts within 60 seconds, the task reports an error. Cancelling a task with admitted Claude input releases its child process to discard unread native messages. The next send resumes the conversation.
