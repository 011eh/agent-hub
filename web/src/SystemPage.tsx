import { dateLocale } from "./strings";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { MachineMeta, SessionMeta } from "./model";
import type { SystemHealth, McpInfo, McpCallEntry, McpSessionEntry, HubLogEntry, LogLevel, SettingsView } from "../../src/model/system";
import type { PeerErrorCategory } from "../../src/model/system";
import { SettingsLocalOnly, SettingsPanel } from "./SettingsPanel";
import { AccountQuotas } from "./SessionDetails";
import { machineDisplayName } from "./MachineBadge";
import { CopyButton } from "./components";
import { Icon } from "./icons";
import { sessionRelativeTime } from "./utils";
import { systemText as s } from "./strings";
import { JobsList } from "./ControlUI";
import { useCatalog } from "./data";

export type SystemTab = "status" | "jobs" | "mcp" | "logs" | "settings";
const tabs: SystemTab[] = ["status", "mcp", "jobs", "logs", "settings"];
const exactTime = (value?: string) => value ? new Date(value).toLocaleString(dateLocale, { hour12: false }) : "—";
const time = (value: string) => new Date(value).toLocaleTimeString(dateLocale, { hour12: false });
function elapsed(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}${s.hours} ${Math.floor(seconds / 60) % 60}${s.minutesUnit}`;
  return `${Math.floor(seconds / 60)}${s.minutesUnit} ${seconds % 60}${s.seconds}`;
}
function host(url?: string) { try { return url ? new URL(url).host : "—"; } catch { return url ?? "—"; } }
function Section({ title, children, className = "", aside }: { title: string; children: ReactNode; className?: string; aside?: ReactNode }) {
  return <section className={`system-section ${className}`}><div className="system-section-heading"><h2>{title}</h2>{aside}</div>{children}</section>;
}
function State({ ok, children, pending = false, muted = false }: { ok: boolean; children: ReactNode; pending?: boolean; muted?: boolean }) {
  return <span className={`system-state ${muted ? "is-muted" : pending ? "is-pending" : ok ? "is-ready" : "is-error"}`}><span aria-hidden="true">{muted ? "–" : pending ? "◐" : ok ? "●" : "○"}</span>{children}</span>;
}
function Empty({ children, hint }: { children: ReactNode; hint?: string }) {
  return <div className="system-empty"><span>{children}</span>{hint ? <p>{hint}</p> : null}</div>;
}
/** Localized peer error; falls back to matching the raw text for peers reported without a category. */
export function peerErrorText(machine: Pick<MachineMeta, "error" | "errorCategory">): string | undefined {
  if (!machine.error && !machine.errorCategory) return undefined;
  const category = machine.errorCategory ?? categorize(machine.error ?? "");
  return { timeout: s.peerErrTimeout, refused: s.peerErrRefused, unauthorized: s.peerErrUnauthorized, bad_response: s.peerErrBadResponse }[category];
}
function categorize(error: string): Exclude<PeerErrorCategory, "ok"> {
  const lower = error.toLowerCase();
  if (/timeout|timed out|aborted/.test(lower)) return "timeout";
  if (/\b(401|403)\b|unauthorized|forbidden/.test(lower)) return "unauthorized";
  if (/refused|connect|fetch failed|enotfound|ehostunreach/.test(lower)) return "refused";
  return "bad_response";
}
function Machine({ machine }: { machine: MachineMeta }) {
  const disabled = machine.disabled === true;
  const error = disabled ? undefined : peerErrorText(machine);
  const identity = `${machine.hostname || s.unknownHost} · ${machine.name}`;
  return <div className="system-peer">
    <div className="system-item-heading"><strong className="system-truncate" title={identity}>{machineDisplayName(machine)}</strong>
      {disabled ? <State ok={false} muted>{s.disabled}</State> : <State ok={machine.online}>{machine.online ? s.online : s.offline}</State>}
    </div>
    <div className="system-secondary mono" title={identity}>{identity}</div>
    <div className="system-secondary system-peer-meta"><span title={machine.url}>{host(machine.url)}</span>
      {disabled ? null : <span title={machine.lastSuccessAt ? exactTime(machine.lastSuccessAt) : undefined}>
        {machine.lastSuccessAt ? `${s.lastSuccess} ${sessionRelativeTime(machine.lastSuccessAt, Date.now())}` : s.never}
      </span>}
    </div>
    {error ? <p className="system-error-message" title={machine.error}>{error}</p> : null}
  </div>;
}

function Status({ data, hiddenEmpty, machines }: { data: SystemHealth; hiddenEmpty: number; machines: MachineMeta[] }) {
  const localMachine = machines.find(machine => machine.local);
  const machine = localMachine ?? { name: data.machine, label: data.machineLabel, hostname: data.hostname, local: true, online: true };
  const peers = data.peers.map(peer => machines.find(machine => machine.name === peer.name) ?? peer);
  const identity = [machine.hostname || data.hostname, machine.name].filter(Boolean).join(" · ");
  return <div className="system-stack">
    <Section title={s.process} aside={<State ok>{s.online}</State>}>
      <dl className="system-metrics">
        <div><dt>{s.uptime}</dt><dd>{elapsed(data.uptimeMs)}</dd></div>
        <div><dt>{s.memory}</dt><dd>{Math.round(data.rss / 1048576)} <small>MB</small></dd></div>
        <div><dt>{s.pid}</dt><dd className="mono">{data.pid}</dd></div>
        <div><dt>{s.version}</dt><dd className="mono">{data.version}</dd></div>
      </dl>
      <div className="system-process-meta"><div><span>{s.machine}</span><strong title={identity}>{machineDisplayName(machine)}</strong><code title={identity}>{identity}</code></div><div><span>{s.started}</span><time dateTime={data.startedAt}>{exactTime(data.startedAt)}</time></div></div>
    </Section>
    <div className="system-two-columns">
      <Section title={s.sources}>
        {data.sources.length ? data.sources.map(source => <div className="system-source" key={source.kind}><div className="system-item-heading"><strong>{source.kind}</strong><State pending={source.state === "starting"} ok={source.state === "ready"}>{s[source.state]}</State></div><span className="system-secondary">{source.sessions} {s.sessions}</span>{source.error ? <p className="system-error-message" title={source.error}>{source.error}</p> : null}</div>) : <Empty>{s.noSources}</Empty>}
        <p className="system-secondary system-empty-count" title={s.hiddenEmptyHint}>{s.hiddenEmpty.replace("{n}", String(hiddenEmpty))}</p>
      </Section>
      <Section title={s.peers}>{peers.length ? peers.map(machine => <Machine key={machine.name} machine={machine} />) : <Empty>{s.noPeers}</Empty>}</Section>
    </div>
    <AccountQuotas machines={[machine, ...peers]} />
    <Section title={s.observer}>{data.codexAppServer.length ? data.codexAppServer.map(connection => <div className="system-peer" key={connection.url}><div className="system-item-heading"><code className="system-truncate" title={connection.url}>{connection.url}</code><State ok={connection.connected}>{connection.connected ? s.connected : s.disconnected}</State></div><div className="system-secondary">{s.attached}</div>{connection.threads.length ? <div className="system-thread-list">{connection.threads.map(thread => <code title={thread} key={thread}>{thread}</code>)}</div> : <div className="system-secondary">{s.noThreads}</div>}{connection.lastError ? <p className="system-error-message" title={connection.lastError}>{connection.lastError}</p> : null}</div>) : <Empty>{s.noObservers}</Empty>}</Section>
  </div>;
}

function Mcp({ info, calls, usage, sessions }: { info: McpInfo; calls: McpCallEntry[]; usage: McpSessionEntry[]; sessions: SessionMeta[] }) {
  const [minutes, setMinutes] = useState(15);
  const clients = new Map<string, { count: number; last: string }>();
  for (const call of calls) {
    if (Date.parse(call.time) < Date.now() - minutes * 60000) continue;
    const name = call.client || s.clientFallback;
    const client = clients.get(name) ?? { count: 0, last: call.time };
    client.count++;
    if (call.time > client.last) client.last = call.time;
    clients.set(name, client);
  }
  const claude = `claude mcp add --scope user --transport http agenthub ${info.url}`;
  const codex = `[mcp_servers.agenthub]\nurl = "${info.url}"`;
  return <div className="system-stack">
    <Section title={s.connection}><div className="system-endpoint"><code>{info.url}</code><CopyButton value={info.url} /></div><div className="system-config-grid"><div className="system-config"><div><strong>Claude Code</strong><CopyButton value={claude} label={s.copyClaude} /></div><pre>{claude}</pre></div><div className="system-config"><div><strong>Codex</strong><CopyButton value={codex} label={s.copyCodex} /></div><pre>{codex}</pre></div></div><details className="system-tool-disclosure"><summary>{s.tools} <Icon name="chevronRight" /></summary><dl className="system-tool-list">{info.tools.map(tool => <div key={tool.name}><dt><code>{tool.name}</code></dt><dd>{tool.description}</dd></div>)}</dl></details></Section>
    <Section title={s.recent.replace("{n}", String(minutes))} aside={<div className="segmented system-segmented" role="group" aria-label={s.minutes}>{[5, 15, 60].map(n => <button key={n} type="button" className={minutes === n ? "selected" : ""} aria-pressed={minutes === n} onClick={() => setMinutes(n)}>{n} {s.minutesUnit}</button>)}</div>}><p className="system-secondary system-note">{s.stateless}</p>{clients.size ? <div className="system-clients">{[...clients].sort((a, b) => b[1].last.localeCompare(a[1].last)).map(([name, client]) => <div className="system-client" key={name}><strong title={name}>{name}</strong><span>{client.count} {s.requests}</span><time title={exactTime(client.last)}>{time(client.last)}</time></div>)}</div> : <Empty>{s.clientsEmpty}</Empty>}</Section>
    <Section title={s.calls}><div className="system-call-list">{calls.length ? [...calls].reverse().map(call => <details className="system-call" key={call.id}><summary><time title={exactTime(call.time)}>{time(call.time)}</time><div className="system-call-name"><code title={call.tool || call.method}>{call.tool || call.method}</code><span title={call.client}>{call.client || s.clientFallback}</span></div><State ok={call.ok}>{call.ok ? s.ok : s.failed}</State><span className="system-call-duration">{call.durationMs} ms</span><Icon name="chevronRight" /></summary><dl className="system-call-details"><div><dt>{s.method}</dt><dd>{call.method}</dd></div><div><dt>{s.client}</dt><dd>{call.client || s.clientFallback}</dd></div><div><dt>{s.remote}</dt><dd>{call.remote || "—"}</dd></div><div><dt>{s.response}</dt><dd>{call.responseBytes.toLocaleString(dateLocale)} {s.bytes}</dd></div><div className="system-call-args"><dt>{s.args}</dt><dd><code>{call.args || s.noArgs}</code></dd></div>{call.error ? <div className="system-call-args"><dt>{s.error}</dt><dd className="system-error-message">{call.error}</dd></div> : null}</dl></details>) : <Empty hint={s.noCallsHint}>{s.noCalls}</Empty>}</div></Section>
    <Section title={s.usage}><p className="system-secondary system-note">{s.usageHint}</p>{usage.length ? usage.map(entry => { const meta = sessions.find(session => session.sessionId === entry.sessionId); return <a className="system-usage" key={entry.sessionId} href={`#/s/${encodeURIComponent(entry.sessionId)}?call=${encodeURIComponent(entry.call ?? "")}&seq=${entry.seq ?? 0}`} title={`${s.openCall} · ${entry.sessionId}`}><div><strong>{meta?.title || entry.sessionId}</strong><span className="system-secondary mono">{entry.sessionId}</span></div><span className="system-secondary">{entry.count} {s.callsCount}<time title={exactTime(entry.lastCall)}>{time(entry.lastCall)}</time></span><Icon name="chevronRight" /></a>; }) : <Empty>{s.usageEmpty}</Empty>}</Section>
  </div>;
}

