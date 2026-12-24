import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listGitChanges, readGitDiff, type GitChangesResult, type GitDiffResult } from "../src/core/git-changes.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import { config } from "./helpers.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...args], { cwd, stdio: "pipe" }).toString();

async function temp(t: test.TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agenthub-git-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function repository(t: test.TestContext, files: Record<string, string | Buffer> = {}): Promise<string> {
  const root = await temp(t);
  git(root, "init", "-q");
  git(root, "config", "core.autocrlf", "false");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(root, name, ".."), { recursive: true });
    await writeFile(join(root, name), content);
  }
  if (Object.keys(files).length) { git(root, "add", "-A"); git(root, "commit", "-qm", "init"); }
  return root;
}

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}\n`).join("");
const byName = (result: GitChangesResult) => Object.fromEntries(result.files.map(file => [file.relative, file]));
const types = (diff: GitDiffResult) => diff.hunks.flatMap(hunk => hunk.lines.map(line => line.type));

test("changes combine staged, unstaged and untracked files with non-ASCII names, without touching the repository", async t => {
  const root = await repository(t, { ".gitignore": "ignored.log\n", "中文 目录/修改.txt": "一\n二\n", "gone.txt": "a\nb\n", "旧名.txt": numbered(20),
    "staged.txt": "x\n", "blob.bin": Buffer.from([0, 1, 2]), "same.txt": "same\n" });
  await writeFile(join(root, "中文 目录/修改.txt"), "一\n三\n");
  await unlink(join(root, "gone.txt"));
  git(root, "mv", "旧名.txt", "新名.txt");
  await writeFile(join(root, "staged.txt"), "y\n");
  git(root, "add", "staged.txt");
  await writeFile(join(root, "added.txt"), "added\n");
  git(root, "add", "added.txt");
  await writeFile(join(root, "blob.bin"), Buffer.from([0, 9]));
  await writeFile(join(root, "未跟踪.txt"), "u1\r\nu2\r\n");
  await writeFile(join(root, "ignored.log"), "ignored\n");
  await utimes(join(root, "same.txt"), new Date(), new Date(Date.now() + 5_000));
  const index = await readFile(join(root, ".git/index"));
  const objects = await readdir(join(root, ".git/objects"), { recursive: true });

  const result = await listGitChanges(root);
  assert.equal(result.repo, true);
  assert.equal(result.root, root);
  assert.equal(result.truncated, false);
  const files = byName(result);
  assert.deepEqual(Object.keys(files).sort(), ["added.txt", "blob.bin", "gone.txt", "staged.txt", "中文 目录/修改.txt", "新名.txt", "未跟踪.txt"].sort());
  assert.deepEqual(files["中文 目录/修改.txt"], { path: join(root, "中文 目录", "修改.txt"), relative: "中文 目录/修改.txt", status: "modified", additions: 1, deletions: 1, binary: false });
  assert.deepEqual([files["gone.txt"]!.status, files["gone.txt"]!.deletions], ["deleted", 2]);
  assert.deepEqual([files["新名.txt"]!.status, files["新名.txt"]!.oldRelative], ["renamed", "旧名.txt"]);
  assert.equal(files["staged.txt"]!.status, "modified");
  assert.equal(files["added.txt"]!.status, "added");
  assert.deepEqual([files["blob.bin"]!.binary, files["blob.bin"]!.additions], [true, null]);
  assert.deepEqual([files["未跟踪.txt"]!.status, files["未跟踪.txt"]!.additions, files["未跟踪.txt"]!.deletions], ["untracked", 2, 0]);

  const modified = await readGitDiff(root, join(root, "中文 目录", "修改.txt"));
  assert.deepEqual(modified.hunks, [{ oldStart: 1, newStart: 1, lines: [{ type: "context", text: "一" }, { type: "del", text: "二" }, { type: "add", text: "三" }] }]);
  const untracked = await readGitDiff(root, join(root, "未跟踪.txt"));
  assert.deepEqual(untracked.hunks[0]!.lines, [{ type: "add", text: "u1" }, { type: "add", text: "u2" }]);
  assert.deepEqual(types(await readGitDiff(root, join(root, "added.txt"))), ["add"]);
  const deleted = await readGitDiff(root, join(root, "gone.txt"));
  assert.deepEqual([deleted.status, types(deleted)], ["deleted", ["del", "del"]]);
  const renamed = await readGitDiff(root, join(root, "新名.txt"));
  assert.deepEqual([renamed.status, renamed.hunks], ["renamed", []]);
  assert.equal((await readGitDiff(root, join(root, "新名.txt"), "all")).hunks[0]!.lines.length, 20);
  assert.equal((await readGitDiff(root, join(root, "旧名.txt"))).status, "deleted");
  const binary = await readGitDiff(root, join(root, "blob.bin"));
  assert.deepEqual([binary.binary, binary.hunks], [true, []]);
  const same = await readGitDiff(root, join(root, "same.txt"), "all");
  assert.deepEqual([same.status, same.hunks], ["unchanged", []]);
  await assert.rejects(readGitDiff(root, join(root, "missing.txt")), { code: "not_found" });
  await assert.rejects(readGitDiff(root, join(root, ".git", "config")), { code: "not_found" });
  await assert.rejects(readGitDiff(root, join(root, "added.txt"), "-1"), { code: "invalid" });

  assert.deepEqual(await readFile(join(root, ".git/index")), index);
  assert.deepEqual(await readdir(join(root, ".git/objects"), { recursive: true }), objects);
});

test("context selects surrounding lines, CRLF is stripped and large files are not expanded", async t => {
  const original = numbered(40).replaceAll("\n", "\r\n");
  const root = await repository(t, { "crlf.txt": original, "big.txt": "a\n", "long.txt": "a\n", "old-big.txt": "x".repeat(1_100_000), "gbk.txt": Buffer.from([0xd6, 0xd0, 0x0a]) });
  await writeFile(join(root, "crlf.txt"), original.replace("line 20\r\n", "changed\r\n"));
  await writeFile(join(root, "big.txt"), "x".repeat(1_100_000));
  await writeFile(join(root, "long.txt"), "a\n".repeat(20_001));
  await unlink(join(root, "old-big.txt"));
  await writeFile(join(root, "gbk.txt"), Buffer.from([0xce, 0xc4, 0x0a]));
  const path = join(root, "crlf.txt");
  const diff = await readGitDiff(root, path);
  assert.deepEqual([diff.hunks[0]!.oldStart, diff.hunks[0]!.lines.length], [17, 8]);
  assert.ok(diff.hunks[0]!.lines.every(line => !line.text.includes("\r")));
  assert.equal((await readGitDiff(root, path, "0")).hunks[0]!.lines.length, 2);
  const all = await readGitDiff(root, path, "all");
  assert.deepEqual([all.hunks.length, all.hunks[0]!.oldStart, all.hunks[0]!.lines.length], [1, 1, 41]);
  for (const name of ["big.txt", "long.txt", "old-big.txt"]) {
    const result = await readGitDiff(root, join(root, name));
    assert.deepEqual([result.tooLarge, result.hunks], [true, []], name);
  }
  assert.deepEqual((await readGitDiff(root, join(root, "gbk.txt"))).hunks[0]!.lines.map(line => line.text), ["中", "文"]);
});

test("repositories without commits, non-repositories, conflicts and the file cap", async t => {
  const plain = await temp(t);
  assert.deepEqual(await listGitChanges(plain), { repo: false, root: null, files: [], truncated: false });
  await writeFile(join(plain, "a.txt"), "a");
  await assert.rejects(readGitDiff(plain, join(plain, "a.txt")), { code: "not_found" });

  const fresh = await repository(t);
  await writeFile(join(fresh, "staged.txt"), "s\n");
  git(fresh, "add", "staged.txt");
  await writeFile(join(fresh, "new.txt"), "n\n");
  assert.deepEqual((await listGitChanges(fresh)).files.map(file => [file.relative, file.status, file.additions]), [["new.txt", "untracked", 1], ["staged.txt", "added", 1]]);
  assert.deepEqual(types(await readGitDiff(fresh, join(fresh, "staged.txt"))), ["add"]);

  const conflict = await repository(t, { "c.txt": "base\n" });
  git(conflict, "checkout", "-qb", "other");
  await writeFile(join(conflict, "c.txt"), "other\n");
  git(conflict, "commit", "-qam", "other");
  git(conflict, "checkout", "-q", "-");
  await writeFile(join(conflict, "c.txt"), "mine\n");
  git(conflict, "commit", "-qam", "mine");
  assert.throws(() => git(conflict, "merge", "other"));
  assert.deepEqual((await listGitChanges(conflict)).files.map(file => [file.relative, file.status]), [["c.txt", "modified"]]);
  assert.ok((await readGitDiff(conflict, join(conflict, "c.txt"))).hunks[0]!.lines.some(line => line.text.startsWith("<<<<<<<")));

  const many = await repository(t);
  for (let index = 0; index < 505; index++) await writeFile(join(many, `f-${index}.txt`), "");
  const listed = await listGitChanges(many);
  assert.deepEqual([listed.files.length, listed.truncated], [500, true]);
});

test("repository configuration cannot run external programs", async t => {
  const root = await repository(t, { "a.txt": "a\n", ".gitattributes": "*.txt filter=evil diff=evil\n*.md filter=a=b\n", "b.md": "b\n" });
  const marker = join(root, ".git", "ran");
  const command = `"${process.execPath.replaceAll("\\", "/")}" -e "require('fs').writeFileSync('${marker.replaceAll("\\", "/")}','1')"`;
  for (const key of ["filter.evil.clean", "filter.evil.process", "filter.a=b.clean", "diff.external", "diff.evil.textconv", "diff.evil.command", "core.fsmonitor"]) {
    if (key.includes("=")) await writeFile(join(root, ".git/config"), `${await readFile(join(root, ".git/config"), "utf8")}[filter "a=b"]\n\tclean = ${JSON.stringify(command)}\n`);
    else git(root, "config", key, command);
  }
  await writeFile(join(root, "a.txt"), "changed\n");
  await writeFile(join(root, "b.md"), "changed\n");
  assert.equal((await listGitChanges(root)).files.length, 2);
  for (const name of ["a.txt", "b.md"]) assert.deepEqual(types(await readGitDiff(root, join(root, name))), ["del", "add"]);
  await assert.rejects(stat(marker), { code: "ENOENT" });
});

test("cwd restriction keeps results inside the selected directory", async t => {
  const root = await repository(t, { "sub/in.txt": "in\n", "out.txt": "out\n", "moving.txt": numbered(10) });
  const sub = join(root, "sub");
  await writeFile(join(sub, "in.txt"), "in2\n");
  await writeFile(join(root, "out.txt"), "out2\n");
  await rename(join(root, "moving.txt"), join(sub, "moved.txt"));
  git(root, "add", "-A", "moving.txt", "sub/moved.txt");
  const elsewhere = await temp(t);
  await writeFile(join(elsewhere, "secret.txt"), "secret\n");
  await symlink(elsewhere, join(sub, "link"), process.platform === "win32" ? "junction" : "dir");

  const restricted = await listGitChanges(sub, true);
  assert.equal(restricted.root, root);
  assert.deepEqual(restricted.files.map(file => [file.relative, file.status, file.oldRelative, file.additions]),
    [["sub/in.txt", "modified", undefined, 1], ["sub/moved.txt", "added", undefined, null]]);
  const moved = await readGitDiff(sub, join(sub, "moved.txt"), "all", true);
  assert.deepEqual([moved.status, new Set(types(moved))], ["added", new Set(["add"])]);
  await assert.rejects(readGitDiff(sub, join(root, "out.txt"), null, true), { code: "invalid" });
  await assert.rejects(readGitDiff(sub, "../out.txt", null, true), { code: "invalid" });
  await assert.rejects(readGitDiff(sub, join(sub, "link", "secret.txt"), null, true), { code: "invalid" });
  assert.equal((await listGitChanges(sub)).files.some(file => file.relative === "out.txt"), true);
});

async function testHub(t: test.TestContext, cwd: string, machine = "local", lan = false) {
  const source = new FakeSource(machine);
  const settings = config({ machine, database: ":memory:", ...(lan ? { lan: { listen: "127.0.0.1:0", token: "git-token" } } : {}) });
  const store = new HubStore(settings.database, [source], settings.ringSize);
  store.upsertSession({ ...source.meta, cwd });
  const server = new HubHttpServer(store, settings);
  const address = await server.listen();
  t.after(async () => { await source.stop(); await server.close(); store.close(); });
  return { ...address, server, id: source.meta.sessionId, url: `http://127.0.0.1:${address.port}` };
}

