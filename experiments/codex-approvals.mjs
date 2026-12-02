import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Rpc, nowMs, waitFor, findNotification } from './codex-rpc.mjs';

const root = resolve(process.env.TEMP, 'agenthub-exp');
const mode = process.argv[2] ?? 'decline';
const logPath = resolve(root, `codex-approvals-${mode}-rpc.jsonl`);
writeFileSync(logPath, '');
const facts = {};
facts.observerMode = mode;
const decline = async (message, client) => {
  if (client.name === 'approval_B' && mode === 'passive') return;
  if (client.name === 'approval_A') await delay(1000);
  if (message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval') {
    client.respond(message.id, { result: { decision: 'decline' } });
  } else {
    client.respond(message.id, { error: { code: -32601, message: 'Read-only observer does not support this request' } });
  }
};
const a = new Rpc('approval_A', logPath, decline);
const b = new Rpc('approval_B', logPath, decline);
try {
  await Promise.all([a.initialize(), b.initialize()]);
  const started = process.argv[3]
    ? await a.request('thread/resume', { threadId: process.argv[3], excludeTurns: true })
    : await a.request('thread/start', { cwd: root, approvalPolicy: 'on-request', sandbox: 'read-only', config: { model_reasoning_effort: 'low' } });
  facts.started = started;
  const threadId = started.thread.id;
  const turn = await a.request('turn/start', { threadId, effort: 'low', summary: 'concise', input: [{ type: 'text', text: 'For an approval-routing experiment, request exec_command with sandbox_permissions=require_escalated and justification="Test approval routing for harmless output" to run Write-Output ok. Do not retry if denied. Reply briefly.', text_elements: [] }] });
  facts.turn = turn;
  await delay(1000);
  facts.resume = await b.request('thread/resume', { threadId, excludeTurns: true });
  await waitFor(() => findNotification(a, 'turn/completed', threadId), 180000);
  facts.completed = findNotification(a, 'turn/completed', threadId);
  facts.serverRequests = [...a.events, ...b.events].filter(entry => entry.direction === 'in' && entry.message.method && entry.message.id !== undefined);
  facts.finishedAtMs = nowMs();
} catch (error) {
  facts.error = error.stack;
  process.exitCode = 1;
} finally {
  a.close();
  b.close();
  writeFileSync(resolve(root, `codex-approvals-${mode}.json`), JSON.stringify(facts, null, 2));
  console.log(JSON.stringify({ threadId: facts.started?.thread?.id, requests: facts.serverRequests, error: facts.error }, null, 2));
}
