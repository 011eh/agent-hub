import { dateLocale } from "./strings";
import { useEffect, useRef, useState } from "react";
import type { ReactNode, Ref } from "react";
import type { AccountLimits, MachineMeta, SessionMeta, TokenUsage } from "./model";
import { api, useCatalog } from "./data";
import { machineDisplayName } from "./MachineBadge";
import { sharedLimits, type SharedLimits } from "./quotaAccounts";
import { CopyButton } from "./components";
import { Icon, type IconName } from "./icons";
import { detailText as s, text } from "./strings";
import { contextText } from "./strings";
import { ContextBreakdown } from "./ContextBreakdown";
import { exactTime, formatTokens } from "./utils";
import { KindIcon } from "./brandIcons";

export function formatDuration(value: number) {
  const minutes = Math.floor(value / 60000);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  if (minutes) return `${minutes}m ${Math.floor(value / 1000) % 60}s`;
  return `${Math.floor(value / 1000)}s`;
}
/** The date is part of the label unless it is today, so an old report is not read as a current one. */
const shortTime = (value: string) => new Date(value).toLocaleString(dateLocale, { ...(new Date(value).toDateString() === new Date().toDateString() ? {} : { month: "numeric", day: "numeric" }), hour: "2-digit", minute: "2-digit", hour12: false });

function useLimits(active: boolean) {
  const [limits, setLimits] = useState<AccountLimits[]>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController;
    const refresh = async () => {
      if (disposed || document.hidden) return;
      controller = new AbortController();
      try {
        const value = await api<AccountLimits[]>("/api/limits", controller.signal);
        if (!disposed) { setLimits(value); setError(""); }
      } catch (reason) {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : s.limitsError);
      } finally { if (!disposed) timer = setTimeout(() => void refresh(), 5000); }
    };
    const visible = () => { clearTimeout(timer); controller?.abort(); if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", visible);
    void refresh();
    return () => { disposed = true; clearTimeout(timer); controller?.abort(); document.removeEventListener("visibilitychange", visible); };
  }, [active, retry]);
  return { limits, error, retry: () => setRetry(value => value + 1) };
}

