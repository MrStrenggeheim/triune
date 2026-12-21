import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { CopyIcon, EyeIcon, EyeOffIcon, Trash2Icon } from "lucide-react";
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
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { VaultError, type Vault, type VaultEntry } from "@/lib/vault";

type SecretRequest = "reveal" | "copy";
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function VaultItemDialog({
  vault,
  item,
  verifiedAt,
  onClose,
  onLock,
}: {
  vault: Vault;
  item?: VaultEntry;
  verifiedAt: MutableRefObject<number>;
  onClose: (changed?: boolean) => void;
  onLock: (message: string) => void;
}) {
  const [mode, setMode] = useState<"view" | "edit" | "delete">(item ? "view" : "edit");
  const [kind, setKind] = useState(item?.kind ?? "login");
  const [pending, setPending] = useState<SecretRequest>();
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const visibility = useRef(0);
  const login = kind === "login";
  const label = login ? "Password" : "API key";
  const entry =
    item && !vault.locked ? vault.entries().find((row) => row.id === item.id) : undefined;

  useEffect(() => {
    active.current = true;
    const hide = () => {
      visibility.current++;
      setRevealed(false);
    };
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", hide);
    return () => {
      active.current = false;
      window.removeEventListener("blur", hide);
      document.removeEventListener("visibilitychange", hide);
    };
  }, []);

  useEffect(() => {
    if (!revealed) return;
    const timer = window.setTimeout(() => setRevealed(false), 15_000);
    return () => window.clearTimeout(timer);
  }, [revealed]);

  function changeMode(next: typeof mode) {
    setRevealed(false);
    setPending(undefined);
    setNotice("");
    setError("");
    setMode(next);
  }

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
    } catch (reason) {
      if (!active.current) return;
      if (vault.locked) {
        onLock("Vault locked. Unlock it again to continue.");
        return;
      }
      setError(
        reason instanceof VaultError ? reason.message : "Couldn’t complete that action. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  function requestSecret(request: SecretRequest, passphrase?: string) {
    if (!entry || vault.locked) return;
    setRevealed(false);
    if (!passphrase && Date.now() - verifiedAt.current >= 60_000) {
      setError("");
      setNotice("");
      setPending(request);
      return;
    }
    const started = visibility.current;
    void run(async () => {
      if (passphrase) {
        await vault.verify(passphrase);
        if (!active.current || vault.locked || document.hidden || visibility.current !== started)
          return;
        verifiedAt.current = Date.now();
        setPending(undefined);
      }
      await vault.recordUse(entry.id, request);
      if (!active.current || vault.locked || document.hidden || visibility.current !== started)
        return;
      if (request === "copy") {
        try {
          await navigator.clipboard.writeText(entry.secret);
        } catch {
          setError("Clipboard access was denied. Allow it in your browser and try again.");
          return;
        }
        setNotice("Copied. Clipboard history may keep a copy.");
      }
      if (request === "reveal") {
        setRevealed(true);
      }
    });
  }

  function secretRow(value: string, title: string) {
    const visible = revealed;
    return (
      <div className="flex items-center gap-2 py-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs text-muted-foreground">{title}</div>
          {visible ? (
            <code className="block max-h-32 overflow-auto text-ui whitespace-pre-wrap wrap-anywhere select-text">
              {value}
            </code>
          ) : (
            <span aria-label="Hidden value">••••••••</span>
          )}
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={`${visible ? "Hide" : "Reveal"} ${title}`}
          disabled={busy}
          onClick={() => (visible ? setRevealed(false) : requestSecret("reveal"))}
        >
          {visible ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={`Copy ${title}`}
          disabled={busy}
          onClick={() => requestSecret("copy")}
        >
          <CopyIcon aria-hidden />
        </Button>
      </div>
    );
  }

  function save(form: HTMLFormElement) {
    const data = new FormData(form);
    const text = (key: string) => String(data.get(key) ?? "");
    const name = text("name").trim();
    if (!name) {
      setError("Enter a name for this item.");
      return;
    }
    const url = text("url").trim();
    if (url) {
      try {
        const parsed = new URL(url);
        if (
          parsed.protocol !== "https:" ||
          parsed.username ||
          parsed.password ||
          parsed.search ||
          parsed.hash
        ) {
          setError("Use an HTTPS address without credentials, query or fragment.");
          return;
        }
      } catch {
        setError("Enter an HTTPS address.");
        return;
      }
    }
    void run(async () => {
      await vault.save(
        {
          kind,
          name,
          url,
          username: text("username").trim(),
          secret: text("secret") || entry?.secret || "",
          notes: text("notes"),
        },
        entry?.id,
      );
      onClose(true);
    });
  }

  const heading = pending
    ? "Verify your password"
    : mode === "delete"
      ? "Delete item?"
      : mode === "view"
        ? entry?.name
        : entry
          ? "Edit item"
          : "Add item";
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
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setRevealed(false);
        }}
      >
        <DialogHeader>
          <DialogTitle className="pr-6 wrap-anywhere">{heading}</DialogTitle>
          <DialogDescription>
            {pending
              ? "Enter your vault password to continue."
              : mode === "delete"
                ? `Remove ${entry?.name} and its history from Vault? Existing backups will keep their copies.`
                : mode === "view"
                  ? `${login ? "Login" : "API key"} · Updated ${timestamp.format(entry?.updatedAt)}`
                  : "Private items aren’t shared with agents."}
          </DialogDescription>
        </DialogHeader>
        {pending ? (
          <form
            className="space-y-4"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              requestSecret(pending, String(new FormData(form).get("passphrase") ?? ""));
              form.reset();
            }}
          >
            <label className="block space-y-1">
              <span>Vault password</span>
              <Input
                type="password"
                autoComplete="off"
                name="passphrase"
                required
                maxLength={1024}
              />
            </label>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => changeMode("view")}
              >
                Cancel
              </Button>
              <Button type="submit" loading={busy}>
                {pending === "copy" ? "Verify and copy" : "Verify and reveal"}
              </Button>
            </DialogFooter>
          </form>
        ) : mode === "edit" ? (
          <form
            className="space-y-4"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              save(event.currentTarget);
            }}
          >
            <fieldset disabled={busy} className="space-y-3">
              {!entry && (
                <SegmentedControl aria-label="Item type">
                  <SegmentedControlItem
                    label="Login"
                    active={login}
                    onClick={() => setKind("login")}
                  >
                    Login
                  </SegmentedControlItem>
                  <SegmentedControlItem
                    label="API key"
                    active={!login}
                    onClick={() => setKind("apiKey")}
                  >
                    API key
                  </SegmentedControlItem>
                </SegmentedControl>
              )}
              <label className="block space-y-1">
                <span>Name</span>
                <Input
                  name="name"
                  required
                  maxLength={256}
                  defaultValue={entry?.name}
                  placeholder={login ? "Work email" : "Project key"}
                />
              </label>
              <label className="block space-y-1">
                <span>{login ? "Website" : "Service URL"} (optional)</span>
                <Input
                  name="url"
                  type="url"
                  maxLength={2048}
                  defaultValue={entry?.url}
                  placeholder="https://example.com"
                />
              </label>
              {login && (
                <label className="block space-y-1">
                  <span>Username or email</span>
                  <Input
                    name="username"
                    required
                    maxLength={512}
                    defaultValue={entry?.username}
                    spellCheck={false}
                    autoCapitalize="none"
                  />
                </label>
              )}
              <label className="block space-y-1">
                <span>{entry ? `New ${login ? "password" : "API key"}` : label}</span>
                <Input
                  key={kind}
                  type="password"
                  name="secret"
                  autoComplete="new-password"
                  maxLength={16384}
                  required={!entry}
                  placeholder={entry ? "Leave blank to keep the current value" : undefined}
                />
              </label>
              <label className="block space-y-1">
                <span>Notes (optional)</span>
                <Textarea
                  name="notes"
                  maxLength={8192}
                  defaultValue={entry?.notes}
                  className="max-h-32"
                />
              </label>
            </fieldset>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => (entry ? changeMode("view") : onClose())}
              >
                Cancel
              </Button>
              <Button type="submit" loading={busy}>
                {entry ? "Save changes" : "Save item"}
              </Button>
            </DialogFooter>
          </form>
        ) : mode === "delete" && entry ? (
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => changeMode("view")}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              loading={busy}
              onClick={() =>
                void run(async () => {
                  await vault.remove(entry.id);
                  onClose(true);
                })
              }
            >
              Delete item
            </Button>
          </DialogFooter>
        ) : (
          entry && (
            <>
              <div className="space-y-2 wrap-anywhere">
                {entry.url && (
                  <div>
                    <p className="text-xs text-muted-foreground">
                      {login ? "Website" : "Service URL"}
                    </p>
                    {entry.url}
                  </div>
                )}
                {entry.username && (
                  <div>
                    <p className="text-xs text-muted-foreground">Username or email</p>
                    {entry.username}
                  </div>
                )}
                {secretRow(entry.secret, label)}
                {entry.notes && (
                  <div>
                    <p className="text-xs text-muted-foreground">Notes</p>
                    <p className="whitespace-pre-wrap">{entry.notes}</p>
                  </div>
                )}
                <details className="border-t border-border pt-3">
                  <summary className="cursor-pointer">Recent activity</summary>
                  {entry.usage.length ? (
                    entry.usage.map(({ action, at }) => (
                      <p
                        key={`${at}-${action}`}
                        className="mt-2 flex flex-wrap justify-between gap-2 text-xs"
                      >
                        <span>
                          {action === "edit"
                            ? "Edited"
                            : action === "copy"
                              ? "Copy requested"
                              : "Reveal requested"}
                        </span>
                        <time className="text-muted-foreground">{timestamp.format(at)}</time>
                      </p>
                    ))
                  ) : (
                    <p className="mt-2 text-xs text-muted-foreground">No activity yet.</p>
                  )}
                </details>
              </div>
              <div className="flex justify-between gap-2">
                <Button variant="ghost" disabled={busy} onClick={() => changeMode("delete")}>
                  <Trash2Icon aria-hidden /> Delete
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => changeMode("edit")}>
                  Edit
                </Button>
              </div>
            </>
          )
        )}
        {notice && (
          <p role="status" className="text-xs text-muted-foreground">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
