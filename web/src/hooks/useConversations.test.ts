// Modified for Triune.
// Unit tests for the conversation-mutation HTTP helpers, plus the
// query-invalidation contract of the stop mutation hook.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationsInfiniteData } from "@/lib/sessionListCache";
import type { Session } from "@/lib/types";
import { ApiError } from "@/lib/sessionsApi";
import * as identity from "@/lib/identity";
import { useSessionUpdatesConnected } from "./useSessionUpdatesConnected";
import {
  deleteConversation,
  fetchConversationsPage,
  markSessionsDeleting,
  fetchAllArchivedProjectNames,
  fetchProjectSessionIds,
  renameConversation,
  useArchiveConversation,
  useArchiveProject,
  useBulkArchiveConversations,
  useBulkDeleteConversations,
  useBulkStopSessions,
  undoArchiveConversations,
  useConversations,
  useSessionSearch,
  useDeleteProject,
  useProjects,
  useProjectConfig,
  useProjectSessions,
  useRenameProject,
  useUpdateProjectConfig,
  useMoveToProject,
  useRenameConversation,
  useStopAndDeleteConversation,
  useStopSession,
  useTogglePinnedConversation,
  useReorderPinnedConversations,
  fetchPinnedConversations,
  clearSessionTombstones,
  markRecentlyCreated,
  clearRecentlyCreated,
  PINNED_CONVERSATIONS_KEY,
  type Conversation,
  type PinnedConversationsResult,
} from "./useConversations";
import { PINNED_LABEL_KEY, PROJECT_LABEL_KEY } from "@/lib/sessionListCache";
import { SidebarConfigContext, sidebarConfig } from "@/lib/sidebarConfig";
import { PINNED_CONVERSATION_IDS_STORAGE_KEY } from "@/shell/sidebarNav";

vi.mock("./useSessionUpdatesConnected", () => ({ useSessionUpdatesConnected: vi.fn() }));

function mockResponse(body: unknown, init?: { ok?: boolean; status?: number }): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    statusText: "OK",
    json: async () => body,
  } as unknown as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(useSessionUpdatesConnected).mockReturnValue(false);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearSessionTombstones();
  // Same for the recently-created keep-alive.
  clearRecentlyCreated();
});

describe("renameConversation", () => {
  // TRIUNE-FULL-AUDIT-a50689e2db8229
  it.skip("PATCHes /v1/sessions/{id} with the new title", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        id: "conv_abc",
        object: "conversation",
        title: "New name",
        created_at: 0,
        updated_at: 1,
        labels: {},
      }),
    );

    const result = await renameConversation("conv_abc", "New name");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/sessions/conv_abc");
    expect(init.method).toBe("PATCH");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({ title: "New name" });
    expect(result.title).toBe("New name");
  });

  // TRIUNE-FULL-AUDIT-8278ae7563392d
  it.skip("url-encodes the conversation id", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        id: "x",
        object: "conversation",
        title: "t",
        created_at: 0,
        updated_at: 0,
        labels: {},
      }),
    );
    await renameConversation("conv with space", "t");
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/sessions/conv%20with%20space");
  });

  // TRIUNE-FULL-AUDIT-e5de6743534c12
  it.skip("throws on non-2xx", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({}, { ok: false, status: 404 }));
    await expect(renameConversation("missing", "x")).rejects.toThrow(/404/);
  });

  // TRIUNE-FULL-AUDIT-c5fa082341e24b
  it.skip("surfaces the backend's rejection message, not the bare status line", async () => {
    // A storage backend that restricts title characters rejects the PATCH
    // with a structured envelope; that reason must reach the caller so the
    // failure toast can show it.
    fetchMock.mockResolvedValueOnce(
      mockResponse(
        {
          error_code: "INVALID_PARAMETER_VALUE",
          message: "Workspace items cannot contain the '/' character",
        },
        { ok: false, status: 400 },
      ),
    );
    await expect(renameConversation("conv_x", "release notes/2026-09")).rejects.toThrow(
      "Workspace items cannot contain the '/' character",
    );
  });
});

describe("useConversations refetch interval", () => {
  function renderConversationsHook(options?: Parameters<typeof useConversations>[2]) {
    fetchMock.mockResolvedValue(
      mockResponse({
        data: [],
        first_id: null,
        last_id: null,
        has_more: false,
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);

    renderHook(() => useConversations("", false, options), { wrapper });
    const query = queryClient.getQueryCache().find({
      queryKey: ["conversations", "", false],
    });
    return (query?.options as { refetchInterval?: unknown } | undefined)?.refetchInterval;
  }

  // TRIUNE-FULL-AUDIT-290d2ba851a112
  it.skip("does not poll by default while the updates stream is connected", () => {
    vi.mocked(useSessionUpdatesConnected).mockReturnValue(true);

    const interval = renderConversationsHook();

    // Non-sidebar consumers should not add steady `/v1/sessions` traffic
    // while the WebSocket is healthy.
    expect(interval).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-e35f36b2547229
  it.skip("keeps a low-rate HTTP reconciliation when explicitly requested", () => {
    vi.mocked(useSessionUpdatesConnected).mockReturnValue(true);

    const interval = renderConversationsHook({ reconcileWhileConnected: true });

    // The visible sidebar list opts in because the WebSocket only watches
    // ids already in the cache; without this, sessions created in another
    // tab/CLI never appear.
    expect(interval).toBe(60_000);
  });

  // TRIUNE-FULL-AUDIT-4cef645598c1ac
  it.skip("uses the disconnected fallback interval when the updates stream is down", () => {
    vi.mocked(useSessionUpdatesConnected).mockReturnValue(false);

    const interval = renderConversationsHook();

    // The disconnected path keeps the prior safety-poll cadence.
    expect(interval).toBe(45_000);
  });
});

describe("useConversations project filter", () => {
  function renderWithProject(project?: string) {
    fetchMock.mockResolvedValue(
      mockResponse({ data: [], first_id: null, last_id: null, has_more: false }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    renderHook(() => useConversations("", true, {}, project), { wrapper });
    return queryClient;
  }

  // TRIUNE-FULL-AUDIT-3b751c8b5a372b
  it.skip("sends project= alongside include_archived=true when a project is set", async () => {
    renderWithProject("Design");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    // The archived list must scope server-side, so both params reach the request.
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("include_archived=true");
    expect(url).toContain("project=Design");
    expect(url).toContain("visibility=all");
  });

  // TRIUNE-FULL-AUDIT-c9574761d98f03
  it.skip("url-encodes a project name with spaces", async () => {
    renderWithProject("My Project");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("project=My+Project");
  });

  // TRIUNE-FULL-AUDIT-b41dfc7fd288e2
  it.skip("omits project= when no project is set (all projects)", async () => {
    renderWithProject(undefined);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    // "All projects" must not send an empty project= (the server would read
    // that as "unfiled sessions only").
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("include_archived=true");
    expect(url).not.toContain("project=");
  });

  // TRIUNE-FULL-AUDIT-cd5e5e0bac91c9
  it.skip("coalesces an empty-string project into 'all projects' (base key, no project= param)", async () => {
    const queryClient = renderWithProject("");

    // No distinct four-element "" variant: it shares the base three-element key,
    // so key, request, and cache-membership all agree "all projects".
    const keys = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey as unknown[]);
    expect(keys).toContainEqual(["conversations", "", true]);
    expect(keys.every((k) => k.length === 3)).toBe(true);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0] as string).not.toContain("project=");
  });

  // TRIUNE-FULL-AUDIT-ef7296c8edf690
  it.skip("forwards a project literally named __all__ as project=__all__", async () => {
    renderWithProject("__all__");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("project=__all__");
  });
});

describe.each([undefined, "updated_at", "created_at"] as const)(
  "fetchConversationsPage sorting %s",
  (sortBy) => {
    // TRIUNE-FULL-AUDIT-6e977c85e90034
    it.skip.each([undefined, "mine", "shared", "archived"] as const)(
      "sends explicit visibility for %s",
      async (visibility) => {
        fetchMock.mockResolvedValueOnce(
          mockResponse({ data: [], first_id: null, last_id: null, has_more: false }),
        );
        const queryClient = new QueryClient();

        await fetchConversationsPage({
          searchQuery: "",
          includeArchived: false,
          visibility,
          sortBy,
          queryClient,
        });

        const params = new URL(String(fetchMock.mock.calls[0][0]), "http://localhost").searchParams;
        expect(params.get("visibility")).toBe(visibility ?? "all");
        expect(params.get("sort_by")).toBe(sortBy ?? "updated_at");
        expect(params.get("order")).toBe("desc");
        expect(params.has("include_side_chats")).toBe(false);
        expect(params.has("kind")).toBe(false);
        queryClient.clear();
      },
    );
  },
);

it.each(["all", "title", "content"] as const)(
  "includes authorized branch discovery in %s searches without losing filters or pagination",
  async (searchScope) => {
    const children = [
      conversation({
        id: "subchat",
        title: "Source child",
        labels: { "triune.side_chat": "true" },
        parent_session_id: "parent",
      }),
      conversation({ id: "delegate", title: "Delegate source", parent_session_id: "parent" }),
    ];
    fetchMock.mockResolvedValueOnce(
      mockResponse({ data: children, first_id: "subchat", last_id: "delegate", has_more: true }),
    );
    const queryClient = new QueryClient();
    const page = await fetchConversationsPage({
      searchQuery: "source",
      searchScope,
      after: "prior",
      project: "Project name",
      visibility: "shared",
      includeArchived: true,
      queryClient,
    });
    const params = new URL(String(fetchMock.mock.calls[0][0]), "http://localhost").searchParams;
    expect(params.get("include_side_chats")).toBe("true");
    expect(params.get("kind")).toBe("any");
    expect(params.get("search_query")).toBe("source");
    expect(params.get("search_scope")).toBe(searchScope === "all" ? null : searchScope);
    expect(params.get("visibility")).toBe("shared");
    expect(params.get("project")).toBe("Project name");
    expect(params.get("after")).toBe("prior");
    expect(params.get("include_archived")).toBe("true");
    expect(page.data).toEqual(children);
    expect(page.has_more).toBe(true);
    queryClient.clear();
  },
);

describe("useSessionSearch", () => {
  function renderGroup(searchQuery: string, scope: "title" | "content") {
    fetchMock.mockResolvedValue(
      mockResponse({ data: [], first_id: null, last_id: null, has_more: false }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    renderHook(() => useSessionSearch(searchQuery, scope, { limit: 8 }), { wrapper });
  }

  it.each(["title", "content"] as const)("requests the %s group of a search", async (scope) => {
    renderGroup("kestrel", scope);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    const params = new URL(url, "http://localhost").searchParams;
    expect(params.get("search_query")).toBe("kestrel");
    expect(params.get("search_scope")).toBe(scope);
    expect(params.get("include_side_chats")).toBe("true");
    expect(params.get("kind")).toBe("any");
    expect(params.get("limit")).toBe("8");
  });

  // TRIUNE-FULL-AUDIT-9e13f5360bd026
  it.skip("does not fetch for an empty query", async () => {
    renderGroup("", "title");
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("useConversations search timeout", () => {
  function renderSearch(searchQuery: string) {
    fetchMock.mockResolvedValue(
      mockResponse({ data: [], first_id: null, last_id: null, has_more: false }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    renderHook(() => useConversations(searchQuery, true), { wrapper });
    return queryClient;
  }

  // TRIUNE-FULL-AUDIT-f9d553bc098a22
  it.skip("bounds a search fetch with an AbortSignal", async () => {
    renderSearch("linear");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    // A search request can hang if its server-side index is missing, so it
    // carries a timeout signal; the URL still requests the search.
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("search_query=linear");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  // TRIUNE-FULL-AUDIT-17b5bd035f9540
  it.skip("does not bound an ordinary (non-search) list fetch", async () => {
    renderSearch("");
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    // Plain pagination is indexed/fast; adding a deadline could abort a
    // legitimately larger page, so no signal is attached.
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).not.toContain("search_query=");
    expect(init.signal).toBeUndefined();
  });

  it("does not retry a client-side search timeout, but retries other errors", () => {
    const queryClient = renderSearch("linear");
    const query = queryClient.getQueryCache().find({
      queryKey: ["conversations", "linear", true],
    });
    const retry = (query?.options as { retry?: unknown } | undefined)?.retry as (
      failureCount: number,
      error: unknown,
    ) => boolean;
    expect(typeof retry).toBe("function");

    // A fired AbortSignal.timeout rejects with a TimeoutError DOMException —
    // terminal, so retrying would only re-arm the same slow request.
    const timeoutError = new DOMException("timeout", "TimeoutError");
    expect(retry(0, timeoutError)).toBe(false);

    // A genuine server/network error still retries (up to the default cap).
    expect(retry(0, new Error("500 Internal Server Error"))).toBe(true);
    expect(retry(3, new Error("500 Internal Server Error"))).toBe(false);
  });
});

describe("useConversations stale cursor", () => {
  function page(body: unknown) {
    return mockResponse(body);
  }

  it("restarts the walk from page 1 when a page cursor goes stale", async () => {
    // Page 1, then a session deleted mid-scroll kills the page-2 cursor. The
    // sidebar must reload from the top, not render the raw 400.
    fetchMock
      .mockResolvedValueOnce(
        page({ data: [{ id: "a" }], first_id: "a", last_id: "a", has_more: true }),
      )
      .mockResolvedValueOnce(
        mockResponse(
          { error: { code: "stale_cursor", message: "cursor 'a' no longer exists" } },
          { ok: false, status: 400 },
        ),
      )
      .mockResolvedValue(
        page({ data: [{ id: "b" }], first_id: "b", last_id: "b", has_more: false }),
      );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);

    const { result } = renderHook(() => useConversations("", false), { wrapper });
    await waitFor(() => expect(result.current.data?.pages.length).toBe(1));
    await act(async () => {
      await result.current.fetchNextPage();
    });

    // The reset drops the stale page set and re-walks from no cursor.
    await waitFor(() => expect(result.current.error).toBeNull());
    await waitFor(() => expect(result.current.data?.pages.length).toBe(1));
    const lastUrl = fetchMock.mock.calls.at(-1)![0] as string;
    expect(lastUrl).not.toContain("after=");
  });

  it("does not retry a stale cursor in place", () => {
    fetchMock.mockResolvedValue(
      mockResponse({ data: [], first_id: null, last_id: null, has_more: false }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    renderHook(() => useConversations("", false), { wrapper });

    const query = queryClient.getQueryCache().find({ queryKey: ["conversations", "", false] });
    const retry = (query?.options as { retry?: unknown } | undefined)?.retry as (
      failureCount: number,
      error: unknown,
    ) => boolean;
    // Reissuing the same dead cursor fails identically, so the restart owns
    // the recovery instead.
    expect(retry(0, new ApiError("gone", 400, "stale_cursor"))).toBe(false);
    expect(retry(0, new ApiError("bad", 400, "invalid_input"))).toBe(true);
  });
});

describe("fetchAllArchivedProjectNames", () => {
  // TRIUNE-FULL-AUDIT-89416ebb52c039
  it.skip("pages through all archived sessions and returns distinct sorted project names", async () => {
    fetchMock
      .mockResolvedValueOnce(
        mockResponse({
          data: [
            { id: "a", archived: true, labels: { triune_project: "Beta" } },
            // Defensively ignore active rows if a server ignores the visibility filter.
            { id: "b", archived: false, labels: { triune_project: "Zeta" } },
            // Archived but unfiled — no project label to collect.
            { id: "c", archived: true, labels: {} },
          ],
          first_id: "a",
          last_id: "c",
          has_more: true,
        }),
      )
      .mockResolvedValueOnce(
        mockResponse({
          data: [
            { id: "d", archived: true, owner: "bob", labels: { triune_project: "Alpha" } },
            // Duplicate project across pages collapses to one entry.
            { id: "e", archived: true, labels: { triune_project: "Beta" } },
          ],
          first_id: "d",
          last_id: "e",
          has_more: false,
        }),
      );

    const names = await fetchAllArchivedProjectNames();

    // Distinct + sorted; active and unfiled rows contribute nothing.
    expect(names).toEqual(["Alpha", "Beta"]);
    // Page 1: archived, large page size, no project filter, no cursor.
    const url1 = fetchMock.mock.calls[0][0] as string;
    expect(url1).toContain("include_archived=true");
    expect(url1).toContain("limit=100");
    expect(url1).not.toContain("project=");
    expect(url1).not.toContain("after=");
    // Page 2 follows the previous page's last_id cursor.
    expect(fetchMock.mock.calls[1][0]).toContain("after=c");
    expect(
      fetchMock.mock.calls.map(([url]) =>
        new URL(String(url), "http://localhost").searchParams.get("visibility"),
      ),
    ).toEqual(["archived", "archived"]);
  });

  // TRIUNE-FULL-AUDIT-1c30e2d776fc99
  it.skip("stops after one request when the first page has no more", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ data: [], first_id: null, last_id: null, has_more: false }),
    );

    const names = await fetchAllArchivedProjectNames();

    expect(names).toEqual([]);
    // No first-class memberships collected → no projects list call either.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-0795cee2230e03
  it.skip("dual-reads first-class project_id membership for sessions born without the label", async () => {
    fetchMock
      .mockResolvedValueOnce(
        mockResponse({
          data: [
            // Born filed via project_id at create — carries no triune_project label.
            { id: "a", archived: true, labels: {}, project_id: "p_alpha" },
            // Legacy label-only membership still counts alongside it.
            { id: "b", archived: true, labels: { triune_project: "Beta" } },
            // Active first-class member — not filterable on the Archived page.
            { id: "c", archived: false, labels: {}, project_id: "p_other" },
            // Archived member of a since-deleted project — dropped silently.
            { id: "d", archived: true, labels: {}, project_id: "p_deleted" },
          ],
          first_id: "a",
          last_id: "d",
          has_more: false,
        }),
      )
      .mockResolvedValueOnce(
        mockResponse({
          data: [
            { id: "p_alpha", name: "Alpha", archived: true },
            { id: "p_other", name: "Other" },
          ],
        }),
      );

    const names = await fetchAllArchivedProjectNames();

    expect(names).toEqual(["Alpha", "Beta"]);
    // The id→name resolution is one projects list call after the scan.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe("/v1/projects?include_archived=true");
  });
});

describe("useRenameProject", () => {
  function renderRenameHook() {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useRenameProject(), { wrapper });
  }

  // Regression: promoting a label-only folder must return the created id so a
  // follow-up icon write targets that row instead of re-creating it (409).
  // TRIUNE-FULL-AUDIT-c3362df36f83e9
  it.skip("creates and returns the new id when promoting a label-only folder", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ id: "proj_new", name: "Renamed" })); // POST create
    fetchMock.mockResolvedValueOnce(
      mockResponse({ data: [], first_id: null, last_id: null, has_more: false }), // members page
    );

    const { result } = renderRenameHook();
    const id = await result.current.mutateAsync({ id: null, oldName: "old", newName: "Renamed" });

    expect(id).toBe("proj_new");
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/projects");
  });

  // TRIUNE-FULL-AUDIT-f626e35f156298
  it.skip("returns the existing id for a first-class rename", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ id: "proj_1", name: "Renamed" })); // PATCH rename
    fetchMock.mockResolvedValueOnce(
      mockResponse({ data: [], first_id: null, last_id: null, has_more: false }),
    );

    const { result } = renderRenameHook();
    const id = await result.current.mutateAsync({
      id: "proj_1",
      oldName: "old",
      newName: "Renamed",
    });

    expect(id).toBe("proj_1");
  });
});

describe("deleteConversation", () => {
  // TRIUNE-FULL-AUDIT-455d6f9c66b209
  it.skip("DELETEs /v1/sessions/{id}", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ deleted: true }));

    await deleteConversation("conv_abc");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/sessions/conv_abc");
    expect(init.method).toBe("DELETE");
  });

  // TRIUNE-FULL-AUDIT-051451f7125676
  it.skip("appends ?delete_branch=true when deleteBranch is set", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ deleted: true }));

    await deleteConversation("conv_abc", true);

    // The opt-in branch-cleanup flag must reach the server as a query
    // param; without it the worktree/branch would never be removed.
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/sessions/conv_abc?delete_branch=true");
    expect(init.method).toBe("DELETE");
  });

  // TRIUNE-FULL-AUDIT-46bc2d04061621
  it.skip("omits the query param when deleteBranch is false (default)", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ deleted: true }));

    await deleteConversation("conv_abc");

    // Default delete must NOT carry the flag, so a plain delete never
    // triggers irreversible branch cleanup.
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/sessions/conv_abc");
  });

  // TRIUNE-FULL-AUDIT-59b13f51437f0d
  it.skip("throws on non-2xx", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({}, { ok: false, status: 404 }));
    await expect(deleteConversation("missing")).rejects.toThrow(/404/);
  });

  it("surfaces the server error message instead of a bare 404 status line", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse(
        {
          error: {
            code: "conflict",
            message:
              "Cannot delete worktree — runner offline. Delete session only (delete_branch=false) or wait for the runner to reconnect.",
          },
        },
        { ok: false, status: 409 },
      ),
    );
    await expect(deleteConversation("conv_abc", true)).rejects.toThrow(/runner offline/);
  });
});

