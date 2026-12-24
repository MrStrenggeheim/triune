// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { Fragment, useRef, useState, type FocusEventHandler } from "react";
import {
  BadgeCheckIcon,
  CheckIcon,
  CircleHelpIcon,
  LogInIcon,
  LogOutIcon,
  EllipsisIcon,
  PencilIcon,
  StarIcon,
  Trash2Icon,
  UnlinkIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ButtonTooltip } from "@/components/ui/tooltip";
import { ContentSkeleton } from "@/components/ui/loading";
import type {
  AccountChip,
  AccountGroup,
  AccountInventory,
  AccountRow,
  AccountMachine,
} from "@/hooks/useAccountOverview";
import { useHarnessAccountMutations, type HarnessAccountHarness } from "@/hooks/useHarnessAccounts";
import { labeledHarnessAccounts, type useHarnessIdentities } from "@/hooks/useHarnessIdentities";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isFeatureEnabled } from "@/lib/capabilities";
import { harnessReadinessOnHost } from "@/lib/harnessSetup";
import { Link } from "@/lib/routing";
import type { AccountDialog } from "./AccountManagementDialog";

interface Props {
  group: AccountGroup;
  onChipFocus: FocusEventHandler<HTMLElement>;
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

function AccountLine({ group, directory, open, row, onChipFocus }: Props & { row: AccountRow }) {
  const { identity, machines } = row;
  const { harness } = group;
  const bound = machines.filter((item) => item.accountId !== undefined);
  const source = bound[0];
  const [checking, setChecking] = useState<AccountChip | null>(null);
  const menu = useRef<HTMLButtonElement>(null);
  const opening = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const info = useServerInfo();
  if (!source) return null;
  const hostSuffix = " · " + source.host.name;
  function displayName() {
    if (identity || row.name === source.account?.name || !row.name.endsWith(hostSuffix))
      return row.name;
    const shortName = row.name.slice(0, -hostSuffix.length);
    // A linked account on the same machine can share the local profile's name.
    const labels = labeledHarnessAccounts(
      source.accounts,
      directory.identities,
      source.host.host_id,
      harness,
    );
    return source.accountId === null
      ? labels.machineName
      : (labels.namedAccounts.find((account) => account.id === source.accountId)?.name ??
          shortName);
  }
  const name = displayName();
  const multiple = bound.length > 1;
  const selected = identity?.preferred ?? false;
  const starLabel = `Preferred for new chats: ${row.name}`;
  const actions = `Actions for ${row.name}`;
  const labeled = identity && { ...identity, name };
  const canCheck = (item: AccountChip) =>
    item.accountId === null
      ? item.machineSignedIn !== undefined
      : !!item.account && canAddProfile(item, harness);
  const manageable = identity || canCheck(source);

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
    setError("");
    opening.current = true;
    open(item, dialog, menu.current);
  }

  async function verify(item: AccountChip, check: (id: string) => Promise<void>) {
    if (item.accountId === undefined || checking || !canCheck(item)) return;
    setChecking(item);
    setError("");
    try {
      await item.checkSignIn(item.accountId, check);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "Couldn’t check sign-in.";
      setError(multiple ? item.host.name + ": " + message : message);
    } finally {
      setChecking(null);
    }
  }

  function signIn(item: AccountChip): AccountDialog | undefined {
    const { host, account, accountId, signedIn } = item;
    if (host.status !== "online" || !canCheck(item)) return;
    if (
      accountId === null &&
      isFeatureEnabled(info, "harness_install") &&
      host.login_harnesses?.includes(harness === "codex-native" ? "codex" : "claude")
    ) {
      return { kind: "machine-login", label: name, firstLogin: !identity && signedIn === false };
    }
    if (account) return { kind: "sign-in", account: { ...account, name } };
    return undefined;
  }

