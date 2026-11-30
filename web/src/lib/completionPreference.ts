// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useSyncExternalStore } from "react";

export type CompletionChannel = "system" | "tone";
export type CompletionMode = CompletionChannel | "both" | "off";

export const LEGACY_COMPLETION_MODE_STORAGE_KEY = "omnigent:completion-mode";
export const COMPLETION_MODE_STORAGE_KEY = "omnigent:completion-channels";
export const COMPLETION_MODE_EVENT = "omnigent:completion-mode-change";

const channelsByMode: Record<CompletionMode, readonly CompletionChannel[]> = {
  system: ["system"],
  tone: ["tone"],
  both: ["system", "tone"],
  off: [],
};

let unsavedMode: CompletionMode | undefined;

export function completionChannelEnabled(mode: CompletionMode, channel: CompletionChannel) {
  return channelsByMode[mode].includes(channel);
}

function modeFromChannels(system: boolean, tone: boolean): CompletionMode {
  if (system) return tone ? "both" : "system";
  return tone ? "tone" : "off";
}

export function getCompletionMode(): CompletionMode {
  if (typeof window === "undefined") return "system";
  if (unsavedMode !== undefined) return unsavedMode;
  try {
    const stored = window.localStorage.getItem(COMPLETION_MODE_STORAGE_KEY);
    if (stored !== null) {
      const channels: unknown = JSON.parse(stored);
      if (
        Array.isArray(channels) &&
        channels.every((value) => value === "system" || value === "tone")
      ) {
        return modeFromChannels(channels.includes("system"), channels.includes("tone"));
      }
    }
  } catch {
    // Older preferences still apply if the channel list cannot be read.
  }
  try {
    const legacy = window.localStorage.getItem(LEGACY_COMPLETION_MODE_STORAGE_KEY);
    if (legacy === "system" || legacy === "tone" || legacy === "off") return legacy;
  } catch {
    // Storage can be unavailable in hardened or private browser contexts.
  }
  return "system";
}

export function setCompletionMode(mode: CompletionMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(COMPLETION_MODE_STORAGE_KEY, JSON.stringify(channelsByMode[mode]));
    unsavedMode = undefined;
  } catch {
    unsavedMode = mode;
  }
  window.dispatchEvent(new Event(COMPLETION_MODE_EVENT));
}

export function toggleCompletionChannel(channel: CompletionChannel): CompletionMode {
  const mode = getCompletionMode();
  const next = modeFromChannels(
    completionChannelEnabled(mode, "system") !== (channel === "system"),
    completionChannelEnabled(mode, "tone") !== (channel === "tone"),
  );
  setCompletionMode(next);
  return next;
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
