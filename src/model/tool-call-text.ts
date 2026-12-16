// Codex occasionally emits a tool recipient and its arguments as assistant text.
export function isCodexToolCallText(sessionId: string, content: string): boolean {
  if (sessionId.split(":")[1] !== "codex") return false;
  const header = /^\s*to=[a-z_][\w-]*(?:\.[\w-]+|__[\w-]+)+[ \t]+([\p{L}\p{M} \t]{1,48})\r?\n/iu.exec(content);
  if (!header || !/\b(?:code|json)\b|代号|码/iu.test(header[1]!)) return false;
  const payload = content.slice(header[0].length).trimStart();
  if (payload && !/^(?:[\[{]|(?:const|let|var|await)\s|text\(|tools\.|\/\/\s*@exec\b)/.test(payload)) return false;
  return true;
}
