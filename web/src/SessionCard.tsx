import { useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from "react";
import { KindIcon } from "./brandIcons";
import type { CardModel } from "./cardModel";
import { currentReply, isCollectPrompt, splitActionPath, type CardPreview } from "./cardPreview";
import { BoardCodexResults } from "./CodexResultsNotice";
import { ContextRing, Markdown, StatusDot } from "./components";
import { TerminalConfirm } from "./Composer";
import { activeJob, composerDisabledReason, machineAllowsSessionControl, rememberTerminalConsent, requestSettings, terminalNeedsConfirmation } from "./controlState";
import { ApprovalActions, SessionControlProvider } from "./ControlUI";
import { catalog, ControlRequestError, controlApi, createJob } from "./data";
import { dismissStall } from "./stallAcknowledgment";
import { CLAUDE_QUIET_SECONDS, QUIET_LATE_SECONDS, QUIET_SHOW_SECONDS, quietSeconds } from "./delegatedActivity";
import { Icon } from "./icons";
import { MachineBadge, machineDisplayName } from "./MachineBadge";
import type { SessionMeta } from "./model";
import { controlText, dateLocale, labels, locale, statusText, subsessionCount, text } from "./strings";
import { exactTime, formatSeconds, newClientId, readableError, relativeTime, sessionRelativeTime } from "./utils";
import "./sessionCard.css";

const zh = locale === "zh";
const copy = zh ? {
  expand: "展开卡片详情", read: "标记已读", open: "打开完整对话", retry: "重试上一条", idle: "空闲",
  longRequest: "请求较长，展开查看完整内容后才能允许", stalled: "可能卡住", interrupt: "中断",
  wait: "继续等待", waiting: "正在等待新输出", offline: "已离线 · 缓存数据", you: "你：", elapsed: "已运行",
  took: "耗时", finished: "完成于", cwd: "工作目录", collect: "收取委派结果",
  missingPrompt: "无法确认上一条提示，请打开完整对话", queued: "条已排队",
} : {
  expand: "Expand card details", read: "Mark as read", open: "Open full conversation", retry: "Retry last message", idle: "Idle",
  longRequest: "Expand to review the full request before allowing it", stalled: "Possibly stalled", interrupt: "Interrupt",
  wait: "Keep waiting", waiting: "Waiting for new output", offline: "Offline · Cached data", you: "You: ", elapsed: "Running for",
  took: "Took", finished: "Completed at", cwd: "Working directory", collect: "Collect delegated results",
  missingPrompt: "Open the full conversation to check the last prompt", queued: "queued",
};

interface CardProps {
  card: CardModel;
  previews: ReadonlyMap<string, CardPreview>;
  selected: boolean;
  expanded: boolean;
  now: number;
  onSelect: () => void;
  onRead: () => void;
  onExpand: () => void;
  onOpen: (id: string) => void;
}

export function childErrorSummary(child: SessionMeta) {
  return readableError(child.lastError?.message ?? "").split(/\r?\n/, 1)[0] || labels.error;
}

const titleOf = (session: SessionMeta) => session.title || session.nativeId || text.untitled;
const turnStart = (session: SessionMeta) => session.lastTurnStartedAt ?? session.lastPromptAt ?? session.startedAt;
function elapsed(ms: number) {
  if (!Number.isFinite(ms)) return "—";
  return formatSeconds(ms / 1000);
}
function noOutput(duration: string) {
  return zh ? duration + " 无输出" : "No output for " + duration;
}

export function TurnElapsed({ session, now }: { session: SessionMeta; now: number }) {
  return <>{copy.elapsed} <strong>{elapsed(now - Date.parse(turnStart(session) ?? ""))}</strong></>;
}

// Minutes are enough on a card; the date appears only when it was not today.
function finishedAt(at: number, now: number) {
  const date = new Date(at);
  const time = { hour: "2-digit", minute: "2-digit", hour12: false } as const;
  return date.toDateString() === new Date(now).toDateString() ? date.toLocaleTimeString(dateLocale, time)
    : date.toLocaleString(dateLocale, { month: "numeric", day: "numeric", ...time });
}

// A path keeps its file name: what precedes it is shortened, and what follows takes the room left over.
export function ActionText({ value, code = false }: { value?: string; code?: boolean }) {
  const Tag = code ? "code" : "span";
  const parts = value ? splitActionPath(value) : undefined;
  return <Tag className={"sc-line sc-mono" + (parts ? " sc-path" : "")} title={value}>
    {parts ? <><span className="sc-path-dir">{parts.lead}{parts.directory}</span><span className="sc-path-name">{parts.name}</span><span className="sc-path-rest">{parts.rest}</span></> : value}
  </Tag>;
}

export function CollectTag() {
  return <span className="sc-tag">{copy.collect}</span>;
}

export function cardStatusLabel({ state, session }: CardModel) {
  switch (state) {
    case "stalled": return copy.stalled;
    case "offline": return copy.offline;
    case "idle": return session.lastTurnMarker === "interrupted" ? text.interrupted : session.status === "unknown" ? statusText.unknown : copy.idle;
    case "delegating": return statusText.delegating;
    case "running": return statusText[session.status];
    default: return labels[state];
  }
}

export function CardIndicator({ card }: { card: CardModel }) {
  const { session, state, unread } = card;
  if (state === "stalled") return <span className="sc-stalled" role="img" aria-label={copy.stalled} title={copy.stalled}><Icon name="clock" size={15} /></span>;
  if (state === "offline") return <StatusDot status="unknown" visible={false} />;
  return <StatusDot status={state === "waiting" ? "waiting_approval" : session.status} error={session.lastError?.message}
    visible={session.status !== "idle" || state === "delegating" || state === "waiting" || unread} delegating={state === "delegating"} completed={unread} />;
}

function isCardControl(target: EventTarget) {
  return target instanceof Element && !!target.closest("button, input, select, textarea, dialog, [contenteditable]");
}

// Dispatch through the actual button so shortcuts follow the same options, length limit and disabled state.
// If the panel shows more than one request, only respond to the one with focus.
export function handleApprovalKey(event: KeyboardEvent<HTMLElement>): boolean {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.nativeEvent.isComposing) return false;
  const target = event.target as HTMLElement;
  if (target.closest("input, textarea, select, [contenteditable], .approval-questions, .codex-results-notice")) return false;
  const key = event.key.toLowerCase();
  const decision = key === "y" ? "accept" : key === "a" ? "accept_session" : key === "n" ? "decline" : undefined;
  if (!decision) return false;
  let request = target.closest(".sc-request");
  if (!request) {
    const expanded = event.currentTarget.querySelectorAll(".sc-approvals.is-expanded .sc-request");
    if (expanded.length !== 1) return false;
    request = expanded[0];
  }
  const button = request.querySelector<HTMLButtonElement>(":scope > .approval-footer > .approval-actions > .approval-" + decision);
  if (!button) return false;
  event.preventDefault();
  if (!button.disabled) button.click();
  return true;
}

