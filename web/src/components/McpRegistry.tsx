// Modified for Triune.
import { ContentSkeleton } from "@/components/ui/loading";
import { toast } from "@/lib/notifications";
import { useEffect, useState } from "react";
import { ConnectorIcon } from "@/components/ConnectorIcon";
import { ConnectorAccessEditor } from "@/components/ConnectorAccessEditor";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useMcpRegistryCatalog, useRegistrySignIn } from "@/hooks/useMcpRegistry";
import { withBasePath } from "@/lib/basePath";
import { connectorSignInUrl, registryRequest, type RegistryService } from "@/lib/mcpRegistry";
import { cn } from "@/lib/utils";

export function McpRegistryConnections({
  catalog,
}: { catalog?: ReturnType<typeof useMcpRegistryCatalog> } = {}) {
  const fallback = useMcpRegistryCatalog(!catalog);
  const { services: entries, error, loading, refresh } = catalog ?? fallback;
  const services = entries.filter((entry) => !entry.personal_url);
  const callbackFailed = [...new URLSearchParams(window.location.search)].some(
    ([key, value]) => key.startsWith("mcp-") && value === "error",
  );
  if (!loading && !services.length && !error && !callbackFailed) return null;
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-medium">Managed MCP services</h3>
        <p className="text-sm text-muted-foreground">
          Choose these services from MCPs in a new chat. Supported agents can reuse your account
          across sessions.
        </p>
      </div>
      {callbackFailed && (
        <p role="alert" className="text-sm text-destructive">
          Account connection failed. Try connecting again.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {services.map((service) => (
        <ServiceConnection
          key={service.id}
          service={service}
          onChanged={async () => {
            await refresh();
          }}
        />
      ))}
      {loading && <ContentSkeleton label="Loading MCP services…" rows={3} />}
    </div>
  );
}

export function ServiceConnection({
  service,
  onChanged,
}: {
  service: RegistryService;
  onChanged: () => Promise<void>;
}) {
  const [token, setToken] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [removing, setRemoving] = useState(false);
  const managed = service.auth === "bearer" || service.auth === "oauth";
  const expired =
    service.expires_at != null && !service.renewable && service.expires_at * 1000 <= Date.now();
  const status =
    service.auth === "none"
      ? "No sign-in required"
      : !service.connected
        ? "Not connected"
        : expired
          ? "Reconnect required"
          : "Connected";
  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Request failed";
      toast.error("MCP connection failed", { description: message });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-[1_1_15rem] items-center gap-2 wrap-anywhere">
          <ConnectorIcon serviceId={service.parent_id ?? service.id} className="shrink-0" />
          <div className="min-w-0">
            <p className="text-sm font-medium">{service.title}</p>
            <p className="text-sm text-muted-foreground">{service.description}</p>
          </div>
        </div>
        <span className="text-xs text-muted-foreground">{status}</span>
      </div>
      {!service.access && (
        <p className="text-xs wrap-anywhere text-muted-foreground">
          Available tools: {service.tools.join(", ")}
        </p>
      )}
      {service.auth === "oauth" && service.connected && service.expires_at != null && (
        <p className="text-xs text-muted-foreground">
          {service.renewable ? "Renews automatically on use." : "Reconnect when the token expires."}{" "}
          Token expiry · {new Date(service.expires_at * 1000).toLocaleString()}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {service.auth === "bearer" && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setToken("");
              setEditing(!editing);
              setConfirmed(false);
              setAdding(false);
              setRemoving(false);
            }}
          >
            {service.connected ? "Update token" : "Connect"}
          </Button>
        )}
        {service.auth === "oauth" && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              window.location.href = connectorSignInUrl(service, window.location.pathname);
            }}
          >
            {service.connected ? "Reconnect" : "Connect"}
          </Button>
        )}
        {(service.auth === "github" || service.auth === "databricks") && (
          <p className="text-sm text-muted-foreground">
            Uses your shared {service.auth === "github" ? "GitHub" : "Databricks"} connection.{" "}
            <a className="underline" href={withBasePath("/settings/integrations")}>
              Manage account in Sandbox Integrations
            </a>
          </p>
        )}
        {service.connected && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            loading={busy}
            onClick={() =>
              void run(async () => {
                const result = await registryRequest<{ tools: string[] }>(`/${service.id}/test`, {
                  method: "POST",
                });
                toast.success(
                  `Tool discovery succeeded. Tools: ${result.tools.join(", ") || "none"}. Individual calls may require additional permissions.`,
                );
              })
            }
          >
            Test connection
          </Button>
        )}
        {managed && !service.parent_id && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setAdding(!adding);
              setRemoving(false);
              setEditing(false);
              setToken("");
            }}
          >
            Add account
          </Button>
        )}
        {managed && (service.connected || service.parent_id) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            loading={busy}
            onClick={() => {
              setRemoving(true);
              setAdding(false);
              setEditing(false);
              setToken("");
            }}
          >
            {service.connected ? "Disconnect" : "Remove"}
          </Button>
        )}
      </div>
      {adding && (
        <AccountNameForm service={service} onCancel={() => setAdding(false)} onSaved={onChanged} />
      )}
      {removing && (
        <div className="space-y-2 text-ui">
          <p>
            Remove {service.title} from Triune? This clears its tool permissions and activity for
            all chats. Revoke the original credential with the provider separately.
          </p>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const grant = service.grant_id
                    ? `?grant_id=${encodeURIComponent(service.grant_id)}`
                    : "";
                  await registryRequest(`/${service.id}/connection${grant}`, { method: "DELETE" });
                  setRemoving(false);
                  await onChanged();
                })
              }
            >
              Remove account
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemoving(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {editing && (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (service.account_url && !confirmed) return;
            void run(async () => {
              await registryRequest(`/${service.id}/connection`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  token,
                  grant_id: service.grant_id,
                  confirmed_url: service.account_url,
                }),
              });
              setToken("");
              setEditing(false);
              await onChanged();
            });
          }}
        >
          {service.account_url && (
            <label className="flex w-full min-w-0 items-start gap-2 text-ui">
              <input
                type="checkbox"
                className="mt-1"
                required
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              <span className="wrap-anywhere">
                Send this token to <strong>{service.account_url}</strong> to list tools and run only
                the tools I allow.
              </span>
            </label>
          )}
          {service.connected && (
            <p className="w-full text-xs text-muted-foreground">
              Replacing a token clears access and activity. Review tool access again before using
              this account.
            </p>
          )}
          <Input
            className="min-w-0 flex-[1_1_10rem]"
            type="password"
            aria-label={`Token for ${service.title}`}
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="API key or bearer token"
          />
          <Button
            size="sm"
            disabled={busy || !token.trim() || (!!service.account_url && !confirmed)}
            loading={busy}
            type="submit"
          >
            {service.account_url ? "Connect and list tools" : "Save token"}
          </Button>
        </form>
      )}
      {service.connected && service.access && (
        <>
          <details
            key={service.grant_id}
            open={!service.access.tools.length}
            className="space-y-3 text-ui"
          >
            <summary className="cursor-pointer">
              Access · {service.access.tools.length} of {service.tools.length} tools
            </summary>
            <ConnectorAccessEditor
              service={service}
              access={service.access}
              onChanged={onChanged}
            />
          </details>
          <AccountHistory key={`usage-${service.grant_id}`} service={service} />
        </>
      )}
    </div>
  );
}

