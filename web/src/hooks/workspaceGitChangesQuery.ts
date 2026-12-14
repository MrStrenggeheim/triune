// Modified for Triune.
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse } from "@/lib/sessionsApi";
import { resourceBase, type WorkspaceResourceTarget } from "@/lib/workbenchWorkspace";
import type { ComparisonCommit } from "@/lib/workspaceComparison";
import type { WorkspaceChangedFile } from "./useWorkspaceChangedFiles";

export function workspaceGitChangesQuery({
  identity,
  sessionId,
  workspace,
  path = "",
  directories = [],
  base = "HEAD",
  target = "WORKTREE",
}: {
  identity?: string;
  sessionId?: string;
  workspace?: WorkspaceResourceTarget;
  path?: string;
  directories?: string[];
  base?: string;
  target?: string;
}) {
  const scopes = [...new Set(directories)].sort().slice(0, 128);
  return {
    queryKey: ["workspace-git-changes", identity, path, scopes, base, target] as const,
    fetch: async (signal: AbortSignal) => {
      const params = new URLSearchParams({
        operation: "changes",
        path,
        directories: JSON.stringify(scopes),
        base,
        target,
      });
      const response = await authenticatedFetch(
        `${resourceBase(workspace, sessionId)}/environments/default/git?${params}`,
        { signal },
      );
      if (!response.ok) throw await apiErrorFromResponse(response);
      const payload: {
        data: (WorkspaceChangedFile & { repository?: string })[];
        repositories?: string[];
        root_is_repository?: boolean;
        target_commit?: ComparisonCommit;
      } = await response.json();
      return {
        ...payload,
        available: true,
        repositories: payload.repositories ?? [],
        root_is_repository: payload.root_is_repository === true,
      };
    },
  };
}
