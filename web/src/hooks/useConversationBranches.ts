// Modified for Triune.

import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse } from "@/lib/sessionsApi";
import { branchParent } from "@/lib/conversationBranches";
import { useResourceViewState } from "@/lib/panelFolder";
import { resourceViewStorageScope } from "@/lib/resourceViewStorage";
import { sessionRoutingHostId, setSessionHost, setSessionParent } from "@/lib/sessionHost";
import {
  retainSidebarPageRecency,
  retainSidebarUpdatedAt,
  sessionRowsPage,
} from "@/lib/sidebarData";
import type { ConversationsInfiniteData } from "@/lib/sessionListCache";
import { useRestartOnStaleCursor } from "@/lib/staleCursor";
import {
  applySessionTombstones,
  type Conversation,
  type ConversationsPage,
  type SessionSortBy,
} from "./useConversations";
import { useSessionUpdatesConnected } from "./useSessionUpdatesConnected";
import { FALLBACK_POLL_MS, usePollingInterval } from "./usePollingInterval";

export interface SidebarBranchState {
  rows: readonly Conversation[];
  expanded: ReadonlySet<string>;
  toggle: (id: string) => void;
  registerChildren: (id: string, rows: readonly Conversation[] | null) => void;
  visible: boolean;
  filter: string;
  sortBy: SessionSortBy;
  activeId?: string;
  openIds: readonly string[];
}
export const SidebarBranchContext = createContext<SidebarBranchState | null>(null);
const EMPTY_OPEN_IDS: readonly string[] = [];

async function fetchBranchPage(path: string, signal: AbortSignal): Promise<ConversationsPage> {
  const response = await authenticatedFetch(path, { signal });
  if (response.status === 403 || response.status === 404) return sessionRowsPage([]);
  if (!response.ok) throw await apiErrorFromResponse(response);
  const page = (await response.json()) as ConversationsPage;
  for (const row of page.data) {
    setSessionHost(row.id, sessionRoutingHostId(row.host_id, row.labels));
    setSessionParent(row.id, row.parent_session_id, row.labels);
  }
  return applySessionTombstones(page);
}

export function useSidebarBranchChildren(
  id: string,
  filter: string,
  sortBy: SessionSortBy,
  enabled: boolean,
) {
  const client = useQueryClient();
  const queryKey = ["conversation-branches", resourceViewStorageScope(), id, filter, sortBy];
  const refetchInterval = usePollingInterval({
    active: enabled,
    intervalMs: FALLBACK_POLL_MS,
    pushed: true,
  });
  const query = useInfiniteQuery({
    queryKey,
    enabled,
    retry: false,
    staleTime: 15_000,
    refetchInterval,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const params = new URLSearchParams({ visibility: filter, sort_by: sortBy, limit: "20" });
      if (pageParam) params.set("after", pageParam);
      const page = await fetchBranchPage(
        `/v1/sessions/${encodeURIComponent(id)}/branch-children?${params}`,
        signal,
      );
      return retainSidebarPageRecency(
        page,
        client.getQueryData<ConversationsInfiniteData>(queryKey)?.pages,
      );
    },
    getNextPageParam: (page, _pages, _cursor, cursors) =>
      page.has_more && page.last_id && !cursors.includes(page.last_id) ? page.last_id : undefined,
  });
  useRestartOnStaleCursor(queryKey);
  return query;
}

export function useConversationBranches({
  enabled,
  visible = true,
  ready = true,
  rows,
  knownRows = rows,
  activeId,
  filter,
  sortBy,
  openIds = EMPTY_OPEN_IDS,
}: {
  enabled: boolean;
  visible?: boolean;
  ready?: boolean;
  rows: readonly Conversation[];
  knownRows?: readonly Conversation[];
  activeId?: string;
  filter: string;
  sortBy: SessionSortBy;
  openIds?: readonly string[];
}): SidebarBranchState {
  const scope = resourceViewStorageScope();
  const client = useQueryClient();
  const connected = useSessionUpdatesConnected();
  const hasConnected = useRef(false);
  useEffect(() => {
    if (!enabled || !connected) return;
    if (hasConnected.current) {
      for (const key of ["conversation-branches", "conversation-branch-lineage"])
        void client.invalidateQueries({ queryKey: [key, scope] });
    }
    hasConnected.current = true;
  }, [client, connected, enabled, scope]);
  const [expanded, setExpanded] = useResourceViewState<ReadonlySet<string>>(
    "sidebar",
    enabled ? "conversation-tree" : undefined,
    "expanded",
    () => new Set(),
  );
  const [loaded, setLoaded] = useState(new Map<string, readonly Conversation[]>());
  const registerChildren = useCallback((id: string, children: readonly Conversation[] | null) => {
    setLoaded((previous) => {
      if (previous.get(id) === children || (!children && !previous.has(id))) return previous;
      const next = new Map(previous);
      if (children) next.set(id, children);
      else next.delete(id);
      return next;
    });
  }, []);
  const knownActive =
    rows.find((row) => row.id === activeId) ?? knownRows.find((row) => row.id === activeId);
  const needsLineage =
    enabled &&
    visible &&
    ready &&
    !!activeId &&
    !activeId.startsWith("temp:") &&
    (!knownActive || !!branchParent(knownActive));
  const refetchInterval = usePollingInterval({
    active: needsLineage,
    intervalMs: FALLBACK_POLL_MS,
    pushed: true,
  });
  const lineage = useQuery({
    queryKey: ["conversation-branch-lineage", scope, activeId],
    enabled: needsLineage,
    retry: false,
    staleTime: 30_000,
    refetchInterval,
    queryFn: async ({ signal }) => ({
      pages: [
        await fetchBranchPage(
          `/v1/sessions/${encodeURIComponent(activeId!)}/branch-lineage`,
          signal,
        ),
      ],
      pageParams: [undefined],
    }),
  });
  const branchRows = useMemo(() => {
    const result = new Map<string, Conversation>();
    const addRow = (row: Conversation) =>
      result.set(row.id, retainSidebarUpdatedAt(row, result.get(row.id)?.sidebar_updated_at));
    for (const row of lineage.data?.pages[0]?.data ?? []) addRow(row);
    for (const children of loaded.values()) for (const row of children) addRow(row);
    // Existing root/folder/pin rows carry optimistic rename, archive and project updates.
    for (const row of rows) addRow(row);
    return [...result.values()];
  }, [lineage.data, loaded, rows]);
  const toggle = useCallback(
    (id: string) =>
      setExpanded((previous) => {
        const next = new Set(previous);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    [setExpanded],
  );
  return useMemo(
    () => ({
      rows: branchRows,
      visible,
      expanded,
      toggle,
      registerChildren,
      filter,
      sortBy,
      activeId,
      openIds,
    }),
    [branchRows, visible, expanded, toggle, registerChildren, filter, sortBy, activeId, openIds],
  );
}
