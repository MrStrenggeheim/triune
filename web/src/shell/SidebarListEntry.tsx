// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { createElement, forwardRef, type ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";
import { pointerInputProps } from "./sidebarPointerInteraction";
import {
  SIDEBAR_ACTIVE_HIGHLIGHT,
  SIDEBAR_HOVER_HIGHLIGHT,
  SIDEBAR_INDICATOR_GAP,
  SIDEBAR_OPEN_MENU_HIGHLIGHT,
  SIDEBAR_ROW_SURFACE,
} from "./sidebarStyles";

type EntryProps = {
  active?: boolean;
  highlightOnHover?: boolean;
  highlightMenu?: boolean;
} & (
  | ({ as: "li" } & ComponentPropsWithoutRef<"li">)
  | ({ as: "div" } & ComponentPropsWithoutRef<"div">)
);

export const SidebarListEntry = forwardRef<HTMLElement, EntryProps>(function SidebarListEntry(
  { as, active, highlightOnHover = !active, highlightMenu = !active, className, ...props },
  ref,
) {
  return createElement(as, {
    ...pointerInputProps,
    ...props,
    ref,
    className: cn(
      SIDEBAR_ROW_SURFACE,
      "flex items-center gap-[var(--list-gap)] pr-1",
      highlightOnHover && SIDEBAR_HOVER_HIGHLIGHT,
      highlightMenu && SIDEBAR_OPEN_MENU_HIGHLIGHT,
      active && SIDEBAR_ACTIVE_HIGHLIGHT,
      className,
    ),
  });
});

export const SidebarListEntryControls = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<"div"> & { hasRestControls?: boolean }
>(function SidebarListEntryControls({ className, hasRestControls, ...props }, ref) {
  return (
    <div
      {...props}
      ref={ref}
      data-sidebar-row-controls
      data-rest-controls={hasRestControls || undefined}
      className={cn("flex shrink-0 items-center", SIDEBAR_INDICATOR_GAP, className)}
    />
  );
});
