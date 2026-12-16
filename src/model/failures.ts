export interface Failure {
  message: string;
  at: string;
  turnId?: string;
  acknowledgmentAt?: string;
}

export function failureMessage(raw: string): string {
  let message = raw.trim();
  for (let depth = 0; depth < 5 && message.startsWith("{"); depth++) {
    try {
      const value = JSON.parse(message) as Record<string, unknown>;
      const error = value.error;
      const nested = error && typeof error === "object" ? (error as Record<string, unknown>).message : error;
      const next = typeof nested === "string" ? nested : value.message;
      if (typeof next !== "string" || !next.trim()) break;
      message = next.trim();
    } catch { break; }
  }
  return message;
}

export function contextOverflowFailure(message: string): boolean {
  return /context_length_exceeded|context_too_large|context window/i.test(failureMessage(message));
}

export function genericFailure(message: string): boolean {
  return /^(?:codex thread failed|turn failed|error|failed)?$/i.test(message.trim());
}

export function sameFailure(left: Failure, right: Failure): boolean {
  if (left.turnId && right.turnId && left.turnId !== right.turnId) return false;
  const a = failureMessage(left.message).replace(/\s+/g, " ");
  const b = failureMessage(right.message).replace(/\s+/g, " ");
  if (a !== b && !genericFailure(a) && !genericFailure(b)) return false;
  // Terminal notifications identify a turn exactly. Legacy snapshots have only a
  // timestamp, so correlate only the small delivery skew between their sources.
  return Boolean(left.turnId && left.turnId === right.turnId) ||
    Math.abs(Date.parse(left.at) - Date.parse(right.at)) <= 250 ||
    Boolean(left.acknowledgmentAt && (left.acknowledgmentAt === right.at || left.acknowledgmentAt === right.acknowledgmentAt)) ||
    right.acknowledgmentAt === left.at;
}