describe("useStopAndDeleteConversation stops the running session first", () => {
  function renderDeleteHook() {
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useStopAndDeleteConversation(), { wrapper });
  }

  // TRIUNE-FULL-AUDIT-9007119239047c
  it.skip("POSTs stop_session, THEN DELETEs the session", async () => {
    // Call 1: stop_session → {queued:false}. Call 2: DELETE → {deleted:true}.
    fetchMock.mockResolvedValueOnce(mockResponse({ queued: false }));
    fetchMock.mockResolvedValueOnce(mockResponse({ deleted: true }));

    const { result } = renderDeleteHook();
    result.current.mutate({ id: "conv_x" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Exactly two requests, in order: stop first, delete second. If the
    // stop call is missing, the running agent (claude-native tmux pane /
    // host-spawned runner) keeps executing orphaned after the delete —
    // the bug this hook closes.
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [stopUrl, stopInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(stopUrl).toBe("/v1/sessions/conv_x/events");
    expect(stopInit.method).toBe("POST");
    expect(JSON.parse(stopInit.body as string)).toEqual({ type: "stop_session", data: {} });

    const [delUrl, delInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(delUrl).toBe("/v1/sessions/conv_x");
    expect(delInit.method).toBe("DELETE");
  });

  // TRIUNE-FULL-AUDIT-51500c3761d60e
  it.skip("still DELETEs when the stop fails (best-effort)", async () => {
    // Stop returns a non-2xx (offline/wedged runner). The delete must
    // still go out and the mutation must succeed.
    fetchMock.mockResolvedValueOnce(mockResponse({}, { ok: false, status: 503 }));
    fetchMock.mockResolvedValueOnce(mockResponse({ deleted: true }));

    const { result } = renderDeleteHook();
    result.current.mutate({ id: "conv_x", deleteBranch: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Two calls means the mutation attempted stop and still issued DELETE
    // after the stop failed; one would skip either step, while three or more
    // would duplicate network work.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A swallowed stop failure must not abort the delete: the row has to
    // disappear from the UI regardless. The deleteBranch flag still rides
    // through to the DELETE query string.
    const [delUrl, delInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(delUrl).toBe("/v1/sessions/conv_x?delete_branch=true");
    expect(delInit.method).toBe("DELETE");
  });
});

// Shared cache-seeding helpers for the delete-eviction and rename-patching
// suites below. The default title is what the rename tests overwrite; the
// delete tests never read it.

/** Minimal sidebar row for seeding list caches. */
function conversation(overrides: Partial<Conversation> & { id: string }): Conversation {
  return {
    object: "conversation",
    title: "Old name",
    created_at: 0,
    updated_at: 100,
    labels: {},
    permission_level: null,
    ...overrides,
  };
}

/** Single-page infinite-query cache value holding the given rows. */
function infinitePage(rows: Conversation[]): ConversationsInfiniteData {
  return {
    pages: [
      {
        data: rows,
        first_id: rows[0]?.id ?? null,
        last_id: rows[rows.length - 1]?.id ?? null,
        has_more: false,
      },
    ],
    pageParams: [undefined],
  };
}

describe("useStopAndDeleteConversation cache eviction", () => {
  /**
   * Seed the caches a delete touches and render the hook.
   *
   * @param deleteResult - What the DELETE resolves to. Pass a pending
   *   promise to hold the mutation in flight, or a non-ok response to
   *   exercise the rollback.
   */
  function seedAndDelete(
    deleteResult: Response | Promise<Response> = mockResponse({ deleted: true }),
  ) {
    // Call 1: stop_session → {queued:false}. Call 2: the DELETE.
    fetchMock.mockResolvedValueOnce(mockResponse({ queued: false }));
    fetchMock.mockImplementationOnce(() => Promise.resolve(deleteResult));
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    // Two list variants (default sidebar + archived view), a project folder's
    // own paginated list, plus the two long-lived per-session caches that can
    // resurrect a deleted row.
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_x" }), conversation({ id: "conv_other" })]),
    );
    queryClient.setQueryData(
      ["conversations", "", true],
      infinitePage([conversation({ id: "conv_x" })]),
    );
    queryClient.setQueryData(
      ["project-sessions", "Sprint 42"],
      infinitePage([conversation({ id: "conv_x" }), conversation({ id: "conv_sibling" })]),
    );
    queryClient.setQueryData(["conversation-backfill", "conv_x"], conversation({ id: "conv_x" }));
    queryClient.setQueryData(["session", "conv_x"], {
      id: "conv_x",
      agentId: "ag_1",
      agentName: null,
      status: "idle",
      createdAt: 0,
      title: "A session",
      items: [],
      permissionLevel: null,
      parentSessionId: null,
      subAgentName: null,
      kind: "default",
    } satisfies Session);
    // The deleted session is also pinned. The Pinned section reads a sibling
    // cache the ["conversations"] sweep skips, so delete must drop it here too.
    queryClient.setQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY, {
      conversations: [conversation({ id: "conv_x" }), conversation({ id: "conv_pinned_other" })],
      filterHonored: true,
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useStopAndDeleteConversation(), { wrapper });
    return { queryClient, rendered };
  }

  // TRIUNE-FULL-AUDIT-dc027a33d00c86
  it.skip("removes the deleted row from every cached list variant in place", async () => {
    const { queryClient, rendered } = seedAndDelete();

    rendered.result.current.mutate({ id: "conv_x" });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    for (const includeArchived of [false, true]) {
      const data = queryClient.getQueryData<ConversationsInfiniteData>([
        "conversations",
        "",
        includeArchived,
      ]);
      // The deleted row must be gone from the cached pages themselves —
      // this splice is what makes the sidebar row disappear, since the
      // hook deliberately never refetches the list (see below).
      expect(data!.pages[0].data.find((c) => c.id === "conv_x")).toBeUndefined();
    }
    // Unrelated rows must survive the splice untouched.
    const base = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    expect(base!.pages[0].data.map((c) => c.id)).toEqual(["conv_other"]);

    // The project folder's own list is patched too, so a filed session
    // disappears from its folder without a refresh — its sibling stays.
    const folder = queryClient.getQueryData<ConversationsInfiniteData>([
      "project-sessions",
      "Sprint 42",
    ]);
    expect(folder!.pages[0].data.map((c) => c.id)).toEqual(["conv_sibling"]);
  });

  // TRIUNE-FULL-AUDIT-c4ec3118474b48
  it.skip("drops the backfill and session snapshot caches", async () => {
    const { queryClient, rendered } = seedAndDelete();

    rendered.result.current.mutate({ id: "conv_x" });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    // The pinned-row backfill query remounts the moment the id leaves
    // the paginated pages; a still-fresh (staleTime 60s) cached entry
    // here would re-add the deleted session to the Pinned section until
    // a full page reload — the bug this eviction fixes.
    expect(queryClient.getQueryData(["conversation-backfill", "conv_x"])).toBeUndefined();
    // The open-chat snapshot must go too so a later visit to /c/{id}
    // can't render the deleted session from cache.
    expect(queryClient.getQueryData(["session", "conv_x"])).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-a478130db2bd04
  it.skip("drops a deleted pinned session from the sibling pinned cache", async () => {
    const { queryClient, rendered } = seedAndDelete();

    rendered.result.current.mutate({ id: "conv_x" });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    // The Pinned section renders from PINNED_CONVERSATIONS_KEY, a sibling of
    // ["conversations"] that the delete sweep deliberately skips — so without
    // an explicit patch the deleted row lingers in Pinned until a reload.
    const pinned = queryClient.getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY);
    expect(pinned!.conversations.map((c) => c.id)).toEqual(["conv_pinned_other"]);
    // The patch preserves the query's filterHonored flag.
    expect(pinned!.filterHonored).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-a3d4668ce3c74d
  it.skip("drops the row before the DELETE resolves (optimistic)", async () => {
    // Hold the DELETE open so the assertions land while it's still in
    // flight. This is the whole point of the optimistic path: the sidebar
    // repaints now, not after seconds of server-side teardown (stop,
    // runner resources, worktree, managed sandbox).
    let settleDelete = (_res: Response) => {};
    const pendingDelete = new Promise<Response>((resolve) => {
      settleDelete = resolve;
    });
    const { queryClient, rendered } = seedAndDelete(pendingDelete);

    rendered.result.current.mutate({ id: "conv_x" });
    await waitFor(() => {
      const data = queryClient.getQueryData<ConversationsInfiniteData>([
        "conversations",
        "",
        false,
      ]);
      expect(data!.pages[0].data.map((c) => c.id)).toEqual(["conv_other"]);
    });
    // Still un-settled: the row left the list on the strength of the
    // request alone.
    expect(rendered.result.current.isPending).toBe(true);

    settleDelete(mockResponse({ deleted: true }));
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));
  });

  // TRIUNE-FULL-AUDIT-ffd1d959ea5e48
  it.skip("keeps the row out of a list refetch that lands mid-delete", async () => {
    let settleDelete = (_res: Response) => {};
    const pendingDelete = new Promise<Response>((resolve) => {
      settleDelete = resolve;
    });
    const { queryClient, rendered } = seedAndDelete(pendingDelete);

    rendered.result.current.mutate({ id: "conv_x" });
    await waitFor(() => expect(rendered.result.current.isPending).toBe(true));

    // The server still lists the session — the DELETE hasn't landed, and
    // the search-indexed deployment lags further still. Any list fetch in
    // this window (the reconcile poll, a WS-triggered refetch, a search)
    // must not repaint the row the user just deleted.
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        object: "list",
        data: [
          { id: "conv_x", object: "conversation", title: "Doomed", created_at: 0, updated_at: 5 },
          { id: "conv_other", object: "conversation", title: "Kept", created_at: 0, updated_at: 4 },
        ],
        first_id: "conv_x",
        last_id: "conv_other",
        has_more: false,
      }),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    // An unseeded query variant, so this really hits the network rather
    // than reading the already-spliced cache.
    const list = renderHook(() => useConversations("doomed"), { wrapper });
    await waitFor(() => expect(list.result.current.data).toBeDefined());
    expect(fetchMock.mock.calls.at(-1)![0]).toContain("search_query=doomed");
    expect(list.result.current.data!.pages[0].data.map((c) => c.id)).toEqual(["conv_other"]);

    settleDelete(mockResponse({ deleted: true }));
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));
  });

  it("puts the row back when the delete fails", async () => {
    const { queryClient, rendered } = seedAndDelete(mockResponse({}, { ok: false, status: 500 }));
    // The restored row carries no failure state of its own (it unmounted
    // when it was spliced out), so the toast is the only signal the user
    // gets that the delete didn't land.
    const toasts: string[] = [];
    window.addEventListener("triune:toast", (e) => {
      toasts.push(String((e as CustomEvent<{ content: unknown }>).detail.content));
    });

    rendered.result.current.mutate({ id: "conv_x" });
    await waitFor(() => expect(rendered.result.current.isError).toBe(true));

    // Named, so a user who deleted several sessions knows which came back.
    expect(toasts).toEqual(["Couldn't delete Old name — it's back in the sidebar."]);

    // The session still exists, so every list it was optimistically
    // removed from must show it again — including the project folder and
    // the sibling Pinned cache.
    const base = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    expect(base!.pages[0].data.map((c) => c.id)).toEqual(["conv_x", "conv_other"]);
    const folder = queryClient.getQueryData<ConversationsInfiniteData>([
      "project-sessions",
      "Sprint 42",
    ]);
    expect(folder!.pages[0].data.map((c) => c.id)).toEqual(["conv_x", "conv_sibling"]);
    const pinned = queryClient.getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY);
    expect(pinned!.conversations.map((c) => c.id)).toEqual(["conv_x", "conv_pinned_other"]);
    // The per-session caches survive a failed delete — the session is still
    // there to open.
    expect(queryClient.getQueryData(["session", "conv_x"])).toBeDefined();
  });

  it("puts the runner-offline worktree message on the restore toast, not a 404", async () => {
    const { rendered } = seedAndDelete(
      mockResponse(
        {
          error: {
            code: "conflict",
            message:
              "Cannot delete worktree — runner offline. Delete session only (delete_branch=false) or wait for the runner to reconnect.",
          },
        },
        { ok: false, status: 409 },
      ),
    );
    const toasts: string[] = [];
    window.addEventListener("triune:toast", (e) => {
      toasts.push(String((e as CustomEvent<{ content: unknown }>).detail.content));
    });

    rendered.result.current.mutate({ id: "conv_x", deleteBranch: true });
    await waitFor(() => expect(rendered.result.current.isError).toBe(true));

    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain("Couldn't delete Old name — it's back in the sidebar.");
    expect(toasts[0]).toContain("runner offline");
    expect(toasts[0]).toContain("delete_branch=false");
    expect(toasts[0]).not.toMatch(/\b404\b/);
  });

  // TRIUNE-FULL-AUDIT-6339d1c074704d
  it.skip("does not refetch the conversations list, but does refresh the project list", async () => {
    const { queryClient, rendered } = seedAndDelete();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    rendered.result.current.mutate({ id: "conv_x" });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    // An immediate conversations refetch races the server's async search-index
    // reindex of the delete and can resurrect the just-deleted row (the bug
    // this hook shape fixes) — so the list is patched in place, never
    // invalidated.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ["conversations"] });
    // The project list IS refreshed (DB-direct, no reindex race) so a project
    // emptied by the delete drops its now-empty folder without a reload.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["projects"] });
  });
});

describe("recently-created keep-alive", () => {
  const listResponse = (ids: string[]) =>
    mockResponse({
      object: "list",
      data: ids.map((id) => ({
        id,
        object: "conversation",
        title: id,
        created_at: 0,
        updated_at: 1,
      })),
      first_id: ids[0] ?? null,
      last_id: ids.at(-1) ?? null,
      has_more: false,
    });

  // TRIUNE-FULL-AUDIT-e2b158df073d02
  it.skip("keeps a just-created session in the first-page fetch until the index catches up", async () => {
    // The session was just created and eagerly inserted, but the search-indexed
    // list fetch lags and comes back without it.
    markRecentlyCreated({
      id: "conv_new",
      object: "conversation",
      title: "New",
      created_at: 0,
      updated_at: 9,
      labels: {},
      permission_level: null,
    });
    fetchMock.mockResolvedValueOnce(listResponse(["conv_old"]));

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useConversations("", true, {}), { wrapper });

    // The lagging fetch omits conv_new, but the keep-alive prepends it so the
    // row doesn't flash out of the sidebar.
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data!.pages[0].data.map((c) => c.id)).toEqual(["conv_new", "conv_old"]);
  });

  // TRIUNE-FULL-AUDIT-ff75b199988403
  it.skip("drops the keep-alive (no duplicate) once the fetch returns the row", async () => {
    markRecentlyCreated({
      id: "conv_new",
      object: "conversation",
      title: "New",
      created_at: 0,
      updated_at: 9,
      labels: {},
      permission_level: null,
    });
    // The index has caught up: the fetch now includes conv_new itself.
    fetchMock.mockResolvedValueOnce(listResponse(["conv_new", "conv_old"]));

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useConversations("", true, {}), { wrapper });

    await waitFor(() => expect(result.current.data).toBeDefined());
    // No duplicate: the row appears once, from the server response.
    expect(result.current.data!.pages[0].data.map((c) => c.id)).toEqual(["conv_new", "conv_old"]);
  });

  // TRIUNE-FULL-AUDIT-48297c198a5f1b
  it.skip("injects the fresh cache row, not the stale snapshot (no title revert)", async () => {
    // Registered at create time with no title yet…
    markRecentlyCreated({
      id: "conv_new",
      object: "conversation",
      title: null,
      created_at: 0,
      updated_at: 9,
      labels: {},
      permission_level: null,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // …but a WS frame has since titled it in another cached list variant.
    queryClient.setQueryData(["conversations", "", false], {
      pages: [
        {
          data: [
            {
              id: "conv_new",
              object: "conversation",
              title: "Auto Title",
              created_at: 0,
              updated_at: 9,
              labels: {},
              permission_level: null,
            },
          ],
          first_id: "conv_new",
          last_id: "conv_new",
          has_more: false,
        },
      ],
      pageParams: [undefined],
    });
    // The lagging fetch (this variant) still omits conv_new.
    fetchMock.mockResolvedValueOnce(listResponse(["conv_old"]));

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useConversations("", true, {}), { wrapper });

    await waitFor(() => expect(result.current.data).toBeDefined());
    const injected = result.current.data!.pages[0].data.find((c) => c.id === "conv_new");
    // The WS-confirmed title wins over the frozen snapshot's null title.
    expect(injected?.title).toBe("Auto Title");
  });

  // TRIUNE-FULL-AUDIT-3e7912bb350c86
  it.skip("does not disarm the keep-alive when a sibling fetch already lists the row", async () => {
    markRecentlyCreated({
      id: "conv_new",
      object: "conversation",
      title: "New",
      created_at: 0,
      updated_at: 9,
      labels: {},
      permission_level: null,
    });
    // First list catches up (row present) — must NOT drop the global entry.
    fetchMock.mockResolvedValueOnce(listResponse(["conv_new", "conv_old"]));
    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result: r1 } = renderHook(() => useConversations("", true, {}), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client: qc1 }, children),
    });
    await waitFor(() => expect(r1.current.data).toBeDefined());

    // A second (still-lagging) list must still get the row from the keep-alive.
    fetchMock.mockResolvedValueOnce(listResponse(["conv_old"]));
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result: r2 } = renderHook(() => useConversations("", true, {}), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client: qc2 }, children),
    });
    await waitFor(() => expect(r2.current.data).toBeDefined());
    expect(r2.current.data!.pages[0].data.map((c) => c.id)).toEqual(["conv_new", "conv_old"]);
  });
});

