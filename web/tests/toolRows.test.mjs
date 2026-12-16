import { test } from "node:test";
import assert from "node:assert/strict";
import { shortenPath, commonDirectory, middleElide } from "../src/toolPaths.ts";
import { compactTool, mergeToolRows, limitToolRows, currentToolText, stripTerminalControls } from "../src/toolRows.ts";
import { processRunLabel, processStepIcon, processStepLabel, processSummarySteps } from "../src/toolSummary.ts";
import { text } from "../src/strings.ts";

test("terminal control sequences are removed from raw and JSON-escaped TTY output", () => {
  const escaped = String.raw`"output":"\u001b[?9001h\u001b[?1004h\u001b]0;管理员: D:\\Program Files\\PowerShell\\7\\pwsh.exe\u0007\u001b[?25h\u001b[2mD:\\godot_projects\\minidayz\u001b[22m\u001b[K  Resuming session…"`;
  assert.equal(stripTerminalControls(escaped), String.raw`"output":"D:\\godot_projects\\minidayz  Resuming session…"`);
  assert.equal(stripTerminalControls("\x1b]0;title\x07\x1b[1;32mok\x1b[0m done\x1b[K"), "ok done");
  const plain = "no controls here [1m] \\u00e9";
  assert.equal(stripTerminalControls(plain), plain);
});

test("path roots support Windows cwd boundaries, drive case and POSIX case", () => {
  assert.equal(shortenPath("c:\\Work\\Project\\src\\app.ts", { cwd: "C:\\work\\project\\" }), "./src\\app.ts");
  assert.equal(shortenPath("C:/work/project", { cwd: "c:/work/project" }), "./");
  assert.equal(shortenPath("C:/work/project-other/app.ts", { cwd: "C:/work/project" }), "C:\\work\\project-other\\app.ts");
  assert.equal(shortenPath("/work/project/src/app.ts", { cwd: "/work/project/" }), "./src/app.ts");
  assert.equal(shortenPath("/work/Project/app.ts", { cwd: "/work/project" }), "/work/Project/app.ts");
  assert.equal(shortenPath("/src/app.ts", { cwd: "/" }), "./src/app.ts");
});

test("home and scratch roots are shortened without hiding filenames", () => {
  assert.equal(shortenPath("C:\\Users\\alice\\docs\\notes.md"), "~\\docs\\notes.md");
  assert.equal(shortenPath("/home/alice/docs/notes.md"), "~/docs/notes.md");
  assert.equal(shortenPath("/Users/alice/docs/notes.md"), "~/docs/notes.md");
  assert.equal(shortenPath("/custom/alice/notes.md", { home: "/custom/alice" }), "~/notes.md");
  assert.equal(shortenPath("C:\\Users\\alice\\AppData\\Local\\Temp\\claude\\4c1af25\\af7d3556-1234\\scratchpad\\sub\\b.txt"), "scratchpad\\sub\\b.txt");
  assert.equal(shortenPath("/tmp/claude/4c1af25/af7d3556-1234/scratchpad/a.json"), "scratchpad/a.json");
  assert.equal(shortenPath("/tmp/claude/4c1af25/af7d3556-1234/scratchpad"), "scratchpad/");
  assert.equal(shortenPath("/home/alice/.codex/tmp/arg0/a.txt"), "codex-temp/arg0/a.txt");
  assert.equal(shortenPath("/tmp/codex-task/scratchpad/a.txt"), "codex-temp/scratchpad/a.txt");
});

test("common directory is local, boundary aware and Windows case insensitive", () => {
  assert.equal(commonDirectory(["scratchpad\\a.json", "scratchpad\\sub\\b.txt"]), "scratchpad\\");
  assert.equal(commonDirectory(["C:\\work\\src\\a.ts", "c:\\WORK\\src\\b.ts"]), "C:\\work\\src\\");
  assert.equal(commonDirectory(["/work/src/a.ts", "/work/src-old/b.ts"]), "/work/");
  assert.equal(commonDirectory(["/Work/a.ts", "/work/b.ts"]), "/");
  assert.equal(commonDirectory(["a.ts", "b.ts"]), "");
  assert.equal(commonDirectory(["./src/a.ts", "./src/b.ts"]), "./src/");
  assert.equal(commonDirectory(["./src\\a.ts", "./src\\b.ts"]), "./src\\");
  assert.equal(commonDirectory([]), "");
});

