// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useId, useRef, useState } from "react";
import { LogInIcon, PlusIcon, StarIcon, Trash2Icon } from "lucide-react";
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
  usePreferredHarnessAccount,
  type HarnessAccount,
  type HarnessAccountHarness,
} from "@/hooks/useHarnessAccounts";
import type { Host } from "@/hooks/useHosts";
import { useViewerId } from "@/hooks/useViewerId";
import { hostSupportsHarnessAccounts } from "@/lib/harnessAccountBinding";
import { ApiError } from "@/lib/sessionsApi";
import { HarnessLogin } from "@/shell/HarnessLogin";

type AccountDialog = { kind: "add" } | { kind: "sign-in" | "remove"; account: HarnessAccount };

interface HarnessAccountsSettingsProps {
  host: Host;
  harness: HarnessAccountHarness;
}

export function HarnessAccountsSettings({ host, harness }: HarnessAccountsSettingsProps) {
  const viewerId = useViewerId();
  if (!hostSupportsHarnessAccounts(host, viewerId) || host.status !== "online") return null;
  return (
    <HarnessAccountList
      key={JSON.stringify([viewerId, host.host_id, harness])}
      host={host}
      harness={harness}
      viewerId={viewerId}
    />
  );
}

function HarnessAccountList({
  host,
  harness,
  viewerId,
}: HarnessAccountsSettingsProps & {
  viewerId: string | null;
}) {
  const accounts = useHarnessAccounts(host.host_id, harness);
  const { create, remove, refreshAccounts } = useHarnessAccountMutations(host.host_id, harness);
  const preference = usePreferredHarnessAccount(viewerId, host.host_id, harness);
  const [dialog, setDialog] = useState<AccountDialog | null>(null);
  const [name, setName] = useState("");
  const [interrupted, setInterrupted] = useState(false);
  const [preferenceError, setPreferenceError] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const pending = create.isPending || remove.isPending;
  const rowClassName = "col-span-full grid min-h-11 grid-cols-subgrid items-center px-3 text-ui";
  const actionClassName = "@[24rem]:w-auto @[24rem]:px-2.5";

  function preferenceStar(accountName: string, id: string | null) {
    const selected = preference.id === id;
    const label = `Preferred for new chats: ${accountName}`;
    return (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        tooltip={label}
        aria-pressed={selected}
        className={selected ? "text-primary" : "text-muted-foreground"}
        onClick={() => setPreferenceError(!preference.setPreferredAccount(id))}
      >
        <StarIcon fill={selected ? "currentColor" : "none"} aria-hidden />
      </Button>
    );
  }

  function open(next: AccountDialog, trigger: HTMLButtonElement) {
    returnFocus.current = trigger;
    create.reset();
    remove.reset();
    setInterrupted(false);
    setName("");
    setDialog(next);
  }

  const title =
    dialog?.kind === "remove"
      ? `Remove ${dialog.account.name}?`
      : dialog?.kind === "sign-in"
        ? `Sign in to ${dialog.account.name}`
        : "Add account";
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2
          id={headingId}
          className="text-xs font-medium tracking-wide text-muted-foreground uppercase"
        >
          Accounts
        </h2>
        <Button
          ref={addButton}
          size="sm"
          variant="ghost"
          aria-label="Add account"
          onClick={(event) => open({ kind: "add" }, event.currentTarget)}
        >
          <PlusIcon aria-hidden />
          Add
        </Button>
      </div>
      <ul className="@container grid grid-cols-[minmax(0,1fr)_auto_auto_auto] gap-x-1 divide-y divide-border rounded-xl border border-border">
        <li className={rowClassName}>
          <span className="font-medium">Default</span>
          {preferenceStar("Default", null)}
        </li>
        {accounts.data?.map((row) => (
          <li key={row.id} className={rowClassName}>
            <span className="truncate font-medium">{row.name}</span>
            {preferenceStar(row.name, row.id)}
            <Button
              size="icon-sm"
              variant="ghost"
              className={actionClassName}
              aria-label={`Sign in to ${row.name}`}
              tooltip={`Sign in to ${row.name}`}
              onClick={(event) => open({ kind: "sign-in", account: row }, event.currentTarget)}
            >
              <LogInIcon className="@[24rem]:hidden" aria-hidden />
              <span className="hidden @[24rem]:inline">Sign in</span>
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              className={actionClassName}
              aria-label={`Remove ${row.name}`}
              tooltip={`Remove ${row.name}`}
              onClick={(event) => open({ kind: "remove", account: row }, event.currentTarget)}
            >
              <Trash2Icon className="@[24rem]:hidden" aria-hidden />
              <span className="hidden @[24rem]:inline">Remove</span>
            </Button>
          </li>
        ))}
      </ul>
      {preferenceError && (
        <p role="alert" className="text-sm text-destructive">
          Couldn’t save the preferred account in this browser.
        </p>
      )}
      {preference.id &&
        accounts.isSuccess &&
        !accounts.data.some(({ id }) => id === preference.id) && (
          <p className="text-sm text-muted-foreground">
            The preferred account is unavailable. Star an account to use it in new chats.
          </p>
        )}
      {accounts.isPending && <ContentSkeleton label="Loading accounts…" rows={1} />}
      {accounts.isError && (
        <p role="alert" className="text-sm text-muted-foreground">
          Couldn’t load accounts.{" "}
          <Button variant="link" size="sm" onClick={() => void accounts.refetch()}>
            Retry
          </Button>
        </p>
      )}

      <Dialog
        open={dialog !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen && !pending) setDialog(null);
        }}
      >
        <DialogContent
          role={dialog?.kind === "remove" ? "alertdialog" : "dialog"}
          className={
            dialog?.kind === "sign-in" ? "max-h-[85dvh] overflow-y-auto sm:max-w-3xl" : undefined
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
            <DialogDescription className={dialog?.kind === "remove" ? "wrap-anywhere" : "sr-only"}>
              {dialog?.kind === "remove"
                ? `This removes the profile from Triune and deletes only its saved sign-in on ${host.name}.`
                : `Manage the sign-in profile on ${host.name}.`}
            </DialogDescription>
          </DialogHeader>
          {dialog?.kind === "add" && (
            <form
              className="flex min-w-0 flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (!name.trim() || pending) return;
                create.mutate(name.trim(), {
                  onSuccess: (account) => setDialog({ kind: "sign-in", account }),
                });
              }}
            >
              <label className="flex flex-col gap-1.5">
                Name
                <Input
                  autoFocus
                  required
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  disabled={pending}
                />
              </label>
              {create.isError && (
                <p role="alert" className="text-sm text-destructive">
                  {create.error instanceof ApiError && create.error.status === 422
                    ? "Enter an account name of 1 to 64 characters."
                    : "Couldn’t add this account."}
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
                <Button type="submit" loading={pending} disabled={!name.trim() || pending}>
                  Add account
                </Button>
              </DialogFooter>
            </form>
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
                  disabled={pending}
                  onClick={() =>
                    remove.mutate(dialog.account.id, { onSuccess: () => setDialog(null) })
                  }
                >
                  Remove account
                </Button>
              </DialogFooter>
            </>
          )}
          {dialog?.kind === "sign-in" &&
            (interrupted ? (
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
            ) : (
              <HarnessLogin
                hostId={host.host_id}
                slug={harness === "codex-native" ? "codex" : "claude"}
                accountId={dialog.account.id}
                onExit={(completed) => {
                  if (completed) {
                    refreshAccounts();
                    setDialog(null);
                  } else setInterrupted(true);
                }}
              />
            ))}
        </DialogContent>
      </Dialog>
    </section>
  );
}
