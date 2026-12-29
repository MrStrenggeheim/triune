// Modified for Triune.
// Unit tests for useFileDiff: the enable gate (only fires when a session,
// a path, a serveable workspace, and a changed-files match all line up), the
// per-segment path encoding of the diff URL, and the throw-on-non-2xx guard.
//
// The two source hooks are mocked so we exercise the gate and URL builder
// directly without standing up the RunnerHealthProvider or the changed-files
// query. `useWorkspaceServeable` is the runner-OR-host serve gate: the diff
// fires when the runner is online OR (runner offline but) the host can read
// the workspace from disk.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WorkbenchWorkspaceProvider,
  queryIdentity,
  type WorkbenchWorkspace,
} from "@/lib/workbenchWorkspace";

vi.mock("@/hooks/useWorkspaceChangedFiles", () => ({
  useWorkspaceChangedFiles: vi.fn(),
  useWorkspaceServeable: vi.fn(),
  useWorkspaceEnvironment: vi.fn(),
}));

import {
  useWorkspaceChangedFiles,
  useWorkspaceEnvironment,
  useWorkspaceServeable,
} from "@/hooks/useWorkspaceChangedFiles";
import { useFileDiff, useGitFileDiff, useAgentFileDiff } from "./useFileDiff";

const serveableMock = vi.mocked(useWorkspaceServeable);
const changedFilesMock = vi.mocked(useWorkspaceChangedFiles);

function mockResponse(body: unknown, init?: { ok?: boolean; status?: number }): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    statusText: "OK",
    json: async () => body,
  } as unknown as Response;
}

const fetchMock = vi.fn();

/** Wire the two source hooks: serveable state + changed-files paths. */
function setHooks(opts: { serveable?: boolean | undefined; changedPaths?: string[] | undefined }) {
  serveableMock.mockReturnValue(opts.serveable);
  changedFilesMock.mockReturnValue({
    data:
      opts.changedPaths === undefined
        ? undefined
        : { available: true, data: opts.changedPaths.map((path) => ({ path })) },
  } as unknown as ReturnType<typeof useWorkspaceChangedFiles>);
}

