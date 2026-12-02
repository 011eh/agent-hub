import { dateLocale } from "./strings";
import type { CSSProperties } from "react";
import type { SessionContext } from "./model";
import { contextUsageRows } from "./contextUsage";
import { contextText as s, text } from "./strings";
import { formatTokens } from "./utils";

export function ContextBreakdown({ context, stale = false }: { context?: SessionContext; stale?: boolean }) {
  if (!context) return <div className="context-empty"><p>{s.missing}</p><span>{s.missingHint}</span></div>;
  const window = context.window;
  const percent = window ? context.used / window * 100 : undefined;
  const rows = contextUsageRows(context);
  const segments = rows.filter(row => row.segment > 0);
  const total = segments.reduce((sum, row) => sum + row.segment, 0);
  const segmented = total > 0 && total <= context.used;
  const source = context.source === "claude_statusline" ? text.contextStatusline : context.source === "claude_transcript" ? text.contextTranscript : context.source === "codex_app_server" ? text.contextObserver : context.source === "codex_rollout" ? text.contextRollout : text.contextMetadata;
  const percentage = (value: number) => window ? `${+(value / window * 100).toFixed(1)}%` : "—";
  const row = (key: string, label: string, value: number, hint?: string) => <div className={`context-usage-row context-${key}`} key={key} title={hint} tabIndex={hint ? 0 : undefined}>
    <dt><i className="context-swatch" aria-hidden="true" /><span>{label}</span></dt>
    <dd title={`${value.toLocaleString("en-US")} ${text.contextTokenUnit}`}>{formatTokens(value)}</dd><dd className="context-percent">{percentage(value)}</dd>
  </div>;
  return <div className="context-breakdown">
    <div className="context-total"><strong>{s.used}{percent === undefined ? "" : ` ${Math.round(percent)}%`}</strong><span title={`${context.used.toLocaleString("en-US")}${window ? ` / ${window.toLocaleString("en-US")}` : ""} ${text.contextTokenUnit}`}>{formatTokens(context.used)}{window ? ` / ${formatTokens(window)}` : ` ${text.contextTokenUnit}`}</span></div>
    <div className={`context-bar ${window ? "" : "context-bar-unknown"}`} role="img" aria-label={`${text.contextUsed} ${percent === undefined ? `${formatTokens(context.used)} ${text.contextTokenUnit} · ${text.contextUnknown}` : `${Math.round(percent)}%`}`}>
      {window ? <div className="context-bar-used" style={{ width: `${Math.min(100, context.used / window * 100)}%` }}>
        {segmented ? segments.map(item => <i key={item.category} className={`context-${item.category}`} style={{ "--segment": item.segment } as CSSProperties} />) : null}
        {!segmented || total < context.used ? <i className="context-unclassified" style={{ "--segment": segmented ? context.used - total : context.used } as CSSProperties} /> : null}
      </div> : null}
    </div>
    <dl className="context-usage-rows">{rows.map(item => row(item.category, s[item.category], item.value,
      item.category === "output" && context.source?.startsWith("claude") ? s.outputHint : context.source?.startsWith("codex") ? `${s.subsetHint} ${text.input} ${context.usage?.input?.toLocaleString("en-US") ?? "—"} · ${text.output} ${context.usage?.output?.toLocaleString("en-US") ?? "—"}` : undefined))}</dl>
    {context.messageTokens !== undefined && context.systemToolTokens !== undefined ? <dl className="context-usage-rows context-estimates">
      {row("messages", s.messages, context.messageTokens, s.estimateHint)}
      {row("system-tools", s.systemTools, context.systemToolTokens, s.estimateHint)}
    </dl> : null}
    {window ? <dl className="context-usage-rows context-free-space">{row("free", s.free, Math.max(0, window - context.used))}</dl> : null}
    <footer className="context-footer"><span><time dateTime={context.updatedAt} title={new Date(context.updatedAt).toLocaleString(dateLocale, { hour12: false })}>{s.updated} {new Date(context.updatedAt).toLocaleTimeString(dateLocale, { hour12: false })}</time> · {source}{stale ? ` · ${s.stale}` : ""}</span><span>{s.exactHint}</span></footer>
  </div>;
}
