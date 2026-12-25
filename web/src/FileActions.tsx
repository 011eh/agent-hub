import { createContext, useEffect, useRef, useState } from "react";
import type { ReactNode, SyntheticEvent } from "react";
import { copyText } from "./clipboard";
import { catalog } from "./data";
import { addFileContext } from "./fileContext";
import { Icon } from "./icons";
import { text } from "./strings";
import "./fileActions.css";

/** Which conversation file references belong to, for places without a session context. */
export const FileLinkContext = createContext<{ sessionId?: string; cwd?: string } | undefined>(undefined);

const absolute = /^(?:[a-z]:[\\/]|\\\\|\/)/i;

/** Resolves a path against a working directory; undefined when it cannot be made absolute. */
export function absolutePath(path: string, cwd?: string): string | undefined {
  if (absolute.test(path)) return path;
  if (!cwd || !path || path.startsWith("~")) return undefined;
  const windows = /^(?:[a-z]:|\\\\)/i.test(cwd) || cwd.includes("\\");
  const separator = windows ? "\\" : "/";
  const root = /^(?:[a-z]:[\\/]?|\\\\[^\\/]+[\\/][^\\/]+[\\/]?|\/)/i.exec(cwd)?.[0] ?? "";
  const parts = cwd.slice(root.length).split(/[\\/]/).filter(Boolean);
  for (const part of path.split(/[\\/]/)) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return root.replace(/[\\/]$/, "") + separator + parts.join(separator);
}

/** A short-lived status message. */
export function useFeedback() {
  const [feedback, setFeedback] = useState<{ text: string; error: boolean }>();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = (message: string, error = false) => {
    clearTimeout(timer.current);
    setFeedback({ text: message, error });
    timer.current = setTimeout(() => setFeedback(undefined), 2000);
  };
  return [feedback, show] as const;
}

// The surrounding row or link must not react to the action buttons.
const contain = (event: SyntheticEvent) => event.stopPropagation();

export function FileActions({ path, name, sessionId, children }: {
  path: string;
  name: string;
  sessionId: string | undefined;
  children: ReactNode;
}) {
  const [feedback, show] = useFeedback();
  const resolve = () => absolutePath(path, catalog.value.sessions.find(session => session.sessionId === sessionId)?.cwd);
  const copy = async () => {
    const copied = await copyText(resolve() ?? path);
    show(copied ? text.fileCopied : text.copyFailed, !copied);
  };
  const add = () => {
    const full = resolve();
    const added = full !== undefined && addFileContext(sessionId, { path: full, name });
    show(added ? text.addedToContext : text.addContextUnavailable, !added);
  };
  return <span className="file-actions">
    {children}
    <span className="file-actions-group" role="group" aria-label={`${text.fileActions}: ${name}`} onClick={contain} onKeyDown={event => {
      if (event.key === "Enter" || event.key === " ") event.stopPropagation();
    }}>
      <button type="button" className="file-action-copy" aria-label={`${text.copyPath}: ${path}`} title={text.copyPath} onClick={() => void copy()}><Icon name="copy" size={13} /></button>
      <button type="button" className="file-action-add" aria-label={`${text.addToContext}: ${path}`} title={text.addToContext} onClick={add}><Icon name="plus" size={13} /></button>
    </span>
    {feedback ? <span className={`file-actions-feedback${feedback.error ? " inline-error" : ""}`} role="status">{feedback.text}</span> : null}
  </span>;
}
