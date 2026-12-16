import { useEffect, useState } from "react";
import type { Job, SessionMeta } from "./model";
import { Icon, Spinner } from "./icons";
import { attachmentText as a, controlText as t } from "./strings";
import { duration } from "./utils";
import { hubActionText } from "./composerSuggestions";

const successDuration = 4000;
const jobAction = (job: Job) => job.action ?? (!job.items?.length ? hubActionText(job.prompt, job.kind)?.action : undefined);

export function ComposerActionStatus({ session, jobs }: { session?: SessionMeta; jobs: Job[] }) {
  const [now, setNow] = useState(Date.now);
  const actions = session ? jobs.filter(job => {
    const action = jobAction(job);
    return action && (job.sessionId === session.sessionId || action === "fork" && job.parentSessionId === session.sessionId);
  }) : [];
  const running = actions.find(job => job.state === "running" && jobAction(job) !== "compact");
  const latest = actions[0];
  const completed = latest?.state === "completed" && jobAction(latest) !== "compact" && latest.endedAt && Date.now() - Date.parse(latest.endedAt) < successDuration ? latest : undefined;
  const job = running ?? actions.find(job => job.state === "queued") ?? completed;
  const action = job?.action ?? (job && hubActionText(job.prompt, job.kind)?.action);
  const name = action;
  const state = job?.state;
  useEffect(() => {
    if (!name) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [name, state, job?.id]);
  if (!name) return null;
  const wording = name === "compact"
    ? state === "running" ? a.compactStarted : state === "queued" ? a.compactQueued : a.compactDone
    : (state === "running" ? a.actionStarted : state === "queued" ? a.actionQueued : a.actionDone).replace("{name}", name);
  const start = job?.startedAt ?? job?.createdAt;
  return <div className={`composer-action-status action-${state}`} role="status" aria-atomic="true">
    {state === "running" ? <Spinner /> : <Icon name={state === "completed" ? "check" : "clock"} size={14} />}
    <span className="composer-action-label">{wording}</span>
    {state === "running" ? <span className="composer-action-elapsed" aria-label={t.duration}>{duration(start, new Date(now).toISOString())}</span> : null}
  </div>;
}
