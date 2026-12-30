// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { createContext, useState, type ReactNode } from "react";
import { Columns2, Columns3, Grid2X2, Pin, Rows2, Square } from "lucide-react";
import { CloseButton } from "@/components/CloseButton";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { MenuItem } from "@/components/ui/menu-item";
import { CONTROL_FOCUS_CLASS } from "@/lib/designContract";
import { terminalLayoutKeys } from "@/lib/terminalSplitLayout";
import type { DockWorkspaceProps } from "./DockWorkspace";
import { dockPaneForView, dockPresets } from "./dockLayout";
import {
  COMPACT_DOCK_WIDTH,
  collapseDock,
  dockPresetsFor,
  isStacked,
  type DockViewport,
} from "./dockViewport";
import { WorkbenchViewIcon } from "./viewIcons";

export interface ViewsRequest {
  viewId: string;
  owner?: string;
  trigger: HTMLButtonElement;
}

export const MobileViewNavigation = createContext<{
  expanded: boolean;
  open: (trigger: HTMLButtonElement) => void;
  search: () => void;
} | null>(null);

const presetIcons = {
  single: Square,
  rows: Rows2,
  columns: Columns2,
  thirds: Columns3,
  grid: Grid2X2,
};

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
  const source = dockPaneForView(layout, request.viewId)!;
  const [destination, setDestination] = useState(source.id);
  const panes = terminalLayoutKeys(layout.tree!).map((id) =>
    layout.panes.find((pane) => pane.id === id)!,
  );
  const target = panes.find((pane) => pane.id === destination) ?? source;
  const presets = onLayoutPreset ? dockPresetsFor(layout, size) : [];
  const split = panes.length > 1;
  const collapsed = dock.compact ?? collapseDock(layout, size);
  const cancel = () => {
    onDismiss();
    onComplete(false);
  };
  const paneName = (index: number) => {
    if (isStacked(layout)) return index === 0 ? "Top pane" : "Bottom pane";
    if (panes.length === 2) return index === 0 ? "Left pane" : "Right pane";
    return `Pane ${index + 1}`;
  };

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
            return pane.viewIds.map((id) => {
              const view = layout.views.find((item) => item.id === id)!;
              const pinned = !!dock.pinnedViewIds?.includes(id);
              const toggle = pinned ? dock.onUnpinView : dock.onPinView;
              const selected = id === pane.selectedViewId;
              const busy = closing.includes(id);
              return (
                <div key={id} data-selected={pane === target && selected} className={viewRow}>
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
                    <span className="min-w-0 [overflow-wrap:anywhere]">{view.title}</span>
                    {split && (
                      <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                        {place}
                      </span>
                    )}
                  </Action>
                  {toggle && (
                    <HeaderActionButton
                      aria-label={`${pinned ? "Unpin" : "Pin"} ${view.title}`}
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
                </div>
              );
            });
          })}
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
                    {preset === "rows" && size.width <= COMPACT_DOCK_WIDTH
                      ? "Split down"
                      : dockPresets[preset]}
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
