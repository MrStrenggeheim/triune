// Modified for Triune.
import type { ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ErrorItem, MessageItem } from "@/lib/conversationItems";
import { itemsToBlocks } from "@/lib/itemsToBlocks";
import { latestActivityErrorState } from "@/lib/sessionError";
import { fetchSessionItemsPage, type SessionItemsPage } from "@/lib/sessionsApi";
import { conversationRegistry } from "@/store/conversationRegistry";
import { useSessionErrors, useSessionErrorStates } from "./useSessionErrors";
import { useSidebarStatusRollup } from "./useSidebarStatusRollup";
import { clearSessionDrafts, setSessionDraft } from "@/lib/sessionDrafts";
import {
  markConversationRead,
  markConversationUnread,
  resetReadStateForTests,
} from "./useUnseenConversations";
import type { SessionActivityDescendant } from "./useConversations";

vi.mock("@/lib/sessionsApi", () => ({
  ApiError: class ApiError extends Error {},
  fetchSessionItemsPage: vi.fn(),
}));
const fetchPage = vi.mocked(fetchSessionItemsPage);
const session = { id: "session1", updated_at: 100, status: "idle" as const };
const message = (text: string): MessageItem => ({
  id: "message1",
  response_id: "response1",
  type: "message",
  status: "completed",
  role: "assistant",
  content: [{ type: "output_text", text }],
});
const errorPage: SessionItemsPage = {
  items: [
    message(
      "API Error: Request rejected (429) · REQUEST_LIMIT_EXCEEDED: Exceeded workspace input tokens per minute rate limit.",
    ),
  ],
  hasMore: true,
};
const normalPage: SessionItemsPage = { items: [message("Recovered.")], hasMore: true };
const disconnectPage: SessionItemsPage = {
  items: [
    {
      id: "disconnect1",
      response_id: "response1",
      type: "error",
      status: "completed",
      source: "execution",
      code: "runner_disconnected",
      message: "Runner disconnected unexpectedly.",
    },
  ],
  hasMore: true,
};
const runnerError: ErrorItem = {
  id: "error1",
  response_id: "response1",
  type: "error",
  status: "completed",
  source: "execution",
  code: "runner_error",
  message: "The runner failed before its connection dropped.",
};

function harness() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

function deferredPage() {
  let resolve!: (page: SessionItemsPage) => void;
  const promise = new Promise<SessionItemsPage>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  fetchPage.mockReset();
  fetchPage.mockResolvedValue(normalPage);
  conversationRegistry.clear();
  clearSessionDrafts();
  resetReadStateForTests();
});

// TRIUNE-FULL-AUDIT-50329c16bdfedc
it.skip("skips history for conclusive rows and keeps the fallback for unknown evidence", async () => {
  const { wrapper } = harness();
  const hook = renderHook(
    () =>
      useSessionErrorStates([
        { ...session, latest_error: "error" },
        { ...session, id: "clear", latest_error: "clear" },
        { ...session, id: "ambiguous", latest_error: "unknown" },
      ]),
    { wrapper },
  );
  expect(hook.result.current).toEqual(["error", null, null]);
  await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
  expect(fetchPage).toHaveBeenCalledWith("ambiguous", expect.objectContaining({ limit: 1 }));
});

