import { mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(process.env.TEMP, 'agenthub-exp');
mkdirSync(root, { recursive: true });
copyFileSync(resolve('experiments/hook-log.mjs'), resolve(root, 'hook-log.mjs'));
const hook = resolve(root, 'hook-log.mjs').replaceAll('\\', '/');
const settingsPath = resolve(root, 'claude-hooks-settings.json');
const logPath = resolve(root, 'claude-hook-inputs.jsonl');
const command = `node "${hook}" "${logPath.replaceAll('\\', '/')}"`;
const hooks = Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd'].map(event => [event, [{ hooks: [{ type: 'command', command, timeout: 5 }] }]]));
writeFileSync(settingsPath, JSON.stringify({ hooks }, null, 2));
writeFileSync(logPath, '');
writeFileSync(resolve(root, 'hook-sample.txt'), 'ok\n');
const results = [];
for (const prompt of ['reply with the word ok', 'Read hook-sample.txt once with Read and reply ok.']) {
  const started = performance.now();
  const child = spawn('pwsh.exe', ['-NoProfile', '-Command', `claude -p '${prompt.replaceAll("'", "''")}' --settings '${settingsPath.replaceAll("'", "''")}' --effort low --model haiku --output-format json --strict-mcp-config`], { cwd: root, windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.end();
  const exit = await new Promise((resolveExit, reject) => { child.once('exit', code => resolveExit(code)); child.once('error', reject); });
  results.push({ prompt, exit, elapsedMs: performance.now() - started, stdout, stderr });
}
writeFileSync(resolve(root, 'claude-results.json'), JSON.stringify(results, null, 2));
const payloads = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
console.log(JSON.stringify({ results: results.map(result => ({ ...result, stdout: result.stdout.slice(0, 1600) })), hookEvents: payloads.map(entry => ({ hook: entry.payload.hook_event_name, fields: Object.keys(entry.payload) })) }, null, 2));
