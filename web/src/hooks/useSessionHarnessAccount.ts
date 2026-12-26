// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supportsHarnessAccounts, useHarnessAccounts } from "@/hooks/useHarnessAccounts";
import { labeledHarnessAccounts, useHarnessIdentities } from "@/hooks/useHarnessIdentities";
import { useHosts } from "@/hooks/useHosts";
import { useViewerId } from "@/hooks/useViewerId";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isSingleUserMode } from "@/lib/capabilities";
import { LEVEL_OWNER } from "@/lib/permissionsApi";
import { useConversationChatStore } from "@/workbench/ScopedChatStore";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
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
      !state.pendingUserMessages.length &&
      !state.queuedMessages.some((message) => message.conversationId === conversationId) &&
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
  const canSwitchAccount =
    accountEnabled &&
    idle &&
    host?.status === "online" &&
    !account.isFetching &&
    !account.isError &&
    !accounts.isPending &&
    !accounts.isError &&
    confirmedAccount !== undefined &&
    (namedAccounts.length > 0 || confirmedAccount !== null) &&
    !pending;

  return {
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
        ? "Switch accounts between turns."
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
