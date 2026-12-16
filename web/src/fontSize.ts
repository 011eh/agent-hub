import { useSyncExternalStore } from "react";
import { readPreference, savePreference } from "./utils.ts";

export const fontSizes = ["small", "standard", "large"] as const;
export type FontSize = typeof fontSizes[number];

export function normalizeFontSize(value: unknown): FontSize {
  return value === "small" || value === "large" ? value : "standard";
}

let size = normalizeFontSize(readPreference("fontSize", "standard"));
const listeners = new Set<() => void>();

function apply() {
  if (typeof document !== "undefined") document.documentElement.dataset.fontSize = size;
}
apply();

export function setFontSize(value: FontSize) {
  size = normalizeFontSize(value);
  savePreference("fontSize", size);
  apply();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useFontSize() {
  return useSyncExternalStore(subscribe, () => size);
}
