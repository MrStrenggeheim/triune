// Modified for Triune.
import { describe, expect, it } from "vitest";

import {
  absoluteWorkspacePath,
  normalizeComposerContextState,
  type ComposerContextState,
} from "./composerContext";
import {
  composerContextFromLabels,
  composerContextFromMetadata,
  composerContextToLabel,
  composerContextToLabels,
  composerContextToMetadata,
} from "./composerContextAdapters";

const state: ComposerContextState = {
  workingDirectory: { kind: "selected", path: "/repo" },
  worktree: { kind: "new", branchName: "feature/context", baseBranch: "main" },
};

describe("composer context", () => {
  // TRIUNE-FULL-AUDIT-b09e6da3043955
  it.skip("clears worktree selection only when the working directory is known non-Git", () => {
    expect(normalizeComposerContextState(state, "unknown").worktree.kind).toBe("new");
    expect(normalizeComposerContextState(state, "not_git").worktree).toEqual({ kind: "none" });
  });

  // TRIUNE-FULL-AUDIT-a456fae53f4f0b
  it.skip("round-trips persisted metadata including intentional empty selections", () => {
    expect(composerContextFromMetadata(composerContextToMetadata(state))).toEqual(state);

    const empty = normalizeComposerContextState({
      workingDirectory: { kind: "unset" },
      worktree: { kind: "none" },
    });
    expect(composerContextFromMetadata(composerContextToMetadata(empty))).toEqual(empty);
  });

  // TRIUNE-FULL-AUDIT-e6f54348550203
  it.skip("round-trips session labels and ignores malformed metadata", () => {
    expect(
      composerContextFromLabels({
        "triune.composer_context.v1": composerContextToLabel(state),
      }),
    ).toEqual(state);
    expect(composerContextFromLabels(composerContextToLabels(state))).toEqual(state);
    expect(composerContextFromLabels({ "triune.composer_context.v1": "not-json" })).toEqual({
      workingDirectory: { kind: "unset" },
      worktree: { kind: "none" },
    });
  });

  // TRIUNE-FULL-AUDIT-ebf325e2bbe783
  it.skip("serializes only the persisted workspace and worktree state", () => {
    expect(composerContextToMetadata(state)).toEqual({
      version: 1,
      working_directory: { path: "/repo" },
      worktree: { mode: "new", branch_name: "feature/context", base_branch: "main" },
    });
  });
});

describe("absoluteWorkspacePath", () => {
  // TRIUNE-FULL-AUDIT-eb8ba16b84f91d
  it.skip.each([
    ["docs/a.md", "/repo", "/repo/docs/a.md"],
    ["docs/a.md", "/repo/", "/repo/docs/a.md"],
    ["notes.md", "/", "/notes.md"],
    ["docs\\a.md", "C:\\work\\", "C:\\work\\docs\\a.md"],
    ["/tmp/a.md", "/repo", "/tmp/a.md"],
    ["C:\\tmp\\a.md", "/repo", "C:\\tmp\\a.md"],
  ])("joins %s onto root %s as %s", (path, root, expected) => {
    expect(absoluteWorkspacePath(path, root)).toBe(expected);
  });

  // TRIUNE-FULL-AUDIT-a50bfa903ff4e5
  it.skip("keeps an absolute path without a root but cannot place a relative one", () => {
    expect(absoluteWorkspacePath("/tmp/a.md", null)).toBe("/tmp/a.md");
    expect(absoluteWorkspacePath("docs/a.md", null)).toBeNull();
  });
});
