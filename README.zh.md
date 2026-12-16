# AgentHub

[English](README.md) | 简体中文

AgentHub 是一个本地运行的会话看板后端，用来观察 Claude Code 和 Codex 的会话，也可以派发和控制任务（见 [docs/DISPATCH.md](docs/DISPATCH.md)）。它运行在 Node.js 24 上，对外提供 JSON API 和 SSE 流，并自带 React 网页。全部在本机完成，不经过任何云中继。

本文只写快速启动和必须配置的内容。API、存储布局、端口冲突处理等完整参考见英文版 [README.md](README.md)。界面样式与交互细节见[界面规范](docs/UX.zh.md)。

## 快速启动

要求：Node.js 24 或更新版本。Codex CLI 和 Claude Code 是可选的，只有运行这些代理的机器才需要。已验证的版本见 [docs/UPSTREAM.zh.md](docs/UPSTREAM.zh.md)。

```powershell
npm install
npm --prefix web install
npm run build:web
Copy-Item agenthub.config.example.json agenthub.config.json
npm start
```

需要查看看板时，手动打开 `http://localhost:4711`。启动 AgentHub 时不会自动打开浏览器标签。示例配置里 `"fake": true`，此时看板显示的是生成的演示会话。要看真实数据，把配置改成 `"fake": false` 和 `"sources": { "claude": true, "codex": true }`，然后重启。会话来自 `~/.claude/projects/**/*.jsonl` 和 `~/.codex/sessions/**/rollout-*.jsonl`。

可选配置，按常用程度排列：

| 目的 | 命令或设置 |
|---|---|
| Claude 状态准确（执行中、等待审批、已完成） | `npm run setup:hook`，再执行 `node scripts/install-claude-hooks.mjs --apply` |
| 控制 Codex 会话（追加消息、中断、审批） | 运行 `codex app-server --listen ws://127.0.0.1:4500`；`sources.codex.appServerUrls` 第一项是本机地址时，hub 也会自动启动 |
| 补充独立终端 Codex 会话的活动状态 | `npm run setup:hook`，再预览并应用 `node scripts/install-codex-hooks.mjs` |
| 让 Claude 或 Codex 通过 MCP 读取会话 | `claude mcp add --scope user --transport http agenthub http://127.0.0.1:4711/mcp` |
| 在命令行派发任务 | `npm run setup:hook` 会安装 `~/.agenthub/bin/hub-dispatch.mjs` |
| 监控局域网内另一台机器 | 在那台机器上设置 `lan.listen` 和 `lan.token`，在本机配置 `peers[]`，填它的 `url` 和 `token` |

Codex 全局的 `approval_policy` 保持 `never`。审批和沙箱由 hub 对每个派发的线程单独设置。

`npm run dev` 用 Node 的 `--watch` 运行 hub。`npm --prefix web run dev` 在 5173 端口启动 Vite，`/api` 代理到 hub。`npm test` 和 `npm run typecheck` 检查后端。

## 导出会话

可通过会话头部的 **导出会话** 按钮、侧栏会话行菜单或会话详情面板导出。**完整记录** 包含会话元数据和已记录的时间线。**仅对话** 包含会话元数据、用户和助手的消息，以及消息中的问题和附件引用，排除注入上下文、思考、工具调用及结果、计划、审批、状态变化和子代理消息等事件。两种内容都可 **复制为 Markdown** 或 **保存为 Markdown**，下载文件名有区别。

`GET /api/sessions/:id/export` 默认导出完整记录。添加 `?content=compact` 导出精简版（用 `U:` / `A:` 标记角色，不含时间）；所有时间统一为本地时间 `YYYY-MM-dd HH:mm:ss`。添加 `?content=messages` 可仅导出对话，文件名在 `.md` 前添加 `-messages`，响应包含 `X-AgentHub-Export-Content: messages`。局域网节点的版本不支持仅对话导出时，该请求会失败。

## Codex 结果待收取

已关联的 Codex 包装器任务结束后，若结果超过 30 秒仍未收取，父 Claude 会话会在不再忙碌时显示任务标签或 ID 及成功、失败状态。结果结束后才开始的父会话回合会抑制提示。点击 **继续** 会发送后续消息，请 Claude 用 `codex-run.mjs --wait <job>` 收取所列任务，再继续原任务。终端持有的会话使用现有确认对话框。点击 **忽略** 会将选择保存到 hub 数据库。提示可跨 hub 重启保留，允许 LAN 控制的已配置节点也支持这些操作。

