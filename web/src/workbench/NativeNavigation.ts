// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useNativeSurface, type NativeAction, type NativeHandler } from "@/lib/nativeWorkspace";
import { terminalLayoutKeys } from "@/lib/terminalSplitLayout";
import type { ActionCommand } from "@/shell/contextSearch/actions";
import type { DockWorkspaceProps } from "./DockWorkspace";
import { keepDockView, moveDockView } from "./dockLayout";
import { collapseDock, dockPresetsFor, splitEdges, type DockViewport } from "./dockViewport";
import { viewsPaneName, viewsPresetLabel } from "./MobileViewsSheet";
import { useNavigationBindings, type NavigationBindings } from "./NativeNavigationBindings";

export interface NavigationActions {
  commands: readonly ActionCommand[];
  parent?: string | null;
  openParent: (id: string) => void;
  search: (query: string) => void;
  palette: () => void;
  showWeb: (controls: "sidebar" | "tools" | "popover") => void;
}

interface NavigationDock {
  dock: DockWorkspaceProps;
  size: DockViewport;
  closing: string[];
  select: (id: string) => void;
  close: (id: string) => Promise<boolean>;
  label: string;
}

export function navigationViews({ dock, size, closing, select, close }: NavigationDock) {
  const { layout, onLayoutChange, onLayoutPreset, onOpenAction, openActions } = dock;
  const byID = new Map(layout.views.map((view) => [view.id, view]));
  const panes = (layout.tree ? terminalLayoutKeys(layout.tree) : []).map((id, index) => {
    const pane = layout.panes.find((candidate) => candidate.id === id)!;
    return {
      id,
      name: viewsPaneName(layout, index),
      edges: pane.viewIds.length > 1 ? splitEdges(layout, size, id) : [],
      views: pane.viewIds.map((viewID) => {
        const view = byID.get(viewID)!;
        const pinned = !!dock.pinnedViewIds?.includes(viewID);
        return {
          id: viewID,
          title: view.title,
          kind: view.kind,
          selected: pane.selectedViewId === viewID,
          busy: closing.includes(viewID),
          temporary: !!view.temporary,
          pinned,
          canPin: !!(pinned ? dock.onUnpinView : dock.onPinView),
        };
      }),
    };
  });
  const presets = onLayoutPreset ? dockPresetsFor(layout, size) : [];
  const state = {
    panes,
    focused: layout.focusedPaneId,
    collapsed: panes.length > 1 && (dock.compact ?? collapseDock(layout, size)),
    presets: presets.map((id) => ({ id, label: viewsPresetLabel(id, size) })),
    actions: (openActions ?? [])
      .filter((action) => !action.disabled)
      .map(({ id, label }) => ({ id, label })),
  };

  const handle: NativeHandler = ({ type, id, value, detail, index }) => {
    if (!id) return false;
    if (type === "layout") {
      const preset = presets.find((item) => item === id);
      if (!preset || !onLayoutPreset) return false;
      onLayoutPreset(preset);
      return true;
    }
    const pane = panes.find((candidate) => candidate.id === value);
    if (!pane) return false;
    if (type === "open") {
      const action = openActions?.find((item) => item.id === id && !item.disabled);
      if (!action) return false;
      // The pane override, including the deferred new-chat flow, belongs to WorkbenchShell.
      if (onOpenAction) onOpenAction(pane.id, action);
      else action.run();
      return true;
    }
    const view = pane.views.find((candidate) => candidate.id === id);
    if (!view || view.busy) return false;
    if (type === "select") select(id);
    else if (type === "close") return close(id);
    else if (type === "pin" && !view.pinned && dock.onPinView) dock.onPinView(id);
    else if (type === "unpin" && view.pinned && dock.onUnpinView) dock.onUnpinView(id);
    else if (type === "keep" && view.temporary) {
      if (dock.onKeepView) dock.onKeepView(id);
      else onLayoutChange((current) => keepDockView(current, id));
    } else if (type === "split") {
      const edge = pane.edges.find((candidate) => candidate === detail);
      if (!edge) return false;
      onLayoutChange((current) => moveDockView(current, id, { paneId: pane.id, edge }));
    } else if (type === "move") {
      const target = panes.find((candidate) => candidate.id === detail);
      if (!target || (target === pane && index === undefined)) return false;
      if (
        index !== undefined &&
        (!Number.isSafeInteger(index) ||
          index < 0 ||
          index > target.views.length - Number(target === pane) ||
          target.views[index]?.id === id)
      )
        return false;
      onLayoutChange((current) => moveDockView(current, id, { paneId: target.id, index }));
    } else return false;
    return true;
  };
  return { state, handle };
}

