import { mkdir, readdir, readFile, realpath, stat, writeFile, rename, unlink } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { ControlError, isApprovalPolicy, isSandboxMode, type ComposerCommand, type ComposerConfiguration, type ComposerModel, type ControlSettings, type RewindFilesResult, type SessionAction, type SessionMeta } from "../model/index.ts";
import type { HubStore } from "./store.ts";
import type { JobRunner } from "./jobs.ts";
import { imageMime } from "./inputs.ts";

export interface Upload { id: string; name: string; path: string; size: number; mime: string; image: boolean }
const skipped = new Set([".git", "node_modules", "dist", "build", "target", "out", ".idea"]);
const actions: SessionAction[] = ["compact", "review", "fork", "rename", "undo", "rewind"];
/** Codex actions offered as hub slash commands; `rewind` is a Claude message action, not a command. */
const codexCommands: SessionAction[] = ["compact", "review", "fork", "rename", "undo"];

function outside(path: string, cwd: string): boolean {
  const child = relative(cwd, path);
  return child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child);
}
function nonempty(value: unknown): value is string { return typeof value === "string" && !!value.trim(); }

export class ComposerService {
  private store: HubStore;
  private jobs: JobRunner;
  private uploadsDir: string;
  constructor(store: HubStore, jobs: JobRunner, dataDir: string) {
    this.store = store;
    this.jobs = jobs;
    this.uploadsDir = resolve(dataDir, "uploads");
  }

