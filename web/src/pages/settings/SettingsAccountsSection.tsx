// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useRef, useState } from "react";
import { PlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ContentSkeleton } from "@/components/ui/loading";
import { useAccountOverview, type AccountInventory } from "@/hooks/useAccountOverview";
import { supportsHarnessAccounts, type HarnessAccountHarness } from "@/hooks/useHarnessAccounts";
import { AccountManagementDialog, type AccountDialog } from "./AccountManagementDialog";
import { HarnessAccountsSettings, canAddProfile } from "./HarnessAccountsSettings";

interface Target {
  inventory: AccountInventory;
  dialog: AccountDialog;
}

export function SettingsAccountsSection({ harnessId }: { harnessId: string }) {
  if (!supportsHarnessAccounts(harnessId)) return null;
  return <HarnessOverview key={harnessId} harness={harnessId} />;
}

function HarnessOverview({ harness }: { harness: HarnessAccountHarness }) {
  const overview = useAccountOverview(harness);
  return <Accounts key={overview.viewerId} overview={overview} />;
}

function Accounts({ overview }: { overview: ReturnType<typeof useAccountOverview> }) {
  const {
    groups: [group],
    directory,
    machines,
    loading,
    error,
    refresh,
  } = overview;
  const { harness, inventories } = group;
  const [adding, setAdding] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);
  const [message, setMessage] = useState("");
  const addButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const triggerRow = useRef<HTMLElement | null>(null);
  const restoringFocus = useRef(false);
  const [unconfirmed, setUnconfirmed] = useState(new Set<string>());
  const targetKey = JSON.stringify([harness, target?.inventory.host.host_id]);
  function restoreFocus() {
    const button = trigger.current;
    // A successful sign-in replaces the action with a status in the same row.
    const replacement = Array.from(
      triggerRow.current?.querySelectorAll<HTMLElement>("[data-account-host]") ?? [],
    ).find((chip) => chip.dataset.accountHost === button?.dataset.accountHost);
    const destination =
      button?.isConnected && !button.disabled
        ? button
        : replacement?.isConnected
          ? replacement
          : addButton.current;
    restoringFocus.current = true;
    try {
      destination?.focus({ preventScroll: true });
    } finally {
      restoringFocus.current = false;
    }
  }

  function open(next: Target, button: HTMLButtonElement) {
    setMessage("");
    trigger.current = button;
    triggerRow.current = button.closest<HTMLElement>("[data-account-row]");
    setAdding(false);
    setTarget(next);
  }

  const eligible = inventories.filter((item) => canAddProfile(item, harness));
  function add(inventory: AccountInventory) {
    if (addButton.current) open({ inventory, dialog: { kind: "add" } }, addButton.current);
  }
  const inventory = inventories.find(
    (item) => item.host.host_id === target?.inventory.host.host_id,
  );

  if (loading && !target) return <ContentSkeleton label="Loading accounts…" rows={2} />;
  if (!error && !machines.length && !target)
    return (
      <p className="text-ui text-muted-foreground">
        Connect a personal machine that supports account profiles.
      </p>
    );

  return (
    <div className="flex min-w-0 flex-col gap-5 text-ui">
      {error && (
        <p role="alert">
          {error}{" "}
          <Button variant="link" onClick={() => void refresh()}>
            Retry
          </Button>
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-[1_1_15rem] text-muted-foreground">
          Star an account for new chats. Sign in separately on each machine.
        </p>
        <Button
          ref={addButton}
          size="sm"
          variant="secondary"
          disabled={!!error || !eligible.length}
          onClick={() => {
            trigger.current = null;
            triggerRow.current = null;
            if (eligible.length === 1) add(eligible[0]);
            else setAdding(true);
          }}
        >
          <PlusIcon aria-hidden />
          Add account
        </Button>
      </div>
      {message && (
        <p role="alert" className="wrap-anywhere text-destructive">
          {message}
        </p>
      )}
      {!error && (
        <HarnessAccountsSettings
          group={group}
          directory={directory}
          onChipFocus={(event) => {
            // Keep the restored chip’s tooltip from covering the row menu on phones.
            if (restoringFocus.current) event.preventDefault();
          }}
          open={(item, dialog, button) => open({ inventory: item, dialog }, button)}
        />
      )}
      {adding && (
        <Dialog open onOpenChange={setAdding}>
          <DialogContent
            className="max-h-[85dvh] overflow-y-auto"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (!trigger.current) restoreFocus();
            }}
          >
            <DialogHeader>
              <DialogTitle>Add account</DialogTitle>
              <DialogDescription>Where do you want to sign in?</DialogDescription>
            </DialogHeader>
            <div className="flex min-w-0 flex-col gap-2">
              {eligible.map((item) => (
                <Button
                  variant="outline"
                  key={item.host.host_id}
                  className="h-auto min-h-10 justify-start whitespace-normal"
                  onClick={() => add(item)}
                >
                  <span className="wrap-anywhere">{item.host.name}</span>
                </Button>
              ))}
              {!eligible.length && <p role="status">No machine available.</p>}
            </div>
          </DialogContent>
        </Dialog>
      )}
      {target && (
        <AccountManagementDialog
          unconfirmed={unconfirmed.has(targetKey)}
          setUnconfirmed={(value) =>
            setUnconfirmed((previous) => {
              const next = new Set(previous);
              if (value) next.add(targetKey);
              else next.delete(targetKey);
              return next;
            })
          }
          initial={target.dialog}
          harness={harness}
          directory={directory}
          inventories={inventories}
          inventory={
            !error && inventory
              ? inventory
              : {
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
      )}
    </div>
  );
}
