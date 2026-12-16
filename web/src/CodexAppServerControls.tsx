import { useEffect, useId, useRef, useState } from "react";
import type { AppServerHealth } from "../../src/model/index";
import { authHeaders } from "./data";
import { controlText, systemText as s } from "./strings";
import "./processControls.css";

export function CodexAppServerRestart({ connection }: { connection: AppServerHealth }) {
  const [confirming, setConfirming] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [succeeded, setSucceeded] = useState(false);
  const [feedback, setFeedback] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const body = useId();

  useEffect(() => {
    if (confirming) dialog.current?.showModal();
    else dialog.current?.close();
  }, [confirming]);

  if (!connection.canRestart && !connection.restarting && !requesting && !feedback) return null;

  const restart = async () => {
    setRequesting(true);
    setSucceeded(false);
    setFeedback("");
    try {
      const response = await fetch("/api/system/codex/app-server/restart", {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: "{}",
      });
      if (!response.ok) {
        let detail = "";
        try { detail = (await response.json() as { error?: string }).error ?? ""; } catch { /* The server may return an empty response. */ }
        throw new Error(detail || `${s.restartCodexAppServerFailed} (HTTP ${response.status})`);
      }
      setSucceeded(true);
      setFeedback(s.restartCodexAppServerComplete);
    } catch (error) {
      setSucceeded(false);
      setFeedback(error instanceof Error ? error.message : s.restartCodexAppServerFailed);
    } finally {
      setRequesting(false);
      setConfirming(false);
    }
  };

  return <div className="system-codex-restart">
    <button
      type="button"
      className="process-control-button"
      disabled={requesting || connection.restarting || !connection.canRestart}
      onClick={() => { setSucceeded(false); setFeedback(""); setConfirming(true); }}
    >
      {requesting || connection.restarting ? s.restartingCodexAppServer : s.restartCodexAppServer}
    </button>
    {feedback ? <span className={succeeded ? "process-control-status" : "process-control-error"} role={succeeded ? "status" : "alert"}>{feedback}</span> : null}
    <dialog ref={dialog} className="terminal-confirm lifecycle-confirm" aria-labelledby={title} aria-describedby={body}
      onCancel={event => { event.preventDefault(); setConfirming(false); }}>
      <h2 id={title}>{s.restartCodexAppServerConfirmTitle}</h2>
      <p id={body}>{s.restartCodexAppServerConfirmBody}</p>
      {requesting ? <p role="status">{s.lifecycleSending}</p> : null}
      <div className="terminal-confirm-actions">
        <button type="button" className="text-button" disabled={requesting} onClick={() => setConfirming(false)}>{controlText.cancel}</button>
        <button type="button" className="process-control-primary" disabled={requesting} onClick={() => void restart()}>{requesting ? s.lifecycleSending : s.restartCodexAppServerNow}</button>
      </div>
    </dialog>
  </div>;
}
