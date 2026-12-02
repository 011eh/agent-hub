import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import type { Connection } from "./data";
import {
  catalog,
  controlApi,
  retryCatalog,
  sessionCache,
  startCatalog,
  stopCatalog,
  useCatalog,
} from "./data";
import type { Job, JobKind, MachineMeta, SessionMeta } from "./model";
type CounterStatus = "running" | "waiting_approval" | "error";
const COUNTER_STATUSES: CounterStatus[] = ["running", "waiting_approval", "error"];
/** "In progress" names the running and waiting pair; other selections list their statuses. */
const statusSelectionLabel = (statuses: CounterStatus[]) =>
  statuses.length === 2 && !statuses.includes("error") ? text.inProgress : statuses.map(status => statusText[status]).join(" / ");
import { StatusDot, CopyButton } from "./components";
import { KindIcon } from "./brandIcons";
import { ContextRing } from "./components";
import { SessionDetailsPanel } from "./SessionDetails";
import { TimelineView } from "./TimelineView";
import { TaskProvider } from "./TaskContext";
import { TaskStrip } from "./TaskStrip";
import { Icon } from "./icons";
import {
  relativeTime,
  sessionRelativeTime,
  savePreference,
  readPreference,
  duration,
  readableError,
} from "./utils";
import { composerText, controlText, dateLocale, labels, locale, statusText, text, subsessionCount } from "./strings";
import { DIRECTORY_SESSION_LIMIT, delegatedDescendants, directoryLabel, groupSessions, isGroupCollapsed, statusMatcher, normalizeGroupPreferences, visibleDirectorySessions } from "./sessionGrouping";
import type { DirectoryFilters, DirectoryGroup } from "./sessionGrouping";
import { resumeCommand } from "./resumeCommand";
import { SystemPage, type SystemTab } from "./SystemPage";
import { dismissErrors, errorTimestamp } from "./errorAcknowledgment";
import { SessionControlFooter, SessionControlProvider } from "./ControlUI";
import { MachineBadge, MachineIcon, machineColorProps, machineDetail, machineDisplayName } from "./MachineBadge";
import { copyText } from "./clipboard";
import { NewConversation } from "./NewConversation";
import { draftKey, loadDraft, machineAllowsSessionControl, newConversationFromHash, newConversationHash, recentLocalDirectories, storeDraft } from "./controlState";
import type { ComposerToken } from "./controlState";
import { remoteText } from "./remoteStrings";
import "./styles.css";

