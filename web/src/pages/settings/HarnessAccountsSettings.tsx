// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useRef, useState } from "react";
import {
  ChevronDownIcon,
  LinkIcon,
  PencilIcon,
  UnlinkIcon,
  ListChecksIcon,
  LogInIcon,
  PlusIcon,
  StarIcon,
  Trash2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ContentSkeleton } from "@/components/ui/loading";
import {
  useHarnessAccountMutations,
  useHarnessAccounts,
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
import { useRefreshHarnesses, type Host } from "@/hooks/useHosts";
import type { AccountMachine } from "./SettingsAccountsSection";
import { hostSupportsHarnessAccounts, isHarnessAccountId } from "@/lib/harnessAccountBinding";
import { ApiError } from "@/lib/sessionsApi";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isFeatureEnabled } from "@/lib/capabilities";
import { harnessReadinessOnHost } from "@/lib/harnessSetup";
import { Link } from "@/lib/routing";
import { MachineLogin } from "@/shell/MachineLogin";
import { HarnessLogin } from "@/shell/HarnessLogin";

export function AccountChoice({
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

type AccountDialog =
  | { kind: "add" | "machine" }
  | { kind: "rename" | "link" | "unlink"; identity: HarnessIdentity }
  | { kind: "machine-login"; label: string; firstLogin: boolean }
  | { kind: "sign-in" | "remove"; account: HarnessAccount };

interface HarnessAccountsSettingsProps {
  host: AccountMachine;
  hosts: AccountMachine[];
  directory: ReturnType<typeof useHarnessIdentities>;
  harness: HarnessAccountHarness;
}

// Offline machines lose their live capabilities but keep their account links.
export function canManageAccounts(host: Host, viewerId: string | null) {
  return (
    hostSupportsHarnessAccounts(host, viewerId) ||
    (viewerId !== null &&
      host.owner === viewerId &&
      !host.sandbox_provider &&
      host.status === "offline")
  );
}

function signInStatus(account: HarnessAccount) {
  if (account.signed_in == null) return "Sign-in unknown";
  return account.signed_in ? "Signed in" : "Not signed in";
}

function suggestedName(harness: HarnessAccountHarness, used: string[]) {
  const brand = harness === "codex-native" ? "Codex" : "Claude";
  const names = new Set(used.map((value) => value.trim().toLowerCase()));
  for (let index = 1; ; index++) {
    const candidate = `${brand} ${index === 1 ? "Personal" : index === 2 ? "Work" : index}`;
    if (!names.has(candidate.toLowerCase())) return candidate;
  }
}

export function HarnessAccountsSettings({
  host,
  hosts,
  harness,
  directory,
}: HarnessAccountsSettingsProps) {
  const online = host.status === "online";
  const refresh = useRefreshHarnesses();
  const info = useServerInfo();
  const slug = harness === "codex-native" ? "codex" : "claude";
  const readiness = harnessReadinessOnHost(harness, online ? host : null).reason;
  const needsSetup = ["binary-missing", "unconfigured", "version-too-low", "probe-failed"].includes(
    readiness,
  );
  const allowLogin =
    online &&
    !needsSetup &&
    isFeatureEnabled(info, "harness_install") &&
    host.login_harnesses?.includes(slug);
  const machineStatus = !online
    ? "Machine login"
    : needsSetup
      ? "Setup required"
      : readiness === "needs-auth"
        ? "Not signed in"
        : readiness !== "ready"
          ? "Sign-in unknown"
          : host.gateway_inference?.[harness]
            ? "Gateway configured"
            : "Ready";
  const accounts = useHarnessAccounts(host.host_id, harness, online);
  const { create, remove, refreshAccounts, check } = useHarnessAccountMutations(
    host.host_id,
    harness,
  );

  const rawIdentities = directory.identities.filter((item) => item.harness === harness);
  const local = (identity: HarnessIdentity) =>
    identity.profiles.find((profile) => profile.host_id === host.host_id);
  const inventory = online && accounts.isSuccess ? accounts.data : [];
  const profiles = inventory.filter(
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
  const machineLabel = showMachine ? labels[labels.length - 1].name : machineName;
  const suggestion = suggestedName(harness, [
    ...rawIdentities.map((item) => item.name),
    ...inventory.map((item) => item.name),
    ...(showMachine ? [machineName] : []),
  ]);
  const identities = rawIdentities.map((item, index) => ({ ...item, name: labels[index].name }));
  const unlinked = profiles.map((item, index) => ({
    ...item,
    name: labels[identities.length + index].name,
  }));
  const preferred = identities.find((item) => item.preferred);
  const [dialog, setDialog] = useState<AccountDialog | null>(null);
  const [name, setName] = useState("");
  const [profileId, setProfileId] = useState("new");
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [interrupted, setInterrupted] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement>(null);
  const pending = saving || remove.isPending;
  const canAdd = online && !needsSetup && accounts.isSuccess && !pending;
  const profileActions = [
    { id: "new", name: "New sign-in" },
    ...(dialog?.kind === "link" && showMachine ? [{ id: "machine", name: "Machine login" }] : []),
  ];
  // Keep the action labels intact and suffix any matching local profile names.
  const profileOptions = [
    ...profileActions,
    ...disambiguateAccountNames([...profileActions, ...unlinked]).slice(profileActions.length),
  ];

  function open(next: AccountDialog, trigger: HTMLButtonElement) {
    returnFocus.current = trigger;
    remove.reset();
    setError("");
    setInterrupted(false);
    setName(
      next.kind === "machine"
        ? machineName
        : "identity" in next
          ? (rawIdentities.find((item) => item.id === next.identity.id)?.name ?? "")
          : "",
    );
    setProfileId(unconfirmed ? "" : "new");
    setCreatedId(null);
    setDialog(next);
  }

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

  function star(identity?: HarnessIdentity) {
    const selected = identity ? identity.preferred : !preferred;
    const label = `Preferred for new chats: ${identity?.name ?? machineLabel}`;
    return (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        tooltip={label}
        aria-pressed={selected}
        disabled={pending}
        className={selected ? "text-primary" : "text-muted-foreground"}
        onClick={() =>
          void save(async () => {
            if (identity) await directory.update(identity.id, { preferred: !identity.preferred });
            else if (preferred) await directory.update(preferred.id, { preferred: false });
          })
        }
      >
        <StarIcon fill={selected ? "currentColor" : "none"} aria-hidden />
      </Button>
    );
  }

  function action(label: string, text: string, Icon: typeof LogInIcon, next: AccountDialog) {
    return (
      <Button
        variant="ghost"
        size="icon-sm"
        disabled={pending}
        aria-label={label}
        tooltip={label}
        className="@[28rem]:w-auto @[28rem]:px-2.5"
        onClick={(event) => open(next, event.currentTarget)}
      >
        <Icon className="@[28rem]:hidden" aria-hidden />
        <span className="hidden @[28rem]:inline">{text}</span>
      </Button>
    );
  }

  function checkSignIn(account: HarnessAccount, label = account.name) {
    if (account.signed_in != null) return null;
    const hint = `Check sign-in for ${label}`;
    return (
      <Button
        variant="ghost"
        size="icon-sm"
        className="@[38rem]:w-auto @[38rem]:px-2.5"
        aria-label={hint}
        tooltip={hint}
        disabled={pending}
        onClick={() => void save(() => check(account.id))}
      >
        <ListChecksIcon className="@[38rem]:hidden" aria-hidden />
        <span className="hidden @[38rem]:inline">Check sign-in</span>
      </Button>
    );
  }

  function machineAction(label: string) {
    if (!online) return null;
    if (allowLogin)
      return action(`Sign in to ${label}`, "Sign in", LogInIcon, {
        kind: "machine-login",
        label,
        firstLogin: readiness === "needs-auth" && showMachine,
      });
    if (readiness === "ready") return null;
    return (
      <Button variant="ghost" size="sm" asChild>
        <Link
          to={`/settings/harnesses/${harness}?host=${encodeURIComponent(host.host_id)}&tab=general`}
        >
          Set up
        </Link>
      </Button>
    );
  }

  function signIn(account: HarnessAccount, label = account.name) {
    return action(`Sign in to ${label}`, "Sign in", LogInIcon, {
      kind: "sign-in",
      account: { ...account, name: label },
    });
  }

  function finishMachineLogin(completed: boolean, saveName?: () => Promise<void>) {
    if (!completed) {
      setInterrupted(true);
      return;
    }
    void save(async () => {
      try {
        const result = await refresh.mutateAsync(host.host_id);
        if (result.configured_harnesses[harness] !== true || result.gateway_inference?.[harness]) {
          throw new Error(`Couldn’t verify the machine login on ${host.name}.`);
        }
        await saveName?.();
      } finally {
        setDialog(null);
      }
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
    if (recovered && createdId) {
      setDialog({ kind: "sign-in", account: { id: createdId, name: recovered.name } });
      return;
    }
    if (dialog.kind === "machine" || (dialog.kind === "link" && profileId === "machine")) {
      if (!showMachine || !online) throw new Error("Machine login unavailable.");
      const binding = { host_id: host.host_id, account_id: null };
      if (dialog.kind === "link") await directory.link(dialog.identity.id, binding);
      else await directory.create({ ...binding, harness, name: inputName });
      setDialog(null);
      return;
    }
    if (dialog.kind === "rename") {
      await directory.update(dialog.identity.id, { name: name.trim() });
      setDialog(null);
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
    setDialog(fresh || profile.id === createdId ? { kind: "sign-in", account: profile } : null);
  }

  const title =
    dialog?.kind === "remove"
      ? `Remove ${dialog.account.name}?`
      : dialog?.kind === "machine-login"
        ? `Sign in to ${dialog.label}`
        : dialog?.kind === "sign-in"
          ? `Sign in to ${dialog.account.name}`
          : dialog?.kind === "link"
            ? `Link ${dialog.identity.name}`
            : dialog?.kind === "unlink"
              ? `Unlink ${dialog.identity.name}?`
              : dialog?.kind === "rename" || dialog?.kind === "machine"
                ? "Rename account"
                : "Add account";
  const rowClassName =
    "flex min-h-11 flex-wrap items-center gap-1 rounded-xl border border-border px-2 py-2 text-ui @[28rem]:px-3";
  const alert = error && (
    <p role="alert" className="text-sm wrap-anywhere text-destructive">
      {error}
    </p>
  );
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-[1_1_15rem] text-ui text-muted-foreground">
          Star an account for new chats. Sign in separately on each machine.
        </p>
        <Button
          ref={addButton}
          size="sm"
          variant="secondary"
          disabled={!canAdd}
          onClick={(event) => open({ kind: "add" }, event.currentTarget)}
        >
          <PlusIcon aria-hidden />
          Add account
        </Button>
      </div>
      {host.status === "unavailable" && (
        <p role="status" className="wrap-anywhere">
          {host.name} is unavailable. You can still unlink its profiles.
        </p>
      )}
      {host.status === "offline" && (
        <p role="status" className="wrap-anywhere">
          {host.name} is offline. Reconnect to manage local sign-ins.
        </p>
      )}
      {online && accounts.isPending && <ContentSkeleton label="Loading profiles…" rows={1} />}
      {online && accounts.isError && (
        <p role="alert">
          Couldn’t load profiles.{" "}
          <Button variant="link" onClick={() => void accounts.refetch()}>
            Retry
          </Button>
        </p>
      )}
      {!dialog && alert}
      <ul className="@container flex flex-col gap-2">
        {showMachine && (
          <li className={rowClassName}>
            <div className="min-w-0 flex-1">
              <span className="font-medium">{machineLabel}</span>
              <p className="text-xs text-muted-foreground">
                Machine login{online && ` · ${machineStatus}`}
              </p>
            </div>
            {star()}
            {machineAction(machineLabel)}
            {online && action(`Rename ${machineLabel}`, "Rename", PencilIcon, { kind: "machine" })}
          </li>
        )}
        {identities.map((identity) => {
          const binding = local(identity);
          const account = inventory.find((item) => item.id === binding?.account_id);
          const machines = identity.profiles.map((profile) => {
            const machine = hosts.find((item) => item.host_id === profile.host_id);
            return machine
              ? `${machine.name} (${machine.status})`
              : `${profile.host_id} (unavailable)`;
          });
          const status = !binding
            ? "Not linked here"
            : binding.account_id === null
              ? online
                ? `Machine login · ${machineStatus}`
                : "Machine login"
              : !online
                ? host.status === "offline"
                  ? "Offline"
                  : "Unavailable"
                : account
                  ? signInStatus(account)
                  : accounts.isSuccess
                    ? "Profile unavailable"
                    : "Sign-in unknown";
          return (
            <li key={identity.id} className={rowClassName}>
              <div className="min-w-0 flex-[1_1_7rem] wrap-anywhere">
                <span className="font-medium">{identity.name}</span>
                <p className="text-xs text-muted-foreground">
                  <span>{status}</span> · {machines.join(", ")}
                </p>
              </div>
              {star(identity)}
              {action(`Rename ${identity.name}`, "Rename", PencilIcon, {
                kind: "rename",
                identity,
              })}
              {binding?.account_id === null && machineAction(identity.name)}
              {account && !needsSetup && checkSignIn(account, identity.name)}
              {account && !needsSetup && signIn(account, identity.name)}
              {binding
                ? action(`Unlink ${identity.name}`, "Unlink", UnlinkIcon, {
                    kind: "unlink",
                    identity,
                  })
                : canAdd &&
                  action(`Link ${identity.name}`, "Link", LinkIcon, { kind: "link", identity })}
            </li>
          );
        })}
        {unlinked.map((account) => (
          <li key={`local-${account.id}`} className={rowClassName}>
            <div className="min-w-0 flex-1 wrap-anywhere">
              <span className="font-medium">{account.name}</span>
              <p className="text-xs text-muted-foreground">Local only · {signInStatus(account)}</p>
            </div>
            {!needsSetup && checkSignIn(account)}
            {!needsSetup && signIn(account)}
            {action(`Remove ${account.name}`, "Remove", Trash2Icon, { kind: "remove", account })}
          </li>
        ))}
      </ul>
      {preferred && !local(preferred) && (
        <p role="status" className="wrap-anywhere">
          Link {preferred.name} on {host.name} or choose another account for new chats.
        </p>
      )}
      <Dialog
        open={dialog !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen && !pending) {
            if (dialog?.kind === "sign-in" && online) refreshAccounts();
            setError("");
            setDialog(null);
          }
        }}
      >
        <DialogContent
          role={dialog?.kind === "remove" || dialog?.kind === "unlink" ? "alertdialog" : "dialog"}
          className={
            dialog?.kind === "sign-in" || dialog?.kind === "machine-login"
              ? "max-h-[85dvh] overflow-y-auto sm:max-w-3xl"
              : undefined
          }
          showCloseButton={!pending}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = returnFocus.current?.isConnected
              ? returnFocus.current
              : addButton.current;
            target?.focus({ preventScroll: true });
          }}
        >
          <DialogHeader>
            <DialogTitle className="wrap-anywhere">{title}</DialogTitle>
            <DialogDescription className="wrap-anywhere">
              {dialog?.kind === "remove"
                ? `Delete this local profile and its saved sign-in on ${host.name} only. Other machines are unaffected.`
                : dialog?.kind === "unlink"
                  ? `Keep the profile and saved sign-in on ${host.name}. ${dialog.identity.profiles.length === 1 ? "This is the last machine, so the account will disappear from Accounts." : "Other machines stay linked."}`
                  : dialog?.kind === "machine"
                    ? `Name the machine login on ${host.name}. Its sign-in stays here.`
                    : dialog?.kind === "rename"
                      ? "Change the account name across all linked machines."
                      : dialog?.kind === "sign-in" || dialog?.kind === "machine-login"
                        ? `Sign in on ${host.name} only.`
                        : `Use a profile on ${host.name}. Sign-ins stay on that machine.`}
            </DialogDescription>
          </DialogHeader>
          {recovered ? (
            <p role="status">Profile linked. Continue to sign in on {host.name}.</p>
          ) : (
            alert
          )}
          {(dialog?.kind === "machine" ||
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
                <Button
                  type="button"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => setDialog(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  loading={pending}
                  disabled={
                    !inputName ||
                    pending ||
                    (dialog.kind === "machine"
                      ? !online
                      : dialog.kind !== "rename" && (!canAdd || !profileId))
                  }
                >
                  {recovered
                    ? "Continue to sign in"
                    : dialog.kind === "rename" || dialog.kind === "machine"
                      ? "Save"
                      : dialog.kind === "link"
                        ? "Link profile"
                        : "Add account"}
                </Button>
              </DialogFooter>
            </form>
          )}
          {dialog?.kind === "unlink" && (
            <DialogFooter>
              <Button variant="ghost" disabled={pending} onClick={() => setDialog(null)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                loading={pending}
                disabled={pending}
                onClick={() =>
                  void save(async () => {
                    await directory.unlink(dialog.identity.id, host.host_id);
                    setDialog(null);
                  })
                }
              >
                Unlink profile
              </Button>
            </DialogFooter>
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
                <Button variant="ghost" disabled={pending} onClick={() => setDialog(null)}>
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  loading={pending}
                  disabled={
                    pending || !online || !unlinked.some((item) => item.id === dialog.account.id)
                  }
                  onClick={() =>
                    remove.mutate(dialog.account.id, { onSuccess: () => setDialog(null) })
                  }
                >
                  Remove account
                </Button>
              </DialogFooter>
            </>
          )}
          {(dialog?.kind === "sign-in" || dialog?.kind === "machine-login") &&
            (!online ? (
              <p role="alert">Machine offline.</p>
            ) : interrupted ? (
              <>
                <p role="alert" className="text-sm text-destructive">
                  Sign-in was interrupted.
                </p>
                <DialogFooter>
                  <Button variant="ghost" onClick={() => setDialog(null)}>
                    Close sign-in
                  </Button>
                  <Button onClick={() => setInterrupted(false)}>Retry</Button>
                </DialogFooter>
              </>
            ) : dialog.kind === "machine-login" ? (
              dialog.firstLogin ? (
                <MachineLogin
                  host={host}
                  harness={harness}
                  slug={slug}
                  onExit={finishMachineLogin}
                />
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
                        await check(dialog.account.id);
                      } catch (reason) {
                        refreshAccounts();
                        throw reason;
                      } finally {
                        setDialog(null);
                      }
                    });
                  } else {
                    refreshAccounts();
                    setInterrupted(true);
                  }
                }}
              />
            ))}
        </DialogContent>
      </Dialog>
    </div>
  );
}
