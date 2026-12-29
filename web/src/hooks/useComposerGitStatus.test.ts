// Modified for Triune.
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostWorktree } from "@/hooks/useHostWorktrees";
import type { SessionWorktreesResult } from "@/hooks/useSessionWorktrees";
import { useComposerGitStatus } from "./useComposerGitStatus";

const useSessionWorktreesMock = vi.fn();
const usePullRequestInfoMock = vi.fn();

vi.mock("@/hooks/useSessionWorktrees", () => ({
  useSessionWorktrees: (
    sessionId: string | null,
    hostId: string | null,
    workspace: string | null,
  ) => useSessionWorktreesMock(sessionId, hostId, workspace),
}));
vi.mock("@/hooks/usePullRequests", () => ({
  usePullRequestInfo: (id: string | undefined) => usePullRequestInfoMock(id),
}));

function wt(overrides: Partial<HostWorktree>): HostWorktree {
  return {
    path: overrides.path ?? "/home/a/repo",
    branch: overrides.branch ?? null,
    is_main: overrides.is_main ?? true,
    detached: overrides.detached ?? false,
  };
}

function setWorktrees(
  data: SessionWorktreesResult | undefined,
  extra: Record<string, unknown> = {},
) {
  useSessionWorktreesMock.mockReturnValue({
    data,
    isLoading: false,
    isError: false,
    isFetching: false,
    isPlaceholderData: false,
    refetch: vi.fn(),
    ...extra,
  });
}
function setGithub(data: Record<string, unknown> | undefined) {
  usePullRequestInfoMock.mockReturnValue({ data, isFetching: false, refetch: vi.fn() });
}

function run(args: Partial<Parameters<typeof useComposerGitStatus>[0]> = {}) {
  return renderHook(() =>
    useComposerGitStatus({
      sessionId: "conv-1",
      hostId: "host-1",
      workspace: "/home/a/repo",
      creationBranch: null,
      ...args,
    }),
  );
}

afterEach(() => {
  useSessionWorktreesMock.mockReset();
  usePullRequestInfoMock.mockReset();
});

const FORGE_DISPLAY = {
  id: "example_forge",
  display_name: "Example Forge",
  request_name: "pull request",
  number_prefix: "!",
};

