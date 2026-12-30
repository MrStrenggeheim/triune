// Modified for Triune.
import { TooltipButton } from "@/components/ui/tooltip";
// Onboarding step 3: join an existing server or add a new one. Lists
// recent/managed servers from the triuneSetup bridge as selectable cards
// (each with a three-dot menu: view info / delete), plus a URL input to add
// one. Join connects to the chosen/entered server.

import { type ComponentType, type ReactNode, useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Cloudy,
  Copy,
  Laptop,
  type LucideProps,
  MoreHorizontal,
  Play,
  Plus,
  Server,
  SquareArrowOutUpRight,
  TabletSmartphone,
  Trash2,
  Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import type {
  ConnectProgress,
  ConnectResult,
  ServerCheckResult,
} from "@/pages/onboarding/ServerSelectorV2";
import {
  ConnectStatus,
  InstallActionIcon,
  installActionLabel,
  OnboardingHeading,
} from "@/pages/onboarding/primitives";
import { cn } from "@/lib/utils";
import { ownServerName } from "@/lib/serverNames";
import {
  INVALID_SERVER_URL,
  isServerTarget,
  normalizeServerUrl,
  serverAddress,
} from "./serverTargets";

export { normalizeServerUrl } from "./serverTargets";

const REMOTE_SETUP_URL = "https://github.com/MrStrenggeheim/triune#run-on-a-remote-server-ssh";
// A URL pointing at the loopback interface is a local install.
const LOCAL_HOST_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i;

function isLocal(url: string): boolean {
  return LOCAL_HOST_RE.test(url);
}

// The CLI's local-server port (triune/host/local_server.py _DEFAULT_LOCAL_PORT).
const LOCAL_SERVER_PORT = "6767";

/** The CLI-managed local install (plain-HTTP loopback root on its port), which
 *  "Start Triune" boots. Any other loopback URL is an exact destination. */
export function isLocalInstall(url: string): boolean {
  if (!isLocal(url) || !isServerTarget(url)) return false;
  const u = new URL(url);
  return u.protocol === "http:" && u.port === LOCAL_SERVER_PORT && u.pathname === "/";
}

/** Card title: the organization's name for a managed server; local servers
 *  read as "Local installation (host)"; else the server's own name beside its
 *  host (display only), else the host. */
function serverTitle(url: string, managedName?: string | null, ownName?: string | null): string {
  if (managedName) return `${managedName} (${serverAddress(url)})`;
  if (isLocalInstall(url)) return `Local installation (${serverAddress(url)})`;
  return ownName ? `${ownName} (${serverAddress(url)})` : serverAddress(url);
}

/** Advisory reachability status for a just-added server. */
type CheckStatus = "checking" | "ok" | "reachable" | "unreachable";

function SectionHeader({ label, action }: { label: string; action?: ReactNode }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-base font-medium text-muted-foreground">{label}</span>
      {action}
    </div>
  );
}

// Hero tiles — what a cloud/shared server offers. Shown in the panel band on the
// add-server / server-detail steps.
const HERO_ICONS: ComponentType<LucideProps>[] = [Cloudy, TabletSmartphone, Users, Play];

/** Overlapping hero-icon row for the panel band (add-server / detail steps). */
export function ServerHeroIcons() {
  return (
    <div className="flex -space-x-2" aria-hidden="true">
      {HERO_ICONS.map((Icon, index) => (
        <span
          key={Icon.displayName ?? index}
          className={cn(
            "flex size-12 items-center justify-center rounded-xl border bg-background",
            index === 0
              ? "border-brand-accent/25 text-brand-accent"
              : "border-border text-muted-foreground",
          )}
        >
          <Icon className="size-5" />
        </span>
      ))}
    </div>
  );
}

