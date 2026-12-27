import { ContentSkeleton } from "@/components/ui/loading";
// Modified for Triune.
import { useAgentPresentation } from "@/hooks/useAgentPresentation";
import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  SquareTerminalIcon,
} from "lucide-react";
import type { BackgroundTaskInfo } from "@/lib/types";
import { shellState } from "@/lib/shellState";
import { ActivityNavigation } from "@/components/ActivityNavigation";
import { shellResourceErrorMessage } from "@/lib/shellResourceError";
import { useNotificationNotice } from "@/hooks/useNotificationNotice";
import { notify } from "@/lib/notifications";
import { ActivityRow } from "@/components/ActivityRow";
import { ToolCard } from "@/components/blocks/ToolCard";
import { SubagentTaskStatus } from "@/components/blocks/SubagentTaskRow";
import { FilePathAwareMessageResponse } from "@/components/blocks/ChatMarkdown";
import { ConversationScopeContext } from "@/components/chat/conversationScope";
import { Button } from "@/components/ui/button";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { WorkspaceControlHeader } from "@/components/ui/workspace-control-header";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { useChatActivity, type ChatActivityEntry } from "@/hooks/useChatActivity";
import {
  useChildSessionTree,
  childSessionsQueryKey,
  type ChildSessionInfo,
} from "@/hooks/useChildSessions";
import { useQueryClient } from "@tanstack/react-query";
import {
  useSessionShellResources,
  shellResourceKey,
  shellResourcePath,
  shellStopRequest,
  sessionShellResourcesKey,
  sessionShellResourceKey,
  shellResourceMatchesActivity,
  type SessionShellResource,
} from "@/hooks/useSessionShellResources";
import { useNativeChildCapabilities } from "@/hooks/useNativeChildCapabilities";
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse } from "@/lib/sessionsApi";
import { agentPresentation } from "@/lib/agentPresentation";
import { useWorkbenchActions } from "@/workbench/WorkbenchContext";
import { childPresentationStatus, childStatus } from "./subagentStatus";
import { panelFolderKey, useResourceViewState } from "@/lib/panelFolder";
import { useScrollRestore } from "./useScrollRestore";
import { useStableCallback } from "@/hooks/useStableCallback";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export { ActivityNavigation } from "@/components/ActivityNavigation";

const SubagentsGraphView = lazy(() =>
  import("./SubagentsGraphView").then((module) => ({ default: module.SubagentsGraphView })),
);
const NO_SHELL_RESOURCES: SessionShellResource[] = [];

export interface ChatActivityShellSnapshot {
  id: string;
  name: string;
  state: ChatActivityEntry["state"];
  entries: ChatActivityEntry[];
}

export interface ChatActivityTerminalTarget {
  sessionId: string;
  terminalId: string;
  workspaceId?: string;
  /** Settled records must open retained output without attaching or creating a process. */
  retainedOnly?: boolean;
  activity?: ChatActivityShellSnapshot;
  shellResource?: BackgroundTaskInfo;
}

export interface ChatActivityPanelProps {
  viewId?: string;
  conversationId: string;
  rootSessionId: string;
  active?: boolean;
  focusAgentId?: string;
  /** Stable activity entry ID, never a command-text or process-ID match. */
  focusShellId?: string;
  linkRequestId?: string;
  sourceControl?: ReactNode;
  /** Server-projected native shell inventory, including settled records. */
  shellResources?: SessionShellResource[];
  onOpenAgent?: (child: ChildSessionInfo) => void;
  onConsumeLinkIntent?: () => void;
  canStopAgent?: (child: ChildSessionInfo) => boolean;
  onStopAgent?: (child: ChildSessionInfo) => Promise<void>;
  /** Open this exact existing resource, even when it belongs to another chat. */
  onOpenTerminal?: (target: ChatActivityTerminalTarget) => void;
  canStopShell?: (target: ChatActivityTerminalTarget) => boolean;
}

export type ActivityFilter = "All" | "Agents" | "Shells";
const ACTIVITY_FILTERS: readonly ActivityFilter[] = ["All", "Agents", "Shells"];

