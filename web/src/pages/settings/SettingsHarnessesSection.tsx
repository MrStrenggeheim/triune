// Modified for Triune.
import { ContentSkeleton } from "@/components/ui/loading";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDownIcon,
  KeyRoundIcon,
  Plus,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Link, useSearchParams } from "@/lib/routing";
import { Button } from "@/components/ui/button";
import { DisabledActionTooltip } from "@/components/DisabledActionTooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isFeatureEnabled } from "@/lib/capabilities";
import {
  fetchHarnessCatalog,
  type HarnessCatalog as ServerHarnessCatalog,
} from "@/lib/agentLabels";
import { isAcpHarnessAgent } from "@/lib/agentGrouping";
import { ComposerAgentIcon } from "@/components/ComposerAgentIcon";
import { checkClaudeMachineLogin, hostSupportsHarnessAccounts } from "@/lib/harnessAccountBinding";
import { useHarnessIdentities } from "@/hooks/useHarnessIdentities";
import { useViewerId } from "@/hooks/useViewerId";
import {
  useHarnessStartup,
  useHarnessVersion,
  useHosts,
  useInstallingHarnesses,
  useRefreshHarnesses,
  type Host,
} from "@/hooks/useHosts";
import { supportsHarnessAccounts } from "@/hooks/useHarnessAccounts";
import { distinctHostNames } from "@/hooks/useAccountOverview";
import { SettingsAccountsSection } from "./SettingsAccountsSection";
import { ApiError } from "@/lib/sessionsApi";
import {
  DEEPSEEK_HARNESS_ID,
  DEEPSEEK_NODE_REQUIREMENT,
  HARNESS_CREDENTIAL_COPY,
  harnessCredentialFamily,
  harnessInstallableOnHost,
  harnessReadinessOnHost,
  harnessWarningBadgeText,
  missingHarnessCredentialCopy,
  type HarnessCredentialKind,
} from "@/lib/harnessSetup";
import { NATIVE_CODING_AGENTS } from "@/lib/nativeCodingAgents";
import { BackButton } from "./HarnessCatalog";
import {
  AcpHarnessOptions,
  AcpHarnessSettings,
  AddAcpHarness,
  type AcpPreset,
} from "./AddAcpHarness";
import {
  DefaultAgentControl,
  DefaultModelSettings,
  useHarnessDefaults,
} from "./DefaultModelSettings";
import {
  HarnessFixDialog,
  HarnessSetupHeader,
  type HarnessFixMode,
  type HarnessFixResult,
} from "./HarnessFixDialog";
import { useSettingsRoute } from "../../shell/settingsNav";

interface HarnessEntry {
  /** Host readiness and setup key, including custom acp:<slug> entries. */
  harness: string;
  name: string;
  description: string;
  agentName: string;
  tracksAuth?: boolean;
}

// One-line descriptions per harness, keyed by native slug. The server catalog
// (/v1/harnesses) carries no descriptions, so these live here; the rest of each
// entry (name, icon, order) comes from NATIVE_CODING_AGENTS.
const HARNESS_DESCRIPTIONS: Record<string, string> = {
  "claude-native":
    "Anthropic’s coding agent for understanding codebases, editing files, and running development workflows.",
  "codex-native":
    "OpenAI’s coding agent for building features, fixing bugs, and working across repositories.",
  "opencode-native": "An open-source coding agent for the terminal, IDE, and desktop.",
  "cursor-native":
    "An AI code editor with agent workflows for navigating, editing, and shipping code.",
  "pi-native": "A minimal, extensible coding agent harness built for terminal workflows.",
  "devin-native": "Cognition’s autonomous coding agent for end-to-end software tasks.",
  "antigravity-native":
    "Google’s agent-first development platform for planning and executing software tasks.",
  "kiro-native":
    "An agentic IDE for spec-driven development, hooks, and production-ready software.",
  "qwen-native": "An open-source terminal coding agent powered by Qwen models.",
  "goose-native": "An open-source local AI agent for coding, automation, and extensible workflows.",
  "kimi-native":
    "A terminal coding agent for editing code, running commands, and completing development tasks.",
  "hermes-native": "A self-improving AI agent that learns reusable skills from experience.",
};

const NATIVE_ENTRIES: HarnessEntry[] = [...NATIVE_CODING_AGENTS]
  .sort((a, b) => a.sortRank - b.sortRank)
  .map((spec) => ({
    harness: spec.harness,
    name: spec.displayName,
    agentName: spec.agentName,
    description: HARNESS_DESCRIPTIONS[spec.harness] ?? "",
  }));

// Match the composer's standalone harnesses. Other server labels describe
// overrides for bundle agents, including names shared with native wrappers.
function harnessEntries(catalog?: ServerHarnessCatalog): HarnessEntry[] {
  const entries = new Map(NATIVE_ENTRIES.map((entry) => [entry.harness, entry]));
  const acpIds = new Set([DEEPSEEK_HARNESS_ID, ...(catalog?.acpHarnesses ?? [])]);
  for (const harness of Object.keys(catalog?.labels ?? {})) {
    if (isAcpHarnessAgent({ harness })) acpIds.add(harness);
  }
  for (const harness of acpIds) {
    if (entries.has(harness)) continue;
    const fallback = harness === DEEPSEEK_HARNESS_ID ? "DeepSeek Harness" : harness;
    entries.set(harness, {
      harness,
      name: catalog?.labels[harness] || fallback,
      agentName: harness.replace(/^acp:/, ""),
      description: `ACP · ${harness}`,
    });
  }
  return [...entries.values()].map((entry) => {
    const auth = catalog?.setupSteps?.[entry.harness]?.find((step) => step.kind === "auth");
    return {
      ...entry,
      tracksAuth: auth
        ? auth.status_key === "authed"
        : !!harnessCredentialFamily(entry.harness) || entry.harness === DEEPSEEK_HARNESS_ID,
    };
  });
}

