// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useRef, useState } from "react";
import { PlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContentSkeleton } from "@/components/ui/loading";
import {
  useAccountOverview,
  type AccountInventory,
  type AccountRow,
} from "@/hooks/useAccountOverview";
import type { HarnessAccountHarness } from "@/hooks/useHarnessAccounts";
import type { HarnessIdentity, useHarnessIdentities } from "@/hooks/useHarnessIdentities";
import { AccountManagementDialog, type AccountDialog } from "./AccountManagementDialog";
import { AccountLine, canAddProfile, needsSetup } from "./HarnessAccountsSettings";

type Directory = ReturnType<typeof useHarnessIdentities>;

/** Accounts for one harness on one machine. */
export function SettingsAccountsSection({
  harness,
  hostId,
}: {
  harness: HarnessAccountHarness;
  hostId: string;
}) {
  const overview = useAccountOverview(harness, hostId);
  return <MachineAccounts key={overview.viewerId} overview={overview} />;
}

function useAccountDialog(
  harness: HarnessAccountHarness,
  directory: Directory,
  addButton?: React.RefObject<HTMLButtonElement | null>,
) {
  const [target, setTarget] = useState<{
    inventory: AccountInventory;
    dialog: AccountDialog;
  } | null>(null);
  const [message, setMessage] = useState("");
  const [unconfirmed, setUnconfirmed] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const triggerRow = useRef<HTMLElement | null>(null);

  function restoreFocus() {
    const button = trigger.current;
    // A successful sign-in replaces the action with a status in the same row.
    const status = triggerRow.current?.querySelector<HTMLElement>("[data-account-status]");
    const destination =
      button?.isConnected && !button.disabled
        ? button
        : status?.isConnected
          ? status
          : addButton?.current;
    destination?.focus({ preventScroll: true });
  }

  return {
    open(inventory: AccountInventory, dialog: AccountDialog, button: HTMLButtonElement) {
      setMessage("");
      trigger.current = button;
      triggerRow.current = button.closest<HTMLElement>("[data-account-row]");
      setTarget({ inventory, dialog });
    },
    isOpen: target !== null,
    message: message && (
      <p role="alert" className="wrap-anywhere text-destructive">
        {message}
      </p>
    ),
    // A failed refresh leaves the dialog open without a usable target.
    render: (current: AccountInventory | null) =>
      target && (
        <AccountManagementDialog
          unconfirmed={unconfirmed}
          setUnconfirmed={setUnconfirmed}
          initial={target.dialog}
          harness={harness}
          directory={directory}
          inventory={
            current ?? {
              ...target.inventory,
              host: {
                host_id: target.inventory.host.host_id,
                name: target.inventory.host.name,
                status: "unavailable",
              },
              accounts: [],
            }
          }
          restoreFocus={restoreFocus}
          close={(problem) => {
            setMessage(problem ?? "");
            setTarget(null);
          }}
        />
      ),
  };
}

const accountList = "divide-y divide-border rounded-xl border border-border";

