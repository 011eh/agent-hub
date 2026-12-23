import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { authHeaders } from "./data";
import { copyText } from "./clipboard";
import { Icon } from "./icons";
import { text } from "./strings";
import { useAttachmentSrc } from "./MessageAttachments";
import "./filePanel.css";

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
interface FilteredFileEntry extends FileEntry { visibleChildren: FilteredFileEntry[] }

class FilePanelRequestError extends Error {
  constructor(readonly status: number) { super(text.fileRequestFailed); }
}

async function fileRequest<T>(url: string, signal?: AbortSignal, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    signal,
    method: body === undefined ? "GET" : "POST",
    headers: { ...authHeaders(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new FilePanelRequestError(response.status);
  }
  return response.json() as Promise<T>;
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
      }}><Icon name="externalOpen" size={14} /></button> : null}
    {feedback ? <span className={feedback.error ? "file-open-feedback inline-error" : "file-open-feedback file-panel-action-status"} role={feedback.error ? "alert" : "status"}>{feedback.text}</span> : null}
  </span>;
}

function fileError(error: unknown): string {
  if (!(error instanceof FilePanelRequestError)) return text.fileRequestFailed;
  if (error.status === 401) return text.fileUnauthorized;
  if (error.status === 403) return text.fileUnreadable;
  if (error.status === 404) return text.fileMissing;
  if (error.status === 501) return text.filePeerUnsupported;
  if (error.status === 400) return text.fileInvalidPath;
  return text.fileRequestFailed;
}

function listUrl(sessionId: string, path?: string): string {
  const query = new URLSearchParams();
  if (path !== undefined) query.set("path", path);
  return `/api/sessions/${encodeURIComponent(sessionId)}/files/list${query.size ? `?${query}` : ""}`;
}

