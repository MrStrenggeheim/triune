// Modified for Triune.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { fetchHosts, type Host } from "@/hooks/useHosts";
import { useViewerId } from "@/hooks/useViewerId";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { getCliServerUrl } from "@/lib/host";
import { Link } from "@/lib/routing";
import { quoteShellArgument } from "@/lib/shell";
import { CliCommandBlock } from "@/shell/CliCommandBlock";
import { ConnectMachineCommand } from "@/shell/ConnectHostInstructions";

const INSTALLER_URL = "https://raw.githubusercontent.com/MrStrenggeheim/triune/main/scripts";
// Match the installer's uv fallback paths without relying on a shell restart.
const INSTALL_AND_CONNECT_SCRIPT = [
  'curl -fsSL "$1" | sh',
  'PATH="$PATH:$HOME/.local/bin:$HOME/.cargo/bin"',
  "bin=$(uv tool dir --bin)",
  'PATH="$bin:$PATH" exec "$bin/triune" host --server "$2"',
].join("; ");

interface Discovery {
  connected?: Host;
  alreadyOnline?: boolean;
  ambiguous?: boolean;
}

function HostConnectionAttempt({
  viewerId,
  host,
  close,
}: {
  viewerId: string;
  host?: Host;
  close: () => void;
}) {
  const attemptId = useId();
  const client = useQueryClient();
  const info = useServerInfo();
  const baseline = useRef<Set<string> | null>(null);
  const seenOnline = useRef(new Set<string>());
  const previousCandidate = useRef<string | undefined>(undefined);
  const targetWasOffline = useRef(false);
  const discovery = useQuery({
    queryKey: ["host-connection", attemptId, viewerId, host?.host_id],
    queryFn: async (): Promise<Discovery> => {
      const hosts = (await fetchHosts(false)).filter((row) => row.owner === viewerId);
      if (host) {
        const target = hosts.find((row) => row.host_id === host.host_id);
        if (target?.status !== "online") {
          targetWasOffline.current = true;
          return {};
        }
        return { connected: target, alreadyOnline: !targetWasOffline.current };
      }

      // Take the baseline from the server before displaying the command.
      const existing = baseline.current;
      if (existing === null) {
        baseline.current = new Set(hosts.map((row) => row.host_id));
        return {};
      }
      const candidates = hosts.filter(
        (row) => row.status === "online" && !existing.has(row.host_id),
      );
      for (const candidate of candidates) seenOnline.current.add(candidate.host_id);
      if (seenOnline.current.size > 1) return { ambiguous: true };

      // Confirm on a second read so closely spaced connections can both appear.
      const candidate = candidates[0];
      const connected = candidate?.host_id === previousCandidate.current ? candidate : undefined;
      previousCandidate.current = candidate?.host_id;
      return { connected };
    },
    refetchInterval: 2_000,
    refetchOnWindowFocus: "always",
    staleTime: 0,
    retry: false,
    gcTime: 0,
  });
  const connected = discovery.isError ? undefined : discovery.data?.connected;
  const connectedId = connected?.host_id;
  const ambiguous = discovery.data?.ambiguous;
  useEffect(() => {
    if (connectedId || ambiguous) void client.invalidateQueries({ queryKey: ["hosts"] });
  }, [ambiguous, client, connectedId]);

  const installer =
    info !== "loading" && info.databricks_features ? "install_oss.sh" : "install.sh";
  const serverUrl = getCliServerUrl();
  const installCommand = `bash -eo pipefail -c ${quoteShellArgument(INSTALL_AND_CONNECT_SCRIPT)} bash ${INSTALLER_URL}/${installer} ${quoteShellArgument(serverUrl)}`;
  const status = discovery.isError
    ? "Couldn’t check hosts. Retrying…"
    : connected
      ? `${connected.name} ${discovery.data?.alreadyOnline ? "is already online." : "connected."}`
      : ambiguous
        ? "Multiple hosts connected. Choose one from Hosts."
        : discovery.data
          ? "Waiting for connection…"
          : "Checking hosts…";

  return (
    <>
      {discovery.data && (
        <>
          <ConnectMachineCommand serverUrl={serverUrl} />
          {!host && (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground">
                Install and connect
              </summary>
              <div className="mt-2">
                <CliCommandBlock command={installCommand} testIdPrefix="install-host" />
              </div>
            </details>
          )}
        </>
      )}
      <p className="wrap-anywhere text-sm text-muted-foreground" role="status">
        {status}
      </p>
      {connected && (
        <div className="flex justify-end">
          <Button asChild>
            <Link
              to={`/settings/harnesses?host=${encodeURIComponent(connected.host_id)}`}
              onClick={close}
            >
              Open Harnesses
            </Link>
          </Button>
        </div>
      )}
    </>
  );
}

export function HostConnectionDialog({
  open,
  onOpenChange,
  host,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  host?: Host;
}) {
  const viewerId = useViewerId();
  const returnFocus = useRef<HTMLElement | null>(null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
        data-testid="host-connection-dialog"
        onOpenAutoFocus={(event) => {
          const active = (event.currentTarget as HTMLElement).ownerDocument.activeElement;
          returnFocus.current = active instanceof HTMLElement ? active : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus.current?.focus({ preventScroll: true });
        }}
      >
        <DialogHeader>
          <DialogTitle>{host ? "Reconnect host" : "Connect a host"}</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {host
              ? `Run on ${host.name} using its existing Triune installation.`
              : "Run on the machine you want to connect and keep the terminal open. Use WSL2 on Windows."}
          </DialogDescription>
        </DialogHeader>
        {open &&
          (viewerId ? (
            <HostConnectionAttempt
              key={JSON.stringify([viewerId, host?.host_id])}
              viewerId={viewerId}
              host={host}
              close={() => onOpenChange(false)}
            />
          ) : (
            <p className="text-sm text-muted-foreground" role="status">
              Checking hosts…
            </p>
          ))}
      </DialogContent>
    </Dialog>
  );
}
