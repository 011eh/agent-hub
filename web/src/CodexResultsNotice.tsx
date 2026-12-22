import { createContext, Fragment, useContext, useRef, useState, useSyncExternalStore } from "react";
import type { Job, SessionMeta, UncollectedCodexResult } from "./model";
import { catalog, ControlRequestError, controlApi, recordJob } from "./data";
import { composerDisabledReason, rememberTerminalConsent, staleSessionReason, terminalNeedsConfirmation } from "./controlState";
import { ComposerVariant, TerminalConfirm } from "./Composer";
import { composerText, controlText as t, locale, text } from "./strings";
import { CopyButton } from "./components";
import { Icon } from "./icons";

interface ResultsProps {
  session: SessionMeta; continueDisabledReason?: string; dismissDisabledReason?: string;
}

/** Scrolls the session list to a session and flashes its row, like double-clicking a tab. */
export const RevealSession = createContext<((id: string) => void) | undefined>(undefined);

function busy(session: SessionMeta) {
  return session.status === "running" || session.status === "compacting" || session.status === "waiting_approval";
}

export function CodexResultsNotice(props: ResultsProps) {
  // The embedded composer shares the board with the card and its details panel.
  if (useContext(ComposerVariant) === "embedded" || busy(props.session)) return null;
  return <CodexResults {...props} />;
}

export function BoardCodexResults({ session, compact }: { session: SessionMeta; compact?: boolean }) {
  const { machines, controlAllowed, connection } = useSyncExternalStore(catalog.subscribe, catalog.snapshot);
  const machine = machines.find(item => item.name === session.machine);
  const local = machine?.local === true;
  const online = connection.state === "connected" && machine?.online !== false;
  const access = { local, allowed: controlAllowed, remoteAllowed: machine?.controlAllowed };
  const unavailable = !controlAllowed ? t.denied : !local && machine?.controlAllowed === false ? composerText.remoteReason :
    !online ? t.disconnected : session.stale ? staleSessionReason(session) : busy(session) ? t.runningReason : undefined;
  return <CodexResults session={session} compact={compact}
    continueDisabledReason={composerDisabledReason(session, online, access) ?? unavailable} dismissDisabledReason={unavailable} />;
}

function CodexResults({ session, continueDisabledReason, dismissDisabledReason, compact }: ResultsProps & { compact?: boolean }) {
  const results = session.uncollectedCodexResults ?? [];
  const sessions = useSyncExternalStore(catalog.subscribe, () => catalog.value.sessions);
  const reveal = useContext(RevealSession);
  // Results of a peer name its own machine, so they are matched by native id.
  const locate = (result: UncollectedCodexResult) => {
    const target = reveal && (sessions.find(item => item.sessionId === result.sessionId)
      ?? sessions.find(item => item.machine === session.machine && item.nativeId === result.nativeId));
    return target && { title: `${t.locateSession}\n${target.title || target.nativeId}`, onClick: () => reveal(target.sessionId) };
  };  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [confirmJobs, setConfirmJobs] = useState<string[]>();
  const inFlight = useRef(false);
  const act = async (action: "continue" | "dismiss", jobs: string[], confirmed = false) => {
    if (inFlight.current || !jobs.length || (action === "continue" ? continueDisabledReason : dismissDisabledReason)) return;
    if (action === "continue" && !confirmed && terminalNeedsConfirmation(session)) {
      setConfirmJobs(jobs);
      return;
    }
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      const result = await controlApi<Job | { handled: true }>(`/api/sessions/${encodeURIComponent(session.sessionId)}/codex-results/${action}`, {
        method: "POST", body: JSON.stringify({ jobs, ...(confirmed || session.terminal?.state === "open" ? { confirmTerminal: true } : {}) }),
      });
      if ("id" in result && !catalog.value.jobs.some(job => job.id === result.id)) recordJob(result);
      const handled = new Set(jobs);
      catalog.update({ ...catalog.value, sessions: catalog.value.sessions.map(meta => meta.sessionId === session.sessionId
        ? { ...meta, uncollectedCodexResults: meta.uncollectedCodexResults?.filter(item => !handled.has(item.job)) } : meta) });
    } catch (reason) {
      if (action === "continue" && reason instanceof ControlRequestError && reason.code === "terminal_open") setConfirmJobs(jobs);
      else setError(reason instanceof Error ? reason.message : t.requestFailed);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };
  if (!results.length) return null;
  const jobs = results.map(result => result.job);
  const confirming = confirmJobs?.filter(job => jobs.includes(job));
  const summary = locale === "zh" ? `${results.length} 个委派结果待收取` :
    `${results.length} delegated ${results.length === 1 ? "result" : "results"} ready`;
  return <section className={compact ? "sc-codex-results" : "codex-results-notice"} aria-label={t.uncollectedCodexResults} role="status">
    {compact ? <>
      <span className={error ? "sc-line codex-results-error" : "sc-line sc-warning"}
        role={error ? "alert" : undefined} title={error || summary}>{error || summary}</span>
      {results.map(result => {
        const target = locate(result);
        return <Fragment key={result.job}>
          {target && <button type="button" className="codex-result-locate" {...target} aria-label={`${t.locateSession} · ${result.tag || result.job}`}><Icon name="list" size={13} /></button>}
          {result.nativeId && <CopyButton value={result.nativeId}
            accessibleLabel={`${text.copySessionId} · ${result.tag || result.job}`}
            title={`${text.copySessionId}\n${result.nativeId}`} />}
        </Fragment>;
      })}
    </> :
      <div className="codex-results-summary"><Icon name="alert" size={14} /><strong>{t.uncollectedCodexResults}</strong>
        <ul>{results.map(result => {
          const target = locate(result);
          const label = result.state === "completed" ? t.jobResultCompleted
            : result.state === "cancelled" ? t.jobResultCancelled
              : result.code === 0 ? t.codexResultSucceeded : t.codexResultFailed.replace("{code}", String(result.code));
          return <li key={result.job}>{target
            ? <button type="button" className="codex-result-name codex-result-locate" {...target}>{result.tag || result.job}</button>
            : <span className="codex-result-name" title={result.job}>{result.tag || result.job}</span>}
          <span className={result.state === "completed" || result.code === 0 ? "codex-result-success" : "codex-result-failure"}>{label}</span>
          {result.nativeId && <CopyButton value={result.nativeId} accessibleLabel={`${text.copySessionId} · ${result.tag || result.job}`}
            title={`${text.copySessionId}\n${result.nativeId}`} />}
        </li>})}</ul>
      </div>}
    <div className="codex-results-actions">
      <button type="button" className="text-button" disabled={pending || Boolean(confirming?.length) || Boolean(continueDisabledReason)} title={continueDisabledReason}
        onClick={() => void act("continue", jobs)}>{t.continueCodexResults}</button>
      <button type="button" className="text-button" disabled={pending || Boolean(confirming?.length) || Boolean(dismissDisabledReason)} title={dismissDisabledReason}
        onClick={() => void act("dismiss", jobs)}>{t.dismissCodexResults}</button>
    </div>
    {!compact && error ? <div className="codex-results-error" role="alert">{error}</div> : null}
    {confirming?.length && !continueDisabledReason ? <TerminalConfirm fork={false} onCancel={() => setConfirmJobs(undefined)} onConfirm={remember => {
      if (remember) rememberTerminalConsent(session.sessionId);
      setConfirmJobs(undefined);
      void act("continue", confirming, true);
    }} /> : null}
  </section>;
}
