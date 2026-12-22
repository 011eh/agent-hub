import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useMemo } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { createPortal } from "react-dom";
import type { ApprovalAnswers, ApprovalDecision, ApprovalQuestion, Job, RewindFilesResult, SessionMeta } from "./model";
import { shortenPath } from "./toolPaths";
import { catalog, ControlRequestError, controlApi, createJob, editQueuedJob, recordJob, refreshJobs, sessionCache, unqueueJob, useCatalog, useSession, useSessionFailures } from "./data";
import { activeJob, composerDisabledReason, inputItemToken, loadDraft, queuedSessionJobs, rememberTerminalConsent, sendsPrompt, sessionJobError, staleSessionReason, storeDraft, terminalNeedsConfirmation } from "./controlState";
import type { ComposerToken } from "./controlState";
import { awaitingNativeInputConfirmation, canPromoteInput, canRecallInput, immediateInput, matchSendJob, nativeQueuedInput, pendingUserMessages, restoreSessionSends, type PendingSend } from "./sessionSends";
import { attachmentText as a, composerText as c, controlText as t, dateLocale, labels, systemText, text } from "./strings";
import { CollapseBelow } from "./CollapseBelow";
import { Icon } from "./icons";
import { KindIcon } from "./brandIcons";
import { duration, exactTime, newClientId } from "./utils";
import { Composer, JobRetryNotice, TerminalConfirm } from "./Composer";
import { pendingAsyncQuestion, type AsyncQuestionBlock } from "./timeline";
import { StartingConversation } from "./NewConversation";
import { MachineBadge } from "./MachineBadge";
import { sortAndFilterSystemJobs } from "./systemPresentation";
import { CodexResultsNotice } from "./CodexResultsNotice";

function errorMessage(error: unknown): string {
  if (error instanceof ControlRequestError && error.code === "input_consumed") return t.inputConsumed;
  if (error instanceof ControlRequestError && error.code === "input_not_cancellable") return t.inputNotCancellable;
  return error instanceof Error ? error.message : t.requestFailed;
}

interface SessionApprovals {
  session: SessionMeta;
  allowed: boolean;
  online: boolean;
  answering: Set<string>;
  answered: Set<string>;
  errors: Record<string, string>;
  respond: (requestId: string, decision: ApprovalDecision, answers?: ApprovalAnswers, notes?: ApprovalAnswers) => Promise<void>;
}
const ApprovalContext = createContext<SessionApprovals | undefined>(undefined);

interface SessionControl extends SessionApprovals {
  local: boolean;
  remoteAllowed?: boolean;
  board: boolean;
  sends: PendingSend[];
  setSends: Dispatch<SetStateAction<PendingSend[]>>;
  delivery: ReturnType<typeof pendingUserMessages>;
  asyncQuestion?: Pick<AsyncQuestionBlock, "key" | "questions">;
  asyncDisabledReason?: string;
  respondAsync: SessionControl["respond"];
}
const ControlContext = createContext<SessionControl | undefined>(undefined);

export function useSessionDelivery() {
  return useContext(ControlContext)?.delivery;
}

export function usePendingSessionActions() {
  const control = useContext(ControlContext);
  return useMemo(() => control?.sends.filter(send => send.job.action === "compact").map(send => ({ ...send.job,
    id: send.jobId ?? send.id, clientRequestId: send.id, state: send.queued ? "queued" as const : "running" as const })) ?? [], [control?.sends]);
}

// Optimistic sends live outside React state of the root component: a send updates only the
// session view that renders it, not the whole app including the sidebar.
let pendingSendList: PendingSend[] = [];
// A job can finish before the transcript reaches this tab. Remember only its ID across
// reloads so the jobs snapshot can fill that gap without replaying finished history.
const pendingQueueKey = "hub.pendingQueuedJobs";
function readPendingQueue() {
  try { return new Set<string>(JSON.parse(sessionStorage.getItem(pendingQueueKey) ?? "[]")); }
  catch { return new Set<string>(); }
}
const pendingQueue = readPendingQueue();
const pendingSendListeners = new Set<() => void>();
const setPendingSends: Dispatch<SetStateAction<PendingSend[]>> = action => {
  const next = typeof action === "function" ? action(pendingSendList) : action;
  if (next === pendingSendList) return;
  pendingSendList = next;
  let changed = false;
  for (const { job, jobId, delivered, queued } of next) {
    if (!jobId) continue;
    if (delivered || job.state === "failed" || job.state === "cancelled") {
      if (pendingQueue.delete(jobId)) changed = true;
    } else if (queued && !pendingQueue.has(jobId)) {
      pendingQueue.add(jobId);
      changed = true;
    }
  }
  if (changed) {
    try { sessionStorage.setItem(pendingQueueKey, JSON.stringify([...pendingQueue].slice(-100))); }
    catch { /* Active jobs are still recoverable from the hub. */ }
  }
  for (const listener of pendingSendListeners) listener();
};
const subscribePendingSends = (listener: () => void) => {
  pendingSendListeners.add(listener);
  return () => { pendingSendListeners.delete(listener); };
};
const pendingSendSnapshot = () => pendingSendList;

interface ControlProviderProps {
  session: SessionMeta; allowed: boolean; online: boolean; local: boolean; remoteAllowed?: boolean; children: ReactNode;
  mode?: "conversation" | "board" | "approval";
}

