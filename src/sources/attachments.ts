import type { HubEvent } from "../model/index.ts";

type Message = Extract<HubEvent, { type: "message" }>;
export function attachments(content: unknown, forExport = false): Pick<Message, "images" | "files"> {
  const images: { src: string }[] = [];
  const files: { name: string; path: string }[] = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || typeof block !== "object") continue;
    const source = block.source ?? {};
    const kind = String(block.type ?? "").replace(/_/g, "").toLowerCase();
    if (kind === "image" || kind === "imageurl" || kind === "inputimage" || kind === "localimage" || forExport && kind === "outputimage") {
      const src = source.type === "base64" && typeof source.data === "string" && /^image\/(png|jpeg|gif|webp)$/.test(source.media_type)
        ? forExport ? "data:" : `data:${source.media_type};base64,${source.data}` : block.path ?? block.image_url?.url ?? block.image_url ?? block.url ?? source.url;
      if (forExport || typeof src === "string" && src && !/^https?:/i.test(src)) images.push({ src: typeof src === "string" && src ? src : "data:" });
    }
    if ((kind === "mention" || kind === "file") && typeof block.path === "string") files.push({ name: typeof block.name === "string" ? block.name : block.path.split(/[\\/]/).at(-1)!, path: block.path });
  }
  return { ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
}

export function toolAttachmentReferences(content: unknown): string[] {
  const { images = [], files = [] } = attachments(content, true);
  return [
    ...images.map(({ src }) => `[Image: ${/^data:/i.test(src) ? "embedded image" : src}]`),
    ...files.map(({ name, path }) => `[File: ${name} (${path})]`),
  ];
}
