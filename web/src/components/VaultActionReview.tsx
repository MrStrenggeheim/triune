// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useRef, useState } from "react";
import { CheckIcon, KeyRoundIcon, XIcon } from "lucide-react";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { commandOutput, decideVaultRequest, type VaultApproval } from "@/lib/vaultCommands";

const actions = {
  https_get: "GET",
  github_repo: "Read repository summary",
  github_branches: "List GitHub branches",
  git_ls_remote: "List remote Git branches",
};

function itemLabel(item: VaultApproval["items"][number]) {
  return item.username ? `${item.name} · ${item.username}` : item.name;
}

export function VaultActionReview({
  request,
  disabled,
  onSubmitting,
  onDecision,
}: {
  request: VaultApproval;
  disabled: boolean;
  onSubmitting: (busy: boolean) => void;
  onDecision: () => void;
}) {
  const { operation, items } = request;
  const credential = operation.auth === "basic" ? "login" : "API key";
  const [selection, setSelection] = useState("");
  const selected = items.length === 1 ? items[0] : items.find((item) => item.id === selection);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function decide(itemId: string | null) {
    if (disabled || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setError(false);
    setBusy(true);
    onSubmitting(true);
    try {
      await decideVaultRequest(request, itemId, controller.signal);
      if (!controller.signal.aborted) onDecision();
    } catch {
      if (!controller.signal.aborted) {
        active.current = null;
        setBusy(false);
        setError(true);
      }
    } finally {
      if (!controller.signal.aborted) onSubmitting(false);
    }
  }

  return (
    <Alert
      role="group"
      aria-label="Vault request"
      className="flex min-w-0 flex-col gap-2 px-4 py-3 wrap-anywhere"
    >
      <AlertTitle className="flex items-center gap-2 text-ui">
        <KeyRoundIcon className="size-4 shrink-0" />
        Use a saved {credential} once?
      </AlertTitle>
      <div dir="ltr">
        <strong>{operation.kind === "http" ? operation.method : actions[operation.kind]}</strong>{" "}
        <code>{request.url}</code>
      </div>
      {operation.body && (
        <pre
          dir="ltr"
          className="max-h-52 overflow-auto rounded-lg bg-muted p-2 text-sm whitespace-pre-wrap wrap-anywhere"
        >
          {JSON.stringify(operation.body, null, 2).replace(
            /[\p{Cf}]/gu,
            (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
          )}
        </pre>
      )}
      <p className="text-sm text-muted-foreground">Visible in chat · {commandOutput(operation)}</p>
      {request.item_hint && (
        <p>
          Agent suggestion · <bdi>{request.item_hint}</bdi>
        </p>
      )}
      {items.length === 0 ? (
        <p role="status">No saved {credential} matches this destination.</p>
      ) : items.length === 1 && selected ? (
        <p className="font-medium">
          <bdi>{itemLabel(selected)}</bdi>
        </p>
      ) : (
        <Select disabled={disabled} value={selected?.id ?? ""} onValueChange={setSelection}>
          <SelectTrigger aria-label={`Choose a saved ${credential}`} className="w-full min-w-0">
            <SelectValue placeholder={`Choose a saved ${credential}`} />
          </SelectTrigger>
          <SelectContent>
            {items.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                <bdi>{itemLabel(item)}</bdi>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {error && (
        <p role="alert">
          Couldn’t confirm the decision. Check whether this request is still pending.
        </p>
      )}
      <fieldset disabled={disabled} aria-busy={busy} className="flex min-w-0 flex-wrap gap-2 pt-1">
        <Button
          type="button"
          size="sm"
          disabled={!selected}
          onClick={() => selected && void decide(selected.id)}
        >
          <CheckIcon className="size-3.5" /> Allow once
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => void decide(null)}>
          <XIcon className="size-3.5" /> Deny
        </Button>
      </fieldset>
    </Alert>
  );
}