test("middle elision preserves first segment and complete basename on either platform", () => {
  assert.equal(middleElide("C:\\Users\\alice\\AppData\\Local\\Temp\\scratchpad\\foo.json", 32), "C:\\…\\Temp\\scratchpad\\foo.json");
  assert.equal(middleElide("/home/alice/long/path/scratchpad/foo.json", 27), "/home/…/scratchpad/foo.json");
  assert.equal(middleElide("\\\\server\\share\\very-long-directory\\nested\\foo.json", 30), "\\\\server\\…\\nested\\foo.json");
  assert.equal(middleElide("./src/app.ts", 30), "./src/app.ts");
  assert.equal(middleElide("a-very-long-filename.json", 8), "a-very-long-filename.json");
});

const call = (key, name = "Read", changes = {}) => ({ key, seq: 1, ts: "2026-11-28T01:00:00Z", endTs: "2026-11-28T01:00:01Z", k: "tool", name, status: "completed", input: { file_path: `/work/${key}.txt` }, output: "file contents", ...changes });

test("consecutive read, search, list, edit and successful command calls merge", () => {
  const blocks = [call("a"), call("b", "read_file"), call("c", "Grep"), call("d", "Glob"), call("e", "LS"), call("f", "list_directory"), call("g", "Edit"), call("h", "Edit"), call("i", "shell"), call("j", "shell"), call("k")];
  assert.deepEqual(mergeToolRows(blocks).map(row => row.calls.map(call => call.key)), [["a", "b"], ["c", "d"], ["e", "f"], ["g", "h"], ["i", "j"], ["k"]]);
  assert.equal(blocks.length, 11);
});

test("failures, nonzero exits and notable output keep individual lines and break merged lines", () => {
  const blocks = [call("a"), call("b", "Read", { status: "failed" }), call("c"), call("d", "Read", { output: "Warning: partial result" }), call("e", "Read", { exitCode: 2 }), call("f", "Read", { status: "running" }), call("g")];
  assert.deepEqual(blocks.map(compactTool), [true, false, true, false, false, true, true]);
  assert.deepEqual(mergeToolRows(blocks).map(row => row.calls.length), [1, 1, 1, 1, 1, 2]);
  assert.equal(compactTool(call("large", "Read", { output: "normal file text\n".repeat(1000) })), true);
});

test("row limiting starts strictly above eight and always preserves failed calls", () => {
  for (const size of [0, 6, 8, 9, 14]) {
    const rows = mergeToolRows(Array.from({ length: size }, (_, index) => call(String(index), "custom")));
    const limited = limitToolRows(rows);
    assert.equal(limited.rows.length, size > 8 ? 6 : size);
    assert.equal(limited.hidden, size > 8 ? size - 6 : 0);
    assert.deepEqual(limitToolRows(rows, true).rows, rows);
    if (size > 8) assert.deepEqual(limited.rows.map(row => row.key), ["0", "1", "2", String(size - 3), String(size - 2), String(size - 1)]);
  }
  const rows = mergeToolRows(Array.from({ length: 14 }, (_, index) => call(String(index), "custom", { status: index === 7 ? "failed" : "completed" })));
  assert.equal(limitToolRows(rows).rows.some(row => row.key === "7"), true);
  assert.equal(limitToolRows(rows).hidden, 7);
  assert.equal(limitToolRows(mergeToolRows(Array.from({ length: 14 }, (_, index) => call(String(index))))).hidden, 0);
});

test("running summaries use tool verbs and short targets", async () => {
  const { text } = await import("../src/strings.ts");
  for (const [name, verb] of [["Read", text.toolReading], ["Grep", text.toolSearching], ["LS", text.toolListing], ["Edit", text.toolEditing], ["custom", text.toolCalling]]) {
    assert.equal(currentToolText(call("player", name, { input: { path: "C:\\work\\player.gd" } })), `${verb} player.gd`);
  }
  assert.equal(currentToolText(call("command", "Bash", { input: { command: "npm run build", cwd: "D:\\work" } })), `${text.toolExecuting} npm run build`);
});