  function chip(item: AccountChip) {
    const { host, account, accountId, signedIn } = item;
    const unlinked = accountId === undefined;
    const online = host.status === "online";
    if (
      unlinked &&
      (!canAddProfile(item, harness) || (!identity && !canAddProfile(source, harness)))
    )
      return null;
    const setup = needsSetup(host, harness) && !canCheck(item);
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
    const verified = signedIn && online && !setup;
    const dialog: AccountDialog | undefined = unlinked
      ? labeled
        ? { kind: "link", identity: labeled }
        : { kind: "promote", source }
      : verified
        ? undefined
        : signIn(item);
    const label = host.name + " · " + status;
    if (!dialog)
      return (
        <ButtonTooltip key={host.host_id} enabled={!!verified} label={label}>
          <Badge
            data-account-host={host.host_id}
            onFocus={onChipFocus}
            variant="secondary"
            tabIndex={verified ? 0 : -1}
            role="group"
            aria-label={label}
            className="h-auto max-w-full rounded-lg py-1 text-xs font-normal whitespace-normal focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="min-w-0 wrap-anywhere">{verified ? host.name : label}</span>
            {verified && <CheckIcon aria-hidden />}
          </Badge>
        </ButtonTooltip>
      );
    const action = unlinked ? "Link" : "Sign in";
    return (
      <Button
        key={host.host_id}
        data-account-host={host.host_id}
        onFocus={onChipFocus}
        variant="ghost"
        size="sm"
        className="h-auto min-h-8 max-w-full rounded-lg border border-border px-1.5 py-1 text-left text-xs whitespace-normal"
        aria-label={label + " · " + action}
        tooltip={label + " · " + action}
        disabled={checking?.host.host_id === host.host_id}
        onClick={(event) => {
          setError("");
          open(item, dialog, event.currentTarget);
        }}
      >
        {unlinked ? (
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-full border-[1.5px] border-muted-foreground"
          />
        ) : signedIn === null ? (
          <CircleHelpIcon aria-hidden className="size-3 text-muted-foreground" />
        ) : (
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground" />
        )}
        <span className="min-w-0 font-normal wrap-anywhere">{host.name}</span>
        <span className="shrink-0 whitespace-nowrap">{action}</span>
      </Button>
    );
  }

  return (
    <li
      data-account-row=""
      aria-label={row.name}
      className="flex min-w-0 flex-col gap-1 px-2 py-1.5"
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 @[34rem]:grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)_auto]">
        <span className="min-w-0 px-1 font-medium wrap-anywhere">{name}</span>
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
                  : open(source, { kind: "promote", source, prefer: true }, event.currentTarget)
              }
            >
              <StarIcon fill={selected ? "currentColor" : "none"} aria-hidden />
            </Button>
          )}
          {manageable && (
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
                <DropdownMenuItem
                  disabled={!identity && !canAddProfile(source, harness)}
                  onSelect={() =>
                    choose(
                      source,
                      labeled
                        ? { kind: "rename", identity: labeled }
                        : { kind: "rename-local", source },
                    )
                  }
                >
                  <PencilIcon aria-hidden />
                  Rename
                </DropdownMenuItem>
                {bound.map((item) => {
                  const { accountId } = item;
                  const dialog =
                    item.signedIn || (item.accountId === null && item.signedIn === null)
                      ? signIn(item)
                      : undefined;
                  const suffix = multiple ? " on " + item.host.name : "";
                  return (
                    <Fragment key={item.host.host_id}>
                      {canCheck(item) && (
                        <CheckSignIn
                          item={item}
                          harness={harness}
                          suffix={suffix}
                          disabled={!!checking}
                          verify={verify}
                        />
                      )}
                      {dialog && (
                        <DropdownMenuItem onSelect={() => choose(item, dialog)}>
                          <LogInIcon aria-hidden />
                          <span className="whitespace-normal wrap-anywhere">
                            Sign in again{suffix}
                          </span>
                        </DropdownMenuItem>
                      )}
                      {item.signedIn && canCheck(item) && accountId !== undefined && (
                        <DropdownMenuItem
                          disabled={!!checking}
                          onSelect={() =>
                            choose(item, {
                              kind: "sign-out",
                              accountId,
                              identityId: identity?.id,
                              label: name,
                            })
                          }
                        >
                          <LogOutIcon aria-hidden />
                          <span className="whitespace-normal wrap-anywhere">Sign out{suffix}</span>
                        </DropdownMenuItem>
                      )}
                    </Fragment>
                  );
                })}
                {labeled &&
                  bound.map((item) => (
                    <DropdownMenuItem
                      key={item.host.host_id}
                      onSelect={() => choose(item, { kind: "unlink", identity: labeled })}
                    >
                      <UnlinkIcon aria-hidden />
                      <span className="whitespace-normal wrap-anywhere">
                        Unlink{multiple && " from " + item.host.name}
                      </span>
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
      {checking && <p role="status">Checking sign-in on {checking.host.name}…</p>}
    </li>
  );
}

function CheckSignIn({
  item,
  harness,
  suffix,
  disabled,
  verify,
}: {
  item: AccountChip;
  harness: HarnessAccountHarness;
  suffix: string;
  disabled: boolean;
  verify: (item: AccountChip, check: (id: string) => Promise<void>) => Promise<void>;
}) {
  const { check } = useHarnessAccountMutations(item.host.host_id, harness);
  return (
    <DropdownMenuItem disabled={disabled} onSelect={() => void verify(item, check)}>
      <BadgeCheckIcon aria-hidden />
      <span className="whitespace-normal wrap-anywhere">Check sign-in{suffix}</span>
    </DropdownMenuItem>
  );
}
