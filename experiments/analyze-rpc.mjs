import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const input = process.argv[2] ?? resolve(process.env.TEMP, 'agenthub-exp', 'codex-rpc.jsonl');
const output = process.argv[3] ?? resolve(process.env.TEMP, 'agenthub-exp', 'codex-rpc-statistics.json');
const entries = readFileSync(input, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const notifications = entries.filter(entry => entry.direction === 'in' && entry.message.method && entry.message.id === undefined);
const methods = {};
function truncate(value) {
  if (typeof value === 'string') return value.length > 180 ? `${value.slice(0, 180)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 3).map(truncate);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, truncate(item)]));
  return value;
}
function distribution(values) {
  if (!values.length) return { count: 0 };
  const sorted = values.toSorted((a, b) => a - b);
  return { count: values.length, min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.ceil(sorted.length * .95) - 1], max: sorted.at(-1), total: values.reduce((sum, value) => sum + value, 0) };
}
for (const entry of notifications) {
  const method = entry.message.method;
  methods[method] ??= { count: 0, byClient: {}, example: truncate(entry.message.params) };
  methods[method].count++;
  methods[method].byClient[entry.client] = (methods[method].byClient[entry.client] ?? 0) + 1;
}
const deltas = {};
for (const method of ['item/agentMessage/delta', 'item/commandExecution/outputDelta', 'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta', 'item/reasoning/summaryPartAdded']) {
  const byClient = {};
  for (const entry of notifications.filter(entry => entry.message.method === method)) {
    (byClient[entry.client] ??= []).push(entry);
  }
  deltas[method] = Object.fromEntries(Object.entries(byClient).map(([client, values]) => {
    const gaps = [];
    const previousByItem = new Map();
    for (const entry of values) {
      const key = `${entry.message.params.threadId}:${entry.message.params.itemId}`;
      const previous = previousByItem.get(key);
      if (previous !== undefined) gaps.push(entry.atMs - previous);
      previousByItem.set(key, entry.atMs);
    }
    return [client, { sizesChars: distribution(values.map(entry => (entry.message.params.delta ?? '').length)), sizesBytes: distribution(values.map(entry => Buffer.byteLength(entry.message.params.delta ?? ''))), gapsWithinItemMs: distribution(gaps) }];
  }));
}
const result = { input, notificationCount: notifications.length, methods, deltas };
writeFileSync(output, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