hub 从 `~/.agenthub/session-links.jsonl` 读取任务 ID，从 `~/.agent-state/codex-run/jobs/` 读取结果。可通过 `codexJobsDirectory` 或 `AGENTHUB_CODEX_JOBS_DIRECTORY` 指定其他任务目录。结果收取后，任务目录删除会清除对应提示。缺失、旧版的关联记录及格式错误的任务文件会被跳过。

## 常用配置

配置文件是 `agenthub.config.json`，可选。示例见 `agenthub.config.example.json`。

| 字段 | 说明 |
|---|---|
| `machine` | 本机名称，局域网内每台机器要唯一，且必须等于对端 `peers[].name`；省略时使用操作系统主机名 |
| `port` | 本机监听端口，默认 4711，只监听回环地址 |
| `database` | SQLite 路径，默认 `data/agenthub.sqlite`；`:memory:` 表示不落盘 |
| `fake` | `true` 时使用演示数据 |
| `sources` | 启用的数据源，如 `{ "claude": true, "codex": true }` |
| `lan` | `{ "listen": "0.0.0.0:4712", "token": "..." }`，没有 token 就不会启动局域网监听 |
| `peers` | 其他机器：`name`、`url`、`token`，可选 `label`、`color`、`icon`、`enabled` |
| `dispatch` | `maxConcurrent`、`retry`、`claudeIdleMinutes`，以及 Codex 默认的 `approvalPolicy` 和 `sandbox` |
| `directoryFilters` | 侧栏目录的折叠和隐藏规则（glob） |
| `contextWindows` | 模型 ID 或前缀到上下文窗口大小的映射 |

在其他机器的浏览器中打开 `http://<Hub-IP>:<局域网端口>/?token=<局域网令牌>`，即可使用与本机相同的会话、诊断、日志、设置和进程控制功能。「重启」和「关闭」操作作用于这个地址上的 AgentHub 进程。升级后，即使旧配置中写有 `"control": { "lan": false }`，原有局域网令牌也具有完整权限。

向局域网端口发送 API 或 MCP 请求时，使用 `Authorization: Bearer <token>`，从回环地址连接该端口也一样。会话历史和 SSE 等读取请求也支持 `?token=<token>`。访问设置和重启接口时使用 Bearer 请求头。「系统 → 设置」还可以选择已配置的节点，使用对应的节点令牌读取和保存该节点的设置。Codex app-server 应只监听回环地址。

环境变量覆盖项以 `AGENTHUB_` 开头，例如 `AGENTHUB_PORT`、`AGENTHUB_CONFIG`、`AGENTHUB_LAN_TOKEN`、`AGENTHUB_HOME`。完整列表见英文版。

## Claude 钩子

只有在运行 Claude Code 的那台机器上安装了 hooks，Claude 会话的状态才准确。没有 hooks 时仍能显示对话，状态是推断出来的。

1. 部署 hook 脚本：`npm run setup:hook`。更新 AgentHub 后需要重新执行。
2. 注册 hooks：`node scripts/install-claude-hooks.mjs` 默认只预览，加 `--apply` 才写入，加 `--uninstall` 卸载。
3. 因 API 错误（限流、过载、认证、计费）结束的回合会触发 `StopFailure` 而不是 `Stop`。安装脚本会自动添加这一项。没有它时，hub 会稍后从转录里的 `isApiErrorMessage` 记录发现错误。

Codex 可通过 App Server 和会话文件接入。独立终端会话还可以使用项目内的 hooks 上报活动和压缩状态。先运行 `npm run setup:hook` 部署上报脚本，再运行 `node scripts/install-codex-hooks.mjs` 预览配置，传入 `--apply` 注册 hooks，传入 `--uninstall` 卸载。安装器会保留 Codex 现有的其他 hooks。之后在 Codex 的 `/hooks` 中审核新增 hooks。系统页面只读轮询 `hooks/list`，显示已安装、已信任、未信任、停用或未知状态，以及最近一次 spool 上报时间。默认上报文件为 `~/.agenthub/spool/codex-hooks.jsonl`，可通过 `AGENTHUB_CODEX_SPOOL` 或 `sources.codex.spoolPath` 指定。

