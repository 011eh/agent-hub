import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import type { Connection, SessionExportContent, SessionHighlight } from "./data";
import {
  catalog,
  clearSessionHighlight,
  controlApi,
  exportSession,
  retryCatalog,
  sessionCache,
  startCatalog,
  stopCatalog,
  useCatalog,
  useSession,
} from "./data";
import type { ClaudeProfile, Job, JobKind, MachineMeta, SessionMeta } from "./model";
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
import { FilePanel, requestFileAction, useFileOpenAllowed } from "./FilePanel";
import type { FileOpenRequest } from "./FilePanel";
import { TaskProvider } from "./TaskContext";
import { TaskStrip } from "./TaskStrip";
import { Icon, Spinner } from "./icons";
import {
  relativeTime,
  sessionRelativeTime,
  savePreference,
  readPreference,
  duration,
  exactTime,
  readableError,
} from "./utils";
import { composerText, controlText, systemText, dateLocale, labels, locale, statusText, text, subsessionCount } from "./strings";
import { DIRECTORY_SESSION_LIMIT, delegatedDescendants, directoryLabel, findSessionPath, groupSessions, isActiveSession, isGroupCollapsed, matchesSessionQuery, normalizeGroupPreferences, RECENT_WINDOW_MS, retainFinished, runningSessions, timestamp, viewMatcher, visibleDirectorySessions } from "./sessionGrouping";
import type { DirectoryFilters, DirectoryGroup } from "./sessionGrouping";
import { resumeCommand } from "./resumeCommand";
import { SystemPage, type SystemTab } from "./SystemPage";
import { dismissErrors, errorTimestamp } from "./errorAcknowledgment";
import { useAcknowledgeCompletion, useUnseenCompletion } from "./completionAcknowledgment";
import { delegationChildren, isDelegating, type ChildrenMap } from "./delegatedActivity";
import { SessionControlFooter, SessionControlProvider } from "./ControlUI";
import { RevealSession } from "./CodexResultsNotice";
import { MachineIcon, machineColorProps, machineDisplayName } from "./MachineBadge";
import { machineTabLayout } from "./machineTabLayout";
import { copyText } from "./clipboard";
import { useSidebarMotion } from "./sidebarMotion";
import { observeStatusMotion } from "./statusMotion";
import { NewConversation } from "./NewConversation";
import { draftKey, loadDraft, machineAllowsNewConversation, machineAllowsSessionControl, newConversationFromHash, newConversationHash, recentDirectories, storeDraft } from "./controlState";
import type { ComposerToken } from "./controlState";
import { ActivityDetailSelect } from "./ActivityDetailSelect";
import { useStatusCounts } from "./statusCounts";
import type { CardInput } from "./cardModel";
import { useActivityDetail } from "./activityDetail";
import "./styles.css";
import "./activitySettings.css";
import "./sessionTabs.css";
import "./motion.css";
import { SessionBoard, ViewSwitch } from "./SessionBoard";
import "./board.css";

type SessionTab = Pick<SessionMeta, "sessionId" | "parentSessionId" | "nativeId" | "title" | "kind" | "machine" | "status" | "stale" | "lastTurnMarker" | "lastTurnMarkerAt" | "lastPromptAt"> & { settings?: false };
const SETTINGS_TAB = "settings";
/** Collapse key of the single Older directories section shared by all machines. */
const OLDER_ALL_KEY = "directory-bucket:older";
const settingsTab = { sessionId: SETTINGS_TAB, settings: true } as const;
const SYSTEM_SUBTABS: SystemTab[] = ["status", "mcp", "jobs", "logs", "settings"];
type SessionKindFilter = "all" | JobKind;
const SESSION_KINDS: JobKind[] = ["codex", "claude", "agy"];
const SESSION_STATUSES: SessionMeta["status"][] = ["running", "compacting", "idle", "waiting_approval", "error", "unknown"];
type TabInsertion = "before" | "after";
type SessionExportAction = "copy" | "save";

function downloadSessionMarkdown(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function useSessionExport(session: SessionMeta) {
  const [feedback, setFeedback] = useState("");
  const request = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    request.current?.abort();
    clearTimeout(timer.current);
  }, []);
  async function run(action: SessionExportAction, content: SessionExportContent) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    clearTimeout(timer.current);
    setFeedback(text.exportingSession);
    try {
      const response = await exportSession(session.sessionId, content, controller.signal);
      if (action === "save") {
        const disposition = response.headers.get("content-disposition") ?? "";
        const filename = /\bfilename="([^"]+\.md)"/i.exec(disposition)?.[1]
          ?? (content === "full" ? "session.md" : `session-${content}.md`);
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        downloadSessionMarkdown(blob, filename);
        setFeedback(text.sessionExportSaved);
      } else {
        const markdown = await response.text();
        if (controller.signal.aborted) return;
        const copied = await copyText(markdown);
        if (controller.signal.aborted) return;
        if (!copied) {
          setFeedback(text.sessionExportCopyFailed);
          return;
        }
        setFeedback(text.sessionExported);
      }
      timer.current = setTimeout(() => setFeedback(""), 3000);
    } catch {
      if (!controller.signal.aborted) setFeedback(text.sessionExportFailed);
    } finally {
      request.current = null;
    }
  }
  return { busy: feedback === text.exportingSession, run, feedback };
}

const EXPORT_CONTENT_KEY = "agenthub.exportContent";
const EXPORT_OPTIONS = [
  { content: "full", label: () => text.exportFullRecord, description: () => text.exportFullDescription },
  { content: "messages", label: () => text.exportConversationOnly, description: () => text.exportConversationDescription },
  { content: "compact", label: () => text.exportCompact, description: () => text.exportCompactDescription },
] as const;

function loadExportContent(): SessionExportContent {
  try {
    const value = localStorage.getItem(EXPORT_CONTENT_KEY);
    if (value === "full" || value === "messages" || value === "compact") return value;
  } catch { /* Storage can be unavailable. */ }
  return "full";
}

/** Content type is chosen first and remembered; the two actions then export that content. */
function SessionExportActions({ sessionExport, onSelect }: {
  sessionExport: ReturnType<typeof useSessionExport>;
  onSelect: () => void;
}) {
  const [content, setContent] = useState(loadExportContent);
  const choose = (value: SessionExportContent) => {
    setContent(value);
    try { localStorage.setItem(EXPORT_CONTENT_KEY, value); } catch { /* Remembering is optional. */ }
  };
  const run = (action: SessionExportAction) => {
    onSelect();
    void sessionExport.run(action, content);
  };
  return <>
    <div className="session-export-group" role="group" aria-label={text.exportContent}>
      {EXPORT_OPTIONS.map(option => <button key={option.content} type="button" role="menuitemradio" tabIndex={-1}
        className="session-export-option" aria-checked={content === option.content} aria-label={option.label()} title={option.description()}
        onClick={() => choose(option.content)}>
        <span className="session-export-check" aria-hidden="true">{content === option.content ? <Icon name="check" size={13} /> : null}</span>
        <span className="session-export-option-label" aria-hidden="true">{option.label()}</span>
        <span className="session-export-option-description" aria-hidden="true">{option.description()}</span>
      </button>)}
    </div>
    <div className="session-export-actions">
      <button type="button" role="menuitem" tabIndex={-1} disabled={sessionExport.busy} onClick={() => run("copy")}>
        <Icon name="copy" size={13} />{text.exportSessionCopy}
      </button>
      <button type="button" role="menuitem" tabIndex={-1} disabled={sessionExport.busy} onClick={() => run("save")}>
        <Icon name="download" size={13} />{text.exportSessionFile}
      </button>
    </div>
  </>;
}

function navigateSessionMenu(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)')];
  if (!items.length) return;
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  const last = items.length - 1;
  const next = event.key === "Home" ? 0 : event.key === "End" ? last
    : event.key === "ArrowDown" ? (index + 1) % items.length : index <= 0 ? last : index - 1;
  items[next]?.focus();
}

