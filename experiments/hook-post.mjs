import http from 'node:http';

// Invocation supplies a loopback-only destination. A hard deadline also covers
// successful connections whose peer never sends a response.
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const request = http.request({ host: '127.0.0.1', port: Number(process.argv[2]), path: '/hook', method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': body.length } }, response => {
    response.resume();
    response.on('end', () => process.exit(0));
    response.on('error', () => process.exit(0));
  });
  request.on('error', () => process.exit(0));
  setTimeout(() => { request.destroy(); process.exit(0); }, 50);
  request.end(body);
} catch {
  process.exit(0);
}
