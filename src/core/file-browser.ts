import { spawn } from "node:child_process";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir, platform, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { ControlError } from "../model/index.ts";
import { openInForeground } from "./foreground.ts";

export const fileListLimit = 500;
export const fileContentChunkSize = 1024 * 1024;

const externallyPreviewedExtensions = new Set([
  ".aac", ".aiff", ".ape", ".avi", ".7z", ".bz", ".bz2", ".doc", ".docm", ".docx", ".flac", ".gz", ".heic",
  ".m4a", ".m4v", ".mkv", ".mov", ".mp3", ".mp4", ".mpeg", ".mpg", ".odg", ".odp", ".ods", ".odt", ".ogg",
  ".opus", ".pdf", ".ppt", ".pptm", ".pptx", ".rar", ".tar", ".tgz", ".wav", ".webm", ".wma", ".wmv", ".xls",
  ".xlsb", ".xlsm", ".xlsx", ".xz", ".zip", ".zst",
]);

export interface FileEntry {
  name: string;
  path: string;
  kind: "directory" | "file";
  size: number | null;
}

export interface FileListResult {
  path: string;
  entries: FileEntry[];
  truncated: boolean;
}

export interface FileSearchResult {
  path: string;
  entries: FileEntry[];
  truncated: boolean;
}

export const fileSearchResultLimit = 200;
const fileSearchScanLimit = 30_000;
const fileSearchTimeLimit = 1_500;

export interface FileContentResult {
  path: string;
  size: number;
  offset: number;
  nextOffset: number | null;
  encoding?: "utf-8" | "utf-16le" | "utf-16be" | "gb18030";
  binary: boolean;
  content?: string;
}

export interface FileLaunch {
  path: string;
  action: "open" | "reveal";
  text: boolean;
}

export interface FileOpenResult {
  path: string;
  action: "open" | "reveal";
  openedWith: "default-app" | "text-editor" | "file-manager";
}

export type FileBrowserLauncher = (request: FileLaunch) => Promise<void>;

/** agent 和终端常用的写法：file:// 链接、~、开头的环境变量，以及 Windows 上的 Git Bash 路径。 */
export function expandPath(requested: string, os = platform()): string {
  if (/^file:\/\//i.test(requested)) {
    try { return fileURLToPath(requested); } catch { return requested; }
  }
  let path = requested.replace(/^~(?=$|[\\/])/, () => homedir())
    .replace(/^(?:%(\w+)%|\$env:(\w+)|\$\{(\w+)\}|\$(\w+))(?=$|[\\/])/i, (match, ...names: (string | undefined)[]) =>
      process.env[names.slice(0, 4).find(Boolean)!] ?? match);
  if (os === "win32") {
    path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?=\/|$)/i, (_, drive: string) => `${drive.toUpperCase()}:${path.endsWith(`/${drive}`) ? "/" : ""}`)
      .replace(/^\/tmp(?=\/|$)/, () => tmpdir());
  }
  return path;
}

function requestPath(cwd: string, requested = ""): string {
  if (!cwd || !isAbsolute(cwd)) throw new ControlError("not_found", "Session working directory is unavailable");
  if (requested.includes("\0")) throw new ControlError("invalid", "Invalid file path");
  return resolve(cwd, requested || ".");
}

const searchSkipped = new Set([".git", "node_modules", "dist", "build", "target", "out", ".idea"]);
const searchLimit = 50_000;
const exists = (path: string) => stat(path).then(() => true, () => false);

/**
 * agent 给出的相对路径常常相对于仓库根或某个子目录，或者只有文件名。cwd 下不存在时，
 * 先逐级向上查到仓库根，再在仓库内按路径后缀查找；同名时优先 cwd 内、层级浅的文件。
 */
