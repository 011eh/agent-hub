export interface PathRoots { cwd?: string; home?: string }

const windowsPath = (value: string) => /^[a-z]:[\\/]|^\\\\/.test(value.toLowerCase()) || value.includes("\\");
const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/$/, "");

export function shortenPath(value: string, { cwd, home }: PathRoots = {}): string {
  const path = normalize(value);
  const windows = windowsPath(value);
  const separator = windows ? "\\" : "/";
  const within = (root: string) => {
    const left = windows ? path.toLowerCase() : path;
    const right = windows ? normalize(root).toLowerCase() : normalize(root);
    return left === right || left.startsWith(right + "/");
  };
  let shortened = path;
  const scratch = /\/(?:temp|tmp)\/claude\/[^/]+\/[^/]+\/scratchpad(?=\/|$)/i.exec(path);
  const codexTemp = /\/(?:\.codex\/tmp|(?:temp|tmp)\/codex[-/][^/]+)(?=\/|$)/i.exec(path);
  if (scratch) shortened = "scratchpad/" + path.slice(scratch.index + scratch[0].length).replace(/^\//, "");
  else if (cwd && within(cwd)) shortened = "./" + path.slice(normalize(cwd).length).replace(/^\//, "");
  else if (codexTemp) shortened = "codex-temp/" + path.slice(codexTemp.index + codexTemp[0].length).replace(/^\//, "");
  else {
    const userHome = home || /^(?:[a-z]:\/Users\/[^/]+|\/Users\/[^/]+|\/home\/[^/]+)(?=\/|$)/i.exec(path)?.[0];
    if (userHome && within(userHome)) shortened = "~" + path.slice(normalize(userHome).length);
  }
  // The cwd marker is always ./, including Windows sessions.
  return shortened.startsWith("./") ? "./" + shortened.slice(2).replace(/\//g, separator) : shortened.replace(/\//g, separator);
}

/** Directory boundaries only. A sibling filename is never part of the prefix. */
export function commonDirectory(paths: string[]): string {
  if (!paths.length) return "";
  const normalized = paths.map(normalize);
  const windows = paths.every(windowsPath);
  const parts = normalized.map(path => path.split("/").slice(0, -1));
  let length = 0;
  while (length < parts[0].length && parts.every(path => windows
    ? path[length]?.toLowerCase() === parts[0][length].toLowerCase()
    : path[length] === parts[0][length])) length++;
  if (!length) return "";
  const prefix = parts[0].slice(0, length).join("/") + "/";
  return prefix.startsWith("./") ? "./" + prefix.slice(2).replace(/\//g, windows ? "\\" : "/") : prefix.replace(/\//g, windows ? "\\" : "/");
}

export function middleElide(value: string, maxLength = 56): string {
  if (value.length <= maxLength) return value;
  const separator = value.includes("\\") ? "\\" : "/";
  const parts = value.split(/[\\/]/);
  if (parts.length < 3) return value;
  const firstIndex = parts[0] ? 0 : value.startsWith("\\\\") ? 2 : 1;
  const first = parts.slice(0, firstIndex + 1).join(separator);
  let tail = parts.at(-1)!;
  for (let index = parts.length - 2; index > firstIndex; index--) {
    const candidate = parts[index] + separator + tail;
    if (first.length + candidate.length + 3 > maxLength) break;
    tail = candidate;
  }
  return first + separator + "…" + separator + tail;
}

/** Keep the entire relative tail so sibling directories remain distinguishable. */
export function relativeToolPath(path: string, directory: string): string {
  const prefixMatches = windowsPath(path)
    ? path.toLowerCase().startsWith(directory.toLowerCase())
    : path.startsWith(directory);
  return prefixMatches ? path.slice(directory.length) : path;
}
