import { ContentSkeleton } from "@/components/ui/loading";
import { conversationDisplayLabel } from "@/shell/sidebarNav";
// Modified for Triune.
import { parseWorkbenchFileLink, resolveWorkbenchFileLink } from "./fileLinks";
import { resourceSearch } from "./resourceRoutes";
import { WorkbenchBindings } from "./WorkbenchBindings";
import { createWorkbenchResourceShortcuts } from "./resourceShortcuts";
import {
  useAcceptedConversationRoute,
  useConversationOwnerNavigation,
} from "./useAcceptedConversationRoute";
import { useSessionComposerFocus } from "./useSessionComposerFocus";
import { useStartupConversation } from "./useStartupConversation";
import { focusedResourceTarget } from "./resourceTarget";
import { EmptyDockPane } from "./OpenViewMenu";
import { CapturedFileActions } from "./CapturedFileActions";
import { fetchChatFileLocation } from "@/lib/chatFileReferences";
import { readFileOpening, type FileOpeningMode } from "@/lib/fileOpeningPreferences";
import { attachmentFileId, attachmentPath } from "./attachmentFiles";
import { AttachmentFileViewer } from "./AttachmentFileViewer";
import { filePlacement, previewPlacement } from "./filePlacement";
import { dockPresetsFor, fitPlacement, splitEdges, type DockViewport } from "./dockViewport";
import { OverlayScrollbars } from "@/components/OverlayScrollbars";
import {
  AttachmentPreviewContext,
  type AttachmentPreviewRequest,
  type AttachmentPreviewPlacement,
} from "@/components/ChatAttachment";
import { conversationPlacement } from "./viewPlacement";
import { joinBrowseLocation } from "@/lib/workspacePaths";
import { ConversationSourcePicker } from "./ConversationSourcePicker";
import { ImportReviewGate } from "@/components/onboarding/HostImportReview";
import { useIsEmbedded } from "@/lib/embedded";
import { legacyWorkspaceViews } from "./legacyLayout";
import { dockStorageKey } from "./dockPersistence";
import { readSessionWorkspaceState } from "@/lib/sessionWorkspaceState";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Undo2Icon,
  PlusIcon,
  XIcon,
  WorkflowIcon,
  CalendarClockIcon,
  FolderSearchIcon,
  GitPullRequestIcon,
  GlobeIcon,
  ListIcon,
  MessageSquareIcon,
  SearchIcon,
  TerminalIcon,
  HatGlassesIcon,
  LayoutDashboardIcon,
} from "lucide-react";
import { Outlet, useLocation, useNavigate, useParams, useRebasePath } from "@/lib/routing";
import { CANVAS_QUERY_PARAM, isCanvasPathname } from "@/canvas/canvasNavigation";
import { getTriuneServerIdentity } from "@/lib/host";
import { useViewerId, useIdentityReady } from "@/hooks/useViewerId";
import { useContextSearchController } from "@/hooks/useContextSearchController";
import { usePanelEscapeClose } from "@/hooks/usePanelEscapeClose";
import { useLoadedConversations } from "@/hooks/useSidebarData";
import { useConversationNavigation } from "./ConversationNavigation";
import { MESSAGE_QUERY_PARAM } from "@/lib/messageDeepLink";
import { subagentName } from "@/lib/subagentActivity";
import type { ChildSessionInfo } from "@/hooks/useChildSessions";
import { resolveChatWorkspace } from "@/hooks/useWorkbenchSelection";
import { createTerminal, findAgentTerminal, useTerminals } from "@/hooks/useTerminals";
import { useDebugMode } from "@/hooks/useDebugMode";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { isFeatureEnabled } from "@/lib/capabilities";
import {
  supportsBrowser,
  isIOSShell,
  isAndroidShell,
  type onNativeSidebarDrag,
} from "@/lib/nativeBridge";
import { toast } from "@/lib/notifications";
import { useNativeActive, useNativeAvailable, useNativeSuspension } from "@/lib/nativeWorkspace";
import type { Session } from "@/lib/types";
import { conversationRegistry } from "@/store/conversationRegistry";
import { useChatStore } from "@/store/chatStore";
import { isTempConvId } from "@/lib/tempConversationId";
import { randomUUID } from "@/lib/randomUUID";
import { getFindContext } from "@/lib/findContext";
import {
  readPanelFolder,
  panelFolderKey,
  setPanelFolder,
  setPanelSearchFolder,
  usePanelFolder,
} from "@/lib/panelFolder";
import type { WorkbenchWorkspace } from "@/lib/workbenchWorkspace";
import { authenticatedFetch } from "@/lib/identity";
import { ApiError, apiErrorFromResponse, interrupt } from "@/lib/sessionsApi";
import { Sidebar, isMobileViewport } from "@/shell/Sidebar";
import {
  MobileSettingsContext,
  type NestedSettingsPage,
  useSettingsRoute,
} from "@/shell/settingsNav";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";
import {
  LandingDockContext,
  NewChatLandingScreen,
  type EmbeddedNewChat,
} from "@/shell/NewChatDialog";
import { ContextSearchProvider } from "@/shell/ContextSearchContext";
import { CommandPalette } from "@/shell/CommandPalette";
import { searchActions, type ActionCommand } from "@/shell/contextSearch/actions";
import type {
  ExplorerContentSearchRequest,
  FileNavigationGuard,
  FilePosition,
  OpenFileOptions,
} from "@/shell/FileViewerContext";
import { NotificationLayoutProvider } from "@/components/NotificationCenter";
import { Toaster } from "@/components/ui/sonner";
import { BrowserPane } from "@/components/BrowserPane/BrowserPane";
import { ExecutionLogsPanel } from "@/shell/ExecutionLogsPanel";
import { ChunkLoadErrorBoundary } from "@/components/ChunkLoadErrorBoundary";
import {
  WorkbenchProvider,
  ViewNavigationScope,
  previewTabKinds,
  type OpenWorkbenchView,
  type OpenConversationOptions,
  type WorkbenchViewKind,
} from "./WorkbenchContext";
import { MobileSettingsAppBar, WorkbenchAppBar, type WorkbenchOpenAction } from "./WorkbenchAppBar";
import { ConversationView, conversationBranchSource } from "./ConversationView";
import { createNavigationBindings, NavigationContext } from "./NativeNavigationBindings";
import { ActivityView, type ActivitySource } from "./ActivityView";
import { TerminalResourceView, RetainedActivityView } from "./TerminalResourceView";
import { ShellResourceView } from "./ShellResourceView";
import {
  ResourceView,
  inheritResourceViewState,
  type ResourceOpenFileOptions,
} from "./ResourceView";
import { SidebarDockDragContext, type SidebarDockDragBridge } from "./sidebarDockDragBridge";
import {
  COMPACT_DOCK_WIDTH,
  DockWorkspace,
  stepFocusedPaneView,
  type DockViewVisibility,
} from "./DockWorkspace";
import { canSuspendDockView } from "./viewLifetime";
import { useDockLayout } from "./useDockLayout";
import {
  sameDockResource,
  dockPaneForView,
  createDockLayout,
  addDockView,
  selectDockView,
  type DockView,
  type DockPlacement,
  type DockLayout,
} from "./dockLayout";
import { OpenLocationDialog, openHostWorkspace } from "./OpenLocationDialog";
import { WorkbenchLinkDestination } from "./WorkbenchLinkDestination";
import "./workbenchShell.css";
import "./workbenchSurfaces.css";
import {
  ContextReferenceNavigationContext,
  createQuoteSubchat,
} from "@/lib/contextReferenceNavigation";
import { ViewCommandScope, useFocusedViewCommands } from "./viewCommands";

const TasksPage = lazy(() => import("@/pages/TasksPage").then((m) => ({ default: m.TasksPage })));
const CanvasPage = lazy(() =>
  import("@/pages/CanvasPage").then((m) => ({ default: m.CanvasPage })),
);

const VIEW_TYPES: { kind: WorkbenchViewKind; label: string; icon: typeof FolderSearchIcon }[] = [
  { kind: "files", label: "Finder", icon: FolderSearchIcon },
  { kind: "terminal", label: "Manual terminal", icon: TerminalIcon },
  { kind: "agent-terminal", label: "Agent CLI", icon: HatGlassesIcon },
  { kind: "activity", label: "Orchestration", icon: WorkflowIcon },
  { kind: "pr", label: "Pull requests", icon: GitPullRequestIcon },
  { kind: "automations", label: "Automations", icon: CalendarClockIcon },
  { kind: "canvas", label: "Canvas", icon: LayoutDashboardIcon },
  { kind: "browser", label: "Browser", icon: GlobeIcon },
  { kind: "logs", label: "Logs", icon: ListIcon },
];

interface PaneOpenRequest {
  paneId: string;
  onComplete?: (opened: boolean) => void;
}

const NEW_VIEW_ACTIONS = [
  ["new-chat", "New Session"],
  ["open-files", "Finder"],
  ["open-pr", "Pull Requests"],
  ["open-activity", "Orchestration"],
  ["open-terminal", "Terminal"],
  ["open-canvas", "Canvas"],
] as const;

const VIEW_COMMAND_TERMS: Record<string, string[]> = {
  "open-files": [
    "explorer",
    "files",
    "upload",
    "download",
    "create file",
    "new folder",
    "rename",
    "move",
    "trash",
    "delete file",
    "preview",
    "comments",
  ],
  "open-changes": ["git", "diff", "compare", "commit", "revisions", "agent changes"],
  "open-pr": ["github", "gitlab", "azure", "pull request", "merge request", "review"],
  "open-activity": ["agents", "subagents", "peer messages", "results", "shell history"],
  "open-automations": ["schedule", "cron", "runs", "definitions"],
};

function conversationView(id: string, sessionTitle?: string, label?: string): DockView {
  return {
    id: `conversation:${id}`,
    kind: "conversation",
    title: label ?? sessionTitle ?? "Conversation",
    followsSessionTitle: label === undefined || label === sessionTitle,
    resource: { conversationId: id },
  };
}

function openCanvasTab(
  layout: DockLayout,
  viewId: string,
  placement: DockPlacement,
  canvasId?: string,
): DockLayout {
  const existing = layout.views.find((view) => view.kind === "canvas");
  if (!existing) {
    return addDockView(
      layout,
      { id: viewId, kind: "canvas", title: "Canvas", resource: canvasId ? { canvasId } : {} },
      placement,
    );
  }
  const selected = selectDockView(layout, existing.id);
  if (!canvasId || existing.resource.canvasId === canvasId) return selected;
  return {
    ...selected,
    views: selected.views.map((view) =>
      view.id === existing.id ? { ...view, resource: { ...view.resource, canvasId } } : view,
    ),
  };
}

function viewWorkspace(view?: DockView): WorkbenchWorkspace | undefined {
  const value = view?.resource.workspace;
  if (
    !value ||
    typeof value !== "object" ||
    !("id" in value) ||
    typeof value.id !== "string" ||
    !("root" in value) ||
    typeof value.root !== "string"
  )
    return undefined;
  return value as WorkbenchWorkspace;
}

function matchesOpenFile(view: DockView, request: OpenWorkbenchView): boolean {
  const resource = view.resource;
  if (
    view.kind !== "preview" ||
    !request.path ||
    resource.unavailableReason ||
    request.unavailableReason
  )
    return false;
  if (request.attachment) {
    if (!resource.attachment || resource.conversationId !== request.attachment.sessionId)
      return false;
    const stored = resource.attachment as AttachmentPreviewRequest;
    if (stored.sessionId !== request.attachment.sessionId) return false;
    const fileId = attachmentFileId(request.attachment);
    if (fileId) return attachmentFileId(stored) === fileId;
    if (request.attachment.reference)
      return (
        stored.itemId === request.attachment.itemId &&
        stored.reference === request.attachment.reference
      );
    return resource.path === request.path;
  }
  if (
    resource.attachment ||
    resource.path !== request.path ||
    resource.capturedTurnId !== request.capturedTurnId
  )
    return false;
  if (request.capturedTurnId || request.commentId || request.legacySessionResource) {
    if (resource.conversationId !== request.conversationId) return false;
  }
  if (request.legacySessionResource) return resource.legacySessionResource === true;
  const workspaceId = request.workspace?.id ?? request.workspaceId;
  return !!workspaceId && (viewWorkspace(view)?.id ?? resource.workspaceId) === workspaceId;
}

function canStopBusyAgent(child: ChildSessionInfo) {
  return Boolean(child.busy);
}

