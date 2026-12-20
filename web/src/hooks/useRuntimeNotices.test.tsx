// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { authenticatedFetch } from "@/lib/identity";
import { runtimeNoticesChanged } from "@/lib/runtimeNoticeEvents";
import { useRuntimeNotices } from "./useRuntimeNotices";

vi.mock("@/lib/identity", () => ({
  authenticatedFetch: vi.fn(),
  getCurrentUserId: () => "notices-user",
}));
const fetch = vi.mocked(authenticatedFetch);
let client: QueryClient;
const notice = {
  id: "quota-window",
  revision: "warning-1",
  title: "Usage limit approaching",
  message: "Usage is 92%.",
  provider: "Codex",
  severity: "warning",
  created_at: 100,
};
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  fetch.mockReset().mockImplementation(async () => Response.json({ data: [notice] }));
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function visibility(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

it("observes only visible active chats and honors freshness and queued invalidation", async () => {
  vi.useFakeTimers();
  visibility("hidden");
  const { rerender } = renderHook((active) => useRuntimeNotices("visible", active), {
    initialProps: true,
    wrapper,
  });
  runtimeNoticesChanged(client, "visible");
  await advance(65_000);
  expect(fetch).not.toHaveBeenCalled();
  visibility("visible");
  await advance(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  visibility("hidden");
  await advance(4998);
  visibility("visible");
  expect(fetch).toHaveBeenCalledTimes(1);
  rerender(false);
  await advance(1);
  rerender(true);
  await advance(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  visibility("hidden");
  runtimeNoticesChanged(client, "visible");
  expect(fetch).toHaveBeenCalledTimes(2);
  visibility("visible");
  await advance(1);
  expect(fetch).toHaveBeenCalledTimes(3);
  visibility("hidden");
  await advance(65_000);
  expect(fetch).toHaveBeenCalledTimes(3);
  visibility("visible");
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("coalesces expired deadlines on activation and observes the next reset once", async () => {
  vi.useFakeTimers();
  const now = Date.now() / 1000;
  const data = [1, 1, 2, 3, 10].map((offset, id) => ({
    ...notice,
    id: String(id),
    reset_at: now + offset,
  }));
  fetch.mockImplementation(async () => Response.json({ data }));
  const { rerender } = renderHook((active) => useRuntimeNotices("resets", active), {
    initialProps: true,
    wrapper,
  });
  await advance(10);
  rerender(false);
  await advance(2490);
  expect(fetch).toHaveBeenCalledTimes(1);
  rerender(true);
  await advance(499);
  expect(fetch).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(fetch).toHaveBeenCalledTimes(3);
  rerender(false);
  runtimeNoticesChanged(client, "resets");
  await advance(65_000);
  expect(fetch).toHaveBeenCalledTimes(3);
  rerender(true);
  await advance(10);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("polls at 30s running and 60s idle and joins an in-flight event refresh", async () => {
  vi.useFakeTimers();
  const { rerender } = renderHook((busy) => useRuntimeNotices("cadence", true, busy), {
    initialProps: true,
    wrapper,
  });
  await advance(29_999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  let resolve!: (response: Response) => void;
  fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        resolve = done;
      }),
  );
  runtimeNoticesChanged(client, "cadence");
  expect(fetch).toHaveBeenCalledTimes(3);
  rerender(false);
  expect(fetch).toHaveBeenCalledTimes(3);
  resolve(Response.json({ data: [] }));
  await advance(59_999);
  expect(fetch).toHaveBeenCalledTimes(3);
  await advance(1);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("never requests notices for an uncaptured or hidden conversation", () => {
  const { rerender } = renderHook(({ id, active }) => useRuntimeNotices(id, active), {
    initialProps: { id: "temp:pending", active: true },
    wrapper,
  });
  rerender({ id: "hidden", active: false });
  expect(fetch).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-dc63269add6c51
it.skip("dismisses only the observed revision without sending a native response", async () => {
  const { result } = renderHook(() => useRuntimeNotices("dismiss-chat", true), { wrapper });
  await waitFor(() => expect(result.current.notices).toHaveLength(1));
  act(() => result.current.dismiss(result.current.notices[0]));
  await waitFor(() => expect(result.current.notices).toHaveLength(0));
  await act(async () => {
    await result.current.refetch();
  });
  expect(result.current.notices).toHaveLength(0);
  fetch.mockResolvedValueOnce(
    Response.json({ data: [{ ...notice, revision: "error-2", severity: "error" }] }),
  );
  await act(async () => {
    await result.current.refetch();
  });
  expect(result.current.notices).toHaveLength(1);
  expect(fetch.mock.calls.every(([, init]) => init?.method === undefined)).toBe(true);
});

it("isolates conversations and refuses malformed notice data", async () => {
  const { result, rerender } = renderHook(({ id }) => useRuntimeNotices(id, true), {
    initialProps: { id: "first-notices" },
    wrapper,
  });
  await waitFor(() => expect(result.current.notices).toHaveLength(1));
  act(() => result.current.dismiss(result.current.notices[0]));
  rerender({ id: "second-notices" });
  await waitFor(() => expect(result.current.notices).toHaveLength(1));
  fetch.mockResolvedValueOnce(Response.json({ data: [{ ...notice, title: { private: "raw" } }] }));
  await act(async () => {
    await result.current.refetch();
  });
  await waitFor(() => expect(result.current.error?.message).toBe("Invalid agent notice."));
  expect(result.current.notices[0].title).toBe(notice.title);
});

it("keeps healthy quotas available after a warning is dismissed and preserves typed source fields", async () => {
  const quota = {
    id: "quota-a",
    provider: "codex",
    window: "primary",
    used_percent: 25,
    reset_at: 200,
    window_minutes: 300,
    status: "allowed",
    observed_at: 100,
    source_kind: "native",
  };
  fetch.mockResolvedValue(
    Response.json({
      data: [
        {
          ...notice,
          category: "quota",
          source_kind: "native",
          native_subtype: "rate_limit",
          blocking: null,
          observed_at: 100,
        },
        { ...notice, id: "healthy", category: "quota", severity: "info" },
      ],
      quotas: [quota],
    }),
  );
  const { result } = renderHook(() => useRuntimeNotices("healthy-usage-chat", true), { wrapper });
  await waitFor(() => expect(result.current.notices).toHaveLength(1));
  expect(result.current.notices[0]).toMatchObject({
    source_kind: "native",
    native_subtype: "rate_limit",
    blocking: null,
    observed_at: 100,
  });
  expect(result.current.quotas).toEqual([quota]);
  act(() => result.current.dismiss(result.current.notices[0]));
  await waitFor(() => expect(result.current.notices).toHaveLength(0));
  expect(result.current.quotas).toEqual([quota]);
});

it("hides cached notices and quota observations after access is denied", async () => {
  const { result } = renderHook(() => useRuntimeNotices("revoked-chat", true), { wrapper });
  await waitFor(() => expect(result.current.notices).toHaveLength(1));
  fetch.mockResolvedValueOnce(
    Response.json({ error: { code: "forbidden", message: "Access denied" } }, { status: 403 }),
  );
  await act(async () => {
    await result.current.refetch();
  });
  await waitFor(() => expect(result.current.accessDenied).toBe(true));
  expect(result.current.notices).toHaveLength(0);
  expect(result.current.quotas).toHaveLength(0);
});

it("stops automatic and event refreshes after denial", async () => {
  vi.useFakeTimers();
  fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }));
  const { rerender } = renderHook((busy) => useRuntimeNotices("denied", true, busy), {
    initialProps: true,
    wrapper,
  });
  await advance(65_000);
  rerender(false);
  runtimeNoticesChanged(client, "denied");
  visibility("hidden");
  visibility("visible");
  expect(fetch).toHaveBeenCalledTimes(1);
});