async function locatePath(cwd: string, input: string): Promise<string> {
  const requested = expandPath(input);
  const direct = requestPath(cwd, requested);
  if (!requested || isAbsolute(requested) || await exists(direct)) return direct;
  const segments = requested.split(/[\\/]+/).filter(part => part && part !== ".");
  if (!segments.length || segments.includes("..")) return direct;

  const ancestors = [resolve(cwd)];
  while (!await exists(join(ancestors.at(-1)!, ".git"))) {
    const parent = dirname(ancestors.at(-1)!);
    // 不在仓库内时只搜索 cwd，避免扫描整个磁盘。
    if (parent === ancestors.at(-1)) { ancestors.length = 1; break; }
    ancestors.push(parent);
  }
  for (const directory of ancestors.slice(1)) {
    const candidate = join(directory, ...segments);
    if (await exists(candidate)) return candidate;
  }

  const fold = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const suffix = fold(sep + segments.join(sep));
  let scanned = 0;
  // 依次扩大范围：先 cwd，再各级父目录；广度优先，所以先命中的层级最浅。
  for (const [index, root] of ancestors.entries()) {
    const queue = [root];
    for (let position = 0; position < queue.length && scanned < searchLimit; position++) {
      let entries;
      try { entries = await readdir(queue[position]!, { withFileTypes: true }); } catch { continue; }
      scanned += entries.length;
      entries.sort((a, b) => cmpNames(a.name, b.name));
      for (const entry of entries) {
        const path = join(queue[position]!, entry.name);
        if ((entry.isFile() || entry.isDirectory()) && fold(path).endsWith(suffix)) return path;
        // 上一轮搜过的子目录不再重复。
        if (entry.isDirectory() && !searchSkipped.has(entry.name.toLowerCase()) && path !== ancestors[index - 1]) queue.push(path);
      }
    }
  }
  return direct;
}

function asFileBrowserError(error: unknown, target: string): never {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") throw new ControlError("not_found", `File not found: ${target}`);
  if (code === "EACCES" || code === "EPERM" || code === "EISDIR") throw new ControlError("unavailable", `File cannot be read: ${target}`);
  throw error;
}

function cmpNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }) || a.localeCompare(b);
}

export async function listFiles(cwd: string, requested = ""): Promise<FileListResult> {
  const path = await locatePath(cwd, requested);
  let directory;
  try { directory = await realpath(path); }
  catch (error) { return asFileBrowserError(error, path); }
  let info;
  try { info = await stat(directory); }
  catch (error) { return asFileBrowserError(error, path); }
  if (!info.isDirectory()) throw new ControlError("invalid", "Path is not a directory");
  let names: string[];
  try { names = await readdir(directory); }
  catch (error) { return asFileBrowserError(error, path); }
  const entries: FileEntry[] = [];
  for (const name of names) {
    let child;
    try { child = await stat(join(directory, name)); }
    catch { continue; }
    entries.push({ name, path: join(directory, name), kind: child.isDirectory() ? "directory" : "file", size: child.isDirectory() ? null : child.size });
  }
  entries.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "directory" ? -1 : 1) || cmpNames(a.name, b.name));
  return { path: directory, entries: entries.slice(0, fileListLimit), truncated: entries.length > fileListLimit };
}

/**
 * 按名称或相对路径搜索整个浏览根目录。广度优先，跳过依赖和构建目录；
 * 不跟随符号链接，因此结果不会越出根目录。
 */