function activitySource(
  resource: Record<string, unknown>,
  workspace?: WorkbenchWorkspace,
  conversationId?: string,
  legacyShells = false,
): ActivitySource | undefined {
  const value = resource.source;
  if (value && typeof value === "object") {
    if (
      "kind" in value &&
      value.kind === "chat" &&
      "conversationId" in value &&
      typeof value.conversationId === "string"
    )
      return { kind: "chat", conversationId: value.conversationId };
    if (
      "kind" in value &&
      value.kind === "host" &&
      "hostId" in value &&
      typeof value.hostId === "string"
    )
      return {
        kind: "host",
        hostId: value.hostId,
        ...(workspace?.host_id === value.hostId ? { workspace } : {}),
      };
  }
  if (legacyShells && workspace?.host_id)
    return { kind: "host", hostId: workspace.host_id, workspace };
  return conversationId
    ? { kind: "chat", conversationId }
    : workspace?.host_id
      ? { kind: "host", hostId: workspace.host_id, workspace }
      : undefined;
}

function LandingOutlet({
  pane,
  workspace,
}: NonNullable<React.ContextType<typeof LandingDockContext>>) {
  const value = useMemo(() => ({ pane, workspace }), [pane, workspace]);
  return (
    <LandingDockContext.Provider value={value}>
      <div className="workbench-routed-page flex h-full min-h-0 flex-col overflow-auto">
        <Outlet />
      </div>
    </LandingDockContext.Provider>
  );
}

function draftView(projectName?: string): DockView {
  const id = randomUUID();
  return {
    id: `draft:${id}`,
    kind: "conversation",
    title: "New chat",
    resource: { draftId: id, ...(projectName ? { projectName } : {}) },
  };
}

export function WorkbenchShell({
  active = true,
  settingsReturnLocation = null,
}: {
  active?: boolean;
  settingsReturnLocation?: ReturnType<typeof useLocation> | null;
}) {
  const sidebarDock = useRef<SidebarDockDragBridge | null>(null);
  const viewer = useViewerId();
  const ready = useIdentityReady();
  const route = useParams<"conversationId" | "attachmentId" | "workspaceId" | "messageId">();
  const routeConversationId = route.conversationId;
  const location = useLocation();
  const rebase = useRebasePath();
  const canvasRoute = isCanvasPathname(location.pathname, rebase("/canvas"));
  const routerNavigate = useNavigate();
  const navigate = useConversationNavigation() ?? routerNavigate;
  const { inSettings } = useSettingsRoute();
  const nativeAvailable = useNativeAvailable();
  const navigation = useMemo(
    () =>
      nativeAvailable && viewer && ready && active && !inSettings
        ? createNavigationBindings()
        : null,
    [nativeAvailable, ready, active, inSettings, viewer],
  );
  if (!ready) return <ContentSkeleton label="Loading workspace…" rows={3} />;
  return (
    <SidebarDockDragContext.Provider value={sidebarDock}>
      <NavigationContext.Provider value={navigation}>
        <WorkbenchShellBody
          key={`${getTriuneServerIdentity()}:${viewer}`}
          accountId={viewer ?? "anonymous"}
          active={active}
          conversationId={
            canvasRoute || isTempConvId(routeConversationId) ? undefined : routeConversationId
          }
          canvasRoute={canvasRoute}
          canvasConversationId={canvasRoute ? routeConversationId : undefined}
          location={location}
          linkSearch={resourceSearch(route, location.pathname, location.search)}
          navigate={navigate}
          inSettings={inSettings}
          settingsReturnLocation={settingsReturnLocation}
        />
      </NavigationContext.Provider>
    </SidebarDockDragContext.Provider>
  );
}