test("completed process steps use tool-kind icons and full native labels", () => {
  for (const [name, icon] of [["exec", "terminal"], ["Read", "file"], ["apply_patch", "squarePen"], ["Grep", "search"], ["custom", "wrench"]]) {
    assert.equal(processStepIcon(call("step", name)), icon);
  }
  const reasoning = { key: "r:thinking", seq: 1, ts: "2026-11-28T01:00:00Z", k: "reasoning", text: "Reasoning text is hidden in the collapsed row" };
  assert.equal(processStepIcon(reasoning), "lightbulb");
  assert.equal(processStepLabel(reasoning), text.reasoning);
  assert.equal(processStepIcon(call("failed", "Read", { status: "failed" })), "alertCircle");
  assert.equal(processStepIcon(call("exit", "exec", { exitCode: 2 })), "alertCircle");
  assert.equal(processStepLabel(call("path", "Read", { input: { file_path: "D:\\work\\source.ts", offset: 24 } })), "Read · D:\\work\\source.ts · L24");
  assert.equal(processStepLabel(call("command", "exec", { input: { command: "npm run check\n--verbose", cwd: "D:\\work" } })), "exec · npm run check --verbose");
  assert.ok(processStepLabel(call("exit", "exec", { exitCode: 2 })).endsWith(text.failed));
});

test("completed icon runs merge only neighbours in completion order, including shared wrench kinds", () => {
  const names = ["custom", "Edit", "apply_patch", "Read", "exec", "Read", "View", "LS", "Agent"];
  const blocks = names.map((name, index) => call(String(index), name, {
    seq: names.length - index,
    endSeq: index,
    status: index === 3 ? "failed" : "completed",
    ...(index === 4 ? { exitCode: 2 } : {}),
  })).reverse();
  const original = blocks.map(block => block.key);
  const summary = processSummarySteps(blocks);
  assert.deepEqual(summary.completed.map(block => block.key), names.map((_, index) => String(index)));
  assert.deepEqual(summary.completedRuns.map(run => run.icon), ["wrench", "squarePen", "alertCircle", "file", "wrench"]);
  assert.deepEqual(summary.completedRuns.map(run => run.steps.map(block => block.key)), [["0"], ["1", "2"], ["3", "4"], ["5", "6"], ["7", "8"]]);
  assert.deepEqual(summary.completedRuns.map(run => run.key), ["0", "1", "3", "5", "7"]);
  assert.deepEqual(blocks.map(block => block.key), original);
});

test("failure runs merge across tool kinds and never join successful steps", () => {
  const blocks = [call("a"), call("b", "Read", { status: "failed" }), call("c", "exec", { exitCode: 1 }), call("d"), call("e", "Read", { status: "failed" })];
  const summary = processSummarySteps(blocks);
  assert.deepEqual(summary.completedRuns.map(run => run.icon), ["file", "alertCircle", "file", "alertCircle"]);
  assert.deepEqual(summary.completedRuns.map(run => run.steps.map(block => block.key)), [["a"], ["b", "c"], ["d"], ["e"]]);
});

test("running steps stay separate in start order while completed runs use completion order", () => {
  const blocks = [
    call("slow", "Read", { seq: 1, endTs: "2026-11-28T01:00:05Z" }),
    call("new", "Read", { seq: 2, endTs: "2026-11-28T01:00:03Z" }),
    call("running-new", "Read", { seq: 4, status: "running" }),
    call("running-old", "Read", { seq: 3, status: "running" }),
  ];
  const summary = processSummarySteps(blocks);
  assert.deepEqual(summary.completedRuns[0].steps.map(block => block.key), ["new", "slow"]);
  assert.deepEqual(summary.running.map(block => block.key), ["running-old", "running-new"]);
  assert.deepEqual(processSummarySteps(blocks.slice(2)).completedRuns, []);
  assert.deepEqual(processSummarySteps([]).completedRuns, []);
});

test("run labels list the latest twenty steps one per line and keep the first step key", () => {
  const blocks = Array.from({ length: 25 }, (_, index) => call(`read-${index}`, "Read", { endSeq: index }));
  const before = processSummarySteps(blocks.slice(0, 2)).completedRuns[0];
  const run = processSummarySteps(blocks).completedRuns[0];
  assert.equal(run.key, before.key);
  assert.deepEqual(processRunLabel(run).split("\n"), blocks.slice(-20).map(processStepLabel));
  assert.equal(processRunLabel(before), "Read · /work/read-0.txt\nRead · /work/read-1.txt");
  const multiline = call("multiline", "custom", { input: {}, title: "Inspect\nthe\tservice" });
  assert.equal(processRunLabel(processSummarySteps([multiline]).completedRuns[0]), "custom · Inspect the service");
});
