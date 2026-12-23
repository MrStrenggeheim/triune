// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useId, useRef, useState } from "react";
import {
  ChevronRightIcon,
  EllipsisIcon,
  PencilIcon,
  StarIcon,
  Trash2Icon,
  UnlinkIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ContentSkeleton } from "@/components/ui/loading";
import type {
  AccountChip,
  AccountGroup,
  AccountInventory,
  AccountRow,
  AccountMachine,
} from "@/hooks/useAccountOverview";
import { useHarnessAccountMutations, type HarnessAccountHarness } from "@/hooks/useHarnessAccounts";
import type { useHarnessIdentities } from "@/hooks/useHarnessIdentities";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isFeatureEnabled } from "@/lib/capabilities";
import { harnessReadinessOnHost } from "@/lib/harnessSetup";
import { Link } from "@/lib/routing";
import { cn } from "@/lib/utils";
import type { AccountDialog } from "./AccountManagementDialog";

interface Props {
  group: AccountGroup;
  directory: ReturnType<typeof useHarnessIdentities>;
  open: (inventory: AccountInventory, dialog: AccountDialog, trigger: HTMLButtonElement) => void;
}

function needsSetup(host: AccountMachine, harness: HarnessAccountHarness) {
  return (
    host.status === "online" &&
    ["binary-missing", "unconfigured", "version-too-low", "probe-failed"].includes(
      harnessReadinessOnHost(harness, host).reason,
    )
  );
}

export function canAddProfile(
  { host, error, loading }: AccountInventory,
  harness: HarnessAccountHarness,
) {
  return host.status === "online" && !needsSetup(host, harness) && !error && !loading;
}

export function HarnessAccountsSettings(props: Props) {
  const {
    group: { harness, rows, inventories },
  } = props;
  return (
    <>
      {inventories.map(({ host, loading, error, refresh }) => {
        if (host.status !== "online") return null;
        if (needsSetup(host, harness))
          return (
            <div key={host.host_id} className="flex items-center gap-2 text-muted-foreground">
              <span className="wrap-anywhere">{host.name}</span>
              <Button size="sm" variant="secondary" asChild>
                <Link
                  to={`/settings/harnesses/${harness}?host=${encodeURIComponent(host.host_id)}&tab=general`}
                >
                  Set up
                </Link>
              </Button>
            </div>
          );
        if (error)
          return (
            <p key={host.host_id} role="alert" className="wrap-anywhere">
              Couldn’t load profiles on {host.name}.{" "}
              <Button variant="link" onClick={() => void refresh()}>
                Retry
              </Button>
            </p>
          );
        return loading ? (
          <ContentSkeleton key={host.host_id} label="Loading profiles…" rows={1} />
        ) : null;
      })}
      {rows.length ? (
        <ul className="@container divide-y divide-border rounded-xl border border-border">
          {rows.map((row) => (
            <AccountLine key={row.key} {...props} row={row} />
          ))}
        </ul>
      ) : (
        !inventories.some(
          (item) => item.loading || item.error || needsSetup(item.host, harness),
        ) && <p className="text-muted-foreground">No accounts yet.</p>
      )}
    </>
  );
}

