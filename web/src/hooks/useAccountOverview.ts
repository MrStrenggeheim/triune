// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { checkClaudeMachineLogin, hostSupportsHarnessAccounts } from "@/lib/harnessAccountBinding";
import { harnessReadinessOnHost } from "@/lib/harnessSetup";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import {
  harnessAccountsQueryOptions,
  observeHarnessAccounts,
  type HarnessAccount,
  type HarnessAccountHarness,
} from "./useHarnessAccounts";
import {
  disambiguateAccountNames,
  machineAccountName,
  useHarnessIdentities,
  type HarnessIdentity,
} from "./useHarnessIdentities";
import { useHosts, useRefreshHarnesses, type Host } from "./useHosts";
import { useViewerId } from "./useViewerId";

export type AccountMachine = Host | { host_id: string; name: string; status: "unavailable" };

export interface AccountInventory {
  host: AccountMachine;
  accounts: HarnessAccount[];
  loading: boolean;
  error: string | null;
  refresh: (cancelRefetch?: boolean) => Promise<void>;
  checkSignIn: (
    accountId: string | null,
    checkProfile: (id: string) => Promise<void>,
  ) => Promise<void>;
  // Undefined means no local machine login to show. Null means the check is inconclusive.
  machineSignedIn: boolean | null | undefined;
}

export interface LocalAccount extends AccountInventory {
  // Null selects the machine login.
  accountId: string | null;
  account: HarnessAccount | null;
  signedIn: boolean | null;
}