export async function searchFiles(cwd: string, query = ""): Promise<FileSearchResult> {
  const needle = query.trim().replaceAll("\\", "/").toLowerCase();
  if (needle.length > 200 || needle.includes("\0")) throw new ControlError("invalid", "Invalid search query");
  const path = requestPath(cwd);
  let root: string;
  try { root = await realpath(path); }
  catch (error) { return asFileBrowserError(error, path); }
  const entries: FileEntry[] = [];
  if (!needle) return { path: root, entries, truncated: false };
  const deadline = Date.now() + fileSearchTimeLimit;
  const queue = [{ directory: root, relative: "" }];
  let scanned = 0;
  for (let position = 0; position < queue.length; position++) {
    if (scanned >= fileSearchScanLimit || Date.now() > deadline) return { path: root, entries, truncated: true };
    const { directory, relative } = queue[position]!;
    let children;
    try { children = await readdir(directory, { withFileTypes: true }); } catch { continue; }
    scanned += children.length;
    children.sort((a, b) => cmpNames(a.name, b.name));
    for (const child of children) {
      const isDirectory = child.isDirectory();
      if (!isDirectory && !child.isFile()) continue;
      const childPath = join(directory, child.name);
      const childRelative = relative ? `${relative}/${child.name}` : child.name;
      // 查询里带分隔符时匹配相对路径，否则只匹配名称，避免目录命中带出整棵子树。
      if ((needle.includes("/") ? childRelative : child.name).toLowerCase().includes(needle)) {
        if (entries.length >= fileSearchResultLimit) return { path: root, entries, truncated: true };
        entries.push({ name: child.name, path: childPath, kind: isDirectory ? "directory" : "file", size: null });
      }
      if (isDirectory && !searchSkipped.has(child.name.toLowerCase())) queue.push({ directory: childPath, relative: childRelative });
    }
  }
  return { path: root, entries, truncated: false };
}

type Decoding = { encoding: "utf-8" | "utf-16le" | "utf-16be" | "gb18030"; bom: number; unit: number };

async function prefix(handle: Awaited<ReturnType<typeof open>>, size: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(Math.min(size, length));
  if (buffer.length) await handle.read(buffer, 0, buffer.length, 0);
  return buffer;
}

function decodeValid(encoding: string, value: Uint8Array): boolean {
  try { new TextDecoder(encoding, { fatal: true }).decode(value); return true; }
  catch { return false; }
}

function textLike(sample: Buffer, encoding: Decoding): boolean {
  if (encoding.encoding === "utf-16le" || encoding.encoding === "utf-16be") {
    if (sample.length <= encoding.bom) return true;
    try { new TextDecoder(encoding.encoding, { fatal: true }).decode(sample.subarray(encoding.bom)); }
    catch { return false; }
    return true;
  }
  if (sample.includes(0)) return false;
  const bytes = sample.subarray(encoding.bom);
  const controls = [...bytes].filter(byte => byte < 32 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13).length;
  return bytes.length === 0 || controls / bytes.length < 0.02;
}

async function detectEncoding(handle: Awaited<ReturnType<typeof open>>, size: number): Promise<{ decoding: Decoding; binary: boolean }> {
  const sample = await prefix(handle, size, 64 * 1024 + 4);
  let decoding: Decoding;
  if (sample.length >= 2 && sample[0] === 0xff && sample[1] === 0xfe) decoding = { encoding: "utf-16le", bom: 2, unit: 2 };
  else if (sample.length >= 2 && sample[0] === 0xfe && sample[1] === 0xff) decoding = { encoding: "utf-16be", bom: 2, unit: 2 };
  else if (sample.length >= 3 && sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf) decoding = { encoding: "utf-8", bom: 3, unit: 1 };
  else {
    let utf8 = false;
    for (let end = sample.length; end >= Math.max(0, sample.length - 3); end--) {
      if (decodeValid("utf-8", sample.subarray(0, end))) { utf8 = true; break; }
    }
    decoding = utf8 ? { encoding: "utf-8", bom: 0, unit: 1 } : { encoding: "gb18030", bom: 0, unit: 1 };
  }
  if (decoding.encoding === "gb18030" && !decodeValid("gb18030", sample)) return { decoding, binary: true };
  return { decoding, binary: !textLike(sample, decoding) };
}

