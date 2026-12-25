import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ClaudeProfile, Job, JobKind, MachineMeta, SessionMeta } from "./model";
import { useCatalog } from "./data";
import { Composer, JobRetryNotice } from "./Composer";
import { CopyButton, Markdown, StatusDot } from "./components";
import { directoryName, machineAllowsNewConversation, sameDirectory } from "./controlState";
import { composerText as c, controlText as t, text } from "./strings";
import { sessionRelativeTime } from "./utils";
import { Icon } from "./icons";
import type { ComposerToken } from "./controlState";
import { messageAttachments, MessageFiles, MessageImages, useFileChips } from "./MessageAttachments";
import { FileLinkContext } from "./FileActions";
import { useUnseenCompletion } from "./completionAcknowledgment";
import { isDelegating, type ChildrenMap } from "./delegatedActivity";

export function StartingConversation({ prompt, job, tokens = [], cwd, clientRequestId, machine }: {
  prompt: string; job?: Job; tokens?: ComposerToken[]; cwd?: string; clientRequestId?: string; machine?: string;
}) {
  const active = !job || job.state === "running" || job.state === "queued";
  const attachments = messageAttachments({ text: prompt, tokens, cwd, sessionId: job?.sessionId, jobId: job?.id, clientRequestId, machine });
  const { chips, onImageFailure } = useFileChips(attachments.files, attachments.images);
  return <div className="starting-conversation">
    <article className="timeline-block message message-user"><div className="message-main">
      <MessageImages images={attachments.images} onFailure={onImageFailure} />
      <p className="message-text">{prompt}</p>
      <FileLinkContext.Provider value={{ cwd }}><MessageFiles files={chips} /></FileLinkContext.Provider>
    </div></article>
    {active && !job?.retry ? <div className="conversation-starting" role="status"><span className="working-indicator" aria-hidden="true"><i /><i /><i /></span>{c.starting}</div> : null}
    {job?.finalText ? <article className="timeline-block message message-assistant"><div className="message-main"><Markdown value={job.finalText} /></div></article> : null}
    {job && !job.retry && (job.error || job.state === "failed") ? <div className="status-error-card new-conversation-error" role="status"><Icon name="alert" /><span>{job.error || t.failed}</span><CopyButton value={job.error || t.failed} /></div> : null}
    {job?.state === "cancelled" ? <p className="system-secondary">{t.cancelled}</p> : null}
  </div>;
}

export function NewConversation({ cwd, kind, profile, directories, target, machine, sessions, sessionChildren, fileToggle, onLocation, onSelect, onCreated, onBack }: {
  cwd: string; kind: JobKind; profile?: ClaudeProfile; directories: string[]; target?: string; machine?: MachineMeta; sessions: SessionMeta[];
  fileToggle?: ReactNode;
  sessionChildren: ChildrenMap;
  onLocation: (cwd: string, kind: JobKind, profile?: ClaudeProfile) => void;
  onSelect: (id: string) => void;
  onCreated: (job: Job, prompt: string, tokens: ComposerToken[]) => void;
  onBack: () => void;
}) {
  const state = useCatalog();
  const unseenCompletion = useUnseenCompletion(state.jobs, state.sessions);
  const [starting, setStarting] = useState<string>();
  const [tokens, setTokens] = useState<ComposerToken[]>([]);
  const [clientRequestId, setClientRequestId] = useState<string>();
  const submittedTokens = useRef<ComposerToken[]>([]);
  const [jobId, setJobId] = useState<string>();
  const job = state.jobs.find(value => value.id === jobId);
  const recent = useMemo(() => sessions.filter(session => session.empty !== true && sameDirectory(session.cwd, cwd))
    .sort((a, b) => (b.lastPromptAt || b.startedAt || b.updatedAt || "").localeCompare(a.lastPromptAt || a.startedAt || a.updatedAt || "")).slice(0, 3), [sessions, cwd]);
  const active = starting !== undefined && (!job || job.state === "running" || job.state === "queued");
  useEffect(() => { setStarting(undefined); setJobId(undefined); }, [cwd, kind, profile]);
  const remoteReason = target && !machineAllowsNewConversation(machine) ? (machine?.online ? c.remoteReason : c.remoteOffline) : undefined;
  const reason = !state.controlAllowed ? t.denied : state.connection.state !== "connected" ? t.disconnected : remoteReason ?? (!cwd ? t.cwdRequired : active ? t.runningReason : undefined);
  return <section className={`new-conversation ${starting !== undefined ? "has-started" : ""}`}>
    <button type="button" className="mobile-back" aria-label={text.back} onClick={onBack}><Icon name="arrowLeft" /></button>
    {fileToggle ? <div className="new-conversation-filebar">{fileToggle}</div> : null}
    <div className="new-conversation-body">
      {starting !== undefined ? <StartingConversation prompt={starting} job={job} tokens={tokens} cwd={cwd} clientRequestId={clientRequestId} machine={target} /> : <h2>{c.startIn.replace("{dir}", directoryName(cwd))}</h2>}
      <div className="new-conversation-composer">
        {job?.retry ? <JobRetryNotice key={job.retry.nextRetryAt} id={job.id} retry={job.retry}
          writable={state.controlAllowed && !state.controlError && state.connection.state === "connected" && !remoteReason} showStop /> : null}
        <Composer kind={kind} profile={profile} cwd={cwd} directories={directories} target={target} machine={machine} allowed={state.controlAllowed && !state.controlError && !remoteReason}
          disabledReason={reason} running={active} onLocation={onLocation} autoFocus
          onStarting={(prompt, tokens, requestId) => { submittedTokens.current = tokens; setStarting(prompt); setTokens(tokens); setClientRequestId(requestId); }} onFailed={() => setStarting(undefined)}
          onCreated={created => { setJobId(created.id); onCreated(created, created.prompt, submittedTokens.current); }} />
      </div>
      {starting === undefined && recent.length ? <nav className="new-conversation-recents" aria-label={c.recentSessions}>{recent.map(session => <button type="button" key={session.sessionId} onClick={() => onSelect(session.sessionId)}>
        <StatusDot status={session.status} stale={session.stale} delegating={isDelegating(session, sessionChildren)} completed={unseenCompletion(session)} /><span>{session.title || text.untitled}</span><time>{sessionRelativeTime(session.updatedAt || session.startedAt, Date.now())}</time>
      </button>)}</nav> : null}
    </div>
  </section>;
}
