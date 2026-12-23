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
import {
  useAccountOverview,
  type AccountGroup,
  type AccountInventory,
} from "@/hooks/useAccountOverview";
import type { HarnessAccountHarness } from "@/hooks/useHarnessAccounts";
import { ComposerAgentIcon } from "@/shell/NewChatDialog";
import { AccountManagementDialog, type AccountDialog } from "./AccountManagementDialog";
import { HarnessAccountsSettings, canAddProfile } from "./HarnessAccountsSettings";

function HarnessLabel({ harness }: { harness: HarnessAccountHarness }) {
  const name = harness === "codex-native" ? "Codex" : "Claude";
  return (
    <>
      <ComposerAgentIcon agent={{ name, harness }} />
      {name}
    </>
  );
}

interface Target {
  harness: HarnessAccountHarness;
  inventory: AccountInventory;
  dialog: AccountDialog;
}

export function SettingsAccountsSection() {
  const overview = useAccountOverview();
  return <Accounts key={overview.viewerId} overview={overview} />;
}

function Accounts({ overview }: { overview: ReturnType<typeof useAccountOverview> }) {
  const { groups, directory, machines, loading, error, refresh } = overview;
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<HarnessAccountHarness | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [message, setMessage] = useState("");
  const addButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const triggerRow = useRef<HTMLElement | null>(null);
  const restoringFocus = useRef(false);
  const [unconfirmed, setUnconfirmed] = useState(new Set<string>());
  const targetKey = JSON.stringify([target?.harness, target?.inventory.host.host_id]);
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

  function eligible(group: AccountGroup) {
    return group.inventories.filter((item) => canAddProfile(item, group.harness));
  }
  function add(group: AccountGroup, inventory: AccountInventory) {
    if (addButton.current)
      open({ harness: group.harness, inventory, dialog: { kind: "add" } }, addButton.current);
  }
  const chosen = groups.find((group) => group.harness === selected);
  const active = groups.find((group) => group.harness === target?.harness);
  const inventory = active?.inventories.find(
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
          disabled={!!error || !groups.some((group) => eligible(group).length)}
          onClick={() => {
            trigger.current = null;
            triggerRow.current = null;
            setSelected(null);
            setAdding(true);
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
      {!error &&
        groups.map((group) => (
          <section
            key={group.harness}
            aria-labelledby={group.harness + "-accounts"}
            className="flex min-w-0 flex-col gap-2"
          >
            <h3 id={group.harness + "-accounts"} className="flex items-center gap-2 font-medium">
              <HarnessLabel harness={group.harness} />
            </h3>
            <HarnessAccountsSettings
              group={group}
              directory={directory}
              onChipFocus={(event) => {
                // Keep the restored chip’s tooltip from covering the row menu on phones.
                if (restoringFocus.current) event.preventDefault();
              }}
              open={(item, dialog, button) =>
                open({ harness: group.harness, inventory: item, dialog }, button)
              }
            />
          </section>
        ))}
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
              <DialogDescription>
                {chosen ? "Where do you want to sign in?" : "Choose a harness."}
              </DialogDescription>
            </DialogHeader>
            <div className="flex min-w-0 flex-col gap-2">
              {chosen ? (
                <>
                  {eligible(chosen).map((item) => (
                    <Button
                      variant="outline"
                      key={item.host.host_id}
                      className="h-auto min-h-10 justify-start whitespace-normal"
                      onClick={() => add(chosen, item)}
                    >
                      <span className="wrap-anywhere">{item.host.name}</span>
                    </Button>
                  ))}
                  {!eligible(chosen).length && <p role="status">No machine available.</p>}
                  <Button variant="ghost" onClick={() => setSelected(null)}>
                    Back
                  </Button>
                </>
              ) : (
                groups.map((group) => {
                  const options = eligible(group);
                  return (
                    <Button
                      variant="outline"
                      key={group.harness}
                      className="justify-start"
                      disabled={!options.length}
                      onClick={() =>
                        options.length === 1 ? add(group, options[0]) : setSelected(group.harness)
                      }
                    >
                      <HarnessLabel harness={group.harness} />
                    </Button>
                  );
                })
              )}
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
          harness={target.harness}
          directory={directory}
          inventories={active?.inventories ?? []}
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
