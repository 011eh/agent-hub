import { test } from "node:test";
import assert from "node:assert/strict";
import { resumeCommand } from "../src/resumeCommand.ts";
import { copyText } from "../src/clipboard.ts";
import { toolGroupSummary } from "../src/toolSummary.ts";

test("resume commands support both CLIs, absent cwd, and PowerShell quoting", () => {
  assert.equal(resumeCommand({ kind: "claude", nativeId: "abc-123" }), "claude --resume abc-123");
  assert.equal(resumeCommand({ kind: "codex", nativeId: "abc-123" }), "codex resume abc-123");
  assert.equal(resumeCommand({ kind: "codex", nativeId: "id", cwd: "D:\\a b\\O'Brien" }), "cd 'D:\\a b\\O''Brien'; codex resume id");
  assert.equal(resumeCommand({ kind: "claude", nativeId: "a'; echo x", cwd: "/work/$project`x" }), "cd '/work/$project`x'; claude --resume 'a''; echo x'");
  assert.equal(resumeCommand({ kind: "unknown", nativeId: "id", cwd: "D:/work" }), undefined);
});

for (const mode of ["missing", "rejects", "fails", "throws"]) test(`clipboard fallback restores focus and selection when clipboard ${mode}`, async () => {
  const originals = new Map(["navigator", "document", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const calls = [];
  class Element { focus(options) { calls.push(["focus", options]); } }
  class Input extends Element {
    selectionStart = 2;
    selectionEnd = 5;
    selectionDirection = "backward";
    setSelectionRange(...args) { calls.push(["inputSelection", ...args]); }
  }
  const range = { cloneRange() { return range; } };
  const selection = { rangeCount: 1, getRangeAt() { return range; }, removeAllRanges() { calls.push("clearSelection"); }, addRange(value) { assert.equal(value, range); calls.push("restoreSelection"); } };
  const textarea = { style: {}, setAttribute() {}, select() { calls.push(["select", this.value]); }, remove() { calls.push("remove"); } };
  try {
    for (const [key, value] of Object.entries({
      HTMLElement: Element, HTMLInputElement: Input, HTMLTextAreaElement: class extends Element {},
      navigator: mode === "missing" ? {} : { clipboard: { async writeText() { throw new Error("denied"); } } },
      document: {
        activeElement: new Input(), getSelection() { return selection; }, createElement() { return textarea; },
        body: { appendChild(value) { assert.equal(value, textarea); } },
        execCommand(command) { assert.equal(command, "copy"); if (mode === "throws") throw new Error("disabled"); return mode !== "fails"; },
      },
    })) Object.defineProperty(globalThis, key, { configurable: true, value });
    assert.equal(await copyText("完整内容\n第二行"), mode === "missing" || mode === "rejects");
    assert.deepEqual(calls, [["select", "完整内容\n第二行"], "remove", ["focus", { preventScroll: true }], ["inputSelection", 2, 5, "backward"], "clearSelection", "restoreSelection"]);
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("tool groups describe activity by tool kinds", () => {
  const tools = ["read_file", "Read", "powershell", "exec_command", "Grep", "apply_patch", "custom"].map(name => ({ k: "tool", name }));
  assert.equal(toolGroupSummary(tools), "读取了 2 个文件、运行了 2 个命令、搜索了 1 次、修改了 1 个文件、调用了 1 个工具");
});