function MachineAccounts({ overview }: { overview: ReturnType<typeof useAccountOverview> }) {
  const {
    harness,
    directory,
    inventory,
    rows,
    supported,
    preferredElsewhere,
    loading,
    error,
    refresh,
  } = overview;
  const { host } = inventory;
  const online = host.status === "online";
  const setup = needsSetup(host, harness);
  const canAdd = !error && canAddProfile(inventory, harness);
  const addButton = useRef<HTMLButtonElement>(null);
  const dialog = useAccountDialog(harness, directory, addButton);

  if (loading && !dialog.isOpen) return <ContentSkeleton label="Loading accounts…" rows={2} />;

  let empty: string | undefined;
  if (!supported) empty = "Separate accounts aren’t available on this machine.";
  else if (setup) empty = "Finish setup to add accounts.";
  else if (!online) empty = "Accounts appear when this machine reconnects.";
  else if (!inventory.loading && !inventory.error) empty = "No accounts yet.";

  return (
    <div className="flex min-w-0 flex-col gap-3 text-ui">
      {error && (
        <p role="alert">
          {error}{" "}
          <Button variant="link" onClick={() => void refresh()}>
            Retry
          </Button>
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-[1_1_15rem]">
          <h4 className="font-medium">Accounts</h4>
          {rows.length > 0 && (
            <p className="text-muted-foreground">
              The star picks the account for new chats on every machine.
            </p>
          )}
        </div>
        {online && supported && (
          <Button
            ref={addButton}
            size="sm"
            variant="secondary"
            disabled={!canAdd}
            onClick={(event) => dialog.open(inventory, { kind: "add" }, event.currentTarget)}
          >
            <PlusIcon aria-hidden />
            Add account
          </Button>
        )}
      </div>
      {dialog.message}
      {!error && preferredElsewhere && (
        <PreferredElsewhere
          key={preferredElsewhere.id}
          identity={preferredElsewhere}
          directory={directory}
          link={
            canAdd
              ? (button) =>
                  dialog.open(inventory, { kind: "link", identity: preferredElsewhere }, button)
              : undefined
          }
        />
      )}
      {inventory.error && !setup && (
        <p role="alert">
          Couldn’t load profiles.{" "}
          <Button variant="link" onClick={() => void inventory.refresh()}>
            Retry
          </Button>
        </p>
      )}
      {!error &&
        (rows.length ? (
          <ul className={accountList}>
            {rows.map((row) => (
              <AccountLine
                key={row.key}
                row={row}
                harness={harness}
                directory={directory}
                open={dialog.open}
              />
            ))}
          </ul>
        ) : (
          empty && <p className="text-muted-foreground">{empty}</p>
        ))}
      {inventory.loading && <ContentSkeleton label="Loading profiles…" rows={1} />}
      {dialog.render(error ? null : inventory)}
    </div>
  );
}

/** Keep a global preference visible where it has no local account to star. */
function PreferredElsewhere({
  identity,
  directory,
  link,
}: {
  identity: HarnessIdentity;
  directory: Directory;
  link?: (button: HTMLButtonElement) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function clear() {
    setPending(true);
    setError("");
    try {
      await directory.update(identity.id, { preferred: false });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Couldn’t save preference.");
      setPending(false);
    }
  }
  return (
    <div
      role="note"
      data-testid="preferred-elsewhere"
      className="flex min-w-0 flex-wrap items-center gap-2 rounded-xl border border-border px-3 py-2"
    >
      <p className="min-w-0 flex-[1_1_15rem] wrap-anywhere">
        New chats on every machine use <span className="font-medium">{identity.name}</span>. It
        isn’t linked on this machine yet.
      </p>
      <div className="flex items-center gap-1">
        {link && (
          <Button size="sm" variant="secondary" onClick={(event) => link(event.currentTarget)}>
            Link here
          </Button>
        )}
        <Button size="sm" variant="ghost" loading={pending} onClick={() => void clear()}>
          Clear preference
        </Button>
      </div>
      {error && (
        <p role="alert" className="w-full text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** Saved accounts whose linked machines are all gone, so no machine tab lists them. */
export function RemovedMachineAccounts({
  harness,
  identities,
  directory,
}: {
  harness: HarnessAccountHarness;
  identities: HarnessIdentity[];
  directory: Directory;
}) {
  const dialog = useAccountDialog(harness, directory);
  const rows = identities.map((identity): AccountRow => {
    const [profile] = identity.profiles;
    const unavailable = async () => {
      throw new Error("Machine unavailable.");
    };
    return {
      key: identity.id,
      name: identity.name,
      identity,
      source: {
        host: { host_id: profile.host_id, name: profile.host_id, status: "unavailable" },
        accounts: [],
        loading: false,
        error: null,
        refresh: async () => {},
        checkSignIn: unavailable,
        machineSignedIn: undefined,
        accountId: profile.account_id,
        account: null,
        signedIn: null,
      },
    };
  });
  return (
    <div className="flex min-w-0 flex-col gap-3 text-ui">
      {dialog.message}
      <ul className={accountList}>
        {rows.map((row) => (
          <AccountLine
            key={row.key}
            row={row}
            harness={harness}
            directory={directory}
            open={dialog.open}
            removed
          />
        ))}
      </ul>
      {dialog.render(null)}
    </div>
  );
}