function AccountLine({ group, directory, open, row }: Props & { row: AccountRow }) {
  const { name, identity, machines } = row;
  const { harness } = group;
  const bound = machines.filter((item) => item.accountId !== undefined);
  const source = bound[0];
  const [expanded, setExpanded] = useState(false);
  const details = useId();
  const menu = useRef<HTMLButtonElement>(null);
  const opening = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const info = useServerInfo();
  if (!source) return null;
  const machine = source.accountId === null;
  const selected = identity?.preferred ?? false;
  const starLabel = `Preferred for new chats: ${name}`;
  const actions = `Actions for ${name}`;
  const labeled = identity && { ...identity, name };

  async function star() {
    setPending(true);
    setError("");
    try {
      if (identity) await directory.update(identity.id, { preferred: !identity.preferred });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t save preference.");
    } finally {
      setPending(false);
    }
  }

  function choose(item: AccountChip, dialog: AccountDialog) {
    if (!menu.current) return;
    opening.current = true;
    open(item, dialog, menu.current);
  }

  function chip(item: AccountChip, again = false) {
    const { host, account, accountId, signedIn } = item;
    const unlinked = accountId === undefined;
    const online = host.status === "online";
    if (
      unlinked &&
      (!canAddProfile(item, harness) || (!identity && source.host.status !== "online"))
    )
      return null;
    const setup = needsSetup(host, harness);
    const status = !online
      ? host.status === "offline"
        ? "Offline"
        : "Unavailable"
      : setup
        ? "Setup required"
        : unlinked
          ? "Not linked"
          : accountId !== null && !account && !item.loading && !item.error
            ? "Profile unavailable"
            : accountId === null && host.gateway_inference?.[harness]
              ? "Gateway configured"
              : signedIn === null
                ? "Sign-in unknown"
                : signedIn
                  ? "Signed in"
                  : "Not signed in";
    let next: AccountDialog | undefined;
    if (unlinked)
      next = labeled ? { kind: "link", identity: labeled } : { kind: "promote", source, name };
    else if (online && !setup) {
      if (
        accountId === null &&
        isFeatureEnabled(info, "harness_install") &&
        host.login_harnesses?.includes(harness === "codex-native" ? "codex" : "claude")
      ) {
        next = { kind: "machine-login", label: name, firstLogin: !identity && signedIn === false };
      } else if (account && canAddProfile(item, harness))
        next = { kind: "sign-in", account: { ...account, name } };
    }
    const verified = signedIn && online && !setup;
    const dialog = next;
    if (again)
      return dialog && verified ? (
        <Button
          variant="secondary"
          size="sm"
          className="h-auto min-h-8 max-w-full whitespace-normal"
          onClick={(event) => open(item, dialog, event.currentTarget)}
        >
          <span className="wrap-anywhere">Sign in again on {host.name}</span>
        </Button>
      ) : null;
    const chipClass =
      "max-w-full rounded-lg border border-border px-1.5 py-1 text-xs whitespace-normal wrap-anywhere";
    if (!verified && !dialog)
      return (
        <span key={host.host_id} className={chipClass}>
          {host.name} · {status}
        </span>
      );
    const action = verified ? "Details" : unlinked ? "Link" : "Sign in";
    const label = [host.name, status, action].join(" · ");
    return (
      <Button
        key={host.host_id}
        variant="ghost"
        size="sm"
        data-disclosure-trigger=""
        className={chipClass + " h-auto min-h-8 text-left"}
        aria-label={label}
        tooltip={label}
        aria-expanded={verified ? expanded : undefined}
        aria-controls={verified && expanded ? details : undefined}
        onClick={(event) => {
          if (verified) setExpanded(!expanded);
          else if (dialog) open(item, dialog, event.currentTarget);
        }}
      >
        <span
          aria-hidden
          className={cn(
            "size-2 shrink-0 rounded-full",
            verified
              ? "bg-success"
              : unlinked
                ? "border-[1.5px] border-muted-foreground"
                : "bg-muted-foreground",
          )}
        />
        <span className="min-w-0 wrap-anywhere">{host.name}</span>
        {!verified && <span className="shrink-0 font-medium whitespace-nowrap">{action}</span>}
      </Button>
    );
  }

  return (
    <li className="flex min-w-0 flex-col gap-1 px-2 py-1.5">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 @[34rem]:grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)_auto]">
        <Button
          variant="ghost"
          size="sm"
          data-disclosure-trigger=""
          aria-expanded={expanded}
          aria-controls={expanded ? details : undefined}
          aria-label={name}
          onClick={() => setExpanded(!expanded)}
          className="h-auto min-h-9 min-w-0 justify-start px-1 text-left whitespace-normal"
        >
          <ChevronRightIcon aria-hidden className={expanded ? "rotate-90" : ""} />
          <span className="min-w-0 wrap-anywhere">
            <span className="font-medium">{name}</span>
            {!identity && (
              <span className="block text-xs text-muted-foreground">
                {machine ? "Machine login" : "Local only"}
              </span>
            )}
          </span>
        </Button>
        <div className="col-span-2 row-start-2 flex min-w-0 flex-wrap items-center gap-1.5 pb-1 @[34rem]:col-span-1 @[34rem]:col-start-2 @[34rem]:row-start-1 @[34rem]:pb-0">
          {bound.map((item) => chip(item))}
          {machines.filter((item) => item.accountId === undefined).map((item) => chip(item))}
        </div>
        <div className="col-start-2 row-start-1 flex items-center @[34rem]:col-start-3">
          {(identity || canAddProfile(source, harness)) && (
            <Button
              variant="ghost"
              size="icon"
              aria-label={starLabel}
              tooltip={starLabel}
              aria-pressed={selected}
              disabled={pending}
              className={selected ? "text-foreground" : ""}
              onClick={(event) =>
                identity
                  ? void star()
                  : open(
                      source,
                      { kind: "promote", source, name, prefer: true },
                      event.currentTarget,
                    )
              }
            >
              <StarIcon fill={selected ? "currentColor" : "none"} aria-hidden />
            </Button>
          )}
          {(identity || source.host.status === "online") && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  ref={menu}
                  variant="ghost"
                  size="icon"
                  aria-label={actions}
                  tooltip={actions}
                >
                  <EllipsisIcon aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                side="bottom"
                className="max-w-[min(22rem,85vw)]"
                onCloseAutoFocus={(event) => {
                  if (opening.current) event.preventDefault();
                  opening.current = false;
                }}
              >
                {(labeled || machine) && (
                  <DropdownMenuItem
                    onSelect={() =>
                      choose(
                        source,
                        labeled ? { kind: "rename", identity: labeled } : { kind: "machine" },
                      )
                    }
                  >
                    <PencilIcon aria-hidden />
                    Rename
                  </DropdownMenuItem>
                )}
                {labeled &&
                  bound.map((item) => (
                    <DropdownMenuItem
                      key={item.host.host_id}
                      onSelect={() => choose(item, { kind: "unlink", identity: labeled })}
                    >
                      <UnlinkIcon aria-hidden />
                      <span className="wrap-anywhere">Unlink from {item.host.name}</span>
                    </DropdownMenuItem>
                  ))}
                {!identity && source.account && (
                  <DropdownMenuItem
                    onSelect={() =>
                      source.account &&
                      choose(source, { kind: "remove", account: { ...source.account, name } })
                    }
                  >
                    <Trash2Icon aria-hidden />
                    Remove
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {expanded && (
        <div id={details} className="flex flex-col gap-1 px-2 pb-2 text-sm text-muted-foreground">
          {bound.map((item) => (
            <div className="flex flex-wrap items-center gap-2" key={item.host.host_id}>
              <ProfileDetails item={item} harness={harness} />
              {chip(item, true)}
            </div>
          ))}
          {identity?.preferred && machines.some((item) => item.accountId === undefined) && (
            <p>Link this account on each machine where you want to use it for new chats.</p>
          )}
        </div>
      )}
    </li>
  );
}

function ProfileDetails({ item, harness }: { item: AccountChip; harness: HarnessAccountHarness }) {
  const { host, account, accountId } = item;
  const { check } = useHarnessAccountMutations(host.host_id, harness);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function verify(id: string) {
    setPending(true);
    setError("");
    try {
      await check(id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t check sign-in.");
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="wrap-anywhere">
        {host.name} · {accountId === null ? "Machine login" : (account?.name ?? "Local profile")} ·{" "}
        {host.status === "online" && (account || accountId === null)
          ? item.signedIn === null
            ? "Sign-in unknown"
            : item.signedIn
              ? "Signed in"
              : "Not signed in"
          : host.status}
      </span>
      {account && canAddProfile(item, harness) && (
        <Button
          variant="secondary"
          size="sm"
          loading={pending}
          disabled={pending}
          onClick={() => void verify(account.id)}
        >
          Check sign-in
        </Button>
      )}
      {error && (
        <span role="alert" className="text-destructive">
          {error}
        </span>
      )}
    </div>
  );
}