describe("useRenameConversation cache patching", () => {
  function seedAndRename() {
    // The PATCH response carries the server-confirmed new title and
    // bumped updated_at.
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        id: "conv_x",
        object: "conversation",
        title: "New name",
        created_at: 0,
        updated_at: 200,
        labels: {},
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    // Two list variants (default sidebar + archived view) plus the two
    // long-lived per-session caches the list patch doesn't cover.
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_x" }), conversation({ id: "conv_other" })]),
    );
    queryClient.setQueryData(
      ["conversations", "", true],
      infinitePage([conversation({ id: "conv_x" })]),
    );
    queryClient.setQueryData(["conversation-backfill", "conv_x"], conversation({ id: "conv_x" }));
    queryClient.setQueryData(["session", "conv_x"], {
      id: "conv_x",
      agentId: "ag_1",
      agentName: null,
      status: "idle",
      createdAt: 0,
      title: "Old name",
      items: [],
      permissionLevel: null,
      parentSessionId: null,
      subAgentName: null,
      kind: "default",
    } satisfies Session);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useRenameConversation(), { wrapper });
    return { queryClient, rendered };
  }

  // TRIUNE-FULL-AUDIT-c47456528960c8
  it.skip("patches the new title into every cached list variant in place", async () => {
    const { queryClient, rendered } = seedAndRename();

    rendered.result.current.mutate({ id: "conv_x", title: "New name" });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    for (const includeArchived of [false, true]) {
      const data = queryClient.getQueryData<ConversationsInfiniteData>([
        "conversations",
        "",
        includeArchived,
      ]);
      const row = data!.pages[0].data.find((c) => c.id === "conv_x")!;
      // Title AND updated_at must both land: the title is what the user
      // sees; updated_at drives the sidebar's client-side sort and the
      // unseen tracker's baseline comparison.
      expect(row.title).toBe("New name");
      expect(row.updated_at).toBe(200);
    }
    // Unrelated rows must survive the patch untouched.
    const base = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    expect(base!.pages[0].data.find((c) => c.id === "conv_other")!.title).toBe("Old name");
  });

  // TRIUNE-FULL-AUDIT-b8d4a9c4db2b9d
  it.skip("patches the backfill and session snapshot caches", async () => {
    const { queryClient, rendered } = seedAndRename();

    rendered.result.current.mutate({ id: "conv_x", title: "New name" });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    // staleTime 60s — without the patch a pinned row keeps the old
    // title for up to a minute.
    const backfill = queryClient.getQueryData<Conversation>(["conversation-backfill", "conv_x"]);
    expect(backfill!.title).toBe("New name");
    // staleTime Infinity — without the patch the open-chat header keeps
    // the old title until the next stream bind.
    const snapshot = queryClient.getQueryData<Session>(["session", "conv_x"]);
    expect(snapshot!.title).toBe("New name");
  });

  // TRIUNE-FULL-AUDIT-b3d03b51364371
  it.skip("does not refetch the list (no invalidation)", async () => {
    const { queryClient, rendered } = seedAndRename();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    rendered.result.current.mutate({ id: "conv_x", title: "New name" });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    // An immediate refetch races the server's search-index reindex of
    // the rename and can resurrect the old title (the bug this hook
    // shape fixes) — the only network call allowed is the PATCH itself.
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].method).toBe("PATCH");
  });

  // TRIUNE-FULL-AUDIT-37dbb8250fa520
  it.skip("cancels in-flight list queries so a stale reconcile can't clobber the new title", async () => {
    const { queryClient, rendered } = seedAndRename();
    const cancelSpy = vi.spyOn(queryClient, "cancelQueries");

    rendered.result.current.mutate({ id: "conv_x", title: "New name" });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    // onMutate must cancel both list-cache families before overlaying, or an
    // in-flight reconcile poll / WS-triggered fetch could resolve afterward
    // and overwrite the optimistic title with the stale search-indexed name.
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: ["conversations"] });
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: ["project-sessions"] });
  });

  // TRIUNE-FULL-AUDIT-8f8e7480ea2912
  it.skip("paints the new title optimistically before the PATCH resolves", async () => {
    // Hold the PATCH open so we can observe the cache between mutate() and
    // the server response — the window where the sidebar used to show the
    // stale name.
    let resolvePatch: (value: Response) => void = () => {};
    fetchMock.mockReset();
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolvePatch = resolve;
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_x" })]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useRenameConversation(), { wrapper });

    rendered.result.current.mutate({ id: "conv_x", title: "New name" });

    // Before the PATCH resolves, the cached row already shows the new title.
    await waitFor(() => {
      const data = queryClient.getQueryData<ConversationsInfiniteData>([
        "conversations",
        "",
        false,
      ]);
      expect(data!.pages[0].data.find((c) => c.id === "conv_x")!.title).toBe("New name");
    });

    resolvePatch(
      mockResponse({
        id: "conv_x",
        object: "conversation",
        title: "New name",
        created_at: 0,
        updated_at: 200,
        labels: {},
      }),
    );
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));
  });

  it("rolls back to the old title when the PATCH fails", async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(mockResponse({ error: "boom" }, { ok: false, status: 500 }));
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_x" })]),
    );
    queryClient.setQueryData(["conversation-backfill", "conv_x"], conversation({ id: "conv_x" }));
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useRenameConversation(), { wrapper });

    rendered.result.current.mutate({ id: "conv_x", title: "New name" });
    await waitFor(() => expect(rendered.result.current.isError).toBe(true));

    // A failed rename must not leave the optimistic title stranded in the
    // cache — the row reverts to what it showed before.
    const data = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    expect(data!.pages[0].data.find((c) => c.id === "conv_x")!.title).toBe("Old name");
    const backfill = queryClient.getQueryData<Conversation>(["conversation-backfill", "conv_x"]);
    expect(backfill!.title).toBe("Old name");
  });

  function renameAgainstFailure(response: Response) {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(response);
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_x" })]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useRenameConversation(), { wrapper });
    const toasts: string[] = [];
    window.addEventListener("triune:toast", (e) => {
      toasts.push(String((e as CustomEvent<{ content: unknown }>).detail.content));
    });
    return { rendered, toasts };
  }

  it("toasts when the rename fails, so the rollback isn't silent", async () => {
    const { rendered, toasts } = renameAgainstFailure(
      mockResponse({ error: "boom" }, { ok: false, status: 500 }),
    );

    rendered.result.current.mutate({ id: "conv_x", title: "New name" });
    await waitFor(() => expect(rendered.result.current.isError).toBe(true));

    // The inline editor unmounted on commit, so without a toast the row
    // just flickers back to the old name with no explanation at all.
    // Named with the attempted title; the bare status line is dropped.
    expect(toasts).toEqual([
      'Couldn\'t rename the session to "New name" — its previous name is back.',
    ]);
  });

  it("puts the storage backend's rejection on the toast, not a bare 400", async () => {
    const { rendered, toasts } = renameAgainstFailure(
      mockResponse(
        {
          error_code: "INVALID_PARAMETER_VALUE",
          message: "Workspace items cannot contain the '/' character",
        },
        { ok: false, status: 400 },
      ),
    );

    rendered.result.current.mutate({ id: "conv_x", title: "release notes/2026-09" });
    await waitFor(() => expect(rendered.result.current.isError).toBe(true));

    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain('rename the session to "release notes/2026-09"');
    expect(toasts[0]).toContain("Workspace items cannot contain the '/' character");
    expect(toasts[0]).not.toMatch(/\b400\b/);
  });

  // TRIUNE-FULL-AUDIT-321993312411a9
  it.skip("re-renders a subscribed list component with the new title before the PATCH resolves", async () => {
    // The cache-level assertions above prove onMutate writes the cache, but
    // not that a component reading it through useConversations actually
    // re-paints. This renders the real subscription + the real rename hook
    // together so a regression to server-first (or a stale subscription)
    // fails here — this is the path the user sees in the sidebar.
    let resolvePatch: (value: Response) => void = () => {};
    fetchMock.mockReset();
    // useConversations does an initial fetch on mount, then the PATCH.
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        data: [
          {
            id: "conv_x",
            object: "conversation",
            title: "Old name",
            created_at: 0,
            updated_at: 100,
            labels: {},
          },
        ],
        first_id: "conv_x",
        last_id: "conv_x",
        has_more: false,
      }),
    );
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolvePatch = resolve;
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    function Harness() {
      const { data } = useConversations();
      const rename = useRenameConversation();
      const title = data?.pages.flatMap((p) => p.data).find((c) => c.id === "conv_x")?.title;
      return createElement(
        "div",
        null,
        createElement("span", { "data-testid": "title" }, title ?? ""),
        createElement(
          "button",
          { onClick: () => rename.mutate({ id: "conv_x", title: "New name" }) },
          "rename",
        ),
      );
    }

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    render(createElement(Harness), { wrapper });

    // The list loads the old title.
    await waitFor(() => expect(screen.getByTestId("title").textContent).toBe("Old name"));

    // Fire the rename; the subscribed span must flip to the new title while
    // the PATCH is still in flight (optimistic), not after it resolves.
    screen.getByRole("button").click();
    await waitFor(() => expect(screen.getByTestId("title").textContent).toBe("New name"));

    resolvePatch(
      mockResponse({
        id: "conv_x",
        object: "conversation",
        title: "New name",
        created_at: 0,
        updated_at: 200,
        labels: {},
      }),
    );
    await waitFor(() => expect(screen.getByTestId("title").textContent).toBe("New name"));
  });

  // TRIUNE-FULL-AUDIT-cb8afba142d6c4
  it.skip("re-renders a project-folder row (['project-sessions']) with the new title optimistically", async () => {
    // A session filed in a project renders from its own
    // ["project-sessions", name] cache, NOT the flat ["conversations"] list.
    // Renaming it must overlay that cache too, or the folder row keeps the
    // stale title until the WS reconcile — the reported bug.
    let resolvePatch: (value: Response) => void = () => {};
    fetchMock.mockReset();
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolvePatch = resolve;
      }),
    );
    const queryClient = new QueryClient({
      // staleTime Infinity so the seeded folder cache doesn't background-refetch
      // on mount and consume the PATCH mock below.
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    // Seed only the project-folder cache; the flat list is empty (the folder
    // is the sole place this row appears).
    queryClient.setQueryData(
      ["project-sessions", "Sprint 42"],
      infinitePage([conversation({ id: "conv_x" })]),
    );

    function Harness() {
      const { data } = useProjectSessions("Sprint 42", true);
      const rename = useRenameConversation();
      const title = data?.pages.flatMap((p) => p.data).find((c) => c.id === "conv_x")?.title;
      return createElement(
        "div",
        null,
        createElement("span", { "data-testid": "title" }, title ?? ""),
        createElement(
          "button",
          { onClick: () => rename.mutate({ id: "conv_x", title: "New name" }) },
          "rename",
        ),
      );
    }

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    render(createElement(Harness), { wrapper });

    await waitFor(() => expect(screen.getByTestId("title").textContent).toBe("Old name"));

    screen.getByRole("button").click();
    // The folder row flips to the new title while the PATCH is still in flight.
    await waitFor(() => expect(screen.getByTestId("title").textContent).toBe("New name"));

    resolvePatch(
      mockResponse({
        id: "conv_x",
        object: "conversation",
        title: "New name",
        created_at: 0,
        updated_at: 200,
        labels: {},
      }),
    );
    await waitFor(() => expect(screen.getByTestId("title").textContent).toBe("New name"));
  });
});

