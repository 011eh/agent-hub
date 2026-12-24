import { execFile } from "node:child_process";
import { copyFile, lstat, mkdtemp, readFile, readlink, realpath, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ControlError } from "../model/index.ts";
import { expandPath } from "./file-browser.ts";

export const gitChangeLimit = 500;
export const gitDiffSizeLimit = 1024 * 1024;
export const gitDiffLineLimit = 20_000;

const gitTimeout = 10_000;
const gitOutputLimit = 16 * 1024 * 1024;

export type GitChangeStatus = "modified" | "added" | "deleted" | "renamed" | "untracked";

export interface GitChange {
  path: string;
  relative: string;
  oldRelative?: string;
  status: GitChangeStatus;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

export interface GitChangesResult {
  repo: boolean;
  root: string | null;
  files: GitChange[];
  truncated: boolean;
}

export interface GitDiffLine { type: "context" | "add" | "del"; text: string }
export interface GitDiffHunk { oldStart: number; newStart: number; lines: GitDiffLine[] }

export interface GitDiffResult {
  path: string;
  relative: string;
  status: GitChangeStatus | "unchanged";
  binary: boolean;
  tooLarge: boolean;
  hunks: GitDiffHunk[];
}

interface Output { code: number; stdout: Buffer; stderr: string; overflow: boolean }
interface Repo { root: string; base: string; config: [string, string][]; index?: string }
interface Entry { status: GitChangeStatus; relative: string; oldRelative?: string }

// 配置经环境变量传入：-c 会在第一个 = 处切分，名称含 = 的过滤器将无法覆盖。
function run(cwd: string, args: string[], config: [string, string][] = [], input?: string, index?: string): Promise<Output> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // hub 可能从某个 git 环境中启动，继承的仓库变量会让命令指向别的仓库。
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE", "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS"]) delete env[name];
  Object.assign(env, { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });
  if (index) env.GIT_INDEX_FILE = index;
  const settings: [string, string][] = [["core.fsmonitor", "false"], ...config];
  env.GIT_CONFIG_COUNT = String(settings.length);
  settings.forEach(([key, value], index) => { env[`GIT_CONFIG_KEY_${index}`] = key; env[`GIT_CONFIG_VALUE_${index}`] = value; });
  return new Promise((done, fail) => {
    const child = execFile("git", args, { cwd, env, encoding: "buffer", timeout: gitTimeout, maxBuffer: gitOutputLimit, windowsHide: true }, (error, stdout, stderr) => {
      const code = (error as { code?: unknown } | null)?.code;
      if (!error) done({ code: 0, stdout, stderr: "", overflow: false });
      else if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") done({ code: 0, stdout, stderr: "", overflow: true });
      else if (typeof code === "number") done({ code, stdout, stderr: stderr.toString("utf8"), overflow: false });
      else fail(new ControlError("unavailable", code === "ENOENT" ? "Git is not available" : "Git did not finish in time"));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

function failed(output: Output): never {
  throw new ControlError("unavailable", `Git failed: ${output.stderr.trim().split("\n")[0]?.slice(0, 300) || `exit code ${output.code}`}`);
}

async function git(repo: Repo, args: string[]): Promise<Output> {
  const output = await run(repo.root, args, repo.config, undefined, repo.index);
  if (output.code !== 0) failed(output);
  return output;
}

async function openRepo(directory: string): Promise<Repo | null> {
  const top = await run(directory, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) {
    if (/not a git repository|must be run in a work tree/i.test(top.stderr)) return null;
    failed(top);
  }
  const root = await realpath(resolve(top.stdout.toString("utf8").replace(/\r?\n$/, "")));
  const settings: [string, string][] = [["core.hooksPath", "/dev/null"], ["core.quotepath", "false"], ["core.splitIndex", "false"], ["diff.suppressBlankEmpty", "false"]];
  // diff 读取工作区文件时会运行 clean/process 过滤器，仓库配置中定义的过滤器一律停用。
  const filters = await run(root, ["config", "--show-scope", "--name-only", "-z", "--get-regexp", "^filter\\."]);
  const fields = filters.stdout.toString("utf8").split("\0");
  const drivers = new Set<string>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const driver = /^filter\.(.*)\.(?:clean|smudge|process|required)$/s.exec(fields[index + 1]!)?.[1];
    if (driver && (fields[index] === "local" || fields[index] === "worktree")) drivers.add(driver);
  }
  for (const driver of drivers) {
    settings.push([`filter.${driver}.clean`, ""], [`filter.${driver}.smudge`, ""], [`filter.${driver}.process`, ""], [`filter.${driver}.required`, "false"]);
  }
  const head = await run(root, ["rev-parse", "-q", "--verify", "HEAD^{tree}"], settings);
  let base = head.stdout.toString("utf8").trim();
  if (head.code !== 0) {
    // 还没有提交时与空树比较；不带 -w，不会写入仓库。
    const empty = await run(root, ["hash-object", "-t", "tree", "--stdin"], settings, "");
    if (empty.code !== 0) failed(empty);
    base = empty.stdout.toString("utf8").trim();
  }
  return { root, base, config: settings };
}

/**
 * porcelain diff 即使在 GIT_OPTIONAL_LOCKS=0 下也会把刷新结果写回 index，因此让 git 使用副本。
 * 副本保留原 mtime，git 据此判断哪些条目需要比较内容。
 */
async function withPrivateIndex<T>(repo: Repo, work: (repo: Repo) => Promise<T>): Promise<T> {
  const source = resolve(repo.root, (await git(repo, ["rev-parse", "--git-path", "index"])).stdout.toString("utf8").replace(/\r?\n$/, ""));
  const directory = await mkdtemp(join(tmpdir(), "agenthub-git-index-"));
  try {
    const index = join(directory, "index");
    try {
      const info = await stat(source);
      await copyFile(source, index);
      await utimes(index, info.atime, info.mtime);
    } catch (error) {
      // 新仓库还没有 index。
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ControlError("unavailable", "Git index cannot be read");
    }
    return await work({ ...repo, index });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

// 子模块只比较提交号：检查其工作区会在子模块内运行 git，读取另一份配置。
const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--ignore-submodules=dirty", "--submodule=short", "-M"];

const posix = (path: string) => path.split(sep).join("/");
const fold = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;

function inside(path: string, directory: string): boolean {
  const child = relative(directory, path);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

/** 解析到最近的现存目录的真实路径，使已删除的文件也能定位。 */
async function canonical(directory: string): Promise<{ existing: string; path: string }> {
  const missing: string[] = [];
  for (let current = directory;; current = dirname(current)) {
    try {
      const existing = await realpath(current);
      if ((await lstat(existing)).isDirectory()) return { existing, path: join(existing, ...missing) };
    } catch {}
    if (dirname(current) === current) throw new ControlError("not_found", "File or directory not found");
    missing.unshift(basename(current));
  }
}

async function trackedEntries(repo: Repo): Promise<{ entries: Entry[]; truncated: boolean }> {
  const output = await git(repo, ["diff", ...diffOptions, "--name-status", "-z", repo.base, "--"]);
  const fields = output.stdout.toString("utf8").split("\0");
  fields.pop();
  const entries = new Map<string, Entry>();
  for (let index = 0; index + 1 < fields.length;) {
    const code = fields[index++]![0];
    if (code === "R") {
      const oldRelative = fields[index++]!, path = fields[index++];
      if (path !== undefined) entries.set(path, { status: "renamed", relative: path, oldRelative });
    } else {
      const path = fields[index++]!;
      // 冲突文件可能先以 U 出现再以 M 出现。
      entries.set(path, { status: code === "A" ? "added" : code === "D" ? "deleted" : "modified", relative: path });
    }
  }
  return { entries: [...entries.values()], truncated: output.overflow };
}

async function untrackedPaths(repo: Repo, pathspec: string): Promise<{ paths: string[]; truncated: boolean }> {
  const output = await git(repo, ["ls-files", "--others", "--exclude-standard", "-z", "--", pathspec || "."]);
  const paths = output.stdout.toString("utf8").split("\0");
  paths.pop();
  // 以 / 结尾的是嵌套仓库目录，不是文件。
  return { paths: paths.filter(path => !path.endsWith("/")), truncated: output.overflow };
}

async function numstat(repo: Repo, paths: string[] = []): Promise<Map<string, { additions: number | null; deletions: number | null }>> {
  const output = await git(repo, ["diff", ...diffOptions, "--numstat", "-z", repo.base, "--", ...paths]);
  const fields = output.stdout.toString("utf8").split("\0");
  fields.pop();
  const counts = new Map<string, { additions: number | null; deletions: number | null }>();
  for (let index = 0; index < fields.length; index++) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(fields[index]!);
    if (!match) continue;
    let path = match[3]!;
    if (!path) { index += 2; path = fields[index] ?? ""; }
    counts.set(path, { additions: match[1] === "-" ? null : Number(match[1]), deletions: match[2] === "-" ? null : Number(match[2]) });
  }
  return counts;
}

type Content = { tooLarge: true } | { tooLarge: false; binary: boolean; data: Buffer };

/** 读取工作区文件本身；符号链接按 git 的方式取链接目标，不跟随。 */
async function worktreeContent(path: string): Promise<Content | null> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return { tooLarge: false, binary: false, data: Buffer.from(await readlink(path)) };
    if (!info.isFile()) return null;
    if (info.size > gitDiffSizeLimit) return { tooLarge: true };
    const data = await readFile(path);
    return { tooLarge: false, binary: data.subarray(0, 8000).includes(0), data };
  } catch { return null; }
}

function decode(data: Buffer): string {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); }
  catch { return new TextDecoder("gb18030").decode(data); }
}

function textLines(data: Buffer): string[] {
  const lines = decode(data).replace(/^\uFEFF/, "").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map(line => line.replace(/\r$/, ""));
}

/**
 * 工作区相对 HEAD 的改动。restrict 是 cwd 接口允许访问的目录（真实路径），
 * 为空时返回整个仓库。
 */
export async function listGitChanges(cwd: string, restrict = false): Promise<GitChangesResult> {
  const directory = await workingDirectory(cwd);
  const repo = await openRepo(directory);
  if (!repo) return { repo: false, root: null, files: [], truncated: false };
  return withPrivateIndex(repo, indexed => collectChanges(indexed, directory, restrict));
}

async function collectChanges(repo: Repo, directory: string, restrict: boolean): Promise<GitChangesResult> {
  const scope = restrict ? directory : repo.root;
  const tracked = await trackedEntries(repo);
  const untracked = await untrackedPaths(repo, posix(relative(repo.root, scope)));
  const entries = new Map<string, Entry>(tracked.entries.map(entry => [entry.relative, entry]));
  for (const path of untracked.paths) entries.set(path, { status: "untracked", relative: path });

  const parents = new Map<string, Promise<boolean>>();
  const allowed = (path: string): Promise<boolean> => {
    if (!restrict) return Promise.resolve(true);
    const absolute = join(repo.root, path);
    if (!inside(absolute, scope)) return Promise.resolve(false);
    const parent = dirname(absolute);
    let result = parents.get(parent);
    // 目录链接（junction）可能指向允许范围之外。
    if (!result) parents.set(parent, result = canonical(parent).then(found => inside(found.path, scope)));
    return result;
  };
  const visible: Entry[] = [];
  // 因访问范围改写过状态的重命名条目，原有行数不再适用。
  const uncounted = new WeakSet<Entry>();
  const rewrite = (entry: Entry) => { uncounted.add(entry); visible.push(entry); };
  for (const entry of [...entries.values()].sort((a, b) => a.relative < b.relative ? -1 : 1)) {
    const current = await allowed(entry.relative);
    if (entry.oldRelative === undefined) { if (current) visible.push(entry); continue; }
    const previous = await allowed(entry.oldRelative);
    if (current && previous) visible.push(entry);
    else if (current) rewrite({ status: "added", relative: entry.relative });
    else if (previous) rewrite({ status: "deleted", relative: entry.oldRelative });
  }

  const listed = visible.slice(0, gitChangeLimit);
  const counts = await numstat(repo);
  const files: GitChange[] = [];
  for (let start = 0; start < listed.length; start += 16) {
    files.push(...await Promise.all(listed.slice(start, start + 16).map(async entry => {
      const path = join(repo.root, entry.relative);
      let additions: number | null = null, deletions: number | null = null, binary = false;
      if (entry.status === "untracked") {
        const content = await worktreeContent(path);
        if (content && !content.tooLarge) {
          binary = content.binary;
          if (!binary) { additions = textLines(content.data).length; deletions = 0; }
        }
      } else if (!uncounted.has(entry)) {
        const count = counts.get(entry.relative);
        if (count) { ({ additions, deletions } = count); binary = additions === null; }
      }
      return { path, relative: entry.relative, ...(entry.oldRelative === undefined ? {} : { oldRelative: entry.oldRelative }), status: entry.status, additions, deletions, binary };
    })));
  }
  return { repo: true, root: repo.root, files, truncated: visible.length > gitChangeLimit || tracked.truncated || untracked.truncated };
}

async function workingDirectory(cwd: string): Promise<string> {
  if (!cwd || !isAbsolute(cwd)) throw new ControlError("not_found", "Session working directory is unavailable");
  try {
    const directory = await realpath(cwd);
    if ((await lstat(directory)).isDirectory()) return directory;
  } catch {}
  throw new ControlError("not_found", "Working directory not found");
}

function parseContext(value: string | null): number | "all" {
  if (value === null || value === "") return 3;
  if (value === "all") return value;
  if (!/^\d{1,6}$/.test(value)) throw new ControlError("invalid", "context must be a line count or all");
  return Number(value);
}

function parseHunks(patch: Buffer): GitDiffHunk[] {
  const hunks: GitDiffHunk[] = [];
  let current: GitDiffHunk | undefined;
  const text = decode(patch).split("\n");
  if (text.at(-1) === "") text.pop();
  for (const line of text) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) { hunks.push(current = { oldStart: Number(header[1]), newStart: Number(header[2]), lines: [] }); continue; }
    // 类型变化（文件与符号链接互换）会输出两段 diff。
    if (line.startsWith("diff --git ")) current = undefined;
    if (!current) continue;
    const type = line[0] === "+" ? "add" : line[0] === "-" ? "del" : line[0] === " " ? "context" : undefined;
    if (!type) continue;
    let value = line.slice(1).replace(/\r$/, "");
    if ((type === "del" ? current.oldStart : current.newStart) === 1) value = value.replace(/^\uFEFF/, "");
    current.lines.push({ type, text: value });
  }
  return hunks;
}

