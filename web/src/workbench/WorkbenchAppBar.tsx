// Modified for Triune.
import {
  ArrowLeftIcon,
  BellIcon,
  Columns2Icon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
  CheckIcon,
  type LucideIcon,
} from "lucide-react";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { dockPresets, type DockPreset } from "./dockLayout";
import { Button } from "@/components/ui/button";
import { MOD_KEY } from "@/components/KeyboardShortcut";
import { NotificationBell } from "@/components/NotificationCenter";
import { OpenViewMenu } from "./OpenViewMenu";
import { useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { BrandLogo } from "@/components/BrandLogo";
import { useAppName } from "@/lib/branding";
import { SidebarToggle } from "@/shell/SidebarToggle";
import { MobileSettingsNavigation, type NestedSettingsPage } from "@/shell/settingsNav";

export interface WorkbenchOpenAction {
  id: string;
  label: string;
  icon: LucideIcon;
  run: () => void;
  disabled?: boolean;
}

export interface MobileAppActions {
  onReturnToNative?: () => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onSearch: (viewId?: string) => void;
}

function NavigationToggle({
  sidebarOpen,
  onToggleSidebar,
}: Pick<MobileAppActions, "sidebarOpen" | "onToggleSidebar">) {
  return (
    <SidebarToggle
      side="left"
      expanded={sidebarOpen}
      aria-label={sidebarOpen ? "Close navigation" : "Open navigation"}
      tooltipShortcut={[MOD_KEY, "B"]}
      onClick={onToggleSidebar}
    />
  );
}

/** A single chat supplies its scoped controls in the same row as navigation. */
export function MobileAppBar({
  actions,
  headerRef,
  native,
  children,
}: {
  actions: MobileAppActions;
  headerRef: Ref<HTMLElement>;
  native?: boolean;
  children?: ReactNode;
}) {
  return (
    <header
      role="banner"
      aria-label="Application"
      hidden={native}
      style={native ? { display: "none" } : undefined}
      className="workbench-app-bar relative flex min-w-0 shrink-0 items-center gap-(--list-gap) px-(--list-gap)"
      ref={headerRef}
    >
      <NavigationToggle {...actions} />
      {actions.onReturnToNative && (
        <HeaderActionButton
          aria-label="Return to native navigation"
          onClick={actions.onReturnToNative}
        >
          <CheckIcon />
        </HeaderActionButton>
      )}
      {children}
    </header>
  );
}

export function MobileToolActions({ onSearch }: { onSearch: () => void }) {
  return (
    <>
      <HeaderActionButton
        className="ml-auto"
        aria-label="Search or run a command"
        data-workbench-search
        onClick={onSearch}
      >
        <SearchIcon />
      </HeaderActionButton>
      <NotificationBell />
    </>
  );
}

export function MobileSettingsAppBar({
  actions,
  nested,
  onClose,
  openActions,
  onOpenMenuChange,
}: {
  actions: MobileAppActions;
  nested: NestedSettingsPage | null;
  onClose: () => void;
  openActions: WorkbenchOpenAction[];
  onOpenMenuChange?: (open: boolean) => void;
}) {
  const bar = useRef<HTMLElement>(null);
  return (
    <MobileAppBar actions={actions} headerRef={bar}>
      <MobileSettingsNavigation nested={nested} onClose={onClose} />
      <NotificationBell />
      <OpenViewMenu
        actions={openActions}
        onOpenChange={onOpenMenuChange}
        commands={
          <>
            <DropdownMenuItem onSelect={() => actions.onSearch()}>
              <SearchIcon />
              Search or run a command
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                bar.current?.querySelector<HTMLButtonElement>("[data-notification-bell]")?.click()
              }
            >
              <BellIcon />
              Notifications
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        }
      >
        <HeaderActionButton aria-label="More" data-settings-more data-workbench-search>
          <MoreHorizontalIcon />
        </HeaderActionButton>
      </OpenViewMenu>
    </MobileAppBar>
  );
}