function SessionHeaderExport({ sessionExport }: {
  sessionExport: ReturnType<typeof useSessionExport>;
}) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const initialItem = useRef<"first" | "last">("first");
  useEffect(() => {
    if (!open) return;
    const items = menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="menuitemradio"]');
    if (items?.length) items[initialItem.current === "first" ? 0 : items.length - 1]?.focus();
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const close = () => { trigger.current?.focus(); setOpen(false); };
  return <div className="copy-control session-export-copy" ref={container} onKeyDown={event => {
    if (!open) return;
    if (event.key === "Escape") { event.stopPropagation(); close(); }
    if (event.key === "Tab") close();
  }}>
    <button type="button" className="header-icon-button" ref={trigger} aria-label={text.exportSession} title={text.exportSession}
      aria-haspopup="menu" aria-expanded={open} aria-disabled={sessionExport.busy} onClick={() => {
        if (sessionExport.busy) return;
        initialItem.current = "first";
        setOpen(current => !current);
      }} onKeyDown={event => {
        if (sessionExport.busy || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
        event.preventDefault();
        initialItem.current = event.key === "ArrowDown" ? "first" : "last";
        setOpen(true);
      }}>
      {sessionExport.busy ? <Spinner /> : <Icon name="export" size={15} />}
    </button>
    {open ? <div className="row-menu session-export-menu" role="menu" aria-label={text.exportSession} ref={menu} onKeyDown={navigateSessionMenu}>
      <SessionExportActions sessionExport={sessionExport} onSelect={close} />
    </div> : null}
    <span className="copy-feedback" role="status">{sessionExport.feedback}</span>
  </div>;
}

function sessionTab(session: SessionMeta): SessionTab {
  return {
    sessionId: session.sessionId,
    parentSessionId: session.parentSessionId,
    nativeId: session.nativeId,
    title: session.title,
    kind: session.kind,
    machine: session.machine,
    status: session.status,
    stale: session.stale,
    lastTurnMarker: session.lastTurnMarker,
    lastTurnMarkerAt: session.lastTurnMarkerAt,
    lastPromptAt: session.lastPromptAt,
  };
}

function readSessionTabs(): SessionTab[] {
  const saved = readPreference<unknown>("sessionTabs", []);
  if (!Array.isArray(saved)) return [];
  return saved.filter((value): value is SessionTab => typeof value === "object" && value !== null &&
    typeof value.sessionId === "string" && typeof value.nativeId === "string" && typeof value.machine === "string" &&
    typeof value.title === "string" && SESSION_KINDS.includes(value.kind) && SESSION_STATUSES.includes(value.status));
}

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

/** A tab has no room for a machine name; its colored icon identifies it and the tooltip spells it out. */
function TabMachine({ machine }: { machine?: MachineMeta }) {
  if (!machine) return null;
  const color = machineColorProps(machine);
  return <span className={`tab-machine ${color.className}`} style={color.style} aria-hidden="true"><MachineIcon machine={machine} size={12} /><span className="sr-only">{machineDisplayName(machine)}</span></span>;
}

function SessionTabs({ tabs, selected, sessionChildren, machines, loading, onSelect, onClose, onReveal, onReorder }: {
  tabs: (SessionTab | typeof settingsTab)[];
  selected?: string;
  sessionChildren: ChildrenMap;
  machines: MachineMeta[];
  loading: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onReveal: (id: string) => void;
  onReorder: (id: string, targetId: string, position: TabInsertion) => void;
}) {
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const draggedTab = useRef<string | undefined>(undefined);
  const [dropTarget, setDropTarget] = useState<{ id: string; position: TabInsertion }>();
  const [closingTabs, setClosingTabs] = useState<Set<string>>(() => new Set());
  const closeTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const closeCallback = useRef(onClose);
  useLayoutEffect(() => { closeCallback.current = onClose; });
  useEffect(() => () => { for (const timer of closeTimers.current.values()) clearTimeout(timer); }, []);
  const finishClose = (id: string) => {
    const timer = closeTimers.current.get(id);
    if (timer === undefined) return;
    clearTimeout(timer);
    closeTimers.current.delete(id);
    // Several exits can finish together. Commit each close before the next one
    // chooses its replacement selection from the current tab list.
    flushSync(() => {
      closeCallback.current(id);
      setClosingTabs(current => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    });
  };
  const requestClose = (id: string) => {
    if (closeTimers.current.has(id)) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) { onClose(id); return; }
    setClosingTabs(current => new Set(current).add(id));
    // Animation completion normally removes the tab. The timer also covers a
    // preference change or a browser that suppresses the animation event.
    closeTimers.current.set(id, setTimeout(() => finishClose(id), 200));
  };
  useEffect(() => {
    const preference = matchMedia("(prefers-reduced-motion: reduce)");
    const finishPending = () => {
      if (preference.matches) for (const id of closeTimers.current.keys()) finishClose(id);
    };
    preference.addEventListener("change", finishPending);
    return () => preference.removeEventListener("change", finishPending);
  }, []);
  const { jobs, sessions, sourcesReady } = useCatalog();
  const available = useMemo(() => new Map(sessions.map(session => [session.sessionId, session])), [sessions]);
  const unseenCompletion = useUnseenCompletion(jobs, sessions);
  // Keep the selected tab visible when the bar overflows (many tabs, narrow screens).
  useEffect(() => {
    if (selected) tabRefs.current.get(selected)?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected, tabs.length]);
  if (!tabs.length) return null;
  const moveFocus = (index: number) => {
    const next = tabs[(index + tabs.length) % tabs.length];
    if (!next) return;
    onSelect(next.sessionId);
    requestAnimationFrame(() => document.getElementById(`session-tab-${encodeURIComponent(next.sessionId)}`)?.focus({ preventScroll: true }));
  };
  const severalMachines = new Set(tabs.flatMap(tab => tab.settings ? [] : [tab.machine])).size > 1;
  return <nav className="session-tabs" role="tablist" aria-label={text.sessionTabs} onDragOver={event => {
    if (event.target === event.currentTarget) setDropTarget(undefined);
  }} onDragLeave={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropTarget(undefined);
  }} onAuxClick={event => {
    if (event.button !== 1) return;
    const tab = (event.target as HTMLElement).closest<HTMLElement>("[data-tab-session]");
    if (tab?.dataset.tabSession) { event.preventDefault(); requestClose(tab.dataset.tabSession); }
  }}>
    {tabs.map((tab, index) => {
      const settings = tab.settings;
      const session = settings ? undefined : available.get(tab.sessionId);
      const unavailable = !settings && !loading && !session;
      const ownStatus = settings ? "unknown" : session?.status ?? tab.status;
      const status = unavailable || !sourcesReady && ownStatus === "error" ? "unknown" : ownStatus;
      const delegating = status === "idle" && !!session && isDelegating(session, sessionChildren);
      const machineLabel = settings ? "" : machineDisplayName(machines.find(machine => machine.name === tab.machine), tab.machine);
      const tabTitle = settings ? systemText.page : tab.title || tab.nativeId || text.untitled;
      const label = settings ? tabTitle : `${tabTitle} · ${machineLabel} · ${unavailable ? text.sessionUnavailable : statusText[delegating ? "delegating" : status]}`;
      const tooltip = settings ? tabTitle : `${tabTitle}
${tab.kind} · ${machineLabel} · ${tab.nativeId}${delegating ? `\n${statusText.delegating}` : ""}`;
      const insertion = dropTarget?.id === tab.sessionId ? ` drop-${dropTarget.position}` : "";
      const closing = closingTabs.has(tab.sessionId);
      return <div className={`session-tab-item${insertion}${closing ? " is-closing" : ""}`} role="presentation" data-tab-session={tab.sessionId} key={tab.sessionId}
        inert={closing} aria-hidden={closing || undefined} draggable={!settings && !closing}
        onAnimationEnd={event => { if (event.target === event.currentTarget && event.animationName === "motion-tab-out") finishClose(tab.sessionId); }}
        onDragStart={event => {
          if (settings || (event.target as Element).closest(".tab-close")) { event.preventDefault(); return; }
          draggedTab.current = tab.sessionId;
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("application/x-agenthub-session-tab", tab.sessionId);
        }}
        onDragOver={event => {
          if (!draggedTab.current) return;
          if (draggedTab.current === tab.sessionId) { setDropTarget(undefined); return; }
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          const bounds = event.currentTarget.getBoundingClientRect();
          const position = settings || event.clientX < bounds.left + bounds.width / 2 ? "before" : "after";
          setDropTarget(current => current?.id === tab.sessionId && current.position === position ? current : { id: tab.sessionId, position });
        }}
        onDrop={event => {
          if (!draggedTab.current || draggedTab.current === tab.sessionId) return;
          event.preventDefault();
          const bounds = event.currentTarget.getBoundingClientRect();
          onReorder(draggedTab.current, tab.sessionId, settings || event.clientX < bounds.left + bounds.width / 2 ? "before" : "after");
          draggedTab.current = undefined;
          setDropTarget(undefined);
        }}
        onDragEnd={() => { draggedTab.current = undefined; setDropTarget(undefined); }}>
      <button type="button" role="tab" id={`session-tab-${encodeURIComponent(tab.sessionId)}`} aria-controls="session-view-panel"
        aria-selected={selected === tab.sessionId} tabIndex={selected === tab.sessionId || !selected && index === 0 ? 0 : -1}
        ref={element => { if (element) tabRefs.current.set(tab.sessionId, element); else tabRefs.current.delete(tab.sessionId); }}
        className={`session-tab ${selected === tab.sessionId ? "selected" : ""} ${unavailable ? "is-unavailable" : ""}`}
        aria-label={label}
        title={tooltip}
        onClick={event => { if (event.detail <= 1) onSelect(tab.sessionId); }}
        onDoubleClick={event => {
          if (session) {
            event.preventDefault();
            onReveal(tab.sessionId);
          }
        }}
        onKeyDown={event => {
          if (event.ctrlKey && event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
            event.preventDefault();
            const left = event.key === "ArrowLeft";
            const neighbor = tabs[index + (left ? -1 : 1)];
            if (!settings && neighbor && !neighbor.settings) {
              const button = event.currentTarget;
              onReorder(tab.sessionId, neighbor.sessionId, left ? "before" : "after");
              requestAnimationFrame(() => {
                button.focus({ preventScroll: true });
                button.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
              });
            }
            return;
          }
          if (event.key === "ArrowRight") { event.preventDefault(); moveFocus(index + 1); }
          if (event.key === "ArrowLeft") { event.preventDefault(); moveFocus(index - 1); }
          if (event.key === "Home") { event.preventDefault(); moveFocus(0); }
          if (event.key === "End") { event.preventDefault(); moveFocus(tabs.length - 1); }
        }}>
        {settings ? <span className="tab-settings-icon" aria-hidden="true"><Icon name="wrench" size={14} /></span> : <>
          <StatusDot status={status} stale={session ? session.stale : tab.stale} delegating={delegating} completed={!unavailable && unseenCompletion(session ?? tab)} />
          <KindIcon kind={tab.kind} />
        </>}
        <span className="tab-title" data-title={tabTitle}><span>{tabTitle}</span></span>
        {!settings && severalMachines ? <TabMachine machine={machines.find(machine => machine.name === tab.machine)} /> : null}
      </button>
      <button type="button" className="tab-close" aria-label={`${text.closeTab} · ${tabTitle}${machineLabel ? ` · ${machineLabel}` : ""}`} title={text.closeTab}
        onClick={() => requestClose(tab.sessionId)}><Icon name="x" size={13} /></button>
    </div>;
    })}
  </nav>;
}

