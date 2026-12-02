import type { SessionMeta } from "./model.ts";

export function resumeCommand(session: Pick<SessionMeta, "kind" | "nativeId" | "cwd">): string | undefined {
  const executable = session.kind === "claude" ? "claude --resume" : session.kind === "codex" ? "codex resume" : undefined;
  if (!executable) return undefined;
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const id = /^[\w-]+$/.test(session.nativeId) ? session.nativeId : quote(session.nativeId);
  return `${session.cwd ? `cd ${quote(session.cwd)}; ` : ""}${executable} ${id}`;
}