export function ServerSelectStep({
  initialUrl,
  error,
  recentServers,
  managedServers,
  managedServerNames,
  serverNames,
  installed,
  onBack,
  onConnect,
  connection = null,
  onCancelConnect,
  onRemove,
  onCopy,
  onCheckServer,
  confirmServer,
  onAddModeChange,
}: {
  initialUrl: string;
  error?: string;
  recentServers: string[];
  managedServers: string[];
  /** Display names for managed servers, server URL → name (from MDM). */
  managedServerNames?: Record<string, string>;
  /** Names servers gave themselves, origin → name. */
  serverNames?: Record<string, string>;
  /** CLI status for local setup; remote servers always offer "Open Triune". */
  installed?: boolean;
  /** Reports whether the URL-input ("add") view is showing, so the parent can
   *  swap the panel band (hero icons) for it. */
  onAddModeChange?: (addMode: boolean) => void;
  onBack: () => void;
  /** Connect to a URL; resolves `{error}` to show, else navigation is underway. */
  onConnect: (url: string) => Promise<ConnectResult>;
  /** Progress of the in-flight onConnect (null when idle). */
  connection?: ConnectProgress | null;
  onCancelConnect?: () => void;
  /** Remove a recent server from the list, if the shell supports it. */
  onRemove?: (url: string) => void;
  /** Copy text to the clipboard (native shell bridge — file:// blocks navigator.clipboard). */
  onCopy: (text: string) => void;
  /** Advisory reachability probe for a just-added server or the local install. */
  onCheckServer: (url: string) => Promise<ServerCheckResult>;
  confirmServer?: (url: string) => boolean;
}) {
  // Servers the user added this session (prepended to the persisted recents;
  // they only become real recents once actually connected to).
  const [addedServers, setAddedServers] = useState<string[]>([]);
  const listed = [...addedServers, ...managedServers, ...recentServers];

  // Exclusive focus: EITHER a listed server is selected (Join connects to it)
  // OR the input is active (Add adds a server; Join is disabled). Focusing the
  // input deselects; selecting a server clears the input.
  const initialListed = listed.includes(initialUrl);
  const failedUrl = error && initialUrl && !initialListed ? initialUrl : null;
  const [selected, setSelected] = useState<string | null>(initialListed ? initialUrl : null);
  const [typedUrl, setTypedUrl] = useState(failedUrl ?? "");
  const [invalid, setInvalid] = useState(error === INVALID_SERVER_URL);
  // Message from a rejected connect, so a failed Join shows something.
  const [connectError, setConnectError] = useState<string | null>(null);
  // Advisory per-server reachability status (added servers + the local install).
  const [checks, setChecks] = useState<Record<string, CheckStatus>>({});
  // The server whose detail accordion is expanded, or null (one at a time).
  const [expandedUrl, setExpandedUrl] = useState<string | null>(null);
  // "list": pick from existing servers (with an "Add server" button). "add":
  // the URL-input view (heading + input + benefits). Empty list → start in add.
  const [mode, setMode] = useState<"list" | "add">(
    invalid || listed.length === 0 || typedUrl ? "add" : "list",
  );
  // Back from the add view returns to the list only when it was opened from
  // there; otherwise (empty list, or opened directly) it exits the step.
  const [addFromList, setAddFromList] = useState(listed.length > 0 && (invalid || !!typedUrl));

  // Tell the parent when the add (URL-input) view is showing, so it can swap the
  // panel band to the hero icons.
  useEffect(() => {
    onAddModeChange?.(mode === "add");
  }, [mode, onAddModeChange]);

  // Default-select the first listed server on mount (mirrors "a recent is
  // pre-selected"), but not while the user is composing a new URL.
  const firstListed = managedServers[0] ?? recentServers[0] ?? null;
  useEffect(() => {
    if (firstListed !== null && !invalid)
      setSelected((prev) => (prev === null && typedUrl === "" ? firstListed : prev));
    // typedUrl intentionally omitted: only seed once from the arriving list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstListed]);

  // Probe the local-install rows (localhost and 127.0.0.1 can both be listed):
  // their action reads "Start" only when down.
  const localRows = mode === "list" && !invalid ? listed.filter(isLocalInstall) : [];
  const localRowsKey = localRows.join(" ");
  useEffect(() => {
    for (const url of localRows) {
      setChecks((prev) => ({ ...prev, [url]: "checking" }));
      onCheckServer(url)
        .then((r) => setChecks((prev) => ({ ...prev, [url]: r.status })))
        .catch(() => setChecks((prev) => ({ ...prev, [url]: "unreachable" })));
    }
    // Keyed on the URLs only: onCheckServer's identity changes every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localRowsKey]);

  const clearInputState = () => {
    setInvalid(false);
    setConnectError(null);
  };

  // Pick a listed server (exclusive with the input).
  const select = (url: string) => {
    setSelected(url);
    setTypedUrl("");
    clearInputState();
  };

  // Add the typed URL to the list, select it, and fire an advisory reachability
  // probe. Join is immediately usable on the added server; the check is async
  // and never blocks it.
  const addServer = () => {
    const url =
      typedUrl === failedUrl && isServerTarget(typedUrl) ? typedUrl : normalizeServerUrl(typedUrl);
    if (url === null) {
      setInvalid(true);
      setTypedUrl("");
      return;
    }
    if (globalThis.triuneUrl.isPlainHttpRemote(url) && !confirmServer?.(url)) return;
    if (!listed.includes(url)) setAddedServers((prev) => [url, ...prev]);
    setSelected(url);
    setTypedUrl("");
    clearInputState();
    setMode("list");
    if (isLocalInstall(url) && !listed.includes(url)) return;
    setChecks((prev) => ({ ...prev, [url]: "checking" }));
    onCheckServer(url)
      .then((r) => setChecks((prev) => ({ ...prev, [url]: r.status })))
      .catch(() => setChecks((prev) => ({ ...prev, [url]: "unreachable" })));
  };

  // Connect to the selected server.
  const join = async () => {
    if (selected === null || !listed.includes(selected)) return;
    setConnectError(null);
    const result = await onConnect(selected);
    setConnectError(result.error ?? null);
  };

  const removeServer = (url: string) => {
    onRemove?.(url);
    setAddedServers((prev) => prev.filter((u) => u !== url));
    if (selected === url) setSelected(null);
  };

  // Session-added servers are just recents the user hasn't connected to yet.
  const recentSection = [...addedServers, ...recentServers];
  // Joining the local install while it's down boots it → "Start", not "Open".
  const startsLocal =
    selected !== null && isLocalInstall(selected) && checks[selected] === "unreachable";
  const actionInstalled =
    installed ||
    (selected !== null &&
      (!isLocalInstall(selected) || checks[selected] === "ok" || checks[selected] === "reachable"));

  const managedName = (url: string): string | null =>
    managedServers.includes(url) && managedServerNames && Object.hasOwn(managedServerNames, url)
      ? managedServerNames[url]
      : null;
  const ownName = (url: string): string | null => ownServerName(serverNames, url);

  const renderRow = (url: string) => {
    const isSelected = selected === url;
    const removable = onRemove != null && !managedServers.includes(url);
    const check = checks[url];
    const isFirstRecent = url === recentServers[0] && addedServers.length === 0;
    const isExpanded = expandedUrl === url;
    return (
      <div
        key={url}
        className={cn(
          "flex flex-col rounded-lg border-2 px-3 py-2.5 transition-[border-color,background-color]",
          isSelected ? "border-primary bg-primary/5" : "border-border hover:bg-muted",
        )}
      >
        <div className="flex items-center gap-3">
          <TooltipButton
            type="button"
            disabled={connection !== null}
            onClick={() => select(url)}
            className="flex min-w-0 flex-1 items-center gap-3 text-left"
            aria-pressed={isSelected}
          >
            <span
              aria-hidden
              className={cn(
                "flex size-4 shrink-0 items-center justify-center rounded-full border",
                isSelected ? "border-primary" : "border-border",
              )}
            >
              {isSelected && <span className="size-2 rounded-full bg-primary" />}
            </span>
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-tag-pink text-brand-accent">
              {isLocal(url) ? (
                <Laptop className="size-4" aria-hidden />
              ) : (
                <Server className="size-4" aria-hidden />
              )}
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-base wrap-anywhere text-foreground" title={url}>
                {serverTitle(url, managedName(url), ownName(url))}
              </span>
              <span className="flex items-center gap-1.5 text-base text-muted-foreground">
                {isFirstRecent && (
                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] leading-none">
                    Last used
                  </span>
                )}
                {check ? (
                  <span
                    className={cn(
                      "truncate",
                      check === "unreachable" && !isLocalInstall(url) && "text-destructive",
                    )}
                  >
                    {check === "checking"
                      ? "Checking…"
                      : check === "ok"
                        ? "Triune server"
                        : check === "reachable"
                          ? "Reachable"
                          : isLocalInstall(url)
                            ? "Not running"
                            : "Can't reach"}
                  </span>
                ) : (
                  <span className="truncate">{isLocal(url) ? "Local" : "Remote"}</span>
                )}
              </span>
            </span>
          </TooltipButton>

          <TooltipButton
            type="button"
            onClick={() => setExpandedUrl((prev) => (prev === url ? null : url))}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label={`${isExpanded ? "Collapse" : "Expand"} ${serverAddress(url)}`}
            aria-expanded={isExpanded}
          >
            <ChevronDown
              className={cn("size-4 transition-transform", isExpanded && "rotate-180")}
              aria-hidden
            />
          </TooltipButton>

          {removable && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <TooltipButton
                  type="button"
                  className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                  disabled={connection !== null}
                  aria-label={`More options for ${serverAddress(url)}`}
                >
                  <MoreHorizontal className="size-4" aria-hidden />
                </TooltipButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem variant="destructive" onSelect={() => removeServer(url)}>
                  <Trash2 className="size-4" aria-hidden />
                  Delete from list
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        {isExpanded && <ServerDetails url={url} onCopy={onCopy} />}
      </div>
    );
  };

  return (
    <div className="flex h-full flex-col px-2 pb-1">
      <div className="pt-8">
        <OnboardingHeading>Join your team</OnboardingHeading>
      </div>

      {((error && error !== INVALID_SERVER_URL) || invalid || connectError) && (
        <div role="alert" className="mb-2 text-base text-destructive">
          {invalid ? (
            INVALID_SERVER_URL
          ) : (
            <>
              <span className="font-medium">Couldn&apos;t connect to the server: </span>
              {connectError ?? error}
            </>
          )}
        </div>
      )}

      {mode === "add" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-4">
          {/* One paragraph of what joining unlocks (design: sentences, not a list). */}
          <p className="text-base text-muted-foreground max-w-sm mx-auto text-center">
            Access agents from any device. Share sessions with your teammates. Keep sessions running
            in the cloud.
          </p>

          <div className="flex  items-center gap-2">
            {/* URL input with an inline Join on the right — no separate submit below. */}
            <div className="focus-field flex flex-1 items-center gap-2 rounded-lg border border-border px-3">
              <Input
                value={typedUrl}
                onChange={(e) => {
                  setTypedUrl(e.target.value);
                  setSelected(null);
                  clearInputState();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") addServer();
                }}
                placeholder="Enter Triune server URL"
                className="border-0 px-0 shadow-none"
                aria-label="Server URL"
                aria-invalid={invalid}
              />
            </div>
            <Button type="button" disabled={typedUrl.trim().length === 0} onClick={addServer}>
              Join
              <ArrowRight className="size-4" aria-hidden />
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-2 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
          {managedServers.length > 0 && (
            <section className="flex flex-col gap-2">
              <SectionHeader label="Preset (by your organization)" />
              {managedServers.map(renderRow)}
            </section>
          )}
          <section className="flex flex-col gap-2">
            <SectionHeader
              label="Recents"
              action={
                <TooltipButton
                  type="button"
                  disabled={connection !== null}
                  onClick={() => {
                    setSelected(null);
                    setAddFromList(true);
                    setMode("add");
                  }}
                  className="flex shrink-0 items-center gap-1 text-base text-muted-foreground hover:text-foreground"
                >
                  <Plus className="size-4" aria-hidden />
                  Add server
                </TooltipButton>
              }
            />
            {recentSection.map(renderRow)}
          </section>
        </div>
      )}

      <ConnectStatus connection={connection} onCancel={onCancelConnect} />

      <div className="mt-3 flex justify-between gap-2">
        {mode === "add" ? (
          <>
            <Button
              variant="ghost"
              size="lg"
              onClick={() => (addFromList ? setMode("list") : onBack())}
            >
              <ArrowLeft className="size-4" />
              Back
            </Button>
            <Button
              variant="ghost"
              asChild
              size="lg"
              className="h-auto min-h-9 shrink text-center whitespace-normal"
            >
              <a
                href={REMOTE_SETUP_URL}
                aria-label="Remote server setup guide"
                target="_blank"
                rel="noreferrer"
              >
                Setup guide
                <SquareArrowOutUpRight className="size-4" aria-hidden />
              </a>
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onBack} size="lg" disabled={connection !== null}>
              <ArrowLeft className="size-4" />
              Back
            </Button>
            <Button
              disabled={selected === null || !listed.includes(selected) || connection !== null}
              aria-busy={connection !== null || undefined}
              loading={connection !== null && connection.phase !== "authenticating"}
              onClick={join}
              size="lg"
            >
              <InstallActionIcon installed={actionInstalled} startsLocal={startsLocal} />
              {installActionLabel(actionInstalled, startsLocal)}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Inline server-detail accordion body (expanded row). Org / admin / last-used /
 * participants are mock placeholders — the setup bridge doesn't expose them
 * yet; the design shows them, so we display placeholders for remote servers.
 */
/** One label→value row with a leading icon (detail accordion). */
function DetailRow({
  icon: Icon,
  label,
  children,
}: {
  icon: ComponentType<LucideProps>;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-1">
      <span className="flex items-center gap-1 text-muted-foreground">
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span>{label}</span>
      </span>
      {children}
    </div>
  );
}

/** Inline server-detail body (icon-labeled rows). Shared by the list accordion
 *  and the single-server detail step. Mock org/admin fields for remote servers. */
export function ServerDetails({ url, onCopy }: { url: string; onCopy: (text: string) => void }) {
  const name = serverAddress(url);
  return (
    <div className="mt-2.5 flex flex-col border-t border-border pt-2.5 text-base">
      <DetailRow icon={Server} label="Server URL">
        <span className="flex min-w-0 items-center gap-1">
          <span className="truncate text-right text-foreground">{name}</span>
          <TooltipButton
            type="button"
            onClick={() => onCopy(url)}
            className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
            aria-label={`Copy ${name}`}
          >
            <Copy className="size-3.5" aria-hidden />
          </TooltipButton>
        </span>
      </DetailRow>
    </div>
  );
}