function WorkbenchShellBody({
  accountId,
  active,
  conversationId,
  canvasRoute,
  canvasConversationId,
  location,
  linkSearch,
  navigate,
  inSettings,
  settingsReturnLocation,
}: {
  accountId: string;
  active: boolean;
  conversationId?: string;
  canvasRoute: boolean;
  canvasConversationId?: string;
  location: ReturnType<typeof useLocation>;
  linkSearch: string;
  navigate: ReturnType<typeof useNavigate>;
  inSettings: boolean;
  settingsReturnLocation: ReturnType<typeof useLocation> | null;
}) {
  const queryClient = useQueryClient();
  const home = useRebasePath()("/");
  const workbenchRoute = new URLSearchParams(linkSearch).get("view") === "workbench";
  const openSidebar = new URLSearchParams(location.search).get("sidebar") === "open";
  const landingRoute =
    active &&
    !openSidebar &&
    !inSettings &&
    !workbenchRoute &&
    location.pathname.replace(/\/$/, "") === home.replace(/\/$/, "");
  const landingWorkspace = useRef<{ hostId: string; root: string } | null>(null);
  const serverInfo = useServerInfo();
  const canvasEnabled = isFeatureEnabled(serverInfo, "canvas");
  const dockContainer = useRef<HTMLDivElement>(null);
  const [dockSize, setDockSize] = useState<DockViewport>();
  const sizeRef = useRef<DockViewport | undefined>(undefined);
  const onViewportChange = useCallback((size: DockViewport) => {
    if (sizeRef.current?.width === size.width && sizeRef.current.height === size.height) return;
    sizeRef.current = size;
    setDockSize(size);
  }, []);
  const mobileViewport = useIsMobileViewport();
  const mobileSettings = mobileViewport && inSettings;
  const [nestedSettings, setNestedSettings] = useState<NestedSettingsPage | null>(null);
  const nativeAvailable = useNativeAvailable();
  const nativeNavigation = useNativeActive("navigation");
  const [webControls, setWebControls] = useState<"sidebar" | "tools" | "popover" | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => !isMobileViewport());
  useLayoutEffect(() => {
    if (nativeNavigation) {
      setSidebarOpen(false);
      setWebControls(null);
    }
  }, [nativeNavigation]);
  useLayoutEffect(() => {
    if (!nativeAvailable || !active || (webControls === "sidebar" && !sidebarOpen))
      setWebControls(null);
  }, [nativeAvailable, active, webControls, sidebarOpen]);
  useEffect(() => {
    if (!active || !openSidebar) return;
    if (nativeAvailable) setWebControls("sidebar");
    setSidebarOpen(true);
    const params = new URLSearchParams(location.search);
    params.delete("sidebar");
    navigate(
      { pathname: location.pathname, search: params.toString(), hash: location.hash },
      { replace: true, state: location.state, preventScrollReset: true },
    );
  }, [active, openSidebar, location, navigate, nativeAvailable]);
  const [sidebarDragProgress, setSidebarDragProgress] = useState<number | null>(null);
  const handleSidebarDrag = useCallback<Parameters<typeof onNativeSidebarDrag>[0]>(
    (phase, progress) => {
      if (nativeNavigation) return;
      if (phase === "open" || phase === "close") {
        setSidebarDragProgress(null);
        setSidebarOpen(phase === "open");
      } else if (isMobileViewport()) setSidebarDragProgress(progress);
    },
    [nativeNavigation],
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [headerSource, setHeaderSource] = useState<DockView>();
  const [paletteSource, setPaletteSource] = useState<DockView>();
  const [sessionsOnly, setSessionsOnly] = useState(false);
  const [closedEntries, setClosedEntries] = useState<
    { view: DockView; paneId?: string; index?: number; owner: string | null; scope: string }[]
  >([]);
  const closedViews = useMemo(() => closedEntries.map((entry) => entry.view), [closedEntries]);
  const pendingUndoOwners = useRef(new Map<() => void, string>());
  useEffect(() => {
    // useDockLayout acquired committed Undo owners in its layout effect.
    for (const [release, id] of pendingUndoOwners.current) {
      if (!closedViews.some((view) => view.id === id)) continue;
      release();
      pendingUndoOwners.current.delete(release);
    }
  }, [closedViews]);
  useEffect(
    () => () => {
      for (const release of pendingUndoOwners.current.keys()) release();
      pendingUndoOwners.current.clear();
    },
    [],
  );
  useEffect(() => {
    const release = conversationRegistry.setWorkProtection((id) => {
      const state = useChatStore.getState();
      const composer = state.sideChatComposers[id];
      return (
        state.queuedMessages.some((item) => item.conversationId === id) ||
        !!state.sideChatDrafts[id]?.length ||
        !!(composer && (composer.text.length || composer.files.length))
      );
    });
    const unsubscribe = useChatStore.subscribe(() => conversationRegistry.trimCleanHistory());
    return () => {
      unsubscribe();
      release();
    };
  }, []);
  const [locationRequest, setLocationRequest] = useState<{
    select: (workspace: WorkbenchWorkspace) => void;
    cancel: () => void;
  } | null>(null);
  const guards = useRef(new Map<string, Set<FileNavigationGuard>>());
  const [explorerSearch, setExplorerSearch] = useState<{
    viewId: string;
    request: ExplorerContentSearchRequest;
  }>();
  const [lastConversation, setLastConversation] = useState(conversationId);
  const closeGuard = useCallback(async (view: DockView) => {
    for (const guard of guards.current.get(view.id) ?? []) {
      // Dirty-file decisions run sequentially so dialogs never overlap.
      // eslint-disable-next-line no-await-in-loop
      const allowed = await new Promise<boolean>((resolve) => {
        guard(
          "",
          undefined,
          () => resolve(true),
          () => resolve(false),
        );
      });
      if (!allowed) return false;
    }
    return true;
  }, []);
  const canSuspendView = useCallback((view: DockView) => {
    if (!canSuspendDockView(view) || guards.current.get(view.id)?.size) return false;
    const surface = [...document.querySelectorAll<HTMLElement>("[data-workbench-view]")].find(
      (element) => element.dataset.workbenchView === view.id,
    );
    return !surface?.querySelector('[data-view-retain="true"]');
  }, []);
  const scope = {
    accountId,
    serverId: getTriuneServerIdentity() || window.location.origin,
    clientId: "browser",
  };
  const [migrationSource] = useState(() => {
    try {
      return !localStorage.getItem(dockStorageKey(scope)) ? conversationId : undefined;
    } catch {
      return undefined;
    }
  });
  const dock = useDockLayout({
    scope,
    initialLayout: createDockLayout(conversationId ? [conversationView(conversationId)] : []),
    onBeforeClose: closeGuard,
    undoViews: closedViews,
  });
  const lastClosed = closedEntries.findLast(
    (entry) => entry.scope === dock.scopeKey && entry.owner === dock.layoutOwner,
  );
  useEffect(() => {
    // Pane IDs can be reused after a split collapses. Forget a vanished destination.
    const vanished = (entry: (typeof closedEntries)[number]) =>
      entry.scope === dock.scopeKey &&
      entry.owner === dock.layoutOwner &&
      !!entry.paneId &&
      !dock.layout.panes.some((pane) => pane.id === entry.paneId);
    if (closedEntries.some(vanished))
      setClosedEntries((entries) =>
        entries.map((entry) =>
          vanished(entry) ? { ...entry, paneId: undefined, index: undefined } : entry,
        ),
      );
  }, [closedEntries, dock.scopeKey, dock.layoutOwner, dock.layout.panes]);
  const dockRef = useRef(dock);
  dockRef.current = dock;
  const openCommandPalette = useCallback((viewId?: string) => {
    setSessionsOnly(false);
    setPaletteSource(dockRef.current.layout.views.find((view) => view.id === viewId));
    setPaletteOpen(true);
  }, []);
  const openedFileLink = useRef<{ href: string; key: string } | null>(null);
  const fileLinkSettingsReturn = useRef<string | null>(null);
  const closeSettings = useCallback(() => {
    if (isMobileViewport()) setSidebarOpen(false);
    if (settingsReturnLocation) {
      const { pathname, search, hash, state } = settingsReturnLocation;
      const returnHref = pathname + search + hash;
      if (openedFileLink.current?.href === returnHref) fileLinkSettingsReturn.current = returnHref;
      navigate(
        { pathname, search, hash },
        { replace: true, state: { ...state, resumeLanding: settingsReturnLocation.key } },
      );
    } else {
      navigate(dockRef.current.layout.views.length ? "/?view=workbench" : "/", { replace: true });
    }
  }, [navigate, settingsReturnLocation]);
  usePanelEscapeClose(active && inSettings, (event) => {
    if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    closeSettings();
  });
  const attachmentOpenGeneration = useRef(0);
  const attachmentOpenScope = useRef({ key: dock.scopeKey, owner: dock.layoutOwner });
  if (
    attachmentOpenScope.current.key !== dock.scopeKey ||
    attachmentOpenScope.current.owner !== dock.layoutOwner
  ) {
    attachmentOpenScope.current = { key: dock.scopeKey, owner: dock.layoutOwner };
    attachmentOpenGeneration.current++;
  }

  const focusedPane = dock.layout.panes.find((pane) => pane.id === dock.layout.focusedPaneId);
  const focusedView = dock.layout.views.find((view) => view.id === focusedPane?.selectedViewId);
  const focusedChatId =
    focusedView?.kind === "conversation" && typeof focusedView.resource.conversationId === "string"
      ? focusedView.resource.conversationId
      : undefined;
  const rememberedChat = dock.layout.views.find(
    (view) => view.kind === "conversation" && view.resource.conversationId === lastConversation,
  );
  const focusedConversationId =
    focusedChatId ?? (rememberedChat ? lastConversation : (dock.activeConversationId ?? undefined));
  const { conversationId: resourceConversationId } = focusedResourceTarget(focusedView);
  useEffect(() => {
    setExplorerSearch((search) => (search?.viewId === focusedView?.id ? search : undefined));
  }, [focusedView?.id]);
  const invocationView = paletteOpen ? paletteSource : (headerSource ?? focusedView);
  const paletteOwner = focusedResourceTarget(invocationView);
  const selectedFolder = usePanelFolder(
    paletteOwner.folderOwner,
    paletteOwner.workspace?.root ?? null,
    invocationView?.id,
  );
  const paletteFileTarget = useMemo(
    () =>
      paletteOwner.workspace || paletteOwner.conversationId
        ? {
            workspace: paletteOwner.workspace,
            conversationId: paletteOwner.conversationId,
            folder: selectedFolder,
          }
        : undefined,
    [paletteOwner.workspace, paletteOwner.conversationId, selectedFolder],
  );
  const embedded = useIsEmbedded();
  const focusedCommands = useFocusedViewCommands(focusedView?.id);
  const { data: conversations } = useLoadedConversations();
  const loadedConversations = useMemo(
    () => conversations?.pages.flatMap((page) => page.data) ?? [],
    [conversations],
  );
  const titles = useMemo(
    () =>
      new Map(
        conversations?.pages.flatMap((page) =>
          page.data.map((row) => [row.id, conversationDisplayLabel(row)] as const),
        ),
      ),
    [conversations],
  );
  const titlesRef = useRef(titles);
  titlesRef.current = titles;
  const { updateConversationTitles } = dock;
  const syncSnapshotTitle = useCallback(
    (id: string, title: string) => {
      if (!titlesRef.current.has(id)) updateConversationTitles(new Map([[id, title]]), true);
    },
    [updateConversationTitles],
  );
  useEffect(() => {
    try {
      updateConversationTitles(titles);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update chat title");
    }
  }, [dock.retainedViews, updateConversationTitles, titles]);
  const lastConversationRef = useRef(lastConversation);
  lastConversationRef.current = lastConversation;

  useEffect(() => {
    for (const view of dock.retainedViews) {
      if (view.kind === "shells") {
        const workspace = viewWorkspace(view);
        const source = activitySource(
          view.resource,
          workspace,
          typeof view.resource.conversationId === "string"
            ? view.resource.conversationId
            : undefined,
          true,
        );
        void dock.updateView(view.id, {
          kind: "activity",
          title: "Orchestration",
          resource: JSON.parse(JSON.stringify({ ...view.resource, source })) as Record<
            string,
            unknown
          >,
        });
      } else if (view.kind === "activity" && view.title === "Activity") {
        void dock.updateView(view.id, { title: "Orchestration" });
      } else if (view.kind === "agent-terminal" && view.title === "Agent terminal") {
        void dock.updateView(view.id, { title: "Agent CLI" });
      }
    }
  }, [dock]);
  const showDock =
    active &&
    !inSettings &&
    (canvasRoute
      ? canvasEnabled
      : !!conversationId || workbenchRoute || (landingRoute && !!dock.draft));
  const showDockRef = useRef(showDock);
  showDockRef.current = showDock;
  const activeRef = useRef(active);
  activeRef.current = active;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!migrationSource) return;
    const migrationScope = dockRef.current.scopeKey;
    let cancelled = false;
    const migrate = async () => {
      let workspace: WorkbenchWorkspace | undefined;
      try {
        workspace = await resolveChatWorkspace(migrationSource);
      } catch (error) {
        if (!(error instanceof ApiError && [403, 404, 405, 501].includes(error.status)))
          throw error;
      }
      if (cancelled || dockRef.current.scopeKey !== migrationScope) return;
      const sessionState = readSessionWorkspaceState(migrationSource);
      const workspaceState = workspace
        ? readSessionWorkspaceState(`workbench:${workspace.id}`)
        : {};
      const migrated = legacyWorkspaceViews(
        migrationSource,
        sessionState,
        workspace,
        workspaceState,
      );
      if (!migrated.length) return;
      dockRef.current.restoreConversationViews(migrationSource, migrated, { edge: "right" });
    };
    void migrate().catch((error) => {
      if (!cancelled)
        toast.error(
          `Could not restore previous views: ${error instanceof Error ? error.message : String(error)}`,
        );
    });
    return () => {
      cancelled = true;
    };
  }, [migrationSource]);
  const href = location.pathname + location.search + location.hash;
  const composerFocus = useSessionComposerFocus({
    scopeKey: dock.scopeKey,
    active,
    href,
    focusedViewId: focusedView?.id,
  });
  const {
    begin: beginComposerFocus,
    accept: acceptComposerFocus,
    acceptConversation: acceptConversationFocus,
    reject: rejectComposerFocus,
    hasPending: hasPendingComposerFocus,
    cancel: cancelComposerFocus,
  } = composerFocus;
  const skipLayoutForRoute = useRef<string | null>(null);
  const routeConversationRef = useRef(conversationId);
  routeConversationRef.current = conversationId;
  const focusConversationPane = useCallback((id: string) => {
    const current = dockRef.current;
    const view = conversationView(id, titlesRef.current.get(id));
    current.setLayout((layout) =>
      layout.views.some((item) => item.id === view.id)
        ? selectDockView(layout, view.id)
        : addDockView(
            layout,
            view,
            fitPlacement(
              layout,
              sizeRef.current,
              conversationPlacement(layout, current.pinnedViewIds, lastConversationRef.current),
            ),
          ),
    );
    setLastConversation(id);
  }, []);
  const openConversation = useCallback(
    (id: string, options?: OpenConversationOptions) => {
      const current = dockRef.current;
      const sourcePane = options?.sourceViewId
        ? dockPaneForView(current.layout, options.sourceViewId)
        : undefined;
      if (options?.sourceViewId && !sourcePane) return;
      const focusTicket =
        options?.focusComposer === false
          ? null
          : beginComposerFocus(id, options?.focusComposer === "side-chat");
      const mode = options?.mode ?? (options?.beside ? "beside" : "layout");
      if (mode !== "layout") {
        const paneId = sourcePane?.id ?? current.layout.focusedPaneId ?? undefined;
        const placement: DockPlacement =
          mode === "preferred"
            ? filePlacement(
                current.layout,
                paneId,
                readFileOpening(),
                current.pinnedViewIds,
                "conversation",
              )
            : { paneId, edge: mode === "beside" ? "right" : undefined };
        current.addView(
          conversationView(id, titlesRef.current.get(id), options?.title),
          fitPlacement(current.layout, sizeRef.current, placement, mode === "beside"),
        );
        setLastConversation(id);
        acceptComposerFocus(focusTicket);
        if (options?.messageId) {
          skipLayoutForRoute.current = id;
          navigate(`/c/${encodeURIComponent(id)}?message=${encodeURIComponent(options.messageId)}`);
        } else if (!showDockRef.current) navigate("/?view=workbench");
        if (isMobileViewport()) setSidebarOpen(false);
        return;
      }
      if (id === routeConversationRef.current && !options?.messageId) {
        try {
          if (!current.navigateConversation(id)) {
            rejectComposerFocus(focusTicket);
            return;
          }
          focusConversationPane(id);
          acceptComposerFocus(focusTicket);
        } catch (error) {
          rejectComposerFocus(focusTicket);
          toast.error(error instanceof Error ? error.message : "Could not restore layout");
        }
        return;
      }
      navigate(
        `/c/${encodeURIComponent(id)}${options?.messageId ? `?message=${encodeURIComponent(options.messageId)}` : ""}`,
      );
    },
    [navigate, beginComposerFocus, acceptComposerFocus, rejectComposerFocus, focusConversationPane],
  );
  const openConversationAt = useCallback(
    (
      id: string,
      placement: DockPlacement,
      sessionTitle = titlesRef.current.get(id),
      label?: string,
    ) => {
      const ticket = beginComposerFocus(id);
      dockRef.current.addView(conversationView(id, sessionTitle, label), placement);
      setLastConversation(id);
      acceptComposerFocus(ticket);
      if (isMobileViewport()) setSidebarOpen(false);
    },
    [beginComposerFocus, acceptComposerFocus],
  );
  const resumeCancelledDraft = useRef(false);
  const acceptConversation = useCallback(
    (id: string) => {
      const current = dockRef.current;
      const editors = current.draft?.layout.views.filter((view) => guards.current.has(view.id));
      if (!editors?.length) return current.navigateConversation(id);
      return (async () => {
        for (const editor of editors) {
          // eslint-disable-next-line no-await-in-loop
          const allowed = await closeGuard(editor);
          if (current.layoutOwner !== dockRef.current.layoutOwner) return false;
          if (!allowed) {
            resumeCancelledDraft.current = true;
            return false;
          }
        }
        return current.navigateConversation(id);
      })();
    },
    [closeGuard],
  );
  const hasLinkedMessage = new URLSearchParams(linkSearch).has(MESSAGE_QUERY_PARAM);
  const onConversationAccepted = useCallback(
    (id: string) => {
      const latest = dockRef.current;
      if (
        !hasPendingComposerFocus(id) &&
        !hasLinkedMessage &&
        latest.activeConversationId === id &&
        latest.hasChatLayout &&
        latest.layout.views.length
      )
        return;
      focusConversationPane(id);
      acceptConversationFocus(id);
    },
    [acceptConversationFocus, focusConversationPane, hasLinkedMessage, hasPendingComposerFocus],
  );
  const onRouteError = useCallback(
    (error: unknown) =>
      toast.error(error instanceof Error ? error.message : "Could not restore layout"),
    [],
  );
  const startupPending = useStartupConversation({
    active,
    href,
    entryKey: location.key,
    ownerId: dock.activeConversationId,
    navigate,
    onError: onRouteError,
  });
  const landingEntry = useRef<string | null>(null);
  const previousLanding = useRef<typeof location | null>(null);
  const { openDraft } = dock;
  useLayoutEffect(() => {
    if (!landingRoute) {
      landingEntry.current = null;
      return;
    }
    if (startupPending || landingEntry.current === location.key) return;
    const previous = previousLanding.current;
    const resume =
      resumeCancelledDraft.current ||
      previous?.key === location.key ||
      (location.state?.resumeLanding === previous?.key && !!previous);
    resumeCancelledDraft.current = false;
    previousLanding.current = location;
    landingEntry.current = location.key;
    void openDraft(draftView(), resume, () => landingEntry.current === location.key).catch(
      onRouteError,
    );
  }, [landingRoute, startupPending, location, openDraft, onRouteError]);
  const acceptedHref = useAcceptedConversationRoute({
    // Keep the accepted route so returning from Settings doesn't reselect its chat tab.
    active: active && !inSettings,
    conversationId,
    href,
    scopeKey: dock.scopeKey,
    skip: skipLayoutForRoute,
    accept: acceptConversation,
    onAccepted: onConversationAccepted,
    navigate,
    onError: onRouteError,
    onRejected: cancelComposerFocus,
  });
  useEffect(() => {
    if (!showDock || !focusedChatId) return;
    setLastConversation(focusedChatId);
    void useChatStore.getState().switchTo(focusedChatId);
  }, [showDock, focusedChatId]);
  const ensureVisible = useCallback(() => {
    if (!activeRef.current) return;
    if (!showDockRef.current) navigate("/?view=workbench");
    if (isMobileViewport()) setSidebarOpen(false);
  }, [navigate]);
  const canvasChatPlacement = useCallback(
    (layout: DockLayout, paneId: string | undefined, pinnedViewIds: readonly string[]) => {
      const width = dockContainer.current?.getBoundingClientRect().width || 0;
      const compact = width ? width <= COMPACT_DOCK_WIDTH : isMobileViewport();
      const pinnedResources = pinnedViewIds.filter(
        (id) => !layout.views.some((view) => view.id === id && view.kind === "conversation"),
      );
      return filePlacement(
        layout,
        paneId,
        compact ? "same" : "beside",
        pinnedResources,
        "conversation",
      );
    },
    [],
  );
  const admittedCanvasRoute = useRef<string | null>(null);
  useEffect(() => {
    if (!active || !canvasRoute || !canvasEnabled) return;
    const entry = JSON.stringify([location.key, href]);
    if (admittedCanvasRoute.current === entry) return;
    admittedCanvasRoute.current = entry;
    const canvasId = new URLSearchParams(location.search).get(CANVAS_QUERY_PARAM) || undefined;
    const viewId = randomUUID();
    const current = dockRef.current;
    current.setLayout((layout) => {
      const withCanvas = openCanvasTab(layout, viewId, {}, canvasId);
      if (!canvasConversationId || isTempConvId(canvasConversationId)) return withCanvas;
      return addDockView(
        withCanvas,
        conversationView(canvasConversationId, titlesRef.current.get(canvasConversationId)),
        canvasChatPlacement(
          withCanvas,
          withCanvas.focusedPaneId ?? undefined,
          current.pinnedViewIds,
        ),
      );
    });
    navigate("/?view=workbench", { replace: true });
    if (isMobileViewport()) setSidebarOpen(false);
  }, [
    active,
    canvasRoute,
    canvasEnabled,
    canvasConversationId,
    canvasChatPlacement,
    href,
    location.key,
    location.search,
    navigate,
  ]);
  const openCanvasSession = useCallback(
    (viewId: string, id: string) => {
      const current = dockRef.current;
      const origin = dockPaneForView(current.layout, viewId);
      if (!origin) return;
      openConversationAt(id, canvasChatPlacement(current.layout, origin.id, current.pinnedViewIds));
    },
    [canvasChatPlacement, openConversationAt],
  );
  const openPaneOverride = useRef<PaneOpenRequest | undefined>(undefined);
  const [openMenuPaneId, setOpenMenuPaneId] = useState<string | null>(null);
  const [emptyViewMenuOpen, setEmptyViewMenuOpen] = useState(false);
  useEffect(() => {
    setOpenMenuPaneId(null);
    setEmptyViewMenuOpen(false);
    setLocationRequest(null);
    setHeaderSource(undefined);
    setPaletteSource(undefined);
  }, [dock.scopeKey, dock.layoutOwner, active]);
  const createPaneChat = useCallback(
    (placement: DockPlacement = {}, projectName?: string) => {
      dockRef.current.addView(draftView(projectName), placement);
      ensureVisible();
    },
    [ensureVisible],
  );
  const newChat = useCallback(() => {
    const target = openPaneOverride.current;
    if (target) {
      createPaneChat({ paneId: target.paneId });
      target.onComplete?.(true);
    } else navigate("/");
  }, [createPaneChat, navigate]);
  const fileOpenGeneration = useRef(0);
  const openView = useCallback(
    (
      request: OpenWorkbenchView,
      options?: {
        beside?: boolean;
        fileOpening?: FileOpeningMode;
        paneId?: string;
        originPaneId?: string;
        previewTab?: true;
      },
    ) => {
      const { paneId: requestedPane, onComplete } = openPaneOverride.current ?? {};
      if (request.kind === "canvas") {
        if (!canvasEnabled || !activeRef.current) return;
        const current = dockRef.current;
        const origin = request.sourceViewId
          ? dockPaneForView(current.layout, request.sourceViewId)
          : undefined;
        if (request.sourceViewId && !origin) return;
        const paneId = options?.paneId ?? requestedPane ?? options?.originPaneId ?? origin?.id;
        const viewId = randomUUID();
        current.setLayout((layout) =>
          openCanvasTab(
            layout,
            viewId,
            fitPlacement(
              layout,
              sizeRef.current,
              { paneId, edge: options?.beside ? "right" : undefined },
              true,
            ),
          ),
        );
        ensureVisible();
        onComplete?.(true);
        return;
      }
      if (request.kind === "conversation" && request.conversationId) {
        const current = dockRef.current;
        const origin = request.sourceViewId
          ? dockPaneForView(current.layout, request.sourceViewId)
          : undefined;
        if (request.sourceViewId && !origin) return;
        const paneId = options?.paneId ?? requestedPane;
        const placement = paneId
          ? { paneId }
          : filePlacement(
              current.layout,
              origin?.id || options?.originPaneId,
              options?.beside === undefined ? readFileOpening() : options.beside ? "split" : "same",
              current.pinnedViewIds,
              "conversation",
            );
        openConversationAt(
          request.conversationId,
          fitPlacement(current.layout, sizeRef.current, placement, options?.beside === true),
          undefined,
          request.title,
        );
        return;
      }
      if (
        request.shellResource &&
        (!request.shellResource.source ||
          !(request.shellResource.resource_id ?? request.shellResource.id))
      ) {
        toast.error("This shell has no recorded resource identity");
        return;
      }
      const fileComparison = (request.fileOptions as ResourceOpenFileOptions | undefined)
        ?.comparison;
      const answerRequest = request.kind === "files" && !!request.capturedTurnId;
      const captured = {
        ...request,
        ...(request.kind === "preview" &&
        request.fileOptions?.comparisonScope === "changes" &&
        fileComparison?.source === "last-turn" &&
        fileComparison.turnId &&
        fileComparison.turnId !== "current" &&
        fileComparison.sourceChatId === request.conversationId
          ? { capturedTurnId: fileComparison.turnId }
          : {}),
        ...(request.kind === "changes" || (request.kind === "files" && request.capturedTurnId)
          ? { kind: "files" as const, title: "Finder", changesOnly: true }
          : {}),
        conversationId:
          request.conversationId ??
          (request.kind === "activity" && request.source?.kind === "chat"
            ? request.source.conversationId
            : undefined),
        ...(request.focusAgentId || request.focusShellId || request.kind === "changes"
          ? { linkRequestId: randomUUID() }
          : {}),
        ...(request.shellResource
          ? {
              terminalOwner: "conversation" as const,
              terminalId: `${request.shellResource.source}:${request.shellResource.resource_id ?? request.shellResource.id}`,
              shellResource: {
                source: request.shellResource.source,
                resource_id: request.shellResource.resource_id ?? request.shellResource.id,
              },
            }
          : {}),
      };
      const overridePane = options?.paneId ?? requestedPane;
      const eligible = previewTabKinds.has(captured.kind);
      const temporary =
        eligible && options?.previewTab && !overridePane && options?.beside === undefined;
      const generation = eligible ? ++fileOpenGeneration.current : undefined;
      const capturedScope = dockRef.current.scopeKey;
      const capturedOwner = dockRef.current.layoutOwner;
      const mode = options?.fileOpening ?? (options?.beside === true ? "split" : readFileOpening());
      const layout = dockRef.current.layout;
      const origin = previewPlacement(
        layout,
        {
          sourceViewId: captured.sourceViewId,
          conversationId: captured.kind === "preview" ? captured.conversationId : undefined,
        },
        "same",
      );
      const targetPane = overridePane ?? options?.originPaneId ?? origin.paneId;
      const needsFiles =
        captured.terminalOwner !== "conversation" &&
        ["files", "preview", "changes", "terminal", "shells", "pr"].includes(captured.kind);
      const stillCurrent = () => {
        const current = dockRef.current;
        return (
          mounted.current &&
          activeRef.current &&
          current.scopeKey === capturedScope &&
          current.layoutOwner === capturedOwner &&
          (!temporary || fileOpenGeneration.current === generation) &&
          (!targetPane || current.layout.panes.some((pane) => pane.id === targetPane)) &&
          (!captured.sourceViewId ||
            current.layout.views.some((view) => view.id === captured.sourceViewId))
        );
      };
      const add = ({ contentSearch, ...resource }: OpenWorkbenchView) => {
        const current = dockRef.current;
        if (!stillCurrent()) return;
        if (resource.kind === "files" && resource.capturedTurnId && resource.conversationId) {
          const existing = current.layout.views.find(
            (view) =>
              view.kind === "files" &&
              view.resource.conversationId === resource.conversationId &&
              view.resource.capturedTurnId === resource.capturedTurnId,
          );
          if (existing) {
            current.focusView(existing.id);
            ensureVisible();
            return;
          }
        }
        let placement =
          overridePane || options?.beside === false
            ? { paneId: targetPane }
            : filePlacement(
                current.layout,
                targetPane,
                mode,
                current.pinnedViewIds,
                resource.kind === "preview" ? undefined : resource.kind,
              );
        placement = fitPlacement(
          current.layout,
          sizeRef.current,
          placement,
          options?.beside === true || options?.fileOpening === "beside" || mode === "split",
        );
        if (temporary && placement.edge && resource.sourceViewId) {
          // A split preference chooses the first destination. Subsequent browsing reuses it.
          const previous = current.layout.views.find(
            (view) => view.temporary && view.resource.sourceViewId === resource.sourceViewId,
          );
          if (previous) placement = { paneId: dockPaneForView(current.layout, previous.id)?.id };
        }
        const destination =
          !placement.edge && current.layout.panes.find((pane) => pane.id === placement.paneId);
        const requestExplorerSearch = (viewId: string) => {
          if (!contentSearch) return;
          const { scope: searchScope, ...searchRequest } = contentSearch;
          const owner = panelFolderKey(resource.workspace?.id ?? resource.conversationId, viewId);
          if (owner && searchScope !== undefined)
            setPanelSearchFolder(owner, searchScope, resource.workspace?.root);
          setExplorerSearch({ viewId, request: { ...searchRequest, token: randomUUID() } });
        };
        const inheritOpeningState = (viewId: string) => {
          if (answerRequest) return;
          if (!resource.sourceViewId || (!resource.workspace && resource.kind !== "preview"))
            return;
          inheritResourceViewState(
            resource.sourceViewId,
            viewId,
            resource.workspace?.id,
            resource.fileOptions?.comparisonScope ?? "files",
            resource.conversationId,
            (resource.fileOptions as ResourceOpenFileOptions | undefined)?.comparison,
          );
        };
        if (resource.kind === "preview") {
          const matches = current.layout.views.filter((view) => matchesOpenFile(view, resource));
          const existing =
            matches.find((view) => dockPaneForView(current.layout, view.id)?.id === targetPane) ??
            matches[0];
          if (existing) {
            const focus = () => {
              if (!stillCurrent()) return;
              if (!temporary && existing.temporary) dockRef.current.keepView(existing.id);
              dockRef.current.focusView(existing.id);
              ensureVisible();
            };
            const fileOptions = resource.fileOptions as ResourceOpenFileOptions | undefined;
            if (
              fileOptions?.line ||
              fileOptions?.pdfDestination ||
              resource.commentId ||
              resource.initialDiff !== undefined
            ) {
              // Apply explicit destinations without replacing the mounted document or its source.
              void current
                .updateView(
                  existing.id,
                  {
                    resource: JSON.parse(
                      JSON.stringify({
                        ...existing.resource,
                        commentId: resource.commentId,
                        initialDiff: resource.initialDiff,
                        fileOptions: {
                          ...(existing.resource.fileOptions as ResourceOpenFileOptions | undefined),
                          line: fileOptions?.line,
                          column: fileOptions?.column,
                          endLine: fileOptions?.endLine,
                          pdfDestination: fileOptions?.pdfDestination,
                          ...(fileOptions?.comparisonScope
                            ? {
                                comparisonScope: fileOptions.comparisonScope,
                                comparison: fileOptions.comparison,
                              }
                            : {}),
                        },
                        linkRequestId: resource.linkRequestId ?? randomUUID(),
                      }),
                    ),
                  },
                  existing,
                )
                .then((accepted) => {
                  if (!accepted || !stillCurrent()) return;
                  if (fileOptions?.comparisonScope) inheritOpeningState(existing.id);
                  focus();
                });
            } else focus();
            return;
          }
        }
        if (contentSearch) {
          const candidates = current.layout.views.filter(
            (view) =>
              view.kind === "files" &&
              !view.resource.capturedTurnId &&
              viewWorkspace(view)?.id === resource.workspace?.id &&
              view.resource.conversationId === resource.conversationId,
          );
          const existing =
            candidates.find((view) => view.id === resource.sourceViewId) ??
            candidates.find((view) => destination && view.id === destination.selectedViewId) ??
            candidates.find((view) => destination && destination.viewIds.includes(view.id));
          if (existing) {
            requestExplorerSearch(existing.id);
            current.focusView(existing.id);
            ensureVisible();
            return;
          }
        }
        if (resource.kind !== "preview" && (resource.kind !== "files" || !overridePane)) {
          const matches = current.layout.views.filter(
            (view) =>
              view.kind === resource.kind &&
              !(resource.kind === "files" && resource.capturedTurnId) &&
              view.resource.capturedTurnId === resource.capturedTurnId &&
              (resource.kind !== "files" ||
                !!view.resource.changesOnly === !!captured.changesOnly) &&
              view.resource.conversationId === resource.conversationId &&
              JSON.stringify(view.resource.source) === JSON.stringify(resource.source) &&
              (viewWorkspace(view)?.id ?? view.resource.workspaceId) ===
                (resource.workspace?.id ?? resource.workspaceId) &&
              view.resource.path === resource.path &&
              view.resource.terminalId === resource.terminalId,
          );
          const existing = matches.find(
            (view) => destination && destination.viewIds.includes(view.id),
          );
          if (existing) {
            const focus = () => {
              if (!stillCurrent()) return;
              dockRef.current.focusView(existing.id);
              ensureVisible();
              onComplete?.(true);
            };
            if (
              resource.focusAgentId ||
              resource.focusShellId ||
              (resource.kind === "files" && resource.linkRequestId)
            ) {
              void dockRef.current
                .updateView(existing.id, {
                  resource: JSON.parse(
                    JSON.stringify(
                      resource.focusAgentId || resource.focusShellId
                        ? {
                            ...existing.resource,
                            focusAgentId: resource.focusAgentId,
                            focusShellId: resource.focusShellId,
                            linkRequestId: resource.linkRequestId,
                          }
                        : resource,
                    ),
                  ) as Record<string, unknown>,
                })
                .then((allowed) => {
                  if (allowed) focus();
                });
            } else focus();
            return;
          }
        }
        const id = randomUUID();
        requestExplorerSearch(id);
        if (!resource.attachment && !resource.originalAttachment) inheritOpeningState(id);
        if (
          resource.workspace &&
          resource.path &&
          ["files", "changes", "pr"].includes(resource.kind)
        )
          setPanelFolder(panelFolderKey(resource.workspace.id, id)!, resource.path);
        const title =
          resource.title ||
          (resource.kind === "preview"
            ? resource.path?.split("/").at(-1)
            : VIEW_TYPES.find((entry) => entry.kind === resource.kind)?.label) ||
          "View";
        dockRef.current.addView(
          {
            id,
            kind: resource.kind,
            title,
            ...(temporary ? { temporary: true } : {}),
            resource: JSON.parse(JSON.stringify(resource)) as Record<string, unknown>,
          },
          placement,
        );
        ensureVisible();
        onComplete?.(true);
      };
      const resolve = async (selected?: WorkbenchWorkspace) => {
        if (!stillCurrent()) return;
        if (
          answerRequest ||
          captured.attachment ||
          captured.unavailableReason ||
          captured.legacySessionResource
        ) {
          add(captured);
          return;
        }
        let workspace = selected ?? captured.workspace;
        const draftTarget = landingWorkspace.current;
        if (
          needsFiles &&
          !workspace &&
          !captured.conversationId &&
          draftTarget &&
          dockRef.current.draft
        ) {
          workspace = await openHostWorkspace(draftTarget.hostId, draftTarget.root);
        }
        if (needsFiles && !workspace && captured.conversationId) {
          try {
            workspace = await resolveChatWorkspace(captured.conversationId);
          } catch (error) {
            if (
              error instanceof ApiError &&
              [403, 404, 405, 501].includes(error.status) &&
              captured.kind !== "terminal"
            ) {
              add({ ...captured, legacySessionResource: true });
              return;
            }
            throw error;
          }
        }
        if (!stillCurrent()) return;
        if (needsFiles && !workspace) {
          let chosen = false;
          setLocationRequest({
            select(chosenWorkspace) {
              chosen = true;
              launch(chosenWorkspace);
            },
            cancel() {
              if (!chosen) onComplete?.(false);
            },
          });
          return;
        }
        if (captured.kind === "terminal" && !captured.terminalId) {
          const info = await createTerminal(
            captured.conversationId ?? "",
            "shell",
            workspace,
            captured.path,
          );
          if (!mounted.current) return;
          await queryClient.cancelQueries({
            queryKey: ["workbench-terminals", workspace!.id],
            exact: true,
          });
          await queryClient.invalidateQueries({ queryKey: ["workbench-terminals", workspace!.id] });
          add({
            ...captured,
            workspace,
            terminalId: info.id,
            title: `${info.name} · ${info.session}`,
          });
        } else add({ ...captured, ...(workspace ? { workspace } : {}) });
      };
      const launch = (selected?: WorkbenchWorkspace) => {
        void resolve(selected).catch((error) => {
          onComplete?.(false);
          toast.error(error instanceof Error ? error.message : "Could not open view");
        });
      };
      launch();
    },
    [canvasEnabled, ensureVisible, openConversationAt, queryClient],
  );
  const fileLink = useMemo(
    () => parseWorkbenchFileLink(conversationId, linkSearch, location.hash),
    [conversationId, linkSearch, location.hash],
  );
  useEffect(() => {
    if (!active || acceptedHref !== href) return;
    const restoredFromSettings = fileLinkSettingsReturn.current === href;
    fileLinkSettingsReturn.current = null;
    if (!fileLink) {
      openedFileLink.current = null;
      return;
    }
    const key = `${location.key}:${href}`;
    if (restoredFromSettings) openedFileLink.current = { href, key };
    if (openedFileLink.current?.key === key) return;
    let cancelled = false;
    const request = { ...fileLink, linkRequestId: key };
    void resolveWorkbenchFileLink(request, queryClient)
      .then((resolved) => {
        if (cancelled) return;
        openedFileLink.current = { href, key };
        openView(resolved);
      })
      .catch((error) => {
        if (cancelled) return;
        openedFileLink.current = { href, key };
        openView({
          ...request,
          unavailableReason:
            error instanceof Error ? error.message : "The linked resource is unavailable.",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [active, acceptedHref, href, fileLink, location.key, openView, queryClient]);
  const openBrowser = useCallback(
    (id: string, sourceViewId?: string) =>
      openView({ kind: "browser", conversationId: id, sourceViewId }),
    [openView],
  );
  const openFocused = useCallback(
    (kind: WorkbenchViewKind) => {
      const current = dockRef.current.layout;
      const clicked = current.panes.find((pane) => pane.id === openPaneOverride.current?.paneId);
      const source = clicked
        ? current.views.find((view) => view.id === clicked.selectedViewId)
        : invocationView;
      const {
        workspace: selectedWorkspace,
        conversationId: selectedConversationId,
        folderOwner,
      } = focusedResourceTarget(source);
      openView({
        kind,
        sourceViewId: source?.id,
        source:
          kind === "activity"
            ? selectedConversationId
              ? { kind: "chat", conversationId: selectedConversationId }
              : selectedWorkspace?.host_id
                ? { kind: "host", hostId: selectedWorkspace.host_id, workspace: selectedWorkspace }
                : undefined
            : undefined,
        workspace: selectedWorkspace,
        conversationId: selectedConversationId,
        path: folderOwner
          ? (readPanelFolder(panelFolderKey(folderOwner, source?.id)) ?? undefined)
          : undefined,
      });
    },
    [openView, invocationView],
  );
  const toggleSidebar = useCallback(() => {
    if (nativeNavigation) setWebControls("sidebar");
    setSidebarOpen((value) => !value);
  }, [nativeNavigation]);
  const shortcutCallbacks = useRef({ openView, ensureVisible, queryClient });
  shortcutCallbacks.current = { openView, ensureVisible, queryClient };
  const [resourceShortcuts] = useState(() =>
    createWorkbenchResourceShortcuts({
      getLayout: () => dockRef.current.layout,
      getPinnedIds: () => dockRef.current.pinnedViewIds,
      getOwner: () => JSON.stringify([dockRef.current.scopeKey, dockRef.current.layoutOwner]),
      openView: (request, options) =>
        shortcutCallbacks.current.openView(request, { originPaneId: options?.paneId }),
      focusView: (id) => {
        dockRef.current.focusView(id);
        shortcutCallbacks.current.ensureVisible();
      },
      onTerminalCreated: async (workspace) => {
        const currentClient = shortcutCallbacks.current.queryClient;
        await currentClient.cancelQueries({
          queryKey: ["workbench-terminals", workspace.id],
          exact: true,
        });
        await Promise.all([
          currentClient.invalidateQueries({ queryKey: ["workbench-terminals", workspace.id] }),
          currentClient.invalidateQueries({
            queryKey: ["workbench-terminal-history", workspace.id],
          }),
        ]);
      },
    }),
  );
  useEffect(() => resourceShortcuts.remember(focusedView), [resourceShortcuts, focusedView]);
  const runResourceShortcut = useCallback(
    (action: "openFiles" | "openTerminal" | "newTerminal") => {
      void resourceShortcuts[action](invocationView?.id).catch((error) =>
        toast.error(error instanceof Error ? error.message : "Could not open workspace view"),
      );
    },
    [resourceShortcuts, invocationView?.id],
  );
  const searchFocusTicket = useRef<ReturnType<typeof beginComposerFocus> | null>(null);
  const navigateToOwner = useConversationOwnerNavigation({
    active,
    scopeKey: dock.scopeKey,
    ownerId: dock.activeConversationId,
    href,
    acceptedHref,
    selectOwner: async (id) => acceptConversation(id),
    navigate: (path) => {
      const match = path.match(/^\/c\/([^/?#]+)/);
      if (match) skipLayoutForRoute.current = decodeURIComponent(match[1]);
      navigate(path);
    },
    onSelected: (id) => {
      const current = dockRef.current;
      current.addView(
        conversationView(id, titlesRef.current.get(id)),
        fitPlacement(
          current.layout,
          sizeRef.current,
          conversationPlacement(current.layout, current.pinnedViewIds),
        ),
      );
      setLastConversation(id);
      ensureVisible();
      if (searchFocusTicket.current?.conversationId === id)
        acceptComposerFocus(searchFocusTicket.current);
    },
    onError: onRouteError,
  });
  const navigateSearch = useCallback(
    (
      path: string,
      complete: () => void,
      relevant: () => boolean = () => true,
      focusComposer = false,
    ) => {
      if (!relevant()) return;
      rejectComposerFocus(searchFocusTicket.current);
      const match = path.match(/^\/c\/([^/?#]+)/);
      const ticket =
        focusComposer && match ? beginComposerFocus(decodeURIComponent(match[1])) : null;
      searchFocusTicket.current = ticket;
      navigateToOwner(path, complete, relevant, () => rejectComposerFocus(ticket));
    },
    [navigateToOwner, beginComposerFocus, rejectComposerFocus],
  );
  const search = useContextSearchController({
    activeSessionId: focusedConversationId,
    sidebarOpen,
    setSidebarOpen,
    navigate: navigateSearch,
    onToggleLeftSidebar: toggleSidebar,
    onToggleRightSidebar: () => openFocused("files"),
    isMobile: isMobileViewport,
  });
  const contentSearchEnabled = isFeatureEnabled(serverInfo, "workspace_content_search");
  const findExplorer = useCallback(
    (replaceOpen = false) => {
      if (!contentSearchEnabled) return false;
      const element =
        document.activeElement?.closest<HTMLElement>("[data-workbench-view]") ??
        getFindContext()?.target?.closest<HTMLElement>("[data-workbench-view]");
      const view =
        dockRef.current.layout.views.find((item) => item.id === element?.dataset.workbenchView) ??
        focusedView;
      const target = focusedResourceTarget(view);
      openView({
        kind: "files",
        sourceViewId: view?.id,
        contentSearch: {
          replace: replaceOpen,
          autoFocus: true,
          scope: readPanelFolder(panelFolderKey(target.folderOwner, view?.id)) ?? undefined,
        },
        workspace: target.workspace,
        conversationId: target.conversationId,
      });
      return true;
    },
    [contentSearchEnabled, focusedView, openView],
  );
  const debug = useDebugMode();
  const openActions: WorkbenchOpenAction[] = [
    { id: "new-chat", label: "New chat", icon: MessageSquareIcon, run: newChat },
    {
      id: "open-changes",
      label: "Open Finder in changes mode",
      icon: FolderSearchIcon,
      run: () => openFocused("changes"),
    },
    ...VIEW_TYPES.filter(
      (entry) =>
        (entry.kind !== "browser" || supportsBrowser()) &&
        (entry.kind !== "logs" || debug) &&
        (entry.kind !== "canvas" || canvasEnabled),
    ).map((entry) => ({
      id: `open-${entry.kind}`,
      label: entry.label,
      icon: entry.icon,
      disabled:
        ["agent-terminal", "browser", "logs"].includes(entry.kind) && !resourceConversationId,
      run: () => {
        if (!openPaneOverride.current && (entry.kind === "files" || entry.kind === "terminal"))
          runResourceShortcut(entry.kind === "files" ? "openFiles" : "openTerminal");
        else openFocused(entry.kind);
      },
    })),
  ];
  const newViewActions = NEW_VIEW_ACTIONS.flatMap(([id, label]) => {
    const action = openActions.find((entry) => entry.id === id);
    return action ? [{ ...action, label }] : [];
  });
  const closeView = useCallback(async (id: string) => {
    const view = dockRef.current.layout.views.find((entry) => entry.id === id);
    const current = dockRef.current;
    const pane = dockPaneForView(current.layout, id);
    const position = {
      paneId: pane?.id,
      index: pane?.viewIds.indexOf(id),
      owner: current.layoutOwner,
      scope: current.scopeKey,
    };
    const historyId = view?.resource.conversationId;
    const release =
      typeof historyId === "string" ? conversationRegistry.retainHistory(historyId) : undefined;
    if (release) pendingUndoOwners.current.set(release, id);
    let closed: boolean;
    try {
      closed = await dockRef.current.closeView(id);
    } catch (error) {
      release?.();
      if (release) pendingUndoOwners.current.delete(release);
      throw error;
    }
    if (!closed || !mounted.current) {
      release?.();
      if (release) pendingUndoOwners.current.delete(release);
    }
    if (closed && view && mounted.current)
      setClosedEntries((previous) =>
        [...previous.filter((entry) => entry.view.id !== id), { view, ...position }].slice(-20),
      );
    return closed;
  }, []);
  const actions: ActionCommand[] = [
    ...focusedCommands,
    {
      id: "new-view",
      label: "New view",
      icon: PlusIcon,
      keywords: ["tab", "pane", "open"],
      run: () => {
        const pane = dockRef.current.layout.focusedPaneId;
        if (pane) setOpenMenuPaneId(pane);
        else setEmptyViewMenuOpen(true);
        ensureVisible();
      },
    },
    ...([-1, 1] as const).map((step) => ({
      id: step === 1 ? "next-view" : "previous-view",
      label: step === 1 ? "Next view" : "Previous view",
      icon: MessageSquareIcon,
      keywords: ["tab", "pane", "cycle"],
      run: () => dockRef.current.setLayout((layout) => stepFocusedPaneView(layout, step)),
    })),
    ...(focusedView
      ? [
          {
            id: "close-view",
            label: "Close focused view",
            icon: XIcon,
            keywords: ["tab", "pane", "close"],
            run: () => {
              void closeView(focusedView.id);
            },
          },
        ]
      : []),
    ...(lastClosed
      ? [
          {
            id: "reopen-view",
            label: "Reopen closed view",
            icon: Undo2Icon,
            keywords: ["tab", "restore", "reopen"],
            run: () => {
              const entry = lastClosed;
              const current = dockRef.current;
              const originalPane =
                entry.scope === current.scopeKey &&
                entry.owner === current.layoutOwner &&
                current.layout.panes.some((pane) => pane.id === entry.paneId);
              current.addView(
                { ...entry.view, temporary: undefined },
                originalPane ? { paneId: entry.paneId, index: entry.index } : undefined,
              );
              setClosedEntries((previous) => previous.filter((item) => item !== entry));
              ensureVisible();
            },
          },
        ]
      : []),
    ...searchActions({
      navigate,
      onToggleLeftSidebar: toggleSidebar,
      onToggleRightSidebar: () => openFocused("files"),
    }).filter((action) => action.id !== "toggle-right-sidebar" && action.id !== "go-tasks"),
    ...openActions
      .filter((action) => !action.disabled && action.id !== "new-chat")
      .map((action) => ({
        ...action,
        keywords: ["open", "view", action.label, ...(VIEW_COMMAND_TERMS[action.id] ?? [])],
      })),
    {
      id: "conversation-search",
      label: "Search chat messages",
      icon: SearchIcon,
      keywords: ["find", "current", "all chats"],
      run: () => search.openSearch("all"),
    },
  ];
  const registerGuard = useCallback((viewId: string, guard: FileNavigationGuard) => {
    const set = guards.current.get(viewId) ?? new Set<FileNavigationGuard>();
    guards.current.set(viewId, set);
    set.add(guard);
    return () => {
      set.delete(guard);
      if (!set.size) guards.current.delete(viewId);
    };
  }, []);
  const updateResource = useCallback(async (view: DockView, patch: Record<string, unknown>) => {
    const current = dockRef.current.retainedViews.find((entry) => entry.id === view.id);
    if (!current || !sameDockResource(current, view))
      throw new Error(
        "This view changed while the selection was open. Reopen the selector and try again.",
      );
    return dockRef.current.updateView(view.id, {
      resource: JSON.parse(JSON.stringify({ ...current.resource, ...patch })) as Record<
        string,
        unknown
      >,
    });
  }, []);
  const openExplorerForFile = useCallback(
    async (
      sourceViewId: string,
      path: string,
      workspace?: WorkbenchWorkspace,
      sessionId?: string,
    ) => {
      if (!workspace && !sessionId) return;
      const current = dockRef.current;
      const origin = dockPaneForView(current.layout, sourceViewId);
      if (!origin) return;
      const placement = fitPlacement(
        current.layout,
        sizeRef.current,
        filePlacement(current.layout, origin.id, readFileOpening(), current.pinnedViewIds, "files"),
      );
      const pane =
        !placement.edge &&
        current.layout.panes.find((candidate) => candidate.id === placement.paneId);
      const candidates = pane
        ? current.layout.views.filter(
            (view) =>
              pane.viewIds.includes(view.id) &&
              view.kind === "files" &&
              !view.resource.capturedTurnId &&
              (workspace
                ? viewWorkspace(view)?.id === workspace.id
                : view.resource.legacySessionResource === true &&
                  view.resource.conversationId === sessionId),
          )
        : [];
      const existing =
        candidates.find((view) => pane && view.id === pane.selectedViewId) ?? candidates[0];
      const reveal = { revealPath: path, revealToken: randomUUID() };
      if (existing) {
        const accepted = await current.updateView(existing.id, {
          resource: { ...existing.resource, ...reveal },
        });
        const latest = dockRef.current;
        if (
          !accepted ||
          latest.scopeKey !== current.scopeKey ||
          latest.layoutOwner !== current.layoutOwner ||
          !dockPaneForView(latest.layout, existing.id)
        )
          return;
        latest.focusView(existing.id);
        ensureVisible();
        return;
      }
      const id = randomUUID();
      if (workspace) setPanelFolder(panelFolderKey(workspace.id, id)!, workspace.root);
      current.addView(
        {
          id,
          kind: "files",
          title: "Finder",
          resource: {
            ...(workspace ? { workspace } : { legacySessionResource: true }),
            conversationId: sessionId,
            ...reveal,
          },
        },
        placement,
      );
      ensureVisible();
    },
    [ensureVisible],
  );
  const renderView = useCallback(
    (view: DockView, visibility: DockViewVisibility) => {
      const resource = view.resource;
      const sessionId =
        typeof resource.conversationId === "string" ? resource.conversationId : undefined;
      const workspace = viewWorkspace(view);
      const path = typeof resource.path === "string" ? resource.path : undefined;
      let content;
      if (typeof resource.unavailableReason === "string")
        content = (
          <p role="alert" className="p-4 text-sm">
            {resource.unavailableReason} The linked location has been retained.
          </p>
        );
      else if (view.kind === "conversation" && typeof resource.draftId === "string") {
        const paneChat: EmbeddedNewChat = {
          draftId: resource.draftId,
          projectName: typeof resource.projectName === "string" ? resource.projectName : undefined,
          active: showDock && visibility.focused,
          isCurrent: () => {
            const latest = dockRef.current;
            const pane = latest.layout.panes.find(
              (item) => item.id === latest.layout.focusedPaneId,
            );
            return activeRef.current && showDockRef.current && pane?.selectedViewId === view.id;
          },
          onCreated: (id) => {
            const latest = dockRef.current;
            const current = latest.draft?.viewId === view.id;
            const promoted = latest.promoteConversationDraft(
              view.id,
              id,
              titlesRef.current.get(id),
              dock.draft,
            );
            if (promoted && current && landingEntry.current && showDockRef.current)
              navigate(`/c/${encodeURIComponent(id)}`, { replace: true });
          },
        };
        content =
          view.id === dock.landingViewId ? (
            landingRoute && dock.draft ? (
              <LandingOutlet
                pane={dock.draft.expanded ? paneChat : undefined}
                workspace={landingWorkspace}
              />
            ) : null
          ) : (
            <NewChatLandingScreen embedded={paneChat} />
          );
      } else if (
        view.kind === "preview" &&
        resource.attachment &&
        typeof resource.attachment === "object" &&
        "sessionId" in resource.attachment &&
        resource.attachment.sessionId === sessionId &&
        sessionId
      )
        content = (
          <AttachmentFileViewer
            key={path}
            viewId={view.id}
            active={showDock && visibility.visible}
            request={resource.attachment as AttachmentPreviewRequest}
            commentId={typeof resource.commentId === "string" ? resource.commentId : undefined}
            linkRequestId={
              typeof resource.linkRequestId === "string" ? resource.linkRequestId : undefined
            }
            position={
              typeof (resource.fileOptions as OpenFileOptions | undefined)?.line === "number"
                ? (resource.fileOptions as FilePosition)
                : undefined
            }
            pdfDestination={(resource.fileOptions as OpenFileOptions | undefined)?.pdfDestination}
            onClose={() => void closeView(view.id)}
          />
        );
      else if (view.kind === "conversation" && sessionId)
        content = (
          <ConversationView
            workspaceManaged
            onSessionTitle={syncSnapshotTitle}
            conversationId={sessionId}
            visible={showDock && visibility.visible}
            focused={visibility.focused}
          />
        );
      else if (
        ["files", "changes", "preview", "pr"].includes(view.kind) &&
        (workspace ||
          (sessionId &&
            (resource.legacySessionResource === true ||
              (view.kind === "files" && typeof resource.capturedTurnId === "string"))))
      )
        content = (
          <ResourceView
            revealRequest={
              typeof resource.revealPath === "string" && typeof resource.revealToken === "string"
                ? { path: resource.revealPath, token: resource.revealToken }
                : undefined
            }
            viewId={view.id}
            kind={view.kind as "files" | "changes" | "preview" | "pr"}
            initialChangesOnly={resource.changesOnly === true}
            capturedTurnId={
              typeof resource.capturedTurnId === "string" ? resource.capturedTurnId : undefined
            }
            workspace={workspace}
            conversationId={sessionId}
            path={path}
            commentId={typeof resource.commentId === "string" ? resource.commentId : undefined}
            initialDiff={
              typeof resource.initialDiff === "boolean" ? resource.initialDiff : undefined
            }
            linkRequestId={
              typeof resource.linkRequestId === "string" ? resource.linkRequestId : undefined
            }
            active={showDock && visibility.visible}
            contentSearchRequest={
              explorerSearch?.viewId === view.id && showDock && visibility.focused
                ? explorerSearch.request
                : undefined
            }
            annotationControl={
              view.kind === "preview" ? (
                <ConversationSourcePicker
                  conversationId={sessionId}
                  label="Comments"
                  onChange={(id) => {
                    void dockRef.current.updateView(view.id, {
                      resource: { ...resource, conversationId: id },
                    });
                  }}
                />
              ) : undefined
            }
            position={
              typeof (resource.fileOptions as OpenFileOptions | undefined)?.line === "number"
                ? (resource.fileOptions as FilePosition)
                : undefined
            }
            pdfDestination={(resource.fileOptions as OpenFileOptions | undefined)?.pdfDestination}
            comparisonScope={
              (resource.fileOptions as OpenWorkbenchView["fileOptions"])?.comparisonScope
            }
            onOpenFile={(file, { previewTab, ...options }) =>
              openView(
                {
                  kind: "preview",
                  workspace: options.workspace,
                  conversationId: sessionId,
                  path: file,
                  ...(options.comparisonScope === "changes" && {
                    initialDiff: true,
                    linkRequestId: randomUUID(),
                  }),
                  fileOptions: options,
                  sourceViewId: options.sourceViewId,
                },
                { previewTab },
              )
            }
            onKeepOpen={view.temporary ? () => dockRef.current.keepView(view.id) : undefined}
            onBrowseChangedFile={(nextPath) => {
              dockRef.current.keepView(view.id);
              const previous = resource.fileOptions as ResourceOpenFileOptions | undefined;
              const nextResource = {
                workspace,
                workspaceId: resource.workspaceId,
                legacySessionResource: resource.legacySessionResource,
                conversationId: sessionId,
                path: nextPath,
                initialDiff: resource.initialDiff,
                fileOptions: {
                  comparison: previous?.comparison,
                  comparisonScope: previous?.comparisonScope,
                },
              };
              void dockRef.current
                .updateView(
                  view.id,
                  {
                    title: nextPath.split("/").at(-1) || nextPath,
                    resource: JSON.parse(JSON.stringify(nextResource)),
                  },
                  view,
                )
                .catch((error) =>
                  toast.error("Could not navigate to changed file", { description: String(error) }),
                );
            }}
            onWorkspaceChange={(next) => updateResource(view, { workspace: next })}
            onRevealInExplorer={(file) => {
              void openExplorerForFile(view.id, file, workspace, sessionId).catch((error) =>
                toast.error("Could not reveal file", { description: String(error) }),
              );
            }}
            registerNavigationGuard={(guard) => registerGuard(view.id, guard)}
            onClose={() => {
              void closeView(view.id);
            }}
          />
        );
      else if (view.kind === "terminal" && sessionId && resource.shellResource)
        content = (
          <ShellResourceView
            conversationId={sessionId}
            shellResource={
              resource.shellResource as NonNullable<OpenWorkbenchView["shellResource"]>
            }
            active={showDock && visibility.visible}
          />
        );
      else if (view.kind === "terminal" && sessionId && resource.retainedActivity)
        content = (
          <RetainedActivityView
            conversationId={sessionId}
            activity={
              resource.retainedActivity as NonNullable<OpenWorkbenchView["retainedActivity"]>
            }
            active={showDock && visibility.visible}
          />
        );
      else if (view.kind === "terminal" && typeof resource.terminalId === "string")
        content = (
          <TerminalResourceView
            workspace={workspace}
            conversationId={sessionId}
            terminalId={resource.terminalId}
            manual={resource.terminalOwner !== "conversation"}
            active={showDock && visibility.visible && visibility.focused}
          />
        );
      else if (view.kind === "agent-terminal" && sessionId)
        content = (
          <AgentTerminal
            conversationId={sessionId}
            active={showDock && visibility.visible && visibility.focused}
          />
        );
      else if (view.kind === "activity" || view.kind === "shells")
        content = (
          <ActivityView
            viewId={view.id}
            focusAgentId={
              typeof resource.focusAgentId === "string" ? resource.focusAgentId : undefined
            }
            focusShellId={
              typeof resource.focusShellId === "string" ? resource.focusShellId : undefined
            }
            linkRequestId={
              typeof resource.linkRequestId === "string" ? resource.linkRequestId : undefined
            }
            active={showDock && visibility.visible}
            source={activitySource(resource, workspace, sessionId, view.kind === "shells")}
            onOpenAgent={(child) =>
              openView(
                {
                  kind: "conversation",
                  conversationId: child.id,
                  title: subagentName(child),
                  sourceViewId: view.id,
                },
                { beside: true },
              )
            }
            canStopAgent={canStopBusyAgent}
            onStopAgent={async (child) => {
              try {
                await interrupt(child.id);
                await queryClient.invalidateQueries({
                  predicate: (query) =>
                    query.queryKey[0] === "conversation" && query.queryKey[2] === "child_sessions",
                });
                await queryClient.invalidateQueries({ queryKey: ["native-child-capabilities"] });
              } catch (error) {
                toast.error(error instanceof Error ? error.message : "Could not stop sub-agent");
                throw error;
              }
            }}
            onConsumeLinkIntent={() => {
              void updateResource(view, {
                focusAgentId: undefined,
                focusShellId: undefined,
                linkRequestId: undefined,
              }).catch((error) =>
                toast.error(
                  error instanceof Error ? error.message : "Could not clear navigation request",
                ),
              );
            }}
            onSourceChange={async (source) => {
              const accepted = await updateResource(view, {
                source,
                focusAgentId: undefined,
                focusShellId: undefined,
                linkRequestId: undefined,
                ...(source.kind === "chat"
                  ? { conversationId: source.conversationId, workspace: undefined }
                  : { conversationId: undefined, workspace: source.workspace }),
              });
              if (!accepted)
                throw new Error(
                  "The Activity source changed before this selection could be applied. Please retry.",
                );
            }}
            onNewTerminal={(target) =>
              openView({
                kind: "terminal",
                sourceViewId: view.id,
                workspace: target,
                terminalOwner: "workspace",
              })
            }
            onOpenTerminal={(target) => {
              if (target.shellResource) {
                openView(
                  {
                    kind: "terminal",
                    sourceViewId: view.id,
                    conversationId: target.sessionId,
                    shellResource: target.shellResource,
                    terminalOwner: "conversation",
                    title:
                      target.shellResource.command ?? target.shellResource.description ?? "Shell",
                  },
                  { beside: true },
                );
                return;
              }
              if (target.retainedOnly && target.activity && !target.workspaceId) {
                openView({
                  kind: "terminal",
                  sourceViewId: view.id,
                  conversationId: target.sessionId,
                  terminalId: target.activity.id,
                  terminalOwner: "conversation",
                  title: target.activity.name,
                  retainedActivity: {
                    name: target.activity.name,
                    state: target.activity.state,
                    entryIds: target.activity.entries.map((entry) => entry.id),
                  },
                });
                return;
              }
              const launch = async () => {
                let terminalWorkspace: WorkbenchWorkspace | undefined;
                if (target.workspaceId) {
                  const response = await authenticatedFetch(
                    `/v1/workbench-workspaces/${encodeURIComponent(target.workspaceId)}`,
                  );
                  if (!response.ok) throw await apiErrorFromResponse(response);
                  terminalWorkspace = await response.json();
                }
                if (mounted.current)
                  openView({
                    kind: "terminal",
                    sourceViewId: view.id,
                    conversationId: target.sessionId,
                    terminalId: target.terminalId,
                    terminalOwner: target.workspaceId ? "workspace" : "conversation",
                    workspace: terminalWorkspace,
                  });
              };
              void launch().catch((error) =>
                toast.error(error instanceof Error ? error.message : "Could not open shell"),
              );
            }}
          />
        );
      else if (view.kind === "automations")
        content = (
          <ChunkLoadErrorBoundary autoReload={false}>
            <Suspense fallback={<ContentSkeleton label="Loading automations…" rows={3} />}>
              <TasksPage />
            </Suspense>
          </ChunkLoadErrorBoundary>
        );
      else if (view.kind === "canvas" && canvasEnabled)
        content = (
          <ChunkLoadErrorBoundary autoReload={false}>
            <Suspense fallback={<ContentSkeleton label="Loading Canvas…" rows={3} />}>
              <CanvasPage
                canvasId={typeof resource.canvasId === "string" ? resource.canvasId : undefined}
                selectedSessionId={focusedConversationId ?? null}
                visible={showDock && visibility.visible}
                onCanvasChange={(canvasId) => {
                  dockRef.current.setLayout((layout) => {
                    const current = layout.views.find((item) => item.id === view.id);
                    if (!current || current.resource.canvasId === canvasId) return layout;
                    return {
                      ...layout,
                      views: layout.views.map((item) =>
                        item.id === view.id
                          ? { ...item, resource: { ...item.resource, canvasId } }
                          : item,
                      ),
                    };
                  });
                }}
                onOpenSession={(id) => openCanvasSession(view.id, id)}
                onNewSession={(projectName) => {
                  const current = dockRef.current;
                  const origin = dockPaneForView(current.layout, view.id);
                  if (origin)
                    createPaneChat(
                      canvasChatPlacement(current.layout, origin.id, current.pinnedViewIds),
                      projectName,
                    );
                }}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        );
      else if (view.kind === "browser" && sessionId && supportsBrowser())
        content = (
          <BrowserPane
            conversationId={sessionId}
            active={showDock && visibility.visible}
            className="h-full"
          />
        );
      else if (view.kind === "logs" && sessionId && debug)
        content = (
          <ExecutionLogsPanel
            contained
            active={showDock && visibility.visible && visibility.focused}
            open
            conversationId={sessionId}
            initialKey="executionLog:main"
            onClose={() => {
              void closeView(view.id);
            }}
          />
        );
      else
        content = (
          <p role="status" className="p-4 text-sm">
            This view’s resource is unavailable. Its saved location has been retained.
          </p>
        );
      return (
        <WorkbenchLinkDestination viewId={view.id} visible={showDock && visibility.visible}>
          <ViewCommandScope viewId={view.id}>
            <ViewNavigationScope viewId={view.id}>
              <CapturedFileActions
                conversationId={sessionId}
                workspace={workspace}
                openView={openView}
                registerGuard={registerGuard}
                viewId={view.id}
              >
                {content}
              </CapturedFileActions>
            </ViewNavigationScope>
          </ViewCommandScope>
        </WorkbenchLinkDestination>
      );
    },
    [
      explorerSearch,
      landingRoute,
      dock.draft,
      dock.landingViewId,
      navigate,
      syncSnapshotTitle,
      showDock,
      debug,
      openView,
      openExplorerForFile,
      updateResource,
      registerGuard,
      closeView,
      queryClient,
      canvasEnabled,
      focusedConversationId,
      openCanvasSession,
      createPaneChat,
      canvasChatPlacement,
    ],
  );
  const referenceNavigation = useMemo(
    () => ({
      openConversation: (id: string, options?: OpenConversationOptions) =>
        openConversation(id, {
          ...options,
          mode:
            options?.mode ??
            (options?.beside === undefined ? "preferred" : options.beside ? "beside" : "tab"),
        }),
      createSubchat: createQuoteSubchat,
    }),
    [openConversation],
  );
  const attachmentNavigation = useMemo(
    () => ({
      revealAttachment: async (request: AttachmentPreviewRequest) => {
        if (!request.itemId || !request.reference) return;
        const layout = dockRef.current.layout;
        const sourceViewId =
          request.sourceViewId ??
          document.activeElement?.closest<HTMLElement>("[data-workbench-view]")?.dataset
            .workbenchView ??
          layout.panes.find((pane) => pane.id === layout.focusedPaneId)?.selectedViewId;
        if (!sourceViewId) return;
        const capturedScopeKey = dockRef.current.scopeKey;
        const layoutOwner = dockRef.current.layoutOwner;
        try {
          const response = await authenticatedFetch(
            `/v1/sessions/${encodeURIComponent(request.sessionId)}/attachments/references/${encodeURIComponent(request.itemId)}/location?${new URLSearchParams({ path: request.reference })}`,
          );
          if (!response.ok) throw await apiErrorFromResponse(response);
          const target = (await response.json()) as { workspace: WorkbenchWorkspace; path: string };
          if (
            !target.workspace?.id ||
            typeof target.workspace.root !== "string" ||
            typeof target.path !== "string"
          )
            throw new Error("The original file location is unavailable");
          const current = dockRef.current;
          if (current.scopeKey !== capturedScopeKey || current.layoutOwner !== layoutOwner) return;
          await openExplorerForFile(sourceViewId, target.path, target.workspace, request.sessionId);
        } catch (error) {
          toast.error("Could not reveal file", {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      },
      canOpenAttachment: (request: AttachmentPreviewRequest) =>
        dockRef.current.layout.views.some((view) =>
          request.sourceViewId
            ? view.id === request.sourceViewId
            : view.kind === "conversation" && view.resource.conversationId === request.sessionId,
        ),
      openAttachment: async (
        request: AttachmentPreviewRequest,
        options?: { placement: AttachmentPreviewPlacement },
      ) => {
        const capturedScope = dockRef.current.scopeKey;
        const capturedOwner = dockRef.current.layoutOwner;
        const openingGeneration = ++attachmentOpenGeneration.current;
        const stillCurrent = () =>
          mounted.current &&
          attachmentOpenGeneration.current === openingGeneration &&
          dockRef.current.scopeKey === capturedScope &&
          dockRef.current.layoutOwner === capturedOwner;
        let live: { workspace: WorkbenchWorkspace; path: string } | undefined;
        try {
          if (
            request.reference &&
            request.itemId &&
            !request.attachment?.file_id &&
            !request.reference.startsWith("/v1/sessions/")
          ) {
            const resolved = await queryClient.fetchQuery({
              queryKey: [
                "chat-file-location",
                request.sessionId,
                request.itemId,
                request.reference,
              ],
              queryFn: ({ signal }) =>
                fetchChatFileLocation(
                  request.sessionId,
                  request.itemId!,
                  request.reference!,
                  signal,
                ),
              staleTime: 0,
            });
            if (resolved.kind === "file") live = resolved;
            else if (resolved.kind !== "captured")
              throw new Error("The referenced workspace file is unavailable.");
          }
        } catch (error) {
          if (stillCurrent())
            toast.error(`Could not open ${request.filename ?? "file"}`, {
              description: error instanceof Error ? error.message : String(error),
            });
          return;
        }
        if (!stillCurrent()) return;
        const current = dockRef.current;
        if (current.scopeKey !== capturedScope || current.layoutOwner !== capturedOwner) return;
        const origin = request.sourceViewId
          ? current.layout.views.find((view) => view.id === request.sourceViewId)
          : current.layout.views.find(
              (view) =>
                view.kind === "conversation" && view.resource.conversationId === request.sessionId,
            );
        const originPane = origin && dockPaneForView(current.layout, origin.id);
        if (!originPane) {
          toast.error("The originating chat is no longer open");
          return;
        }
        const title =
          request.attachment?.filename ||
          request.filename ||
          request.reference?.split("/").at(-1) ||
          "Attachment";
        openView(
          {
            kind: "preview",
            title,
            conversationId: request.sessionId,
            path: live?.path ?? attachmentPath(request, title),
            sourceViewId: origin.id,
            fileOptions: request.fileOptions,
            ...(live
              ? { workspace: live.workspace, originalAttachment: request }
              : { attachment: request }),
          },
          {
            fileOpening:
              options?.placement === "tab"
                ? "same"
                : options?.placement === "beside"
                  ? "beside"
                  : undefined,
          },
        );
      },
    }),
    [openExplorerForFile, openView, queryClient],
  );
  const openConversationIds = useMemo(
    () =>
      dock.layout.views
        .filter(
          (view) =>
            view.kind === "conversation" && typeof view.resource.conversationId === "string",
        )
        .map((view) => String(view.resource.conversationId)),
    [dock.layout.views],
  );
  const workbench = useMemo(
    () => ({
      openConversation,
      openView,
      focusedConversationId,
      focusedViewKind: showDock ? focusedView?.kind : undefined,
      composerFocus: composerFocus.value,
      layoutOwnerConversationId: showDock ? dock.activeConversationId : null,
      openConversationIds,
    }),
    [
      openConversation,
      openView,
      focusedConversationId,
      focusedView?.kind,
      composerFocus.value,
      dock.activeConversationId,
      showDock,
      openConversationIds,
    ],
  );
  const presets = showDock && dockSize ? dockPresetsFor(dock.layout, dockSize) : [];
  const mobileDock =
    showDock && (mobileViewport || nativeNavigation || !!webControls) && dock.layout.tree !== null;
  // Observe only the snapshots already requested by ConversationView and its ancestry.
  const { data: parentId } = useQuery<Session, Error, string | null>({
    queryKey: ["session", nativeAvailable ? (focusedChatId ?? null) : null],
    enabled: false,
    select: conversationBranchSource,
  });
  const { data: parent } = useQuery<Session, Error, string | null>({
    queryKey: ["session", parentId ?? null],
    enabled: false,
    select: (session) =>
      session.permissionLevel == null || session.permissionLevel >= 1 ? session.id : null,
  });
  useNativeSuspension(
    nativeAvailable &&
      (paletteOpen ||
        (sidebarOpen && (mobileViewport || search.open || webControls === "sidebar"))),
  );
  const availableEdges =
    dockSize && dock.layout.focusedPaneId
      ? splitEdges(dock.layout, dockSize, dock.layout.focusedPaneId)
      : [];
  const direction = availableEdges.includes("right")
    ? "right"
    : availableEdges.includes("bottom")
      ? "bottom"
      : null;
  return (
    <WorkbenchProvider value={workbench} splitDirection={direction}>
      <AttachmentPreviewContext.Provider value={attachmentNavigation}>
        <ContextReferenceNavigationContext.Provider value={referenceNavigation}>
          <ContextSearchProvider value={search}>
            {active && (
              <WorkbenchBindings
                commands={actions}
                conversationId={focusedConversationId}
                approvalConversationId={
                  showDock && focusedView?.kind === "conversation"
                    ? (focusedConversationId ?? null)
                    : null
                }
                conversations={loadedConversations}
                onChatFind={search.openSearch}
                onExplorerFind={findExplorer}
                onTogglePalette={() => {
                  setSessionsOnly(false);
                  if (!paletteOpen) setPaletteSource(focusedView);
                  setPaletteOpen(!paletteOpen);
                }}
                onSessionSearch={() => {
                  setSessionsOnly(true);
                  setPaletteSource(focusedView);
                  setPaletteOpen(true);
                }}
                onToggleSidebar={toggleSidebar}
                onOpenFiles={() => runResourceShortcut("openFiles")}
                onOpenTerminal={() => runResourceShortcut("openTerminal")}
                onNewTerminal={() => runResourceShortcut("newTerminal")}
                onSidebarDrag={handleSidebarDrag}
                onOpenBrowser={openBrowser}
              />
            )}
            <NotificationLayoutProvider
              width={320}
              bottom="calc(1rem + var(--triune-inset-bottom, 0px))"
            >
              <div
                className="app-shell unified-workbench flex h-dvh min-h-0 flex-col bg-background text-foreground"
                data-ios-native={isIOSShell() || undefined}
                data-android-native={isAndroidShell() || undefined}
              >
                {active && mobileSettings && (
                  <MobileSettingsAppBar
                    actions={{
                      sidebarOpen,
                      onToggleSidebar: toggleSidebar,
                      onSearch: () => openCommandPalette(focusedView?.id),
                    }}
                    nested={nestedSettings}
                    onClose={closeSettings}
                    openActions={newViewActions}
                    onOpenMenuChange={(open) => setHeaderSource(open ? focusedView : undefined)}
                  />
                )}
                {active && !mobileDock && !mobileSettings && (
                  <WorkbenchAppBar
                    sidebarOpen={sidebarOpen}
                    onToggleSidebar={toggleSidebar}
                    onSearch={() => openCommandPalette(focusedView?.id)}
                    onBackFromSettings={
                      inSettings && (!sidebarOpen || search.open) ? closeSettings : undefined
                    }
                    openActions={newViewActions}
                    onOpenMenuChange={(open) => setHeaderSource(open ? focusedView : undefined)}
                    presets={presets}
                    compact={!!dockSize && dockSize.width <= COMPACT_DOCK_WIDTH}
                    onLayoutPreset={dock.applyPreset}
                  />
                )}
                <div className="relative flex min-h-0 min-w-0 flex-1">
                  {active && (
                    <Sidebar
                      workbench
                      dragProgress={sidebarDragProgress}
                      open={!nativeNavigation && sidebarOpen}
                      onOpen={() => setSidebarOpen(true)}
                      onClose={() => setSidebarOpen(false)}
                      onOpenSearch={() => search.openSearch("all")}
                      onBackFromSettings={closeSettings}
                    />
                  )}
                  <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
                    {dock.error && (
                      <p role="status" className="px-3 py-1 text-sm text-destructive">
                        Layout could not be saved: {dock.error.message}
                      </p>
                    )}
                    <div
                      ref={dockContainer}
                      className={showDock ? "relative flex min-h-0 flex-1 flex-col" : "hidden"}
                      inert={!showDock}
                    >
                      <DockWorkspace
                        navigation={
                          nativeAvailable &&
                          showDock &&
                          (!webControls || webControls === "popover") &&
                          !embedded &&
                          !search.open &&
                          !paletteOpen &&
                          !openMenuPaneId &&
                          !headerSource &&
                          !openSidebar
                            ? {
                                commands: focusedCommands,
                                conversationId: focusedConversationId,
                                parent:
                                  parent === parentId && parent !== focusedChatId ? parent : null,
                                openParent: (id) => openConversation(id, { mode: "tab" }),
                                search: (query) => {
                                  search.openSearch("all");
                                  search.setQuery(query);
                                },
                                palette: () => openCommandPalette(focusedView?.id),
                                showWeb: (controls) => {
                                  setWebControls(controls);
                                  setSidebarOpen(controls === "sidebar");
                                },
                              }
                            : undefined
                        }
                        mobileActions={
                          mobileDock
                            ? {
                                sidebarOpen,
                                onToggleSidebar: toggleSidebar,
                                onSearch: openCommandPalette,
                                onReturnToNative:
                                  webControls && webControls !== "popover"
                                    ? () => {
                                        setSidebarOpen(false);
                                        setWebControls(null);
                                      }
                                    : undefined,
                              }
                            : undefined
                        }
                        onLayoutPreset={dock.applyPreset}
                        onViewportChange={onViewportChange}
                        fullScreenDraft={!!dock.draft && !dock.draft.expanded && !openMenuPaneId}
                        observeConversations
                        active={showDock}
                        openActions={newViewActions}
                        openMenuPaneId={openMenuPaneId}
                        onOpenMenuPaneChange={setOpenMenuPaneId}
                        onOpenAction={(paneId, action, onComplete) => {
                          openPaneOverride.current = { paneId, onComplete };
                          try {
                            action.run();
                          } finally {
                            openPaneOverride.current = undefined;
                          }
                        }}
                        scopeKey={dock.scopeKey}
                        layoutKey={dock.layoutOwner ?? "shared"}
                        canSuspendView={canSuspendView}
                        layout={dock.layout}
                        retainedViews={dock.retainedViews}
                        onLayoutChange={dock.setLayout}
                        renderView={renderView}
                        onBeforeClose={closeGuard}
                        onCloseView={closeView}
                        onKeepView={dock.keepView}
                        pinnedViewIds={dock.pinnedViewIds}
                        onOpenConversationAt={(id, placement, title) =>
                          openConversationAt(id, { ...placement, moveExisting: true }, title)
                        }
                        onPinView={dock.draft ? undefined : (id) => dock.pinView(id)}
                        onUnpinView={dock.draft ? undefined : (id) => dock.unpinView(id)}
                      />
                      {dock.layout.tree === null && (
                        <EmptyDockPane
                          actions={newViewActions}
                          open={emptyViewMenuOpen}
                          onOpenChange={setEmptyViewMenuOpen}
                          onSelect={(action) =>
                            action.id === "new-chat" ? createPaneChat() : action.run()
                          }
                        />
                      )}
                    </div>
                    {active && !showDock && (
                      <div className="workbench-routed-page flex min-h-0 flex-1 flex-col overflow-auto">
                        {startupPending || landingRoute ? (
                          <div role="status" className="p-4 text-sm">
                            Restoring session…
                          </div>
                        ) : (
                          <MobileSettingsContext.Provider
                            value={mobileSettings ? setNestedSettings : null}
                          >
                            <Outlet />
                          </MobileSettingsContext.Provider>
                        )}
                      </div>
                    )}
                  </main>
                </div>
              </div>
              {active && (
                <CommandPalette
                  anchorSelector="[data-workbench-search]"
                  sessionsOnly={sessionsOnly}
                  open={paletteOpen}
                  onOpenChange={setPaletteOpen}
                  onNavigate={(path) => {
                    const match = path.match(/^\/c\/([^/]+)$/);
                    if (match) openConversation(decodeURIComponent(match[1]));
                    else navigate(path);
                  }}
                  actions={actions}
                  fileTarget={paletteFileTarget}
                  onOpenFile={(path, target) =>
                    openView({
                      kind: "preview",
                      sourceViewId: paletteSource?.id,
                      workspace: target.workspace,
                      conversationId: target.conversationId,
                      path: joinBrowseLocation(target.folder ?? "", path),
                    })
                  }
                  onFileSearch={
                    contentSearchEnabled
                      ? (query, target) =>
                          openView({
                            kind: "files",
                            sourceViewId: paletteSource?.id,
                            workspace: target.workspace,
                            conversationId: target.conversationId,
                            contentSearch: { query, scope: target.folder, autoFocus: true },
                          })
                      : undefined
                  }
                  onOpenProjects={() => {
                    search.close();
                    setSidebarOpen(true);
                  }}
                  onToggleLeftSidebar={toggleSidebar}
                  onToggleRightSidebar={() => openFocused("files")}
                  onMessageSearch={(id, query, target, filter) => {
                    const captured = target ? structuredClone(target) : null;
                    navigateSearch(
                      `/c/${encodeURIComponent(id)}`,
                      () => {
                        if (captured) search.openResult(captured, query, filter);
                        else {
                          search.openSearch("current");
                          search.setQuery(query);
                          if (filter) search.setMessageFilter(filter);
                        }
                      },
                      undefined,
                      true,
                    );
                  }}
                />
              )}
              {active && (
                <OpenLocationDialog
                  open={locationRequest !== null}
                  onClose={() => {
                    locationRequest?.cancel();
                    setLocationRequest(null);
                  }}
                  onSelect={(workspace) => {
                    const request = locationRequest;
                    setLocationRequest(null);
                    request?.select(workspace);
                  }}
                />
              )}
              {active && !embedded && <ImportReviewGate />}
              {active && <Toaster />}
              {active && <OverlayScrollbars />}
            </NotificationLayoutProvider>
          </ContextSearchProvider>
        </ContextReferenceNavigationContext.Provider>
      </AttachmentPreviewContext.Provider>
    </WorkbenchProvider>
  );
}

function AgentTerminal({ conversationId, active }: { conversationId: string; active: boolean }) {
  const { terminals, isLoading, error } = useTerminals(conversationId, { workspace: null });
  const terminal = findAgentTerminal(terminals);
  if (!terminal && isLoading && !error)
    return <ContentSkeleton label="Loading agent terminal…" rows={5} />;
  if (!terminal)
    return (
      <p role="status" className="p-4 text-sm">
        {error
          ? error.message
          : isLoading
            ? "Loading agent terminal…"
            : "This conversation has no available agent terminal."}
      </p>
    );
  return (
    <TerminalResourceView
      conversationId={conversationId}
      terminalId={terminal.id}
      active={active}
      manual={false}
    />
  );
}
