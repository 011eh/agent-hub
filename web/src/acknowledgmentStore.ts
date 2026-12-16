import { readPreference } from "./utils.ts";

/** Immutable entries for each acknowledgment let concurrent tabs retain the union of their records. */
export function acknowledgmentStore(name: string) {
  const prefix = `hub.${name}.`;
  let entries: Record<string, string> = Object.create(null);
  const listeners = new Set<() => void>();
  /** The storage key last written or read for each id, removed once a newer one replaces it. */
  const keys = new Map<string, string>();

  function replaceKey(id: string, key: string) {
    const previous = keys.get(id);
    keys.set(id, key);
    if (previous && previous !== key) localStorage.removeItem(previous);
  }

  function merge(target: Record<string, string>, id: string, at: unknown) {
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at)) || target[id] && Date.parse(target[id]) >= Date.parse(at)) return false;
    target[id] = at;
    return true;
  }

  function write(target: Record<string, string>, id: string, at: unknown) {
    if (!merge(target, id, at)) return false;
    try {
      const key = prefix + encodeURIComponent(id) + "." + Date.parse(target[id]);
      localStorage.setItem(key, target[id]);
      replaceKey(id, key);
    } catch { /* Keep acknowledgments for this page when storage is unavailable. */ }
    return true;
  }

  try {
    // Collect first: removing entries while iterating would shift the storage indexes.
    const stored = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      .filter((key): key is string => !!key?.startsWith(prefix));
    for (const key of stored) {
      const id = decodeURIComponent(key.slice(prefix.length, key.lastIndexOf(".")));
      if (merge(entries, id, localStorage.getItem(key))) replaceKey(id, key);
      else localStorage.removeItem(key);
    }
  } catch { /* Storage may be unavailable. */ }
  const legacy = readPreference<unknown>(name, {});
  if (legacy && typeof legacy === "object") for (const [id, at] of Object.entries(legacy)) write(entries, id, at);

  function publish(next: Record<string, string>) {
    entries = next;
    for (const listener of listeners) listener();
  }

  if (typeof window !== "undefined") window.addEventListener("storage", event => {
    if (!event.key?.startsWith(prefix)) return;
    const next = { ...entries };
    try {
      const id = decodeURIComponent(event.key.slice(prefix.length, event.key.lastIndexOf(".")));
      if (!merge(next, id, event.newValue)) return;
      replaceKey(id, event.key);
      publish(next);
    } catch { /* Ignore malformed keys. */ }
  });
  return {
    snapshot: () => entries,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    mark(records: { sessionId: string; ts?: string }[]) {
      const next = { ...entries };
      let changed = false;
      for (const { sessionId, ts } of records) changed = write(next, sessionId, ts) || changed;
      if (changed) publish(next);
    },
  };
}
