// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useSyncExternalStore } from "react";

export type CompletionMode = "system" | "tone" | "off";

export const COMPLETION_MODE_STORAGE_KEY = "omnigent:completion-mode";
export const COMPLETION_MODE_EVENT = "omnigent:completion-mode-change";

function isCompletionMode(value: string | null): value is CompletionMode {
  return value === "system" || value === "tone" || value === "off";
}

/** The completion alert mode for this device. Existing platforms keep system alerts by default. */
export function getCompletionMode(): CompletionMode {
  if (typeof window === "undefined") return "system";
  try {
    const stored = window.localStorage.getItem(COMPLETION_MODE_STORAGE_KEY);
    if (isCompletionMode(stored)) return stored;
  } catch {
    // Storage can be unavailable in hardened or private browser contexts.
  }
  return "system";
}

export function setCompletionMode(mode: CompletionMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(COMPLETION_MODE_STORAGE_KEY, mode);
  } catch {
    // Keep the current page usable even when the preference cannot persist.
  }
  window.dispatchEvent(new Event(COMPLETION_MODE_EVENT));
}

function subscribe(listener: () => void): () => void {
  window.addEventListener(COMPLETION_MODE_EVENT, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(COMPLETION_MODE_EVENT, listener);
    window.removeEventListener("storage", listener);
  };
}

export function useCompletionMode(): CompletionMode {
  return useSyncExternalStore(subscribe, getCompletionMode, () => "system");
}