export function useHarnessGalleryEntries() {
  const catalog = useQuery({
    queryKey: ["harness-labels"],
    queryFn: fetchHarnessCatalog,
    staleTime: 30_000,
  });
  const entries = useMemo(() => harnessEntries(catalog.data), [catalog.data]);
  return { entries, catalog };
}

function hostHarnessKey(hostId: string, harness: string): string {
  return `${hostId}:${harness}`;
}

// Keep the last reported setup visible offline and when sign-in or a probe fails.
function hasSetup(host: Host, harness: string) {
  const value = host.configured_harnesses?.[harness];
  return value === true || (typeof value === "string" && value !== "binary-missing");
}

/**
 * Settings → Harnesses: the harness grid at /settings/harnesses, or one
 * harness's details at /settings/harnesses/<harness>. An unknown slug shows the
 * grid. Explicit machine selections are carried in the URL.
 */
export const SettingsHarnessesSection = () => {
  const { harness } = useSettingsRoute();
  const info = useServerInfo();
  const queryClient = useQueryClient();
  const hostQuery = useHosts({ refetchOnFocus: true });
  const hosts = hostQuery.data;
  const { entries, catalog } = useHarnessGalleryEntries();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedHostId = searchParams.get("host");
  const requestedHarness = searchParams.get("harness");
  const viewerId = useViewerId();
  const directory = useHarnessIdentities(!harness && viewerId !== null);
  const harnessesPath =
    requestedHostId === null
      ? "/settings/harnesses"
      : `/settings/harnesses?host=${encodeURIComponent(requestedHostId)}`;
  const [credentialKinds, setCredentialKinds] = useState<Record<string, HarnessCredentialKind>>({});

  // Gate the "Set up" affordance on the install feature, matching New Chat: with
  // it off the setup dialog has no runnable install step, so we show status
  // only (no button that opens a dead-end dialog).
  const canSetup = isFeatureEnabled(info, "harness_install");

  // Online hosts first, then offline (disabled in the menu). Default the
  // selection to the first online host; the picker can override.
  const sortedHosts = useMemo(
    () =>
      distinctHostNames(hosts ?? []).sort(
        (a, b) => Number(b.status === "online") - Number(a.status === "online"),
      ),
    [hosts],
  );
  const machine = sortedHosts.find((host) =>
    requestedHostId === null ? host.status === "online" : host.host_id === requestedHostId,
  );
  const galleryHosts =
    requestedHostId && machine
      ? [machine, ...sortedHosts.filter((host) => host.host_id !== requestedHostId)]
      : sortedHosts;
  const selectedHost = machine?.status === "online" ? machine : null;
  const installing = useInstallingHarnesses(selectedHost?.host_id ?? "");
  // New-session defaults are global. Only the defaults filter sees this union.
  const online = sortedHosts.filter((host) => host.status === "online");
  const defaults = useHarnessDefaults(
    online.length
      ? {
          ...online[0],
          configured_harnesses: Object.fromEntries(
            online.flatMap((host) =>
              Object.entries(host.configured_harnesses ?? {}).filter(([, value]) => value === true),
            ),
          ),
        }
      : null,
  );

  // Capture the selected host when the fix opens so a later host change cannot
  // redirect an in-progress install or credential write to another machine.
  const [fixTarget, setFixTarget] = useState<{
    entry: HarnessEntry;
    host: Host;
    mode: HarnessFixMode;
  } | null>(null);
  const openFix = (entry: HarnessEntry, targetHost: Host, mode: HarnessFixMode) => {
    // Older servers omit update support. Never infer it from installation.
    const host =
      mode === "update" && targetHost.harness_update === undefined
        ? { ...targetHost, harness_update: false }
        : targetHost;
    setFixTarget({ entry, host, mode });
  };

  const [addingOn, setAddingOn] = useState<string | null>(null);
  const addingHost = online.find((host) => host.host_id === addingOn);
  useEffect(() => {
    if (addingOn && !addingHost) setAddingOn(null);
  }, [addingOn, addingHost]);
  const applyFix = (
    fixedHost: Host,
    entry: HarnessEntry,
    { configuredHarnesses, credentialKind, version, gatewayInference }: HarnessFixResult,
  ) => {
    queryClient.setQueriesData<Host[]>({ queryKey: ["hosts"] }, (cachedHosts) =>
      cachedHosts?.map((cachedHost) =>
        cachedHost.host_id === fixedHost.host_id
          ? {
              ...cachedHost,
              configured_harnesses: configuredHarnesses,
              ...(gatewayInference !== undefined ? { gateway_inference: gatewayInference } : {}),
            }
          : cachedHost,
      ),
    );
    const versionKey = ["harness-version", fixedHost.host_id, entry.harness];
    void queryClient.invalidateQueries({
      queryKey: ["harness-login", fixedHost.host_id, entry.harness],
    });
    if (version) queryClient.setQueryData(versionKey, version);
    void queryClient.invalidateQueries({ queryKey: versionKey });
    if (credentialKind) {
      setCredentialKinds((current) => ({
        ...current,
        [hostHarnessKey(fixedHost.host_id, entry.harness)]: credentialKind,
      }));
    }
  };
  const configured = entries.filter(
    (entry) =>
      sortedHosts.some((host) => hasSetup(host, entry.harness)) ||
      directory.identities.some((identity) => identity.harness === entry.harness),
  );
  const detail = entries.find(
    (entry) => entry.harness === harness || encodeURIComponent(entry.harness) === harness,
  );
  const machineSelector = sortedHosts.length > 0 && (
    <HostSelect
      hosts={sortedHosts}
      selected={machine ?? null}
      onSelect={(hostId) => {
        const nextParams = new URLSearchParams(searchParams);
        nextParams.set("host", hostId);
        setSearchParams(nextParams, { replace: true });
      }}
    />
  );
  let noHostMessage: string | undefined;
  if (hostQuery.isError) {
    noHostMessage = "Couldn’t load machines.";
  } else if (requestedHostId !== null) {
    noHostMessage = machine ? "This machine is offline." : "This machine is unavailable.";
  }
  const noHostNotice = hostQuery.isPending ? (
    <ContentSkeleton label="Loading machines…" rows={2} />
  ) : (
    <NoHostNotice message={noHostMessage} />
  );

  return (
    <div className="@container">
      {detail?.harness.startsWith("acp:") ? (
        <>
          <BackButton label="Harnesses" to={harnessesPath} />
          <h1 className="settings-page-title mb-6 text-2xl font-semibold wrap-anywhere">
            {detail.name}
          </h1>
          {requestedHostId !== null && machineSelector && (
            <div className="mb-6">{machineSelector}</div>
          )}
          {selectedHost ? (
            <AcpHarnessSettings
              harness={detail.harness}
              name={detail.name}
              hostName={selectedHost.name}
              configured={selectedHost.configured_harnesses?.[detail.harness] === true}
            />
          ) : (
            noHostNotice
          )}
        </>
      ) : detail ? (
        <HarnessDetail
          key={detail.harness}
          entry={detail}
          host={selectedHost}
          machineSelector={
            ((canSetup && selectedHost) || requestedHostId !== null) && machineSelector
          }
          harnessesPath={harnessesPath}
          noHostNotice={noHostNotice}
          canSetup={canSetup}
          installing={installing.has(detail.harness)}
          credentialKind={
            selectedHost
              ? credentialKinds[hostHarnessKey(selectedHost.host_id, detail.harness)]
              : undefined
          }
          onFix={(mode) => selectedHost && openFix(detail, selectedHost, mode)}
        />
      ) : (
        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="settings-page-title min-w-0 text-2xl font-semibold wrap-anywhere">
              Harnesses
            </h1>
            <Dialog
              open={!!addingHost}
              onOpenChange={(open) =>
                setAddingOn(open && selectedHost ? selectedHost.host_id : null)
              }
            >
              <DialogTrigger asChild>
                <Button disabled={!selectedHost} data-testid="harness-add">
                  <Plus aria-hidden />
                  Add harness
                </Button>
              </DialogTrigger>
              {addingHost && (
                <AddHarnessDialog
                  entries={entries}
                  host={addingHost}
                  hosts={sortedHosts}
                  onSelectHost={setAddingOn}
                  canSetup={canSetup}
                  onRefresh={() => {
                    void catalog.refetch();
                    void hostQuery.refetch();
                    void queryClient.invalidateQueries({
                      queryKey: ["available-agents-catalog"],
                    });
                    void queryClient.invalidateQueries({ queryKey: ["available-agents"] });
                  }}
                  onFixed={applyFix}
                  onClose={() => setAddingOn(null)}
                />
              )}
            </Dialog>
          </div>
          <DefaultAgentControl defaults={defaults} />
          {directory.error && (
            <p role="alert" className="text-ui text-muted-foreground">
              Couldn’t load linked accounts.{" "}
              <Button variant="link" size="sm" onClick={() => void directory.refresh()}>
                Retry
              </Button>
            </p>
          )}
          {catalog.isError && (
            <p role="alert" className="text-ui text-muted-foreground">
              Couldn’t load the full harness catalog.{" "}
              <Button variant="link" size="sm" onClick={() => void catalog.refetch()}>
                Retry
              </Button>
            </p>
          )}
          {hostQuery.isError && (
            <p role="alert" className="text-ui text-muted-foreground">
              Couldn’t refresh machines.{" "}
              <Button variant="link" size="sm" onClick={() => void hostQuery.refetch()}>
                Retry
              </Button>
            </p>
          )}
          {!selectedHost && !hostQuery.isError && noHostNotice}
          {selectedHost &&
            configured.length === 0 &&
            (catalog.isPending || directory.loading ? (
              <ContentSkeleton label="Loading harnesses…" rows={2} />
            ) : (
              <p className="text-ui break-words text-muted-foreground">
                No machines report a harness setup. Choose Add harness to see setup options.
              </p>
            ))}
          {configured.length > 0 && (
            <div className="flex min-w-0 flex-col gap-4">
              {configured.map((entry) => (
                <HarnessCard
                  key={entry.harness}
                  entry={entry}
                  hosts={galleryHosts}
                  selectedHost={machine}
                  targeted={requestedHarness === entry.harness}
                  canSetup={canSetup}
                  credentialKinds={credentialKinds}
                  onFix={(host, mode) => openFix(entry, host, mode)}
                />
              ))}
            </div>
          )}
        </div>
      )}
      {fixTarget && (
        <HarnessFixDialog
          open
          onOpenChange={(open) => !open && setFixTarget(null)}
          mode={fixTarget.mode}
          host={fixTarget.host}
          harness={fixTarget.entry.harness}
          harnessLabel={fixTarget.entry.name}
          onFixed={(result) => applyFix(fixTarget.host, fixTarget.entry, result)}
        />
      )}
    </div>
  );
};

