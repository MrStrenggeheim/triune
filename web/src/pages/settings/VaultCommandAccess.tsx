// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useRef, useState } from "react";
import { RefreshCwIcon, TerminalIcon } from "lucide-react";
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
import { Switch } from "@/components/ui/switch";
import { VaultActionReview, VaultActionSummary } from "@/components/VaultActionReview";
import { ActionFields, actionDraft, buildOperation } from "./VaultActionFields";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { VaultError, type Vault, type VaultEntry } from "@/lib/vault";
import { Link } from "@/lib/routing";
import {
  changeVaultCommand,
  cliDefinition,
  exactWriteAllowed,
  commandProblem,
  listVaultCommands,
  type CommandChange,
  type CommandScope,
  type VaultApproval,
  type VaultCommand,
  type VaultCommands,
} from "@/lib/vaultCommands";

interface Selection {
  command: VaultCommand;
  request?: VaultApproval;
}
const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const modes = {
  auto: "Automatic",
  ask: "Ask every time",
  session: "One chat",
  schedule: "One automation",
};

function scopeLabel(scope: CommandScope, data: VaultCommands) {
  if (scope.mode === "ask" || scope.mode === "auto") return modes[scope.mode];
  const rows = scope.mode === "session" ? data.sessions : data.schedules;
  const target = rows.find((row) => row.id === scope.target_id);
  const suffix = target?.title ? `${target.title} (${target.id.slice(-8)})` : scope.target_id;
  return `${scope.mode === "session" ? "Chat" : "Automation"} · ${suffix}`;
}

interface AccessProps {
  verifiedAt: number;
  vault: Vault;
  query: string;
  createFor?: string;
  dismissCreate: () => void;
  onLock: (message: string) => void;
}

export function VaultCommandAccess({
  verifiedAt,
  vault,
  query,
  createFor,
  dismissCreate,
  onLock,
}: AccessProps) {
  const [data, setData] = useState<VaultCommands>();
  const [selection, setSelection] = useState<Selection>();
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [returnChat, setReturnChat] = useState<string>();
  const revision = vault.locked ? null : vault.loginBinding().revision;

  useEffect(() => {
    if (revision === null) return;
    const controller = new AbortController();
    let loading = false;
    async function read() {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const result = await listVaultCommands(controller.signal);
        if (!controller.signal.aborted) {
          setData(result);
          setError(false);
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        loading = false;
      }
    }
    void read();
    const interval = window.setInterval(read, 15_000);
    window.addEventListener("focus", read);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      window.removeEventListener("focus", read);
    };
  }, [revision, refresh]);

  const item =
    createFor && !vault.locked ? vault.entries().find((row) => row.id === createFor) : undefined;
  const visible =
    data?.commands.filter((row) =>
      [row.title, row.operation.target].some((text) => text.toLocaleLowerCase().includes(query)),
    ) ?? [];
  const pending =
    data?.requests.filter(
      (row) => row.status === "pending" && row.expires_at * 1000 > Date.now(),
    ) ?? [];
  const close = (message?: string) => {
    if (message) setReturnChat(selection?.request?.session_id);
    dismissCreate();
    setSelection(undefined);
    if (message) {
      setNotice(message);
      setRefresh((current) => current + 1);
    }
  };
  return (
    <>
      {data?.commands.length || notice || error ? (
        <section
          aria-label="Command access"
          className="space-y-3 border-t border-border pt-5 text-ui"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">Command access</h2>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Refresh command access"
              onClick={() => setRefresh((current) => current + 1)}
            >
              <RefreshCwIcon aria-hidden />
            </Button>
          </div>
          {error && (
            <p role="alert" className="text-destructive">
              Couldn’t refresh command access. Check your connection.
            </p>
          )}
          {notice && (
            <p role="status">
              {notice}{" "}
              {returnChat && (
                <Link
                  to={`/c/${encodeURIComponent(returnChat)}`}
                  className="underline underline-offset-2"
                >
                  Return to chat
                </Link>
              )}
            </p>
          )}
          {data &&
            pending.map((request) => {
              const command = data.commands.find((row) => row.id === request.command_id);
              return (
                command && (
                  <div
                    key={request.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3"
                  >
                    <span className="min-w-0 flex-1 wrap-anywhere">
                      <strong>{command.title}</strong>
                      <br />
                      {scopeLabel({ mode: "session", target_id: request.session_id }, data)}{" "}
                      requests one use.
                    </span>
                    <Button size="sm" onClick={() => setSelection({ command, request })}>
                      Review
                    </Button>
                  </div>
                )
              );
            })}
          {data &&
            visible.map((command) => (
              <div key={command.id} className="flex flex-wrap items-center gap-3">
                <TerminalIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{command.title}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {scopeLabel(command, data)}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={`Manage ${command.title}`}
                  onClick={() => setSelection({ command })}
                >
                  Manage
                </Button>
              </div>
            ))}
          {visible.length > 0 && (
            <p className="text-xs text-muted-foreground">
              Ask your agent to run a command by name. Triune keeps an encrypted copy of the
              credential on the server.
            </p>
          )}
        </section>
      ) : null}
      {selection?.request && data ? (
        <VaultActionReview
          data={data}
          vault={vault}
          command={selection.command}
          request={selection.request}
          verifiedAt={verifiedAt}
          close={close}
          onLock={onLock}
        />
      ) : (
        (item || selection) && (
          <CommandDialog
            vault={vault}
            data={data}
            error={error}
            item={item}
            selection={selection}
            close={close}
            onLock={onLock}
          />
        )
      )}
    </>
  );
}

