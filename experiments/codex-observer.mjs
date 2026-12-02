import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Rpc, nowMs, waitFor, findNotification } from './codex-rpc.mjs';

const root = resolve(process.env.TEMP, 'agenthub-exp');
mkdirSync(root, { recursive: true });
const logPath = resolve(root, 'codex-rpc.jsonl');
writeFileSync(logPath, '');
const result = { generatedAt: new Date().toISOString(), root, logPath };
const clients = [];
const connect = async name => {
  const client = new Rpc(name, logPath);
  clients.push(client);
  await client.initialize();
  return client;
};
const input = text => [{ type: 'text', text, text_elements: [] }];
const notifications = client => client.events.filter(entry => entry.direction === 'in' && entry.message.method && entry.message.id === undefined);
const snapshot = file => {
  const text = readFileSync(file, 'utf8');
  const records = text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { atMs: nowMs(), bytes: Buffer.byteLength(text), count: records.length, types: records.reduce((map, record) => { map[record.type] = (map[record.type] ?? 0) + 1; return map; }, {}) };
};

try {
  const a = await connect('A');
  const b = await connect('B');
  const c = await connect('C_never_subscribes');
  const started = await a.request('thread/start', { cwd: root });
  const threadId = started.thread.id;
  result.owner = { threadId, path: started.thread.path };
  const turn = await a.request('turn/start', { threadId, effort: 'low', input: input('Say a short progress message, run ping -n 6 127.0.0.1, then summarize briefly.') });
  result.owner.turnId = turn.turn.id;
  await waitFor(() => findNotification(a, 'item/commandExecution/outputDelta', threadId));
  result.beforeResume = { atMs: nowMs(), bMethods: notifications(b).map(entry => entry.message.method), cMethods: notifications(c).map(entry => entry.message.method) };
  const listed = await b.request('thread/list', { cwd: root, limit: 20 });
  result.discovered = listed.data.find(thread => thread.id === threadId);
  const activeRead = await b.request('thread/read', { threadId, includeTurns: true });
  result.activeRead = { status: activeRead.thread.status, lastTurn: activeRead.thread.turns?.at(-1)?.status };
  result.resume = await b.request('thread/resume', { threadId, excludeTurns: true });
  result.rolloutDuring = snapshot(started.thread.path);
  await delay(500);
  result.disconnectAAtMs = nowMs();
  a.close();
  await waitFor(() => findNotification(b, 'turn/completed', threadId));
  result.completed = findNotification(b, 'turn/completed', threadId);
  result.rolloutAfter = snapshot(started.thread.path);
  result.finalRead = await b.request('thread/read', { threadId });
  result.cMethods = notifications(c).map(entry => entry.message.method);

  const remote = spawn('pwsh.exe', ['-NoProfile', '-Command', 'codex exec --remote ws://127.0.0.1:4510 --json --skip-git-repo-check -'], { cwd: root, windowsHide: true });
  let remoteStdout = '';
  let remoteStderr = '';
  remote.stdout.on('data', chunk => { remoteStdout += chunk; });
  remote.stderr.on('data', chunk => { remoteStderr += chunk; });
  const remoteExit = new Promise((resolveExit, reject) => { remote.once('exit', (code, signal) => resolveExit({ code, signal })); remote.once('error', reject); });
  remote.stdin.end('Say ok after a short response.');
  const remoteStarted = await waitFor(() => b.events.find(entry => entry.direction === 'in' && entry.message.method === 'thread/started' && entry.message.params.thread.id !== threadId));
  const remoteId = remoteStarted.message.params.thread.id;
  result.remote = { threadId: remoteId, started: remoteStarted, read: await b.request('thread/read', { threadId: remoteId }), resume: await b.request('thread/resume', { threadId: remoteId, excludeTurns: true }) };
  await waitFor(() => findNotification(b, 'turn/completed', remoteId));
  result.remote.completed = findNotification(b, 'turn/completed', remoteId);
  result.remote.exit = await remoteExit;
  result.remote.stdout = remoteStdout;
  result.remote.stderr = remoteStderr;
} catch (error) {
  result.error = error.stack;
  process.exitCode = 1;
} finally {
  for (const client of clients) client.close();
  writeFileSync(resolve(root, 'codex-observer.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ file: resolve(root, 'codex-observer.json'), owner: result.owner?.threadId, remote: result.remote?.threadId, error: result.error }, null, 2));
}
