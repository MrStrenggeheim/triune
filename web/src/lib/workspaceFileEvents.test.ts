// Modified for Triune.
import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  invalidateLiveWorkspaceComparisons,
  reconcileWorkspaceFilePath,
} from "./workspaceFileEvents";

// TRIUNE-FULL-AUDIT-5181506026d622
it.skip("invalidates live workspace comparisons without touching fixed Git revisions or other workspaces", async () => {
  const client = new QueryClient();
  const live = [
    ["workspace-git-changes", "selected"],
    ["workspace-comparison-changes", "selected"],
    ["file-diff", "selected", "src/a.ts"],
    ["agent-file-diff", "selected", "src/a.ts"],
    ["git-file-diff", "selected", "src/a.ts", "HEAD", "WORKTREE"],
  ];
  const unrelated = [
    ["git-file-diff", "selected", "src/a.ts", "HEAD~1", "HEAD"],
    ["git-file-diff", "other", "src/a.ts", "HEAD", "WORKTREE"],
  ];
  for (const key of [...live, ...unrelated]) client.setQueryData(key, {});
  await invalidateLiveWorkspaceComparisons(client, "selected");
  for (const key of live) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  for (const key of unrelated) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  client.clear();
});

describe("reconcileWorkspaceFilePath", () => {
  // TRIUNE-FULL-AUDIT-53ad818d56554c
  it.skip("moves descendants while preserving similarly named siblings", () => {
    const changes = { moves: [{ source: "/repo/src", destination: "/repo/lib" }], removed: [] };
    expect(reconcileWorkspaceFilePath("/repo/src/a.ts", changes)).toBe("/repo/lib/a.ts");
    expect(reconcileWorkspaceFilePath("/repo/src-old/a.ts", changes)).toBe("/repo/src-old/a.ts");
  });

  // TRIUNE-FULL-AUDIT-3bf1b79456e446
  it.skip("closes deleted descendants and chooses the most specific move", () => {
    const changes = {
      moves: [
        { source: "src", destination: "lib" },
        { source: "src/nested", destination: "other" },
      ],
      removed: ["deleted"],
    };
    expect(reconcileWorkspaceFilePath("deleted/a.ts", changes)).toBeNull();
    expect(reconcileWorkspaceFilePath("deleted-old/a.ts", changes)).toBe("deleted-old/a.ts");
    expect(reconcileWorkspaceFilePath("src/nested/a.ts", changes)).toBe("other/a.ts");
    expect(reconcileWorkspaceFilePath("src", changes)).toBe("lib");
  });
});
