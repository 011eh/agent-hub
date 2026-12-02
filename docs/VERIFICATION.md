# Real-machine verification

Captured 2026-11-27T17:04:02.627Z on Windows 11 with Node 24.15, the repository real configuration, port 4711, machine desktop, Claude and Codex enabled, and FakeSource disabled.

The before measurements below were supplied by the product owner. After measurements came from a parent process polling the real HTTP endpoint every 25 ms during startup. RSS came from process.memoryUsage().rss through /api/health. The final scenario also opened one historical session per kind, polled for 65 seconds, and stopped the hub gracefully. The seven-day discovery count changed slightly during the work as older files left the rolling window and a new Claude session appeared.

| Measurement | Before | After |
|---|---|---|
| Time to HTTP listen | about 160 s | 0.256 s |
| Time to all source sessions | about 160 s | 2.485 s |
| Startup RSS | about 620 MB | 185.8 MB sampled peak |
| RSS after 65 s and history reads | not supplied | 132.4 MB |

The first health response reported both sources as starting with zero sessions. Both later reported ready. Discovery emitted metadata progressively. Initial file scans read bounded metadata windows and left histories lazy.

| Local source | Sessions | Running | Idle | Unknown | Waiting approval | Error | Updated within 30 min | Titles starting with # or < |
|---|---|---|---|---|---|---|---|---|
| codex | 1024 | 0 | 976 | 48 | 0 | 0 | 0 | 0 |
| claude | 60 | 1 | 36 | 23 | 0 | 0 | 2 | 0 |

All 727 sessions older than a day retained identical updatedAt values through the final polling scenario. Repeated API history reads returned identical sequence arrays for both kinds. Adapter and core restart sequence regressions also pass.

The metadata audit covered all 1,350 local Codex rollout files, including files outside the seven-day discovery window, and found zero titles beginning with # or <. Thirty-three files had no usable user prompt in the bounded metadata window. In the current catalog, 15 Codex sessions and two Claude sessions use the native-ID fallback until usable history is imported. Heading prefixes and image attachment wrappers are normalized. Real code prompts remain usable as titles.

The configured Codex observer at ws://127.0.0.1:4500 was unavailable during the real-data run. Real Codex statuses therefore used rollout metadata. Synthetic observer tests covered active attachment, approvals, deduplication, reconnects, and authoritative status transitions.

## Validation

- npm test passed all 40 tests.
- npm run typecheck passed with both real adapters included.
- Web build and typecheck passed.
- Web smoke tests passed all three tests. The CDP run attached to the existing Edge on port 9222. The failed-tool hover layout was checked at widths 1366 and 700.
- An earlier smoke run used the suite's default temporary headless browser. Final smoke runs and the screenshot used the existing Edge CDP connection, and the shared Edge remained open.
- The UI screenshot is docs/screenshots/real-data-dashboard.png. It was captured using Playwright from web/node_modules in a new tab connected to the existing Edge. Only that tab was closed.
- The hub was stopped after verification. No commits or state-changing git commands were used.

The title audit (20 newest titles per kind) was checked during verification and is intentionally not committed because it contains private session content.
