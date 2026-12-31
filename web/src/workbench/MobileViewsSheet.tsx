// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { createContext, useState, type ReactNode } from "react";
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
  ChevronDownIcon,
  Columns2,
  Columns3,
  Grid2X2,
  GripVertical,
  Pin,
  Rows2,
  Square,
} from "lucide-react";
import { CloseButton } from "@/components/CloseButton";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { MenuItem } from "@/components/ui/menu-item";
import { CONTROL_FOCUS_CLASS } from "@/lib/designContract";
import { TAB_MOUSE_SENSOR_OPTIONS } from "@/lib/dragFace";
import { terminalLayoutKeys } from "@/lib/terminalSplitLayout";
import type { DockWorkspaceProps } from "./DockWorkspace";
import {
  dockPaneForView,
  dockPresets,
  keepDockView,
  moveDockView,
  type DockLayout,
  type DockPreset,
  type DockPlacement,
  type DockView,
} from "./dockLayout";
import {
  COMPACT_DOCK_WIDTH,
  collapseDock,
  dockPresetsFor,
  isStacked,
  splitEdges,
  type DockViewport,
} from "./dockViewport";
import { WorkbenchViewIcon } from "./viewIcons";

export interface ViewsRequest {
  local?: boolean;
  paneId: string;
  viewId: string | null;
  owner?: string;
  trigger: HTMLButtonElement;
}

export const MobileViewNavigation = createContext<{
  header?: HTMLElement | null;
  expanded: boolean;
  open: (trigger: HTMLButtonElement) => void;
  search: () => void;
} | null>(null);

export function MobileViewsTrigger({
  expanded,
  open,
  children,
}: {
  expanded: boolean;
  open: (trigger: HTMLButtonElement) => void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-views-trigger
      className="h-[calc(var(--density-header-height)-4px)] min-w-11 shrink gap-1 border-0 px-0 text-sm"
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-description="Switch or open views"
      onClick={(event) => open(event.currentTarget)}
    >
      <span className="min-w-0 truncate">{children}</span>
      <ChevronDownIcon aria-hidden data-icon-size="custom" className="size-3" />
    </Button>
  );
}

const presetIcons = {
  single: Square,
  rows: Rows2,
  columns: Columns2,
  thirds: Columns3,
  grid: Grid2X2,
};

export function viewsPaneName(layout: DockLayout, index: number) {
  if (isStacked(layout)) return index === 0 ? "Top pane" : "Bottom pane";
  if (layout.panes.length === 2) return index === 0 ? "Left pane" : "Right pane";
  return `Pane ${index + 1}`;
}

export function viewsPresetLabel(preset: DockPreset, size: DockViewport) {
  return preset === "rows" && size.width <= COMPACT_DOCK_WIDTH ? "Split down" : dockPresets[preset];
}

const viewRow =
  "flex items-center rounded-md data-[selected=true]:bg-accent data-[selected=true]:inset-ring data-[selected=true]:inset-ring-primary/35";

function Action({
  children,
  onClick,
  disabled,
  current,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  current?: boolean;
}) {
  return (
    <MenuItem
      asChild
      density="appearance"
      className={`w-full text-left active:bg-muted aria-[current=true]:font-medium disabled:opacity-50 ${CONTROL_FOCUS_CLASS}`}
    >
      <button type="button" aria-current={current} disabled={disabled} onClick={onClick}>
        {children}
      </button>
    </MenuItem>
  );
}

function Group({ children }: { children: ReactNode }) {
  return (
    <h3 className="mt-(--popup-item-gap) border-t px-(--list-row-padding-inline) pt-(--popup-inset) pb-(--popup-text-gap) text-xs font-medium text-muted-foreground">
      {children}
    </h3>
  );
}

