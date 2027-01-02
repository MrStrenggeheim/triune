// Modified for Triune.
import { ContentSkeleton } from "@/components/ui/loading";
import { TooltipButton } from "@/components/ui/tooltip";
import * as AccordionPrimitive from "radix-ui/accordion";
import { useMcpServerTools, type McpServerTools } from "@/hooks/useMcpServerTools";
import {
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useStableCallback } from "@/hooks/useStableCallback";
import { MobileSettingsContext } from "@/shell/settingsNav";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ListFilterIcon,
  PlugIcon,
  SparkleIcon,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Link, useSearchParams } from "@/lib/routing";
import { cn } from "@/lib/utils";
import { harnessReadinessOnHost } from "@/lib/harnessSetup";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { harnessDisplayName, type BrandHarness } from "@/components/onboarding/harnessBrand";
import { useHosts, type Host } from "@/hooks/useHosts";
import { disambiguateAccountNames } from "@/hooks/useHarnessIdentities";
import {
  installedHarnesses,
  INVENTORY_HARNESS_IDS,
  type InventoryMcpServer,
  type InventoryPlugin,
  useHarnessInventory,
} from "@/hooks/useHarnessInventory";

import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useSkillContent } from "@/hooks/useSkillContent";
import { ApiError } from "@/lib/sessionsApi";
import { Spinner } from "../../components/ui/spinner";

type CatalogKind = "mcps" | "skills" | "plugins";

/** Keep nested Back in the phone bar while the page owns its navigation. */
export function BackButton({
  label,
  title,
  to,
  onClick,
  componentId = "settings.harnesses.back",
}: {
  label: string;
  title?: string;
  to?: string;
  onClick?: () => void;
  componentId?: string;
}) {
  const setNested = useContext(MobileSettingsContext);
  const back = useStableCallback(() => onClick?.());
  useLayoutEffect(() => {
    if (!setNested) return;
    setNested({ label, title, to, componentId, onClick: back });
    return () => setNested(null);
  }, [setNested, label, title, to, componentId, back]);
  if (setNested) return null;
  return (
    <Button
      asChild={to !== undefined}
      variant="ghost"
      size="sm"
      className="mb-4 -ml-2.5 font-normal"
      onClick={onClick}
    >
      {to !== undefined ? (
        <Link to={to} componentId={componentId}>
          <ArrowLeftIcon />
          {label}
        </Link>
      ) : (
        <>
          <ArrowLeftIcon />
          {label}
        </>
      )}
    </Button>
  );
}

