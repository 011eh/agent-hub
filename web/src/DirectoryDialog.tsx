import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { ControlRequestError, controlApi } from "./data";
import { conversationApiPath } from "./controlState";
import { composerText as c, controlText as t } from "./strings";
import { Icon } from "./icons";

interface DirectoryEntry { name: string; path: string }
interface DirectoryListing {
  path: string;
  parent: string | null;
  directories: DirectoryEntry[];
  roots: DirectoryEntry[];
  truncated: boolean;
}

export function DirectoryDialog({ cwd, recent, target, onChoose, onCancel }: {
  cwd: string;
  recent: string[];
  target?: string;
  onChoose: (path: string) => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | undefined>(undefined);
  const pressedOutside = useRef(false);
  const initialPath = useRef(cwd);
  const [address, setAddress] = useState(cwd);
  const [listing, setListing] = useState<DirectoryListing>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"browse" | "choose" | "pick">();
  const title = useId();

  useEffect(() => {
    const previous = document.activeElement;
    const element = dialog.current;
    element?.showModal();
    addressInput.current?.focus();
    return () => {
      element?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  const browse = useCallback(async (path: string, previousAddress: string) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending("browse");
    setError("");
    try {
      const result = await controlApi<DirectoryListing>(conversationApiPath("paths/list", target), {
        method: "POST", body: JSON.stringify(path ? { path } : {}), signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setListing(result);
      setAddress(value => value === previousAddress ? result.path : value);
      if (list.current?.contains(document.activeElement)) addressInput.current?.focus({ preventScroll: true });
      if (list.current) list.current.scrollTop = 0;
    } catch (failure) {
      if (controller.signal.aborted) return;
      // A hub started before this endpoint existed answers 405 (read-only API) or 404.
      const unsupported = failure instanceof ControlRequestError && (failure.status === 405 || failure.status === 404 && Boolean(target));
      setError(unsupported ? c.directoryBrowseUnavailable : failure instanceof Error ? failure.message : t.requestFailed);
    } finally {
      if (request.current === controller) { request.current = undefined; setPending(undefined); }
    }
  }, [target]);

  useEffect(() => {
    void browse(initialPath.current, initialPath.current);
    return () => { request.current?.abort(); request.current = undefined; };
  }, [browse]);

  const useDirectory = async () => {
    if (!address.trim() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending("choose");
    setError("");
    try {
      const result = await controlApi<{ exists: boolean; kind?: string; absolute: string }>(conversationApiPath("paths/stat", target), {
        method: "POST", body: JSON.stringify({ path: address.trim(), cwd: cwd || undefined }), signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!result.exists || result.kind !== "dir") {
        setError(c.invalidDirectory);
        return;
      }
      onChoose(result.absolute);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : t.requestFailed);
    } finally {
      if (request.current === controller) { request.current = undefined; setPending(undefined); }
    }
  };

  // Browsers never reveal a picked folder's absolute path, so the local hub opens the system dialog.
  const pickNative = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending("pick");
    setError("");
    try {
      const result = await controlApi<{ path: string | null }>("/api/paths/pick", {
        method: "POST", body: JSON.stringify({ path: address.trim() || undefined }), signal: controller.signal,
      });
      if (!controller.signal.aborted && result.path) onChoose(result.path);
    } catch (failure) {
      if (controller.signal.aborted) return;
      const unsupported = failure instanceof ControlRequestError && failure.status === 405;
      setError(unsupported ? c.directoryBrowseUnavailable : failure instanceof Error ? failure.message : t.requestFailed);
    } finally {
      if (request.current === controller) { request.current = undefined; setPending(undefined); }
    }
  };

  const cancel = () => { request.current?.abort(); onCancel(); };
  const outside = (event: MouseEvent) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return event.target === event.currentTarget &&
      (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom);
  };
  const quickLinks = new Map(recent.filter(path => path !== listing?.path).map(path => [path, path]));
  const roots = listing?.roots ?? [];
  for (const root of roots) quickLinks.delete(root.path);

  return <dialog ref={dialog} className="directory-dialog" aria-labelledby={title}
    onCancel={event => { event.preventDefault(); cancel(); }} onKeyDown={event => event.stopPropagation()}
    // A backdrop click closes; a drag that merely ends outside (selecting the address) does not.
    onMouseDown={event => { pressedOutside.current = outside(event); }}
    onClick={event => { if (pressedOutside.current && outside(event)) cancel(); }}>
    <header className="directory-dialog-header">
      <h2 id={title}>{c.chooseDirectory}</h2>
      <form className="directory-address" onSubmit={event => { event.preventDefault(); void browse(address.trim(), address); }}>
        <button type="button" aria-label={c.directoryParent} title={c.directoryParent} disabled={!listing?.parent || Boolean(pending)}
          onClick={() => { if (listing?.parent) void browse(listing.parent, address); }}><Icon name="arrowUp" /></button>
        <label className="sr-only" htmlFor={`${title}-address`}>{c.path}</label>
        <input ref={addressInput} id={`${title}-address`} value={address} autoComplete="off" spellCheck={false} readOnly={pending === "choose"}
          onChange={event => { setAddress(event.target.value); setError(""); }} />
        {target ? <button type="submit" disabled={Boolean(pending)}>{pending === "browse" ? c.checkingPath : c.directoryGo}</button>
          : <button type="button" disabled={Boolean(pending)} onClick={() => void pickNative()}>{pending === "pick" ? c.directoryPicking : c.directoryNative}</button>}
      </form>
      <div className="directory-current-path" title={listing?.path ?? cwd}>{listing?.path ?? cwd}</div>
      {error ? <p className="directory-error" role="status">{error}</p> : null}
    </header>
    <div ref={list} className="directory-list" aria-busy={pending === "browse"}>
      {roots.length || quickLinks.size ? <section className="directory-quick-access" aria-label={c.directoryQuickAccess}>
        <h3>{c.directoryQuickAccess}</h3>
        <div>{[...roots.map(({ name, path }) => [path, name === "Home" ? c.directoryHome : name] as const), ...quickLinks].map(([path, name]) => <button type="button" key={path} title={path} disabled={Boolean(pending)}
          onClick={() => void browse(path, address)}>{name}</button>)}</div>
      </section> : null}
      <section className="directory-folders" aria-label={c.directoryFolders}>
        <h3>{c.directoryFolders}</h3>
        {listing?.directories.map(entry => <button type="button" className="directory-folder" key={entry.path} title={entry.path} disabled={Boolean(pending)}
          onClick={() => void browse(entry.path, address)}><Icon name="folder" /><span>{entry.name}</span><Icon name="chevronRight" size={14} /></button>)}
        {listing && !listing.directories.length ? <p className="directory-empty">{c.directoryEmpty}</p> : null}
      </section>
      {listing?.truncated ? <p className="directory-truncated">{c.directoryTruncated}</p> : null}
    </div>
    <footer className="directory-dialog-footer">
      <button type="button" className="text-button" onClick={cancel}>{t.cancel}</button>
      <button type="button" className="composer-primary" disabled={Boolean(pending) || !address.trim()} onClick={() => void useDirectory()}>
        {pending === "choose" ? c.checkingPath : c.useDirectory}
      </button>
    </footer>
  </dialog>;
}
