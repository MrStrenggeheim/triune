// Modified for Triune.
import { createContext } from "react";
import {
  ArrowLeftIcon,
  ArchiveIcon,
  BlocksIcon,
  BookOpenIcon,
  BotIcon,
  ChevronRightIcon,
  DownloadIcon,
  GitBranchIcon,
  KeyboardIcon,
  MonitorIcon,
  PaletteIcon,
  PlugIcon,
  PuzzleIcon,
  SettingsIcon,
  Share2Icon,
  ShieldCheckIcon,
  TerminalIcon,
  UserCogIcon,
  UsersIcon,
  VaultIcon,
  VectorSquareIcon,
  WalletIcon,
} from "lucide-react";
import { Link, useLocation, useNavigate } from "@/lib/routing";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { Button } from "@/components/ui/button";

import { useServerInfo } from "@/lib/CapabilitiesContext";
import {
  customAgentsSettingsEnabled,
  isFeatureEnabled,
  isSingleUserMode,
} from "@/lib/capabilities";
import { useIsAdmin } from "@/hooks/useIsAdmin";
import { isElectronShell, supportsNativeServerPicker } from "@/lib/nativeBridge";
import { cn } from "@/lib/utils";
import { SidebarNavAction } from "./SidebarHeaderActions";
import { SidebarServerPicker } from "./SidebarServerPicker";

export type SettingsSectionId =
  | "appearance"
  | "usage"
  | "hosts"
  | "harnesses"
  | "custom-agents"
  | "general"
  | "git"
  | "integrations"
  | "connectors"
  | "skills"
  | "plugins"
  | "vault"
  | "shortcuts"
  | "import"
  | "account"
  | "members"
  | "policies"
  | "sharing"
  | "archived"
  | "cli"
  | "updates";

const SECTION_IDS: readonly SettingsSectionId[] = [
  "appearance",
  "usage",
  "hosts",
  "harnesses",
  "custom-agents",
  "general",
  "git",
  "integrations",
  "connectors",
  "skills",
  "plugins",
  "vault",
  "shortcuts",
  "import",
  "account",
  "members",
  "policies",
  "sharing",
  "archived",
  "cli",
  "updates",
];

interface SettingsNavItem {
  id: SettingsSectionId;
  label: string;
  icon: typeof PaletteIcon;
  /** Hide this item on mobile (e.g. keyboard shortcuts on a touch device). */
  hideOnMobile?: boolean;
}

interface SettingsNavGroup {
  title: string;
  items: SettingsNavItem[];
}

/**
 * Nav groups for the current deploy. The Account section appears whenever the
 * deploy has a login session (accounts OR OIDC/SSO — i.e. a `login_url`
 * exists), so an SSO user can see who they're signed in as and sign out; it's
 * absent in header single-user mode. Members and Policies retain their admin gates.
 */
export function settingsNavGroups(
  hasAuthSession: boolean,
  isDesktop: boolean,
  isAdmin = false,
  isSingleUser = false,
  integrationsEnabled = false,
  customAgentsEnabled = false,
  usageEnabled = false,
): SettingsNavGroup[] {
  const customize: SettingsNavItem[] = [
    { id: "hosts", label: "Hosts", icon: MonitorIcon },
    { id: "harnesses", label: "Harnesses", icon: VectorSquareIcon },
    { id: "connectors", label: "Connectors", icon: PlugIcon },
    { id: "skills", label: "Skills", icon: BookOpenIcon },
    { id: "plugins", label: "Plugins", icon: PuzzleIcon },
    { id: "vault", label: "Vault", icon: VaultIcon },
  ];
  if (customAgentsEnabled) {
    customize.push({ id: "custom-agents", label: "Custom agents", icon: BotIcon });
  }
  const general: SettingsNavItem[] = [
    { id: "general", label: "General", icon: SettingsIcon },
    { id: "appearance", label: "Appearance", icon: PaletteIcon },
    { id: "git", label: "Git", icon: GitBranchIcon },
    { id: "shortcuts", label: "Keyboard shortcuts", icon: KeyboardIcon, hideOnMobile: true },
    { id: "import", label: "Import sessions", icon: DownloadIcon },
  ];
  // Provider credentials and MCP accounts have separate settings pages.
  if (integrationsEnabled) {
    general.splice(2, 0, {
      id: "integrations",
      label: "Sandbox Integrations",
      icon: BlocksIcon,
    });
  }
  if (usageEnabled) {
    general.splice(2, 0, { id: "usage", label: "Usage", icon: WalletIcon });
  }
  if (hasAuthSession) {
    general.push({ id: "account", label: "Triune account", icon: UserCogIcon });
  }
  const groups: SettingsNavGroup[] = [
    { title: "General", items: general },
    { title: "Customize", items: customize },
  ];
  // Keep shell-specific settings directly after the cross-platform preferences.
  if (isDesktop) {
    groups.push({
      title: "Desktop",
      items: [
        { id: "cli", label: "Local CLI", icon: TerminalIcon },
        { id: "updates", label: "Updates", icon: DownloadIcon },
      ],
    });
  }
  const adminItems: SettingsNavItem[] = [];
  if (isAdmin) {
    // Members (manage other accounts) and Sharing (grant sessions to other
    // users) have no meaning in single-user mode — there are no other users —
    // so drop both from the nav there. Policies stays: global policies apply
    // to a solo user's own sessions too.
    if (!isSingleUser) adminItems.push({ id: "members", label: "Members", icon: UsersIcon });
    adminItems.push({ id: "policies", label: "Policies", icon: ShieldCheckIcon });
    if (!isSingleUser) adminItems.push({ id: "sharing", label: "Sharing", icon: Share2Icon });
  }
  if (adminItems.length) groups.push({ title: "Admin", items: adminItems });
  groups.push({
    title: "Archived",
    items: [{ id: "archived", label: "Archived sessions", icon: ArchiveIcon }],
  });
  return groups;
}

