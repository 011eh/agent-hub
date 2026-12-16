import { open } from "node:fs/promises";
import { agenthubHome } from "../home.ts";
import { join } from "node:path";
import type { HubStore } from "./store.ts";

export const defaultSessionLinksPath = (env: NodeJS.ProcessEnv = process.env) => join(agenthubHome(env), "session-links.jsonl");
const MAX_LINE_BYTES = 64 * 1024;

type SessionRef = { kind: string; nativeId: string };
export type SessionLink = { parent: SessionRef; child: SessionRef; job?: string; tag?: string };

export const validCodexJobId = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);

export function parseSessionLink(line: string): SessionLink | undefined {
  try {
    const value = JSON.parse(line.replace(/^\uFEFF/, "")) as SessionLink;
    const valid = (ref: SessionRef) => ref && typeof ref.kind === "string" && /^[a-z][a-z0-9_-]*$/i.test(ref.kind)
      && typeof ref.nativeId === "string" && Boolean(ref.nativeId.trim()) && !/[\r\n\0]/.test(ref.nativeId);
    if (!value || !valid(value.parent) || !valid(value.child)) return;
    if (value.parent.kind === value.child.kind && value.parent.nativeId === value.child.nativeId) return;
    return { parent: value.parent, child: value.child,
      ...(validCodexJobId(value.job) ? { job: value.job } : {}),
      ...(typeof value.tag === "string" && value.tag.trim() && value.tag.length <= 500 && !/[\r\n\0]/.test(value.tag) ? { tag: value.tag } : {}) };
  } catch { return; }
}

/** Only complete, explicitly recorded links establish a local parent relationship. */
export class SessionLinkReader {
  private store: HubStore;
  private machine: string;
  private path: string;
  private onError: (error: unknown) => void;
  private offset = 0;
  private identity?: string;
  private partial = Buffer.alloc(0);
  private oversized = false;
  private timer?: ReturnType<typeof setInterval>;
  private pending = Promise.resolve();

  constructor(store: HubStore, machine: string, path = defaultSessionLinksPath(), onError: (error: unknown) => void = console.error) {
    this.store = store;
    this.machine = machine;
    this.path = path;
    this.onError = onError;
  }

  async start(): Promise<void> {
    if (this.timer) return;
    await this.refresh();
    this.timer = setInterval(() => { void this.refresh().catch(this.onError); }, 1000);
    this.timer.unref();
  }

  refresh(): Promise<void> {
    const next = this.pending.then(() => this.readAppends());
    this.pending = next.catch(() => {});
    return next;
  }

  private consume(chunk: Buffer): void {
    const data = Buffer.concat([this.partial, chunk]);
    let start = 0;
    for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
      if (!this.oversized && end - start <= MAX_LINE_BYTES) {
        const link = parseSessionLink(data.toString("utf8", start, end));
        if (link) {
          const parentId = `${this.machine}:${link.parent.kind}:${link.parent.nativeId}`;
          this.store.setSessionParent(`${this.machine}:${link.child.kind}:${link.child.nativeId}`, parentId);
          if (link.job && link.parent.kind === "claude" && link.child.kind === "codex") {
            this.store.recordCodexResultLink(link.job, parentId, link.tag, link.child.nativeId);
          }
        }
      }
      this.oversized = false;
      start = end + 1;
    }
    this.partial = data.subarray(start);
    if (this.partial.length > MAX_LINE_BYTES || this.oversized) {
      this.partial = Buffer.alloc(0);
      this.oversized = true;
    }
  }

  private async readAppends(): Promise<void> {
    let file;
    try { file = await open(this.path, "r"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const stat = await file.stat();
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      if (this.identity !== identity || stat.size < this.offset) {
        this.offset = 0;
        this.partial = Buffer.alloc(0);
        this.oversized = false;
      }
      this.identity = identity;
      const buffer = Buffer.alloc(MAX_LINE_BYTES);
      while (this.offset < stat.size) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - this.offset), this.offset);
        if (!bytesRead) break;
        this.offset += bytesRead;
        this.consume(buffer.subarray(0, bytesRead));
      }
    } finally { await file.close(); }
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.pending;
  }
}
