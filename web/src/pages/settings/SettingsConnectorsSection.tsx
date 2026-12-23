// Modified for Triune.
import { HarnessCatalog } from "./HarnessCatalog";
import { useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLinkIcon, PlusIcon, SearchIcon } from "lucide-react";
import { ConnectorIcon } from "@/components/ConnectorIcon";
import { AccountNameForm, McpRegistryConnections } from "@/components/McpRegistry";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ContentSkeleton } from "@/components/ui/loading";
import { useMcpRegistryCatalog } from "@/hooks/useMcpRegistry";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { Link } from "@/lib/routing";
import { CONNECTOR_OPTIONS, CONNECTORS_KEY, useConnectors, type Connector } from "@/lib/connectors";
import { deleteMcpPreset, saveMcpPreset } from "@/lib/mcpPresets";
import { HarnessSetupHeader } from "./HarnessFixDialog";

export function SettingsConnectorsSection() {
  const info = useServerInfo();
  const managed = info !== "loading" && !!info.enabled_connections?.includes("mcp");
  const catalog = useMcpRegistryCatalog(managed);
  const [adding, setAdding] = useState<string>();
  const { data = [], error, isLoading, refetch } = useConnectors();
  const reserved = new Set([
    ...data.map((item) => item.name),
    ...catalog.services.map((item) => item.id),
  ]);
  return (
    <section className="flex min-w-0 flex-col gap-5">
      <div className="flex min-w-0 items-center gap-2">
        <h1 className="settings-page-title min-w-0 text-2xl font-semibold wrap-anywhere">
          Connectors
        </h1>
        <ConnectorDialog
          reserved={reserved}
          refresh={managed ? catalog.refresh : undefined}
          disabled={isLoading || !!error || (managed && catalog.loading)}
        />
        <Link className="ml-auto text-ui underline" to="/settings/vault">
          Vault
        </Link>
      </div>
      {managed && <McpRegistryConnections catalog={catalog} />}
      <div className="space-y-2">
        <h2 className="text-sm font-medium">Saved connectors</h2>
        <p className="text-ui text-muted-foreground">
          {managed
            ? "Choose a saved address in MCPs to connect without credentials. If Add account is available, you can connect with a token and choose which tools to allow."
            : "Open Agent info → Manage MCP servers to use a saved address in an editable chat."}
        </p>
        {isLoading ? (
          <ContentSkeleton label="Loading saved connectors…" />
        ) : error ? (
          <div role="alert" className="text-ui wrap-anywhere">
            {error.message}{" "}
            <Button size="sm" variant="outline" onClick={() => void refetch()}>
              Retry
            </Button>
          </div>
        ) : data.length ? (
          <ul className="divide-y divide-border">
            {data.map((item) => {
              const option = CONNECTOR_OPTIONS.find((entry) => entry.url === item.url);
              const eligible = catalog.services.find(
                (s) => s.bearer_preset === item.name && s.personal_url === item.url,
              );
              return (
                <li
                  key={item.name}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-2 wrap-anywhere">
                    <ConnectorIcon url={item.url} className="shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium">{item.title}</div>
                      <div className="text-xs text-muted-foreground">{item.url}</div>
                      {option?.auth && (
                        <div className="mt-1 text-xs text-muted-foreground">
                          Requires authorization
                        </div>
                      )}
                    </div>
                  </div>
                  {eligible && (
                    <Button variant="outline" size="sm" onClick={() => setAdding(eligible.id)}>
                      Add account
                    </Button>
                  )}
                  <ConnectorDialog
                    item={item}
                    reserved={reserved}
                    refresh={managed ? catalog.refresh : undefined}
                  />
                  {eligible && adding === eligible.id && (
                    <AccountNameForm
                      service={eligible}
                      onCancel={() => setAdding(undefined)}
                      onSaved={catalog.refresh}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="rounded-lg border border-dashed border-border p-4 text-ui text-muted-foreground">
            Choose Add to browse services or enter a custom HTTPS address.
          </p>
        )}
      </div>
      <div className="min-w-0 space-y-2">
        <h2 className="text-sm font-medium">MCP servers</h2>
        <HarnessCatalog kind="mcps" />
      </div>
    </section>
  );
}

const custom: Connector = { name: "", title: "", url: "" };

function ConnectorDialog({
  item,
  reserved,
  disabled,
  refresh,
}: {
  item?: Connector;
  reserved: Set<string>;
  disabled?: boolean;
  refresh?: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {item ? (
          <Button variant="secondary" size="sm" aria-label={`Edit ${item.title}`}>
            Edit
          </Button>
        ) : (
          <Button disabled={disabled}>
            <PlusIcon aria-hidden />
            Add
          </Button>
        )}
      </DialogTrigger>
      {open && (
        <ConnectorEditor
          item={item}
          reserved={reserved}
          close={() => {
            setOpen(false);
            void refresh?.();
          }}
        />
      )}
    </Dialog>
  );
}

function ConnectorEditor({
  item,
  reserved,
  close,
}: {
  item?: Connector;
  reserved: Set<string>;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<Connector | undefined>(item);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const previous = useRef<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: async (target: Connector | string) => {
      if (typeof target === "string") await deleteMcpPreset(target);
      else await saveMcpPreset(target);
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: CONNECTORS_KEY });
      close();
    },
  });
  const busy = change.isPending;
  useLayoutEffect(() => {
    if (draft || previous.current === null) return;
    list.current
      ?.querySelector<HTMLButtonElement>(`[data-connector="${previous.current}"]`)
      ?.focus();
    previous.current = null;
  }, [draft]);
  const choose = (option: Connector) => {
    previous.current = option.name;
    setDraft(option);
  };
  const matches = CONNECTOR_OPTIONS.filter(
    (option) =>
      !reserved.has(option.name) &&
      [option.title, option.description, option.url].some((value) =>
        value.toLowerCase().includes(query.trim().toLowerCase()),
      ),
  );
  const option = CONNECTOR_OPTIONS.find((entry) => entry.url === draft?.url.trim());
  const name =
    draft?.name ||
    draft?.title
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") ||
    "";
  const conflict = !item && reserved.has(name);
  const onBack = item
    ? undefined
    : () => {
        change.reset();
        setDraft(undefined);
      };
  return (
    <DialogContent
      showCloseButton={!busy}
      onEscapeKeyDown={(event) => busy && event.preventDefault()}
      onInteractOutside={(event) => busy && event.preventDefault()}
      className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
    >
      {!draft ? (
        <div className="flex min-h-0 flex-col gap-4 p-6">
          <DialogHeader className="pr-6">
            <DialogTitle>Add connector</DialogTitle>
            <DialogDescription>
              Choose a service to save its address. Sign-in is separate.
            </DialogDescription>
          </DialogHeader>
          <div className="focus-field flex h-8 min-w-0 shrink-0 items-center gap-2 rounded-lg border border-border px-2.5">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search connectors…"
              aria-label="Search connectors"
              className="min-w-0 flex-1 bg-transparent text-ui placeholder:text-muted-foreground/50"
            />
          </div>
          <div
            ref={list}
            className="-mx-4 min-h-0 overflow-y-auto overscroll-contain px-4 wrap-anywhere"
          >
            <ul className="divide-y divide-border">
              {matches.map((entry) => (
                <li
                  key={entry.name}
                  className="flex flex-wrap items-center justify-between gap-2 py-3"
                >
                  <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-2">
                    <ConnectorIcon url={entry.url} className="shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium">{entry.title}</div>
                      <p className="text-ui text-muted-foreground">{entry.description}</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {entry.auth ? "Requires authorization" : "No sign-in required"}
                      </p>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    data-connector={entry.name}
                    aria-label={`Set up ${entry.title}`}
                    onClick={() => choose(entry)}
                  >
                    Set up
                  </Button>
                </li>
              ))}
            </ul>
            {!matches.length && (
              <p role="status" className="pb-3 text-ui text-muted-foreground">
                No other services match.
              </p>
            )}
            <Button size="sm" variant="ghost" data-connector="" onClick={() => choose(custom)}>
              <ConnectorIcon className="size-4" />
              Add custom connector
            </Button>
          </div>
        </div>
      ) : (
        <>
          <HarnessSetupHeader
            title={
              confirmRemove
                ? "Remove connector?"
                : item
                  ? "Edit connector"
                  : draft.name
                    ? `Set up ${draft.title}`
                    : "Add custom connector"
            }
            backLabel="Back to connectors"
            onBack={onBack}
            busy={busy}
          />
          <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain px-6 pb-6 wrap-anywhere">
            {confirmRemove && item ? (
              <>
                <DialogDescription>
                  Remove {item.title} and its linked accounts? This stops chats and automations
                  using the saved connection. Manually copied settings remain separate.
                </DialogDescription>
                <div className="flex justify-end gap-2">
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      change.reset();
                      setConfirmRemove(false);
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="destructive"
                    loading={busy}
                    disabled={busy}
                    onClick={() => change.mutate(item.name)}
                  >
                    Remove
                  </Button>
                </div>
              </>
            ) : (
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!conflict && name && draft.title.trim() && !busy)
                    change.mutate({ name, title: draft.title.trim(), url: draft.url.trim() });
                }}
              >
                <DialogDescription>
                  {item
                    ? "Changing the address removes its linked accounts and stops existing saved connections."
                    : "Saving an address does not contact the server or sign you in."}
                </DialogDescription>
                <fieldset disabled={busy} className="min-w-0 space-y-3">
                  {(!draft.name || item) && (
                    <label className="block space-y-1">
                      <span>Name</span>
                      <Input
                        required
                        maxLength={128}
                        value={draft.title}
                        onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                      />
                    </label>
                  )}
                  <label className="block space-y-1">
                    <span className="flex items-center gap-2">
                      <ConnectorIcon url={draft.url.trim()} className="size-4" />
                      MCP server URL
                    </span>
                    <Input
                      type="url"
                      required
                      autoComplete="off"
                      maxLength={2048}
                      pattern="https://[^?#]+"
                      readOnly={!item && !!draft.name}
                      placeholder="https://example.com/mcp"
                      value={draft.url}
                      onChange={(event) => setDraft({ ...draft, url: event.target.value })}
                    />
                  </label>
                  {(!draft.name || item) && (
                    <p className="text-xs text-muted-foreground">
                      Only use trusted HTTPS endpoints. Leave out credentials, query parameters and
                      fragments.
                    </p>
                  )}
                  {option && (
                    <div className="space-y-2 text-ui">
                      <p>{option.auth ?? "No sign-in required."}</p>
                      <a
                        className="inline-flex items-center gap-1 underline"
                        href={option.docs}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {option.title} setup guide{" "}
                        <ExternalLinkIcon className="size-3.5" aria-hidden />
                      </a>
                    </div>
                  )}
                  {conflict && <p role="alert">That connector name is already in use.</p>}
                  {draft.title && !name && (
                    <p role="alert">Include a letter from A to Z or a number in the name.</p>
                  )}
                </fieldset>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {item && (
                    <Button
                      type="button"
                      className="mr-auto"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        change.reset();
                        setConfirmRemove(true);
                      }}
                    >
                      Remove
                    </Button>
                  )}
                  <Button
                    type="submit"
                    disabled={busy || conflict || !name || !draft.title.trim() || !draft.url.trim()}
                    loading={busy}
                  >
                    {item ? "Save changes" : "Save connector"}
                  </Button>
                </div>
              </form>
            )}
            {change.error && (
              <p role="alert" className="text-ui text-destructive">
                {change.error.message}
              </p>
            )}
          </div>
        </>
      )}
    </DialogContent>
  );
}
