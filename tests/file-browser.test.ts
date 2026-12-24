import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { FileBrowser, defaultLaunchArguments, expandPath, fileContentChunkSize, launchDetached } from "../src/core/file-browser.ts";
import { HubStore } from "../src/core/store.ts";
import { HubHttpServer } from "../src/http/server.ts";
import { FakeSource } from "../src/sources/fake/index.ts";
import { config } from "./helpers.ts";

async function testHub(t: test.TestContext, options: { machine?: string; lan?: boolean; launcher?: (request: { path: string; action: "open" | "reveal"; text: boolean }) => Promise<void> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "agenthub-file-browser-"));
  const cwd = join(root, "session");
  await mkdir(cwd);
  const machine = options.machine ?? "local";
  const source = new FakeSource(machine);
  const settings = config({ machine, database: ":memory:", ...(options.lan ? { lan: { listen: "127.0.0.1:0", token: "files-token" } } : {}) });
  const store = new HubStore(settings.database, [source], settings.ringSize);
  store.upsertSession({ ...source.meta, cwd });
  const server = new HubHttpServer(store, settings, undefined, undefined, undefined, options.launcher);
  const address = await server.listen();
  const hub = { root, cwd, source, store, server, ...address, id: source.meta.sessionId, url: `http://127.0.0.1:${address.port}`,
    async close() { await source.stop(); await server.close(); store.close(); await rm(root, { recursive: true, force: true }); } };
  t.after(() => hub.close());
  return hub;
}

