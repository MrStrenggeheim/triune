import { useMemo, useState } from "react";
import { ArrowUpCircleIcon, PlusIcon, SettingsIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ContentSkeleton } from "@/components/ui/loading";
import { useHosts, useRemoveHost, useRenameHost, type Host } from "@/hooks/useHosts";
import { useIdentityReady, useViewerId } from "@/hooks/useViewerId";
import { resolveIdentity } from "@/lib/identity";
import { Link, useNavigate } from "@/lib/routing";
import { cn } from "@/lib/utils";
import { CliCommandBlock } from "@/shell/CliCommandBlock";
import { useSettingsRoute } from "@/shell/settingsNav";
import { BackButton } from "./HarnessCatalog";
import { HostConnectionDialog } from "./HostConnectionDialog";
import { useHarnessGalleryEntries } from "./SettingsHarnessesSection";

const HOSTS_PATH = "/settings/hosts";
const lastSeenFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const lastSeenDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "short" });

function HostStatus({ host, detail = false }: { host: Host; detail?: boolean }) {
  const online = host.status === "online";
  const lastSeen = !online && host.last_seen_at ? Date.parse(host.last_seen_at) : NaN;
  const format = detail ? lastSeenFormat : lastSeenDateFormat;
  const status = online ? "Online" : "Offline";
  const lastSeenLabel = Number.isFinite(lastSeen) ? (
    <>
      Last seen <time dateTime={host.last_seen_at ?? undefined}>{format.format(lastSeen)}</time>
    </>
  ) : null;

  if (!detail) {
    return (
      <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <HostStatusDot online={online} />
        <span className="min-w-0 truncate">
          {lastSeenLabel && <span className="sr-only">Offline </span>}
          {lastSeenLabel ?? status}
        </span>
      </span>
    );
  }

  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-2">
        <HostStatusDot online={online} />
        {status}
      </span>
      {lastSeenLabel && <span>{lastSeenLabel}</span>}
    </span>
  );
}

function HostStatusDot({ online }: { online: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-2 shrink-0 rounded-full",
        online ? "bg-success" : "border-[1.5px] border-muted-foreground",
      )}
    />
  );
}

export function SettingsHostsSection() {
  const { hostId } = useSettingsRoute();
  const viewerId = useViewerId();
  const identityReady = useIdentityReady();
  const hosts = useHosts({ refetchOnFocus: true, enabled: viewerId !== null });
  const [adding, setAdding] = useState(false);
  const owned = useMemo(
    () => hosts.data?.filter((item) => item.owner === viewerId && !item.sandbox_provider),
    [hosts.data, viewerId],
  );
  const host = owned?.find((item) => item.host_id === hostId);

  return (
    <div className="@container min-w-0">
      {hostId ? (
        <BackButton label="Hosts" to={HOSTS_PATH} componentId="settings.hosts.back" />
      ) : (
        <div className="mb-5 flex min-w-0 items-center gap-2">
          <h1 className="settings-page-title text-2xl font-semibold">Hosts</h1>
          <Button aria-haspopup="dialog" onClick={() => setAdding(true)}>
            <PlusIcon aria-hidden="true" />
            Add
          </Button>
          <HostConnectionDialog open={adding} onOpenChange={setAdding} />
        </div>
      )}
      {(hosts.isError || (identityReady && viewerId === null)) && (
        <p role="alert" className="mb-3 text-ui text-muted-foreground">
          Couldn’t load hosts.{" "}
          <Button
            variant="link"
            size="sm"
            onClick={() => void (viewerId === null ? resolveIdentity() : hosts.refetch())}
          >
            Retry
          </Button>
        </p>
      )}
      {hosts.isPending && (!identityReady || viewerId !== null) ? (
        <ContentSkeleton label="Loading hosts…" rows={2} />
      ) : hostId ? (
        host ? (
          <HostDetail key={host.host_id} host={host} />
        ) : (
          viewerId !== null &&
          !hosts.isError && <p className="text-ui text-muted-foreground">Host not found.</p>
        )
      ) : owned?.length ? (
        <HostList hosts={owned} />
      ) : (
        viewerId !== null &&
        !hosts.isError && <p className="text-ui text-muted-foreground">No hosts connected yet.</p>
      )}
    </div>
  );
}

function HostList({ hosts }: { hosts: Host[] }) {
  const { entries, catalog } = useHarnessGalleryEntries();
  return (
    <ul className="space-y-1">
      {hosts.map((host) => (
        <HostRow
          key={host.host_id}
          host={host}
          count={
            catalog.data && host.configured_harnesses
              ? entries.filter(({ harness }) => host.configured_harnesses?.[harness] === true)
                  .length
              : null
          }
        />
      ))}
    </ul>
  );
}

