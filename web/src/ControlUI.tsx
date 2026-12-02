import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ApprovalAnswers, ApprovalDecision, ApprovalQuestion, Job, RewindFilesResult, SessionMeta } from "./model";
import { shortenPath } from "./toolPaths";
import { catalog, controlApi, editQueuedJob, recordJob, refreshJobs, unqueueJob, useCatalog } from "./data";
import { activeJob, composerDisabledReason, inputItemToken, loadDraft, queuedSessionJobs, sendsPrompt, sessionJobError, storeDraft } from "./controlState";
import type { ComposerToken } from "./controlState";
import { attachmentText as a, composerText as c, controlText as t, dateLocale, labels, systemText, text } from "./strings";
import { Icon } from "./icons";
import { KindIcon } from "./brandIcons";
import { duration } from "./utils";
import { Composer } from "./Composer";
import { StartingConversation } from "./NewConversation";
import { MachineBadge } from "./MachineBadge";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : t.requestFailed;
}

interface SessionControl {
  session: SessionMeta;
  allowed: boolean;
  online: boolean;
  local: boolean;
  answering: Set<string>;
  answered: Set<string>;
  errors: Record<string, string>;
  respond: (requestId: string, decision: ApprovalDecision, answers?: ApprovalAnswers) => Promise<void>;
}
const ControlContext = createContext<SessionControl | undefined>(undefined);

export function SessionControlProvider({ session, allowed, online, local, children }: { session: SessionMeta; allowed: boolean; online: boolean; local: boolean; children: ReactNode }) {
  const inFlight = useRef(new Set<string>());
  const [answering, setAnswering] = useState(new Set<string>());
  const [answered, setAnswered] = useState(new Set<string>());
  const [errors, setErrors] = useState<Record<string, string>>({});
  useLayoutEffect(() => {
    inFlight.current = new Set();
    setAnswering(new Set()); setAnswered(new Set()); setErrors({});
  }, [session.sessionId]);
  const respond = async (requestId: string, decision: ApprovalDecision, answers?: ApprovalAnswers) => {
    const requests = inFlight.current;
    if (!allowed || !online || session.stale || requests.has(requestId) || answered.has(requestId)) return;
    const pending = session.pendingApprovals?.find(approval => approval.requestId === requestId);
    if (!pending?.options.includes(decision)) return;
    if (pending.questions && decision === "accept" && !answers) return;
    requests.add(requestId);
    setAnswering(new Set(requests));
    setErrors(value => ({ ...value, [requestId]: "" }));
    try {
      await controlApi<void>(`/api/sessions/${encodeURIComponent(session.sessionId)}/approvals`, { method: "POST", body: JSON.stringify({ requestId, decision, ...(answers ? { answers } : {}) }) });
      if (inFlight.current === requests) setAnswered(value => new Set([...value, requestId]));
      questionDrafts.delete(questionDraftKey(session.sessionId, requestId));
      catalog.update({ ...catalog.value, sessions: catalog.value.sessions.map(meta => meta.sessionId === session.sessionId
        ? { ...meta, pendingApprovals: meta.pendingApprovals?.filter(approval => approval.requestId !== requestId) } : meta) });
    } catch (reason) {
      if (inFlight.current === requests) setErrors(value => ({ ...value, [requestId]: errorMessage(reason) }));
    } finally {
      requests.delete(requestId);
      if (inFlight.current === requests) setAnswering(new Set(requests));
    }
  };
  return <ControlContext.Provider value={{ session, allowed, online, local, answering, answered, errors, respond }}>{children}</ControlContext.Provider>;
}