test("file listing is one level, directory first, bounded, and includes hidden and outside-cwd paths", async t => {
  const hub = await testHub(t);
  await mkdir(join(hub.cwd, "z-directory"));
  await mkdir(join(hub.cwd, "A-directory"));
  await writeFile(join(hub.cwd, ".env"), "visible by user choice");
  await writeFile(join(hub.cwd, "b.txt"), "12345");
  const outside = join(hub.root, "outside.txt");
  await writeFile(outside, "outside cwd");
  const response = await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/files/list`);
  assert.equal(response.status, 200);
  const result = await response.json() as { entries: { name: string; path: string; kind: string; size: number | null }[]; truncated: boolean; openAllowed: boolean };
  assert.equal(result.openAllowed, true);
  assert.deepEqual(await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/files/access`).then(response => response.json()), { openAllowed: true });
  assert.deepEqual(result.entries.slice(0, 2).map(entry => [entry.name, entry.kind]), [["A-directory", "directory"], ["z-directory", "directory"]]);
  assert.ok(result.entries.some(entry => entry.name === ".env"));
  assert.equal(result.entries.find(entry => entry.name === "b.txt")?.size, 5);
  assert.equal(result.truncated, false);
  const outsideResult = await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/files/content?${new URLSearchParams({ path: outside })}`).then(response => response.json()) as { content: string };
  assert.equal(outsideResult.content, "outside cwd");
  for (let index = 0; index < 505; index++) await writeFile(join(hub.cwd, `entry-${String(index).padStart(3, "0")}.txt`), "");
  const limited = await fetch(`${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/files/list`).then(response => response.json()) as { entries: unknown[]; truncated: boolean };
  assert.equal(limited.entries.length, 500);
  assert.equal(limited.truncated, true);
});

test("relative references resolve against the repository root, subdirectories and bare file names", async t => {
  const root = await mkdtemp(join(tmpdir(), "agenthub-file-locate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "web");
  for (const directory of [".git", "web/src", "web/node_modules/pkg", "server/core", "web/nested/core"]) await mkdir(join(root, directory), { recursive: true });
  for (const [file, content] of [["README.md", "root"], ["web/src/app.ts", "app"], ["server/core/jobs.ts", "server"],
    ["web/nested/core/jobs.ts", "web"], ["web/node_modules/pkg/hidden.ts", "dependency"]] as const) await writeFile(join(root, file), content);
  const browser = new FileBrowser();
  const read = async (path: string) => (await browser.content(cwd, path)).content;
  assert.equal(await read("src/app.ts"), "app");
  assert.equal(await read("web/src/app.ts"), "app");
  assert.equal(await read("README.md"), "root");
  assert.equal(await read("app.ts"), "app");
  assert.equal(await read("core/jobs.ts"), "web");
  assert.equal(await read("server/core/jobs.ts"), "server");
  await assert.rejects(read("hidden.ts"), { code: "not_found" });
  await assert.rejects(read("missing.ts"), { code: "not_found" });
});

test("file content chunks preserve UTF-8 boundaries and detect UTF-8 BOM, UTF-16, GB18030, and binary", async t => {
  const hub = await testHub(t);
  const session = encodeURIComponent(hub.id);
  const split = join(hub.cwd, "split.txt");
  await writeFile(split, "a".repeat(fileContentChunkSize - 1) + "🌟z", "utf8");
  const first = await fetch(`${hub.url}/api/sessions/${session}/files/content?${new URLSearchParams({ path: split })}`).then(response => response.json()) as { content: string; nextOffset: number | null; size: number };
  assert.equal(first.content, "a".repeat(fileContentChunkSize - 1));
  assert.equal(first.nextOffset, fileContentChunkSize - 1);
  const second = await fetch(`${hub.url}/api/sessions/${session}/files/content?${new URLSearchParams({ path: split, offset: String(first.nextOffset) })}`).then(response => response.json()) as { content: string; nextOffset: number | null };
  assert.equal(second.content, "🌟z");
  assert.equal(second.nextOffset, null);

  const utf8Bom = join(hub.cwd, "utf8.txt");
  await writeFile(utf8Bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("你好", "utf8")]));
  const utf8 = await fetch(`${hub.url}/api/sessions/${session}/files/content?${new URLSearchParams({ path: utf8Bom })}`).then(response => response.json()) as { content: string; encoding: string; binary: boolean };
  assert.deepEqual([utf8.content, utf8.encoding, utf8.binary], ["你好", "utf-8", false]);

  const utf16 = join(hub.cwd, "utf16.txt");
  await writeFile(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("wide text", "utf16le")]));
  const wide = await fetch(`${hub.url}/api/sessions/${session}/files/content?${new URLSearchParams({ path: utf16 })}`).then(response => response.json()) as { content: string; encoding: string };
  assert.deepEqual([wide.content, wide.encoding], ["wide text", "utf-16le"]);
  const utf16be = join(hub.cwd, "utf16be.txt");
  const le = Buffer.from("big endian", "utf16le");
  for (let index = 0; index < le.length; index += 2) [le[index], le[index + 1]] = [le[index + 1]!, le[index]!];
  await writeFile(utf16be, Buffer.concat([Buffer.from([0xfe, 0xff]), le]));
  const big = await fetch(`${hub.url}/api/sessions/${session}/files/content?${new URLSearchParams({ path: utf16be })}`).then(response => response.json()) as { content: string; encoding: string };
  assert.deepEqual([big.content, big.encoding], ["big endian", "utf-16be"]);

  const gb = join(hub.cwd, "gb.txt");
  await writeFile(gb, Buffer.from("d6d0cec4", "hex"));
  const legacy = await fetch(`${hub.url}/api/sessions/${session}/files/content?${new URLSearchParams({ path: gb })}`).then(response => response.json()) as { content: string; encoding: string; binary: boolean };
  assert.deepEqual([legacy.content, legacy.encoding, legacy.binary], ["中文", "gb18030", false]);

  const binaryPath = join(hub.cwd, "data.bin");
  await writeFile(binaryPath, Buffer.from([0, 1, 2, 3]));
  const binary = await fetch(`${hub.url}/api/sessions/${session}/files/content?${new URLSearchParams({ path: binaryPath })}`).then(response => response.json()) as { binary: boolean; content?: string };
  assert.equal(binary.binary, true);
  assert.equal(binary.content, undefined);
  for (const extension of ["mp4", "mp3", "pdf", "docx", "xlsx", "pptx", "zip", "7z"]) {
    const path = join(hub.cwd, `external-preview.${extension}`);
    await writeFile(path, "valid UTF-8 bytes without a binary marker");
    const result = await fetch(`${hub.url}/api/sessions/${session}/files/content?${new URLSearchParams({ path })}`).then(response => response.json()) as { binary: boolean; content?: string };
    assert.equal(result.binary, true, `${extension} should open outside the preview`);
    assert.equal(result.content, undefined);
  }
});

test("open resolves symlinks, routes scripts to a text editor, reveals binaries, and preserves arguments", async t => {
  const launches: { path: string; action: "open" | "reveal"; text: boolean }[] = [];
  const hub = await testHub(t, { launcher: async request => { launches.push(request); } });
  const script = join(hub.cwd, "inspect.ps1");
  await writeFile(script, "Write-Output 'not run'");
  const binary = join(hub.cwd, "tool.exe");
  await writeFile(binary, "binary");
  let link: string;
  if (process.platform === "win32") {
    const linked = join(hub.cwd, "linked");
    await symlink(hub.cwd, linked, "junction");
    link = join(linked, "inspect.ps1");
  } else {
    link = join(hub.cwd, "alias.txt");
    await symlink(script, link);
  }
  const api = `${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/files/open`;
  const open = (path: string, action = "open") => fetch(api, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, action }) });
  const opened = await open("inspect.ps1").then(response => response.json()) as { action: string; openedWith: string };
  assert.deepEqual(opened, { path: script, action: "open", openedWith: "text-editor" });
  assert.deepEqual(launches[0], { path: script, action: "open", text: true });
  const revealed = await open("tool.exe").then(response => response.json()) as { action: string; openedWith: string };
  assert.deepEqual(revealed, { path: binary, action: "reveal", openedWith: "file-manager" });
  assert.deepEqual(launches[1], { path: binary, action: "reveal", text: false });
  await open(process.platform === "win32" ? "linked/inspect.ps1" : "alias.txt");
  assert.equal(launches[2]?.path, script);
  assert.equal(launches[2]?.text, true);
  const special = "space & percent% dollar$ brackets[] 非ASCII.txt";
  await writeFile(join(hub.cwd, special), "safe");
  await open(special);
  assert.equal(launches[3]?.path, join(hub.cwd, special));
  await writeFile(join(hub.cwd, "batch.cmd"), "@echo off\r\n");
  const windowsBrowser = new FileBrowser(async request => { launches.push(request); }, "win32");
  const batch = await windowsBrowser.open(hub.cwd, "batch.cmd", "open");
  assert.equal(batch.action, "open");
  assert.deepEqual(launches[4], { path: join(hub.cwd, "batch.cmd"), action: "open", text: true });
  for (const [index, extension] of [".hta", ".reg", ".jse", ".wsf", ".wsh"].entries()) {
    const path = join(hub.cwd, `script${extension}`);
    await writeFile(path, "text script");
    await windowsBrowser.open(hub.cwd, path, "open");
    assert.deepEqual(launches[5 + index], { path, action: "open", text: true });
  }
  const shortcut = join(hub.cwd, "shortcut.lnk");
  await writeFile(shortcut, "not executable");
  assert.equal((await windowsBrowser.open(hub.cwd, shortcut, "open")).action, "reveal");
  assert.deepEqual(launches[10], { path: shortcut, action: "reveal", text: false });
  const quotedPath = String.raw`C:\work\say "hello" & 10% $[x].txt`;
  const windowsArgs = defaultLaunchArguments({ path: quotedPath, action: "open", text: false }, "win32");
  assert.equal(windowsArgs.command, "explorer.exe");
  assert.deepEqual(windowsArgs.args, [quotedPath]);
  assert.equal(defaultLaunchArguments({ path: quotedPath, action: "open", text: true }, "win32").args[0], quotedPath);
  const systemDefaultExtensions = ["mp4", "mov", "pdf", "docx", "xlsx", "pptx", "zip", "7z"];
  for (const [index, extension] of systemDefaultExtensions.entries()) {
    const path = join(hub.cwd, `external.${extension}`);
    await writeFile(path, "not executed");
    const result = await windowsBrowser.open(hub.cwd, path, "open");
    assert.deepEqual(result, { path, action: "open", openedWith: "default-app" });
    assert.deepEqual(launches[11 + index], { path, action: "open", text: false });
  }
});

test("environment, home and Git Bash paths expand before lookup", () => {
  process.env.AGENTHUB_TEST_DIR = "C:\\data";
  for (const prefix of ["%AGENTHUB_TEST_DIR%", "$env:AGENTHUB_TEST_DIR", "$AGENTHUB_TEST_DIR", "${AGENTHUB_TEST_DIR}"]) {
    assert.equal(expandPath(`${prefix}\\a.log`, "win32"), "C:\\data\\a.log");
  }
  delete process.env.AGENTHUB_TEST_DIR;
  assert.equal(expandPath("%AGENTHUB_TEST_DIR%\\a.log", "win32"), "%AGENTHUB_TEST_DIR%\\a.log");
  assert.equal(expandPath("~/notes.md", "linux"), `${homedir()}/notes.md`);
  assert.equal(expandPath("/d/work/a.ts", "win32"), "D:/work/a.ts");
  assert.equal(expandPath("/mnt/c", "win32"), "C:/");
  assert.equal(expandPath("/d/work/a.ts", "linux"), "/d/work/a.ts");
});

test("launching reports failures without waiting for an application that stays open", async () => {
  await assert.rejects(launchDetached(process.execPath, ["-e", "process.exit(3)"]), /code 3/);
  await assert.rejects(launchDetached("agenthub-no-such-app", []), { code: "ENOENT" });
  const startedAt = Date.now();
  await launchDetached(process.execPath, ["-e", "setTimeout(() => {}, 6000)"]);
  assert.ok(Date.now() - startedAt < 5_000);
});

test("LAN requires its token and cannot launch local apps even when authenticated", async t => {
  const launches: unknown[] = [];
  const hub = await testHub(t, { lan: true, launcher: async request => { launches.push(request); } });
  await writeFile(join(hub.cwd, "note.txt"), "note");
  const path = `/api/sessions/${encodeURIComponent(hub.id)}/files/list`;
  const lan = `http://127.0.0.1:${hub.lanPort}`;
  assert.equal((await fetch(lan + path)).status, 401);
  const listed = await fetch(lan + path, { headers: { authorization: "Bearer files-token" } });
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).openAllowed, false);
  assert.deepEqual(await fetch(`${lan}/api/sessions/${encodeURIComponent(hub.id)}/files/access`, { headers: { authorization: "Bearer files-token" } }).then(response => response.json()), { openAllowed: false });
  const denied = await fetch(`${lan}/api/sessions/${encodeURIComponent(hub.id)}/files/open`, { method: "POST", headers: { authorization: "Bearer files-token", "content-type": "application/json" }, body: JSON.stringify({ path: "note.txt", action: "open" }) });
  assert.equal(denied.status, 403);
  assert.deepEqual(launches, []);
});