按 Enter 会把符合条件的后续消息下发到正在运行的 Codex 或 Claude 会话，在 Hub 外启动且可由 Hub 控制的轮次也适用。支持 `thread/queue/add` 的 Codex 会为每条消息分配原生队列 ID，Hub 按该消息自己的轮次记录结果。Claude 以 `priority: "later"` 排队，并在返回结果时指明处理了哪些消息。代理回显后，消息从待处理列表移到时间线。输入框为空时按 ↑ 可取回最后一条仍可撤回的消息。会话命令、设置变更、待审批请求和终端占用都可能使消息留在 Hub 队列。

输入框为空时按 Ctrl+Enter，可以让已经下发、仍在代理队列里的消息提前执行。Codex 会中断当前轮次，按原生 ID 启动队首消息。Claude 会把待处理消息从 `later` 提升到 `now`。输入框里有草稿时，快捷键也会提交草稿。旧版 Codex 的普通追加消息使用 `turn/steer`，一经接收即完成投递。Hub 会为 `subagent` 命令保留独立轮次。回答进行中轮次的 Codex 异步问题也使用 `turn/steer`。

在输入框中单独发送 Claude 的 `delegate status` 或 Codex 的 `subagent status` 等命令时，会话时间线会显示命令和 `UserPromptSubmit` hook 返回的原文。精简视图和刷新后的会话都能看到这条反馈。Codex 0.173 在仅触发 hook 的轮次中省略了输入 ID，另一客户端恰好在自动出队时改动队列，反馈所属的具体任务就可能无法确定。

Claude 原生结果最多关联 64 条输入，超出部分继续留在 Hub 队列。如果原生响应结束后仍有输入未被回答，且 60 秒内没有开始后续主会话响应，任务会报错。取消已接收追加输入的 Claude 任务会释放其子进程，丢弃尚未读取的原生消息，下次发送时恢复同一会话。

## MCP

先启动 hub，再把本机的 Streamable HTTP 端点注册给客户端。

```powershell
claude mcp add --scope user --transport http agenthub http://127.0.0.1:4711/mcp
```

Codex 在 `~/.codex/config.toml` 里加：

```toml
[mcp_servers.agenthub]
url = "http://127.0.0.1:4711/mcp"
```

工具有 `list_sessions`、`get_session`、`get_resume_context`、`tail_output`、`wait_for`、`dispatch`、`get_job`、`cancel_job`、`close_session`。查看已有会话进度或继续任务时，先调用 `get_resume_context`，刷新已读上下文时也遵循此顺序。它从最近 500 条持久化事件中提取会话摘要、窗口内最后的用户和助手消息，以及默认 12 条近期非增量事件，`limit` 可设为 1–20。返回值按响应预算裁剪，`olderEventsOmitted` 表示有历史被省略。摘要缺少具体信息时，再使用 `get_session` 补查。MCP 工具描述和面向 Agent 的指令使用英文。hub 重启后，在 Claude Code 里用 `/mcp` 重连。局域网客户端使用 `http://<Hub-IP>:<局域网端口>/mcp` 并配置 Bearer 请求头，也能读取 Hub 聚合的节点数据。

## 命令行派发

`npm run setup:hook` 会安装 `~/.agenthub/bin/hub-dispatch.mjs`。

```powershell
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" run --kind codex --cwd . --guarded --prompt "检查这个项目"
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" send --session <sessionId> --prompt-file prompt.txt
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" wait <jobId>
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" cancel <jobId>
```

`--kind` 可选 `codex`、`claude`、`agy`。`--guarded` 等于 `workspace-write` 加 `on-request`，出工作区的写入和联网会通过 hub 请求审批。命令会等任务结束，把最终文本写到 stdout，退出码等于任务的 `exitCode`（取消为 130）。hub 不可达时退出码为 69。`--no-wait` 只创建任务就返回。

## 升级 Codex 或 Claude Code 之后

见 [docs/UPSTREAM.zh.md](docs/UPSTREAM.zh.md)，里面列出了依赖点和升级后的验证步骤。
