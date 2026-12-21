// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useRef, useState } from "react";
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
import { unlockVault, VaultError, type Vault } from "@/lib/vault";
import {
  cliDefinition,
  commandDestination,
  commandOutput,
  decideVaultRequest,
  operationLabels,
  type VaultApproval,
  type VaultCommand,
  type VaultCommands,
  type VaultOperation,
} from "@/lib/vaultCommands";

const effects = { read: "Read", write: "Change", payment: "Payment", unknown: "Effect unknown" };
const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function Literal({ value }: { value: unknown }) {
  return (
    <pre
      dir="ltr"
      className="mt-1 max-h-52 overflow-auto rounded-lg bg-muted p-2 text-xs whitespace-pre-wrap wrap-anywhere"
    >
      {JSON.stringify(value, null, 2).replace(
        /[\p{Cf}]/gu,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
      )}
    </pre>
  );
}

export function VaultActionSummary({
  data,
  operation: op,
  supplied,
}: {
  data?: VaultCommands;
  operation: VaultOperation;
  supplied?: VaultApproval["arguments"];
}) {
  const cli = op.kind === "cli" ? cliDefinition(data, op) : undefined;
  const inputs = Object.entries(op.parameters ?? {});
  const argv = cli?.argv.map((arg) =>
    arg.replace(/\{([A-Za-z0-9_]+)\}/g, (token, key: string) =>
      op.arguments && Object.hasOwn(op.arguments, key) ? String(op.arguments[key]) : token,
    ),
  );
  const { repository, number, label } = op.arguments ?? {};
  const addLabel =
    cli?.id === "github-add-issue-label" &&
    cli.host === "api.github.com" &&
    repository &&
    number &&
    label &&
    argv?.includes("POST") &&
    argv.includes(`https://api.github.com/repos/${repository}/issues/${number}/labels`) &&
    argv.includes(JSON.stringify({ labels: [label] }));
  const values = Object.entries(op.body ?? op.arguments ?? {});
  return (
    <dl className="space-y-2 wrap-anywhere">
      <div>
        <dt className="font-medium">
          {addLabel ? (
            <>
              Add “{label}” to {repository}#{number}
            </>
          ) : (
            (cli?.title ?? operationLabels[op.kind])
          )}
        </dt>
        <dd dir="ltr">
          {op.kind === "https_get" && <strong>GET </strong>}
          {op.method && <strong>{op.method} </strong>}
          {cli?.host ?? commandDestination(op)}
        </dd>
      </div>
      {values.length > 0 &&
        !addLabel &&
        values.map(([name, value]) => (
          <div key={name}>
            <dt className="text-muted-foreground">
              {name}
              {supplied && Object.hasOwn(supplied, name) && " · Agent input"}
            </dt>
            <dd className="whitespace-pre-wrap">
              {value !== null && typeof value === "object" ? (
                <Literal value={value} />
              ) : (
                <bdi>{JSON.stringify(value)}</bdi>
              )}
            </dd>
          </div>
        ))}
      {cli && (
        <div>
          <dt className="sr-only">Technical details</dt>
          <dd>
            <details>
              <summary className="cursor-pointer text-muted-foreground">
                Program and arguments
              </summary>
              <Literal value={[cli.program, ...(argv ?? [])]} />
            </details>
          </dd>
        </div>
      )}
      {op.kind === "cli" && !cli && (
        <div role="alert">This CLI changed or is no longer available.</div>
      )}
      {op.body && !values.length && (
        <div>
          <dt className="text-muted-foreground">Request body</dt>
          <dd>Empty object</dd>
        </div>
      )}
      {op.method === "DELETE" && (
        <div className="text-destructive">This requests deletion at the destination above.</div>
      )}
      {inputs.length > 0 && (
        <div>
          <dt className="text-muted-foreground">Inputs the agent supplies</dt>
          {inputs.map(([name, rule]) => (
            <dd key={name}>
              {name} · {rule.choices?.join(" / ") || rule.type}
            </dd>
          ))}
        </div>
      )}
      <div>
        <dt className="text-muted-foreground">Visible in chat</dt>
        <dd>{commandOutput(op)}</dd>
      </div>
    </dl>
  );
}

interface ReviewProps {
  data: VaultCommands;
  command: VaultCommand;
  request: VaultApproval;
  vault?: Vault;
  verifiedAt?: number;
  onLock?: (message: string) => void;
  close: (message?: string) => void;
}

