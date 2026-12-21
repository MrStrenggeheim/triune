import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpFromLineIcon,
  ChevronRightIcon,
  DownloadIcon,
  GlobeIcon,
  KeyRoundIcon,
  LockKeyholeIcon,
  PlusIcon,
  SearchIcon,
  VaultIcon,
  EllipsisIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ContentSkeleton } from "@/components/ui/loading";
import { VaultAccounts } from "@/components/VaultAccounts";
import { triggerBrowserDownload } from "@/hooks/useFileContent";
import { useViewerId } from "@/hooks/useViewerId";
import {
  createVault,
  hasVault,
  restoreVault,
  unlockVault,
  VaultError,
  type Vault,
} from "@/lib/vault";
import { VaultItemDialog } from "./VaultItemDialog";
import { VaultCommandAccess } from "./VaultCommandAccess";

const idleMs = 5 * 60_000;

export function SettingsVaultSection() {
  const viewer = useViewerId();
  return viewer ? <VaultPage key={viewer} /> : <ContentSkeleton label="Loading Vault" />;
}

function VaultPage() {
  const [exists, setExists] = useState<boolean>();
  const [vault, setVault] = useState<Vault>();
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<string | null>(null);
  const [commandItem, setCommandItem] = useState<string>();
  const verifiedAt = useRef(0);
  const [operation, setOperation] = useState<"password" | "restore">();
  const active = useRef<Vault | undefined>(undefined);
  const mounted = useRef(false);

  const lock = useCallback((message = "") => {
    active.current?.lock();
    active.current = undefined;
    verifiedAt.current = 0;
    setQuery("");
    setEditing(null);
    setCommandItem(undefined);
    setOperation(undefined);
    setVault(undefined);
    setError(message);
  }, []);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    void hasVault().then(
      (value) => {
        if (!cancelled) setExists(value);
      },
      () => {
        if (!cancelled)
          setError("Couldn’t open Vault storage. Check browser permissions and try again.");
      },
    );
    return () => {
      cancelled = true;
      mounted.current = false;
      active.current?.lock();
    };
  }, [attempt]);

  useEffect(() => {
    if (!vault) return;
    let timer: number;
    let last = Date.now();
    const expire = () => lock("Locked after five minutes of inactivity.");
    const activity = () => {
      if (Date.now() - last >= idleMs) return expire();
      last = Date.now();
      window.clearTimeout(timer);
      timer = window.setTimeout(expire, idleMs);
    };
    const leave = () => lock();
    const visibility = () => {
      if (document.hidden) verifiedAt.current = 0;
      else if (Date.now() - last >= idleMs) expire();
    };
    activity();
    window.addEventListener("pointerdown", activity, true);
    window.addEventListener("keydown", activity, true);
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", activity, true);
      window.removeEventListener("keydown", activity, true);
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [vault, lock]);

  function opened(next: Vault) {
    if (!mounted.current) {
      next.lock();
      return;
    }
    active.current = next;
    verifiedAt.current = Date.now();
    setError("");
    setExists(true);
    setVault(next);
  }

  function download() {
    if (!vault) return;
    try {
      const file = new Blob([vault.backup()], { type: "application/json" });
      triggerBrowserDownload(file, `triune-vault-${new Date().toISOString().slice(0, 10)}.json`);
      setError("");
    } catch {
      setError("Couldn’t download the encrypted backup. Try again.");
    }
  }

  const entries = vault && !vault.locked ? vault.entries() : [];
  const term = query.trim().toLocaleLowerCase();
  const matches = entries
    .filter((item) =>
      [item.name, item.username, item.url, item.kind === "login" ? "login" : "API key"].some(
        (text) => text.toLocaleLowerCase().includes(term),
      ),
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <section className="min-w-0 space-y-6">
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="settings-page-title text-2xl font-semibold">Vault</h1>
        {vault && (
          <>
            <Button onClick={() => setEditing("")}>
              <PlusIcon aria-hidden /> Add
            </Button>
            <Button className="ml-auto" variant="secondary" onClick={() => lock()}>
              <LockKeyholeIcon aria-hidden /> Lock
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon-sm" variant="ghost" aria-label="Vault options">
                  <EllipsisIcon aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="bottom">
                <DropdownMenuItem onSelect={download}>
                  <DownloadIcon aria-hidden />
                  Download encrypted backup
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setOperation("restore")}>
                  <ArrowUpFromLineIcon aria-hidden />
                  Restore backup
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setOperation("password")}>
                  <KeyRoundIcon aria-hidden />
                  Change vault password
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </header>
      {error && (
        <p
          role={exists === undefined ? "alert" : "status"}
          className="text-ui text-muted-foreground"
        >
          {error}
        </p>
      )}
      {exists === undefined ? (
        error ? (
          <Button
            variant="outline"
            onClick={() => {
              setError("");
              setAttempt((n) => n + 1);
            }}
          >
            Retry
          </Button>
        ) : (
          <ContentSkeleton label="Loading private items" rows={2} />
        )
      ) : !vault ? (
        <VaultGate exists={exists} onOpen={opened} />
      ) : (
        <>
          <label className="relative block">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              className="pl-9"
              placeholder="Search Vault"
              aria-label="Search Vault"
              autoComplete="off"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <section aria-label="Private items" className="space-y-2">
            <h2 className="text-sm font-medium">Private items</h2>
            {matches.length ? (
              <ul className="-mx-2 divide-y divide-border">
                {matches.map((item) => {
                  const Icon = item.kind === "login" ? GlobeIcon : KeyRoundIcon;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        className="focus-control flex min-h-11 w-full items-center gap-3 rounded-lg px-2 py-2 text-left text-ui hover:bg-[var(--workspace-control-hover)]"
                        onClick={() => setEditing(item.id)}
                      >
                        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{item.name}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {[
                              item.kind === "login" ? "Login" : "API key",
                              item.username || item.url,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </span>
                        <ChevronRightIcon
                          aria-hidden
                          className="size-4 shrink-0 text-muted-foreground"
                        />
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-ui text-muted-foreground">
                {term ? "No matching private items." : "Choose Add to save a login or API key."}
              </p>
            )}
            <p className="pt-1 text-xs text-muted-foreground">
              To let an agent run a specific operation, open an item and choose Use with commands.
              Private items lock when you leave or after five minutes of inactivity.
            </p>
          </section>
          <VaultCommandAccess
            verifiedAt={verifiedAt.current}
            vault={vault}
            query={term}
            createFor={commandItem}
            dismissCreate={() => setCommandItem(undefined)}
            onLock={lock}
          />
          {editing !== null && (
            <VaultItemDialog
              vault={vault}
              item={entries.find((item) => item.id === editing)}
              verifiedAt={verifiedAt}
              onCommands={(id) => {
                setEditing(null);
                setCommandItem(id);
              }}
              onClose={(changed) => {
                if (changed) setQuery("");
                setEditing(null);
              }}
              onLock={lock}
            />
          )}
          {operation && (
            <VaultSettingsDialog
              vault={vault}
              restore={operation === "restore"}
              onClose={() => setOperation(undefined)}
              onLock={lock}
            />
          )}
        </>
      )}
      <section className="space-y-2 border-t border-border pt-5" aria-label="Connector accounts">
        <h2 className="text-sm font-medium">Connector accounts</h2>
        <VaultAccounts query={query.trim()} />
      </section>
    </section>
  );
}

async function readBackup(data: FormData) {
  const file = data.get("backup");
  if (!(file instanceof File) || !file.size || file.size > 6 * 1024 * 1024) {
    throw new VaultError("invalid", "Choose a Vault backup up to 6 MB.");
  }
  return file.text();
}

function BackupFile() {
  return (
    <label className="block space-y-1">
      <span>Encrypted backup</span>
      <Input required name="backup" type="file" accept=".json,application/json" />
    </label>
  );
}

function VaultGate({ exists, onOpen }: { exists: boolean; onOpen: (vault: Vault) => void }) {
  const [restore, setRestore] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const creating = !exists && !restore;
  const action = exists ? "Unlock" : restore ? "Restore backup" : "Create vault";
  const Icon = exists ? LockKeyholeIcon : VaultIcon;

  async function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const passphrase = String(data.get("passphrase") ?? "");
    if (creating && Array.from(passphrase).length < 15) {
      setError("Choose a vault password with at least 15 characters.");
      return;
    }
    if (creating && passphrase !== data.get("repeat")) {
      setError("The passwords don’t match.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (restore) {
        onOpen(await restoreVault(await readBackup(data), passphrase));
      } else {
        onOpen(await (exists ? unlockVault(passphrase) : createVault(passphrase)));
      }
    } catch (reason) {
      setError(
        reason instanceof VaultError ? reason.message : "Couldn’t open the vault. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      key={action}
      className="max-w-md space-y-4 text-ui"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(event.currentTarget);
      }}
    >
      <div className="space-y-1">
        <h2 className="flex items-center gap-2 text-sm font-medium">
          <Icon aria-hidden className="size-4" />
          {exists
            ? "Private items are locked"
            : restore
              ? "Restore your private items"
              : "Save logins and API keys"}
        </h2>
        <p className="text-muted-foreground">
          {exists
            ? "Enter your vault password to open your private items."
            : restore
              ? "Choose an encrypted backup and enter the password used to create it."
              : "Your browser encrypts private items before saving them to Triune. Keep your vault password safe. If you lose it, Triune can’t recover your items."}
        </p>
      </div>
      <fieldset disabled={busy} className="space-y-3">
        {restore && <BackupFile />}
        <label className="block space-y-1">
          <span>Vault password</span>
          <Input
            name="passphrase"
            type="password"
            autoComplete={creating ? "new-password" : "off"}
            maxLength={1024}
            required
            placeholder={creating ? "At least 15 characters" : undefined}
          />
        </label>
        {creating && (
          <label className="block space-y-1">
            <span>Confirm vault password</span>
            <Input
              name="repeat"
              type="password"
              autoComplete="new-password"
              maxLength={1024}
              required
            />
          </label>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" loading={busy}>
            {action}
          </Button>
          {!exists && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setRestore(!restore);
                setError("");
              }}
            >
              {!restore && <ArrowUpFromLineIcon aria-hidden />}
              {restore ? "Create a new vault" : "Restore backup"}
            </Button>
          )}
        </div>
      </fieldset>
    </form>
  );
}

function VaultSettingsDialog({
  vault,
  restore,
  onClose,
  onLock,
}: {
  vault: Vault;
  restore: boolean;
  onClose: () => void;
  onLock: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function change(form: HTMLFormElement) {
    const data = new FormData(form);
    const current = String(data.get("current") ?? "");
    const next = String(data.get("next") ?? "");
    if (!restore && Array.from(next).length < 15)
      return setError("Choose a vault password with at least 15 characters.");
    if (!restore && next !== data.get("repeat")) return setError("The new passwords don’t match.");
    if (!restore && current === next) return setError("Choose a different password.");
    setBusy(true);
    setError("");
    try {
      if (restore) {
        await vault.replaceFromBackup(
          await readBackup(data),
          String(data.get("backupPassword") ?? ""),
          current,
        );
        onLock("Backup restored. Unlock with your current password.");
      } else {
        await vault.changePassword(current, next);
        onLock("Password changed. Unlock with your new password.");
      }
    } catch (reason) {
      if (vault.locked) onLock("Vault locked. Unlock it again to continue.");
      else setError(reason instanceof VaultError ? reason.message : "Couldn’t update Vault.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        className="max-h-[85dvh] overflow-y-auto text-ui sm:max-w-md"
        showCloseButton={!busy}
      >
        <DialogHeader>
          <DialogTitle>{restore ? "Restore backup" : "Change vault password"}</DialogTitle>
          <DialogDescription>
            {restore
              ? "This replaces all private items and revokes their command access. Changes since the backup will be lost. Your current vault password and connector accounts stay the same."
              : "Existing backups still use your previous password. Download a new backup after changing it. Triune can’t reset a lost password."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            void change(event.currentTarget);
          }}
        >
          <fieldset disabled={busy} className="space-y-3">
            <label className="block space-y-1">
              <span>Current password</span>
              <Input required type="password" name="current" autoComplete="off" maxLength={1024} />
            </label>
            {restore ? (
              <>
                <BackupFile />
                <label className="block space-y-1">
                  <span>Backup password</span>
                  <Input
                    required
                    type="password"
                    name="backupPassword"
                    autoComplete="off"
                    maxLength={1024}
                  />
                </label>
              </>
            ) : (
              <>
                <label className="block space-y-1">
                  <span>New password</span>
                  <Input
                    required
                    type="password"
                    name="next"
                    autoComplete="new-password"
                    placeholder="At least 15 characters"
                    maxLength={1024}
                  />
                </label>
                <label className="block space-y-1">
                  <span>Confirm new password</span>
                  <Input
                    required
                    type="password"
                    name="repeat"
                    autoComplete="new-password"
                    maxLength={1024}
                  />
                </label>
              </>
            )}
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
          </fieldset>
          <DialogFooter>
            <Button type="button" disabled={busy} variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant={restore ? "destructive" : "default"} loading={busy}>
              {restore ? "Replace private items" : "Change password"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