function CatalogFilter({
  label,
  value,
  options,
  onChange,
}: {
  label: "Machine" | "Harness";
  value: string;
  options: { id: string; name: string }[];
  onChange: (value: string) => void;
}) {
  const current = options.find((option) => option.id === value)?.name ?? "Unavailable";
  return (
    <div className="flex min-w-0 items-center gap-2 text-ui">
      <span className="text-muted-foreground">{label}</span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            menuFeedback="composer"
            size="sm"
            className="min-w-0 shrink"
            aria-label={`${label}: ${current}`}
            data-testid={label === "Machine" ? "catalog-host" : "catalog-harness"}
          >
            <span className="max-w-48 truncate">{current}</span>
            <ChevronDownIcon aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-w-[min(22rem,85vw)]">
          <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
            {options.map((option) => (
              <DropdownMenuRadioItem key={option.id} value={option.id}>
                <span className="wrap-anywhere">{option.name}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export function HarnessCatalog({ kind }: { kind: CatalogKind }) {
  const { data, isLoading, isError } = useHosts({ refetchOnFocus: true });
  const hosts = useMemo(() => {
    if (!data) return [];
    const labels = disambiguateAccountNames(
      data.map(({ host_id, name }) => ({ id: host_id, name })),
    );
    return data.map((host, index) => ({ ...host, name: labels[index].name }));
  }, [data]);
  const [params, setParams] = useSearchParams();
  const requestedHost = params.get("host");
  const first = hosts.find((machine) => machine.status === "online") ?? hosts[0];
  const [defaultHost, setDefaultHost] = useState(first?.host_id);
  useEffect(() => {
    if (!defaultHost && first) setDefaultHost(first.host_id);
  }, [first, defaultHost]);
  const aggregate = kind !== "mcps";
  const [expanded, setExpanded] = useState(false);
  const hostId = requestedHost ?? (aggregate ? undefined : (defaultHost ?? first?.host_id));
  const requested = params.get("harness");
  const machines = hosts.filter((host) => hostId === undefined || host.host_id === hostId);
  const families = [...new Set(machines.flatMap(installedHarnesses))];
  const filter = families.find(
    (family) => family === requested || INVENTORY_HARNESS_IDS[family] === requested,
  );
  const filterCount = Number(!!requestedHost) + Number(!!requested);
  function select(machine?: string, family?: string | null) {
    const next = new URLSearchParams(params);
    if (machine) next.set("host", machine);
    else next.delete("host");
    if (family) next.set("harness", family);
    else next.delete("harness");
    setParams(next, { replace: true });
  }
  if (isLoading) return <ContentSkeleton label="Loading machines…" />;
  if (isError || !hosts.length)
    return <Notice>{isError ? "Couldn't load machines." : "No machines connected."}</Notice>;
  return (
    <div data-testid={`catalog-${kind}`} className="min-w-0 space-y-4">
      {aggregate && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="catalog-filters"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ListFilterIcon aria-hidden />
          Filters ({filterCount})
        </Button>
      )}
      {(!aggregate || expanded) && (
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <CatalogFilter
            label="Machine"
            value={hostId ?? ""}
            options={[
              ...(aggregate ? [{ id: "", name: "All machines" }] : []),
              ...hosts.map((machine) => ({
                id: machine.host_id,
                name: machine.status === "online" ? machine.name : `${machine.name} (offline)`,
              })),
            ]}
            onChange={(id) => {
              if (id !== hostId) select(id, aggregate ? requested : undefined);
            }}
          />
          {(families.length > 0 || (aggregate && requested)) && (
            <CatalogFilter
              label="Harness"
              value={filter ?? requested ?? ""}
              options={[
                { id: "", name: "All harnesses" },
                ...families.map((family) => ({ id: family, name: harnessDisplayName(family) })),
              ]}
              onChange={(family) => select(hostId, family)}
            />
          )}
        </div>
      )}
      <CatalogResults
        key={JSON.stringify([kind, hostId, requested])}
        machines={machines}
        kind={kind}
        filter={filter}
        requested={requested}
      />
    </div>
  );
}

interface CatalogDetail {
  hostId: string;
  plugin?: Pick<InventoryPlugin, "id" | "harness">;
  skill?: { name: string; harness: BrandHarness; sourceId?: string };
}

function CatalogResults({
  machines,
  kind,
  filter,
  requested,
}: {
  machines: Host[];
  kind: CatalogKind;
  filter?: BrandHarness;
  requested: string | null;
}) {
  const [detail, setDetail] = useState<CatalogDetail>();
  const visible = machines.filter((host) => !detail || host.host_id === detail.hostId);
  const back = detail && (
    <BackButton
      label={kind === "plugins" ? "Plugins" : "Skills"}
      onClick={() => setDetail(undefined)}
    />
  );
  if (!visible.length)
    return (
      <>
        {back}
        <Notice>Machine unavailable.</Notice>
      </>
    );
  return visible.map((host) => {
    const installed = installedHarnesses(host);
    const families = requested ? installed.filter((family) => family === filter) : installed;
    const available = host.status === "online" && families.length > 0;
    const contents = available ? (
      <MachineCatalog
        host={host}
        kind={kind}
        families={families}
        filter={filter}
        detail={detail}
        setDetail={setDetail}
      />
    ) : host.status !== "online" ? (
      <Notice>{host.name} is offline.</Notice>
    ) : (
      <Notice>
        {requested ? "Selected harness unavailable" : "No supported harnesses"} on {host.name}.
      </Notice>
    );
    if (kind === "mcps") return <Fragment key={host.host_id}>{contents}</Fragment>;
    return (
      <section
        key={host.host_id}
        data-testid="catalog-machine"
        data-host-id={host.host_id}
        aria-label={host.name}
        className="min-w-0 space-y-3"
      >
        {available ? <h2 className="wrap-anywhere text-sm font-semibold">{host.name}</h2> : back}
        {contents}
      </section>
    );
  });
}

function pluginSkills(plugin: InventoryPlugin) {
  return plugin.skill_entries ?? plugin.skills.map((name) => ({ name, id: undefined }));
}

function MachineCatalog({
  host,
  kind,
  families,
  filter,
  detail,
  setDetail,
}: {
  host: Host;
  kind: CatalogKind;
  families: BrandHarness[];
  filter?: BrandHarness;
  detail?: CatalogDetail;
  setDetail: (detail?: CatalogDetail) => void;
}) {
  const { context, status, unavailable, mcpUnsupported } = useHarnessInventory(host, {
    harness: kind === "mcps" ? undefined : filter,
    skillsOnly: kind === "skills",
    includePluginMetadata: kind === "plugins" && families.includes("claude"),
  });
  const selection = detail?.plugin;
  const skill = detail?.skill;
  const plugin = context.plugins.find(
    (item) =>
      item.id === selection?.id &&
      item.harness === selection.harness &&
      families.includes(item.harness),
  );
  const [contentSupported, setContentSupported] = useState(true);
  const noun = kind === "mcps" ? "MCP servers" : kind;
  if (status === "loading") return <ContentSkeleton label={`Loading ${noun}…`} rows={4} />;
  if (kind === "mcps" && mcpUnsupported)
    return <Notice>Please update host {host.name} to list MCP servers.</Notice>;
  if (kind === "mcps" && unavailable.includes("mcps"))
    return <Notice>Couldn't load MCP servers from {host.name}.</Notice>;
  const skillAvailable =
    skill &&
    (plugin
      ? pluginSkills(plugin).some(
          (entry) => entry.id === skill.sourceId && `${plugin.name}:${entry.name}` === skill.name,
        )
      : context.skills.some(
          (entry) => entry.harness === skill.harness && entry.name === skill.name,
        ));
  if ((selection && !plugin) || (skill && (!families.includes(skill.harness) || !skillAvailable)))
    return (
      <>
        <BackButton label={kind === "plugins" ? "Plugins" : "Skills"} onClick={() => setDetail()} />
        <Notice>Item unavailable on {host.name}.</Notice>
      </>
    );
  function closeSkill() {
    setDetail(selection ? { hostId: host.host_id, plugin: selection } : undefined);
  }
  if (skill)
    return (
      <SkillPage
        host={host}
        harness={INVENTORY_HARNESS_IDS[skill.harness]}
        name={skill.name}
        sourceId={skill.sourceId}
        backLabel={plugin?.name ?? "Skills"}
        onBack={closeSkill}
        onUnavailable={() => {
          setContentSupported(false);
          closeSkill();
        }}
      />
    );
  const pluginMcps = (source: InventoryPlugin) =>
    source.mcp_entries?.map(({ id, name }) => ({
      id,
      name,
      sourceId: id,
      harness: source.harness,
      plugin: source.name,
    })) ??
    source.mcp_servers?.map((name) => ({
      id: `${source.id}:${name}`,
      name,
      harness: source.harness,
      plugin: source.name,
    })) ??
    context.mcps.filter(
      (server) => server.harness === source.harness && server.plugin === source.name,
    );

  if (plugin)
    return (
      <PluginPage
        host={host}
        plugin={plugin}
        mcps={pluginMcps(plugin)}
        onBack={() => setDetail()}
        onSkillOpen={
          contentSupported
            ? (name, sourceId) =>
                setDetail({
                  hostId: host.host_id,
                  plugin: selection,
                  skill: { name, sourceId, harness: plugin.harness },
                })
            : undefined
        }
      />
    );
  const failed =
    kind === "plugins"
      ? (families.includes("claude") && unavailable.includes("plugins")) ||
        (families.some((family) => family !== "claude") &&
          (unavailable.includes("skills") || unavailable.includes("mcps")))
      : unavailable.includes(kind);
  const populated = families.filter((family) =>
    context[kind].some((item) => item.harness === family),
  );
  if (!populated.length)
    return failed ? (
      <Notice>
        Couldn't load {noun} from {host.name}.
      </Notice>
    ) : (
      <Notice>
        No {noun} found on {host.name}.
      </Notice>
    );
  return (
    <>
      {failed && (
        <Notice>
          Some {noun} couldn't be loaded from {host.name}.
        </Notice>
      )}
      {populated.map((family) => (
        <section key={family} data-testid={`catalog-source-${family}`} className="space-y-2">
          <SourceHeading host={host} family={family} filtered={kind === "mcps" && !!filter} />
          {kind === "mcps" ? (
            <McpList host={host} servers={context.mcps.filter((item) => item.harness === family)} />
          ) : (
            <ul className="flex flex-col gap-2">
              {kind === "skills"
                ? context.skills
                    .filter((item) => item.harness === family)
                    .map((item) => (
                      <CatalogRow
                        key={item.id}
                        icon={<SparkleIcon className="size-4 text-muted-foreground" />}
                        name={item.name}
                        detail={item.description}
                        onOpen={
                          contentSupported
                            ? () =>
                                setDetail({
                                  hostId: host.host_id,
                                  skill: { name: item.name, harness: family },
                                })
                            : undefined
                        }
                      />
                    ))
                : context.plugins
                    .filter((item) => item.harness === family)
                    .map((item) => (
                      <CatalogRow
                        key={item.id}
                        icon={<PlugIcon className="size-4 text-muted-foreground" />}
                        name={item.name}
                        detail={[pluginDetail(item, pluginMcps(item).length), item.description]
                          .filter(Boolean)
                          .join(" · ")}
                        onOpen={() =>
                          setDetail({
                            hostId: host.host_id,
                            plugin: { id: item.id, harness: family },
                          })
                        }
                      />
                    ))}
            </ul>
          )}
        </section>
      ))}
    </>
  );
}

function SourceHeading({
  host,
  family,
  filtered,
}: {
  host: Host;
  family: BrandHarness;
  filtered: boolean;
}) {
  const readiness = harnessReadinessOnHost(INVENTORY_HARNESS_IDS[family], host);
  const note =
    readiness.reason === "readiness-unknown" ? "Setup unknown" : readiness.explanation?.label;
  if (filtered) return note ? <Notice>{note}</Notice> : null;
  return (
    <h3 className="text-sm font-medium">
      {harnessDisplayName(family)}
      {note && <span className="font-normal text-muted-foreground"> · {note}</span>}
    </h3>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p className="text-ui text-muted-foreground">{children}</p>;
}

/** "1 tool", "3 tools". */
function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** One bordered list row; it opens the item when `onOpen` is set. */
function CatalogRow({
  icon,
  name,
  detail,
  onOpen,
}: {
  icon: ReactNode;
  name: string;
  detail?: string;
  onOpen?: () => void;
}) {
  const main = (
    <>
      <span className="flex shrink-0 items-center">{icon}</span>
      <span className="min-w-0 wrap-anywhere text-ui font-medium text-foreground">{name}</span>
      {detail && (
        <span className="min-w-0 flex-1 truncate text-ui text-muted-foreground">{detail}</span>
      )}
    </>
  );
  const mainClass = "flex min-w-0 flex-1 items-center gap-2 px-4 py-2.5 text-left";
  return (
    <li
      className={cn(
        "flex items-center rounded-xl border border-border transition-colors",
        onOpen && "hover:bg-muted/50",
      )}
    >
      {onOpen ? (
        <TooltipButton
          type="button"
          onClick={onOpen}
          className={cn(mainClass, "cursor-pointer")}
          data-testid={`catalog-row-${name}`}
        >
          {main}
        </TooltipButton>
      ) : (
        <div className={mainClass} data-testid={`catalog-row-${name}`}>
          {main}
        </div>
      )}
    </li>
  );
}

function LetterAvatar({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="flex size-6 items-center justify-center rounded-md border border-border text-xs text-muted-foreground uppercase"
    >
      {name[0]}
    </span>
  );
}

function pluginDetail(plugin: InventoryPlugin, mcpCount: number) {
  return [
    plugin.version && `v${plugin.version}`,
    plugin.marketplace,
    plugin.enabled !== undefined && (plugin.enabled ? "Enabled" : "Disabled"),
    plural(plugin.skills.length, "skill"),
    plural(mcpCount, "MCP"),
    plugin.has_hooks && "Hooks",
    plugin.has_commands && "Commands",
  ]
    .filter(Boolean)
    .join(" · ");
}

function PluginPage({
  host,
  plugin,
  mcps,
  onBack,
  onSkillOpen,
}: {
  host: Host;
  plugin: InventoryPlugin;
  mcps: InventoryMcpServer[];
  onBack: () => void;
  onSkillOpen?: (name: string, sourceId?: string) => void;
}) {
  const needsUpdate = plugin.marketplace !== undefined && !plugin.skill_entries;
  const skills = pluginSkills(plugin);
  return (
    <>
      <BackButton label="Plugins" title={plugin.name} onClick={onBack} />
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border">
          <PlugIcon className="size-5 text-muted-foreground" />
        </span>
        <div className="flex min-w-0 flex-col">
          <h2 className="truncate text-lg font-semibold max-md:hidden">{plugin.name}</h2>
          <span className="text-ui text-muted-foreground">
            {harnessDisplayName(plugin.harness)}
          </span>
          <span className="text-ui text-muted-foreground">{pluginDetail(plugin, mcps.length)}</span>
        </div>
      </div>
      {plugin.description && (
        <p className="mt-4 text-ui text-muted-foreground">{plugin.description}</p>
      )}
      <Tabs defaultValue="skills" className="mt-6 gap-4">
        <TabsList variant="line" className="w-full justify-start border-b border-border pb-1">
          <TabsTrigger value="skills" className="flex-none">
            Skills · {plugin.skills.length}
          </TabsTrigger>
          <TabsTrigger value="mcps" className="flex-none">
            MCPs · {mcps.length}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="skills">
          {needsUpdate && <Notice>Update {host.name} to read installed plugin skills.</Notice>}
          <ul className="flex flex-col gap-2">
            {plugin.skills.length === 0 && <Notice>No skills found.</Notice>}
            {skills.map(({ name, id }) => (
              <CatalogRow
                key={id ?? name}
                icon={<SparkleIcon className="size-4 text-muted-foreground" />}
                name={name}
                onOpen={
                  onSkillOpen && !needsUpdate
                    ? () => onSkillOpen(`${plugin.name}:${name}`, id)
                    : undefined
                }
              />
            ))}
          </ul>
        </TabsContent>
        <TabsContent value="mcps">
          <McpList
            host={host}
            servers={mcps}
            unavailableReason={
              plugin.enabled === false
                ? "This plugin is disabled. Enable it in Claude Code to inspect MCP tools."
                : plugin.marketplace !== undefined && !plugin.mcp_entries
                  ? `Update ${host.name} to inspect installed plugin MCP tools.`
                  : undefined
            }
          />
        </TabsContent>
      </Tabs>
    </>
  );
}

function SkillPage({
  host,
  harness,
  name,
  sourceId,
  backLabel,
  onBack,
  onUnavailable,
}: {
  host: Host;
  harness: string;
  name: string;
  sourceId?: string;
  backLabel: string;
  onBack: () => void;
  onUnavailable: () => void;
}) {
  const query = useSkillContent(host.host_id, harness, name, { enabled: true, sourceId });
  const missingRoute = query.error instanceof ApiError && query.error.status === 404;
  useEffect(() => {
    if (missingRoute) onUnavailable();
  }, [missingRoute, onUnavailable]);
  return (
    <>
      <BackButton label={backLabel} title={name} onClick={onBack} />
      <h2 className="wrap-anywhere text-lg font-semibold max-md:hidden">{name}</h2>
      {query.isPending ? (
        <ContentSkeleton label="Loading skill contents…" rows={5} />
      ) : query.error ? (
        <Notice>
          {query.error instanceof ApiError && query.error.status === 501
            ? `Update ${host.name} to see skill contents.`
            : "Couldn't load skill contents."}
        </Notice>
      ) : query.data ? (
        <>
          {query.data.description && (
            <p className="mt-4 text-ui text-muted-foreground">{query.data.description}</p>
          )}
          <h2 className="mt-6 text-ui font-medium">Contents</h2>
          {query.data.truncated && <Notice>Contents truncated (256 KiB limit).</Notice>}
          <div className="prose prose-sm mt-2 max-w-none overflow-x-auto rounded-xl border border-border p-5 dark:prose-invert">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              skipHtml
              components={SKILL_MARKDOWN_COMPONENTS}
            >
              {query.data.content}
            </ReactMarkdown>
          </div>
        </>
      ) : null}
    </>
  );
}

const SKILL_MARKDOWN_COMPONENTS: Components = {
  img: ({ alt }) => <span>{alt}</span>,
  // Only SKILL.md is shown, so relative links (sibling files, anchors) lead nowhere.
  a: ({ href, children }) =>
    href && /^[a-z][a-z\d+.-]*:/i.test(href) ? (
      <a href={href} rel="noreferrer" target="_blank">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
};

function McpList({
  host,
  servers,
  unavailableReason,
}: {
  host: Host;
  servers: InventoryMcpServer[];
  unavailableReason?: string;
}) {
  const [expanded, setExpanded] = useState<string[]>([]);
  const [supported, setSupported] = useState(true);
  if (servers.length === 0) return <Notice>No MCPs found.</Notice>;
  if (!supported || unavailableReason)
    return (
      <>
        {unavailableReason && <Notice>{unavailableReason}</Notice>}
        <ul className="flex flex-col gap-2">
          {servers.map((server) => (
            <CatalogRow
              key={server.id}
              icon={<LetterAvatar name={server.name} />}
              name={server.name}
              detail={server.detail}
            />
          ))}
        </ul>
      </>
    );
  // Leading chevron and instant expansion match the harness catalog.
  return (
    <AccordionPrimitive.Root
      type="multiple"
      value={expanded}
      onValueChange={setExpanded}
      className="flex flex-col rounded-xl border border-border"
    >
      {servers.map((server) => (
        <McpRow
          key={server.id}
          host={host}
          server={server}
          expanded={expanded.includes(server.id)}
          onUnavailable={() => setSupported(false)}
        />
      ))}
    </AccordionPrimitive.Root>
  );
}

const CONNECTION_DETAILS: Record<McpServerTools["connection"], string> = {
  connected: "Connected",
  needs_auth:
    "Authentication required. Harness sign-in credentials cannot be reused for this probe.",
  unreachable: "Couldn't reach this MCP server.",
  timeout: "MCP probe timed out.",
  unsupported: "This MCP configuration cannot be probed from the host.",
};

const CONNECTION_STATUS: Record<McpServerTools["connection"], { label: string; color: string }> = {
  connected: { label: "Connected", color: "bg-success" },
  needs_auth: { label: "Needs auth", color: "bg-warning" },
  unreachable: { label: "Failed to connect", color: "bg-destructive" },
  timeout: { label: "Failed to connect", color: "bg-destructive" },
  unsupported: { label: "Failed to connect", color: "bg-destructive" },
};

function McpRow({
  host,
  server,
  expanded,
  onUnavailable,
}: {
  host: Host;
  server: InventoryMcpServer;
  expanded: boolean;
  onUnavailable: () => void;
}) {
  const query = useMcpServerTools(host.host_id, server.harness, server.name, server.plugin, {
    enabled: expanded,
    sourceId: server.sourceId,
  });
  const missingRoute = query.error instanceof ApiError && query.error.status === 404;
  useEffect(() => {
    if (missingRoute) onUnavailable();
  }, [missingRoute, onUnavailable]);
  const data = query.data;
  const status = data && CONNECTION_STATUS[data.connection];
  return (
    <AccordionPrimitive.Item value={server.id} className="not-last:border-b">
      <AccordionPrimitive.Header className="flex">
        <AccordionPrimitive.Trigger
          className="group flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-4 py-2.5 text-left text-ui hover:bg-muted/50"
          data-testid={`catalog-row-${server.name}`}
        >
          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground group-aria-expanded:rotate-90" />
          <LetterAvatar name={server.name} />
          <span className="min-w-0 wrap-anywhere font-medium text-foreground">{server.name}</span>
          {data?.connection === "connected" && (
            <span className="shrink-0 text-muted-foreground">
              · {data.tools.length}
              {data.truncated ? "+" : ""} {data.tools.length === 1 ? "tool" : "tools"}
            </span>
          )}
          {server.detail && (
            <span className="min-w-0 truncate text-muted-foreground">{server.detail}</span>
          )}
          {status && (
            <span role="status" className="ml-auto flex shrink-0 items-center gap-1.5 text-xs">
              <span aria-hidden="true" className={cn("size-2 rounded-full", status.color)} />
              {status.label}
            </span>
          )}
        </AccordionPrimitive.Trigger>
      </AccordionPrimitive.Header>
      <AccordionPrimitive.Content className="pr-4 pb-2.5 pl-10">
        {query.isPending ? (
          <div className="flex items-center gap-2 mt-1">
            <Spinner />
            <Notice>Loading tools...</Notice>
          </div>
        ) : query.error ? (
          <Notice>
            {query.error instanceof ApiError && query.error.status === 501
              ? `Update ${host.name} to list tools.`
              : query.error instanceof ApiError && query.error.status === 503
                ? "Host is busy probing other MCP servers. Collapse and reopen to retry."
                : `Couldn't reach ${server.name}.`}
          </Notice>
        ) : data ? (
          data.connection !== "connected" ? (
            <Notice>{CONNECTION_DETAILS[data.connection]}</Notice>
          ) : (
            <>
              {data.tools.length === 0 && <Notice>No tools reported.</Notice>}
              {data.truncated && <Notice>Showing the first 500 tools.</Notice>}
              <ul className="flex flex-col gap-1 text-xs text-muted-foreground my-2">
                {data.tools.map((tool, index) => (
                  // Capped names can collide; these display-only rows have no state.
                  // eslint-disable-next-line react/no-array-index-key
                  <li key={`${tool.name}-${index}`}>
                    {tool.description ? (
                      <details className="group">
                        <summary className="flex cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
                          <span className="font-mono">{tool.name}</span>
                          <ChevronRightIcon className="size-3 shrink-0 group-open:rotate-90" />
                        </summary>
                        <div className="my-1">{tool.description}</div>
                      </details>
                    ) : (
                      <span className="pl-4 font-mono">{tool.name}</span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )
        ) : null}
      </AccordionPrimitive.Content>
    </AccordionPrimitive.Item>
  );
}
