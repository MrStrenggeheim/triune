// Modified for Triune.
// Cross-surface opener for the session fork/clone dialog. AppShell owns
// the dialog and its state (open flag + optional truncation point); this
// context lets descendants outside the header — e.g. ChatPage's
// per-message "Fork from here" action — open it with an
// `upToItemId`, which makes the fork copy history only up to and
// including the selected committed item.

import { createContext, useContext } from "react";
import type { ForkAccount } from "@/lib/sessionsApi";

export interface ForkDialogContextValue {
  /** Session described by canFork and disabledReason; scoped sources resolve their own checks. */
  currentSessionId?: string | null;
  /**
   * Whether the current session can be forked at all — mirrors the
   * header Fork menu's read-access gating.
   * Callers hide their fork affordance when false.
   */
  canFork: boolean;
  /** Visible but unavailable: callers disable the action and explain why. */
  disabledReason?: string;
  /**
   * Open the fork/clone dialog. With `upToItemId` set, the dialog
   * submits a truncated fork ("fork from this response"); without it,
   * a full clone (the session-menu behavior).
   * `sourceSessionId` overrides the URL session as the fork source.
   * `targetAgentId` preselects the agent the fork runs with.
   */
  openForkDialog: (opts?: {
    sourceSessionId?: string;
    targetAgentId?: string;
    targetAccount?: ForkAccount;
    upToItemId?: string;
    workspaceRecovery?: boolean;
  }) => void;
}

const ForkDialogContext = createContext<ForkDialogContextValue | null>(null);

export const ForkDialogContextProvider = ForkDialogContext.Provider;

/**
 * Hook for descendants of AppShell. Returns `null` outside the provider
 * (e.g. in isolated component tests), so callers should no-op or hide
 * the affordance when `null`.
 */
export function useForkDialog(): ForkDialogContextValue | null {
  return useContext(ForkDialogContext);
}
