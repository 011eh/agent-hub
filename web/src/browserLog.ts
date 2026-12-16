import type { HubLogEntry, LogLevel } from "../../src/model/system";

export type BrowserView = "sessions" | "conversation" | "system" | "composer";
export type BrowserReport =
  | { kind: "heartbeat"; visible: boolean; view: BrowserView }
  | { kind: "error" | "slow-frame"; detail: string; view: BrowserView };

const retention = 100;

async function accessLog<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("agenthub-browser-log", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("entries", { autoIncrement: true });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction("entries", mode);
      const request = action(transaction.objectStore("entries"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}

export function readBrowserLogs(): Promise<HubLogEntry[]> {
  return accessLog("readonly", store => store.getAll()).catch(() => []);
}

export function writeBrowserLog(level: LogLevel, message: string) {
  const entry: HubLogEntry = { time: new Date().toISOString(), level, component: "browser", message };
  return accessLog("readwrite", store => {
    const request = store.add(entry);
    request.onsuccess = () => {
      const oldest = Number(request.result) - retention;
      if (oldest > 0) store.delete(IDBKeyRange.upperBound(oldest));
    };
    return request;
  }).catch(() => { /* Storage may be disabled in this browsing context. */ });
}
