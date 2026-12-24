// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import type { AccountInventory, LocalAccount } from "@/hooks/useAccountOverview";
import { canAddProfile } from "./HarnessAccountsSettings";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

import {
  useHarnessAccountMutations,
  type HarnessAccount,
  type HarnessAccountHarness,
} from "@/hooks/useHarnessAccounts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  disambiguateAccountNames,
  machineAccountName,
  type useHarnessIdentities,
  type HarnessIdentity,
} from "@/hooks/useHarnessIdentities";

import { isHarnessAccountId } from "@/lib/harnessAccountBinding";
import { ApiError } from "@/lib/sessionsApi";

import { MachineLogin } from "@/shell/MachineLogin";
import { HarnessLogin } from "@/shell/HarnessLogin";

function AccountChoice({
  label,
  value,
  options,
  onSelect,
  disabled,
}: {
  label: string;
  value: string;
  options: { id: string; name: string }[];
  onSelect: (id: string) => void;
  disabled?: boolean;
}) {
  const current =
    options.find((option) => option.id === value)?.name ??
    (value ? "Unavailable" : "Choose a profile");
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="text-muted-foreground">{label}</span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            disabled={disabled}
            variant="ghost"
            menuFeedback="composer"
            size="sm"
            className="min-w-0 shrink"
            aria-label={`${label}: ${current}`}
            data-testid={`accounts-${label.toLowerCase()}`}
          >
            <span className="max-w-48 truncate">{current}</span>
            <ChevronDownIcon aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-w-[min(22rem,85vw)]">
          <DropdownMenuRadioGroup value={value} onValueChange={onSelect}>
            {options.map((option) => (
              <DropdownMenuRadioItem key={option.id} value={option.id}>
                <span className="wrap-anywhere">{option.name}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export type AccountDialog =
  | { kind: "promote"; source: LocalAccount }
  | { kind: "prefer"; identity: HarnessIdentity }
  | { kind: "add" }
  | { kind: "sign-out"; accountId: string | null; identityId?: string; label: string }
  | { kind: "rename-local"; source: LocalAccount }
  | { kind: "rename" | "link" | "unlink" | "forget"; identity: HarnessIdentity }
  | { kind: "machine-login"; label: string; firstLogin: boolean }
  | { kind: "sign-in" | "remove"; account: HarnessAccount };

function suggestedName(harness: HarnessAccountHarness, used: string[]) {
  const brand = harness === "codex-native" ? "Codex" : "Claude";
  const names = new Set(used.map((value) => value.trim().toLowerCase()));
  for (let index = 1; ; index++) {
    const candidate = `${brand} ${index === 1 ? "Personal" : index === 2 ? "Work" : index}`;
    if (!names.has(candidate.toLowerCase())) return candidate;
  }
}

export function AccountManagementDialog({
  initial,
  harness,
  directory,
  inventory,
  restoreFocus,
  close,
  unconfirmed,
  setUnconfirmed,
}: {
  initial: AccountDialog;
  harness: HarnessAccountHarness;
  directory: ReturnType<typeof useHarnessIdentities>;
  inventory: AccountInventory;
  restoreFocus: () => void;
  close: (problem?: string) => void;
  unconfirmed: boolean;
  setUnconfirmed: (value: boolean) => void;
}) {
  const { host } = inventory;
  const online = host.status === "online";
  const slug = harness === "codex-native" ? "codex" : "claude";
  const { create, remove, refreshAccounts, check, signOut } = useHarnessAccountMutations(
    host.host_id,
    harness,
  );
  const accounts = {
    isError: !!inventory.error,
    isFetching: inventory.loading,
    refetch: refreshAccounts,
  };
  const rawIdentities = directory.identities.filter((item) => item.harness === harness);
  const local = (identity: HarnessIdentity) =>
    identity.profiles.find((profile) => profile.host_id === host.host_id);
  const localAccounts = online && !inventory.error ? inventory.accounts : [];
  const profiles = localAccounts.filter(
    (account) => !rawIdentities.some((item) => local(item)?.account_id === account.id),
  );
  const machineName = machineAccountName(harness);
  const showMachine =
    host.status !== "unavailable" &&
    !rawIdentities.some((item) => local(item)?.account_id === null);
  const labels = disambiguateAccountNames<{ id: string | null; name: string }>([
    ...rawIdentities.map((item) => {
      const binding = local(item);
      return { id: binding ? binding.account_id : item.id, name: item.name };
    }),
    ...profiles,
    ...(showMachine ? [{ id: null, name: machineName }] : []),
  ]);
  const suggestion = suggestedName(harness, [
    ...rawIdentities.map((item) => item.name),
    ...inventory.accounts.map((item) => item.name),
    ...(showMachine ? [machineName] : []),
  ]);
  const unlinked = profiles.map((item, index) => ({
    ...item,
    name: labels[rawIdentities.length + index].name,
  }));

  const [current, setCurrent] = useState(initial);
  const [promotionName, setPromotionName] = useState<string | null>(null);
  const source = current.kind === "promote" ? current.source : null;
  const identity =
    source &&
    rawIdentities.find((item) =>
      item.profiles.some(
        (profile) => profile.host_id === host.host_id && profile.account_id === source.accountId,
      ),
    );
  // Capture the exact source binding once. Later refreshes cannot redirect this dialog.
  if (current.kind === "promote" && identity && identity.name === promotionName) {
    setCurrent({ kind: "prefer", identity });
    setPromotionName(null);
  }
  const dialog = current;
  const [name, setName] = useState(() => {
    if (initial.kind === "rename-local" || initial.kind === "promote")
      return initial.source.account?.name ?? machineName;
    if ("identity" in initial)
      return rawIdentities.find((item) => item.id === initial.identity.id)?.name ?? "";
    return "";
  });
  const [profileId, setProfileId] = useState(unconfirmed ? "" : "new");
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [interrupted, setInterrupted] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const pending = saving || remove.isPending;
  const canAdd = canAddProfile(inventory, harness) && !pending;
  const canPromote =
    source &&
    !identity &&
    (source.accountId === null || inventory.accounts.some((item) => item.id === source.accountId));
  const localId = dialog.kind === "rename-local" ? dialog.source.accountId : undefined;
  const canRenameLocal =
    canAdd && (localId === null ? showMachine : profiles.some((profile) => profile.id === localId));
  const profileActions = [
    { id: "new", name: "New sign-in" },
    ...(dialog?.kind === "link" && showMachine ? [{ id: "machine", name: machineName }] : []),
  ];
  // Keep the action labels intact and suffix any matching local profile names.
  const profileOptions = [
    ...profileActions,
    ...disambiguateAccountNames([...profileActions, ...unlinked]).slice(profileActions.length),
  ];

  // Accounts saved from other machines can reuse their name and star here.
  const linkable = rawIdentities.filter((item) => !local(item));
  const accountOptions = [
    { id: "new", name: "New account" },
    ...disambiguateAccountNames(linkable),
  ];

  async function save(operation: () => Promise<void>) {
    setSaving(true);
    setError("");
    try {
      await operation();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t save account changes.");
    } finally {
      setSaving(false);
    }
  }

  function finishMachineLogin(completed: boolean, saveName?: () => Promise<void>) {
    if (!completed) {
      setInterrupted(true);
      return;
    }
    void save(async () => {
      try {
        await inventory.checkSignIn(null, check);
        await saveName?.();
      } catch (reason) {
        close(reason instanceof Error ? reason.message : "Couldn’t verify sign-in.");
        return;
      }
      close();
    });
  }

  const inputName = name.trim() || (dialog?.kind === "add" ? suggestion : "");
  const recovered =
    error &&
    createdId &&
    profileId === createdId &&
    (dialog?.kind === "link" || dialog?.kind === "add")
      ? rawIdentities.find(
          (item) =>
            local(item)?.account_id === createdId &&
            (dialog.kind === "link" ? item.id === dialog.identity.id : item.name === inputName),
        )
      : undefined;

  async function submit() {
    if (!dialog || pending || !inputName) return;
    if (dialog.kind === "promote") {
      if (!canPromote || !source || !canAdd) return;
      try {
        await directory.create({
          harness,
          name: inputName,
          host_id: host.host_id,
          account_id: source.accountId,
        });
      } catch (reason) {
        await directory.refresh();
        setPromotionName(inputName);
        throw reason;
      }
      setPromotionName(inputName);
      return;
    }
    if (recovered && createdId) {
      setCurrent({ kind: "sign-in", account: { id: createdId, name: recovered.name } });
      return;
    }
    if (dialog.kind === "rename-local") {
      if (!canRenameLocal || localId === undefined) throw new Error("Profile unavailable.");
      await directory.create({
        host_id: host.host_id,
        account_id: localId,
        harness,
        name: inputName,
      });
      close();
      return;
    }
    if (dialog.kind === "link" && profileId === "machine") {
      if (!showMachine || !canAdd) throw new Error("Profile unavailable.");
      await directory.link(dialog.identity.id, { host_id: host.host_id, account_id: null });
      close();
      return;
    }
    if (dialog.kind === "rename") {
      await directory.update(dialog.identity.id, { name: name.trim() });
      close();
      return;
    }
    if (!canAdd || !profileId || (dialog.kind !== "add" && dialog.kind !== "link")) return;
    const fresh = profileId === "new";
    let profile = profiles.find((item) => item.id === profileId);
    if (fresh) {
      try {
        profile = await create.mutateAsync(inputName);
        if (!isHarnessAccountId(profile.id)) throw new Error("Invalid profile response.");
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 422) throw reason;
        // A missing response does not tell us whether the host saved the profile.
        setName(inputName);
        setUnconfirmed(true);
        setProfileId("");
        await accounts.refetch();
        return;
      }
    }
    if (!profile) throw new Error("Choose an available profile.");
    // If metadata fails, retry with the saved profile instead of creating another.
    if (fresh) {
      setName(inputName);
      setProfileId(profile.id);
      setCreatedId(profile.id);
    }
    const binding = { host_id: host.host_id, account_id: profile.id };
    try {
      if (dialog.kind === "link") await directory.link(dialog.identity.id, binding);
      else await directory.create({ ...binding, harness, name: inputName });
    } catch (reason) {
      await directory.refresh();
      throw reason;
    }
    if (fresh || profile.id === createdId) setCurrent({ kind: "sign-in", account: profile });
    else close();
  }

  const signingIn = dialog.kind === "sign-in" || dialog.kind === "machine-login";
  const cli = slug === "codex" ? "Codex CLI" : "Claude Code CLI";
  const canSignOut =
    dialog.kind === "sign-out" &&
    online &&
    rawIdentities.find((item) => local(item)?.account_id === dialog.accountId)?.id ===
      dialog.identityId &&
    (dialog.accountId === null
      ? inventory.machineSignedIn === true
      : canAddProfile(inventory, harness) &&
        localAccounts.some((item) => item.id === dialog.accountId && item.signed_in));
  const title =
    dialog.kind === "sign-out"
      ? `Sign out of ${dialog.label}?`
      : dialog.kind === "prefer"
        ? "Set preferred account"
        : dialog.kind === "promote"
          ? "Save account for new chats"
          : dialog.kind === "forget"
            ? `Remove ${dialog.identity.name}?`
            : dialog?.kind === "remove"
              ? `Remove ${dialog.account.name}?`
              : dialog?.kind === "machine-login"
                ? `Sign in to ${dialog.label}`
                : dialog?.kind === "sign-in"
                  ? `Sign in to ${dialog.account.name}`
                  : dialog?.kind === "link"
                    ? `Link ${dialog.identity.name}`
                    : dialog?.kind === "unlink"
                      ? `Unlink ${dialog.identity.name}?`
                      : dialog?.kind === "rename" || dialog?.kind === "rename-local"
                        ? "Rename account"
                        : "Add account";
  const alert = error && (
    <p role="alert" className="text-sm wrap-anywhere text-destructive">
      {error}
    </p>
  );
  return (
    <Dialog
      open
      onOpenChange={(isOpen) => {
        if (!isOpen && !pending) {
          if (dialog?.kind === "sign-in" && online) refreshAccounts();
          setError("");
          close();
        }
      }}
    >
      <DialogContent
        role={
          ["sign-out", "remove", "unlink", "forget"].includes(dialog.kind)
            ? "alertdialog"
            : "dialog"
        }
        className={
          signingIn
            ? "max-h-[85dvh] auto-rows-max overflow-y-auto overscroll-contain scroll-pb-24 wrap-anywhere sm:max-w-3xl"
            : "max-h-[85dvh] overflow-y-auto"
        }
        showCloseButton={!pending}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">{title}</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {dialog.kind === "sign-out" ? (
              <>
                Sign out of the {cli} on {host.name} for this account only.{" "}
                {dialog.accountId === null &&
                  "This is the original machine login. This also signs you out of the CLI outside Triune. "}
                Your profile and account links stay in place. Other machines are unaffected.
              </>
            ) : dialog.kind === "prefer" ? (
              `Use ${dialog.identity.name} for new chats?`
            ) : dialog.kind === "promote" ? (
              `Save this profile on ${host.name} as an account before setting your preference.`
            ) : dialog.kind === "forget" ? (
              "Its machine is no longer connected. This removes the saved name and preference. Any sign-in stored on that machine stays there."
            ) : dialog?.kind === "remove" ? (
              `Delete this profile and its saved sign-in only on ${host.name}.`
            ) : dialog?.kind === "unlink" ? (
              `Keep the profile and saved sign-in on ${host.name}. ${dialog.identity.profiles.length === 1 ? "This is the last machine, so the saved name and preference go too." : "Other machines stay linked."}`
            ) : dialog?.kind === "rename-local" ? (
              `Save this profile on ${host.name} as a named account.`
            ) : dialog?.kind === "rename" ? (
              "Change the account name across all linked machines."
            ) : signingIn ? (
              `Sign in on ${host.name} only.`
            ) : (
              `Choose a profile on ${host.name}.`
            )}
          </DialogDescription>
        </DialogHeader>
        {recovered ? (
          <p role="status">Profile linked. Continue to sign in on {host.name}.</p>
        ) : (
          alert
        )}
        {(dialog.kind === "promote" ||
          dialog?.kind === "rename-local" ||
          dialog?.kind === "add" ||
          dialog?.kind === "link" ||
          dialog?.kind === "rename") && (
          <form
            className="flex min-w-0 flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void save(submit);
            }}
          >
            {initial.kind === "add" && linkable.length > 0 && !createdId && (
              <AccountChoice
                label="Account"
                value={dialog.kind === "link" ? dialog.identity.id : "new"}
                disabled={pending}
                options={accountOptions}
                onSelect={(id) => {
                  const chosen = linkable.find((item) => item.id === id);
                  setCurrent(chosen ? { kind: "link", identity: chosen } : { kind: "add" });
                  setName(chosen?.name ?? "");
                  setProfileId(unconfirmed ? "" : "new");
                  setError("");
                }}
              />
            )}
            {dialog.kind !== "link" && (
              <label className="flex flex-col gap-1.5">
                Name
                <Input
                  autoFocus
                  required={dialog.kind !== "add"}
                  placeholder={dialog.kind === "add" ? suggestion : undefined}
                  maxLength={64}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  disabled={pending}
                />
              </label>
            )}
            {(dialog.kind === "link" || dialog.kind === "add") && !recovered && (
              <AccountChoice
                label="Profile"
                value={profileId}
                disabled={!canAdd}
                options={profileOptions}
                onSelect={(id) => {
                  setProfileId(id);
                  setUnconfirmed(false);
                  if (dialog.kind === "add" && !name.trim())
                    setName(profiles.find((account) => account.id === id)?.name ?? "");
                }}
              />
            )}
            {unconfirmed && (dialog.kind === "link" || dialog.kind === "add") && (
              <p role="alert" className="text-sm text-muted-foreground">
                Couldn’t confirm whether {host.name} saved the profile.{" "}
                {accounts.isError ? (
                  <Button
                    type="button"
                    variant="link"
                    disabled={!online || accounts.isFetching}
                    onClick={() => void accounts.refetch()}
                  >
                    Refresh profiles
                  </Button>
                ) : (
                  "Check the profile list. Choose the saved profile or select New sign-in to create another."
                )}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={pending} onClick={() => close()}>
                Cancel
              </Button>
              <Button
                variant="secondary"
                type="submit"
                loading={pending}
                disabled={
                  !inputName ||
                  (dialog.kind === "promote" && !canPromote) ||
                  pending ||
                  (dialog.kind === "rename-local"
                    ? !canRenameLocal
                    : dialog.kind === "promote"
                      ? !canAdd
                      : dialog.kind !== "rename" && (!canAdd || !profileId))
                }
              >
                {dialog.kind === "promote"
                  ? "Save and continue"
                  : recovered
                    ? "Continue to sign in"
                    : dialog.kind === "rename" || dialog.kind === "rename-local"
                      ? "Save"
                      : dialog.kind === "link"
                        ? "Link profile"
                        : "Add account"}
              </Button>
            </DialogFooter>
          </form>
        )}
        {dialog.kind === "promote" && identity && !pending && (
          <p role="status">
            This profile is now linked to {identity.name}. Close and continue from that account.
          </p>
        )}
        {dialog.kind === "prefer" && (
          <DialogFooter>
            <Button variant="ghost" disabled={pending} onClick={() => close()}>
              Cancel
            </Button>
            <Button
              variant="secondary"
              disabled={pending}
              onClick={() =>
                void save(async () => {
                  await directory.update(dialog.identity.id, { preferred: true });
                  close();
                })
              }
            >
              Set preferred
            </Button>
          </DialogFooter>
        )}
        {(dialog.kind === "unlink" || dialog.kind === "forget") && (
          <DialogFooter>
            <Button variant="ghost" disabled={pending} onClick={() => close()}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              loading={pending}
              disabled={pending}
              onClick={() =>
                void save(async () => {
                  const bound =
                    dialog.kind === "forget"
                      ? (rawIdentities.find((item) => item.id === dialog.identity.id)?.profiles ??
                        [])
                      : [{ host_id: host.host_id }];
                  // Account changes run one at a time. The account goes with its last link.
                  await Promise.all(
                    bound.map(({ host_id }) => directory.unlink(dialog.identity.id, host_id)),
                  );
                  close();
                })
              }
            >
              {dialog.kind === "forget" ? "Remove account" : "Unlink profile"}
            </Button>
          </DialogFooter>
        )}
        {dialog.kind === "sign-out" && (
          <>
            {!canSignOut && !pending && <p role="alert">This sign-in is no longer available.</p>}
            <DialogFooter>
              <Button variant="ghost" disabled={pending} onClick={() => close()}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                loading={pending}
                disabled={pending || !canSignOut}
                onClick={() =>
                  void save(async () => {
                    await signOut(dialog.accountId);
                    close();
                  })
                }
              >
                Sign out
              </Button>
            </DialogFooter>
          </>
        )}
        {dialog?.kind === "remove" && (
          <>
            {remove.isError && (
              <p role="alert" className="text-sm text-destructive">
                {remove.error instanceof ApiError && remove.error.status === 409
                  ? "This account is still in use."
                  : "Couldn’t remove this account."}
              </p>
            )}
            <DialogFooter>
              <Button variant="ghost" disabled={pending} onClick={() => close()}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                loading={pending}
                disabled={
                  pending || !online || !unlinked.some((item) => item.id === dialog.account.id)
                }
                onClick={() => remove.mutate(dialog.account.id, { onSuccess: () => close() })}
              >
                Remove account
              </Button>
            </DialogFooter>
          </>
        )}
        {signingIn &&
          (!online ? (
            <p role="alert">Machine offline.</p>
          ) : interrupted ? (
            <p role="alert" className="text-sm text-destructive">
              Sign-in was interrupted.
            </p>
          ) : dialog.kind === "machine-login" ? (
            dialog.firstLogin ? (
              <MachineLogin host={host} harness={harness} slug={slug} onExit={finishMachineLogin} />
            ) : (
              <HarnessLogin hostId={host.host_id} slug={slug} onExit={finishMachineLogin} />
            )
          ) : (
            <HarnessLogin
              hostId={host.host_id}
              slug={slug}
              accountId={dialog.account.id}
              onExit={(completed) => {
                if (completed) {
                  void save(async () => {
                    try {
                      await inventory.checkSignIn(dialog.account.id, check);
                    } catch (reason) {
                      close(reason instanceof Error ? reason.message : "Couldn’t verify sign-in.");
                      return;
                    }
                    close();
                  });
                } else {
                  refreshAccounts();
                  setInterrupted(true);
                }
              }}
            />
          ))}
        {signingIn && (
          <DialogFooter className="sticky bottom-0 z-10 flex-row justify-end bg-popover">
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={pending}>
                Cancel
              </Button>
            </DialogClose>
            {online && interrupted && <Button onClick={() => setInterrupted(false)}>Retry</Button>}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
