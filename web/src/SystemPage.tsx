import { dateLocale } from "./strings";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { AppServerHealth, Job, MachineMeta, SessionMeta } from "./model";
import type { SystemHealth, McpInfo, McpCallEntry, McpSessionEntry, HubLogEntry, LogLevel, SettingsView } from "../../src/model/system";
import type { PeerErrorCategory } from "../../src/model/system";
import { SettingsLoadError, SettingsPanel, settingsPaths, BrowserPreferences } from "./SettingsPanel";
import { AccountQuotas } from "./SessionDetails";
import { MachineIcon, machineColorProps, machineDisplayName } from "./MachineBadge";
import { CopyButton } from "./components";
import { Icon } from "./icons";
import { exactTime as formatExactTime, sessionRelativeTime } from "./utils";
import { settingsText, statusText, systemText as s, text } from "./strings";
import { JobsList } from "./ControlUI";
import { authHeaders, useCatalog } from "./data";
import { readBrowserLogs } from "./browserLog";
import { ProcessControls } from "./ProcessControls";
import { CodexAppServerRestart } from "./CodexAppServerControls";
import { groupMcpHandshakes, groupRepeatedLogs, isUnsupportedMcpProbe, lowQuotaNotices, normalizeMcpProbeLog, recentFailedJobs, systemPageBatchSize, visibleMcpActivity } from "./systemPresentation";
import "./machineSwitch.css";
import "./systemPage.css";