describe("descendant facts without transcript hydration", () => {
  const descendant: SessionActivityDescendant = {
    ...session,
    pending_elicitations_count: 0,
    viewer_last_seen: 99,
  };

  // TRIUNE-FULL-AUDIT-e4a63c68d393b9
  it.skip("retains unknown errors and reacts to exact-version cached errors without fetching", async () => {
    const { client, wrapper } = harness();
    const hook = renderHook(() => useSessionErrorStates([session], { fetchMissing: false }), {
      wrapper,
    });
    expect(hook.result.current).toEqual([undefined]);
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    act(() => {
      client.setQueryData(["session-latest-error", session.id, 100, "idle", undefined], "error");
    });
    await waitFor(() => expect(hook.result.current).toEqual(["error"]));
    act(() => {
      client.setQueryData(["session-latest-error", session.id, 100, "idle", undefined], null);
    });
    await waitFor(() => expect(hook.result.current).toEqual([null]));
    await act(() => client.invalidateQueries({ queryKey: ["session-latest-error", session.id] }));
    expect(hook.result.current).toEqual([undefined]);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("folds unique raw descendants, updates viewer state and clears revoked members", async () => {
    const { wrapper } = harness();
    const rows: SessionActivityDescendant[] = [
      { ...descendant, status: "failed", pending_elicitations_count: 2 },
      { ...descendant, status: "failed", pending_elicitations_count: 2 },
      { ...descendant, id: "grandchild", status: "running", pending_elicitations_count: 3 },
    ];
    const hook = renderHook(({ members }) => useSidebarStatusRollup(members, "parent"), {
      wrapper,
      initialProps: { members: rows },
    });
    expect(hook.result.current.states).toEqual([
      { kind: "error" },
      { kind: "awaiting", count: 5 },
      { kind: "unseen" },
      { kind: "running" },
    ]);
    act(() => setSessionDraft(descendant.id, { text: "draft", files: [] }));
    expect(hook.result.current.hasDraft).toBe(true);
    act(() => markConversationRead(descendant.id, 100));
    expect(hook.result.current.states.some((state) => state.kind === "unseen")).toBe(false);
    act(() => markConversationUnread("grandchild", 100));
    expect(hook.result.current.states.some((state) => state.kind === "unseen")).toBe(true);
    hook.rerender({ members: [] });
    expect(hook.result.current).toEqual({ states: [], hasDraft: false, incomplete: false });
    expect(fetchPage).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-73356520bbd156
  it.skip("suppresses only the active member's draft and automatic unread, preserving explicit unread", () => {
    const { wrapper } = harness();
    setSessionDraft(descendant.id, { text: "active draft", files: [] });
    const hook = renderHook(({ activeId }) => useSidebarStatusRollup([descendant], activeId), {
      wrapper,
      initialProps: { activeId: descendant.id },
    });
    expect(hook.result.current.hasDraft).toBe(false);
    expect(hook.result.current.states).toEqual([]);
    expect(hook.result.current.incomplete).toBe(true);
    act(() => markConversationUnread(descendant.id, 100));
    expect(hook.result.current.states).toEqual([{ kind: "unseen" }]);
    hook.rerender({ activeId: "parent" });
    expect(hook.result.current.hasDraft).toBe(true);
  });
});
afterEach(() => {
  cleanup();
  conversationRegistry.clear();
});

describe("useSessionErrors", () => {
  // TRIUNE-FULL-AUDIT-16796f67021b4f
  it.skip("clears a live runner disconnect as soon as host liveness recovers", () => {
    const entry = conversationRegistry.acquire(session.id);
    entry.setState({
      blocks: itemsToBlocks(disconnectPage.items),
      loadingConversation: false,
      abortController: new AbortController(),
    });
    const { wrapper } = harness();
    const hook = renderHook(
      ({ host_online }) => useSessionErrorStates([{ ...session, host_online }]),
      { wrapper, initialProps: { host_online: false } },
    );

    expect(hook.result.current).toEqual(["disconnected"]);
    hook.rerender({ host_online: true });
    expect(hook.result.current).toEqual(["recovered_disconnect"]);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-57a05389211c1c
  it.skip("reads a failed unopened row so a recovered disconnect does not stay red", async () => {
    fetchPage.mockResolvedValue({ ...disconnectPage, hasMore: false });
    const { wrapper } = harness();
    const hook = renderHook(
      () => useSessionErrorStates([{ ...session, status: "failed", host_online: true }]),
      { wrapper },
    );

    await waitFor(() => expect(hook.result.current).toEqual(["recovered_disconnect"]));
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-748422e3f9859a
  it.skip.each([
    { hostOnline: true, label: "online" },
    { hostOnline: false, label: "offline" },
  ])(
    "matches the full mixed-fault classification for an unopened $label host",
    async ({ hostOnline }) => {
      const disconnect = disconnectPage.items[0]!;
      const fullItems = [runnerError, disconnect];
      fetchPage
        .mockResolvedValueOnce({ items: [disconnect], hasMore: true })
        .mockResolvedValueOnce({ items: [runnerError], hasMore: false });
      const fullState = latestActivityErrorState(itemsToBlocks(fullItems), hostOnline);
      const { wrapper } = harness();
      const hook = renderHook(
        () => useSessionErrorStates([{ ...session, status: "failed", host_online: hostOnline }]),
        { wrapper },
      );

      expect(fullState).toBe("error");
      await waitFor(() => expect(hook.result.current).toEqual([fullState]));
      expect(fetchPage).toHaveBeenNthCalledWith(2, session.id, {
        olderThan: "disconnect1",
        limit: 8,
        signal: expect.any(AbortSignal),
      });
    },
  );

  // TRIUNE-FULL-AUDIT-d773cbe20bdeb1
  it.skip("keeps a conservative fault when the disconnect boundary exceeds the bounded read", async () => {
    const disconnect = disconnectPage.items[0]!;
    fetchPage
      .mockResolvedValueOnce({ items: [disconnect], hasMore: true })
      .mockResolvedValueOnce({ items: [], hasMore: true });
    const { wrapper } = harness();
    const hook = renderHook(
      () => useSessionErrorStates([{ ...session, status: "failed", host_online: true }]),
      { wrapper },
    );

    await waitFor(() => expect(hook.result.current).toEqual(["error"]));
  });

  // TRIUNE-FULL-AUDIT-f16b9c8c48d4c6
  it.skip("keeps partial disconnect evidence when its pagination request returns 503", async () => {
    const disconnect = disconnectPage.items[0]!;
    fetchPage
      .mockResolvedValueOnce({ items: [disconnect], hasMore: true })
      .mockRejectedValueOnce(new Error("503 Service Unavailable"));
    const { wrapper } = harness();
    const hook = renderHook(
      () => useSessionErrorStates([{ ...session, status: "failed", host_online: true }]),
      { wrapper },
    );

    await waitFor(() => expect(hook.result.current).toEqual(["error"]));
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  // TRIUNE-FULL-AUDIT-db7c7d663445d0
  it.skip("flags an unopened idle session from its latest native message and reuses the cache", async () => {
    fetchPage.mockResolvedValue(errorPage);
    const { wrapper } = harness();
    const first = renderHook(() => useSessionErrors([session]), { wrapper });
    await waitFor(() => expect(first.result.current).toEqual([true]));
    expect(fetchPage).toHaveBeenCalledWith(session.id, {
      limit: 1,
      signal: expect.any(AbortSignal),
    });
    first.unmount();

    const reopened = renderHook(() => useSessionErrors([session]), { wrapper });
    expect(reopened.result.current).toEqual([true]);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-bbd8318fdb258d
  it.skip("refetches and clears the error when the existing updated_at signal advances", async () => {
    fetchPage.mockResolvedValueOnce(errorPage).mockResolvedValueOnce(normalPage);
    const { wrapper } = harness();
    const hook = renderHook(({ updated_at }) => useSessionErrors([{ ...session, updated_at }]), {
      wrapper,
      initialProps: { updated_at: 100 },
    });
    await waitFor(() => expect(hook.result.current).toEqual([true]));
    hook.rerender({ updated_at: 101 });
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.result.current).toEqual([false]));
  });

  // TRIUNE-FULL-AUDIT-cfe84942532467
  it.skip("drops tail caches superseded by a newer updated_at", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { wrapper, client } = harness();
      const hook = renderHook(({ updated_at }) => useSessionErrors([{ ...session, updated_at }]), {
        wrapper,
        initialProps: { updated_at: 100 },
      });
      for (let updated_at = 101; updated_at <= 105; updated_at++) {
        hook.rerender({ updated_at });
      }
      await waitFor(() => expect(client.isFetching()).toBe(0));
      act(() => vi.advanceTimersByTime(60_000));
      const cached = client
        .getQueryCache()
        .findAll({ queryKey: ["session-latest-error", session.id] });
      expect(cached.map((query) => query.queryKey[2])).toEqual([105]);
    } finally {
      vi.useRealTimers();
    }
  });

  // TRIUNE-FULL-AUDIT-de104a4d8bea01
  it.skip("reuses the tail cache when the sidebar remounts within the gc window", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fetchPage.mockResolvedValue(errorPage);
      const { wrapper } = harness();
      const first = renderHook(() => useSessionErrors([session]), { wrapper });
      await waitFor(() => expect(first.result.current).toEqual([true]));
      first.unmount();
      act(() => vi.advanceTimersByTime(10_000));
      const reopened = renderHook(() => useSessionErrors([session]), { wrapper });
      expect(reopened.result.current).toEqual([true]);
      expect(fetchPage).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // TRIUNE-FULL-AUDIT-89fdbcc0916b6e
  it.skip("does not let an older tail request resurrect an error after a newer message", async () => {
    const old = deferredPage();
    fetchPage.mockReturnValueOnce(old.promise).mockResolvedValueOnce(normalPage);
    const { wrapper, client } = harness();
    const hook = renderHook(({ updated_at }) => useSessionErrors([{ ...session, updated_at }]), {
      wrapper,
      initialProps: { updated_at: 100 },
    });
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
    hook.rerender({ updated_at: 101 });
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
    await act(async () => old.resolve(errorPage));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(hook.result.current).toEqual([false]);
  });

  // TRIUNE-FULL-AUDIT-50d6cb075d85ed
  it.skip("shares one request between a row and its collapsed project marker", async () => {
    fetchPage.mockResolvedValue(errorPage);
    const { wrapper } = harness();
    const hook = renderHook(() => [useSessionErrors([session]), useSessionErrors([session])], {
      wrapper,
    });
    await waitFor(() => expect(hook.result.current).toEqual([[true], [true]]));
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-4210ac290ce010
  it.skip("reads and subscribes to an already-loaded transcript without extra HTTP or streams", () => {
    const entry = conversationRegistry.acquire(session.id);
    entry.setState({
      blocks: itemsToBlocks(errorPage.items),
      loadingConversation: false,
      abortController: new AbortController(),
    });
    const { wrapper } = harness();
    const hook = renderHook(() => useSessionErrors([session]), { wrapper });
    expect(hook.result.current).toEqual([true]);
    act(() => entry.setState({ blocks: itemsToBlocks(normalPage.items) }));
    expect(hook.result.current).toEqual([false]);
    act(() => entry.setState({ blocks: itemsToBlocks(errorPage.items) }));
    expect(hook.result.current).toEqual([true]);
    act(() => entry.setState({ status: "streaming" }));
    expect(hook.result.current).toEqual([false]);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-9bbde6c80a4e8d
  it.skip("keeps the outgoing badge from observed item updates when the reader detaches", async () => {
    const entry = conversationRegistry.acquire(session.id);
    const release = conversationRegistry.retain(session.id);
    entry.setState({
      blocks: itemsToBlocks(normalPage.items),
      loadingConversation: false,
      abortController: new AbortController(),
    });
    const { wrapper } = harness();
    const hook = renderHook(() => useSessionErrorStates([session]), { wrapper });
    expect(hook.result.current).toEqual([null]);
    act(() => entry.setState({ blocks: itemsToBlocks(errorPage.items) }));
    expect(hook.result.current).toEqual(["error"]);
    await act(async () => release());
    expect(hook.result.current).toEqual(["error"]);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-49a0dacb7826ae
  it.skip("repairs a retained tail on a newer idle signal and applies error summaries at the same timestamp", async () => {
    const entry = conversationRegistry.acquire(session.id);
    const release = conversationRegistry.retain(session.id);
    entry.setState({
      blocks: itemsToBlocks(normalPage.items),
      loadingConversation: false,
      abortController: new AbortController(),
    });
    fetchPage.mockResolvedValueOnce(errorPage);
    const { wrapper } = harness();
    type Row = typeof session & { latest_error?: "clear" | "error" };
    const hook = renderHook((row: Row) => useSessionErrorStates([row]), {
      wrapper,
      initialProps: session as Row,
    });
    await act(async () => release());
    expect(fetchPage).not.toHaveBeenCalled();
    hook.rerender({ ...session, updated_at: 101 });
    await waitFor(() => expect(hook.result.current).toEqual(["error"]));
    expect(fetchPage).toHaveBeenCalledTimes(1);
    hook.rerender({ ...session, updated_at: 101, latest_error: "clear" });
    expect(hook.result.current).toEqual([null]);
    hook.rerender({ ...session, updated_at: 101, latest_error: "error" });
    expect(hook.result.current).toEqual(["error"]);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-f86f1deeacda6f
  it.skip("does not relabel an unchanged live tail as fresh when the idle row advances", async () => {
    const entry = conversationRegistry.acquire(session.id);
    entry.setState({
      blocks: itemsToBlocks(normalPage.items),
      abortController: new AbortController(),
    });
    fetchPage.mockResolvedValueOnce(errorPage);
    const { wrapper } = harness();
    const hook = renderHook(
      (updated_at: number) => useSessionErrorStates([{ ...session, updated_at }]),
      {
        wrapper,
        initialProps: 100,
      },
    );
    expect(fetchPage).not.toHaveBeenCalled();
    hook.rerender(101);
    await waitFor(() => expect(hook.result.current).toEqual(["error"]));
    expect(fetchPage).toHaveBeenCalledTimes(1);
    act(() => entry.setState({ blocks: itemsToBlocks(normalPage.items) }));
    expect(hook.result.current).toEqual([null]);
  });

  // TRIUNE-FULL-AUDIT-9faa56c011bc46
  it.skip("repairs a new idle turn even when its running and settled rows share a timestamp", async () => {
    const entry = conversationRegistry.acquire(session.id);
    const release = conversationRegistry.retain(session.id);
    entry.setState({
      blocks: itemsToBlocks(normalPage.items),
      abortController: new AbortController(),
    });
    const { client, wrapper } = harness();
    client.setQueryData(["session-latest-error", session.id, 100, "idle", undefined], null);
    fetchPage.mockResolvedValueOnce(errorPage);
    const hook = renderHook(
      (status: "idle" | "running") => useSessionErrorStates([{ ...session, status }]),
      { wrapper, initialProps: "idle" as "idle" | "running" },
    );
    await act(async () => release());
    hook.rerender("running");
    expect(fetchPage).not.toHaveBeenCalled();
    hook.rerender("idle");
    await waitFor(() => expect(hook.result.current).toEqual(["error"]));
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-8980bb057eede0
  it.skip("waits for an in-flight history load instead of requesting a redundant tail", async () => {
    const entry = conversationRegistry.acquire(session.id);
    entry.setState({ loadingConversation: true });
    const { wrapper } = harness();
    const hook = renderHook(() => useSessionErrors([session]), { wrapper });
    await act(async () => {});
    expect(fetchPage).not.toHaveBeenCalled();

    await act(async () => entry.setState({ abortController: new AbortController() }));
    expect(fetchPage).not.toHaveBeenCalled();

    await act(async () =>
      entry.setState({ blocks: itemsToBlocks(errorPage.items), loadingConversation: false }),
    );
    expect(hook.result.current).toEqual([true]);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-9ffc8f703dbf61
  it.skip("falls back to a tail if the in-flight history load fails", async () => {
    const entry = conversationRegistry.acquire(session.id);
    entry.setState({ loadingConversation: true, abortController: new AbortController() });
    fetchPage.mockResolvedValue(errorPage);
    const { wrapper } = harness();
    const hook = renderHook(() => useSessionErrors([session]), { wrapper });
    await act(async () => {});
    expect(fetchPage).not.toHaveBeenCalled();

    act(() =>
      entry.setState({
        loadingConversation: false,
        conversationLoadError: new Error("history unavailable"),
      }),
    );
    await waitFor(() => expect(hook.result.current).toEqual([true]));
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-c458c3f0c3cc68
  it.skip("falls back to the latest item after a live transcript is evicted", async () => {
    const entry = conversationRegistry.acquire(session.id);
    entry.setState({
      blocks: itemsToBlocks(errorPage.items),
      loadingConversation: false,
      abortController: new AbortController(),
    });
    const { wrapper, client } = harness();
    const hook = renderHook(() => useSessionErrors([session]), { wrapper });
    expect(hook.result.current).toEqual([true]);
    act(() => conversationRegistry.release(session.id));
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(hook.result.current).toEqual([false]);
  });

  // TRIUNE-FULL-AUDIT-26468b0dac0a28
  it.skip("does not treat a dead stream's retained transcript as current", async () => {
    const controller = new AbortController();
    controller.abort();
    conversationRegistry.acquire(session.id).setState({
      blocks: itemsToBlocks(normalPage.items),
      loadingConversation: false,
      abortController: controller,
    });
    fetchPage.mockResolvedValue(errorPage);
    const { wrapper } = harness();
    const hook = renderHook(() => useSessionErrors([session]), { wrapper });
    await waitFor(() => expect(hook.result.current).toEqual([true]));
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-AUDIT-20261203-158
  it.skip("revalidates a superseded tail cache when the live transcript is evicted", async () => {
    fetchPage.mockResolvedValueOnce(errorPage).mockResolvedValueOnce(normalPage);
    const { wrapper, client } = harness();
    const hook = renderHook(() => useSessionErrors([session]), { wrapper });
    await waitFor(() => expect(hook.result.current).toEqual([true]));
    act(() =>
      conversationRegistry.acquire(session.id).setState({
        blocks: itemsToBlocks(normalPage.items),
        loadingConversation: false,
        abortController: new AbortController(),
      }),
    );
    expect(hook.result.current).toEqual([false]);
    act(() => conversationRegistry.release(session.id));
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(hook.result.current).toEqual([false]);
  });

  it("does not request tails for running, awaiting, or provisional rows", async () => {
    const { wrapper } = harness();
    renderHook(
      () =>
        useSessionErrors([
          { ...session, id: "running", status: "running" },
          { ...session, id: "awaiting", pending_elicitations_count: 1 },
          { ...session, id: "temp:pending" },
          { ...session, id: "provisional", provisional: true },
        ]),
      { wrapper },
    );
    await act(async () => {});
    expect(fetchPage).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-a18a40ac898aa9
  it.skip("does not turn an HTTP failure into a conversation error", async () => {
    fetchPage.mockRejectedValue(new Error("offline"));
    const { wrapper, client } = harness();
    const hook = renderHook(() => useSessionErrors([session]), { wrapper });
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(hook.result.current).toEqual([false]);
  });

  // TRIUNE-FULL-AUDIT-97c5cd0714d765
  it.skip("skips trailing hidden metadata with a bounded fallback", async () => {
    fetchPage
      .mockResolvedValueOnce({
        items: [{ ...message("Hidden context"), is_meta: true }],
        hasMore: true,
      })
      .mockResolvedValueOnce(errorPage);
    const { wrapper } = harness();
    const hook = renderHook(() => useSessionErrors([session]), { wrapper });
    await waitFor(() => expect(hook.result.current).toEqual([true]));
    expect(fetchPage).toHaveBeenLastCalledWith(session.id, {
      olderThan: "message1",
      limit: 8,
      signal: expect.any(AbortSignal),
    });
  });

  // TRIUNE-FULL-AUDIT-335f2c5fe18b4f
  it.skip("limits simultaneous unopened-session reads to two", async () => {
    const pages = Array.from({ length: 5 }, () => deferredPage());
    pages.forEach((page) => fetchPage.mockReturnValueOnce(page.promise));
    const { wrapper, client } = harness();
    renderHook(() => useSessionErrors(pages.map((_, i) => ({ ...session, id: `session${i}` }))), {
      wrapper,
    });
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
    await act(async () => {
      pages[0].resolve(normalPage);
      pages[1].resolve(normalPage);
    });
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(4));
    await act(async () => {
      pages[2].resolve(normalPage);
      pages[3].resolve(normalPage);
    });
    await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(5));
    await act(async () => pages[4].resolve(normalPage));
    await waitFor(() => expect(client.isFetching()).toBe(0));
  });
});
