import { appendFileSync } from 'node:fs';
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  appendFileSync(process.argv[2], `${JSON.stringify({ receivedAt: new Date().toISOString(), payload: JSON.parse(Buffer.concat(chunks).toString('utf8')) })}\n`);
} catch {
  // Observation must never affect the model or its tools.
}
process.exit(0);