test("HTTP endpoints serve sessions, working directories and peers", async t => {
  const root = await repository(t, { "a.txt": "a\n" });
  await writeFile(join(root, "a.txt"), "b\n");
  const peer = await testHub(t, root, "peer-host", true);
  const local = await testHub(t, root);
  local.server.peers.addPeer({ name: "remote", url: `http://127.0.0.1:${peer.lanPort}`, token: "git-token" });
  await local.server.peers.refresh();
  const path = join(root, "a.txt");
  for (const id of [local.id, peer.id.replace("peer-host:", "remote:")]) {
    const base = `${local.url}/api/sessions/${encodeURIComponent(id)}/files`;
    const changes = await fetch(`${base}/changes`).then(response => response.json()) as GitChangesResult;
    assert.deepEqual(Object.keys(changes).sort(), ["files", "repo", "root", "truncated"]);
    assert.equal(changes.files[0]!.path, path);
    const diff = await fetch(`${base}/diff?${new URLSearchParams({ path, context: "all" })}`).then(response => response.json()) as GitDiffResult;
    assert.deepEqual([diff.status, types(diff)], ["modified", ["del", "add"]]);
  }
  const changes = await fetch(`${local.url}/api/files/changes?${new URLSearchParams({ cwd: root })}`);
  assert.equal(changes.status, 200);
  assert.equal((await changes.json() as GitChangesResult).files.length, 1);
  const diff = await fetch(`${local.url}/api/files/diff?${new URLSearchParams({ cwd: root, path })}`);
  assert.equal((await diff.json() as GitDiffResult).status, "modified");
  const lan = await fetch(`http://127.0.0.1:${peer.lanPort}/api/files/changes?${new URLSearchParams({ cwd: root })}`, { headers: { authorization: "Bearer git-token" } });
  assert.equal(lan.status, 403);
});
