import { useCallback, useEffect, useState } from "react";
import type { KeyboardEvent } from "react";
import type { FileChange, FileChangesResponse, FileDiffResponse } from "./fileDiff.ts";
import { FilePanelRequestError, fileError, fileRequest } from "./fileRequest";
import { FileActions } from "./FileActions";
import { Icon } from "./icons";
import { text } from "./strings";

function gitUrl(operation: "changes" | "diff", sessionId: string | undefined, cwd: string | undefined, query: URLSearchParams): string {
  if (!sessionId && cwd) query.set("cwd", cwd);
  return `${sessionId ? `/api/sessions/${encodeURIComponent(sessionId)}/files/${operation}` : `/api/files/${operation}`}${query.size ? `?${query}` : ""}`;
}

const onlyChangesKey = "hub.fileDiffOnlyChanges";

function gitError(reason: unknown): string {
  return reason instanceof FilePanelRequestError && [404, 501].includes(reason.status) ? text.fileChangesUnsupported : fileError(reason);
}

/** 读取改动列表；active 变为 true 时重新读取，重新读取期间保留上次的结果。 */
export function useFileChanges(sessionId: string | undefined, cwd: string | undefined, active: boolean) {
  const [data, setData] = useState<FileChangesResponse>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!active || (!sessionId && !cwd)) return;
    const controller = new AbortController();
    setLoading(true);
    void fileRequest<FileChangesResponse>(gitUrl("changes", sessionId, cwd, new URLSearchParams()), controller.signal)
      .then(result => { if (!controller.signal.aborted) { setData(result); setError(""); setLoading(false); } })
      .catch(reason => {
        if (controller.signal.aborted) return;
        setData(undefined);
        setError(gitError(reason));
        setLoading(false);
      });
    return () => controller.abort();
  }, [active, cwd, revision, sessionId]);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  return { data, error, loading, refresh, revision };
}

/** 预览标记与“只看改动”共享同一份数据。切换文件时不显示上个文件的结果。 */
export function useFileDiff(sessionId: string | undefined, cwd: string | undefined, path: string | undefined, comparing: boolean, revision: number) {
  const [onlyChanges, setOnlyChanges] = useState(() => { try { return localStorage.getItem(onlyChangesKey) === "1"; } catch { return false; } });
  const [result, setResult] = useState<{ url: string; revision: number; diff?: FileDiffResponse; error?: string }>();
  const context = comparing && !onlyChanges ? "all" : "3";
  const url = path ? gitUrl("diff", sessionId, cwd, new URLSearchParams({ path, context })) : undefined;
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void fileRequest<FileDiffResponse>(url, controller.signal)
      .then(diff => { if (!controller.signal.aborted) setResult({ url, revision, diff }); })
      .catch(reason => { if (!controller.signal.aborted) setResult({ url, revision, error: gitError(reason) }); });
    return () => controller.abort();
  }, [url, revision]);
  const active = result?.url === url && result?.revision === revision ? result : undefined;
  const toggleOnlyChanges = () => {
    setOnlyChanges(!onlyChanges);
    try { localStorage.setItem(onlyChangesKey, onlyChanges ? "0" : "1"); } catch { /* 偏好持久化是可选的。 */ }
  };
  return { diff: active?.diff, error: active?.error, onlyChanges, toggleOnlyChanges };
}

const letters = { modified: "M", added: "A", deleted: "D", renamed: "R", untracked: "U" } as const;

export function FileChanges({ sessionId, changes, selected, onOpen, onRefresh }: {
  sessionId?: string;
  changes: ReturnType<typeof useFileChanges>;
  selected: (path: string) => boolean;
  onOpen: (file: FileChange) => void;
  onRefresh: () => void;
}) {
  const { data, error, loading } = changes;
  const files = data?.files ?? [];
  const additions = files.reduce((total, file) => total + (file.additions ?? 0), 0);
  const deletions = files.reduce((total, file) => total + (file.deletions ?? 0), 0);
  const move = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    event.stopPropagation();
    const row = event.currentTarget.closest("li");
    (event.key === "ArrowDown" ? row?.nextElementSibling : row?.previousElementSibling)?.querySelector<HTMLButtonElement>(".file-change")?.focus();
  };
  return <>
    <div className="file-changes-toolbar">
      <span className="file-changes-summary">{files.length ? <>{text.fileChangesCount.replace("{n}", String(files.length))} <ChangeCounts additions={additions} deletions={deletions} /></> : null}</span>
      <button type="button" className="header-icon-button" aria-label={text.fileChangesRefresh} title={text.fileChangesRefresh} aria-busy={loading} onClick={onRefresh}><Icon name="refresh" size={14} /></button>
    </div>
    <ul className="file-changes" aria-label={text.fileChanges} aria-busy={loading}>
      {files.map(file => {
        const at = file.relative.lastIndexOf("/");
        const status = text.fileChangeStatuses[file.status];
        const row = <button type="button" className={`file-change${selected(file.path) ? " is-selected" : ""}`} data-status={file.status}
          aria-current={selected(file.path) || undefined} title={`${status} · ${file.oldRelative ? `${file.oldRelative} → ` : ""}${file.relative}`}
          onClick={() => onOpen(file)} onKeyDown={move}>
          <span className="file-change-status" role="img" aria-label={status}>{letters[file.status]}</span>
          <span className="file-change-name">{file.relative.slice(at + 1)}</span>
          <span className="file-change-directory">{at < 0 ? "" : file.relative.slice(0, at)}</span>
          {file.binary ? <span className="file-change-counts">{text.fileChangeBinary}</span> : <ChangeCounts additions={file.additions} deletions={file.deletions} />}
        </button>;
        return <li key={file.path}>{file.status === "deleted" ? row
          : <FileActions path={file.path} name={file.relative.slice(at + 1)} sessionId={sessionId}>{row}</FileActions>}</li>;
      })}
    </ul>
    {error ? <p className="inline-error file-tree-state" role="alert">{error}</p>
      : !data ? <p className="file-tree-state" role="status">{text.loading}</p>
      : !data.repo ? <p className="file-tree-state" role="status">{text.fileChangesNoRepo}</p>
      : !files.length ? <p className="file-tree-state" role="status">{text.fileChangesEmpty}</p>
      : data.truncated ? <p className="file-tree-state" role="status">{text.fileChangesTruncated}</p> : null}
  </>;
}

export function ChangeCounts({ additions, deletions }: { additions: number | null; deletions: number | null }) {
  if (additions === null && deletions === null) return null;
  return <span className="file-change-counts">{additions !== null && <span className="is-added">+{additions}</span>} {deletions !== null && <span className="is-deleted">−{deletions}</span>}</span>;
}