  async upload(name: string, bytes: Buffer, contentType = "application/octet-stream"): Promise<Upload> {
    if (bytes.length > 20 * 1024 * 1024) throw new ControlError("invalid", "Upload exceeds 20 MiB");
    let safeName = basename(name.replace(/\\/g, "/")).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "").slice(0, 180) || "file";
    const mime = imageMime[extname(safeName).toLowerCase()] ?? (contentType.split(";")[0]?.trim().toLowerCase() || "application/octet-stream");
    // Agents detect image type from the extension, so an image named by Content-Type alone gets one.
    const extension = Object.entries(imageMime).find(([, value]) => value === mime)?.[0];
    if (extension && !imageMime[extname(safeName).toLowerCase()]) safeName += extension;
    const day = new Date().toISOString().slice(0, 10);
    const id = randomUUID();
    const path = join(this.uploadsDir, day, `${id}-${safeName}`);
    const value: Upload = { id, name: safeName, path, size: bytes.length, mime, image: Object.values(imageMime).includes(mime) };
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: "wx" });
    try {
      await writeFile(`${path}.json.tmp`, JSON.stringify(value), { flag: "wx" });
      await rename(`${path}.json.tmp`, `${path}.json`);
    } catch (error) {
      await unlink(path).catch(() => {});
      await unlink(`${path}.json.tmp`).catch(() => {});
      throw error;
    }
    return value;
  }

  async uploaded(id: string): Promise<Upload> {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new ControlError("not_found", "Upload not found");
    let days;
    try { days = await readdir(this.uploadsDir, { withFileTypes: true }); } catch { throw new ControlError("not_found", "Upload not found"); }
    for (const day of days.filter(day => day.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(day.name))) {
      const dir = join(this.uploadsDir, day.name);
      for (const name of await readdir(dir)) {
        if (!name.startsWith(`${id}-`) || !name.endsWith(".json")) continue;
        try {
          const upload = JSON.parse(await readFile(join(dir, name), "utf8")) as Upload;
          const path = join(dir, name.slice(0, -5));
          if (upload.id === id && upload.path === path) return upload;
        } catch { /* Incomplete or unavailable uploads are skipped. */ }
      }
    }
    throw new ControlError("not_found", "Upload not found");
  }

  async pathStat(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ControlError("invalid", "Expected a path object");
    const body = input as { path?: unknown; cwd?: unknown };
    if (!nonempty(body.path) || body.cwd !== undefined && !nonempty(body.cwd)) throw new ControlError("invalid", "path and optional cwd must be nonempty strings");
    const cwd = resolve(body.cwd as string | undefined ?? process.cwd());
    const absolute = resolve(cwd, body.path);
    let info;
    try { info = await stat(absolute); }
    catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { exists: false, absolute, outsideCwd: outside(absolute, cwd) };
      throw new ControlError("invalid", "Cannot inspect path");
    }
    const actual = await realpath(absolute);
    const base = await realpath(cwd).catch(() => cwd);
    return { exists: true, kind: info.isDirectory() ? "dir" : "file", size: info.size, absolute, outsideCwd: outside(actual, base) };
  }

  async files(cwd: string, query: string, limit = 50) {
    if (!nonempty(cwd) || !isAbsolute(cwd) || !Number.isSafeInteger(limit) || limit < 1) throw new ControlError("invalid", "Absolute cwd and positive integer limit are required");
    const root = resolve(cwd);
    if (!(await this.pathStat({ path: root })).exists || !(await stat(root)).isDirectory()) throw new ControlError("invalid", "cwd must be a directory");
    const matches: { path: string; relative: string; kind: "file" | "dir"; score: number }[] = [];
    const needle = query.toLowerCase().replace(/\\/g, "/").replace(/^\.\/+/, "");
    const queue = [root];
    // Bound the walk so a huge workspace cannot hold the request; matches come breadth-first.
    let scanned = 0;
    for (let position = 0; position < queue.length && scanned < 50_000; position++) {
      const dir = queue[position]!;
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
      scanned += entries.length;
      for (const entry of entries) {
        if (skipped.has(entry.name.toLowerCase()) || !entry.isDirectory() && !entry.isFile()) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) queue.push(path);
        const relativePath = relative(root, path);
        const normalized = relativePath.toLowerCase().replace(/\\/g, "/");
        let index = 0;
        let score = 0;
        for (const character of needle) {
          const found = normalized.indexOf(character, index);
          if (found < 0) { index = -1; break; }
          score += found - index;
          index = found + 1;
        }
        if (index >= 0) {
          matches.push({ path, relative: relativePath, kind: entry.isDirectory() ? "dir" : "file", score: score + normalized.length / 1000 });
          matches.sort((a, b) => a.score - b.score || a.relative.localeCompare(b.relative));
          if (matches.length > Math.min(50, limit)) matches.pop();
        }
      }
    }
    return matches.sort((a, b) => a.score - b.score || a.relative.localeCompare(b.relative)).slice(0, Math.min(50, limit)).map(({ score: _score, ...match }) => match);
  }

  private session(id: string): SessionMeta {
    const session = this.store.sessions.get(id);
    if (!session) throw new ControlError("not_found", "Session not found");
    return session;
  }
  async commands(kind: string, cwd: string, sessionId?: string): Promise<ComposerCommand[]> {
    const session = sessionId ? this.session(sessionId) : undefined;
    kind = session?.kind ?? kind;
    cwd = session?.cwd ?? cwd;
    if (!["codex", "claude", "agy"].includes(kind)) throw new ControlError("invalid", "Invalid agent kind");
    const control = this.store.source(kind)?.control;
    if (!control) return [];
    const supported = kind === "codex" ? codexCommands : kind === "claude" ? ["compact"] : [];
    const hub: ComposerCommand[] = [...supported, "model", "permission", "new"].map(name => ({ name, description: name, group: "session", source: "hub" }));
    let source: ComposerCommand[] = [];
    try { source = await control.commands?.(cwd || process.cwd(), session?.nativeId) ?? []; }
    catch (error) { if (!(error instanceof ControlError) || error.code !== "unavailable") throw error; }
    const hubNames = new Set(hub.map(command => command.name));
    return [...hub, ...source.filter(command => !hubNames.has(command.name))];
  }
  async models(kind: string): Promise<ComposerModel[]> {
    if (!["codex", "claude", "agy"].includes(kind)) throw new ControlError("invalid", "Invalid agent kind");
    if (kind === "agy") return [];
    const control = this.store.source(kind)?.control;
    if (!control?.models) throw new ControlError("unavailable", "Model catalog unavailable");
    return control.models();
  }
  async configuration(kind: string, cwd: string, sessionId?: string, overrides: ControlSettings = {}): Promise<ComposerConfiguration> {
    const session = sessionId ? this.session(sessionId) : undefined;
    kind = session?.kind ?? kind;
    cwd = session?.cwd ?? cwd;
    if (!["codex", "claude", "agy"].includes(kind)) throw new ControlError("invalid", "Invalid agent kind");
    const control = this.store.source(kind)?.control;
    const defaults = { ...await control?.defaults?.(cwd || process.cwd()) ?? {}, ...(kind === "codex" ? overrides : {}) };
    const effective = { ...defaults, ...(session ? await control?.defaults?.(cwd || process.cwd(), session.nativeId) ?? {} : {}) };
    if (kind === "codex") Object.assign(effective, overrides);
    const details = session?.details;
    if (details?.model?.id) effective.model = details.model.id;
    if (details?.effort) effective.effort = details.effort;
    if (details?.permissionMode) effective.permissionMode = details.permissionMode;
    if (isApprovalPolicy(details?.approvalPolicy)) effective.approvalPolicy = details.approvalPolicy;
    if (isSandboxMode(details?.sandbox)) effective.sandbox = details.sandbox;
    for (const [key, value] of Object.entries(session?.controlSettings ?? {})) Object.assign(effective, { [key]: value ?? defaults[key as keyof ControlSettings] });
    const defaultModel = defaults.model ? undefined : await control?.defaultModel?.().catch(() => undefined);
    return { defaults: structuredClone(defaults), effective: structuredClone(effective), ...(defaultModel ? { defaultModel } : {}) };
  }
  async action(id: string, input: unknown): Promise<{ jobId?: string; sessionId?: string; rewind?: RewindFilesResult }> {
    const session = this.session(id);
    const body = input as { action?: SessionAction; args?: unknown } | null;
    if (!body || typeof body !== "object" || !actions.includes(body.action!)) throw new ControlError("invalid", "Invalid session action");
    if (session.kind === "claude" && body.action === "compact") {
      const job = await this.jobs.dispatchChecked({ sessionId: id, prompt: "/compact" });
      return { jobId: job.id };
    }
    if (session.kind === "claude" && body.action === "rewind") {
      if (session.status === "running" || session.status === "waiting_approval" || session.status === "compacting") throw new ControlError("busy", "Session is running");
      const control = this.store.source(session.kind)?.control;
      if (!control?.action || !control.controllable(session.nativeId)) throw new ControlError("unavailable", "Session actions unavailable");
      const result = await control.action(session.nativeId, "rewind", body.args);
      return { rewind: result.rewind };
    }
    if (session.kind !== "codex" || body.action === "rewind") throw new ControlError("invalid", "Unsupported session action");
    if (session.status === "running" || session.status === "waiting_approval") throw new ControlError("busy", "Session is running");
    const control = this.store.source(session.kind)?.control;
    if (!control?.action || !control.controllable(session.nativeId)) throw new ControlError("unavailable", "Session actions unavailable");
    const result = await control.action(session.nativeId, body.action!, body.args);
    return result.nativeId ? { sessionId: `${session.machine}:${session.kind}:${result.nativeId}` } : {};
  }
}
