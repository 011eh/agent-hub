import test from "node:test";
import assert from "node:assert/strict";
import { isApprovalPolicy, isSandboxMode } from "../src/model/index.ts";

test("approval policies accept exactly the protocol strings or five granular booleans", () => {
  const granular = { sandbox_approval: false, rules: true, skill_approval: false, request_permissions: false, mcp_elicitations: true };
  for (const value of ["never", "on-request", "untrusted", { granular }, { granular: Object.fromEntries(Object.keys(granular).map(key => [key, true])) }]) {
    assert.equal(isApprovalPolicy(value), true);
  }
  for (const value of [undefined, null, true, 1, "", "always", "on-failure", "ask-rules", "Never", " never", [], {},
    { granular: null }, { granular: [] }, { granular: {} }, { granular, extra: true }, { granular: { ...granular, extra: false } }]) {
    assert.equal(isApprovalPolicy(value), false, JSON.stringify(value));
  }
  for (const key of Object.keys(granular)) {
    const missing = { ...granular } as Record<string, unknown>;
    delete missing[key];
    assert.equal(isApprovalPolicy({ granular: missing }), false);
    for (const invalid of [undefined, null, "true", 0, 1, {}]) assert.equal(isApprovalPolicy({ granular: { ...granular, [key]: invalid } }), false);
  }
});

test("sandbox modes accept exactly the three protocol strings", () => {
  for (const value of ["read-only", "workspace-write", "danger-full-access"]) assert.equal(isSandboxMode(value), true);
  for (const value of [undefined, null, false, 0, {}, [], "", "readOnly", "workspaceWrite", "dangerFullAccess", " workspace-write", "workspace-write "]) {
    assert.equal(isSandboxMode(value), false, JSON.stringify(value));
  }
});
