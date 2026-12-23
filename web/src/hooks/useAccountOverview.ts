// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useMemo } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { hostSupportsHarnessAccounts } from "@/lib/harnessAccountBinding";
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
  type HarnessIdentityProfile,
} from "./useHarnessIdentities";
import { useHosts, type Host } from "./useHosts";
import { useViewerId } from "./useViewerId";

const harnesses = ["codex-native", "claude-native"] as const;

export type AccountMachine = Host | { host_id: string; name: string; status: "unavailable" };

export interface AccountInventory {
  host: AccountMachine;
  accounts: HarnessAccount[];
  loading: boolean;
  error: string | null;
  refresh: (cancelRefetch?: boolean) => Promise<void>;
}

export interface AccountChip extends AccountInventory {
  // A null link selects the machine login. Only undefined means no link.
  accountId: string | null | undefined;
  account: HarnessAccount | null;
  signedIn: boolean | null;
}

export interface AccountRow {
  key: string;
  name: string;
  identity: HarnessIdentity | null;
  machines: AccountChip[];
}

export interface AccountGroup {
  harness: HarnessAccountHarness;
  inventories: AccountInventory[];
  rows: AccountRow[];
}

export function distinctHostNames(hosts: readonly Host[]): Host[] {
  const labels = disambiguateAccountNames(
    hosts.map(({ host_id, name }) => ({ id: host_id, name })),
  );
  return hosts.map((host, index) => ({ ...host, name: labels[index].name }));
}

function machineSignIn(host: AccountMachine, harness: HarnessAccountHarness) {
  if (host.status !== "online" || host.gateway_inference?.[harness]) return null;
  const { reason } = harnessReadinessOnHost(harness, host);
  return reason === "ready" ? true : reason === "needs-auth" ? false : null;
}

function accountRows(
  harness: HarnessAccountHarness,
  inventories: AccountInventory[],
  identities: HarnessIdentity[],
): AccountRow[] {
  function chips(profiles: HarnessIdentityProfile[]): AccountChip[] {
    return inventories.map((inventory) => {
      const { host, accounts } = inventory;
      const accountId = profiles.find((profile) => profile.host_id === host.host_id)?.account_id;
      const account = accounts.find(({ id }) => id === accountId) ?? null;
      const signedIn =
        accountId === null ? machineSignIn(host, harness) : (account?.signed_in ?? null);
      return { ...inventory, accountId, account, signedIn };
    });
  }

  const display = disambiguateAccountNames(identities);
  const rows: AccountRow[] = identities.map((identity, index) => ({
    key: JSON.stringify([harness, identity.id]),
    name: display[index].name,
    identity,
    machines: chips(identity.profiles),
  }));
  for (const { host, accounts } of inventories) {
    if (host.status === "unavailable") continue;
    const host_id = host.host_id;
    const linked = new Set(
      identities.map(
        ({ profiles }) => profiles.find((profile) => profile.host_id === host_id)?.account_id,
      ),
    );
    const local: { id: string | null; name: string }[] = accounts.filter(
      ({ id }) => !linked.has(id),
    );
    if (!linked.has(null) && machineSignIn(host, harness) !== null) {
      local.unshift({ id: null, name: machineAccountName(harness) });
    }
    for (const { id, name } of disambiguateAccountNames(local)) {
      rows.push({
        key: JSON.stringify([harness, host_id, id]),
        name,
        identity: null,
        machines: chips([{ host_id, account_id: id }]),
      });
    }
  }
  const labels = rows.map(({ name }) => name.trim().toLowerCase());
  return rows.map((row, index) => {
    const label = labels[index];
    if (row.identity || labels.indexOf(label) === labels.lastIndexOf(label)) return row;
    const source = row.machines.find((chip) => chip.accountId !== undefined)!;
    return { ...row, name: `${row.name} · ${source.host.name}` };
  });
}

export function useAccountOverview() {
  const viewerId = useViewerId();
  const authority = sessionMetadataAuthority();
  const client = useQueryClient();
  const hosts = useHosts({ enabled: viewerId !== null, refetchOnFocus: true });
  const directory = useHarnessIdentities(viewerId !== null);
  const personal = useMemo(
    () =>
      (hosts.data ?? []).filter((host) =>
        host.status === "online"
          ? hostSupportsHarnessAccounts(host, viewerId)
          : viewerId !== null && host.owner === viewerId && !host.sandbox_provider,
      ),
    [hosts.data, viewerId],
  );

  useEffect(() => {
    const subscriptions = personal
      .filter((host) => host.status === "online")
      .flatMap((host) =>
        harnesses.map((harness) =>
          observeHarnessAccounts(client, authority, host.host_id, harness),
        ),
      );
    return () => subscriptions.forEach((unsubscribe) => unsubscribe());
  }, [authority, client, personal]);

  const machines: AccountMachine[] = distinctHostNames(personal);
  for (const { profiles } of directory.identities) {
    for (const { host_id } of profiles) {
      if (!machines.some((host) => host.host_id === host_id)) {
        machines.push({ host_id, name: host_id, status: "unavailable" });
      }
    }
  }

  const queries = useQueries({
    queries: harnesses.flatMap((harness) =>
      machines.map((host) => ({
        ...harnessAccountsQueryOptions(authority, host.host_id, harness),
        enabled: host.status === "online",
        retry: false,
      })),
    ),
  });
  const groups = harnesses.map((harness, index): AccountGroup => {
    const inventories = machines.map((host, offset): AccountInventory => {
      const query = queries[index * machines.length + offset];
      const online = host.status === "online";
      // Keep local names during outages, but never present cached sign-in as live.
      const accounts = host.status === "unavailable" ? [] : (query.data ?? []);
      return {
        host,
        accounts:
          online && query.isSuccess ? accounts : accounts.map(({ id, name }) => ({ id, name })),
        loading: online && query.isPending,
        error: online ? (query.error?.message ?? null) : null,
        refresh: async (cancelRefetch = true) => {
          if (online && authority === sessionMetadataAuthority()) {
            await client.refetchQueries(
              {
                queryKey: harnessAccountsQueryOptions(authority, host.host_id, harness).queryKey,
                exact: true,
                type: "active",
              },
              { cancelRefetch },
            );
          }
        },
      };
    });
    const identities = directory.identities.filter((identity) => identity.harness === harness);
    return { harness, inventories, rows: accountRows(harness, inventories, identities) };
  });
  return {
    viewerId,
    directory,
    machines,
    groups,
    loading: viewerId === null || hosts.isPending || directory.loading,
    refreshing:
      hosts.isFetching || directory.refreshing || queries.some((query) => query.isFetching),
    error: hosts.error?.message ?? directory.error,
    refresh: async () => {
      if (viewerId === null || authority !== sessionMetadataAuthority()) return;
      await Promise.all([
        hosts.refetch({ cancelRefetch: false }),
        directory.refresh(),
        ...groups.flatMap(({ inventories }) =>
          inventories.map((inventory) => inventory.refresh(false)),
        ),
      ]);
    },
  };
}
