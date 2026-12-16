import { useEffect, useId, useRef, useState } from "react";
import type { Job } from "./model";
import type { SystemHealth } from "../../src/model/system";
import { authHeaders } from "./data";
import { controlText, systemText as s } from "./strings";
import "./processControls.css";

type LifecycleAction = "restart" | "shutdown";
type LogFiles = { stdout: string; stderr: string };
type LifecycleResponse = { state: "restarting" | "shutting-down"; logs?: LogFiles };
type Operation =
  | { kind: "restarting"; pid: number; startedAt: string; logFiles?: LogFiles }
  | { kind: "restarted" }
  | { kind: "restart-timeout"; logFiles?: LogFiles }
  | { kind: "stopped" };

export function ProcessControls({ health }: { health: Pick<SystemHealth, "pid" | "startedAt"> }) {
  const [confirmation, setConfirmation] = useState<LifecycleAction | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [operation, setOperation] = useState<Operation>();
  const [feedback, setFeedback] = useState("");
  const [activeJobs, setActiveJobs] = useState(0);
  const unavailable = requesting || loadingJobs || operation?.kind === "restarting" || operation?.kind === "stopped";
  const logs = operation?.kind === "restart-timeout" ? operation.logFiles : undefined;
  const status = operation?.kind === "restarting" ? s.restarting
    : operation?.kind === "restarted" ? s.restartComplete
      : operation?.kind === "restart-timeout" ? s.restartTimeout.replace("{logs}", logs ? `${logs.stdout} · ${logs.stderr}` : "")
        : operation?.kind === "stopped" ? `${s.stopped} ${s.shutdownStartAgain}` : "";

  useEffect(() => {
    if (operation?.kind !== "restarting") return;
    if (health.pid !== operation.pid || health.startedAt !== operation.startedAt) {
      setOperation({ kind: "restarted" });
      return;
    }
    const timeout = setTimeout(() => setOperation(current => current?.kind === "restarting"
      ? { kind: "restart-timeout", logFiles: current.logFiles }
      : current), 60_000);
    return () => clearTimeout(timeout);
  }, [health.pid, health.startedAt, operation]);

  const openConfirmation = async (action: LifecycleAction) => {
    setFeedback("");
    if (action === "restart") {
      setLoadingJobs(true);
      try {
        const responses = await Promise.all(["running", "queued"].map(state => fetch(
          `/api/jobs?local=1&state=${state}&limit=${Number.MAX_SAFE_INTEGER}`,
          { headers: authHeaders() },
        )));
        if (responses.some(response => !response.ok)) throw new Error("Unable to fetch local jobs");
        const jobs = await Promise.all(responses.map(response => response.json() as Promise<Job[]>));
        setActiveJobs(jobs.reduce((count, stateJobs) => count + stateJobs.length, 0));
      } catch {
        setActiveJobs(0);
      } finally {
        setLoadingJobs(false);
      }
    }
    setConfirmation(action);
  };

  const submit = async (action: LifecycleAction) => {
    setRequesting(true);
    setFeedback("");
    try {
      const response = await fetch(`/api/system/${action}`, {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: "{}",
      });
      if (response.status === 404 || response.status === 405) {
        setFeedback(s.olderHub);
        setConfirmation(null);
        return;
      }
      if (!response.ok) {
        let detail = "";
        try { detail = (await response.json() as { error?: string }).error ?? ""; } catch { /* The server may return an empty response. */ }
        setFeedback(detail || `${s.lifecycleFailed} (HTTP ${response.status})`);
        setConfirmation(null);
        return;
      }
      const result = await response.json() as LifecycleResponse;
      setOperation(action === "restart"
        ? { kind: "restarting", pid: health.pid, startedAt: health.startedAt, logFiles: result.logs }
        : { kind: "stopped" });
      setConfirmation(null);
    } catch {
      setFeedback(s.lifecycleFailed);
      setConfirmation(null);
    } finally {
      setRequesting(false);
    }
  };

  return <div className="process-controls">
    <div className="process-controls-buttons">
      <button type="button" className="process-control-button" disabled={unavailable} onClick={() => void openConfirmation("restart")}>{s.restart}</button>
      <button type="button" className="process-control-button is-danger" disabled={unavailable} onClick={() => void openConfirmation("shutdown")}>{s.shutdown}</button>
    </div>
    {status ? <span className="process-control-status" role="status">{status}</span> : null}
    {feedback ? <span className="process-control-error" role="alert">{feedback}</span> : null}
    {confirmation ? <LifecycleDialog action={confirmation} activeJobs={activeJobs} busy={requesting} onCancel={() => setConfirmation(null)} onConfirm={() => void submit(confirmation)} /> : null}
  </div>;
}

function LifecycleDialog({ action, activeJobs, busy, onCancel, onConfirm }: {
  action: LifecycleAction;
  activeJobs: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const title = useId();
  const body = useId();
  const backdropDown = useRef(false);
  const backdropClick = useRef(false);
  const previous = useRef<HTMLElement | null>(null);

  useEffect(() => {
    previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.showModal();
    cancel.current?.focus();
    return () => {
      dialog.current?.close();
      if (previous.current?.isConnected) previous.current.focus();
    };
  }, []);

  const restart = action === "restart";
  const heading = restart ? s.restartConfirmTitle : s.shutdownConfirmTitle;
  const description = restart ? s.restartConfirmBody : s.shutdownConfirmBody;
  return <dialog ref={dialog} className={`terminal-confirm lifecycle-confirm ${restart ? "" : "is-shutdown"}`} aria-labelledby={title} aria-describedby={body}
    onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}
    onKeyDown={event => event.stopPropagation()}
    onPointerDown={event => { backdropDown.current = event.target === event.currentTarget; backdropClick.current = false; }}
    onPointerUp={event => {
      const rect = event.currentTarget.getBoundingClientRect();
      backdropClick.current = backdropDown.current && event.target === event.currentTarget &&
        (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom);
      backdropDown.current = false;
    }}
    onClick={event => { if (event.target === event.currentTarget && backdropClick.current && !busy) onCancel(); backdropClick.current = false; }}>
    <h2 id={title}>{heading}</h2>
    <p id={body}>{description}</p>
    {restart && activeJobs > 0 ? <p className="process-control-job-warning">{s.lifecycleJobsWarning.replace("{n}", String(activeJobs))}</p> : null}
    {busy ? <p role="status">{s.lifecycleSending}</p> : null}
    <div className="terminal-confirm-actions">
      <button ref={cancel} type="button" className="text-button" disabled={busy} onClick={onCancel}>{controlText.cancel}</button>
      <button type="button" className="process-control-primary" disabled={busy} onClick={onConfirm}>{busy ? s.lifecycleSending : restart ? s.restartNow : s.shutdownNow}</button>
    </div>
  </dialog>;
}