const chatActions = new Set([
  "chat",
  "pinChat",
  "unpinChat",
  "archiveChat",
  "restoreChat",
  "chatMenu",
  "branch",
]);
const headerCommands = new Set(["conversation-info", "conversation-share", "conversation-branch"]);

export function navigationOffer(
  source: NavigationDock,
  bindings: NavigationBindings,
  actions: NavigationActions,
) {
  const { dock, label: title } = source;
  const { layout } = dock;
  const list = bindings.list.get("chats");
  const pane = layout.panes.find((candidate) => candidate.id === layout.focusedPaneId);
  const view = layout.views.find((candidate) => candidate.id === pane?.selectedViewId);
  const conversation =
    view?.kind === "conversation" && typeof view.resource.conversationId === "string"
      ? view.resource.conversationId
      : undefined;
  const draft =
    view?.kind === "conversation" && typeof view.resource.draftId === "string"
      ? view.resource.draftId
      : undefined;
  if (
    !list?.state.ready ||
    !pane ||
    !layout.tree ||
    (dock.fullScreenDraft && (!draft || conversation || layout.views.length !== 1)) ||
    dock.active === false ||
    view?.resource.unavailableReason ||
    (view?.kind === "conversation" && !conversation && !draft) ||
    !Number.isFinite(source.size.width) ||
    !Number.isFinite(source.size.height) ||
    source.size.width <= 0 ||
    source.size.height <= 0
  )
    return null;
  const { groups, filter, filters, more, loading } = list.state;
  const visible = new Set(groups.flatMap((group) => group.ids));
  const sections = groups.map(({ ids, ...group }) => ({
    ...group,
    rows: ids.flatMap((id) => {
      const row = bindings.rows.get(id);
      return row ? [row.state] : [];
    }),
  }));
  const views = navigationViews(source);
  const usage = conversation ? bindings.usage.get(conversation) : undefined;
  const bell = bindings.bell.get("bell");
  if (usage?.state.open || bell?.state.open) return null;
  const commands = conversation
    ? actions.commands.filter((item) => headerCommands.has(item.id))
    : [];
  const state = {
    title: layout.panes.length === 1 ? view?.title || title : title,
    sections,
    filter,
    filters,
    more,
    loading,
    views: views.state,
    parent: conversation ? actions.parent : undefined,
    commands: commands.map(({ id, label }) => ({ id, label })),
    usage: usage?.state.meters,
    unread: bell?.state.unread,
  };

  const handle: NativeHandler = (action: NativeAction) => {
    const { type, id, value } = action;
    if (chatActions.has(type)) {
      if (!id || !visible.has(id)) return false;
      const row = bindings.rows.get(id);
      if (!row) return false;
      if (type === "branch") return row.state.expanded !== undefined && list.handle(action);
      if (type === "chatMenu") {
        if (!row.state.canManage) return false;
        actions.showWeb("sidebar");
      }
      return row.handle(action);
    }
    if (["filter", "moreChats", "group", "newChat"].includes(type)) return list.handle(action);
    if (type === "search" && typeof value === "string") actions.search(value);
    else if (type === "palette") actions.palette();
    else if (type === "web" || type === "sidebar")
      actions.showWeb(type === "sidebar" ? "sidebar" : "tools");
    else if (type === "parent" && id && id === state.parent) actions.openParent(id);
    else if (type === "command") {
      const command = commands.find((item) => item.id === id);
      if (!command) return false;
      command.run();
    } else if (type === "usage" || type === "notifications") {
      const binding = type === "usage" ? usage : bell;
      if (!binding || binding.state.open) return false;
      actions.showWeb("popover");
      return binding.handle(action);
    } else return views.handle(action);
    return true;
  };
  return {
    scope: JSON.stringify([dock.layoutKey, pane.id, view?.id, conversation]),
    state,
    handle,
  };
}

export function useNativeNavigation(source: NavigationDock, enabled: boolean) {
  const bindings = useNavigationBindings();
  const actions = source.dock.navigation;
  const offer = enabled && bindings && actions ? navigationOffer(source, bindings, actions) : null;
  return useNativeSurface(
    "navigation",
    offer?.scope ?? null,
    offer?.state ?? null,
    offer?.handle ?? (() => false),
  );
}