function CommandDialog({
  vault,
  data,
  error,
  item,
  selection,
  close,
  onLock,
}: {
  vault: Vault;
  data?: VaultCommands;
  error: boolean;
  item?: VaultEntry;
  selection?: Selection;
  close: (message?: string) => void;
  onLock: (message: string) => void;
}) {
  const command = selection?.command;
  const [title, setTitle] = useState("");
  const [draft, setDraft] = useState(() => actionDraft(item?.url ?? ""));
  const [readOnly, setReadOnly] = useState(false);
  const [scope, setScope] = useState<CommandScope>({
    mode: command?.mode ?? "auto",
    allow_exact_write: command?.allow_exact_write ?? false,
    target_id: command?.target_id ?? null,
  });
  const [change, setChange] = useState<CommandChange>();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const built = buildOperation(draft, item, data);
  const scoped = scope.mode === "session" || scope.mode === "schedule";
  const canConfirmRead = scoped && !!item && built.operation.method === "GET";
  const operation =
    command?.operation ??
    (canConfirmRead && readOnly
      ? {
          kind: "https_get" as const,
          target: built.operation.target,
          auth: built.operation.auth,
          fields: built.operation.fields,
        }
      : built.operation);
  const exact = scoped && exactWriteAllowed(operation, data);
  const risk = operation.kind === "cli" ? cliDefinition(data, operation)?.risk : command?.category;
  function permissionDescription() {
    if (scope.mode === "ask") return "Review every run before it starts.";
    if (risk === "payment") return "Payments always need your approval.";
    if (operation.kind === "http")
      return "Triune asks before each request because it can’t verify this endpoint’s effects.";
    if (exact && scope.allow_exact_write)
      return scope.mode === "session"
        ? "This chat can repeat this exact change when you explicitly request it."
        : "This automation can run this exact change each time it starts.";
    if (risk === "write") {
      if (operation.target === "github-add-issue-label" && draft.variable.includes("number"))
        return "Triune asks before changing an issue when the agent chooses the issue number.";
      return "Triune asks before this action changes data.";
    }
    if (scope.mode === "auto")
      return "Triune runs recognized reads you explicitly request. Otherwise it asks.";
    return "This target can run reads while Vault is locked.";
  }
  const policy = permissionDescription();
  const choices = scope.mode === "session" ? data?.sessions : data?.schedules;
  const disabled = !data || error || !data.available;
  const review = (next: CommandChange) => {
    setProblem("");
    setChange(next);
  };

  function prepare() {
    if (item) {
      const issue = built.problem ?? commandProblem(item, title.trim(), operation);
      if (issue) return setProblem(issue);
    }
    if (scoped && !choices?.some((target) => target.id === scope.target_id))
      return setProblem("Select who can use this command.");
    if (item) review({ kind: "create", item, title: title.trim(), operation, scope });
    else if (command) review({ kind: "edit", command, scope });
  }

  async function submit(form: HTMLFormElement) {
    if (!change || busy) return;
    const passphrase = String(new FormData(form).get("passphrase") ?? "");
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setProblem("");
    form.reset();
    try {
      await changeVaultCommand(vault, passphrase, change, controller.signal);
      if (controller.signal.aborted) return;
      close(change.kind === "revoke" ? "Command access revoked." : "Command access saved.");
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (vault.locked) onLock("Vault locked. Unlock it again before changing command access.");
      else
        setProblem(
          reason instanceof VaultError
            ? reason.message
            : "Couldn’t save. Refresh Vault and check the command before retrying.",
        );
    } finally {
      setBusy(false);
    }
  }

  const action = !change
    ? ""
    : change.kind === "revoke"
      ? "Revoke access"
      : change.kind === "edit"
        ? "Save access"
        : "Authorize command";
  const source =
    item ?? (!vault.locked && vault.entries().find((row) => row.id === command?.item_id));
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
          <DialogTitle className="pr-5 wrap-anywhere">
            {change ? action : command ? command.title : "Use with commands"}
          </DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {source
              ? `${source.name} · ${source.kind === "login" ? source.username : "API key"}`
              : "Saved command"}
          </DialogDescription>
        </DialogHeader>
        {item && disabled ? (
          <p role="status">
            {error
              ? "Couldn’t load command access."
              : !data
                ? "Checking availability…"
                : "This server doesn’t have a protected command service."}
          </p>
        ) : change || command ? (
          <div className="space-y-2 wrap-anywhere">
            {change && <p className="font-medium">{command?.title ?? title.trim()}</p>}
            <VaultActionSummary
              data={data}
              operation={change?.kind === "create" ? change.operation : operation}
            />
            {data && change && (
              <p>
                <span className="text-muted-foreground">Access</span>
                <br />
                {scopeLabel(change.kind === "revoke" && command ? command : scope, data)}
              </p>
            )}
          </div>
        ) : null}
        {change ? (
          <form
            className="space-y-4"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              void submit(event.currentTarget);
            }}
          >
            {change.kind === "create" && (
              <p>
                Triune will store an encrypted copy of the{" "}
                {operation.auth === "basic" ? "username and password" : "API key"} on the server and
                send it to this destination. Agents see the command name and results.
              </p>
            )}
            {(change.kind === "create" || change.kind === "edit") && <p>{policy}</p>}
            {change.kind === "revoke" && (
              <p>
                This removes the server copy for this command and stops future runs. The private
                item stays in Vault.
              </p>
            )}
            <label className="block space-y-1">
              <span>Vault password</span>
              <Input
                type="password"
                autoComplete="off"
                required
                name="passphrase"
                disabled={busy}
                maxLength={1024}
              />
            </label>
            <DialogFooter>
              <Button
                variant="outline"
                type="button"
                disabled={busy}
                onClick={() => {
                  setChange(undefined);
                  setProblem("");
                }}
              >
                Back
              </Button>
              <Button
                variant={change.kind === "revoke" ? "destructive" : "default"}
                type="submit"
                loading={busy}
              >
                {action}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          (!item || !disabled) && (
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                prepare();
              }}
            >
              {item && (
                <>
                  <label className="block space-y-1">
                    <span>Command name</span>
                    <Input
                      value={title}
                      onChange={(event) => setTitle(event.target.value)}
                      required
                      maxLength={128}
                      placeholder="Check project status"
                      autoComplete="off"
                    />
                  </label>
                  <ActionFields
                    item={item}
                    data={data}
                    draft={draft}
                    update={(next) => {
                      setDraft(next);
                      setReadOnly(false);
                      setProblem("");
                      setScope((current) => ({ ...current, allow_exact_write: false }));
                    }}
                  />
                </>
              )}
              <div className="space-y-1">
                <span>Permission</span>
                <Select
                  value={scope.mode}
                  onValueChange={(value) => {
                    setReadOnly(false);
                    setScope({
                      mode: value as CommandScope["mode"],
                      target_id: null,
                      allow_exact_write: false,
                    });
                  }}
                >
                  <SelectTrigger aria-label="Permission" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(modes).map(([key, label]) => (
                      <SelectItem key={key} value={key}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {!scoped ? (
                  <p className="text-xs text-muted-foreground">{policy}</p>
                ) : choices?.length ? (
                  <Select
                    value={scope.target_id ?? ""}
                    onValueChange={(value) => {
                      setReadOnly(false);
                      setScope({ ...scope, target_id: value, allow_exact_write: false });
                    }}
                  >
                    <SelectTrigger
                      aria-label={scope.mode === "session" ? "Chat" : "Automation"}
                      className="w-full"
                    >
                      <SelectValue
                        placeholder={scope.mode === "session" ? "Choose chat" : "Choose automation"}
                      />
                    </SelectTrigger>
                    <SelectContent>
                      {choices.map((row) => (
                        <SelectItem key={row.id} value={row.id}>
                          {row.title ? `${row.title} (${row.id.slice(-8)})` : row.id}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    No eligible {scope.mode === "session" ? "chats" : "automations"}.
                  </p>
                )}
              </div>
              {canConfirmRead && (
                <label className="flex items-center justify-between gap-2">
                  I confirm this endpoint only reads data
                  <Switch checked={readOnly} onCheckedChange={setReadOnly} />
                </label>
              )}
              {exact && (
                <label className="flex items-center justify-between gap-2">
                  Allow this exact change without asking again
                  <Switch
                    checked={!!scope.allow_exact_write}
                    onCheckedChange={(allow) => setScope({ ...scope, allow_exact_write: allow })}
                  />
                </label>
              )}
              {scoped && (
                <p className="text-xs text-muted-foreground">
                  {policy}
                  {command?.operation.method === "GET" &&
                    " Create a new command to authorize this endpoint as read-only."}
                </p>
              )}
              {command && (
                <details className="space-y-2">
                  <summary className="cursor-pointer">Usage</summary>
                  {command.usage.length ? (
                    command.usage.map((use) => (
                      <p key={`${use.session_id}-${use.at}`} className="text-xs wrap-anywhere">
                        {stamp.format(use.at * 1000)} · {use.succeeded ? "Succeeded" : "Failed"} ·{" "}
                        {data?.sessions.find((row) => row.id === use.session_id)?.title ||
                          use.session_id}
                        {use.reason && (
                          <span className="block text-muted-foreground">{use.reason}</span>
                        )}
                      </p>
                    ))
                  ) : (
                    <p>No runs yet.</p>
                  )}
                </details>
              )}
              <DialogFooter>
                {command && (
                  <Button
                    variant="ghost"
                    type="button"
                    onClick={() => review({ kind: "revoke", command })}
                  >
                    Revoke access
                  </Button>
                )}
                <Button
                  type="submit"
                  disabled={
                    disabled ||
                    (!!command &&
                      command.mode === scope.mode &&
                      command.target_id === scope.target_id &&
                      !!command.allow_exact_write === !!scope.allow_exact_write)
                  }
                >
                  Review access
                </Button>
              </DialogFooter>
            </form>
          )
        )}
        {problem && (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