export function ApprovalActions({ requestId, shortcuts = false }: { requestId?: string; shortcuts?: boolean }) {
  const control = useContext(ControlContext);
  const pending = control?.session.pendingApprovals?.find(approval => approval.requestId === requestId);
  if (!control?.allowed || !pending || control.answered.has(pending.requestId)) return null;
  if (pending.questions) return <QuestionForm requestId={pending.requestId} questions={pending.questions} options={pending.options} />;
  return <>
    <div className="approval-actions" role="group" aria-label={t.approvalRequest}>
      {pending.options.map(decision => <button key={decision} type="button" className={`approval-action approval-${decision}`} disabled={!control.online || control.session.stale || control.answering.has(pending.requestId)} onClick={() => void control.respond(pending.requestId, decision)}>{t[decision]}{shortcuts && decision !== "cancel" ? <kbd>{decision === "accept" ? "Y" : decision === "accept_session" ? "A" : "N"}</kbd> : null}</button>)}
    </div>
    {control.errors[pending.requestId] ? <div className="inline-error" role="status">{control.errors[pending.requestId]}</div> : null}
  </>;
}

interface QuestionChoice { labels: string[]; other: string }

/** Unsent question answers by session and request, so switching conversations keeps them until the page reloads. */
const questionDrafts = new Map<string, Record<number, QuestionChoice>>();
const questionDraftKey = (sessionId: string, requestId: string) => `${sessionId}\n${requestId}`;

/** Answer of one question: chosen labels plus free text, joined like Claude's own prompt does. */
function questionAnswer(choice: QuestionChoice | undefined): string {
  return [...(choice?.labels ?? []), choice?.other.trim() ?? ""].filter(Boolean).join(", ");
}

function QuestionForm({ requestId, questions, options }: { requestId: string; questions: ApprovalQuestion[]; options: ApprovalDecision[] }) {
  const control = useContext(ControlContext)!;
  const key = questionDraftKey(control.session.sessionId, requestId);
  const [draft, setDraft] = useState(() => ({ key, choices: questionDrafts.get(key) ?? {} }));
  const choices = draft.key === key ? draft.choices : questionDrafts.get(key) ?? {};
  const disabled = !control.online || control.session.stale || control.answering.has(requestId);
  const complete = questions.every((_, index) => questionAnswer(choices[index]));
  const update = (index: number, change: (choice: QuestionChoice) => QuestionChoice) =>
    setDraft(value => {
      const current = value.key === key ? value.choices : questionDrafts.get(key) ?? {};
      const next = { ...current, [index]: change(current[index] ?? { labels: [], other: "" }) };
      questionDrafts.set(key, next);
      return { key, choices: next };
    });
  const submit = () => {
    if (disabled || !complete) return;
    void control.respond(requestId, "accept", Object.fromEntries(questions.map((question, index) => [question.question, questionAnswer(choices[index])])));
  };
  return <form className="approval-questions" onSubmit={event => { event.preventDefault(); submit(); }}>
    {questions.map((question, index) => {
      const choice = choices[index];
      return <fieldset key={`${index}:${question.question}`} className="approval-question" disabled={disabled}>
        <legend>{question.header ? <span className="approval-question-header">{question.header}</span> : null}{question.question}</legend>
        {question.options.map(option => <label key={option.label} className="approval-option">
          <input type={question.multiSelect ? "checkbox" : "radio"} name={`${requestId}-${index}`} checked={choice?.labels.includes(option.label) ?? false}
            onChange={event => {
              const checked = event.currentTarget.checked;
              update(index, value => ({
                labels: question.multiSelect ? checked ? [...value.labels, option.label] : value.labels.filter(label => label !== option.label) : [option.label],
                other: question.multiSelect ? value.other : "",
              }));
            }} />
          <span><strong>{option.label}</strong>{option.description ? <small>{option.description}</small> : null}</span>
        </label>)}
        <input type="text" className="approval-other" placeholder={t.otherAnswer} value={choice?.other ?? ""}
          onChange={event => { const other = event.currentTarget.value; update(index, value => ({ labels: question.multiSelect || !other ? value.labels : [], other })); }} />
      </fieldset>;
    })}
    <div className="approval-actions" role="group" aria-label={t.approvalRequest}>
      <button type="submit" className="approval-action approval-accept" disabled={disabled || !complete}>{t.submitAnswers}</button>
      {options.filter(decision => decision === "decline" || decision === "cancel").map(decision => <button key={decision} type="button" className={`approval-action approval-${decision}`} disabled={disabled}
        onClick={() => void control.respond(requestId, decision)}>{decision === "decline" ? t.skipQuestions : t[decision]}</button>)}
    </div>
    {control.errors[requestId] ? <div className="inline-error" role="status">{control.errors[requestId]}</div> : null}
  </form>;
}

