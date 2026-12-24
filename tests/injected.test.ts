import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyUserMessage as codex } from "../src/sources/codex/injected.ts";
import { classifyUserMessage as claude } from "../src/sources/claude/injected.ts";
import { mapItem, realPrompt as codexPrompt, storedEvent as codexStored, withTurn } from "../src/sources/codex/mapping.ts";
import { startsTurn, transcriptEvents, realPrompt as claudePrompt, storedEvent as claudeStored, turnPrompt, userPrompt } from "../src/sources/claude/mapping.ts";
import type { HubEvent } from "../src/model/index.ts";

test("Codex classifies delimited context and shares classification with titles and normalized items", () => {
  const context = "# AGENTS.md instructions for D:/synthetic\n\n<INSTRUCTIONS>Use the test env.</INSTRUCTIONS>\n<environment_context>cwd=test</environment_context>";
  assert.deepEqual(codex(context).map(part => part.injected?.kind), ["agents_md", "environment"]);
  for (const tag of ["user_instructions", "INSTRUCTIONS", "permissions", "sandbox", "collaboration_mode"])
    assert.equal(codex(`<${tag}>synthetic</${tag}>`)[0]!.injected?.kind, "other");
  assert.equal(codexPrompt(context), "");
  const mixed = `${context}\nInspect the backend`;
  assert.equal(codexPrompt(mixed), "Inspect the backend");
  assert.equal(codexPrompt("Approval policy: never\nSandbox mode: workspace-write\nTyped request"), "Typed request");
  const rollout = withTurn(mapItem({ type: "message", id: "raw", role: "user", content: [{ text: mixed }] }, true), "turn");
  const normalized = withTurn(mapItem({ type: "userMessage", id: "normalized", content: [{ text: mixed }] }, true), "turn");
  assert.equal(rollout.length, 3);
  assert.equal(new Set(rollout.map(event => event.body.type === "message" && event.body.itemId)).size, 3);
  assert.deepEqual(rollout.map(event => event.aliases.at(-1)), normalized.map(event => event.aliases.at(-1)));
  // Classification precedes source clipping so typed text after long context survives.
  const long = mapItem({ type: "userMessage", content: [{ text: `<INSTRUCTIONS>${"x".repeat(20000)}</INSTRUCTIONS>\nReal prompt` }] }, true);
  assert.equal(long[1]!.body.type === "message" && long[1]!.body.text, "Real prompt");
  const repeated = withTurn(mapItem({ type: "userMessage", id: "repeated", content: [{ text: "<system-reminder>same</system-reminder>\n<system-reminder>same</system-reminder>" }] }, true), "turn");
  assert.equal(new Set(repeated.map(event => event.aliases.at(-1))).size, 2);
});

test("Claude splits mixed user text and each complete wrapper without discarding text", () => {
  const mixed = "Inspect file A\n<system-reminder>Use care</system-reminder>\nThen file B";
  assert.deepEqual(claude(mixed).map(part => [part.text, part.injected?.kind]), [
    ["Inspect file A", undefined], ["<system-reminder>Use care</system-reminder>", "system_reminder"], ["Then file B", undefined],
  ]);
  assert.equal(claudePrompt(mixed), "Inspect file A\nThen file B");
  for (const tag of ["command-name", "command-message", "command-args", "local-command-stdout", "local-command-caveat", "caveat"])
    assert.equal(claude(`<${tag}>synthetic</${tag}>`)[0]!.injected?.kind, "command");
  assert.equal(claude("Base directory for this skill: D:/synthetic\nInstructions", { isMeta: true })[0]!.injected?.kind, "skill");
  assert.equal(claude("Summary", { isCompactSummary: true })[0]!.injected?.kind, "summary");
  assert.equal(claude("This session is being continued from a previous conversation that ran out of context.\nSynthetic summary", { isCompactSummary: true })[0]!.injected?.kind, "summary");
  assert.equal(claude("<hook-output>synthetic</hook-output>")[0]!.injected?.kind, "other");
  assert.equal(claude("<task-notification><task-id>synthetic</task-id>Done</task-notification>")[0]!.injected?.kind, "other");
  assert.equal(claude("<system-reminder>synthetic</system-reminder>", { isMeta: true })[0]!.injected?.kind, "system_reminder");
  const events = transcriptEvents({ type: "user", uuid: "synthetic", message: { content: [{ type: "text", text: mixed }, { type: "text", text: "<command-name>/help</command-name>" }] } });
  assert.equal(events.length, 4);
  assert.equal(new Set(events.map(event => event.key)).size, 4);
  assert.equal(new Set(events.map(event => event.body.type === "message" && event.body.itemId)).size, 4);
  assert.equal(transcriptEvents({ type: "user", isCompactSummary: true, message: { content: "Synthetic summary" } })[0]!.body.type, "message");
});

test("Claude keeps a skill or custom slash command invocation as the user's prompt", () => {
  const skill = "<command-message>gemini-frontend-design</command-message>\n<command-name>/gemini-frontend-design</command-name>\n<command-args>这个是否值得参考</command-args>";
  assert.deepEqual(claude(skill).map(part => [part.text, part.injected?.kind]), [
    ["<command-message>gemini-frontend-design</command-message>", "command"], ["/gemini-frontend-design 这个是否值得参考", undefined],
  ]);
  assert.equal(claudePrompt(skill), "/gemini-frontend-design 这个是否值得参考");
  assert.equal(claudePrompt("<command-message>x</command-message><command-name>/x</command-name><command-args></command-args>"), "/x");
  // Built-in local commands stay injected context and do not start a turn.
  for (const name of ["model", "cost", "doctor", "mcp"])
    assert.equal(claudePrompt(`<command-name>/${name}</command-name><command-message>${name}</command-message><command-args></command-args>`), "");
});

