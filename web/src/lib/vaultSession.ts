// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useSyncExternalStore } from "react";
import { getCurrentUserId, subscribeIdentity } from "./identity";
import { sessionUpdatesSocket } from "./sessionUpdatesSocket";
import type { Vault } from "./vault";

let current: Vault | undefined;
let generation = 0;
let watching = false;
const listeners = new Set<() => void>();

function endSession() {
  setSessionVault(undefined);
}

// The document outlives Settings, including while an unlock is in flight.
export function vaultSessionGeneration() {
  if (!watching) {
    watching = true;
    let viewer = getCurrentUserId();
    subscribeIdentity(() => {
      const next = getCurrentUserId();
      if (viewer !== next) endSession();
      viewer = next;
    });
    let connectedBefore = sessionUpdatesSocket.isConnected();
    sessionUpdatesSocket.subscribeStatus(() => {
      // The first connection can open after Settings has already loaded.
      if (connectedBefore || !sessionUpdatesSocket.isConnected()) endSession();
      connectedBefore = true;
    });
    window.addEventListener("pagehide", endSession);
    window.addEventListener("offline", endSession);
    window.addEventListener("online", endSession);
  }
  return generation;
}

export function setSessionVault(vault: Vault | undefined) {
  if (vault) {
    vaultSessionGeneration();
    if (vault.locked || current === vault) return;
  }
  generation++;
  const previous = current;
  current = vault;
  if (previous && !previous.locked) previous.lock();
  for (const listener of listeners) listener();
}

export function forgetLockedVault(vault: Vault) {
  if (current === vault) endSession();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSessionVault(): Vault | undefined {
  return useSyncExternalStore(subscribe, () => current);
}
