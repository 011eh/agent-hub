import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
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

function imagePath(path: string): boolean {
  return /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i.test(path);
}

function fileName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path;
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
  const [previewError, setPreviewError] = useState("");
  const [openError, setOpenError] = useState("");
  const [actionStatus, setActionStatus] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [opening, setOpening] = useState(false);
  const [imageReady, setImageReady] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const [panelWidth, setPanelWidth] = useState(() => {
    try { const saved = Number(localStorage.getItem("hub.filePanelWidth")); return Number.isFinite(saved) && saved > 0 ? Math.max(320, Math.min(720, saved)) : 390; }
    catch { return 390; }
  });
  const resize = useRef<HTMLDivElement>(null);
  const widthRef = useRef(panelWidth);
  widthRef.current = panelWidth;
  const scroll = useRef<HTMLDivElement>(null);
  const previewScroll = useRef<HTMLDivElement>(null);
  const previewBack = useRef<HTMLButtonElement>(null);
  const treeRefs = useRef(new Map<string, HTMLButtonElement>());
  const controllers = useRef(new Set<AbortController>());
  const serial = useRef(0);
  const handledRequest = useRef(0);
  const pendingLine = useRef<{ serial: number; line: number } | undefined>(undefined);
  const [rootOpen, setRootOpen] = useState(true);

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
    requestAnimationFrame(() => previewBack.current?.focus({ preventScroll: true }));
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
    const move = (next: PointerEvent) => setPanelWidth(Math.max(320, Math.min(720, initial + start - next.clientX)));
    const finish = () => {
      try { localStorage.setItem("hub.filePanelWidth", String(widthRef.current)); } catch { /* Width persistence is optional. */ }
      separator.removeEventListener("pointermove", move);
      separator.removeEventListener("lostpointercapture", finish);
    };
    separator.addEventListener("pointermove", move);
    separator.addEventListener("lostpointercapture", finish);
  };

  const treeItems = (entries: FileEntry[], depth = 0): ReactNode => <ul className="file-tree-list" style={{ "--file-depth": depth } as CSSProperties}>
    {entries.map(entry => {
      const isDirectory = entry.kind === "directory";
      const isExpanded = expanded.has(entry.path);
      const result = lists[entry.path];
      return <li key={entry.path} className={`file-tree-entry${isDirectory ? " is-directory" : ""}`}>
        <div className={`file-tree-item${!isDirectory ? " has-default-open" : ""}`}>
          <button type="button" ref={element => { if (element) treeRefs.current.set(entry.path, element); else treeRefs.current.delete(entry.path); }}
            className={`file-tree-row${preview?.path === entry.path ? " is-selected" : ""}`} title={entry.path}
            aria-expanded={isDirectory ? isExpanded : undefined} onClick={() => isDirectory ? toggleDirectory(entry) : openPreview(entry.path)}>
            {isDirectory ? <Icon name={isExpanded ? "chevronDown" : "chevronRight"} size={13} /> : <span className="file-tree-spacer" />}
            <Icon name={isDirectory ? "folder" : "file"} size={14} /><span className="file-tree-name">{entry.name}</span>
            {!isDirectory && entry.size !== null ? <span className="file-tree-size">{formatSize(entry.size)}</span> : null}
          </button>
          {!isDirectory ? <FileOpenButton path={entry.path} openAllowed={openAllowed} onOpenDefaultFile={onOpenDefaultFile} className="file-tree-open" /> : null}
        </div>
        {isDirectory && isExpanded ? <div className="file-tree-children">
          {loadingDirs[entry.path] ? <p className="file-tree-note" role="status">{text.loading}</p> : null}
          {listErrors[entry.path] ? <p className="inline-error file-tree-error" role="alert">{listErrors[entry.path]}</p> : null}
          {result ? <>{treeItems(result.entries, depth + 1)}{result.truncated ? <p className="file-tree-note">{text.fileTruncated}</p> : null}</> : null}
        </div> : null}
      </li>;
    })}
  </ul>;

  const lines = previewData?.content.split("\n") ?? [];
  const fileStyle = { "--file-panel-width": `${panelWidth}px` } as CSSProperties;
  return <aside id="session-file-panel" className="file-panel" style={fileStyle} aria-label={text.files}>
    <div ref={resize} className="file-panel-resize" role="separator" aria-orientation="vertical" aria-valuemin={320} aria-valuemax={720} aria-valuenow={panelWidth}
      aria-label={text.resizeFilePanel} tabIndex={0} onPointerDown={beginResize}
      onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "Home" ? 320 : event.key === "End" ? 720 : Math.max(320, Math.min(720, widthRef.current + (event.key === "ArrowLeft" ? 10 : -10)));
        setPanelWidth(next);
        try { localStorage.setItem("hub.filePanelWidth", String(next)); } catch { /* Width persistence is optional. */ }
      }} />
    <header className="file-panel-header">
      <div className="file-panel-heading">
        <h2>{text.files}</h2>
        <span className="file-panel-root" title={cwd}>{cwd || text.fileNoWorkingDirectory}</span>
      </div>
      <button type="button" className="file-panel-mobile-back" onClick={onClose}><Icon name="arrowLeft" size={15} />{text.fileBackToConversation}</button>
      <button type="button" className="header-icon-button file-panel-close" aria-label={text.closeFiles} title={text.closeFiles} onClick={onClose}><Icon name="x" size={15} /></button>
    </header>
    {!cwd ? <p className="inline-error file-panel-error" role="alert">{text.fileNoWorkingDirectory}</p> : <>
      <div className={`file-panel-tree${preview ? " is-hidden" : ""}`} ref={scroll}>
        <button type="button" className={`file-tree-row file-tree-root${rootOpen ? " is-open" : ""}`} title={cwd}
          ref={element => { if (element && cwd) treeRefs.current.set(root?.path ?? cwd, element); }} aria-expanded={rootOpen}
          onClick={() => { setRootOpen(value => !value); if (!root) void loadDirectory(undefined, true); }}>
          <Icon name={rootOpen ? "chevronDown" : "chevronRight"} size={13} /><Icon name="folder" size={14} /><span className="file-tree-name">{fileName(cwd)}</span>
        </button>
        {rootOpen ? <>
          {loadingDirs[""] && !root ? <p className="file-tree-note" role="status">{text.loading}</p> : null}
          {listErrors[""] ? <p className="inline-error file-tree-error" role="alert">{listErrors[""]}</p> : null}
          {root ? <>{treeItems(root.entries)}{root.truncated ? <p className="file-tree-note">{text.fileTruncated}</p> : null}</> : null}
        </> : null}
      </div>
      <section className={`file-preview${preview ? " is-active" : ""}`} aria-label={text.filePreview} aria-hidden={!preview}>
        {preview ? <>
          <header className="file-preview-header">
            <button ref={previewBack} type="button" className="file-preview-back" onClick={() => { pendingLine.current = undefined; setPreview(undefined); requestAnimationFrame(() => treeRefs.current.get(preview.path)?.focus({ preventScroll: true }) ?? treeRefs.current.get(root?.path ?? cwd)?.focus({ preventScroll: true })); }}>
              <Icon name="arrowLeft" size={14} />{text.fileBackToTree}
            </button>
            <strong title={preview.path}>{fileName(previewData?.path ?? preview.path)}</strong>
            <span className="file-preview-relative" title={previewData?.path ?? preview.path}>{relativePath(previewData?.path ?? preview.path, cwd)}</span>
            <div className="file-preview-actions">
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
            <pre className="file-preview-code">{lines.map((line, index) => <span className="file-preview-line" data-file-line={index + 1} key={index}><b>{index + 1}</b><code>{line || " "}</code></span>)}</pre>
          </div> : null}
          {previewData && !previewData.binary && previewData.nextOffset !== null ? <button type="button" className="file-load-more" disabled={previewLoading} onClick={() => void loadMore()}>{previewLoading ? text.loading : text.fileLoadMore}</button> : null}
          {!previewLoading && !previewError && previewData && !previewData.binary && !previewData.content && previewData.nextOffset === null ? <p className="file-preview-state">{text.fileEmpty}</p> : null}
        </> : null}
      </section>
    </>}
  </aside>;
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
