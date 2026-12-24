// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect } from "react";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { authenticatedFetch } from "@/lib/identity";
import { randomUUID } from "@/lib/randomUUID";
import {
  harnessAccountStorageKey,
  isHarnessAccountId,
  subscribeHarnessAccountStorage,
} from "@/lib/harnessAccountBinding";
import { apiErrorFromResponse, sessionMetadataAuthority } from "@/lib/sessionsApi";

export type HarnessAccountHarness = "codex-native" | "claude-native";

export interface HarnessAccount {
  id: string;
  name: string;
  signed_in?: boolean | null;
}

export function supportsHarnessAccounts(
  harness: string | null | undefined,
): harness is HarnessAccountHarness {
  return harness === "codex-native" || harness === "claude-native";
}

function accountPath(hostId: string, harness: HarnessAccountHarness) {
  return `/v1/hosts/${encodeURIComponent(hostId)}/harnesses/${harness}/accounts`;
}

function accountKey(
  authority: string,
  hostId: string | null | undefined,
  harness: string | null | undefined,
) {
  return ["harness-accounts", authority, hostId ?? null, harness ?? null] as const;
}

/** Named host profiles only. Callers provide the machine login. */
export function useHarnessAccounts(
  hostId: string | null | undefined,
  harness: string | null | undefined,
  enabled = true,
  { observeStorage = enabled, subscribed = true } = {},
) {
  const authority = sessionMetadataAuthority();
  const client = useQueryClient();
  useEffect(() => {
    if (!observeStorage || !hostId || !supportsHarnessAccounts(harness)) return;
    return observeHarnessAccounts(client, authority, hostId, harness);
  }, [authority, client, observeStorage, harness, hostId]);
  return useQuery({
    ...harnessAccountsQueryOptions(authority, hostId, harness),
    enabled: enabled && !!hostId && supportsHarnessAccounts(harness),
    subscribed,
  });
}

export function observeHarnessAccounts(
  client: QueryClient,
  authority: string,
  hostId: string,
  harness: HarnessAccountHarness,
) {
  const key = harnessAccountStorageKey("inventory", authority, hostId, harness);
  return subscribeHarnessAccountStorage(key, () => {
    if (sessionMetadataAuthority() !== authority) return;
    const query = { queryKey: accountKey(authority, hostId, harness), exact: true };
    void client.cancelQueries(query).then(() => client.invalidateQueries(query));
  });
}

export function harnessAccountsQueryOptions(
  authority: string,
  hostId: string | null | undefined,
  harness: string | null | undefined,
) {
  return queryOptions({
    queryKey: accountKey(authority, hostId, harness),
    staleTime: 0,
    refetchOnWindowFocus: true,
    queryFn: async ({ signal }): Promise<HarnessAccount[]> => {
      if (!hostId || !supportsHarnessAccounts(harness)) {
        throw new Error("Choose a machine and supported harness.");
      }
      if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
      const response = await authenticatedFetch(accountPath(hostId, harness), {
        signal,
        cache: "no-store",
      });
      if (!response.ok) throw await apiErrorFromResponse(response);
      const { accounts } = (await response.json()) as { accounts: HarnessAccount[] };
      if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
      return accounts
        .filter(({ id }) => isHarnessAccountId(id))
        .map(({ id, name, signed_in }) => ({ id, name, signed_in }));
    },
  });
}

export function useHarnessAccountMutations(hostId: string, harness: HarnessAccountHarness) {
  const client = useQueryClient();
  const authority = sessionMetadataAuthority();
  const path = accountPath(hostId, harness);
  const queryKey = accountKey(authority, hostId, harness);
  const query = { queryKey, exact: true };
  async function reconcile(update?: (accounts: HarnessAccount[]) => HarnessAccount[]) {
    if (sessionMetadataAuthority() !== authority) return;
    // A write can commit even if its response is lost. Discard any pre-write read.
    await client.cancelQueries(query);
    if (sessionMetadataAuthority() !== authority) return;
    if (update) {
      client.setQueryData<HarnessAccount[]>(queryKey, (accounts) => accounts && update(accounts));
    }
    const refreshed = client.invalidateQueries(query);
    const key = harnessAccountStorageKey("inventory", authority, hostId, harness);
    try {
      localStorage.setItem(key, randomUUID());
    } catch {
      // Other tabs still refetch when focused.
    }
    await refreshed;
  }
  async function check(accountId: string): Promise<void> {
    if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
    let verified = false;
    try {
      const response = await authenticatedFetch(`${path}/${encodeURIComponent(accountId)}/check`, {
        method: "POST",
      });
      if (!response.ok) throw await apiErrorFromResponse(response);
      if ((await response.json()).signed_in !== true) throw new Error("Sign in to this account.");
      if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
      verified = true;
    } finally {
      await reconcile(
        verified
          ? undefined
          : (accounts) =>
              accounts.map((account) =>
                account.id === accountId ? { ...account, signed_in: null } : account,
              ),
      );
    }
  }
  const create = useMutation({
    mutationFn: async (name: string): Promise<HarnessAccount> => {
      if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
      const response = await authenticatedFetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) throw await apiErrorFromResponse(response);
      const { id, name: savedName } = (await response.json()) as HarnessAccount;
      return { id, name: savedName };
    },
    onSuccess: (account) =>
      reconcile((accounts) => [...accounts.filter(({ id }) => id !== account.id), account]),
  });
  const remove = useMutation({
    mutationFn: async (accountId: string) => {
      if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
      const response = await authenticatedFetch(`${path}/${encodeURIComponent(accountId)}`, {
        method: "DELETE",
      });
      if (!response.ok) throw await apiErrorFromResponse(response);
    },
    onSuccess: (_, accountId) =>
      reconcile((accounts) => accounts.filter(({ id }) => id !== accountId)),
  });
  async function signOut(accountId: string | null) {
    if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
    const response = await authenticatedFetch(
      `${path}/${encodeURIComponent(accountId ?? "default")}/logout`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      },
    );
    if (!response.ok) throw await apiErrorFromResponse(response);
    if ((await response.json()).signed_in !== false) throw new Error("Couldn’t confirm sign-out.");
    if (sessionMetadataAuthority() !== authority) return;
    if (accountId !== null) {
      await reconcile((accounts) =>
        accounts.map((account) =>
          account.id === accountId ? { ...account, signed_in: false } : account,
        ),
      );
      return;
    }
    // The host publishes readiness for all aliases before acknowledging a machine logout.
    await Promise.all([
      client.invalidateQueries({ queryKey: ["hosts"] }),
      client.invalidateQueries({ queryKey: ["machine-sign-in", authority, hostId, harness] }),
    ]);
  }
  return { create, remove, refreshAccounts: () => reconcile(), check, signOut };
}