/**
 * Parse the active route into a settings descriptor. `inSettings` gates the
 * sidebar body swap; `section` drives the content. Bare `/settings` (no
 * section segment) and unknown sections default to General. Basename-agnostic
 * — matches the `settings` segment wherever it lands, same approach as the
 * sidebar's top-level nav detection. Detail routes expose the corresponding
 * `harness`, `hostId`, or `agentId`.
 */
export function useSettingsRoute(): {
  inSettings: boolean;
  section: SettingsSectionId;
  redirectTo?: string;
  harness?: string;
  hostId?: string;
  agentId?: string;
} {
  const info = useServerInfo();
  const defaultSection: SettingsSectionId = "general";

  const { pathname, search, hash } = useLocation();
  const segments = pathname.split("/").filter(Boolean);
  // The host ID itself may be "settings".
  const idx =
    segments.at(-3) === "settings" && segments.at(-2) === "hosts"
      ? segments.length - 3
      : segments.lastIndexOf("settings");
  if (idx === -1) return { inSettings: false, section: defaultSection };
  if (segments[idx + 1] === "accounts") {
    return {
      inSettings: true,
      section: "harnesses",
      redirectTo: `/settings/harnesses${search}${hash}`,
    };
  }
  // Keep existing OAuth callbacks and bookmarked MCP settings links working.
  const next = segments[idx + 1] === "mcp" ? "connectors" : segments[idx + 1];
  // Members / Policies / Sharing are admin sections valid in ANY multi-user
  // mode (accounts AND OIDC). They're gated in the nav on `is_admin` and the
  // pages self-gate + the server 403s, so no accounts-mode carve-out here.
  // Members and Sharing are the exception: single-user mode has no other
  // users, so a direct hit to either falls back to the default section.
  const singleUser = isSingleUserMode(info);
  const isValidSection =
    (SECTION_IDS as readonly string[]).includes(next) &&
    !(singleUser && (next === "members" || next === "sharing")) &&
    !(next === "custom-agents" && !customAgentsSettingsEnabled(info)) &&
    !(next === "usage" && !isFeatureEnabled(info, "usage_page"));
  const section = isValidSection ? (next as SettingsSectionId) : defaultSection;
  const detail = segments[idx + 2];
  if (section === "harnesses" && detail) {
    const params = new URLSearchParams(search);
    const tab = params.get("tab");
    if (tab === "skills" || tab === "plugins" || tab === "mcps") {
      const destination = tab === "mcps" ? "connectors" : tab;
      params.delete("tab");
      try {
        params.set("harness", decodeURIComponent(detail));
      } catch {
        return { inSettings: true, section, harness: detail };
      }
      return {
        inSettings: true,
        section: destination,
        redirectTo: `/settings/${destination}?${params}${hash}`,
      };
    }
    return { inSettings: true, section, harness: detail };
  }
  if ((section === "hosts" || section === "custom-agents") && detail) {
    try {
      const id = decodeURIComponent(detail);
      return section === "hosts"
        ? { inSettings: true, section, hostId: id }
        : { inSettings: true, section, agentId: id };
    } catch {
      // Malformed escapes in a bookmarked URL should not crash Settings.
      return { inSettings: true, section };
    }
  }
  return { inSettings: true, section };
}

