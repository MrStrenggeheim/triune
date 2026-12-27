// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isPermissionConfirmationRequired } from "@/hooks/useExecutionDefaults";
import { supportsHarnessAccounts, useHarnessAccounts } from "@/hooks/useHarnessAccounts";
import { labeledHarnessAccounts, useHarnessIdentities } from "@/hooks/useHarnessIdentities";
import { useHosts } from "@/hooks/useHosts";
import { useViewerId } from "@/hooks/useViewerId";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isSingleUserMode } from "@/lib/capabilities";
import { LEVEL_OWNER } from "@/lib/permissionsApi";
import { useConversationChatStore } from "@/workbench/ScopedChatStore";
import { apiErrorFromResponse, sessionMetadataAuthority } from "@/lib/sessionsApi";
import { authenticatedFetch } from "@/lib/identity";
import type { Session } from "@/lib/types";
import {
  fetchSessionHarnessAccount,
  harnessAccountObservationKey,
  harnessAccountSwitchError,
  harnessAccountUsageBoundaryKey,
  hostSupportsHarnessAccounts,
  readHarnessAccountObservation,
  subscribeHarnessAccountStorage,
  updateSessionHarnessAccount,
  writeHarnessAccountObservation,
} from "@/lib/harnessAccountBinding";
import { resourceViewStorageScope } from "@/lib/resourceViewStorage";