function Logs({ entries, follow, setFollow }: { entries: HubLogEntry[]; follow: boolean; setFollow: (value: boolean) => void }) {
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState<LogLevel | "">("");
  const scroll = useRef<HTMLDivElement>(null);
  const visible = entries.filter(entry => (!level || entry.level === level) && `${entry.message} ${entry.component}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  useEffect(() => { if (follow && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }, [entries, follow, query, level]);
  return <div className="system-log-panel"><div className="system-log-toolbar"><div className="system-search"><Icon name="search" /><input type="search" aria-label={s.filter} placeholder={s.filter} value={query} onChange={event => setQuery(event.target.value)} /></div><div className="segmented system-segmented" role="group" aria-label={s.level}>{([["", s.allLevels], ["info", s.info], ["warn", s.warn], ["error", s.errorLevel]] as const).map(([value, label]) => <button key={value || "all"} type="button" className={level === value ? "selected" : ""} aria-pressed={level === value} onClick={() => setLevel(value as LogLevel | "")}>{label}</button>)}</div><button className={`system-follow ${follow ? "selected" : ""}`} aria-pressed={follow} title={follow ? s.pause : s.resume} onClick={() => setFollow(!follow)}><Icon name={follow ? "arrowDown" : "refresh"} />{follow ? s.follow : s.paused}</button></div><p className="system-secondary system-note">{s.logsHint}</p><div className="system-log-scroll" ref={scroll} onWheel={event => { if (event.deltaY < 0) setFollow(false); }}>{visible.length ? visible.map((entry, index) => <div className={`system-log-line level-${entry.level}`} key={`${entry.time}-${index}`}><time title={exactTime(entry.time)}>{time(entry.time)}</time><span className="system-log-level">{entry.level}</span><span className="system-log-component">{entry.component}</span><span className="system-log-message" title={entry.message}>{entry.message}</span><CopyButton label={undefined} title={s.copyLine} value={`${entry.time} ${entry.level} ${entry.component} ${entry.message}`} /></div>) : <Empty>{entries.length ? s.noMatch : s.logEmpty}</Empty>}</div></div>;
}

export function SystemPage({ tab, sessions, onBack }: { tab: SystemTab; sessions: SessionMeta[]; onBack: () => void }) {
  const { machines } = useCatalog();
  const [health, setHealth] = useState<SystemHealth>();
  const [info, setInfo] = useState<McpInfo>();
  const [calls, setCalls] = useState<McpCallEntry[]>([]);
  const [usage, setUsage] = useState<McpSessionEntry[]>([]);
  const [logs, setLogs] = useState<HubLogEntry[]>([]);
  const [settings, setSettings] = useState<SettingsView | "forbidden">();
  const [error, setError] = useState("");
  const [updated, setUpdated] = useState("");
  const [retry, setRetry] = useState(0);
  const [follow, setFollow] = useState(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const tablist = useRef<HTMLElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    if (tab === "jobs") { setError(""); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let disposed = false;
    const request = async <T,>(path: string, signal: AbortSignal): Promise<T> => {
      const response = await fetch(path, { signal });
      if (!response.ok) throw new Error(`${s.requestFailed} · HTTP ${response.status}`);
      return response.json() as Promise<T>;
    };
    const refresh = async () => {
      if (disposed || document.hidden || tab === "logs" && !follow) return;
      controller = new AbortController();
      const signal = controller.signal;
      try {
        if (tab === "status") {
          const value = await request<SystemHealth>("/api/health", signal);
          setHealth({ ...value, hostname: value.hostname || s.unknownHost, version: value.version || "—", peers: value.peers || [], codexAppServer: value.codexAppServer || [] });
        }
        if (tab === "mcp") {
          const values = await Promise.all([request<McpInfo>("/api/system/mcp", signal), request<McpCallEntry[]>("/api/system/mcp/calls", signal), request<McpSessionEntry[]>("/api/system/mcp/sessions", signal)]);
          if (!signal.aborted) { setInfo(values[0]); setCalls(values[1]); setUsage(values[2]); }
        }
        if (tab === "logs") setLogs(await request<HubLogEntry[]>("/api/system/logs", signal));
        if (tab === "settings") {
          setSettings(undefined);
          // Loaded once per visit so a refresh never replaces unsaved edits.
          const response = await fetch("/api/system/settings", { signal });
          if (response.status === 403) setSettings("forbidden");
          else if (!response.ok) throw new Error(`${s.requestFailed} · HTTP ${response.status}`);
          else setSettings(await response.json() as SettingsView);
        }
        if (!signal.aborted) { setError(""); setUpdated(new Date().toISOString()); }
      } catch (reason) { if (!signal.aborted) setError(reason instanceof Error ? reason.message : s.requestFailed); }
      finally { if (!disposed && !document.hidden && !(tab === "logs" && !follow) && tab !== "settings") timer = setTimeout(() => void refresh(), 5000); }
    };
    const visibility = () => { if (tab === "settings") return; clearTimeout(timer); controller?.abort(); if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", visibility);
    void refresh();
    return () => { disposed = true; clearTimeout(timer); controller?.abort(); document.removeEventListener("visibilitychange", visibility); };
  }, [tab, retry, follow]);
  const loading = tab !== "jobs" && !error && (tab === "status" ? !health : tab === "mcp" ? !info : tab === "settings" ? !settings : !updated);
  return <div className="system-page">
    <header className="system-header"><div><h1 ref={heading} tabIndex={-1}>{s.page}</h1><span className="system-secondary">{s.localOnly}</span></div><button className="system-close" onClick={onBack} aria-label={s.close} title={`${s.close} · Esc`}><Icon name="x" size={16} /></button></header>
    <nav className="system-tabs" role="tablist" aria-label={s.page} ref={tablist} onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const index = tabs.indexOf(tab);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length;
      location.hash = `#/system/${tabs[next]}`;
      tablist.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
    }}>{tabs.map(value => <button key={value} id={`system-tab-${value}`} role="tab" aria-controls="system-panel" aria-selected={tab === value} tabIndex={tab === value ? 0 : -1} className={tab === value ? "selected" : ""} onClick={() => { location.hash = `#/system/${value}`; }}>{s[value]}</button>)}<span className="system-updated" title={exactTime(updated)}>{updated ? `${s.updated} ${time(updated)}` : ""}</span></nav>
    <div className={`system-content ${tab === "logs" ? "system-content-logs" : ""}`} id="system-panel" role="tabpanel" aria-labelledby={`system-tab-${tab}`}>
      {error ? <div className="inline-error" role="status">{error}<button className="text-button" onClick={() => setRetry(value => value + 1)}>{s.retry}</button></div> : null}
      {loading ? <div className="system-skeleton" role="status" aria-label={s.loading}><div /><div /><div /></div> : null}
      {tab === "status" && health ? <Status data={health} machines={machines} hiddenEmpty={sessions.filter(session => session.empty === true && session.status !== "running" && session.status !== "waiting_approval").length} /> : null}
      {tab === "jobs" ? <JobsList /> : null}
      {tab === "mcp" && info ? <Mcp info={info} calls={calls} usage={usage} sessions={sessions} /> : null}
      {tab === "logs" && !loading ? <Logs entries={logs} follow={follow} setFollow={setFollow} /> : null}
      {tab === "settings" && settings === "forbidden" ? <SettingsLocalOnly /> : null}
      {tab === "settings" && settings && settings !== "forbidden" ? <SettingsPanel view={settings} onSaved={setSettings} /> : null}
    </div>
  </div>;
}
