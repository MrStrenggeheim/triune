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
  commandDestination,
  commandOutput,
  commandProblem,
  listVaultCommands,
  operationLabels,
  type CommandChange,
  type CommandScope,
  type VaultApproval,
  type VaultCommand,
  type VaultCommands,
  type VaultOperation,
} from "@/lib/vaultCommands";

interface Selection {
  command: VaultCommand;
  request?: VaultApproval;
}
const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const modes = { ask: "Ask every time", session: "One chat", schedule: "One automation" };

function scopeLabel(scope: CommandScope, data: VaultCommands) {
  if (scope.mode === "ask") return modes.ask;
  const rows = scope.mode === "session" ? data.sessions : data.schedules;
  const target = rows.find((row) => row.id === scope.target_id);
  const suffix = target?.title ? `${target.title} (${target.id.slice(-8)})` : scope.target_id;
  return `${scope.mode === "session" ? "Chat" : "Automation"} · ${suffix}`;
}

interface AccessProps {
  vault: Vault;
  query: string;
  createFor?: string;
  dismissCreate: () => void;
  onLock: (message: string) => void;
}

export function VaultCommandAccess({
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
      {(item || selection) && (
        <CommandDialog
          vault={vault}
          data={data}
          error={error}
          item={item}
          selection={selection}
          close={close}
          onLock={onLock}
        />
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
  const request = selection?.request;
  const [kind, setKind] = useState<VaultOperation["kind"]>("https_get");
  const [title, setTitle] = useState("");
  const [destination, setDestination] = useState(item?.url ?? "");
  const [fields, setFields] = useState("");
  const [scope, setScope] = useState<CommandScope>({
    mode: command?.mode ?? "ask",
    target_id: command?.target_id ?? null,
  });
  const [change, setChange] = useState<CommandChange>();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const operation: VaultOperation = command?.operation ?? {
    kind,
    target: destination.trim(),
    auth: item?.kind === "login" ? "basic" : "bearer",
    fields:
      kind === "https_get"
        ? fields
            .split(",")
            .map((key) => key.trim())
            .filter(Boolean)
        : [],
  };
  const github = kind === "github_repo" || kind === "github_branches";
  const choices = scope.mode === "session" ? data?.sessions : data?.schedules;
  const disabled = !data || error || !data.available;
  const review = (next: CommandChange) => {
    setProblem("");
    setChange(next);
  };

  function prepare() {
    if (item) {
      const issue = commandProblem(item, title.trim(), operation);
      if (issue) return setProblem(issue);
    }
    if (scope.mode !== "ask" && !choices?.some((target) => target.id === scope.target_id))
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
      close(
        change.kind === "decide"
          ? change.approved
            ? "Approved once. If the agent paused, ask it to continue."
            : "Request denied."
          : change.kind === "revoke"
            ? "Command access revoked."
            : "Command access saved.",
      );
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
      : change.kind === "decide"
        ? change.approved
          ? "Allow once"
          : "Deny request"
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
            {change
              ? action
              : request
                ? "Review command request"
                : command
                  ? command.title
                  : "Use with commands"}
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
            {(change || request) && <p className="font-medium">{command?.title ?? title.trim()}</p>}
            <p>{operationLabels[operation.kind]}</p>
            <p>
              <span className="text-muted-foreground">Destination</span>
              <br />
              <bdi dir="ltr">{commandDestination(operation)}</bdi>
            </p>
            <p>
              <span className="text-muted-foreground">Visible in chat</span>
              <br />
              {commandOutput(operation)}
            </p>
            {data && (request || change) && (
              <p>
                <span className="text-muted-foreground">Access</span>
                <br />
                {request
                  ? scopeLabel({ mode: "session", target_id: request.session_id }, data)
                  : scopeLabel(change?.kind === "revoke" && command ? command : scope, data)}
              </p>
            )}
            {request && <p>One use. Expires {stamp.format(request.expires_at * 1000)}.</p>}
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
            {(change.kind === "create" || change.kind === "edit") && (
              <p>
                {scope.mode === "ask"
                  ? "Each run needs your approval in Vault."
                  : "This access allows repeated runs even while Vault is locked and your browser is closed."}
              </p>
            )}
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
        ) : request ? (
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => review({ kind: "decide", request, approved: false })}
            >
              Deny
            </Button>
            <Button
              disabled={disabled}
              onClick={() => review({ kind: "decide", request, approved: true })}
            >
              Allow once
            </Button>
          </DialogFooter>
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
                  <div className="space-y-1">
                    <span>Operation</span>
                    <Select
                      value={kind}
                      onValueChange={(value) => {
                        setKind(value as VaultOperation["kind"]);
                        setDestination(value === "https_get" ? item.url : "");
                        setFields("");
                      }}
                    >
                      <SelectTrigger aria-label="Operation" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Object.entries(operationLabels)
                          .filter(([key]) => item.kind === "apiKey" || !key.startsWith("github_"))
                          .map(([key, label]) => (
                            <SelectItem key={key} value={key}>
                              {label}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <label className="block space-y-1">
                    <span>{github ? "GitHub repository" : "Destination URL"}</span>
                    <Input
                      value={destination}
                      onChange={(event) => setDestination(event.target.value)}
                      required
                      maxLength={2048}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={
                        github
                          ? "owner/repository"
                          : kind === "git_ls_remote"
                            ? "https://host.example/owner/repo.git"
                            : "https://api.example.com/status"
                      }
                    />
                  </label>
                  {kind === "https_get" && (
                    <div className="space-y-1">
                      <label htmlFor="vault-command-fields">JSON fields (optional)</label>
                      <Input
                        id="vault-command-fields"
                        aria-describedby="vault-command-fields-hint"
                        value={fields}
                        onChange={(event) => setFields(event.target.value)}
                        maxLength={400}
                        autoComplete="off"
                        placeholder="status, version"
                      />
                      <span
                        id="vault-command-fields-hint"
                        className="text-xs text-muted-foreground"
                      >
                        Leave blank for HTTP status only. Choose up to eight safe fields to share
                        with the chat.
                      </span>
                    </div>
                  )}
                </>
              )}
              <div className="space-y-1">
                <span>Permission</span>
                <Select
                  value={scope.mode}
                  onValueChange={(value) =>
                    setScope({ mode: value as CommandScope["mode"], target_id: null })
                  }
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
                {scope.mode === "ask" ? (
                  <p className="text-xs text-muted-foreground">
                    Only private chats can request access. Review each use in Vault.
                  </p>
                ) : choices?.length ? (
                  <Select
                    value={scope.target_id ?? ""}
                    onValueChange={(value) => setScope({ ...scope, target_id: value })}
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
              {command && (
                <details className="space-y-2">
                  <summary className="cursor-pointer">Usage</summary>
                  {command.usage.length ? (
                    command.usage.map((use) => (
                      <p key={`${use.session_id}-${use.at}`} className="text-xs wrap-anywhere">
                        {stamp.format(use.at * 1000)} · {use.succeeded ? "Succeeded" : "Failed"} ·{" "}
                        {data?.sessions.find((row) => row.id === use.session_id)?.title ||
                          use.session_id}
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
                      command.target_id === scope.target_id)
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