describe("useTogglePinnedConversation cache patching", () => {
  // The PATCH returns a SessionResponse snapshot: it has `labels` but NO
  // `updated_at` (only the list endpoint's SessionListItem carries it). The
  // hook must therefore build the pinned row from the existing cached row so
  // it keeps a real timestamp — never from the raw PATCH response.
  function seed(pinned: boolean) {
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        id: "conv_x",
        object: "conversation",
        title: "Session X",
        created_at: 0,
        // Deliberately NO updated_at — mirrors the real PATCH snapshot.
        labels: pinned ? { [PINNED_LABEL_KEY]: "1721760000000" } : {},
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_x", updated_at: 150 })]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useTogglePinnedConversation(), { wrapper });
    return { queryClient, rendered };
  }

  // TRIUNE-FULL-AUDIT-4357fc2cf30e48
  it.skip("adds a pinned row that keeps its updated_at (not the timestamp-less PATCH body)", async () => {
    const { queryClient, rendered } = seed(true);

    rendered.result.current.mutate({ id: "conv_x", pinned: true });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    const pinned = queryClient.getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY);
    const row = pinned!.conversations.find((c) => c.id === "conv_x")!;
    // The row is present immediately AND has a real timestamp — the bug was a
    // blank time field until the pinned query refetched.
    expect(row.updated_at).toBe(150);
    expect(row.labels?.[PINNED_LABEL_KEY]).toBe("1721760000000");
  });

  // TRIUNE-FULL-AUDIT-2febffb0ce77e1
  it.skip("removes the row from the pinned cache on unpin", async () => {
    const { queryClient, rendered } = seed(false);
    queryClient.setQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY, {
      conversations: [conversation({ id: "conv_x", updated_at: 150 })],
      filterHonored: true,
    });

    rendered.result.current.mutate({ id: "conv_x", pinned: false });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    expect(
      queryClient.getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY)?.conversations,
    ).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-9fba52bd197441
  it.skip("keeps a concurrent move's optimistic project label on the unpin reconcile", async () => {
    // A drag-drop files the row and unpins it in one gesture. The unpin PATCH
    // usually resolves first, and its labels snapshot predates the move's
    // PATCH — reconciling it wholesale would erase the optimistic
    // triune_project label and bounce the row into the flat list.
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        id: "conv_x",
        object: "conversation",
        title: "Session X",
        created_at: 0,
        labels: {},
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([
        conversation({
          id: "conv_x",
          updated_at: 150,
          labels: { [PINNED_LABEL_KEY]: "123", triune_project: "Legacy" },
        }),
      ]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useTogglePinnedConversation(), { wrapper });

    rendered.result.current.mutate({ id: "conv_x", pinned: false });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    const list = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    const row = list!.pages[0].data.find((c) => c.id === "conv_x")!;
    expect(row.labels).toEqual({ triune_project: "Legacy" });
  });

  // TRIUNE-FULL-AUDIT-185aaf73b15d39
  it.skip("does not blank an existing list row's updated_at (labels-only overlay)", async () => {
    const { queryClient, rendered } = seed(true);

    rendered.result.current.mutate({ id: "conv_x", pinned: true });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    const list = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    const row = list!.pages[0].data.find((c) => c.id === "conv_x")!;
    expect(row.updated_at).toBe(150);
    expect(row.labels?.[PINNED_LABEL_KEY]).toBe("1721760000000");
  });

  // TRIUNE-FULL-AUDIT-47ee957bd43529
  it.skip("does not invalidate the pinned query (the label index lags the write)", async () => {
    const { queryClient, rendered } = seed(true);
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    rendered.result.current.mutate({ id: "conv_x", pinned: true });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    // A refetch of ?pinned=true here races the async label reindex and would
    // momentarily revert the toggle — only the PATCH itself may hit the network.
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].method).toBe("PATCH");
  });
});

describe("useReorderPinnedConversations failure reconcile", () => {
  const pinnedRow = (id: string, value: string) =>
    conversation({ id, updated_at: 150, labels: { [PINNED_LABEL_KEY]: value } });

  // The sidebar prefers the list cache's copy of a row over the pinned cache's,
  // so both must carry the reconciled value.
  function seed() {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const rows = [pinnedRow("conv_a", "1000"), pinnedRow("conv_b", "2000")];
    queryClient.setQueryData(["conversations", "", false], infinitePage(rows));
    queryClient.setQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY, {
      conversations: rows,
      filterHonored: true,
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useReorderPinnedConversations(), { wrapper });
    const values = (id: string) => [
      queryClient
        .getQueryData<ConversationsInfiniteData>(["conversations", "", false])
        ?.pages.flatMap((p) => p.data)
        .find((c) => c.id === id)?.labels?.[PINNED_LABEL_KEY],
      queryClient
        .getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY)
        ?.conversations.find((c) => c.id === id)?.labels?.[PINNED_LABEL_KEY],
    ];
    return { queryClient, rendered, values };
  }

  // TRIUNE-AUDIT-20261203-181
  it.skip("restores the previous value in every cache when the PATCH fails", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({}, { ok: false, status: 500 }));
    const { rendered, values } = seed();

    act(() => rendered.result.current.mutate([{ id: "conv_b", pinnedAt: 999 }]));
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    expect(values("conv_b")).toEqual(["2000", "2000"]);
  });

  // TRIUNE-FULL-AUDIT-fd2c03a62c4b53
  it.skip("removes the optimistic key when a legacy-only pin PATCH fails", async () => {
    // conv_l is pinned only in localStorage, so it has no server-side label yet.
    fetchMock
      .mockResolvedValueOnce(mockResponse({}, { ok: false, status: 500 }))
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_a",
          object: "conversation",
          labels: { [PINNED_LABEL_KEY]: "1500" },
        }),
      );
    const { queryClient, rendered, values } = seed();
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([
        pinnedRow("conv_a", "1000"),
        pinnedRow("conv_b", "2000"),
        conversation({ id: "conv_l", updated_at: 150 }),
      ]),
    );

    act(() =>
      rendered.result.current.mutate([
        { id: "conv_l", pinnedAt: 999 },
        { id: "conv_a", pinnedAt: 1500 },
      ]),
    );
    expect(values("conv_l")).toEqual(["999", "999"]);
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    expect(values("conv_l")).toEqual([undefined, undefined]);
    expect(values("conv_a")).toEqual(["1500", "1500"]);
  });

  // TRIUNE-FULL-AUDIT-483dd14d69474d
  it.skip("keeps landed writes and restores failed ones in a partly failed batch", async () => {
    fetchMock
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_a",
          object: "conversation",
          labels: { [PINNED_LABEL_KEY]: "3000" },
        }),
      )
      .mockResolvedValueOnce(mockResponse({}, { ok: false, status: 500 }));
    const { rendered, values } = seed();

    act(() =>
      rendered.result.current.mutate([
        { id: "conv_a", pinnedAt: 3000 },
        { id: "conv_b", pinnedAt: 4000 },
      ]),
    );
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    expect(values("conv_a")).toEqual(["3000", "3000"]);
    expect(values("conv_b")).toEqual(["2000", "2000"]);
  });
});

describe("overlapping pin writes", () => {
  // Pin, unpin, and reorder writes don't overlap: a new one is refused while
  // another is saving, so each rollback and reconcile sees only its own change.
  function setup(pinValue: string | undefined) {
    const resolvers: ((r: Response) => void)[] = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const row = conversation({
      id: "conv_c",
      labels: pinValue === undefined ? {} : { [PINNED_LABEL_KEY]: pinValue },
    });
    queryClient.setQueryData(["conversations", "", false], infinitePage([row]));
    queryClient.setQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY, {
      conversations: pinValue === undefined ? [] : [row],
      filterHonored: true,
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(
      () => ({ toggle: useTogglePinnedConversation(), reorder: useReorderPinnedConversations() }),
      { wrapper },
    );
    const state = () => ({
      list: queryClient
        .getQueryData<ConversationsInfiniteData>(["conversations", "", false])
        ?.pages.flatMap((p) => p.data)
        .find((c) => c.id === "conv_c")?.labels?.[PINNED_LABEL_KEY],
      pinned: queryClient
        .getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY)
        ?.conversations.find((c) => c.id === "conv_c")?.labels?.[PINNED_LABEL_KEY],
    });
    const respond = async (index: number, value: string | null) => {
      await waitFor(() => expect(resolvers.length).toBeGreaterThan(index));
      resolvers[index](
        value === null
          ? mockResponse({}, { ok: false, status: 500 })
          : mockResponse({
              id: "conv_c",
              object: "conversation",
              labels: { [PINNED_LABEL_KEY]: value },
            }),
      );
    };
    return { queryClient, result, state, respond };
  }

  // TRIUNE-FULL-AUDIT-058113e492e9b0
  it.skip("refuses a second drag while the first is saving", async () => {
    const { queryClient, result, state, respond } = setup("3000");

    act(() => result.current.reorder.mutate([{ id: "conv_c", pinnedAt: 1500 }]));
    act(() => result.current.reorder.mutate([{ id: "conv_c", pinnedAt: 999 }]));
    expect(state()).toEqual({ list: "1500", pinned: "1500" });

    await respond(0, "1500");
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(state()).toEqual({ list: "1500", pinned: "1500" });
  });

  // TRIUNE-FULL-AUDIT-a9c2824f55c7fe
  it.skip.each([
    ["resolves", "999", "999"],
    ["rejects", null, "3000"],
  ] as const)(
    "refuses an unpin while a reorder is saving, then the reorder %s",
    async (_outcome, response, expected) => {
      const { result, state, respond } = setup("3000");
      const toasts: string[] = [];
      const onToast = (e: Event) => {
        toasts.push(String((e as CustomEvent<{ content: unknown }>).detail.content));
      };
      window.addEventListener("triune:toast", onToast);

      act(() => result.current.reorder.mutate([{ id: "conv_c", pinnedAt: 999 }]));
      act(() => result.current.toggle.mutate({ id: "conv_c", pinned: false }));
      expect(state()).toEqual({ list: "999", pinned: "999" });

      await respond(0, response);
      await waitFor(() => expect(result.current.reorder.isSuccess).toBe(true));
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(state()).toEqual({ list: expected, pinned: expected });
      // The refusal explains itself once; it isn't also reported as a failed unpin.
      expect(toasts).toContain("Still saving your pins. Try again in a moment.");
      expect(toasts).not.toContain("Couldn't unpin the session.");
      window.removeEventListener("triune:toast", onToast);
    },
  );

  it.each([
    ["lands", "5000", { list: "5000", pinned: "5000" }],
    ["fails", null, { list: undefined, pinned: undefined }],
  ] as const)(
    "refuses a drag while a pin is saving, then the pin %s",
    async (_outcome, response, expected) => {
      const { result, state, respond } = setup(undefined);

      act(() => result.current.toggle.mutate({ id: "conv_c", pinned: true, pinnedAt: 5000 }));
      act(() => result.current.reorder.mutate([{ id: "conv_c", pinnedAt: 999 }]));
      expect(state()).toEqual({ list: "5000", pinned: "5000" });

      await respond(0, response);
      await waitFor(() =>
        expect(result.current.toggle.isSuccess || result.current.toggle.isError).toBe(true),
      );
      expect(fetchMock).toHaveBeenCalledOnce();
      // A failed pin leaves no ghost: it's out of the pinned section and labels.
      expect(state()).toEqual(expected);
    },
  );
});

