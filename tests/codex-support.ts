import "./codex-env.ts";
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

export interface RpcMessage { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }
export async function waitFor<T>(predicate: () => T | Promise<T>, timeout = 5_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result as NonNullable<T>;
    await delay(10);
  }
  throw new Error("Codex test condition timed out");
}

function frame(opcode: number, value: Buffer): Buffer {
  const header = Buffer.alloc(value.length < 126 ? 2 : value.length < 65536 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (header.length === 2) header[1] = value.length;
  else if (header.length === 4) { header[1] = 126; header.writeUInt16BE(value.length, 2); }
  else { header[1] = 127; header.writeBigUInt64BE(BigInt(value.length), 2); }
  return Buffer.concat([header, value]);
}

export class TestPeer {
  readonly received: RpcMessage[] = [];
  private readonly socket: Duplex;
  private buffered = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  constructor(socket: Duplex, onMessage: (message: RpcMessage, peer: TestPeer) => void) {
    this.socket = socket;
    socket.on("error", () => {});
    socket.on("data", (bytes: Buffer) => {
      this.buffered = Buffer.concat([this.buffered, bytes]);
      while (this.buffered.length >= 2) {
        const first = this.buffered[0]!;
        const second = this.buffered[1]!;
        let length = second & 127;
        let start = 2;
        if (length === 126) { if (this.buffered.length < 4) return; length = this.buffered.readUInt16BE(2); start = 4; }
        else if (length === 127) { if (this.buffered.length < 10) return; length = Number(this.buffered.readBigUInt64BE(2)); start = 10; }
        const masked = !!(second & 128);
        if (this.buffered.length < start + (masked ? 4 : 0) + length) return;
        const mask = this.buffered.subarray(start, start + 4);
        start += masked ? 4 : 0;
        const payload = Buffer.from(this.buffered.subarray(start, start + length));
        if (masked) for (let index = 0; index < payload.length; index++) payload[index] = payload[index]! ^ mask[index % 4]!;
        this.buffered = this.buffered.subarray(start + length);
        const opcode = first & 15;
        if (opcode === 8) { socket.end(frame(8, payload)); return; }
        if (opcode === 9) { socket.write(frame(10, payload)); continue; }
        if (opcode !== 1 && opcode !== 0) continue;
        this.fragments.push(payload);
        if (!(first & 128)) continue;
        const message = JSON.parse(Buffer.concat(this.fragments).toString("utf8")) as RpcMessage;
        this.fragments = []; this.received.push(message); onMessage(message, this);
      }
    });
  }
  send(message: RpcMessage): void { this.socket.write(frame(1, Buffer.from(JSON.stringify(message)))); }
  close(): void { this.socket.destroy(); }
}

export class FakeAppServer {
  readonly peers: TestPeer[] = [];
  private readonly server: Server;
  url = "";
  constructor(onMessage: (message: RpcMessage, peer: TestPeer) => void) {
    this.server = createServer();
    this.server.on("upgrade", (request, socket) => {
      const accept = createHash("sha1").update(String(request.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.peers.push(new TestPeer(socket, onMessage));
    });
  }
  async start(): Promise<void> {
    await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Missing fake app-server port");
    this.url = `ws://127.0.0.1:${address.port}`;
  }
  async stop(): Promise<void> {
    for (const peer of this.peers) peer.close();
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
  }
}
