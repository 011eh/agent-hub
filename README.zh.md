# AgentHub

[English](README.md) | 简体中文

AgentHub 是本地运行的会话看板，可查看 Claude Code 和 Codex 会话，也可派发和控制任务。它运行于 Node.js 24，提供网页界面、JSON API、SSE 和 MCP 接口。除非配置局域网节点，会话数据只保存在本机。

界面说明见[交互规范](docs/UX.zh.md)，任务派发说明见 [docs/DISPATCH.md](docs/DISPATCH.md)。

## 快速启动

要求：Node.js 24 或更新版本。只有需要观察对应代理的机器才需要安装 Codex CLI 或 Claude Code。

```powershell
npm install
npm --prefix web install
npm run build:web
Copy-Item agenthub.config.example.json agenthub.config.json
npm start
```

打开 `http://localhost:4711`。示例配置默认显示生成的演示会话。要读取真实会话，在 `agenthub.config.json` 中设置：

```json
{
  "fake": false,
  "sources": { "claude": true, "codex": true }
}
```

AgentHub 从本机的 Claude 和 Codex 会话文件读取数据，不需要云服务。

## 常用配置

配置文件可选，常用字段如下：

| 字段 | 用途 |
|---|---|
| `machine` | 本机名称，供看板和节点识别使用 |
| `port` | 本地监听端口，默认 `4711` |
| `database` | SQLite 路径，默认 `data/agenthub.sqlite` |
| `fake` | 是否使用演示会话 |
| `sources` | 启用的数据源，例如 `{ "claude": true, "codex": true }` |
| `lan` | 可选的局域网监听地址和访问令牌 |
| `peers` | 要接入的其他 AgentHub 节点 |

启用 Claude 准确状态需要在运行 Claude Code 的机器上执行 `npm run setup:hook`，再执行 `node scripts/install-claude-hooks.mjs --apply`。控制 Codex 会话需要运行 `codex app-server --listen ws://127.0.0.1:4500`，或在配置中设置 `sources.codex.appServerUrls`。

Codex 全局 `approval_policy` 保持为 `never`。AgentHub 为每个派发线程单独设置审批和沙箱。

## 局域网访问

在主机配置 `lan.listen` 和非空的 `lan.token`，再在本机的 `peers` 中添加对端机器名、地址和令牌。浏览器可打开 `http://<Hub-IP>:<端口>/?token=<令牌>`。局域网令牌可访问看板并控制该 AgentHub 进程，请妥善保管。局域网 API 和 MCP 请求需要 `Authorization: Bearer <令牌>`。

## 命令行派发

运行 `npm run setup:hook` 安装命令行工具：

```powershell
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" run --kind codex --cwd . --guarded --prompt "检查这个项目"
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" send --session <sessionId> --prompt-file prompt.txt
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" wait <jobId>
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" cancel <jobId>
```

`--guarded` 使用 `workspace-write` 沙箱，并对工作区外写入或联网请求审批。更多说明见 [任务派发文档](docs/DISPATCH.md)。

## MCP

启动 AgentHub 后，将本地端点注册给 Claude Code：

```powershell
claude mcp add --scope user --transport http agenthub http://127.0.0.1:4711/mcp
```

Codex 在 `~/.codex/config.toml` 中添加：

```toml
[mcp_servers.agenthub]
url = "http://127.0.0.1:4711/mcp"
```

MCP 工具可用于查找会话、读取会话上下文、派发任务和管理任务。

## 开发

```powershell
npm run dev                 # 监视模式运行 hub
npm --prefix web run dev    # 运行 Vite，API 代理到 hub
npm test                    # 运行后端测试
npm run typecheck           # 检查后端 TypeScript
```

前端检查使用 `npm run build:web` 和 `npm --prefix web run typecheck`。支持的上游工具版本见 [docs/UPSTREAM.zh.md](docs/UPSTREAM.zh.md)。