describe("useTogglePinnedConversation failure rollback", () => {
  it.each([
    ["unpin", "3000", false, "Couldn't unpin the session."],
    ["pin", undefined, true, "Couldn't pin the session."],
  ] as const)(
    "a failed %s rolls back only the pin key, keeping labels changed meanwhile",
    async (_action, pinValue, pinned, message) => {
      const toasts: string[] = [];
      const onToast = (e: Event) => {
        toasts.push(String((e as CustomEvent<{ content: unknown }>).detail.content));
      };
      window.addEventListener("triune:toast", onToast);
      let rejectPatch!: (r: Response) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            rejectPatch = resolve;
          }),
      );
      const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
      const labels = (project: string) => ({
        [PROJECT_LABEL_KEY]: project,
        ...(pinValue === undefined ? {} : { [PINNED_LABEL_KEY]: pinValue }),
      });
      const row = conversation({ id: "conv_x", updated_at: 150, labels: labels("A") });
      queryClient.setQueryData(["conversations", "", false], infinitePage([row]));
      queryClient.setQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY, {
        conversations: pinValue === undefined ? [] : [row],
        filterHonored: true,
      });
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children);
      const { result } = renderHook(() => useTogglePinnedConversation(), { wrapper });
      const listLabels = () =>
        queryClient
          .getQueryData<ConversationsInfiniteData>(["conversations", "", false])
          ?.pages.flatMap((p) => p.data)
          .find((c) => c.id === "conv_x")?.labels;

      act(() => result.current.mutate({ id: "conv_x", pinned }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      // A project move lands while the pin PATCH is pending.
      queryClient.setQueryData<ConversationsInfiniteData>(["conversations", "", false], (old) =>
        old
          ? {
              ...old,
              pages: old.pages.map((page) => ({
                ...page,
                data: page.data.map((c) =>
                  c.id === "conv_x"
                    ? { ...c, labels: { ...c.labels, [PROJECT_LABEL_KEY]: "B" } }
                    : c,
                ),
              })),
            }
          : old,
      );

      rejectPatch(mockResponse({}, { ok: false, status: 500 }));
      await waitFor(() => expect(result.current.isError).toBe(true));

      // The move's label survives; only the pin key is rolled back.
      expect(listLabels()).toEqual(labels("B"));
      const pinnedIds =
        queryClient
          .getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY)
          ?.conversations.map((c) => c.id) ?? [];
      expect(pinnedIds).toEqual(pinValue === undefined ? [] : ["conv_x"]);
      // The row snapped back, so the user is told the write didn't save.
      expect(toasts).toEqual([message]);
      window.removeEventListener("triune:toast", onToast);
    },
  );
});

describe("useTogglePinnedConversation old-server fallback", () => {
  // When the server can't store pins (`filterHonored` is false — a pre-upgrade
  // server that ignores `?pinned=true`), a PATCH would persist a bare
  // `triune.pinned` key the upgraded server discards on read. So the toggle
  // must write localStorage instead, so the pin survives to migrate later.
  function seedOldServer(existingPinnedListItems: Conversation[] = []) {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY, {
      conversations: existingPinnedListItems,
      filterHonored: false,
    });
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_x", updated_at: 150 })]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useTogglePinnedConversation(), { wrapper });
    return { queryClient, rendered };
  }

  beforeEach(() => localStorage.clear());

  it("pins to localStorage and does NOT PATCH the server", async () => {
    const { queryClient, rendered } = seedOldServer();

    rendered.result.current.mutate({ id: "conv_x", pinned: true });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    // No network write — a PATCH would be stored under a bare key the upgraded
    // server drops.
    expect(fetchMock).not.toHaveBeenCalled();
    // Persisted to the legacy localStorage key so the migration picks it up.
    expect(JSON.parse(localStorage.getItem(PINNED_CONVERSATION_IDS_STORAGE_KEY) ?? "[]")).toEqual([
      "conv_x",
    ]);
    // Optimistic cache patch still moved the row into the Pinned section.
    const pinned = queryClient.getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY);
    expect(pinned!.conversations.map((c) => c.id)).toContain("conv_x");
    // The fallback must not flip the flag — the server still can't store pins.
    expect(pinned!.filterHonored).toBe(false);
  });

  it("unpins by removing the id from localStorage", async () => {
    localStorage.setItem(PINNED_CONVERSATION_IDS_STORAGE_KEY, JSON.stringify(["conv_x"]));
    const { queryClient, rendered } = seedOldServer([
      conversation({ id: "conv_x", updated_at: 150 }),
    ]);

    rendered.result.current.mutate({ id: "conv_x", pinned: false });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem(PINNED_CONVERSATION_IDS_STORAGE_KEY)).toBeNull();
    expect(
      queryClient.getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY)?.conversations,
    ).toEqual([]);
  });

  it("PATCHes the server (no localStorage write) once the server can store pins", async () => {
    // filterHonored true → normal server path, localStorage untouched.
    fetchMock.mockResolvedValueOnce(
      mockResponse({ id: "conv_x", object: "conversation", labels: { [PINNED_LABEL_KEY]: "1" } }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY, {
      conversations: [],
      filterHonored: true,
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useTogglePinnedConversation(), { wrapper });

    rendered.result.current.mutate({ id: "conv_x", pinned: true });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].method).toBe("PATCH");
    expect(localStorage.getItem(PINNED_CONVERSATION_IDS_STORAGE_KEY)).toBeNull();
  });

  it("rolls back the optimistic pin when the local write fails (e.g. storage full)", async () => {
    // The fallback's localStorage write is the pin's ONLY persistence, so a
    // swallowed failure would report success while the pin vanishes on reload.
    // It must throw → reject the mutation → roll back the optimistic patch.
    const { queryClient, rendered } = seedOldServer();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });

    try {
      rendered.result.current.mutate({ id: "conv_x", pinned: true });
      await waitFor(() => expect(rendered.result.current.isError).toBe(true));

      // No network write, nothing persisted locally, and the optimistic row was
      // rolled back — the pinned section is empty again, honestly reflecting
      // that the pin didn't take.
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        queryClient.getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY)
          ?.conversations,
      ).toEqual([]);
    } finally {
      setItemSpy.mockRestore();
    }
  });
});

describe("fetchPinnedConversations filter-honored detection", () => {
  // A pre-upgrade server ignores the unknown `?pinned=true` param and returns
  // an ordinary session page. Detecting that (filterHonored=false) is what
  // stops the sidebar's one-time migration from wiping local pins against an
  // old server. The new server returns only rows carrying `triune.pinned`.
  function pinnedRow(id: string): unknown {
    return {
      id,
      object: "conversation",
      title: id,
      created_at: 0,
      updated_at: 1,
      labels: { [PINNED_LABEL_KEY]: "1721760000000" },
    };
  }
  function plainRow(id: string): unknown {
    return { id, object: "conversation", title: id, created_at: 0, updated_at: 1, labels: {} };
  }

  // TRIUNE-FULL-AUDIT-20d7130d35a7fc
  it.skip("reports honored when every returned row is actually pinned", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ data: [pinnedRow("conv_a"), pinnedRow("conv_b")] }),
    );

    const result = await fetchPinnedConversations(false);

    expect(result.filterHonored).toBe(true);
    expect(result.conversations.map((c) => c.id)).toEqual(["conv_b", "conv_a"]);
  });

  // TRIUNE-FULL-AUDIT-40867b3ecb8b3d
  it.skip("reports honored for an empty page (a user with no pins)", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ data: [] }));

    const result = await fetchPinnedConversations(false);

    expect(result.filterHonored).toBe(true);
    expect(result.conversations).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-21faf598b62ab8
  it.skip("reports NOT honored and drops unpinned rows when an old server ignores the filter", async () => {
    // Old server: returns the normal first page — none carry the pin label.
    fetchMock.mockResolvedValueOnce(
      mockResponse({ data: [plainRow("conv_a"), plainRow("conv_b")] }),
    );

    const result = await fetchPinnedConversations(false);

    expect(result.filterHonored).toBe(false);
    // Never surface unpinned rows as pinned.
    expect(result.conversations).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-937952e91f7352
  it.skip("reports NOT honored on a mixed page (some rows lack the pin label)", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ data: [pinnedRow("conv_a"), plainRow("conv_b")] }),
    );

    const result = await fetchPinnedConversations(false);

    expect(result.filterHonored).toBe(false);
    expect(result.conversations.map((c) => c.id)).toEqual(["conv_a"]);
  });
});

describe("useStopSession invalidation", () => {
  // TRIUNE-FULL-AUDIT-598de3071f5589
  it.skip("invalidates the conversations list AND the per-session snapshot", async () => {
    // The endpoint answers POST /v1/sessions/{id}/events → {queued:false}.
    fetchMock.mockResolvedValueOnce(mockResponse({ queued: false }));
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);

    const { result } = renderHook(() => useStopSession(), { wrapper });
    result.current.mutate("conv_x");
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // The list refresh keeps the sidebar badge current.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["conversations"] });
    // The snapshot refresh is what keeps the header's Stop gate correct:
    // the header merges snapshot fields OVER the list row, so a snapshot
    // left stale at the pre-stop state would clobber the now-stopped
    // state. Dropping this invalidation reintroduces the bug where the
    // header lagged (Stop lingering).
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["session", "conv_x"] });
  });
});

describe("useBulkArchiveConversations", () => {
  function renderBulkArchiveHook() {
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useBulkArchiveConversations(), { wrapper });
    return { queryClient, invalidateSpy, rendered };
  }

  // TRIUNE-FULL-AUDIT-9ead4cc67af76a
  it.skip("PATCHes each session and refreshes projects (not conversations) on success", async () => {
    fetchMock
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_a",
          object: "conversation",
          title: "A",
          created_at: 0,
          updated_at: 10,
          labels: {},
        }),
      )
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_b",
          object: "conversation",
          title: "B",
          created_at: 0,
          updated_at: 11,
          labels: {},
        }),
      );

    const { invalidateSpy, rendered } = renderBulkArchiveHook();
    rendered.result.current.mutate({ ids: ["conv_a", "conv_b"], archived: true });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls as [string, RequestInit][]) {
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(init.body as string)).toEqual({ archived: true });
    }
    // Rows leave the sidebar via the optimistic overlay, so success refreshes
    // only the DB-direct project caches — refetching ["conversations"] here
    // would race the search-index reindex and bounce the rows back.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["projects"] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ["conversations"] });
  });

  it("throws with failed ids when some archives fail", async () => {
    fetchMock
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_a",
          object: "conversation",
          title: "A",
          created_at: 0,
          updated_at: 10,
          labels: {},
        }),
      )
      .mockResolvedValueOnce(mockResponse({}, { ok: false, status: 500 }));

    const { rendered } = renderBulkArchiveHook();
    rendered.result.current.mutate({ ids: ["conv_a", "conv_b"], archived: true });
    await waitFor(() => expect(rendered.result.current.isError).toBe(true));

    expect(rendered.result.current.error).toBeInstanceOf(Error);
    expect(rendered.result.current.error).toMatchObject({
      message: "Failed to archive 1 of 2 conversations",
      failed: ["conv_b"],
      succeeded: [],
      total: 2,
    });
  });

  it("keeps successful archives and reverts only failed ids on partial failure", async () => {
    // conv_a archives OK; conv_b fails.
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith("/conv_a")
          ? mockResponse({
              id: "conv_a",
              object: "conversation",
              title: "A",
              created_at: 0,
              updated_at: 10,
              labels: {},
            })
          : mockResponse({}, { ok: false, status: 500 }),
      ),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const key = ["conversations", "", true];
    queryClient.setQueryData(key, {
      pages: [
        {
          data: [
            {
              id: "conv_a",
              object: "conversation",
              title: "A",
              created_at: 0,
              updated_at: 0,
              labels: {},
              permission_level: null,
              status: "idle",
              archived: false,
            },
            {
              id: "conv_b",
              object: "conversation",
              title: "B",
              created_at: 0,
              updated_at: 0,
              labels: {},
              permission_level: null,
              status: "idle",
              archived: false,
            },
          ],
          first_id: "conv_a",
          last_id: "conv_b",
          has_more: false,
        },
      ],
      pageParams: [undefined],
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useBulkArchiveConversations(), { wrapper });

    result.current.mutate({ ids: ["conv_a", "conv_b"], archived: true });
    await waitFor(() => expect(result.current.isError).toBe(true));

    // The successful archive stays archived; only the failed one reverts — and
    // neither is resurrected by a ["conversations"] refetch. That refetch off
    // the lagging search index is exactly what would have brought conv_a back
    // as archived:false, the regression this snapshot-scoped reconcile guards.
    const rows = (
      queryClient.getQueryData(key) as {
        pages: { data: { id: string; archived?: boolean }[] }[];
      }
    ).pages[0].data;
    const archivedById = Object.fromEntries(rows.map((r) => [r.id, r.archived]));
    expect(archivedById).toEqual({ conv_a: true, conv_b: false });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ["conversations"] });
  });
});

describe("useBulkDeleteConversations", () => {
  function renderBulkDeleteHook() {
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([
        conversation({ id: "conv_a" }),
        conversation({ id: "conv_b" }),
        conversation({ id: "conv_keep" }),
      ]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useBulkDeleteConversations(), { wrapper });
    return { queryClient, rendered };
  }

  // TRIUNE-FULL-AUDIT-fa2478f73ee74b
  it.skip("stops and deletes each session, then removes them from cache", async () => {
    // For each id: stop (POST) then delete (DELETE) = 4 calls for 2 ids.
    fetchMock
      .mockResolvedValueOnce(mockResponse({ queued: false })) // stop conv_a
      .mockResolvedValueOnce(mockResponse({ deleted: true })) // delete conv_a
      .mockResolvedValueOnce(mockResponse({ queued: false })) // stop conv_b
      .mockResolvedValueOnce(mockResponse({ deleted: true })); // delete conv_b

    const { queryClient, rendered } = renderBulkDeleteHook();
    rendered.result.current.mutate({ ids: ["conv_a", "conv_b"] });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    const data = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    expect(data!.pages[0].data.map((c) => c.id)).toEqual(["conv_keep"]);
  });

  // TRIUNE-FULL-AUDIT-d25a879d871cbd
  it.skip("appends ?delete_branch=true only for ids in deleteBranchIds", async () => {
    // conv_a opts into branch cleanup, conv_b does not.
    fetchMock
      .mockResolvedValueOnce(mockResponse({ queued: false })) // stop conv_a
      .mockResolvedValueOnce(mockResponse({ deleted: true })) // delete conv_a
      .mockResolvedValueOnce(mockResponse({ queued: false })) // stop conv_b
      .mockResolvedValueOnce(mockResponse({ deleted: true })); // delete conv_b

    const { rendered } = renderBulkDeleteHook();
    rendered.result.current.mutate({
      ids: ["conv_a", "conv_b"],
      deleteBranchIds: new Set(["conv_a"]),
    });
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    // Each session deletes independently, so the per-session flag must ride
    // only on the DELETE for the id the user ticked.
    const deleteUrls = fetchMock.mock.calls
      .map((call) => call[0] as string)
      .filter((url) => url.startsWith("/v1/sessions/conv_") && !url.includes("/events"));
    expect(deleteUrls).toContain("/v1/sessions/conv_a?delete_branch=true");
    expect(deleteUrls).toContain("/v1/sessions/conv_b");
    expect(deleteUrls).not.toContain("/v1/sessions/conv_b?delete_branch=true");
  });

  it("evicts succeeded ids from cache even when some deletes fail", async () => {
    // conv_a succeeds (stop+delete), conv_b fails on delete.
    fetchMock
      .mockResolvedValueOnce(mockResponse({ queued: false })) // stop conv_a
      .mockResolvedValueOnce(mockResponse({ deleted: true })) // delete conv_a
      .mockResolvedValueOnce(mockResponse({ queued: false })) // stop conv_b
      .mockResolvedValueOnce(mockResponse({}, { ok: false, status: 500 })); // delete conv_b fails

    const { queryClient, rendered } = renderBulkDeleteHook();
    rendered.result.current.mutate({ ids: ["conv_a", "conv_b"] });
    await waitFor(() => expect(rendered.result.current.isError).toBe(true));

    // conv_a was successfully deleted and should be evicted; conv_b stays.
    const data = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    const ids = data!.pages[0].data.map((c) => c.id);
    expect(ids).not.toContain("conv_a");
    expect(ids).toContain("conv_b");
    expect(ids).toContain("conv_keep");
    expect(rendered.result.current.error).toBeInstanceOf(Error);
    expect(rendered.result.current.error).toMatchObject({
      message: "Failed to delete 1 of 2 conversations",
      failed: ["conv_b"],
      succeeded: ["conv_a"],
      total: 2,
    });
  });
});

