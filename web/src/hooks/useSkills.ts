// Modified for Triune.
import { queryOptions, skipToken, useQuery } from "@tanstack/react-query";
import { authenticatedFetch } from "@/lib/identity";
import { ApiError } from "@/lib/sessionsApi";
import type { Session, SkillSummary, SkillsStatus } from "@/lib/types";

export type SkillsTarget =
  | {
      sessionId: string;
      hostId?: never;
      harness?: never;
      path?: never;
      agentId?: never;
      /** Cache dependencies for the scope derived by the server. */
      scope?: Pick<Session, "hostId" | "harness" | "workspace" | "agentId" | "subAgentName">;
    }
  | {
      sessionId?: never;
      hostId: string;
      harness: string;
      path: string;
      agentId?: string;
      scope?: never;
    };

const PLUGIN_POLL_INTERVAL_MS = 2_000;
const PLUGIN_POLL_WINDOW_MS = 30_000;

interface SkillsCatalog {
  skills: SkillSummary[];
  pluginPollUntil: number;
}

async function fetchSkills(
  target: SkillsTarget,
  signal: AbortSignal,
  previousPollUntil: number,
): Promise<SkillsCatalog> {
  const params =
    target.sessionId !== undefined
      ? new URLSearchParams({ session_id: target.sessionId })
      : new URLSearchParams({ host_id: target.hostId, harness: target.harness, path: target.path });
  if (target.agentId !== undefined) params.set("agent_id", target.agentId);
  const response = await authenticatedFetch(`/v1/skills?${params}`, { signal });
  if (!response.ok) {
    throw new ApiError(`${response.status} ${response.statusText}`, response.status, null);
  }
  const body = (await response.json()) as {
    skills?: SkillSummary[];
    plugins_pending?: boolean;
  };
  if (!Array.isArray(body.skills)) throw new Error("Invalid host skills response");
  return {
    skills: body.skills,
    pluginPollUntil:
      body.plugins_pending === true ? previousPollUntil || Date.now() + PLUGIN_POLL_WINDOW_MS : 0,
  };
}

/** Shared cache key, so other host-scoped readers reuse the composer's catalogs. */
function skillsQueryKey(target: SkillsTarget | null) {
  return ["skills", target?.sessionId, target] as const;
}

/** Keep the first catalog visible while a bounded follow-up picks up plugin results. */
export function skillsQueryOptions(target: SkillsTarget | null, enabled = true) {
  const queryKey = skillsQueryKey(target);
  return queryOptions({
    queryKey,
    queryFn:
      target === null || !enabled
        ? skipToken
        : ({ signal, client }) =>
            fetchSkills(
              target,
              signal,
              client.getQueryData<SkillsCatalog>(queryKey)?.pluginPollUntil ?? 0,
            ),
    staleTime: 30_000,
    refetchInterval: (query) => {
      const remaining = (query.state.data?.pluginPollUntil ?? 0) - Date.now();
      if (query.state.status === "success" && remaining >= PLUGIN_POLL_INTERVAL_MS) {
        return PLUGIN_POLL_INTERVAL_MS;
      }
      return target?.sessionId !== undefined ? 60_000 : false;
    },
  });
}

interface SkillsOptions {
  /** Null until the composer has a complete discovery target. */
  target: SkillsTarget | null;
  enabled?: boolean;
  starting?: boolean;
}

/** Discover composer skills, with optional session authorization and agent scope. */
export function useSkills({ target, enabled = true, starting = false }: SkillsOptions) {
  const available = enabled && target !== null;
  const query = useQuery({
    ...skillsQueryOptions(target, available),
    enabled: available,
    retry: false,
  });
  const skillsStatus: SkillsStatus = !available
    ? starting
      ? "loading"
      : "unavailable"
    : query.isPending || (query.isFetching && !query.data)
      ? "loading"
      : query.isError
        ? "error"
        : "ready";
  return {
    skills: available ? (query.data?.skills ?? []) : [],
    skillsStatus,
    refetch: query.refetch,
  };
}