export function CardApprovals({ card, expanded, onOpen }: Pick<CardProps, "card" | "expanded" | "onOpen">) {
  const state = useSyncExternalStore(catalog.subscribe, catalog.snapshot);
  const targets = card.state === "waiting" ? [card.session] : [];
  if (expanded && card.childApproval) {
    targets.push(card.childApproval, ...card.activeChildren.filter(child => child.sessionId !== card.childApproval?.sessionId &&
      (child.status === "waiting_approval" || child.pendingApprovals?.length)));
  }
  return <>{targets.map(session => {
    const machine = state.machines.find(item => item.name === session.machine);
    const allowed = state.controlAllowed && session.capabilities.control && machineAllowsSessionControl(session, machine);
    const online = state.connection.state === "connected" && machine?.online !== false;
    const pending = session.pendingApprovals ?? [];
    const open = <button type="button" className="text-button" onClick={() => onOpen(session.sessionId)}>{copy.open}</button>;
    return <div key={session.sessionId} className={"sc-approvals" + (expanded ? " is-expanded" : "")}>
      {session !== card.session && <strong>{titleOf(session)}</strong>}
      {!pending.length ? <>
        <span className="sc-command">{session.pendingAsyncQuestion?.questions.map(item => item.question).join("\n") || (allowed ? labels.waiting : text.waiting)}</span>
        {open}
      </> : <SessionControlProvider mode="approval" session={session} local={machine?.local === true} allowed={allowed} online={online}>
        {(expanded ? pending : pending.slice(0, 1)).map(request => {
          const command = [request.text, request.details].filter(Boolean).join("\n");
          const block = !expanded && command.length > 110;
          return <div className="sc-request" key={request.requestId} tabIndex={expanded ? 0 : undefined}>
            <pre className="sc-command" title={controlText.approvalRequest} tabIndex={expanded ? undefined : 0}>{command}</pre>
            {session.cwd && <span className="sc-line" title={session.cwd}>{copy.cwd} {session.cwd}</span>}
            {block && !request.questions && allowed && <span className="sc-line sc-warning" title={copy.longRequest}>{copy.longRequest}</span>}
            {allowed && (expanded || !request.questions)
              ? <ApprovalActions requestId={request.requestId} shortcuts blockAccept={block} />
              : open}
          </div>;
        })}
      </SessionControlProvider>}
    </div>;
  })}</>;
}