export function SessionControlProvider(props: ControlProviderProps) {
  const { session, allowed, online } = props;
  const inFlight = useRef(new Set<string>());
  const [answering, setAnswering] = useState(new Set<string>());
  const [answered, setAnswered] = useState(new Set<string>());
  const [errors, setErrors] = useState<Record<string, string>>({});
  useLayoutEffect(() => {
    inFlight.current = new Set();
    setAnswering(new Set()); setAnswered(new Set()); setErrors({});
  }, [session.sessionId]);
  const respond: SessionApprovals["respond"] = async (requestId, decision, answers, notes) => {
    const requests = inFlight.current;
    if (!allowed || !online || session.stale || requests.has(requestId) || answered.has(requestId)) return;
    const pending = session.pendingApprovals?.find(approval => approval.requestId === requestId);
    if (!pending?.options.includes(decision)) return;
    if (pending.questions && decision === "accept" && !answers) return;
    requests.add(requestId);
    setAnswering(new Set(requests));
    setErrors(value => ({ ...value, [requestId]: "" }));
    try {
      await controlApi<void>(`/api/sessions/${encodeURIComponent(session.sessionId)}/approvals`, { method: "POST", body: JSON.stringify({ requestId, decision, ...(answers ? { answers } : {}), ...(notes ? { notes } : {}) }) });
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
  // Approval buttons on the grid must not allocate timeline caches or reconcile optimistic sends.
  return <ApprovalContext.Provider value={{ session, allowed, online, answering, answered, errors, respond }}>
    {props.mode === "approval" ? props.children : <DeliveryProvider {...props} inFlight={inFlight}
      setAnswering={setAnswering} setAnswered={setAnswered} setErrors={setErrors} />}
  </ApprovalContext.Provider>;
}

function DeliveryProvider({ session, allowed, online, local, remoteAllowed, mode, children, inFlight, setAnswering, setAnswered, setErrors }: ControlProviderProps & {
  inFlight: { current: Set<string> };
  setAnswering: Dispatch<SetStateAction<Set<string>>>;
  setAnswered: Dispatch<SetStateAction<Set<string>>>;
  setErrors: Dispatch<SetStateAction<Record<string, string>>>;
}) {
  const approvals = useContext(ApprovalContext)!;
  const board = mode === "board";
  const pendingSends = useSyncExternalStore(subscribePendingSends, pendingSendSnapshot);
  const setSends = setPendingSends;
  const { jobs, sessions, controlAllowed } = useCatalog();
  const { timeline } = useSession(useMemo(() => sessionCache(session.sessionId), [session.sessionId]));
  const asyncDisabledReason = composerDisabledReason(session, online, { local, allowed: allowed && controlAllowed, remoteAllowed })
    ?? (session.status === "compacting" || jobs.some(job => job.sessionId === session.sessionId && job.state === "running" && job.retry) ? t.runningReason : undefined)
    ?? ((session.status === "running" || session.pendingAsyncQuestion?.turnActive) && session.terminal?.state === "open" ? c.terminalRunning : undefined);
  const sessionJobs = useMemo(() => jobs.filter(job => job.sessionId === session.sessionId), [jobs, session.sessionId]);
  const sends = useMemo(() => restoreSessionSends(pendingSends.filter(send => send.job.sessionId === session.sessionId), sessionJobs, pendingQueue),
    [pendingSends, session.sessionId, sessionJobs]);
  const delivery = useMemo(() => pendingUserMessages(sends, sessionJobs, timeline.blocks), [sends, sessionJobs, timeline.blocks]);
  useEffect(() => {
    setSends(value => {
      const restored = restoreSessionSends(value, sessionJobs, pendingQueue);
      let changed = restored !== value;
      const next = restored.map(send => {
        const job = matchSendJob(send, jobs) ?? send.job;
        const delivered = send.delivered || send.job.sessionId === session.sessionId && delivery.delivered.has(job.id);
        if (job === send.job && Boolean(delivered) === Boolean(send.delivered)) return send;
        changed = true;
        return { ...send, job, delivered: Boolean(delivered),
          echoUntil: !send.queued && job.state === "completed" && activeJob(send.job) && !delivered ? Date.now() + 250 : send.echoUntil };
      });
      return changed ? next : value;
    });
  }, [jobs, sessionJobs, delivery.delivered, session.sessionId, setSends]);
  useEffect(() => {
    const settling = sends.filter(send => send.echoUntil !== undefined);
    if (!settling.length) return;
    // Completion frames can precede the transcript frame. Preserve the existing row during that handoff.
    const timer = setTimeout(() => setSends(value => value.map(send => send.echoUntil !== undefined && send.echoUntil <= Date.now()
      ? { ...send, echoUntil: undefined } : send)), Math.max(0, Math.min(...settling.map(send => send.echoUntil!)) - Date.now()));
    return () => clearTimeout(timer);
  }, [sends, setSends]);
  const asyncQuestion = useMemo(() => {
    if (!board) return pendingAsyncQuestion(timeline.blocks, delivery.echoes);
    // The board only reads previews. A cached transcript may be missing or from an older turn.
    const questions = session.pendingAsyncQuestion?.questions;
    return questions?.length ? { key: session.pendingAsyncQuestion?.requestId ?? JSON.stringify([session.lastPromptAt, questions]), questions } : undefined;
  }, [board, session.lastPromptAt, session.pendingAsyncQuestion, timeline.blocks, delivery.echoes]);
  const asyncSubmissionIds = useRef(new Map<string, string>());
  const [terminalAnswer, setTerminalAnswer] = useState<{ requestId: string; answers: ApprovalAnswers; notes?: ApprovalAnswers }>();
  const [asyncForkJobId, setAsyncForkJobId] = useState<string>();
  const asyncFork = jobs.find(job => job.id === asyncForkJobId);
  useEffect(() => {
    const nextSessionId = asyncFork?.sessionId;
    if (!nextSessionId || nextSessionId === session.sessionId || !sessions.some(meta => meta.sessionId === nextSessionId)) return;
    setSends(value => value.map(send => send.jobId === asyncForkJobId ? { ...send, job: { ...send.job, sessionId: nextSessionId } } : send));
    location.replace(`#/s/${encodeURIComponent(nextSessionId)}`);
  }, [asyncForkJobId, asyncFork?.sessionId, session.sessionId, sessions, setSends]);
  useLayoutEffect(() => {
    setTerminalAnswer(undefined);
    setAsyncForkJobId(undefined);
  }, [session.sessionId]);
  const respondAsync = async (requestId: string, decision: ApprovalDecision, answers?: ApprovalAnswers, notes?: ApprovalAnswers, confirmed = false) => {
    const requests = inFlight.current;
    if ((decision !== "accept" && decision !== "cancel") || !asyncQuestion || asyncQuestion.key !== requestId || asyncDisabledReason || requests.has(requestId) || approvals.answered.has(requestId)) return;
    if (decision === "accept" && (!answers || !asyncQuestion.questions.every(question => answers[question.question]?.trim()))) return;
    if (decision === "cancel" && (session.status === "running" || session.status === "compacting" || session.pendingAsyncQuestion?.turnActive === true)) return;
    if (decision === "accept" && !confirmed && terminalNeedsConfirmation(session)) {
      setTerminalAnswer({ requestId, answers: answers!, notes });
      return;
    }
    requests.add(requestId);
    setAnswering(new Set(requests));
    setErrors(value => ({ ...value, [requestId]: "" }));
    try {
      if (decision === "cancel") {
        await controlApi<void>(`/api/sessions/${encodeURIComponent(session.sessionId)}/approvals`, { method: "POST", body: JSON.stringify({ requestId, decision }) });
      } else {
        const prompt = asyncQuestion.questions.map(question => [question.question, answers![question.question], notes?.[question.question]].filter(Boolean).join("\n")).join("\n\n");
        const submissionKey = `${session.sessionId}\n${requestId}\n${prompt}`;
        const previousSubmission = asyncSubmissionIds.current.get(submissionKey);
        const submissionId = previousSubmission ?? newClientId();
        asyncSubmissionIds.current.set(submissionKey, submissionId);
        const optimistic: Job = { id: submissionId, sessionId: session.sessionId, kind: session.kind as Job["kind"], state: "queued", prompt, attempts: 0, createdAt: new Date().toISOString() };
        setSends(value => value.some(send => send.id === submissionId) ? value : [...value, { id: submissionId, job: optimistic, baseSeq: timeline.lastSeq,
          baseMessageKeys: timeline.blocks.filter(block => block.k === "msg" && block.role === "user").map(block => block.key), queued: false, tokens: [] }]);
        try {
          if (session.status === "running" || session.pendingAsyncQuestion?.turnActive) {
            await controlApi<void>(`/api/sessions/${encodeURIComponent(session.sessionId)}/steer`, { method: "POST", body: JSON.stringify({ prompt }) });
          } else {
            const prior = previousSubmission ? (await controlApi<Job[]>("/api/jobs?limit=100")).find(job => job.clientRequestId === submissionId && job.sessionId === session.sessionId) : undefined;
            const job = prior ?? await createJob({ sessionId: session.sessionId, prompt, clientRequestId: submissionId, ...(confirmed || session.terminal?.state === "open" ? { confirmTerminal: true } : {}) });
            if (prior) recordJob(prior);
            setSends(value => value.map(send => send.id === submissionId ? { ...send, jobId: job.id, job: matchSendJob({ ...send, jobId: job.id }, catalog.value.jobs) ?? job } : send));
            if (session.kind === "codex" && session.terminal?.holder === "other") setAsyncForkJobId(job.id);
          }
        } catch (reason) {
          setSends(value => value.filter(send => send.id !== submissionId));
          throw reason;
        }
      }
      if (inFlight.current === requests) setAnswered(value => new Set([...value, requestId]));
      questionDrafts.delete(questionDraftKey(session.sessionId, requestId));
    } catch (reason) {
      if (inFlight.current === requests) setErrors(value => ({ ...value, [requestId]: errorMessage(reason) }));
    } finally {
      requests.delete(requestId);
      if (inFlight.current === requests) setAnswering(new Set(requests));
    }
  };
  return <ControlContext.Provider value={{ ...approvals, board, local, remoteAllowed, asyncQuestion, asyncDisabledReason, respondAsync, sends, setSends, delivery }}>
    {children}
    {terminalAnswer && terminalAnswer.requestId === asyncQuestion?.key && !asyncDisabledReason ? <TerminalConfirm fork={session.kind === "codex" && session.terminal?.holder === "other"} onCancel={() => setTerminalAnswer(undefined)} onConfirm={remember => {
      if (remember) rememberTerminalConsent(session.sessionId);
      const answer = terminalAnswer;
      setTerminalAnswer(undefined);
      void respondAsync(answer.requestId, "accept", answer.answers, answer.notes, true);
    }} /> : null}
  </ControlContext.Provider>;
}

export function ApprovalActions({ requestId, shortcuts = false, blockAccept = false, trailing }: { requestId?: string; shortcuts?: boolean; blockAccept?: boolean; trailing?: ReactNode }) {
  const control = useContext(ApprovalContext);
  const pending = control?.session.pendingApprovals?.find(approval => approval.requestId === requestId);
  if (!control?.allowed || !pending || control.answered.has(pending.requestId)) return null;
  if (pending.questions) return <QuestionForm requestId={pending.requestId} questions={pending.questions} options={pending.options} />;
  return <div className="approval-footer">
    <div className="approval-actions" role="group" aria-label={t.approvalRequest}>
      {pending.options.map(decision => <button key={decision} type="button" className={`approval-action approval-${decision}`}
        disabled={!control.online || control.session.stale || control.answering.has(pending.requestId) || blockAccept && (decision === "accept" || decision === "accept_session")}
        onClick={() => void control.respond(pending.requestId, decision)}>{t[decision]}{shortcuts && decision !== "cancel" ? <kbd>{decision === "accept" ? "Y" : decision === "accept_session" ? "A" : "N"}</kbd> : null}</button>)}
      {trailing}
    </div>
    {control.errors[pending.requestId] ? <div className="inline-error" role="status">{control.errors[pending.requestId]}</div> : null}
  </div>;
}

interface QuestionChoice { labels: string[]; other: string; notes?: string }

/** Unsent question answers by session and request, so switching conversations keeps them until the page reloads. */
const questionDrafts = new Map<string, Record<number, QuestionChoice>>();
const questionDraftKey = (sessionId: string, requestId: string) => `${sessionId}\n${requestId}`;

/** Answer of one question: chosen labels plus free text, joined like Claude's own prompt does. */
function questionAnswer(choice: QuestionChoice | undefined): string {
  return [...(choice?.labels ?? []), choice?.other.trim() ?? ""].filter(Boolean).join(", ");
}

function QuestionForm({ requestId, questions, options, onRespond, disabledReason, cancelLabel, autoFocus = false }: {
  requestId: string; questions: ApprovalQuestion[]; options: ApprovalDecision[]; onRespond?: SessionControl["respond"]; disabledReason?: string; cancelLabel?: string; autoFocus?: boolean;
}) {
  const control = useContext(ApprovalContext)!;
  const key = questionDraftKey(control.session.sessionId, requestId);
  const [draft, setDraft] = useState<{ key: string; choices: Record<number, QuestionChoice> }>(() => ({ key, choices: questionDrafts.get(key) ?? (onRespond ? Object.fromEntries(questions.flatMap((question, index) =>
    question.options[0] ? [[index, { labels: [question.options[0].label], other: "" }]] : [])) : {}) }));
  const choices = draft.key === key ? draft.choices : questionDrafts.get(key) ?? {};
  const disabled = !control.online || control.session.stale || control.answering.has(requestId) || Boolean(disabledReason);
  const respond = onRespond ?? control.respond;
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!autoFocus || disabled) return;
    const frame = requestAnimationFrame(() => {
      if (!form.current?.contains(document.activeElement)) form.current?.querySelector<HTMLInputElement>("input:checked, input")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [autoFocus, disabled, requestId]);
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
    const notes = Object.fromEntries(questions.flatMap((question, index) => choices[index]?.notes?.trim() ? [[question.question, choices[index].notes!.trim()]] : []));
    void respond(requestId, "accept", Object.fromEntries(questions.map((question, index) => [question.question, questionAnswer(choices[index])])), Object.keys(notes).length ? notes : undefined);
  };
  return <form ref={form} className="approval-questions" onSubmit={event => { event.preventDefault(); submit(); }} onKeyDown={event => {
    if (event.key === "Enter" && event.target instanceof HTMLInputElement && !event.nativeEvent.isComposing && !event.repeat) { event.preventDefault(); submit(); }
  }}>
    {questions.map((question, index) => {
      const choice = choices[index];
      return <fieldset key={`${index}:${question.question}`} className="approval-question" disabled={disabled}>
        <legend>{question.header ? <span className="approval-question-header">{question.header}</span> : null}{question.question}</legend>
        {question.options.map(option => <label key={option.label} className="approval-option">
          <input type={question.multiSelect ? "checkbox" : "radio"} name={`${requestId}-${index}`} checked={choice?.labels.includes(option.label) ?? false}
            onChange={event => {
              const checked = event.currentTarget.checked;
              update(index, value => ({
                ...value,
                labels: question.multiSelect ? checked ? [...value.labels, option.label] : value.labels.filter(label => label !== option.label) : [option.label],
                other: question.multiSelect ? value.other : "",
              }));
            }} />
          <span><strong>{option.label}</strong>{option.description ? <small>{option.description}</small> : null}</span>
        </label>)}
        <input type="text" className="approval-other" placeholder={t.otherAnswer} value={choice?.other ?? ""}
          onChange={event => { const other = event.currentTarget.value; update(index, value => ({ ...value, labels: question.multiSelect || !other ? value.labels : [], other })); }} />
        <input type="text" className="approval-notes" aria-label={`${question.question} · ${t.questionNotes}`} placeholder={t.questionNotesPlaceholder} value={choice?.notes ?? ""}
          onChange={event => { const notes = event.currentTarget.value; update(index, value => ({ ...value, notes })); }} />
      </fieldset>;
    })}
    <div className="approval-footer">
      <div className="approval-actions" role="group" aria-label={t.approvalRequest}>
        <button type="submit" className="approval-action approval-accept" disabled={disabled || !complete}>{t.submitAnswers}</button>
        {options.filter(decision => decision === "decline" || decision === "cancel").map(decision => <button key={decision} type="button" className={`approval-action approval-${decision}`} disabled={disabled}
          onClick={() => void respond(requestId, decision)}>{decision === "decline" ? t.skipQuestions : cancelLabel ?? t[decision]}</button>)}
      </div>
      {control.errors[requestId] ? <div className="inline-error" role="status">{control.errors[requestId]}</div> : null}
      {disabledReason ? <p role="status">{disabledReason}</p> : null}
    </div>
  </form>;
}

export function ApprovalRequest({ requestId, value, details, readOnly, resolved, decision, answers, notes, questions, asynchronous, children }: { requestId?: string; value: string; details?: string; readOnly?: boolean; resolved?: boolean; decision?: ApprovalDecision; answers?: ApprovalAnswers; notes?: ApprovalAnswers; questions?: ApprovalQuestion[]; asynchronous?: boolean; children?: ReactNode }) {
  const control = useContext(ControlContext);
  const pending = !!requestId && !resolved && !control?.answered.has(requestId) && (asynchronous ? control?.asyncQuestion?.key === requestId : !!control?.session.pendingApprovals?.some(approval => approval.requestId === requestId));
  // Hub-answerable requests: the docked panel above the composer holds the buttons, the timeline only records state and result.
  if (requestId && !readOnly && (control?.allowed || resolved || asynchronous)) {
    const state = pending ? "pending" : decision ?? "ended";
    const asking = Boolean(questions?.length || Object.keys(answers ?? {}).length);
    const title = asking ? pending ? t.questionPending : Object.values(answers ?? {}).some(Boolean) || Object.values(notes ?? {}).some(Boolean) ? t.questionAnswered
      : decision === "cancel" ? t.questionCancelled : decision === "decline" ? t.questionDeclined : t.questionEnded
      : pending ? t.approvalDocked : decision ? t.approvalResult[decision] : t.approvalEnded;
    const questionTexts = [...new Set([...(questions?.map(question => question.question) ?? []), ...Object.keys(answers ?? {}), ...Object.keys(notes ?? {})])];
    return <article className={`timeline-block approval approval-record approval-record-${state}`}>
      <div className="approval-heading"><strong>{pending ? <Icon name="alert" size={14} /> : null}{title}</strong>{children}</div>
      {questionTexts.length ? questionTexts.map(question => <div key={question} className="approval-answer">
        <p>{question}</p>
        {answers?.[question] ? <p><span className="approval-answer-label">{t.approvalAnswer}</span> {answers[question]}</p> : null}
        {notes?.[question] ? <p><span className="approval-answer-label">{t.questionNotes}</span> {notes[question]}</p> : null}
        {resolved && decision === "accept" && !answers?.[question] && !notes?.[question] ? <p>{t.questionUnanswered}</p> : null}
      </div>) : <p>{value}</p>}
      {details ? <details className="approval-details"><summary>{text.more}<Icon name="chevronRight" size={13} /></summary><pre>{details}</pre><CollapseBelow /></details> : null}
    </article>;
  }
  return <article className="timeline-block approval">
    <div className="approval-heading"><strong><Icon name="alert" size={14} /> {resolved ? t.approvalEnded : readOnly ? text.waiting : control?.allowed ? labels.waiting : text.waiting}</strong>{children}</div>
    <p>{value}</p>
    {details ? <details className="approval-details"><summary>{text.more}<Icon name="chevronRight" size={13} /></summary><pre>{details}</pre><CollapseBelow /></details> : null}
    {!readOnly ? <ApprovalActions requestId={requestId} /> : null}
  </article>;
}

type RewindStep =
  | { step: "checking" }
  | { step: "preview" | "rewinding"; files: string[]; result: RewindFilesResult }
  | { step: "done"; files: string[]; result: RewindFilesResult }
  | { step: "message"; message: string; error?: boolean };

/**
 * Creates a conversation fork before one user prompt and restores available Claude file checkpoints.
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
  const call = (dryRun: boolean) => controlApi<{ sessionId?: string; rewind: RewindFilesResult }>(path, { method: "POST", body: JSON.stringify({ action: "rewind", args: { userMessageId, dryRun } }) });
  const close = () => { request.current = undefined; setState(undefined); };
  const preview = async () => {
    const token = request.current = Symbol();
    setState({ step: "checking" });
    try {
      const { rewind } = await call(true);
      if (request.current !== token) return;
      const files = rewind.filesChanged ?? [];
      if (!rewind.canRewind) setState({ step: "message", message: rewind.error || t.requestFailed, error: true });
      else setState({ step: "preview", files, result: rewind });
    } catch (failure) { if (request.current === token) setState({ step: "message", message: errorMessage(failure), error: true }); }
  };
  const rewind = async () => {
    if (state?.step !== "preview") return;
    const token = request.current = Symbol();
    const { files } = state;
    setState({ ...state, step: "rewinding" });
    try {
      const { rewind, sessionId } = await call(false);
      if (request.current !== token) return;
      if (sessionId) {
        storeDraft(sessionId, { text: rewind.draft ?? "" });
        location.hash = `#/s/${encodeURIComponent(sessionId)}`;
      }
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
      <p>{files.length ? t.rewindSummary.replace("{n}", String(files.length)) : t.rewindConversationSummary}</p>
      {files.length ? <ul className="rewind-files mono">{files.map(file => <li key={file} title={file}>{shortenPath(file, { cwd })}</li>)}</ul> : null}
      {state.result.insertions !== undefined || state.result.deletions !== undefined
        ? <p className="rewind-stats mono"><span className="rewind-insertions">+{state.result.insertions ?? 0}</span> <span className="rewind-deletions">−{state.result.deletions ?? 0}</span></p> : null}
      <p className="rewind-caveat">{t.rewindCaveat}</p>
    </> : null}
    {state.step === "done" ? <p role="status">{t.rewindDone}{files.length ? ` ${t.rewindFilesDone.replace("{n}", String(files.length))}` : ""}{state.result.skippedLinks ? ` ${t.rewindSkipped.replace("{n}", String(state.result.skippedLinks))}` : ""}</p> : null}
    <div className="terminal-confirm-actions">
      {state.step === "preview" || state.step === "rewinding" ? <>
        <button type="button" className="text-button" disabled={state.step === "rewinding"} onClick={onClose}>{t.cancel}</button>
        <button type="button" className="composer-primary" autoFocus disabled={state.step === "rewinding"} onClick={onConfirm}>{state.step === "rewinding" ? t.rewinding : t.rewindConfirm}</button>
      </> : <button type="button" className="text-button" autoFocus onClick={onClose}>{state.step === "checking" ? t.cancel : t.rewindClose}</button>}
    </div>
  </dialog>, document.body);
}

function DockedApproval({ requestId, value, details, asks }: { requestId: string; value: string; details?: string; asks: boolean }) {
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
  const card = useRef<HTMLElement>(null);
  // While expanded, Collapse sits in the sticky footer with the decisions. Questions keep it above their form.
  const toggle = expanded && !asks ? null : <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? text.collapse : text.more}</button>;
  const collapse = expanded && !asks ? <button type="button" className="text-button approval-collapse" aria-expanded onClick={() => { setExpanded(false); card.current?.focus({ preventScroll: true }); }}>{text.collapse}</button> : null;
  return <article ref={card} className="control-approval" tabIndex={0}>
    <div className="approval-title"><Icon name="alert" /><p ref={body} className={expanded ? "" : "approval-clamped"}>{asks ? t.questionsTitle : value}</p></div>
    {details ? <>
      {toggle}
      {expanded ? <pre className="approval-details-content">{details}</pre> : null}
    </> : long && !asks ? toggle : null}
    <ApprovalActions requestId={requestId} shortcuts trailing={collapse} />
  </article>;
}

export function QueuedMessages({ onSendNow, sendNowDisabled }: { onSendNow?: () => void; sendNowDisabled?: boolean }) {
  const control = useContext(ControlContext);
  const { jobs, machines, controlAllowed, controlError } = useCatalog();
  const rows = control?.delivery.queued ?? [];
  const list = useRef<HTMLUListElement>(null);
  const previousVisible = useRef(false);
  const lastHeight = useRef(0);
  const exitFrame = useRef<number | undefined>(undefined);
  const exitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [exitHeight, setExitHeight] = useState<number>();
  const visible = Boolean(control && rows.length && !controlError);
  useLayoutEffect(() => {
    if (visible) {
      if (exitFrame.current) cancelAnimationFrame(exitFrame.current);
      if (exitTimer.current) clearTimeout(exitTimer.current);
      previousVisible.current = true;
      lastHeight.current = list.current?.getBoundingClientRect().height ?? lastHeight.current;
      setExitHeight(undefined);
    } else if (previousVisible.current) {
      previousVisible.current = false;
      setExitHeight(lastHeight.current);
      exitFrame.current = requestAnimationFrame(() => setExitHeight(0));
      exitTimer.current = setTimeout(() => setExitHeight(undefined), 160);
    }
  }, [rows, visible]);
  useEffect(() => () => {
      if (exitFrame.current) cancelAnimationFrame(exitFrame.current);
      if (exitTimer.current) clearTimeout(exitTimer.current);
  }, []);
  if (!control) return null;
  const { session, allowed, local, online } = control;
  const machine = machines.find(machine => machine.name === session.machine);
  const retryAccess = controlAllowed && (local || machine?.online && machine.controlAllowed !== false) &&
    jobs.some(job => job.sessionId === session.sessionId && job.state === "running" && job.retry);
  const writable = online && (retryAccess || allowed && !session.stale);
  return <ul ref={list} className={`queued-messages${!visible && exitHeight !== undefined ? " queued-messages-exiting" : ""}`}
    aria-label={visible ? t.queuedMessages : undefined} aria-hidden={!visible}
    onTransitionEnd={event => {
      if (event.target !== event.currentTarget || event.propertyName !== "height" || exitHeight !== 0) return;
      if (exitTimer.current) clearTimeout(exitTimer.current);
      setExitHeight(undefined);
    }}
    style={!visible && exitHeight !== undefined ? { height: exitHeight } : undefined}>
    {visible ? rows.map(({ key, job, optimistic }, index) =>
      <QueuedMessage key={key} job={job} writable={!optimistic && writable}
        // The send-queued endpoint promotes the head of the queue, so only the first message offers it.
        onSendNow={index === 0 && !optimistic ? onSendNow : undefined} sendNowDisabled={sendNowDisabled} />)
      : exitHeight !== undefined ? <li className="queued-message-exit" aria-hidden="true" /> : null}
  </ul>;
}

function QueuedMessage({ job, writable, onSendNow, sendNowDisabled }: { job: Job; writable: boolean; onSendNow?: () => void; sendNowDisabled?: boolean }) {
  const [prompt, setPrompt] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const forwarded = Boolean(job.forwardedInput || job.nativeAdmission);
  const editing = prompt !== undefined && !forwarded;
  const canRemove = canRecallInput(job);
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
    <span className="queued-message-status">{awaitingNativeInputConfirmation(job) ? t.nativeInputUnconfirmed : nativeQueuedInput(job) ? t.nativeQueuedInput : forwarded ? t.forwardedInput : t.queued}</span>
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
    {writable && canRemove || editing ? <div className="queued-message-actions">
      {editing ? <>
        <button type="button" className="text-button" disabled={!writable || saving || !canSave} onClick={() => void change(false)}>{t.saveQueued}</button>
        <button type="button" className="text-button" disabled={saving} onClick={close}>{t.cancel}</button>
      </> : <>
        {onSendNow && !awaitingNativeInputConfirmation(job) ? <button type="button" className="text-button" title={t.sendNowHint}
          disabled={saving || sendNowDisabled} onClick={onSendNow}>{t.sendNow}</button> : null}
        {!forwarded ? <button ref={editButton} type="button" className="text-button" disabled={saving} onClick={() => { setPrompt(job.prompt); setError(""); }}>{t.editQueued}</button> : null}
        <button type="button" className="text-button" disabled={saving} onClick={() => void change(true)}>{t.deleteQueued}</button>
      </>}
    </div> : null}
    {job.items?.length ? <div className="queued-message-items" aria-label={a.attachments}>{job.items.map((item, index) => {
      const token = inputItemToken(item, `${job.id}-${index}`);
      return <span key={token.id} title={"path" in item ? item.path : token.name}>{token.name}</span>;
    })}</div> : null}
    {forwarded && job.kind === "codex" && !canRemove ? <div className="queued-message-error" role="status">{t.inputNotCancellable}</div> : null}
    {error ? <div className="inline-error queued-message-error" role="status">{error}</div> : null}
  </li>;
}

function TerminalHint({ session }: { session: SessionMeta }) {
  const { terminal } = session;
  // A busy terminal blocks input, so the composer shows that notice inside its box.
  if (!terminal || terminal.state === "closed" || terminal.state === "open" && terminal.busy) return null;
  const source = terminal.codexSource;
  const interactive = terminal.holder !== "other" || source === "cli";
  const pid = terminal.pid ? c.terminalPid.replace("{pid}", String(terminal.pid)) : undefined;
  let message: string;
  if (terminal.state === "unknown") message = session.kind === "codex" ? c.codexLockUnknown : c.terminalUnknown;
  else if (source === "subagent") message = c.codexSubagentOpen;
  else if (source === "exec") message = c.codexExecOpen;
  else if (!interactive) message = pid ? `${c.codexOtherOpen}（${pid}）` : c.codexOtherOpen;
  else if (session.status === "running") message = c.terminalRunning;
  else message = pid ? `${c.terminalOpen}（${pid} · ${c.terminalIdle}）` : c.terminalOpen;
  return <div className="terminal-hint" role="status"><Icon name="alert" />
    <span>{message}{source === "subagent" && session.parentSessionId ? <> <a href={`#/s/${encodeURIComponent(session.parentSessionId)}`}>{c.codexParentSession}</a></> : null}</span>
  </div>;
}

export function SessionControlFooter() {
  const control = useContext(ControlContext)!;
  const { session, allowed, online, local } = control;
  const { jobs, sessions, machines, controlError, controlAllowed } = useCatalog();
  const [fork, setFork] = useState<{ sessionId: string; prompt: string; tokens: ComposerToken[]; jobId?: string }>();
  const currentFork = fork?.sessionId === session.sessionId ? fork : undefined;
  const forkJob = jobs.find(job => job.id === currentFork?.jobId);
  const forkActive = Boolean(currentFork && (!forkJob || activeJob(forkJob)));
  const sessionData = useSession(useMemo(() => sessionCache(session.sessionId), [session.sessionId]));
  const delivered = control.delivery.delivered;
  const matched = new Map(control.sends.map(send => [(matchSendJob(send, jobs) ?? send.job).id, send]));
  const queued = queuedSessionJobs(jobs, session.sessionId).filter(job => !delivered.has(job.id) && !immediateInput(job, matched.get(job.id)));
  const recallable = control.delivery.queued.findLast(({ job, optimistic }) => !optimistic && canRecallInput(job));
  const [dismissedJobs, setDismissedJobs] = useState(new Map<string, string>());
  const latestJob = jobs.find(job => job.sessionId === session.sessionId);
  const retryJob = jobs.find(job => job.sessionId === session.sessionId && job.state === "running" && job.retry);
  const running = session.status === "running" || jobs.some(job => job.sessionId === session.sessionId && job.state === "running");
  const failures = useSessionFailures(session);
  const jobError = retryJob || latestJob === forkJob ? undefined : sessionJobError(latestJob, dismissedJobs.get(session.sessionId), session, failures);
  useEffect(() => {
    if (forkJob?.sessionId && forkJob.sessionId !== session.sessionId && sessions.some(meta => meta.sessionId === forkJob.sessionId)) {
      storeDraft(forkJob.sessionId, loadDraft(session.sessionId));
      storeDraft(session.sessionId, { text: "" });
      location.replace(`#/s/${encodeURIComponent(forkJob.sessionId)}`);
    }
  }, [forkJob, session.sessionId, sessions]);
  const [interrupting, setInterrupting] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const [error, setError] = useState<{ message: string; sendQueued: boolean }>();
  const interruptRequest = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    setFork(undefined); setInterrupting(false); setInterrupted(false); setError(undefined);
    return () => { interruptRequest.current = undefined; };
  }, [session.sessionId]);
  const pending = session.pendingApprovals?.filter(approval => !control.answered.has(approval.requestId)) ?? [];
  const readOnlyApproval = sessionData.timeline.blocks.some(block => block.k === "approval" && block.readOnly && !block.resolved);
  const asyncQuestion = control.asyncQuestion && !control.answered.has(control.asyncQuestion.key) ? control.asyncQuestion : undefined;
  const machine = machines.find(machine => machine.name === session.machine);
  const retryAccess = Boolean(retryJob && online && controlAllowed && (local || machine?.online === true && machine.controlAllowed !== false));
  const composerAllowed = allowed || retryAccess;
  const reason = composerDisabledReason(session, online, { local, allowed: controlAllowed, remoteAllowed: control.remoteAllowed, retrying: retryAccess });
  const terminalRunning = session.terminal?.state === "open" && (session.terminal.busy || session.status === "running");
  const canInterrupt = retryJob ? retryAccess : allowed && !terminalRunning && (session.status === "running" || session.status === "compacting" || session.status === "waiting_approval" && session.pendingAsyncQuestion?.turnActive !== false);
  const interruptDisabled = !online || (session.stale && !retryAccess) || interrupting || interrupted;
  useEffect(() => { setInterrupted(false); }, [session.status, session.lastPromptAt, retryJob?.retry?.nextRetryAt]);
  const hasNativeQueue = jobs.some(job => job.sessionId === session.sessionId && !immediateInput(job, matched.get(job.id)) && canPromoteInput(job, delivered));
  const canSendQueued = composerAllowed && (queued.length > 0 || hasNativeQueue) && !reason && !terminalRunning && !forkActive;
  const interrupt = async (sendQueued = false) => {
    const currentJobs = catalog.value.jobs.filter(job => job.sessionId === session.sessionId);
    const currentNativeQueue = currentJobs.filter(job => !immediateInput(job, matched.get(job.id)) && canPromoteInput(job, delivered))
      .sort((left, right) => (left.queueOrder ?? 0) - (right.queueOrder ?? 0) || left.createdAt.localeCompare(right.createdAt));
    const currentQueued = queuedSessionJobs(currentJobs, session.sessionId).filter(job => !delivered.has(job.id) && !immediateInput(job, matched.get(job.id)));
    const queueAllowed = composerAllowed && catalog.value.controlAllowed && !reason && !terminalRunning && !forkActive &&
      (currentQueued.length > 0 || currentNativeQueue.length > 0);
    if (!(sendQueued ? queueAllowed : canInterrupt) || interruptDisabled || interruptRequest.current) return;
    const request = Symbol();
    const path = `/api/sessions/${encodeURIComponent(session.sessionId)}`;
    const queuedId = currentQueued.at(-1)?.id;
    let stopped = !sendQueued;
    let promoted = false;
    interruptRequest.current = request; setInterrupting(true); setError(undefined);
    const promoting = sendQueued ? session.kind === "codex" ? (currentNativeQueue.length ? currentNativeQueue : currentQueued).slice(0, 1)
      : [...currentNativeQueue, ...currentQueued] : [];
    const previousSends = new Map<string, PendingSend | undefined>();
    control.setSends(value => {
      const next = [...value];
      for (const job of promoting) {
        const index = next.findIndex(send => matchSendJob(send, [job]));
        const previous = next[index];
        const id = previous?.id ?? job.clientRequestId ?? job.id;
        previousSends.set(id, previous);
        const send: PendingSend = { ...(previous ?? { id, job, jobId: job.id, tokens: [],
          baseSeq: sessionData.timeline.lastSeq,
          baseMessageKeys: sessionData.timeline.blocks.filter(block => block.k === "msg" && block.role === "user").map(block => block.key) }),
          queued: false, immediate: true };
        if (index < 0) next.push(send);
        else next[index] = send;
      }
      return promoting.length ? next : value;
    });
    try {
      try {
        await controlApi<void>(`${path}/${sendQueued ? "send-queued" : "interrupt"}`, { method: "POST" });
      } catch (failure) {
        const nativeQueue = catalog.value.jobs.some(job => job.sessionId === session.sessionId && canPromoteInput(job, delivered));
        if (!sendQueued || nativeQueue || !queuedId || !canInterrupt || !(failure instanceof ControlRequestError && failure.status === 405)) throw failure;
        const job = await controlApi<Job>(`/api/jobs/${encodeURIComponent(queuedId)}`);
        const current = catalog.value.sessions.find(meta => meta.sessionId === session.sessionId);
        if (interruptRequest.current !== request || job.state !== "queued" || job.sessionId !== session.sessionId ||
          current?.status !== session.status || current.lastPromptAt !== session.lastPromptAt || current.stale || current.terminal?.state === "open") return;
        await controlApi<void>(`${path}/interrupt`, { method: "POST" });
        stopped = true;
      }
      promoted = true;
      if (interruptRequest.current === request && stopped) setInterrupted(true);
    } catch (failure) {
      if (interruptRequest.current === request) setError({ message: errorMessage(failure), sendQueued });
    } finally {
      if (previousSends.size) control.setSends(value => value.flatMap(send => {
        if (!previousSends.has(send.id)) return [send];
        const current = matchSendJob(send, catalog.value.jobs) ?? send.job;
        if (promoted && current.state !== "queued") return [send];
        const previous = previousSends.get(send.id);
        return previous ? [{ ...send, queued: previous.queued, immediate: previous.immediate }] : [];
      }));
      if (interruptRequest.current === request) { interruptRequest.current = undefined; setInterrupting(false); }
    }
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
    {allowed && asyncQuestion ? <section className="pending-approvals" aria-label={t.questionsTitle}>
      <article className="control-approval">
        <div className="approval-title"><Icon name="alert" /><p>{t.questionsTitle}</p></div>
        <QuestionForm key={asyncQuestion.key} requestId={asyncQuestion.key} questions={asyncQuestion.questions} options={session.status !== "running" && session.status !== "compacting" && session.pendingAsyncQuestion?.turnActive !== true ? ["cancel"] : []} onRespond={control.respondAsync} disabledReason={control.asyncDisabledReason} cancelLabel={t.cancelQuestion} autoFocus={!control.board} />
      </article>
    </section> : null}
    {!control.board && allowed && !retryJob && pending.length ? <section className="pending-approvals" aria-label={t.pendingApprovals} onKeyDown={event => {
      if (event.target instanceof HTMLInputElement && event.target.type === "text") return;
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.nativeEvent.isComposing && shortcut(event.key)) event.preventDefault();
    }}>{[...pending].sort((a, b) => a.at.localeCompare(b.at)).map(approval => <DockedApproval key={approval.requestId} requestId={approval.requestId} value={approval.text} details={approval.details} asks={Boolean(approval.questions)} />)}</section> : null}
    {!control.board && allowed && !retryJob && session.status === "waiting_approval" && !pending.length && !session.pendingAsyncQuestion && !control.asyncQuestion && !readOnlyApproval ? <div className="control-approval approval-lost" role="status"><Icon name="alert" /><span>{c.approvalLost}</span>
      {canInterrupt ? <button type="button" className="text-button" disabled={interruptDisabled} onClick={() => void interrupt()}>{t.interrupt}</button> : null}</div> : null}
    {local || session.terminal?.state === "open" ? <TerminalHint session={session} /> : null}
    {currentFork ? <StartingConversation prompt={currentFork.prompt} job={forkJob} tokens={currentFork.tokens} /> : null}
    <QueuedMessages onSendNow={canSendQueued ? () => void interrupt(true) : undefined} sendNowDisabled={interruptDisabled} />
    {retryJob?.retry ? <JobRetryNotice key={retryJob.retry.nextRetryAt} id={retryJob.id} retry={retryJob.retry} writable={retryAccess && !terminalRunning} /> : null}
    {forkJob?.retry && !retryJob ? <JobRetryNotice key={forkJob.retry.nextRetryAt} id={forkJob.id} retry={forkJob.retry} writable={online && controlAllowed} showStop /> : null}
    <CodexResultsNotice key={session.sessionId} session={session}
      continueDisabledReason={reason ?? (forkActive ? t.runningReason : undefined)}
      dismissDisabledReason={!controlAllowed ? t.denied : !local && control.remoteAllowed === false ? c.remoteReason : !online ? t.disconnected : session.stale ? staleSessionReason(session) : undefined} />
    <Composer session={session} machine={machine} kind={session.kind as "codex" | "claude" | "agy"} cwd={session.cwd ?? ""} allowed={composerAllowed}
      disabledReason={reason ?? (forkActive ? t.runningReason : undefined)} running={running || forkActive} canInterrupt={canInterrupt}
      queuedJobId={recallable?.job.id}
      canSendQueued={canSendQueued} onSendQueued={() => void interrupt(true)}
      interruptDisabled={interruptDisabled} onInterrupt={() => void interrupt()} onShortcut={control.board ? undefined : shortcut} jobError={jobError}
      resendJob={jobError && latestJob?.attempts === 0 && !latestJob.startedAt && !latestJob.mergedInto && !latestJob.action ? latestJob : undefined}
      onDismissJobError={() => { if (latestJob) setDismissedJobs(value => new Map(value).set(session.sessionId, latestJob.id)); }}
      operationError={error && error.message !== controlError ? { message: error.message, onDismiss: () => setError(undefined),
        onRetry: (error.sendQueued ? canSendQueued : canInterrupt) ? () => void interrupt(error.sendQueued) : undefined,
        retryLabel: error.sendQueued ? t.retrySendQueued : t.retryInterrupt, retryDisabled: interruptDisabled } : undefined}
      onStarting={(prompt, tokens, id, immediate) => {
        if (latestJob) setDismissedJobs(value => new Map(value).set(session.sessionId, latestJob.id));
        setFork(willFork ? { sessionId: session.sessionId, prompt, tokens } : undefined);
        if (willFork) return;
        const job: Job = { id, sessionId: session.sessionId, kind: session.kind as Job["kind"], state: "queued", prompt,
          ...(/^\/compact\s*$/i.test(prompt.trim()) ? { action: "compact" as const } : {}),
          items: tokens.flatMap(token => token.item ? [token.item] : []), attempts: 0, createdAt: new Date().toISOString() };
        const busy = running || session.status === "waiting_approval" || session.status === "compacting";
        control.setSends(value => [...value, { id, job, tokens, immediate, queued: busy && !immediate, baseSeq: sessionData.timeline.lastSeq,
          baseMessageKeys: sessionData.timeline.blocks.filter(block => block.k === "msg" && block.role === "user").map(block => block.key) }]);
      }}
      onFailed={() => setFork(undefined)}
      onSettled={(id, job, sendQueued) => {
        control.setSends(value => job
          ? value.filter(send => send.id !== id || send.job.action !== "compact").map(send => send.id === id
            ? { ...send, jobId: job.id, job: matchSendJob({ ...send, jobId: job.id }, catalog.value.jobs) ?? job } : send)
          : value.filter(send => send.id !== id));
        if (job && sendQueued) void interrupt(true);
      }}
      onCreated={job => setFork(value => value && { ...value, jobId: job.id })} />
  </div>;
}

export function JobsList() {
  const state = useCatalog();
  const [now, setNow] = useState(Date.now());
  const [jobState, setJobState] = useState<Job["state"] | "">("");
  const [directory, setDirectory] = useState("");
  const hasActive = state.jobs.some(activeJob);
  useEffect(() => {
    if (!hasActive) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasActive]);
  const sessionDirectories = new Map(state.sessions.map(session => [session.sessionId, session.cwd || ""]));
  const directories = [...new Set(state.jobs.map(job => job.cwd || sessionDirectories.get(job.sessionId ?? "") || "").filter(Boolean))].sort();
  const visibleJobs = sortAndFilterSystemJobs(state.jobs, jobState, directory, sessionDirectories);
  return <section className="system-section jobs-panel" aria-labelledby="jobs-heading">
    <div className="system-section-heading"><h2 id="jobs-heading">{t.jobs}</h2><button className="text-button" onClick={() => void refreshJobs()}>{systemText.refresh}</button></div>
    <p className="system-secondary system-note">{t.jobsHint}</p>
    <div className="jobs-filters" role="group" aria-label={t.filterJobs}>
      <label>{t.state}<select value={jobState} onChange={event => setJobState(event.target.value as Job["state"] | "")}><option value="">{t.allStates}</option>{(["running", "queued", "completed", "failed", "cancelled"] as const).map(value => <option key={value} value={value}>{t[value]}</option>)}</select></label>
      <label>{t.directory}<select value={directory} onChange={event => setDirectory(event.target.value)}><option value="">{t.allDirectories}</option>{directories.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
    </div>
    {state.jobsError ? <div className="inline-error" role="status">{state.jobsError}</div> : null}
    {state.jobsLoading ? <p className="system-secondary" role="status">{text.loading}</p> : null}
    {!state.jobsLoading && !state.jobs.length && !state.jobsError ? <p className="system-secondary">{t.noJobs}</p> : null}
    {!state.jobsLoading && state.jobs.length > 0 && !visibleJobs.length ? <p className="system-secondary">{systemText.noMatch}</p> : null}
    <div className="jobs-list">{visibleJobs.map(job => <JobRow key={job.id} job={job} cwd={job.cwd || sessionDirectories.get(job.sessionId ?? "")} now={now} allowed={state.controlAllowed} online={state.connection.state === "connected"} />)}</div>
  </section>;
}

function JobRow({ job, cwd, now, allowed, online }: { job: Job; cwd?: string; now: number; allowed: boolean; online: boolean }) {
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const recallable = Boolean(job.forwardedInput && canRecallInput(job));
  const cancel = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setCancelling(true);
    setError("");
    try {
      if (recallable) await unqueueJob(job.id);
      else recordJob(await controlApi<Job>(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: "POST", body: "{}" }));
    }
    catch (reason) { setError(errorMessage(reason)); }
    finally { inFlight.current = false; setCancelling(false); }
  };
  return <article className={`job-row job-${job.state}`} data-job={job.id}>
    <a className="job-row-link" href={job.sessionId ? `#/s/${encodeURIComponent(job.sessionId)}` : undefined} aria-disabled={!job.sessionId}>
      <div className="job-row-main"><span className="job-state">{job.retry ? `${t.retryingJob} (${job.retry.attempt}/${job.retry.maxAttempts})` : t[job.state]}</span><KindIcon kind={job.kind} /><strong>{job.kind}</strong>
        {job.tag ? <span className="job-tag" title={`${t.tag} · ${job.tag}`}>{job.tag}</span> : null}
        <span className="job-duration" title={exactTime(job.createdAt)}>{t.duration} {duration(job.startedAt || job.createdAt, job.endedAt || new Date(now).toISOString())}</span>
      </div>
      <div className="job-row-summary"><span className="job-prompt" title={job.prompt}>{job.prompt}</span><span className="job-row-meta mono" title={cwd}>{cwd || text.noDirectory}</span></div>
    </a>
    <div className="job-row-actions">
      {activeJob(job) && allowed && !awaitingNativeInputConfirmation(job) ? <button type="button" className="text-button" disabled={!online || cancelling} onClick={() => void cancel()}>{cancelling ? t.cancelling : job.forwardedInput && !recallable ? t.stopTurn : t.cancelJob}</button> : null}
      {job.finalText || job.error ? <details className="job-result"><summary>{t.result}<Icon name="chevronRight" /></summary>
        {job.finalText ? <pre>{job.finalText}</pre> : null}{job.error ? <pre className="job-error" aria-label={t.error}>{job.error}</pre> : null}
      </details> : null}
    </div>
    {error ? <div className="inline-error" role="status">{error}</div> : null}
  </article>;
}
