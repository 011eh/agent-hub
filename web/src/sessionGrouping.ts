import type { SessionMeta } from "./model.ts";

export type DirectoryFilters = { collapse?: string[]; hide?: string[] };
export type DirectoryZone = "pinned" | "active" | "other";
export type DirectoryGroup = {
  key: string;
  cwd?: string;
  sessions: SessionMeta[];
  relativePaths: Record<string, string>;
  latest: number;
  lastActivity: number;
  active: boolean;
  hidden: boolean;
  bucket: "normal" | "older" | "temporary";
  zone?: DirectoryZone;
  defaultCollapsed?: boolean;
  directories?: DirectoryGroup[];
  children?: Map<string, SessionMeta[]>;
};
export type GroupingOptions = {
  now?: number;
  directoryFilters?: DirectoryFilters;
  hidden?: string[];
  pinned?: string[];
  showHidden?: boolean;
  query?: string;
  matchesMachine?: boolean;
  filter?: "in_progress" | "active" | "all";
  /** With filter "in_progress": the statuses to keep; running and waiting_approval when omitted. */
  statuses?: SessionMeta["status"][];
  /** Finished sessions the running view keeps until the user has looked at them and moved on. */
  retain?: ReadonlySet<string>;
  selected?: string;
  /** Allow a requested session through directory hiding and catalog visibility rules. */
  reveal?: string;
  /** Activity window for the Recent filter and Active zone. */
  recentWindowHours?: number;
  olderAfterDays?: number;
  collapseInactiveDirectories?: boolean;
};

export const isWindowsPath = (path: string) => /^[a-z]:/i.test(path) || path.includes("\\");

/** Canonical comparison form. POSIX paths retain their case. */
export function normalizePath(path?: string): string {
  if (!path) return "";
  const windows = isWindowsPath(path);
  let value = (windows ? path.replaceAll("\\", "/") : path).replace(/\/{2,}/g, "/");
  if (/^[a-z]:$/i.test(value)) value += "/";
  const driveRoot = /^[a-z]:\/$/i.test(value);
  if (value !== "/" && !driveRoot) value = value.replace(/\/+$/, "");
  return windows ? value.toLowerCase() : value;
}

export function directoryKey(machine: string, cwd?: string): string {
  return `directory:${JSON.stringify([machine, normalizePath(cwd) || null])}`;
}

export function normalizeGroupPreferences(groups: Record<string, boolean>): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  for (const [key, collapsed] of Object.entries(groups)) {
    let normalized = key;
    if (key.startsWith("directory:")) {
      try {
        const [machine, cwd] = JSON.parse(key.slice("directory:".length)) as [string, string | null];
        if (typeof machine === "string" && (typeof cwd === "string" || cwd === null)) normalized = directoryKey(machine, cwd ?? undefined);
      } catch { /* Keep unrelated and legacy preference keys intact. */ }
    }
    result[normalized] = Boolean(result[normalized] || collapsed);
  }
  return result;
}

export const bucketKey = (machine: string, bucket: "older" | "temporary") => `directory-bucket:${JSON.stringify([machine, bucket])}`;
/** The recent filter keeps sessions updated within this window unless the hub configures recentWindowHours. */
export const RECENT_WINDOW_MS = 24 * 60 * 60_000;
export const DIRECTORY_SESSION_LIMIT = 3;
const zoneOrder = { pinned: 0, active: 1, other: 2 };
export const isActiveSession = (session: SessionMeta) => (session.status === "running" || session.status === "compacting" || session.status === "waiting_approval");

/** Keep the same roots as the Running counter: roots that execute a turn, or whose workers do.
 *  Every running worker is listed at any depth; a worker below a session that is not running brings
 *  that session along as context, so it stays reachable in the tree. */
export function runningSessions(sessions: SessionMeta[], roots: ReadonlySet<string>): SessionMeta[] {
  const { children } = groupDelegatedSessions(sessions);
  const visible = sessions.filter(session => roots.has(session.sessionId));
  const seen = new Set(visible.map(session => session.sessionId));
  const executing = (session: SessionMeta) => !session.stale && session.status === "running" && !session.pendingApprovals?.length;
  const walk = (parent: SessionMeta): boolean => {
    let leadsToRunning = false;
    for (const child of children.get(parent.sessionId) ?? []) {
      if (seen.has(child.sessionId)) continue;
      seen.add(child.sessionId);
      const position = visible.length;
      visible.push(child);
      if (walk(child) || executing(child)) leadsToRunning = true;
      else { visible.length = position; seen.delete(child.sessionId); }
    }
    return leadsToRunning;
  };
  for (const root of [...visible]) walk(root);
  return visible;
}
/** The status predicate of the "in_progress" view. */
export const statusMatcher = (statuses?: SessionMeta["status"][]) => statuses ? (session: SessionMeta) => statuses.includes(session.status) : isActiveSession;