export function useSessionHarnessAccount({
  conversationId,
  harness,
  hostId,
  permissionLevel,
  requested,
  observeStorage = false,
}: {
  conversationId: string | null;
  harness?: string | null;
  hostId?: string | null;
  permissionLevel?: number | null;
  requested: boolean;
  observeStorage?: boolean;
}) {
  const queryClient = useQueryClient();
  const viewerId = useViewerId();
  const serverInfo = useServerInfo();
  const canManageAccount =
    permissionLevel != null ? permissionLevel >= LEVEL_OWNER : isSingleUserMode(serverInfo);
  const accountTarget =
    !!conversationId &&
    canManageAccount &&
    !!viewerId &&
    !!hostId &&
    supportsHarnessAccounts(harness);
  const accountCandidate = requested && accountTarget;
  const useChatStore = useConversationChatStore();
  const pendingInput = useChatStore((state) => {
    if (!accountCandidate || state.conversationId !== conversationId) return null;
    if (state.pendingUserMessages.length) return "Wait for the agent to read pending messages.";
    if (state.queuedMessages.some((message) => message.conversationId === conversationId))
      return "Send or remove shelf messages before switching.";
    return null;
  });
  const idle = useChatStore(
    (state) =>
      accountCandidate &&
      state.conversationId === conversationId &&
      state.status === "idle" &&
      state.sessionStatus === "idle" &&
      !state.loadingConversation &&
      !state.terminalPending &&
      !state.workspaceSwitching &&
      !state.startupPending &&
      !state.backgroundTaskCount &&
      !pendingInput &&
      !state.blocks.some((block) => block.type === "elicitation" && block.status === "pending"),
  );
  const { data: hosts } = useHosts({ enabled: accountCandidate });
  const host = hosts?.find(({ host_id }) => host_id === hostId);
  const accountEnabled = accountCandidate && hostSupportsHarnessAccounts(host, viewerId);
  const scope = resourceViewStorageScope();
  const authority = sessionMetadataAuthority();
  const accountKey = ["session-harness-account", authority, conversationId] as const;
  const mutationKey = ["switch-session-harness-account", authority, conversationId] as const;
  const mutationFilter = { mutationKey, exact: true } as const;
  const pending = useIsMutating(mutationFilter) > 0;
  const refreshCodexAccount = async () => {
    if (harness !== "codex-native" || !conversationId) return;
    const queryKey = ["session", conversationId];
    await queryClient.cancelQueries({ queryKey, exact: true });
    if (sessionMetadataAuthority() !== authority) return;
    // Hide the previous account's tier until the new catalog arrives.
    queryClient.setQueryData<Session>(
      queryKey,
      (session) => session && { ...session, codexModelOptions: [], codexServiceTier: null },
    );
    await useChatStore.getState().refreshSessionState(conversationId);
  };
  const noticesKey = ["runtime-notices", scope, conversationId] as const;
  useEffect(() => {
    if (!observeStorage || !accountTarget || !conversationId) return;
    return subscribeHarnessAccountStorage(
      harnessAccountObservationKey(authority, conversationId),
      () => {
        if (sessionMetadataAuthority() !== authority) return;
        const observation = readHarnessAccountObservation(conversationId);
        if (!observation) return;
        queryClient.setQueryData(
          harnessAccountUsageBoundaryKey(authority, conversationId),
          observation.usageAfter,
        );
        void queryClient.resetQueries({
          queryKey: ["runtime-notices", scope, conversationId],
          exact: true,
        });
        const query = {
          queryKey: ["session-harness-account", authority, conversationId],
          exact: true,
        };
        void queryClient.cancelQueries(query).then(() => queryClient.invalidateQueries(query));
      },
    );
  }, [accountTarget, authority, conversationId, observeStorage, queryClient, scope]);
  const rememberAccount = (
    confirmed: { id: string | null; confirmedAt: number },
    switched = false,
  ) => {
    if (!conversationId || sessionMetadataAuthority() !== authority) return;
    const previous = readHarnessAccountObservation(conversationId);
    const cachedId = queryClient.getQueryData<string | null>(accountKey);
    const changed =
      switched ||
      (previous !== undefined && previous.id !== confirmed.id) ||
      (cachedId !== undefined && cachedId !== confirmed.id);
    const usageAfter =
      switched || (changed && previous?.id !== confirmed.id)
        ? confirmed.confirmedAt
        : (previous?.usageAfter ?? null);
    if (!previous || previous.id !== confirmed.id || previous.usageAfter !== usageAfter) {
      writeHarnessAccountObservation(conversationId, { id: confirmed.id, usageAfter });
    }
    queryClient.setQueryData(harnessAccountUsageBoundaryKey(authority, conversationId), usageAfter);
    if (changed) void queryClient.resetQueries({ queryKey: noticesKey, exact: true });
    return changed;
  };
  const accounts = useHarnessAccounts(hostId, harness, accountEnabled, {
    observeStorage: observeStorage && accountTarget,
    subscribed: accountCandidate,
  });
  const account = useQuery({
    queryKey: accountKey,
    queryFn: async ({ signal }) => {
      if (!conversationId) throw new Error("Chat unavailable.");
      const confirmed = await fetchSessionHarnessAccount(conversationId, signal);
      signal.throwIfAborted();
      if (sessionMetadataAuthority() !== authority) throw new Error("Chat identity changed.");
      if (rememberAccount(confirmed)) await refreshCodexAccount();
      return confirmed.id;
    },
    enabled: accountEnabled,
    staleTime: 0,
    subscribed: accountCandidate,
    refetchOnWindowFocus: pending ? false : "always",
    retry: false,
  });
  const switchAccount = useMutation({
    mutationKey,
    mutationFn: async (accountId: string | null) => {
      if (!conversationId) throw new Error("Chat unavailable.");
      await queryClient.cancelQueries({ queryKey: accountKey, exact: true });
      if (sessionMetadataAuthority() !== authority) throw new Error("Chat identity changed.");
      return updateSessionHarnessAccount(conversationId, accountId);
    },
    onSuccess: async (confirmed) => {
      if (sessionMetadataAuthority() !== authority) return;
      await queryClient.cancelQueries({ queryKey: accountKey, exact: true });
      if (sessionMetadataAuthority() !== authority) return;
      rememberAccount(confirmed, true);
      queryClient.setQueryData(accountKey, confirmed.id);
      await refreshCodexAccount();
    },
    onSettled: async (_, failure) => {
      if (sessionMetadataAuthority() !== authority) return;
      if (failure) await queryClient.invalidateQueries({ queryKey: accountKey, exact: true });
    },
  });
  // Serialize with the Usage shortcut and speed controls, even across a harness change.
  const switchAgent = useMutation({
    mutationKey,
    mutationFn: async ({
      agentId,
      accountId,
      allowBroader,
    }: {
      agentId: string;
      accountId: string | null;
      allowBroader: boolean;
    }) => {
      if (
        !conversationId ||
        sessionMetadataAuthority() !== authority ||
        useChatStore.getState().conversationId !== conversationId
      )
        throw new Error("Chat changed.");
      const response = await authenticatedFetch(
        `/v1/sessions/${encodeURIComponent(conversationId)}/switch-agent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agent_id: agentId,
            harness_account_id: accountId,
            ...(allowBroader ? { confirm_broader_permissions: true } : {}),
          }),
        },
      );
      if (!response.ok) throw await apiErrorFromResponse(response);
      const result = await response.json();
      if (
        result.status !== "ready" ||
        result.session_id !== conversationId ||
        result.agent_id !== agentId
      )
        throw new Error("Unconfirmed agent switch.");
      if (sessionMetadataAuthority() !== authority) return;
      const sessionKey = ["session", conversationId];
      await Promise.all([
        queryClient.cancelQueries({ queryKey: accountKey, exact: true }),
        queryClient.cancelQueries({ queryKey: sessionKey, exact: true }),
      ]);
      if (sessionMetadataAuthority() !== authority) return;
      queryClient.setQueryData<Session>(
        sessionKey,
        (session) => session && { ...session, codexModelOptions: [], codexServiceTier: null },
      );
      const [confirmed] = await Promise.all([
        // The harness has changed. A failed read must not report a failed switch.
        fetchSessionHarnessAccount(conversationId).catch(() => null),
        useChatStore.getState().refreshSessionState(conversationId),
        queryClient.invalidateQueries({ queryKey: ["session-agent", conversationId] }),
        queryClient.invalidateQueries({ queryKey: ["conversations"] }),
      ]);
      if (sessionMetadataAuthority() !== authority) return;
      if (!confirmed) {
        await queryClient.invalidateQueries({ queryKey: accountKey, exact: true });
        return;
      }
      rememberAccount(confirmed, true);
      queryClient.setQueryData(accountKey, confirmed.id);
    },
    onError: async (error) => {
      // Consent is requested before reservation. Preserve the current choices for review.
      if (isPermissionConfirmationRequired(error)) return;
      if (conversationId && sessionMetadataAuthority() === authority) {
        // A failed launch can either restore the source or leave it paused.
        // Read after rollback, never reuse the target's startup snapshot.
        await queryClient.cancelQueries({ queryKey: ["session", conversationId], exact: true });
        if (sessionMetadataAuthority() !== authority) return;
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: accountKey, exact: true }),
          useChatStore.getState().refreshSessionState(conversationId),
        ]);
      }
    },
  });
  const { identities } = useHarnessIdentities(accountEnabled);
  const { namedAccounts, machineName } = labeledHarnessAccounts(
    accounts.data ?? [],
    identities,
    hostId,
    harness,
  );
  const confirmedAccount = accountTarget ? account.data : undefined;
  const signedOut =
    confirmedAccount === null
      ? !!harness && host?.configured_harnesses?.[harness] === "needs-auth"
      : namedAccounts.some(({ id, signed_in }) => id === confirmedAccount && signed_in === false);
  const hideMeters = pending || signedOut || (accountTarget && account.isError);
  const showAccount = accountEnabled;
  const canSwitchAgent =
    accountEnabled &&
    idle &&
    host?.status === "online" &&
    !account.isFetching &&
    !account.isError &&
    confirmedAccount !== undefined &&
    !pending;
  const canSwitchAccount =
    canSwitchAgent &&
    !accounts.isPending &&
    !accounts.isError &&
    (namedAccounts.length > 0 || confirmedAccount !== null);

  return {
    host,
    canManageAccount,
    canSwitchAgent,
    switchAgent: (agentId: string, accountId: string | null, allowBroader = false) => {
      if (queryClient.isMutating(mutationFilter) > 0) throw new Error("Switch in progress.");
      return switchAgent.mutateAsync({ agentId, accountId, allowBroader });
    },
    namedAccounts,
    machineName,
    confirmedAccount,
    showAccount,
    canSwitchAccount,
    inventoryPending: accounts.isPending,
    loading: account.isPending || account.isFetching,
    pending,
    hideMeters,
    hideQuotas: hideMeters || (accountEnabled && account.isFetching),
    error: switchAccount.isError
      ? harnessAccountSwitchError(switchAccount.error, machineName)
      : account.isError || accounts.isError
        ? "Couldn't load accounts."
        : null,
    cannotSwitchReason:
      !idle && !account.isError
        ? (pendingInput ?? "Switch accounts or harnesses between turns.")
        : idle && host?.status !== "online"
          ? "Reconnect the host to switch accounts."
          : null,
    retryDisabled: account.isFetching || accounts.isFetching || pending,
    retry: () => {
      switchAccount.reset();
      void account.refetch();
      void accounts.refetch();
    },
    select: (next: string | null) => {
      if (
        !canSwitchAccount ||
        queryClient.isMutating(mutationFilter) > 0 ||
        next === confirmedAccount ||
        (next !== null &&
          !namedAccounts.some(({ id, signed_in }) => id === next && signed_in !== false))
      )
        return;
      switchAccount.mutate(next);
    },
  };
}