describe("useBulkStopSessions", () => {
  function renderBulkStopHook() {
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const rendered = renderHook(() => useBulkStopSessions(), { wrapper });
    return { invalidateSpy, rendered };
  }

  // TRIUNE-FULL-AUDIT-4e80f10d82502e
  it.skip("POSTs stop_session for each id and invalidates the list", async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ queued: false }))
      .mockResolvedValueOnce(mockResponse({ queued: false }));

    const { invalidateSpy, rendered } = renderBulkStopHook();
    rendered.result.current.mutate(["conv_a", "conv_b"]);
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchMock.mock.calls as [string, RequestInit][]) {
      expect(url).toMatch(/\/v1\/sessions\/conv_[ab]\/events$/);
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ type: "stop_session", data: {} });
    }
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["conversations"] });
  });

  it("throws with failed ids when some stops fail", async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ queued: false }))
      .mockResolvedValueOnce(mockResponse({}, { ok: false, status: 503 }));

    const { rendered } = renderBulkStopHook();
    rendered.result.current.mutate(["conv_a", "conv_b"]);
    await waitFor(() => expect(rendered.result.current.isError).toBe(true));

    expect(rendered.result.current.error).toBeInstanceOf(Error);
    expect(rendered.result.current.error).toMatchObject({
      message: "Failed to stop 1 of 2 conversations",
      failed: ["conv_b"],
      succeeded: ["conv_a"],
      total: 2,
    });
  });
});

describe("useProjects", () => {
  // TRIUNE-FULL-AUDIT-8f4d28e8ecd7ae
  it.skip("archives a legacy label project by creating its container without editing sessions", async () => {
    fetchMock
      .mockResolvedValueOnce(mockResponse({ object: "list", data: [] }))
      .mockResolvedValueOnce(mockResponse({ id: "promoted", name: "Legacy" }))
      .mockResolvedValueOnce(mockResponse({ id: "promoted", name: "Legacy", archived: true }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["projects"], [{ id: null, name: "Legacy" }]);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useArchiveProject(), { wrapper });
    await act(() => result.current.mutateAsync({ id: null, name: "Legacy", archived: true }));
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "/v1/projects",
      "/v1/projects",
      "/v1/projects/promoted",
    ]);
    expect(client.getQueryData(["projects"])).toEqual([
      { id: "promoted", name: "Legacy", archived: true },
    ]);
  });

  // TRIUNE-FULL-AUDIT-4316cc0642387d
  it.skip("keeps archive metadata cached while showing active projects to ordinary pickers", async () => {
    const projects = [
      { id: "active", name: "Active", archived: false },
      { id: "old", name: "Old", archived: true },
    ];
    fetchMock.mockResolvedValueOnce(mockResponse(projects));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const active = renderHook(() => useProjects(), { wrapper });
    await waitFor(() => expect(active.result.current.isSuccess).toBe(true));
    expect(active.result.current.data).toEqual([projects[0]]);
    const all = renderHook(() => useProjects(true), { wrapper });
    expect(all.result.current.data).toEqual(projects);
    expect(client.getQueryData(["projects"])).toEqual(projects);
  });

  // TRIUNE-FULL-AUDIT-db7cc831ba393f
  it.skip("archives only the project and refreshes its sidebar metadata", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({ id: "p_1", name: "Work", archived: true }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["projects"], [{ id: "p_1", name: "Work", icon: "x" }]);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useArchiveProject(), { wrapper });
    await act(() => result.current.mutateAsync({ id: "p_1", name: "Work", archived: true }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/projects/p_1",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ archived: true }) }),
    );
    expect(client.getQueryData(["projects"])).toEqual([
      { id: "p_1", name: "Work", archived: true, icon: "x" },
    ]);
  });

  // TRIUNE-FULL-AUDIT-ebdee9cbc9b95e
  it.skip("GETs /v1/sessions/projects and returns the {id, name} project list", async () => {
    const projects = [
      { id: "p_x", name: "Customer X" },
      { id: null, name: "Sprint 42" },
    ];
    fetchMock.mockResolvedValueOnce(mockResponse(projects));

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useProjects(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetchMock.mock.calls[0][0]).toBe("/v1/sessions/projects?include_archived=true");
    expect(result.current.data).toEqual(projects);
  });

  it("throws on non-2xx", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({}, { ok: false, status: 500 }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useProjects(), { wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});

describe("useUpdateProjectConfig cache seeding", () => {
  // TRIUNE-FULL-AUDIT-44befa7d4482c9
  it.skip("seeds the fresh config + upserts the projects list on success (no stale read)", async () => {
    // The composer prefill settles once from the cache, so a save must write
    // the fresh value in — not merely invalidate — or the next visit within the
    // staleTime window reads the old config and drops the just-saved defaults.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Pre-seed both caches with a STALE snapshot: a label-only folder (id=null)
    // and its (empty) config.
    queryClient.setQueryData(["projects"], [{ id: null, name: "Work" }]);
    queryClient.setQueryData(["project-config", "p_new"], {});
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);

    // The PATCH (label-only folder → promoted, so a create precedes it) returns
    // the fresh first-class project with its stored config.
    fetchMock
      .mockResolvedValueOnce(mockResponse({ id: "p_new", name: "Work" })) // apiCreateProject
      .mockResolvedValueOnce(
        mockResponse({ id: "p_new", name: "Work", config: { agent_id: "ag_x" } }),
      );

    const { result } = renderHook(() => useUpdateProjectConfig(), { wrapper });
    result.current.mutate({ id: null, name: "Work", config: { agent_id: "ag_x" } });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // The config cache holds the fresh value keyed by the NEW id.
    expect(queryClient.getQueryData(["project-config", "p_new"])).toEqual({ agent_id: "ag_x" });
    // The projects list now resolves "Work" → the promoted first-class id.
    expect(queryClient.getQueryData(["projects"])).toEqual([{ id: "p_new", name: "Work" }]);
  });
});

