import { dateLocale, locale, text } from "./strings.ts";
export function newClientId(): string {
  return crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
}

export function readPreference<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(`hub.${key}`) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export function savePreference(key: string, value: unknown) {
  try {
    localStorage.setItem(`hub.${key}`, JSON.stringify(value));
  } catch {
    /* Storage may be disabled. */
  }
}
export const shortPath = (path: string) =>
  path
    .split(/[\\/]/)
    .filter(Boolean)
    .slice(-2)
    .join(path.includes("\\") ? "\\" : "/");
export function relativeTime(value: string | number | undefined, now: number, relativeDays = false) {
  if (!value) return "—";
  const elapsed = Math.max(0, (now - new Date(value).getTime()) / 1000);
  if (!Number.isFinite(elapsed)) return "—";
  if (elapsed < 60) return `${Math.floor(elapsed)}s`;
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}m`;
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)}h`;
  if (relativeDays) return `${Math.floor(elapsed / 86400)}d`;
  return new Date(value).toLocaleDateString(dateLocale);
}
/** Hover text for a timestamp in the browser's local zone: time only for today, date and time otherwise. */
export function exactTime(value: string | number | undefined, now: number = Date.now()): string | undefined {
  if (value === undefined || value === "") return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString(dateLocale, { hour12: false })
    : date.toLocaleString(dateLocale, { hour12: false });
}
export const formatTokens = (value: number) => locale === "zh" && value >= 10000 ? `${+(value / 10000).toFixed(1)}${text.tokenTenThousand}` : value >= 1000 ? `${+(value / 1000).toFixed(1)}k` : value.toLocaleString("en-US");

export function sessionRelativeTime(value: string | undefined, now: number) {
  if (!value || !Number.isFinite(Date.parse(value))) return "—";
  const minutes = Math.max(0, Math.floor((now - Date.parse(value)) / 60000));
  if (minutes < 1) return text.justNow;
  if (minutes < 60) return text.sessionMinutesAgo.replace("{n}", String(minutes));
  if (minutes < 1440) return text.sessionHoursAgo.replace("{n}", String(Math.floor(minutes / 60)));
  return text.sessionDaysAgo.replace("{n}", String(Math.floor(minutes / 1440)));
}
/** Whole seconds as `45s`, `3m 5s` or `2h 3m 5s`. */
export function formatSeconds(total: number) {
  const seconds = Math.max(0, Math.floor(total));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds / 60) % 60;
  const s = seconds % 60;
  return h ? `${h}h ${m}m ${s}s` : m ? `${m}m ${s}s` : `${s}s`;
}
export function duration(start?: string, end = new Date().toISOString()) {
  if (!start) return "—";
  return formatSeconds((Date.parse(end) - Date.parse(start)) / 1000);
}
/** Error text for display: unwraps JSON API envelopes ({"error":{"message":...}}). Copy keeps the raw text. */
export function readableError(raw: string): string {
  const text = raw.trim();
  if (!text.startsWith("{")) return text;
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const error = value.error;
    const nested = error && typeof error === "object" ? (error as Record<string, unknown>).message : undefined;
    const message = typeof nested === "string" ? nested : typeof error === "string" ? error : typeof value.message === "string" ? value.message : undefined;
    return message?.trim() ? readableError(message) : text;
  } catch { return text; }
}
export function kindHue(kind: string) {
  return (
    [...kind].reduce(
      (hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0,
      0,
    ) % 5
  );
}