export function CardRecovery({ card: { session, id, state }, preview, now, onOpen, expanded = false }:
  Pick<CardProps, "card" | "now" | "onOpen"> & { preview?: CardPreview; expanded?: boolean }) {
  const { controlAllowed, machines, jobs, connection } = useSyncExternalStore(catalog.subscribe, catalog.snapshot);
  const [waiting, setWaiting] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");
  const machine = machines.find(item => item.name === session.machine);
  const online = connection.state === "connected" && machine?.online !== false;
  const local = machine?.local === true;
  const allowed = controlAllowed && session.capabilities.control && machineAllowsSessionControl(session, machine);
  const stalled = state === "stalled";
  const latest = jobs.find(job => job.sessionId === id);
  // A preview may still belong to the preceding turn while its refreshed tail is in flight.
  const promptAt = Date.parse(session.lastPromptAt ?? "");
  const failed = latest?.state === "failed" && !latest.action && !latest.mergedInto && Date.parse(latest.endedAt ?? latest.createdAt) >= promptAt ? latest : undefined;
  const lastText = preview?.fullPrompt ?? preview?.lastPrompt;
  const fresh = promptAt === Date.parse(preview?.fullPromptAt ?? "");
  const prompt = fresh ? lastText : failed?.prompt;
  const retry = failed?.prompt === prompt ? failed : undefined;
  const reason = composerDisabledReason(session, online, { local, allowed, remoteAllowed: machine?.controlAllowed })
    || (!prompt ? copy.missingPrompt : jobs.some(job => job.sessionId === id && activeJob(job)) ? controlText.runningReason : undefined);
  const canInterrupt = online && allowed && session.terminal?.state !== "open" && session.staleReason !== "cached";
  const act = async (confirmed = false) => {
    if (submitted || (stalled ? !canInterrupt : !!reason)) return;
    if (!stalled && !confirmed && terminalNeedsConfirmation(session)) { setConfirm(true); return; }
    setSubmitted(true);
    setError("");
    try {
      if (stalled) await controlApi<void>("/api/sessions/" + encodeURIComponent(id) + "/interrupt", { method: "POST" });
      else if (prompt) await createJob({ sessionId: id, prompt, clientRequestId: newClientId(), items: retry?.items,
        ...requestSettings(session.kind, retry ?? session.controlSettings ?? {}),
        ...(confirmed || session.terminal?.state === "open" ? { confirmTerminal: true } : {}) });
    } catch (failure) {
      // Nothing is running behind a stalled card whose interrupt finds no turn: the turn is already over.
      if (stalled && failure instanceof ControlRequestError && failure.status === 404) { dismissStall(session); return; }
      setError(failure instanceof Error ? readableError(failure.message) : labels.requestFailed);
      setSubmitted(false);
    }
  };
  const quiet = now - Date.parse(session.updatedAt ?? "");
  const message = readableError(error || session.lastError?.message || failed?.error || labels.error);
  return <>
    {stalled && <strong className="sc-warning sc-line" role="status">
      {waiting ? copy.waiting : copy.stalled}{Number.isFinite(quiet) && " · " + noOutput(elapsed(quiet))}
    </strong>}
    {(error || !stalled) && <div className="sc-problem" title={message} role="status">{message}</div>}
    {expanded ? preview?.recent.slice(-2).map(({ text }, index) =>
      <ActionText code key={index} value={text} />
    ) : stalled && !error && <ActionText value={preview?.currentAction} />}
    <div className="sc-buttons">
      {stalled ? <>
        <button type="button" className="approval-action approval-accept_session" disabled={waiting || submitted} onClick={() => setWaiting(true)}>{copy.wait}</button>
        <button type="button" className="text-button" disabled={!canInterrupt || submitted} onClick={() => void act()}>{submitted ? controlText.interrupted : copy.interrupt}</button>
      </> : <>
        <button type="button" className="approval-action approval-accept_session" title={reason} disabled={!!reason || submitted} onClick={() => void act()}>{copy.retry}</button>
        <button type="button" className="text-button" onClick={() => onOpen(id)}>{copy.open}</button>
      </>}
    </div>
    {confirm && <TerminalConfirm fork={session.kind === "codex" && session.terminal?.holder === "other"} onCancel={() => setConfirm(false)}
      onConfirm={remember => { setConfirm(false); if (remember) rememberTerminalConsent(id); void act(true); }} />}
  </>;
}

