# Upstream dependencies and compatibility

English | [简体中文](UPSTREAM.zh.md)

AgentHub reads and drives two CLIs it does not control: Codex and Claude Code. Both change often and neither documents the surfaces below as stable. This page lists every surface the hub relies on, the versions it was last checked against, and how to re-check after an upgrade.

## Verified versions

| Component | Version | Checked |
|---|---|---|
| Node.js | v24.15.0 | 2026-12-02 |
| Codex CLI | 0.172.0 | 2026-12-02 |
| Claude Code | 2.1.332 | 2026-12-02 |

Details of the original experiments are in [EXPERIMENTS.md](EXPERIMENTS.md); the real-machine check procedure is in [VERIFICATION.md](VERIFICATION.md).

## Codex

| Surface | Used for | Code |
|---|---|---|
| `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | Discovery and history of every Codex session. Records are read as they are appended. Long command output appears only after the command ends. | `src/sources/codex/rollout.ts` |
| `codex app-server --listen ws://127.0.0.1:4500` (JSON-RPC over WebSocket) | Live status, token deltas, follow-up, interrupt, approvals | `src/sources/codex/appServer.ts`, `control.ts`, `observer.ts` |
| Generated protocol types | Request and notification shapes | `src/sources/codex/protocol/`, produced by `codex app-server generate-ts` |
| `session_meta.source.subagent.thread_spawn.parent_thread_id` | Parent and child nesting | `src/sources/codex/index.ts` |
| `~/.codex/config.toml` `[mcp_servers.agenthub]` | MCP access to the hub | README, MCP section |

Protocol facts the code depends on:

- The handshake is `initialize`, then an `initialized` notification.
- `thread/start` alone does not persist a thread. A `turn/start` must follow on the same connection.
- `turn/start` takes `input: [{type:"text", text, text_elements:[]}]`.
- `thread/read` reports `active`, `idle`, `notLoaded` or `systemError`.
- Notifications used for streaming: `item/agentMessage/delta`, `item/commandExecution/outputDelta`, `item/reasoning/summaryTextDelta`, `item/fileChange/outputDelta`, `turn/diff/updated`, `thread/status/changed`, `turn/*`, `item/started`, `item/completed`.
- A turn keeps running on the server when the client disconnects. A follow-up during a running turn fails with `remote thread already has an active turn`.
- `codex exec --remote` accepts only a prompt, a thread UUID and output options. `-C`, `-c`, `-m` and `-s` are rejected.
- The app-server must listen on loopback only. Never expose port 4500 to the LAN.
- `~/.codex/hooks.json` may hold the user's own guard scripts. The hub does not write to it.

Known gaps: whether the app-server re-sends an open approval request to a reconnected client has not been verified (see [DISPATCH.md](DISPATCH.md)).

## Claude Code

| Surface | Used for | Code |
|---|---|---|
| `~/.claude/projects/<encoded cwd>/<session id>.jsonl` | Discovery and history. Records have `uuid`, `parentUuid`, `sessionId`, `type`. | `src/sources/claude/index.ts`, `tail.ts` |
| User-level hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`, `Stop`, `StopFailure`, `SessionEnd`) | Accurate running, waiting and idle status | `scripts/claude-hook.mjs`, `scripts/install-claude-hooks.mjs` |
| `claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio` | Hub-driven turns, interrupt, approvals | `src/sources/claude/control.ts` |
| `--session-id <uuid>` for new sessions, `--resume <id>` for later turns | Session identity across process restarts | same |
| `control_request` / `control_response` messages: `can_use_tool`, `interrupt`, `rewind_files` | Approvals, interrupt, file rewind | same |
| Environment variable `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true` | Makes Claude keep Write, Edit and NotebookEdit backups so `rewind_files` has data. `claude -p` leaves it off by default. | `checkpointEnv` in `control.ts` |
| Statusline JSON on stdin | Context window size and current usage | `scripts/claude-statusline-report.mjs` |
| `claude mcp add --transport http` | MCP access to the hub | README, MCP section |

Facts the code depends on:

- A turn that ends on an API error fires `StopFailure`, not `Stop`. Without the hook the hub falls back to the transcript's `isApiErrorMessage` record, a little later.
- Sessions that were already running when the hooks were installed do not report through them.
- A `--resume` child inherits user settings and hooks, so the hub's turns appear in the normal hook stream.
- `rewind_files` takes `user_message_id` and an optional `dry_run`. The response carries `canRewind`, `filesChanged`, `insertions`, `deletions`, `skippedLinks` and `error`. A message sent without checkpointing enabled returns an error that contains `No file checkpoint`.
- `claude --help` in 2.1.332 lists `--resume`, `--fork-session`, `--session-id` and `--no-session-persistence`. It does not list `--resume-session-at`.

Planned, not implemented: rolling the conversation back when a user message is rewound. Because `--resume-session-at` is not available in 2.1.332, the plan is to write a truncated copy of the transcript under a new session id (rewriting `sessionId` and keeping the `parentUuid` chain intact) and leave the original untouched. This depends on the transcript fields above, so it needs the check below after every Claude Code upgrade.

## After upgrading Codex or Claude Code

1. Record the new versions: `codex --version`, `claude --version`.
2. Regenerate Codex types and compare: `codex app-server generate-ts --out <temp dir>`, then diff against `src/sources/codex/protocol/`. Review changes to the methods listed above.
3. Run `npm test` and `npm run typecheck` in the repository root, and `npm --prefix web run typecheck`.
4. With a real session on each side, confirm in the UI: status changes while a turn runs, a follow-up works, interrupt works, an approval can be answered.
5. For Claude, send one message from the hub in a scratch directory, edit a file, then use the rewind dry run on that message. It should list the file.
6. Run `node scripts/verify-real-data.mjs` as described in [VERIFICATION.md](VERIFICATION.md).
7. Update the version table above.

If a transcript or rollout format changes, the symptom is usually sessions missing from the list or empty history rather than an error. Check the per-source `error` in `GET /api/health` first.
