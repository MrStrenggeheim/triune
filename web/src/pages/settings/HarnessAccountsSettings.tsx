// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useRef, useState } from "react";
import {
  BadgeCheckIcon,
  CheckIcon,
  LogInIcon,
  LogOutIcon,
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
import type {
  AccountInventory,
  AccountMachine,
  AccountRow,
  LocalAccount,
} from "@/hooks/useAccountOverview";
import { useHarnessAccountMutations, type HarnessAccountHarness } from "@/hooks/useHarnessAccounts";
import type { useHarnessIdentities } from "@/hooks/useHarnessIdentities";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isFeatureEnabled } from "@/lib/capabilities";
import { harnessReadinessOnHost } from "@/lib/harnessSetup";
import { cn } from "@/lib/utils";
import type { AccountDialog } from "./AccountManagementDialog";

export function needsSetup(host: AccountMachine, harness: HarnessAccountHarness) {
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

function accountStatus(source: LocalAccount, harness: HarnessAccountHarness, setup: boolean) {
  const { host, account, accountId, signedIn } = source;
  if (host.status !== "online") return host.status === "offline" ? "Offline" : "Unavailable";
  if (setup) return "Setup required";
  if (accountId !== null && !account && !source.loading && !source.error)
    return "Profile unavailable";
  if (accountId === null && host.gateway_inference?.[harness]) return "Gateway configured";
  if (signedIn === null) return "Sign-in unknown";
  return signedIn ? "Signed in" : "Not signed in";
}

export function AccountLine({
  row,
  harness,
  directory,
  open,
  removed = false,
}: {
  row: AccountRow;
  harness: HarnessAccountHarness;
  directory: ReturnType<typeof useHarnessIdentities>;
  open: (inventory: AccountInventory, dialog: AccountDialog, trigger: HTMLButtonElement) => void;
  /** Every machine linked to this account is gone. */
  removed?: boolean;
}) {
  const { identity, name, source } = row;
  const { host, account, accountId, signedIn } = source;
  const [checking, setChecking] = useState(false);
  const menu = useRef<HTMLButtonElement>(null);
  const opening = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const info = useServerInfo();
  const { check } = useHarnessAccountMutations(host.host_id, harness);
  const selected = identity?.preferred ?? false;
  const starLabel = `Preferred for new chats on every machine: ${name}`;
  const actions = `Actions for ${name}`;
  const labeled = identity && { ...identity, name };
  const canPromote = canAddProfile(source, harness);
  const canCheck =
    accountId === null ? source.machineSignedIn !== undefined : !!account && canPromote;
  const setup = needsSetup(host, harness) && !canCheck;
  const status = removed ? "Machine removed" : accountStatus(source, harness, setup);
  const verified = status === "Signed in";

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

  function choose(dialog: AccountDialog) {
    if (!menu.current) return;
    setError("");
    opening.current = true;
    open(source, dialog, menu.current);
  }

  async function verify() {
    if (checking || !canCheck) return;
    setChecking(true);
    setError("");
    try {
      await source.checkSignIn(accountId, check);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t check sign-in.");
    } finally {
      setChecking(false);
    }
  }

  function signInDialog(): AccountDialog | undefined {
    if (host.status !== "online" || !canCheck) return;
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

  const signIn = signInDialog();
  const canRenew = signedIn || (accountId === null && signedIn === null);
  return (
    <li data-account-row="" aria-label={name} className="flex min-w-0 flex-col gap-1 px-2 py-1.5">
      <div className="flex min-w-0 items-center gap-1">
        <div className="flex min-w-0 flex-1 flex-col px-1">
          <span className="font-medium wrap-anywhere">{name}</span>
          <span
            data-account-status=""
            tabIndex={-1}
            role="status"
            className={cn(
              "flex w-fit items-center gap-1 rounded-sm text-xs text-muted-foreground",
              "focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            {verified && <CheckIcon aria-hidden className="size-3 text-success" />}
            {checking ? "Checking sign-in…" : status}
          </span>
        </div>
        {signIn && !verified && (
          <Button
            variant="secondary"
            size="sm"
            aria-label={`Sign in to ${name}`}
            disabled={checking}
            onClick={(event) => {
              setError("");
              open(source, signIn, event.currentTarget);
            }}
          >
            Sign in
          </Button>
        )}
        {(identity || canPromote) && (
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
                : open(source, { kind: "promote", source }, event.currentTarget)
            }
          >
            <StarIcon fill={selected ? "currentColor" : "none"} aria-hidden />
          </Button>
        )}
        {(identity || canCheck) && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button ref={menu} variant="ghost" size="icon" aria-label={actions} tooltip={actions}>
                <EllipsisIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              side="bottom"
              onCloseAutoFocus={(event) => {
                if (opening.current) event.preventDefault();
                opening.current = false;
              }}
            >
              <DropdownMenuItem
                disabled={!identity && !canPromote}
                onSelect={() =>
                  choose(
                    labeled
                      ? { kind: "rename", identity: labeled }
                      : { kind: "rename-local", source },
                  )
                }
              >
                <PencilIcon aria-hidden />
                Rename
              </DropdownMenuItem>
              {canCheck && (
                <DropdownMenuItem disabled={checking} onSelect={() => void verify()}>
                  <BadgeCheckIcon aria-hidden />
                  Check sign-in
                </DropdownMenuItem>
              )}
              {signIn && canRenew && (
                <DropdownMenuItem onSelect={() => choose(signIn)}>
                  <LogInIcon aria-hidden />
                  Sign in again
                </DropdownMenuItem>
              )}
              {signedIn && canCheck && (
                <DropdownMenuItem
                  disabled={checking}
                  onSelect={() =>
                    choose({ kind: "sign-out", accountId, identityId: identity?.id, label: name })
                  }
                >
                  <LogOutIcon aria-hidden />
                  Sign out
                </DropdownMenuItem>
              )}
              {labeled && !removed && (
                <DropdownMenuItem onSelect={() => choose({ kind: "unlink", identity: labeled })}>
                  <UnlinkIcon aria-hidden />
                  Unlink
                </DropdownMenuItem>
              )}
              {labeled && removed && (
                <DropdownMenuItem onSelect={() => choose({ kind: "forget", identity: labeled })}>
                  <Trash2Icon aria-hidden />
                  Remove
                </DropdownMenuItem>
              )}
              {!identity && account && (
                <DropdownMenuItem
                  onSelect={() => choose({ kind: "remove", account: { ...account, name } })}
                >
                  <Trash2Icon aria-hidden />
                  Remove
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {error && (
        <p role="alert" className="px-1 text-destructive">
          {error}
        </p>
      )}
    </li>
  );
}
