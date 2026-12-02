import { readFileSync, writeFileSync } from 'node:fs';

const [file, out] = process.argv.slice(2);
if (!file) throw new Error('Usage: node experiments/inspect-jsonl.mjs <file> [output]');
const records = readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
const counts = {};
const examples = {};
function shape(value, depth = 0) {
  if (value === null) return 'null';
  if (depth > 5) return Array.isArray(value) ? 'array' : typeof value;
  if (Array.isArray(value)) return [...new Map(value.map(item => { const sample = shape(item, depth + 1); return [JSON.stringify(sample), sample]; })).values()].slice(0, 16);
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item, depth + 1)]));
  return typeof value;
}
for (const record of records) {
  const key = [record.type, record.payload?.type, record.subtype].filter(Boolean).join('/');
  counts[key] = (counts[key] ?? 0) + 1;
  examples[key] ??= shape(record);
  for (const item of Array.isArray(record.message?.content) ? record.message.content : []) {
    const contentKey = `content/${item.type}`;
    examples[contentKey] ??= shape(item);
    counts[contentKey] = (counts[contentKey] ?? 0) + 1;
  }
}
const result = { file, recordCount: records.length, counts, shapes: examples };
if (out) writeFileSync(out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
