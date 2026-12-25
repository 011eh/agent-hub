import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { FilePanelRequestError, fileError, fileRequest } from "./fileRequest";
import { copyText } from "./clipboard";
import { Icon } from "./icons";
import { text } from "./strings";
import { ImageViewer, useAttachmentSrc } from "./MessageAttachments";
import { Markdown } from "./components";
import "./filePanel.css";
import { FileChanges, useFileChanges, useFileDiff } from "./FileChanges";
import { FileDiff, FileSource } from "./FileDiff.tsx";
import { absolutePath, FileActions, FileLinkContext } from "./FileActions";

export interface FileOpenRequest {
  sessionId: string;
  path: string;
  line?: number;
  serial: number;
}

export interface FileOpenResult { path: string; action: "open" | "reveal"; openedWith: "default-app" | "text-editor" | "file-manager" }

interface FileEntry { name: string; path: string; kind: "directory" | "file"; size: number | null }
interface FileListResponse { path: string; entries: FileEntry[]; truncated: boolean; openAllowed?: boolean }
interface FileContentResponse {
  path: string;
  size: number;
  offset: number;
  nextOffset: number | null;
  encoding?: string;
  binary: boolean;
  content?: string;
}
interface PreviewData { path: string; size: number; nextOffset: number | null; encoding?: string; binary: boolean; content: string }
interface PreviewTab { id: number; path: string; resolvedPath?: string; line?: number; serial: number; data?: PreviewData; loading: boolean; error: string; markdownSource: boolean; diffIndex?: number }
interface FilteredFileEntry extends FileEntry { visibleChildren: FilteredFileEntry[] }

// 按会话或浏览根目录记住面板状态；只存在内存里，刷新页面即清空。
interface PanelMemory { level?: string; expanded: Set<string>; rootOpen: boolean; tabs: PreviewTab[]; activeTabId?: number; serial: number; handledRequest: number; scroll: Map<number, number> }
const panelMemory = new Map<string, PanelMemory>();

const noisyDirectories = new Set([".git", "node_modules", ".idea", "dist", "build", "out", "target", ".vs", "__pycache__", ".venv", ".gradle"]);

function fileCategory(name: string): "code" | "data" | "doc" | "image" | "other" {
  if (imagePath(name)) return "image";
  if (/\.(?:[cm]?[jt]sx?|py|java|kt|cs|go|rs|c|h|cpp|hpp|rb|php|swift|sh|ps1|cmd|bat|sql|html?|css|scss|vue|svelte|gd|lua)$/i.test(name)) return "code";
  if (/\.(?:json[c5]?|ya?ml|toml|xml|ini|env|csv|properties|lock|conf)$/i.test(name) || /^\.(?:env|git|editorconfig|npmrc)/i.test(name)) return "data";
  if (/\.(?:md|markdown|txt|rst|log|pdf|docx?|xlsx?|pptx?)$/i.test(name)) return "doc";
  return "other";
}

const categoryIcons = { code: "fileCode", data: "fileData", doc: "fileText", image: "fileImage", other: "file" } as const;

function FileTypeIcon({ name }: { name: string }) {
  const category = fileCategory(name);
  return <Icon name={categoryIcons[category]} size={14} data-category={category} />;
}

function Highlighted({ value, query }: { value: string; query: string }) {
  const at = value.toLocaleLowerCase().indexOf(query);
  return at < 0 || !query ? <>{value}</> : <>{value.slice(0, at)}<mark>{value.slice(at, at + query.length)}</mark>{value.slice(at + query.length)}</>;
}

export function useFileOpenAllowed(sessionId?: string): boolean {
  const [grant, setGrant] = useState<{ sessionId: string; allowed: boolean }>();
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    setGrant(undefined);
    void fileRequest<{ openAllowed: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/files/access`, controller.signal)
      .then(result => { if (!controller.signal.aborted) setGrant({ sessionId, allowed: result.openAllowed === true }); })
      .catch(() => { if (!controller.signal.aborted) setGrant({ sessionId, allowed: false }); });
    return () => controller.abort();
  }, [sessionId]);
  return Boolean(sessionId && grant?.sessionId === sessionId && grant.allowed);
}

export async function requestFileAction(sessionId: string, path: string, action: "open" | "reveal" = "open"): Promise<FileOpenResult> {
  return fileRequest<FileOpenResult>(`/api/sessions/${encodeURIComponent(sessionId)}/files/open`, undefined, { path, action });
}

export function FileOpenButton({ path, openAllowed, onOpenDefaultFile, className = "" }: {
  path: string;
  openAllowed: boolean;
  onOpenDefaultFile: (path: string) => Promise<FileOpenResult>;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error: boolean }>();
  return <span className={`file-open-control ${className}`}>
    {openAllowed ? <button type="button" className="file-open-default" aria-label={`${text.fileOpenDefault}: ${path}`} title={`${text.fileOpenDefault}: ${path}`}
      disabled={busy} onClick={async event => {
        event.stopPropagation();
        setBusy(true);
        setFeedback(undefined);
        try {
          const result = await onOpenDefaultFile(path);
          if (result.openedWith === "text-editor") setFeedback({ text: text.fileEditorSuccess, error: false });
          else if (result.action === "reveal") setFeedback({ text: text.fileRevealSuccess, error: false });
        } catch { setFeedback({ text: text.fileOpenFailed, error: true }); }
        finally { setBusy(false); }
      }}><Icon name="externalOpen" size={13} /></button> : null}
    {feedback ? <span className={feedback.error ? "file-open-feedback inline-error" : "file-open-feedback file-panel-action-status"} role={feedback.error ? "alert" : "status"}>{feedback.text}</span> : null}
  </span>;
}

function listUrl(sessionId: string | undefined, cwd: string | undefined, path?: string): string {
  const query = new URLSearchParams();
  if (path !== undefined) query.set("path", path);
  if (!sessionId) { if (cwd) query.set("cwd", cwd); return `/api/files/list${query.size ? `?${query}` : ""}`; }
  return `/api/sessions/${encodeURIComponent(sessionId)}/files/list${query.size ? `?${query}` : ""}`;
}

function contentUrl(sessionId: string | undefined, cwd: string | undefined, path: string, offset?: number): string {
  const query = new URLSearchParams({ path });
  if (offset !== undefined) query.set("offset", String(offset));
  if (!sessionId && cwd) query.set("cwd", cwd);
  return sessionId ? `/api/sessions/${encodeURIComponent(sessionId)}/files/content?${query}` : `/api/files/content?${query}`;
}

function relativePath(path: string, cwd: string): string {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const target = normalize(path), base = normalize(cwd);
  const split = (value: string) => {
    const unc = /^\/\/([^/]+)\/([^/]+)(?:\/|$)/.exec(value);
    if (unc) return { root: `//${unc[1]}/${unc[2]}`, parts: value.slice(unc[0].length).split("/").filter(Boolean), windows: true };
    const drive = /^([a-z]:)(?:\/|$)/i.exec(value);
    if (drive) return { root: drive[1]!, parts: value.slice(drive[0].length).split("/").filter(Boolean), windows: true };
    if (value.startsWith("/")) return { root: "/", parts: value.slice(1).split("/").filter(Boolean), windows: false };
    return { root: "", parts: value.split("/").filter(Boolean), windows: false };
  };
  const targetParts = split(target), baseParts = split(base);
  const windows = targetParts.windows || baseParts.windows;
  const sameRoot = windows ? targetParts.root.toLowerCase() === baseParts.root.toLowerCase() : targetParts.root === baseParts.root;
  if (!sameRoot) return path;
  const equal = (left: string, right: string) => windows ? left.toLowerCase() === right.toLowerCase() : left === right;
  let shared = 0;
  while (shared < targetParts.parts.length && shared < baseParts.parts.length && equal(targetParts.parts[shared]!, baseParts.parts[shared]!)) shared++;
  const parts = [...Array(baseParts.parts.length - shared).fill(".."), ...targetParts.parts.slice(shared)];
  return parts.join(windows ? "\\" : "/") || ".";
}

function relativeDirectory(path: string, cwd: string): string {
  const relative = relativePath(path, cwd);
  const separator = Math.max(relative.lastIndexOf("/"), relative.lastIndexOf("\\"));
  return separator < 0 ? "" : relative.slice(0, separator) || relative.slice(0, separator + 1);
}

function imagePath(path: string): boolean {
  return /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i.test(path);
}

function fileName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path;
}

function samePath(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
  const a = normalize(left), b = normalize(right);
  const windowsPath = /^[a-z]:\//i.test(a) || a.startsWith("//") || left.includes("\\") || right.includes("\\");
  return windowsPath ? a.toLocaleLowerCase() === b.toLocaleLowerCase() : a === b;
}

function markdownPath(path: string): boolean {
  return /\.(?:md|markdown)$/i.test(path);
}