function selectedFromHash() {
  try {
    const match = /^#\/s\/([^?]+)(?:\?.*)?$/.exec(location.hash);
    return match ? decodeURIComponent(match[1]) : undefined;
  } catch {
    return undefined;
  }
}
function systemFromHash() { return /^#\/system\/(status|jobs|mcp|logs|settings)$/.exec(location.hash)?.[1] as SystemTab | undefined; }
function setHash(id?: string) {
  history.pushState({}, "", id ? `#/s/${encodeURIComponent(id)}` : "#/");
}
function DirectoryMenu({ directory, onHide, onPin }: { directory: DirectoryGroup; onHide: (key: string) => void; onPin: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  const [above, setAbove] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const item = useRef<HTMLButtonElement>(null);
  const pinItem = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!open || !container.current) return;
    const triggerBounds = container.current.getBoundingClientRect();
    const scrollBounds = container.current.closest(".session-groups")?.getBoundingClientRect();
    const menuHeight = container.current.querySelector('[role="menu"]')?.getBoundingClientRect().height ?? 0;
    setAbove(triggerBounds.bottom + menuHeight > (scrollBounds?.bottom ?? innerHeight));
  }, [open]);
  useEffect(() => {
    if (!open) return;
    item.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return (
    <div className="directory-actions" ref={container} onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }
      if (event.key === "Tab") setOpen(false);
      if (open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        (document.activeElement === item.current ? pinItem.current : item.current)?.focus();
      }
    }}>
      <button
        className="directory-menu-button"
        ref={trigger}
        aria-label={`${text.directoryMenu} · ${directory.cwd || text.noDirectory}`}
        title={text.directoryMenu}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="more" />
      </button>
      {open ? (
        <div className={`directory-menu ${above ? "above" : ""}`} role="menu" aria-label={text.directoryMenu}>
          <button
            role="menuitem"
            ref={item}
            aria-disabled={directory.active || undefined}
            title={directory.active ? text.activeDirectoryHint : undefined}
            onClick={() => {
              if (directory.active) return;
              onHide(directory.key);
              setOpen(false);
              trigger.current?.focus();
            }}
          >
            {directory.hidden ? text.unhideDirectory : text.hideDirectory}
          </button>
          <button role="menuitem" ref={pinItem} onClick={() => {
            onPin(directory.key);
            setOpen(false);
            trigger.current?.focus();
          }}>
            {directory.zone === "pinned" ? text.unpinDirectory : text.pinDirectory}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function ConnectionButton({ connection, onRetry }: { connection: Connection; onRetry: () => void }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (connection.state === "connected" || !connection.retryAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [connection.state, connection.retryAt]);
  const label = connection.state === "connected" ? text.connected : connection.state === "offline" ? text.offline : text.reconnecting;
  return <button className={`connection ${connection.state}`} onClick={onRetry} title={connection.error || label} aria-label={`${label}${text.comma}${labels.clickReconnect}`}>
    <i aria-hidden="true" />{label}{connection.state !== "connected" && connection.retryAt ? ` ${Math.max(0, Math.ceil((connection.retryAt - now) / 1000))}s` : ""}
  </button>;
}

const directoryZones = { pinned: text.pinnedZone, active: text.activeZone, other: text.otherZone };

type CatalogState = ReturnType<typeof useCatalog>;

type TabDensity = "full" | "selected" | "icons";

/** "All" plus one tab per machine with its icon, color, online state and in-progress count; shown for two or more machines.
 * When the full labels do not fit the sidebar width, unselected tabs drop their names, then the selected one too;
 * names stay in the tooltip and the accessible name. */
function MachineTabs({ machines, sessions, value, onChange }: { machines: MachineMeta[]; sessions: SessionMeta[]; value?: string; onChange: (name?: string) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [density, setDensity] = useState<TabDensity>("full");
  const shown = machines.length >= 2;
  const active = (name?: string) => sessions.filter(session => (!name || session.machine === name) && ((session.status === "running" || session.status === "compacting" || session.status === "waiting_approval"))).length;
  const count = (name?: string) => { const n = active(name); return n ? <b className="machine-tab-count" title={text.machineActive.replace("{n}", String(n))}>{n}</b> : null; };
  const tabs = [
    { key: "", name: text.allMachines, title: text.allMachines, className: "", style: undefined as CSSProperties | undefined, icon: <Icon name="layers" size={13} className="machine-icon" />, machine: undefined as MachineMeta | undefined },
    ...machines.map(machine => {
      const color = machineColorProps(machine);
      const name = machineDisplayName(machine);
      return { key: machine.name, name, title: [name, machineDetail(machine), machine.hostname !== name ? machine.hostname : undefined, machine.online === false ? text.offline : undefined].filter(Boolean).join(" · "), className: `${color.className} ${machine.online === false ? "is-offline" : ""}`, style: color.style, icon: <MachineIcon machine={machine} size={13} />, machine };
    }),
  ];
  const selectedKey = value ?? "";
  const extras = (tab: typeof tabs[number]) => tab.machine ? <>
    <i className={`machine-tab-state ${tab.machine.online === false ? "offline" : "online"}`} aria-hidden="true" />
    {tab.machine.online === false ? <span className="sr-only">{text.offline}</span> : null}
  </> : null;
  // Natural widths of every tab with and without its name, measured off-screen so the choice never feeds back into itself.
  const pick = useRef(() => {});
  pick.current = () => {
    const element = bar.current, probe = measure.current;
    if (!element || !probe) return;
    const width = (row: number) => [...probe.children[row]!.children].map(child => (child as HTMLElement).offsetWidth);
    const full = width(0), icons = width(1);
    const gaps = (parseFloat(getComputedStyle(element).columnGap) || 0) * (tabs.length - 1);
    const index = Math.max(0, tabs.findIndex(tab => tab.key === selectedKey));
    const available = element.clientWidth;
    const sum = (values: number[]) => values.reduce((total, item) => total + item, 0);
    const next: TabDensity = sum(full) + gaps <= available ? "full" : sum(icons) - icons[index]! + full[index]! + gaps <= available ? "selected" : "icons";
    setDensity(current => current === next ? current : next);
  };
  useLayoutEffect(() => pick.current());
  useEffect(() => {
    const element = bar.current;
    if (!element) return;
    const observer = new ResizeObserver(() => pick.current());
    observer.observe(element);
    return () => observer.disconnect();
  }, [shown]);
  if (!shown) return null;
  const labelled = (key: string) => density === "full" || density === "selected" && key === selectedKey;
  return <>
    <div ref={bar} className={`machine-tabs is-${density}`} role="group" aria-label={text.machines}>
      {tabs.map(tab => <button key={tab.key} type="button" className={`machine-tab ${tab.className} ${selectedKey === tab.key ? "selected" : ""} ${labelled(tab.key) ? "" : "is-icon"}`} style={tab.style}
        aria-pressed={selectedKey === tab.key} title={tab.title} onClick={() => onChange(tab.key || undefined)}>
        {tab.icon}
        <span className={labelled(tab.key) ? "machine-tab-name" : "sr-only"}>{tab.name}</span>
        {extras(tab)}
        {count(tab.key || undefined)}
      </button>)}
    </div>
    <div ref={measure} className="machine-tabs-measure" aria-hidden="true">
      {[true, false].map(withName => <div key={String(withName)}>
        {tabs.map(tab => <span key={tab.key} className={`machine-tab ${tab.className} ${selectedKey === tab.key ? "selected" : ""} ${withName ? "" : "is-icon"}`} style={tab.style}>
          {tab.icon}{withName ? <span className="machine-tab-name">{tab.name}</span> : null}{extras(tab)}{count(tab.key || undefined)}
        </span>)}
      </div>)}
    </div>
  </>;
}

/** Closing ends the agent process of a loaded session; an open terminal keeps its own process. */
function canCloseSession(session: SessionMeta, machine: MachineMeta | undefined, controlAllowed: boolean) {
  return controlAllowed && session.capabilities.control && machineAllowsSessionControl(session, machine) && !session.stale && session.terminal?.state !== "open" && session.loaded === true;
}

/** Shared by the session header and the sidebar rows so both close the same way. */
function useSessionClose(session: SessionMeta, machine: MachineMeta | undefined, state: Pick<CatalogState, "controlAllowed" | "jobs">) {
  const [confirmClose, setConfirmClose] = useState(false);
  const [closing, setClosing] = useState(false);
  const [closeMessage, setCloseMessage] = useState("");
  const [closeError, setCloseError] = useState("");
  const closeRequest = useRef(false);
  const canClose = canCloseSession(session, machine, state.controlAllowed);
  const busy = (session.status === "running" || session.status === "compacting" || session.status === "waiting_approval") || state.jobs.some(job => job.sessionId === session.sessionId && (job.state === "queued" || job.state === "running"));
  useEffect(() => {
    if (!closeMessage) return;
    const timer = setTimeout(() => setCloseMessage(""), 4000);
    return () => clearTimeout(timer);
  }, [closeMessage]);
  const closeSession = async () => {
    if (!canClose || closeRequest.current) return;
    closeRequest.current = true; setClosing(true); setCloseError(""); setCloseMessage("");
    try {
      await controlApi<void>(`/api/sessions/${encodeURIComponent(session.sessionId)}/close`, { method: "POST" });
      catalog.update({ ...catalog.value, sessions: catalog.value.sessions.map(meta => meta.sessionId === session.sessionId ? { ...meta, loaded: false } : meta) });
      setConfirmClose(false); setCloseMessage(controlText.sessionClosed);
    } catch (failure) { setCloseError(failure instanceof Error ? failure.message : controlText.requestFailed); }
    finally { closeRequest.current = false; setClosing(false); }
  };
  const requestClose = () => busy ? setConfirmClose(true) : void closeSession();
  return { canClose, closing, confirmClose, setConfirmClose, closeMessage, closeError, closeSession, requestClose };
}

/**
 * Sidebar row actions: copy the native session ID and close a loaded local session. On pointer devices they
 * replace the time on hover or selection; touch screens get a ⋯ menu. Busy sessions confirm inline below the row.
 */
function SessionRowActions({ session, machine, state }: { session: SessionMeta; machine?: MachineMeta; state: Pick<CatalogState, "controlAllowed" | "jobs"> }) {
  const close = useSessionClose(session, machine, state);
  const [menu, setMenu] = useState(false);
  const [copied, setCopied] = useState("");
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = session.title || text.untitled;
  const confirmId = `row-close-confirm-${session.sessionId}`;
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => { if (!container.current?.contains(event.target as Node)) setMenu(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menu]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const closeMenu = () => { setMenu(false); trigger.current?.focus(); };
  return <>
    <div className={`row-actions ${menu ? "menu-open" : ""}`} ref={container} onKeyDown={event => { if (event.key === "Escape" && menu) { event.stopPropagation(); closeMenu(); } }}>
      <CopyButton value={session.nativeId} title={`${text.copySessionId}\n${session.nativeId}`} accessibleLabel={`${text.copySessionId} · ${title}`} />
      {close.canClose ? <button type="button" className="row-close-button" aria-label={`${controlText.closeSession} · ${title}`} title={controlText.closeSessionTitle} disabled={close.closing} onClick={close.requestClose}><Icon name="power" size={13} /></button> : null}
      <button type="button" ref={trigger} className="row-more-button" aria-haspopup="menu" aria-expanded={menu} aria-label={`${text.rowActions} · ${title}`} title={text.rowActions} onClick={() => setMenu(!menu)}>
        <Icon name={copied === text.copied ? "check" : "more"} size={14} />
      </button>
      {menu ? <div className="row-menu" role="menu">
        <button type="button" role="menuitem" autoFocus onClick={async () => { setCopied(await copyText(session.nativeId) ? text.copied : text.copyFailed); closeMenu(); }}>
          <Icon name="copy" size={13} />{text.copySessionId}
        </button>
        {close.canClose ? <button type="button" role="menuitem" disabled={close.closing} onClick={() => { closeMenu(); close.requestClose(); }}>
          <Icon name="power" size={13} />{controlText.closeSession}
        </button> : null}
      </div> : null}
      <span className="sr-only" role="status">{copied}</span>
    </div>
    {close.confirmClose && close.canClose ? <div className="row-close-confirm" role="group" aria-labelledby={confirmId} onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); close.setConfirmClose(false); } }}>
      <p id={confirmId}>{controlText.closeSessionConfirm}</p>
      <button type="button" className="settings-save is-danger" disabled={close.closing} onClick={() => void close.closeSession()}>{controlText.closeSession}</button>
      <button type="button" className="text-button" autoFocus disabled={close.closing} onClick={() => close.setConfirmClose(false)}>{controlText.cancel}</button>
    </div> : null}
    {close.closeError ? <p className="inline-error row-close-status" role="status">{close.closeError}</p> : null}
  </>;
}