/** Without limits the empty bars are drawn at once, so the first report only moves them instead of replacing a loading block. */
export function QuotaBars({ limits }: { limits?: AccountLimits }) {
  if (!limits) return <div className="quota-bars" aria-busy="true">{[s.fiveHour, s.sevenDay].map((label, index) => <div className="quota-window" key={index}>
    <div className="quota-caption"><span>{label}</span><span>{s.remaining} <strong>—</strong></span></div>
    <div className="quota-track" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100}><span style={{ transform: "scaleX(0)" }} /></div>
  </div>)}</div>;
  const windows = [limits.primary, limits.secondary].filter(value => value && value.windowMinutes > 0 && Number.isFinite(value.usedPercent));
  if (!windows.length) return null;
  return <div className="quota-bars">{windows.map((window, index) => {
    const remaining = Math.max(0, Math.min(100, 100 - window!.usedPercent));
    const label = window!.windowMinutes === 10080 ? s.sevenDay : window!.windowMinutes === 300 ? s.fiveHour : `${formatDuration(window!.windowMinutes * 60000)}`;
    return <div className={`quota-window ${remaining < 20 ? "quota-low" : ""}`} key={index}>
      <div className="quota-caption"><span>{label}</span><span>{s.remaining} <strong>{+remaining.toFixed(1)}%</strong></span></div>
      <div className="quota-track" role="meter" aria-label={`${label} ${s.remaining}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining}><span style={{ transform: `scaleX(${remaining / 100})` }} /></div>
      {window!.resetsAt ? <time dateTime={window!.resetsAt} title={exactTime(window!.resetsAt)}>{shortTime(window!.resetsAt)} {s.reset}</time> : null}
    </div>;
  })}</div>;
}

export function AccountQuotas({ machine, kind, machines, active = true, groupByMachine = false }: { machine?: string; kind?: string; machines?: MachineMeta[]; active?: boolean; groupByMachine?: boolean }) {
  const { limits, error, retry } = useLimits(active);
  const reported = limits && sharedLimits(limits.filter(value => (!kind || value.kind === kind) && (value.primary || value.secondary)))
    .filter(value => !machine || value.machines.includes(machine));
  const groupedLimits = new Map<string, SharedLimits[]>();
  const peerOf = (name: string) => machines?.find(item => item.name === name);
  const names = (value: SharedLimits) => value.machines.map(name => machineDisplayName(peerOf(name)) || name).join(" · ");
  if (groupByMachine) for (const value of reported ?? []) {
    const key = value.machines.join(" ");
    groupedLimits.set(key, [...groupedLimits.get(key) ?? [], value]);
  }
  if (!error && limits && !reported?.length && machine) return null;
  // Same key as the first real row, so React keeps the node and the bar animates to the reported value.
  const pendingRow = !limits && !error ? <div className="account-quota" key={machine && kind ? `${machine}:${kind}` : "pending"}><QuotaBars /></div> : null;
  return <section className={`account-quotas ${machine ? "" : "system-section"}`} aria-label={s.quota}>
    <h2>{s.quota}</h2>
    {error ? <div className="inline-error" role="status"><span title={error}>{s.limitsError}</span><button className="text-button" onClick={retry}>{text.retry}</button></div> : null}
    {groupByMachine ? pendingRow ? [pendingRow] : [...groupedLimits].map(([key, values]) => {
      const stale = values.every(value => peerOf(value.machine)?.online === false);
      return <div className="account-quota account-quota-group" key={key}><div className="quota-account-heading"><strong title={names(values[0])}>{names(values[0])}</strong>{stale ? <span>{text.offline} · {text.stale}</span> : null}</div>
        {values.map(value => <div className="account-quota-kind" key={`${value.machine}:${value.kind}`}><span>{value.kind}</span><QuotaBars limits={value} /><span className="quota-updated" title={exactTime(value.updatedAt)}>{s.updated} {shortTime(value.updatedAt)}</span></div>)}
      </div>;
    }) : pendingRow ? [pendingRow] : reported?.map(value => {
      const peer = machines?.find(item => item.name === value.machine);
      return <div className="account-quota" key={`${value.machine}:${value.kind}`}>
        {!machine ? <div className="quota-account-heading"><strong title={names(value)}>{names(value)}</strong><span>{value.kind}{peer && !peer.online ? ` · ${text.offline} · ${text.stale}` : ""}</span></div> : null}
        <QuotaBars limits={value} />
        <span className="quota-updated" title={exactTime(value.updatedAt)}>{s.updated} {shortTime(value.updatedAt)}</span>
      </div>;
    })}
    {limits && !reported?.length && !machine ? <p className="system-empty">{s.noLimits}</p> : null}
  </section>;
}

function Row({ label, children, title, copy, copyLabel, copyIcon }: { label: string; children?: ReactNode; title?: string; copy?: string; copyLabel?: string; copyIcon?: IconName }) {
  if (children === undefined || children === null || children === "") return null;
  return <div className="detail-row"><dt>{label}</dt><dd title={title ?? (typeof children === "string" ? children : undefined)}><span>{children}</span>{copy ? <CopyButton value={copy} title={copyLabel} accessibleLabel={copyLabel} icon={copyIcon} /> : null}</dd></div>;
}

function Tokens({ usage }: { usage: TokenUsage }) {
  return <dl className="detail-token-grid">{(["input", "output", "cachedInput", "cacheWriteInput", "reasoningOutput", "total"] as const).map(key => usage[key] === undefined ? null : <div key={key}><dt>{s[key]}</dt><dd title={usage[key]!.toLocaleString("en-US")}>{formatTokens(usage[key]!)}</dd></div>)}</dl>;
}

export function SessionDetailsPanel({ session, focusContext, onClose, panelRef, resume }: {
  session: SessionMeta;
  focusContext: boolean;
  onClose: () => void;
  panelRef: Ref<HTMLDivElement>;
  resume?: string;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const contextHeading = useRef<HTMLHeadingElement>(null);
  const details = session.details;
  const context = session.context;
  const machineName = machineDisplayName(useCatalog().machines.find(machine => machine.name === session.machine));
  useEffect(() => { (focusContext ? contextHeading.current : heading.current)?.focus(); }, [focusContext]);
  if (focusContext) return <div className="session-details-panel context-popover" id="session-details" ref={panelRef} role="dialog" aria-labelledby="context-breakdown-heading">
    <div className="details-heading"><h2 id="context-breakdown-heading" ref={contextHeading} tabIndex={-1}>{contextText.heading}</h2><button className="header-icon-button" onClick={onClose} aria-label={contextText.close} title={contextText.close}><Icon name="x" size={15} /></button></div>
    <div className="details-scroll"><ContextBreakdown context={context} stale={session.stale} /></div>
  </div>;
  const model = [details?.model?.displayName, details?.model?.id].filter((value, index, values) => value && values.indexOf(value) === index).join(" · ");
  const provider = details?.provider;
  const providerLabel = provider?.host ? [provider.id, provider.host].filter(Boolean).join(" · ") : provider?.id === "anthropic" ? s.anthropic : provider?.id;
  return <div className="session-details-panel" id="session-details" ref={panelRef} role="dialog" aria-labelledby="session-details-heading">
    <div className="details-heading"><div><h2 id="session-details-heading" tabIndex={-1} ref={heading}>{s.heading}</h2><span className="detail-kind"><KindIcon kind={session.kind} />{session.kind} · {machineName}{session.sourceMissing ? ` · ${s.sourceMissing}` : ""}</span></div><button className="header-icon-button" onClick={onClose} aria-label={s.close} title={s.close}><Icon name="x" size={15} /></button></div>
    <div className="details-scroll">
      <dl className="detail-rows">
        <Row label={s.model}>{model}</Row>
        <Row label={s.provider}>{providerLabel}</Row>
        <Row label={s.version}>{details?.clientVersion}</Row>
        <Row label={s.effort}>{details?.effort}</Row>
        <Row label={s.style}>{details?.outputStyle}</Row>
        <Row label={s.approval}>{details?.approvalPolicy}</Row>
        <Row label={s.sandbox}>{details?.sandbox}</Row>
        <Row label={s.originator}>{details?.originator}</Row>
        <Row label={s.source}>{details?.source}</Row>
        <Row label={session.kind === "codex" ? s.turnDuration : s.duration}>{details?.durationMs === undefined ? undefined : formatDuration(details.durationMs)}</Row>
        <Row label={s.apiDuration}>{details?.apiDurationMs === undefined ? undefined : formatDuration(details.apiDurationMs)}</Row>
        <Row label={provider?.host ? s.estimatedCost : s.cost} title={provider?.host ? s.costHint : undefined}>{details?.costUsd === undefined ? undefined : `$${details.costUsd.toFixed(2)}`}</Row>
        {details?.linesAdded !== undefined || details?.linesRemoved !== undefined ? <Row label={s.lines}><span className="detail-line-counts">{details.linesAdded !== undefined ? <span className="lines-added">+{details.linesAdded.toLocaleString(dateLocale)}</span> : null}{details.linesRemoved !== undefined ? <span className="lines-removed">−{details.linesRemoved.toLocaleString(dateLocale)}</span> : null}</span></Row> : null}
      </dl>
      {details?.tokens ? <section className="detail-section"><h3>{s.tokens}</h3><Tokens usage={details.tokens} /></section> : null}
      {details?.lastRequestTokens ? <details className="last-request detail-section"><summary>{s.lastRequest}<Icon name="chevronRight" /></summary><Tokens usage={details.lastRequestTokens} /></details> : null}
      <AccountQuotas machine={session.machine} kind={session.kind} />
      <section className="detail-section detail-session-meta"><dl className="detail-rows">
        <Row label={s.directory} copy={session.cwd} copyLabel={text.copyPath} copyIcon="folder">{session.cwd}</Row>
        <Row label={s.sessionId} copy={session.nativeId} copyLabel={text.copySessionId} copyIcon="file">{session.nativeId}</Row>
        <Row label={s.resume} copy={resume} copyLabel={text.copyResume} copyIcon="terminal">{resume}</Row>
        <Row label={s.started}>{session.startedAt ? exactTime(session.startedAt) : undefined}</Row>
        <Row label={s.updated}>{details?.updatedAt ? exactTime(details.updatedAt) : undefined}</Row>
      </dl></section>
    </div>
  </div>;
}
