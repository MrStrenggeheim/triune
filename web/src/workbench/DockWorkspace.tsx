// Modified for Triune.
import { VisibleConversation } from "./ConversationDemand";
import { DragSourceOverlay } from "@/components/DragSourceOverlay";
import {
  SidebarDockDragContext,
  type SidebarDockPoint,
  type SidebarDockSource,
} from "./sidebarDockDragBridge";
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  closestCenter,
  pointerWithin,
  useDndContext,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { Pin, PlusIcon } from "lucide-react";
import { CloseButton } from "@/components/CloseButton";
import { TooltipButton } from "@/components/ui/tooltip";
import { EmptyDockPane, OpenViewMenu } from "./OpenViewMenu";
import {
  MobileViewNavigation,
  MobileViewsSheet,
  MobileViewsTrigger,
  type ViewsRequest,
} from "./MobileViewsSheet";
import { middleClickHandlers } from "@/lib/middleClick";
import { cloneDragFace, TAB_MOUSE_SENSOR_OPTIONS } from "@/lib/dragFace";
import { reorderOffset } from "@/lib/reorderMotion";
import {
  MobileAppBar,
  MobileToolActions,
  type MobileAppActions,
  type WorkbenchOpenAction,
} from "./WorkbenchAppBar";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { SIDEBAR_CONVERSATION_DRAG_MIME as CONVERSATION_DRAG_MIME } from "@/shell/sidebarConversationDrag";
import { useDragSession } from "@/hooks/useDragSession";
import { useNativeDropTarget } from "@/hooks/useNativeDropTarget";
import { DropTargetSurface } from "@/components/DropTargetSurface";
import { WorkspaceTabsScroller } from "@/shell/WorkspaceTabsScroller";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu";
import {
  terminalLayoutGeometry,
  type TerminalDivider,
  type TerminalRect,
} from "@/lib/terminalSplitLayout";
import {
  closeDockView,
  dockPaneForView,
  focusDockPane,
  moveDockView,
  keepDockView,
  resizeDockSplit,
  sameDockResource,
  selectDockView,
  type DockCloseGuard,
  type DockLayout,
  type DockLayoutUpdate,
  type DockPane,
  type DockPlacement,
  type DockPreset,
  type DockView,
  type SplitEdge,
} from "./dockLayout";
import { WorkbenchViewIcon } from "./viewIcons";
import { useNativeNavigation, type NavigationActions } from "./NativeNavigation";
import { NavigationHeader } from "./NativeNavigationBindings";
import {
  COMPACT_DOCK_WIDTH,
  MIN_ROW_HEIGHT,
  collapseDock,
  isStacked,
  splitEdges,
  type DockViewport,
} from "./dockViewport";
import { projectedDockRect, tabDropTarget, type DockDropTarget } from "./dockDropPlacement";
import { useResidentDockViews } from "./viewLifetime";
import { TouchContextSensor } from "@/lib/touchContextGesture";
import "./dockWorkspace.css";

export interface DockViewVisibility {
  visible: boolean;
  focused: boolean;
}

export { COMPACT_DOCK_WIDTH };

export interface DockWorkspaceProps {
  observeConversations?: boolean;
  /** Hidden workbenches retain resources while suspending their presentation work. */
  active?: boolean;
  /** A standalone landing composer has no tab strip until another view opens. */
  fullScreenDraft?: boolean;
  openActions?: WorkbenchOpenAction[];
  onOpenAction?: (
    paneId: string,
    action: WorkbenchOpenAction,
    onComplete?: (opened: boolean) => void,
  ) => void;
  mobileActions?: MobileAppActions;
  navigation?: NavigationActions;
  onLayoutPreset?: (preset: DockPreset) => void;
  openMenuPaneId?: string | null;
  onOpenMenuPaneChange?: (paneId: string | null) => void;
  layout: DockLayout;
  onLayoutChange: (update: DockLayoutUpdate) => void;
  renderView: (view: DockView, state: DockViewVisibility) => ReactNode;
  /** Saved resource inventory; membership does not force a hidden mount. */
  retainedViews?: readonly DockView[];
  /** Saved layout owner, e.g. the active conversation ID or "shared". */
  layoutKey?: string;
  /** Pure safety check: false keeps an already mounted model resident. */
  canSuspendView?: (view: DockView) => boolean;
  /** Changes remount resources at the account/server/client boundary. */
  scopeKey?: string;
  onBeforeClose?: DockCloseGuard;
  /** When supplied, owns the close guard and presentation removal. */
  onCloseView?: (id: string) => boolean | Promise<boolean>;
  pinnedViewIds?: readonly string[];
  onKeepView?: (id: string) => void;
  onPinView?: (id: string, edge?: SplitEdge) => void;
  onUnpinView?: (id: string) => void;
  /** Explicit placement keeps the current layout owner and existing resources. */
  onOpenConversationAt?: (
    id: string,
    placement: DockPlacement,
    sessionTitle?: string,
  ) => void | boolean | Promise<void | boolean>;
  /** Override responsive measurement, e.g. for a native mobile wrapper. */
  compact?: boolean;
  onViewportChange?: (size: DockViewport) => void;
  className?: string;
}

export { CONVERSATION_DRAG_MIME };

const fullRect: TerminalRect = { left: 0, top: 0, width: 100, height: 100 };

const dropEdgeFraction = 0.2;
const dockDropStyle = { "--dock-drop-edge": `${100 * dropEdgeFraction}%` } as CSSProperties;

function resolveConversationTarget(
  layout: DockLayout,
  size: DockViewport,
  hit: EventTarget | null,
  point: SidebarDockPoint,
  viewId?: string,
): DockDropTarget | null {
  if (!(hit instanceof Element)) return null;
  const target = hit.closest<HTMLElement>("[data-conversation-drop-pane]");
  // On first entry, the drag zones may not have mounted yet.
  if (!target) {
    const body = hit.closest<HTMLElement>("[data-conversation-drop-body]");
    const paneId = body?.dataset.conversationDropBody;
    if (!body || !paneId || !layout.panes.some((pane) => pane.id === paneId)) return null;
    const bounds = body.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return null;
    const x = (point.x - bounds.left) / bounds.width;
    const y = (point.y - bounds.top) / bounds.height;
    const pane = layout.panes.find((candidate) => candidate.id === paneId);
    const edges =
      pane?.viewIds.length === 1 && pane.viewIds[0] === viewId
        ? []
        : splitEdges(layout, size, paneId);
    if (x < dropEdgeFraction && edges.includes("left")) return { paneId, edge: "left" };
    if (x >= 1 - dropEdgeFraction && edges.includes("right")) return { paneId, edge: "right" };
    if (y < dropEdgeFraction && edges.includes("top")) return { paneId, edge: "top" };
    if (y >= 1 - dropEdgeFraction && edges.includes("bottom")) return { paneId, edge: "bottom" };
    return { paneId };
  }
  const paneId = target.dataset.conversationDropPane;
  if (!paneId || !layout.panes.some((pane) => pane.id === paneId)) return null;
  const edge = target.dataset.edge;
  if (edge && splitEdges(layout, size, paneId).includes(edge as SplitEdge))
    return { paneId, edge: edge as SplitEdge };
  const index = target.dataset.conversationDropIndex;
  if (index === undefined) return { paneId };
  const bounds = target.getBoundingClientRect();
  const after =
    target.matches(".dock-tab-slot, .dock-tab-group") &&
    bounds.width > 0 &&
    point.x >= bounds.left + bounds.width / 2;
  const source = viewId && dockPaneForView(layout, viewId);
  return tabDropTarget(
    paneId,
    Number(index) + (after ? 1 : 0),
    source ? { paneId: source.id, index: source.viewIds.indexOf(viewId!) } : undefined,
  );
}