function CompactPath({ path, className, title = path }: { path: string; className: string; title?: string }) {
  const container = useRef<HTMLSpanElement>(null);
  const [displayPath, setDisplayPath] = useState(path);
  useLayoutEffect(() => {
    const element = container.current;
    const context = document.createElement("canvas").getContext("2d");
    if (!element || !context) return;
    const update = () => {
      context.font = getComputedStyle(element).font;
      const width = element.clientWidth;
      const fits = (value: string) => context.measureText(value).width <= width;
      if (fits(path)) { setDisplayPath(path); return; }
      const separators = [...path.matchAll(/[\\/]/g)].map(match => match.index);
      let suffix = path.slice((separators.at(-2) ?? -1) + 1);
      if (!fits(`…${suffix}`)) suffix = path.slice((separators.at(-1) ?? -1) + 1);
      while (suffix.length && !fits(`…${suffix}`)) suffix = suffix.slice(1);
      let low = 0, high = Math.max(0, path.length - suffix.length - 1);
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (fits(`${path.slice(0, middle)}…${suffix}`)) low = middle;
        else high = middle - 1;
      }
      setDisplayPath(`${path.slice(0, low)}…${suffix}`);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [path]);
  return <span ref={container} className={className} title={title} aria-label={path}>{displayPath}</span>;
}

/** 把目录路径拆成可逐级跳转的各段，每段带上到该段为止的完整路径。 */
function pathLevels(path: string): { label: string; path: string }[] {
  const root = /^(?:[a-z]:[\\/]?|\\\\[^\\/]+[\\/][^\\/]+[\\/]?|\/)/i.exec(path)?.[0] ?? "";
  const levels = root ? [{ label: root.replace(/(?<=.)[\\/]+$/, ""), path: root }] : [];
  for (const match of path.slice(root.length).matchAll(/[^\\/]+/g)) levels.push({ label: match[0], path: path.slice(0, root.length + match.index + match[0].length) });
  return levels;
}

function PathLevels({ path, restricted, onSelect }: { path: string; restricted: boolean; onSelect: (path: string) => void }) {
  const levels = pathLevels(path);
  return <nav className="file-panel-root" aria-label={path} title={path}>
    {levels.map((level, index) => <Fragment key={level.path}>
      {index && !/[\\/]$/.test(levels[index - 1]!.label) ? <span aria-hidden="true">{path.includes("\\") ? "\\" : "/"}</span> : null}
      <button type="button" title={level.path} aria-current={index === levels.length - 1 ? "location" : undefined}
        disabled={restricted && index < levels.length - 1} onClick={() => onSelect(level.path)}>{level.label}</button>
    </Fragment>)}
  </nav>;
}

function defaultFilePanelWidth(): number {
  const available = typeof window === "undefined"
    ? 960
    : document.querySelector<HTMLElement>(".session-view")?.clientWidth || window.innerWidth;
  return Math.max(360, Math.min(960, available - 480));
}

type FilePanelSide = "left" | "right";
const sideKey = "hub.filePanelSide";

function readSide(): FilePanelSide {
  try { return localStorage.getItem(sideKey) === "left" ? "left" : "right"; }
  catch { return "right"; }
}

function saveSide(side: FilePanelSide): void {
  try { localStorage.setItem(sideKey, side); }
  catch { /* 停靠位置持久化是可选的。 */ }
}

export function parseFileReference(value: string): { path: string; line?: number } | undefined {
  const source = value.trim();
  if (!source || /^(?:https?:|mailto:)/i.test(source)) return undefined;
  // 支持 path:12、path:12:5、path:12-20 和 path#L12。
  const lineMatch = /(?::(\d+)(?::\d+|-\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(source);
  const line = lineMatch ? Number(lineMatch[1] ?? lineMatch[2]) : undefined;
  const path = lineMatch ? source.slice(0, lineMatch.index) : source;
  const absolute = /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(path);
  const relativeFile = /(?:^|[\\/])[^\\/]+\.[a-z0-9][\w.-]*$/i.test(path) && !/\s/.test(path);
  if (!absolute && !relativeFile) return undefined;
  return { path, ...(line && line > 0 ? { line } : {}) };
}

export function FilePanel({ sessionId, cwd, browseCwd, request, openAllowed, onOpenDefaultFile, onClose }: {
  sessionId?: string;
  cwd?: string;
  browseCwd?: string;
  request?: FileOpenRequest;
  openAllowed: boolean;
  onOpenDefaultFile: (path: string) => Promise<FileOpenResult>;
  onClose: () => void;
}) {
  const browseRoot = browseCwd ?? cwd;
  const memoryKey = `${sessionId ?? "new"}\n${browseRoot ?? ""}`;
  const [memory] = useState(() => panelMemory.get(memoryKey));
  const [root, setRoot] = useState<FileListResponse>();
  // 文件树当前显示的目录；浏览根目录变化后回到新的根目录。
  const [level, setLevel] = useState(() => ({ key: memoryKey, path: memory?.level }));
  const treeRoot = (level.key === memoryKey ? level.path : undefined) ?? browseRoot;
  const rootRequest = useRef<AbortController>(undefined);
  const [lists, setLists] = useState<Record<string, FileListResponse>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [listErrors, setListErrors] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(memory?.expanded));
  // 恢复的标签重新读取内容，避免显示过期数据。
  const [tabs, setTabs] = useState<PreviewTab[]>(() => memory?.tabs.map(tab => ({ ...tab, data: undefined, loading: false, error: "" })) ?? []);
  const [activeTabId, setActiveTabId] = useState<number | undefined>(memory?.activeTabId);
  const [search, setSearch] = useState<{ query: string; entries: FileEntry[]; truncated: boolean }>();
  const [searchUnsupported, setSearchUnsupported] = useState(false);
  const [searchIndex, setSearchIndex] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  // One preference for every file, kept across reloads.
  const [wrapLines, setWrapLines] = useState(() => { try { return localStorage.getItem("hub.fileWrapLines") === "1"; } catch { return false; } });
  const toggleWrapLines = () => {
    setWrapLines(!wrapLines);
    try { localStorage.setItem("hub.fileWrapLines", wrapLines ? "0" : "1"); } catch { /* 偏好持久化是可选的。 */ }
  };
  const [revealPath, setRevealPath] = useState("");
  // 点击的路径实际是目录时，等根目录读取完成后在文件树中展开。
  const [pendingDirectory, setPendingDirectory] = useState("");
  const activeTabIdRef = useRef<number | undefined>(activeTabId);
  const [filterQuery, setFilterQuery] = useState("");
  const [activeTreePath, setActiveTreePath] = useState("");
  const [openError, setOpenError] = useState("");
  const [actionStatus, setActionStatus] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [opening, setOpening] = useState(false);
  const [imageReady, setImageReady] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const [preferredPreviewWidth, setPreferredPreviewWidth] = useState<number | undefined>(() => {
    try { const saved = Number(localStorage.getItem("hub.filePanelPreviewWidth") ?? localStorage.getItem("hub.filePanelWidth")); return Number.isFinite(saved) && saved > 0 ? Math.max(360, Math.min(960, saved)) : undefined; }
    catch { return undefined; }
  });
  const [preferredTreeWidth, setPreferredTreeWidth] = useState<number>(() => {
    try { const saved = Number(localStorage.getItem("hub.filePanelTreeWidth")); return Number.isFinite(saved) && saved > 0 ? Math.max(360, Math.min(600, saved)) : 360; }
    catch { return 360; }
  });
  const [preferredTreePaneWidth, setPreferredTreePaneWidth] = useState<number>(() => {
    try { const saved = Number(localStorage.getItem("hub.filePanelTreePaneWidth")); return Number.isFinite(saved) && saved > 0 ? Math.max(200, Math.min(600, saved)) : 260; }
    catch { return 260; }
  });
  const [side, setSide] = useState<FilePanelSide>(readSide);
  const [drop, setDrop] = useState<{ side: FilePanelSide; rect: { left: number; top: number; width: number; height: number } }>();
  const dragAbort = useRef<() => void>(undefined);
  const panel = useRef<HTMLElement>(null);
  const [widthLimit, setWidthLimit] = useState(defaultFilePanelWidth);
  const [panelContentWidth, setPanelContentWidth] = useState(0);
  const preview = tabs.find(tab => tab.id === activeTabId);
  const [showChanges, setShowChanges] = useState(false);
  const changes = useFileChanges(sessionId, browseRoot, showChanges);
  const comparing = preview?.diffIndex !== undefined;
  const [expandDiff, setExpandDiff] = useState<boolean>();
  const diffExpanded = comparing && (expandDiff ?? widthLimit < 760);
  const [diffWidth, setDiffWidth] = useState<number>();
  const panelMaxWidth = preview ? widthLimit : Math.min(widthLimit, 600);
  const panelWidth = Math.min(comparing ? diffWidth ?? widthLimit : preview ? preferredPreviewWidth ?? widthLimit : preferredTreeWidth, panelMaxWidth);
  const setPanelWidth = (width: number) => comparing ? setDiffWidth(Math.max(360, Math.min(widthLimit, width))) : preview
    ? setPreferredPreviewWidth(Math.max(360, Math.min(widthLimit, width)))
    : setPreferredTreeWidth(Math.max(360, Math.min(panelMaxWidth, width)));
  const savePanelWidth = (width: number) => {
    if (comparing) return;
    try { localStorage.setItem(preview ? "hub.filePanelPreviewWidth" : "hub.filePanelTreeWidth", String(Math.round(width))); } catch { /* 宽度持久化是可选的。 */ }
  };
  const minPreviewWidth = comparing ? 480 : 280;
  const maxTreePaneWidth = Math.max(200, (panelContentWidth || Math.max(0, panelWidth - 1)) - minPreviewWidth);
  const treePaneWidth = Math.max(200, Math.min(maxTreePaneWidth, preferredTreePaneWidth));
  const resize = useRef<HTMLDivElement>(null);
  const treeResize = useRef<HTMLDivElement>(null);
  const treePaneWidthRef = useRef(treePaneWidth);
  treePaneWidthRef.current = treePaneWidth;
  const widthRef = useRef(panelWidth);
  widthRef.current = panelWidth;
  const scroll = useRef<HTMLDivElement>(null);
  const previewScroll = useRef<HTMLDivElement>(null);
  const previewPane = useRef<HTMLElement>(null);
  const tabRefs = useRef(new Map<number, HTMLElement>());
  const treeRefs = useRef(new Map<string, HTMLElement>());
  const controllers = useRef(new Set<AbortController>());
  const tabControllers = useRef(new Map<number, AbortController>());
  const startedTabs = useRef(new Set<number>());
  const resolvedOwners = useRef(new Map<string, number>());
  const scrollPositions = useRef(memory?.scroll ?? new Map<number, number>());
  const pendingLineLoads = useRef(new Set<number>());
  const tabsRef = useRef<PreviewTab[]>([]);
  const serial = useRef(memory?.serial ?? 0);
  const handledRequest = useRef(memory?.handledRequest ?? 0);
  const pendingLines = useRef(new Map<number, { serial: number; line: number }>());
  const [rootOpen, setRootOpen] = useState(memory?.rootOpen ?? true);

  useEffect(() => {
    panelMemory.set(memoryKey, { level: treeRoot === browseRoot ? undefined : treeRoot, expanded, rootOpen, tabs, activeTabId, serial: serial.current, handledRequest: handledRequest.current, scroll: scrollPositions.current });
  }, [activeTabId, browseRoot, expanded, memoryKey, rootOpen, tabs, treeRoot]);

  tabsRef.current = tabs;
  activeTabIdRef.current = activeTabId;
  const previewData = preview?.data;
  const previewLoading = preview?.loading ?? false;
  const previewError = preview?.error ?? "";

  useLayoutEffect(() => {
    const view = resize.current?.closest<HTMLElement>(".session-view");
    if (!view) return;
    const update = () => setWidthLimit(Math.max(360, Math.min(comparing ? 1600 : 960, view.clientWidth - 480)));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(view);
    return () => observer.disconnect();
  }, [comparing]);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    const update = () => setPanelContentWidth(element.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const normalizedFilter = filterQuery.trim().toLocaleLowerCase();
  const previewPath = previewData?.path ?? preview?.resolvedPath ?? preview?.path ?? "";
  const comparison = useFileDiff(sessionId, browseRoot, comparing || previewData ? previewPath : undefined, comparing, changes.revision);
  const status = comparison.diff?.status ?? changes.data?.files.find(file => samePath(file.path, previewPath))?.status;
  const deleted = status === "deleted";
  const previewDirectory = preview && browseRoot ? relativeDirectory(previewPath, browseRoot) : "";
  const filteredEntries = useMemo(() => {
    const filterTree = (entries: FileEntry[], ancestors: Set<string>): FilteredFileEntry[] => entries.flatMap(entry => {
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(entry.path);
      const children = entry.kind === "directory" && !ancestors.has(entry.path)
        ? filterTree(lists[entry.path]?.entries ?? [], nextAncestors)
        : [];
      const matches = !normalizedFilter || entry.name.toLocaleLowerCase().includes(normalizedFilter)
        || entry.path.toLocaleLowerCase().includes(normalizedFilter) || children.length > 0;
      return matches ? [{ ...entry, visibleChildren: children }] : [];
    });
    return filterTree(root?.entries ?? [], new Set());
  }, [lists, normalizedFilter, root?.entries]);

  const loadDirectory = useCallback(async (path?: string, isRoot = false) => {
    const key = isRoot ? "" : path ?? "";
    const controller = new AbortController();
    if (isRoot) { rootRequest.current?.abort(); rootRequest.current = controller; }
    controllers.current.add(controller);
    setLoadingDirs(value => ({ ...value, [key]: true }));
    setListErrors(value => { const next = { ...value }; delete next[key]; return next; });
      try {
        const result = await fileRequest<FileListResponse>(listUrl(sessionId, browseRoot, path), controller.signal);
      if (isRoot) setRoot(result);
      else setLists(value => ({ ...value, [key]: result }));
      return result;
    } catch (error) {
      if (!controller.signal.aborted) setListErrors(value => ({ ...value, [key]: fileError(error) }));
    } finally {
      controllers.current.delete(controller);
      if (!controller.signal.aborted) setLoadingDirs(value => ({ ...value, [key]: false }));
    }
  }, [sessionId, browseRoot]);

  useEffect(() => {
    if (!browseRoot) return;
    void loadDirectory(treeRoot === browseRoot ? undefined : treeRoot, true);
    for (const path of expanded) void loadDirectory(path);
    return () => { for (const controller of controllers.current) controller.abort(); controllers.current.clear(); };
  }, [browseRoot, loadDirectory]);

  useEffect(() => {
    setSearchIndex(0);
    if (!normalizedFilter || !browseRoot || searchUnsupported) { setSearch(undefined); return; }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const query = new URLSearchParams({ q: filterQuery.trim() });
      if (!sessionId) query.set("cwd", browseRoot);
      else if (treeRoot && treeRoot !== browseRoot) query.set("path", treeRoot);
      const url = sessionId ? `/api/sessions/${encodeURIComponent(sessionId)}/files/search?${query}` : `/api/files/find?${query}`;
      void fileRequest<FileListResponse>(url, controller.signal)
        .then(result => {
          if (controller.signal.aborted) return;
          if (Array.isArray(result.entries)) setSearch({ query: normalizedFilter, entries: result.entries, truncated: result.truncated });
          else setSearchUnsupported(true);
        })
        .catch(error => { if (!controller.signal.aborted && error instanceof FilePanelRequestError && (error.status === 404 || error.status === 501)) setSearchUnsupported(true); });
    }, 200);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [browseRoot, filterQuery, normalizedFilter, searchUnsupported, sessionId, treeRoot]);
  const results = search && search.query === normalizedFilter ? search : undefined;

  const refreshChanges = () => {
    changes.refresh();
    if (!preview?.data) return;
    startedTabs.current.delete(preview.id);
    tabControllers.current.get(preview.id)?.abort();
    updateTab(preview.id, tab => ({ ...tab, data: undefined, loading: false }));
  };

  const refreshTree = () => {
    refreshChanges();
    setLists({});
    void loadDirectory(treeRoot === browseRoot ? undefined : treeRoot, true);
    for (const path of expanded) void loadDirectory(path);
  };

  const openLevel = (path: string) => {
    setShowChanges(false);
    if (samePath(path, treeRoot)) return;
    const atBrowseRoot = samePath(path, browseRoot);
    setLevel({ key: memoryKey, path: atBrowseRoot ? undefined : path });
    setRoot(undefined);
    setRootOpen(true);
    setFilterQuery("");
    setSearch(undefined);
    setActiveTreePath("");
    void loadDirectory(atBrowseRoot ? undefined : path, true);
  };

  /** 展开 path 的各级父目录并滚动到它；expand 时连同该目录本身一起展开。 */
  const revealInTree = async (path: string, expand = false) => {
    if (!root) return false;
    const relative = relativePath(path, root.path);
    if (relative === path || relative === ".." || /^\.\.[\\/]/.test(relative)) return false;
    const names = relative.split(/[\\/]/).filter(part => part && part !== ".");
    const opened: string[] = [];
    let listing: FileListResponse | undefined = root;
    let found: FileEntry | undefined;
    for (const [index, name] of names.entries()) {
      found = listing?.entries.find(entry => entry.name === name) ?? listing?.entries.find(entry => entry.name.toLowerCase() === name.toLowerCase());
      if (!found) return false;
      if (index === names.length - 1 && !(expand && found.kind === "directory")) break;
      opened.push(found.path);
      listing = lists[found.path] ?? await loadDirectory(found.path);
    }
    if (!found) return false;
    setFilterQuery("");
    setRootOpen(true);
    setExpanded(value => new Set([...value, ...opened]));
    setActiveTreePath(found.path);
    setRevealPath(found.path);
    return true;
  };

  const showDirectory = async (path: string) => {
    setShowChanges(false);
    // 窄面板中预览会盖住文件树。
    if (panelContentWidth < 480) activateTab(undefined);
    if (root && samePath(path, root.path)) {
      setFilterQuery("");
      setRootOpen(true);
      setActiveTreePath(root.path);
    } else if (!await revealInTree(path, true)) openLevel(path);
  };

  useEffect(() => {
    if (!pendingDirectory || !root && !listErrors[""]) return;
    setPendingDirectory("");
    void showDirectory(pendingDirectory);
  }, [pendingDirectory, root, listErrors]);

  useEffect(() => {
    const row = revealPath ? treeRefs.current.get(revealPath) : undefined;
    if (!row) return;
    row.querySelector<HTMLElement>(":scope > .file-tree-item")?.scrollIntoView({ block: "center" });
    row.focus({ preventScroll: true });
    setRevealPath("");
  }, [expanded, lists, revealPath, filterQuery]);

  useEffect(() => {
    if (activeTabId !== undefined) tabRefs.current.get(activeTabId)?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId]);

  const openSearchResult = (entry: FileEntry) => {
    if (entry.kind === "file") openPreview(entry.path);
    else void revealInTree(entry.path);
  };

  const closeAllTabs = () => {
    for (const controller of tabControllers.current.values()) controller.abort();
    tabControllers.current.clear();
    startedTabs.current.clear();
    resolvedOwners.current.clear();
    pendingLines.current.clear();
    pendingLineLoads.current.clear();
    scrollPositions.current.clear();
    setTabs([]);
    activateTab(undefined);
    requestAnimationFrame(() => treeRefs.current.get(root?.path ?? treeRoot! ?? "")?.focus({ preventScroll: true }));
  };

  const updateTab = useCallback((id: number, update: (tab: PreviewTab) => PreviewTab) => {
    setTabs(value => value.map(tab => tab.id === id ? update(tab) : tab));
  }, []);

  const activateTab = useCallback((id: number | undefined) => {
    setActiveTabId(id);
    setOpenError("");
    setActionStatus("");
    setCopyStatus("");
    setOpening(false);
  }, []);

  const finishPreviewRead = useCallback((id: number, data: PreviewData) => {
    const source = tabsRef.current.find(tab => tab.id === id);
    if (!source) return;
    const owner = [...resolvedOwners.current].find(([path, ownerId]) => ownerId !== id && samePath(path, data.path))?.[1];
    const duplicate = tabsRef.current.find(tab => tab.id !== id
      && (tab.id === owner || samePath(tab.path, data.path) || samePath(tab.resolvedPath, data.path) || samePath(tab.data?.path, data.path)));
    if (duplicate) {
      const line = source.line;
      for (const [path, ownerId] of resolvedOwners.current) if (ownerId === id) resolvedOwners.current.delete(path);
      resolvedOwners.current.set(data.path, duplicate.id);
      tabControllers.current.get(duplicate.id)?.abort();
      tabControllers.current.delete(duplicate.id);
      setTabs(value => value.filter(tab => tab.id !== id).map(tab => tab.id === duplicate.id
        ? { ...tab, diffIndex: source.diffIndex, resolvedPath: data.path, data: tab.data ?? data, loading: false, error: "", ...(line ? { line, markdownSource: markdownPath(data.path) } : {}) }
        : tab));
      if (line) pendingLines.current.set(duplicate.id, { serial: duplicate.serial, line });
      startedTabs.current.add(duplicate.id);
      activateTab(duplicate.id);
      startedTabs.current.delete(id);
      tabControllers.current.get(id)?.abort();
      tabControllers.current.delete(id);
      return;
    }
    resolvedOwners.current.set(data.path, id);
    updateTab(id, tab => ({ ...tab, resolvedPath: data.path, data, loading: false, error: "" }));
  }, [activateTab, updateTab]);

  const readPreview = useCallback(async (tab: PreviewTab) => {
    const controller = new AbortController();
    controllers.current.add(controller);
    tabControllers.current.set(tab.id, controller);
    updateTab(tab.id, value => ({ ...value, loading: true, error: "" }));
    let offset: number | undefined;
    let content = "";
    let result: FileContentResponse | undefined;
    let requestPath = tab.path;
    try {
      do {
        result = await fileRequest<FileContentResponse>(contentUrl(sessionId, browseRoot, requestPath, offset), controller.signal);
        requestPath = result.path;
        if (result.binary) {
          finishPreviewRead(tab.id, { path: result.path, size: result.size, nextOffset: null, binary: true, content: "" });
          return;
        }
        content += result.content ?? "";
        offset = result.nextOffset ?? undefined;
        const line = tabsRef.current.find(value => value.id === tab.id)?.line ?? tab.line;
        if (offset === undefined || !line || content.split("\n").length >= line) break;
      } while (!controller.signal.aborted);
      if (!controller.signal.aborted && result) finishPreviewRead(tab.id, {
        path: result.path, size: result.size, nextOffset: result.nextOffset, encoding: result.encoding, binary: false, content,
      });
    } catch (error) {
      // 目录无法按文件读取（子目录下的相对路径返回 404）：能列出内容就改为在文件树中展开。
      const status = error instanceof FilePanelRequestError ? error.status : 0;
      const directory = status === 400 || status === 404
        ? await fileRequest<FileListResponse>(listUrl(sessionId, browseRoot, requestPath), controller.signal).catch(() => undefined)
        : undefined;
      if (controller.signal.aborted) return;
      if (!directory) { updateTab(tab.id, value => ({ ...value, loading: false, error: fileError(error) })); return; }
      const remaining = tabsRef.current.filter(value => value.id !== tab.id);
      tabsRef.current = remaining;
      startedTabs.current.delete(tab.id);
      pendingLines.current.delete(tab.id);
      setTabs(value => value.filter(item => item.id !== tab.id));
      setActiveTabId(current => current === tab.id ? remaining.at(-1)?.id : current);
      setPendingDirectory(directory.path);
    } finally {
      controllers.current.delete(controller);
      if (tabControllers.current.get(tab.id) === controller) tabControllers.current.delete(tab.id);
    }
  }, [browseRoot, finishPreviewRead, sessionId, updateTab]);

  useEffect(() => {
    for (const tab of tabs) {
      if (tab.diffIndex === undefined && !startedTabs.current.has(tab.id)) {
        startedTabs.current.add(tab.id);
        void readPreview(tab);
      }
    }
  }, [readPreview, tabs]);

  const closeTab = useCallback((id: number) => {
    const current = tabsRef.current;
    const index = current.findIndex(tab => tab.id === id);
    if (index < 0) return;
    const wasActive = activeTabId === id;
    const remaining = current.filter(tab => tab.id !== id);
    setTabs(remaining);
    pendingLines.current.delete(id);
    pendingLineLoads.current.delete(id);
    tabControllers.current.get(id)?.abort();
    tabControllers.current.delete(id);
    startedTabs.current.delete(id);
    for (const [path, ownerId] of resolvedOwners.current) if (ownerId === id) resolvedOwners.current.delete(path);
    if (wasActive) {
      const next = remaining[index] ?? remaining[index - 1];
      activateTab(next?.id);
      requestAnimationFrame(() => next
        ? tabRefs.current.get(next.id)?.focus({ preventScroll: true })
        : treeRefs.current.get(root?.path ?? treeRoot! ?? "")?.focus({ preventScroll: true }));
    } else requestAnimationFrame(() => {
      const active = tabsRef.current.find(tab => tab.id === activeTabId);
      if (active) tabRefs.current.get(active.id)?.focus({ preventScroll: true });
    });
    scrollPositions.current.delete(id);
    scrollPositions.current.delete(-id);
  }, [activeTabId, activateTab, browseRoot, root?.path]);

  const openPreview = useCallback((path: string, line?: number, diffIndex?: number) => {
    const owner = [...resolvedOwners.current].find(([resolvedPath]) => samePath(resolvedPath, path))?.[1];
    const existing = tabsRef.current.find(tab => tab.id === owner || samePath(tab.path, path) || samePath(tab.resolvedPath, path) || samePath(tab.data?.path, path));
    if (existing) {
      if (line && line > 0) pendingLines.current.set(existing.id, { serial: existing.serial, line });
      updateTab(existing.id, tab => ({ ...tab, diffIndex, ...(line && line > 0 ? { line, markdownSource: markdownPath(tab.resolvedPath ?? tab.path) } : {}) }));
      activateTab(existing.id);
      requestAnimationFrame(() => previewPane.current?.focus({ preventScroll: true }));
      return;
    }
    const id = ++serial.current;
    const next: PreviewTab = {
      id, path, diffIndex, ...(line && line > 0 ? { line } : {}), serial: id, loading: false, error: "",
      markdownSource: markdownPath(path) && Boolean(line && line > 0),
    };
    if (next.line) pendingLines.current.set(id, { serial: id, line: next.line });
    setTabs(value => [...value, next]);
    activateTab(id);
    requestAnimationFrame(() => previewPane.current?.focus({ preventScroll: true }));
  }, [activateTab, updateTab]);

  useEffect(() => {
    if (!request || !sessionId || request.sessionId !== sessionId || request.serial === handledRequest.current) return;
    handledRequest.current = request.serial;
    openPreview(request.path, request.line);
  }, [openPreview, request, sessionId]);

  useLayoutEffect(() => {
    if (!preview || !previewData) return;
    const target = pendingLines.current.get(preview.id);
    const container = previewScroll.current;
    if (!container) return;
    if (target?.serial === preview.serial) {
      const lines = previewData.content.split("\n");
      if (lines.length < target.line && previewData.nextOffset !== null) {
        if (!pendingLineLoads.current.has(preview.id)) {
          pendingLineLoads.current.add(preview.id);
          tabControllers.current.get(preview.id)?.abort();
          const controller = new AbortController();
          controllers.current.add(controller);
          tabControllers.current.set(preview.id, controller);
          updateTab(preview.id, tab => ({ ...tab, loading: true }));
          void fileRequest<FileContentResponse>(contentUrl(sessionId, browseRoot, previewData.path, previewData.nextOffset), controller.signal)
            .then(page => {
              if (controller.signal.aborted || !tabsRef.current.some(tab => tab.id === preview.id)) return;
              updateTab(preview.id, tab => tab.data && !tab.data.binary
                ? { ...tab, loading: false, data: { ...tab.data, path: page.path, size: page.size, nextOffset: page.nextOffset, content: tab.data.content + (page.content ?? "") } }
                : { ...tab, loading: false });
            })
            .catch(error => {
              if (!controller.signal.aborted) {
                pendingLines.current.delete(preview.id);
                updateTab(preview.id, tab => ({ ...tab, loading: false, error: fileError(error) }));
              }
            })
            .finally(() => {
              pendingLineLoads.current.delete(preview.id);
              controllers.current.delete(controller);
              if (tabControllers.current.get(preview.id) === controller) tabControllers.current.delete(preview.id);
            });
        }
        return;
      }
      pendingLines.current.delete(preview.id);
      const row = container.querySelector<HTMLElement>(`[data-file-line="${target.line}"]`);
      if (row) {
        const top = row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
        container.scrollTop = Math.max(0, top - container.clientHeight / 2 + row.clientHeight / 2);
        scrollPositions.current.set(preview.id, container.scrollTop);
        return;
      }
    }
    container.scrollTop = scrollPositions.current.get(Number(container.dataset.scrollKey)) ?? 0;
  },[browseRoot, preview, previewData, sessionId, updateTab]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (dragAbort.current) { dragAbort.current(); return; }
      if (preview) {
        closeTab(preview.id);
      } else onClose();
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [closeTab, onClose, preview]);

  const toggleDirectory = (entry: FileEntry) => {
    const next = new Set(expanded);
    if (next.has(entry.path)) next.delete(entry.path);
    else {
      next.add(entry.path);
      if (!lists[entry.path]) void loadDirectory(entry.path);
    }
    setExpanded(next);
  };

  const focusTreeRow = (row?: HTMLElement | null) => {
    if (!row) return;
    const path = row.dataset.filePath ?? "";
    setActiveTreePath(path);
    for (const item of scroll.current?.querySelectorAll<HTMLElement>('[role="treeitem"][data-file-path]') ?? []) item.tabIndex = item === row ? 0 : -1;
    row.focus({ preventScroll: true });
    row.querySelector<HTMLElement>(":scope > .file-tree-item, :scope > .file-tree-root")?.scrollIntoView({ block: "nearest" });
  };

  const findLoadedEntry = (path: string): FileEntry | undefined => [root?.entries ?? [], ...Object.values(lists).map(list => list.entries)]
    .flat().find(entry => entry.path === path);

  const handleTreeKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const current = event.currentTarget;
    if (event.target !== current) return;
    if (["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End", "Enter", " "].includes(event.key)) event.stopPropagation();
    const treeRows = Array.from(scroll.current?.querySelectorAll<HTMLElement>('[role="treeitem"][data-file-path]') ?? []);
    const currentIndex = treeRows.indexOf(current);
    const moveTo = (index: number) => focusTreeRow(treeRows[Math.max(0, Math.min(treeRows.length - 1, index))]);
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const row = current.querySelector<HTMLElement>(":scope > .file-tree-root, :scope > .file-tree-item > .file-tree-row");
      if (row) row.click();
      else current.click();
    }
    else if (event.key === "ArrowDown") { event.preventDefault(); moveTo(currentIndex + 1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); moveTo(currentIndex - 1); }
    else if (event.key === "Home") { event.preventDefault(); moveTo(0); }
    else if (event.key === "End") { event.preventDefault(); moveTo(treeRows.length - 1); }
    else if (event.key === "ArrowRight" && current.getAttribute("aria-expanded") !== null) {
      event.preventDefault();
      if (current.getAttribute("aria-expanded") === "false") {
        if (current.classList.contains("file-tree-root-item")) {
          setRootOpen(true);
          if (!root) void loadDirectory(treeRoot === browseRoot ? undefined : treeRoot, true);
        } else {
          const entry = findLoadedEntry(current.dataset.filePath ?? "");
          if (entry) toggleDirectory(entry);
        }
      } else {
        const child = current.querySelector<HTMLElement>('[role="treeitem"][data-file-path]');
        if (child) focusTreeRow(child);
      }
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (current.getAttribute("aria-expanded") === "true") {
        if (current.classList.contains("file-tree-root-item")) setRootOpen(false);
        else {
          const entry = findLoadedEntry(current.dataset.filePath ?? "");
          if (entry) toggleDirectory(entry);
        }
      } else {
        const parent = current.parentElement?.closest<HTMLElement>('[role="treeitem"][data-file-path]')
          ?? scroll.current?.querySelector<HTMLElement>(".file-tree-root-item");
        focusTreeRow(parent);
      }
    }
  };

  const loadMore = async () => {
    if (!preview || !previewData || previewData.nextOffset === null) return;
    const controller = new AbortController();
    controllers.current.add(controller);
    tabControllers.current.set(preview.id, controller);
    updateTab(preview.id, value => ({ ...value, loading: true, error: "" }));
    try {
      const page = await fileRequest<FileContentResponse>(contentUrl(sessionId, browseRoot, previewData.path, previewData.nextOffset), controller.signal);
      if (!tabsRef.current.some(tab => tab.id === preview.id) || controller.signal.aborted) return;
      updateTab(preview.id, value => value.data && !value.data.binary
        ? { ...value, loading: false, data: { ...value.data, path: page.path, size: page.size, nextOffset: page.nextOffset, content: value.data.content + (page.content ?? "") } }
        : { ...value, loading: false });
    } catch (error) {
      if (!controller.signal.aborted) updateTab(preview.id, value => ({ ...value, loading: false, error: fileError(error) }));
    } finally {
      controllers.current.delete(controller);
      if (tabControllers.current.get(preview.id) === controller) tabControllers.current.delete(preview.id);
      if (!controller.signal.aborted) updateTab(preview.id, value => ({ ...value, loading: false }));
    }
  };

  const imageSrc = useMemo(() => {
    if (comparing || !previewData || !imagePath(previewData.path)) return "";
    const query = new URLSearchParams(sessionId ? { sessionId, path: previewData.path, panel: "1" } : { cwd: browseRoot ?? "", path: previewData.path });
    return `/api/files/image?${query}`;
  }, [browseRoot, comparing, previewData?.path, sessionId]);
  const image = useAttachmentSrc(imageSrc, Boolean(imageSrc && previewData));
  useEffect(() => { setImageReady(false); setImageFailed(false); setZoomed(false); }, [imageSrc]);
  useEffect(() => { if (image.failed) setImageFailed(true); }, [image.failed]);

  const performAction = async (action: "open" | "reveal"): Promise<FileOpenResult | undefined> => {
    if (!preview) return;
    const tabId = preview.id;
    setOpening(true);
    setOpenError("");
    setActionStatus("");
    try {
      if (!sessionId) return undefined;
      const result = await requestFileAction(sessionId, previewData?.path ?? preview.path, action);
      if (activeTabIdRef.current === tabId) setActionStatus(result.openedWith === "text-editor" ? text.fileEditorSuccess : result.action === "reveal" ? text.fileRevealSuccess : text.fileOpenSuccess);
      return result;
    } catch (error) {
      if (activeTabIdRef.current === tabId) setOpenError(action === "open" && error instanceof FilePanelRequestError && error.status >= 500 ? text.fileOpenFailed : fileError(error));
    }
    finally { if (activeTabIdRef.current === tabId) setOpening(false); }
  };

  const copyPath = async () => {
    if (!preview) return;
    const tabId = preview.id;
    const status = await copyText(previewData?.path ?? preview.path) ? text.fileCopied : text.copyFailed;
    if (activeTabIdRef.current !== tabId) return;
    setCopyStatus(status);
    window.setTimeout(() => { if (activeTabIdRef.current === tabId) setCopyStatus(""); }, 1800);
  };

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const separator = event.currentTarget;
    const initial = panelWidth;
    const start = event.clientX;
    // 停靠在左侧时拖拽方向和方向键都相反。
    const direction = side === "left" ? -1 : 1;
    separator.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent) => setPanelWidth(initial + (start - next.clientX) * direction);
    const finish = () => {
      savePanelWidth(widthRef.current);
      separator.removeEventListener("pointermove", move);
      separator.removeEventListener("lostpointercapture", finish);
    };
    separator.addEventListener("pointermove", move);
    separator.addEventListener("lostpointercapture", finish);
  };

  const beginTreeResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const separator = event.currentTarget;
    const panelElement = panel.current;
    if (!panelElement) return;
    const initial = treePaneWidthRef.current;
    const start = event.clientX;
    const bounds = () => ({ min: 200, max: Math.max(200, panelElement.clientWidth - minPreviewWidth) });
    const move = (next: PointerEvent) => {
      const limit = bounds();
      const value = Math.max(limit.min, Math.min(limit.max, initial + next.clientX - start));
      treePaneWidthRef.current = value;
      setPreferredTreePaneWidth(value);
    };
    const finish = () => {
      try { localStorage.setItem("hub.filePanelTreePaneWidth", String(Math.round(treePaneWidthRef.current))); } catch { /* 宽度持久化是可选的。 */ }
      separator.removeEventListener("pointermove", move);
      separator.removeEventListener("lostpointercapture", finish);
    };
    separator.setPointerCapture(event.pointerId);
    separator.addEventListener("pointermove", move);
    separator.addEventListener("lostpointercapture", finish);
  };

  const toggleSide = () => {
    const next: FilePanelSide = side === "left" ? "right" : "left";
    setSide(next);
    saveSide(next);
  };

  // 拖动标题栏预览目标停靠侧；松开时按落点在 .session-view 的左半还是右半决定停靠侧。
  const beginMove = (event: ReactPointerEvent<HTMLElement>) => {
    const header = event.currentTarget;
    // 全屏覆盖时面板是绝对定位，没有可停靠的侧边。
    if (event.button !== 0 || (event.target as Element).closest("button") || !panel.current || getComputedStyle(panel.current).position === "absolute") return;
    const view = header.closest<HTMLElement>(".session-view");
    if (!view) return;
    const startX = event.clientX, startY = event.clientY;
    let active = false, cancelled = false;
    const target = (x: number): FilePanelSide => {
      const viewBox = view.getBoundingClientRect();
      const bounds = viewBox.width > 0 ? viewBox : { left: 0, right: window.innerWidth };
      return x < (bounds.left + bounds.right) / 2 ? "left" : "right";
    };
    const showDrop = (x: number) => {
      const bounds = view.getBoundingClientRect();
      setDrop({ side: target(x), rect: { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height } });
    };
    const cleanup = () => {
      dragAbort.current = undefined;
      setDrop(undefined);
      header.removeEventListener("pointermove", move);
      header.removeEventListener("pointerup", up);
      header.removeEventListener("pointercancel", cancel);
      header.removeEventListener("lostpointercapture", cancel);
      window.removeEventListener("keydown", key, true);
    };
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      try { header.releasePointerCapture(event.pointerId); } catch { /* 指针已释放。 */ }
      cleanup();
    };
    const up = (point: PointerEvent) => {
      if (cancelled) return;
      const moved = active;
      const next = target(point.clientX);
      cleanup();
      if (moved && next !== side) { setSide(next); saveSide(next); }
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    const move = (point: PointerEvent) => {
      if (cancelled) return;
      if (!active) {
        if (Math.hypot(point.clientX - startX, point.clientY - startY) < 6) return;
        active = true;
      }
      showDrop(point.clientX);
    };
    dragAbort.current = cancel;
    header.setPointerCapture(event.pointerId);
    header.addEventListener("pointermove", move);
    header.addEventListener("pointerup", up);
    header.addEventListener("pointercancel", cancel);
    header.addEventListener("lostpointercapture", cancel);
    window.addEventListener("keydown", key, true);
  };

  const treeItems = (entries: FilteredFileEntry[], depth = 0): ReactNode => entries.map(entry => {
      const isDirectory = entry.kind === "directory";
      const isExpanded = expanded.has(entry.path) || Boolean(normalizedFilter && entry.visibleChildren.length);
      const result = lists[entry.path];
      return <li key={entry.path} ref={element => { if (element) treeRefs.current.set(entry.path, element); else treeRefs.current.delete(entry.path); }}
        className={`file-tree-entry${isDirectory ? " is-directory" : ""}${isDirectory && noisyDirectories.has(entry.name.toLowerCase()) ? " is-muted" : ""}`} role="treeitem" aria-label={entry.name}
        data-file-path={entry.path} tabIndex={activeTreePath === entry.path ? 0 : -1} aria-level={depth + 2}
        onFocus={event => { if ((event.target as Element).closest('[role="treeitem"]') === event.currentTarget) setActiveTreePath(entry.path); }}
        aria-selected={isDirectory ? undefined : samePath(previewPath, entry.path)}
        aria-expanded={isDirectory ? isExpanded : undefined} onKeyDown={handleTreeKeyDown} onClick={event => {
          if ((event.target as Element).closest('[role="treeitem"]') !== event.currentTarget) return;
          if ((event.target as Element).closest(".file-open-default")) return;
          setActiveTreePath(entry.path);
          if (isDirectory) toggleDirectory(entry);
          else openPreview(entry.path);
        }}>
        <div className={`file-tree-item${!isDirectory ? " has-default-open" : ""}`}>
          <div className={`file-tree-row${samePath(previewPath, entry.path) ? " is-selected" : ""}`} title={entry.size === null ? entry.path : `${entry.path} · ${formatSize(entry.size)}`}>
            {isDirectory ? <Icon name={isExpanded ? "chevronDown" : "chevronRight"} size={13} /> : <span className="file-tree-spacer" />}
            {isDirectory ? <Icon name="folder" size={14} /> : <FileTypeIcon name={entry.name} />}<span className="file-tree-name">{entry.name}</span>
            {!isDirectory && entry.size !== null ? <span className="file-tree-size">{formatSize(entry.size)}</span> : null}
          </div>
          {!isDirectory ? <>
            <FileOpenButton path={entry.path} openAllowed={openAllowed} onOpenDefaultFile={onOpenDefaultFile} className="file-tree-open" />
            <FileActions path={entry.path} name={entry.name} sessionId={sessionId}>{null}</FileActions>
          </> : null}
        </div>
        {isDirectory && isExpanded ? <ul className="file-tree-children" role="group">
          {loadingDirs[entry.path] && !result ? <li className="file-tree-note" role="none"><span role="status">{text.loading}</span></li> : null}
          {listErrors[entry.path] ? <li className="inline-error file-tree-error" role="none"><span role="alert">{listErrors[entry.path]}</span></li> : null}
          {treeItems(entry.visibleChildren, depth + 1)}
          {result?.truncated ? <li className="file-tree-note" role="none">{text.fileTruncated}</li> : null}
        </ul> : null}
      </li>;
    });

  const isMarkdown = Boolean(!comparing && previewData && markdownPath(previewData.path));
  const toggleDiff = (diffIndex?: number) => {
    if (preview) updateTab(preview.id, tab => ({ ...tab, diffIndex }));
  };
  const fileStyle = { "--file-panel-width": `${panelWidth}px`, "--file-tree-width": `${treePaneWidth}px` } as CSSProperties;
  return <>
  <aside ref={panel} id="session-file-panel" className="file-panel" data-side={side} data-view={comparing ? "diff" : undefined} data-expanded={diffExpanded || undefined} style={fileStyle} aria-label={text.files}>
    <div ref={resize} className="file-panel-resize" role="separator" aria-orientation="vertical" aria-valuemin={360} aria-valuemax={panelMaxWidth} aria-valuenow={panelWidth}
      aria-label={text.resizeFilePanel} tabIndex={0} onPointerDown={beginResize}
      onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const grow = event.key === (side === "left" ? "ArrowRight" : "ArrowLeft");
        const next = event.key === "Home" ? 360 : event.key === "End" ? panelMaxWidth : Math.max(360, Math.min(panelMaxWidth, widthRef.current + (grow ? 10 : -10)));
        setPanelWidth(next);
        savePanelWidth(next);
      }} />
    <div className="file-panel-grip" aria-hidden="true" title={text.fileMoveHint} onPointerDown={beginMove} />
    <header className="file-panel-header">
      <div className="file-panel-heading">
        <h2>{text.files}</h2>
        {browseRoot ? <PathLevels path={showChanges ? browseRoot : treeRoot!} restricted={!sessionId} onSelect={openLevel} />
          : <span className="file-panel-root">{text.fileNoWorkingDirectory}</span>}
      </div>
      {!showChanges && browseRoot && !samePath(treeRoot!, browseRoot) ? <button type="button" className="header-icon-button file-panel-home" aria-label={text.fileBackToWorkingDirectory}
        title={`${text.fileBackToWorkingDirectory}\n${browseRoot}`} onClick={() => openLevel(browseRoot)}><Icon name="folder" size={15} /></button> : null}
      <button type="button" className="file-panel-mobile-back" onClick={onClose}><Icon name="arrowLeft" size={15} />{text.fileBackToConversation}</button>
      <button type="button" className="header-icon-button file-panel-side" aria-label={side === "left" ? text.fileDockRight : text.fileDockLeft}
        title={side === "left" ? text.fileDockRight : text.fileDockLeft} onClick={toggleSide}>
        <Icon name="sidebar" size={15} style={{ transform: side === "left" ? undefined : "scaleX(-1)" }} />
      </button>
      <button type="button" className="header-icon-button file-panel-close" aria-label={text.closeFiles} title={text.closeFiles} onClick={onClose}><Icon name="x" size={15} /></button>
    </header>
    {!browseRoot ? <p className="inline-error file-panel-error" role="alert">{text.fileNoWorkingDirectory}</p> : <div className={`file-panel-workspace${preview ? " has-preview" : ""}`}>
      <section className="file-tree-pane" aria-label={text.files}>
        <div className="file-tree-modes">
          <button type="button" aria-pressed={!showChanges} onClick={() => setShowChanges(false)}>{text.fileTree}</button>
          <button type="button" aria-pressed={showChanges} onClick={() => setShowChanges(true)}>{text.fileChanges}</button>
        </div>
        {showChanges ? <FileChanges sessionId={sessionId} changes={changes} selected={path => samePath(previewPath, path)}
          onOpen={file => openPreview(file.path, undefined, 0)} onRefresh={refreshChanges} /> : <>
        <div className="file-tree-filter">
          <div className="file-tree-filter-input">
            <Icon name="filter" size={13} />
            <label className="sr-only" htmlFor="file-panel-filter">{text.fileFilterLoaded}</label>
            <input id="file-panel-filter" type="search" value={filterQuery} title={text.fileFilterLoadedHint} placeholder={text.fileFilterLoaded}
              onChange={event => { setFilterQuery(event.target.value); setActiveTreePath(root?.path ?? treeRoot!); }}
              onKeyDown={event => {
                if (event.key === "Escape" && filterQuery) { event.preventDefault(); event.stopPropagation(); setFilterQuery(""); return; }
                if (!results?.entries.length) return;
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  const next = Math.max(0, Math.min(results.entries.length - 1, searchIndex + (event.key === "ArrowDown" ? 1 : -1)));
                  setSearchIndex(next);
                  document.getElementById(`file-search-result-${next}`)?.scrollIntoView({ block: "nearest" });
                } else if (event.key === "Enter") { event.preventDefault(); const entry = results.entries[searchIndex]; if (entry) openSearchResult(entry); }
              }} />
            {filterQuery ? <button type="button" aria-label={text.clearSearch} title={text.clearSearch} onClick={() => { setFilterQuery(""); setActiveTreePath(root?.path ?? treeRoot!); }}><Icon name="x" size={13} /></button> : null}
          </div>
          <button type="button" className="header-icon-button" aria-label={text.fileRefresh} title={text.fileRefresh} onClick={refreshTree}><Icon name="refresh" size={14} /></button>
          <button type="button" className="header-icon-button" aria-label={text.fileCollapseAll} title={text.fileCollapseAll} disabled={!expanded.size} onClick={() => setExpanded(new Set())}><Icon name="collapseAll" size={14} /></button>
          <button type="button" className="header-icon-button" aria-label={text.fileLocate} title={text.fileLocate} disabled={!previewPath || !root || deleted} onClick={() => void revealInTree(previewPath)}><Icon name="locate" size={14} /></button>
        </div>
        {normalizedFilter && searchUnsupported ? <p className="file-tree-state" role="status">{text.fileSearchLoadedOnly}</p> : null}
        {results ? <div className="file-search-results" role="listbox" aria-label={text.fileSearchResults}>
          {results.entries.map((entry, index) => {
            const directory = relativeDirectory(entry.path, root?.path ?? treeRoot!).replaceAll("\\", "/");
            const row = <button type="button" key={entry.path} id={`file-search-result-${index}`} role="option" aria-selected={index === searchIndex} aria-label={entry.name}
              className="file-search-result" title={entry.path} onClick={() => { setSearchIndex(index); openSearchResult(entry); }}>
              {entry.kind === "directory" ? <Icon name="folder" size={14} /> : <FileTypeIcon name={entry.name} />}
              <span className="file-search-name"><Highlighted value={entry.name} query={normalizedFilter} /></span>
              <span className="file-search-directory">{directory}</span>
            </button>;
            return entry.kind === "directory" ? row : <FileActions key={entry.path} path={entry.path} name={entry.name} sessionId={sessionId}>{row}</FileActions>;
          })}
          {!results.entries.length ? <p className="file-tree-state" role="status">{text.fileNoFilterMatches}</p> : null}
          {results.truncated ? <p className="file-tree-state" role="status">{text.fileSearchTruncated}</p> : null}
        </div> : null}
        <div className="file-panel-tree" hidden={Boolean(results)} ref={scroll} role="tree" aria-label={text.files}>
          <div className="file-tree-root-item" ref={element => { if (element && browseRoot) treeRefs.current.set(root?.path ?? treeRoot!, element); }}
            data-file-path={root?.path ?? treeRoot!} tabIndex={activeTreePath === (root?.path ?? treeRoot!) || !activeTreePath ? 0 : -1}
            onFocus={event => { if (event.target === event.currentTarget) setActiveTreePath(root?.path ?? treeRoot!); }}
            role="treeitem" aria-label={fileName(treeRoot!)} aria-level={1} aria-expanded={rootOpen} onKeyDown={handleTreeKeyDown} onClick={event => {
              if ((event.target as Element).closest('[role="treeitem"]') !== event.currentTarget) return;
              if (!(event.target as Element).closest(".file-tree-root")) return;
              setActiveTreePath(root?.path ?? treeRoot!);
              setRootOpen(value => !value);
              if (!root) void loadDirectory(treeRoot === browseRoot ? undefined : treeRoot, true);
            }}>
            <div className={`file-tree-row file-tree-root${rootOpen ? " is-open" : ""}`} title={treeRoot}>
              <Icon name={rootOpen ? "chevronDown" : "chevronRight"} size={13} /><Icon name="folder" size={14} /><span className="file-tree-name">{fileName(treeRoot!)}</span>
            </div>
            {rootOpen && root ? <ul className="file-tree-list" role="group">{treeItems(filteredEntries)}{root.truncated ? <li className="file-tree-note" role="none">{text.fileTruncated}</li> : null}</ul> : null}
          </div>
        </div>
        {rootOpen && loadingDirs[""] && !root ? <p className="file-tree-state" role="status">{text.loading}</p> : null}
        {rootOpen && listErrors[""] ? <p className="inline-error file-tree-state" role="alert">{listErrors[""]}</p> : null}
        {!results && rootOpen && root && !filteredEntries.length ? <p className="file-tree-state" role="status">{normalizedFilter ? text.fileNoFilterMatches : text.fileDirectoryEmpty}</p> : null}
        </>}
      </section>
      {preview ? <div ref={treeResize} className="file-tree-resize" role="separator" aria-orientation="vertical"
        aria-valuemin={200} aria-valuemax={maxTreePaneWidth} aria-valuenow={treePaneWidth}
        aria-label={text.resizeFileTree} tabIndex={0} onPointerDown={beginTreeResize}
        onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === "Home" ? 200 : event.key === "End" ? maxTreePaneWidth
            : Math.max(200, Math.min(maxTreePaneWidth, treePaneWidthRef.current + (event.key === "ArrowRight" ? 10 : -10)));
          treePaneWidthRef.current = next;
          setPreferredTreePaneWidth(next);
          try { localStorage.setItem("hub.filePanelTreePaneWidth", String(next)); } catch { /* 宽度持久化是可选的。 */ }
        }} /> : null}
      <section ref={previewPane} tabIndex={-1} className={`file-preview${preview ? " is-active" : ""}`} aria-label={text.filePreview}>
        {preview ? <>
          <div className="file-preview-tabbar">
          <div className="file-preview-tabs" role="tablist" aria-label={text.filePreviewTabs}
            onWheel={event => { if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY; }}>
            {tabs.map(tab => {
              const label = fileName(tab.data?.path ?? tab.path);
              return <div key={tab.id} className={`file-preview-tab-item${tab.id === preview.id ? " is-active" : ""}`}
                onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
                onAuxClick={event => { if (event.button === 1) { event.preventDefault(); closeTab(tab.id); } }}>
                <button ref={element => { if (element) tabRefs.current.set(tab.id, element); else tabRefs.current.delete(tab.id); }}
                  type="button" className="file-preview-tab" role="tab" tabIndex={tab.id === preview.id ? 0 : -1}
                  id={`file-preview-tab-${tab.id}`} aria-selected={tab.id === preview.id} aria-controls="file-preview-content"
                  data-tab-id={tab.id} title={tab.data?.path ?? tab.path} onClick={() => activateTab(tab.id)} onKeyDown={event => {
                  if (!["ArrowLeft", "ArrowRight", "Home", "End", "Enter", " ", "Delete"].includes(event.key)) return;
                  if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activateTab(tab.id); return; }
                  if (event.key === "Delete") { event.preventDefault(); closeTab(tab.id); return; }
                  event.preventDefault();
                  const index = tabs.findIndex(value => value.id === tab.id);
                  const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
                    : (index + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
                  const next = tabs[nextIndex];
                  if (next) { activateTab(next.id); requestAnimationFrame(() => tabRefs.current.get(next.id)?.focus()); }
                }}><span className="file-preview-tab-label">{label}</span></button>
                <button type="button" className="file-preview-tab-close" aria-label={`${text.fileCloseTab}: ${label}`} title={text.fileCloseTab}
                  onClick={event => { event.stopPropagation(); closeTab(tab.id); }}><Icon name="x" size={12} /></button>
              </div>;
            })}
          </div>
          <button type="button" className="header-icon-button file-preview-close-all" aria-label={text.fileTreeOnly} title={text.fileTreeOnly} onClick={closeAllTabs}><Icon name="files" size={14} /></button>
          </div>
          <div id="file-preview-content" className="file-preview-tabpanel" role="tabpanel" aria-labelledby={`file-preview-tab-${preview.id}`}>
          <header className="file-preview-header">
            <button type="button" className="file-preview-back" onClick={() => showChanges ? activateTab(undefined) : closeTab(preview.id)}>
              <Icon name="arrowLeft" size={14} />{showChanges ? text.fileBackToChanges : text.fileBackToTree}
            </button>
            <FileActions key={previewPath} path={absolutePath(previewPath, browseRoot) ?? previewPath} name={fileName(previewPath)} sessionId={sessionId}>
              <div className="file-preview-path">
                <strong title={previewData?.path ?? preview.path}>{fileName(previewData?.path ?? preview.path)}</strong>
                {previewDirectory ? <CompactPath className="file-preview-relative" path={previewDirectory} title={previewPath} /> : null}
              </div>
            </FileActions>
            <div className="file-preview-actions">
              {comparing || (status && status !== "unchanged") ? <button type="button" className="header-icon-button file-preview-diff" aria-pressed={comparing}
                aria-label={deleted && comparing ? text.fileChangeStatuses.deleted : comparing ? text.fileDiffHide : text.fileDiffShow} title={deleted ? text.fileChangeStatuses.deleted : comparing ? text.fileDiffHide : text.fileDiffShow}
                disabled={comparing && deleted} onClick={() => toggleDiff(comparing ? undefined : 0)}><Icon name="fileDiff" size={16} /></button> : null}
              {isMarkdown ? <button type="button" className="file-markdown-toggle" aria-label={preview.markdownSource ? text.fileRenderMarkdown : text.fileViewSource}
                title={preview.markdownSource ? text.fileRenderMarkdown : text.fileViewSource}
                onClick={() => { updateTab(preview.id, tab => ({ ...tab, markdownSource: !tab.markdownSource })); if (!preview.markdownSource && preview.line) pendingLines.current.set(preview.id, { serial: preview.serial, line: preview.line }); }}>
                {preview.markdownSource ? text.fileRenderMarkdown : text.fileViewSource}
              </button> : null}
              <button type="button" className={`header-icon-button file-preview-wrap${wrapLines ? " is-active" : ""}`} aria-label={wrapLines ? text.fileShowUnwrapped : text.fileShowWrapped} title={text.fileWrapLines}
                aria-pressed={wrapLines} onClick={toggleWrapLines}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M3 6h18M3 12h15a3 3 0 0 1 0 6h-4m3-3-3 3 3 3M3 18h4" /></svg></button>
              <button type="button" className="header-icon-button" aria-label={text.fileCopyPath} title={text.fileCopyPath} onClick={() => void copyPath()}><Icon name="copy" size={14} /></button>
              {openAllowed && !deleted ? <>
                <button type="button" className="header-icon-button" disabled={opening} aria-label={text.fileOpen} title={text.fileOpen} onClick={() => void performAction("open")}><Icon name="externalOpen" size={14} /></button>
                <button type="button" className="header-icon-button" disabled={opening} aria-label={text.fileReveal} title={text.fileReveal} onClick={() => void performAction("reveal")}><Icon name="folder" size={14} /></button>
              </> : null}
            </div>
          </header>
          {openError ? <p className="inline-error file-panel-action-error" role="alert">{openError}</p> : null}
          {actionStatus ? <p className="file-panel-action-status" role="status">{actionStatus}</p> : null}
          {copyStatus ? <p className="file-panel-action-status" role="status">{copyStatus}</p> : null}
          {preview.diffIndex !== undefined ? <FileDiff key={preview.id} path={previewPath} comparison={comparison} wrap={wrapLines}
            initialChange={preview.diffIndex} expanded={diffExpanded} onToggleExpanded={() => setExpandDiff(!diffExpanded)} /> : <>
          {previewLoading && !previewData ? <p className="file-preview-state" role="status">{text.loading}</p> : null}
          {previewError ? <p className="inline-error file-preview-state" role="alert">{previewError}</p> : null}
          {previewData?.binary && !imageReady && imageSrc && !imageFailed ? <p className="file-preview-state" role="status">{text.loading}</p> : null}
          {previewData?.binary && (!imageSrc || imageFailed) ? <div className="file-binary-card">
            <strong>{fileName(previewData.path)}</strong>
            <span className="file-binary-size">{formatSize(previewData.size)}</span>
            <p>{imageFailed ? text.fileBinary : text.fileExternalPreview}</p>
            {openAllowed ? <button type="button" className="file-open-prominent" disabled={opening} onClick={() => void performAction("open")}><Icon name="externalOpen" size={15} />{text.fileOpen}</button> : null}
          </div> : null}
          {imageSrc && previewData && !imageFailed ? <div className={`file-image-preview${imageReady ? " is-ready" : ""}`}><button type="button" className="file-image-zoom" aria-label={text.fileEnlargeImage} title={text.fileEnlargeImage} onClick={() => setZoomed(true)}>
            <img src={image.url} alt={fileName(previewData.path)} onLoad={() => setImageReady(true)} onError={() => setImageFailed(true)} /></button></div> : null}
          {zoomed && imageSrc && previewData ? <ImageViewer images={[{ src: imageSrc, alt: fileName(previewData.path) }]} initial={0} onClose={() => setZoomed(false)} /> : null}
          {previewData && !previewData.binary && !imageReady ? isMarkdown && !preview.markdownSource
            ? <div key={-preview.id} data-scroll-key={-preview.id} className="file-markdown-preview" ref={previewScroll} onScroll={event => { scrollPositions.current.set(-preview.id, event.currentTarget.scrollTop); }}><FileLinkContext.Provider value={{ sessionId, cwd: browseRoot }}><Markdown value={previewData.content} onOpenFile={openPreview} /></FileLinkContext.Provider></div>
            : <div key={preview.id} data-scroll-key={preview.id} className="file-preview-scroll" ref={previewScroll} onScroll={event => { scrollPositions.current.set(preview.id, event.currentTarget.scrollTop); }}>
              <FileSource sessionId={sessionId} absolute={absolutePath(previewData.path, browseRoot)} path={previewData.path} content={previewData.content} target={preview.line} complete={previewData.nextOffset === null}
                hunks={comparison.diff?.hunks} wrap={wrapLines} onOpenDiff={toggleDiff} />
            </div> : null}
          {previewData && !previewData.binary && previewData.nextOffset !== null ? <div className="file-preview-more"><p role="status">{text.fileContentTruncated}</p><button type="button" className="file-load-more" disabled={previewLoading} onClick={() => void loadMore()}>{previewLoading ? text.loading : text.fileLoadMore}</button></div> : null}
          {!previewLoading && !previewError && previewData && !previewData.binary && !previewData.content && previewData.nextOffset === null ? <p className="file-preview-state">{text.fileEmpty}</p> : null}
          </>}
          </div>
        </> : <div className="file-preview-empty"><Icon name="file" size={20} /><p>{text.filePreviewChooseFile}</p></div>}
      </section>
    </div>}
  </aside>
  {drop ? createPortal(<div className={`file-panel-drop is-${drop.side}`} data-side={drop.side} aria-hidden="true"
    style={{ left: drop.rect.left, top: drop.rect.top, width: drop.rect.width, height: drop.rect.height }} />, document.body) : null}
  </>;
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