function SessionList({
  sessions, machines, selected, query, filter, now, groups, onSelect, onGroup,
  highlighted, sources, loading, hidden, onHide, pinned, onPin, directoryFilters, recentWindowHours,
  olderAfterDays, directorySessionLimit = DIRECTORY_SESSION_LIMIT, collapseInactiveDirectories,
  onSwitchToActive, statuses, statusLabel, onNew, machineFilter,
}: {
  sessions: SessionMeta[];
  machines: MachineMeta[];
  selected?: string;
  query: string;
  filter: "in_progress" | "active" | "all";
  now: number;
  groups: Record<string, boolean>;
  onSelect: (id: string) => void;
  onGroup: (key: string, collapsed: boolean) => void;
  highlighted: Record<string, number>;
  sources: string[];
  loading: boolean;
  hidden: string[];
  onHide: (key: string) => void;
  pinned: string[];
  onPin: (key: string) => void;
  directoryFilters?: DirectoryFilters;
  recentWindowHours?: number;
  olderAfterDays?: number;
  directorySessionLimit?: number;
  collapseInactiveDirectories?: boolean;
  onSwitchToActive: () => void;
  statuses?: SessionMeta["status"][];
  statusLabel?: string;
  onNew?: (cwd: string) => void;
  /** Machine selected in the tab bar; undefined shows every machine. */
  machineFilter?: string;
}) {
  const [hovered, setHovered] = useState(false);
  const { controlAllowed, jobs } = useCatalog();
  const closeState = useMemo(() => ({ controlAllowed, jobs }), [controlAllowed, jobs]);
  const [focused, setFocused] = useState(false);
  const [selectionHold, setSelectionHold] = useState(false);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const list = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ id?: string; top?: number; order: string }>({ order: "" });
  const frozen = hovered || focused || selectionHold;
  const [showHidden, setShowHidden] = useState(false);
  const [expandedSessions, setExpandedSessions] = useState<Record<string, boolean>>(() => readPreference("expandedDirectories", {}));
  const [expandedDelegations, setExpandedDelegations] = useState<Record<string, boolean>>(() => readPreference("expandedDelegations", {}));
  // The in-progress view expands every subsession group by default; this records the ones the user folded there.
  const [foldedActiveDelegations, setFoldedActiveDelegations] = useState<Record<string, boolean>>(() => readPreference("foldedActiveDelegations", {}));
  const revealedSelection = useRef<string | undefined>(undefined);
  const stableOrder = useRef<string[]>([]);
  const searching = Boolean(query.trim());
  const activeHierarchy = filter === "in_progress" && !searching;
  const allMachineNames = useMemo(() => [...new Set([
    ...machines.map(machine => machine.name),
    ...sessions.map(session => session.machine),
  ])], [machines, sessions]);
  // A machine picked in the tab bar narrows the list and drops its now redundant heading.
  const single = machineFilter !== undefined && allMachineNames.includes(machineFilter);
  const machineNames = useMemo(() => single ? [machineFilter!] : allMachineNames, [single, machineFilter, allMachineNames]);
  const grouped = useMemo(() => new Map(machineNames.map(machine => {
    const meta = machines.find(item => item.name === machine);
    const needle = query.trim().toLocaleLowerCase();
    const matchesMachine = Boolean(needle && [meta?.name, meta?.label, meta?.hostname].some(value => value?.toLocaleLowerCase().includes(needle)));
    return [machine, groupSessions(sessions, machine, frozen ? stableOrder.current : undefined, {
      now, directoryFilters, hidden, pinned, showHidden, query, filter, statuses, matchesMachine, selected, recentWindowHours, olderAfterDays, collapseInactiveDirectories,
    })];
  })), [sessions, machineNames, machines, now, directoryFilters, hidden, pinned, showHidden, query, filter, statuses, frozen, selected, recentWindowHours, olderAfterDays, collapseInactiveDirectories]);
  const matchesView = statusMatcher(statuses);
  const flatten = (directories: DirectoryGroup[]) => directories.flatMap(directory => directory.directories ?? [directory]);
  useEffect(() => {
    const parents = [...grouped.values()].flatMap(flatten).flatMap(directory => directory.sessions.flatMap(session =>
      [session, ...delegatedDescendants(session, directory.children)].filter(parent =>
        delegatedDescendants(parent, directory.children).some(child => child.sessionId === selected)).map(parent => parent.sessionId)));
    // Reveal a newly selected subsession once; afterwards the user may fold its group again.
    if (!parents.length) { revealedSelection.current = undefined; return; }
    if (revealedSelection.current === selected) return;
    revealedSelection.current = selected;
    if (!parents.some(id => !expandedDelegations[id])) return;
    const next = { ...expandedDelegations };
    for (const id of parents) next[id] = true;
    setExpandedDelegations(next);
    savePreference("expandedDelegations", next);
  }, [selected, grouped, expandedDelegations]);
  const order = [...grouped.values()].flatMap(directories => directories.flatMap(directory => [
    directory.key,
    ...flatten([directory]).flatMap(child => [child.key, ...child.sessions.map(session => session.sessionId)]),
  ]));
  const orderKey = order.join("\n");
  const rememberOrder = () => { if (!frozen) stableOrder.current = order; };
  const rememberAnchor = () => {
    const row = list.current?.querySelector<HTMLElement>('[aria-current="page"]');
    anchor.current = { id: selected, top: row?.getBoundingClientRect().top, order: orderKey };
  };
  useEffect(() => {
    const sidebar = list.current?.closest(".session-sidebar");
    const focus = () => { rememberOrder(); setFocused(true); };
    const blur = (event: Event) => { if (!sidebar?.contains((event as FocusEvent).relatedTarget as Node)) setFocused(false); };
    sidebar?.addEventListener("focusin", focus);
    sidebar?.addEventListener("focusout", blur);
    return () => {
      sidebar?.removeEventListener("focusin", focus);
      sidebar?.removeEventListener("focusout", blur);
    };
  }, [frozen, grouped]);
  useEffect(() => () => clearTimeout(holdTimer.current), []);
  useLayoutEffect(() => {
    const previous = anchor.current;
    const row = list.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (list.current && row && previous.id === selected && previous.top !== undefined && previous.order !== orderKey) {
      list.current.scrollTop += row.getBoundingClientRect().top - previous.top;
    }
    rememberAnchor();
  });
  const hiddenCount = useMemo(() => machineNames.flatMap(machine => flatten(
    groupSessions(sessions, machine, undefined, {
      now, directoryFilters, hidden, showHidden: true, filter: "all",
    }),
  )).filter(directory => directory.hidden).length, [sessions, machineNames, now, directoryFilters, hidden]);
  const visibleCount = [...grouped.values()].flatMap(flatten).reduce((sum, directory) => sum + directory.sessions.length, 0);
  const renderDirectory = (directory: DirectoryGroup, paths: (string | undefined)[]) => {
    const collapsed = isGroupCollapsed(groups, directory.key, searching, filter !== "in_progress" && directory.defaultCollapsed);
    const label = directoryLabel(directory.cwd, paths);
    const allSessions = directory.sessions.flatMap(session => [session, ...delegatedDescendants(session, directory.children)]);
    const aggregateStatus = allSessions.some(session => session.status === "waiting_approval") ? "waiting_approval" : directory.active ? "running" : undefined;
    const summary = collapsed ? `${allSessions.length} · ${relativeTime(directory.lastActivity, now, true)}` : undefined;
    const selectedRoot = directory.sessions.find(session => session.sessionId === selected || delegatedDescendants(session, directory.children).some(child => child.sessionId === selected));
    const sessionView = visibleDirectorySessions(directory.sessions, selectedRoot?.sessionId, searching || filter === "in_progress" || expandedSessions[directory.key], directory.children, directorySessionLimit);
    const showSessionToggle = !collapsed && !searching && filter !== "in_progress" &&
      (sessionView.hidden > 0 || expandedSessions[directory.key] && directory.sessions.length > directorySessionLimit);
    const toggleSessions = () => {
      const next = { ...expandedSessions, [directory.key]: !expandedSessions[directory.key] };
      setExpandedSessions(next);
      savePreference("expandedDirectories", next);
    };
    const renderSession = (session: SessionMeta, depth = 0): ReactNode => {
      const children = directory.children?.get(session.sessionId) ?? [];
      const descendants = delegatedDescendants(session, directory.children);
      const containsSelected = descendants.some(child => child.sessionId === selected);
      const expanded = activeHierarchy ? !foldedActiveDelegations[session.sessionId] : Boolean(expandedDelegations[session.sessionId]);
      const holdsSelection = containsSelected && !expanded;
      const contextParent = activeHierarchy && !matchesView(session);
      const at = session.updatedAt || session.startedAt;
      const childStatus = descendants.some(item => item.status === "waiting_approval") ? "waiting_approval" : descendants.some(item => item.status === "running") ? "running" : undefined;
      const sessionMachine = machines.find(item => item.name === session.machine);
      const closable = canCloseSession(session, sessionMachine, closeState.controlAllowed);
      return (
        <div key={session.sessionId} className={`delegated-row ${depth ? "delegated-child" : ""}`}>
          <div className={`session-entry ${closable ? "can-close" : ""} ${children.length ? "has-children" : ""} ${selected === session.sessionId ? "is-selected" : ""}`}>
            <button
              data-session={session.sessionId}
              className={`session-row ${contextParent ? "context-parent" : ""} ${children.length ? "has-delegation" : ""} ${holdsSelection ? "holds-selection" : ""} ${selected === session.sessionId ? "selected" : ""} ${highlighted[session.sessionId] ? `highlight-${session.status}` : ""}`}
              style={{ animationName: highlighted[session.sessionId] ? `row-${session.status}` : undefined }}
              onClick={() => onSelect(session.sessionId)}
              title={`${session.title || text.untitled}\n${directory.relativePaths[session.sessionId] ? `${directory.relativePaths[session.sessionId]} · ` : ""}${session.cwd || text.noDirectory} · ${statusText[session.status]}${session.lastError ? `${text.separator}${readableError(session.lastError.message)}` : session.stale ? ` · ${text.stalledHint}` : ""}`}
              aria-label={`${session.title || text.untitled} · ${session.kind} · ${statusText[session.status]}`}
              aria-current={selected === session.sessionId ? "page" : undefined}
            >
              <StatusDot status={session.status} stale={session.stale} error={session.lastError?.message} />
              <KindIcon kind={session.kind} />
              <span className="row-title">{session.title || text.untitled}</span>
              <span className="row-meta">
                {session.context && session.context.window && session.context.used / session.context.window >= 0.7 ? <ContextRing context={session.context} compact /> : null}
                <time dateTime={at} title={at ? new Date(at).toLocaleString(dateLocale, { hour12: false }) : undefined}>{sessionRelativeTime(at, now)}</time>
              </span>
            </button>
            {children.length ? (
              <button
                className={`delegation-toggle ${expanded ? "expanded" : ""} ${holdsSelection ? "holds-selection" : ""}`}
                aria-expanded={expanded}
                aria-label={subsessionCount(children.length)}
                title={holdsSelection ? text.selectedDelegation : activeHierarchy ? text.activeDelegation : `${subsessionCount(children.length)}${childStatus && !expanded ? ` · ${statusText[childStatus]}` : ""}`}
                onClick={() => {
                  if (activeHierarchy) {
                    const folded = { ...foldedActiveDelegations, [session.sessionId]: expanded };
                    setFoldedActiveDelegations(folded);
                    savePreference("foldedActiveDelegations", folded);
                    return;
                  }
                  const next = { ...expandedDelegations, [session.sessionId]: !expanded };
                  setExpandedDelegations(next);
                  savePreference("expandedDelegations", next);
                }}
              >
                <Icon name="chevronRight" className={`chevron ${expanded ? "open" : ""}`} />
                <span>{children.length}</span>
                {childStatus && !expanded ? <StatusDot status={childStatus} /> : null}
              </button>
            ) : null}
            <SessionRowActions session={session} machine={sessionMachine} state={closeState} />
          </div>
          {expanded ? children.map(child => renderSession(child, depth + 1)) : null}
        </div>
      );
    };
    return (
      <div className={`directory-group ${directory.hidden ? "directory-hidden" : ""}`} key={directory.key} data-directory={directory.key}>
        <div className="directory-header">
          <button
            className="directory-heading"
            onClick={() => onGroup(directory.key, !collapsed)}
            aria-expanded={!collapsed}
            title={directory.cwd || text.noDirectory}
            aria-label={[directory.cwd || text.noDirectory, collapsed && aggregateStatus && statusText[aggregateStatus], summary].filter(Boolean).join(" · ")}
          >
            <Icon name="chevronRight" className={`chevron ${collapsed ? "" : "open"}`} />
            {/* Expanded directories already show each session's dot below, so the heading carries the aggregate only while collapsed. */}
            {collapsed && aggregateStatus ? <StatusDot status={aggregateStatus} /> : <span className="status-slot" aria-hidden="true" />}
            <span className="directory-path mono">
              {label.parent ? <span className="directory-parent">{label.parent} </span> : null}
              <span className="directory-name">{label.name || text.noDirectory}</span>
            </span>
            {summary ? <span className="directory-summary">{summary}</span> : null}
          </button>
          {onNew && directory.cwd && machines.find(machine => machine.name === directory.sessions[0]?.machine)?.local ? <button type="button" className="directory-new-button" title={composerText.newInDirectory} aria-label={`${composerText.newInDirectory} · ${directory.cwd}`} onClick={() => onNew(directory.cwd!)}><Icon name="plus" /></button> : null}
          <DirectoryMenu directory={directory} onHide={onHide} onPin={onPin} />
        </div>
        {!collapsed ? sessionView.sessions.map(session => renderSession(session)) : null}
        {showSessionToggle ? (
          <button className="session-more text-button" aria-expanded={Boolean(expandedSessions[directory.key])} onClick={toggleSessions}>
            {expandedSessions[directory.key] ? text.collapse : text.showMoreSessions.replace("{n}", String(sessionView.hidden))}
          </button>
        ) : null}
      </div>
    );
  };
  return <>
    {hiddenCount ? (
      <div className="sidebar-filters">
        <button className="hidden-toggle" aria-pressed={showHidden} onClick={() => setShowHidden(!showHidden)}>
          {text.showHidden}
        </button>
      </div>
    ) : null}
    <div className="session-groups" ref={list} onScroll={rememberAnchor} onClickCapture={() => {
      rememberOrder();
      setSelectionHold(true);
      clearTimeout(holdTimer.current);
      holdTimer.current = setTimeout(() => setSelectionHold(false), 3000);
    }} onPointerEnter={() => {
      rememberOrder();
      setHovered(true);
    }} onPointerLeave={() => setHovered(false)}>
      {machineNames.map(name => {
        const machine = machines.find(item => item.name === name);
        const directories = grouped.get(name) ?? [];
        const paths = flatten(directories).map(directory => directory.cwd);
        const showZones = new Set(directories.flatMap(directory => directory.zone ? [directory.zone] : [])).size > 1;
        if (!directories.length) return null;
        const machineCollapsed = !single && isGroupCollapsed(groups, name, searching);
        const color = machine ? machineColorProps(machine) : undefined;
        const detail = machineDetail(machine);
        return <section key={name} className={`machine-group ${machine?.online === false ? "machine-offline" : ""}`}>
          {!single ? <button
            className={`machine-heading ${color?.className ?? ""}`}
            style={color?.style}
            onClick={() => onGroup(name, !machineCollapsed)}
            aria-expanded={!machineCollapsed}
            title={[machine?.hostname, name, machine?.error].filter(Boolean).join(" · ")}
          >
            <Icon name="chevronRight" className={`chevron ${machineCollapsed ? "" : "open"}`} />
            {machine ? <MachineIcon machine={machine} size={13} /> : <Icon name="server" size={13} />}
            <strong>{machineDisplayName(machine, name)}</strong>
            {machine?.online === false ? <small>{text.offline} · {text.stale}</small> : detail ? <small>{detail}</small> : null}
          </button> : null}
          {!machineCollapsed ? directories.map((directory, index) => {
            if (!directory.directories) return <Fragment key={directory.key}>
              {showZones && directory.zone && directory.zone !== directories[index - 1]?.zone ? <div className="directory-zone">{directoryZones[directory.zone]}</div> : null}
              {renderDirectory(directory, paths)}
            </Fragment>;
            const collapsed = isGroupCollapsed(groups, directory.key, searching, true);
            const label = directory.bucket === "older" ? text.olderDirectories : text.temporaryDirectories;
            return (
              <div className="directory-bucket" key={directory.key}>
                <button className="bucket-heading" onClick={() => onGroup(directory.key, !collapsed)} aria-expanded={!collapsed}>
                  <Icon name="chevronRight" className={`chevron ${collapsed ? "" : "open"}`} />
                  <span>{label}</span>
                </button>
                {!collapsed ? directory.directories.map(child => renderDirectory(child, paths)) : null}
              </div>
            );
          }) : null}
        </section>;
      })}
      {loading ? <p className="empty-state">{text.loading}</p> : !visibleCount ? (
        <div className="empty-state">
          <p>{filter === "in_progress" ? (statusLabel ? text.noStatusMatch.replace("{status}", statusLabel) : text.noInProgress) : sessions.length ? text.noMatch : text.emptyList}</p>
          {filter === "in_progress" ? <button className="text-button" onClick={onSwitchToActive}>{text.active}</button> : <p>{text.sources} · {sources.length ? sources.join(", ") : text.noSources}</p>}
        </div>
      ) : null}
    </div>
  </>;
}