// The cell height crops the rendered Markdown with a fade, so a bigger card simply shows more of the reply.
function CardReply({ preview, fallback }: { preview?: CardPreview; fallback?: string }) {
  if (!preview?.replyMarkdown) return <span className="sc-reply">{preview?.finalReply || fallback}</span>;
  return <div className="sc-reply sc-md" inert><Markdown value={preview.replyMarkdown} /></div>;
}

function CardBody({ card, previews, now, onOpen }: Pick<CardProps, "card" | "previews" | "now" | "onOpen">) {
  const { state, session, activeChildren, childApproval } = card;
  const preview = previews.get(card.id);
  const collect = isCollectPrompt(preview?.lastPrompt);
  const prompt = preview?.lastPrompt && (collect
    ? <span className="sc-line sc-prompt"><CollectTag /></span>
    : <span className="sc-line sc-prompt" title={preview.lastPrompt}><b>{copy.you}</b>{preview.lastPrompt}</span>);
  switch (state) {
    case "running": {
      const seconds = quietSeconds(session, now);
      const quiet = seconds !== undefined && (session.kind === "claude" ? seconds >= CLAUDE_QUIET_SECONDS : seconds > QUIET_SHOW_SECONDS);
      // The tail also holds earlier turns; their actions are not what is running now.
      const since = Date.parse(turnStart(session) ?? "");
      const current = preview?.recent.filter(item => !(Date.parse(item.at ?? "") < since)) ?? [];
      // Newest first: the stylesheet stacks rows bottom-up and drops the ones that do not fit whole.
      const rows: CardPreview["recent"] = current.length ? current.reverse() : [{ text: statusText[session.status] }];
      return <>
        {prompt}
        <div className="sc-timeline" style={{ "--sc-rows": rows.length } as CSSProperties}>
          {rows.map(({ at, text }, index) => <div key={index} className={index ? "sc-step" : "sc-step sc-action"}>
            {at && <time dateTime={at} title={exactTime(at, now)}>{relativeTime(at, now)}</time>}
            <ActionText value={text} />
          </div>)}
        </div>
        <div className="sc-details"><TurnElapsed session={session} now={now} />
          {quiet && <span className={seconds > QUIET_LATE_SECONDS ? "sc-warning" : ""}> · {noOutput(elapsed(seconds * 1000))}</span>}
        </div>
      </>;
    }
    case "delegating": {
      const children = childApproval ? [childApproval, ...activeChildren.filter(child => child.sessionId !== childApproval.sessionId)] : activeChildren;
      // The heading indicator already says "delegating"; rows only carry what differs per child.
      return <>
        {children.slice(0, 2).map(child => {
          const waiting = child === childApproval || child.status === "waiting_approval";
          const action = waiting ? labels.waiting : previews.get(child.sessionId)?.currentAction;
          return <div key={child.sessionId} className="sc-child" data-waiting={waiting}>
            <b className="sc-line" title={titleOf(child)}>{titleOf(child)}</b>
            <ActionText value={action} />
            <span>{elapsed(now - Date.parse(turnStart(child) ?? ""))}</span>
          </div>;
        })}
        {children.length > 2 && <span className="sc-details">+{subsessionCount(children.length - 2)}</span>}
        {currentReply(session, preview) && <CardReply preview={preview} />}
      </>;
    }
    case "waiting": return <CardApprovals card={card} expanded={false} onOpen={onOpen} />;
    case "stalled":
    case "error": return <CardRecovery key={session.lastTurnMarkerAt ?? session.lastPromptAt} card={card} now={now} preview={preview} onOpen={onOpen} />;
    case "offline": return <>
      <strong className="sc-details">{copy.offline}</strong>
      {collect && !preview?.finalReply ? <CollectTag /> : <CardReply preview={preview} fallback={preview?.lastPrompt} />}
    </>;
    case "idle": return <CardReply preview={preview} fallback={cardStatusLabel(card)} />;
    case "completed": {
      const end = Date.parse(session.lastTurnMarkerAt ?? session.updatedAt ?? "");
      const ms = preview?.turnDurationMs ?? end - Date.parse(turnStart(session) ?? "");
      return <>
        {prompt}
        <CardReply preview={preview} fallback={labels.completed} />
        {/* The meta row shows how long ago it finished; this line adds the duration and the clock time. */}
        {Number.isFinite(end) && <span className="sc-line sc-details sc-result">
          {ms >= 0 && <>{copy.took} {elapsed(ms)} · </>}{copy.finished} {finishedAt(end, now)}
        </span>}
      </>;
    }
  }
}