/** The statuses of the "in_progress" view, plus retained sessions when that view covers running ones. */
export function viewMatcher(statuses?: SessionMeta["status"][], retain?: ReadonlySet<string>) {
  const matches = statusMatcher(statuses);
  if (!retain || statuses && !statuses.includes("running")) return matches;
  return (session: SessionMeta) => matches(session) || retain.has(session.sessionId);
}

/**
 * Tracks sessions seen active on this page. The map value records that a finished one has been opened:
 * it stays while open and leaves once another is selected. Unopened subsessions leave at once, as
 * only top-level sessions await confirmation. Returns the finished sessions still held.
 */
export function retainFinished(tracked: Map<string, boolean>, sessions: SessionMeta[], selected?: string): Set<string> {
  const retained = new Set<string>();
  for (const session of sessions) {
    const id = session.sessionId;
    if (isActiveSession(session)) { tracked.set(id, false); continue; }
    if (!tracked.has(id)) continue;
    if (id === selected) tracked.set(id, true);
    else if (tracked.get(id) || session.parentSessionId) { tracked.delete(id); continue; }
    retained.add(id);
  }
  return retained;
}

export function timestamp(session: SessionMeta): number {
  return Date.parse(session.updatedAt || session.startedAt || "") || 0;
}

export function promptTimestamp(session: SessionMeta): number {
  return Date.parse(session.lastPromptAt || session.startedAt || session.updatedAt || "") || 0;
}

export function sortSessions(a: SessionMeta, b: SessionMeta): number {
  return promptTimestamp(b) - promptTimestamp(a) || a.sessionId.localeCompare(b.sessionId);
}

export function isHomeDirectory(path: string): boolean {
  const normalized = normalizePath(path);
  return isWindowsPath(path) ? /^[a-z]:\/users\/[^/]+$/.test(normalized) : /^\/(?:home|Users)\/[^/]+$/.test(normalized);
}

export function isTemporaryOrToolDirectory(path: string): boolean {
  const normalized = normalizePath(path);
  return (isWindowsPath(path) && /\/appdata\/local\/(?:temp|jetbrains)(?:\/|$)/.test(normalized)) ||
    (!isWindowsPath(path) && (normalized.startsWith("/tmp") || normalized.includes("/tmp/"))) || /(?:^|\/)scratchpad(?:\/|$)/.test(normalized) || isHomeDirectory(path);
}

/** Whole-path globs support *, ** and ?. Both separators are accepted. */
export function matchesGlob(path: string, pattern: string): boolean {
  const glob = normalizePath(pattern.replaceAll("\\", "/"));
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") { source += "(?:.*/)?"; i += 2; }
      else { source += ".*"; i++; }
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, isWindowsPath(path) ? "i" : "").test(normalizePath(path));
}

function displayPath(path: string): string {
  const separator = isWindowsPath(path) ? "\\" : "/";
  const value = path.replace(/[\\/]+/g, separator).replace(/[\\/]+$/, "");
  return /^[a-z]:$/i.test(value) ? `${value}\\` : value || "/";
}

export function directoryLabel(path: string | undefined, paths: (string | undefined)[]): { name: string; parent: string } {
  if (!path) return { name: "", parent: "" };
  if (isHomeDirectory(path)) return { name: "~", parent: "" };
  const parts = displayPath(path).split(/[\\/]/).filter(Boolean);
  const name = parts.at(-1)!;
  if (parts.length < 2) return { name: displayPath(path), parent: "" };
  const separator = isWindowsPath(path) ? "\\" : "/";
  const normalized = normalizePath(path);
  const duplicates = [...new Set(paths.filter((other): other is string => Boolean(other)).map(normalizePath))]
    .filter(other => other !== normalized && other.split("/").at(-1) === normalized.split("/").at(-1));
  let depth = 1;
  while (depth < parts.length && duplicates.some(other => other.split("/").slice(-depth).join("/") === normalized.split("/").slice(-depth).join("/"))) depth++;
  return { name, parent: depth > 1 ? parts.slice(-depth, -1).join(separator) + separator : "" };
}

export function isGroupCollapsed(groups: Record<string, boolean>, key: string, searching: boolean, defaultValue = false): boolean {
  return !searching && (groups[key] ?? defaultValue);
}