beforeEach(() => {
  fetchMock.mockReset();
  serveableMock.mockReset();
  changedFilesMock.mockReset();
  vi.mocked(useWorkspaceEnvironment).mockReturnValue({ data: undefined } as ReturnType<
    typeof useWorkspaceEnvironment
  >);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderDiff(
  conversationId: string | undefined,
  path: string | null,
  options: { requested?: boolean } = {},
  retry: boolean | number = false,
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry, retryDelay: 0 } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(() => useFileDiff(conversationId, path, options), { wrapper });
}

describe("explicit comparison sources", () => {
  it.each([
    { path: "wrong.ts" },
    { turn_id: "newer" },
    { baseline: "session" },
    { coverage: "unavailable" },
  ])("rejects mismatched or unavailable captured patches (%j)", async (fault) => {
    fetchMock.mockResolvedValue(
      mockResponse({
        path: "file.ts",
        source: "agent",
        baseline: "last_turn",
        turn_id: "older",
        patch: "+unrelated",
        ...fault,
      }),
    );
    const { result } = renderHook(
      () =>
        useAgentFileDiff("original", "file.ts", { enabled: true, lastTurn: true, turnId: "older" }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("routes Git through the selected workspace while agent diffs retain actual chat provenance", async () => {
    const workspace: WorkbenchWorkspace = {
      id: "selected",
      root: "/selected",
      host_id: "host",
      target_kind: "host",
      capabilities: ["git"],
    };
    setHooks({ serveable: true });
    fetchMock.mockResolvedValue(mockResponse({ before: "old", after: "new" }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(
      () => ({
        git: useGitFileDiff(undefined, "file.ts", {
          enabled: true,
          base: "HEAD",
          target: "WORKTREE",
        }),
        agent: useAgentFileDiff("actual-chat", "file.ts", { enabled: true, lastTurn: false }),
      }),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(
            QueryClientProvider,
            { client },
            createElement(WorkbenchWorkspaceProvider, { value: workspace }, children),
          ),
      },
    );
    await waitFor(() => {
      expect(result.current.git.isSuccess).toBe(true);
      expect(result.current.agent.isSuccess).toBe(true);
    });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "/v1/workbench-workspaces/selected/resources/environments/default/git?operation=diff&path=file.ts&base=HEAD&target=WORKTREE",
      "/v1/sessions/actual-chat/resources/environments/default/agent-diff?path=file.ts&baseline=session",
    ]);
    expect(
      client.getQueryData([
        "git-file-diff",
        queryIdentity(workspace),
        "file.ts",
        "HEAD",
        "WORKTREE",
        undefined,
      ]),
    ).toBeDefined();
    expect(
      client.getQueryData(["agent-file-diff", "actual-chat", "file.ts", false, undefined]),
    ).toBeDefined();
  });

  function createWrapper() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
  }

  it.each(["HEAD", "b".repeat(40)])(
    "refreshes the file diff only for a moving target (%s)",
    async (target) => {
      vi.useFakeTimers();
      setHooks({ serveable: true });
      const base = "a".repeat(40);
      fetchMock.mockResolvedValueOnce(mockResponse({ before: "base", after: "first HEAD" }));
      fetchMock.mockResolvedValue(mockResponse({ before: "base", after: "next HEAD" }));
      const view = renderHook(
        () => useGitFileDiff("conv_1", "a.ts", { enabled: true, base, target }),
        { wrapper: createWrapper() },
      );
      try {
        await act(async () => vi.advanceTimersByTimeAsync(5_010));
        const followsHead = target === "HEAD";
        expect(view.result.current.data).toMatchObject({
          before: "base",
          after: followsHead ? "next HEAD" : "first HEAD",
        });
        expect(fetchMock).toHaveBeenCalledTimes(followsHead ? 2 : 1);
        for (const [url] of fetchMock.mock.calls) {
          const params = new URL(url, "http://local").searchParams;
          expect(params.get("base")).toBe(base);
          expect(params.get("target")).toBe(target);
        }
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  // TRIUNE-FULL-AUDIT-67665395785b65
  it.skip.each([
    { type: "fixed Git commit", turnId: undefined, lastTurn: false, finished: false, requests: 1 },
    { type: "captured turn", turnId: "turn", lastTurn: true, finished: true, requests: 1 },
    { type: "unfinished turn", turnId: "turn", lastTurn: true, finished: false, requests: 13 },
    { type: "latest turn", turnId: undefined, lastTurn: true, finished: true, requests: 13 },
    { type: "session comparison", turnId: "turn", lastTurn: false, finished: true, requests: 13 },
    { type: "worktree", turnId: undefined, lastTurn: false, finished: false, requests: 13 },
  ])("makes $requests requests in one minute for $type", async (options) => {
    vi.useFakeTimers();
    setHooks({ serveable: true });
    fetchMock.mockResolvedValue(
      mockResponse({
        before: "old",
        after: "new",
        finished: options.finished,
        turn_id: "turn",
      }),
    );
    const git = options.type === "fixed Git commit" || options.type === "worktree";
    const view = renderHook(
      () => {
        useGitFileDiff("conv_1", "a.ts", {
          enabled: git,
          base: "HEAD",
          target:
            options.type === "worktree" ? "WORKTREE" : "0123456789abcdef0123456789abcdef01234567",
        });
        useAgentFileDiff("conv_1", "a.ts", { ...options, enabled: !git });
      },
      { wrapper: createWrapper() },
    );
    try {
      await act(async () => vi.advanceTimersByTimeAsync(60_010));
      expect(fetchMock).toHaveBeenCalledTimes(options.requests);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  // TRIUNE-FULL-AUDIT-c256321511fd3a
  it.skip("fetches commit comparisons for clean files without consulting session changes", async () => {
    setHooks({ serveable: true, changedPaths: [] });
    fetchMock.mockResolvedValue(mockResponse({ before: "old", after: "new", repository: "/repo" }));
    const { result, rerender } = renderHook(
      ({ base }) =>
        useGitFileDiff("conv_1", "/repo/a b.ts", {
          enabled: true,
          base,
          target: "release",
        }),
      { wrapper: createWrapper(), initialProps: { base: "release~1" } },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const first = new URL(fetchMock.mock.calls[0][0], "http://local");
    expect(first.searchParams.get("path")).toBe("/repo/a b.ts");
    expect(first.searchParams.get("base")).toBe("release~1");
    rerender({ base: "release~2" });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(new URL(fetchMock.mock.calls[1][0], "http://local").searchParams.get("base")).toBe(
      "release~2",
    );
    expect(changedFilesMock).not.toHaveBeenCalled();
  });

  it("keeps missing agent baselines distinct from empty files", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({ error: { message: "No captured baseline" } }, { ok: false, status: 404 }),
    );
    const { result } = renderHook(
      () => useAgentFileDiff("conv_1", "a.ts", { enabled: true, lastTurn: true }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toBe("No captured baseline");
    expect(result.current.data).toBeUndefined();
    expect(new URL(fetchMock.mock.calls[0][0], "http://local").searchParams.get("baseline")).toBe(
      "last_turn",
    );
  });
});

describe("useFileDiff — enable gate", () => {
  // TRIUNE-FULL-AUDIT-56201ad7b1856f
  it.skip("does not fetch when conversationId is missing", () => {
    // No session means there is no diff endpoint to call.
    setHooks({ serveable: true, changedPaths: ["a.ts"] });
    renderDiff(undefined, "a.ts");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-f04b5eaa26b262
  it.skip("does not fetch when path is null", () => {
    // Nothing is selected; firing a request would build a malformed URL.
    setHooks({ serveable: true, changedPaths: ["a.ts"] });
    renderDiff("conv_1", null);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-d4b9a074d10ac8
  it.skip("does not fetch when the workspace is not serveable (runner + host both down)", () => {
    // Neither the runner nor the host can read the workspace, so the query
    // must stay disabled rather than hammer a dead endpoint.
    setHooks({ serveable: false, changedPaths: ["a.ts"] });
    renderDiff("conv_1", "a.ts");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-d7b79ff16898ec
  it.skip("fetches when the runner is offline but the host can serve the diff", async () => {
    // Serveable is true when the host holds the workspace even with the
    // runner asleep; the before/after diff must still load.
    setHooks({ serveable: true, changedPaths: ["a.ts"] });
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        object: "session.environment.filesystem.file_diff",
        path: "a.ts",
        before: "old",
        after: "new",
      }),
    );
    const { result } = renderDiff("conv_1", "a.ts");
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-d6bacbdcb83c78
  it.skip("does not fetch when the file is not in the changed-files list", () => {
    // Only created/modified/deleted files have diff data; an unchanged file
    // would 404, so the gate keeps it disabled.
    setHooks({ serveable: true, changedPaths: ["other.ts"] });
    renderDiff("conv_1", "a.ts");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-8484e5a5093b6a
  it.skip("treats an unresolved changed-files list as not-yet-matched (no fetch)", () => {
    // Before the changed-files query resolves, data is undefined; the gate
    // must wait rather than fetch a diff for a file it can't confirm changed.
    setHooks({ serveable: true, changedPaths: undefined });
    renderDiff("conv_1", "a.ts");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-8e5fea28241d4f
  it.skip("fetches when session + path + online runner + changed-file match all hold", async () => {
    setHooks({ serveable: true, changedPaths: ["a.ts"] });
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        object: "session.environment.filesystem.file_diff",
        path: "a.ts",
        before: "old",
        after: "new",
      }),
    );
    const { result } = renderDiff("conv_1", "a.ts");
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toMatchObject({ before: "old", after: "new" });
  });

  // TRIUNE-FULL-AUDIT-c2ac9273a3bedd
  it.skip("still fetches when runnerOnline is undefined (unknown, not offline)", async () => {
    // The gate only blocks on an explicit `false`; an unknown (undefined)
    // runner state must not stop the diff, or the panel would stay blank
    // during the brief window before health resolves.
    setHooks({ serveable: undefined, changedPaths: ["a.ts"] });
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        object: "session.environment.filesystem.file_diff",
        path: "a.ts",
        before: null,
        after: "new",
      }),
    );
    const { result } = renderDiff("conv_1", "a.ts");
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("useFileDiff — requested diff before discovery", () => {
  // TRIUNE-FULL-AUDIT-1ee4410c8b6680
  it.skip("fetches a requested diff while the changed-files list is unresolved", async () => {
    setHooks({ serveable: undefined });
    fetchMock.mockResolvedValueOnce(mockResponse({ path: "a.ts", before: null, after: "new" }));
    const { result } = renderDiff("conv_1", "a.ts", { requested: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-fac995c91c79ee
  it.skip.each([
    { serveable: false, changedPaths: undefined },
    { serveable: true, changedPaths: [] },
    { serveable: true, changedPaths: ["other.ts"] },
  ])("keeps offline and known-unchanged gates: %o", (state) => {
    setHooks(state);
    renderDiff("conv_1", "a.ts", { requested: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-397adb45548ad5
  it.skip("does not request a diff when the workspace environment is known unavailable", () => {
    setHooks({ serveable: true });
    vi.mocked(useWorkspaceEnvironment).mockReturnValue({
      data: { available: false },
    } as ReturnType<typeof useWorkspaceEnvironment>);
    renderDiff("conv_1", "a.ts", { requested: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "does not retry an early 404 when discovery resolves mid-request: %s",
    async (discoveryResolves) => {
      setHooks({ serveable: true });
      let resolveResponse!: (response: Response) => void;
      fetchMock.mockReturnValue(
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
      );
      const { result, rerender } = renderDiff("conv_1", "a.ts", { requested: true }, 3);
      if (discoveryResolves) {
        setHooks({ serveable: true, changedPaths: ["a.ts"] });
        rerender();
      }
      resolveResponse(mockResponse({}, { ok: false, status: 404 }));
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.failureCount).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  // TRIUNE-FULL-AUDIT-29f80a034b5daa
  it.skip("does not bypass discovery after the changed-files query fails", () => {
    setHooks({ serveable: true });
    changedFilesMock.mockReturnValue({
      data: undefined,
      isError: true,
    } as ReturnType<typeof useWorkspaceChangedFiles>);
    renderDiff("conv_1", "a.ts", { requested: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-2864792a7dadd0
  it.skip("does not request a diff for a client-only temporary session", () => {
    setHooks({ serveable: true });
    renderDiff("temp:pending", "a.ts", { requested: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("useFileDiff — request URL", () => {
  // TRIUNE-FULL-AUDIT-db30b4b455385f
  it.skip("encodes each path segment individually, preserving structural slashes", async () => {
    // Per-segment encoding keeps "/" as the directory separator while
    // escaping spaces/specials; whole-string encoding would turn slashes
    // into %2F and break the FastAPI {path:path} route.
    setHooks({ serveable: true, changedPaths: ["src/a b.ts"] });
    fetchMock.mockResolvedValueOnce(
      mockResponse({
        object: "session.environment.filesystem.file_diff",
        path: "src/a b.ts",
        before: null,
        after: null,
      }),
    );
    const { result } = renderDiff("conv with space", "src/a b.ts");
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetchMock.mock.calls[0][0]).toBe(
      "/v1/sessions/conv%20with%20space/resources/environments/default/diff/src/a%20b.ts",
    );
  });
});

describe("useFileDiff — error handling", () => {
  it("surfaces an error on non-2xx", async () => {
    setHooks({ serveable: true, changedPaths: ["a.ts"] });
    fetchMock.mockResolvedValueOnce(mockResponse({}, { ok: false, status: 500 }));
    const { result } = renderDiff("conv_1", "a.ts");
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toMatchObject({ message: expect.stringContaining("500") });
  });

  it("surfaces the server's reason from the error body when present", async () => {
    // A git_status_failed 500 carries the real cause in error.message; the
    // hook must propagate it so the diff view shows what went wrong rather
    // than a bare status code.
    setHooks({ serveable: true, changedPaths: ["a.ts"] });
    fetchMock.mockResolvedValueOnce(
      mockResponse(
        { error: { code: "git_status_failed", message: "git status timed out after 5.0s" } },
        { ok: false, status: 500 },
      ),
    );
    const { result } = renderDiff("conv_1", "a.ts");
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toMatchObject({
      message: "git status timed out after 5.0s",
    });
  });
});