function SessionHeader({
  session,
  now,
  showReasoning,
  onReasoning,
  showInjected,
  onInjected,
  onBack,
  onSelectParent,
  parent,
  machine,
}: {
  session: SessionMeta;
  now: number;
  showReasoning: boolean;
  onReasoning: (value: boolean) => void;
  showInjected: boolean;
  onInjected: (value: boolean) => void;
  onBack: () => void;
  onSelectParent: (id: string) => void;
  parent?: SessionMeta;
  machine?: MachineMeta;
}) {
  const command = resumeCommand(session);
  const state = useCatalog();
  const { canClose, closing, confirmClose, setConfirmClose, closeMessage, closeError, closeSession, requestClose } = useSessionClose(session, machine, state);
  const [details, setDetails] = useState<"details" | "context">();
  const detailsTrigger = useRef<HTMLElement | null>(null);
  const closeDetails = () => { setDetails(undefined); detailsTrigger.current?.focus(); };
  const openDetails = (section: "details" | "context") => {
    detailsTrigger.current = document.activeElement as HTMLElement;
    setDetails(section);
  };
  const header = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!details) return;
    const outside = (event: PointerEvent) => { if (!header.current?.contains(event.target as Node)) setDetails(undefined); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [details]);
  return (
    <header className={`session-header${confirmClose || closeError || closeMessage ? " has-close-feedback" : ""}`} ref={header} onKeyDown={(event) => { if (event.key === "Escape" && details) { event.stopPropagation(); closeDetails(); } }}>
      <button className="mobile-back" onClick={onBack} aria-label={text.back} title={text.back}>
        <Icon name="arrowLeft" size={16} />
      </button>
      <div className="title-row">
        <StatusDot status={session.status} stale={session.stale} error={session.lastError?.message} />
        <MachineBadge machine={machine} />
        <h1 title={`${session.title || session.nativeId}\n${session.kind} · ${session.machine} · ${session.nativeId}`}>
          {session.title || session.nativeId}
        </h1>
        <div className="header-actions">
          {session.status === "error" ? <button className="text-button clear-error" onClick={() => dismissErrors([{ sessionId: session.sessionId, ts: errorTimestamp(session) }])}>{text.clearError}</button> : null}
          {parent ? <button className="parent-link" title={text.delegatedBy.replace("{title}", parent.title || parent.nativeId)} onClick={() => onSelectParent(parent.sessionId)}>{text.delegatedBy.replace("{title}", parent.title || parent.nativeId)}</button> : null}
          {canClose ? <button type="button" className="header-icon-button" aria-label={controlText.closeSession} title={controlText.closeSessionTitle} disabled={closing} onClick={requestClose}><Icon name="power" size={15} /></button> : null}
          <button className="header-icon-button" aria-expanded={!!details} aria-controls="session-details" aria-haspopup="dialog" aria-label={text.details} title={text.details} onClick={() => details ? closeDetails() : openDetails("details")}><Icon name="more" size={15} /></button>
          <CopyButton value={session.nativeId} title={`${text.copySessionId}\n${session.nativeId}`} accessibleLabel={text.copySessionId} />
          {command ? <CopyButton value={command} title={`${text.copyResume}\n${command}`} accessibleLabel={text.copyResume} icon="terminal" /> : null}
          <ContextRing context={session.context} onClick={() => openDetails("context")} expanded={!!details} />
          <label className="switch" title={text.showReasoning}>
          <input
            type="checkbox"
            role="switch"
            checked={showReasoning}
            onChange={(event) => onReasoning(event.target.checked)}
          />
            <Icon name="lightbulb" size={15} />
          <span className="sr-only">{text.showReasoning}</span>
          </label>
          <label className="switch" title={text.showInjected}>
          <input
            type="checkbox"
            role="switch"
            checked={showInjected}
            onChange={(event) => onInjected(event.target.checked)}
          />
            <Icon name="layers" size={15} />
            <span className="sr-only">{text.showInjected}</span>
          </label>
        </div>
      </div>
      {confirmClose && canClose ? <div className="session-close-confirm" role="group" aria-labelledby="session-close-confirm">
        <p id="session-close-confirm">{controlText.closeSessionConfirm}</p>
        <button type="button" className="settings-save is-danger" disabled={closing} onClick={() => void closeSession()}>{controlText.closeSession}</button>
        <button type="button" className="text-button" disabled={closing} onClick={() => setConfirmClose(false)}>{controlText.cancel}</button>
      </div> : null}
      {session.compactError ? <p className="inline-error session-close-status" role="status">{text.compactFailedPrefix}{readableError(session.compactError)}</p> : null}
      {closeError ? <p className="inline-error session-close-status" role="status">{closeError}</p> : closeMessage ? <p className="muted session-close-status" role="status">{closeMessage}</p> : null}
      {details ? <SessionDetailsPanel session={session} focusContext={details === "context"} onClose={closeDetails} /> : null}
    </header>
  );
}

