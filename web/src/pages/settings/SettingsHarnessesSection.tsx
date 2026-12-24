// Modified for Triune.
import { ContentSkeleton } from "@/components/ui/loading";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  KeyRoundIcon,
  Plus,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  TriangleAlertIcon,
  UnplugIcon,
} from "lucide-react";
import { Link, useLocation, useSearchParams } from "@/lib/routing";
import { Button } from "@/components/ui/button";
import { DisabledActionTooltip } from "@/components/DisabledActionTooltip";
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
import { ComposerAgentIcon } from "@/shell/NewChatDialog";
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
import { distinctHosts } from "@/hooks/useAccountOverview";
import { MachineTabs } from "./MachineTabs";
import { RemovedMachineAccounts, SettingsAccountsSection } from "./SettingsAccountsSection";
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
 * Settings → Harnesses. Everything below the machine tabs belongs to the machine in
 * `?host=`: its harness list at /settings/harnesses, or one harness at
 * /settings/harnesses/<harness>. Settings above the tabs apply to every machine.
 */
export const SettingsHarnessesSection = () => {
  const { harness } = useSettingsRoute();
  const queryClient = useQueryClient();
  const hostQuery = useHosts({ refetchOnFocus: true });
  const { entries, catalog } = useHarnessGalleryEntries();
  const [searchParams, setSearchParams] = useSearchParams();
  const { state } = useLocation();
  const requestedHostId = searchParams.get("host");
  const viewerId = useViewerId();
  const directory = useHarnessIdentities(!harness && viewerId !== null);
  const [credentialKinds, setCredentialKinds] = useState<Record<string, HarnessCredentialKind>>({});

  const machines = useMemo(() => distinctHosts(hostQuery.data ?? []), [hostQuery.data]);
  const online = machines.filter((host) => host.status === "online");
  const machine =
    requestedHostId === null
      ? (online[0] ?? machines[0])
      : machines.find((host) => host.host_id === requestedHostId);
  const machineId = machine?.host_id;
  const harnessesPath =
    machineId === undefined
      ? "/settings/harnesses"
      : `/settings/harnesses?host=${encodeURIComponent(machineId)}`;

  // Pin the opening machine so a later status change cannot switch tabs.
  useEffect(() => {
    if (requestedHostId !== null || machineId === undefined) return;
    const params = new URLSearchParams(searchParams);
    params.set("host", machineId);
    setSearchParams(params, { replace: true, state });
  }, [requestedHostId, machineId, searchParams, setSearchParams, state]);

  const selectMachine = (hostId: string) => {
    const params = new URLSearchParams(searchParams);
    params.set("host", hostId);
    // The harness target only positions the page a link opened.
    params.delete("harness");
    setSearchParams(params, { replace: true, state });
  };

  // New-session defaults are global. Only the defaults filter sees this union.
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

  const applyFix: ApplyFix = (
    fixedHost,
    entry,
    { configuredHarnesses, credentialKind, version, gatewayInference },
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

  const detail = entries.find(
    (entry) => entry.harness === harness || encodeURIComponent(entry.harness) === harness,
  );
  const removed = hostQuery.isSuccess
    ? directory.identities.filter(
        ({ profiles }) =>
          !profiles.some((profile) => machines.some((host) => host.host_id === profile.host_id)),
      )
    : [];

  let content: ReactNode;
  if (hostQuery.isPending) content = <ContentSkeleton label="Loading machines…" rows={2} />;
  else if (machines.length === 0) content = !hostQuery.isError && <NoMachines />;
  else
    content = (
      <MachineTabs machines={machines} selected={machine} onSelect={selectMachine}>
        {machine && (
          <MachinePanel
            machine={machine}
            entries={entries}
            detail={detail}
            catalog={catalog}
            directory={directory}
            credentialKinds={credentialKinds}
            requestedHarness={searchParams.get("harness")}
            onFixed={applyFix}
            onRefresh={() => {
              void catalog.refetch();
              void hostQuery.refetch();
              void queryClient.invalidateQueries({ queryKey: ["available-agents-catalog"] });
              void queryClient.invalidateQueries({ queryKey: ["available-agents"] });
            }}
          />
        )}
      </MachineTabs>
    );

  return (
    <div className="@container flex min-w-0 flex-col gap-5">
      {detail ? (
        <div>
          <BackButton label="Harnesses" to={harnessesPath} />
          <div className="flex min-w-0 items-center gap-3">
            <HarnessIcon entry={detail} />
            <h1 className="settings-page-title min-w-0 text-2xl font-semibold wrap-anywhere">
              {detail.name}
            </h1>
          </div>
        </div>
      ) : (
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <h1 className="settings-page-title min-w-0 text-2xl font-semibold wrap-anywhere">
            Harnesses
          </h1>
          <div className="flex max-w-sm min-w-0 flex-col gap-1">
            <DefaultAgentControl defaults={defaults} />
            <p className="text-xs text-muted-foreground">Applies to every machine.</p>
          </div>
        </div>
      )}
      {detail && (
        <DefaultModelSettings
          harness={detail.harness}
          hostId={machine?.status === "online" ? machine.host_id : null}
        />
      )}
      {directory.error && (
        <p role="alert" className="text-ui text-muted-foreground">
          Couldn’t load linked accounts.{" "}
          <Button variant="link" size="sm" onClick={() => void directory.refresh()}>
            Retry
          </Button>
        </p>
      )}
      {!detail && catalog.isError && (
        <p role="alert" className="text-ui text-muted-foreground">
          Couldn’t load the full harness catalog.{" "}
          <Button variant="link" size="sm" onClick={() => void catalog.refetch()}>
            Retry
          </Button>
        </p>
      )}
      {hostQuery.isError && (
        <p role="alert" className="text-ui text-muted-foreground">
          {machines.length ? "Couldn’t refresh machines." : "Couldn’t load machines."}{" "}
          <Button variant="link" size="sm" onClick={() => void hostQuery.refetch()}>
            Retry
          </Button>
        </p>
      )}
      {content}
      {!detail && removed.length > 0 && (
        <section
          aria-labelledby="removed-machine-accounts"
          className="flex min-w-0 flex-col gap-3 border-t border-border pt-5"
        >
          <div>
            <h2 id="removed-machine-accounts" className="text-base font-semibold">
              Accounts from removed machines
            </h2>
            <p className="text-ui text-muted-foreground">
              No connected machine uses these. Choose Add account on a machine to use one there.
            </p>
          </div>
          {entries.map(({ harness: id, name }) => {
            const identities = removed.filter((identity) => identity.harness === id);
            return (
              supportsHarnessAccounts(id) &&
              identities.length > 0 && (
                <div key={id} className="flex min-w-0 flex-col gap-2">
                  <h3 className="text-ui font-medium">{name}</h3>
                  <RemovedMachineAccounts
                    harness={id}
                    identities={identities}
                    directory={directory}
                  />
                </div>
              )
            );
          })}
        </section>
      )}
    </div>
  );
};

type ApplyFix = (host: Host, entry: HarnessEntry, result: HarnessFixResult) => void;

/** One machine's harnesses. Remounts per machine, so an open dialog never changes target. */
function MachinePanel({
  machine,
  entries,
  detail,
  catalog,
  directory,
  credentialKinds,
  requestedHarness,
  onFixed,
  onRefresh,
}: {
  machine: Host;
  entries: HarnessEntry[];
  detail?: HarnessEntry;
  catalog: ReturnType<typeof useHarnessGalleryEntries>["catalog"];
  directory: ReturnType<typeof useHarnessIdentities>;
  credentialKinds: Record<string, HarnessCredentialKind>;
  requestedHarness: string | null;
  onFixed: ApplyFix;
  onRefresh: () => void;
}) {
  // With installs off the setup dialog has no runnable step, so show status only.
  const canSetup = isFeatureEnabled(useServerInfo(), "harness_install");
  const installing = useInstallingHarnesses(machine.host_id);
  const online = machine.status === "online";
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    if (!online) setAdding(false);
  }, [online]);
  // Capture the machine so a refresh cannot alter an install or credential write.
  const [fixTarget, setFixTarget] = useState<{
    entry: HarnessEntry;
    host: Host;
    mode: HarnessFixMode;
  } | null>(null);
  const openFix = (entry: HarnessEntry, mode: HarnessFixMode) => {
    // Older servers omit update support. Never infer it from installation.
    const host =
      mode === "update" && machine.harness_update === undefined
        ? { ...machine, harness_update: false }
        : machine;
    setFixTarget({ entry, host, mode });
  };
  const fixDialog = fixTarget && (
    <HarnessFixDialog
      open
      onOpenChange={(open) => !open && setFixTarget(null)}
      mode={fixTarget.mode}
      host={fixTarget.host}
      harness={fixTarget.entry.harness}
      harnessLabel={fixTarget.entry.name}
      onFixed={(result) => onFixed(fixTarget.host, fixTarget.entry, result)}
    />
  );

  if (detail) {
    return (
      <>
        {!online ? (
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex min-w-0 flex-col">
              <h2 className="text-base font-semibold wrap-anywhere">On {machine.name}</h2>
              <LastKnownStatus>
                <HarnessStatusText
                  status={harnessStatus(detail.harness, { ...machine, status: "online" })}
                  installedOnly={!detail.tracksAuth && !detail.harness.startsWith("acp:")}
                  enhanced={canSetup}
                />
              </LastKnownStatus>
            </div>
            <OfflineNotice host={machine} />
          </div>
        ) : detail.harness.startsWith("acp:") ? (
          <AcpHarnessSettings
            harness={detail.harness}
            name={detail.name}
            hostName={machine.name}
            configured={machine.configured_harnesses?.[detail.harness] === true}
          />
        ) : (
          <HarnessDetail
            key={detail.harness}
            entry={detail}
            host={machine}
            canSetup={canSetup}
            installing={installing.has(detail.harness)}
            credentialKind={credentialKinds[hostHarnessKey(machine.host_id, detail.harness)]}
            onFix={(mode) => openFix(detail, mode)}
          />
        )}
        {fixDialog}
      </>
    );
  }

  const configured = entries.filter(
    (entry) =>
      hasSetup(machine, entry.harness) ||
      directory.identities.some(
        (identity) =>
          identity.harness === entry.harness &&
          identity.profiles.some((profile) => profile.host_id === machine.host_id),
      ),
  );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h2 className="min-w-0 flex-[1_1_12rem] text-base font-semibold wrap-anywhere">
          Set up on {machine.name}
        </h2>
        {online && (
          <Dialog open={adding} onOpenChange={setAdding}>
            <DialogTrigger asChild>
              <Button data-testid="harness-add">
                <Plus aria-hidden />
                Add harness
              </Button>
            </DialogTrigger>
            {adding && (
              <AddHarnessDialog
                entries={entries}
                host={machine}
                canSetup={canSetup}
                onRefresh={onRefresh}
                onFixed={onFixed}
                onClose={() => setAdding(false)}
              />
            )}
          </Dialog>
        )}
      </div>
      {!online && <OfflineNotice host={machine} />}
      {configured.length === 0 &&
        (catalog.isPending || directory.loading ? (
          <ContentSkeleton label="Loading harnesses…" rows={2} />
        ) : (
          <p className="text-ui break-words text-muted-foreground">
            {online
              ? "No harnesses are set up on this machine. Choose Add harness to see setup options."
              : "This machine reported no harnesses before it went offline."}
          </p>
        ))}
      {configured.map((entry) => (
        <HarnessCard
          key={entry.harness}
          entry={entry}
          host={machine}
          targeted={requestedHarness === entry.harness}
          canSetup={canSetup}
          installing={installing.has(entry.harness)}
          credentialKind={credentialKinds[hostHarnessKey(machine.host_id, entry.harness)]}
          onFix={(mode) => openFix(entry, mode)}
        />
      ))}
      {fixDialog}
    </div>
  );
}