function safeChunkEnd(buffer: Buffer, encoding: Decoding): number {
  let end = Math.min(buffer.length, fileContentChunkSize);
  if (encoding.unit === 2) {
    end -= end % 2;
    if (encoding.encoding === "utf-16le" || encoding.encoding === "utf-16be") {
      const readUnit = (position: number) => encoding.encoding === "utf-16le" ? buffer.readUInt16LE(position) : buffer.readUInt16BE(position);
      if (end >= 2 && end + 1 < buffer.length) {
        const before = readUnit(end - 2), after = readUnit(end);
        if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end -= 2;
      }
    }
    return end;
  }
  for (let trim = 0; trim <= 3 && end >= trim; trim++) {
    if (decodeValid(encoding.encoding, buffer.subarray(0, end - trim))) return end - trim;
  }
  return end;
}

export async function readFileContent(cwd: string, requested = "", offset = 0): Promise<FileContentResult> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new ControlError("invalid", "Invalid file offset");
  const path = await locatePath(cwd, requested);
  let actual: string;
  try { actual = await realpath(path); }
  catch (error) { return asFileBrowserError(error, path); }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(actual, "r");
    const info = await handle.stat();
    if (!info.isFile()) throw new ControlError("invalid", "Path is not a file");
    if (offset > info.size) throw new ControlError("invalid", "File offset is past the end of the file");
    if (externallyPreviewedExtensions.has(extname(actual).toLowerCase())) return { path: actual, size: info.size, offset, nextOffset: null, binary: true };
    const { decoding, binary } = await detectEncoding(handle, info.size);
    if (binary) return { path: actual, size: info.size, offset, nextOffset: null, binary: true };
    const start = offset === 0 ? decoding.bom : offset;
    if (start >= info.size) return { path: actual, size: info.size, offset, nextOffset: null, encoding: decoding.encoding, binary: false, content: "" };
    const readLength = Math.min(fileContentChunkSize + 4, info.size - start);
    const bytes = Buffer.alloc(readLength);
    const { bytesRead } = await handle.read(bytes, 0, readLength, start);
    const buffer = bytes.subarray(0, bytesRead);
    const end = start + safeChunkEnd(buffer, decoding);
    const length = Math.max(0, end - start);
    const content = new TextDecoder(decoding.encoding).decode(buffer.subarray(0, length));
    return { path: actual, size: info.size, offset, nextOffset: end < info.size ? end : null, encoding: decoding.encoding, binary: false, content };
  } catch (error) {
    if (error instanceof ControlError) throw error;
    return asFileBrowserError(error, path);
  } finally { await handle?.close(); }
}

const textScriptExtensions = new Set([
  ".ps1", ".py", ".pyw", ".js", ".jse", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vbs", ".vbe", ".wsf", ".wsh", ".bat", ".cmd",
  ".sh", ".bash", ".zsh", ".fish", ".pl", ".rb", ".php", ".lua", ".r", ".psm1", ".psd1", ".hta", ".reg", ".command",
]);
const revealExtensions = new Set([".exe", ".com", ".lnk", ".url", ".msi", ".jar", ".desktop", ".app", ".msc"]);

export async function launchDetached(command: string, args: string[]): Promise<void> {
  await new Promise<void>((resolveLaunch, rejectLaunch) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", shell: false, windowsHide: true });
    let started = false;
    let running: NodeJS.Timeout | undefined;
    child.once("error", rejectLaunch);
    child.once("spawn", () => {
      started = true;
      child.unref();
      // 有些启动器会与所打开的应用一起停留在前台。
      running = setTimeout(resolveLaunch, 2_000);
    });
    child.once("close", (code, signal) => {
      clearTimeout(running);
      if (!started) return;
      if (code === 0) resolveLaunch();
      else rejectLaunch(new Error(`The application launcher exited with ${signal ? `signal ${signal}` : `code ${code}`}`));
    });
  });
}

async function launchInForeground(request: FileLaunch, command: string, args: string[]): Promise<void> {
  // 资源管理器要求 `/select,"路径"` 整体作为参数，由脚本按原样传入，避免再次加引号。
  const argumentLine = args[0] === "/select," ? `/select,"${request.path}"` : `"${request.path}"`;
  const folder = command !== "explorer.exe" ? ""
    : request.action === "reveal" ? dirname(request.path)
    : (await stat(request.path)).isDirectory() ? request.path : "";
  await openInForeground(command, argumentLine, folder);
}