export interface AccountRow {
  key: string;
  name: string;
  identity: HarnessIdentity | null;
  source: LocalAccount;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Label same-name machines apart and keep their order stable across status changes. */
export function distinctHosts(hosts: readonly Host[]): Host[] {
  const labels = disambiguateAccountNames(
    hosts.map(({ host_id, name }) => ({ id: host_id, name })),
  );
  return hosts
    .map((host, index) => ({ ...host, name: labels[index].name }))
    .sort((a, b) => collator.compare(a.name, b.name) || collator.compare(a.host_id, b.host_id));
}

function machineSignIn(host: AccountMachine, harness: HarnessAccountHarness) {
  if (host.status !== "online" || host.gateway_inference?.[harness]) return undefined;
  const { reason } = harnessReadinessOnHost(harness, host);
  if (reason === "ready") return true;
  if (reason === "needs-auth") return false;
  const slug = harness === "codex-native" ? "codex" : "claude";
  if (reason === "auth-probe-failed") return null;
  if (
    host.login_harnesses?.includes(slug) &&
    ["readiness-unknown", "readiness-error"].includes(reason)
  )
    return null;
  return undefined;
}

function accountRows(
  harness: HarnessAccountHarness,
  inventory: AccountInventory,
  identities: HarnessIdentity[],
): AccountRow[] {
  const { host, accounts, machineSignedIn } = inventory;
  function source(accountId: string | null): LocalAccount {
    const account = accounts.find(({ id }) => id === accountId) ?? null;
    const signedIn = (accountId === null ? machineSignedIn : account?.signed_in) ?? null;
    return { ...inventory, accountId, account, signedIn };
  }

  const linked = identities.flatMap((identity) => {
    const profile = identity.profiles.find(({ host_id }) => host_id === host.host_id);
    return profile ? [{ identity, accountId: profile.account_id }] : [];
  });
  const names = disambiguateAccountNames(linked.map(({ identity }) => identity));
  const rows: AccountRow[] = linked.map(({ identity, accountId }, index) => ({
    key: identity.id,
    name: names[index].name,
    identity,
    source: source(accountId),
  }));
  if (host.status === "unavailable") return rows;
  const local: { id: string | null; name: string }[] = accounts.filter(
    ({ id }) => !linked.some(({ accountId }) => accountId === id),
  );
  if (machineSignedIn !== undefined && !linked.some(({ accountId }) => accountId === null)) {
    local.unshift({ id: null, name: machineAccountName(harness) });
  }
  // A linked account keeps its name. A local profile that shares it gets a suffix.
  for (const { id, name } of disambiguateAccountNames([...names, ...local]).slice(names.length)) {
    rows.push({ key: `local:${id}`, name, identity: null, source: source(id) });
  }
  return rows;
}

/** One harness's accounts on one machine. */
export function useAccountOverview(harness: HarnessAccountHarness, hostId: string) {
  const viewerId = useViewerId();
  const authority = sessionMetadataAuthority();
  const client = useQueryClient();
  const hosts = useHosts({ enabled: viewerId !== null, refetchOnFocus: true });
  const directory = useHarnessIdentities(viewerId !== null);
  const { mutateAsync: refreshHarnesses } = useRefreshHarnesses();
  // A failed check can be followed by a list response with the old positive status.
  const [unverified, setUnverified] = useState(new Set<string>());
  const found = useMemo(
    () => distinctHosts(hosts.data ?? []).find((host) => host.host_id === hostId),
    [hosts.data, hostId],
  );
  const supported =
    found?.status === "online"
      ? hostSupportsHarnessAccounts(found, viewerId)
      : viewerId !== null && found?.owner === viewerId && !found.sandbox_provider;
  const host: AccountMachine =
    found && supported
      ? found
      : { host_id: hostId, name: found?.name ?? hostId, status: "unavailable" };
  const online = host.status === "online";
  const accountsQuery = harnessAccountsQueryOptions(authority, hostId, harness);
  const query = useQuery({ ...accountsQuery, enabled: online, retry: false });
  useEffect(() => {
    if (!online) return;
    return observeHarnessAccounts(client, authority, hostId, harness);
  }, [authority, client, harness, hostId, online]);
  const machine = machineSignIn(host, harness);
  // Host summaries can outlive a login. Recheck while Accounts is visible and on focus.
  const check = useQuery({
    queryKey: ["machine-sign-in", authority, hostId, harness, viewerId, machine],
    // Codex only has a full host refresh. Reserve it for explicit checks and login.
    enabled: harness === "claude-native" && machine !== undefined,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    refetchInterval: 5 * 60_000,
    queryFn: async ({ signal }) => {
      if (authority !== sessionMetadataAuthority()) throw new Error("Identity changed.");
      if (harness === "claude-native") return checkClaudeMachineLogin(hostId, signal);
      const result = await refreshHarnesses(hostId);
      const status = result.configured_harnesses[harness];
      if (status === "needs-auth") return false;
      if (status === true && !result.gateway_inference?.[harness]) return true;
      throw new Error(`Couldn’t verify sign-in on ${host.name}.`);
    },
  });
  // Keep local names during outages, but never present cached sign-in as live.
  const accounts = host.status === "unavailable" ? [] : (query.data ?? []);
  const key = (id: string) => JSON.stringify([authority, viewerId, hostId, harness, id]);
  const inventory: AccountInventory = {
    host,
    machineSignedIn:
      machine === undefined
        ? undefined
        : check.isError || check.isFetching
          ? null
          : harness === "codex-native"
            ? machine
            : (check.data ?? null),
    accounts:
      online && query.isSuccess
        ? accounts.map((account) =>
            account.signed_in && unverified.has(key(account.id))
              ? { ...account, signed_in: null }
              : account,
          )
        : accounts.map(({ id, name }) => ({ id, name })),
    checkSignIn: async (accountId, checkProfile) => {
      if (!online || authority !== sessionMetadataAuthority())
        throw new Error("Machine unavailable.");
      if (accountId === null) {
        const result = await check.refetch({ throwOnError: true });
        if (result.data === false)
          throw new Error(`Not signed in on ${host.name}. Sign in to continue.`);
        if (result.data !== true) throw new Error(`Couldn’t verify sign-in on ${host.name}.`);
        return;
      }
      const target = key(accountId);
      setUnverified((previous) => new Set(previous).add(target));
      await checkProfile(accountId);
      setUnverified((previous) => {
        const next = new Set(previous);
        next.delete(target);
        return next;
      });
    },
    loading: online && query.isPending,
    error: online ? (query.error?.message ?? null) : null,
    refresh: async (cancelRefetch = true) => {
      if (online && authority === sessionMetadataAuthority()) {
        await client.refetchQueries(
          { queryKey: accountsQuery.queryKey, exact: true, type: "active" },
          { cancelRefetch },
        );
      }
    },
  };
  const identities = directory.identities.filter((identity) => identity.harness === harness);
  return {
    viewerId,
    harness,
    directory,
    inventory,
    supported,
    rows: accountRows(harness, inventory, identities),
    // New chats on this machine cannot use a preferred account without a local link.
    preferredElsewhere: identities.find(
      ({ preferred, profiles }) =>
        preferred && !profiles.some((profile) => profile.host_id === hostId),
    ),
    loading: viewerId === null || hosts.isPending || directory.loading,
    refreshing: hosts.isFetching || directory.refreshing || query.isFetching || check.isFetching,
    error: hosts.error?.message ?? directory.error,
    refresh: async () => {
      if (viewerId === null || authority !== sessionMetadataAuthority()) return;
      await Promise.all([
        hosts.refetch({ cancelRefetch: false }),
        directory.refresh(),
        ...(check.isEnabled ? [check.refetch({ cancelRefetch: false })] : []),
        inventory.refresh(false),
      ]);
    },
  };
}
