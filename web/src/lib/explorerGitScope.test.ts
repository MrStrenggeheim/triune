// Modified for Triune.
import { describe, expect, it, vi } from "vitest";
import {
  getExplorerGitScope,
  setExplorerGitScope,
  subscribeExplorerGitScopes,
} from "./explorerGitScope";

describe("Explorer Git scopes", () => {
  // TRIUNE-FULL-AUDIT-108841774d9c98
  it.skip("shares browse scope across views and chats of one workspace, keeping workspaces separate", () => {
    const scope = {
      workspaceId: "workspace-one",
      conversationId: "chat-a",
      view: "files" as const,
    };
    setExplorerGitScope(scope, { path: "repo", directories: ["repo/src"] });
    expect(getExplorerGitScope({ ...scope, view: "changes", conversationId: "chat-b" })).toBe(
      getExplorerGitScope(scope),
    );
    expect(getExplorerGitScope({ ...scope, workspaceId: "workspace-two" }).path).toBe("");
    expect(getExplorerGitScope("workspace-one").path).toBe("");
  });
  // TRIUNE-FULL-AUDIT-f604d9be2e3b16
  it.skip("returns one stable root scope before publication and ignores missing sessions", () => {
    const initial = getExplorerGitScope(undefined);
    expect(initial).toEqual({ path: "", directories: [] });
    expect(Object.isFrozen(initial)).toBe(true);
    expect(Object.isFrozen(initial.directories)).toBe(true);
    expect(getExplorerGitScope("unpublished")).toBe(initial);
    setExplorerGitScope(undefined, { path: "ignored", directories: ["ignored"] });
    expect(getExplorerGitScope(undefined)).toBe(initial);
  });

  // TRIUNE-FULL-AUDIT-f1fb0441320c7e
  it.skip("copies, deduplicates, and sorts directories without changing equivalent snapshots", () => {
    const changed = vi.fn();
    const unsubscribe = subscribeExplorerGitScopes(changed);
    const directories = ["src/z", "src", "src/a", "src"];
    setExplorerGitScope("sorted", { path: "src", directories });
    const snapshot = getExplorerGitScope("sorted");
    expect(snapshot).toEqual({ path: "src", directories: ["src", "src/a", "src/z"] });
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.directories)).toBe(true);
    directories.push("src/later");
    expect(snapshot.directories).not.toContain("src/later");
    setExplorerGitScope("sorted", { path: "src", directories: ["src/z", "src/a", "src"] });
    expect(getExplorerGitScope("sorted")).toBe(snapshot);
    expect(changed).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  // TRIUNE-FULL-AUDIT-ab7c015b1000b4
  it.skip("notifies on path or directory changes and unsubscribes cleanly", () => {
    const changed = vi.fn();
    const unsubscribe = subscribeExplorerGitScopes(changed);
    setExplorerGitScope("notify", { path: "repo", directories: ["repo"] });
    const first = getExplorerGitScope("notify");
    setExplorerGitScope("notify", { path: "repo", directories: ["repo", "repo/nested"] });
    expect(getExplorerGitScope("notify")).not.toBe(first);
    setExplorerGitScope("notify", { path: "other", directories: ["repo", "repo/nested"] });
    expect(changed).toHaveBeenCalledTimes(3);
    unsubscribe();
    setExplorerGitScope("notify", { path: "after", directories: [] });
    expect(changed).toHaveBeenCalledTimes(3);
  });

  // TRIUNE-FULL-AUDIT-ce424475c9bd6f
  it.skip("keeps each conversation's snapshot independent", () => {
    setExplorerGitScope("scope-a", { path: "/outside", directories: ["/outside"] });
    const first = getExplorerGitScope("scope-a");
    setExplorerGitScope("scope-b", { path: "nested", directories: ["nested"] });
    expect(getExplorerGitScope("scope-a")).toBe(first);
    expect(getExplorerGitScope("scope-b").path).toBe("nested");
  });

  // TRIUNE-FULL-AUDIT-f59c10b55cdc6a
  it.skip("retains at most 100 conversations and refreshes recency when a scope changes", () => {
    for (let i = 0; i < 100; i++) {
      setExplorerGitScope(`bounded-${i}`, { path: `repo-${i}`, directories: [] });
    }
    expect(getExplorerGitScope("bounded-0").path).toBe("repo-0");
    setExplorerGitScope("bounded-0", { path: "recent", directories: [] });
    setExplorerGitScope("overflow", { path: "new", directories: [] });
    expect(getExplorerGitScope("bounded-1")).toBe(getExplorerGitScope(undefined));
    expect(getExplorerGitScope("bounded-0").path).toBe("recent");
    expect(getExplorerGitScope("bounded-99").path).toBe("repo-99");
  });
});