function HostRow({ host, count }: { host: Host; count: number | null }) {
  return (
    <li>
      <Link
        to={`${HOSTS_PATH}/${encodeURIComponent(host.host_id)}`}
        componentId="settings.hosts.open"
        className="focus-control flex min-h-11 items-center gap-3 rounded-lg px-2.5 py-2 text-ui hover:bg-[var(--workspace-control-hover)] active:bg-[var(--workspace-control-active)]"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{host.name}</span>
          <HostStatus host={host} />
        </span>
        {count !== null && (
          <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">
            {count} {count === 1 ? "harness" : "harnesses"}
          </span>
        )}
        <SettingsIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      </Link>
    </li>
  );
}

function HostDetail({ host }: { host: Host }) {
  const navigate = useNavigate();
  const rename = useRenameHost();
  const remove = useRemoveHost();
  const [draft, setDraft] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const offline = host.status === "offline";
  const name = draft?.trim();

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h1 className="settings-page-title min-w-0 text-2xl font-semibold wrap-anywhere">
            {host.name}
          </h1>
          {draft === null && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                rename.reset();
                setDraft(host.name);
              }}
            >
              Rename
            </Button>
          )}
        </div>
        {draft !== null && (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!name || name === host.name || rename.isPending) return;
              rename.mutate({ hostId: host.host_id, name }, { onSuccess: () => setDraft(null) });
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !rename.isPending) {
                event.stopPropagation();
                setDraft(null);
              }
            }}
          >
            <Input
              autoFocus
              aria-label="Name"
              maxLength={64}
              className="max-w-xs basis-48"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              disabled={rename.isPending}
            />
            <Button
              type="submit"
              size="sm"
              loading={rename.isPending}
              disabled={!name || name === host.name || rename.isPending}
            >
              Save
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={rename.isPending}
              onClick={() => setDraft(null)}
            >
              Cancel
            </Button>
            {rename.error && (
              <p role="alert" className="w-full text-ui text-destructive">
                {rename.error.message}
              </p>
            )}
          </form>
        )}
        <HostStatus host={host} detail />
      </div>

      {(host.os || host.arch || host.version) && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1 text-ui">
          {host.os && (
            <>
              <dt className="text-muted-foreground">OS</dt>
              <dd className="wrap-anywhere">{host.os}</dd>
            </>
          )}
          {host.arch && (
            <>
              <dt className="text-muted-foreground">Architecture</dt>
              <dd className="wrap-anywhere">{host.arch}</dd>
            </>
          )}
          {host.version && (
            <>
              <dt className="text-muted-foreground">Version</dt>
              <dd className="flex min-w-0 items-center gap-1 wrap-anywhere">
                <span className="min-w-0">{host.version}</span>
                <HostUpdateInstructions />
              </dd>
            </>
          )}
        </dl>
      )}

      <Dialog
        open={confirmRemoval}
        onOpenChange={(open) => {
          if (remove.isPending) return;
          if (open) remove.reset();
          setConfirmRemoval(open);
        }}
      >
        {offline ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" aria-haspopup="dialog" onClick={() => setReconnecting(true)}>
              Reconnect
            </Button>
            <DialogTrigger asChild>
              <Button size="sm" variant="ghost" className="text-destructive">
                Remove
              </Button>
            </DialogTrigger>
          </div>
        ) : (
          <div>
            <Button asChild size="sm" variant="ghost" className="-ml-2.5">
              <Link
                to={`/settings/harnesses?host=${encodeURIComponent(host.host_id)}`}
                componentId="settings.hosts.harnesses"
              >
                Harnesses
              </Link>
            </Button>
          </div>
        )}
        <DialogContent role="alertdialog" showCloseButton={!remove.isPending}>
          <DialogHeader>
            <DialogTitle className="wrap-anywhere">Remove {host.name}?</DialogTitle>
            <DialogDescription>
              Chats are kept but detached. This host ID cannot reconnect.
            </DialogDescription>
          </DialogHeader>
          {(remove.error || !offline) && (
            <p role="alert" className="text-ui text-destructive">
              {remove.error?.message ?? "This host is online."}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={remove.isPending}
              onClick={() => setConfirmRemoval(false)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              loading={remove.isPending}
              disabled={!offline || remove.isPending}
              onClick={() =>
                remove.mutate(host.host_id, {
                  onSuccess: () => navigate(HOSTS_PATH, { replace: true }),
                })
              }
            >
              Remove
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <HostConnectionDialog open={reconnecting} onOpenChange={setReconnecting} host={host} />
    </div>
  );
}

function HostUpdateInstructions() {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Update instructions"
          tooltip="Update instructions"
        >
          <ArrowUpCircleIcon aria-hidden="true" />
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Update instructions</DialogTitle>
          <DialogDescription>
            Run this on the host for instructions for its installation. Reconnect after updating.
          </DialogDescription>
        </DialogHeader>
        <CliCommandBlock command="triune upgrade --dry-run" testIdPrefix="host-update" />
      </DialogContent>
    </Dialog>
  );
}