function NoHostNotice({
  message = "Connect a machine to add or repair harnesses.",
}: {
  message?: string;
}) {
  return (
    <p className="text-ui text-muted-foreground" data-testid="harness-no-host">
      {message}
    </p>
  );
}

/** Online/offline status dot, mirroring the composer host rows. */
function HostStatusDot({ online }: { online: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-2 shrink-0 rounded-full",
        online ? "bg-success" : "border-[1.5px] border-muted-foreground",
      )}
    />
  );
}

/**
 * Host picker for Add harness and General. Opens a menu
 * of hosts (online selectable, offline disabled). Mirrors the composer's host
 * rows (status dot + name) without its connect-new-host / sandbox affordances.
 */
function HostSelect({
  hosts,
  selected,
  onSelect,
}: {
  hosts: Host[];
  selected: Host | null;
  onSelect: (hostId: string) => void;
}) {
  const labelId = useId();
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span id={labelId} className="text-ui text-muted-foreground">
        Machine
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            menuFeedback="composer"
            size="sm"
            type="button"
            aria-describedby={labelId}
            className="h-8 min-w-0 shrink gap-1.5 rounded-lg border-0 px-2 md:h-7"
            data-testid="harness-host-select"
            componentId="settings.harnesses.host"
          >
            <HostStatusDot online={selected?.status === "online"} />
            <span className="max-w-40 truncate">{selected?.name ?? "Select a host"}</span>
            <ChevronDownIcon data-icon-size="12" className="size-3 shrink-0 opacity-60" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-52">
          {hosts.map((h) => {
            const online = h.status === "online";
            return (
              <DropdownMenuItem
                key={h.host_id}
                disabled={!online}
                onSelect={() => online && onSelect(h.host_id)}
                aria-current={h.host_id === selected?.host_id ? "true" : undefined}
                data-active={h.host_id === selected?.host_id ? "true" : undefined}
                data-testid={`harness-host-${h.host_id}`}
                className="gap-1.5 data-[active=true]:bg-muted dark:data-[active=true]:bg-muted/50"
              >
                <HostStatusDot online={online} />
                <span className="min-w-0 flex-1 truncate">{h.name}</span>
                {!online && <span className="text-xs text-muted-foreground">Offline</span>}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** Readiness of *harness* on *host*, reduced to what the grid and details show. */
function harnessStatus(harness: string, host: Host | null) {
  const readiness = harnessReadinessOnHost(harness, host);
  return {
    prerequisite:
      harness === DEEPSEEK_HARNESS_ID && readiness.reason === "version-too-low"
        ? DEEPSEEK_NODE_REQUIREMENT
        : null,
    ready: readiness.state === "available" && readiness.reason === "ready",
    needsSetup: readiness.state === "setup-required" || readiness.state === "broken",
    reason:
      readiness.reason === "ready" || readiness.reason === "readiness-unknown"
        ? null
        : readiness.reason,
  };
}

function credentialPresentation(
  host: Host | null,
  harness: string,
  override?: HarnessCredentialKind,
) {
  if (harness === DEEPSEEK_HARNESS_ID)
    return { label: "API key", description: "DeepSeek API key stored on this host" };
  if (override === "personal") {
    return HARNESS_CREDENTIAL_COPY.personal;
  }
  if (override === "isaac" || host?.gateway_inference?.[harness] === true) {
    return HARNESS_CREDENTIAL_COPY.isaac;
  }
  return { label: "Signed in", description: "Uses the harness's own login on this host" };
}

function reconfigurationReason(reason: string | null) {
  if (reason === "needs-auth") return "Missing credentials";
  if (reason === "version-too-low") return "Out of date";
  if (reason === "binary-missing") return "Not installed";
  if (reason === "readiness-error") return "Readiness check failed";
  if (reason === "probe-failed") return "Version check failed";
  if (reason === "unconfigured") return "Not configured";
  const fallback = harnessWarningBadgeText(reason);
  return fallback.charAt(0).toUpperCase() + fallback.slice(1);
}

function HarnessStatusText({
  status,
  installedOnly,
  installedVersion,
  configuredCredential,
  enhanced,
}: {
  status: ReturnType<typeof harnessStatus>;
  installedOnly: boolean;
  installedVersion?: string;
  configuredCredential?: string;
  enhanced: boolean;
}) {
  if (status.ready) {
    return (
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs wrap-anywhere">
        <span className="text-success">{installedOnly ? "Installed" : "Configured"}</span>
        {installedVersion && <span className="text-muted-foreground">{installedVersion}</span>}
        {configuredCredential && (
          <span className="text-muted-foreground">· {configuredCredential}</span>
        )}
      </span>
    );
  }
  if (status.needsSetup && !enhanced) {
    const text = harnessWarningBadgeText(status.reason);
    return (
      <span className="text-xs text-amber-600 dark:text-amber-500">
        {text.charAt(0).toUpperCase() + text.slice(1)}
      </span>
    );
  }
  return (
    <span className="flex w-fit items-center gap-1 text-xs text-muted-foreground">
      {status.needsSetup && (
        <TriangleAlertIcon className="size-3.5 text-amber-600 dark:text-amber-500" aria-hidden />
      )}
      {status.prerequisite ??
        (status.reason ? reconfigurationReason(status.reason) : "Readiness unknown")}
    </span>
  );
}

function HarnessIcon({ entry }: { entry: HarnessEntry }) {
  return (
    <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border [&_img]:size-5 [&_svg]:size-5">
      <ComposerAgentIcon agent={{ name: entry.agentName, harness: entry.harness }} />
    </div>
  );
}

type AddPage =
  | { kind: "managed"; entry: HarnessEntry; host: Host }
  | { kind: "registered"; entry: HarnessEntry }
  | { kind: "acp"; preset: AcpPreset };

function AddHarnessDialog({
  entries,
  host,
  hosts,
  onSelectHost,
  canSetup,
  onFixed,
  onClose,
  onRefresh,
}: {
  entries: HarnessEntry[];
  host: Host;
  hosts: Host[];
  onSelectHost: (hostId: string) => void;
  canSetup: boolean;
  onFixed: (host: Host, entry: HarnessEntry, result: HarnessFixResult) => void;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const installing = useInstallingHarnesses(host.host_id);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<AddPage | null>(null);
  const [saving, setSaving] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const previous = useRef<{ scrollTop: number; choice: string } | null>(null);
  const showPage = (next: AddPage, choice: string) => {
    previous.current = { scrollTop: list.current?.scrollTop ?? 0, choice };
    setPage(next);
  };
  const back = () => setPage(null);

  useLayoutEffect(() => {
    if (page || !previous.current || !list.current) return;
    const { scrollTop, choice } = previous.current;
    previous.current = null;
    list.current.scrollTop = scrollTop;
    // A refresh may have finished setup while this page was open.
    const action = Array.from(
      list.current.querySelectorAll<HTMLButtonElement>("[data-harness-choice]"),
    ).find((button) => button.dataset.harnessChoice === choice && !button.disabled);
    (action ?? searchInput.current)?.focus({ preventScroll: true });
  }, [page]);

  const existingHarnessIds = entries.map((entry) => entry.harness);
  const search = query.trim().toLowerCase();
  const matches = entries.filter((entry) =>
    [entry.name, entry.harness, entry.description].some((value) =>
      value.toLowerCase().includes(search),
    ),
  );
  const canFix = canSetup && !host.sandbox_provider;
  return (
    <DialogContent
      showCloseButton={!saving}
      onEscapeKeyDown={(event) => saving && event.preventDefault()}
      onInteractOutside={(event) => saving && event.preventDefault()}
      className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg sm:has-[[data-harness-login]]:max-w-3xl"
      {...(page ? { "aria-describedby": undefined } : {})}
    >
      {page?.kind === "managed" ? (
        <HarnessFixDialog
          open
          mode={
            page.host.configured_harnesses?.[page.entry.harness] === true ? "reconfigure" : "setup"
          }
          host={page.host}
          harness={page.entry.harness}
          harnessLabel={page.entry.name}
          onBack={back}
          onSavingChange={setSaving}
          onOpenChange={(open) => !open && onClose()}
          onFixed={(result) => onFixed(page.host, page.entry, result)}
        />
      ) : page ? (
        <>
          <HarnessSetupHeader
            title={
              page.kind === "registered"
                ? `Set up ${page.entry.name}`
                : page.preset.name
                  ? `Set up ${page.preset.name}`
                  : "Add custom ACP"
            }
            onBack={back}
          />
          <div className="flex min-h-0 min-w-0 flex-col gap-3 overflow-x-hidden overflow-y-auto overscroll-contain px-6 pb-6 wrap-anywhere">
            {page.kind === "registered" ? (
              <AcpHarnessSettings
                harness={page.entry.harness}
                name={page.entry.name}
                hostName={host.name}
                configured={host.configured_harnesses?.[page.entry.harness] === true}
              />
            ) : (
              <AddAcpHarness
                preset={page.preset}
                existingHarnessIds={existingHarnessIds}
                hostName={host.name}
                onRefresh={onRefresh}
              />
            )}
          </div>
        </>
      ) : (
        <div className="flex min-h-0 flex-col gap-4 p-6">
          <DialogHeader className="pr-6">
            <DialogTitle>Add harness</DialogTitle>
            <DialogDescription className="wrap-anywhere">
              {host.sandbox_provider
                ? `Setup is managed by the sandbox on ${host.name}.`
                : canSetup
                  ? `Set up or repair a harness on ${host.name}.`
                  : `In-app setup is disabled on ${host.name}.`}
            </DialogDescription>
          </DialogHeader>
          {hosts.length > 1 && <HostSelect hosts={hosts} selected={host} onSelect={onSelectHost} />}
          <div className="focus-field flex h-8 min-w-0 shrink-0 items-center gap-2 rounded-lg border border-border px-2.5">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <input
              ref={searchInput}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search harnesses…"
              aria-label="Search harnesses"
              data-testid="harness-search"
              className="min-w-0 flex-1 bg-transparent text-ui placeholder:text-muted-foreground/50"
            />
          </div>
          <div
            ref={list}
            data-testid="harness-add-list"
            className="-mx-4 min-h-0 min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain px-4 wrap-anywhere"
          >
            <ul className="divide-y divide-border">
              {matches.map((entry) => {
                const status = harnessStatus(entry.harness, host);
                const custom = entry.harness.startsWith("acp:");
                const installedOnly = status.ready && !custom && !entry.tracksAuth;
                const busy = installing.has(entry.harness);
                return (
                  <li
                    key={entry.harness}
                    data-testid={`harness-option-${entry.harness}`}
                    className="flex flex-wrap items-center justify-between gap-2 py-3"
                  >
                    <div className="flex min-w-0 flex-[1_1_10rem] items-center gap-3">
                      <HarnessIcon entry={entry} />
                      <div className="min-w-0 wrap-anywhere">
                        <div className="font-medium">{entry.name}</div>
                        {entry.harness.startsWith("acp:") && (
                          <div className="text-xs text-muted-foreground">{entry.harness}</div>
                        )}
                        {status.ready ? (
                          <span className="text-xs text-success">
                            {installedOnly ? "Installed · Sign-in unverified" : "Configured"}
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">
                            {status.prerequisite ??
                              (status.reason
                                ? reconfigurationReason(status.reason)
                                : "Readiness unknown")}
                          </span>
                        )}
                      </div>
                    </div>
                    {(!status.ready || installedOnly) && (custom || canFix) && (
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={`Set up ${entry.name}`}
                        data-testid={`harness-action-${entry.harness}`}
                        data-harness-choice={entry.harness}
                        componentId="settings.harnesses.setup"
                        disabled={busy}
                        onClick={() =>
                          showPage(
                            custom
                              ? { kind: "registered", entry }
                              : { kind: "managed", entry, host },
                            entry.harness,
                          )
                        }
                      >
                        {busy ? "Working…" : "Set up"}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <AcpHarnessOptions
              query={query}
              existingHarnessIds={existingHarnessIds}
              onSelect={(preset) =>
                showPage(
                  { kind: "acp", preset },
                  preset.name ? `suggestion:${preset.name}` : "custom",
                )
              }
            />
          </div>
        </div>
      )}
    </DialogContent>
  );
}

function HarnessCard({
  entry,
  hosts,
  selectedHost,
  targeted,
  canSetup,
  credentialKinds,
  onFix,
}: {
  entry: HarnessEntry;
  hosts: Host[];
  selectedHost?: Host;
  targeted: boolean;
  canSetup: boolean;
  credentialKinds: Record<string, HarnessCredentialKind>;
  onFix: (host: Host, mode: HarnessFixMode) => void;
}) {
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (targeted) card.current?.scrollIntoView?.({ block: "start" });
  }, [targeted, selectedHost?.host_id]);
  const custom = entry.harness.startsWith("acp:");
  return (
    <article
      ref={card}
      aria-label={entry.name}
      data-testid={`harness-card-${entry.harness}`}
      className="flex min-w-0 scroll-mt-4 flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex min-w-0 items-center gap-3">
        <HarnessIcon entry={entry} />
        <h2 className="min-w-0 flex-1 text-ui font-medium wrap-anywhere">{entry.name}</h2>
      </div>
      {custom && (
        <span className="text-xs wrap-anywhere text-muted-foreground">{entry.harness}</span>
      )}
      <ul className="divide-y divide-border">
        {hosts.map((host) => (
          <HarnessMachine
            key={host.host_id}
            host={host}
            entry={entry}
            selected={host.host_id === selectedHost?.host_id}
            canSetup={canSetup}
            credentialKind={credentialKinds[hostHarnessKey(host.host_id, entry.harness)]}
            onFix={(mode) => onFix(host, mode)}
          />
        ))}
      </ul>
      {supportsHarnessAccounts(entry.harness) && (
        <div className="border-t border-border pt-3">
          <SettingsAccountsSection harnessId={entry.harness} />
        </div>
      )}
    </article>
  );
}

function HarnessMachine({
  entry,
  host,
  selected,
  canSetup,
  credentialKind,
  onFix,
}: {
  entry: HarnessEntry;
  host: Host;
  selected: boolean;
  canSetup: boolean;
  credentialKind?: HarnessCredentialKind;
  onFix: (mode: HarnessFixMode) => void;
}) {
  const reported = harnessStatus(entry.harness, host);
  const accounts = supportsHarnessAccounts(entry.harness);
  // A sign-in failure still confirms that the native CLI is installed.
  const status =
    accounts && (reported.reason === "needs-auth" || reported.reason === "auth-probe-failed")
      ? { ...reported, ready: true, needsSetup: false, reason: null }
      : reported;
  const online = host.status === "online";
  const installing = useInstallingHarnesses(host.host_id).has(entry.harness);
  const custom = entry.harness.startsWith("acp:");
  const target = `${entry.name} on ${host.name}`;
  const detail = `/settings/harnesses/${encodeURIComponent(entry.harness)}?host=${encodeURIComponent(host.host_id)}`;
  const info = useServerInfo();
  const managedUpdate =
    host.harness_update === true && harnessInstallableOnHost(info, entry.harness, host, true);
  const updateDisabled = host.sandbox_provider
    ? "Updates are managed by the sandbox."
    : !canSetup
      ? "In-app updates are disabled on this server."
      : undefined;
  return (
    <li
      data-host-id={host.host_id}
      className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2"
    >
      <div className="flex min-w-0 flex-[1_1_10rem] flex-col gap-1">
        <span className="flex min-w-0 items-center gap-2 text-ui wrap-anywhere">
          <HostStatusDot online={online} />
          {host.name}
        </span>
        {online ? (
          <HarnessStatusText
            status={status}
            installedOnly={!custom && !accounts && !entry.tracksAuth}
            enhanced={canSetup}
            configuredCredential={
              reported.ready &&
              canSetup &&
              !custom &&
              entry.tracksAuth &&
              (!accounts || host.gateway_inference?.[entry.harness])
                ? credentialPresentation(host, entry.harness, credentialKind).label
                : undefined
            }
          />
        ) : (
          <span className="text-xs text-muted-foreground">Offline</span>
        )}
      </div>
      {online && (
        <div className="ml-auto flex items-center gap-1">
          {!custom && status.ready && (
            <DisabledActionTooltip label={`Update ${target}`} reason={updateDisabled}>
              <Button
                size="icon-sm"
                variant="ghost"
                className="text-muted-foreground"
                aria-label={`Update ${target}`}
                data-testid={selected ? `harness-update-${entry.harness}` : undefined}
                disabled={!!updateDisabled}
                loading={installing}
                tooltip={
                  managedUpdate
                    ? `Update ${target}`
                    : `Show manual update instructions for ${target}`
                }
                onClick={() => onFix("update")}
              >
                <RefreshCwIcon aria-hidden />
              </Button>
            </DisabledActionTooltip>
          )}
          {!custom && !status.ready && canSetup && !host.sandbox_provider && (
            <Button
              size="sm"
              variant="secondary"
              aria-label={`Set up ${target}`}
              loading={installing}
              onClick={() => onFix("setup")}
            >
              Set up
            </Button>
          )}
          <Button
            asChild
            variant="ghost"
            size="sm"
            aria-label={`General settings for ${target}`}
            data-testid={selected ? `harness-settings-${entry.harness}` : undefined}
            className="text-muted-foreground"
          >
            <Link to={detail} componentId="settings.harnesses.open_settings">
              <SettingsIcon aria-hidden />
              General
            </Link>
          </Button>
        </div>
      )}
    </li>
  );
}

/** Details page for one harness on the selected host. */
function HarnessDetail({
  entry,
  host,
  machineSelector,
  harnessesPath,
  noHostNotice,
  canSetup,
  installing,
  credentialKind,
  onFix,
}: {
  entry: HarnessEntry;
  host: Host | null;
  machineSelector: ReactNode;
  harnessesPath: string;
  noHostNotice: ReactNode;
  canSetup: boolean;
  installing: boolean;
  credentialKind?: HarnessCredentialKind;
  onFix: (mode: HarnessFixMode) => void;
}) {
  const reported = harnessStatus(entry.harness, host);
  const version = useHarnessVersion(host?.host_id, entry.harness);
  const canFix = canSetup && !!host && !host.sandbox_provider;
  const hasAccounts = host?.harness_accounts === true && supportsHarnessAccounts(entry.harness);
  const gateway = host?.gateway_inference?.[entry.harness] === true;
  const viewerId = useViewerId();
  const queryClient = useQueryClient();
  const canCheck =
    canFix &&
    hasAccounts &&
    hostSupportsHarnessAccounts(host, viewerId) &&
    entry.tracksAuth &&
    !gateway &&
    (reported.ready || reported.reason === "needs-auth" || reported.reason === "auth-probe-failed");
  const { mutateAsync: refresh } = useRefreshHarnesses();
  const login = useQuery({
    queryKey: [
      "harness-login",
      host?.host_id,
      entry.harness,
      viewerId,
      reported.ready,
      reported.reason,
    ],
    enabled: !!canCheck && reported.ready,
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      if (!host) throw new Error("Machine unavailable.");
      if (entry.harness === "claude-native") {
        const signedIn = await checkClaudeMachineLogin(host.host_id, signal);
        // The host publishes both native aliases and preserves provider readiness.
        if (!signal.aborted && signedIn !== reported.ready) {
          void queryClient.invalidateQueries({ queryKey: ["hosts"] });
        }
        return signedIn;
      }
      const result = await refresh(host.host_id);
      const availability = result.configured_harnesses[entry.harness];
      if (availability === "needs-auth") return false;
      if (availability === true && !result.gateway_inference?.[entry.harness]) return true;
      throw new Error("Couldn’t verify sign-in.");
    },
  });
  const checking = canCheck && login.isFetching;
  const unverified =
    (hasAccounts && !gateway && reported.ready && !viewerId) ||
    (canCheck &&
      (checking || login.isError || (login.isPending && reported.reason !== "needs-auth")));
  const status: ReturnType<typeof harnessStatus> =
    canCheck && login.isSuccess
      ? {
          ...reported,
          ready: login.data,
          needsSetup: !login.data,
          reason: login.data ? null : "needs-auth",
        }
      : reported;
  const credentialProblem = status.reason === "needs-auth";
  const credential = canSetup
    ? credentialPresentation(host, entry.harness, credentialKind)
    : gateway
      ? {
          label: "Unity Gateway",
          description: "Managed credential via the Databricks Unity Gateway",
        }
      : { label: "Signed in", description: "Uses the harness's own login on this host" };
  const header = (
    <>
      <BackButton label="Harnesses" to={harnessesPath} />
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <HarnessIcon entry={entry} />
          <div className="flex min-w-0 flex-col">
            <h1 className="settings-page-title truncate text-2xl font-semibold">{entry.name}</h1>
            {unverified ? (
              <span role="status" className="text-xs text-muted-foreground">
                {checking ? "Checking sign-in…" : "Couldn’t verify sign-in"}
              </span>
            ) : (
              <HarnessStatusText
                status={status}
                installedOnly={!entry.tracksAuth}
                enhanced={canSetup}
                installedVersion={
                  version.data || (version.isFetching ? undefined : "Version unavailable")
                }
                configuredCredential={
                  status.ready && canSetup && entry.tracksAuth ? credential.label : undefined
                }
              />
            )}
          </div>
        </div>
        {!unverified && (status.ready || (canFix && !canCheck)) && (
          <Button
            size="sm"
            variant="secondary"
            disabled={!canFix}
            loading={installing}
            onClick={() => onFix(status.ready ? "update" : "setup")}
          >
            {status.ready ? "Update" : "Set up"}
          </Button>
        )}
      </div>
      {machineSelector && <div className="mt-6">{machineSelector}</div>}
    </>
  );
  const credentialCard =
    status.ready && !entry.tracksAuth ? (
      <div className="flex flex-wrap items-center justify-between gap-3 text-ui">
        <p className="min-w-0 flex-[1_1_12rem] text-muted-foreground">
          The host reports the installation but can’t verify sign-in.
        </p>
        {canFix && (
          <Button size="sm" variant="secondary" onClick={() => onFix("reconfigure")}>
            Set up sign-in
          </Button>
        )}
      </div>
    ) : status.ready || credentialProblem ? (
      <CredentialCard
        label={credentialProblem ? "Not signed in" : credential.label}
        description={
          credentialProblem && host
            ? hasAccounts
              ? `The machine login on ${host.name} needs credentials. Sign in here or choose another account in the model picker.`
              : missingHarnessCredentialCopy(entry.harness, entry.name, host.name)
            : credential.description
        }
        warning={credentialProblem}
        showStatus={canSetup}
      />
    ) : null;
  const accounts = hasAccounts ? (
    <div className="flex flex-wrap gap-2">
      {canCheck && (
        <Button
          variant="secondary"
          size="sm"
          disabled={checking}
          onClick={() => void login.refetch()}
        >
          Check sign-in
        </Button>
      )}
      {canCheck && !checking && (
        <Button variant="secondary" size="sm" onClick={() => onFix("reconfigure")}>
          {credentialProblem && !unverified ? "Sign in" : "Sign in again"}
        </Button>
      )}
      <Button variant="secondary" size="sm" className="self-start" asChild>
        <Link
          to={`/settings/harnesses?host=${encodeURIComponent(host.host_id)}&harness=${entry.harness}`}
        >
          Manage accounts
        </Link>
      </Button>
    </div>
  ) : null;
  return (
    <>
      {header}
      <div className="mt-6 flex flex-col gap-6">
        {host ? (
          <>
            <DefaultModelSettings harness={entry.harness} hostId={host.host_id} />
            {!unverified && status.needsSetup && !credentialProblem && (
              <HarnessWarning entry={entry} host={host} reason={status.reason} />
            )}
            {!unverified && credentialCard}
            {accounts}
            <StartupSettings host={host} harness={entry.harness} />
          </>
        ) : (
          noHostNotice
        )}
      </div>
    </>
  );
}

function HarnessWarning({
  entry,
  host,
  reason,
}: {
  entry: HarnessEntry;
  host: Host;
  reason: string | null;
}) {
  const copy =
    entry.harness === DEEPSEEK_HARNESS_ID && reason === "version-too-low"
      ? `Install ${DEEPSEEK_NODE_REQUIREMENT} on ${host.name}, then refresh host readiness.`
      : reason === "auth-probe-failed"
        ? `Couldn’t verify sign-in for ${entry.name} on ${host.name}.`
        : reason === "probe-failed"
          ? `The ${entry.name} CLI’s --version command failed or took more than 10 seconds on ${host.name}. The host may be busy.`
          : reason === "readiness-error"
            ? `${entry.name} isn’t working on ${host.name}. Run setup again to fix it.`
            : reason === "version-too-low"
              ? `${entry.name} is out of date on ${host.name}. Update it so new sessions can use ${entry.name}.`
              : `${entry.name} isn’t set up on ${host.name}, so new sessions can’t use ${entry.name}.`;
  return (
    <div className="flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-ui">
      <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-500" />
      <p>{copy}</p>
    </div>
  );
}

function StartupSettings({ host, harness }: { host: Host; harness: string }) {
  const { data, error, isPending } = useHarnessStartup(host.host_id, harness);
  if (error instanceof ApiError && error.status === 404) return null;
  if (isPending) return <ContentSkeleton label="Loading launch settings…" rows={3} />;
  if (error || !data) {
    return (
      <p className="text-ui text-muted-foreground">
        {error instanceof ApiError && error.status === 501
          ? `Update ${host.name} to see launch settings.`
          : `Couldn't load launch settings from ${host.name}.`}
      </p>
    );
  }
  const source = {
    env: `From OMNIGENT_${harness.replace(/-native$/, "").toUpperCase()}_PATH on ${host.name}.`,
    config: `From harness.${harness} in ~/.omnigent/config.yaml on ${host.name}.`,
    default: `Default command on ${host.name}.`,
  }[data.command_source];
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          Startup configuration
        </h2>
        <p className="text-xs text-muted-foreground">
          {source} Read-only host defaults, not a running session's full command or environment.
          Sessions and workspaces may override these.
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <h3 className="text-ui font-medium">Command</h3>
        <code className="rounded-xl border border-border p-3 text-ui break-all">
          {data.resolved_path ?? data.command}
        </code>
        {!data.resolved_path && (
          <p className="text-xs text-muted-foreground">Executable not found.</p>
        )}
      </div>
      <div className="flex flex-col gap-2">
        <h3 className="text-ui font-medium">Environment</h3>
        {data.environment ? (
          <>
            {Object.keys(data.environment.variables).length > 0 ? (
              <dl className="flex flex-col gap-2 rounded-xl border border-border p-3 text-ui">
                {Object.entries(data.environment.variables).map(([name, value]) => (
                  <div key={name} className="flex flex-wrap items-baseline gap-x-3">
                    <dt className="font-mono break-all">{name}</dt>
                    <dd>
                      <code className="whitespace-pre-wrap break-all">{value || '""'}</code>
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="rounded-xl border border-border p-3 text-ui">None configured</p>
            )}
            <p className="text-xs text-muted-foreground">
              {data.environment.inherit
                ? "Inherited values are not listed."
                : "Inherited environment cleared."}
            </p>
            {data.environment.unset.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Removed before applying overrides: <code>{data.environment.unset.join(", ")}</code>.
              </p>
            )}
          </>
        ) : (
          <p className="text-ui text-muted-foreground">
            {data.configured_args == null
              ? `Update ${host.name} to see environment settings.`
              : "Cannot separate environment values for this env wrapper. Command and arguments are shown unchanged."}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-2">
        <h3 className="text-ui font-medium">Arguments</h3>
        {data.args == null ? (
          <p className="rounded-xl border border-border p-3 text-ui">
            {data.arg_count === 0
              ? "None configured"
              : `${data.arg_count} configured argument${data.arg_count === 1 ? "" : "s"}. Update ${host.name} to view values.`}
          </p>
        ) : (
          <StartupArguments args={data.args} />
        )}
      </div>
    </section>
  );
}

function StartupArguments({ args }: { args: string[] }) {
  if (args.length === 0)
    return <p className="rounded-xl border border-border p-3 text-ui">None configured</p>;
  return (
    <ol className="flex list-decimal flex-col gap-1 rounded-xl border border-border py-3 pr-3 pl-9 text-ui">
      {args.map((arg, index) => (
        // eslint-disable-next-line react/no-array-index-key
        <li key={index}>
          <code className="whitespace-pre-wrap break-all">{arg || '""'}</code>
        </li>
      ))}
    </ol>
  );
}

/** Where the harness's login comes from. */
function CredentialCard({
  label,
  description,
  warning,
  showStatus,
}: {
  label: string;
  description: string;
  warning: boolean;
  showStatus: boolean;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
        Credential
      </h2>
      <div
        className={cn(
          "flex items-center gap-3 rounded-xl border p-3",
          warning ? "border-amber-500/30 bg-amber-500/10" : "border-border",
        )}
      >
        <span
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-lg",
            warning ? "bg-amber-500/15" : "bg-muted",
          )}
        >
          <KeyRoundIcon
            className={cn(
              "size-4",
              warning ? "text-amber-600 dark:text-amber-500" : "text-muted-foreground",
            )}
          />
        </span>
        <span className="flex min-w-0 flex-1 flex-col text-left">
          <span className="text-ui font-medium">{label}</span>
          <span className="text-xs text-muted-foreground">{description}</span>
        </span>
        {showStatus && !warning && (
          <span className="text-xs text-green-600 dark:text-green-400">Configured</span>
        )}
      </div>
    </section>
  );
}