/** Resolve only explicit links whose parent is present on the same machine. */
export function groupDelegatedSessions(sessions: SessionMeta[], flat = false) {
  const children = new Map<string, SessionMeta[]>();
  const parents = new Map<string, string>();
  const catalog = new Map(sessions.map(session => [session.sessionId, session]));
  if (!flat) for (const session of sessions) {
    const parent = session.parentSessionId && catalog.get(session.parentSessionId);
    if (!parent || parent.machine !== session.machine || parent.sessionId === session.sessionId) continue;
    const visited = new Set([session.sessionId]);
    let ancestor: SessionMeta | undefined = parent;
    while (ancestor && !visited.has(ancestor.sessionId)) {
      visited.add(ancestor.sessionId);
      ancestor = ancestor.parentSessionId ? catalog.get(ancestor.parentSessionId) : undefined;
    }
    if (ancestor) continue;
    parents.set(session.sessionId, parent.sessionId);
    const siblings = children.get(parent.sessionId) ?? [];
    siblings.push(session);
    children.set(parent.sessionId, siblings);
  }
  for (const siblings of children.values()) siblings.sort((a, b) =>
    (Date.parse(b.startedAt || "") || 0) - (Date.parse(a.startedAt || "") || 0) || a.sessionId.localeCompare(b.sessionId));
  return { roots: sessions.filter(session => !parents.has(session.sessionId)), children, parents };
}

export function delegatedDescendants(session: SessionMeta, children?: Map<string, SessionMeta[]>): SessionMeta[] {
  return (children?.get(session.sessionId) ?? []).flatMap(child => [child, ...delegatedDescendants(child, children)]);
}

export function findSessionPath(groups: DirectoryGroup[], sessionId: string) {
  const parentPath = (session: SessionMeta, children?: Map<string, SessionMeta[]>): string[] | undefined => {
    if (session.sessionId === sessionId) return [];
    for (const child of children?.get(session.sessionId) ?? []) {
      const path = parentPath(child, children);
      if (path) return [session.sessionId, ...path];
    }
  };
  for (const group of groups) {
    for (const directory of group.directories ?? [group]) {
      for (const root of directory.sessions) {
        const parents = parentPath(root, directory.children);
        if (parents) return { directory, bucket: group.directories ? group : undefined, root, parents };
      }
    }
  }
}

export function matchesSessionQuery(session: SessionMeta, needle: string): boolean {
  return [session.title, session.cwd, session.kind, session.nativeId].some(value =>
    Boolean(value?.toLocaleLowerCase().includes(needle) || value && normalizePath(value).includes(needle.replaceAll("\\", "/"))));
}

/** Claude subagents are listed only below their parent: one left at the top level is dropped. */
function withoutLooseSubagents(groups: DirectoryGroup[], reveal?: string): DirectoryGroup[] {
  return groups.flatMap(group => {
    const directories = group.directories && withoutLooseSubagents(group.directories, reveal);
    const sessions = directories ? directories.flatMap(directory => directory.sessions)
      : group.sessions.filter(session => session.kind !== "claude" || !session.subagentOf || session.sessionId === reveal);
    return sessions.length ? [{ ...group, sessions, ...(directories ? { directories } : {}) }] : [];
  });
}

/** Apply visibility first, so filtered or hidden parents leave their children reachable. */
export function groupSessions(sessions: SessionMeta[], machine: string, frozenOrder?: string[], options: GroupingOptions = {}): DirectoryGroup[] {
  return withoutLooseSubagents(groupCatalog(sessions, machine, frozenOrder, options), options.reveal);
}

