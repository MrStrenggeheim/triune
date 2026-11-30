// Modified for Triune.

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { authenticatedFetch } from "@/lib/identity";
import type * as IdentityModule from "@/lib/identity";
import { conversation } from "@/test/sidebarMockHelpers";
import { sessionUpdatesSocket } from "@/lib/sessionUpdatesSocket";
import { sessionRowsPage } from "@/lib/sidebarData";
import { useConversationBranches, useSidebarBranchChildren } from "./useConversationBranches";

vi.mock("@/lib/identity", async (original) => ({
  ...(await original<typeof IdentityModule>()),
  authenticatedFetch: vi.fn(),
}));

const rows = [conversation("root")];
const clients: QueryClient[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

function wrapper({ children }: { children: ReactNode }) {
  const [client] = clients;
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function setup() {
  clients.push(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
}

it("uses the root list as-is when its active row is already loaded", async () => {
  setup();
  const { result } = renderHook(
    () =>
      useConversationBranches({
        enabled: true,
        rows,
        activeId: "root",
        filter: "mine",
        sortBy: "updated_at",
      }),
    { wrapper },
  );
  await act(async () => {});
  expect(result.current.rows).toEqual(rows);
  expect(authenticatedFetch).not.toHaveBeenCalled();
});

it("loads one metadata lineage for an off-window active row without opening its ancestors", async () => {
  setup();
  const active = conversation("active");
  vi.mocked(authenticatedFetch).mockImplementation(async () =>
    Response.json(sessionRowsPage([...rows, active])),
  );
  const { result, rerender } = renderHook(
    ({ ready }) =>
      useConversationBranches({
        enabled: true,
        ready,
        rows,
        activeId: active.id,
        filter: "mine",
        sortBy: "updated_at",
      }),
    { wrapper, initialProps: { ready: false } },
  );
  expect(authenticatedFetch).not.toHaveBeenCalled();
  rerender({ ready: true });
  await waitFor(() => expect(result.current.rows).toContainEqual(active));
  expect(result.current.expanded.size).toBe(0);
  expect(authenticatedFetch).toHaveBeenCalledExactlyOnceWith("/v1/sessions/active/branch-lineage", {
    signal: expect.any(AbortSignal),
  });
});

it("only fetches the requested parent page on expansion and on explicit continuation", async () => {
  setup();
  vi.mocked(authenticatedFetch).mockImplementation(async (url) =>
    Response.json(
      String(url).endsWith("after=one")
        ? sessionRowsPage([conversation("two")])
        : sessionRowsPage([conversation("one")], true),
    ),
  );
  const { result, rerender } = renderHook(
    ({ open }) => useSidebarBranchChildren("root", "shared", "created_at", open),
    { wrapper, initialProps: { open: false } },
  );
  expect(authenticatedFetch).not.toHaveBeenCalled();
  rerender({ open: true });
  await waitFor(() => expect(result.current.hasNextPage).toBe(true));
  expect(authenticatedFetch).toHaveBeenCalledExactlyOnceWith(
    "/v1/sessions/root/branch-children?visibility=shared&sort_by=created_at&limit=20",
    { signal: expect.any(AbortSignal) },
  );
  await act(async () => {
    await result.current.fetchNextPage();
  });
  await waitFor(() =>
    expect(result.current.data?.pages.map((page) => page.data[0].id)).toEqual(["one", "two"]),
  );
  expect(result.current.hasNextPage).toBe(false);
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
});

it("treats an absent branch endpoint as empty without requesting an inventory or snapshot", async () => {
  setup();
  vi.mocked(authenticatedFetch).mockImplementation(async () => new Response(null, { status: 404 }));
  const { result } = renderHook(
    () => useSidebarBranchChildren("root", "mine", "updated_at", true),
    { wrapper },
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(result.current.data?.pages[0].data).toEqual([]);
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
});

it("polls only an open parent while disconnected", async () => {
  setup();
  let connected = true;
  const listeners = new Set<() => void>();
  vi.spyOn(sessionUpdatesSocket, "isConnected").mockImplementation(() => connected);
  vi.spyOn(sessionUpdatesSocket, "subscribeStatus").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  vi.mocked(authenticatedFetch).mockImplementation(async () => Response.json(sessionRowsPage([])));
  vi.useFakeTimers();
  try {
    const { rerender } = renderHook(
      ({ open }) => useSidebarBranchChildren("root", "mine", "updated_at", open),
      { wrapper, initialProps: { open: true } },
    );
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
    act(() => {
      connected = false;
      for (const listener of listeners) listener();
    });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(authenticatedFetch).toHaveBeenCalledTimes(2);
    rerender({ open: false });
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
