import { lazy, Suspense, useEffect, useRef, useState, type MutableRefObject } from "react";
import { CopyIcon, EyeIcon, EyeOffIcon, LogInIcon, TerminalIcon, Trash2Icon } from "lucide-react";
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
import {
  startVaultLogin,
  vaultLoginAvailable,
  VaultBrowserError,
  type VaultBrowserSession,
} from "@/lib/vaultLogin";

import { vaultWebsite } from "@/lib/vaultWebsite";

const VaultBrowser = lazy(() => import("./VaultBrowser"));
type SecretRequest = "reveal" | "copy" | "signIn";
const activityLabels = {
  copy: "Copy requested",
  reveal: "Reveal requested",
  edit: "Edited",
  signIn: "Sign-in requested",
};
const signInErrors: Record<VaultBrowserError["reason"], string> = {
  unavailable: "The private browser is unavailable. You can still copy this login manually.",
  wrong_origin: "The page changed address. Check the exact HTTPS sign-in page before trying again.",
  unsafe_action: "This form sends the login somewhere unexpected. Sign in manually.",
  ambiguous: "Vault couldn’t identify a single login form. Sign in manually.",
  incomplete: "The website requires another step. Sign in manually.",
  stale: "The page or account changed. Review the saved login before trying again.",
  not_login: "This page doesn’t look like an existing-account sign-in. Check the saved address.",
  manual: "Vault couldn’t safely fill this form. Sign in manually.",
  uncertain: "The site may have received this sign-in. Check before trying again.",
};
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function VaultItemDialog({
  vault,
  item,
  verifiedAt,
  onCommands,
  onClose,
  onLock,
}: {
  vault: Vault;
  item?: VaultEntry;
  verifiedAt: MutableRefObject<number>;
  onCommands: (itemId: string) => void;
  onClose: (changed?: boolean) => void;
  onLock: (message: string) => void;
}) {
  const [mode, setMode] = useState<"view" | "edit" | "delete" | "signIn">(item ? "view" : "edit");
  const [kind, setKind] = useState(item?.kind ?? "login");
  const [pending, setPending] = useState<SecretRequest>();
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const visibility = useRef(0);
  const signIn = useRef<AbortController | null>(null);
  const [browser, setBrowser] = useState<VaultBrowserSession>();
  const currentBrowser = useRef<VaultBrowserSession | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [available, setAvailable] = useState<boolean>();
  const [probe, setProbe] = useState(0);
  const login = kind === "login";
  const label = login ? "Password" : "API key";
  const entry =
    item && !vault.locked ? vault.entries().find((row) => row.id === item.id) : undefined;
  const website = entry?.kind === "login" && entry.username.trim() ? vaultWebsite(entry.url) : null;

  useEffect(() => {
    if (mode !== "signIn") return;
    let checking = true;
    void vaultLoginAvailable().then(
      (ready) => {
        if (checking) setAvailable(ready);
      },
      () => {
        if (checking) setAvailable(false);
      },
    );
    return () => {
      checking = false;
    };
  }, [mode, probe]);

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
      signIn.current?.abort();
      currentBrowser.current?.close();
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
    setAvailable(undefined);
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
    const websiteUse = request === "signIn";
    if (websiteUse && (!website || mode !== "signIn" || !available)) return;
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
      if (websiteUse && website) {
        const controller = new AbortController();
        signIn.current = controller;
        setWaiting(true);
        try {
          const result = await startVaultLogin(
            {
              url: website.href,
              origin: website.origin,
              ...vault.loginBinding(),
              username: entry.username,
              password: entry.secret,
              submit: true,
            },
            controller.signal,
          );
          if (!active.current || vault.locked || controller.signal.aborted) {
            result.close();
            return;
          }
          currentBrowser.current = result;
          setBrowser(result);
        } catch (reason) {
          if (active.current && !controller.signal.aborted) {
            setError(
              reason instanceof VaultBrowserError
                ? signInErrors[reason.reason]
                : signInErrors.uncertain,
            );
          }
        } finally {
          signIn.current = null;
          setWaiting(false);
        }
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

  if (browser && website) {
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="flex h-[92dvh] w-[96vw] max-w-[96vw] flex-col gap-3 p-3 sm:max-w-6xl"
        >
          <DialogHeader className="flex-row items-center justify-between gap-2">
            <div className="min-w-0">
              <DialogTitle>Private browser</DialogTitle>
              <DialogDescription>
                Isolated on your VPS. Closing ends this session.
              </DialogDescription>
            </div>
            <Button type="button" className="shrink-0" variant="outline" onClick={() => onClose()}>
              Close browser
            </Button>
          </DialogHeader>
          <Suspense fallback={<p role="status">Opening browser…</p>}>
            <VaultBrowser session={browser} origin={website.origin} />
          </Suspense>
        </DialogContent>
      </Dialog>
    );
  }

  const heading =
    mode === "signIn"
      ? available === false
        ? "Website sign-in unavailable"
        : "Sign in to this website?"
      : pending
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
            {mode === "signIn"
              ? "If you approve, Triune sends this username and password to an isolated browser on your VPS for one sign-in. Chats and agents won’t receive access."
              : pending
                ? "Enter your vault password to continue."
                : mode === "delete"
                  ? `Remove ${entry?.name}, its history and command access? Existing backups keep the private item.`
                  : mode === "view"
                    ? `${login ? "Login" : "API key"} · Updated ${timestamp.format(entry?.updatedAt)}`
                    : entry
                      ? "Saving changes revokes any commands using this item."
                      : "Only you can see this item. Command access requires separate approval."}
          </DialogDescription>
        </DialogHeader>
        {mode === "signIn" && entry && website && (
          <dl className="space-y-3">
            <div>
              <dt className="text-xs text-muted-foreground">Website</dt>
              <dd dir="ltr" className="font-medium wrap-anywhere">
                {website.origin}
                <span className="font-normal text-muted-foreground">{website.pathname}</span>
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Account</dt>
              <dd className="wrap-anywhere">
                <bdi>{entry.username}</bdi>
              </dd>
            </div>
          </dl>
        )}
        {mode === "signIn" && available && (
          <p className="text-muted-foreground">
            You can continue here after submission. The private browser closes after one minute of
            inactivity or five minutes total.
          </p>
        )}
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
                {pending === "signIn"
                  ? "Verify and sign in"
                  : pending === "copy"
                    ? "Verify and copy"
                    : "Verify and reveal"}
              </Button>
            </DialogFooter>
          </form>
        ) : mode === "signIn" && available === false ? (
          <>
            <p className="text-muted-foreground">
              The private browser is unavailable on this server. You can still copy this login
              manually.
            </p>
            <DialogFooter>
              <Button variant="outline" type="button" onClick={() => changeMode("view")}>
                Cancel
              </Button>

              <Button
                type="button"
                onClick={() => {
                  setAvailable(undefined);
                  setProbe((current) => current + 1);
                }}
              >
                Check again
              </Button>
            </DialogFooter>
          </>
        ) : mode === "signIn" && waiting ? (
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                signIn.current?.abort();
                changeMode("view");
              }}
            >
              Cancel request
            </Button>
          </DialogFooter>
        ) : mode === "signIn" ? (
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
              type="button"
              disabled={!website || !available}
              loading={busy}
              onClick={() => requestSecret("signIn")}
            >
              {available ? "Sign in once" : "Checking browser…"}
            </Button>
          </DialogFooter>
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
                  placeholder={login ? "https://example.com/login" : "https://example.com"}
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
                {login && !website && (
                  <p className="text-xs text-muted-foreground">
                    To sign in here, add a username and an exact HTTPS page on port 443.
                  </p>
                )}
                {entry.notes && (
                  <div>
                    <p className="text-xs text-muted-foreground">Notes</p>
                    <p className="whitespace-pre-wrap">{entry.notes}</p>
                  </div>
                )}
                <Button
                  type="button"
                  className="w-full justify-start"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => onCommands(entry.id)}
                >
                  <TerminalIcon aria-hidden /> Use with commands
                </Button>
                <details className="border-t border-border pt-3">
                  <summary className="cursor-pointer">Recent activity</summary>
                  {entry.usage.length ? (
                    entry.usage.map(({ action, at, site }) => (
                      <p
                        key={`${at}-${action}`}
                        className="mt-2 flex flex-wrap justify-between gap-2 text-xs"
                      >
                        <span>
                          {activityLabels[action]}
                          {site && (
                            <bdi dir="ltr" className="block text-muted-foreground wrap-anywhere">
                              {site}
                            </bdi>
                          )}
                        </span>
                        <time className="text-muted-foreground">{timestamp.format(at)}</time>
                      </p>
                    ))
                  ) : (
                    <p className="mt-2 text-xs text-muted-foreground">No activity yet.</p>
                  )}
                </details>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="ghost" disabled={busy} onClick={() => changeMode("delete")}>
                  <Trash2Icon aria-hidden /> Delete
                </Button>
                <Button
                  className="ml-auto"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => changeMode("edit")}
                >
                  Edit
                </Button>
                {website && (
                  <Button disabled={busy} onClick={() => changeMode("signIn")}>
                    <LogInIcon aria-hidden /> Sign in
                  </Button>
                )}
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
