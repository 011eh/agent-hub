import type { InputItem } from "./index.ts";

export type FileItem = Extract<InputItem, { type: "file" }>;
/** A file attached to a message. `lines` is set when only those lines were sent. */
export interface MessageFile { name: string; path: string; lines?: { start: number; end: number } }

const tag = "agenthub_file_excerpt_";
const pattern = /<agenthub_file_excerpt_(\d+) path="([^"]*)"(?: name="([^"]*)")? lines="(\d+)-(\d+)">\n([\s\S]*?)\n<\/agenthub_file_excerpt_\1>/g;
const escapes: Record<string, string> = { "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;", "\r": "&#13;", "\n": "&#10;" };
const characters = Object.fromEntries(Object.entries(escapes).map(([character, entity]) => [entity, character]));
const escape = (value: string) => value.replace(/[&"<>\r\n]/g, character => escapes[character]!);
const unescape = (value: string) => value.replace(/&(?:amp|quot|lt|gt|#13|#10);/g, entity => characters[entity]!);
const baseName = (path: string) => path.split(/[\\/]/).at(-1) || path;

/**
 * Formats the excerpt items as text blocks for the agent. The number in the tag does not occur in any
 * text of the message, so excerpt content that contains a closing tag cannot end its block early.
 */
export function excerptBlocks(text: string, items: InputItem[] = []): string[] {
  const excerpts = items.filter(item => item.type === "file").filter(item => item.excerpt);
  if (!excerpts.length) return [];
  const content = [text, ...excerpts.flatMap(item => [item.path, item.name, item.excerpt!.text])].join("\n").toLowerCase();
  let id = 1;
  while (content.includes(`${tag}${id}`)) id++;
  return excerpts.map(({ path, name, excerpt }) =>
    `<${tag}${id} path="${escape(path)}"${name === baseName(path) ? "" : ` name="${escape(name)}"`} lines="${excerpt!.start}-${excerpt!.end}">\n${excerpt!.text}\n</${tag}${id}>`);
}

/** Separates the excerpt blocks of a message from the text the user typed. */
export function splitExcerpts(value: string): { text: string; items: FileItem[] } {
  const items: FileItem[] = [];
  if (!value.includes(`<${tag}`)) return { text: value, items };
  const text = value.replace(pattern, (_, _id: string, path: string, name: string | undefined, start: string, end: string, excerpt: string) => {
    const file = unescape(path);
    items.push({ type: "file", path: file, name: name === undefined ? baseName(file) : unescape(name), excerpt: { start: Number(start), end: Number(end), text: excerpt } });
    return "";
  });
  return { text: items.length ? text.trimEnd() : value, items };
}

export function messageFile({ name, path, excerpt }: FileItem): MessageFile {
  return { name, path, ...(excerpt ? { lines: { start: excerpt.start, end: excerpt.end } } : {}) };
}

export function lineSuffix(lines: MessageFile["lines"]): string {
  return lines ? `:${lines.start}-${lines.end}` : "";
}