export function VaultActionReview({
  data,
  command,
  request,
  vault,
  verifiedAt = 0,
  onLock,
  close,
}: ReviewProps) {
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const password = useRef<HTMLInputElement>(null);
  const [unlocked, setUnlocked] = useState<Vault>();
  const [verified, setVerified] = useState(0);
  const operation = request.operation ?? command.operation;
  const ownerVault = vault ?? unlocked;
  const account =
    ownerVault && !ownerVault.locked
      ? ownerVault.entries().find((row) => row.id === command.item_id)
      : undefined;
  const chat = data.sessions.find((row) => row.id === request.session_id);
  const expired =
    request.status !== "pending" ||
    request.command_id !== command.id ||
    now >= request.expires_at * 1000;
  const checkedAt = Math.max(verified, request.category === "read" ? verifiedAt : 0);
  const fresh = !!ownerVault && now - checkedAt < 60_000;
  const blocked =
    !data.available ||
    !request.operation ||
    (operation.kind === "cli" && !cliDefinition(data, operation));
  useEffect(() => {
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(
        0,
        Math.min(request.expires_at * 1000, fresh ? checkedAt + 60_000 : Infinity) - Date.now() + 1,
      ),
    );
    return () => window.clearTimeout(timer);
  }, [request.expires_at, checkedAt, fresh]);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!unlocked) return;
    const clear = () => {
      unlocked.lock();
      setUnlocked(undefined);
      setVerified(0);
    };
    const timer = window.setTimeout(clear, 60_000);
    document.addEventListener("visibilitychange", clear);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", clear);
      unlocked.lock();
    };
  }, [unlocked]);

  async function decide(approved?: boolean) {
    if (busy || expired || (approved && blocked)) return;
    const controller = new AbortController();
    active.current = controller;
    setError("");
    setBusy(true);
    try {
      const passphrase = password.current?.value ?? "";
      if (password.current) password.current.value = "";
      if (!ownerVault) {
        const temporary = await unlockVault(passphrase);
        if (controller.signal.aborted || document.hidden) {
          temporary.lock();
          return;
        }
        setUnlocked(temporary);
        setVerified(Date.now());
        setNow(Date.now());
        return;
      }
      if (approved === undefined) return;
      if (!fresh || Date.now() - checkedAt >= 60_000) await ownerVault.verify(passphrase);
      if (controller.signal.aborted || !account) return;
      await decideVaultRequest(ownerVault, request, approved, controller.signal);
      if (!controller.signal.aborted)
        close(
          approved ? "Approved once. If the agent paused, ask it to continue." : "Request denied.",
        );
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (vault?.locked) onLock?.("Unlock Vault again before reviewing this request.");
      else
        setError(
          reason instanceof VaultError
            ? reason.message
            : "The request may have changed or expired. Close this review and check again.",
        );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent
        className="max-h-[85dvh] overflow-y-auto text-ui sm:max-w-md"
        showCloseButton={!busy}
      >
        <DialogHeader>
          <DialogTitle className="pr-6 wrap-anywhere">
            {account ? command.title : "Verify to review this action"}
          </DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {effects[request.category ?? "unknown"]} · {chat?.title || "Private chat"} (
            {request.session_id.slice(-8)})
            {account && (
              <span className="block">
                Account · {account.name}
                {account.username && <> · {account.username}</>}
              </span>
            )}
          </DialogDescription>
        </DialogHeader>
        {account && (
          <VaultActionSummary data={data} operation={operation} supplied={request.arguments} />
        )}
        <p className="wrap-anywhere">
          {account
            ? request.reason || "This action needs your approval."
            : "Your vault password lets you check the account and exact action here. It stays out of the conversation."}
        </p>
        {blocked && <p role="alert">This action can’t run with the current configuration.</p>}
        {expired ? (
          <p role="status">This request has expired or was already answered.</p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              One use. Expires {stamp.format(request.expires_at * 1000)}.
            </p>
            {!fresh && (
              <label className="block space-y-1">
                <span>Vault password</span>
                <Input
                  type="password"
                  autoComplete="off"
                  ref={password}
                  maxLength={1024}
                  disabled={busy}
                />
              </label>
            )}
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
            {!ownerVault ? (
              <DialogFooter>
                <Button type="button" disabled={busy} variant="outline" onClick={() => close()}>
                  Cancel
                </Button>
                <Button type="button" loading={busy} onClick={() => void decide()}>
                  Verify and review
                </Button>
              </DialogFooter>
            ) : !account ? (
              <p role="alert">This private item is unavailable.</p>
            ) : (
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void decide(false)}
                >
                  Deny
                </Button>
                <Button
                  type="button"
                  disabled={blocked || busy}
                  loading={busy}
                  onClick={() => void decide(true)}
                >
                  Allow once
                </Button>
              </DialogFooter>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
