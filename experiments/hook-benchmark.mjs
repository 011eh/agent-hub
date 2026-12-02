import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';

const server = createServer();
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const port = server.address().port;
await new Promise(resolveClose => server.close(resolveClose));
async function measure(args) {
  const samples = [];
  for (let index = 0; index < 20; index++) {
    const start = performance.now();
    const child = spawn(process.execPath, args, { windowsHide: true });
    let stdoutBytes = 0;
    let stderrBytes = 0;
    child.stdout.on('data', chunk => { stdoutBytes += chunk.length; });
    child.stderr.on('data', chunk => { stderrBytes += chunk.length; });
    child.stdin.end('{"hook_event_name":"Stop","session_id":"benchmark"}');
    const code = await new Promise((resolveExit, reject) => { child.once('exit', resolveExit); child.once('error', reject); });
    samples.push({ ms: performance.now() - start, code, stdoutBytes, stderrBytes });
  }
  const sorted = samples.map(sample => sample.ms).sort((a, b) => a - b);
  return { samples, minMs: sorted[0], medianMs: sorted[10], p95Ms: sorted[18], maxMs: sorted.at(-1) };
}
const baseline = await measure(['--input-type=module', '-e', 'for await (const chunk of process.stdin) {}']);
const post = await measure([resolve('experiments/hook-post.mjs'), String(port)]);
const result = { port, timeoutMs: 50, baseline, post };
writeFileSync(resolve(process.env.TEMP, 'agenthub-exp', 'hook-benchmark.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
