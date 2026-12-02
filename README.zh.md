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

浏览器打开 `http://127.0.0.1:4711`。示例配置里 `"fake": true`，此时看板显示的是生成的演示会话。要看真实数据，把配置改成 `"fake": false` 和 `"sources": { "claude": true, "codex": true }`，然后重启。会话来自 `~/.claude/projects/**/*.jsonl` 和 `~/.codex/sessions/**/rollout-*.jsonl`。

可选配置，按常用程度排列：

| 目的 | 命令或设置 |
|---|---|
| Claude 状态准确（执行中、等待审批、已完成） | `npm run setup:hook`，再执行 `node scripts/install-claude-hooks.mjs --apply` |
| 控制 Codex 会话（追加消息、中断、审批） | 运行 `codex app-server --listen ws://127.0.0.1:4500`；`sources.codex.appServerUrls` 第一项是本机地址时，hub 也会自动启动 |
| 让 Claude 或 Codex 通过 MCP 读取会话 | `claude mcp add --scope user --transport http agenthub http://127.0.0.1:4711/mcp` |
| 在命令行派发任务 | `npm run setup:hook` 会安装 `~/.agenthub/bin/hub-dispatch.mjs` |
| 监控局域网内另一台机器 | 在那台机器上设置 `lan.listen` 和 `lan.token`，在本机配置 `peers[]`，填它的 `url` 和 `token` |

Codex 全局的 `approval_policy` 保持 `never`。审批和沙箱由 hub 对每个派发的线程单独设置。

`npm run dev` 用 Node 的 `--watch` 运行 hub。`npm --prefix web run dev` 在 5173 端口启动 Vite，`/api` 代理到 hub。`npm test` 和 `npm run typecheck` 检查后端。

## 常用配置

配置文件是 `agenthub.config.json`，可选。示例见 `agenthub.config.example.json`。

| 字段 | 说明 |
|---|---|
| `machine` | 本机名称，局域网内每台机器要唯一，且必须等于对端 `peers[].name` |
| `port` | 本机监听端口，默认 4711，只监听回环地址 |
| `database` | SQLite 路径，默认 `data/agenthub.sqlite`；`:memory:` 表示不落盘 |
| `fake` | `true` 时使用演示数据 |
| `sources` | 启用的数据源，如 `{ "claude": true, "codex": true }` |
| `lan` | `{ "listen": "0.0.0.0:4712", "token": "..." }`，没有 token 就不会启动局域网监听 |
| `peers` | 其他机器：`name`、`url`、`token`，可选 `label`、`color`、`icon`、`enabled` |
| `dispatch` | `maxConcurrent`、`retry`、`claudeIdleMinutes`，以及 Codex 默认的 `approvalPolicy` 和 `sandbox` |
| `directoryFilters` | 侧栏目录的折叠和隐藏规则（glob） |
| `contextWindows` | 模型 ID 或前缀到上下文窗口大小的映射 |

局域网请求必须带 `Authorization: Bearer <token>`。Codex app-server 绝不要对局域网开放。

环境变量覆盖项以 `AGENTHUB_` 开头，例如 `AGENTHUB_PORT`、`AGENTHUB_CONFIG`、`AGENTHUB_LAN_TOKEN`、`AGENTHUB_HOME`。完整列表见英文版。

## Claude 钩子

只有在运行 Claude Code 的那台机器上安装了 hooks，Claude 会话的状态才准确。没有 hooks 时仍能显示对话，状态是推断出来的。

1. 部署 hook 脚本：`npm run setup:hook`。更新 AgentHub 后需要重新执行。
2. 注册 hooks：`node scripts/install-claude-hooks.mjs` 默认只预览，加 `--apply` 才写入，加 `--uninstall` 卸载。
3. 因 API 错误（限流、过载、认证、计费）结束的回合会触发 `StopFailure` 而不是 `Stop`。安装脚本会自动添加这一项。没有它时，hub 会稍后从转录里的 `isApiErrorMessage` 记录发现错误。

Codex 不需要 hook。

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

工具有 `list_sessions`、`get_session`、`tail_output`、`wait_for`。hub 重启后，在 Claude Code 里用 `/mcp` 重连。MCP 只在本机监听器上提供，跨机器的数据来自 hub 的 peer 聚合。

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
