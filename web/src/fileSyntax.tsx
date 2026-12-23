import { createElement, type ReactNode } from "react";
import { common, createLowlight } from "lowlight";
import type { Element, Root, RootContent } from "hast";

/** 限制高亮文本长度，避免打开大型日志时阻塞界面。 */
export const MAX_HIGHLIGHT_CHARS = 200_000;

const lowlight = createLowlight(common);

const languageByExtension: Record<string, string> = {
  asm: "x86asm",
  bash: "bash",
  bat: "dos",
  c: "c",
  cjs: "javascript",
  cpp: "cpp",
  cs: "csharp",
  css: "css",
  diff: "diff",
  go: "go",
  graphql: "graphql",
  h: "c",
  hpp: "cpp",
  htm: "xml",
  html: "xml",
  ini: "ini",
  java: "java",
  js: "javascript",
  json: "json",
  jsx: "javascript",
  kt: "kotlin",
  less: "less",
  lua: "lua",
  md: "markdown",
  markdown: "markdown",
  mjs: "javascript",
  php: "php",
  pl: "perl",
  ps1: "powershell",
  py: "python",
  rb: "ruby",
  rs: "rust",
  scss: "scss",
  sh: "bash",
  sql: "sql",
  svg: "xml",
  toml: "ini",
  ts: "typescript",
  tsx: "typescript",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
};

const languageByName: Record<string, string> = {
  "dockerfile": "dockerfile",
  "makefile": "makefile",
  "cmakelists.txt": "cmake",
  ".bashrc": "bash",
  ".profile": "bash",
  ".gitignore": "ini",
  ".editorconfig": "ini",
};

function extension(path: string): string {
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? path;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLocaleLowerCase() : "";
}

/** 根据文件名选择 highlight.js 语言，仅返回已注册的语言。 */
export function languageForFile(path: string): string | undefined {
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1)?.toLocaleLowerCase() ?? "";
  const language = languageByName[name] ?? languageByExtension[extension(path)];
  return language && lowlight.registered(language) ? language : undefined;
}

interface TokenLine {
  nodes: ReactNode[];
}

function classesFor(element: Element): string[] {
  const value: unknown = element.properties.className;
  if (Array.isArray(value)) return value.filter((part): part is string => typeof part === "string");
  return typeof value === "string" ? value.split(/\s+/).filter(Boolean) : [];
}

function appendText(lines: TokenLine[], value: string, classes: readonly string[]): void {
  const parts = value.split("\n");
  for (const [index, part] of parts.entries()) {
    if (part) {
      const className = classes.length ? `file-syntax-token ${classes.join(" ")}` : "";
      lines.at(-1)!.nodes.push(className ? createElement("span", { className, key: `${lines.length}-${lines.at(-1)!.nodes.length}` }, part) : part);
    }
    if (index < parts.length - 1) lines.push({ nodes: [] });
  }
}

function visit(node: RootContent, lines: TokenLine[], classes: readonly string[] = []): void {
  if (node.type === "text") {
    appendText(lines, node.value, classes);
    return;
  }
  if (node.type !== "element") return;
  const nextClasses = [...classes, ...classesFor(node)];
  for (const child of node.children) visit(child, lines, nextClasses);
}

function renderLines(tree: Root): ReactNode[][] {
  const lines: TokenLine[] = [{ nodes: [] }];
  for (const child of tree.children) visit(child, lines);
  return lines.map(line => line.nodes);
}

export interface HighlightedSource {
  language?: string;
  highlighted: boolean;
  lines: ReactNode[][];
}

/**
 * 将源码转换为 React 节点。直接转换 HAST，不通过 HTML 字符串写入源码。
 */
export function highlightSource(path: string, source: string): HighlightedSource {
  const lines = source.split("\n").map(line => [line || " "] as ReactNode[]);
  const language = languageForFile(path);
  if (!language || source.length > MAX_HIGHLIGHT_CHARS) return { language, highlighted: false, lines };
  try {
    return { language, highlighted: true, lines: renderLines(lowlight.highlight(language, source)) };
  } catch {
    return { language, highlighted: false, lines };
  }
}
