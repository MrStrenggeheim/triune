// Modified for Triune.
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { WorkbenchWorkspaceProvider } from "@/lib/workbenchWorkspace";
import { authenticatedFetch } from "@/lib/identity";
import { DEFAULT_WORKSPACE_COMPARISON, setWorkspaceComparison } from "@/lib/workspaceComparison";
import { useWorkspaceComparisonChanges } from "./useWorkspaceComparisons";
import { workspaceGitChangesQuery } from "./workspaceGitChangesQuery";

vi.mock("@/lib/identity", () => ({ authenticatedFetch: vi.fn() }));
vi.mock("./useWorkspaceChangedFiles", () => ({
  useWorkspaceEnvironment: () => ({ data: { available: true } }),
  useWorkspaceServeable: () => true,
  useSessionActive: () => false,
  useTrailingInvalidate: () => {},
}));
const fetchMock = vi.mocked(authenticatedFetch);
function wrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}
function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
beforeEach(() => {
  fetchMock.mockReset();
});
afterEach(cleanup);

describe("workspace comparison lists", () => {
  // TRIUNE-FULL-AUDIT-79a2c167db85ff
  it.skip("shares an equivalent File Viewer and Changes request in the same session", async () => {
    const sessionId = "shared-git-scope";
    setWorkspaceComparison(sessionId, DEFAULT_WORKSPACE_COMPARISON);
    fetchMock.mockResolvedValue(response({ data: [{ path: "src/a.ts" }] }));
    const { result } = renderHook(
      () => {
        const viewer = workspaceGitChangesQuery({
          identity: sessionId,
          sessionId,
          directories: ["src", "src"],
        });
        return {
          viewer: useQuery({
            queryKey: viewer.queryKey,
            queryFn: ({ signal }) => viewer.fetch(signal),
          }),
          changes: useWorkspaceComparisonChanges(sessionId, { directories: ["src"] }),
        };
      },
      { wrapper: wrapper() },
    );
    await waitFor(() =>
      expect(result.current.viewer.isSuccess && result.current.changes.isSuccess).toBe(true),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.viewer.data).toEqual(result.current.changes.data);
  });
  it("shares explicit commit baseline and scope between consumers", async () => {
    const session = "scope-comparison-hooks";
    setWorkspaceComparison(session, { source: "since", base: "feature~2", target: "WORKTREE" });
    fetchMock.mockResolvedValue(
      response({
        data: [{ path: "repo/a", status: "modified" }],
        repositories: ["/work/repo"],
        root_is_repository: true,
      }),
    );
    const { result } = renderHook(
      () =>
        useWorkspaceComparisonChanges(session, { path: "repo", directories: ["repo/src", "repo"] }),
      { wrapper: wrapper() },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const url = new URL(fetchMock.mock.calls[0][0] as string, "http://local");
    expect(url.pathname).toMatch(/\/git$/);
    expect(url.searchParams.get("base")).toBe("feature~2");
    expect(url.searchParams.get("target")).toBe("WORKTREE");
    expect(url.searchParams.get("path")).toBe("repo");
    expect(JSON.parse(url.searchParams.get("directories")!)).toEqual(["repo", "repo/src"]);
    expect(result.current.data?.root_is_repository).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-73d4e4450bbc29
  it.skip("does not retain another comparison's rows when the source changes", async () => {
    const session = "source-comparison-hooks";
    setWorkspaceComparison(session, DEFAULT_WORKSPACE_COMPARISON);
    fetchMock.mockResolvedValueOnce(
      response({ data: [{ path: "git.txt" }], root_is_repository: false }),
    );
    let release!: (value: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const { result } = renderHook(() => useWorkspaceComparisonChanges(session), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    act(() =>
      setWorkspaceComparison(session, {
        ...DEFAULT_WORKSPACE_COMPARISON,
        source: "last-turn",
        turnId: "turn-two",
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(result.current.data).toBeUndefined();
    const url = new URL(fetchMock.mock.calls[1][0] as string, "http://local");
    expect(url.pathname).toMatch(/\/changes$/);
    expect(url.searchParams.get("turn_id")).toBe("turn-two");
    expect(url.searchParams.get("baseline")).toBe("last_turn");
    await act(async () =>
      release(
        response({
          source: "agent",
          data: [{ path: "agent.txt" }],
          turns: [{ id: "turn-two", label: "Turn 2", finished: true }],
          warning: "Observed file tools only",
        }),
      ),
    );
    await waitFor(() => expect(result.current.data?.data[0].path).toBe("agent.txt"));
    expect(result.current.data?.warning).toBe("Observed file tools only");
  });

  it("keeps server errors and unavailable source distinct from clean folders", async () => {
    fetchMock.mockResolvedValue(
      response({ error: { code: "invalid_revision", message: "Choose a valid commit" } }, 400),
    );
    const { result } = renderHook(() => useWorkspaceComparisonChanges("failed-comparison"), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toMatchObject({ message: "Choose a valid commit", status: 400 });
    expect(result.current.data).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-de4021b4cf5766
  it.skip("uses each view's selection and keeps captures on the explicit source chat under a workspace provider", async () => {
    const workspaceId = "hook-workspace";
    setWorkspaceComparison(
      { workspaceId, conversationId: "capture-chat", view: "changes" },
      {
        ...DEFAULT_WORKSPACE_COMPARISON,
        source: "last-turn",
        turnId: "turn-one",
      },
    );
    fetchMock.mockImplementation(async (input) =>
      response(
        String(input).includes("source=agent")
          ? { source: "agent", data: [{ path: "captured.txt" }] }
          : { data: [{ path: "git.txt" }] },
      ),
    );
    const QueryWrapper = wrapper();
    const { result } = renderHook(
      () => ({
        files: useWorkspaceComparisonChanges("unrelated-active-chat", { view: "files" }),
        changes: useWorkspaceComparisonChanges("unrelated-active-chat", { view: "changes" }),
      }),
      {
        wrapper: ({ children }) => (
          <QueryWrapper>
            <WorkbenchWorkspaceProvider
              value={{
                id: workspaceId,
                root: "/repo",
                host_id: "host",
                target_kind: "host",
                capabilities: [],
              }}
            >
              {children}
            </WorkbenchWorkspaceProvider>
          </QueryWrapper>
        ),
      },
    );
    await waitFor(() =>
      expect(result.current.files.isSuccess && result.current.changes.isSuccess).toBe(true),
    );
    expect(result.current.files.data?.data[0].path).toBe("git.txt");
    expect(result.current.changes.data?.data[0].path).toBe("captured.txt");
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(
      urls.some(
        (url) =>
          url.startsWith(`/v1/workbench-workspaces/${workspaceId}/resources/`) &&
          url.includes("/git?"),
      ),
    ).toBe(true);
    expect(
      urls.some(
        (url) =>
          url.startsWith("/v1/sessions/capture-chat/resources/") && url.includes("source=agent"),
      ),
    ).toBe(true);
    expect(urls.some((url) => url.includes("unrelated-active-chat"))).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-732f07038c987d
  it.skip("disables captured results for a mismatched Chat Activity recipient", () => {
    setWorkspaceComparison(
      { workspaceId: "recipient-test", conversationId: "chat", view: "changes" },
      {
        ...DEFAULT_WORKSPACE_COMPARISON,
        source: "agent",
      },
    );
    renderHook(
      () =>
        useWorkspaceComparisonChanges("chat", {
          workspaceId: "recipient-test",
          view: "changes",
          agentEnabled: false,
        }),
      { wrapper: wrapper() },
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-a13d8dc1afcb0b
  it.skip("does not run the query when disabled or missing a real session", () => {
    renderHook(() => useWorkspaceComparisonChanges(undefined), { wrapper: wrapper() });
    renderHook(() => useWorkspaceComparisonChanges("disabled", { enabled: false }), {
      wrapper: wrapper(),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