describe("useProjectConfig", () => {
  // TRIUNE-FULL-AUDIT-96257e2c30cd24
  it.skip("does not fetch for a label-only folder (null id)", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    renderHook(() => useProjectConfig(null), { wrapper });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces isError on a failed GET (so the dialog can block a clearing save)", async () => {
    fetchMock.mockResolvedValueOnce(mockResponse({}, { ok: false, status: 500 }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useProjectConfig("p_1"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});

describe("useProjectSessions", () => {
  // TRIUNE-FULL-AUDIT-6c653b599e36fc
  it.skip("does not fetch while disabled (collapsed folder)", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    renderHook(() => useProjectSessions("Sprint 42", false), { wrapper });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-b19b86979d4436
  it.skip.each(["updated_at", "created_at"] as const)(
    "fetches active project sessions by %s",
    async (sortBy) => {
      fetchMock.mockResolvedValueOnce(
        mockResponse({
          data: [
            { id: "conv_a", object: "conversation", title: "A", created_at: 0, updated_at: 9 },
          ],
          first_id: "conv_a",
          last_id: "conv_a",
          has_more: false,
        }),
      );
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children);
      const { result } = renderHook(() => useProjectSessions("Sprint 42", true, sortBy), {
        wrapper,
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      const url = fetchMock.mock.calls[0][0] as string;
      expect(url).toContain("/v1/sessions?");
      expect(url).toContain("project=Sprint+42");
      expect(url).toContain("order=desc");
      expect(url).toContain(`sort_by=${sortBy}`);
      expect(url).toContain("limit=20");
      expect(url).toContain("visibility=mine");
      // Folders show active sessions only — archived ones leave the sidebar.
      expect(url).not.toContain("include_archived");
      expect(result.current.data?.pages[0]?.data[0]?.id).toBe("conv_a");
    },
  );
});

describe("fetchProjectSessionIds", () => {
  // TRIUNE-FULL-AUDIT-133333830b840c
  it.skip("checks project membership across all accessible sessions, including archived", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({ data: [{ id: "conv_a" }, { id: "conv_b" }], has_more: false }),
    );

    await expect(fetchProjectSessionIds("Sprint 42")).resolves.toEqual(["conv_a", "conv_b"]);

    const params = new URL(String(fetchMock.mock.calls[0][0]), "http://localhost").searchParams;
    expect(Object.fromEntries(params)).toMatchObject({
      project: "Sprint 42",
      limit: "2",
      visibility: "all",
      include_archived: "true",
    });
  });
});

describe("useMoveToProject", () => {
  // TRIUNE-FULL-AUDIT-b9cd84a4581753
  it.skip("resolves the project name to an id, then PATCHes project_id", async () => {
    // Filing by name first lists projects to resolve the id, then PATCHes.
    fetchMock
      .mockResolvedValueOnce(
        mockResponse({
          object: "list",
          data: [{ id: "p_sprint", name: "Sprint 42" }],
        }),
      )
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_move",
          object: "conversation",
          title: "t",
          created_at: 0,
          updated_at: 1,
          project_id: "p_sprint",
        }),
      );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useMoveToProject(), { wrapper });

    result.current.mutate({ id: "conv_move", project: "Sprint 42" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(fetchMock.mock.calls[0][0]).toBe("/v1/projects");
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/v1/sessions/conv_move");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({
      project_id: "p_sprint",
      labels: { triune_project: "" },
    });
  });

  // TRIUNE-FULL-AUDIT-44e1a045be3555
  it.skip("creates the project on demand when the name has no first-class row", async () => {
    fetchMock
      // No project of this name exists yet → list is empty …
      .mockResolvedValueOnce(mockResponse({ object: "list", data: [] }))
      // … so it's created …
      .mockResolvedValueOnce(mockResponse({ id: "p_new", object: "project", name: "Fresh" }))
      // … then the session is filed under the new id.
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_move",
          object: "conversation",
          title: "t",
          created_at: 0,
          updated_at: 1,
          project_id: "p_new",
        }),
      );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useMoveToProject(), { wrapper });

    result.current.mutate({ id: "conv_move", project: "Fresh" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const [createUrl, createInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(createUrl).toBe("/v1/projects");
    expect(createInit.method).toBe("POST");
    expect(JSON.parse(createInit.body as string)).toEqual({ name: "Fresh" });
    const [patchUrl, patchInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(patchUrl).toBe("/v1/sessions/conv_move");
    expect(JSON.parse(patchInit.body as string)).toEqual({
      project_id: "p_new",
      labels: { triune_project: "" },
    });
  });

  // TRIUNE-FULL-AUDIT-5a2c716988fed1
  it.skip("unfiles with project_id='' (no id resolution) and invalidates the lists", async () => {
    // Unfiling clears membership directly — no project lookup needed.
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        id: "conv_move",
        object: "conversation",
        title: "t",
        created_at: 0,
        updated_at: 1,
        project_id: null,
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useMoveToProject(), { wrapper });

    result.current.mutate({ id: "conv_move", project: "" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/sessions/conv_move");
    expect(JSON.parse(init.body as string)).toEqual({
      project_id: "",
      labels: { triune_project: "" },
    });

    // Both keys must refresh: conversations so the row re-groups into its new
    // section, projects so the sidebar list updates.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["conversations"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["projects"] });
  });

  it("overlays the new membership from the cached project id before the network resolves", async () => {
    // Hold the first request (the name→id resolution list) open: everything
    // the assertions below observe happened purely from the onMutate overlay.
    let resolveList: (value: Response) => void = () => {};
    fetchMock.mockReset();
    fetchMock
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveList = resolve;
        }),
      )
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_move",
          object: "conversation",
          title: "t",
          created_at: 0,
          updated_at: 1,
          project_id: "p_sprint",
          labels: {},
        }),
      );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    // The move UI rendered its targets from this cache — the overlay resolves
    // the clicked name to an id from the same place, without a network trip.
    queryClient.setQueryData(["projects"], [{ id: "p_sprint", name: "Sprint 42" }]);
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_move", labels: { triune_project: "Old folder" } })]),
    );
    queryClient.setQueryData(
      ["project-sessions", "Old folder"],
      infinitePage([conversation({ id: "conv_move", labels: { triune_project: "Old folder" } })]),
    );
    queryClient.setQueryData(
      ["project-sessions", "Sprint 42"],
      infinitePage([conversation({ id: "conv_resident" })]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useMoveToProject(), { wrapper });

    result.current.mutate({ id: "conv_move", project: "Sprint 42" });

    // The row regroups before any response arrives: first-class id set, legacy
    // label dropped (the sidebar dual-reads both, so a stale label would keep
    // the row matched to its old folder at the same time).
    await waitFor(() => {
      const data = queryClient.getQueryData<ConversationsInfiniteData>([
        "conversations",
        "",
        false,
      ]);
      const row = data!.pages[0].data.find((c) => c.id === "conv_move")!;
      expect(row.project_id).toBe("p_sprint");
      expect(row.labels).toEqual({});
    });

    // The old folder's pages drop the row immediately (no dual-show) …
    const oldFolder = queryClient.getQueryData<ConversationsInfiniteData>([
      "project-sessions",
      "Old folder",
    ]);
    expect(oldFolder!.pages[0].data.find((c) => c.id === "conv_move")).toBeUndefined();
    // … while the target's pages are NOT force-fed the row — the sidebar
    // renders it there by unioning the overlaid flat-window row instead.
    const targetFolder = queryClient.getQueryData<ConversationsInfiniteData>([
      "project-sessions",
      "Sprint 42",
    ]);
    expect(targetFolder!.pages[0].data.map((c) => c.id)).toEqual(["conv_resident"]);

    resolveList(mockResponse({ object: "list", data: [{ id: "p_sprint", name: "Sprint 42" }] }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  // TRIUNE-FULL-AUDIT-27b4bab239fdf2
  it.skip("overlays label-only folder membership through the legacy label before the network resolves", async () => {
    // The target folder exists only through another session's triune_project
    // label (no first-class row → null id in the projects cache), so there is
    // no id to overlay — membership must be written through the legacy label
    // the sidebar dual-reads, or the row regroups into the flat list for the
    // whole create-on-demand round trip (the pinned-drop flicker).
    let resolveList: (value: Response) => void = () => {};
    fetchMock.mockReset();
    fetchMock
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveList = resolve;
        }),
      )
      .mockResolvedValueOnce(mockResponse({ id: "p_new", object: "project", name: "Legacy" }))
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_move",
          object: "conversation",
          title: "t",
          created_at: 0,
          updated_at: 1,
          project_id: "p_new",
          labels: {},
        }),
      );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(["projects"], [{ id: null, name: "Legacy" }]);
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_move", project_id: "p_old" })]),
    );
    queryClient.setQueryData(
      ["project-sessions", "Old folder"],
      infinitePage([conversation({ id: "conv_move", project_id: "p_old" })]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useMoveToProject(), { wrapper });

    result.current.mutate({ id: "conv_move", project: "Legacy" });

    await waitFor(() => {
      const data = queryClient.getQueryData<ConversationsInfiniteData>([
        "conversations",
        "",
        false,
      ]);
      const row = data!.pages[0].data.find((c) => c.id === "conv_move")!;
      expect(row.labels).toEqual({ triune_project: "Legacy" });
      expect(row.project_id).toBeNull();
    });
    // The old folder's pages drop the row immediately (no dual-show).
    const oldFolder = queryClient.getQueryData<ConversationsInfiniteData>([
      "project-sessions",
      "Old folder",
    ]);
    expect(oldFolder!.pages[0].data.find((c) => c.id === "conv_move")).toBeUndefined();

    resolveList(mockResponse({ object: "list", data: [] }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  // TRIUNE-FULL-AUDIT-f0c47b37333f74
  it.skip("skips the overlay when the name has no cached folder (brand-new project)", async () => {
    // An uncached name renders no folder yet, so there is nowhere for an
    // optimistic regroup to land; the row must stay put until the reconcile.
    let resolveList: (value: Response) => void = () => {};
    fetchMock.mockReset();
    fetchMock
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveList = resolve;
        }),
      )
      .mockResolvedValueOnce(mockResponse({ id: "p_new", object: "project", name: "Fresh" }))
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_move",
          object: "conversation",
          title: "t",
          created_at: 0,
          updated_at: 1,
          project_id: "p_new",
          labels: {},
        }),
      );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(["projects"], [{ id: null, name: "Legacy" }]);
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_move", labels: { keep: "me" } })]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useMoveToProject(), { wrapper });

    result.current.mutate({ id: "conv_move", project: "Fresh" });

    // The name→id resolution request firing means onMutate has finished.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const data = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    const row = data!.pages[0].data.find((c) => c.id === "conv_move")!;
    expect(row.labels).toEqual({ keep: "me" });

    resolveList(mockResponse({ object: "list", data: [] }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  // TRIUNE-FULL-AUDIT-657f1af6ba75f9
  it.skip("seeds the promoted folder's first-class id into the projects cache on success", async () => {
    // The refetches the move fires race each other: a conversations refetch
    // can land with the row's legacy label already cleared while the projects
    // list still caches the folder id-less — that folder then can't claim the
    // row by project_id and it flashes into the flat list. The PATCH response
    // carries the promoted id, so it lands in the projects cache first.
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(mockResponse({ object: "list", data: [] }))
      .mockResolvedValueOnce(mockResponse({ id: "p_new", object: "project", name: "Legacy" }))
      .mockResolvedValueOnce(
        mockResponse({
          id: "conv_move",
          object: "conversation",
          title: "t",
          created_at: 0,
          updated_at: 1,
          project_id: "p_new",
          labels: {},
        }),
      );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(["projects"], [{ id: null, name: "Legacy" }]);
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_move" })]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useMoveToProject(), { wrapper });

    result.current.mutate({ id: "conv_move", project: "Legacy" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queryClient.getQueryData(["projects"])).toEqual([{ id: "p_new", name: "Legacy" }]);
  });

  // TRIUNE-FULL-AUDIT-3d2e78c4fe777d
  it.skip("unfiles optimistically without needing the projects cache", async () => {
    // "" needs no name→id resolution, so the held-open PATCH is the only call.
    let resolvePatch: (value: Response) => void = () => {};
    fetchMock.mockReset();
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolvePatch = resolve;
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_move", project_id: "p_old" })]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useMoveToProject(), { wrapper });

    result.current.mutate({ id: "conv_move", project: "" });

    await waitFor(() => {
      const data = queryClient.getQueryData<ConversationsInfiniteData>([
        "conversations",
        "",
        false,
      ]);
      expect(data!.pages[0].data.find((c) => c.id === "conv_move")!.project_id).toBeNull();
    });

    resolvePatch(
      mockResponse({
        id: "conv_move",
        object: "conversation",
        title: "t",
        created_at: 0,
        updated_at: 1,
        project_id: null,
      }),
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  it.each([undefined, "updated_at", "created_at"])(
    "moves a folder-only row into each matching target cache (window sort: %s)",
    async (windowSort) => {
      // A row may be in one sort's main window but only in folder pages for the other.
      // Each target must be able to render it before its source copy is removed.
      let resolveList: (value: Response) => void = () => {};
      fetchMock.mockReset();
      fetchMock
        .mockReturnValueOnce(
          new Promise<Response>((resolve) => {
            resolveList = resolve;
          }),
        )
        .mockResolvedValueOnce(
          mockResponse({
            id: "conv_deep",
            object: "conversation",
            title: "t",
            created_at: 0,
            updated_at: 1,
            project_id: "p_sprint",
            labels: {},
          }),
        );
      const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
      queryClient.setQueryData(["projects"], [{ id: "p_sprint", name: "Sprint 42" }]);
      const row = conversation({ id: "conv_deep", project_id: "p_old" });
      for (const sortBy of ["updated_at", "created_at"]) {
        const sortKey = sortBy === "created_at" ? [sortBy] : [];
        queryClient.setQueryData(
          ["conversations", "", false, null, "mine", ...sortKey],
          infinitePage(sortBy === windowSort ? [row] : []),
        );
        queryClient.setQueryData(
          ["project-sessions", "Old folder", ...sortKey],
          infinitePage([row]),
        );
        queryClient.setQueryData(
          ["project-sessions", "Sprint 42", ...sortKey],
          infinitePage([conversation({ id: "conv_resident" })]),
        );
      }
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children);
      const { result } = renderHook(() => useMoveToProject(), { wrapper });

      result.current.mutate({ id: "conv_deep", project: "Sprint 42" });

      await waitFor(() => {
        for (const sortBy of ["updated_at", "created_at"]) {
          const sortKey = sortBy === "created_at" ? [sortBy] : [];
          const target = queryClient.getQueryData<ConversationsInfiniteData>([
            "project-sessions",
            "Sprint 42",
            ...sortKey,
          ]);
          const window = queryClient.getQueryData<ConversationsInfiniteData>([
            "conversations",
            "",
            false,
            null,
            "mine",
            ...sortKey,
          ]);
          expect(target!.pages[0].data.map((c) => c.id)).toEqual(
            sortBy === windowSort ? ["conv_resident"] : ["conv_deep", "conv_resident"],
          );
          const moved = [...window!.pages[0].data, ...target!.pages[0].data].find(
            (c) => c.id === "conv_deep",
          );
          expect(moved?.project_id).toBe("p_sprint");
          const oldFolder = queryClient.getQueryData<ConversationsInfiniteData>([
            "project-sessions",
            "Old folder",
            ...sortKey,
          ]);
          expect(oldFolder!.pages[0].data).toEqual([]);
        }
      });

      resolveList(mockResponse({ object: "list", data: [{ id: "p_sprint", name: "Sprint 42" }] }));
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
    },
  );

  // TRIUNE-FULL-AUDIT-0a90a76cd2f116
  it.skip.each(["none", "window", "folder"])(
    "keeps the source row without a matching target (other sort: %s)",
    async (otherSource) => {
      // Visibility in Updated must not drop the only copy available in Created.
      let resolveList: (value: Response) => void = () => {};
      fetchMock.mockReset();
      fetchMock
        .mockReturnValueOnce(
          new Promise<Response>((resolve) => {
            resolveList = resolve;
          }),
        )
        .mockResolvedValueOnce(
          mockResponse({
            id: "conv_deep",
            object: "conversation",
            title: "t",
            created_at: 0,
            updated_at: 1,
            project_id: "p_sprint",
            labels: {},
          }),
        );
      const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
      queryClient.setQueryData(["projects"], [{ id: "p_sprint", name: "Sprint 42" }]);
      const row = conversation({ id: "conv_deep", project_id: "p_old" });
      queryClient.setQueryData(
        ["conversations", "", false, null, "mine", "created_at"],
        infinitePage([]),
      );
      queryClient.setQueryData(
        ["project-sessions", "Old folder", "created_at"],
        infinitePage([row]),
      );
      if (otherSource === "window") {
        queryClient.setQueryData(["conversations", "", false, null, "mine"], infinitePage([row]));
      } else if (otherSource === "folder") {
        queryClient.setQueryData(["project-sessions", "Sprint 42"], infinitePage([]));
      }
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children);
      const { result } = renderHook(() => useMoveToProject(), { wrapper });

      result.current.mutate({ id: "conv_deep", project: "Sprint 42" });
      resolveList(mockResponse({ object: "list", data: [{ id: "p_sprint", name: "Sprint 42" }] }));
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      const oldFolder = queryClient.getQueryData<ConversationsInfiniteData>([
        "project-sessions",
        "Old folder",
        "created_at",
      ]);
      expect(oldFolder!.pages[0].data.map((c) => c.id)).toEqual(["conv_deep"]);
    },
  );

  it("restores the previous membership when the PATCH fails", async () => {
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        mockResponse({ object: "list", data: [{ id: "p_sprint", name: "Sprint 42" }] }),
      )
      .mockResolvedValueOnce(mockResponse({ error: "boom" }, { ok: false, status: 500 }));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(["projects"], [{ id: "p_sprint", name: "Sprint 42" }]);
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([
        conversation({ id: "conv_move", project_id: "p_before", labels: { keep: "me" } }),
      ]),
    );
    queryClient.setQueryData(
      ["project-sessions", "Before folder"],
      infinitePage([conversation({ id: "conv_move", project_id: "p_before" })]),
    );
    const createdSourceKey = ["project-sessions", "Before folder", "created_at"];
    const createdTargetKey = ["project-sessions", "Sprint 42", "created_at"];
    const createdSource = infinitePage([conversation({ id: "conv_move", project_id: "p_before" })]);
    const createdTarget = infinitePage([]);
    queryClient.setQueryData(createdSourceKey, createdSource);
    queryClient.setQueryData(createdTargetKey, createdTarget);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useMoveToProject(), { wrapper });

    result.current.mutate({ id: "conv_move", project: "Sprint 42" });
    await waitFor(() => expect(result.current.isError).toBe(true));

    // A failed move must not leave the row stranded in the target folder.
    const data = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    const row = data!.pages[0].data.find((c) => c.id === "conv_move")!;
    expect(row.project_id).toBe("p_before");
    expect(row.labels).toEqual({ keep: "me" });
    // The overlay dropped the row from its old folder's pages; the rollback
    // must put it back (wholesale snapshot restore, not a field revert).
    const folder = queryClient.getQueryData<ConversationsInfiniteData>([
      "project-sessions",
      "Before folder",
    ]);
    expect(folder!.pages[0].data.map((c) => c.id)).toEqual(["conv_move"]);
    expect(queryClient.getQueryData(createdSourceKey)).toEqual(createdSource);
    expect(queryClient.getQueryData(createdTargetKey)).toEqual(createdTarget);
  });
});

describe("useArchiveConversation", () => {
  const staleListPage = {
    object: "list",
    data: [{ id: "conv_a", object: "conversation", title: "A", created_at: 0, updated_at: 5 }],
    first_id: "conv_a",
    last_id: "conv_a",
    has_more: true,
  };

  // TRIUNE-FULL-AUDIT-bec6cb945bdfb8
  it.skip("PATCHes archived, overlays the flag optimistically, and doesn't race the reindex", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        id: "conv_a",
        object: "conversation",
        title: "A",
        created_at: 0,
        updated_at: 10,
        labels: { triune_project: "Sprint 42" },
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    // Seed the sidebar list (include-archived variant) holding the live row.
    queryClient.setQueryData(["conversations", "", true], {
      pages: [
        {
          data: [
            {
              id: "conv_a",
              object: "conversation",
              title: "A",
              created_at: 0,
              updated_at: 0,
              labels: {},
              permission_level: null,
              status: "idle",
              archived: false,
            },
          ],
          first_id: "conv_a",
          last_id: "conv_a",
          has_more: false,
        },
      ],
      pageParams: [undefined],
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useArchiveConversation(), { wrapper });

    result.current.mutate({ id: "conv_a", archived: true });

    // Optimistic: the cached flag flips before the PATCH resolves (the sidebar
    // filters archived rows out client-side, so the row disappears now).
    await waitFor(() => {
      const d = queryClient.getQueryData(["conversations", "", true]) as {
        pages: { data: { archived?: boolean }[] }[];
      };
      expect(d.pages[0].data[0].archived).toBe(true);
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/sessions/conv_a");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ archived: true });
    // Projects refresh (DB-direct, no lag). Conversations is NOT refetched on
    // success — that would race the search-index reindex and bounce the row
    // back into the sidebar until the index caught up.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["projects"] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ["conversations"] });
  });

  // TRIUNE-FULL-AUDIT-6a7afd61b1e9ad
  it.skip("updates the session snapshot after unarchiving succeeds", async () => {
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        id: "conv_a",
        object: "conversation",
        title: "A",
        created_at: 0,
        updated_at: 10,
        labels: {},
        archived: false,
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(["session", "conv_a"], {
      id: "conv_a",
      agentId: "ag_1",
      agentName: null,
      status: "idle",
      createdAt: 0,
      title: "A",
      items: [],
      permissionLevel: null,
      parentSessionId: null,
      subAgentName: null,
      kind: "default",
      archived: true,
    } satisfies Session);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useArchiveConversation(), { wrapper });

    result.current.mutate({ id: "conv_a", archived: false });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queryClient.getQueryData<Session>(["session", "conv_a"])?.archived).toBe(false);
  });

  it("rolls the flag back from the snapshot when the PATCH fails, without a list refetch", async () => {
    // The archive PATCH fails.
    fetchMock.mockResolvedValueOnce(mockResponse({ error: "nope" }, { ok: false, status: 500 }));
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const key = ["conversations", "", true];
    queryClient.setQueryData(key, {
      pages: [
        {
          data: [
            {
              id: "conv_a",
              object: "conversation",
              title: "A",
              created_at: 0,
              updated_at: 0,
              labels: {},
              permission_level: null,
              status: "idle",
              archived: false,
            },
          ],
          first_id: "conv_a",
          last_id: "conv_a",
          has_more: false,
        },
      ],
      pageParams: [undefined],
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useArchiveConversation(), { wrapper });

    result.current.mutate({ id: "conv_a", archived: true });
    await waitFor(() => expect(result.current.isError).toBe(true));

    // The optimistic overlay is rolled back from the snapshot — the row is
    // visible again (archived:false) — and the rollback did NOT refetch the
    // search-indexed list (which would have raced the reindex).
    const rows = (queryClient.getQueryData(key) as { pages: { data: { archived?: boolean }[] }[] })
      .pages[0].data;
    expect(rows[0].archived).toBe(false);
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ["conversations"] });
  });

  it("does not restore a row with a concurrent delete in flight", async () => {
    let settleArchive = (_res: Response) => {};
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          settleArchive = resolve;
        }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    queryClient.setQueryData(
      ["conversations", "", true],
      infinitePage([conversation({ id: "conv_a" })]),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const archive = renderHook(() => useArchiveConversation(), { wrapper });
    const del = renderHook(() => useStopAndDeleteConversation(), { wrapper });
    const cachedRow = () =>
      queryClient
        .getQueryData<ConversationsInfiniteData>(["conversations", "", true])!
        .pages[0].data.find((row) => row.id === "conv_a");

    archive.result.current.mutate({ id: "conv_a", archived: true });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    fetchMock.mockResolvedValueOnce(mockResponse({}));
    let settleDelete = (_res: Response) => {};
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          settleDelete = resolve;
        }),
    );
    del.result.current.mutate({ id: "conv_a" });
    await waitFor(() => expect(cachedRow()).toBeUndefined());

    settleArchive(mockResponse({ error: "late" }, { ok: false, status: 500 }));
    await waitFor(() => expect(archive.result.current.isError).toBe(true));
    expect(cachedRow()).toBeUndefined();

    settleDelete(mockResponse({ id: "conv_a", deleted: true }));
    await waitFor(() => expect(del.result.current.isSuccess).toBe(true));
  });

  // TRIUNE-FULL-AUDIT-394dc82756111b
  it.skip("filters stale refetches without stopping pagination", async () => {
    let settlePatch = (_res: Response) => {};
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          settlePatch = resolve;
        }),
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const seeded = infinitePage([conversation({ id: "conv_a" })]);
    seeded.pages[0].has_more = true;
    queryClient.setQueryData(["conversations", "", false], seeded);
    const cancelSpy = vi.spyOn(queryClient, "cancelQueries");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const list = renderHook(() => useConversations("", false), { wrapper });
    const archive = renderHook(() => useArchiveConversation(), { wrapper });

    archive.result.current.mutate({ id: "conv_a", archived: true });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: ["project-sessions"] });

    fetchMock.mockResolvedValueOnce(mockResponse(staleListPage));
    await act(() => queryClient.refetchQueries({ queryKey: ["conversations", "", false] }));
    const first = list.result.current.data!.pages[0];
    expect(first.data).toEqual([]);
    expect(first.last_id).toBe("conv_a");

    fetchMock.mockResolvedValueOnce(
      mockResponse({
        data: [conversation({ id: "conv_other" })],
        first_id: "conv_other",
        last_id: "conv_other",
        has_more: false,
      }),
    );
    await act(() => list.result.current.fetchNextPage());
    expect(fetchMock.mock.calls[2][0]).toContain("after=conv_a");

    fetchMock.mockResolvedValueOnce(mockResponse(staleListPage));
    const archivedList = renderHook(() => useConversations("", true), { wrapper });
    await waitFor(() => expect(archivedList.result.current.data).toBeDefined());
    expect(archivedList.result.current.data!.pages[0].data[0].archived).toBe(true);

    settlePatch(
      mockResponse({ id: "conv_a", object: "conversation", archived: true, updated_at: 10 }),
    );
    await waitFor(() => expect(archive.result.current.isSuccess).toBe(true));
  });
});

