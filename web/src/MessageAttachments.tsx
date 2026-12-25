import { useContext, useEffect, useRef, useState } from "react";
import type { ComponentProps } from "react";
import { createPortal } from "react-dom";
import { authHeaders } from "./data";
import { attachmentText as a, text } from "./strings";
import { Icon } from "./icons";
import type { FileOpenResult } from "./FilePanel";
import { absolutePath, FileActions, FileLinkContext } from "./FileActions";
import { TaskContext } from "./TaskContext";
import { lineSuffix, type MessageFile } from "../../src/model/excerpts.ts";
import "./messageAttachments.css";

export { messageAttachments } from "./sessionSends";

export interface MessageImage { src: string; alt?: string; file?: string }
export type { MessageFile };

// 显示为缩略图的文件不需要名称标签；如果缩略图加载失败，标签会重新出现。
export function useFileChips(files: MessageFile[] = [], images: MessageImage[] = []) {
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  return {
    chips: files.filter(file => file.lines || !images.some(image => image.file === file.path && !failed.has(image.src))),
    onImageFailure: (src: string) => setFailed(value => value.has(src) ? value : new Set(value).add(src)),
  };
}

export function useAttachmentSrc(src: string, enabled = true) {
  const [loaded, setLoaded] = useState<{ path: string; url?: string; failed?: boolean }>();
  const authenticated = /^\/api\/(?:uploads\/[^/?#]+|sessions\/[^/?#]+\/images\/\d+)$/.test(src) || src.startsWith("/api/files/image?");
  const needsToken = authenticated && Boolean(authHeaders().Authorization);
  useEffect(() => {
    if (!enabled || !needsToken) return;
    // Image elements cannot send the hub's Bearer header.
    const controller = new AbortController();
    let objectUrl: string | undefined;
    async function load() {
      const response = await fetch(src, { headers: authHeaders(), signal: controller.signal, mode: "same-origin", redirect: "error" });
      if (!response.ok || !/^image\/(png|jpeg|gif|webp|bmp|svg\+xml)(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
        await response.body?.cancel();
        setLoaded({ path: src, failed: true });
        return;
      }
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setLoaded({ path: src, url: objectUrl });
    }
    void load().catch(() => { if (!controller.signal.aborted) setLoaded({ path: src, failed: true }); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [src, needsToken, enabled]);
  return {
    url: needsToken ? enabled ? loaded?.path === src ? loaded.url : undefined : undefined : src,
    failed: loaded?.path === src && loaded.failed === true,
  };
}

export function AttachmentImage({ src, ...props }: ComponentProps<"img"> & { src: string }) {
  const { url } = useAttachmentSrc(src);
  return <img {...props} src={url} />;
}

export function ImageViewer({ images, initial, onClose }: { images: MessageImage[]; initial: number; onClose: () => void }) {
  const [index, setIndex] = useState(initial);
  const currentIndex = Math.min(index, images.length - 1);
  const [zoom, setZoom] = useState(1);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [panel, setPanel] = useState<{ width: number; height: number }>();
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; left: number; top: number } | undefined>(undefined);
  const zoomBy = (step: number) => setZoom(value => Math.min(6, Math.max(1, Math.round((value + step) * 100) / 100)));
  useEffect(() => {
    const previous = document.activeElement;
    const element = dialog.current!;
    element.showModal(); close.current?.focus();
    return () => { element.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  // The panel wraps the image. While browsing it only grows, so the arrows stay put.
  const measure = (reset = false) => {
    const pane = viewport.current;
    const img = image.current;
    if (!pane || !img?.naturalWidth) return;
    const compact = innerWidth <= 480;
    const maxWidth = compact ? innerWidth - 16 : Math.min(innerWidth * 0.8, 1100);
    const maxHeight = compact ? innerHeight - 16 : innerHeight * 0.8;
    // Space taken by the controls around the image, plus a 24px margin.
    const chromeX = dialog.current!.offsetWidth - pane.offsetWidth + 24;
    const chromeY = dialog.current!.offsetHeight - pane.offsetHeight + 24;
    const ratio = Math.min(1, Math.max(1, maxWidth - chromeX) / img.naturalWidth, Math.max(1, maxHeight - chromeY) / img.naturalHeight);
    const width = ratio * img.naturalWidth, height = ratio * img.naturalHeight;
    setSize({ width, height });
    setPanel(previous => ({
      width: Math.min(maxWidth, Math.max(360, width + chromeX, reset ? 0 : previous?.width ?? 0)),
      height: Math.min(maxHeight, Math.max(280, height + chromeY, reset ? 0 : previous?.height ?? 0)),
    }));
  };
  useEffect(() => {
    const pane = viewport.current!;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      zoomBy(-Math.sign(event.deltaY) * 0.25);
    };
    pane.addEventListener("wheel", wheel, { passive: false });
    const resize = () => measure(true);
    window.addEventListener("resize", resize);
    return () => { pane.removeEventListener("wheel", wheel); window.removeEventListener("resize", resize); };
  }, []);
  useEffect(() => {
    const pane = viewport.current!;
    pane.scrollTo((pane.scrollWidth - pane.clientWidth) / 2, (pane.scrollHeight - pane.clientHeight) / 2);
  }, [index, zoom, size]);
  const move = (step: number) => {
    if (images.length < 2) return;
    setZoom(1);
    setIndex(value => (value + step + images.length) % images.length);
  };
  return createPortal(<dialog ref={dialog} className={`image-viewer ${images.length > 1 ? "has-many" : ""}`} style={panel} aria-label={a.imageViewer}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "+" || event.key === "=") zoomBy(0.25);
      else if (event.key === "-") zoomBy(-0.25);
      else if (event.key === "0") setZoom(1);
      else if (event.target !== viewport.current || zoom === 1) {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        move(event.key === "ArrowLeft" ? -1 : 1);
      } else return;
      event.preventDefault();
    }}>
    <button ref={close} type="button" className="viewer-close" aria-label={a.closeViewer} onClick={onClose}><Icon name="x" size={24} /></button>
    {images.length > 1 ? <button type="button" className="viewer-previous" aria-label={a.previousImage} onClick={() => move(-1)}><Icon name="arrowLeft" size={24} /></button> : null}
    <div ref={viewport} className="viewer-viewport" role="region" tabIndex={0} aria-label={a.imageArea}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="viewer-canvas" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
        <AttachmentImage ref={image} src={images[currentIndex].src} alt={images[currentIndex].alt || a.image.replace("{n}", String(currentIndex + 1))} draggable={false}
          onLoad={() => measure()}className={zoom > 1 ? "viewer-zoomed" : undefined}
          style={size.width ? { width: size.width * zoom, height: size.height * zoom } : undefined}
          onClick={() => { if (zoom === 1) setZoom(2); }}
          onPointerDown={event => {
            if (zoom === 1 || event.button !== 0) return;
            const pane = viewport.current!;
            drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left: pane.scrollLeft, top: pane.scrollTop };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={event => {
            const start = drag.current;
            if (start?.pointer === event.pointerId) viewport.current?.scrollTo(start.left + start.x - event.clientX, start.top + start.y - event.clientY);
          }}
          onLostPointerCapture={() => { drag.current = undefined; }} />
      </div>
    </div>
    {images.length > 1 ? <button type="button" className="viewer-next" aria-label={a.nextImage} onClick={() => move(1)}><Icon name="arrowLeft" size={24} /></button> : null}
    <div className="viewer-toolbar">
      <button type="button" aria-label={a.zoomOut} title={a.zoomOut} disabled={zoom === 1} onClick={() => zoomBy(-0.25)}>−</button>
      <output>{Math.round(zoom * 100)}%</output>
      <button type="button" aria-label={a.zoomIn} title={a.zoomIn} disabled={zoom === 6} onClick={() => zoomBy(0.25)}><Icon name="plus" size={19} /></button>
      <button type="button" aria-label={a.resetZoom} title={a.resetZoom} onClick={() => setZoom(1)}><Icon name="refresh" size={19} /></button>
      {images.length > 1 ? <span className="viewer-count" role="status">{currentIndex + 1} / {images.length}</span> : null}
    </div>
  </dialog>, document.body);
}

function MessageThumbnail({ image, index, onOpen, onFailure }: { image: MessageImage; index: number; onOpen: () => void; onFailure: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  const { src, alt } = image;
  const { url, failed } = useAttachmentSrc(src, visible);
  const [source, setSource] = useState<{ path: string; url?: string; ready?: boolean }>({ path: src, url });
  const [failure, setFailure] = useState<string>();
  const hidden = !source.ready && (failed || failure === src);
  useEffect(() => {
    if (failed || failure === src) onFailure();
  }, [failed, failure, src, onFailure]);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      setVisible(true);
      observer.disconnect();
    }, { rootMargin: "160px" });
    observer.observe(button.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!url || url === source.url) return;
    if (!source.ready) {
      setSource({ path: src, url });
      return;
    }
    let cancelled = false;
    const image = new Image();
    image.src = url;
    // Keep a decoded upload visible while its recorded session source loads.
    void image.decode().then(() => {
      if (cancelled) return;
      setSource({ path: src, url, ready: true });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [src, url, source.url, source.ready]);
  return <button ref={button} type="button" className={`message-thumbnail${source.ready ? " is-loaded" : ""}`} hidden={hidden}
    aria-label={a.openImage.replace("{n}", String(index + 1))} onClick={onOpen}>
    {hidden ? null : <img src={source.url} alt={alt || a.image.replace("{n}", String(index + 1))} loading="lazy" decoding="async" width={240} height={160}
      onLoad={() => setSource(value => ({ ...value, ready: true }))}
      onError={() => { if (!source.ready) setFailure(src); }} />}
  </button>;
}

export function MessageImages({ images = [], onFailure }: { images?: MessageImage[]; onFailure?: (src: string) => void }) {
  const [viewer, setViewer] = useState<number>();
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  if (!images.length) return null;
  const visible = images.flatMap((image, index) => failed.has(image.src) ? [] : [{ image, index }]);
  const markFailed = (src: string) => {
    setFailed(value => value.has(src) ? value : new Set(value).add(src));
    onFailure?.(src);
  };
  const viewerImages = visible.map(value => value.image);
  const viewerInitial = viewer === undefined ? -1 : visible.findIndex(value => value.index === viewer);
  return <>
    <div className="message-images">{visible.map(({ image, index }) => <MessageThumbnail key={index} image={image} index={index} onOpen={() => setViewer(index)} onFailure={() => markFailed(image.src)} />)}</div>
    {viewerInitial >= 0 ? <ImageViewer images={viewerImages} initial={viewerInitial} onClose={() => setViewer(undefined)} /> : null}
  </>;
}

export function MessageFiles({ files = [], onOpenFile, onOpenDefaultFile, openAllowed = false }: {
  files?: MessageFile[];
  onOpenFile?: (path: string, line?: number) => void;
  onOpenDefaultFile?: (path: string) => Promise<FileOpenResult>;
  openAllowed?: boolean;
}) {
  const [feedback, setFeedback] = useState<Record<string, { text: string; error: boolean }>>({});
  const { session } = useContext(TaskContext);
  const { sessionId, cwd } = useContext(FileLinkContext) ?? { sessionId: session?.sessionId, cwd: session?.cwd };
  if (!files.length) return null;
  return <div className="message-files">{files.map((file, index) => {
    const key = `${file.path}-${index}`;
    const result = feedback[key];
    const lines = lineSuffix(file.lines);
    return <span key={key} className="message-file-item">
      <FileActions path={absolutePath(file.path, cwd) ?? file.path} name={file.name} sessionId={sessionId}>
        <button type="button" className="message-file message-file-button" title={file.path + lines}
          aria-label={`${text.fileOpenPreview}: ${file.path}${lines}`} onClick={() => file.lines ? onOpenFile?.(file.path, file.lines.start) : onOpenFile?.(file.path)}>
          <Icon name="file" /><span>{file.name}{lines}</span>
        </button>
      </FileActions>
      {openAllowed && onOpenDefaultFile ? <button type="button" className="file-open-default message-file-open-default" aria-label={`${text.fileOpenDefault}: ${file.path}`} title={`${text.fileOpenDefault}: ${file.path}`}
        onClick={async event => {
          event.stopPropagation();
          setFeedback(value => { const next = { ...value }; delete next[key]; return next; });
          try {
            const action = await onOpenDefaultFile(file.path);
            if (action.openedWith === "text-editor") setFeedback(value => ({ ...value, [key]: { text: text.fileEditorSuccess, error: false } }));
            else if (action.action === "reveal") setFeedback(value => ({ ...value, [key]: { text: text.fileRevealSuccess, error: false } }));
          } catch { setFeedback(value => ({ ...value, [key]: { text: text.fileOpenFailed, error: true } })); }
        }}><Icon name="externalOpen" size={13} /></button> : null}
      {result ? <span className={`message-file-feedback${result.error ? " inline-error" : " file-panel-action-status"}`} role={result.error ? "alert" : "status"}>{result.text}</span> : null}
    </span>;
  })}</div>;
}
