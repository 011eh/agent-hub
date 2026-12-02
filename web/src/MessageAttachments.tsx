import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { attachmentText as a } from "./strings";
import { Icon } from "./icons";

export interface MessageImage { src: string }
export interface MessageFile { name: string; path: string }

function ImageViewer({ images, initial, onClose }: { images: MessageImage[]; initial: number; onClose: () => void }) {
  const [index, setIndex] = useState(initial);
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    const element = dialog.current!;
    element.showModal(); close.current?.focus();
    return () => { element.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  const move = (step: number) => setIndex(value => (value + step + images.length) % images.length);
  return createPortal(<dialog ref={dialog} className="image-viewer" aria-label={a.imageViewer}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); move(event.key === "ArrowLeft" ? -1 : 1); }
    }}>
    <button ref={close} type="button" className="viewer-close" aria-label={a.closeViewer} onClick={onClose}><Icon name="x" size={24} /></button>
    {images.length > 1 ? <button type="button" className="viewer-previous" aria-label={a.previousImage} onClick={() => move(-1)}><Icon name="arrowLeft" size={24} /></button> : null}
    <img src={images[index].src} alt={a.image.replace("{n}", String(index + 1))} />
    {images.length > 1 ? <button type="button" className="viewer-next" aria-label={a.nextImage} onClick={() => move(1)}><Icon name="arrowLeft" size={24} /></button> : null}
    <span className="viewer-count" role="status">{index + 1} / {images.length}</span>
  </dialog>, document.body);
}

// Natural image sizes by source. The virtual timeline remounts rows while scrolling; giving the
// image its size up front keeps the row from growing again after every remount.
const imageSizes = new Map<string, { width: number; height: number }>();

export function MessageImages({ images = [] }: { images?: MessageImage[] }) {
  const [viewer, setViewer] = useState<number>();
  if (!images.length) return null;
  return <>
    <div className="message-images">{images.map((image, index) => <button type="button" key={`${image.src}-${index}`} aria-label={a.openImage.replace("{n}", String(index + 1))} onClick={() => setViewer(index)}>
      <img src={image.src} alt={a.image.replace("{n}", String(index + 1))} {...imageSizes.get(image.src)}
        onLoad={event => { const { naturalWidth: width, naturalHeight: height } = event.currentTarget; if (width && height) imageSizes.set(image.src, { width, height }); }} />
    </button>)}</div>
    {viewer !== undefined ? <ImageViewer images={images} initial={viewer} onClose={() => setViewer(undefined)} /> : null}
  </>;
}

export function MessageFiles({ files = [] }: { files?: MessageFile[] }) {
  if (!files.length) return null;
  return <div className="message-files">{files.map((file, index) => <span key={`${file.path}-${index}`} className="message-file" title={file.path} tabIndex={0}>
    <Icon name="file" /><span>{file.name}</span>
  </span>)}</div>;
}