export function SessionCard({ card, previews, now, selected, expanded, onSelect, onRead, onExpand, onOpen }: CardProps) {
  const { id, session, state, unread, queuedCount, children, activeChildren, childApproval, childError } = card;
  const machines = useSyncExternalStore(catalog.subscribe, () => catalog.value.machines);
  const machine = machines.find(item => item.name === session.machine);
  const title = titleOf(session);
  const childMessage = childError && childErrorSummary(childError);
  const time = state === "completed" ? session.lastTurnMarkerAt ?? session.updatedAt
    : session.lastPromptAt ?? session.startedAt ?? session.updatedAt;
  const context = session.context;
  const offline = state === "offline";
  const showResults = !offline && !childError && !!session.uncollectedCodexResults?.length;
  // A delegating card already lists its children, so its footer only adds the queue length.
  const showChildren = children.length > 0 && state !== "delegating";
  const activity = !showChildren || offline || !activeChildren.length ? undefined
    : activeChildren.some(child => child.status === "waiting_approval" || child.pendingApprovals?.length) ? "waiting_approval" : "running";
  const counts = showChildren || queuedCount ? <>
    {showChildren && <span>{subsessionCount(children.length)}{activity && <StatusDot status={activity} />}</span>}
    {showChildren && queuedCount > 0 && " · "}
    {queuedCount > 0 && <span>{queuedCount} {copy.queued}</span>}
  </> : null;
  const select = offline ? onExpand : onSelect;
  const body = useRef<HTMLDivElement>(null);
  const previousState = useRef(state);
  useLayoutEffect(() => {
    if (previousState.current !== state) body.current?.classList.add("sc-appear");
    previousState.current = state;
  }, [state]);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (handleApprovalKey(event) || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing || event.repeat) return;
    if (isCardControl(event.target)) return;
    if (event.key === "Enter") { event.preventDefault(); select(); }
    else if (event.key === " " || event.key.toLowerCase() === "e") { event.preventDefault(); onExpand(); }
  };
  return <article className={"session-card" + (selected ? " is-selected" : "") + (unread && !offline ? " is-unread" : "")}
    data-card-id={id} data-state={state} data-child-error={!!childError}
    tabIndex={0} aria-label={[title, cardStatusLabel(card), machineDisplayName(machine, session.machine)].join(" · ")}
    aria-current={selected || undefined} aria-expanded={expanded} onKeyDown={onKeyDown}
    onClick={event => {
      if (!isCardControl(event.target) && event.detail < 2) select();
    }}
    onDoubleClick={event => {
      if (!offline && !isCardControl(event.target)) onExpand();
    }}>
    <div className="sc-heading">
      <CardIndicator card={card} />
      <KindIcon kind={session.kind} />
      <h2 title={title} className="sc-line">{title}</h2>
      <div className="sc-actions">
        {unread && !offline && <button type="button" title={copy.read} aria-label={copy.read} onClick={onRead}><Icon name="check" /></button>}
        <button type="button" aria-label={copy.expand} title={copy.expand + " (Space / E)"} onClick={onExpand}>
          <Icon name="expand" size={15} />
        </button>
      </div>
    </div>
    <div className="sc-meta">
      {!card.local && <MachineBadge machine={machine} compact />}
      {session.cwd && <span className="sc-mono sc-line" title={session.cwd}>{session.cwd.split(/[\\/]/).filter(Boolean).at(-1) || session.cwd}</span>}
      {state !== "running" && state !== "stalled" && time && <time title={exactTime(time, now)}>{session.cwd && "· "}{sessionRelativeTime(time, now)}</time>}
      {context?.window && context.used / context.window >= .7 ? <ContextRing context={context} compact /> : null}
      {showResults && counts && <span className="sc-counts">{counts}</span>}
    </div>
    <div className="sc-body" ref={body} key={state}><CardBody card={card} previews={previews} now={now} onOpen={onOpen} /></div>
    {showResults ? <BoardCodexResults session={session} compact /> : counts || childError ? <footer className="sc-footer">
      {childError && <span className="sc-child-error" role="status" title={titleOf(childError) + " · " + childMessage}>
        <b className="sc-line">{titleOf(childError)}</b> · <span className="sc-line">{childMessage}</span>
      </span>}
      {counts}
    </footer> : null}
  </article>;
}