function rectStyle(rect: TerminalRect, content = false): CSSProperties {
  return {
    left: `${rect.left}%`,
    top: content ? `calc(${rect.top}% + var(--dock-header-height))` : `${rect.top}%`,
    width: `${rect.width}%`,
    height: content
      ? `max(0px, calc(${rect.height}% - var(--dock-header-height)))`
      : `${rect.height}%`,
  };
}

export function DockWorkspace(props: DockWorkspaceProps) {
  return <DockSurface key={props.scopeKey ?? "dock"} {...props} />;
}

function viewLabel(view: DockView | undefined) {
  if (!view) return "Empty";
  switch (view.kind) {
    case "conversation":
      return view.resource.draftId ? "New chat" : "Chat";
    case "terminal":
      return "Terminal";
    case "files":
      return "Finder";
    default:
      return view.title;
  }
}

function DockSurface(props: DockWorkspaceProps) {
  const { layout, onLayoutChange, renderView, retainedViews = [], pinnedViewIds = [] } = props;
  const prefix = useId();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [size, setSize] = useState<DockViewport>({ width: Infinity, height: Infinity });
  const compact = props.compact ?? collapseDock(layout, size);
  const stacked = !compact && isStacked(layout) && size.width <= COMPACT_DOCK_WIDTH;
  useLayoutEffect(() => {
    if (!root) return;
    const measure = () => {
      const bounds = root.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const viewport = window.visualViewport;
      const height =
        viewport && viewport.scale === 1
          ? Math.min(bounds.height, viewport.height + viewport.offsetTop - bounds.top)
          : bounds.height;
      const next = { width: bounds.width, height };
      setSize((prev) => (prev.width === next.width && prev.height === height ? prev : next));
      latest.current.onViewportChange?.(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    window.visualViewport?.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [root]);
  const internal = useDragSession<DockDropTarget>();
  const sidebarDock = useContext(SidebarDockDragContext);
  const [sidebarPreview, setSidebarPreview] = useState<{
    source: SidebarDockSource;
    viewId?: string;
    destination: DockDropTarget;
  } | null>(null);
  const externalViewId = useRef<string | undefined>(undefined);
  useEffect(() => {
    const start = (event: globalThis.DragEvent) => {
      externalViewId.current = undefined;
      if (!event.dataTransfer?.types.includes(CONVERSATION_DRAG_MIME)) return;
      try {
        const payload: unknown = JSON.parse(event.dataTransfer.getData(CONVERSATION_DRAG_MIME));
        if (
          payload &&
          typeof payload === "object" &&
          "id" in payload &&
          typeof payload.id === "string"
        )
          externalViewId.current = latest.current.layout.views.find(
            (view) => view.kind === "conversation" && view.resource.conversationId === payload.id,
          )?.id;
      } catch {
        // Only the validated drop payload can open a conversation.
      }
    };
    const end = () => {
      externalViewId.current = undefined;
    };
    document.addEventListener("dragstart", start);
    document.addEventListener("dragend", end);
    return () => {
      document.removeEventListener("dragstart", start);
      document.removeEventListener("dragend", end);
    };
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [closing, setClosing] = useState<string[]>([]);
  const [viewsRequest, setViewsRequest] = useState<ViewsRequest>();
  const [mobileHeader, setMobileHeader] = useState<HTMLElement | null>(null);
  const [viewsFocus, setViewsFocus] = useState<{ request: ViewsRequest; applied: boolean }>();
  const pending = useRef(new Set<string>());
  const [resize, setResize] = useState<{
    tree: DockLayout["tree"];
    path: number[];
    ratio: number;
  } | null>(null);
  const resizeRef = useRef(resize);
  const preview =
    resize?.tree === layout.tree ? resizeDockSplit(layout, resize.path, resize.ratio) : layout;
  const rowMin = stacked ? MIN_ROW_HEIGHT / size.height : 0;
  const display =
    stacked && preview.tree && typeof preview.tree !== "string"
      ? resizeDockSplit(preview, [], Math.max(rowMin, Math.min(1 - rowMin, preview.tree.ratio)))
      : preview;
  const geometry =
    display.tree === null ? { panes: [], dividers: [] } : terminalLayoutGeometry(display.tree);
  const sensors = useSensors(
    useSensor(MouseSensor, TAB_MOUSE_SENSOR_OPTIONS),
    useSensor(TouchContextSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const keyboardClose = useRef<{ id: string; button: HTMLElement; pane: Element | null } | null>(
    null,
  );
  useLayoutEffect(() => {
    const request = keyboardClose.current;
    if (!request || closing.includes(request.id)) return;
    keyboardClose.current = null;
    if (document.activeElement !== document.body) return;
    const pane = request.pane?.isConnected
      ? request.pane
      : root?.querySelector('.dock-pane[data-focused="true"]');
    const target = request.button.isConnected
      ? request.button
      : pane?.querySelector<HTMLElement>('.dock-tab[aria-selected="true"], .dock-tab-add button');
    target?.focus();
  }, [closing, root]);

  const close = async (id: string) => {
    if (pending.current.has(id)) return false;
    const view = latest.current.layout.views.find((item) => item.id === id);
    if (!view) return false;
    const button = document.activeElement;
    if (button instanceof HTMLElement && button.matches(".dock-tab-close:focus-visible")) {
      keyboardClose.current = { id, button, pane: button.closest(".dock-pane") };
    }
    pending.current.add(id);
    setClosing([...pending.current]);
    setError(null);
    try {
      if (latest.current.onCloseView) return await latest.current.onCloseView(id);
      const allowed = !latest.current.onBeforeClose || (await latest.current.onBeforeClose(view));
      if (!allowed || !alive.current) return false;
      latest.current.onLayoutChange((current) => {
        const target = current.views.find((item) => item.id === id);
        return target && sameDockResource(view, target) ? closeDockView(current, id) : current;
      });
      return true;
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      pending.current.delete(id);
      if (alive.current) setClosing([...pending.current]);
    }
  };

  const dragStartX = useRef<number | null>(null);
  const dragDestination = ({
    active,
    over,
    delta,
  }: DragMoveEvent | DragEndEvent): DockDropTarget | null => {
    const source = active.data.current;
    const destination = over?.data.current;
    if (source?.type !== "dock-tab" || !over || !destination) return null;
    if (destination.type === "dock-drop") {
      if (
        destination.edge &&
        !splitEdges(layout, size, destination.paneId).includes(destination.edge)
      )
        return null;
      return { paneId: destination.paneId, edge: destination.edge };
    }
    if (destination.type !== "dock-tab" && destination.type !== "dock-tabbar") return null;
    // Pointer and keyboard drags share the same displayed insertion boundaries.
    const start = active.rect.current.translated;
    const pointer = dragStartX.current;
    const x = pointer !== null ? pointer + delta.x : start ? start.left + start.width / 2 : 0;
    const after = destination.type === "dock-tab" && x >= over.rect.left + over.rect.width / 2;
    return tabDropTarget(destination.paneId, destination.index + (after ? 1 : 0), {
      paneId: source.paneId,
      index: source.index,
    });
  };
  const onDragEnd = (event: DragEndEvent) => {
    if (!internal.owns()) return;
    internal.clear();
    const source = event.active.data.current;
    const destination = dragDestination(event);
    if (!destination || source?.type !== "dock-tab") return;
    onLayoutChange((current) =>
      moveDockView(current, source.viewId, {
        paneId: destination.paneId,
        index: destination.index,
        edge: destination.edge,
      }),
    );
  };

  const conversationDestination = (event: DragEvent) =>
    resolveConversationTarget(
      latest.current.layout,
      size,
      event.target,
      { x: event.clientX, y: event.clientY },
      externalViewId.current,
    );

  const placeConversation = useCallback(
    async (id: string, destination: DockDropTarget, ...sessionTitle: [string?]) => {
      setError(null);
      try {
        await latest.current.onOpenConversationAt?.(
          id,
          {
            paneId: destination.paneId,
            ...(destination.edge ? { edge: destination.edge } : {}),
            ...(destination.index !== undefined ? { index: destination.index } : {}),
          },
          ...sessionTitle,
        );
      } catch (cause) {
        if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [],
  );

  const acceptsSidebarConversations = !!props.onOpenConversationAt && props.active !== false;
  useLayoutEffect(() => {
    if (!sidebarDock || !root || !acceptsSidebarConversations) return;
    let pendingId: string | null = null;
    const clear = () => {
      pendingId = null;
      setSidebarPreview(null);
    };
    const resolve = (source: SidebarDockSource, point: SidebarDockPoint) => {
      const doc = root.ownerDocument;
      let hit = doc.elementFromPoint(point.x, point.y);
      // The mobile drawer scrim covers the strip of dock visible beside it.
      if (hit?.hasAttribute("data-sidebar-dock-backdrop")) {
        hit = doc.elementsFromPoint(point.x, point.y)[1] ?? null;
      }
      if (!hit || !root.contains(hit)) return null;
      const currentLayout = latest.current.layout;
      const viewId = currentLayout.views.find(
        (view) => view.kind === "conversation" && view.resource.conversationId === source.id,
      )?.id;
      const destination = resolveConversationTarget(currentLayout, size, hit, point, viewId);
      return destination ? { source, destination, viewId } : null;
    };
    const bridge = {
      clear,
      preview(source: SidebarDockSource, point: SidebarDockPoint) {
        const next = resolve(source, point);
        if (!next) {
          clear();
          return false;
        }
        pendingId = source.id;
        setSidebarPreview((previous) =>
          previous?.source.id === source.id &&
          previous.viewId === next.viewId &&
          previous?.destination.paneId === next.destination.paneId &&
          previous.destination.edge === next.destination.edge &&
          previous.destination.tabIndex === next.destination.tabIndex &&
          previous.destination.index === next.destination.index
            ? previous
            : next,
        );
        return true;
      },
      drop(source: SidebarDockSource, point: SidebarDockPoint) {
        const next = pendingId === source.id && resolve(source, point);
        clear();
        if (!next) return false;
        void placeConversation(source.id, next.destination, source.title);
        return true;
      },
    };
    sidebarDock.current = bridge;
    return () => {
      if (sidebarDock.current === bridge) sidebarDock.current = null;
      clear();
    };
  }, [sidebarDock, root, acceptsSidebarConversations, placeConversation, size]);

  const openDroppedConversation = async (event: DragEvent) => {
    event.stopPropagation();
    const destination = conversationDestination(event);
    if (!destination) return;
    let payload: unknown;
    try {
      payload = JSON.parse(event.dataTransfer?.getData(CONVERSATION_DRAG_MIME) || "null");
    } catch {
      return;
    }
    if (
      !payload ||
      typeof payload !== "object" ||
      !("id" in payload) ||
      typeof payload.id !== "string" ||
      !payload.id.trim() ||
      !("title" in payload) ||
      typeof payload.title !== "string"
    )
      return;
    await placeConversation(payload.id, destination);
  };

  const external = useNativeDropTarget(props.onOpenConversationAt ? root : null, {
    types: [CONVERSATION_DRAG_MIME],
    capture: true,
    destination: conversationDestination,
    onDragOver(event) {
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    },
    onDrop: openDroppedConversation,
  });

  const placement =
    internal.destination ?? external.destination ?? sidebarPreview?.destination ?? null;
  const focus = (paneId: string) => {
    if (latest.current.layout.focusedPaneId !== paneId)
      latest.current.onLayoutChange((current) => focusDockPane(current, paneId));
  };
  const select = (id: string) => onLayoutChange((current) => selectDockView(current, id));
  const allViews = new Map(retainedViews.map((view) => [view.id, view]));
  for (const view of layout.views) allViews.set(view.id, view);
  const visibleIds = new Set(
    props.active === false
      ? []
      : layout.panes
          .filter((pane) => !compact || pane.id === layout.focusedPaneId)
          .flatMap((pane) => (pane.selectedViewId ? [pane.selectedViewId] : [])),
  );
  const selectedChats = new Map<string, boolean>();
  const mobile = props.active !== false && layout.tree !== null ? props.mobileActions : undefined;
  const focusedPane = layout.panes.find((pane) => pane.id === layout.focusedPaneId);
  const focusedView = focusedPane?.selectedViewId
    ? allViews.get(focusedPane.selectedViewId)
    : undefined;
  const chatHeader =
    !!mobile &&
    layout.panes.length === 1 &&
    focusedView?.kind === "conversation" &&
    typeof focusedView.resource.conversationId === "string" &&
    !!focusedView.resource.conversationId &&
    typeof focusedView.resource.draftId !== "string" &&
    typeof focusedView.resource.unavailableReason !== "string";
  const showViews =
    !!mobile &&
    !!viewsRequest &&
    viewsRequest.owner === props.layoutKey &&
    layout.panes.some(
      (pane) =>
        pane.id === viewsRequest.paneId &&
        pane.selectedViewId === viewsRequest.viewId &&
        (!compact || pane === focusedPane),
    );
  const label = geometry.panes
    .map(({ key }) => {
      const pane = layout.panes.find((item) => item.id === key)!;
      return viewLabel(pane.selectedViewId ? allViews.get(pane.selectedViewId) : undefined);
    })
    .join(" + ");
  const native = useNativeNavigation(
    { dock: props, size, closing, select, close, label },
    !showViews && !internal.active && !external.active && !sidebarPreview,
  );
  // The command palette's New view command shares the pane menu on desktop.
  const { openMenuPaneId, onOpenMenuPaneChange, layoutKey } = props;
  useLayoutEffect(() => {
    if (!mobile || !openMenuPaneId || !mobileHeader || !onOpenMenuPaneChange) return;
    const pane = layout.panes.find((item) => item.id === openMenuPaneId);
    const trigger = mobileHeader.querySelector<HTMLButtonElement>("[data-views-trigger]");
    if (pane && trigger) {
      setViewsRequest({ paneId: pane.id, viewId: pane.selectedViewId, owner: layoutKey, trigger });
      onOpenMenuPaneChange(null);
    }
  }, [mobile, mobileHeader, openMenuPaneId, onOpenMenuPaneChange, layoutKey, layout.panes]);
  useLayoutEffect(() => {
    if (!showViews && viewsRequest) {
      setViewsRequest(undefined);
      setViewsFocus({ request: viewsRequest, applied: true });
    }
  }, [showViews, viewsRequest]);
  // The dialog can unmount before an open or a dirty-file guard finishes.
  useEffect(() => {
    if (!viewsFocus) return;
    setViewsFocus(undefined);
    const { request, applied } = viewsFocus;
    if (showViews || props.active === false || request.owner !== props.layoutKey) return;
    const active = document.activeElement;
    if (active !== document.body && !active?.closest('[role="dialog"][data-state="closed"]'))
      return;
    if (!applied && request.trigger.isConnected && !request.trigger.closest("[hidden], [inert]")) {
      request.trigger.focus({ preventScroll: true });
      return;
    }
    const target =
      mobileHeader?.querySelector<HTMLElement>("[data-views-trigger]") ??
      root?.querySelector<HTMLElement>(
        '.dock-pane[data-focused="true"] .dock-tab[aria-selected="true"]',
      ) ??
      root
        ?.closest(".unified-workbench")
        ?.querySelector<HTMLElement>('.workbench-app-bar [aria-label="Open view"]');
    target?.focus({ preventScroll: true });
  }, [viewsFocus, showViews, props.active, props.layoutKey, root, mobileHeader]);
  if (props.observeConversations) {
    for (const viewId of visibleIds) {
      const view = allViews.get(viewId);
      const id = view?.resource.conversationId;
      if (
        view?.kind === "conversation" &&
        typeof id === "string" &&
        !view.resource.unavailableReason &&
        !view.resource.draftId
      ) {
        const focused = layout.panes.some(
          (pane) => pane.id === layout.focusedPaneId && pane.selectedViewId === viewId,
        );
        selectedChats.set(id, focused || !!selectedChats.get(id));
      }
    }
  }
  const residentViews = useResidentDockViews(
    allViews,
    visibleIds,
    props.layoutKey ?? "dock",
    props.canSuspendView,
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={(args) => {
        const pointer = args.pointerCoordinates;
        if (!pointer) return closestCenter(args);
        // The sticky add button can cover a measured tab when the strip scrolls.
        const stripTarget = document
          .elementFromPoint?.(pointer.x, pointer.y)
          ?.closest<HTMLElement>("[data-dock-strip-target]")?.dataset.dockStripTarget;
        return stripTarget ? [{ id: stripTarget }] : pointerWithin(args);
      }}
      onDragStart={({ activatorEvent }) => {
        dragStartX.current =
          "clientX" in activatorEvent
            ? Number(activatorEvent.clientX)
            : "touches" in activatorEvent
              ? ((activatorEvent as TouchEvent).touches[0]?.clientX ?? null)
              : null;
        internal.begin();
      }}
      onDragMove={(event) => internal.preview(dragDestination(event))}
      onDragOver={(event) => internal.preview(dragDestination(event))}
      onDragEnd={onDragEnd}
      onDragCancel={internal.clear}
    >
      {mobile && focusedPane && (
        <MobileAppBar actions={mobile} headerRef={setMobileHeader} native={native}>
          {!chatHeader && (
            <>
              <MobileViewsTrigger
                expanded={showViews && !viewsRequest.local}
                open={(trigger) =>
                  setViewsRequest({
                    paneId: focusedPane.id,
                    viewId: focusedPane.selectedViewId,
                    owner: props.layoutKey,
                    trigger,
                  })
                }
              >
                {label}
              </MobileViewsTrigger>
              <NavigationHeader.Provider value>
                <MobileToolActions onSearch={() => mobile.onSearch(focusedView?.id)} />
              </NavigationHeader.Provider>
            </>
          )}
        </MobileAppBar>
      )}
      <div
        ref={setRoot}
        style={dockDropStyle}
        data-mobile-views={mobile ? true : undefined}
        className={`dock-workspace ${props.className ?? ""}`}
        data-compact={compact}
        data-stacked={stacked || undefined}
      >
        {[...selectedChats].map(([id, focused]) => (
          <VisibleConversation key={id} id={id} focused={focused} />
        ))}

        {error && (
          <div role="alert" className="dock-error">
            {error}
            <TooltipButton type="button" onClick={() => setError(null)}>
              Dismiss
            </TooltipButton>
          </div>
        )}
        <div ref={canvasRef} className="dock-canvas">
          {showViews && (
            <MobileViewsSheet
              request={viewsRequest}
              dock={props}
              size={size}
              closing={closing}
              onCloseView={close}
              onSelect={select}
              onDismiss={() => setViewsRequest(undefined)}
              onComplete={(applied) => setViewsFocus({ request: viewsRequest, applied })}
            />
          )}
          {geometry.panes.map((rect) => {
            if (props.fullScreenDraft) return null;
            const pane = layout.panes.find((item) => item.id === rect.key)!;
            const focused = pane.id === layout.focusedPaneId;
            if (compact && !focused) return null;
            return (
              <DockPaneChrome
                key={compact ? "compact-tab-strip" : pane.id}
                prefix={prefix}
                pane={pane}
                layout={layout}
                style={rectStyle(compact ? fullRect : rect)}
                hidden={compact && !focused}
                showTabs={!mobile}
                compact={compact}
                edges={splitEdges(layout, size, pane.id)}
                focused={focused}
                dragging={
                  internal.active
                    ? "tab"
                    : external.active || sidebarPreview
                      ? "conversation"
                      : null
                }
                sidebarSource={sidebarPreview?.source}
                sidebarView={
                  sidebarPreview && layout.views.find((view) => view.id === sidebarPreview.viewId)
                }
                dropTarget={placement}
                pinnedViewIds={pinnedViewIds}
                closing={closing}
                onSelect={select}
                onFocus={() => focus(pane.id)}
                onClose={(id) => void close(id)}
                onLayoutChange={onLayoutChange}
                openActions={props.openActions}
                onOpenAction={props.onOpenAction}
                openMenuPaneId={props.openMenuPaneId}
                onOpenMenuPaneChange={props.onOpenMenuPaneChange}
                onPinView={props.onPinView}
                onUnpinView={props.onUnpinView}
                onKeepView={
                  props.onKeepView ??
                  ((id) => onLayoutChange((current) => keepDockView(current, id)))
                }
              />
            );
          })}
          <div className="dock-surfaces">
            {residentViews.map((view) => {
              const pane = dockPaneForView(layout, view.id);
              const focused = pane?.id === layout.focusedPaneId;
              const visible =
                props.active !== false &&
                !!pane &&
                pane.selectedViewId === view.id &&
                (!compact || focused);
              const rect = geometry.panes.find((item) => item.key === pane?.id) ?? fullRect;
              return (
                <DockViewSlot
                  key={view.id}
                  id={`${prefix}-view-${view.id}`}
                  view={view}
                  paneId={pane?.id}
                  layoutKey={props.layoutKey}
                  onRequestViews={setViewsRequest}
                  onMobileSearch={mobile?.onSearch}
                  mobileHeader={chatHeader && visible ? mobileHeader : undefined}
                  viewsOpen={
                    showViews &&
                    viewsRequest.viewId === view.id &&
                    (chatHeader || !!viewsRequest.local)
                  }
                  visible={visible}
                  focused={visible && focused}
                  style={rectStyle(compact ? fullRect : rect, !props.fullScreenDraft)}
                  bottomEdge={compact || Math.abs(rect.top + rect.height - 100) < 0.001}
                  rightEdge={compact || Math.abs(rect.left + rect.width - 100) < 0.001}
                  onFocus={() => {
                    if (pane) focus(pane.id);
                  }}
                  renderView={renderView}
                />
              );
            })}
          </div>
          {!compact &&
            geometry.dividers.map((divider) => (
              <DockDivider
                key={divider.path.join("/")}
                divider={divider}
                minimum={rowMin}
                containerRef={canvasRef}
                onResize={(ratio, final) => {
                  if (final)
                    onLayoutChange((current) => resizeDockSplit(current, divider.path, ratio));
                  else {
                    const draft = { tree: layout.tree, path: divider.path, ratio };
                    resizeRef.current = draft;
                    setResize(draft);
                  }
                }}
                onCommit={() => {
                  const draft = resizeRef.current;
                  resizeRef.current = null;
                  setResize(null);
                  if (draft)
                    onLayoutChange((current) =>
                      current.tree === draft.tree
                        ? resizeDockSplit(current, draft.path, draft.ratio)
                        : current,
                    );
                }}
              />
            ))}
          <DockPlacementPreview
            layout={layout}
            target={placement}
            compact={compact}
            external={external.active || !!sidebarPreview}
            externalViewId={sidebarPreview?.viewId ?? externalViewId.current}
          />
        </div>
      </div>
    </DndContext>
  );
}

/** Every resource has the same parent and key throughout moves, splits and tab changes. */
function DockViewSlot({
  id,
  paneId,
  layoutKey,
  onRequestViews,
  onMobileSearch,
  mobileHeader,
  viewsOpen,
  view,
  visible,
  focused,
  style,
  onFocus,
  renderView,
  bottomEdge,
  rightEdge,
}: {
  id: string;
  paneId?: string;
  layoutKey?: string;
  onRequestViews: (request: ViewsRequest) => void;
  onMobileSearch?: MobileAppActions["onSearch"];
  mobileHeader?: HTMLElement | null;
  viewsOpen: boolean;
  view: DockView;
  visible: boolean;
  focused: boolean;
  bottomEdge: boolean;
  rightEdge: boolean;
  style: CSSProperties;
  onFocus: () => void;
  renderView: DockWorkspaceProps["renderView"];
}) {
  const navigation = useMemo(
    () =>
      onMobileSearch && visible && paneId
        ? {
            header: mobileHeader,
            expanded: viewsOpen,
            open: (trigger: HTMLButtonElement) =>
              onRequestViews({
                paneId,
                viewId: view.id,
                owner: layoutKey,
                trigger,
                local: !mobileHeader,
              }),
            search: () => onMobileSearch(view.id),
          }
        : null,
    [layoutKey, mobileHeader, paneId, onMobileSearch, onRequestViews, view.id, viewsOpen, visible],
  );
  const setElement = useCallback(
    (element: HTMLDivElement | null) => {
      element?.toggleAttribute("inert", !visible);
    },
    [visible],
  );
  return (
    <div
      ref={setElement}
      id={id}
      role="tabpanel"
      aria-label={view.title}
      aria-hidden={!visible}
      hidden={!visible}
      className="dock-view-slot"
      data-dock-view={view.id}
      data-conversation-drop-body={paneId}
      data-dock-bottom-edge={bottomEdge}
      data-dock-right-edge={rightEdge}
      data-focused={focused}
      style={style}
      onPointerDownCapture={onFocus}
      onFocusCapture={onFocus}
    >
      <MobileViewNavigation.Provider value={navigation}>
        <NavigationHeader.Provider value={visible && focused}>
          <DockViewResource
            view={view}
            visible={visible}
            focused={focused}
            renderView={renderView}
          />
        </NavigationHeader.Provider>
      </MobileViewNavigation.Provider>
    </div>
  );
}

/** Layout geometry and tab chrome must not render unchanged retained resources. */
const DockViewResource = memo(
  function DockViewResource({
    view,
    visible,
    focused,
    renderView,
  }: Pick<DockWorkspaceProps, "renderView"> & { view: DockView } & DockViewVisibility) {
    return renderView(view, { visible, focused });
  },
  (previous, next) =>
    previous.renderView === next.renderView &&
    previous.visible === next.visible &&
    previous.focused === next.focused &&
    previous.view.id === next.view.id &&
    previous.view.title === next.view.title &&
    (previous.view === next.view || sameDockResource(previous.view, next.view)),
);

function DockPaneChrome({
  edges,
  prefix,
  pane,
  layout,
  style,
  hidden,
  showTabs,
  compact,
  focused,
  dragging,
  sidebarSource,
  sidebarView,
  dropTarget,
  pinnedViewIds,
  closing,
  onSelect,
  onFocus,
  onClose,
  onLayoutChange,
  onPinView,
  onUnpinView,
  onKeepView,
  openActions,
  onOpenAction,
  openMenuPaneId,
  onOpenMenuPaneChange,
}: {
  openActions?: WorkbenchOpenAction[];
  onOpenAction?: DockWorkspaceProps["onOpenAction"];
  openMenuPaneId?: string | null;
  onOpenMenuPaneChange?: (paneId: string | null) => void;
  prefix: string;
  pane: DockPane;
  layout: DockLayout;
  style: CSSProperties;
  hidden: boolean;
  showTabs: boolean;
  compact: boolean;
  focused: boolean;
  edges: SplitEdge[];
  sidebarSource?: SidebarDockSource;
  sidebarView?: DockView | null;
  dragging: "tab" | "conversation" | null;
  dropTarget: DockDropTarget | null;
  pinnedViewIds: readonly string[];
  closing: string[];
  onSelect: (id: string) => void;
  onFocus: () => void;
  onClose: (id: string) => void;
  onLayoutChange: DockWorkspaceProps["onLayoutChange"];
  onPinView: DockWorkspaceProps["onPinView"];
  onUnpinView: DockWorkspaceProps["onUnpinView"];
  onKeepView: NonNullable<DockWorkspaceProps["onKeepView"]>;
}) {
  const tabs = (compact ? layout.panes : [pane]).flatMap((owner) =>
    owner.viewIds.map((id, index) => ({ id, index, owner })),
  );
  const stripRef = useRef<HTMLDivElement>(null);
  const { active: sensor, activeNode, activeNodeRect } = useDndContext();
  const active = dragging === "tab" ? sensor : null;
  const draggingOnlyTab =
    pane.viewIds.length === 1 &&
    (active?.data.current?.paneId === pane.id ||
      (sidebarView && pane.viewIds.includes(sidebarView.id)));
  const admitted = !!sidebarSource && (compact || dropTarget?.paneId === pane.id);
  const stripPreview = admitted && dropTarget?.tabIndex !== undefined;
  const sourceIndex = tabs.findIndex((tab) =>
    stripPreview ? tab.id === sidebarView?.id : active?.id === `view:${tab.id}`,
  );
  const overlayHost = stripRef.current?.closest(".dock-workspace");
  const measureRef = useRef<HTMLDivElement>(null);
  const [sidebarWidth, setSidebarWidth] = useState(0);
  const sourceTitle = sidebarSource?.title;
  // A reused view can have its own label. Reserve its real width on drop.
  const resultTitle = sidebarView?.title ?? sourceTitle;
  const previewPinned = !!sidebarView && pinnedViewIds.includes(sidebarView.id);
  const present = sidebarSource?.present;
  useLayoutEffect(() => {
    if (!admitted) return;
    if (!stripPreview) {
      present?.({ kind: "pane" });
      return;
    }
    const face = measureRef.current;
    if (!face) return;
    const measure = () => {
      const { width, height } = face.getBoundingClientRect();
      setSidebarWidth(width);
      if (present) {
        const copy = cloneDragFace(face);
        copy.classList.add("dock-sidebar-tab-face");
        if (sourceTitle !== resultTitle && sourceTitle) {
          const label = copy.querySelector(".dock-tab-label");
          if (label) label.textContent = sourceTitle;
        }
        present({
          kind: "tab",
          copy,
          width,
          height,
          headerHeight: getComputedStyle(face.closest(".dock-pane-header")!).height,
        });
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(face);
    return () => observer.disconnect();
  }, [admitted, stripPreview, sourceTitle, resultTitle, previewPinned, present]);
  const gap = stripPreview
    ? `${sidebarWidth}px`
    : active
      ? `${activeNodeRect?.width ?? 0}px`
      : "var(--dock-header-height)";
  const tabOrder = JSON.stringify(tabs.map(({ id }) => id));
  const previousOrder = useRef(tabOrder);
  const orderChanged = previousOrder.current !== tabOrder;
  useLayoutEffect(() => {
    previousOrder.current = tabOrder;
  }, [tabOrder]);
  const firstInPane = tabs.findIndex((tab) => tab.owner.id === dropTarget?.paneId);
  const boundary =
    firstInPane >= 0
      ? firstInPane + (dropTarget?.tabIndex ?? 0)
      : dropTarget?.paneId === pane.id || (compact && dropTarget)
        ? tabs.length
        : -1;
  // Use the unshifted slots for hit testing while the tab faces move around the gap.
  const shift = (index: number) =>
    dropTarget?.tabIndex === undefined ? 0 : reorderOffset(index, sourceIndex, boundary);
  const appendPane = tabs.at(-1)?.owner ?? pane;
  const [addWidth, setAddWidth] = useState(0);
  const [overflowLeft, setOverflowLeft] = useState(false);
  const [overflowRight, setOverflowRight] = useState(false);
  const measureOverflow = useCallback(() => {
    const strip = stripRef.current;
    if (strip) {
      setAddWidth(strip.querySelector<HTMLElement>(".dock-tab-add")?.offsetWidth ?? 0);
      setOverflowLeft(strip.scrollLeft > 1);
      setOverflowRight(strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1);
    }
  }, []);
  useEffect(measureOverflow, [layout, compact, measureOverflow, showTabs]);
  useEffect(() => {
    const observer = new ResizeObserver(measureOverflow);
    const strip = stripRef.current;
    if (strip) {
      observer.observe(strip);
      for (const child of strip.children) observer.observe(child);
    }
    return () => observer.disconnect();
  }, [measureOverflow, showTabs]);
  let tabsHeader: ReactNode = null;
  if (showTabs) {
    tabsHeader = (
      <div
        className="dock-pane-header"
        data-dock-strip-target={`tabbar:${appendPane.id}`}
        data-conversation-drop-pane={appendPane.id}
        data-conversation-drop-index={appendPane.viewIds.length}
        data-overflow-left={overflowLeft}
        data-overflow-right={overflowRight}
        data-order-changed={orderChanged}
        data-previewing={!!dragging}
        style={{ "--dock-add-width": `${addWidth}px`, "--dock-gap": gap } as CSSProperties}
      >
        <WorkspaceTabsScroller
          viewportRef={stripRef}
          alignOnContentResize={!dragging}
          role="tablist"
          aria-label={`Views in ${pane.id}`}
          className="dock-tabs workspace-keyboard-focus-region"
          contentClassName="dock-tabs-content"
          onScroll={measureOverflow}
        >
          <SortableContext
            items={tabs.map(({ id }) => `view:${id}`)}
            strategy={horizontalListSortingStrategy}
          >
            {tabs.map(({ id, index: tabIndex, owner }, position) => (
              <Fragment key={id}>
                <DockTab
                  view={layout.views.find((view) => view.id === id)!}
                  pane={owner}
                  moving={dragging === "tab"}
                  sidebarLifted={stripPreview && position === sourceIndex}
                  selected={pane.selectedViewId === id}
                  index={tabIndex}
                  shift={shift(position)}
                  prefix={prefix}
                  pinned={pinnedViewIds.includes(id)}
                  onSelect={() => onSelect(id)}
                  onClose={() => onClose(id)}
                  onPin={
                    pinnedViewIds.includes(id)
                      ? onUnpinView && (() => onUnpinView(id))
                      : onPinView && (() => onPinView(id))
                  }
                  closing={closing.includes(id)}
                  insertion={dropTarget?.paneId === owner.id && dropTarget.tabIndex === tabIndex}
                  menu={
                    <DockViewMenuItems
                      edges={edges}
                      pane={owner}
                      layout={layout}
                      viewId={id}
                      closing={closing.includes(id)}
                      onClose={() => onClose(id)}
                      onKeep={
                        layout.views.find((view) => view.id === id)?.temporary
                          ? () => onKeepView(id)
                          : undefined
                      }
                      onLayoutChange={onLayoutChange}
                      pinned={pinnedViewIds.includes(id)}
                      onPin={
                        pinnedViewIds.includes(id)
                          ? onUnpinView && (() => onUnpinView(id))
                          : onPinView && (() => onPinView(id))
                      }
                    />
                  }
                  onKeep={() => onKeepView(id)}
                  onStep={(step, reorder) => {
                    if (reorder)
                      onLayoutChange((current) =>
                        moveDockView(current, id, { paneId: owner.id, index: tabIndex + step }),
                      );
                    else {
                      const target =
                        tabs[
                          (tabs.findIndex((tab) => tab.id === id) + step + tabs.length) %
                            tabs.length
                        ].id;
                      onSelect(target);
                      document.getElementById(`${prefix}-tab-${target}`)?.focus();
                    }
                  }}
                />
                {tabIndex === owner.viewIds.length - 1 && (
                  <DockTabEnd
                    pane={owner}
                    insertion={
                      dropTarget?.paneId === owner.id &&
                      dropTarget.tabIndex === owner.viewIds.length
                    }
                  />
                )}
              </Fragment>
            ))}
            {(compact ? layout.panes : [pane])
              .filter((owner) => owner.viewIds.length === 0)
              .map((owner) => (
                <DockTabEnd
                  key={owner.id}
                  pane={owner}
                  insertion={
                    dropTarget?.paneId === owner.id && dropTarget.tabIndex === owner.viewIds.length
                  }
                />
              ))}
          </SortableContext>
          {openActions && (
            <div
              className="dock-tab-add"
              style={{ marginInlineStart: `calc(${shift(tabs.length)} * var(--dock-gap))` }}
            >
              <OpenViewMenu
                actions={openActions}
                open={onOpenMenuPaneChange ? openMenuPaneId === pane.id : undefined}
                onOpenChange={
                  onOpenMenuPaneChange
                    ? (open) => onOpenMenuPaneChange(open ? pane.id : null)
                    : undefined
                }
                onSelect={(action) => (onOpenAction ? onOpenAction(pane.id, action) : action.run())}
              >
                <HeaderActionButton aria-label="Add view to pane" className="text-muted-foreground">
                  <PlusIcon className="size-3.5" />
                </HeaderActionButton>
              </OpenViewMenu>
            </div>
          )}
          {stripPreview && (
            <div
              className="dock-tab-measure"
              aria-hidden="true"
              ref={(node) => {
                if (node) node.inert = true;
              }}
            >
              <div className="dock-tab-group" data-pinned={previewPinned} ref={measureRef}>
                <DockTabControls
                  kind="conversation"
                  title={resultTitle ?? "Conversation"}
                  selected
                  pinned={previewPinned}
                  canPin={previewPinned ? !!onUnpinView : !!onPinView}
                />
              </div>
            </div>
          )}
        </WorkspaceTabsScroller>
        {active && sourceIndex >= 0 && activeNode && overlayHost && (
          <DragSourceOverlay container={overlayHost}>
            <DockTabGhost slot={activeNode} />
          </DragSourceOverlay>
        )}
      </div>
    );
  }
  return (
    <section
      className="dock-pane"
      data-pane-id={pane.id}
      data-focused={focused}
      style={style}
      hidden={hidden}
      onPointerDownCapture={onFocus}
      onFocusCapture={onFocus}
    >
      {tabsHeader}
      {!pane.viewIds.length && openActions && (
        <div
          data-conversation-drop-body={pane.id}
          className="pointer-events-auto absolute inset-x-0 bottom-0 top-[var(--dock-header-height)]"
        >
          <EmptyDockPane
            actions={openActions}
            onSelect={(action) => (onOpenAction ? onOpenAction(pane.id, action) : action.run())}
          />
        </div>
      )}
      {dragging && (
        <div className="dock-drop-overlay">
          <DockDropZone paneId={pane.id} dropTarget={dropTarget} />
          {!draggingOnlyTab &&
            edges.map((edge) => (
              <DockDropZone key={edge} paneId={pane.id} edge={edge} dropTarget={dropTarget} />
            ))}
        </div>
      )}
    </section>
  );
}

function DockTab({
  view,
  pane,
  index,
  selected,
  moving,
  sidebarLifted,
  prefix,
  pinned,
  onSelect,
  onStep,
  onClose,
  onKeep,
  onPin,
  closing,
  insertion,
  shift,
  menu,
}: {
  view: DockView;
  pane: DockPane;
  index: number;
  selected: boolean;
  moving: boolean;
  sidebarLifted: boolean;
  prefix: string;
  pinned: boolean;
  onSelect: () => void;
  onStep: (step: number, reorder: boolean) => void;
  onClose: () => void;
  onKeep: () => void;
  closing: boolean;
  onPin?: () => void;
  insertion: boolean;
  shift: number;
  menu: ReactNode;
}) {
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, isDragging } = useSortable({
    id: `view:${view.id}`,
    data: { type: "dock-tab", viewId: view.id, paneId: pane.id, index },
  });
  const groupRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (selected) groupRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected]);
  return (
    <div
      className="dock-tab-slot"
      ref={setNodeRef}
      data-dock-strip-target={`view:${view.id}`}
      data-conversation-drop-pane={pane.id}
      data-conversation-drop-index={index}
      style={{ "--dock-tab-shift": `calc(${shift} * var(--dock-gap))` } as CSSProperties}
    >
      <ContextMenu>
        <ContextMenuTrigger asChild touchDrag disabled={moving}>
          <div
            ref={groupRef}
            {...middleClickHandlers(() => {
              if (!closing && !moving) onClose();
            })}
            className="dock-tab-group"
            data-dock-strip-target={`view:${view.id}`}
            data-workspace-tab
            data-pinned={pinned}
            data-lifted={sidebarLifted || (moving && isDragging)}
            data-insertion={insertion}
            data-conversation-drop-pane={pane.id}
            data-conversation-drop-index={index}
            onFocus={(event) => {
              if (event.target.matches(":focus-visible"))
                event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
            }}
            onPointerDownCapture={(event) => {
              if (event.pointerType) event.currentTarget.dataset.input = event.pointerType;
            }}
            onPointerMoveCapture={(event) => {
              if (event.pointerType === "mouse" || event.pointerType === "pen")
                event.currentTarget.dataset.input = event.pointerType;
            }}
            onKeyDownCapture={(event) => {
              event.currentTarget.dataset.input = "keyboard";
            }}
          >
            <DockTabControls
              kind={view.kind}
              title={view.title}
              selected={selected}
              pinned={pinned}
              temporary={view.temporary}
              canPin={!!onPin}
              closing={closing}
              onPin={() => {
                if (groupRef.current?.dataset.input === "touch") onSelect();
                else onPin?.();
              }}
              onClose={onClose}
              buttonProps={{
                ...attributes,
                ...listeners,
                ref: setActivatorNodeRef,
                id: `${prefix}-tab-${view.id}`,
                "aria-controls": `${prefix}-view-${view.id}`,
                onClick: onSelect,
                onDoubleClick: () => {
                  if (view.temporary && !closing && !moving) onKeep();
                },
                onKeyDown: (event) => {
                  if (!moving && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
                    event.preventDefault();
                    onStep(event.key === "ArrowLeft" ? -1 : 1, event.altKey);
                  } else if (
                    !moving &&
                    (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
                  ) {
                    event.preventDefault();
                    const bounds = event.currentTarget.getBoundingClientRect();
                    event.currentTarget.dispatchEvent(
                      new MouseEvent("contextmenu", {
                        bubbles: true,
                        clientX: bounds.left,
                        clientY: bounds.bottom,
                      }),
                    );
                  } else if (moving || event.key !== "Enter") {
                    // Enter activates the button; Space starts a keyboard drag.
                    listeners?.onKeyDown?.(event);
                  }
                },
              }}
              dragging={moving && isDragging}
            />
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>{menu}</ContextMenuContent>
      </ContextMenu>
    </div>
  );
}

function DockTabControls({
  kind,
  title,
  selected,
  pinned,
  temporary,
  canPin,
  closing,
  dragging,
  buttonProps,
  onPin,
  onClose,
}: {
  kind: DockView["kind"];
  title: string;
  selected: boolean;
  pinned: boolean;
  temporary?: true;
  canPin: boolean;
  closing?: boolean;
  dragging?: boolean;
  buttonProps?: ComponentProps<"button">;
  onPin?: () => void;
  onClose?: () => void;
}) {
  return (
    <>
      {(canPin || pinned) && (
        <TooltipButton
          type="button"
          className="dock-tab-pin"
          aria-label={`${pinned ? "Unpin" : "Pin"} ${title}`}
          aria-pressed={pinned}
          disabled={!canPin}
          tooltip={pinned ? "Return to this chat’s layout" : "Keep open across chats"}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onPin?.();
          }}
        >
          <Pin size={14} fill={pinned ? "currentColor" : "none"} />
        </TooltipButton>
      )}
      <button
        {...buttonProps}
        type="button"
        className="dock-tab"
        role="tab"
        aria-selected={selected}
        aria-description={temporary ? "Temporary preview" : undefined}
        data-temporary={temporary}
        tabIndex={0}
        data-dragging={dragging}
      >
        <span className="dock-tab-type-icon" aria-hidden="true">
          <WorkbenchViewIcon kind={kind} />
        </span>
        <span className="dock-tab-label">{title}</span>
      </button>
      <CloseButton
        className="dock-tab-close"
        aria-label={`Close ${title}`}
        disabled={closing}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onClose?.();
        }}
      />
    </>
  );
}

function DockTabGhost({ slot }: { slot: HTMLElement }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const face = slot.querySelector<HTMLElement>(".dock-tab-group");
    if (!face || !host.current) return;
    const copy = cloneDragFace(face);
    copy.classList.add("dock-tab-ghost");
    copy.removeAttribute("data-lifted");
    copy.removeAttribute("data-insertion");
    copy.dataset.focused = face.closest(".dock-pane")?.getAttribute("data-focused") ?? "false";
    copy.dataset.dragFocus = String(face.matches(":has(:focus-visible)"));
    host.current.append(copy);
    return () => copy.remove();
  }, [slot]);
  return <div ref={host} aria-hidden="true" className="size-full bg-[var(--workspace-content)]" />;
}

function DockViewMenuItems({
  edges,
  pane,
  layout,
  viewId,
  closing,
  onClose,
  onKeep,
  onLayoutChange,
  pinned,
  onPin,
}: {
  pane: DockPane;
  layout: DockLayout;
  viewId: string;
  edges: SplitEdge[];
  closing: boolean;
  onClose: () => void;
  onKeep?: () => void;
  onLayoutChange: DockWorkspaceProps["onLayoutChange"];
  pinned: boolean;
  onPin?: () => void;
}) {
  const index = pane.viewIds.indexOf(viewId);
  const move = (paneId: string, edge?: SplitEdge, targetIndex?: number) =>
    onLayoutChange((current) =>
      moveDockView(current, viewId, { paneId, edge, index: targetIndex }),
    );
  return (
    <>
      <ContextMenuItem disabled={index <= 0} onSelect={() => move(pane.id, undefined, index - 1)}>
        Move tab left
      </ContextMenuItem>
      <ContextMenuItem
        disabled={index === pane.viewIds.length - 1}
        onSelect={() => move(pane.id, undefined, index + 1)}
      >
        Move tab right
      </ContextMenuItem>
      {pane.viewIds.length > 1 &&
        edges.map((edge) => (
          <ContextMenuItem key={edge} onSelect={() => move(pane.id, edge)}>
            Split {edge === "bottom" ? "down" : edge}
          </ContextMenuItem>
        ))}
      {layout.panes
        .filter((target) => target.id !== pane.id)
        .map((target) => (
          <ContextMenuItem key={target.id} onSelect={() => move(target.id)}>
            Move to{" "}
            {layout.views.find((view) => view.id === target.selectedViewId)?.title ?? target.id}
          </ContextMenuItem>
        ))}
      {onPin && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={onPin}>
            {pinned ? "Unpin from shared area" : "Keep open across chats"}
          </ContextMenuItem>
        </>
      )}
      {onKeep && (
        <ContextMenuItem disabled={closing} onSelect={onKeep}>
          Keep open
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem disabled={closing} onSelect={onClose}>
        Close view
      </ContextMenuItem>
    </>
  );
}

function DockTabEnd({ pane, insertion }: { pane: DockPane; insertion: boolean }) {
  const { setNodeRef } = useDroppable({
    id: `tabbar:${pane.id}`,
    data: { type: "dock-tabbar", paneId: pane.id, index: pane.viewIds.length },
  });
  return (
    <div
      ref={setNodeRef}
      className="dock-tab-end"
      data-dock-strip-target={`tabbar:${pane.id}`}
      data-insertion={insertion}
      data-conversation-drop-pane={pane.id}
      data-conversation-drop-index={pane.viewIds.length}
    />
  );
}

function DockPlacementPreview({
  layout,
  target,
  compact,
  external,
  externalViewId,
}: {
  layout: DockLayout;
  target: DockDropTarget | null;
  compact: boolean;
  external: boolean;
  externalViewId?: string;
}) {
  const { active } = useDndContext();
  if (!target || target.tabIndex !== undefined) return null;
  const rect =
    compact && !target.edge
      ? fullRect
      : projectedDockRect(layout, target, external ? externalViewId : active?.data.current?.viewId);
  return rect ? (
    <DropTargetSurface
      className="dock-placement-preview"
      data-pane-id={target.paneId}
      data-edge={target.edge ?? "center"}
      style={rectStyle(rect)}
      aria-hidden="true"
    />
  ) : null;
}

function DockDropZone({
  paneId,
  edge,
  dropTarget,
}: {
  paneId: string;
  edge?: SplitEdge;
  dropTarget: DockDropTarget | null;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: `drop:${paneId}:${edge ?? "center"}`,
    data: { type: "dock-drop", paneId, edge },
  });
  const over =
    isOver ||
    (dropTarget?.paneId === paneId && dropTarget.edge === edge && dropTarget.index === undefined);
  return (
    <div
      ref={setNodeRef}
      className="dock-drop-zone"
      data-conversation-drop-pane={paneId}
      data-edge={edge ?? "center"}
      data-over={over}
    />
  );
}

function DockDivider({
  divider,
  minimum,
  containerRef,
  onResize,
  onCommit,
}: {
  divider: TerminalDivider;
  minimum: number;
  containerRef: RefObject<HTMLDivElement | null>;
  onResize: (ratio: number, final: boolean) => void;
  onCommit: () => void;
}) {
  const { axis, area, ratio } = divider;
  const adjust = (next: number, final: boolean) =>
    onResize(Math.max(minimum, Math.min(1 - minimum, next)), final);
  const [resizing, setResizing] = useState(false);
  const commit = () => {
    setResizing(false);
    onCommit();
  };
  const columns = axis === "columns";
  const offset = columns ? area.left + area.width * ratio : area.top + area.height * ratio;
  return (
    <div
      role="separator"
      aria-label="Resize panes"
      aria-orientation={columns ? "vertical" : "horizontal"}
      aria-valuemin={Math.round(100 * minimum)}
      aria-valuemax={Math.round(100 * (1 - minimum))}
      aria-valuenow={Math.round(offset)}
      tabIndex={0}
      className="dock-divider"
      data-resizing={resizing}
      style={
        columns
          ? {
              left: `calc(${offset}% - 3px)`,
              top: `${area.top}%`,
              height: `${area.height}%`,
              width: 7,
              cursor: "col-resize",
            }
          : {
              top: `calc(${offset}% - 3px)`,
              left: `${area.left}%`,
              width: `${area.width}%`,
              height: 7,
              cursor: "row-resize",
            }
      }
      onPointerDown={(event) => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        setResizing(true);
      }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId) || !containerRef.current)
          return;
        const bounds = containerRef.current.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return;
        const position = columns
          ? ((event.clientX - bounds.left) / bounds.width) * 100
          : ((event.clientY - bounds.top) / bounds.height) * 100;
        adjust(
          columns ? (position - area.left) / area.width : (position - area.top) / area.height,
          false,
        );
      }}
      onPointerUp={commit}
      onPointerCancel={commit}
      onLostPointerCapture={commit}
      onKeyDown={(event) => {
        const step = columns
          ? { ArrowLeft: -1, ArrowRight: 1 }[event.key]
          : { ArrowUp: -1, ArrowDown: 1 }[event.key];
        if (step !== undefined) {
          event.preventDefault();
          adjust(ratio + (step * 5) / (columns ? area.width : area.height), true);
        }
      }}
    />
  );
}

/** Focused-pane cycling is shared by menu/keyboard callers and never changes the layout owner. */
export function stepFocusedPaneView(layout: DockLayout, step: -1 | 1): DockLayout {
  const pane = layout.panes.find((item) => item.id === layout.focusedPaneId);
  if (!pane?.viewIds.length) return layout;
  const index = pane.viewIds.indexOf(pane.selectedViewId ?? "");
  const next = pane.viewIds[(index + step + pane.viewIds.length) % pane.viewIds.length];
  return selectDockView(layout, next);
}
