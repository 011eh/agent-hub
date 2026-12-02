# 交接：本地 Agent 监控中心（AgentHub）

## 1. 目标
做一个本地 Web 看板，同时显示 Claude Code 和 Codex 正在运行的会话：实时状态，以及对话内容（消息、工具调用、命令输出）。要能监控局域网内其他机器上的会话；同时提供一个 MCP 工具，让 Claude（主持者）读取自己派出去的 Codex 任务和其他会话。

## 2. 用户需求
1. 浏览器打开 http://127.0.0.1:<port> 就能看，不依赖任何 IDE。
2. Claude Code 和 Codex 的会话在同一个界面里显示：普通终端手动开的会话；`codex exec` 或 4500 服务端发起的 Codex 任务；流水线任务。
3. 随时能看到运行中的输出。Codex 跑在 app-server 上时要能逐字显示。
4. 能监控局域网内其他机器。
5. 提供 MCP 工具给 Claude 读取，Codex 也可以接。
6. 纯本地运行：不经过任何云中继，不额外消耗模型额度。
7. 暂不做：DSH 插件；接入 JetBrains Air；嵌入终端。

## 3. 已确定的方案
- Node.js 24 + TypeScript。
- 局域网：HTTP 拉取。每台机器装同一个程序，对外提供只读 HTTP 接口和 SSE；网页通过本机 AgentHub 转发去读其他机器。
- 实时推送用 SSE；以后控制操作用 HTTP POST。
- ACP 不作为核心，只借用它的事件格式作为内部统一事件模型。

## 4. 架构
数据来源：
- Codex app-server ws://127.0.0.1:4500（只监听本机）→ 实时状态和逐字增量
- ~/.codex/sessions/**/rollout-*.jsonl → 所有 Codex 会话
- Claude Code hooks（推给本机 AgentHub）→ 状态
- ~/.claude/projects/**/*.jsonl → Claude 对话
对外：
- GET /api/sessions、GET /api/sessions/:id?since=<cursor>、GET /api/stream（SSE）
- 网页：机器 → 会话 → 对话
- MCP：list_sessions / get_session(id, since) / tail_output(id, lines) / wait_for(id, status, timeout)
- 局域网：配置里写其他机器的 http://<ip>:<port> 和 token

## 5. 技术栈
HTTP/SSE：Node 标准库或 Fastify；Codex：Node 原生 WebSocket + `codex app-server generate-ts` 生成的类型；存储：内存 + node:sqlite；MCP：@modelcontextprotocol/sdk；网页：React + Vite；测试：node:test + 假 WebSocket 服务端 + JSONL 样例。

## 6. 已验证的事实（Windows、Codex CLI 0.172.0）
- `codex app-server --listen ws://127.0.0.1:4500` 不依赖 IDE，新线程 cwd 是服务端进程的工作目录。
- `codex exec --remote` 只支持提示词、按 UUID 续接和输出选项（-C/-c/-m/-s 报错）。
- JSON-RPC：先 `initialize`，再 `initialized` 通知；`thread/start {cwd}`；`turn/start {threadId, input:[{type:"text",text,text_elements:[]}], effort}`；单独 thread/start 不持久化，必须同一连接接着 turn/start。
- `thread/read` 状态：active / idle / notLoaded / systemError；`thread/list` 可按 cwd 过滤。
- 客户端死了任务仍在服务端跑完；运行中 exec resume 报 `remote thread already has an active turn`。
- `-o` 启动时先建 0 字节文件。
- 所有调用方式都写 ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl，边跑边写；记录类型有 response_item:message、custom_tool_call、custom_tool_call_output、reasoning、event_msg:item_completed、token_count 等；长命令输出等命令结束才写入。
- schema 里的增量通知：item/agentMessage/delta、item/commandExecution/outputDelta、item/reasoning/summaryTextDelta、item/fileChange/outputDelta、turn/diff/updated、thread/status/changed、turn/*、item/started、item/completed。其他方法：turn/steer、turn/interrupt、thread/resume、thread/unsubscribe、thread/turns/list、thread/items/list。
- JetBrains Air 每个 IDE 各起一个随机端口服务端，地址在 %LOCALAPPDATA%\JetBrains\<IDE>\air\codex-app-server\generations\<preferredId>.json 的 tcpUrl。
- Codex hooks 已启用；~/.codex/hooks.json 里有用户的安全拦截脚本 guard.js，不能覆盖。

## 7. 未验证、开工前要做的小实验
1. 只用来看的 WebSocket 连接，能否收到别的客户端启动的线程的推送？是否要先调 thread/resume 订阅？
2. 增量推送实际频率和粒度。
3. Claude hook：装 hook 前已在跑的会话 hook 是否不生效；hook 必须很快，看板没开时静默退出。

## 8. 参考项目
CC Pocket（K9i-0/ccpocket, packages/bridge/src/codex-transport.ts）；ai-agent-session-center、ccdeck、Claude-Code-Agent-Monitor、whatsmyagentdoing；codex-webui（lezi-fun/codex-webui, MIT）。

## 9. 安全要求
- 第一版只读。局域网接口必须带 token。Codex app-server 绝不对局域网开放。返回给 MCP 的内容只给摘要和分页，不把大文件整块读入。

## 10. 参考代码
D:\godot_projects\minidayz\todo\整项目规划\codex流水线\scripts\codex_rpc.mjs（start / status / wait 已在 4510 测试端口验证）。