function NoMachines() {
  return (
    <div
      data-testid="harness-no-host"
      className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border border-border bg-muted p-3 text-ui"
    >
      <p className="min-w-0 flex-[1_1_14rem]">
        <span className="font-medium">No machines yet.</span> Connect one to set up harnesses and
        accounts.
      </p>
      <Button size="sm" variant="secondary" asChild>
        <Link to="/settings/hosts">Open Hosts</Link>
      </Button>
    </div>
  );
}

function OfflineNotice({ host }: { host: Host }) {
  const viewerId = useViewerId();
  return (
    <div
      role="status"
      data-testid="harness-offline"
      className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border border-border bg-muted p-3 text-ui"
    >
      <UnplugIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-[1_1_14rem] wrap-anywhere">
        <span className="font-medium">{host.name} is offline.</span> You can see its last known
        setup. Reconnect it to sign in, update or add harnesses.
      </p>
      {host.owner === viewerId && (
        <Button size="sm" variant="secondary" asChild>
          <Link to={`/settings/hosts/${encodeURIComponent(host.host_id)}`}>Open in Hosts</Link>
        </Button>
      )}
    </div>
  );
}

/** Mark a status as the machine's last report, not its current state. */
function LastKnownStatus({ children }: { children: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
      <span className="text-xs text-muted-foreground">Last known:</span>
      {children}
    </span>
  );
}