function groupCatalog(sessions: SessionMeta[], machine: string, frozenOrder: string[] | undefined, options: GroupingOptions): DirectoryGroup[] {
  // A rewound conversation continues in its fork, so the session it was forked from is not listed separately.
  // The origin stays listed while the fork has no content yet, and when it is open or revealed.
  const superseded = new Set(sessions.filter(session => session.rewoundFrom && session.empty !== true).map(session => session.rewoundFrom!));
  sessions = sessions.filter(session => !superseded.has(session.sessionId) || session.sessionId === options.reveal || session.sessionId === options.selected);
  sessions = sessions.filter(session => session.sessionId === options.reveal ||
    session.empty !== true || isActiveSession(session) || session.sessionId === options.selected ||
    options.filter === "in_progress" && options.statuses?.includes(session.status));
  // Filter and hide the complete catalog first. This keeps children reachable when their
  // parent is absent, then nests only links whose two endpoints are visible together.
  const groups = groupDirectorySessions(sessions, machine, frozenOrder, options);
  if (options.query?.trim()) return groups;
  if (options.filter === "in_progress") {
    const inView = viewMatcher(options.statuses, options.retain);
    const visible = groupDirectorySessions(sessions.filter(session => session.empty !== true || session.sessionId === options.reveal || inView(session)), machine, undefined, { ...options, filter: "all" });
    const candidates = visible.flatMap(group => group.sessions);
    const catalog = groupDelegatedSessions(candidates);
    const retained = new Set(candidates.filter(inView).map(session => session.sessionId));
    for (const id of retained) {
      const parent = catalog.parents.get(id);
      if (parent) retained.add(parent);
    }
    const tree = groupDelegatedSessions(candidates.filter(session => retained.has(session.sessionId)));
    return groupDirectorySessions(tree.roots, machine, frozenOrder, { ...options, filter: "all" }, tree.children, sessions);
  }
  const visibleIds = new Set(groups.flatMap(group => group.sessions.map(session => session.sessionId)));
  const candidates = sessions.filter(session => session.machine === machine && visibleIds.has(session.sessionId));
  const tree = groupDelegatedSessions(candidates);
  const catalogTree = groupDelegatedSessions(sessions.filter(session => session.machine === machine));
  const nestedIds = new Set([...catalogTree.parents].filter(([, parent]) => visibleIds.has(parent)).map(([child]) => child));
  if (!nestedIds.size) return groups;
  return groupDirectorySessions(sessions.filter(session => !nestedIds.has(session.sessionId)), machine, frozenOrder, options, tree.children, sessions);
}

