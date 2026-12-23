// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { HarnessAccount, HarnessAccountHarness } from "./useHarnessAccounts";
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse, sessionMetadataAuthority } from "@/lib/sessionsApi";

export interface HarnessIdentityProfile {
  host_id: string;
  account_id: string | null;
}

export interface HarnessIdentity {
  id: string;
  name: string;
  harness: HarnessAccountHarness;
  preferred: boolean;
  profiles: HarnessIdentityProfile[];
}

export function machineAccountName(harness: string | null | undefined) {
  return harness === "claude-native" ? "Claude Personal" : "Codex Personal";
}

export function machineAccountLabel(
  identities: HarnessIdentity[],
  hostId: string | null | undefined,
  harness: string | null | undefined,
) {
  return (
    identities.find(
      (item) =>
        item.harness === harness &&
        item.profiles.some((profile) => profile.host_id === hostId && profile.account_id === null),
    )?.name ?? machineAccountName(harness)
  );
}

export function disambiguateAccountNames<T extends { id: string | null; name: string }>(
  items: T[],
): T[] {
  const names = items.map(({ name }) => name.trim().toLowerCase());
  return items.map((item, index) => {
    const name = names[index];
    if (names.indexOf(name) === names.lastIndexOf(name)) return item;
    const id = item.id;
    if (id === null) return { ...item, name: `${item.name} · machine` };
    let length = 6;
    while (
      length < id.length &&
      items.some(
        (other, i) => i !== index && names[i] === name && other.id?.startsWith(id.slice(0, length)),
      )
    )
      length++;
    return { ...item, name: `${item.name} · ${id.slice(0, length)}` };
  });
}

export function labeledHarnessAccounts(
  accounts: HarnessAccount[],
  identities: HarnessIdentity[],
  hostId: string | null | undefined,
  harness: string | null | undefined,
) {
  const labeled = accounts.map((account) => {
    const identity = identities.find(
      (item) =>
        item.harness === harness &&
        item.profiles.some(
          (profile) => profile.host_id === hostId && profile.account_id === account.id,
        ),
    );
    return identity ? { ...account, name: identity.name } : account;
  });
  const [machine, ...profiles] = disambiguateAccountNames([
    { id: null, name: machineAccountLabel(identities, hostId, harness) },
    ...labeled,
  ]);
  return {
    machineName: machine.name,
    namedAccounts: profiles.filter((profile): profile is HarnessAccount => profile.id !== null),
  };
}

const path = "/v1/harness-identities";

export function useHarnessIdentities(enabled = true) {
  const authority = sessionMetadataAuthority();
  const client = useQueryClient();
  const queryKey = ["harness-identities", authority];
  async function request(url: string, init: RequestInit) {
    if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
    const response = await authenticatedFetch(url, { cache: "no-store", ...init });
    if (!response.ok) throw await apiErrorFromResponse(response);
    const { identities } = (await response.json()) as { identities: HarnessIdentity[] };
    if (sessionMetadataAuthority() !== authority) throw new Error("Identity changed.");
    if (!Array.isArray(identities)) throw new Error("Invalid account list.");
    return identities;
  }
  const query = useQuery({
    queryKey,
    enabled,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
    queryFn: ({ signal }) => request(path, { signal }),
  });
  const mutation = useMutation({
    scope: { id: JSON.stringify(queryKey) },
    mutationFn: ({ url, method, body }: { url: string; method: string; body?: object }) =>
      request(url, {
        method,
        ...(body && {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      }),
    onSuccess: async (identities) => {
      await client.cancelQueries({ queryKey, exact: true });
      if (sessionMetadataAuthority() === authority) client.setQueryData(queryKey, identities);
    },
  });
  async function save(url: string, method: string, body?: object) {
    await mutation.mutateAsync({ url, method, body });
  }
  const itemPath = (id: string) => path + "/" + encodeURIComponent(id);
  return {
    identities: query.data ?? [],
    loading: enabled && query.isPending,
    refreshing: enabled && query.fetchStatus !== "idle",
    error: query.error?.message ?? null,
    refresh: async () => {
      await query.refetch();
    },
    create: (body: HarnessIdentityProfile & Pick<HarnessIdentity, "name" | "harness">) =>
      save(path, "POST", body),
    link: (id: string, profile: HarnessIdentityProfile) =>
      save(itemPath(id) + "/profiles", "POST", profile),
    update: (id: string, changes: Partial<Pick<HarnessIdentity, "name" | "preferred">>) =>
      save(itemPath(id), "PATCH", changes),
    unlink: (id: string, hostId: string) =>
      save(itemPath(id) + "/profiles/" + encodeURIComponent(hostId), "DELETE"),
  };
}