export function ActivityFilterControl({
  value,
  onChange,
}: {
  value: ActivityFilter;
  onChange: (value: ActivityFilter) => void;
}) {
  return (
    <SegmentedControl aria-label="Orchestration filter" className="ml-auto h-7">
      {ACTIVITY_FILTERS.map((filter) => (
        <SegmentedControlItem
          key={filter}
          label={filter}
          active={filter === value}
          className="h-7"
          onClick={() => onChange(filter)}
        >
          {filter}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/** Keep source and filter state mounted while pane width moves filters into the menu. */
export function ActivityHeader({
  source,
  filter,
  onFilterChange,
  active = true,
  options,
  actions,
}: {
  source: ReactNode;
  filter: ActivityFilter;
  onFilterChange: (value: ActivityFilter) => void;
  active?: boolean;
  options?: ReactNode;
  actions?: ReactNode;
}) {
  const headerRef = useRef<HTMLDivElement>(null);
  const filtersRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  useLayoutEffect(() => {
    const header = headerRef.current;
    const filters = filtersRef.current;
    const controls = controlsRef.current;
    if (!active || !header || !filters || !controls) return;
    const measure = () => {
      if (!header.clientWidth) return;
      const style = getComputedStyle(header);
      const insets = parseFloat(style.paddingLeft || "0") + parseFloat(style.paddingRight || "0");
      const gap = parseFloat(style.columnGap) || 0;
      // The filter probe keeps its intrinsic width in both layouts, avoiding resize oscillation.
      setCollapsed(
        header.clientWidth - insets < filters.scrollWidth + controls.offsetWidth + 96 + 2 * gap,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    observer.observe(filters);
    observer.observe(controls);
    return () => observer.disconnect();
  }, [active]);
  return (
    <WorkspaceControlHeader
      ref={headerRef}
      data-activity-header=""
      data-filters-collapsed={collapsed}
      className="relative"
    >
      <div className="min-w-0 flex-1 overflow-hidden [&>button]:max-w-full">{source}</div>
      <div
        ref={filtersRef}
        data-activity-filter=""
        aria-hidden={collapsed || undefined}
        className={collapsed ? "pointer-events-none invisible absolute w-max" : "w-max shrink-0"}
      >
        <ActivityFilterControl value={filter} onChange={onFilterChange} />
      </div>
      <div
        ref={controlsRef}
        data-activity-actions=""
        className="flex shrink-0 items-center gap-[inherit]"
      >
        {actions}
        <DropdownMenu open={active && optionsOpen} onOpenChange={setOptionsOpen}>
          <DropdownMenuTrigger asChild>
            <HeaderActionButton toolbar aria-label="Orchestration options">
              <EllipsisIcon />
            </HeaderActionButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>Show</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={filter}
              onValueChange={(value) => {
                if (ACTIVITY_FILTERS.includes(value as ActivityFilter))
                  onFilterChange(value as ActivityFilter);
              }}
            >
              {ACTIVITY_FILTERS.map((value) => (
                <DropdownMenuRadioItem key={value} value={value}>
                  {value}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            {options && (
              <>
                <DropdownMenuSeparator />
                {options}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </WorkspaceControlHeader>
  );
}

interface ShellGroup {
  id: string;
  terminal?: ChatActivityEntry;
  commands: ChatActivityEntry[];
}

function shellGroups(entries: ChatActivityEntry[]): ShellGroup[] {
  const groups = new Map<string, ShellGroup>();
  const terminals = entries.filter((entry) => entry.kind === "terminal");
  for (const terminal of terminals) {
    // Resource IDs can be reused after exit; the activity ID identifies the launch.
    const id = JSON.stringify([terminal.session_id, terminal.id]);
    groups.set(id, { id, terminal, commands: [] });
  }
  for (const entry of entries.filter((candidate) => candidate.kind === "command")) {
    const candidates = entry.terminal_id
      ? terminals.filter(
          (terminal) =>
            terminal.session_id === entry.session_id &&
            terminal.terminal_id === entry.terminal_id &&
            terminal.owner_kind === entry.owner_kind &&
            terminal.owner_id === entry.owner_id,
        )
      : [];
    const started = timestamp(entry.started_at);
    const matches = candidates.filter((terminal) => {
      const launch = timestamp(terminal.started_at);
      const ended = timestamp(terminal.ended_at);
      if (started == null) return candidates.length === 1;
      if (ended != null && started > ended) return false;
      return launch == null ? candidates.length === 1 : started >= launch;
    });
    const terminal = matches.length === 1 ? matches[0] : undefined;
    // A command without a proven terminal keeps its own execution identity.
    const id = terminal
      ? JSON.stringify([terminal.session_id, terminal.id])
      : JSON.stringify(["command", entry.session_id, entry.id]);
    let group = groups.get(id);
    if (!group) {
      group = { id, commands: [] };
      groups.set(id, group);
    }
    group.commands.push(entry);
  }
  return [...groups.values()];
}

function timestamp(value: ChatActivityEntry["started_at"]): number | undefined {
  if (value == null) return undefined;
  const result = typeof value === "number" ? value * 1000 : Date.parse(value);
  return Number.isFinite(result) ? result : undefined;
}

function isLive(entry: ChatActivityEntry) {
  return entry.state === "running" || entry.state === "idle";
}

function groupState(group: ShellGroup): ChatActivityEntry["state"] {
  if (group.terminal) return group.terminal.state;
  if (group.commands.some(isLive)) return "running";
  if (group.commands.some((entry) => entry.state === "disconnected")) return "disconnected";
  if (group.commands.some((entry) => entry.state === "unknown")) return "unknown";
  return "exited";
}

function groupName(group: ShellGroup) {
  return (
    group.terminal?.name ??
    (group.commands.every((entry) => !entry.terminal_id)
      ? "Commands without a terminal"
      : "Recorded shell commands")
  );
}

function groupStartedAt(group: ShellGroup): number {
  return timestamp((group.terminal ?? group.commands[0]).started_at) ?? 0;
}

export function ChatActivityPanel(props: ChatActivityPanelProps) {
  return <ChatActivityContent key={props.conversationId} {...props} />;
}

function ChatActivityContent({
  viewId,
  conversationId,
  rootSessionId,
  active = true,
  focusAgentId,
  focusShellId,
  linkRequestId,
  sourceControl,
  shellResources: shellResourcesOverride,
  onOpenAgent,
  onConsumeLinkIntent,
  canStopAgent,
  onStopAgent,
  onOpenTerminal,
}: ChatActivityPanelProps) {
  const [filter, setFilter] = useResourceViewState<ActivityFilter>(
    conversationId,
    viewId,
    "activity-filter",
    "All",
  );
  const [viewMode, setViewMode] = useResourceViewState<string>(
    conversationId,
    viewId,
    "activity-mode",
    "list",
  );
  const [highlightedAgent, setHighlightedAgent] = useState<string>();
  const [highlightedShell, setHighlightedShell] = useState<string>();
  const consumedIntent = useRef<string | null>(null);
  const handledIntent = useRef<string | null>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const workbench = useWorkbenchActions();
  const queryClient = useQueryClient();
  const [expandedAgents, setExpandedAgents] = useResourceViewState<Set<string>>(
    conversationId,
    viewId,
    "activity-expanded-agents",
    () => new Set(),
  );
  const agents = useChildSessionTree(
    rootSessionId,
    active && filter !== "Shells",
    expandedAgents,
    focusAgentId,
  );
  const activity = useChatActivity(conversationId, { enabled: active, subscribed: active });
  const shells = useSessionShellResources(conversationId, {
    enabled:
      active && filter !== "Agents" && viewMode === "list" && shellResourcesOverride === undefined,
    subscribed: active,
  });
  const shellResources = shellResourcesOverride ?? shells.data?.data ?? NO_SHELL_RESOURCES;
  const noticeScope = JSON.stringify(sessionShellResourcesKey(conversationId));
  useNotificationNotice(
    `activity-agents:${noticeScope}`,
    active && agents.error
      ? {
          title: "Agent activity unavailable",
          description: shellResourceErrorMessage(agents.error, "Could not refresh agent activity."),
          type: "error",
          action: {
            label: "Refresh",
            onClick: () =>
              void queryClient.invalidateQueries({
                queryKey: childSessionsQueryKey(rootSessionId),
              }),
          },
        }
      : null,
  );
  useNotificationNotice(
    `activity-history:${noticeScope}`,
    active && activity.error
      ? {
          title: "Shell history unavailable",
          description: shellResourceErrorMessage(activity.error),
          type: "error",
          action: { label: "Refresh", onClick: () => void activity.refetch() },
        }
      : null,
  );
  useNotificationNotice(
    `activity-shells:${noticeScope}`,
    active &&
      filter !== "Agents" &&
      shellResourcesOverride === undefined &&
      (shells.error || shells.data?.warning)
      ? {
          title: shells.error ? "Shell controls unavailable" : "Shell runtime offline",
          description: shells.error
            ? shellResourceErrorMessage(shells.error)
            : "Showing retained shells. Refresh after the runtime reconnects.",
          type: shells.error ? "error" : "warning",
          action: { label: "Refresh", onClick: () => void shells.refetch() },
        }
      : null,
  );

  const handleScroll = useScrollRestore(
    rowsRef,
    viewId ? `activity:${panelFolderKey(conversationId, viewId)}:${filter}:${viewMode}` : null,
    !agents.isLoading && activity.data !== undefined,
    true,
    active,
  );
  const entries = activity.data?.data ?? [];
  const groups = shellGroups(entries).sort(
    (left, right) =>
      groupStartedAt(right) - groupStartedAt(left) || left.id.localeCompare(right.id),
  );
  const children = [...agents.children].sort(
    (left, right) =>
      (left.created_at ?? 0) - (right.created_at ?? 0) || left.id.localeCompare(right.id),
  );
  const byParent = new Map<string | undefined, ChildSessionInfo[]>();
  for (const child of children) {
    const parent = agents.parents.get(child.id);
    const rows = byParent.get(parent) ?? [];
    rows.push(child);
    byParent.set(parent, rows);
  }
  function agentRows(parent?: string, depth = 0): { child: ChildSessionInfo; depth: number }[] {
    return (byParent.get(parent) ?? []).flatMap((child) => [
      { child, depth },
      ...(expandedAgents.has(child.id) || focusAgentId ? agentRows(child.id, depth + 1) : []),
    ]);
  }
  useEffect(() => {
    if (!active || !focusAgentId || !agents.parents.has(focusAgentId)) return;
    const next = new Set(expandedAgents);
    for (let parent = agents.parents.get(focusAgentId); parent; parent = agents.parents.get(parent))
      next.add(parent);
    if (next.size !== expandedAgents.size) setExpandedAgents(next);
  }, [active, focusAgentId, agents.parents, expandedAgents, setExpandedAgents]);
  useEffect(() => {
    if (!active || (!focusAgentId && !focusShellId)) return;
    const intent = JSON.stringify([focusAgentId, focusShellId, linkRequestId]);
    if (consumedIntent.current === intent) return;
    consumedIntent.current = intent;
    setHighlightedAgent(focusAgentId);
    setHighlightedShell(focusShellId);
    setFilter(focusShellId ? "Shells" : "Agents");
    setViewMode("list");
  }, [active, focusAgentId, focusShellId, linkRequestId, setFilter, setViewMode]);
  useEffect(() => {
    if (
      !active ||
      handledIntent.current === consumedIntent.current ||
      (!highlightedAgent && !highlightedShell) ||
      (focusAgentId && highlightedAgent !== focusAgentId) ||
      (focusShellId && highlightedShell !== focusShellId)
    )
      return;
    const row = [
      ...(rowsRef.current?.querySelectorAll<HTMLElement>("[data-agent-id], [data-shell-id]") ?? []),
    ].find((element) =>
      highlightedShell
        ? element.dataset.shellId === highlightedShell
        : element.dataset.agentId === highlightedAgent,
    );
    if (row) {
      handledIntent.current = consumedIntent.current;
      row.scrollIntoView?.({ block: "nearest" });
      // A late inventory response must not take focus back from another control or pane.
      const { activeElement, body } = row.ownerDocument;
      if (
        linkRequestId &&
        !row.closest('[data-dock-view][data-focused="false"]') &&
        (activeElement === body || activeElement?.closest('.resource-popup[data-state="closed"]'))
      ) {
        row.focus({ preventScroll: true });
      }
      onConsumeLinkIntent?.();
    }
  }, [
    active,
    focusAgentId,
    linkRequestId,
    highlightedAgent,
    highlightedShell,
    focusShellId,
    activity.data,
    shellResources,
    filter,
    viewMode,
    agents.children,
    onConsumeLinkIntent,
  ]);

  const unassignedHistory: RecordedCommand[] = [];
  const capturedCommands = new Map<ChatActivityEntry, RecordedCommand>();
  const orderedResources = [...shellResources].sort((left, right) =>
    (shellResourceKey(left) ?? left.id ?? "").localeCompare(
      shellResourceKey(right) ?? right.id ?? "",
    ),
  );
  const resourceRows = orderedResources.flatMap((task) => {
    const recorded = entries.find((entry) =>
      shellResourceMatchesActivity(task, entry, conversationId),
    );
    const group = recorded
      ? groups.find(
          (candidate) => candidate.terminal === recorded || candidate.commands.includes(recorded),
        )
      : undefined;
    const outcome = shellState({ status: task.status, exitCode: task.exit_code });
    if (task.source !== "registered_terminal" && outcome.ended) {
      const command = {
        id: shellFocusId(task) ?? task.id ?? "",
        name: task.command ?? recorded?.name ?? task.description ?? "Command",
        outcome,
        exitCode: task.exit_code ?? recorded?.exit_status ?? null,
        output: task.output ?? recorded?.output ?? task.output_preview,
      };
      if (recorded && group?.terminal) capturedCommands.set(recorded, command);
      else unassignedHistory.push(command);
      return [];
    }
    const latest = group?.commands.reduce<ChatActivityEntry | undefined>(
      (previous, command) =>
        !previous || (timestamp(command.started_at) ?? 0) > (timestamp(previous.started_at) ?? 0)
          ? command
          : previous,
      undefined,
    );
    return [
      {
        task:
          task.source === "registered_terminal" && latest && !task.command
            ? { ...task, command: latest.name }
            : task,
        terminal: task.source === "registered_terminal" ? group?.terminal : undefined,
        history: task.source === "registered_terminal" ? group?.commands : undefined,
      },
    ];
  });
  const legacyGroups = groups.flatMap((group) => {
    if (resourceRows.some(({ terminal }) => terminal && terminal === group.terminal)) return [];
    if (group.terminal) return [group];
    return group.commands.flatMap((entry) => {
      if (shellResources.some((task) => shellResourceMatchesActivity(task, entry, conversationId)))
        return [];
      if (entry.state === "exited") {
        unassignedHistory.push(recordedCommand(entry));
        return [];
      }
      return [group];
    });
  });
  const shellRows = resourceRows.filter(({ task }) => task.source === "registered_terminal");
  const commandRows = resourceRows.filter(({ task }) => task.source !== "registered_terminal");
  const legacyTerminals = legacyGroups.filter((group) => group.terminal);
  const legacyCommands = legacyGroups.filter((group) => !group.terminal);
  const historyFocused = unassignedHistory.some(({ id }) => id === highlightedShell);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  useEffect(() => {
    if (historyFocused) setHistoryExpanded(true);
  }, [historyFocused, linkRequestId]);
  const hasShellActivity = resourceRows.length || legacyGroups.length || unassignedHistory.length;

  function commandHistory(commands: ChatActivityEntry[]) {
    return commands.map((entry) => capturedCommands.get(entry) ?? recordedCommand(entry));
  }

  function renderResourceRow({ task, history }: (typeof resourceRows)[number]) {
    const focusId = shellFocusId(task);
    const commands = history && commandHistory(history);
    const selected =
      !!highlightedShell &&
      (highlightedShell === focusId || commands?.some(({ id }) => id === highlightedShell));
    return (
      <li
        key={focusId ?? task.id}
        data-shell-id={selected ? highlightedShell : focusId}
        tabIndex={selected ? -1 : undefined}
      >
        <ShellResourceRow
          task={task}
          conversationId={conversationId}
          inOrchestration
          selected={selected}
          allowStop={active && !shells.error}
          onOpenTerminal={onOpenTerminal}
          history={commands}
        />
      </li>
    );
  }

  function renderLegacyGroup(group: ShellGroup) {
    return (
      <ShellRow
        key={group.id}
        group={group}
        history={group.terminal ? commandHistory(group.commands) : undefined}
        focusedId={highlightedShell}
        onOpenTerminal={onOpenTerminal}
      />
    );
  }

  const openAgent = useStableCallback((child: ChildSessionInfo) => {
    if (onOpenAgent) onOpenAgent(child);
    else if (workbench)
      workbench.openView(
        {
          kind: "conversation",
          conversationId: child.id,
          title: agentPresentation({ child }).name,
        },
        { beside: true },
      );
    else window.location.assign(`/c/${encodeURIComponent(child.id)}`);
  });
  const stopAgent = useStableCallback(async (child: ChildSessionInfo) => {
    await onStopAgent?.(child);
  });

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-[var(--workspace-content)]">
      <ActivityHeader
        active={active}
        source={
          sourceControl ?? (
            <h2 className="min-w-0 truncate pl-1 font-medium text-ui">Orchestration</h2>
          )
        }
        filter={filter}
        onFilterChange={(value) => {
          setFilter(value);
          setViewMode("list");
        }}
        options={
          <DropdownMenuRadioGroup value={viewMode} onValueChange={setViewMode}>
            <DropdownMenuRadioItem value="list">List view</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="graph">Graph view</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        }
      />
      <div ref={rowsRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto">
        {viewMode === "list" && (
          <>
            {active && filter !== "Shells" && (
              <section aria-label="Agents" className="p-2">
                <h3 className="px-2 py-1 text-xs font-medium text-muted-foreground">Agents</h3>
                <ul
                  aria-label="Agents"
                  className="orchestration-agent-list density-list flex flex-col"
                >
                  {agentRows().map(({ child, depth }) => (
                    <li
                      key={child.id}
                      data-agent-id={child.id}
                      tabIndex={highlightedAgent === child.id ? -1 : undefined}
                      className="flex min-w-0 items-start gap-1"
                      style={{ paddingInlineStart: depth * 12 }}
                    >
                      {agents.expandable.has(child.id) && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`${expandedAgents.has(child.id) ? "Collapse" : "Expand"} subagents for ${child.title ?? child.id}`}
                          aria-expanded={expandedAgents.has(child.id)}
                          onClick={() =>
                            setExpandedAgents((previous) => {
                              const next = new Set(previous);
                              if (!next.delete(child.id)) next.add(child.id);
                              return next;
                            })
                          }
                        >
                          {expandedAgents.has(child.id) ? (
                            <ChevronDownIcon />
                          ) : (
                            <ChevronRightIcon />
                          )}
                        </Button>
                      )}
                      <div className="min-w-0 flex-1">
                        <AgentResourceRow
                          child={child}
                          conversationId={conversationId}
                          inOrchestration
                          selected={highlightedAgent === child.id}
                          onOpen={openAgent}
                          canStopAgent={canStopAgent}
                          onStopAgent={onStopAgent && stopAgent}
                        />
                      </div>
                    </li>
                  ))}
                </ul>
                {!children.length &&
                  (agents.isLoading ? (
                    <ContentSkeleton label="Loading agents…" rows={3} />
                  ) : (
                    <p role="status" className="p-2 text-sm text-muted-foreground">
                      No agents in loaded history.
                    </p>
                  ))}
                {highlightedAgent &&
                  !children.some((child) => child.id === highlightedAgent) &&
                  !agents.isLoading && (
                    <p role="status" className="p-2 text-sm text-muted-foreground">
                      Requested agent is outside the loaded history.
                    </p>
                  )}
              </section>
            )}
            {filter !== "Agents" && (
              <section aria-label="Shells" className="p-2">
                <h3 className="px-2 py-1 text-xs font-medium text-muted-foreground">Shells</h3>
                <ul aria-label="Shells" className="density-list flex flex-col">
                  {shellRows.map(renderResourceRow)}
                  {legacyTerminals.map(renderLegacyGroup)}
                </ul>
                {!!hasShellActivity && !shellRows.length && !legacyTerminals.length && (
                  <p className="px-2 py-1 text-xs text-muted-foreground">No recorded shells.</p>
                )}
                {!!(commandRows.length || legacyCommands.length) && (
                  <h3 className="mt-2 px-2 py-1 text-xs font-medium text-muted-foreground">
                    Commands
                  </h3>
                )}
                {!!(commandRows.length || legacyCommands.length || unassignedHistory.length) && (
                  <ul aria-label="Commands" className="density-list flex flex-col">
                    {commandRows.map(renderResourceRow)}
                    {legacyCommands.map(renderLegacyGroup)}
                    {unassignedHistory.length > 0 && (
                      <li data-shell-id={historyFocused ? highlightedShell : undefined}>
                        <ActivityRow
                          entry
                          icon={<SquareTerminalIcon aria-hidden />}
                          title="Commands without a recorded shell"
                          selected={historyFocused}
                          expanded={historyExpanded}
                          onExpandedChange={setHistoryExpanded}
                          description={`${unassignedHistory.length} recorded`}
                        >
                          <CommandHistory commands={unassignedHistory} />
                        </ActivityRow>
                      </li>
                    )}
                  </ul>
                )}
                {!hasShellActivity && activity.isLoading && (
                  <ContentSkeleton label="Loading shells…" rows={3} />
                )}
                {!hasShellActivity && !activity.isLoading && (
                  <p role="status" className="p-2 text-sm text-muted-foreground">
                    {activity.isLoading
                      ? "Loading shells…"
                      : shells.error || activity.error
                        ? "Shell history is unavailable."
                        : shells.data?.warning
                          ? "No retained shells are available."
                          : "No shells in loaded history."}
                    {!!(shells.error || activity.error || shells.data?.warning) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          void activity.refetch();
                          void shells.refetch();
                        }}
                      >
                        Refresh shells
                      </Button>
                    )}
                  </p>
                )}
              </section>
            )}
          </>
        )}
        {viewMode === "graph" && active && (
          <Suspense fallback={<ContentSkeleton label="Loading graph…" rows={3} />}>
            <SubagentsGraphView conversationId={conversationId} rootSessionId={rootSessionId} />
          </Suspense>
        )}
      </div>
    </div>
  );
}

export function shellFocusId(task: BackgroundTaskInfo): string | undefined {
  return shellResourceKey(task);
}

export function ShellResourceRow({
  task,
  conversationId,
  onShowInOrchestration,
  selected = false,
  inOrchestration = false,
  allowStop = false,
  onOpenTerminal,
  history,
}: {
  task: BackgroundTaskInfo;
  history?: RecordedCommand[];
  conversationId: string;
  onShowInOrchestration?: () => void;
  selected?: boolean;
  inOrchestration?: boolean;
  allowStop?: boolean;
  onOpenTerminal?: ChatActivityPanelProps["onOpenTerminal"];
}) {
  const queryClient = useQueryClient();
  const workbench = useWorkbenchActions();
  const orchestration = useResourceOrchestration(conversationId, onShowInOrchestration);
  const name = task.command?.trim() || task.description?.trim() || "Background task";
  const focusId = shellFocusId(task);
  const outcome = shellState({ status: task.status, exitCode: task.exit_code });
  const resourcePath = shellResourcePath(conversationId, task);
  const open =
    (workbench || onOpenTerminal) &&
    conversationId &&
    task.can_open === true &&
    resourcePath &&
    task.resource_url === resourcePath &&
    focusId
      ? () => {
          const request = {
            kind: "terminal" as const,
            conversationId,
            terminalId: focusId,
            terminalOwner: "conversation" as const,
            title: name,
            shellResource: task,
          };
          if (onOpenTerminal)
            onOpenTerminal({
              sessionId: conversationId,
              terminalId: focusId,
              shellResource: task,
              retainedOnly: true,
            });
          else workbench!.openView(request, { beside: true });
        }
      : undefined;
  const stopRequest = allowStop ? shellStopRequest(conversationId, task) : undefined;
  const stop = stopRequest
    ? async () => {
        try {
          const response = await authenticatedFetch(stopRequest.url, {
            method: stopRequest.method,
          });
          if (!response.ok) throw await apiErrorFromResponse(response);
          await queryClient.invalidateQueries({
            queryKey: sessionShellResourcesKey(conversationId),
            exact: true,
          });
          await queryClient.invalidateQueries({
            queryKey: sessionShellResourceKey(conversationId, task),
            exact: true,
          });
        } catch (error) {
          notify({
            id: `shell-stop:${JSON.stringify(sessionShellResourceKey(conversationId, task))}`,
            title: "Could not stop shell",
            description: shellResourceErrorMessage(error, "Refresh shell controls and try again."),
            type: "error",
            action: {
              label: "Refresh",
              onClick: () =>
                void queryClient.invalidateQueries({
                  queryKey: sessionShellResourcesKey(conversationId),
                  exact: true,
                }),
            },
          });
        }
      }
    : undefined;
  return (
    <ActivityRow
      entry
      icon={<SquareTerminalIcon aria-hidden="true" />}
      title={name}
      description={task.output_preview ?? ""}
      selected={selected}
      onStop={stop}
      status={<SubagentTaskStatus status={outcome} label={outcome.label} />}
      actions={
        <ActivityNavigation
          name={name}
          shell
          onOpen={open}
          onOrchestration={
            !inOrchestration && orchestration && focusId
              ? () => orchestration({ focusShellId: focusId })
              : undefined
          }
        />
      }
    >
      {!!history?.length && <CommandHistory commands={history} />}
    </ActivityRow>
  );
}

export function useResourceOrchestration(conversationId: string, onNavigate?: () => void) {
  const workbench = useWorkbenchActions();
  return workbench && conversationId
    ? (focus: { focusAgentId?: string; focusShellId?: string }) => {
        const request = {
          kind: "activity" as const,
          conversationId,
          source: { kind: "chat" as const, conversationId },
          ...focus,
          linkRequestId: crypto.randomUUID(),
          title: "Orchestration",
        };
        onNavigate?.();
        workbench.openView(request);
      }
    : undefined;
}

type AgentResourceRowProps = Pick<ChatActivityPanelProps, "canStopAgent" | "onStopAgent"> & {
  child: ChildSessionInfo;
  conversationId: string;
  onShowInOrchestration?: () => void;
  inOrchestration?: boolean;
  active?: boolean;
  selected?: boolean;
  onOpen: (child: ChildSessionInfo) => void;
  href?: string;
};

/** Shared agent identity, task summary, status and actions in every resource list. */
export const AgentResourceRow = memo(function AgentResourceRow(props: AgentResourceRowProps) {
  const native = props.child.labels?.["omnigent.wrapper"]?.endsWith("-native-ui-subagent");
  if (native && ["launching", "working", "awaiting"].includes(childStatus(props.child).activity))
    return <NativeAgentResourceRow {...props} />;
  return <AgentResourceContent {...props} canStop={props.canStopAgent?.(props.child) === true} />;
});

function NativeAgentResourceRow(props: AgentResourceRowProps) {
  const capabilities = useNativeChildCapabilities(props.child.id, props.active !== false);
  return (
    <AgentResourceContent
      {...props}
      canStop={!capabilities.error && capabilities.data?.can_stop === true}
    />
  );
}

function AgentResourceContent({
  child,
  conversationId,
  onShowInOrchestration,
  onOpen,
  active = true,
  selected,
  onStopAgent,
  canStop,
  inOrchestration,
  href,
}: AgentResourceRowProps & { canStop: boolean }) {
  const orchestration = useResourceOrchestration(conversationId, onShowInOrchestration);
  const display = useAgentPresentation(child.id, conversationId, { child });
  const name = display.name;
  const running = ["launching", "working", "awaiting"].includes(childStatus(child).activity);
  const status = childPresentationStatus(child);
  // An agent's last message rarely says why it ended, so a known reason takes its line.
  const reason = ["failed", "other"].includes(status.activity) ? status.details : undefined;
  const preview = reason ?? display.preview;
  return (
    <ActivityRow
      entry
      icon={<BotIcon aria-hidden="true" />}
      title={name}
      titleDetail={
        display.task ? (
          <ConversationScopeContext.Provider value={child.id}>
            <FilePathAwareMessageResponse
              mode="static"
              className="text-xs [&_p]:inline [&_p]:my-0"
            >{`· ${display.task}`}</FilePathAwareMessageResponse>
          </ConversationScopeContext.Provider>
        ) : undefined
      }
      selected={selected}
      descriptionText={[display.task, preview].filter(Boolean).join(" · ")}
      description={
        <ConversationScopeContext.Provider value={child.id}>
          <FilePathAwareMessageResponse
            mode="static"
            className="text-xs leading-4 [&>*]:my-0 [&_p]:my-0"
          >
            {preview ?? "No captured message"}
          </FilePathAwareMessageResponse>
        </ConversationScopeContext.Provider>
      }
      status={<SubagentTaskStatus status={status} />}
      onStop={
        active && running && canStop && onStopAgent
          ? async () => {
              try {
                await onStopAgent(child);
              } catch (error) {
                notify({
                  id: `agent-stop:${JSON.stringify(sessionShellResourcesKey(conversationId))}:${child.id}`,
                  title: "Could not stop agent",
                  description: shellResourceErrorMessage(
                    error,
                    "Refresh agent controls and try again.",
                  ),
                  type: "error",
                });
              }
            }
          : undefined
      }
      actions={
        <ActivityNavigation
          name={name}
          onOpen={() => onOpen(child)}
          openHref={href}
          onOrchestration={
            !inOrchestration && orchestration
              ? () => orchestration({ focusAgentId: child.id })
              : undefined
          }
        />
      }
    />
  );
}

function ShellRow({
  group,
  focusedId,
  history,
  onOpenTerminal,
}: {
  group: ShellGroup;
  focusedId?: string;
  history?: RecordedCommand[];
  onOpenTerminal?: ChatActivityPanelProps["onOpenTerminal"];
}) {
  const terminal = group.terminal;
  const entries = [...(terminal ? [terminal] : []), ...group.commands];
  const latest = [...group.commands].sort(
    (a, b) => (timestamp(b.started_at) ?? 0) - (timestamp(a.started_at) ?? 0),
  )[0];
  const owner = terminal ?? latest;
  const state = groupState(group);
  const outcome = shellState({ status: state, exitCode: owner.exit_status });
  const target: ChatActivityTerminalTarget = {
    sessionId: owner.session_id,
    terminalId: owner.terminal_id ?? "",
    ...(owner.owner_kind === "workspace"
      ? { workspaceId: owner.workspace_id ?? owner.owner_id }
      : {}),
    retainedOnly: true,
    activity: { id: group.id, name: groupName(group), state, entries },
  };
  const open = () => onOpenTerminal?.(target);
  const selected =
    entries.some(({ id }) => id === focusedId) || history?.some(({ id }) => id === focusedId);
  return (
    <li data-shell-id={selected ? focusedId : owner.id}>
      <ActivityRow
        entry
        selected={selected}
        icon={<SquareTerminalIcon aria-hidden="true" className="size-3.5" />}
        title={latest?.name ?? groupName(group)}
        description={
          (latest?.output ?? terminal?.output ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1) ??
          ""
        }
        actions={
          <ActivityNavigation
            name={latest?.name ?? groupName(group)}
            shell
            onOpen={onOpenTerminal ? open : undefined}
          />
        }
        status={<SubagentTaskStatus status={outcome} label={outcome.label} />}
      >
        {!!history?.length && <CommandHistory commands={history} />}
      </ActivityRow>
    </li>
  );
}

interface RecordedCommand {
  id: string;
  key?: string;
  name: string;
  outcome: ReturnType<typeof shellState>;
  exitCode: number | null;
  output?: string | null;
}

function recordedCommand(entry: ChatActivityEntry): RecordedCommand {
  return {
    id: entry.id,
    key: JSON.stringify([entry.session_id, entry.id]),
    name: entry.name,
    outcome: shellState({ status: entry.state, exitCode: entry.exit_status }),
    exitCode: entry.exit_status ?? null,
    output: entry.output,
  };
}

function CommandHistory({ commands }: { commands: RecordedCommand[] }) {
  return (
    <ul className="space-y-1">
      {commands.map(({ id, key, name, outcome, exitCode, output }) => (
        <li key={key ?? id}>
          <ToolCard
            name="exec_command"
            arguments={{ command: name }}
            output={output ?? null}
            state={
              outcome.activity === "failed"
                ? "output-error"
                : outcome.activity === "working"
                  ? "input-available"
                  : "output-available"
            }
            recordedShell={{ label: outcome.label, exitCode }}
          />
        </li>
      ))}
    </ul>
  );
}
