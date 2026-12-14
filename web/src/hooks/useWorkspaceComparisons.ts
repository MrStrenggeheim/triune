// Modified for Triune.
import { useWorkbenchWorkspace, queryIdentity, resourceBase } from "@/lib/workbenchWorkspace";
import { useQuery } from "@tanstack/react-query";
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse } from "@/lib/sessionsApi";
import { isTempConvId } from "@/lib/tempConversationId";
import {
  useWorkspaceEnvironment,
  useWorkspaceServeable,
  useSessionActive,
  useTrailingInvalidate,
  type WorkspaceChangedFile,
  type WorkspaceGitOptions,
} from "./useWorkspaceChangedFiles";
import {
  isAgentComparison,
  useWorkspaceComparison,
  type ComparisonCommit,
  type ComparisonTurn,
  type WorkspaceComparisonScope,
} from "@/lib/workspaceComparison";
import { FALLBACK_POLL_MS, usePollingInterval } from "./usePollingInterval";
import { workspaceGitChangesQuery } from "./workspaceGitChangesQuery";

export interface WorkspaceComparisonResult {
  available: boolean;
  data: (WorkspaceChangedFile & { repository?: string })[];
  repositories: string[];
  root_is_repository: boolean;
  target_commit?: ComparisonCommit;
  turns?: ComparisonTurn[];
  warning?: string | null;
  coverage?: string;
  turn_id?: string;
  requested_turn_id?: string;
}

/** Read authorized choices without changing the active comparison. */
export function useAgentTurnChoices(
  sessionId: string | undefined,
  path: string,
  enabled: boolean,
  captureRevision?: string,
) {
  return useQuery<{ turns: (ComparisonTurn & { has_changes?: boolean })[]; warning?: string }>({
    queryKey: [
      "workspace-agent-turns",
      sessionId,
      path,
      ...(captureRevision ? ["capture", captureRevision] : []),
    ],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ source: "agent", path, baseline: "last_turn" });
      const response = await authenticatedFetch(
        `/v1/sessions/${encodeURIComponent(sessionId!)}/resources/environments/default/changes?${params}`,
        { signal },
      );
      if (!response.ok) throw await apiErrorFromResponse(response);
      const payload = await response.json();
      if (payload.source !== "agent")
        throw new Error("Update the host to select captured agent turns.");
      return { turns: Array.isArray(payload.turns) ? payload.turns : [], warning: payload.warning };
    },
    enabled: enabled && !!sessionId && !isTempConvId(sessionId),
    staleTime: captureRevision ? Infinity : 5_000,
    ...(captureRevision ? { refetchOnWindowFocus: false, refetchOnReconnect: false } : {}),
    retry: false,
  });
}

export function useWorkspaceComparisonChanges(
  sessionId: string | undefined,
  options: WorkspaceGitOptions & WorkspaceComparisonScope & { agentEnabled?: boolean } = {},
) {
  const workspace = useWorkbenchWorkspace(options.workspace);
  const workspaceId = options.workspaceId ?? workspace?.id;
  const view = options.view ?? "changes";
  const { comparison } = useWorkspaceComparison({
    ...options,
    workspaceId,
    view,
    conversationId: sessionId,
  });
  const querySessionId = isAgentComparison(comparison) ? comparison.sourceChatId : sessionId;
  const agent = isAgentComparison(comparison);
  const fixedTurn =
    comparison.source === "last-turn" && comparison.turnId !== "current" && comparison.turnId;
  const identity = agent ? querySessionId : queryIdentity(workspaceId, sessionId);
  const serveable = useWorkspaceServeable(querySessionId, agent ? null : workspace);
  const environment = useWorkspaceEnvironment(querySessionId, {
    enabled: options.enabled,
    workspace: agent ? null : workspace,
  });
  const active = useSessionActive(querySessionId);
  useTrailingInvalidate(
    identity,
    active,
    agent ? "workspace-comparison-changes" : "workspace-git-changes",
  );
  const path = options.path ?? "";
  const directories = [...new Set(options.directories ?? [])].sort().slice(0, 128);
  const git = workspaceGitChangesQuery({
    identity,
    sessionId: querySessionId,
    workspace: workspaceId,
    path,
    directories,
    ...(!agent ? { base: comparison.base, target: comparison.target } : {}),
  });
  // File-change pushes invalidate session comparisons; this poll is the safety net.
  const refetchInterval = usePollingInterval({
    active: options.enabled !== false,
    intervalMs: FALLBACK_POLL_MS,
  });
  return useQuery<WorkspaceComparisonResult>({
    queryKey: agent
      ? [
          "workspace-comparison-changes",
          identity,
          path,
          comparison,
          directories,
          workspaceId,
          view,
          options.agentEnabled,
        ]
      : git.queryKey,
    queryFn: async ({ signal }) => {
      if (!agent) return git.fetch(signal);
      const params = new URLSearchParams({
        source: "agent",
        path,
        baseline: comparison.source === "last-turn" ? "last_turn" : "session",
        ...(comparison.turnId ? { turn_id: comparison.turnId } : {}),
      });
      const response = await authenticatedFetch(
        `${resourceBase(null, querySessionId)}/environments/default/changes?${params}`,
        { signal },
      );
      if (!response.ok) throw await apiErrorFromResponse(response);
      const payload = await response.json();
      if (payload.source !== "agent")
        throw new Error("Update the host to compare captured agent changes.");
      if (
        fixedTurn &&
        (typeof payload.turn_id !== "string" ||
          !payload.turn_id ||
          (payload.turn_id !== fixedTurn && payload.requested_turn_id !== fixedTurn) ||
          payload.coverage === "unavailable" ||
          (!payload.data?.length &&
            !payload.turns?.some((turn: ComparisonTurn) => turn.id === payload.turn_id)))
      ) {
        throw new Error("The selected turn capture is unavailable.");
      }
      return {
        ...payload,
        available: true,
        repositories: payload.repositories ?? [],
        root_is_repository: payload.root_is_repository === true,
      };
    },
    enabled:
      options.enabled !== false &&
      (!agent || options.agentEnabled !== false) &&
      !!identity &&
      (agent || !workspaceId ? !!querySessionId && !isTempConvId(querySessionId) : true) &&
      (!!fixedTurn || (serveable !== false && environment.data?.available === true)),
    staleTime: 5_000,
    refetchInterval,
    retry: false,
    placeholderData: (previous, query) => {
      const key = query?.queryKey;
      if (!key || key[1] !== identity || key[2] !== path) return undefined;
      if (!agent) {
        return key[0] === git.queryKey[0] &&
          key[4] === comparison.base &&
          key[5] === comparison.target
          ? previous
          : undefined;
      }
      return key[0] === "workspace-comparison-changes" &&
        JSON.stringify(key[3]) === JSON.stringify(comparison) &&
        key[5] === workspaceId &&
        key[6] === view &&
        key[7] === options.agentEnabled
        ? previous
        : undefined;
    },
  });
}
