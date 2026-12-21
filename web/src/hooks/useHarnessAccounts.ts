// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { authenticatedFetch } from "@/lib/identity";
import { randomUUID } from "@/lib/randomUUID";
import {
  harnessAccountStorageKey,
  isHarnessAccountId,
  preferredHarnessAccountKey,
  readPreferredHarnessAccount,
  subscribeHarnessAccountStorage,
} from "@/lib/harnessAccountBinding";
import { apiErrorFromResponse, sessionMetadataAuthority } from "@/lib/sessionsApi";

export type HarnessAccountHarness = "codex-native" | "claude-native";

export interface HarnessAccount {
  id: string;
  name: string;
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

const PREFERRED_ACCOUNT_CHANGE = "omnigent:preferred-harness-account-change";

export function usePreferredHarnessAccount(
  viewerId: string | null,
  hostId: string | null | undefined,
  harness: HarnessAccountHarness,
) {
  const key = preferredHarnessAccountKey(viewerId, hostId, harness);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!key) return () => {};
      const unsubscribe = subscribeHarnessAccountStorage(key, notify);
      const onChange = (event: Event) => {
        if ((event as CustomEvent<string>).detail === key) notify();
      };
      window.addEventListener(PREFERRED_ACCOUNT_CHANGE, onChange);
      return () => {
        unsubscribe();
        window.removeEventListener(PREFERRED_ACCOUNT_CHANGE, onChange);
      };
    },
    [key],
  );
  const id = useSyncExternalStore(
    subscribe,
    () => readPreferredHarnessAccount(key),
    () => null,
  );
  function setPreferredAccount(accountId: string | null) {
    if (!key) return false;
    try {
      if (accountId === null) localStorage.removeItem(key);
      else localStorage.setItem(key, accountId);
    } catch {
      return false;
    }
    window.dispatchEvent(new CustomEvent(PREFERRED_ACCOUNT_CHANGE, { detail: key }));
    return true;
  }
  return { id, setPreferredAccount };
}

/** Named host profiles only. Callers provide the implicit Default option. */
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
    const key = harnessAccountStorageKey("inventory", authority, hostId, harness);
    return subscribeHarnessAccountStorage(key, () => {
      if (sessionMetadataAuthority() !== authority) return;
      const query = { queryKey: accountKey(authority, hostId, harness), exact: true };
      void client.cancelQueries(query).then(() => client.invalidateQueries(query));
    });
  }, [authority, client, observeStorage, harness, hostId]);
  return useQuery({
    queryKey: accountKey(authority, hostId, harness),
    enabled: enabled && !!hostId && supportsHarnessAccounts(harness),
    subscribed,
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
        .map(({ id, name }) => ({ id, name }));
    },
  });
}

export function useHarnessAccountMutations(hostId: string, harness: HarnessAccountHarness) {
  const client = useQueryClient();
  const authority = sessionMetadataAuthority();
  const path = accountPath(hostId, harness);
  const queryKey = accountKey(authority, hostId, harness);
  const query = { queryKey, exact: true };
  function refreshAccounts() {
    if (sessionMetadataAuthority() !== authority) return;
    void client.invalidateQueries(query);
    const key = harnessAccountStorageKey("inventory", authority, hostId, harness);
    try {
      localStorage.setItem(key, randomUUID());
    } catch {
      // Other tabs still refetch when focused.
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
    onSuccess: async (account) => {
      await client.cancelQueries(query);
      client.setQueryData<HarnessAccount[]>(queryKey, (accounts) =>
        accounts ? [...accounts.filter(({ id }) => id !== account.id), account] : accounts,
      );
      refreshAccounts();
    },
  });
  const remove = useMutation({
    mutationFn: async (accountId: string) => {
      if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
      const response = await authenticatedFetch(`${path}/${encodeURIComponent(accountId)}`, {
        method: "DELETE",
      });
      if (!response.ok) throw await apiErrorFromResponse(response);
    },
    onSuccess: async (_, accountId) => {
      await client.cancelQueries(query);
      client.setQueryData<HarnessAccount[]>(queryKey, (accounts) =>
        accounts?.filter(({ id }) => id !== accountId),
      );
      refreshAccounts();
    },
  });
  return { create, remove, refreshAccounts };
}