export function WorkbenchAppBar({
  sidebarOpen,
  onToggleSidebar,
  onSearch,
  onBackFromSettings,
  openActions,
  onOpenMenuChange,
  onLayoutPreset,
  presets = Object.keys(dockPresets) as DockPreset[],
  compact,
}: {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onSearch: () => void;
  onBackFromSettings?: () => void;
  openActions: WorkbenchOpenAction[];
  onOpenMenuChange?: (open: boolean) => void;
  onLayoutPreset?: (preset: DockPreset) => void;
  presets?: DockPreset[];
  compact?: boolean;
}) {
  const appName = useAppName();
  const bar = useRef<HTMLElement>(null);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const [searchWidth, setSearchWidth] = useState(160);
  useLayoutEffect(() => {
    const measure = () => {
      const bounds = bar.current?.getBoundingClientRect();
      const a = left.current?.getBoundingClientRect();
      const b = right.current?.getBoundingClientRect();
      const open = openButton.current?.getBoundingClientRect();
      if (!bounds || !a || !b || !open) return;
      const openReservation = window.matchMedia("(min-width: 768px)").matches ? open.width + 8 : 0;
      const reservation =
        Math.max(a.right - bounds.left, bounds.right - b.left + openReservation) + 12;
      setSearchWidth(Math.max(28, Math.min(480, bounds.width - reservation * 2)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const element of [bar.current, left.current, right.current, openButton.current])
      if (element) observer.observe(element);
    return () => observer.disconnect();
  }, [presets.length]);
  return (
    <header
      className="workbench-app-bar relative flex h-9 min-h-9 shrink-0 items-center gap-2 border-b bg-sidebar px-2"
      ref={bar}
      aria-label="Application"
    >
      <div ref={left} className="flex min-w-0 items-center gap-2">
        {onBackFromSettings && (
          <HeaderActionButton
            aria-label="Back"
            aria-keyshortcuts="Escape"
            onClick={onBackFromSettings}
          >
            <ArrowLeftIcon />
          </HeaderActionButton>
        )}
        <NavigationToggle sidebarOpen={sidebarOpen} onToggleSidebar={onToggleSidebar} />
        <BrandLogo className="size-7 shrink-0" />
        <span className="hidden text-base font-bold sm:block">{appName}</span>
      </div>
      <div
        className="absolute left-1/2 flex -translate-x-1/2 items-center"
        style={{ width: searchWidth }}
      >
        <Button
          variant="outline"
          size="sm"
          onClick={onSearch}
          className="h-7 w-full min-w-0 justify-start gap-2 px-2 text-muted-foreground"
          aria-label="Search or run a command"
          data-workbench-search
        >
          <SearchIcon className="size-3.5" />
          <span className="min-w-0 truncate">Search or run a command…</span>
        </Button>
      </div>
      <div ref={right} className="ml-auto flex shrink-0 items-center gap-2 max-md:gap-1">
        <div
          className="flex items-center md:absolute"
          style={{ left: `calc(50% + ${searchWidth / 2 + 8}px)` }}
        >
          <OpenViewMenu actions={openActions} onOpenChange={onOpenMenuChange}>
            <Button ref={openButton} variant="default" size="sm" aria-label="Open view">
              <PlusIcon data-icon="inline-start" strokeWidth={2.5} />
              <span className="hidden md:inline">Open</span>
            </Button>
          </OpenViewMenu>
        </div>
        {onLayoutPreset && presets.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <HeaderActionButton aria-label="Layout presets">
                <Columns2Icon />
              </HeaderActionButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {presets.map((preset) => (
                <DropdownMenuItem key={preset} onSelect={() => onLayoutPreset?.(preset)}>
                  {compact && preset === "rows" ? "Split down" : dockPresets[preset]}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <NotificationBell />
      </div>
    </header>
  );
}