/** Use the same capabilities and identity gates for both navigation surfaces. */
function useSettingsNavGroups(): SettingsNavGroup[] {
  const info = useServerInfo();
  // Account section shows whenever there's a login session (accounts OR OIDC).
  const hasAuthSession = info !== "loading" && info.login_url !== null;
  // Admin gating for the Members / Policies sub-categories. Sourced from
  // `/v1/me` (mode-agnostic) so the group appears for admins under OIDC too,
  // not just accounts deploys.
  const isAdmin = useIsAdmin();
  const integrationsEnabled =
    info !== "loading" && (info.enabled_connections ?? []).some((provider) => provider !== "mcp");
  return settingsNavGroups(
    hasAuthSession,
    isElectronShell(),
    isAdmin,
    isSingleUserMode(info),
    integrationsEnabled,
    customAgentsSettingsEnabled(info),
    isFeatureEnabled(info, "usage_page"),
  );
}

export interface NestedSettingsPage {
  title?: string;
  label: string;
  to?: string;
  componentId: string;
  onClick: () => void;
}

// Nested pages own the selected machine, local catalog depth and unsaved edits.
export const MobileSettingsContext = createContext<
  ((page: NestedSettingsPage | null) => void) | null
>(null);

export function MobileSettingsNavigation({
  onClose,
  nested,
}: {
  onClose: () => void;
  nested: NestedSettingsPage | null;
}) {
  const { pathname, search, hash, state } = useLocation();
  const { section, harness, hostId, agentId } = useSettingsRoute();
  const directory = !harness && !hostId && !agentId && /\/settings\/?$/.test(pathname);
  const groups = useSettingsNavGroups();
  const sectionName =
    groups.flatMap((group) => group.items).find((item) => item.id === section)?.label ?? "Settings";
  const navigate = useNavigate();
  const backToDirectory = () => {
    if (state?.fromSettingsDirectory) void navigate(-1);
    else void navigate({ pathname: "/settings", search, hash }, { replace: true });
  };
  const title = directory ? "Settings" : (nested?.title ?? sectionName);
  // A bookmarked item may still be loading or no longer exist.
  const parent = harness || hostId || agentId ? `/settings/${section}${search}${hash}` : undefined;
  const to = nested ? nested.to : parent;
  return (
    <>
      {to ? (
        <Button
          asChild
          variant="ghost"
          size="icon-xs"
          data-header-action-button
          className="text-muted-foreground"
        >
          <Link
            to={to}
            componentId={nested?.componentId}
            aria-label={`Back to ${nested?.label ?? sectionName}`}
          >
            <ArrowLeftIcon aria-hidden className="size-4" />
          </Link>
        </Button>
      ) : (
        <HeaderActionButton
          aria-label={directory ? "Back" : `Back to ${nested?.label ?? "Settings"}`}
          aria-description={directory ? "Return to workspace" : undefined}
          aria-keyshortcuts={directory ? "Escape" : undefined}
          onClick={directory ? onClose : (nested?.onClick ?? backToDirectory)}
        >
          <ArrowLeftIcon aria-hidden />
        </HeaderActionButton>
      )}
      <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h1>
    </>
  );
}

export function SettingsDirectory({
  onNavClick,
  directoryRef,
  onScroll,
  mobile = false,
}: {
  mobile?: boolean;
  onNavClick: React.MouseEventHandler<HTMLAnchorElement>;
  directoryRef?: React.Ref<HTMLElement>;
  onScroll?: React.UIEventHandler<HTMLElement>;
}) {
  const { search, hash } = useLocation();
  const route = useSettingsRoute();
  const section = mobile ? undefined : route.section;
  const groups = useSettingsNavGroups();
  const serverPicker = supportsNativeServerPicker();
  return (
    <nav
      ref={directoryRef}
      onScroll={onScroll}
      tabIndex={-1}
      aria-label="Settings sections"
      className="settings-directory group/sidebar flex flex-col gap-4 p-3"
      data-input="mouse"
    >
      {groups.map((group) => (
        <section key={group.title} aria-label={group.title}>
          <h2 className="flex h-7 items-center px-2 text-sm font-normal text-muted-foreground">
            {group.title}
          </h2>
          <div className="mt-1 density-list flex flex-col">
            {group.items.map(({ id, label, icon: Icon, hideOnMobile }) => (
              <SidebarNavAction
                key={id}
                active={id === section}
                className={cn(hideOnMobile && "max-md:hidden")}
              >
                <Link
                  to={mobile ? { pathname: `/settings/${id}`, search, hash } : `/settings/${id}`}
                  state={mobile ? { fromSettingsDirectory: true } : undefined}
                  onClick={onNavClick}
                  aria-current={section === id ? "page" : undefined}
                  componentId={`settings.nav.${id}`}
                  data-testid={`settings-nav-${id}`}
                >
                  <Icon aria-hidden className="ui-icon text-muted-foreground" />
                  {label}
                  {mobile && (
                    <ChevronRightIcon
                      aria-hidden
                      className="ui-icon ml-auto text-muted-foreground"
                    />
                  )}
                </Link>
              </SidebarNavAction>
            ))}
            {group.title === "General" && serverPicker && <SidebarServerPicker />}
          </div>
        </section>
      ))}
    </nav>
  );
}
