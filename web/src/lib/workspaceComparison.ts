// Modified for Triune.
import {
  readResourceViewState,
  writeResourceViewState,
  resourceViewStorageScope,
} from "./resourceViewStorage";
import { useResourceViewId } from "./panelFolder";
import { createContext, useCallback, useContext, useSyncExternalStore } from "react";

export interface WorkspaceComparison {
  source: "git" | "since" | "range" | "commit" | "agent" | "last-turn";
  base: string;
  target: string;
  /** A captured turn id, or current; omitted selects the latest completed turn. */
  turnId?: string;
  /** Chat whose captured history is being compared; never inferred from workspace transport. */
  sourceChatId?: string;
}

export interface ComparisonTurn {
  id: string;
  label: string;
  finished: boolean;
  initiating_message?: { item_id: string; excerpt: string; text?: string };
}

export interface ComparisonCommit {
  id: string;
  subject: string;
}

/** Git resolves this target for each comparison. Concrete selections store their SHA. */
export const LATEST_COMMIT_REF = "HEAD";

export const DEFAULT_WORKSPACE_COMPARISON: WorkspaceComparison = Object.freeze({
  source: "git",
  base: "HEAD",
  target: "WORKTREE",
});
/** A dock resource retains its opening comparison even when view preferences expire. */
export const InitialChangesComparisonContext = createContext<WorkspaceComparison | undefined>(
  undefined,
);

export function capturedTurnComparison(
  sourceChatId?: string,
  turnId?: string,
): WorkspaceComparison | undefined {
  return sourceChatId && turnId
    ? { source: "last-turn", base: "", target: "", sourceChatId, turnId }
    : undefined;
}
export type WorkspaceComparisonView = "files" | "changes";
export interface WorkspaceComparisonScope {
  viewId?: string;
  workspaceId?: string;
  conversationId?: string;
  view?: WorkspaceComparisonView;
}
export type WorkspaceComparisonIdentity = string | WorkspaceComparisonScope | undefined;

/** Strings retain the legacy Changes selection for session-bound callers. */
export function workspaceComparisonKey(identity: WorkspaceComparisonIdentity): string | undefined {
  const scope = typeof identity === "string" ? { conversationId: identity } : identity;
  const owner = scope?.workspaceId || scope?.conversationId;
  return owner
    ? JSON.stringify([
        scope?.workspaceId ? "workspace" : "chat",
        owner,
        scope?.view ?? "changes",
        ...(scope?.viewId ? [resourceViewStorageScope(), scope.viewId] : []),
      ])
    : undefined;
}

const STORAGE_KEY = "triune:workspace-comparisons:v1";
const MAX_SELECTIONS = 100;
function readSelections(): Map<string, WorkspaceComparison> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(stored)) return new Map();
    return new Map(
      stored
        .filter((entry): entry is [string, WorkspaceComparison] => {
          if (!Array.isArray(entry) || typeof entry[0] !== "string") return false;
          const value = entry[1];
          return (
            value &&
            ["git", "since", "range", "commit", "agent", "last-turn"].includes(value.source) &&
            typeof value.base === "string" &&
            typeof value.target === "string" &&
            (value.turnId === undefined || typeof value.turnId === "string") &&
            (value.sourceChatId === undefined || typeof value.sourceChatId === "string") &&
            (!isAgentComparison(value) || !!value.sourceChatId)
          );
        })
        .slice(-MAX_SELECTIONS)
        .map(([key, value]) => [key, Object.freeze({ ...value })]),
    );
  } catch {
    // Invalid or inaccessible browser storage leaves the default usable.
    return new Map();
  }
}
const selections = readSelections();
function persistSelections() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...selections]));
  } catch {
    // Keep in-memory selections when browser storage is unavailable or full.
  }
}
const listeners = new Set<() => void>();

export function getWorkspaceComparison(
  identity?: WorkspaceComparisonIdentity,
  fallback = DEFAULT_WORKSPACE_COMPARISON,
): WorkspaceComparison {
  const key = workspaceComparisonKey(identity);
  if (key && typeof identity === "object" && identity.viewId) {
    const saved = readResourceViewState<WorkspaceComparison>(`comparison:${key}`);
    return saved &&
      ["git", "since", "range", "commit", "agent", "last-turn"].includes(saved.source) &&
      typeof saved.base === "string" &&
      typeof saved.target === "string" &&
      (!isAgentComparison(saved) || !!saved.sourceChatId)
      ? saved
      : fallback;
  }
  return (key && selections.get(key)) || DEFAULT_WORKSPACE_COMPARISON;
}

