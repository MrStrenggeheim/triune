// Modified for Triune.
import {
  readResourceViewState,
  writeResourceViewState,
  resourceViewStorageScope,
} from "./resourceViewStorage";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useCallback,
  useRef,
  useState,
  useSyncExternalStore,
  type SetStateAction,
} from "react";
import { joinBrowseLocation, relativizeToWorkspace } from "@/lib/workspacePaths";

/** Presentation identity only; never use as a resource API or query identity. */
export const ResourceViewIdContext = createContext<string | undefined>(undefined);
export function useResourceViewId(viewId?: string) {
  const inherited = useContext(ResourceViewIdContext);
  return viewId ?? inherited;
}
export function panelFolderKey(owner: string | undefined, viewId?: string) {
  return owner && viewId
    ? JSON.stringify(["view", resourceViewStorageScope(), viewId, owner])
    : owner;
}
const stateListeners = new Set<() => void>();
function subscribeViewState(listener: () => void) {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}
/** Resource state follows its data owner. View preferences follow the pane across workspace changes. */
export function useResourceViewState<T>(
  owner: string | undefined,
  viewId: string | undefined,
  field: string,
  initial: T | (() => T),
  retention: "resource" | "view" = "resource",
) {
  const [local, setLocal] = useState(initial);
  const fallback = useRef(local);
  const scope = resourceViewStorageScope();
  const resourceKey = viewId ? JSON.stringify([scope, viewId, owner, field]) : undefined;
  const key = retention === "view" && viewId ? JSON.stringify([scope, viewId, field]) : resourceKey;
  const legacy = key !== resourceKey ? readResourceViewState<T>(`state:${resourceKey}`) : undefined;
  const value = useSyncExternalStore(
    subscribeViewState,
    () =>
      key
        ? (readResourceViewState<T>(`state:${key}`) ?? legacy ?? fallback.current)
        : fallback.current,
    () => fallback.current,
  );
  const setValue = useCallback(
    (next: SetStateAction<T>) => {
      if (!key) {
        setLocal(next);
        return;
      }
      const previous = readResourceViewState<T>(`state:${key}`) ?? legacy ?? fallback.current;
      writeResourceViewState(
        `state:${key}`,
        typeof next === "function" ? (next as (value: T) => T)(previous) : next,
      );
      for (const listener of stateListeners) listener();
    },
    [key, legacy],
  );
  useLayoutEffect(() => {
    if (key && legacy !== undefined && readResourceViewState(`state:${key}`) === undefined)
      setValue(legacy);
  }, [key, legacy, setValue]);
  return [key ? value : local, setValue] as const;
}

const locations = new Map<string, string>();
const listeners = new Set<() => void>();
export function subscribePanelFolder(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function readPanelFolder(owner: string | undefined): string | null {
  if (owner?.startsWith('["view",')) {
    const path = readResourceViewState<unknown>(`folder:${owner}`);
    return typeof path === "string" ? path : null;
  }
  return owner ? (locations.get(owner) ?? null) : null;
}
export function setPanelFolder(owner: string, path: string | null) {
  if (owner.startsWith('["view",')) writeResourceViewState(`folder:${owner}`, path ?? undefined);
  else if (path === null) locations.delete(owner);
  else locations.set(owner, path);
  for (const listener of listeners) listener();
}
/** Folder actions may supply a workspace-relative path; the browser stores absolute locations. */
export function setPanelSearchFolder(owner: string, scope: string, root?: string | null) {
  const path = scope && root && !scope.startsWith("/") ? joinBrowseLocation(root, scope) : scope;
  setPanelFolder(owner, path || null);
}
export function usePanelFolder(
  owner: string | undefined,
  root: string | null = null,
  explicitViewId?: string,
) {
  const viewId = useResourceViewId(explicitViewId);
  const key = panelFolderKey(owner, viewId);
  const folder = useSyncExternalStore(
    subscribePanelFolder,
    () => readPanelFolder(key),
    () => null,
  );
  return relativizeToWorkspace(folder, root);
}
export function readBrowseLocation(
  conversationId: string,
  root: string | null = null,
  workspaceId?: string,
  viewId?: string,
) {
  return relativizeToWorkspace(
    readPanelFolder(panelFolderKey(workspaceId ?? conversationId, viewId)),
    root,
  );
}
