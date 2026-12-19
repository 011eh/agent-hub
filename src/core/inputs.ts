import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
import { ControlError, type ControlSettings, type InputItem } from "../model/index.ts";

export const controlSettingKeys = ["approvalPolicy", "sandbox", "model", "effort", "permissionMode", "profile"] as const;
export function controlSettings(value: ControlSettings): ControlSettings {
  return structuredClone(Object.fromEntries(controlSettingKeys.filter(key => value[key] !== undefined).map(key => [key, value[key]])));
}

/** These UserPromptSubmit commands are matched against the entire submitted message. */
export function isPromptHookCommand(kind: string, text: string): boolean {
  const prompt = text.trim();
  return kind === "codex" ? /^subagent(?:\s|$)/i.test(prompt)
    : kind === "claude" && /^delegate\s+(?:on|off|status|codex|claude|max\s+\d+|retry\s+\d+|fallback\s+(?:claude|self|ask))$/i.test(prompt);
}

export const imageMime: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
export function validateItems(value: unknown): InputItem[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new ControlError("invalid", "items must be an array");
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item) || !["image", "file", "skill", "command"].includes(item.type)) throw new ControlError("invalid", "Invalid input item");
    if (item.type !== "command" && (typeof item.path !== "string" || !isAbsolute(item.path))) throw new ControlError("invalid", "Item paths must be absolute");
    if (item.type !== "image" && (typeof item.name !== "string" || !item.name.trim() || /[\r\n]/.test(item.name))) throw new ControlError("invalid", "Item name is required");
  }
  return structuredClone(value) as InputItem[];
}

export function prefixedPrompt(text: string, items: InputItem[] = [], claude = false): string {
  const prefixes = items.filter(item => item.type === "command" || claude && item.type === "skill").map(item => `/${"name" in item ? item.name.replace(/^\//, "") : ""}`);
  const files = claude ? items.filter(item => item.type === "file").map(item => `@${"path" in item ? item.path : ""}`) : [];
  return [...prefixes, text, ...files].filter(Boolean).join("\n");
}

export async function claudeInput(text: string, items: InputItem[] = []): Promise<string | unknown[]> {
  let prompt = prefixedPrompt(text, items, true);
  const images = items.filter(item => item.type === "image");
  if (!images.length) return prompt;
  const blocks: unknown[] = [];
  let imageBytes = 0;
  for (const image of images) {
    const mime = imageMime[extname(image.path).toLowerCase()];
    if (!mime) throw new ControlError("invalid", "Claude images must be png, jpeg, gif or webp");
    try {
      if ((await stat(image.path)).size > 5 * 1024 * 1024) throw new ControlError("invalid", "Claude images must be at most 5 MiB");
      const bytes = await readFile(image.path);
      if (bytes.length > 5 * 1024 * 1024) throw new ControlError("invalid", "Claude images must be at most 5 MiB");
      if (imageBytes + bytes.length > 4 * 1024 * 1024) {
        prompt = [prompt, `@${image.path}`].filter(Boolean).join("\n");
        continue;
      }
      imageBytes += bytes.length;
      blocks.push({ type: "image", source: { type: "base64", media_type: mime, data: bytes.toString("base64") } });
    } catch (error) {
      if (error instanceof ControlError) throw error;
      throw new ControlError("invalid", "Cannot read image attachment");
    }
  }
  if (prompt) blocks.push({ type: "text", text: prompt });
  return blocks;
}

// Codex keeps a file `mention` in its transcript but does not send it to the model, so the paths also go in a text
// block. The Codex mapping removes that block from what the hub displays.
export const codexFileBlock = /<agenthub_attached_files>\n[\s\S]*?\n<\/agenthub_attached_files>/g;

export function codexInput(text: string, items: InputItem[] = []): unknown[] {
  const prompt = prefixedPrompt(text, items);
  const files = items.flatMap(item => item.type === "file" ? [item.path] : []);
  const fileText = files.length ? `<agenthub_attached_files>\n${files.join("\n")}\n</agenthub_attached_files>` : "";
  return [
    ...[prompt, fileText].filter(Boolean).map(value => ({ type: "text", text: value, text_elements: [] })),
    ...items.flatMap((item): unknown[] => {
      if (item.type === "image") return [{ type: "localImage", path: item.path }];
      if (item.type === "file") return [{ type: "mention", name: item.name, path: item.path }];
      if (item.type === "skill") return [{ type: "skill", name: item.name, path: item.path }];
      return [];
    }),
  ];
}