export function defaultLaunchArguments(request: FileLaunch, os = platform()): { command: string; args: string[]; textEditor: boolean } {
  if (request.text) {
    if (os === "win32") return { command: "notepad.exe", args: [request.path], textEditor: true };
    if (os === "darwin") return { command: "open", args: ["-t", request.path], textEditor: true };
    return { command: "code", args: ["--reuse-window", request.path], textEditor: true };
  }
  if (os === "win32") return { command: "explorer.exe", args: request.action === "reveal" ? ["/select,", request.path] : [request.path], textEditor: false };
  if (os === "darwin") return { command: "open", args: request.action === "reveal" ? ["-R", request.path] : [request.path], textEditor: false };
  return { command: "xdg-open", args: [request.action === "reveal" ? dirname(request.path) : request.path], textEditor: false };
}

async function launchTextEditor(path: string, os = platform()): Promise<void> {
  if (os === "darwin") return launchDetached("open", ["-t", path]);
  let lastError: unknown;
  for (const editor of ["code", "gedit", "kate", "mousepad", "xed", "pluma", "geany", "kwrite", "leafpad"]) {
    try { await launchDetached(editor, editor === "code" ? ["--reuse-window", path] : [path]); return; }
    catch (error) { lastError = error; }
  }
  throw new Error("No supported graphical text editor is available", { cause: lastError });
}

export async function launchWithDefaultApp(request: FileLaunch, os = platform()): Promise<void> {
  if (request.text && os !== "win32") return launchTextEditor(request.path, os);
  const { command, args } = defaultLaunchArguments(request, os);
  if (os === "win32") return launchInForeground(request, command, args);
  return launchDetached(command, args);
}

function pathexts(os: string): Set<string> {
  const configured = os === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.PS1").split(/[;:]/) : [];
  return new Set(configured.map(value => value.toLowerCase()));
}

export class FileBrowser {
  private readonly launcher: FileBrowserLauncher;
  private readonly os: string;

  constructor(launcher: FileBrowserLauncher = launchWithDefaultApp, os = platform()) {
    this.launcher = launcher;
    this.os = os;
  }

  list(cwd: string, path = ""): Promise<FileListResult> { return listFiles(cwd, path); }
  search(cwd: string, query = ""): Promise<FileSearchResult> { return searchFiles(cwd, query); }
  content(cwd: string, path = "", offset = 0): Promise<FileContentResult> { return readFileContent(cwd, path, offset); }

  async open(cwd: string, requested: string, action: "open" | "reveal"): Promise<FileOpenResult> {
    const path = await locatePath(cwd, requested);
    let actual: string;
    let info;
    try { actual = await realpath(path); info = await stat(actual); }
    catch (error) { return asFileBrowserError(error, path); }
    const extension = extname(actual).toLowerCase();
    const executableByExtension = this.os === "win32" && pathexts(this.os).has(extension);
    const textScript = textScriptExtensions.has(extension);
    let reveal = action === "reveal" || revealExtensions.has(extension) || executableByExtension && !textScript;
    let text = false;
    if (!reveal && info.isFile()) {
      if (textScript) text = true;
      else if (this.os !== "win32" && (info.mode & 0o111) !== 0) {
        const handle = await open(actual, "r");
        try { const sample = await prefix(handle, info.size, 4096); text = !sample.includes(0) && [...sample].filter(byte => byte < 32 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13).length / Math.max(1, sample.length) < 0.02; }
        finally { await handle.close(); }
        if (!text) reveal = true;
      }
    }
    const actualAction = reveal ? "reveal" : "open";
    await this.launcher({ path: actual, action: actualAction, text });
    return { path: actual, action: text ? "open" : actualAction, openedWith: reveal ? "file-manager" : text ? "text-editor" : "default-app" };
  }
}