/** restrict 与 listGitChanges 相同；否则与文件内容接口一致，按文件所在仓库比较。 */
export async function readGitDiff(cwd: string, requested: string, contextValue: string | null = null, restrict = false): Promise<GitDiffResult> {
  const context = parseContext(contextValue);
  if (!requested || requested.includes("\0")) throw new ControlError("invalid", "A file path is required");
  const directory = await workingDirectory(cwd);
  const absolute = resolve(directory, expandPath(requested));
  const parent = await canonical(dirname(absolute));
  let target = join(parent.path, basename(absolute));
  const outside = () => new ControlError("invalid", "Path is outside the selected working directory");
  if (restrict && !inside(target, directory)) throw outside();
  const repo = await openRepo(restrict ? directory : parent.existing);
  if (!repo || !inside(target, repo.root)) throw new ControlError("not_found", "File is not in a Git repository");
  return withPrivateIndex(repo, indexed => fileDiff(indexed, directory, target, context, restrict));
}

async function fileDiff(repo: Repo, directory: string, target: string, context: number | "all", restrict: boolean): Promise<GitDiffResult> {
  let path = posix(relative(repo.root, target));
  if (!path || path.split("/").some(part => part.toLowerCase() === ".git")) throw new ControlError("invalid", "Invalid file path");

  const info = await lstat(target).catch(() => null);
  if (info?.isDirectory()) throw new ControlError("invalid", "Path is not a file");
  const [untracked, tracked] = [await untrackedPaths(repo, path), await trackedEntries(repo)];
  let entry: Entry | undefined = untracked.paths.some(item => fold(item) === fold(path)) ? { status: "untracked", relative: path } : undefined;
  entry ??= tracked.entries.find(item => fold(item.relative) === fold(path));
  // 被重命名的旧路径按删除处理。
  if (!entry && tracked.entries.some(item => item.oldRelative !== undefined && fold(item.oldRelative) === fold(path))) entry = { status: "deleted", relative: path };
  if (entry) { path = entry.relative; target = join(repo.root, path); }
  if (entry?.oldRelative !== undefined && restrict) {
    const old = join(repo.root, entry.oldRelative);
    if (!inside(old, directory) || !inside((await canonical(dirname(old))).path, directory)) entry = { status: "added", relative: path };
  }
  const result: GitDiffResult = { path: target, relative: path, status: entry?.status ?? "unchanged", binary: false, tooLarge: false, hunks: [] };
  const tooLarge = (): GitDiffResult => ({ ...result, tooLarge: true, hunks: [] });
  if (!entry) {
    if (!info && (await run(repo.root, ["cat-file", "-e", `${repo.base}:${path}`], repo.config)).code !== 0) throw new ControlError("not_found", "File not found");
    return result;
  }

  const content = entry.status === "deleted" ? null : await worktreeContent(target);
  if (content?.tooLarge || (content && !content.binary && textLines(content.data).length > gitDiffLineLimit)) return tooLarge();
  if (entry.status === "untracked") {
    if (!content) return result;
    if (content.binary) return { ...result, binary: true };
    const lines = textLines(content.data).map(text => ({ type: "add" as const, text }));
    return { ...result, hunks: lines.length ? [{ oldStart: 0, newStart: 1, lines }] : [] };
  }

  const oldPath = entry.oldRelative ?? path;
  if (entry.status !== "added") {
    const size = await run(repo.root, ["cat-file", "-s", `${repo.base}:${oldPath}`], repo.config);
    if (size.code === 0 && Number(size.stdout.toString("utf8")) > gitDiffSizeLimit) return tooLarge();
  }
  const paths = entry.oldRelative === undefined ? [path] : [entry.oldRelative, path];
  // 因访问范围改为 added 的条目只传新路径，git 会按新增文件输出。
  if ((await numstat(repo, paths)).get(path)?.additions === null) return { ...result, binary: true };
  const patch = await git(repo, ["diff", ...diffOptions, "--inter-hunk-context=0", `--unified=${context === "all" ? 1_000_000 : context}`, repo.base, "--", ...paths]);
  if (patch.overflow || patch.stdout.length > 4 * gitDiffSizeLimit) return tooLarge();
  let hunks = parseHunks(patch.stdout);
  // 仅重命名或仅改权限时没有 hunk，全文视图仍要给出内容。
  if (!hunks.length && context === "all" && content && !content.binary) {
    const lines = textLines(content.data).map(text => ({ type: "context" as const, text }));
    if (lines.length) hunks = [{ oldStart: 1, newStart: 1, lines }];
  }
  const lineLimit = entry.status === "deleted" ? gitDiffLineLimit : 2 * gitDiffLineLimit;
  if (hunks.reduce((total, hunk) => total + hunk.lines.length, 0) > lineLimit) return tooLarge();
  return { ...result, hunks };
}
