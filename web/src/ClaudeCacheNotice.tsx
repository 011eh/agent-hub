import { useEffect, useState } from "react";
import type { SessionMeta } from "./model";
import { claudeCacheExpiresAt } from "./contextUsage";
import { contextText as s } from "./strings";
import { formatTokens } from "./utils";
import { Icon } from "./icons";

export function ClaudeCacheNotice({ session }: { session?: SessionMeta }) {
  const expiresAt = claudeCacheExpiresAt(session?.context);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    refresh();
    if (expiresAt === undefined) return;
    const timer = window.setTimeout(refresh, Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now()) + 50));
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [expiresAt]);
  if (session?.kind !== "claude" || expiresAt === undefined || now < expiresAt ||
    session.status === "running" || session.status === "compacting") return null;
  const minutes = Math.round((session.context?.cache?.ttlMs ?? 300_000) / 60_000);
  const hint = s.cacheExpiredHint.replace("{n}", String(minutes));
  return <div className="composer-cache-notice" role="status" title={hint}>
    <Icon name="clock" size={13} />
    <span>{s.cacheExpired.replace("{n}", formatTokens(session.context!.used))}</span>
    <span className="composer-cache-detail">{s.cacheExpiredDetail}</span>
  </div>;
}