describe("useDeleteProject", () => {
  function archivedConv(id: string) {
    return mockResponse({
      id,
      object: "conversation",
      title: id,
      created_at: 0,
      updated_at: 10,
      archived: true,
      labels: { triune_project: "Sprint 42" },
    });
  }

  // TRIUNE-FULL-AUDIT-4da4533aede075
  it.skip("archives + unfiles every member, then deletes the first-class project", async () => {
    // 1st call: page of project members. Then one PATCH per member, then the
    // DELETE of the first-class container.
    fetchMock
      .mockResolvedValueOnce(
        mockResponse({
          data: [
            { id: "conv_a", object: "conversation", title: "A", created_at: 0, updated_at: 1 },
            { id: "conv_b", object: "conversation", title: "B", created_at: 0, updated_at: 2 },
          ],
          first_id: "conv_a",
          last_id: "conv_b",
          has_more: false,
        }),
      )
      .mockResolvedValueOnce(archivedConv("conv_a"))
      .mockResolvedValueOnce(archivedConv("conv_b"))
      .mockResolvedValueOnce(mockResponse({ id: "p_1", object: "project.deleted", deleted: true }));

    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useDeleteProject(), { wrapper });

    result.current.mutate({ id: "p_1", name: "Sprint 42" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // The list fetch is filtered by project and includes archived members.
    const listUrl = fetchMock.mock.calls[0][0] as string;
    expect(listUrl).toContain("project=Sprint+42");
    expect(listUrl).toContain("include_archived=true");
    expect(listUrl).toContain("visibility=all");

    // Each member is archived AND detached (project_id cleared + label removed)
    // via PATCH — never deleted.
    const patches = (fetchMock.mock.calls.slice(1, 3) as [string, RequestInit][]).map(
      ([url, init]) => ({ url, init }),
    );
    expect(patches.map((p) => p.url).sort()).toEqual([
      "/v1/sessions/conv_a",
      "/v1/sessions/conv_b",
    ]);
    for (const { init } of patches) {
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(init.body as string)).toEqual({
        archived: true,
        project_id: "",
        labels: { triune_project: "" },
      });
    }

    // Finally the first-class container is removed.
    const [delUrl, delInit] = fetchMock.mock.calls[3] as [string, RequestInit];
    expect(delUrl).toBe("/v1/projects/p_1");
    expect(delInit.method).toBe("DELETE");

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["conversations"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["projects"] });
  });

  it("throws with succeeded/failed split when some archives fail", async () => {
    fetchMock
      .mockResolvedValueOnce(
        mockResponse({
          data: [
            { id: "conv_a", object: "conversation", title: "A", created_at: 0, updated_at: 1 },
            { id: "conv_b", object: "conversation", title: "B", created_at: 0, updated_at: 2 },
          ],
          first_id: "conv_a",
          last_id: "conv_b",
          has_more: false,
        }),
      )
      .mockResolvedValueOnce(archivedConv("conv_a"))
      .mockResolvedValueOnce(mockResponse({}, { ok: false, status: 403 }));

    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useDeleteProject(), { wrapper });

    result.current.mutate({ id: "p_1", name: "Sprint 42" });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.error).toMatchObject({
      message: "Failed to archive and unfile 1 of 2 conversations",
      failed: ["conv_b"],
      succeeded: ["conv_a"],
      total: 2,
    });
  });
});

describe("undoArchiveConversations optimistic restore", () => {
  // TRIUNE-FULL-AUDIT-5f9c711e1e17e8
  it.skip("restores owned rows to Mine without inserting them into Shared", async () => {
    const viewer = vi.spyOn(identity, "getCurrentUserId").mockReturnValue("local");
    try {
      const queryClient = new QueryClient();
      const mineKey = ["conversations", "", false, null, "mine"];
      const sharedKey = ["conversations", "", false, null, "shared"];
      queryClient.setQueryData(mineKey, infinitePage([]));
      queryClient.setQueryData(sharedKey, infinitePage([]));
      fetchMock.mockResolvedValueOnce(
        mockResponse(conversation({ id: "conv_owned", archived: false })),
      );

      await undoArchiveConversations(queryClient, [
        conversation({ id: "conv_owned", owner: "local", archived: true }),
      ]);

      const mine = queryClient.getQueryData<ConversationsInfiniteData>(mineKey);
      const shared = queryClient.getQueryData<ConversationsInfiniteData>(sharedKey);
      expect(mine?.pages[0].data.map((row) => row.id)).toEqual(["conv_owned"]);
      expect(mine?.pages[0].data[0].archived).toBe(false);
      expect(shared?.pages[0].data).toEqual([]);
    } finally {
      viewer.mockRestore();
    }
  });

  // TRIUNE-FULL-AUDIT-a2afbe761415a1
  it.skip("re-injects evicted rows into cached lists before the unarchive PATCH settles", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // A refetch already evicted the archived row from the sidebar list, so the
    // flag-flip overlay has nothing to un-hide — this exercises the injection.
    queryClient.setQueryData(
      ["conversations", "", false],
      infinitePage([conversation({ id: "conv_keep" })]),
    );
    // Search lists have server-owned membership; the row must not land there.
    queryClient.setQueryData(["conversations", "term", false], infinitePage([]));
    // Hold the unarchive PATCH in flight so the assertions below can only be
    // satisfied by the synchronous cache write, never the network round-trip.
    let resolvePatch!: (value: Response) => void;
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        }),
    );

    const undo = undoArchiveConversations(queryClient, [
      conversation({ id: "conv_a", archived: true }),
    ]);

    await waitFor(() => {
      const data = queryClient.getQueryData<ConversationsInfiniteData>([
        "conversations",
        "",
        false,
      ]);
      expect(data?.pages[0].data.map((c) => c.id)).toEqual(["conv_a", "conv_keep"]);
    });
    const data = queryClient.getQueryData<ConversationsInfiniteData>(["conversations", "", false]);
    expect(data?.pages[0].data[0].archived).toBe(false);
    const search = queryClient.getQueryData<ConversationsInfiniteData>([
      "conversations",
      "term",
      false,
    ]);
    expect(search?.pages[0].data).toEqual([]);

    resolvePatch(mockResponse(conversation({ id: "conv_a", archived: false, updated_at: 101 })));
    await undo;
  });
});

it("fetches and deduplicates pins across mine and shared scopes", async () => {
  const row = (id: string) => ({
    id,
    object: "conversation",
    title: id,
    created_at: 0,
    updated_at: 1,
    labels: { [PINNED_LABEL_KEY]: "1" },
    permission_level: 4,
  });
  fetchMock
    .mockResolvedValueOnce(mockResponse({ data: [row("mine"), row("overlap")] }))
    .mockResolvedValueOnce(
      mockResponse({ data: [{ ...row("shared"), permission_level: 1 }, row("overlap")] }),
    );
  const result = await fetchPinnedConversations();
  expect(result.conversations.map((c) => c.id).sort()).toEqual(["mine", "overlap", "shared"]);
  expect(result.filterHonoredByScope).toEqual({ mine: true, shared: true });
  const params = fetchMock.mock.calls.map(
    ([url]) => new URL(String(url), "http://localhost").searchParams,
  );
  expect(params.map((p) => p.get("visibility"))).toEqual(["mine", "shared"]);
  expect(params.every((p) => p.get("limit") === "30" && p.get("pinned") === "true")).toBe(true);
});

it("rejects a pin at the cap without sending a request or changing membership", async () => {
  const queryClient = new QueryClient();
  const conversations = Array.from(
    { length: 30 },
    (_, i) =>
      ({
        id: `pin-${i}`,
        object: "conversation",
        title: `Pin ${i}`,
        created_at: 0,
        updated_at: 1,
        labels: { [PINNED_LABEL_KEY]: "1" },
        permission_level: 4,
      }) as Conversation,
  );
  queryClient.setQueryData(PINNED_CONVERSATIONS_KEY, { conversations, filterHonored: true });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  const { result } = renderHook(useTogglePinnedConversation, { wrapper });
  act(() => result.current.mutate({ id: "too-many", pinned: true }));
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(
    queryClient.getQueryData<PinnedConversationsResult>(PINNED_CONVERSATIONS_KEY)?.conversations,
  ).toEqual(conversations);
});

describe("opaque pagination during optimistic removal", () => {
  // TRIUNE-FULL-AUDIT-e7445eda3f0313
  it.skip.each([
    ["archive", "cached", false],
    ["archive", "cached", true],
    ["archive", "fetched", false],
    ["archive", "fetched", true],
    ["delete", "cached", false],
    ["delete", "cached", true],
    ["delete", "fetched", false],
    ["delete", "fetched", true],
  ] as const)(
    "continues after %s on a %s page (fully filtered: %s)",
    async (operation, source, fully) => {
      const cursor = "eyJvZmZzZXQiOjMwfQ==/+opaque";
      const original = infinitePage([
        ...(fully ? [] : [conversation({ id: "keep" })]),
        conversation({ id: "conv_a" }),
      ]);
      original.pages[0].last_id = cursor;
      original.pages[0].has_more = true;
      const nextPage = infinitePage([conversation({ id: "next" })]).pages[0];
      const responses = source === "fetched" ? [original.pages[0], nextPage] : [nextPage];
      let finish!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      fetchMock.mockImplementation((_url: string, options?: RequestInit) =>
        options?.method && options.method !== "GET"
          ? pending
          : Promise.resolve(mockResponse(responses.shift())),
      );
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      });
      const key = ["conversations", "", false];
      client.setQueryData(key, original);
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children);
      const { result, unmount } = renderHook(
        () => ({
          list: { ...useConversations() },
          archive: useArchiveConversation(),
          remove: useStopAndDeleteConversation(),
        }),
        { wrapper },
      );
      let mutation!: Promise<unknown>;
      act(() => {
        mutation =
          operation === "archive"
            ? result.current.archive.mutateAsync({ id: "conv_a", archived: true })
            : result.current.remove.mutateAsync({ id: "conv_a" });
      });
      await waitFor(() =>
        expect(client.getQueryData<ConversationsInfiniteData>(key)!.pages[0].data).toHaveLength(
          fully ? 0 : 1,
        ),
      );
      if (source === "fetched") {
        await act(async () => {
          await result.current.list.refetch();
        });
      }
      const first = client.getQueryData<ConversationsInfiniteData>(key)!.pages[0];
      expect(first.data.map((r) => r.id)).toEqual(fully ? [] : ["keep"]);
      expect(first.last_id).toBe(cursor);
      expect(first.has_more).toBe(true);
      await act(async () => {
        await result.current.list.fetchNextPage();
      });
      const lastRequest = fetchMock.mock.calls
        .filter(([url]) => String(url).startsWith("/v1/sessions?"))
        .at(-1)![0];
      expect(new URL(lastRequest, "http://localhost").searchParams.get("after")).toBe(cursor);
      await waitFor(() => expect(result.current.list.data?.pages.at(-1)?.data[0]?.id).toBe("next"));
      await act(async () => {
        finish(mockResponse({ id: "conv_a", archived: true, deleted: true }));
        await mutation;
      });
      unmount();
      client.clear();
    },
  );

  // TRIUNE-FULL-AUDIT-d009cb79b729ac
  it.skip.each([false, true])(
    "repairs only a known legacy deleted anchor (fully filtered: %s)",
    async (fully) => {
      markSessionsDeleting(["deleted"]);
      const page = infinitePage([
        ...(fully ? [] : [conversation({ id: "keep" })]),
        conversation({ id: "deleted" }),
      ]).pages[0];
      page.has_more = true;
      fetchMock.mockResolvedValueOnce(mockResponse(page));
      const client = new QueryClient();
      const filtered = await fetchConversationsPage({
        searchQuery: "",
        includeArchived: false,
        queryClient: client,
      });
      expect(filtered.last_id).toBe(fully ? null : "keep");
      expect(filtered.has_more).toBe(true);
      client.clear();
    },
  );
});

// TRIUNE-FULL-AUDIT-a2c0b5b3650bbc
it.skip("uses the configured API page size for archived initial loads and pagination", async () => {
  const first = infinitePage([conversation({ id: "archived" })]).pages[0];
  first.has_more = true;
  first.last_id = "opaque-archive-next";
  fetchMock
    .mockResolvedValueOnce(mockResponse(first))
    .mockResolvedValueOnce(mockResponse({ ...first, has_more: false }));
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        SidebarConfigContext.Provider,
        { value: { ...sidebarConfig, sessionPageSize: 50 } },
        children,
      ),
    );
  const { result, unmount } = renderHook(
    () => useConversations("", false, { snapshot: true }, undefined, "archived"),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  await act(async () => {
    await result.current.fetchNextPage();
  });
  const calls = fetchMock.mock.calls.map(([url]) => new URL(url, "http://localhost").searchParams);
  expect(calls.map((p) => p.get("limit"))).toEqual(["50", "50"]);
  expect(calls[1].get("after")).toBe(first.last_id);
  unmount();
  client.clear();
});