export function ApprovalRequest({ requestId, value, resolved, decision, children }: { requestId?: string; value: string; resolved?: boolean; decision?: ApprovalDecision; children?: ReactNode }) {
  const control = useContext(ControlContext);
  const pending = !!requestId && !resolved && !control?.answered.has(requestId) && !!control?.session.pendingApprovals?.some(approval => approval.requestId === requestId);
  // Hub-answerable requests: the docked panel above the composer holds the buttons, the timeline only records state and result.
  if (requestId && (control?.allowed || resolved)) {
    const state = pending ? "pending" : decision ?? "ended";
    const title = pending ? t.approvalDocked : decision ? t.approvalResult[decision] : t.approvalEnded;
    return <article className={`timeline-block approval approval-record approval-record-${state}`}>
      <strong>{pending ? <Icon name="alert" size={14} /> : null}{title}</strong>
      <p>{value}</p>
      {children}
    </article>;
  }
  return <article className="timeline-block approval">
    <strong><Icon name="alert" size={14} /> {control?.allowed ? labels.waiting : text.waiting}</strong>
    <p>{value}</p>
    <ApprovalActions requestId={requestId} />
    {children}
  </article>;
}

type RewindStep =
  | { step: "checking" }
  | { step: "preview" | "rewinding"; files: string[]; result: RewindFilesResult }
  | { step: "done"; files: string[]; result: RewindFilesResult }
  | { step: "message"; message: string; error?: boolean };

/**
 * Restores the files Claude changed with Write/Edit/NotebookEdit to their state before one user prompt.
 * `itemId` is the Claude timeline item id, `${promptUuid}:${suffix}`; the prompt uuid is the checkpoint id.
 */
export function RewindFilesButton({ itemId }: { itemId?: string }) {
  const control = useContext(ControlContext);
  const [state, setState] = useState<RewindStep>();
  const request = useRef<symbol | undefined>(undefined);
  const session = control?.session;
  const userMessageId = itemId?.split(":")[0];
  if (!control || !session || !userMessageId || session.kind !== "claude" || !control.allowed || !control.online || session.stale) return null;
  const busy = session.status === "running" || session.status === "waiting_approval" || session.status === "compacting" || session.terminal?.state === "open";
  if (busy && !state) return null;
  const path = `/api/sessions/${encodeURIComponent(session.sessionId)}/actions`;
  const call = (dryRun: boolean) => controlApi<{ rewind: RewindFilesResult }>(path, { method: "POST", body: JSON.stringify({ action: "rewind", args: { userMessageId, dryRun } }) });
  const close = () => { request.current = undefined; setState(undefined); };
  const preview = async () => {
    const token = request.current = Symbol();
    setState({ step: "checking" });
    try {
      const { rewind } = await call(true);
      if (request.current !== token) return;
      const files = rewind.filesChanged ?? [];
      if (!rewind.canRewind) setState({ step: "message", message: rewind.error?.includes("No file checkpoint") ? t.rewindNoCheckpoint : rewind.error || t.requestFailed, error: !rewind.error?.includes("No file checkpoint") });
      else if (!files.length) setState({ step: "message", message: t.rewindNone });
      else setState({ step: "preview", files, result: rewind });
    } catch (failure) { if (request.current === token) setState({ step: "message", message: errorMessage(failure), error: true }); }
  };
  const rewind = async () => {
    if (state?.step !== "preview") return;
    const token = request.current = Symbol();
    const { files } = state;
    setState({ ...state, step: "rewinding" });
    try {
      const { rewind } = await call(false);
      if (request.current !== token) return;
      setState(rewind.canRewind ? { step: "done", files, result: rewind } : { step: "message", message: rewind.error || t.requestFailed, error: true });
    } catch (failure) { if (request.current === token) setState({ step: "message", message: errorMessage(failure), error: true }); }
  };
  return <>
    <button type="button" className="copy-button rewind-button" aria-label={t.rewindFiles} title={t.rewindFiles} disabled={Boolean(state) || busy} onClick={() => void preview()}>
      <Icon name="refresh" size={13} />
    </button>
    {state ? <RewindDialog state={state} cwd={session.cwd} onClose={close} onConfirm={() => void rewind()} /> : null}
  </>;
}

