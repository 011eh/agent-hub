# 上游依赖与兼容性

[English](UPSTREAM.md) | 简体中文

AgentHub 读取并驱动两个自己无法控制的 CLI：Codex 和 Claude Code。两者更新频繁，也没有把下面这些接口文档化为稳定接口。本页列出 hub 依赖的每一个接口、最近一次验证的版本，以及升级后怎么重新检查。

## 已验证版本

| 组件 | 版本 | 验证日期 |
|---|---|---|
| Node.js | v24.15.0 | 2026-12-02 |
| Codex CLI | 0.172.0 | 2026-12-02 |
| Claude Code | 2.1.332 | 2026-12-02 |

最初的实验记录见 [EXPERIMENTS.md](EXPERIMENTS.md)，真机验证流程见 [VERIFICATION.md](VERIFICATION.md)。

## Codex

| 接口 | 用途 | 代码 |
|---|---|---|
| `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | 发现并读取所有 Codex 会话的历史，边跑边追加。长命令的输出要等命令结束才写入。 | `src/sources/codex/rollout.ts` |
| `codex app-server --listen ws://127.0.0.1:4500`（WebSocket 上的 JSON-RPC） | 实时状态、逐字增量、追加消息、中断、审批 | `src/sources/codex/appServer.ts`、`control.ts`、`observer.ts` |
| 生成的协议类型 | 请求和通知的结构 | `src/sources/codex/protocol/`，由 `codex app-server generate-ts` 生成 |
| `session_meta.source.subagent.thread_spawn.parent_thread_id` | 父子会话嵌套 | `src/sources/codex/index.ts` |
| `~/.codex/config.toml` 的 `[mcp_servers.agenthub]` | 通过 MCP 访问 hub | README 的 MCP 一节 |

代码依赖的协议事实：

- 握手顺序是 `initialize`，再发 `initialized` 通知。
- 单独的 `thread/start` 不会持久化线程，必须在同一连接上接着发 `turn/start`。
- `turn/start` 的输入是 `input: [{type:"text", text, text_elements:[]}]`。
- `thread/read` 的状态有 `active`、`idle`、`notLoaded`、`systemError`。
- 用于流式显示的通知：`item/agentMessage/delta`、`item/commandExecution/outputDelta`、`item/reasoning/summaryTextDelta`、`item/fileChange/outputDelta`、`turn/diff/updated`、`thread/status/changed`、`turn/*`、`item/started`、`item/completed`。
- 客户端断开后，回合仍在服务端跑完。回合运行中再追加消息会报 `remote thread already has an active turn`。
- `codex exec --remote` 只支持提示词、线程 UUID 和输出选项，`-C`、`-c`、`-m`、`-s` 会报错。
- app-server 只能监听本机回环地址，绝不能把 4500 端口开放给局域网。
- `~/.codex/hooks.json` 里可能有用户自己的拦截脚本，hub 不会写这个文件。

已知缺口：app-server 是否会向重连后的客户端重发未决的审批请求，尚未验证（见 [DISPATCH.md](DISPATCH.md)）。

## Claude Code

| 接口 | 用途 | 代码 |
|---|---|---|
| `~/.claude/projects/<编码后的 cwd>/<会话 id>.jsonl` | 发现并读取历史。记录带 `uuid`、`parentUuid`、`sessionId`、`type`。 | `src/sources/claude/index.ts`、`tail.ts` |
| 用户级 hooks（`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Notification`、`Stop`、`StopFailure`、`SessionEnd`） | 准确的执行中、等待审批、已完成状态 | `scripts/claude-hook.mjs`、`scripts/install-claude-hooks.mjs` |
| `claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio` | hub 驱动的回合、中断、审批 | `src/sources/claude/control.ts` |
| 新会话用 `--session-id <uuid>`，之后的回合用 `--resume <id>` | 进程重启后保持会话身份 | 同上 |
| `control_request` / `control_response`：`can_use_tool`、`interrupt`、`rewind_files` | 审批、中断、文件回滚 | 同上 |
| 环境变量 `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true` | 让 Claude 保留 Write、Edit、NotebookEdit 的备份，`rewind_files` 才有数据。`claude -p` 默认不开。 | `control.ts` 里的 `checkpointEnv` |
| stdin 上的 statusline JSON | 上下文窗口大小和当前用量 | `scripts/claude-statusline-report.mjs` |
| `claude mcp add --transport http` | 通过 MCP 访问 hub | README 的 MCP 一节 |

代码依赖的事实：

- 因 API 错误结束的回合触发 `StopFailure`，不是 `Stop`。没有这个 hook 时，hub 稍后从转录里的 `isApiErrorMessage` 记录发现错误。
- 安装 hooks 之前就在运行的会话不会通过 hooks 上报。
- `--resume` 启动的子进程继承用户设置和 hooks，所以 hub 发出的回合会出现在正常的 hook 流里。
- `rewind_files` 接收 `user_message_id` 和可选的 `dry_run`。返回 `canRewind`、`filesChanged`、`insertions`、`deletions`、`skippedLinks`、`error`。没有开启快照时发的消息，会返回包含 `No file checkpoint` 的错误。
- 2.1.332 的 `claude --help` 列出了 `--resume`、`--fork-session`、`--session-id`、`--no-session-persistence`，没有 `--resume-session-at`。

计划中、尚未实现：回滚用户消息时同时回滚对话。因为 2.1.332 没有 `--resume-session-at`，计划是把转录截断后写成新会话 id 的副本（改写 `sessionId`，保持 `parentUuid` 链完整），原会话保持不动。这依赖上面的转录字段，所以每次升级 Claude Code 后都要重新检查。

## 升级 Codex 或 Claude Code 之后

1. 记录新版本：`codex --version`、`claude --version`。
2. 重新生成 Codex 类型并比较：`codex app-server generate-ts --out <临时目录>`，与 `src/sources/codex/protocol/` 对比，重点看上面列出的方法有没有变化。
3. 在仓库根目录运行 `npm test` 和 `npm run typecheck`，再运行 `npm --prefix web run typecheck`。
4. 两边各用一个真实会话，在界面里确认：回合运行时状态会变化、追加消息可用、中断可用、审批可以回答。
5. Claude：在临时目录里从 hub 发一条消息并让它改一个文件，再对这条消息做回滚预览，应当列出该文件。
6. 按 [VERIFICATION.md](VERIFICATION.md) 运行 `node scripts/verify-real-data.mjs`。
7. 更新上面的版本表。

转录或 rollout 格式变了，症状通常是会话从列表里消失或历史为空，而不是报错。先看 `GET /api/health` 里每个数据源的 `error`。
