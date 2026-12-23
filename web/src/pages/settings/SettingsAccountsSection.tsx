// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useHarnessIdentities } from "@/hooks/useHarnessIdentities";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ContentSkeleton } from "@/components/ui/loading";
import { useHosts, type Host } from "@/hooks/useHosts";
import { useViewerId } from "@/hooks/useViewerId";
import { useSearchParams } from "@/lib/routing";
import {
  AccountChoice,
  HarnessAccountsSettings,
  canManageAccounts,
} from "./HarnessAccountsSettings";

export function SettingsAccountsSection() {
  const viewerId = useViewerId();
  const hosts = useHosts({ refetchOnFocus: true });
  const directory = useHarnessIdentities(viewerId !== null);
  if (hosts.isError)
    return (
      <p role="alert">
        Couldn’t load machines.{" "}
        <Button variant="link" onClick={() => void hosts.refetch()}>
          Retry
        </Button>
      </p>
    );
  if (directory.error)
    return (
      <p role="alert">
        Couldn’t load accounts.{" "}
        <Button variant="link" onClick={() => void directory.refresh()}>
          Retry
        </Button>
      </p>
    );
  if (!hosts.data || !viewerId || directory.loading)
    return <ContentSkeleton label="Loading accounts…" rows={2} />;
  const machines: AccountMachine[] = hosts.data.filter((host) => canManageAccounts(host, viewerId));
  // Retired links remain addressable only through the user's metadata.
  for (const identity of directory.identities) {
    for (const { host_id } of identity.profiles) {
      if (!machines.some((machine) => machine.host_id === host_id)) {
        machines.push({ host_id, name: host_id, status: "unavailable" });
      }
    }
  }
  if (!machines.length)
    return (
      <p className="text-ui text-muted-foreground">
        Connect a personal machine that supports account profiles.
      </p>
    );
  return <AccountTarget key={viewerId} hosts={machines} directory={directory} />;
}

export type AccountMachine = Host | { host_id: string; name: string; status: "unavailable" };

function AccountTarget({
  hosts,
  directory,
}: {
  hosts: AccountMachine[];
  directory: ReturnType<typeof useHarnessIdentities>;
}) {
  const [params, setParams] = useSearchParams();
  // Keep the original target through host reordering and connectivity changes.
  const [initialHost] = useState(
    () => (hosts.find((host) => host.status === "online") ?? hosts[0]).host_id,
  );
  const hostId = params.get("host") ?? initialHost;
  const host = hosts.find((machine) => machine.host_id === hostId);
  const harness = params.get("harness") === "claude-native" ? "claude-native" : "codex-native";
  return (
    <div className="flex min-w-0 flex-col gap-4 text-ui">
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        <AccountChoice
          label="Harness"
          value={harness}
          options={[
            { id: "codex-native", name: "Codex" },
            { id: "claude-native", name: "Claude" },
          ]}
          onSelect={(value) => setParams({ host: hostId, harness: value })}
        />
        <AccountChoice
          label="Machine"
          value={hostId}
          options={hosts.map((machine) => ({
            id: machine.host_id,
            name:
              machine.name +
              (machine.status === "online"
                ? ""
                : machine.status === "offline"
                  ? " · Offline"
                  : " · Unavailable"),
          }))}
          onSelect={(value) => setParams({ host: value, harness })}
        />
      </div>
      {host ? (
        <HarnessAccountsSettings
          key={JSON.stringify([host.host_id, harness])}
          directory={directory}
          host={host}
          harness={harness}
          hosts={hosts}
        />
      ) : (
        <p role="alert">Machine unavailable. Choose another machine.</p>
      )}
    </div>
  );
}