describe("useComposerGitStatus", () => {
  // TRIUNE-FULL-AUDIT-07c6f607e9e44b
  it.skip("reports the live checkout branch of the main worktree", () => {
    setWorktrees({ status: "ok", worktrees: [wt({ branch: "main", is_main: true })] });
    setGithub(undefined);
    const { result } = run();
    expect(result.current.branchState).toBe("branch");
    expect(result.current.branch).toBe("main");
    expect(result.current.isWorktree).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-4611c57528f4cb
  it.skip("does NOT use the PR head ref as the branch", () => {
    setWorktrees({ status: "ok", worktrees: [wt({ branch: "feature/local" })] });
    setGithub({ branch: "pr-head-ref", available: true });
    expect(run().result.current.branch).toBe("feature/local");
  });

  // TRIUNE-FULL-AUDIT-16c92341f8dadc
  it.skip("marks a linked worktree distinct from the main repo", () => {
    setWorktrees({
      status: "ok",
      worktrees: [
        wt({ path: "/home/a/repo", branch: "main", is_main: true }),
        wt({ path: "/home/a/repo-wt/feat", branch: "feat", is_main: false }),
      ],
    });
    setGithub(undefined);
    const { result } = run({ workspace: "/home/a/repo-wt/feat" });
    expect(result.current.isWorktree).toBe(true);
    expect(result.current.worktreePath).toBe("/home/a/repo-wt/feat");
    expect(result.current.branch).toBe("feat");
  });

  // TRIUNE-FULL-AUDIT-dca744dbc837c3
  it.skip("matches a workspace bound to a subdir of a worktree", () => {
    setWorktrees({ status: "ok", worktrees: [wt({ path: "/home/a/repo", branch: "main" })] });
    setGithub(undefined);
    expect(run({ workspace: "/home/a/repo/packages/web" }).result.current.branch).toBe("main");
  });

  // TRIUNE-FULL-AUDIT-d1eacf8a5cfc46
  it.skip("matches a Windows nested workspace across separator and case differences", () => {
    // Host returns `git worktree list` paths verbatim (forward slash, its own
    // case); the session workspace can use backslashes and different case.
    setWorktrees({ status: "ok", worktrees: [wt({ path: "C:/repo", branch: "main" })] });
    setGithub(undefined);
    const { result } = run({ workspace: "C:\\Repo\\packages\\web" });
    expect(result.current.branchState).toBe("branch");
    expect(result.current.branch).toBe("main");
    expect(result.current.isWorktree).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-fd0f9c8e227a69
  it.skip("matches a Windows worktree exactly despite separator/case skew", () => {
    setWorktrees({ status: "ok", worktrees: [wt({ path: "C:\\Repo", branch: "feat" })] });
    setGithub(undefined);
    expect(run({ workspace: "c:/repo" }).result.current.branch).toBe("feat");
  });

  // TRIUNE-FULL-AUDIT-6c9c0590ab8e40
  it.skip("does not match a sibling whose path is a mere prefix", () => {
    setWorktrees({ status: "ok", worktrees: [wt({ path: "/home/a/repo", branch: "main" })] });
    setGithub(undefined);
    expect(run({ workspace: "/home/a/repo-sibling" }).result.current.branchState).toBe("unknown");
  });

  // TRIUNE-FULL-AUDIT-22b36379de3e78
  it.skip("does not treat a backslash as a separator on POSIX", () => {
    // On POSIX `\` is a legal filename char, so `/home/a/repo\evil` is not a
    // child of `/home/a/repo`.
    setWorktrees({ status: "ok", worktrees: [wt({ path: "/home/a/repo", branch: "main" })] });
    setGithub(undefined);
    expect(run({ workspace: "/home/a/repo\\evil" }).result.current.branchState).toBe("unknown");
  });

  // TRIUNE-FULL-AUDIT-982c46e0d1828d
  it.skip("models detached HEAD as detached, not a fake branch", () => {
    setWorktrees({ status: "ok", worktrees: [wt({ branch: null, detached: true })] });
    setGithub(undefined);
    const { result } = run();
    expect(result.current.branchState).toBe("detached");
    expect(result.current.branch).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-8927f5d7e87187
  it.skip("reports not-git only on explicit non-repo evidence", () => {
    setWorktrees({ status: "not_git" });
    setGithub(undefined);
    expect(run().result.current.branchState).toBe("not-git");
  });

  // TRIUNE-FULL-AUDIT-5f32f7fe404ffc
  it.skip("treats an OK-but-empty list as unknown, never not-git", () => {
    // useHostWorktrees collapses 400 → []; an empty ok list is not proof of non-git.
    setWorktrees({ status: "ok", worktrees: [] });
    setGithub(undefined);
    expect(run().result.current.branchState).toBe("unknown");
  });

  // TRIUNE-FULL-AUDIT-8d9d0506aad2d0
  it.skip("treats an ambiguous git failure as unknown", () => {
    setWorktrees({ status: "unknown" });
    setGithub(undefined);
    expect(run().result.current.branchState).toBe("unknown");
  });

  // TRIUNE-FULL-AUDIT-cf9f682e4694f2
  it.skip("reports loading while the worktree query is in flight", () => {
    setWorktrees(undefined, { isLoading: true });
    setGithub(undefined);
    expect(run().result.current.branchState).toBe("loading");
  });

  // TRIUNE-FULL-AUDIT-67c99bb96e48a3
  it.skip("never advertises placeholder (stale prior-workspace) data as live", () => {
    // A host/workspace switch surfaces the previous key's data as placeholder;
    // it must read as loading, not the old branch.
    setWorktrees(
      { status: "ok", worktrees: [wt({ branch: "old-workspace-branch" })] },
      { isPlaceholderData: true },
    );
    setGithub(undefined);
    const { result } = run();
    expect(result.current.branchState).toBe("loading");
    expect(result.current.branch).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-720d475cda67cc
  it.skip("reports unknown with no host", () => {
    setWorktrees(undefined);
    setGithub(undefined);
    expect(run({ hostId: null }).result.current.branchState).toBe("unknown");
  });

  // TRIUNE-FULL-AUDIT-4b0f59f4d3b3a9
  it.skip("never substitutes the creation branch for the live branch", () => {
    setWorktrees({ status: "unknown" });
    setGithub(undefined);
    const { result } = run({ creationBranch: "stale/creation" });
    expect(result.current.branch).toBeNull();
    expect(result.current.branchState).toBe("unknown");
    expect(result.current.creationBranch).toBe("stale/creation");
  });

  // TRIUNE-FULL-AUDIT-832246f87c5f95
  it.skip("derives PR count/number from the github associations", () => {
    setWorktrees({ status: "ok", worktrees: [wt({ branch: "main" })] });
    setGithub({
      prs: [
        { url: "u1", host: "h", repository: "r", number: 7, relationship: "created" },
        { url: "u2", host: "h", repository: "r", number: 9, relationship: "attached" },
      ],
    });
    const { result } = run();
    expect(result.current.prCount).toBe(2);
    expect(result.current.prNumber).toBe(7);
  });

  // TRIUNE-FULL-AUDIT-bf275f3db9bddb
  it.skip("styles the PR number by the primary PR's provider, then the session's", () => {
    setWorktrees({ status: "ok", worktrees: [wt({ branch: "main" })] });
    const pr = (over: Record<string, unknown> = {}) => ({
      url: "u",
      host: "forge.example.test",
      repository: "org/project/repo",
      number: 7,
      relationship: "created",
      ...over,
    });
    const prefix = () => run().result.current.prNumberPrefix;

    // The PR's own provider wins over the session's.
    setGithub({
      provider: "github",
      prs: [pr({ provider: "example_forge", provider_display: FORGE_DISPLAY })],
    });
    expect(prefix()).toBe("!");
    setGithub({
      provider: "example_forge",
      provider_display: FORGE_DISPLAY,
      prs: [pr({ provider: "github" })],
    });
    expect(prefix()).toBe("#");
    // Without one, the session's provider decides, for tracked and untracked PRs.
    setGithub({ provider: "example_forge", provider_display: FORGE_DISPLAY, prs: [pr()] });
    expect(prefix()).toBe("!");
    setGithub({ provider: "example_forge", provider_display: FORGE_DISPLAY, pr: { number: 7 } });
    expect(prefix()).toBe("!");
    expect(run().result.current.prNumber).toBe(7);
  });

  // TRIUNE-FULL-AUDIT-f12bf2d69cc0e5
  it.skip("uses the # prefix when no provider marks the PR", () => {
    setWorktrees({ status: "ok", worktrees: [wt({ branch: "main" })] });
    const prefix = () => run().result.current.prNumberPrefix;
    // A host that predates the provider field serves GitHub.
    setGithub({ prs: [{ url: "u", host: "github.com", repository: "o/r", number: 7 }] });
    expect(prefix()).toBe("#");
    // No provider serves the workspace, and there is nothing loaded yet.
    setGithub({ provider: null, pr: { number: 7 } });
    expect(prefix()).toBe("#");
    setGithub(undefined);
    expect(prefix()).toBe("#");
  });

  // TRIUNE-FULL-AUDIT-2a16a6b72386e5
  it.skip("refresh() refetches both sources and surfaces fetching", () => {
    const wtRefetch = vi.fn();
    const ghRefetch = vi.fn();
    setWorktrees(
      { status: "ok", worktrees: [wt({ branch: "main" })] },
      { isFetching: true, refetch: wtRefetch },
    );
    usePullRequestInfoMock.mockReturnValue({
      data: undefined,
      isFetching: false,
      refetch: ghRefetch,
    });
    const { result } = run();
    expect(result.current.refreshing).toBe(true);
    result.current.refresh();
    expect(wtRefetch).toHaveBeenCalledTimes(1);
    expect(ghRefetch).toHaveBeenCalledTimes(1);
  });
});
