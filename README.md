# AgentHub

English | [简体中文](README.zh.md)

AgentHub is a local dashboard for observing Claude Code and Codex sessions. It can also dispatch and control agent work. It runs on Node.js 24 and provides a web UI, JSON API, SSE stream, and MCP endpoint. Session data stays on your machine unless you configure LAN peers.

See [Dispatch](docs/DISPATCH.md) for task dispatch behavior and [UI specifications](docs/UX.md) for the interface design.

## Quick start

Requirements: Node.js 24 or newer. Install Codex CLI or Claude Code only on machines where you want to observe those agents.

```powershell
npm install
npm --prefix web install
npm run build:web
Copy-Item agenthub.config.example.json agenthub.config.json
npm start
```

Open `http://localhost:4711`. The example config enables generated demo sessions. To load real sessions, set `fake` to `false` and enable the sources you use:

```json
{
  "fake": false,
  "sources": { "claude": true, "codex": true }
}
```

Claude and Codex sessions are read from their local session files. No cloud service is required.

## Common options

| Goal | Setup |
|---|---|
| Accurate Claude session status | Run `npm run setup:hook`, then `node scripts/install-claude-hooks.mjs --apply` |
| Control Codex sessions | Run `codex app-server --listen ws://127.0.0.1:4500`, or configure `sources.codex.appServerUrls` |
| Connect an agent through MCP | Register `http://127.0.0.1:4711/mcp` with Claude Code or Codex (see [MCP](#mcp)) |
| Dispatch work from a shell | Run `npm run setup:hook` and use the [Dispatch CLI](#dispatch-cli) |
| View another machine | Configure its LAN listener and add it under `peers` (see [LAN access](#lan-access)) |

Keep Codex's global `approval_policy` set to `never`. AgentHub applies approval and sandbox settings per dispatched thread.

## Configuration

Configuration is optional. Copy `agenthub.config.example.json` to `agenthub.config.json` to customize it. Common fields include:

| Field | Purpose |
|---|---|
| `machine` | Machine name used in the dashboard and by peers |
| `port` | Local listener port, default `4711` |
| `database` | SQLite database path, default `data/agenthub.sqlite` |
| `fake` | Enable generated demo sessions |
| `sources` | Enable adapters, for example `{ "claude": true, "codex": true }` |
| `lan` | Optional LAN listener and access token |
| `peers` | Other AgentHub instances to include |

For LAN access, configure a nonempty token on the host and open `http://<hub-ip>:<lan-port>/?token=<token>`. A LAN token grants dashboard and process-control access. Keep the local listener on loopback unless you intend to expose it.

## LAN access

On the host, configure `lan.listen` and a strong `lan.token`. On this machine, add a peer with that host's `machine` name, URL, and token. API and MCP requests to the LAN listener require `Authorization: Bearer <token>`. See the example config for the settings format.

## Dispatch CLI

Install the CLI with `npm run setup:hook`. It supports running a task, sending a follow-up, waiting for a job, and cancelling a job:

```powershell
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" run --kind codex --cwd . --guarded --prompt "Review this project"
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" send --session <sessionId> --prompt-file prompt.txt
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" wait <jobId>
node "$env:USERPROFILE/.agenthub/bin/hub-dispatch.mjs" cancel <jobId>
```

`--guarded` uses workspace-write sandboxing and asks before out-of-workspace writes or network access. See [Dispatch](docs/DISPATCH.md) for details.

## MCP

Start AgentHub, then register its local endpoint with Claude Code:

```powershell
claude mcp add --scope user --transport http agenthub http://127.0.0.1:4711/mcp
```

For Codex, add this to `~/.codex/config.toml`:

```toml
[mcp_servers.agenthub]
url = "http://127.0.0.1:4711/mcp"
```

The MCP server exposes tools for finding sessions, reading session context, dispatching work, and managing jobs.

## Development

```powershell
npm run dev                 # Run the hub with Node watch mode
npm --prefix web run dev    # Run Vite with the API proxied to the hub
npm test                    # Run backend tests
npm run typecheck           # Check backend TypeScript
```

Build and check the frontend with `npm run build:web` and `npm --prefix web run typecheck`. See [docs/UPSTREAM.md](docs/UPSTREAM.md) for supported upstream tool versions.