function ViewRow({
  view,
  selected,
  disabled,
  children,
  moves,
  onStep,
}: {
  view: DockView;
  selected: boolean;
  disabled: boolean;
  children: ReactNode;
  moves?: ReactNode;
  onStep: (step: number) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: view.id, disabled: disabled || !moves });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: transform ? `translateY(${transform.y}px)` : undefined, transition }}
      className={isDragging ? "relative z-10 rounded-md bg-popover shadow-menu" : undefined}
      onKeyDown={(event) => {
        if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
          event.preventDefault();
          onStep(event.key === "ArrowLeft" ? -1 : 1);
        }
      }}
    >
      <div data-selected={selected} className={viewRow}>
        {children}
        {moves && (
          <HeaderActionButton
            ref={setActivatorNodeRef}
            {...listeners}
            aria-label={`Move ${view.title}`}
            aria-expanded={expanded}
            aria-description="Drag to reorder or press for placement options"
            className="touch-none cursor-grab active:cursor-grabbing"
            disabled={disabled}
            onClick={() => setExpanded(!expanded)}
          >
            <GripVertical />
          </HeaderActionButton>
        )}
      </div>
      {expanded && moves}
    </div>
  );
}

export function MobileViewsSheet({
  request,
  dock,
  size,
  closing,
  onSelect,
  onCloseView,
  onDismiss,
  onComplete,
}: {
  request: ViewsRequest;
  dock: DockWorkspaceProps;
  size: DockViewport;
  closing: string[];
  onSelect: (id: string) => void;
  onCloseView: (id: string) => Promise<boolean>;
  onDismiss: () => void;
  onComplete: (applied: boolean) => void;
}) {
  const { layout, onLayoutPreset, openActions, onOpenAction } = dock;
  const source = layout.panes.find((pane) => pane.id === request.paneId)!;
  const [destination, setDestination] = useState(source.id);
  const panes = terminalLayoutKeys(layout.tree!).map((id) =>
    layout.panes.find((pane) => pane.id === id)!,
  );
  const target = panes.find((pane) => pane.id === destination) ?? source;
  const order = panes.flatMap((pane) => pane.viewIds);
  const sensors = useSensors(useSensor(PointerSensor, TAB_MOUSE_SENSOR_OPTIONS));
  const move = (id: string, placement: DockPlacement) => {
    onDismiss();
    dock.onLayoutChange((current) => moveDockView(current, id, placement));
    onComplete(true);
  };
  const presets = onLayoutPreset ? dockPresetsFor(layout, size) : [];
  const split = panes.length > 1;
  const collapsed = dock.compact ?? collapseDock(layout, size);
  const cancel = () => {
    onDismiss();
    onComplete(false);
  };
  const paneName = (index: number) => viewsPaneName(layout, index);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className="left-0 flex max-w-full translate-x-0 translate-y-0 flex-col gap-0 rounded-t-3xl rounded-b-none p-(--popup-inset) sm:max-w-full"
        style={{
          top: "auto",
          bottom: "calc(100dvh - var(--triune-viewport-height, 100dvh))",
          maxHeight:
            "calc(var(--triune-viewport-height, 100dvh) - var(--triune-safe-top, 0px) - var(--density-header-height) - var(--popup-inset))",
          paddingBottom: "max(1rem, var(--triune-inset-bottom, 0px))",
          paddingLeft: "max(var(--popup-inset), var(--triune-safe-left, 0px))",
          paddingRight: "max(var(--popup-inset), var(--triune-safe-right, 0px))",
        }}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <div className="flex items-center justify-between pl-(--list-row-padding-inline)">
          <DialogTitle className="min-h-0 pr-0 text-base leading-none">Views</DialogTitle>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-(--list-row-min-height)"
            onClick={cancel}
          >
            Done
          </Button>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain">
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={({ active, over }) => {
              if (!over || active.id === over.id) return;
              const targetId = String(over.id);
              const pane = dockPaneForView(layout, targetId);
              if (pane)
                move(String(active.id), { paneId: pane.id, index: pane.viewIds.indexOf(targetId) });
            }}
          >
            <SortableContext items={order} strategy={verticalListSortingStrategy}>
              {panes.map((pane, index) => {
                const place = paneName(index);
                if (!pane.viewIds.length)
                  return (
                    <div key={pane.id} data-selected={pane === target} className={viewRow}>
                      <Action current={pane === target} onClick={() => setDestination(pane.id)}>
                        <Square className="size-4 text-muted-foreground" />
                        Empty
                        <span className="ml-auto text-xs text-muted-foreground">{place}</span>
                      </Action>
                    </div>
                  );
                return pane.viewIds.map((id, position) => {
                  const view = layout.views.find((item) => item.id === id)!;
                  const pinned = !!dock.pinnedViewIds?.includes(id);
                  const toggle = pinned ? dock.onUnpinView : dock.onPinView;
                  const selected = id === pane.selectedViewId;
                  const busy = closing.includes(id);
                  const step = (direction: number) => {
                    const next = position + direction;
                    if (next >= 0 && next < pane.viewIds.length)
                      move(id, { paneId: pane.id, index: next });
                  };
                  return (
                    <ViewRow
                      key={id}
                      view={view}
                      selected={pane === target && selected}
                      disabled={busy}
                      onStep={step}
                      moves={
                        (split || order.length > 1 || view.temporary) && (
                          <>
                            {position > 0 && <Action onClick={() => step(-1)}>Move up</Action>}
                            {position < pane.viewIds.length - 1 && (
                              <Action onClick={() => step(1)}>Move down</Action>
                            )}
                            {panes.map(
                              (other, otherIndex) =>
                                other !== pane && (
                                  <Action
                                    key={other.id}
                                    onClick={() => move(id, { paneId: other.id })}
                                  >
                                    Move to {paneName(otherIndex).toLowerCase()}
                                  </Action>
                                ),
                            )}
                            {pane.viewIds.length > 1 &&
                              splitEdges(layout, size, pane.id).map((edge) => (
                                <Action
                                  key={edge}
                                  onClick={() => move(id, { paneId: pane.id, edge })}
                                >
                                  Move to a new pane {edge === "bottom" ? "below" : edge}
                                </Action>
                              ))}
                            {view.temporary && (
                              <Action
                                onClick={() => {
                                  if (dock.onKeepView) dock.onKeepView(id);
                                  else dock.onLayoutChange((current) => keepDockView(current, id));
                                }}
                              >
                                Keep open
                              </Action>
                            )}
                          </>
                        )
                      }
                    >
                      <Action
                        current={pane === target && selected}
                        disabled={busy}
                        onClick={() => {
                          if (split && selected && !collapsed) setDestination(pane.id);
                          else {
                            onDismiss();
                            onSelect(id);
                            onComplete(true);
                          }
                        }}
                      >
                        <WorkbenchViewIcon kind={view.kind} />
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {view.title}
                          {split && (
                            <span className="block text-xs text-muted-foreground">{place}</span>
                          )}
                        </span>
                      </Action>
                      {toggle && (
                        <HeaderActionButton
                          aria-label={`${pinned ? "Unpin" : "Pin"} ${view.title}`}
                          aria-pressed={pinned}
                          disabled={busy}
                          onClick={() => toggle(id)}
                        >
                          <Pin fill={pinned ? "currentColor" : "none"} />
                        </HeaderActionButton>
                      )}
                      <CloseButton
                        aria-label={`Close ${view.title}`}
                        disabled={busy}
                        onClick={() => {
                          onDismiss();
                          void onCloseView(id).then(onComplete);
                        }}
                      />
                    </ViewRow>
                  );
                });
              })}
            </SortableContext>
          </DndContext>
          {!!openActions?.length && (
            <>
              <Group>
                {split ? `Open in ${paneName(panes.indexOf(target)).toLowerCase()}` : "Open view"}
              </Group>
              {openActions.map((action) => (
                <Action
                  key={action.id}
                  disabled={action.disabled}
                  onClick={() => {
                    onDismiss();
                    if (onOpenAction) onOpenAction(target.id, action, onComplete);
                    else {
                      action.run();
                      onComplete(true);
                    }
                  }}
                >
                  <action.icon className="size-4 shrink-0 text-muted-foreground" />
                  {action.label}
                </Action>
              ))}
            </>
          )}
          {!!presets.length && (
            <>
              <Group>Layout</Group>
              {presets.map((preset) => {
                const Icon = presetIcons[preset];
                return (
                  <Action
                    key={preset}
                    onClick={() => {
                      onDismiss();
                      onLayoutPreset?.(preset);
                      onComplete(true);
                    }}
                  >
                    <Icon className="size-4 text-muted-foreground" />
                    {viewsPresetLabel(preset, size)}
                  </Action>
                );
              })}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