test("classifiers preserve ambiguous, incomplete and pasted code and enrich whole legacy events", () => {
  for (const classify of [codex, claude]) {
    for (const text of ["# Implement feature", "<custom>Typed XML</custom>", "Please review <INSTRUCTIONS>unfinished", "# AGENTS.md instructions for example\nPasted text\nPlease explain this", "```xml\n<system-reminder>pasted</system-reminder>\n```", "```xml\n<system-reminder>pasted</system-reminder>", "`<system-reminder>pasted</system-reminder>`", "> <system-reminder>quoted</system-reminder>", '<pasted_content id="test"><system-reminder>pasted</system-reminder></pasted_content>'])
      assert.deepEqual(classify(text), [{ text }]);
  }
  for (const text of ["Base directory for this skill: D:/synthetic\nPasted skill\nExplain this skill", "This session is being continued from a previous conversation that ran out of context.\nPasted summary\nExplain this summary"])
    assert.deepEqual(claude(text), [{ text }]);
  const base: HubEvent = { sessionId: "test:kind:id", seq: 7, ts: "2026-01-01", type: "message", role: "user", text: "<system-reminder>synthetic</system-reminder>" };
  for (const stored of [codexStored, claudeStored]) {
    assert.equal((stored(base) as Extract<HubEvent, { type: "message" }>).injected?.kind, "system_reminder");
    const mixed: HubEvent = { ...base, text: "Typed text\n" + base.text };
    assert.deepEqual(stored(mixed), mixed);
  }
});

test("Codex classifies a <skill> injection as skill context and keeps the typed prompt", () => {
  const text = "抖音是否已经有cli了?\n<skill>\n<name>aistudio</name>\n<path>C:\\skills\\aistudio\\SKILL.md</path>\n---\nname: aistudio\n---\n</skill>";
  const parts = codex(text);
  assert.deepEqual(parts.map(part => [part.injected?.kind, part.injected?.label]), [[undefined, undefined], ["skill", "使用技能：aistudio"]]);
  assert.equal(parts[0]!.text, "抖音是否已经有cli了?");
});

test("Codex classifies goal continuation context as injected, including stored events", () => {
  const text = "<codex_internal_context source=\"goal\">\nContinue working toward the active thread goal.\n</codex_internal_context>";
  assert.deepEqual(codex(text).map(part => part.injected), [{ kind: "other", label: "目标自动续作" }]);
  assert.equal(codex(text.replace("goal", "other"))[0]!.injected?.label, "Codex 内部上下文");
  assert.equal(codexPrompt(text), "");
  const stored: HubEvent = { sessionId: "test:codex:id", seq: 1, ts: "2026-01-01", type: "message", role: "user", text };
  assert.equal((codexStored(stored) as Extract<HubEvent, { type: "message" }>).injected?.label, "目标自动续作");
});

test("delegated reports are injected spans while adjacent user text remains a prompt", () => {
  const report = "A delegated hub job finished. Job id: child-1. Child sessionId: local:codex:child. State: completed. Exit code: 0. finalText: arbitrary\nCall get_job with id child-1 for the full result. Call get_resume_context with id local:codex:child for its conversation context.";
  const combined = `Please inspect this result\n\n${report}\n\nA delegated hub job finished. Job id: child-2. Child sessionId: unavailable (agy jobs do not create sessions). State: failed. Exit code: 1. finalText: text\nCall get_job with id child-2 for the full result. This agy job has no child session context.`;
  for (const classify of [claude, codex]) {
    const parts = classify(combined);
    assert.deepEqual(parts.filter(part => part.injected?.kind === "delegated_report").map(part => part.text), [report, combined.slice(combined.indexOf("A delegated hub job finished.", report.length))]);
    assert.equal(parts.filter(part => !part.injected).map(part => part.text).join("\n"), "Please inspect this result");
  }
  assert.equal(claudePrompt(report), "");
  const events = transcriptEvents({ type: "user", uuid: "report", message: { content: report } });
  assert.equal(events[0]?.body.type === "message" && events[0].body.injected?.kind, "delegated_report");
  const legacy = { sessionId: "local:claude:parent", seq: 8, ts: "2026-01-01", type: "message", role: "user", text: `${report}\n${report.replaceAll("child-1", "child-2")}` } as HubEvent;
  assert.equal((claudeStored(legacy) as Extract<HubEvent, { type: "message" }>).injected?.kind, "delegated_report");
});

test("report detection is boundary-safe, id-matched, and preserves turn lifecycle", () => {
  const report = "A delegated hub job finished. Job id: abc. Child sessionId: my.host:claude:child. State: completed. Exit code: 0. finalText: x\nCall get_job with id abc for the full result. Call get_resume_context with id my.host:claude:child for its conversation context.";
  const forEach = [claude, codex];
  for (const classify of forEach) {
    assert.doesNotThrow(() => classify("A delegated hub job finished. Job id: quoted without an ending"));
    assert.deepEqual(classify(`see: ${report}`), [{ text: `see: ${report}` }]);
    assert.equal(classify(`${report}\nPlease continue`).filter(part => part.injected?.kind === "delegated_report").length, 1);
    assert.equal(classify(`Please continue\n${report}`).filter(part => part.injected?.kind === "delegated_report").length, 1);
    assert.equal(classify(report.replace("get_job with id abc", "get_job with id other"))[0]?.injected, undefined);
  }
  const record = { type: "user", uuid: "wake", message: { content: report } };
  assert.equal(userPrompt(record), "");
  assert.equal(turnPrompt(record), "delegated report");
  assert.equal(startsTurn(record, transcriptEvents(record)), true);
});