/** Readiness of *harness* on *host*, reduced to what the grid and details show. */
function harnessStatus(harness: string, host: Host) {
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

function credentialPresentation(host: Host, harness: string, override?: HarnessCredentialKind) {
  if (harness === DEEPSEEK_HARNESS_ID)
    return { label: "API key", description: "DeepSeek API key stored on this host" };
  if (override === "personal") {
    return HARNESS_CREDENTIAL_COPY.personal;
  }
  if (override === "isaac" || host.gateway_inference?.[harness] === true) {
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
  canSetup,
  onFixed,
  onClose,
  onRefresh,
}: {
  entries: HarnessEntry[];
  host: Host;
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
  host,
  targeted,
  canSetup,
  installing,
  credentialKind,
  onFix,
}: {
  entry: HarnessEntry;
  host: Host;
  targeted: boolean;
  canSetup: boolean;
  installing: boolean;
  credentialKind?: HarnessCredentialKind;
  onFix: (mode: HarnessFixMode) => void;
}) {
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (targeted) card.current?.scrollIntoView?.({ block: "start" });
  }, [targeted]);
  const info = useServerInfo();
  const online = host.status === "online";
  // An offline machine keeps showing the setup it last reported.
  const reported = harnessStatus(entry.harness, { ...host, status: "online" });
  const accounts = supportsHarnessAccounts(entry.harness);
  // A sign-in failure still confirms that the native CLI is installed.
  const status =
    accounts && (reported.reason === "needs-auth" || reported.reason === "auth-probe-failed")
      ? { ...reported, ready: true, needsSetup: false, reason: null }
      : reported;
  const custom = entry.harness.startsWith("acp:");
  const target = `${entry.name} on ${host.name}`;
  const managedUpdate =
    host.harness_update === true && harnessInstallableOnHost(info, entry.harness, host, true);
  const updateDisabled = host.sandbox_provider
    ? "Updates are managed by the sandbox."
    : !canSetup
      ? "In-app updates are disabled on this server."
      : undefined;
  const statusText = (
    <HarnessStatusText
      status={status}
      installedOnly={!custom && !accounts && !entry.tracksAuth}
      enhanced={canSetup}
      configuredCredential={
        online &&
        reported.ready &&
        canSetup &&
        !custom &&
        entry.tracksAuth &&
        (!accounts || host.gateway_inference?.[entry.harness])
          ? credentialPresentation(host, entry.harness, credentialKind).label
          : undefined
      }
    />
  );
  return (
    <article
      ref={card}
      aria-label={entry.name}
      data-testid={`harness-card-${entry.harness}`}
      data-host-id={host.host_id}
      className="flex min-w-0 scroll-mt-24 flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-[1_1_10rem] items-center gap-3">
          <HarnessIcon entry={entry} />
          <div className="flex min-w-0 flex-col">
            <h3 className="text-ui font-medium wrap-anywhere">{entry.name}</h3>
            {custom && (
              <span className="text-xs wrap-anywhere text-muted-foreground">{entry.harness}</span>
            )}
            {online ? statusText : <LastKnownStatus>{statusText}</LastKnownStatus>}
          </div>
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
                  data-testid={`harness-update-${entry.harness}`}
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
              data-testid={`harness-settings-${entry.harness}`}
              className="text-muted-foreground"
            >
              <Link
                to={`/settings/harnesses/${encodeURIComponent(entry.harness)}?host=${encodeURIComponent(host.host_id)}`}
                componentId="settings.harnesses.open_settings"
              >
                <SettingsIcon aria-hidden />
                General
              </Link>
            </Button>
          </div>
        )}
      </div>
      {supportsHarnessAccounts(entry.harness) && (
        <div className="border-t border-border pt-3">
          <SettingsAccountsSection harness={entry.harness} hostId={host.host_id} />
        </div>
      )}
    </article>
  );
}

/** One harness on the selected online machine. */
function HarnessDetail({
  entry,
  host,
  canSetup,
  installing,
  credentialKind,
  onFix,
}: {
  entry: HarnessEntry;
  host: Host;
  canSetup: boolean;
  installing: boolean;
  credentialKind?: HarnessCredentialKind;
  onFix: (mode: HarnessFixMode) => void;
}) {
  const reported = harnessStatus(entry.harness, host);
  const version = useHarnessVersion(host.host_id, entry.harness);
  const canFix = canSetup && !host.sandbox_provider;
  const hasAccounts = host.harness_accounts === true && supportsHarnessAccounts(entry.harness);
  const gateway = host.gateway_inference?.[entry.harness] === true;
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
      host.host_id,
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
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-[1_1_12rem] flex-col">
        <h2 className="text-base font-semibold wrap-anywhere">On {host.name}</h2>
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
          credentialProblem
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
    <div className="flex min-w-0 flex-col gap-6">
      {header}
      {!unverified && status.needsSetup && !credentialProblem && (
        <HarnessWarning entry={entry} host={host} reason={status.reason} />
      )}
      {!unverified && credentialCard}
      {accounts}
      <StartupSettings host={host} harness={entry.harness} />
    </div>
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
