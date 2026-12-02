import { createContext, useCallback, useMemo, useState, type ReactNode } from "react";
import type { SessionMeta, SessionTask } from "./model";
import { sessionCache } from "./data";

export const TaskContext = createContext<{
  session?: SessionMeta;
  local: boolean;
  focus?: { callId: string; revision: number };
  reveal: (task: SessionTask) => boolean;
  select: (id: string) => void;
}>({ local: false, reveal: () => false, select: () => {} });

export function TaskProvider({ session, local, select, children }: { session: SessionMeta; local: boolean; select: (id: string) => void; children: ReactNode }) {
  const [focus, setFocus] = useState<{ callId: string; revision: number }>();
  const reveal = useCallback((task: SessionTask) => {
    const callId = task.toolUseId ?? task.id;
    const cache = sessionCache(session.sessionId);
    if (!cache.snapshot().timeline.blocks.some(block => block.key === `t:${callId}`)) return false;
    cache.blockViews.set(`t:${callId}`, { ...cache.blockViews.get(`t:${callId}`), open: true });
    setFocus(previous => ({ callId, revision: (previous?.revision ?? 0) + 1 }));
    return true;
  }, [session.sessionId]);
  const value = useMemo(() => ({ session, local, focus, reveal, select }), [session, local, focus, reveal, select]);
  return <TaskContext.Provider value={value}>{children}</TaskContext.Provider>;
}