/** Nest directories against the machine catalog before applying view filters. */
function groupDirectorySessions(sessions: SessionMeta[], machine: string, frozenOrder?: string[], options: GroupingOptions = {}, children?: Map<string, SessionMeta[]>, catalog = sessions): DirectoryGroup[] {
  const now = options.now ?? Date.now();
  const local = sessions.filter(session => session.machine === machine);
  const paths = new Map(catalog.filter(session => session.machine === machine && session.cwd).map(session => [normalizePath(session.cwd), session.cwd!]));
  const groups = new Map<string, DirectoryGroup>();
  for (const session of local) {
    const path = normalizePath(session.cwd);
    let ancestor: string | undefined;
    for (let separator = path.lastIndexOf("/"); separator >= 0; separator = path.lastIndexOf("/", separator - 1)) {
      const parent = path.slice(0, separator) || "/";
      const candidate = /^[a-z]:$/i.test(parent) ? parent + "/" : parent;
      if (candidate !== path && paths.has(candidate)) { ancestor = candidate; break; }
      if (separator === 0) break;
    }
    const root = ancestor ?? path;
    const cwd = paths.get(root);
    const key = directoryKey(machine, cwd);
    const group = groups.get(key) ?? { key, cwd, sessions: [], relativePaths: {}, latest: 0, lastActivity: 0, active: false, hidden: false, bucket: "normal" };
    group.sessions.push(session);
    group.latest = Math.max(group.latest, promptTimestamp(session));
    group.lastActivity = Math.max(group.lastActivity, timestamp(session));
    const held = (item: SessionMeta) => options.filter === "in_progress" && viewMatcher(options.statuses, options.retain)(item) && Boolean(options.retain?.has(item.sessionId));
    group.active ||= isActiveSession(session) || held(session);
    group.children = children;
    if (path !== root && session.cwd) group.relativePaths[session.sessionId] = displayPath(session.cwd).slice(displayPath(cwd!).replace(/[\\/]+$/, "").length + 1);
    for (const child of delegatedDescendants(session, children)) {
      group.lastActivity = Math.max(group.lastActivity, timestamp(child));
      group.active ||= isActiveSession(child);
      if (!child.cwd || normalizePath(child.cwd) === root) continue;
      const base = cwd && displayPath(cwd).replace(/[\\/]+$/, "");
      group.relativePaths[child.sessionId] = base && normalizePath(child.cwd).startsWith(root.replace(/\/$/, "") + "/")
        ? displayPath(child.cwd).slice(base.length + 1) : displayPath(child.cwd);
    }
    groups.set(key, group);
  }
  const indexes = new Map(frozenOrder?.map((key, index) => [key, index]));
  const frozenCompare = (a: string, b: string) => (indexes.get(a) ?? Infinity) - (indexes.get(b) ?? Infinity);
  const needle = options.query?.trim().toLocaleLowerCase();
  const filters = options.directoryFilters;
  const recentWindow = options.recentWindowHours ? options.recentWindowHours * 3600_000 : RECENT_WINDOW_MS;
  const olderCutoff = now - (options.olderAfterDays ?? 7) * 86400_000;
  const pinned = new Set(options.pinned);
  for (const group of groups.values()) {
    const matches = (path: string | undefined, patterns: string[] = []) => Boolean(path && patterns.some(pattern => matchesGlob(path, pattern)));
    const groupHasRecent = group.active || now - group.lastActivity < recentWindow;
    group.hidden = !group.active && Boolean(options.hidden?.includes(group.key));
    const configHidden = !group.active && matches(group.cwd, filters?.hide);
    const revealHiddenGroup = group.hidden && options.reveal && group.sessions.some(session =>
      session.sessionId === options.reveal || delegatedDescendants(session, children).some(child => child.sessionId === options.reveal));
    if (!pinned.has(group.key) && !group.active && !needle && !(group.hidden && options.showHidden)) {
      if (group.cwd && (isTemporaryOrToolDirectory(group.cwd) || matches(group.cwd, filters?.collapse))) group.bucket = "temporary";
      else if (group.cwd && (group.sessions.every(session => timestamp(session) < olderCutoff) || options.filter === "active" && !groupHasRecent)) group.bucket = "older";
    }
    if (group.bucket === "older") group.defaultCollapsed = true;
    if (group.bucket === "normal" && group.cwd) {
      group.zone = pinned.has(group.key) ? "pinned" : group.active || now - group.lastActivity < recentWindow ? "active" : "other";
      group.defaultCollapsed = group.zone === "other" && (options.collapseInactiveDirectories ?? true);
    }
    group.sessions =group.sessions.filter(session => {
      const matchesQuery = !needle || options.matchesMachine || matchesSessionQuery(session, needle);
      const sessionHidden = !group.active && matches(session.cwd, filters?.hide);
      // Recent keeps every directory listed: one with nothing recent shows all its sessions (collapsed by default).
      const matchesFilter = options.filter === "in_progress" ? viewMatcher(options.statuses, options.retain)(session) : options.filter !== "active" || !groupHasRecent || isActiveSession(session) || now - timestamp(session) < recentWindow;
      const visibleDirectory = !configHidden && !sessionHidden && (!group.hidden || options.showHidden || revealHiddenGroup);
      return matchesQuery && (needle || visibleDirectory || session.sessionId === options.reveal) && matchesFilter;
    }).sort((a, b) => frozenCompare(a.sessionId, b.sessionId) || sortSessions(a, b));
  }
  const values = [...groups.values()].filter(group => group.sessions.length);
  const normal = values.filter(group => group.bucket === "normal");
  const older = values.filter(group => group.bucket === "older");
  const temporary = values.filter(group => group.bucket === "temporary");
  const directoryOrder = (a: DirectoryGroup, b: DirectoryGroup) => frozenCompare(a.key, b.key) || b.latest - a.latest || a.key.localeCompare(b.key);
  const result = normal.sort((a, b) =>
    (a.zone ? zoneOrder[a.zone] : 3) - (b.zone ? zoneOrder[b.zone] : 3) || directoryOrder(a, b));
  const makeBucket = (bucket: "older" | "temporary", directories: DirectoryGroup[]): DirectoryGroup | undefined => {
    if (!directories.length) return undefined;
    const ordered = directories.sort(directoryOrder);
    return {
      key: bucketKey(machine, bucket),
      sessions: ordered.flatMap(group => group.sessions),
      relativePaths: {},
      latest: Math.max(...ordered.map(group => group.latest)),
      lastActivity: Math.max(...ordered.map(group => group.lastActivity)),
      active: false,
      hidden: false,
      bucket,
      directories: ordered,
    };
  };
  const olderBucket = makeBucket("older", older);
  const temporaryBucket = makeBucket("temporary", temporary);
  if (olderBucket) result.push(olderBucket);
  if (temporaryBucket) result.push(temporaryBucket);
  return result;
}

/** Keep attention states and the open session reachable within compact groups. */
export function visibleDirectorySessions(sessions: SessionMeta[], selected?: string, expanded = false, children?: Map<string, SessionMeta[]>, limit = DIRECTORY_SESSION_LIMIT) {
  const visible = expanded ? sessions : sessions.filter((session, index) => index < limit || isActiveSession(session) || session.sessionId === selected || delegatedDescendants(session, children).some(isActiveSession));
  return { sessions: visible, hidden: sessions.length - visible.length };
}
