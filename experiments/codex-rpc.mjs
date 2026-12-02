import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const epoch = process.hrtime.bigint();
export const nowMs = () => Number(process.hrtime.bigint() - epoch) / 1e6;

export class Rpc {
  constructor(name, logPath, onServerRequest) {
    this.name = name;
    this.logPath = logPath;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.onServerRequest = onServerRequest;
    this.socket = new WebSocket('ws://127.0.0.1:4510');
    this.open = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', reject, { once: true });
    });
    this.socket.addEventListener('message', event => this.receive(JSON.parse(event.data)));
    this.socket.addEventListener('close', event => this.record('closed', { code: event.code, reason: event.reason }));
  }

  record(direction, message) {
    const entry = { atMs: nowMs(), wallTime: new Date().toISOString(), client: this.name, direction, message };
    this.events.push(entry);
    appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`);
    return entry;
  }

  async initialize() {
    await this.open;
    const result = await this.request('initialize', { clientInfo: { name: `agenthub_exp_${this.name}`, title: null, version: '1' } });
    this.socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }));
    return result;
  }

  receive(message) {
    this.record('in', message);
    if (message.method && message.id === undefined) return;
    if (message.method) {
      if (this.onServerRequest) this.onServerRequest(message, this);
      else this.respond(message.id, { error: { code: -32601, message: 'Read-only experiment client does not handle server requests' } });
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
    else pending.resolve(message.result);
  }

  respond(id, response) {
    const message = { jsonrpc: '2.0', id, ...response };
    this.record('out', message);
    this.socket.send(JSON.stringify(message));
  }

  request(method, params, timeoutMs = 30000) {
    const id = this.nextId++;
    const message = { jsonrpc: '2.0', id, method, params };
    this.record('out', message);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify(message));
    });
  }

  close() {
    this.socket.close();
  }
}

export async function waitFor(predicate, timeoutMs = 180000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  throw new Error(`Condition not reached after ${timeoutMs} ms`);
}

export function findNotification(client, method, threadId) {
  return client.events.find(entry => entry.direction === 'in' && entry.message.method === method && (!threadId || entry.message.params?.threadId === threadId));
}
