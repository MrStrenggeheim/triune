// Modified for Triune.
/** Shared row geometry for the home and Settings sidebars. */
export const SIDEBAR_ROW =
  "sidebar-row sidebar-compact-text h-auto min-h-0 gap-2 rounded-[var(--radius-otto-button)] px-2 py-1.5 md:py-1";

/** Paint row state around both the title and its action buttons. */
export const SIDEBAR_ROW_SURFACE =
  "sidebar-row-surface relative min-w-0 rounded-[var(--radius-otto-button)] text-foreground transition-colors";

/** Shared hierarchy for the conversation list title and its section headings. */
export const SIDEBAR_HEADING = "text-base font-bold";

/** A root starts at the label edge; only descendants add an indentation step. */
export const SIDEBAR_TREE_INDENT = "var(--sidebar-tree-indent, 10px)";

/** Theme-aware secondary strokes stay visible over chrome and row highlights. */
export const SIDEBAR_TREE_GUIDE =
  "pointer-events-none absolute top-[calc(-1*var(--list-gap))] bottom-0 w-px bg-muted-foreground/50";

/** Share the list density's gaps within and around persistent row indicators. */
export const SIDEBAR_INDICATOR_GAP = "gap-[calc(var(--list-gap)*2)]";

// Match the Settings sidebar's ghost-button hover treatment across every home
// sidebar row.
export const SIDEBAR_HOVER_HIGHLIGHT =
  "[@media((hover:hover)_and_(pointer:fine))]:group-data-[input=mouse]/sidebar:hover:[&:not([data-sidebar-drag-active]_*)]:bg-muted [@media((hover:hover)_and_(pointer:fine))]:group-data-[input=mouse]/sidebar:hover:[&:not([data-sidebar-drag-active]_*)]:text-foreground dark:[@media((hover:hover)_and_(pointer:fine))]:group-data-[input=mouse]/sidebar:hover:[&:not([data-sidebar-drag-active]_*)]:bg-muted/50";
// The row's menu can move focus and the pointer into a portal.
export const SIDEBAR_OPEN_MENU_HIGHLIGHT =
  "data-[menu-open]:bg-muted has-[[data-state=open]]:bg-muted dark:data-[menu-open]:bg-muted/50 dark:has-[[data-state=open]]:bg-muted/50";
// Active highlight also wins on hover so active items don't lose their
// background and flash when the mouse enters them.
export const SIDEBAR_ACTIVE_HIGHLIGHT =
  "bg-[var(--sidebar-active)] text-[var(--sidebar-active-foreground)] hover:bg-[var(--sidebar-active)]! hover:text-[var(--sidebar-active-foreground)]! dark:hover:bg-[var(--sidebar-active)]! dark:hover:text-[var(--sidebar-active-foreground)]!";
// Sessions shown in the displayed grid get half the active highlight.
export const SIDEBAR_GRID_MEMBER_HIGHLIGHT =
  "bg-[var(--sidebar-active)]/50 hover:bg-[var(--sidebar-active)]/50 dark:hover:bg-[var(--sidebar-active)]/50";
// The focused grid pane's row adds an inset ring on top.
export const SIDEBAR_GRID_SELECTED_RING = "ring-1 ring-inset ring-brand-accent/50";

/** Keep the guide fixed while the surface clears it by the density gap. */
export function sidebarChildInset(depth: number): string {
  return depth > 0
    ? `calc(var(--list-row-padding-inline) + 8px + var(--list-row-gap) + ${depth - 1} * ${SIDEBAR_TREE_INDENT})`
    : "0px";
}