export type SystemTab = "status" | "jobs" | "mcp" | "logs" | "settings";
const tabs: SystemTab[] = ["status", "mcp", "jobs", "logs", "settings"];
const exactTime = (value?: string) => formatExactTime(value) ?? "—";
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
function ClaudeStatus({ data }: { data: NonNullable<SystemHealth["claude"]> }) {
  return <>
    <div className="system-peer">
      <div className="system-item-heading"><strong>{s.hooks}</strong><span title={s.hookSettingsAtStart}><State ok={data.hooks.installed === true} muted={data.hooks.installed !== true}>{data.hooks.installed === undefined ? s.hookSettingsUnknown : data.hooks.installed ? s.hookInstalled : s.hookNotInstalled}</State></span></div>
      <div className="system-secondary">{data.hooks.lastReceivedAt ? <>{s.lastReport} <time dateTime={data.hooks.lastReceivedAt}>{exactTime(data.hooks.lastReceivedAt)}</time></> : s.noReports}</div>
    </div>
    <div className="system-peer">
      <div className="system-secondary">{s.liveSessions}</div>
      {data.sessions.length ? <div className="system-thread-list">{data.sessions.map(session => {
        const state = session.status === "idle" || session.status === "unknown" ? session.loaded ? s.hubProcess : s.terminalOpen : statusText[session.status];
        return <a className="system-item-heading" href={`#/s/${encodeURIComponent(session.sessionId)}`} title={session.title || session.sessionId} key={session.sessionId}><span className="system-truncate">{session.title || session.sessionId}</span><span className="system-secondary">{state}</span></a>;
      })}</div> : <div className="system-secondary">{s.noLiveSessions}</div>}
    </div>
  </>;
}
function CodexStatus({ data, connections, machine, sessionForThread }: {
  data: NonNullable<SystemHealth["codex"]>;
  connections: AppServerHealth[];
  machine: string;
  sessionForThread: (thread: string) => SessionMeta | undefined;
}) {
  const hooks = data.hooks;
  const label = hooks.state === "installed" ? s.hookInstalled : hooks.state === "not_installed" ? s.hookNotInstalled : hooks.state === "untrusted" ? s.hookUntrusted : hooks.state === "disabled" ? s.hookDisabled : s.hookStatusUnknown;
  const counts = [
    [s.hookTrustedCount, hooks.trusted], [s.hookUntrustedCount, hooks.untrusted], [s.hookDisabledCount, hooks.disabled],
  ].flatMap(([format, count]) => typeof count === "number" && count > 0 ? [String(format).replace("{n}", String(count))] : []);
  return <>
    {connections.length ? connections.map(connection => <div className="system-peer" key={connection.url}>
      <div className="system-item-heading system-codex-connection-heading"><code className="system-truncate" title={connection.url}>{connection.url}</code><State ok={connection.connected} pending={connection.restarting}>{connection.restarting ? s.restarting : connection.connected ? s.connected : s.disconnected}</State><CodexAppServerRestart connection={connection} /></div>
      <div className="system-secondary">{s.attached}</div>
      {connection.threads.length ? <div className="system-thread-list">{[...new Set(connection.threads)].map(thread => {
        const session = sessionForThread(thread);
        const sessionId = session?.sessionId ?? (thread.includes(":") ? thread : `${machine}:codex:${thread}`);
        const title = session?.title || thread;
        return <a href={`#/s/${encodeURIComponent(sessionId)}`} title={title} key={thread}>{title}</a>;
      })}</div> : <div className="system-secondary">{s.noThreads}</div>}
      {connection.lastError ? <p className="system-error-message" title={connection.lastError}>{connection.lastError}</p> : null}
    </div>) : <div className="system-secondary">{s.noObservers}</div>}
    <div className="system-peer">
      <div className="system-item-heading"><strong>{s.hooks}</strong><State ok={hooks.state === "installed"} muted={hooks.state === "unknown"}>{label}</State></div>
      {counts.length ? <div className="system-secondary">{counts.join(" · ")}</div> : null}
      {hooks.state === "untrusted" ? <p className="system-secondary">{s.hookTrustHint}</p> : null}
      <div className="system-secondary">{hooks.lastReceivedAt ? <>{s.lastReport} <time dateTime={hooks.lastReceivedAt}>{exactTime(hooks.lastReceivedAt)}</time></> : s.noReports}</div>
    </div>
  </>;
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
  const identity = machine.hostname || s.unknownHost;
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

function Status({ data, hiddenEmpty, machines, jobs, sessions }: { data: SystemHealth; hiddenEmpty: number; machines: MachineMeta[]; jobs: Job[]; sessions: SessionMeta[] }) {
  const localMachine = machines.find(machine => machine.local);
  const machine = localMachine ?? { name: data.machine, label: data.machineLabel, hostname: data.hostname, local: true, online: true };
  const seenPeerNames = new Set<string>();
  const peers = data.peers.map(peer => machines.find(machine => machine.name === peer.name) ?? peer).filter(peer => {
    const name = machineDisplayName(peer);
    if (seenPeerNames.has(name)) return false;
    seenPeerNames.add(name);
    return true;
  });
  const identity = machine.hostname || data.hostname;
  const attention = lowQuotaNotices(data);
  const offlinePeers = peers.filter(peer => peer.disabled !== true && (!peer.online || peer.errorCategory === "timeout"));
  const failedJobs = recentFailedJobs(jobs);
  const sessionForThread = (thread: string) => sessions.find(session => session.sessionId === thread) ?? sessions.find(session => session.nativeId === thread && session.machine === data.machine) ?? sessions.find(session => session.nativeId === thread);
  return <div className="system-stack system-status">
    {attention.length || offlinePeers.length || failedJobs.length ? <Section title={s.attention} className="system-attention"><ul>
      {attention.map(item => <li key={`${item.machine}:${item.kind}:${item.windowMinutes}`}>{s.lowQuota} · {machineDisplayName(machines.find(value => value.name === item.machine), item.machine)} · {item.kind} · {Math.max(0, item.remaining).toFixed(1)}%</li>)}
      {offlinePeers.map(peer => <li key={`peer:${peer.name}`}>{peer.errorCategory === "timeout" ? s.timeout : s.offline} · {machineDisplayName(peer)}</li>)}
      {failedJobs.map(job => {
        const label = `${s.recentFailedJobs} · ${job.prompt}`;
        return <li key={`job:${job.id}`} className="system-failed-job">
          {job.sessionId ? <a className="system-truncate" title={label} href={`#/s/${encodeURIComponent(job.sessionId)}`}>{label}</a>
            : <span className="system-truncate" title={label}>{label}</span>}
        </li>;
      })}
    </ul></Section> : null}
    <Section title={s.process} aside={<div className="system-process-heading-aside"><State ok>{s.online}</State><ProcessControls health={data} /></div>}>
      <div className="system-process-line">
        <span><b>{s.pid}</b> <code>{data.pid}</code></span><span><b>{s.uptime}</b> {elapsed(data.uptimeMs)}</span>
        <span><b>{s.memory}</b> {Math.round(data.rss / 1048576)} MB</span><span><b>{s.version}</b> <code>{data.version}</code></span>
        <span><b>{s.machine}</b> <strong title={identity}>{machineDisplayName(machine)}</strong></span><span><b>{s.started}</b> <time dateTime={data.startedAt}>{exactTime(data.startedAt)}</time></span>
      </div>
    </Section>
    <div className="system-two-columns">
      <Section title={s.sources}>
        {data.sources.length ? data.sources.map(source => <div className="system-source" key={source.kind}><div className="system-item-heading"><strong>{source.kind}</strong><State pending={source.state === "starting"} ok={source.state === "ready"}>{s[source.state]}</State></div><span className="system-secondary">{source.sessions} {s.sessions}</span>{source.error ? <p className="system-error-message" title={source.error}>{source.error}</p> : null}</div>) : <Empty>{s.noSources}</Empty>}
        <p className="system-secondary system-empty-count" title={s.hiddenEmptyHint}>{s.hiddenEmpty.replace("{n}", String(hiddenEmpty))}</p>
      </Section>
      <Section title={s.peers}>{peers.length ? peers.map(machine => <Machine key={machine.name} machine={machine} />) : <Empty>{s.noPeers}</Empty>}</Section>
    </div>
    <AccountQuotas machines={[machine, ...peers]} groupByMachine />
    <div className="system-two-columns">
      <Section title={s.codex} className="system-codex"><CodexStatus data={data.codex ?? { hooks: { state: "unknown" } }} connections={data.codexAppServer} machine={data.machine} sessionForThread={sessionForThread} /></Section>
      <Section title={s.claude} className="system-claude">{data.claude ? <ClaudeStatus data={data.claude} /> : <Empty>{s.noClaudeDiagnostics}</Empty>}</Section>
    </div>
  </div>;
}

function McpCallRow({ call }: { call: McpCallEntry }) {
  const unsupported = isUnsupportedMcpProbe(call);
  return <details className={`system-call ${unsupported ? "is-unsupported" : ""}`} key={call.id}><summary><time title={exactTime(call.time)}>{time(call.time)}</time><div className="system-call-name"><code title={call.tool || call.method}>{call.tool || call.method}</code><span title={call.client}>{call.client || s.clientFallback}</span></div>{unsupported ? <span className="system-call-unsupported">{s.unsupported}</span> : <State ok={call.ok}>{call.ok ? s.ok : s.failed}</State>}<span className="system-call-duration">{call.durationMs} ms</span><Icon name="chevronRight" /></summary><dl className="system-call-details"><div><dt>{s.method}</dt><dd>{call.method}</dd></div><div><dt>{s.client}</dt><dd>{call.client || s.clientFallback}</dd></div><div><dt>{s.remote}</dt><dd>{call.remote || "—"}</dd></div><div><dt>{s.response}</dt><dd>{call.responseBytes.toLocaleString(dateLocale)} {s.bytes}</dd></div><div className="system-call-args"><dt>{s.args}</dt><dd><code>{call.args || s.noArgs}</code></dd></div>{call.error && !unsupported ? <div className="system-call-args"><dt>{s.error}</dt><dd className="system-error-message">{call.error}</dd></div> : null}</dl></details>;
}

function HandshakeGroupRow({ client, calls }: { client: string; calls: McpCallEntry[] }) {
  const [visibleCount, setVisibleCount] = useState(8);
  const ordered = [...calls].reverse();
  const visible = ordered.slice(0, visibleCount);
  const latest = calls.at(-1)!;
  return <details className="system-call system-handshake"><summary><time title={exactTime(latest.time)}>{time(latest.time)}</time><div className="system-call-name"><code>{s.handshake}</code><span>{client}</span></div><State ok={calls.every(call => call.ok)}>{calls.every(call => call.ok) ? s.ok : s.failed}</State><span className="system-call-duration">{s.handshakeCount.replace("{n}", String(calls.length))}</span><Icon name="chevronRight" /></summary><div className="system-handshake-details">{visible.map(call => <McpCallRow key={call.id} call={call} />)}{ordered.length > visibleCount ? <button type="button" className="text-button system-load-more" onClick={() => setVisibleCount(value => value + systemPageBatchSize)}>{s.loadMore}</button> : null}</div></details>;
}

function Mcp({ info, calls, usage, sessions }: { info: McpInfo; calls: McpCallEntry[]; usage: McpSessionEntry[]; sessions: SessionMeta[] }) {
  const [minutes, setMinutes] = useState(15);
  const [callLimit, setCallLimit] = useState(systemPageBatchSize);
  const handshakeGroups = groupMcpHandshakes(calls, s.clientFallback);
  const activities = [...visibleMcpActivity(calls)].reverse();
  const clients = new Map<string, { count: number; last: string }>();
  for (const call of calls) {
    if (Date.parse(call.time) < Date.now() - minutes * 60000) continue;
    const name = call.client || s.clientFallback;
    const client = clients.get(name) ?? { count: 0, last: call.time };
    client.count++;
    if (call.time > client.last) client.last = call.time;
    clients.set(name, client);
  }
  const claude = `claude mcp add --scope user --transport http agenthub ${info.url}${info.requiresToken ? ' --header "Authorization: Bearer <LAN_TOKEN>"' : ""}`;
  const codex = `[mcp_servers.agenthub]\nurl = "${info.url}"${info.requiresToken ? '\nbearer_token_env_var = "AGENTHUB_LAN_TOKEN"' : ""}`;
  return <div className="system-stack">
    <Section title={s.connection}><div className="system-endpoint"><code>{info.url}</code><CopyButton value={info.url} /></div><div className="system-config-grid"><div className="system-config"><div><strong>Claude Code</strong><CopyButton value={claude} label={s.copyClaude} /></div><pre>{claude}</pre></div><div className="system-config"><div><strong>Codex</strong><CopyButton value={codex} label={s.copyCodex} /></div><pre>{codex}</pre></div></div><details className="system-tool-disclosure"><summary>{s.tools} <Icon name="chevronRight" /></summary><dl className="system-tool-list">{info.tools.map(tool => <div key={tool.name}><dt><code>{tool.name}</code></dt><dd>{tool.description}</dd></div>)}</dl></details></Section>
    <Section title={s.recent.replace("{n}", String(minutes))} aside={<div className="segmented system-segmented" role="group" aria-label={s.minutes}>{[5, 15, 60].map(n => <button key={n} type="button" className={minutes === n ? "selected" : ""} aria-pressed={minutes === n} onClick={() => setMinutes(n)}>{n} {s.minutesUnit}</button>)}</div>}><p className="system-secondary system-note">{s.stateless}</p>{clients.size ? <div className="system-clients">{[...clients].sort((a, b) => b[1].last.localeCompare(a[1].last)).map(([name, client]) => <div className="system-client" key={name}><strong title={name}>{name}</strong><span>{client.count} {s.requests}</span><time title={exactTime(client.last)}>{time(client.last)}</time></div>)}</div> : <Empty>{s.clientsEmpty}</Empty>}</Section>
    <Section title={s.calls}><div className="system-call-list">
      {handshakeGroups.map(group => <HandshakeGroupRow key={`handshake:${group.client}`} client={group.client} calls={group.calls} />)}
      {activities.length ? activities.slice(0, callLimit).map(call => <McpCallRow key={call.id} call={call} />) : handshakeGroups.length ? null : <Empty hint={s.noCallsHint}>{s.noCalls}</Empty>}
      {activities.length > callLimit ? <button type="button" className="text-button system-load-more" onClick={() => setCallLimit(value => value + systemPageBatchSize)}>{s.loadMore}</button> : null}
    </div></Section>
    <Section title={s.usage}><p className="system-secondary system-note">{s.usageHint}</p>{usage.length ? usage.map(entry => { const meta = sessions.find(session => session.sessionId === entry.sessionId); return <a className="system-usage" key={entry.sessionId} href={`#/s/${encodeURIComponent(entry.sessionId)}?call=${encodeURIComponent(entry.call ?? "")}&seq=${entry.seq ?? 0}`} title={`${s.openCall} · ${entry.sessionId}`}><div><strong>{meta?.title || entry.sessionId}</strong><span className="system-secondary mono">{entry.sessionId}</span></div><span className="system-secondary">{entry.count} {s.callsCount}<time title={exactTime(entry.lastCall)}>{time(entry.lastCall)}</time></span><Icon name="chevronRight" /></a>; }) : <Empty>{s.usageEmpty}</Empty>}</Section>
  </div>;
}

function Logs({ entries, follow, setFollow }: { entries: HubLogEntry[]; follow: boolean; setFollow: (value: boolean) => void }) {
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState<LogLevel | "">("");
  const [component, setComponent] = useState("");
  const [expanded, setExpanded] = useState(systemPageBatchSize);
  const scroll = useRef<HTMLDivElement>(null);
  const normalizedEntries = entries.map(normalizeMcpProbeLog);
  const counts = { warn: normalizedEntries.filter(entry => entry.level === "warn").length, error: normalizedEntries.filter(entry => entry.level === "error").length };
  const components = [...new Set(normalizedEntries.map(entry => entry.component))].sort();
  const visible = groupRepeatedLogs(normalizedEntries.filter(entry => (!level || entry.level === level) && (!component || entry.component === component) && `${entry.message} ${entry.component}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())));
  useEffect(() => { if (follow && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }, [entries, follow, query, level]);
  return <div className="system-log-panel"><div className="system-log-counts"><button className={level === "warn" ? "selected" : ""} type="button" aria-pressed={level === "warn"} onClick={() => setLevel(level === "warn" ? "" : "warn")}>{s.warningCount.replace("{n}", String(counts.warn))}</button><button className={level === "error" ? "selected" : ""} type="button" aria-pressed={level === "error"} onClick={() => setLevel(level === "error" ? "" : "error")}>{s.errorCount.replace("{n}", String(counts.error))}</button></div><div className="system-log-toolbar"><div className="system-search"><Icon name="search" /><input type="search" aria-label={s.filter} placeholder={s.filter} value={query} onChange={event => setQuery(event.target.value)} /></div><select aria-label={s.sourceFilter} value={component} onChange={event => setComponent(event.target.value)}><option value="">{s.allSources}</option>{components.map(value => <option key={value} value={value}>{value}</option>)}</select><div className="segmented system-segmented" role="group" aria-label={s.level}>{([["", s.allLevels], ["info", s.info], ["warn", s.warn], ["error", s.errorLevel]] as const).map(([value, label]) => <button key={value || "all"} type="button" className={level === value ? "selected" : ""} aria-pressed={level === value} onClick={() => setLevel(value as LogLevel | "")}>{label}</button>)}</div><button className={`system-follow ${follow ? "selected" : ""}`} aria-pressed={follow} title={follow ? s.pause : s.resume} onClick={() => setFollow(!follow)}><Icon name={follow ? "arrowDown" : "refresh"} />{follow ? s.follow : s.paused}</button></div><p className="system-secondary system-note">{s.logsHint}</p><div className="system-log-scroll" ref={scroll} onWheel={event => { if (event.deltaY < 0) setFollow(false); }}>{visible.length ? visible.slice(0, expanded).map(group => { const entry = group.entries.at(-1)!; return <details className={`system-log-group level-${entry.level}`} key={`${entry.time}-${entry.component}-${entry.message}`}><summary className="system-log-line"><time title={exactTime(entry.time)}>{time(entry.time)}</time><span className="system-log-level">{entry.level}</span><span className="system-log-component">{entry.component}</span><span className="system-log-message" title={entry.message}>{entry.message}{group.entries.length > 1 ? ` ×${group.entries.length}` : ""}</span></summary><div className="system-log-expanded">{group.entries.map((repeated, index) => <div className="system-log-occurrence" key={`${repeated.time}-${index}`}><time title={exactTime(repeated.time)}>{time(repeated.time)}</time><span>{repeated.message}</span><CopyButton label={undefined} title={s.copyLine} value={`${repeated.time} ${repeated.level} ${repeated.component} ${repeated.message}`} /></div>)}</div></details>; }) : <Empty>{entries.length ? s.noMatch : s.logEmpty}</Empty>}{visible.length > expanded ? <button type="button" className="text-button system-load-more" onClick={() => setExpanded(value => value + systemPageBatchSize)}>{s.loadMore}</button> : null}</div></div>;
}

function MachineSettings({ machine, shownAs }: { machine: string; shownAs?: MachineMeta }) {
  const paths = settingsPaths(machine);
  const [view, setView] = useState<SettingsView>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    const load = async () => {
      try {
        const response = await fetch(paths.settings, { signal: controller.signal, headers: authHeaders() });
        if (response.status === 401 || response.status === 403) throw new Error(machine ? settingsText.remoteUnavailable : settingsText.accessDenied);
        if (!response.ok) {
          const failure = await response.json().catch(() => ({})) as { error?: string };
          throw new Error(failure.error || `${s.requestFailed} · HTTP ${response.status}`);
        }
        const next = await response.json() as SettingsView;
        if (!controller.signal.aborted) setView(next);
      } catch (reason) {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : s.requestFailed);
      }
    };
    void load();
    return () => controller.abort();
  }, [machine, paths.settings, retry]);
  if (error) return <SettingsLoadError message={error} onRetry={() => setRetry(value => value + 1)} />;
  if (!view) return <div className="system-skeleton" role="status" aria-label={s.loading}><div /><div /><div /></div>;
  return <SettingsPanel paths={paths} view={view} shownAs={shownAs} onSaved={setView} />;
}

function SettingsMachines({ machines, target, onSelect }: { machines: MachineMeta[]; target: string; onSelect: (machine: string) => void }) {
  const tablist = useRef<HTMLDivElement>(null);
  const peers = machines.filter(machine => !machine.local);
  if (!peers.length) return <MachineSettings key={target} machine={target} />;
  const local = machines.find(machine => machine.local) ?? { name: "", local: true, online: true };
  const choices = [local, ...peers];
  const selectedIndex = target ? choices.findIndex(machine => !machine.local && machine.name === target) : 0;
  return <>
    <div className="settings-machine-tabs" role="tablist" aria-label={s.machine} aria-orientation="horizontal" ref={tablist} onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 : (selectedIndex + (event.key === "ArrowRight" ? 1 : choices.length - 1)) % choices.length;
      const machine = choices[next];
      onSelect(machine.local ? "" : machine.name);
      tablist.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
    }}>
      {choices.map((machine, index) => {
        const name = machineDisplayName(machine) || text.local;
        const disabled = !machine.local && machine.disabled === true;
        const online = machine.local || machine.online;
        const state = disabled ? s.disabled : online ? s.online : s.offline;
        const color = machineColorProps(machine);
        return <button
          key={machine.local ? "local" : `peer:${machine.name}`}
          type="button"
          id={`settings-machine-tab-${index}`}
          role="tab"
          aria-controls="settings-machine-panel"
          aria-selected={index === selectedIndex}
          tabIndex={index === selectedIndex ? 0 : -1}
          aria-label={`${name} · ${state}`}
          title={`${name} · ${state}`}
          className={`settings-machine-tab ${color.className}`}
          style={color.style}
          onClick={() => onSelect(machine.local ? "" : machine.name)}
        >
          <MachineIcon machine={machine} size={20} />
          <span className="settings-machine-name">{name}</span>
          <span className={`settings-machine-state ${disabled ? "is-disabled" : online ? "is-online" : "is-offline"}`} aria-hidden="true">
            <span className="settings-machine-dot" />
            <span className="settings-machine-state-label">{state}</span>
          </span>
        </button>;
      })}
    </div>
    <div id="settings-machine-panel" role="tabpanel" aria-labelledby={`settings-machine-tab-${selectedIndex}`}>
      <MachineSettings key={target} machine={target} shownAs={target ? choices[selectedIndex] : undefined} />
    </div>
  </>;
}

export function SystemPage({ tab, sessions }: { tab: SystemTab; sessions: SessionMeta[] }) {
  const { machines, jobs } = useCatalog();
  const [settingsMachine, setSettingsMachine] = useState("");
  const [health, setHealth] = useState<SystemHealth>();
  const [info, setInfo] = useState<McpInfo>();
  const [calls, setCalls] = useState<McpCallEntry[]>([]);
  const [usage, setUsage] = useState<McpSessionEntry[]>([]);
  const [logs, setLogs] = useState<HubLogEntry[]>([]);
  const [error, setError] = useState("");
  const [updated, setUpdated] = useState("");
  const [retry, setRetry] = useState(0);
  const [follow, setFollow] = useState(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const tablist = useRef<HTMLElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    if (tab === "jobs" || tab === "settings") { setError(""); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let disposed = false;
    const request = async <T,>(path: string, signal: AbortSignal): Promise<T> => {
      const response = await fetch(path, { signal, headers: authHeaders() });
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
        if (tab === "logs") {
          const [hub, browser] = await Promise.allSettled([
            request<HubLogEntry[]>("/api/system/logs", AbortSignal.any([signal, AbortSignal.timeout(5000)])),
            readBrowserLogs(),
          ]);
          if (signal.aborted) return;
          const entries = [...(hub.status === "fulfilled" ? hub.value : []), ...(browser.status === "fulfilled" ? browser.value : [])];
          setLogs(entries.sort((a, b) => a.time.localeCompare(b.time)));
          if (hub.status === "rejected") throw hub.reason;
        }
        if (!signal.aborted) { setError(""); setUpdated(new Date().toISOString()); }
      } catch (reason) { if (!signal.aborted) setError(reason instanceof Error ? reason.message : s.requestFailed); }
      finally { if (!disposed && !document.hidden && !(tab === "logs" && !follow)) timer = setTimeout(() => void refresh(), 5000); }
    };
    const visibility = () => { clearTimeout(timer); controller?.abort(); if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", visibility);
    void refresh();
    return () => { disposed = true; clearTimeout(timer); controller?.abort(); document.removeEventListener("visibilitychange", visibility); };
  }, [tab, retry, follow]);
  const loading = tab !== "jobs" && tab !== "settings" && !error && (tab === "status" ? !health : tab === "mcp" ? !info : !updated);
  const peers = machines.filter(machine => !machine.local);
  const settingsTarget = peers.some(machine => machine.name === settingsMachine) ? settingsMachine : "";
  return <div className={`system-page ${tab === "settings" ? "system-page-settings" : ""}`}>
    <h1 className="sr-only" ref={heading} tabIndex={-1}>{s.page}</h1>
    <div className="system-navigation">
    <nav className="system-tabs" role="tablist" aria-label={s.page} ref={tablist} onKeyDown={event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const index = tabs.indexOf(tab);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length;
      location.hash = `#/system/${tabs[next]}`;
      tablist.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
    }}>{tabs.map(value => <button key={value} id={`system-tab-${value}`} role="tab" aria-controls="system-panel" aria-selected={tab === value} tabIndex={tab === value ? 0 : -1} className={tab === value ? "selected" : ""} onClick={() => { location.hash = `#/system/${value}`; }}>{s[value]}</button>)}</nav>
    {updated && tab !== "settings" && tab !== "jobs" ? <span className="system-updated" title={exactTime(updated)}>{`${s.updated} ${time(updated)}`}</span> : null}
    </div>
    <div className={`system-content ${tab === "logs" ? "system-content-logs" : ""} ${tab === "settings" ? "system-content-settings" : ""}`} id="system-panel" role="tabpanel" aria-labelledby={`system-tab-${tab}`}>
      {error ? <div className="inline-error" role="status">{error}<button className="text-button" onClick={() => setRetry(value => value + 1)}>{s.retry}</button></div> : null}
      {loading ? <div className="system-skeleton" role="status" aria-label={s.loading}><div /><div /><div /></div> : null}
      {tab === "status" && health ? <Status data={health} machines={machines} jobs={jobs} sessions={sessions} hiddenEmpty={sessions.filter(session => session.empty === true && session.status !== "running" && session.status !== "waiting_approval").length} /> : null}
      {tab === "jobs" ? <JobsList /> : null}
      {tab === "mcp" && info ? <Mcp info={info} calls={calls} usage={usage} sessions={sessions} /> : null}
      {tab === "logs" && !loading ? <Logs entries={logs} follow={follow} setFollow={setFollow} /> : null}
      {tab === "settings" ? <><BrowserPreferences /><SettingsMachines machines={machines} target={settingsTarget} onSelect={setSettingsMachine} /></> : null}
    </div>
  </div>;
}