export function AccountNameForm({
  service,
  onCancel,
  onSaved,
}: {
  service: RegistryService;
  onCancel: () => void;
  onSaved: () => Promise<unknown>;
}) {
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setBusy(true);
    setError("");
    try {
      await registryRequest(`/${service.id}/accounts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: label.trim() }),
      });
      await onSaved();
      onCancel();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create account.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="flex w-full flex-wrap gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Input
        className="min-w-0 flex-[1_1_10rem]"
        aria-label="Account name"
        maxLength={48}
        autoComplete="off"
        placeholder="Account name"
        disabled={busy}
        value={label}
        onChange={(e) => setLabel(e.target.value)}
      />
      <Button size="sm" type="submit" disabled={busy || !label.trim()}>
        Save name
      </Button>
      <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={onCancel}>
        Cancel
      </Button>
      {error && (
        <p role="alert" className="w-full text-ui text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

interface CallSummary {
  sequence: number;
  at: number;
  tool: string;
  succeeded: boolean;
}

function AccountHistory({ service }: { service: RegistryService }) {
  const [calls, setCalls] = useState<CallSummary[]>();
  const [error, setError] = useState(false);
  async function load() {
    setError(false);
    setCalls(undefined);
    try {
      setCalls(await registryRequest<CallSummary[]>(`/${service.id}/usage`));
    } catch {
      setError(true);
    }
  }
  return (
    <details
      className="space-y-2 text-ui"
      onToggle={(event) => {
        if (event.currentTarget.open) void load();
      }}
    >
      <summary className="cursor-pointer">Recent activity</summary>
      {service.connected_at && (
        <p className="text-xs text-muted-foreground">
          Connected {new Date(service.connected_at * 1000).toLocaleString()}
        </p>
      )}
      {error ? (
        <p role="alert">
          Couldn’t load activity.{" "}
          <Button size="sm" variant="link" onClick={() => void load()}>
            Retry
          </Button>
        </p>
      ) : !calls ? (
        <ContentSkeleton label="Loading activity…" />
      ) : !calls.length ? (
        <p>No tool calls yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {calls.map((call) => (
            <li key={call.sequence} className="flex flex-wrap justify-between gap-2 py-1 text-xs">
              <span className="wrap-anywhere">
                {call.tool} · {call.succeeded ? "Succeeded" : "Failed"}
              </span>
              <time dateTime={new Date(call.at * 1000).toISOString()}>
                {new Date(call.at * 1000).toLocaleString()}
              </time>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        Up to 20 tool calls for this connection. Inputs and results stay out of this history.
      </p>
    </details>
  );
}

export function McpRegistryPicker({
  attached,
  reservedNames,
  onToggle,
  busy,
  onAuthorizingChange,
  catalog,
}: {
  attached: string[];
  reservedNames?: string[];
  onToggle: (id: string, enabled: boolean) => void;
  busy: boolean;
  onAuthorizingChange?: (pending: boolean) => void;
  catalog?: ReturnType<typeof useMcpRegistryCatalog>;
}) {
  const ownCatalog = useMcpRegistryCatalog(!catalog);
  const { services, error, loading, refresh } = catalog ?? ownCatalog;
  const { signIn, authorizing, error: connectionError, clearError } = useRegistrySignIn(refresh);
  const [workspaceService, setWorkspaceService] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState("");
  useEffect(() => {
    onAuthorizingChange?.(authorizing !== null);
  }, [authorizing, onAuthorizingChange]);
  useEffect(() => () => onAuthorizingChange?.(false), [onAuthorizingChange]);

  async function enable(service: RegistryService, workspaceUrl?: string) {
    clearError();
    if (service.connected) {
      onToggle(service.id, true);
      return;
    }
    if (service.auth === "databricks" && !workspaceUrl) {
      setWorkspaceService(service.id);
      return;
    }
    if (!(await signIn(service, workspaceUrl))) return;
    setWorkspaceService(null);
    if (!attached.includes(service.id)) onToggle(service.id, true);
  }

  const unavailable = attached.filter((id) => !services.some((s) => s.id === id));
  return (
    <div className="flex min-h-0 flex-col">
      {error && (
        <div className="px-3 py-2 text-xs">
          <p role="alert" className="text-destructive">
            {error}
          </p>
          <Button size="sm" variant="link" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      )}
      {loading && <ContentSkeleton label="Loading MCP services…" rows={3} />}
      {!loading && !error && !services.length && (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          Save a connector in Settings to use it here.
        </p>
      )}
      <ul className="min-h-0 overflow-y-auto py-1 empty:hidden">
        {services.map((service) => {
          const selected = attached.includes(service.id);
          const tokenNeeded = service.auth === "bearer" && !service.connected;
          const needsAccess = service.access?.tools.length === 0;
          const conflict = reservedNames?.includes(service.id);
          return (
            <li key={service.id} className="px-3 py-1.5">
              <label className="flex items-center gap-3" title={service.description}>
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <ConnectorIcon
                    serviceId={service.parent_id ?? service.id}
                    url={service.personal_url}
                    className="size-4 shrink-0"
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-sm text-foreground">{service.title}</span>
                    <span
                      className={cn(
                        "block text-xs",
                        selected && !service.connected && authorizing !== service.id && !conflict
                          ? "text-amber-600 dark:text-amber-500"
                          : "text-muted-foreground",
                      )}
                    >
                      {conflict
                        ? "A custom server already uses this name"
                        : authorizing === service.id
                          ? "Authorizing…"
                          : service.personal_url
                            ? `Personal · ${service.description}`
                            : service.auth === "none"
                              ? "No sign-in required"
                              : needsAccess
                                ? "Choose tool access"
                                : service.connected
                                  ? "Connected"
                                  : tokenNeeded
                                    ? "Connect your account in settings"
                                    : "Needs sign-in"}
                    </span>
                  </span>
                </span>
                <Switch
                  aria-label={service.title}
                  checked={selected}
                  disabled={
                    busy ||
                    authorizing !== null ||
                    conflict ||
                    ((tokenNeeded || needsAccess) && !selected)
                  }
                  onCheckedChange={(next) =>
                    next ? void enable(service) : onToggle(service.id, false)
                  }
                />
              </label>
              {needsAccess && (
                <a className="text-xs underline" href={withBasePath("/settings/connectors")}>
                  Manage access in Connectors
                </a>
              )}
              {selected && !service.connected && !tokenNeeded && (
                <Button
                  size="sm"
                  variant="link"
                  disabled={busy || authorizing !== null}
                  onClick={() => void enable(service)}
                >
                  Reconnect
                </Button>
              )}
              {workspaceService === service.id && (
                <div className="mt-3 space-y-2">
                  <Input
                    aria-label="Databricks workspace URL"
                    placeholder="https://your-workspace.cloud.databricks.com"
                    value={workspace}
                    onChange={(e) => setWorkspace(e.target.value)}
                    disabled={busy || authorizing !== null}
                  />
                  <Button
                    size="sm"
                    disabled={busy || authorizing !== null || !workspace.trim()}
                    onClick={() => void enable(service, workspace.trim())}
                  >
                    Connect workspace
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={authorizing !== null}
                    onClick={() => setWorkspaceService(null)}
                  >
                    Cancel
                  </Button>
                </div>
              )}
              {connectionError?.id === service.id && (
                <p role="alert" className="mt-2 text-sm text-destructive">
                  {connectionError.message}
                </p>
              )}
            </li>
          );
        })}
        {!loading &&
          unavailable.map((id) => (
            <li key={id} className="px-3 py-1.5">
              <label className="flex items-center justify-between gap-3 text-sm">
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <ConnectorIcon serviceId={id} className="size-4 shrink-0" />
                  <span className="min-w-0">
                    <span className="block truncate">{id}</span>
                    <span className="block text-xs text-muted-foreground">
                      {error ? "Could not load service" : "No longer available"} · turn off to
                      remove
                    </span>
                  </span>
                </span>
                <Switch
                  aria-label={id}
                  checked
                  disabled={busy || authorizing !== null}
                  onCheckedChange={() => onToggle(id, false)}
                />
              </label>
            </li>
          ))}
      </ul>
      <a
        className="shrink-0 border-t border-border px-3 py-2.5 text-xs text-muted-foreground hover:text-foreground hover:underline"
        href={withBasePath("/settings/connectors")}
        target="_blank"
        rel="noopener noreferrer"
      >
        Manage connectors
      </a>
    </div>
  );
}
