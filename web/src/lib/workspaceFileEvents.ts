// Modified for Triune.
import type { QueryClient } from "@tanstack/react-query";

export interface WorkspaceFilesChanged {
  conversationId: string;
  workspaceId?: string;
  moves: { source: string; destination: string }[];
  removed: string[];
}

/** Refresh visible comparisons with working-tree content after a known file write. */
export async function invalidateLiveWorkspaceComparisons(client: QueryClient, identity: string) {
  await Promise.all([
    ...[
      "workspace-git-changes",
      "workspace-comparison-changes",
      "file-diff",
      "agent-file-diff",
    ].map((key) => client.invalidateQueries({ queryKey: [key, identity] })),
    client.invalidateQueries({
      queryKey: ["git-file-diff", identity],
      predicate: (query) => query.queryKey[4] === "WORKTREE",
    }),
  ]);
}

function containsPath(parent: string, path: string): boolean {
  return path === parent || path.startsWith(`${parent}/`);
}

/** Resolve an open file after a filesystem operation, including moved folders. */
export function reconcileWorkspaceFilePath(
  path: string,
  changes: Pick<WorkspaceFilesChanged, "moves" | "removed">,
): string | null {
  if (changes.removed.some((removed) => containsPath(removed, path))) return null;
  const move = changes.moves
    .filter(({ source }) => containsPath(source, path))
    .sort((left, right) => right.source.length - left.source.length)[0];
  return move ? move.destination + path.slice(move.source.length) : path;
}