function RewindDialog({ state, cwd, onClose, onConfirm }: { state: RewindStep; cwd?: string; onClose: () => void; onConfirm: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const working = state.step === "checking" || state.step === "rewinding";
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.showModal();
    return () => { dialog.current?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  const files = "files" in state ? state.files : [];
  return createPortal(<dialog ref={dialog} className="terminal-confirm rewind-dialog" aria-labelledby={title} aria-busy={working}
    onCancel={event => { event.preventDefault(); if (state.step !== "rewinding") onClose(); }} onKeyDown={event => event.stopPropagation()}>
    <h2 id={title}>{t.rewindFiles}</h2>
    {state.step === "checking" ? <p role="status">{t.rewindChecking}</p> : null}
    {state.step === "message" ? <p className={state.error ? "inline-error" : undefined} role="status">{state.message}</p> : null}
    {state.step === "preview" || state.step === "rewinding" ? <>
      <p>{t.rewindSummary.replace("{n}", String(files.length))}</p>
      <ul className="rewind-files mono">{files.map(file => <li key={file} title={file}>{shortenPath(file, { cwd })}</li>)}</ul>
      {state.result.insertions !== undefined || state.result.deletions !== undefined
        ? <p className="rewind-stats mono"><span className="rewind-insertions">+{state.result.insertions ?? 0}</span> <span className="rewind-deletions">−{state.result.deletions ?? 0}</span></p> : null}
      <p className="rewind-caveat">{t.rewindCaveat}</p>
    </> : null}
    {state.step === "done" ? <p role="status">{t.rewindDone.replace("{n}", String(files.length))}{state.result.skippedLinks ? ` ${t.rewindSkipped.replace("{n}", String(state.result.skippedLinks))}` : ""}</p> : null}
    <div className="terminal-confirm-actions">
      {state.step === "preview" || state.step === "rewinding" ? <>
        <button type="button" className="text-button" disabled={state.step === "rewinding"} onClick={onClose}>{t.cancel}</button>
        <button type="button" className="composer-primary" autoFocus disabled={state.step === "rewinding"} onClick={onConfirm}>{state.step === "rewinding" ? t.rewinding : t.rewindConfirm}</button>
      </> : <button type="button" className="text-button" autoFocus onClick={onClose}>{state.step === "checking" ? t.cancel : t.rewindClose}</button>}
    </div>
  </dialog>, document.body);
}

function DockedApproval({ requestId, value, asks }: { requestId: string; value: string; asks: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  const body = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const element = body.current!;
    const measure = () => setLong(element.scrollHeight > parseFloat(getComputedStyle(element).lineHeight) * 2 + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [value]);
  return <article className="control-approval" tabIndex={0}>
    <div className="approval-title"><Icon name="alert" /><p ref={body} className={expanded ? "" : "approval-clamped"}>{asks ? t.questionsTitle : value}</p></div>
    {long && !asks ?<button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? text.collapse : text.more}</button> : null}
    <ApprovalActions requestId={requestId} shortcuts />
  </article>;
}

function QueuedMessage({ job, writable }: { job: Job; writable: boolean }) {
  const [prompt, setPrompt] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const editing = prompt !== undefined;
  const canSave = editing && Boolean(prompt.trim() || job.items?.length);
  useLayoutEffect(() => {
    if (!editing && restoreFocus.current) {
      restoreFocus.current = false;
      editButton.current?.focus();
    }
  }, [editing]);
  const close = () => { restoreFocus.current = true; setPrompt(undefined); setError(""); };
  const change = async (remove: boolean) => {
    if (!writable || inFlight.current || !remove && !canSave) return;
    inFlight.current = true;
    setSaving(true); setError("");
    try {
      if (remove) await unqueueJob(job.id);
      else { await editQueuedJob(job.id, prompt!); close(); }
    } catch (failure) { setError(errorMessage(failure)); }
    finally { inFlight.current = false; setSaving(false); }
  };
  return <li className="queued-message">
    <span className="queued-message-status">{t.queued}</span>
    {editing ? <textarea autoFocus rows={2} aria-label={t.queuedPrompt} value={prompt} readOnly={saving || !writable}
      onChange={event => setPrompt(event.currentTarget.value)} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault(); event.stopPropagation();
          if (!saving) close();
        } else if (sendsPrompt(event)) {
          event.preventDefault(); void change(false);
        }
      }} /> : <span className="queued-message-prompt" title={job.prompt}>{job.prompt}</span>}
    {writable || editing ? <div className="queued-message-actions">
      {editing ? <>
        <button type="button" className="text-button" disabled={!writable || saving || !canSave} onClick={() => void change(false)}>{t.saveQueued}</button>
        <button type="button" className="text-button" disabled={saving} onClick={close}>{t.cancel}</button>
      </> : <>
        <button ref={editButton} type="button" className="text-button" disabled={saving} onClick={() => { setPrompt(job.prompt); setError(""); }}>{t.editQueued}</button>
        <button type="button" className="text-button" disabled={saving} onClick={() => void change(true)}>{t.deleteQueued}</button>
      </>}
    </div> : null}
    {job.items?.length ? <div className="queued-message-items" aria-label={a.attachments}>{job.items.map((item, index) => {
      const token = inputItemToken(item, `${job.id}-${index}`);
      return <span key={token.id} title={"path" in item ? item.path : token.name}>{token.name}</span>;
    })}</div> : null}
    {error ? <div className="inline-error queued-message-error" role="status">{error}</div> : null}
  </li>;
}

