// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useHosts } from "@/hooks/useHosts";
import { readLastHostChoice } from "@/lib/hostPreferences";
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse, sessionMetadataAuthority } from "@/lib/sessionsApi";

// Omission inherits. An explicit null clears the inherited selection.
export interface ExecutionPreferences {
  harness?: string | null;
  account?: string | null;
  model?: string | null;
  effort?: string | null;
  speed?: "default" | "priority" | null;
  approval?: string | null;
}

export interface LastUsed {
  last_used: true;
}
export type GeneralExecutionPreferences = {
  [K in keyof ExecutionPreferences]: ExecutionPreferences[K] | LastUsed;
};

export interface ExecutionDefaults {
  new_chats: GeneralExecutionPreferences;
  agents: Record<string, ExecutionPreferences>;
}

type SaveExecutionDefaults = (
  | { agent_id?: null; defaults: GeneralExecutionPreferences }
  | { agent_id: string; defaults: ExecutionPreferences }
) & { confirm_broader_permissions?: boolean };

export function isLastUsed(value: unknown): value is LastUsed {
  return (
    typeof value === "object" && value !== null && "last_used" in value && value.last_used === true
  );
}

/** Fixed choices for one launch. Omitted fields keep the remembered or harness value. */
export function launchPreferences(
  defaults: ExecutionDefaults | undefined,
  agentId: string | null | undefined,
  harness: string | null | undefined,
): ExecutionPreferences {
  if (!defaults) return {};
  const general = Object.fromEntries(
    Object.entries(defaults.new_chats).filter(([, value]) => !isLastUsed(value)),
  ) as ExecutionPreferences;
  // A default for another harness must not leak its account or model into this one.
  const applies = !general.harness || general.harness === harness;
  return { ...(applies ? general : {}), ...(agentId ? defaults.agents[agentId] : {}) };
}

// Keep the confirmation boundary aligned with server.execution_defaults.check_permission.
export function needsPermissionConfirmation(
  previous: GeneralExecutionPreferences,
  next: GeneralExecutionPreferences,
) {
  const concrete = (value: GeneralExecutionPreferences["approval"]) =>
    typeof value === "string" ? value : null;
  const scope = ["harness", "account", "approval"] as const;
  if (scope.every((key) => concrete(previous[key]) === concrete(next[key]))) return false;
  const old = concrete(previous.approval);
  const mode = concrete(next.approval);
  if (mode === "read-only" || mode === "plan") return false;
  if (mode === "ask-for-approval") return old === "read-only" || old === "plan";
  if (mode === null || mode === "default")
    return old === "read-only" || old === "plan" || old === "ask-for-approval";
  return true;
}

/** Server code for a request or run that waits until the owner accepts broader permissions. */
export const PERMISSION_CONFIRMATION_REQUIRED = "permission_confirmation_required";

/** Whether the same request would pass with `confirm_broader_permissions`. */
export function isPermissionConfirmationRequired(error: unknown) {
  return (
    error instanceof Error && "code" in error && error.code === PERMISSION_CONFIRMATION_REQUIRED
  );
}

const endpoint = "/v1/execution-defaults";
const defaultsKey = () => ["execution-defaults", sessionMetadataAuthority()] as const;

async function request(authority: ReturnType<typeof sessionMetadataAuthority>, init: RequestInit) {
  if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
  const response = await authenticatedFetch(endpoint, init);
  if (!response.ok) throw await apiErrorFromResponse(response);
  const data = (await response.json()) as ExecutionDefaults;
  if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
  if (!data?.new_chats || !data.agents) throw new Error("Invalid execution defaults.");
  return data;
}

export function useExecutionDefaults(enabled = true) {
  const queryKey = defaultsKey();
  return useQuery({
    queryKey,
    enabled,
    retry: false,
    queryFn: ({ signal }) => request(queryKey[1], { signal }),
  });
}

export function useSaveExecutionDefaults() {
  const client = useQueryClient();
  const queryKey = defaultsKey();
  return useMutation({
    scope: { id: JSON.stringify(queryKey) },
    mutationFn: (body: SaveExecutionDefaults) =>
      request(queryKey[1], {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    onSuccess: async (data) => {
      await client.cancelQueries({ queryKey, exact: true });
      if (sessionMetadataAuthority() === queryKey[1]) client.setQueryData(queryKey, data);
    },
    // A refusal can mean these settings changed elsewhere.
    onError: () => void client.invalidateQueries({ queryKey, exact: true }),
  });
}

/** Machine whose accounts and models are listed while editing machine-independent defaults. */
export function useDefaultsHost() {
  const { data } = useHosts();
  const online = data?.filter((host) => host.status === "online" && !host.sandbox_provider);
  return online?.find((host) => host.host_id === readLastHostChoice()) ?? online?.[0];
}
