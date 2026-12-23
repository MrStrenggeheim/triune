// Modified for Triune.
import { useWorkbenchWorkspace, queryIdentity, resourceBase } from "@/lib/workbenchWorkspace";
import { useQueries, useQuery } from "@tanstack/react-query";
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
  data: (WorkspaceChangedFile & { repository?: string; outside_workspace?: boolean })[];
  repositories: string[];
  root_is_repository: boolean;
  target_commit?: ComparisonCommit;
  turns?: ComparisonTurn[];
  warning?: string | null;
  coverage?: string;
  shared_response?: boolean;
  turn_id?: string;
  requested_turn_id?: string;
}

async function readAgentChanges(
  sessionId: string | null | undefined,
  params: URLSearchParams,
  signal: AbortSignal,
) {
  const response = await authenticatedFetch(
    `${resourceBase(null, sessionId)}/environments/default/changes?${params}`,
    { signal },
  );
  if (!response.ok) throw await apiErrorFromResponse(response);
  const payload = await response.json();
  if (payload.source !== "agent")
    throw new Error("Update the host to compare captured agent changes.");
  const requested = params.get("turn_id");
  if (
    requested &&
    requested !== "current" &&
    params.get("baseline") === "last_turn" &&
    (payload.baseline !== "last_turn" ||
      typeof payload.turn_id !== "string" ||
      !payload.turn_id ||
      (payload.turn_id !== requested && payload.requested_turn_id !== requested) ||
      payload.coverage === "unavailable" ||
      !Array.isArray(payload.data) ||
      (!payload.data.length &&
        !payload.turns?.some((turn: ComparisonTurn) => turn.id === payload.turn_id)))
  )
    throw new Error("The selected turn capture is unavailable.");
  return payload;
}

/** A captured Finder never resolves or opens a live filesystem target. */
export function useCapturedChanges(sessionId: string, turnId: string, active: boolean) {
  return useQuery<WorkspaceComparisonResult>({
    queryKey: ["workspace-comparison-changes", sessionId, "answer", turnId],
    enabled: active && !isTempConvId(sessionId),
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({
        source: "agent",
        baseline: "last_turn",
        path: "",
        turn_id: turnId,
      });
      return readAgentChanges(sessionId, params, signal);
    },
    retry: false,
  });
}

/** Only the server can decide which saved patches this viewer can read. */
export function useAvailableCapturedTurns(
  sessionId: string | null,
  turnIds: string[],
  visible: boolean,
) {
  const batches: string[][] = [];
  for (let index = 0; index < turnIds.length; index += 64)
    batches.push(turnIds.slice(index, index + 64));
  return useQueries({
    queries: batches.map((ids) => ({
      queryKey: ["workspace-comparison-changes", sessionId, "capture-availability", ids],
      enabled: visible && !!sessionId && !isTempConvId(sessionId),
      staleTime: 30_000,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const params = new URLSearchParams({
          source: "agent",
          baseline: "last_turn",
          path: "",
          capture_turn_ids: JSON.stringify(ids),
        });
        const payload = await readAgentChanges(sessionId, params, signal);
        if (!Array.isArray(payload.available_turn_ids)) return [];
        return ids.filter((id) => payload.available_turn_ids.includes(id));
      },
    })),
    combine: (results) =>
      results.flatMap((result) =>
        result.isSuccess && !result.isPlaceholderData ? result.data : [],
      ),
  });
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
      const payload = await readAgentChanges(sessionId, params, signal);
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
      const payload = await readAgentChanges(querySessionId, params, signal);
      return {
        ...payload,
        // Absolute saved rows are only usable in the read-only answer view.
        data: payload.data.filter((row: { outside_workspace?: boolean }) => !row.outside_workspace),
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