export default function App() {
  const state = useCatalog();
  const [selected, setSelected] = useState<string | undefined>(
    selectedFromHash,
  );
  const [systemTab, setSystemTab] = useState(systemFromHash);
  const [newConversation, setNewConversation] = useState(() => newConversationFromHash(location.hash));
  const [newConversationVersion, setNewConversationVersion] = useState(0);
  const [openingJob, setOpeningJob] = useState<{ id: string; prompt: string; tokens: ComposerToken[] }>();
  const [handoff, setHandoff] = useState<{ sessionId: string; prompt: string; tokens: ComposerToken[] }>();
  const systemOpen = Boolean(systemTab);
  const [filter, setFilter] = useState<"active" | "all">(() => readPreference<string>("sessionFilter", "active") === "all" ? "all" : "active");
  // Status counters in the top bar narrow the list to the selected statuses until they are clicked again.
  const [statusFilters, setStatusFilters] = useState<CounterStatus[]>(() => {
    const saved = readPreference<unknown>("statusFilters", []);
    return COUNTER_STATUSES.filter(status => Array.isArray(saved) && saved.includes(status));
  });
  useEffect(() => savePreference("statusFilters", statusFilters), [statusFilters]);
  const statuses = useMemo(() => statusFilters.length ? statusFilters : undefined, [statusFilters]);
  const toggleStatus = (status: CounterStatus) => setStatusFilters(value =>
    COUNTER_STATUSES.filter(item => item === status ? !value.includes(item) : value.includes(item)));
  const chooseFilter = (value: "active" | "all") => { setStatusFilters([]); setFilter(value); };
  const [query, setQuery] = useState("");
  // "" stores the "All" tab.
  const [machineFilter, setMachineFilter] = useState(() => readPreference<string>("machineFilter", ""));
  const chooseMachine = (name?: string) => { setMachineFilter(name ?? ""); savePreference("machineFilter", name ?? ""); };
  const [theme, setTheme] = useState(() =>
    readPreference<string>("theme", "system"),
  );
  const [groups, setGroups] = useState<Record<string, boolean>>(() =>
    normalizeGroupPreferences(readPreference("groups", {})),
  );
  const [hiddenDirectories, setHiddenDirectories] = useState<string[]>(() =>
    readPreference("hiddenDirectories", []),
  );
  const [pinnedDirectories, setPinnedDirectories] = useState<string[]>(() =>
    readPreference("pinnedDirectories", []),
  );
  const [width, setWidth] = useState(() =>
    Math.min(480, Math.max(240, readPreference<number>("sidebarWidth", 320))),
  );
  const [now, setNow] = useState(Date.now());
  const [sessionConnection, setDetailConnection] = useState<{ id: string; value: Connection }>();
  const onDetailConnection = useCallback((value?: Connection) => {
    if (!selected) return;
    setDetailConnection(current => value ? { id: selected, value } : current?.id === selected ? undefined : current);
  }, [selected]);
  const detailConnection = sessionConnection?.id === selected ? sessionConnection?.value : undefined;
  const [showReasoning, setShowReasoning] = useState(() =>
    readPreference("showReasoning", false),
  );
  const [showInjected, setShowInjected] = useState(() =>
    readPreference("showInjected", false),
  );
  const widthRef = useRef(width);
  widthRef.current = width;
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void startCatalog();
    return stopCatalog;
  }, []);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => savePreference("sessionFilter", filter), [filter]);
  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dataset.theme = theme;
    savePreference("theme", theme);
  }, [theme]);
  useEffect(() => {
    const onPop = () => { setSelected(selectedFromHash()); setSystemTab(systemFromHash()); setNewConversation(newConversationFromHash(location.hash)); setOpeningJob(undefined); };
    addEventListener("popstate", onPop);
    addEventListener("hashchange", onPop);
    return () => {
      removeEventListener("popstate", onPop);
      removeEventListener("hashchange", onPop);
    };
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.target instanceof HTMLElement && event.target.closest('[role="menu"], dialog, .composer-stack, .directory-actions'))) return;
      const editing =
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable);
      if (event.key === "Escape") {
        if (systemFromHash()) { history.pushState({}, "", "#/"); setSystemTab(undefined); document.querySelector<HTMLButtonElement>(".system-button")?.focus(); }
        setQuery("");
        search.current?.blur();
      }
      if (editing || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key.toLowerCase() === "n") {
        const button = document.querySelector<HTMLButtonElement>(".new-conversation-button");
        if (button) { event.preventDefault(); button.click(); }
        return;
      }
      if (event.key === "/") {
        setSystemTab(undefined);
        if (systemFromHash()) setHash();
        event.preventDefault();
        if (window.innerWidth < 900) {
          setSelected(undefined);
          setHash();
        }
        requestAnimationFrame(() => search.current?.focus());
        return;
      }
      if (systemFromHash()) return;
      if (!["j", "k", "ArrowUp", "ArrowDown"].includes(event.key)) return;
      const buttons = [
        ...document.querySelectorAll<HTMLButtonElement>(".session-row"),
      ].filter((button) => button.offsetParent);
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.findIndex(
        (button) => button === document.activeElement,
      );
      const next =
        event.key === "j" || event.key === "ArrowDown"
          ? Math.min(buttons.length - 1, index + 1)
          : Math.max(0, index - 1);
      buttons[next]?.focus();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  const waiting = state.sessions.filter(
    (session) => session.status === "waiting_approval",
  ).length;
  const errors = state.sessions.filter(
    (session) => session.status === "error",
  ).length;
  const running = state.sessions.filter(
    (session) => session.status === "running",
  ).length;
  useEffect(() => {
    const title = () => {
      document.title =
        document.hidden && waiting
          ? `(${waiting} ${labels.waiting}) AgentHub`
          : document.hidden && errors
            ? `(${errors} ${labels.error}) AgentHub`
            : text.app;
    };
    title();
    document.addEventListener("visibilitychange", title);
    return () => document.removeEventListener("visibilitychange", title);
  }, [waiting, errors]);

  function resize(event: ReactPointerEvent<HTMLDivElement>) {
    const element = event.currentTarget;
    const start = event.clientX;
    const initialWidth = width;
    element.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent) =>
      setWidth(
        Math.max(240, Math.min(480, initialWidth + next.clientX - start)),
      );
    const up = () => {
      savePreference("sidebarWidth", widthRef.current);
      element.removeEventListener("pointermove", move);
      element.removeEventListener("lostpointercapture", up);
    };
    element.addEventListener("pointermove", move);
    element.addEventListener("lostpointercapture", up);
  }
  const open = (id: string) => {
    setSystemTab(undefined);
    setNewConversation(undefined);
    setOpeningJob(undefined);
    setSelected(id);
    setHash(id);
  };
  const localMachines = state.machines.filter(machine => machine.local).map(machine => machine.name);
  const directories = recentLocalDirectories(state.sessions, localMachines);
  const openNew = (cwd?: string, kind?: JobKind) => {
    const directory = cwd ?? state.sessions.find(session => session.sessionId === selected && localMachines.includes(session.machine))?.cwd ?? directories[0] ?? "";
    const hash = newConversationHash(directory, kind);
    if (!kind) setNewConversationVersion(value => value + 1);
    setNewConversation(newConversationFromHash(hash)); setSystemTab(undefined); setSelected(undefined); setOpeningJob(undefined);
    setDetailConnection(undefined);
    history.pushState({}, "", hash);
  };
  useEffect(() => {
    if (!openingJob) return;
    const job = state.jobs.find(value => value.id === openingJob.id);
    if (job?.sessionId && state.sessions.some(session => session.sessionId === job.sessionId)) {
      if (newConversation) {
        const directoryDraftKey = draftKey(undefined, newConversation.cwd);
        const nextDraft = loadDraft(directoryDraftKey);
        storeDraft(job.sessionId, nextDraft);
        storeDraft(directoryDraftKey, { text: "" });
      }
      setHandoff({ sessionId: job.sessionId, prompt: openingJob.prompt, tokens: openingJob.tokens });
      setSelected(job.sessionId); setNewConversation(undefined); setSystemTab(undefined);
      location.replace(`#/s/${encodeURIComponent(job.sessionId)}`);
      setOpeningJob(undefined);
    } else if (job && (job.state === "failed" || job.state === "cancelled")) setOpeningJob(undefined);
  }, [openingJob, state.jobs, state.sessions, newConversation]);
  const back = () => {
    setSelected(undefined);
    setNewConversation(undefined);
    setOpeningJob(undefined);
    setDetailConnection(undefined);
    setHash();
  };
  const session = state.sessions.find((item) => item.sessionId === selected);
  const machine =
    session && state.machines.find((item) => item.name === session.machine);
  const connection =
    state.connection.state !== "connected"
      ? state.connection
      : detailConnection || state.connection;
  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="brand">
          <img className="brand-mark" src="/favicon.svg" alt="" width={24} height={24} aria-hidden="true" />
          <strong>{text.app}</strong>
        </div>
        <div className="counters" role="group" aria-label={labels.filter}>
          {(
            [
              ["running", running, labels.running],
              ["waiting_approval", waiting, labels.waiting],
              ["error", errors, labels.error],
            ] as const
          ).map(([status, count, label]) => (
            <span
              key={status}
              className={`counter counter-${status} ${count ? "nonzero" : ""} ${statusFilters.includes(status) ? "selected" : ""}`}
            >
              <button type="button" className="counter-filter" aria-pressed={statusFilters.includes(status)}
                title={text.filterByStatus.replace("{status}", label)}
                onClick={() => toggleStatus(status)}>
                <StatusDot status={status} />
                <b>{count}</b>
                {label}
              </button>
              {status === "error" && count > 0 ? <button className="counter-clear" aria-label={text.clearAllErrors} title={text.clearAllErrors}
                onClick={() => dismissErrors(state.sessions.filter(item => item.status === "error").map(item => ({ sessionId: item.sessionId, ts: errorTimestamp(item) })))}><Icon name="check" size={12} /></button> : null}
            </span>
          ))}
        </div>
        <div className="top-spacer" />
        <button className="system-button" aria-pressed={systemOpen} onClick={() => { setSystemTab("status"); location.hash = "#/system/status"; }} aria-label={text.systemPage} title={text.systemPage}><Icon name="wrench" size={14} /> <span>{text.systemPage}</span></button>
        <div className="theme-switch" role="radiogroup" aria-label={text.theme}>
          {(
            [
              ["system", "monitor", text.system],
              ["light", "sun", text.light],
              ["dark", "moon", text.dark],
            ] as const
          ).map(([value, icon, label]) => (
            <button
              key={value}
              role="radio"
              aria-checked={theme === value}
              className={theme === value ? "selected" : ""}
              onClick={() => setTheme(value)}
              title={label}
              aria-label={label}
            >
              <Icon name={icon} size={14} />
            </button>
          ))}
        </div>
        <div className="theme-switch language-switch" role="radiogroup" aria-label={text.language}>
          {(["zh", "en"] as const).map(value => <button key={value} role="radio" aria-checked={locale === value}
            className={locale === value ? "selected" : ""} aria-label={value === "zh" ? text.languageZh : text.languageEn}
            onClick={() => {
              if (value === locale) return;
              savePreference("language", value);
              location.reload();
            }}>{value}</button>)}
        </div>
        <ConnectionButton
          connection={connection}
          onRetry={() => {
            retryCatalog();
            if (selected) void sessionCache(selected).retry();
          }}
        />
      </header>
      {state.controlError ? <div className="inline-error control-access-error" role="status">{state.controlError}</div> : null}
      <div className="workspace">
        <aside
          className={`session-sidebar ${selected || systemOpen || newConversation ? "has-selection" : ""}`}
          style={{ "--sidebar-width": `${width}px` } as CSSProperties}
          aria-label={text.sessions}
        >
          <div className="sidebar-heading">
            <div className="sidebar-title"><h2>{text.sessions}</h2>
              {state.controlAllowed ? <button type="button" className="header-icon-button new-conversation-button" onClick={() => openNew()} aria-label={composerText.newConversationButton} title={`${composerText.newConversationButton} (N)`}><Icon name="squarePen" size={16} /></button> : null}
            </div>
            <div className="segmented" role="group" aria-label={labels.filter}>
                            <button
                aria-pressed={!statuses && filter === "active"}
                className={!statuses && filter === "active" ? "selected" : ""}
                onClick={() => chooseFilter("active")}
                title={text.activeHint}
              >
                {text.active}
              </button>
              <button
                aria-pressed={!statuses && filter === "all"}
                className={!statuses && filter === "all" ? "selected" : ""}
                onClick={() => chooseFilter("all")}
              >
                {text.all}
              </button>
            </div>
          </div>
          <div className="sidebar-search">
            <Icon name="search" size={14} className="search-icon" />
            <input
              type="search"
              ref={search}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={text.searchHint}
              aria-label={text.search}
            />
            <kbd>/</kbd>
          </div>
          <MachineTabs machines={state.machines} sessions={state.sessions} value={state.machines.some(item => item.name === machineFilter) ? machineFilter : undefined} onChange={chooseMachine} />
          {state.error ? (
            <div className="inline-error" role="status">
              {state.error}{" "}
              <button className="text-button" onClick={retryCatalog}>
                {text.retry}
              </button>
            </div>
          ) : null}
          <SessionList
            sessions={state.sessions}
            machines={state.machines}
            machineFilter={state.machines.length > 1 && state.machines.some(item => item.name === machineFilter) ? machineFilter : undefined}
            selected={selected}
            query={query}
            filter={statuses ? "in_progress" : filter}
            statuses={statuses}
            statusLabel={statuses ? statusSelectionLabel(statuses) : undefined}
            now={Math.floor(now / 60_000) * 60_000}
            groups={groups}
            hidden={hiddenDirectories}
            pinned={pinnedDirectories}
            directoryFilters={state.directoryFilters}
            recentWindowHours={state.recentWindowHours}
            olderAfterDays={state.olderAfterDays}
            directorySessionLimit={state.directorySessionLimit}
            collapseInactiveDirectories={state.collapseInactiveDirectories}
            highlighted={state.highlighted}
            sources={state.sources}
            loading={state.loading}
            onSwitchToActive={() => chooseFilter("active")}
            onSelect={open}
            onNew={state.controlAllowed ? cwd => openNew(cwd) : undefined}
            onHide={(key) => {
              const next = hiddenDirectories.includes(key)
                ? hiddenDirectories.filter(item => item !== key)
                : [...hiddenDirectories, key];
              setHiddenDirectories(next);
              savePreference("hiddenDirectories", next);
            }}
            onPin={(key) => {
              const next = pinnedDirectories.includes(key)
                ? pinnedDirectories.filter(item => item !== key)
                : [...pinnedDirectories, key];
              setPinnedDirectories(next);
              savePreference("pinnedDirectories", next);
            }}
            onGroup={(key, collapsed) => {
              if (query.trim()) return;
              const next = { ...groups, [key]: collapsed };
              setGroups(next);
              savePreference("groups", next);
            }}
          />
          <div
            className="sidebar-resize"
            role="separator"
            aria-orientation="vertical"
            aria-valuemin={240}
            aria-valuemax={480}
            aria-valuenow={width}
            aria-label={text.resize}
            tabIndex={0}
            onPointerDown={resize}
            onKeyDown={(event) => {
              if (
                ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
              ) {
                event.preventDefault();
                const next =
                  event.key === "Home"
                    ? 240
                    : event.key === "End"
                      ? 480
                      : Math.max(
                          240,
                          Math.min(
                            480,
                            width + (event.key === "ArrowRight" ? 10 : -10),
                          ),
                        );
                setWidth(next);
                savePreference("sidebarWidth", next);
              }
            }}
          />
        </aside>
        <main className={`main-pane ${systemOpen ? "show-system" : ""}`}>
          {systemOpen ? <SystemPage tab={systemTab!} sessions={state.sessions} onBack={() => { setSystemTab(undefined); setHash(selected); document.querySelector<HTMLButtonElement>(".system-button")?.focus(); }} /> : null}
          {!systemOpen && <>
          {newConversation ? <NewConversation key={newConversationVersion} cwd={newConversation.cwd} kind={newConversation.kind} directories={directories}
            localSessions={state.sessions.filter(session => localMachines.includes(session.machine))}
            onLocation={(cwd, kind) => openNew(cwd, kind)} onSelect={open} onBack={back}
            onCreated={(job: Job, prompt, tokens) => { if (job.kind !== "agy") setOpeningJob({ id: job.id, prompt, tokens }); }} /> : session ? (
            <>
              <SessionHeader
                key={session.sessionId}
                session={session}
                now={now}
                showReasoning={showReasoning}
                showInjected={showInjected}
                onInjected={(value) => {
                  setShowInjected(value);
                  savePreference("showInjected", value);
                }}
                onReasoning={(value) => {
                  setShowReasoning(value);
                  savePreference("showReasoning", value);
                }}
                onBack={back}
                onSelectParent={open}
                parent={state.sessions.find(item => item.sessionId === session.parentSessionId)}
                machine={machine}
              />
              {machine?.online === false ? (
                <div
                  className="offline-banner"
                  role="status"
                  title={machine.error}
                >
                  {text.offlineBanner}
                </div>
              ) : null}
              {machine && !machine.local && state.controlAllowed && machineAllowsSessionControl(session, machine) ? <p className="muted remote-control-note">{remoteText.controlForwarded}</p> : null}
              <SessionControlProvider session={session}
                allowed={state.controlAllowed && session.capabilities.control && machineAllowsSessionControl(session, machine) && !session.stale}
                local={machine?.local === true}
                online={state.connection.state === "connected" && detailConnection?.state !== "offline" && detailConnection?.state !== "reconnecting" && machine?.online !== false}>
              <TaskProvider key={session.sessionId} session={session} local={machine?.local === true} select={open}>
              <TimelineView
                key={session.sessionId}
                id={session.sessionId}
                cwd={session.cwd}
                running={session.status === "running" && !session.stale && machine?.online !== false}
                showReasoning={showReasoning}
                showInjected={showInjected}
                onConnection={onDetailConnection}
                initialPrompt={handoff?.sessionId === session.sessionId ? handoff.prompt : undefined}
                initialTokens={handoff?.sessionId === session.sessionId ? handoff.tokens : undefined}
              />
              <TaskStrip />
              </TaskProvider>
              <SessionControlFooter />
              </SessionControlProvider>
            </>
          ) : selected ? (
            <div className="empty-state">
              {state.loading ? text.loading : labels.missingSession}
              <button className="text-button" onClick={back}>
                {text.back}
              </button>
            </div>
          ) : (
            <div className="welcome">
              <img className="welcome-mark" src="/favicon.svg" alt="" width={48} height={48} aria-hidden="true" />
              <h1>{text.app}</h1>
              <p>{text.selectSession}</p>
              {!state.controlAllowed ? <p className="muted">{text.readOnly}</p> : null}
            </div>
          )}</>}
        </main>
      </div>
    </div>
  );
}
