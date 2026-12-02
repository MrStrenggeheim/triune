// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useSyncExternalStore } from "react";

export const SUBCHAT_COUNT_KEY = "triune:show-subchat-counts";
const changeEvent = "triune:show-subchat-counts-change";

export function readShowSubchatCounts(): boolean {
  try {
    return window.localStorage.getItem(SUBCHAT_COUNT_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeShowSubchatCounts(show: boolean): void {
  try {
    if (show) window.localStorage.setItem(SUBCHAT_COUNT_KEY, "true");
    else window.localStorage.removeItem(SUBCHAT_COUNT_KEY);
  } catch {
    // Storage may be disabled in this browser.
  }
  window.dispatchEvent(new Event(changeEvent));
}

function subscribe(listener: () => void): () => void {
  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key === SUBCHAT_COUNT_KEY) listener();
  }
  window.addEventListener(changeEvent, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(changeEvent, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useShowSubchatCounts(): boolean {
  return useSyncExternalStore(subscribe, readShowSubchatCounts, () => false);
}