export function SessionControlFooter() {
  const control = useContext(ControlContext)!;
  const { session, allowed, online, local } = control;
  const { jobs, sessions, machines, controlError, controlAllowed } = useCatalog();
  const [fork, setFork] = useState<{ sessionId: string; prompt: string; tokens: ComposerToken[]; jobId?: string }>();
  const currentFork = fork?.sessionId === session.sessionId ? fork : undefined;
  const forkJob = jobs.find(job => job.id === currentFork?.jobId);
  const forkActive = Boolean(currentFork && (!forkJob || activeJob(forkJob)));
  const [dismissedJobs, setDismissedJobs] = useState(new Map<string, string>());
  const latestJob = jobs.find(job => job.sessionId === session.sessionId);
  const queued = queuedSessionJobs(jobs, session.sessionId);
  const running = session.status === "running" || jobs.some(job => job.sessionId === session.sessionId && job.state === "running");
  const jobError = latestJob === forkJob ? undefined : sessionJobError(latestJob, dismissedJobs.get(session.sessionId), session.lastPromptAt, session.lastError?.message);
  useEffect(() => {
    if (forkJob?.sessionId && forkJob.sessionId !== session.sessionId && sessions.some(meta => meta.sessionId === forkJob.sessionId)) {
      storeDraft(forkJob.sessionId, loadDraft(session.sessionId));
      storeDraft(session.sessionId, { text: "" });
      location.replace(`#/s/${encodeURIComponent(forkJob.sessionId)}`);
    }
  }, [forkJob, session.sessionId, sessions]);
  const [interrupting, setInterrupting] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const [error, setError] = useState("");
  const interruptRequest = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    setFork(undefined); setInterrupting(false); setInterrupted(false); setError("");
    return () => { interruptRequest.current = undefined; };
  }, [session.sessionId]);
  const pending = session.pendingApprovals?.filter(approval => !control.answered.has(approval.requestId)) ?? [];
  const reason = composerDisabledReason(session, online, { local, allowed: controlAllowed });
  const terminalRunning = session.terminal?.state === "open" && (session.terminal.busy || session.status === "running");
  const canInterrupt = allowed && !terminalRunning && ((session.status === "running" || session.status === "compacting" || session.status === "waiting_approval"));
  const interruptDisabled = !online || session.stale || interrupting || interrupted;
  useEffect(() => { setInterrupted(false); }, [session.status, session.lastPromptAt]);
  const interrupt = async () => {
    if (!canInterrupt || interruptDisabled || interruptRequest.current) return;
    const request = Symbol();
    interruptRequest.current = request; setInterrupting(true); setError("");
    try {
      await controlApi<void>(`/api/sessions/${encodeURIComponent(session.sessionId)}/interrupt`, { method: "POST" });
      if (interruptRequest.current === request) setInterrupted(true);
    } catch (failure) { if (interruptRequest.current === request) setError(errorMessage(failure)); }
    finally { if (interruptRequest.current === request) { interruptRequest.current = undefined; setInterrupting(false); } }
  };
  const shortcut = (key: string) => {
    const decision = ({ y: "accept", a: "accept_session", n: "decline" } as const)[key.toLowerCase() as "y" | "a" | "n"];
    const approval = pending[0];
    if (!allowed || !online || session.stale || !decision || !approval?.options.includes(decision) || approval.questions) return false;
    void control.respond(approval.requestId, decision); return true;
  };
  // A 403 hides write controls while retaining the access error in the app shell.
  if (controlError) return null;
  const willFork = session.kind === "codex" && session.terminal?.holder === "other";
  return <div className="session-control-footer">
    {allowed && pending.length ? <section className="pending-approvals" aria-label={t.pendingApprovals} onKeyDown={event => {
      if (event.target instanceof HTMLInputElement && event.target.type === "text") return;
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.nativeEvent.isComposing && shortcut(event.key)) event.preventDefault();
    }}>{[...pending].sort((a, b) => a.at.localeCompare(b.at)).map(approval => <DockedApproval key={approval.requestId} requestId={approval.requestId} value={approval.text} asks={Boolean(approval.questions)} />)}</section> : null}
    {allowed && session.status === "waiting_approval" && !pending.length ? <div className="control-approval approval-lost" role="status"><Icon name="alert" /><span>{c.approvalLost}</span>
      {canInterrupt ? <button type="button" className="text-button" disabled={interruptDisabled} onClick={() => void interrupt()}>{t.interrupt}</button> : null}</div> : null}
    {local && session.terminal && session.terminal.state !== "closed" ? <div className="terminal-hint" role="status"><Icon name="alert" />
      <span>{terminalRunning ? c.terminalRunning : session.terminal.state === "unknown" ? c.terminalUnknown : `${c.terminalOpen}${session.terminal.pid ? `（${c.terminalPid.replace("{pid}", String(session.terminal.pid))} · ${session.terminal.busy ? c.terminalBusy : c.terminalIdle}）` : ""}`}</span>
    </div> : null}
    {currentFork ? <StartingConversation prompt={currentFork.prompt} job={forkJob} tokens={currentFork.tokens} /> : null}
    {queued.length ? <ul className="queued-messages" aria-label={t.queuedMessages}>
      {queued.map(job => <QueuedMessage key={job.id} job={job} writable={allowed && online && !session.stale} />)}
    </ul> : null}
    <Composer session={session} machine={machines.find(machine => machine.name === session.machine)} kind={session.kind as "codex" | "claude" | "agy"} cwd={session.cwd ?? ""} allowed={allowed}
      disabledReason={reason ?? (forkActive ? t.runningReason : undefined)} editable={allowed} running={running || forkActive} canInterrupt={canInterrupt}
      queuedJobId={queued.at(-1)?.id}
      interruptDisabled={interruptDisabled} onInterrupt={() => void interrupt()} onShortcut={shortcut} jobError={jobError}
      onStarting={(prompt, tokens) => {
        if (latestJob) setDismissedJobs(value => new Map(value).set(session.sessionId, latestJob.id));
        setFork(willFork ? { sessionId: session.sessionId, prompt, tokens } : undefined);
      }}
      onFailed={() => setFork(undefined)} onCreated={job => setFork(value => value && { ...value, jobId: job.id })} />
    {error ? <div className="inline-error composer-error" role="status"><span>{error}</span>
      {canInterrupt ? <button type="button" className="text-button" disabled={interruptDisabled} onClick={() => void interrupt()}>{interrupting ? t.interrupting : t.retryInterrupt}</button> : null}
    </div> : null}
  </div>;
}

