import { useSyncExternalStore } from "react";
import { readPreference, savePreference } from "./utils.ts";

export const activityDetailLevels = ["compact", "standard", "detailed"] as const;
export type ActivityDetail = typeof activityDetailLevels[number];

export function normalizeActivityDetail(value: unknown): ActivityDetail {
  return value === "compact" || value === "detailed" ? value : "standard";
}

let detail = normalizeActivityDetail(readPreference("activityDetail", "standard"));
const listeners = new Set<() => void>();
function notify() { for (const listener of listeners) listener(); }

export function setActivityDetail(value: ActivityDetail) {
  detail = normalizeActivityDetail(value);
  savePreference("activityDetail", detail);
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const storage = (event: StorageEvent) => {
    if (event.key !== "hub.activityDetail" && event.key !== null) return;
    detail = normalizeActivityDetail(readPreference("activityDetail", "standard"));
    notify();
  };
  window.addEventListener("storage", storage);
  return () => { listeners.delete(listener); window.removeEventListener("storage", storage); };
}

export function useActivityDetail() {
  return useSyncExternalStore(subscribe, () => detail);
}