test("working-directory browsing stays inside the selected directory across traversal and links", async t => {
  const hub = await testHub(t);
  const outsideDir = join(hub.root, "outside-dir");
  await mkdir(outsideDir);
  const outsideFile = join(outsideDir, "secret.txt");
  await writeFile(outsideFile, "secret");
  await writeFile(join(hub.cwd, "inside.txt"), "inside");
  const api = (operation: string, params: Record<string, string>) => `${hub.url}/api/files/${operation}?${new URLSearchParams(params)}`;
  const list = await fetch(api("list", { cwd: hub.cwd }));
  assert.equal(list.status, 200);
  const listing = await list.json() as { path: string; entries: { name: string; path: string }[] };
  assert.ok(listing.entries.some(entry => entry.name === "inside.txt"));
  const content = await fetch(api("content", { cwd: hub.cwd, path: "inside.txt" }));
  assert.equal(content.status, 200);
  assert.equal((await content.json() as { content: string }).content, "inside");
  assert.equal((await fetch(api("content", { cwd: hub.cwd, path: join(hub.cwd, "inside.txt") }))).status, 200);

  assert.equal((await fetch(api("list", { cwd: hub.cwd, path: ".." }))).status, 403);
  assert.equal((await fetch(api("content", { cwd: hub.cwd, path: "../outside-dir/secret.txt" }))).status, 403);
  assert.equal((await fetch(api("content", { cwd: hub.cwd, path: outsideFile }))).status, 403);
  assert.equal((await fetch(api("content", { cwd: hub.cwd, path: "inside.txt\u0000.txt" }))).status, 400);
  assert.equal((await fetch(api("list", { cwd: "" }))).status, 400);
  assert.equal((await fetch(api("list", { cwd: "relative-dir" }))).status, 400);

  const escape = join(hub.cwd, "escape");
  if (process.platform === "win32") await symlink(outsideDir, escape, "junction");
  else await symlink(outsideDir, escape);
  assert.equal((await fetch(api("list", { cwd: hub.cwd, path: "escape" }))).status, 403);
  assert.equal((await fetch(api("content", { cwd: hub.cwd, path: "escape/secret.txt" }))).status, 403);
  const filtered = await fetch(api("list", { cwd: hub.cwd })).then(response => response.json()) as { entries: { name: string }[] };
  assert.equal(filtered.entries.some(entry => entry.name === "escape"), false, "escaping links are not listed");

  const realDir = join(hub.cwd, "real");
  await mkdir(realDir);
  await writeFile(join(realDir, "note.txt"), "inside link");
  const alias = join(hub.cwd, "alias");
  if (process.platform === "win32") await symlink(realDir, alias, "junction");
  else await symlink(realDir, alias);
  assert.equal((await fetch(api("list", { cwd: hub.cwd, path: "alias" }))).status, 200);
  const aliased = await fetch(api("content", { cwd: hub.cwd, path: "alias/note.txt" }));
  assert.equal(aliased.status, 200);
  assert.equal((await aliased.json() as { content: string }).content, "inside link");

  const lanHub = await testHub(t, { lan: true });
  const lanUrl = `http://127.0.0.1:${lanHub.lanPort}/api/files/list?${new URLSearchParams({ cwd: lanHub.cwd })}`;
  assert.equal((await fetch(lanUrl)).status, 401);
  assert.equal((await fetch(lanUrl, { headers: { authorization: "Bearer files-token" } })).status, 403);
});

