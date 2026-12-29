// Modified for Triune.
/**
 * Shared geometry + types for the right "Workspace" rail tabs. Its own module
 * so `WorkspacePanel` and the mobile FAB (`ChatHeader`) share one source of
 * truth without importing back through `AppShell` (a cycle).
 */

import type { DefaultWorkspaceTab } from "@/lib/workspaceTabPreferences";

/** The selectable tabs in the right workspace rail.
 *  "browser" and "sidechat" are dynamic-tab modes (a browser tab / a side-chat
 *  tab is selected). The rail presents both Explorer scopes as one tab.
 *  "github" is a stable stored id for the Pull Requests tab; renaming it drops saved choices. */
export type RightRailTab = "files" | "changes" | "github" | "subagents" | "browser" | "sidechat";

export function visibleWorkspaceTab(
  tab: DefaultWorkspaceTab,
): Exclude<DefaultWorkspaceTab, "changes">;
export function visibleWorkspaceTab(
  tab: RightRailTab | null,
): Exclude<RightRailTab, "changes"> | null;
export function visibleWorkspaceTab(tab: RightRailTab | null) {
  return tab === "changes" ? "files" : tab;
}

export function hasWorkspacePanel(
  panels: readonly DefaultWorkspaceTab[],
  tab: DefaultWorkspaceTab,
): boolean {
  const visibleTab = visibleWorkspaceTab(tab);
  return panels.some((panel) => visibleWorkspaceTab(panel) === visibleTab);
}

/**
 * Count/status badge geometry. Fixed height with min-width == height keeps a
 * single digit a circle while "1/2" / double digits grow into a pill.
 */
export const TAB_BADGE_BASE =
  "inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] leading-none tabular-nums";
