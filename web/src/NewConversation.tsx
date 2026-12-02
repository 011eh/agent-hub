import { useEffect, useMemo, useRef, useState } from "react";
import type { Job, JobKind, SessionMeta } from "./model";
import { useCatalog } from "./data";
import { Composer } from "./Composer";
import { CopyButton, Markdown, StatusDot } from "./components";
import { directoryName, sameDirectory } from "./controlState";
import { composerText as c, controlText as t, text } from "./strings";
import { sessionRelativeTime } from "./utils";
import { Icon } from "./icons";
import type { ComposerToken } from "./controlState";
import { MessageFiles, MessageImages } from "./MessageAttachments";

export function StartingConversation({ prompt, job, tokens = [] }: { prompt: string; job?: Job; tokens?: ComposerToken[] }) {
  const active = !job || job.state === "running" || job.state === "queued";
  return <div className="starting-conversation">
    <article className="timeline-block message message-user"><div className="message-main">
      <MessageImages images={tokens.filter(token => token.item?.type === "image" && token.src).map(token => ({ src: token.src! }))} />
      <p className="message-text">{prompt}</p>
      <MessageFiles files={tokens.flatMap(token => token.item?.type === "file" ? [{ name: token.name, path: token.item.path }] : [])} />
    </div></article>
    {active ? <div className="conversation-starting" role="status"><span className="working-indicator" aria-hidden="true"><i /><i /><i /></span>{c.starting}</div> : null}
    {job?.finalText ? <article className="timeline-block message message-assistant"><div className="message-main"><Markdown value={job.finalText} /></div></article> : null}
    {job?.error || job?.state === "failed" ? <div className="status-error-card new-conversation-error" role="status"><Icon name="alert" /><span>{job.error || t.failed}</span><CopyButton value={job.error || t.failed} /></div> : null}
    {job?.state === "cancelled" ? <p className="system-secondary">{t.cancelled}</p> : null}
  </div>;
}

export function NewConversation({ cwd, kind, directories, localSessions, onLocation, onSelect, onCreated, onBack }: {
  cwd: string; kind: JobKind; directories: string[]; localSessions: SessionMeta[];
  onLocation: (cwd: string, kind: JobKind) => void;
  onSelect: (id: string) => void;
  onCreated: (job: Job, prompt: string, tokens: ComposerToken[]) => void;
  onBack: () => void;
}) {
  const state = useCatalog();
  const [starting, setStarting] = useState<string>();
  const [tokens, setTokens] = useState<ComposerToken[]>([]);
  const submittedTokens = useRef<ComposerToken[]>([]);
  const [jobId, setJobId] = useState<string>();
  const job = state.jobs.find(value => value.id === jobId);
  const recent = useMemo(() => [...localSessions].filter(session => session.empty !== true && sameDirectory(session.cwd, cwd))
    .sort((a, b) => (b.lastPromptAt || b.startedAt || b.updatedAt || "").localeCompare(a.lastPromptAt || a.startedAt || a.updatedAt || "")).slice(0, 3), [localSessions, cwd]);
  const active = starting !== undefined && (!job || job.state === "running" || job.state === "queued");
  useEffect(() => { setStarting(undefined); setJobId(undefined); }, [cwd, kind]);
  const reason = !state.controlAllowed ? t.denied : state.connection.state !== "connected" ? t.disconnected : !cwd ? t.cwdRequired : active ? t.runningReason : undefined;
  return <section className={`new-conversation ${starting !== undefined ? "has-started" : ""}`}>
    <header className="new-conversation-header"><button type="button" className="mobile-back" aria-label={text.back} onClick={onBack}><Icon name="arrowLeft" /></button>
      <h1>{c.newConversation}</h1><span className="mono" title={cwd}>{cwd}</span>{cwd ? <CopyButton value={cwd} /> : null}</header>
    <div className="new-conversation-body">
      {starting !== undefined ? <StartingConversation prompt={starting} job={job} tokens={tokens} /> : <h2>{c.startIn.replace("{dir}", directoryName(cwd))}</h2>}
      <div className="new-conversation-composer">
        <Composer kind={kind} cwd={cwd} directories={directories} allowed={state.controlAllowed && !state.controlError}
          disabledReason={reason} running={active} onLocation={onLocation} autoFocus
          onStarting={(prompt, tokens) => { submittedTokens.current = tokens; setStarting(prompt); setTokens(tokens); }} onFailed={() => setStarting(undefined)}
          onCreated={created => { setJobId(created.id); onCreated(created, created.prompt, submittedTokens.current); }} />
      </div>
      {starting === undefined && recent.length ? <nav className="new-conversation-recents" aria-label={c.recentSessions}>{recent.map(session => <button type="button" key={session.sessionId} onClick={() => onSelect(session.sessionId)}>
        <StatusDot status={session.status} visible={session.status !== "idle"} /><span>{session.title || text.untitled}</span><time>{sessionRelativeTime(session.updatedAt || session.startedAt, Date.now())}</time>
      </button>)}</nav> : null}
    </div>
  </section>;
}