export function setWorkspaceComparison(
  identity: WorkspaceComparisonIdentity,
  value: WorkspaceComparison,
  fallback = DEFAULT_WORKSPACE_COMPARISON,
) {
  const key = workspaceComparisonKey(identity);
  if (!key) return;
  const sourceChatId = typeof identity === "string" ? identity : identity?.conversationId;
  const next = isAgentComparison(value)
    ? { ...value, sourceChatId: value.sourceChatId || sourceChatId }
    : value;
  if (isAgentComparison(next) && !next.sourceChatId) return;
  const previous = getWorkspaceComparison(identity, fallback);
  if (
    previous.source === next.source &&
    previous.base === next.base &&
    previous.target === next.target &&
    previous.turnId === next.turnId &&
    previous.sourceChatId === next.sourceChatId
  )
    return;
  if (typeof identity === "object" && identity.viewId) {
    writeResourceViewState(`comparison:${key}`, Object.freeze({ ...next }));
  } else {
    selections.delete(key);
    selections.set(key, Object.freeze({ ...next }));
    if (selections.size > MAX_SELECTIONS) selections.delete(selections.keys().next().value!);
    persistSelections();
  }
  for (const listener of listeners) listener();
}

export function subscribeWorkspaceComparisons(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useWorkspaceComparison(identity?: WorkspaceComparisonIdentity) {
  const viewId = useResourceViewId(typeof identity === "object" ? identity.viewId : undefined);
  const workspaceId = typeof identity === "object" ? identity.workspaceId : undefined;
  const conversationId = typeof identity === "string" ? identity : identity?.conversationId;
  const view = typeof identity === "object" ? identity.view : undefined;
  const initialChanges = useContext(InitialChangesComparisonContext);
  const fallback = view !== "files" ? initialChanges : undefined;
  const comparison = useSyncExternalStore(
    subscribeWorkspaceComparisons,
    () => getWorkspaceComparison({ workspaceId, conversationId, view, viewId }, fallback),
    () => DEFAULT_WORKSPACE_COMPARISON,
  );
  const setComparison = useCallback(
    (value: WorkspaceComparison) => {
      if (isAgentComparison(value) && !conversationId) return;
      setWorkspaceComparison(
        { workspaceId, conversationId, view, viewId },
        isAgentComparison(value) ? { ...value, sourceChatId: conversationId } : value,
        fallback,
      );
    },
    [workspaceId, conversationId, view, viewId, fallback],
  );
  return { comparison, setComparison };
}

export function isAgentComparison(value: WorkspaceComparison) {
  return value.source === "agent" || value.source === "last-turn";
}

export function isRevisionComparison(value: WorkspaceComparison) {
  return value.source === "since" || value.source === "range" || value.source === "commit";
}

const FILE_SCOPES_STORAGE_KEY = "triune:file-comparison-scopes:v1";
function readFileScopes(): Map<string, WorkspaceComparisonView> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(FILE_SCOPES_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(stored)) return new Map();
    return new Map(
      stored
        .filter(
          (entry): entry is [string, WorkspaceComparisonView] =>
            Array.isArray(entry) &&
            typeof entry[0] === "string" &&
            (entry[1] === "files" || entry[1] === "changes"),
        )
        .slice(-MAX_SELECTIONS),
    );
  } catch {
    // Invalid or inaccessible browser storage leaves file origins unset.
    return new Map();
  }
}
const fileScopes = readFileScopes();
function fileScopeKey(identity: WorkspaceComparisonIdentity, path: string) {
  const owner = workspaceComparisonKey(
    typeof identity === "object" ? { ...identity, view: "changes" } : identity,
  );
  return owner && path ? JSON.stringify([owner, path]) : undefined;
}

/** Read a file tab's opening surface, independently of the current rail tab. */
export function getFileComparisonScope(
  identity: WorkspaceComparisonIdentity,
  path: string,
): WorkspaceComparisonView | undefined {
  const key = fileScopeKey(identity, path);
  return key ? fileScopes.get(key) : undefined;
}

/** Call inside the parent's accepted navigation, after its dirty-file guard. */
export function setFileComparisonScope(
  identity: WorkspaceComparisonIdentity,
  path: string,
  view: WorkspaceComparisonView,
): void {
  const key = fileScopeKey(identity, path);
  if (!key || fileScopes.get(key) === view) return;
  fileScopes.delete(key);
  fileScopes.set(key, view);
  if (fileScopes.size > MAX_SELECTIONS) fileScopes.delete(fileScopes.keys().next().value!);
  try {
    localStorage.setItem(FILE_SCOPES_STORAGE_KEY, JSON.stringify([...fileScopes]));
  } catch {
    // Keep file-tab provenance in memory when browser storage is unavailable.
  }
  for (const listener of listeners) listener();
}