function contentUrl(sessionId: string, path: string, offset?: number): string {
  const query = new URLSearchParams({ path });
  if (offset !== undefined) query.set("offset", String(offset));
  return `/api/sessions/${encodeURIComponent(sessionId)}/files/content?${query}`;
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

function defaultFilePanelWidth(): number {
  const available = typeof window === "undefined"
    ? 960
    : document.querySelector<HTMLElement>(".session-view")?.clientWidth || window.innerWidth;
  return Math.max(360, Math.min(960, available - 480));
}

export function parseFileReference(value: string): { path: string; line?: number } | undefined {
  const source = value.trim();
  if (!source || /^(?:https?:|mailto:)/i.test(source)) return undefined;
  const lineMatch = /:(\d+)$/.exec(source);
  const line = lineMatch ? Number(lineMatch[1]) : undefined;
  const path = lineMatch ? source.slice(0, lineMatch.index) : source;
  const absolute = /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(path);
  const relativeFile = /(?:^|[\\/])[^\\/]+\.[a-z0-9][\w.-]*$/i.test(path) && !/\s/.test(path);
  if (!absolute && !relativeFile) return undefined;
  return { path, ...(line && line > 0 ? { line } : {}) };
}

export function FilePanel({ sessionId, cwd, request, openAllowed, onOpenDefaultFile, onClose }: {
  sessionId: string;
  cwd?: string;
  request?: FileOpenRequest;
  openAllowed: boolean;
  onOpenDefaultFile: (path: string) => Promise<FileOpenResult>;
  onClose: () => void;
}) {
  const [root, setRoot] = useState<FileListResponse>();
  const [lists, setLists] = useState<Record<string, FileListResponse>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [listErrors, setListErrors] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [preview, setPreview] = useState<{ path: string; line?: number; serial: number }>();
  const [previewData, setPreviewData] = useState<PreviewData>();
  const [previewLoading, setPreviewLoading] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [wrapLines, setWrapLines] = useState(false);
  const [activeTreePath, setActiveTreePath] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [openError, setOpenError] = useState("");
  const [actionStatus, setActionStatus] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [opening, setOpening] = useState(false);
  const [imageReady, setImageReady] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const [preferredWidth, setPreferredWidth] = useState<number | undefined>(() => {
    try { const saved = Number(localStorage.getItem("hub.filePanelWidth")); return Number.isFinite(saved) && saved > 0 ? Math.max(360, Math.min(960, saved)) : undefined; }
    catch { return undefined; }
  });
  const [widthLimit, setWidthLimit] = useState(defaultFilePanelWidth);
  const panelWidth = Math.min(preferredWidth ?? widthLimit, widthLimit);
  const setPanelWidth = (width: number) => setPreferredWidth(Math.max(360, Math.min(widthLimit, width)));
  const resize = useRef<HTMLDivElement>(null);
  const widthRef = useRef(panelWidth);
  widthRef.current = panelWidth;
  const scroll = useRef<HTMLDivElement>(null);
  const previewScroll = useRef<HTMLDivElement>(null);
  const previewPane = useRef<HTMLElement>(null);
  const previewBack = useRef<HTMLButtonElement>(null);
  const treeRefs = useRef(new Map<string, HTMLElement>());
  const controllers = useRef(new Set<AbortController>());
  const serial = useRef(0);
  const handledRequest = useRef(0);
  const pendingLine = useRef<{ serial: number; line: number } | undefined>(undefined);
  const [rootOpen, setRootOpen] = useState(true);

  useLayoutEffect(() => {
    const view = resize.current?.closest<HTMLElement>(".session-view");
    if (!view) return;
    const update = () => setWidthLimit(Math.max(360, Math.min(960, view.clientWidth - 480)));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(view);
    return () => observer.disconnect();
  }, []);

  const normalizedFilter = filterQuery.trim().toLocaleLowerCase();
  const previewPath = previewData?.path ?? preview?.path ?? "";
  const previewDirectory = preview && cwd ? relativeDirectory(previewPath, cwd) : "";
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
    const key = path ?? "";
    const controller = new AbortController();
    controllers.current.add(controller);
    setLoadingDirs(value => ({ ...value, [key]: true }));
    setListErrors(value => { const next = { ...value }; delete next[key]; return next; });
    try {
      const result = await fileRequest<FileListResponse>(listUrl(sessionId, path), controller.signal);
      if (isRoot) setRoot(result);
      else setLists(value => ({ ...value, [key]: result }));
    } catch (error) {
      if (!controller.signal.aborted) setListErrors(value => ({ ...value, [key]: fileError(error) }));
    } finally {
      controllers.current.delete(controller);
      if (!controller.signal.aborted) setLoadingDirs(value => ({ ...value, [key]: false }));
    }
  }, [sessionId]);

  useEffect(() => {
    if (!cwd) return;
    void loadDirectory(undefined, true);
    return () => { for (const controller of controllers.current) controller.abort(); controllers.current.clear(); };
  }, [cwd, loadDirectory]);

  const openPreview = useCallback((path: string, line?: number) => {
    const next = { path, ...(line && line > 0 ? { line } : {}), serial: ++serial.current };
    setPreview(next);
    setPreviewData(undefined);
    setPreviewError("");
    setOpenError("");
    setActionStatus("");
    if (next.line) pendingLine.current = { serial: next.serial, line: next.line };
    requestAnimationFrame(() => previewPane.current?.focus({ preventScroll: true }));
  }, []);

  useEffect(() => {
    if (!request || request.sessionId !== sessionId || request.serial === handledRequest.current) return;
    handledRequest.current = request.serial;
    openPreview(request.path, request.line);
  }, [openPreview, request, sessionId]);

  useEffect(() => {
    if (!preview) return;
    const controller = new AbortController();
    controllers.current.add(controller);
    setPreviewData(undefined);
    setPreviewError("");
    setPreviewLoading(true);
    async function read() {
      let offset: number | undefined;
      let content = "";
      let result: FileContentResponse | undefined;
      try {
        do {
          result = await fileRequest<FileContentResponse>(contentUrl(sessionId, preview!.path, offset), controller.signal);
          if (result.binary) {
            setPreviewData({ path: result.path, size: result.size, nextOffset: null, binary: true, content: "" });
            return;
          }
          content += result.content ?? "";
          offset = result.nextOffset ?? undefined;
          if (offset === undefined || !preview!.line || content.split("\n").length >= preview!.line) break;
        } while (!controller.signal.aborted);
        if (!controller.signal.aborted && result) setPreviewData({ path: result.path, size: result.size, nextOffset: result.nextOffset, encoding: result.encoding, binary: false, content });
      } catch (error) {
        if (!controller.signal.aborted) setPreviewError(fileError(error));
      } finally {
        controllers.current.delete(controller);
        if (!controller.signal.aborted) setPreviewLoading(false);
      }
    }
    void read();
    return () => { controller.abort(); controllers.current.delete(controller); };
  }, [preview?.serial, sessionId]);

  useLayoutEffect(() => {
    if (!preview || !previewData) return;
    const target = pendingLine.current;
    if (!target || target.serial !== preview.serial) return;
    const lines = previewData.content.split("\n");
    if (lines.length < target.line && previewData.nextOffset !== null) return;
    pendingLine.current = undefined;
    const row = previewScroll.current?.querySelector<HTMLElement>(`[data-file-line="${target.line}"]`);
    const container = previewScroll.current;
    if (!row || !container) return;
    const top = row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    container.scrollTop = Math.max(0, top - container.clientHeight / 2 + row.clientHeight / 2);
  }, [preview, previewData]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (preview) {
        pendingLine.current = undefined;
        setPreview(undefined);
        requestAnimationFrame(() => treeRefs.current.get(root?.path ?? cwd ?? "")?.focus({ preventScroll: true }));
      } else onClose();
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [cwd, onClose, preview, root?.path]);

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
          if (!root) void loadDirectory(undefined, true);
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
    setPreviewLoading(true);
    setPreviewError("");
    try {
      const page = await fileRequest<FileContentResponse>(contentUrl(sessionId, preview.path, previewData.nextOffset), controller.signal);
      if (preview.serial !== serial.current || controller.signal.aborted) return;
      setPreviewData(value => value && !value.binary ? { ...value, nextOffset: page.nextOffset, content: value.content + (page.content ?? "") } : value);
    } catch (error) {
      if (!controller.signal.aborted) setPreviewError(fileError(error));
    } finally {
      controllers.current.delete(controller);
      if (!controller.signal.aborted) setPreviewLoading(false);
    }
  };

  const imageSrc = useMemo(() => {
    if (!previewData || !imagePath(previewData.path)) return "";
    const query = new URLSearchParams({ sessionId, path: previewData.path });
    return `/api/files/image?${query}`;
  }, [previewData?.path, sessionId]);
  const image = useAttachmentSrc(imageSrc, Boolean(imageSrc && previewData));
  useEffect(() => { setImageReady(false); setImageFailed(false); }, [imageSrc]);
  useEffect(() => { if (image.failed) setImageFailed(true); }, [image.failed]);

  const performAction = async (action: "open" | "reveal"): Promise<FileOpenResult | undefined> => {
    if (!preview) return;
    setOpening(true);
    setOpenError("");
    setActionStatus("");
    try {
      const result = await requestFileAction(sessionId, preview.path, action);
      setActionStatus(result.openedWith === "text-editor" ? text.fileEditorSuccess : result.action === "reveal" ? text.fileRevealSuccess : text.fileOpenSuccess);
      return result;
    } catch (error) { setOpenError(action === "open" && error instanceof FilePanelRequestError && error.status >= 500 ? text.fileOpenFailed : fileError(error)); }
    finally { setOpening(false); }
  };

  const copyPath = async () => {
    if (!preview) return;
    setCopyStatus(await copyText(preview.path) ? text.fileCopied : text.copyFailed);
    window.setTimeout(() => setCopyStatus(""), 1800);
  };

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const separator = event.currentTarget;
    const initial = panelWidth;
    const start = event.clientX;
    separator.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent) => setPanelWidth(Math.max(360, Math.min(960, initial + start - next.clientX)));
    const finish = () => {
      try { localStorage.setItem("hub.filePanelWidth", String(widthRef.current)); } catch { /* 宽度持久化是可选的。 */ }
      separator.removeEventListener("pointermove", move);
      separator.removeEventListener("lostpointercapture", finish);
    };
    separator.addEventListener("pointermove", move);
    separator.addEventListener("lostpointercapture", finish);
  };

  const treeItems = (entries: FilteredFileEntry[], depth = 0): ReactNode => entries.map(entry => {
      const isDirectory = entry.kind === "directory";
      const isExpanded = expanded.has(entry.path) || Boolean(normalizedFilter && entry.visibleChildren.length);
      const result = lists[entry.path];
      return <li key={entry.path} ref={element => { if (element) treeRefs.current.set(entry.path, element); else treeRefs.current.delete(entry.path); }}
        className={`file-tree-entry${isDirectory ? " is-directory" : ""}`} role="treeitem" aria-label={entry.name}
        data-file-path={entry.path} tabIndex={activeTreePath === entry.path ? 0 : -1} aria-level={depth + 2}
        onFocus={event => { if ((event.target as Element).closest('[role="treeitem"]') === event.currentTarget) setActiveTreePath(entry.path); }}
        aria-selected={isDirectory ? undefined : preview?.path === entry.path}
        aria-expanded={isDirectory ? isExpanded : undefined} onKeyDown={handleTreeKeyDown} onClick={event => {
          if ((event.target as Element).closest('[role="treeitem"]') !== event.currentTarget) return;
          if ((event.target as Element).closest(".file-open-default")) return;
          setActiveTreePath(entry.path);
          if (isDirectory) toggleDirectory(entry);
          else openPreview(entry.path);
        }}>
        <div className={`file-tree-item${!isDirectory ? " has-default-open" : ""}`}>
          <div className={`file-tree-row${preview?.path === entry.path ? " is-selected" : ""}`} title={entry.path}>
            {isDirectory ? <Icon name={isExpanded ? "chevronDown" : "chevronRight"} size={13} /> : <span className="file-tree-spacer" />}
            <Icon name={isDirectory ? "folder" : "file"} size={14} /><span className="file-tree-name">{entry.name}</span>
            {!isDirectory && entry.size !== null ? <span className="file-tree-size">{formatSize(entry.size)}</span> : null}
          </div>
          {!isDirectory ? <FileOpenButton path={entry.path} openAllowed={openAllowed} onOpenDefaultFile={onOpenDefaultFile} className="file-tree-open" /> : null}
        </div>
        {isDirectory && isExpanded ? <ul className="file-tree-children" role="group">
          {loadingDirs[entry.path] && !result ? <li className="file-tree-note" role="none"><span role="status">{text.loading}</span></li> : null}
          {listErrors[entry.path] ? <li className="inline-error file-tree-error" role="none"><span role="alert">{listErrors[entry.path]}</span></li> : null}
          {treeItems(entry.visibleChildren, depth + 1)}
          {result?.truncated ? <li className="file-tree-note" role="none">{text.fileTruncated}</li> : null}
        </ul> : null}
      </li>;
    });

  const lines = previewData?.content.split("\n") ?? [];
  const fileStyle = { "--file-panel-width": `${panelWidth}px` } as CSSProperties;
  return <aside id="session-file-panel" className="file-panel" style={fileStyle} aria-label={text.files}>
    <div ref={resize} className="file-panel-resize" role="separator" aria-orientation="vertical" aria-valuemin={360} aria-valuemax={widthLimit} aria-valuenow={panelWidth}
      aria-label={text.resizeFilePanel} tabIndex={0} onPointerDown={beginResize}
      onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "Home" ? 360 : event.key === "End" ? widthLimit : Math.max(360, Math.min(widthLimit, widthRef.current + (event.key === "ArrowLeft" ? 10 : -10)));
        setPanelWidth(next);
        try { localStorage.setItem("hub.filePanelWidth", String(next)); } catch { /* 宽度持久化是可选的。 */ }
      }} />
    <header className="file-panel-header">
      <div className="file-panel-heading">
        <h2>{text.files}</h2>
        <CompactPath className="file-panel-root" path={cwd ?? text.fileNoWorkingDirectory} />
      </div>
      <button type="button" className="file-panel-mobile-back" onClick={onClose}><Icon name="arrowLeft" size={15} />{text.fileBackToConversation}</button>
      <button type="button" className="header-icon-button file-panel-close" aria-label={text.closeFiles} title={text.closeFiles} onClick={onClose}><Icon name="x" size={15} /></button>
    </header>
    {!cwd ? <p className="inline-error file-panel-error" role="alert">{text.fileNoWorkingDirectory}</p> : <div className={`file-panel-workspace${preview ? " has-preview" : ""}`}>
      <section className="file-tree-pane" aria-label={text.files}>
        <div className="file-tree-filter">
          <div className="file-tree-filter-input">
            <Icon name="filter" size={13} />
            <label className="sr-only" htmlFor="file-panel-filter">{text.fileFilterLoaded}</label>
            <input id="file-panel-filter" type="search" value={filterQuery} title={text.fileFilterLoadedHint} placeholder={text.fileFilterLoaded}
              onChange={event => { setFilterQuery(event.target.value); setActiveTreePath(root?.path ?? cwd); }} />
            {filterQuery ? <button type="button" aria-label={text.clearSearch} title={text.clearSearch} onClick={() => { setFilterQuery(""); setActiveTreePath(root?.path ?? cwd); }}><Icon name="x" size={13} /></button> : null}
          </div>
        </div>
        <div className="file-panel-tree" ref={scroll} role="tree" aria-label={text.files}>
          <div className="file-tree-root-item" ref={element => { if (element && cwd) treeRefs.current.set(root?.path ?? cwd, element); }}
            data-file-path={root?.path ?? cwd} tabIndex={activeTreePath === (root?.path ?? cwd) || !activeTreePath ? 0 : -1}
            onFocus={event => { if (event.target === event.currentTarget) setActiveTreePath(root?.path ?? cwd); }}
            role="treeitem" aria-label={fileName(cwd)} aria-level={1} aria-expanded={rootOpen} onKeyDown={handleTreeKeyDown} onClick={event => {
              if ((event.target as Element).closest('[role="treeitem"]') !== event.currentTarget) return;
              if (!(event.target as Element).closest(".file-tree-root")) return;
              setActiveTreePath(root?.path ?? cwd);
              setRootOpen(value => !value);
              if (!root) void loadDirectory(undefined, true);
            }}>
            <div className={`file-tree-row file-tree-root${rootOpen ? " is-open" : ""}`} title={cwd}>
              <Icon name={rootOpen ? "chevronDown" : "chevronRight"} size={13} /><Icon name="folder" size={14} /><span className="file-tree-name">{fileName(cwd)}</span>
            </div>
            {rootOpen && root ? <ul className="file-tree-list" role="group">{treeItems(filteredEntries)}{root.truncated ? <li className="file-tree-note" role="none">{text.fileTruncated}</li> : null}</ul> : null}
          </div>
        </div>
        {rootOpen && loadingDirs[""] && !root ? <p className="file-tree-state" role="status">{text.loading}</p> : null}
        {rootOpen && listErrors[""] ? <p className="inline-error file-tree-state" role="alert">{listErrors[""]}</p> : null}
        {rootOpen && root && !filteredEntries.length ? <p className="file-tree-state" role="status">{normalizedFilter ? text.fileNoFilterMatches : text.fileDirectoryEmpty}</p> : null}
      </section>
      <section ref={previewPane} tabIndex={-1} className={`file-preview${preview ? " is-active" : ""}`} aria-label={text.filePreview}>
        {preview ? <>
          <header className="file-preview-header">
            <button ref={previewBack} type="button" className="file-preview-back" onClick={() => { pendingLine.current = undefined; setPreview(undefined); requestAnimationFrame(() => focusTreeRow(treeRefs.current.get(preview.path) ?? treeRefs.current.get(root?.path ?? cwd))); }}>
              <Icon name="arrowLeft" size={14} />{text.fileBackToTree}
            </button>
            <div className="file-preview-path">
              <strong title={preview.path}>{fileName(previewData?.path ?? preview.path)}</strong>
              {previewDirectory ? <CompactPath className="file-preview-relative" path={previewDirectory} title={previewPath} /> : null}
            </div>
            <div className="file-preview-actions">
              <button type="button" className={`header-icon-button file-preview-wrap${wrapLines ? " is-active" : ""}`} aria-label={wrapLines ? text.fileShowUnwrapped : text.fileShowWrapped} title={text.fileWrapLines}
                aria-pressed={wrapLines} onClick={() => setWrapLines(value => !value)}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M3 6h18M3 12h15a3 3 0 0 1 0 6h-4m3-3-3 3 3 3M3 18h4" /></svg></button>
              <button type="button" className="header-icon-button" aria-label={text.fileCopyPath} title={text.fileCopyPath} onClick={() => void copyPath()}><Icon name="copy" size={14} /></button>
              {openAllowed ? <>
                <button type="button" className="header-icon-button" disabled={opening} aria-label={text.fileOpen} title={text.fileOpen} onClick={() => void performAction("open")}><Icon name="file" size={14} /></button>
                <button type="button" className="header-icon-button" disabled={opening} aria-label={text.fileReveal} title={text.fileReveal} onClick={() => void performAction("reveal")}><Icon name="folder" size={14} /></button>
              </> : null}
            </div>
          </header>
          {openError ? <p className="inline-error file-panel-action-error" role="alert">{openError}</p> : null}
          {actionStatus ? <p className="file-panel-action-status" role="status">{actionStatus}</p> : null}
          {copyStatus ? <p className="file-panel-action-status" role="status">{copyStatus}</p> : null}
          {previewLoading && !previewData ? <p className="file-preview-state" role="status">{text.loading}</p> : null}
          {previewError ? <p className="inline-error file-preview-state" role="alert">{previewError}</p> : null}
          {previewData?.binary && !imageReady && imageSrc && !imageFailed ? <p className="file-preview-state" role="status">{text.loading}</p> : null}
          {previewData?.binary && (!imageSrc || imageFailed) ? <div className="file-binary-card">
            <strong>{fileName(previewData.path)}</strong>
            <span className="file-binary-size">{formatSize(previewData.size)}</span>
            <p>{imageFailed ? text.fileBinary : text.fileExternalPreview}</p>
            {openAllowed ? <button type="button" className="file-open-prominent" disabled={opening} onClick={() => void performAction("open")}><Icon name="externalOpen" size={15} />{text.fileOpen}</button> : null}
          </div> : null}
          {imageSrc && previewData && !imageFailed ? <div className={`file-image-preview${imageReady ? " is-ready" : ""}`}><img src={image.url} alt={fileName(previewData.path)} onLoad={() => setImageReady(true)} onError={() => setImageFailed(true)} /></div> : null}
          {previewData && !previewData.binary && !imageReady ? <div className="file-preview-scroll" ref={previewScroll}>
            <pre className={`file-preview-code${wrapLines ? " is-wrapped" : ""}`}>{lines.map((line, index) => <span className="file-preview-line" data-file-line={index + 1} key={index}><b aria-hidden="true">{index + 1}</b><code>{line || " "}</code></span>)}</pre>
          </div> : null}
          {previewData && !previewData.binary && previewData.nextOffset !== null ? <div className="file-preview-more"><p role="status">{text.fileContentTruncated}</p><button type="button" className="file-load-more" disabled={previewLoading} onClick={() => void loadMore()}>{previewLoading ? text.loading : text.fileLoadMore}</button></div> : null}
          {!previewLoading && !previewError && previewData && !previewData.binary && !previewData.content && previewData.nextOffset === null ? <p className="file-preview-state">{text.fileEmpty}</p> : null}
        </> : <div className="file-preview-empty"><Icon name="file" size={20} /><p>{text.filePreviewChooseFile}</p></div>}
      </section>
    </div>}
  </aside>;
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