export function JobsList() {
  const state = useCatalog();
  const [now, setNow] = useState(Date.now());
  const hasActive = state.jobs.some(activeJob);
  useEffect(() => {
    if (!hasActive) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasActive]);
  return <section className="system-section jobs-panel" aria-labelledby="jobs-heading">
    <div className="system-section-heading"><h2 id="jobs-heading">{t.jobs}</h2><button className="text-button" onClick={() => void refreshJobs()}>{systemText.refresh}</button></div>
    <p className="system-secondary system-note">{t.jobsHint}</p>
    {state.jobsError ? <div className="inline-error" role="status">{state.jobsError}</div> : null}
    {state.jobsLoading ? <p className="system-secondary" role="status">{text.loading}</p> : null}
    {!state.jobsLoading && !state.jobs.length && !state.jobsError ? <p className="system-secondary">{t.noJobs}</p> : null}
    <div className="jobs-list">{state.jobs.map(job => <JobRow key={job.id} job={job} cwd={job.cwd || state.sessions.find(session => session.sessionId === job.sessionId)?.cwd} now={now} allowed={state.controlAllowed} online={state.connection.state === "connected"} />)}</div>
  </section>;
}

function JobRow({ job, cwd, now, allowed, online }: { job: Job; cwd?: string; now: number; allowed: boolean; online: boolean }) {
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const cancel = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setCancelling(true);
    setError("");
    try { recordJob(await controlApi<Job>(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: "POST", body: "{}" })); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { inFlight.current = false; setCancelling(false); }
  };
  return <article className={`job-row job-${job.state}`} data-job={job.id}>
    <div className="job-row-main"><span className="job-state">{t[job.state]}</span><KindIcon kind={job.kind} /><strong>{job.kind}</strong>
      {job.tag ? <span className="job-tag" title={`${t.tag} · ${job.tag}`}>{job.tag}</span> : null}
      <span className="job-duration" title={new Date(job.createdAt).toLocaleString(dateLocale, { hour12: false })}>{t.duration} {duration(job.startedAt || job.createdAt, job.endedAt || new Date(now).toISOString())}</span>
    </div>
    <p className="job-prompt" title={job.prompt}>{job.prompt}</p>
    <div className="job-row-meta mono" title={cwd}>{cwd || text.noDirectory}</div>
    <div className="job-row-actions">
      {job.sessionId ? <a className="text-button" href={`#/s/${encodeURIComponent(job.sessionId)}`}>{t.openSession}</a> : null}
      {activeJob(job) && allowed ? <button type="button" className="text-button" disabled={!online || cancelling} onClick={() => void cancel()}>{cancelling ? t.cancelling : t.cancelJob}</button> : null}
    </div>
    {job.finalText || job.error ? <details className="job-result"><summary>{t.result}<Icon name="chevronRight" /></summary>
      {job.finalText ? <pre>{job.finalText}</pre> : null}{job.error ? <pre className="job-error" aria-label={t.error}>{job.error}</pre> : null}
    </details> : null}
    {error ? <div className="inline-error" role="status">{error}</div> : null}
  </article>;
}
