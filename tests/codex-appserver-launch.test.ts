import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAppServerLaunch } from "../src/sources/codex/appServer.ts";

function layout(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "agenthub-codex-launch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (path: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, ""); return path; };
  return { root, file };
}

test("Windows launches the native codex.exe behind the npm shim with the launcher environment", t => {
  const { root, file } = layout(t);
  const bin = join(root, "npm");
  file(join(bin, "codex.cmd"));
  const pkg = join(bin, "node_modules", "@openai", "codex");
  file(join(pkg, "package.json"));
  const native = file(join(pkg, "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"));
  const launch = resolveAppServerLaunch("codex", { platform: "win32", arch: "x64", path: [join(root, "empty"), bin].join(";") });
  assert.deepEqual(launch, { file: native, env: { CODEX_MANAGED_PACKAGE_ROOT: pkg, CODEX_MANAGED_BY_NPM: "1" } });
  assert.equal(resolveAppServerLaunch(join(bin, "codex.cmd"), { platform: "win32", arch: "x64" }).file, native);
});

test("Windows resolves arm64, local node_modules/.bin shims and standalone codex.exe", t => {
  const { root, file } = layout(t);
  const pkg = join(root, "proj", "node_modules", "@openai", "codex");
  file(join(pkg, "package.json"));
  const native = file(join(pkg, "node_modules", "@openai", "codex-win32-arm64", "vendor", "aarch64-pc-windows-msvc", "bin", "codex.exe"));
  assert.equal(resolveAppServerLaunch("codex", { platform: "win32", arch: "arm64", path: join(root, "proj", "node_modules", ".bin") }).file, native);
  const standalone = file(join(root, "standalone", "codex.exe"));
  assert.deepEqual(resolveAppServerLaunch("codex", { platform: "win32", arch: "x64", path: join(root, "standalone") }), { file: standalone });
  assert.deepEqual(resolveAppServerLaunch(standalone, { platform: "win32" }), { file: standalone });
});

test("Windows never falls back to a console-opening shim; other platforms use the command as given", t => {
  const { root, file } = layout(t);
  file(join(root, "codex.cmd"));
  assert.throws(() => resolveAppServerLaunch("codex", { platform: "win32", arch: "x64", path: root }), /native codex\.exe/);
  assert.deepEqual(resolveAppServerLaunch("codex", { platform: "linux" }), { file: "codex" });
});