function KindFilters({ value, counts, onChange }: { value: SessionKindFilter; counts: Record<SessionKindFilter, number>; onChange: (value: SessionKindFilter) => void }) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const firstItem = useRef<HTMLButtonElement>(null);
  const labels: Record<SessionKindFilter, string> = { all: text.allKinds, codex: text.kindCodex, claude: text.kindClaude, agy: text.kindAgy };
  const kinds = ["all", ...SESSION_KINDS] as SessionKindFilter[];
  useEffect(() => {
    if (!open) return;
    firstItem.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return <div className="kind-filters" ref={container} role="group" aria-label={text.filterKind} onKeyDown={event => {
    if (event.key === "Escape") {
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }
    if (event.key === "Tab" && open) { trigger.current?.focus(); setOpen(false); }
  }}>
    <button type="button" className={`kind-filter kind-filter-trigger ${value === "all" ? "" : "is-filtered"}`} ref={trigger} aria-label={`${text.filterKind} · ${labels[value]}`}
      title={`${labels[value]} · ${counts[value]}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(current => !current)} onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); }
      }}>
      {value === "all" ? <Icon name="layers" size={14} /> : <KindIcon kind={value} />}
    </button>
    {open ? <div className="kind-filter-menu" role="menu" aria-label={text.filterKind} onKeyDown={event => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
      items[next]?.focus();
    }}>
      {kinds.map((kind, index) => <button key={kind} type="button" role="menuitem" ref={index === 0 ? firstItem : undefined}
        className={`kind-filter-option ${value === kind ? "selected" : ""}`} aria-current={value === kind ? "true" : undefined}
        onClick={() => { onChange(kind); setOpen(false); trigger.current?.focus(); }}>
        {kind === "all" ? <Icon name="layers" size={14} /> : <KindIcon kind={kind} />}
        <span>{kind === "all" ? text.all : labels[kind]}</span>
        <b>{counts[kind]}</b>
      </button>)}
    </div> : null}
  </div>;
}

function DirectoryMenu({ directory, onHide, onPin, onBrowse }: { directory: DirectoryGroup; onHide: (key: string) => void; onPin: (key: string) => void; onBrowse?: () => void }) {
  const [open, setOpen] = useState(false);
  const [above, setAbove] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const item = useRef<HTMLButtonElement>(null);
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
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
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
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
        <Icon name={copied === text.copied ? "check" : "more"} />
      </button>
      <span className="sr-only" role="status">{copied}</span>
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
          <button role="menuitem" onClick={() => {
            onPin(directory.key);
            setOpen(false);
            trigger.current?.focus();
          }}>
            {directory.zone === "pinned" ? text.unpinDirectory : text.pinDirectory}
          </button>
          {directory.cwd ? <button role="menuitem" onClick={async () => {
            setOpen(false);
            trigger.current?.focus();
            setCopied(await copyText(directory.cwd!) ? text.copied : text.copyFailed);
          }}>
            {text.copyPath}
          </button> : null}
          {onBrowse ? <button role="menuitem" onClick={() => {
            setOpen(false);
            onBrowse();
          }}>
            {text.browseFiles}
          </button> : null}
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

/** "All" plus one tab per machine with its icon, color, online state and in-progress count; shown for two or more machines.
 * Names share a measured width budget, with priority for the selected machine. */
function MachineTabs({ machines, sessions, value, onChange }: { machines: MachineMeta[]; sessions: SessionMeta[]; value?: string; onChange: (name?: string) => void }) {
  const bar = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const collapsed = useRef<Set<string> | null>(null);
  const shown = machines.length >= 2;
  const active = (name?: string) => sessions.filter(session => (!name || session.machine === name) && ((session.status === "running" || session.status === "compacting" || session.status === "waiting_approval"))).length;
  const tabs = [
    { key: "", name: text.all, title: text.allMachines, className: "", style: undefined as CSSProperties | undefined, icon: <Icon name="layers" size={13} className="machine-icon" />, machine: undefined as MachineMeta | undefined },
    ...machines.map(machine => {
      const color = machineColorProps(machine);
      const name = machineDisplayName(machine, machine.name);
      return { key: machine.name, name, title: [name, machine.online === false ? text.offline : undefined].filter(Boolean).join(" · "), className: `${color.className} ${machine.online === false ? "is-offline" : ""}`, style: color.style, icon: <MachineIcon machine={machine} size={13} />, machine };
    }),
  ];
  const selectedKey = value ?? "";
  const details = tabs.map(tab => {
    const count = active(tab.key || undefined);
    const countTitle = count ? text.machineActive.replace("{n}", String(count)) : undefined;
    const description = [tab.machine?.online === false ? text.offline : undefined, countTitle].filter(Boolean).join(" · ");
    const extras = <>
      {tab.machine ? <i className={`machine-tab-state ${tab.machine.online === false ? "offline" : "online"}`} aria-hidden="true" /> : null}
      {count ? <b className="machine-tab-count" aria-hidden="true" title={countTitle}>{count}</b> : null}
    </>;
    return { ...tab, description, extras };
  });
  // Only the off-screen rows supply intrinsic widths, so rendered allocations cannot feed back into measurements.
  const pick = useRef(() => {});
  pick.current = () => {
    const element = bar.current, probe = measure.current;
    if (!element || !probe) {
      collapsed.current = null;
      return;
    }
    const width = (row: number) => [...probe.children[row]!.children].map(child => child.getBoundingClientRect().width);
    const full = width(0), icons = width(1);
    const gaps = (parseFloat(getComputedStyle(element).columnGap) || 0) * (tabs.length - 1);
    const index = Math.max(0, tabs.findIndex(tab => tab.key === selectedKey));
    const previous = new Set(tabs.flatMap((tab, index) => collapsed.current?.has(tab.key) ? [index] : []));
    const next = machineTabLayout(full.map((size, index) => size - icons[index]!),
      element.getBoundingClientRect().width - gaps - icons.reduce((total, size) => total + size, 0), index, previous);
    const animate = collapsed.current !== null && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const buttons = [...element.children] as HTMLButtonElement[];
    const names = buttons.map(button => button.querySelector<HTMLElement>(".machine-tab-name")!);
    const starts = names.map((name, index) => animate && previous.has(index) !== next.collapsed.has(index)
      ? { width: `${name.getBoundingClientRect().width}px`, opacity: getComputedStyle(name).opacity } : undefined);
    buttons.forEach((button, index) => {
      const name = names[index]!;
      const hidden = next.collapsed.has(index);
      button.style.minWidth = `${icons[index]}px`;
      button.toggleAttribute("data-icon-only", hidden);
      if (index === 0) return; // All always keeps its natural label.
      name.style.width = `${next.widths[index]}px`;
      if (!animate) name.getAnimations().forEach(animation => animation.cancel());
      else if (starts[index]) {
        name.getAnimations().forEach(animation => animation.cancel());
        name.animate([
          starts[index]!,
          { width: `${next.widths[index]}px`, opacity: hidden ? 0 : 1 },
        ], { duration: 150, easing: "ease-out" });
      }
    });
    collapsed.current = new Set([...next.collapsed].map(index => tabs[index]!.key));
  };
  useLayoutEffect(() => pick.current());
  useEffect(() => {
    const element = bar.current;
    if (!element) return;
    const observer = new ResizeObserver(() => pick.current());
    observer.observe(element);
    for (const row of measure.current?.children ?? []) observer.observe(row);
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const refresh = () => pick.current();
    motion.addEventListener("change", refresh);
    return () => { observer.disconnect(); motion.removeEventListener("change", refresh); };
  }, [shown]);
  if (!shown) return null;
  const label = (name: string) => <span className="machine-tab-name"><span className="machine-tab-label">{name}</span></span>;
  return <>
    <div ref={bar} className="machine-tabs" role="group" aria-label={text.machines}>
      {details.map(tab => <button key={tab.key} type="button" className={`machine-tab ${tab.className} ${selectedKey === tab.key ? "selected" : ""}`} style={tab.style}
        aria-pressed={selectedKey === tab.key} aria-description={tab.description || undefined} title={tab.title} onClick={() => onChange(tab.key || undefined)}>
        {tab.icon}
        {label(tab.name)}
        {tab.extras}
      </button>)}
    </div>
    <div ref={measure} className="machine-tabs-measure" aria-hidden="true">
      {[true, false].map(withName => <div key={String(withName)}>
        {details.map(tab => <span key={tab.key} className={`machine-tab ${tab.className}`} style={tab.style}>
          {tab.icon}{withName || tab.key === "" ? label(tab.name) : null}{tab.extras}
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
 * Sidebar row actions replace the time on hover, focus or selection. Touch screens show the menu next to the time.
 * Busy sessions confirm closure inline below the row.
 */
function SessionRowActions({ session, machine, state, onToggleFavorite, onOpenFiles }: { session: SessionMeta; machine?: MachineMeta; state: Pick<CatalogState, "controlAllowed" | "jobs">; onToggleFavorite?: (id: string) => void; onOpenFiles?: (id: string) => void }) {
  const close = useSessionClose(session, machine, state);
  const sessionExport = useSessionExport(session);
  const canExport = session.kind === "codex" || session.kind === "claude";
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
    <div className={`row-actions${canExport ? " has-export" : ""}${menu ? " menu-open" : ""}`} ref={container} onKeyDown={event => {
      if (!menu) return;
      if (event.key === "Escape") { event.stopPropagation(); closeMenu(); }
      if (event.key === "Tab") closeMenu();
    }}>
      <CopyButton value={session.nativeId} title={`${text.copySessionId}\n${session.nativeId}`} accessibleLabel={`${text.copySessionId} · ${title}`} />
      {close.canClose ? <button type="button" className="row-close-button" aria-label={`${controlText.closeSession} · ${title}`} title={controlText.closeSessionTitle} disabled={close.closing} onClick={close.requestClose}><Icon name="power" size={13} /></button> : null}
      <button type="button" ref={trigger} className="row-more-button" aria-haspopup="menu" aria-expanded={menu} aria-label={`${text.rowActions} · ${title}`} title={text.rowActions}
        onClick={() => setMenu(!menu)} onKeyDown={event => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          setMenu(true);
        }}>
        <Icon name={copied === text.copied ? "check" : "more"} size={14} />
      </button>
      {menu ? <div className="row-menu" role="menu" aria-label={text.rowActions} onKeyDown={navigateSessionMenu}>
        <button type="button" role="menuitem" tabIndex={-1} autoFocus onClick={async () => { setCopied(await copyText(session.nativeId) ? text.copied : text.copyFailed); closeMenu(); }}>
          <Icon name="copy" size={13} />{text.copySessionId}
        </button>
        {onToggleFavorite ? <button type="button" role="menuitem" tabIndex={-1} onClick={() => { closeMenu(); onToggleFavorite(session.sessionId); }}>
          <Icon name="star" size={13} fill={session.favorite ? "currentColor" : "none"} />{session.favorite ? text.unfavorite : text.favorite}
        </button> : null}
        {onOpenFiles && session.cwd ? <button type="button" role="menuitem" tabIndex={-1} onClick={() => { setMenu(false); onOpenFiles(session.sessionId); }}>
          <Icon name="externalOpen" size={13} />{text.openFileWindow}
        </button> : null}
        {canExport ? <SessionExportActions sessionExport={sessionExport} onSelect={closeMenu} /> : null}
        {close.canClose ? <button type="button" role="menuitem" tabIndex={-1} disabled={close.closing} onClick={() => { closeMenu(); close.requestClose(); }}>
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
    {sessionExport.feedback ? <p className="muted row-close-status" role="status">{sessionExport.feedback}</p> : null}
  </>;
}

function SessionList({
  sessions, completionSessions, sessionChildren, machines, selected, query, filter, kindFilter, now, groups, onSelect, onGroup,
  highlighted, sources, loading, hidden, onHide, pinned, onPin, directoryFilters, recentWindowHours,
  olderAfterDays, directorySessionLimit = DIRECTORY_SESSION_LIMIT, collapseInactiveDirectories,
  onSwitchToActive, statuses, statusLabel, onNew, machineFilter, revealRequest, onRevealGroups, onResetRevealFilters, retained, onToggleFavorite, onOpenFiles,
  onBrowse,
}: {
  onBrowse: (cwd: string, sessions: SessionMeta[], peer?: string) => void;
  sessions: SessionMeta[];
  completionSessions: SessionMeta[];
  sessionChildren: ChildrenMap;
  machines: MachineMeta[];
  selected?: string;
  query: string;
  filter: "in_progress" | "active" | "all";
  kindFilter: SessionKindFilter;
  now: number;
  groups: Record<string, boolean>;
  onSelect: (id: string) => void;
  onGroup: (key: string, collapsed: boolean) => void;
  highlighted: Record<string, SessionHighlight>;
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
  retained?: ReadonlySet<string>;
  statusLabel?: string;
  onNew?: (cwd: string, machine?: string) => void;
  /** Machine selected in the tab bar; undefined shows every machine. */
  machineFilter?: string;
  revealRequest?: { sessionId: string };
  onRevealGroups: (groups: Record<string, boolean>) => void;
  onResetRevealFilters: (target: SessionMeta) => boolean;
  onToggleFavorite?: (id: string) => void;
  onOpenFiles?: (id: string) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const { controlAllowed, jobs, sourcesReady } = useCatalog();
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
  // An explicit false in the in-progress preference records an expanded group, an explicit true a folded one.
  const [foldedActiveDelegations, setFoldedActiveDelegations] = useState<Record<string, boolean>>(() => readPreference("foldedActiveDelegations", {}));
  const [completionWaves, setCompletionWaves] = useState<Record<string, number>>({});
  const unseenCompletion = useUnseenCompletion(jobs, completionSessions);
  const previousCompletionTimes = useRef(new Map<string, string | undefined>());
  const completionTimesInitialized = useRef(false);
  const completionWaveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const completionWaveSequence = useRef(0);
  const revealedSelection = useRef<string | undefined>(undefined);
  const revealFlashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [revealFlash, setRevealFlash] = useState<typeof revealRequest>();
  const handledReveal = useRef<typeof revealRequest>(undefined);
  const stableOrder = useRef<string[]>([]);
  const searching = Boolean(query.trim());
  const activeHierarchy = filter === "in_progress" && !searching;
  // The Running view lists every executing session, so its groups start expanded.
  const runningView = statuses?.length === 1 && statuses[0] === "running";
  const isDelegationExpanded = (id: string) => activeHierarchy ? (foldedActiveDelegations[id] ?? !runningView) === false : Boolean(expandedDelegations[id]);
  const setDelegationsExpanded = (ids: string[], expanded: boolean) => {
    const next = { ...(activeHierarchy ? foldedActiveDelegations : expandedDelegations) };
    for (const id of ids) next[id] = activeHierarchy ? !expanded : expanded;
    if (activeHierarchy) setFoldedActiveDelegations(next);
    else setExpandedDelegations(next);
    savePreference(activeHierarchy ? "foldedActiveDelegations" : "expandedDelegations", next);
  };
  useEffect(() => {
    if (!sourcesReady || loading) {
      completionTimesInitialized.current = false;
      return;
    }
    // Track the full catalog so filtering cannot make consumed completions look new.
    const previous = previousCompletionTimes.current;
    const completed = completionSessions.filter(session =>
      previous.has(session.sessionId) && unseenCompletion(session) && session.lastTurnMarkerAt && previous.get(session.sessionId) !== session.lastTurnMarkerAt,
    );
    previousCompletionTimes.current = new Map(completionSessions.filter(session => session.staleReason !== "cached").map(session => [session.sessionId,
      unseenCompletion(session) ? session.lastTurnMarkerAt : undefined]));
    if (!completionTimesInitialized.current) {
      completionTimesInitialized.current = true;
      return;
    }
    for (const session of completed) {
      // The open session is already in view, so its completion needs no cue.
      if (session.sessionId === selected) continue;
      const wave = ++completionWaveSequence.current;
      clearTimeout(completionWaveTimers.current.get(session.sessionId));
      setCompletionWaves(current => ({ ...current, [session.sessionId]: wave }));
      completionWaveTimers.current.set(session.sessionId, setTimeout(() => {
        setCompletionWaves(current => {
          if (current[session.sessionId] !== wave) return current;
          const next = { ...current };
          delete next[session.sessionId];
          return next;
        });
        completionWaveTimers.current.delete(session.sessionId);
      }, 1800));
    }
  }, [completionSessions, jobs, loading, sourcesReady, unseenCompletion]);
  useEffect(() => () => {
    for (const timer of completionWaveTimers.current.values()) clearTimeout(timer);
  }, []);
  useLayoutEffect(() => {
    // A filter can remount a row before its CSS animation finishes.
    if (!completionWaveTimers.current.size) return;
    for (const timer of completionWaveTimers.current.values()) clearTimeout(timer);
    completionWaveTimers.current.clear();
    setCompletionWaves({});
  }, [kindFilter, machineFilter, query, filter]);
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
      now, directoryFilters, hidden, pinned, showHidden, query, filter, statuses, retain: retained, matchesMachine, selected,
      reveal: revealRequest?.sessionId, recentWindowHours, olderAfterDays, collapseInactiveDirectories,
    })];
  })), [sessions, machineNames, machines, now, directoryFilters, hidden, pinned, showHidden, query, filter, statuses, retained, frozen, selected, revealRequest, recentWindowHours, olderAfterDays, collapseInactiveDirectories]);
  const matchesView = viewMatcher(statuses, retained);
  const flatten = (directories: DirectoryGroup[]) => directories.flatMap(directory => directory.directories ?? [directory]);
  useLayoutEffect(() => {
    if (!revealRequest || handledReveal.current === revealRequest) return;
    const target = completionSessions.find(session => session.sessionId === revealRequest.sessionId);
    if (!target) { handledReveal.current = revealRequest; return; }
    const path = findSessionPath(grouped.get(target.machine) ?? [], target.sessionId);
    if (!path) {
      if (!onResetRevealFilters(target)) handledReveal.current = revealRequest;
      return;
    }
    const { directory, bucket, root, parents } = path;
    const collapsedKeys = [
      ...(!single && isGroupCollapsed(groups, target.machine, searching) ? [target.machine] : []),
      ...(bucket && isGroupCollapsed(groups, bucket.bucket === "older" ? OLDER_ALL_KEY : bucket.key, searching, true) ? [bucket.bucket === "older" ? OLDER_ALL_KEY : bucket.key] : []),
      ...(isGroupCollapsed(groups, directory.key, searching, filter !== "in_progress" && directory.defaultCollapsed) ? [directory.key] : []),
    ];
    if (collapsedKeys.length) {
      const next = { ...groups };
      for (const key of collapsedKeys) next[key] = false;
      onRevealGroups(next);
    }
    const rootVisible = visibleDirectorySessions(directory.sessions, undefined, searching || activeHierarchy || expandedSessions[directory.key],
      directory.children, directorySessionLimit).sessions.includes(root);
    if (!rootVisible) {
      const nextExpanded = { ...expandedSessions, [directory.key]: true };
      setExpandedSessions(nextExpanded);
      savePreference("expandedDirectories", nextExpanded);
    }
    const folded = parents.filter(id => !isDelegationExpanded(id));
    if (folded.length) setDelegationsExpanded(folded, true);
    if (collapsedKeys.length || !rootVisible || folded.length) return;
    const row = list.current?.querySelector<HTMLElement>(`[data-session="${CSS.escape(target.sessionId)}"]`);
    if (!row) return;
    handledReveal.current = revealRequest;
    anchor.current.top = undefined;
    row.scrollIntoView({ block: "center", inline: "nearest" });
    if (matchMedia("(max-width: 900px)").matches) row.focus({ preventScroll: true });
    clearTimeout(revealFlashTimer.current);
    setRevealFlash(revealRequest);
    revealFlashTimer.current = setTimeout(() => setRevealFlash(undefined), 700);
  });
  useEffect(() => () => clearTimeout(revealFlashTimer.current), []);
  useEffect(() => {
    const parents = [...grouped.values()].flatMap(flatten).flatMap(directory => directory.sessions.flatMap(session =>
      [session, ...delegatedDescendants(session, directory.children)].filter(parent =>
        delegatedDescendants(parent, directory.children).some(child => child.sessionId === selected)).map(parent => parent.sessionId)));
    // Reveal a newly selected subsession once; afterwards the user may fold its group again.
    if (!parents.length) { revealedSelection.current = undefined; return; }
    if (revealedSelection.current === selected) return;
    revealedSelection.current = selected;
    if (parents.some(id => !isDelegationExpanded(id))) setDelegationsExpanded(parents, true);
  }, [selected, grouped, activeHierarchy, expandedDelegations, foldedActiveDelegations]);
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
  const prepareDirectoryMotion = useSidebarMotion(list, orderKey);
  const hiddenCount = useMemo(() => machineNames.flatMap(machine => flatten(
    groupSessions(sessions, machine, undefined, {
      now, directoryFilters, hidden, showHidden: true, filter: "all",
    }),
  )).filter(directory => directory.hidden).length, [sessions, machineNames, now, directoryFilters, hidden]);
  const pathsOf = (name: string) => flatten(grouped.get(name) ?? []).map(directory => directory.cwd);
  // Older directories of every machine share one section below all machines, so recent work stays on top.
  const olderMachines = machineNames.flatMap(name => {
    const bucket = (grouped.get(name) ?? []).find(directory => directory.bucket === "older");
    return bucket ? [{ name, bucket }] : [];
  });
  const visibleCount = [...grouped.values()].flatMap(flatten).reduce((sum, directory) => sum + directory.sessions.length, 0);
  const renderDirectory = (directory: DirectoryGroup, paths: (string | undefined)[], machine?: MachineMeta) => {
    const collapsed = isGroupCollapsed(groups, directory.key, searching, filter !== "in_progress" && directory.defaultCollapsed);
    const label = directoryLabel(directory.cwd, paths);
    const peer = machine && !machine.local ? machine : undefined;
    const allSessions = directory.sessions.flatMap(session => [session, ...delegatedDescendants(session, directory.children)]);
    const aggregateStatus = allSessions.some(session => session.status === "waiting_approval") ? "waiting_approval"
      : allSessions.some(session => session.status === "error") ? "error"
      : directory.active ? "running" : undefined;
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
      const delegating = session.status === "idle" && isDelegating(session, sessionChildren);
      const statusName = statusText[delegating ? "delegating" : session.status];
      const completed = unseenCompletion(session);
      const children = directory.children?.get(session.sessionId) ?? [];
      const descendants = delegatedDescendants(session, directory.children);
      const containsSelected = descendants.some(child => child.sessionId === selected);
      const expanded = isDelegationExpanded(session.sessionId);
      const holdsSelection = containsSelected && !expanded;
      const contextParent = activeHierarchy && !matchesView(session);
      const at = session.updatedAt || session.startedAt;
      const childStatus = descendants.some(item => item.status === "waiting_approval") ? "waiting_approval" : descendants.some(item => item.status === "running") ? "running" : undefined;
      const sessionMachine = machines.find(item => item.name === session.machine);
      const closable = canCloseSession(session, sessionMachine, closeState.controlAllowed);
      const highlight = highlighted[session.sessionId]?.status === session.status ? highlighted[session.sessionId] : undefined;
      return (
        <div key={session.sessionId} className={`delegated-row ${depth ? "delegated-child" : ""}`}>
          <div data-sidebar-session={session.sessionId} className={`session-entry ${closable ? "can-close" : ""} ${children.length ? "has-children" : ""} ${selected === session.sessionId ? "is-selected" : ""} ${revealFlash?.sessionId === session.sessionId ? "reveal-flash" : ""} ${completed && session.status === "idle" && completionWaves[session.sessionId] ? "completion-wave" : ""}`}>
            <button
              data-session={session.sessionId}
              className={`session-row ${contextParent ? "context-parent" : ""} ${children.length ? "has-delegation" : ""} ${holdsSelection ? "holds-selection" : ""} ${selected === session.sessionId ? "selected" : ""} ${highlight ? `highlight-${highlight.status}` : ""}`}
              style={{ animationName: highlight ? `row-${highlight.status}` : undefined }}
              onAnimationEnd={event => {
                if (highlight && event.target === event.currentTarget && event.animationName === `row-${highlight.status}`) {
                  clearSessionHighlight(session.sessionId, highlight.timer);
                }
              }}
              onClick={() => onSelect(session.sessionId)}
              title={`${session.title || text.untitled}\n${directory.relativePaths[session.sessionId] ? `${directory.relativePaths[session.sessionId]} · ` : ""}${session.cwd || text.noDirectory} · ${statusName}${session.lastError ? `${text.separator}${readableError(session.lastError.message)}` : session.stale ? ` · ${text.stalledHint}` : ""}${at ? `\n${relativeTime(at, now, true)} · ${exactTime(at, now)}` : ""}`}
              aria-label={`${session.title || text.untitled} · ${session.kind} · ${statusName}`}
              aria-current={selected === session.sessionId ? "page" : undefined}
            >
              <StatusDot status={session.status} stale={session.stale} error={session.lastError?.message} delegating={delegating} completed={completed} />
              <KindIcon kind={session.kind} />
              <span className="row-title">{session.title || text.untitled}</span>
              <span className="row-meta">
                {session.context && session.context.window && session.context.used / session.context.window >= 0.7 ? <ContextRing context={session.context} compact /> : null}
                <time dateTime={at} title={exactTime(at)}>{now - Date.parse(at ?? "") < 60000 ? text.justNow : relativeTime(at, now, true)}</time>
              </span>
            </button>
            {children.length ? (
              <button
                className={`delegation-toggle ${expanded ? "expanded" : ""} ${holdsSelection ? "holds-selection" : ""}`}
                aria-expanded={expanded}
                aria-label={subsessionCount(children.length)}
                title={holdsSelection ? text.selectedDelegation : activeHierarchy ? text.activeDelegation : `${subsessionCount(children.length)}${childStatus && !expanded ? ` · ${statusText[childStatus]}` : ""}`}
                onClick={() => setDelegationsExpanded([session.sessionId], !expanded)}
              >
                <Icon name="chevronRight" className={`chevron ${expanded ? "open" : ""}`} />
                <span>{children.length}</span>
              </button>
            ) : null}
            <SessionRowActions session={session} machine={sessionMachine} state={closeState} onToggleFavorite={onToggleFavorite} onOpenFiles={onOpenFiles} />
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
            onClick={event => {
              const nextCollapsed = !collapsed;
              prepareDirectoryMotion(event.currentTarget.parentElement!.parentElement!, nextCollapsed);
              onGroup(directory.key, nextCollapsed);
            }}
            aria-expanded={!collapsed}
            title={directory.cwd || text.noDirectory}
            aria-label={[directory.cwd || text.noDirectory, aggregateStatus && statusText[aggregateStatus], summary].filter(Boolean).join(" · ")}
          >
            <Icon name="chevronRight" className={`chevron ${collapsed ? "" : "open"}${aggregateStatus ? ` status-tone-${aggregateStatus}` : ""}`} />
            <span className="directory-path mono">
              {label.parent ? <span className="directory-parent">{label.parent} </span> : null}
              <span className="directory-name">{label.name || text.noDirectory}</span>
            </span>
            {summary ? <span className="directory-summary">{summary}</span> : null}
          </button>
          {onNew && directory.cwd && machineAllowsNewConversation(machine) ? <button type="button" className={`directory-new-button${peer ? " is-remote" : ""}`}
            title={composerText.newInDirectory} aria-label={[composerText.newInDirectory, directory.cwd, peer && machineDisplayName(peer)].filter(Boolean).join(" · ")}
            onClick={() => onNew(directory.cwd!, peer?.name)}><Icon name="plus" /></button> : null}
          <DirectoryMenu directory={directory} onHide={onHide} onPin={onPin}
            onBrowse={directory.cwd ? () => onBrowse(directory.cwd!, allSessions, peer?.name) : undefined} />
        </div>
        <div className="directory-body">
          {!collapsed ? sessionView.sessions.map(session => renderSession(session)) : null}
          {showSessionToggle ? (
            <button className="session-more text-button" aria-expanded={Boolean(expandedSessions[directory.key])} onClick={toggleSessions}>
              {expandedSessions[directory.key] ? text.collapse : text.showMoreSessions.replace("{n}", String(sessionView.hidden))}
            </button>
          ) : null}
        </div>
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
    <div className="session-groups" ref={list} aria-busy={loading} onScroll={rememberAnchor} onClickCapture={() => {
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
        const directories = (grouped.get(name) ?? []).filter(directory => directory.bucket !== "older");
        const paths = pathsOf(name);
        const showZones = new Set(directories.flatMap(directory => directory.zone ? [directory.zone] : [])).size > 1;
        if (!directories.length) return null;
        const machineCollapsed = !single && isGroupCollapsed(groups, name, searching);
        const color = machine ? machineColorProps(machine) : undefined;
        return <section key={name} className={`machine-group ${machine?.online === false ? "machine-offline" : ""}`}>
          {!single ? <button
            className={`machine-heading ${color?.className ?? ""}`}
            style={color?.style}
            onClick={() => onGroup(name, !machineCollapsed)}
            aria-expanded={!machineCollapsed}
            title={[machineDisplayName(machine, name), machine?.error].filter(Boolean).join(" · ")}
          >
            <Icon name="chevronRight" className={`chevron ${machineCollapsed ? "" : "open"}`} />
            {machine ? <MachineIcon machine={machine} size={13} /> : <Icon name="server" size={13} />}
            <strong>{machineDisplayName(machine, name)}</strong>
            {machine?.online === false ? <small>{text.offline} · {text.stale}</small> : null}
          </button> : null}
          {!machineCollapsed ? directories.map((directory, index) => {
            if (!directory.directories) return <Fragment key={directory.key}>
              {showZones && directory.zone && directory.zone !== directories[index - 1]?.zone ? <div className="directory-zone">{directoryZones[directory.zone]}</div> : null}
              {renderDirectory(directory, paths, machine)}
            </Fragment>;
            const collapsed = isGroupCollapsed(groups, directory.key, searching, true);
            const label = directory.bucket === "older" ? text.olderDirectories : text.temporaryDirectories;
            return (
              <div className="directory-bucket" key={directory.key}>
                <button className="bucket-heading" onClick={() => onGroup(directory.key, !collapsed)} aria-expanded={!collapsed}>
                  <Icon name="chevronRight" className={`chevron ${collapsed ? "" : "open"}`} />
                  <span>{label}</span>
                </button>
                {!collapsed ? directory.directories.map(child => renderDirectory(child, paths, machine)) : null}
              </div>
            );
          }) : null}
        </section>;
      })}
      {olderMachines.length ? (() => {
        const collapsed = isGroupCollapsed(groups, OLDER_ALL_KEY, searching, true);
        return <section className="machine-group directory-bucket">
          <button className="bucket-heading" onClick={() => onGroup(OLDER_ALL_KEY, !collapsed)} aria-expanded={!collapsed}>
            <Icon name="chevronRight" className={`chevron ${collapsed ? "" : "open"}`} />
            <span>{text.olderDirectories}</span>
          </button>
          {!collapsed ? olderMachines.map(({ name, bucket }) => {
            const machine = machines.find(item => item.name === name);
            const color = machine ? machineColorProps(machine) : undefined;
            return <Fragment key={name}>
              {!single && olderMachines.length > 1 ? <div className={`machine-heading ${color?.className ?? ""}`} style={color?.style}>
                {machine ? <MachineIcon machine={machine} size={13} /> : <Icon name="server" size={13} />}
                <strong>{machineDisplayName(machine, name)}</strong>
                {machine?.online === false ? <small>{text.offline} · {text.stale}</small> : null}
              </div> : null}
              {bucket.directories!.map(child => renderDirectory(child, pathsOf(name), machine))}
            </Fragment>;
          }) : null}
        </section>;
      })() : null}
      {loading && !sourcesReady && completionSessions.length === 0 ? <div className="sidebar-loading" role="status" aria-label={text.loading}>
        {[0, 1, 2].map(group => <div className="sidebar-loading-group" key={group}>
          <div className="sidebar-loading-machine"><span /><span /></div>
          <div className="sidebar-loading-directory"><span /><span /></div>
          {[0, 1].map(row => <div className="sidebar-loading-row" key={row}>
            <span className="sidebar-loading-dot" />
            <span className="sidebar-loading-kind" />
            <span className="sidebar-loading-title" />
            <span className="sidebar-loading-meta" />
          </div>)}
        </div>)}
      </div> : loading && !visibleCount ? <p className="empty-state">{text.loading}</p> : !visibleCount ? (
        <div className="empty-state">
          <p>{filter === "in_progress" ? (statusLabel ? text.noStatusMatch.replace("{status}", statusLabel) : text.noInProgress) : sessions.length ? text.noMatch : text.emptyList}</p>
          {filter === "in_progress" ? <button className="text-button" onClick={onSwitchToActive}>{text.active}</button> : <p>{text.sources} · {sources.length ? sources.join(", ") : text.noSources}</p>}
        </div>
      ) : null}
    </div>
  </>;
}

/** 宽度大于 720px 时，会话操作移入顶栏；小于该宽度时，它们在标签页下方排成一行。 */
function useWideHeader() {
  const query = useMemo(() => window.matchMedia("(width > 720px)"), []);
  const [wide, setWide] = useState(query.matches);
  useEffect(() => {
    const update = () => setWide(query.matches);
    query.addEventListener("change", update);
    update();
    return () => query.removeEventListener("change", update);
  }, [query]);
  return wide;
}

function SessionHeader({
  session,
  fileToggle,
  actionsSlot,
  showReasoning,
  onReasoning,
  showInjected,
  onInjected,
  onSelectParent,
  parent,
  machine,
  onToggleFavorite,
}: {
  session: SessionMeta;
  fileToggle?: ReactNode;
  actionsSlot: HTMLDivElement | null;
  showReasoning: boolean;
  onReasoning: (value: boolean) => void;
  showInjected: boolean;
  onInjected: (value: boolean) => void;
  onSelectParent: (id: string) => void;
  parent?: SessionMeta;
  machine?: MachineMeta;
  onToggleFavorite: (id: string) => void;
}) {
  const command = resumeCommand(session);
  const activityDetail = useActivityDetail();
  const state = useCatalog();
  const sessionExport = useSessionExport(session);
  const canExport = session.kind === "codex" || session.kind === "claude";
  const { canClose, closing, confirmClose, setConfirmClose, closeMessage, closeError, closeSession, requestClose } = useSessionClose(session, machine, state);
  const [details, setDetails] = useState<"details" | "context">();
  const toolbar = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const desktop = useWideHeader();
  const portal = desktop ? actionsSlot : null;
  const activeTrigger = useCallback(() => toolbar.current?.querySelector<HTMLButtonElement>(
    '[aria-controls="session-details"][aria-expanded="true"]',
  ), []);
  const closeDetails = useCallback(() => {
    activeTrigger()?.focus({ preventScroll: true });
    setDetails(undefined);
  }, [activeTrigger]);
  const toggleDetails = (section: "details" | "context") => {
    if (details === section) closeDetails();
    else setDetails(section);
  };
  useLayoutEffect(() => {
    if (!details || !panel.current || !toolbar.current) return;
    const popover = panel.current;
    const trigger = activeTrigger();
    if (!trigger) return;
    const place = () => {
      const { right, bottom } = trigger.getBoundingClientRect();
      popover.style.setProperty("--details-anchor-right", right + "px");
      popover.style.setProperty("--details-anchor-bottom", bottom + "px");
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(toolbar.current);
    observer.observe(trigger);
    if (portal) observer.observe(portal);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [activeTrigger, details, portal]);
  useEffect(() => {
    if (!details) return;
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || panel.current?.contains(event.target) ||
          toolbar.current?.contains(event.target.closest('[aria-controls="session-details"]'))) return;
      const trigger = activeTrigger();
      const restoreFocus = panel.current?.contains(document.activeElement);
      setDetails(undefined);
      if (restoreFocus) requestAnimationFrame(() => {
        if (document.activeElement === document.body) trigger?.focus({ preventScroll: true });
      });
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      closeDetails();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [activeTrigger, closeDetails, details]);
  const pathCopy = session.cwd ? { value: session.cwd, label: text.copyPath, title: text.copyPath, icon: "folder" as const } : null;
  const idCopy = { value: session.nativeId, label: text.copySessionId, title: text.copySessionId + "\n" + session.nativeId, icon: "hash" as const };
  const parentLabel = parent ? text.delegatedBy.replace("{title}", parent.title || parent.nativeId) : "";
  const actions = <div className="header-actions" ref={toolbar}>
    {machine ? <span className="header-machine" title={machineDisplayName(machine)}><MachineIcon machine={machine} /></span> : null}
    {pathCopy ? <div className="header-cwd">
      <span className="header-cwd-label" title={pathCopy.value}>
        <span className="header-cwd-full">{pathCopy.value}</span>
        <span className="header-cwd-name">{pathCopy.value.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || pathCopy.value}</span>
      </span>
      <span className="header-copy-action"><CopyButton {...pathCopy} label={undefined} accessibleLabel={pathCopy.label} /></span>
    </div> : null}
    {parent ? <button type="button" className="parent-link" aria-label={parentLabel} title={parentLabel} onClick={() => onSelectParent(parent.sessionId)}><Icon name="arrowUp" size={15} /><span>{parentLabel}</span></button> : null}
    {session.status === "error" ? <button type="button" className="text-button clear-error" aria-label={text.clearError} title={text.clearError} onClick={() => dismissErrors([{ sessionId: session.sessionId, ts: session.lastError?.at ?? errorTimestamp(session) }])}><Icon name="check" size={15} /><span>{text.clearError}</span></button> : null}
    <ContextRing context={session.context} onClick={() => toggleDetails("context")} expanded={details === "context"} />
    <ActivityDetailSelect quick />
    <label className="switch" title={text.showReasoning}>
      <input type="checkbox" role="switch" checked={showReasoning} onChange={event => onReasoning(event.target.checked)} />
      <Icon name="lightbulb" size={15} />
      <span className="sr-only">{text.showReasoning}</span>
    </label>
    {activityDetail === "detailed" ? <label className="switch" title={text.showInjected}>
      <input type="checkbox" role="switch" checked={showInjected} onChange={event => onInjected(event.target.checked)} />
      <Icon name="layers" size={15} />
      <span className="sr-only">{text.showInjected}</span>
    </label> : null}
    <button type="button" className="header-icon-button session-favorite-toggle" aria-pressed={Boolean(session.favorite)}
      aria-label={session.favorite ? text.unfavorite : text.favorite} title={session.favorite ? text.unfavorite : text.favorite}
      onClick={() => onToggleFavorite(session.sessionId)}><Icon name="star" size={15} fill={session.favorite ? "currentColor" : "none"} /></button>
    <span className="header-copy-action"><CopyButton {...idCopy} label={undefined} accessibleLabel={idCopy.label} /></span>
    {canExport ? <SessionHeaderExport sessionExport={sessionExport} /> : null}
    {canClose ? <button type="button" className="header-icon-button header-close-button" aria-label={controlText.closeSession} title={controlText.closeSessionTitle} disabled={closing} onClick={requestClose}><Icon name="power" size={15} /></button> : null}
    <button type="button" className="header-icon-button" aria-expanded={details === "details"} aria-controls="session-details" aria-haspopup="dialog" aria-label={text.details} title={text.details} onClick={() => toggleDetails("details")}><Icon name="more" size={15} /></button>
    {fileToggle}
    {details ? <SessionDetailsPanel session={session} focusContext={details === "context"} onClose={closeDetails} panelRef={panel} resume={command ?? undefined} /> : null}
  </div>;
  return <>
    {portal ? createPortal(actions, portal) : actions}
    {confirmClose && canClose ? <div className="session-close-confirm" role="group" aria-labelledby="session-close-confirm">
      <p id="session-close-confirm">{controlText.closeSessionConfirm}</p>
      <button type="button" className="settings-save is-danger" disabled={closing} onClick={() => void closeSession()}>{controlText.closeSession}</button>
      <button type="button" className="text-button" disabled={closing} onClick={() => setConfirmClose(false)}>{controlText.cancel}</button>
    </div> : null}
    {closeError ? <p className="inline-error session-close-status" role="status">{closeError}</p> : closeMessage ? <p className="muted session-close-status" role="status">{closeMessage}</p> : null}
  </>;
}

function FavoritesDialog({ sessions, machines, favoriteTimes, now, onSelect, onUnfavorite }: {
  sessions: SessionMeta[];
  machines: MachineMeta[];
  favoriteTimes: Record<string, number>;
  now: number;
  onSelect: (id: string) => void;
  onUnfavorite: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const favorites = useMemo(() => sessions.filter(session => session.favorite).slice().sort((a, b) => {
    const aTime = favoriteTimes[a.sessionId] ?? (Date.parse(a.updatedAt || a.startedAt || "") || 0);
    const bTime = favoriteTimes[b.sessionId] ?? (Date.parse(b.updatedAt || b.startedAt || "") || 0);
    return bTime - aTime || a.sessionId.localeCompare(b.sessionId);
  }), [favoriteTimes, sessions]);
  const close = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    heading.current?.focus({ preventScroll: true });
    const place = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      const popover = dialog.current;
      if (!anchor || !popover) return;
      const width = Math.min(390, window.innerWidth - 16);
      const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
      const top = Math.max(8, Math.min(anchor.bottom + 6, window.innerHeight - popover.offsetHeight - 8));
      popover.style.left = `${left}px`;
      popover.style.top = `${top}px`;
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      close();
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) close();
    };
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", outside);
    };
  }, [close, open]);
  return <div className="favorites-anchor" ref={root}>
    <button ref={trigger} type="button" className="header-icon-button favorites-trigger" aria-label={text.favorites} title={text.favorites}
      aria-expanded={open} aria-haspopup="dialog" aria-controls="favorites-dialog" onClick={() => open ? close() : setOpen(true)}>
      <Icon name="bookmarks" size={15} fill={open ? "currentColor" : "none"} />
    </button>
    {open ? <section ref={dialog} className="favorites-dialog" id="favorites-dialog" role="dialog" aria-labelledby="favorites-heading">
      <header className="favorites-dialog-heading">
        <h2 id="favorites-heading" ref={heading} tabIndex={-1}>{text.favorites}</h2>
        <button type="button" className="header-icon-button" aria-label={text.closeFavorites} title={text.closeFavorites} onClick={() => close()}><Icon name="x" size={15} /></button>
      </header>
      {favorites.length ? <div className="favorites-dialog-list">
        {favorites.map(session => {
          const machine = machines.find(item => item.name === session.machine);
          const favoriteAt = favoriteTimes[session.sessionId] ?? (Date.parse(session.updatedAt || session.startedAt || "") || 0);
          const relative = favoriteAt ? sessionRelativeTime(new Date(favoriteAt).toISOString(), now) : "—";
          const missing = Boolean(session.sourceMissing);
          const content = <><KindIcon kind={session.kind} /><span className="favorites-dialog-copy">
            <strong title={session.title || text.untitled}>{session.title || text.untitled}</strong>
            <span className="favorites-dialog-meta">
              <span className="favorites-dialog-machine" title={machineDisplayName(machine, session.machine)}>
                {machine ? <MachineIcon machine={machine} size={12} /> : null}{machineDisplayName(machine, session.machine)}
              </span>
              <span className="favorites-dialog-directory" title={session.cwd || text.noDirectory}>{session.cwd || text.noDirectory}</span>
              <time>{relative}</time>
            </span>
            {missing ? <span className="favorites-dialog-missing">{text.sourceMissing}</span> : null}
          </span></>;
          return <div className={`favorites-dialog-row${missing ? " is-missing" : ""}`} key={session.sessionId}>
            {missing ? <div className="favorites-dialog-open" aria-disabled="true">{content}</div> : <button type="button" className="favorites-dialog-open"
              aria-label={[session.title || text.untitled, machineDisplayName(machine, session.machine), session.cwd].filter(Boolean).join(" · ")}
              onClick={() => { close(false); onSelect(session.sessionId); }}>{content}</button>}
            <button type="button" className="header-icon-button favorites-remove" aria-label={text.unfavorite} title={text.unfavorite}
              onClick={() => onUnfavorite(session.sessionId)}><Icon name="star" size={14} fill="currentColor" /></button>
          </div>;
        })}
      </div> : <p className="favorites-dialog-empty">{text.noFavorites}</p>}
    </section> : null}
  </div>;
}

export default function App() {
  const motionRoot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => motionRoot.current ? observeStatusMotion(motionRoot.current) : undefined, []);
  const state = useCatalog();
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  const [selected, setSelected] = useState<string | undefined>(
    selectedFromHash,
  );
  const filePanelToggle = useRef<HTMLButtonElement>(null);
  const fileRequestSerial = useRef(0);
  const [filePanelOpen, setFilePanelOpen] = useState(false);
  const [fileRequest, setFileRequest] = useState<FileOpenRequest>();
  const [board, setBoard] = useState(() => location.hash === "#/board" || !location.hash && readPreference<string>("view", "list") === "board");
  const [boardSidebar, setBoardSidebar] = useState(false);
  const [boardStatus, setBoardStatus] = useState<CardInput["status"]>("all");
  useEffect(() => { if (!board) setBoardStatus("all"); }, [board]);
  const lastListSelection = useRef(selected);
  const [openTabs, setOpenTabs] = useState<SessionTab[]>(readSessionTabs);
  const [revealRequest, setRevealRequest] = useState<{ sessionId: string }>();
  const [systemTab, setSystemTab] = useState(systemFromHash);
  const [lastSystemTab, setLastSystemTab] = useState<SystemTab>(() => {
    const saved = readPreference<unknown>("systemPageTab", readPreference("settingsTab", false) ? "settings" : "status");
    return SYSTEM_SUBTABS.includes(saved as SystemTab) ? saved as SystemTab : "status";
  });
  const [newConversation, setNewConversation] = useState(() => newConversationFromHash(location.hash));
  const [newConversationVersion, setNewConversationVersion] = useState(0);
  const [openingJob, setOpeningJob] = useState<{ id: string; prompt: string; tokens: ComposerToken[] }>();
  const [handoff, setHandoff] = useState<{ sessionId: string; jobId: string; prompt: string; tokens: ComposerToken[] }>();
  const systemOpen = Boolean(systemTab);
  const [systemTabOpen, setSystemTabOpen] = useState(() => Boolean(systemFromHash()) || readPreference("settingsTab", false));
  const previousView = useRef(readPreference<string>("previousConversationView", "#/"));
  const leaveSystem = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    if (systemTab) {
      setLastSystemTab(systemTab);
      setSystemTabOpen(true);
      savePreference("systemPageTab", systemTab);
    }
    if (!systemTab) savePreference("view", board ? "board" : "list");
    if (board && !location.hash) history.replaceState({}, "", "#/board");
    if (selected) lastListSelection.current = selected;
    if (!systemTab && (selected || newConversation || board)) {
      previousView.current = location.hash;
      savePreference("previousConversationView", previousView.current);
    }
  }, [systemTab, selected, newConversation, board]);
  useEffect(() => savePreference("settingsTab", systemTabOpen), [systemTabOpen]);
  const [filter, setFilter] = useState<"active" | "all">(() => readPreference<string>("sessionFilter", "active") === "all" ? "all" : "active");
  const [favoriteError, setFavoriteError] = useState("");
  const favoriteRequests = useRef(new Set<string>());
  const [favoriteTimes, setFavoriteTimes] = useState<Record<string, number>>(() => readPreference("favoriteTimes", {}));
  const favoriteTimesRef = useRef(favoriteTimes);
  const knownFavoriteIds = useRef(false);
  useEffect(() => { favoriteTimesRef.current = favoriteTimes; savePreference("favoriteTimes", favoriteTimes); }, [favoriteTimes]);
  useEffect(() => {
    if (state.loading) return;
    const currentIds = new Set(state.sessions.filter(session => session.favorite).map(session => session.sessionId));
    const initialized = knownFavoriteIds.current;
    setFavoriteTimes(current => {
      const next = { ...current };
      let changed = false;
      for (const id of Object.keys(next)) {
        if (currentIds.has(id)) continue;
        delete next[id];
        changed = true;
      }
      for (const session of state.sessions) {
        if (!session.favorite || Number.isFinite(current[session.sessionId])) continue;
        next[session.sessionId] = initialized ? Date.now() : Date.parse(session.updatedAt || session.startedAt || "") || Date.now();
        changed = true;
      }
      return changed ? next : current;
    });
    knownFavoriteIds.current = true;
  }, [state.loading, state.sessions]);
  const [kindFilter, setKindFilter] = useState<SessionKindFilter>(() => {
    const saved = readPreference<string>("sessionKindFilter", "all");
    return SESSION_KINDS.includes(saved as JobKind) ? saved as JobKind : "all";
  });
  // Status counters in the top bar narrow the list to the selected statuses until they are clicked again.
  const [statusFilters, setStatusFilters] = useState<CounterStatus[]>(() => {
    const saved = readPreference<unknown>("statusFilters", []);
    return COUNTER_STATUSES.filter(status => Array.isArray(saved) && saved.includes(status));
  });
  useEffect(() => savePreference("statusFilters", statusFilters), [statusFilters]);
  const statuses = useMemo(() => statusFilters.length ? statusFilters : undefined, [statusFilters]);
  const toggleStatus = (status: CounterStatus) => setStatusFilters(value =>
    COUNTER_STATUSES.filter(item => item === status ? !value.includes(item) : value.includes(item)));
  const chooseFilter = (value: "active" | "all") => { setStatusFilters([]); setFilter(value); savePreference("sessionFilter", value); };
  const recordFavoriteTime = (id: string, favorite: boolean) => {
    const next = { ...favoriteTimesRef.current };
    if (favorite) next[id] = Date.now();
    else delete next[id];
    favoriteTimesRef.current = next;
    setFavoriteTimes(next);
  };
  const toggleFavorite = async (id: string) => {
    const session = catalog.value.sessions.find(item => item.sessionId === id);
    if (!session || favoriteRequests.current.has(id)) return;
    favoriteRequests.current.add(id);
    setFavoriteError("");
    const favorite = !session.favorite;
    try {
      await controlApi<void>(`/api/sessions/${encodeURIComponent(id)}/favorite`, { method: favorite ? "PUT" : "DELETE" });
      recordFavoriteTime(id, favorite);
      catalog.update({ ...catalog.value, sessions: catalog.value.sessions.map(item => item.sessionId === id ? { ...item, favorite } : item) });
    } catch (failure) {
      setFavoriteError(failure instanceof Error ? failure.message : labels.requestFailed);
    } finally {
      favoriteRequests.current.delete(id);
    }
  };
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
  const updateGroups = (next: Record<string, boolean>) => {
    setGroups(next);
    savePreference("groups", next);
  };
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
  const stats = useStatusCounts(filter === "active" ? "recent" : "all", now);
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
    readPreference("expandInjected", false),
  );
  const widthRef = useRef(width);
  widthRef.current = width;
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void startCatalog();
    return stopCatalog;
  }, []);
  useEffect(() => savePreference("sessionTabs", openTabs), [openTabs]);
  useEffect(() => savePreference("sessionKindFilter", kindFilter), [kindFilter]);
  useEffect(() => {
    setOpenTabs(current => {
      let changed = false;
      const next = current.map(tab => {
        const session = state.sessions.find(item => item.sessionId === tab.sessionId);
        if (!session) return tab;
        const updated = sessionTab(session);
        if (Object.keys(updated).every(key => updated[key as keyof SessionTab] === tab[key as keyof SessionTab])) return tab;
        changed = true;
        return updated;
      });
      if (selected && !next.some(tab => tab.sessionId === selected)) {
        const session = state.sessions.find(item => item.sessionId === selected);
        if (session) { next.push(sessionTab(session)); changed = true; }
      }
      return changed ? next : current;
    });
  }, [selected, state.sessions]);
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
    const onPop = () => {
      setBoard(location.hash === "#/board");
      setBoardSidebar(false);
      setSelected(selectedFromHash());
      setSystemTab(systemFromHash());
      setNewConversation(newConversationFromHash(location.hash));
      setOpeningJob(undefined);
    };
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
      if (location.hash === "#/board" && !(event.target instanceof HTMLElement && event.target.closest(".session-sidebar"))) return;
      const editing =
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable);
      if (event.key === "Escape") {
        if (systemFromHash()) { leaveSystem.current(); return; }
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
  const { running, waiting, error: errors } = stats;
  useEffect(() => {
    const title = () => {
      document.title = document.hidden && waiting ? `(${waiting} ${labels.waiting}) ${text.app}` : text.app;
    };
    title();
    document.addEventListener("visibilitychange", title);
    return () => document.removeEventListener("visibilitychange", title);
  }, [waiting]);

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
    setBoard(false);
    setRevealRequest(undefined);
    setSystemTab(undefined);
    setNewConversation(undefined);
    setOpeningJob(undefined);
    setSelected(id);
    const session = state.sessions.find(item => item.sessionId === id);
    if (session) setOpenTabs(current => current.some(tab => tab.sessionId === id) ? current : [...current, sessionTab(session)]);
    setHash(id);
  };
  const restoreConversation = () => {
    const previous = previousView.current;
    const fallback = openTabs.at(-1)?.sessionId;
    const hash = previous === "#/board" || previous.startsWith("#/new") || openTabs.some(tab => previous === `#/s/${encodeURIComponent(tab.sessionId)}`)
      ? previous : fallback ? `#/s/${encodeURIComponent(fallback)}` : "#/";
    history.pushState({}, "", hash);
    setSystemTab(undefined);
    setBoard(hash === "#/board");
    setSelected(selectedFromHash());
    setNewConversation(newConversationFromHash(hash));
    setOpeningJob(undefined);
    requestAnimationFrame(() => {
      const id = selectedFromHash();
      if (id) document.getElementById(`session-tab-${encodeURIComponent(id)}`)?.focus();
      else document.querySelector<HTMLButtonElement>(".new-conversation-button")?.focus();
    });
  };
  const openSystem = (tab: SystemTab) => {
    if (systemTab === tab) return;
    history.pushState({}, "", `#/system/${tab}`);
    setBoard(false);
    setSystemTab(tab);
    setSelected(undefined);
    setNewConversation(undefined);
    setOpeningJob(undefined);
  };
  const selectTab = (id: string) => {
    if (id === SETTINGS_TAB) openSystem(systemTab ?? lastSystemTab);
    else open(id);
  };
  const reorderTabs = (id: string, targetId: string, position: TabInsertion) => setOpenTabs(current => {
    const from = current.findIndex(tab => tab.sessionId === id);
    const target = targetId === SETTINGS_TAB ? current.length : current.findIndex(tab => tab.sessionId === targetId);
    if (from < 0 || target < 0 || id === targetId) return current;
    const boundary = target + (position === "after" && targetId !== SETTINGS_TAB ? 1 : 0);
    const insertion = boundary > from ? boundary - 1 : boundary;
    if (insertion === from) return current;
    const next = [...current];
    const [moved] = next.splice(from, 1);
    next.splice(insertion, 0, moved);
    return next;
  });
  const resetRevealFilters = (target: SessionMeta) => {
    const needle = query.trim().toLocaleLowerCase();
    const machine = state.machines.find(item => item.name === target.machine);
    const matchesMachine = Boolean(needle && [machine?.name, machine?.label, machine?.hostname].some(value => value?.toLocaleLowerCase().includes(needle)));
    const clearQuery = Boolean(needle && !matchesMachine && !matchesSessionQuery(target, needle));
    const clearStatuses = Boolean(statuses && !viewMatcher(statuses, retained)(target));
    const recentWindow = state.recentWindowHours ? state.recentWindowHours * 3600_000 : RECENT_WINDOW_MS;
    const clearActive = !statuses && filter === "active" && !isActiveSession(target) &&
      Math.floor(now / 60_000) * 60_000 - timestamp(target) >= recentWindow;
    const clearKind = kindFilter !== "all" && target.kind !== kindFilter;
    const clearMachine = Boolean(machineFilter && state.machines.length > 1 && state.machines.some(item => item.name === machineFilter) && target.machine !== machineFilter);
    if (clearQuery) setQuery("");
    if (clearStatuses) setStatusFilters([]);
    if (clearActive) setFilter("all");
    if (clearKind) setKindFilter("all");
    if (clearMachine) chooseMachine(undefined);
    return clearQuery || clearStatuses || clearActive || clearKind || clearMachine;
  };
  leaveSystem.current = restoreConversation;
  const closeTab = (id: string) => {
    if (id === SETTINGS_TAB) {
      setSystemTabOpen(false);
      if (systemTab) restoreConversation();
      return;
    }
    const index = openTabs.findIndex(tab => tab.sessionId === id);
    if (index < 0) return;
    const next = openTabs.filter(tab => tab.sessionId !== id);
    setOpenTabs(next);
    if (selected === id) {
      const fallback = next[Math.min(index, next.length - 1)];
      if (!fallback && systemTabOpen) selectTab(SETTINGS_TAB);
      setSelected(fallback?.sessionId);
      setNewConversation(undefined);
      setOpeningJob(undefined);
      setDetailConnection(undefined);
      if (fallback || !systemTabOpen) setHash(fallback?.sessionId);
    }
    const fallback = next[Math.min(index, next.length - 1)] ?? next.at(-1);
    requestAnimationFrame(() => {
      if (fallback) document.getElementById(`session-tab-${encodeURIComponent(fallback.sessionId)}`)?.focus();
      else document.querySelector<HTMLButtonElement>(".new-conversation-button")?.focus();
    });
  };
  const localMachines = state.machines.filter(machine => machine.local).map(machine => machine.name);
  const sidebarMachine = state.machines.find(machine => machine.name === machineFilter && !machine.local);
  const targetMachine = state.machines.find(machine => machine.name === newConversation?.machine);
  const newConversationFilesAvailable = Boolean(newConversation?.cwd) && (!newConversation?.machine || targetMachine?.local === true);
  useEffect(() => {
    if (newConversation && !newConversationFilesAvailable) setFilePanelOpen(false);
  }, [newConversation, newConversationFilesAvailable]);
  const conversationMachines = newConversation?.machine ? [newConversation.machine] : localMachines;
  const openNew = (cwd?: string, kind?: JobKind, machine?: string, profile?: ClaudeProfile) => {
    const names = machine ? [machine] : localMachines;
    const directory = cwd ?? state.sessions.find(session => session.sessionId === selected && names.includes(session.machine))?.cwd ?? recentDirectories(state.sessions, names)[0] ?? "";
    const hash = newConversationHash(directory, kind, machine, profile);
    setBoard(false);
    if (!kind) setNewConversationVersion(value => value + 1);
    setNewConversation(newConversationFromHash(hash)); setSystemTab(undefined); setSelected(undefined); setOpeningJob(undefined);
    setDetailConnection(undefined);
    history.pushState({}, "", hash);
  };
  // The file panel renders beside a conversation. A local directory can use the new-conversation
  // page; a peer's working directory is only readable through one of its sessions.
  const browseDirectory = (cwd: string, sessions: SessionMeta[], peer?: string) => {
    const current = newConversation ? undefined : sessions.find(item => item.sessionId === selected);
    const latest = [...sessions].sort((left, right) => timestamp(right) - timestamp(left))[0];
    if (current) open(current.sessionId);
    else if (!peer && state.controlAllowed) openNew(cwd);
    else if (latest) open(latest.sessionId);
    else return;
    setFilePanelOpen(true);
  };
  useEffect(() => {
    if (!openingJob) return;
    const job = state.jobs.find(value => value.id === openingJob.id);
    if (job?.sessionId && state.sessions.some(session => session.sessionId === job.sessionId)) {
      if (newConversation) {
        const directoryDraftKey = draftKey(undefined, newConversation.cwd, newConversation.machine);
        const nextDraft = loadDraft(directoryDraftKey);
        storeDraft(job.sessionId, nextDraft);
        storeDraft(directoryDraftKey, { text: "" });
      }
      setHandoff({ sessionId: job.sessionId, jobId: job.id, prompt: openingJob.prompt, tokens: openingJob.tokens });
      setSelected(job.sessionId); setNewConversation(undefined); setSystemTab(undefined);
      location.replace(`#/s/${encodeURIComponent(job.sessionId)}`);
      setOpeningJob(undefined);
    } else if (job && (job.state === "failed" || job.state === "cancelled")) setOpeningJob(undefined);
  }, [openingJob, state.jobs, state.sessions, newConversation]);
  const back = () => {
    setBoard(false);
    setSelected(undefined);
    setNewConversation(undefined);
    setOpeningJob(undefined);
    setDetailConnection(undefined);
    setHash();
  };
  const changeView = (cards: boolean) => {
    if (cards === board) return;
    if (!cards) {
      const previous = lastListSelection.current;
      if (previous && openTabs.some(tab => tab.sessionId === previous)) open(previous);
      else back();
      return;
    }
    setBoard(true);
    setBoardSidebar(false);
    setSelected(undefined);
    setNewConversation(undefined);
    setOpeningJob(undefined);
    setSystemTab(undefined);
    setDetailConnection(undefined);
    history.pushState({}, "", "#/board");
  };
  const revealSession = (id: string) => {
    if (matchMedia("(max-width: 900px)").matches) back();
    else if (board) setBoardSidebar(true);
    setRevealRequest({ sessionId: id });
  };
  const session = state.sessions.find((item) => item.sessionId === selected);
  const visibleSession = systemOpen || newConversation ? undefined : session;
  const fileOpenAllowed = useFileOpenAllowed(visibleSession?.sessionId);
  const openDefaultFile = useCallback((path: string) => {
    const id = visibleSession?.sessionId;
    if (!id) return Promise.reject(new Error(text.fileOpenFailed));
    return requestFileAction(id, path);
  }, [visibleSession?.sessionId]);
  const closeFilePanel = useCallback(() => {
    setFilePanelOpen(false);
    setFileRequest(undefined);
    requestAnimationFrame(() => {
      const target = filePanelToggle.current?.isConnected ? filePanelToggle.current
        : document.querySelector<HTMLButtonElement>(".file-panel-toggle");
      target?.focus({ preventScroll: true });
    });
  }, []);
  // 宽屏时放在顶栏收藏夹后面；窄屏顶栏放不下，留在会话标题栏或新会话页内。
  const wideHeader = useWideHeader();
  const newConversationView = !systemOpen && Boolean(newConversation);
  const fileToggle = visibleSession || newConversationView ? <button ref={filePanelToggle} type="button"
    className={`header-icon-button file-panel-toggle${newConversationView ? " new-conversation-file-toggle" : ""}`}
    aria-label={text.files} title={!newConversationView || newConversationFilesAvailable ? text.files : !newConversation?.cwd ? text.fileNoWorkingDirectory : text.fileBrowserRemoteUnsupported}
    aria-pressed={filePanelOpen && (!newConversationView || newConversationFilesAvailable)} aria-controls="session-file-panel"
    disabled={newConversationView && !newConversationFilesAvailable}
    onClick={() => filePanelOpen ? closeFilePanel() : setFilePanelOpen(true)}><Icon name="files" size={15} /></button> : null;
  const openFilePreview = useCallback((path: string, line?: number) => {
    if (!visibleSession) return;
    setFileRequest({ sessionId: visibleSession.sessionId, path, line, serial: ++fileRequestSerial.current });
    setFilePanelOpen(true);
  }, [visibleSession?.sessionId]);
  const sessionFileRequest = visibleSession && fileRequest?.sessionId === visibleSession.sessionId ? fileRequest : undefined;
  useEffect(() => {
    if (fileRequest && fileRequest.sessionId !== visibleSession?.sessionId) setFileRequest(undefined);
  }, [fileRequest, visibleSession?.sessionId]);
  useAcknowledgeCompletion(visibleSession, state.jobs);
  const trackedActive = useRef(new Map<string, boolean>());
  const finished = useMemo(() => retainFinished(trackedActive.current, state.sessions, visibleSession?.sessionId),
    [state.sessions, visibleSession?.sessionId]);
  const runningOnly = statuses?.length === 1 && statuses[0] === "running";
  const retained = runningOnly ? stats.runningIds : finished;
  const tabs = systemTabOpen ? [...openTabs, settingsTab] : openTabs;
  const activeTab = systemOpen ? SETTINGS_TAB : selected;
  const sessionChildren = useMemo(() => delegationChildren(state.sessions), [state.sessions]);
  const tabBar = tabs.length ? <SessionTabs tabs={tabs} selected={activeTab} sessionChildren={sessionChildren} machines={state.machines}
    loading={state.loading} onSelect={selectTab} onClose={closeTab} onReveal={revealSession} onReorder={reorderTabs} /> : null;
  const filteredSessions = useMemo(() => {
    const sessions = state.sessions.filter(item => !item.sourceMissing && (kindFilter === "all" || item.kind === kindFilter));
    return runningOnly ? runningSessions(sessions, stats.runningIds) : sessions;
  }, [kindFilter, state.sessions, runningOnly, stats.runningIds]);
  const machine =
    session && state.machines.find((item) => item.name === session.machine);
  const sessionControlAllowed = Boolean(session && state.controlAllowed && session.capabilities.control && machineAllowsSessionControl(session, machine));
  const connection =
    state.connection.state !== "connected"
      ? state.connection
      : detailConnection || state.connection;
  return (
    <div className="app-shell" ref={motionRoot}>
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
          ).map(([status, count, label]) => {
            const cardStatus = status === "waiting_approval" ? "waiting" : status;
            const pressed = board ? boardStatus === cardStatus : statusFilters.includes(status);
            return <span
              key={status}
              className={`counter counter-${status} ${count ? "nonzero" : ""} ${pressed ? "selected" : ""}`}
            >
              <button type="button" className="counter-filter" aria-pressed={pressed}
                aria-label={label + " " + count}
                title={text.filterByStatus.replace("{status}", label)}
                onClick={() => board ? setBoardStatus(pressed ? "all" : cardStatus) : toggleStatus(status)}>
                <StatusDot status={status} />
                <b>{count}</b>
                <span className="counter-label">{label}</span>
              </button>
              {status === "error" && count > 0 ? <button className="counter-clear" aria-label={text.clearAllErrors} title={text.clearAllErrors}
                onClick={() => dismissErrors(state.sessions.filter(item => item.status === "error").map(item => ({ sessionId: item.sessionId, ts: item.lastError?.at ?? errorTimestamp(item) })))}><Icon name="check" size={12} /></button> : null}
            </span>;
          })}
        </div>
        <ViewSwitch board={board} onChange={changeView} />
        <FavoritesDialog sessions={state.sessions} machines={state.machines} favoriteTimes={favoriteTimes} now={now}
          onSelect={open} onUnfavorite={id => void toggleFavorite(id)} />
        {wideHeader ? fileToggle : null}
        <div className="top-spacer" ref={setActionsSlot} />
        <button className="system-button" aria-pressed={systemOpen} onClick={() => openSystem("status")} aria-label={text.systemPage} title={text.systemPage}><Icon name="wrench" size={14} /> <span>{text.systemPage}</span></button>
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
            }}>{value === "zh" ? "文" : "A"}</button>)}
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
      {favoriteError ? <div className="inline-error control-access-error" role="status">{favoriteError}</div> : null}
      <div className={`workspace${board ? " board-view" : ""}${board && boardSidebar ? " with-sidebar" : ""}`}>
        <aside
          className={`session-sidebar ${selected || systemOpen || newConversation ? "has-selection" : ""}`}
          style={{ "--sidebar-width": `${width}px` } as CSSProperties}
          aria-label={text.sessions}
        >
          <div className="sidebar-heading">
            <div className="sidebar-title"><h2>{text.sessions}</h2>
              {board && <button type="button" className="header-icon-button board-sidebar-close" aria-label={text.back} onClick={() => setBoardSidebar(false)}><Icon name="x" /></button>}
              <button type="button" className="header-icon-button new-conversation-button" onClick={() => openNew(undefined, undefined, sidebarMachine?.name)}
                disabled={!state.controlAllowed || !!sidebarMachine && !machineAllowsNewConversation(sidebarMachine)}
                aria-label={composerText.newConversationButton} title={state.controlAllowed ? `${composerText.newConversationButton} (N)` : text.readOnly}>
                <Icon name="plus" size={19} />
              </button>
            </div>
            <div className="segmented" role="group" aria-label={labels.filter}>
                            <button
                aria-pressed={!statuses && filter === "active"}
                className={!statuses && filter === "active" ? "selected" : ""}
                onClick={() => chooseFilter("active")}
                title={text.activeHint}
                aria-label={text.active}
              >
                <Icon name="clock" size={14} />
              </button>
              <button
                aria-pressed={!statuses && filter === "all"}
                className={!statuses && filter === "all" ? "selected" : ""}
                onClick={() => chooseFilter("all")}
                title={text.all}
                aria-label={text.all}
              >
                <Icon name="layers" size={14} />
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
            {query ? <button type="button" className="search-clear" aria-label={text.clearSearch} title={text.clearSearch}
              onClick={() => { setQuery(""); search.current?.focus(); }}><Icon name="x" size={13} /></button> : null}
            <KindFilters value={kindFilter} counts={{ all: state.sessions.length, codex: state.sessions.filter(item => item.kind === "codex").length, claude: state.sessions.filter(item => item.kind === "claude").length, agy: state.sessions.filter(item => item.kind === "agy").length }} onChange={setKindFilter} />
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
            onToggleFavorite={id => void toggleFavorite(id)}
            onOpenFiles={id => { open(id); setFilePanelOpen(true); }}
            onBrowse={browseDirectory}
            sessions={filteredSessions}
            completionSessions={state.sessions}
            sessionChildren={sessionChildren}
            machines={state.machines}
            machineFilter={state.machines.length > 1 && state.machines.some(item => item.name === machineFilter) ? machineFilter : undefined}
            selected={selected}
            query={query}
            filter={statuses ? "in_progress" : filter}
            kindFilter={kindFilter}
            statuses={statuses}
            retained={retained}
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
            revealRequest={revealRequest}
            onRevealGroups={updateGroups}
            onResetRevealFilters={resetRevealFilters}
            onSelect={open}
            onNew={state.controlAllowed ? (cwd, machine) => openNew(cwd, undefined, machine) : undefined}
            onHide={(key) => {
              setRevealRequest(undefined);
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
              updateGroups({ ...groups, [key]: collapsed });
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
        <RevealSession value={revealSession}>
        <main className={`main-pane ${systemOpen ? "show-system" : ""}`}>
          {board ? <SessionBoard status={boardStatus} onStatus={setBoardStatus} onOpen={open} now={now}
            sidebar={boardSidebar} toggleSidebar={() => setBoardSidebar(value => !value)} onNew={() => openNew(undefined, undefined, sidebarMachine?.name)}
            scope={statuses?.length === 2 && !statuses.includes("error") ? "in_progress" : filter === "active" ? "recent" : filter}
            onScope={scope => scope === "in_progress" ? setStatusFilters(["running", "waiting_approval"]) : chooseFilter(scope === "recent" ? "active" : scope)} /> : <>
          {tabBar || visibleSession ? <header className="session-header">
            <div className="title-row">
              {visibleSession ? <button className="mobile-back" onClick={back} aria-label={text.back} title={text.back}>
                <Icon name="arrowLeft" size={16} />
              </button> : null}
              {tabBar ?? <h1 title={visibleSession?.title || visibleSession?.nativeId}>{visibleSession?.title || visibleSession?.nativeId}</h1>}
            </div>
            {visibleSession ? <SessionHeader
              key={visibleSession.sessionId}
              session={visibleSession}
              fileToggle={wideHeader ? undefined : fileToggle}
              onToggleFavorite={id => void toggleFavorite(id)}
              actionsSlot={actionsSlot}
              showReasoning={showReasoning}
              showInjected={showInjected}
              onInjected={(value) => {
                setShowInjected(value);
                savePreference("expandInjected", value);
              }}
              onReasoning={(value) => {
                setShowReasoning(value);
                savePreference("showReasoning", value);
              }}
              onSelectParent={open}
              parent={state.sessions.find(item => item.sessionId === visibleSession.parentSessionId)}
              machine={machine}
            /> : null}
          </header> : null}
          <div className="session-view" id="session-view-panel" role={activeTab ? "tabpanel" : undefined} tabIndex={activeTab ? 0 : -1}
            aria-labelledby={activeTab ? `session-tab-${encodeURIComponent(activeTab)}` : undefined}>
          {systemOpen ? <SystemPage tab={systemTab!} sessions={state.sessions} /> :
          newConversation ? <NewConversation key={`${newConversationVersion}:${newConversation.machine ?? ""}`} cwd={newConversation.cwd} kind={newConversation.kind} profile={newConversation.profile} directories={recentDirectories(state.sessions, conversationMachines)}
            target={newConversation.machine} machine={targetMachine} sessionChildren={sessionChildren} sessions={state.sessions.filter(session => conversationMachines.includes(session.machine))}
            fileToggle={wideHeader ? undefined : fileToggle}
            onLocation={(cwd, kind, profile) => openNew(cwd, kind, newConversation.machine, profile)} onSelect={open} onBack={back}
          onCreated={(job: Job, prompt, tokens) => setOpeningJob({ id: job.id, prompt, tokens })} /> : session ? (
            <div className="conversation-pane">
            {session.sourceMissing ? <div className="empty-state session-pending" role="status">{text.sourceMissing}</div> : <>
              {machine?.online === false ? (
                <div
                  className="offline-banner"
                  role="status"
                  title={machine.error}
                >
                  {text.offlineBanner}
                </div>
              ) : null}
              <SessionControlProvider session={session}
                allowed={sessionControlAllowed}
                local={machine?.local === true}
                remoteAllowed={machine?.local === true || machine?.controlAllowed !== false}
                online={state.connection.state === "connected" && detailConnection?.state !== "offline" && detailConnection?.state !== "reconnecting" && machine?.online !== false}>
              <TaskProvider key={session.sessionId} session={session} local={machine?.local === true} select={open}>
              {session.staleReason === "cached" ? <div className="empty-state session-pending" role="status">{state.loading || !state.sourcesReady && !state.error ? text.loading : labels.missingSession}</div> : <TimelineView
                key={session.sessionId}
                id={session.sessionId}
                cwd={session.cwd}
                onOpenFile={openFilePreview}
                onOpenDefaultFile={openDefaultFile}
                fileOpenAllowed={fileOpenAllowed}
                running={session.status === "running" && !session.stale && machine?.online !== false}
                showReasoning={showReasoning}
                showInjected={showInjected}
                onConnection={onDetailConnection}
                initialPrompt={handoff?.sessionId === session.sessionId ? handoff.prompt : undefined}
                initialTokens={handoff?.sessionId === session.sessionId ? handoff.tokens : undefined}
                initialRunning={handoff?.sessionId === session.sessionId && state.jobs.some(job => job.id === handoff.jobId && (job.state === "queued" || job.state === "running"))}
              />}
              <TaskStrip />
              </TaskProvider>
              <SessionControlFooter />
              </SessionControlProvider>
            </>}
            </div>
          ) : selected ? (
            <div className="empty-state">
              {state.loading || !state.sourcesReady && !state.error ? text.loading : labels.missingSession}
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
          )}
          {session && visibleSession && filePanelOpen ? <FilePanel key={visibleSession.sessionId} sessionId={visibleSession.sessionId} cwd={visibleSession.cwd}
            request={sessionFileRequest} openAllowed={fileOpenAllowed} onOpenDefaultFile={openDefaultFile} onClose={closeFilePanel} /> : null}
          {newConversation && filePanelOpen && newConversationFilesAvailable
            ? <FilePanel key={`new:${newConversation.machine ?? ""}:${newConversation.cwd}`} browseCwd={newConversation.cwd}
              openAllowed={false} onOpenDefaultFile={openDefaultFile} onClose={closeFilePanel} /> : null}
          </div>
          </>}
        </main>
        </RevealSession>
      </div>
    </div>
  );
}