test("peer browsing forwards with peer credentials and peer opens are rejected", async t => {
  const peer = await testHub(t, { machine: "peer-host", lan: true });
  const remoteFile = join(peer.cwd, "peer.txt");
  await writeFile(remoteFile, "peer file");
  const local = await testHub(t, { machine: "local" });
  local.server.peers.addPeer({ name: "remote", url: `http://127.0.0.1:${peer.lanPort}`, token: "files-token" });
  await local.server.peers.refresh();
  const peerId = peer.id.replace("peer-host:", "remote:");
  const base = `${local.url}/api/sessions/${encodeURIComponent(peerId)}/files`;
  const listing = await fetch(`${base}/list`).then(response => response.json()) as { entries: { name: string }[]; openAllowed: boolean };
  assert.ok(listing.entries.some(entry => entry.name === "peer.txt"));
  assert.equal(listing.openAllowed, false);
  assert.deepEqual(await fetch(`${base}/access`).then(response => response.json()), { openAllowed: false });
  const content = await fetch(`${base}/content?${new URLSearchParams({ path: remoteFile })}`).then(response => response.json()) as { content: string };
  assert.equal(content.content, "peer file");
  const open = await fetch(`${base}/open`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: remoteFile, action: "open" }) });
  assert.equal(open.status, 501);
  assert.match((await open.json()).error, /peer sessions is not supported/i);
  t.mock.method(local.server.peers, "forwardSession", async () => ({ status: 404, body: { error: "not found" } }));
  const oldPeer = await fetch(`${base}/list`);
  assert.equal(oldPeer.status, 501);
  assert.match((await oldPeer.json()).error, /does not support session file browsing/i);
});

test("search covers the whole root by name or relative path and skips dependency folders", async t => {
  const hub = await testHub(t);
  for (const directory of ["src/deep", "node_modules/pkg"]) await mkdir(join(hub.cwd, directory), { recursive: true });
  for (const file of ["src/deep/Needle.ts", "node_modules/pkg/needle.js"]) await writeFile(join(hub.cwd, file), "");
  const session = `${hub.url}/api/sessions/${encodeURIComponent(hub.id)}/files/search`;
  const names = async (url: string) => ((await (await fetch(url)).json()) as { entries: { name: string }[] }).entries.map(entry => entry.name);
  assert.deepEqual(await names(`${session}?q=needle`), ["Needle.ts"]);
  assert.deepEqual(await names(`${session}?q=deep%2Fnee`), ["Needle.ts"]);
  assert.deepEqual(await names(`${session}?q=`), []);
  assert.deepEqual(await names(`${hub.url}/api/files/find?${new URLSearchParams({ cwd: hub.cwd, q: "needle" })}`), ["Needle.ts"]);
});
