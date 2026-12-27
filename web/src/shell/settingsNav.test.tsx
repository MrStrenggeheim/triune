// Modified for Triune.
// Tests for the Settings nav model + sidebar body (settingsNav).
//
// Covers the mobile-specific behavior: keyboard shortcuts is hidden on mobile
// (max-md:hidden), and "Back" does NOT close the sidebar overlay
// on a plain tap (no onNavClick) so mobile lands back on the conversation list
// instead of the homepage. Section links still close it.

import { cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";

const mocks = vi.hoisted(() => ({
  accountsEnabled: false,
  // login_url: non-null for any sign-in mode (accounts OR OIDC), null in
  // header mode. Gates the Account section.
  loginUrl: null as string | null,
  // single_user: the server's explicit single-user marker. A multi-user
  // header-auth deploy reports false even though it has no accounts / login,
  // so this is the ONLY signal that hides account/sharing chrome.
  singleUser: false,
  isAdmin: false,
  customAgentsEnabled: false as boolean | undefined,
  agentInstall: false,
  usageEnabled: false,
  enabledConnections: [] as string[],
}));

vi.mock("@/lib/CapabilitiesContext", () => ({
  useServerInfo: () => ({
    accounts_enabled: mocks.accountsEnabled,
    login_url: mocks.loginUrl,
    single_user: mocks.singleUser,
    features: {
      custom_agents_settings_ui: mocks.customAgentsEnabled,
      usage_page: mocks.usageEnabled,
    },
    agent_install: mocks.agentInstall,
    enabled_connections: mocks.enabledConnections,
  }),
}));
// Admin gating is now mode-agnostic, sourced from `/v1/me` via useIsAdmin
// (not the accounts-only `/auth/me` useMe hook), so the Admin group appears
// under OIDC too.
vi.mock("@/hooks/useIsAdmin", () => ({
  useIsAdmin: () => mocks.isAdmin,
}));

import { SettingsDirectory, settingsNavGroups, useSettingsRoute } from "./settingsNav";

function renderBody(opts: { onNavClick?: () => void; path?: string; mobile?: boolean } = {}) {
  const onNavClick = opts.onNavClick ?? vi.fn();
  render(
    <TooltipProvider>
      <MemoryRouter initialEntries={[opts.path ?? "/settings/appearance"]}>
        <SettingsDirectory onNavClick={onNavClick} mobile={opts.mobile} />
      </MemoryRouter>
    </TooltipProvider>,
  );
  return { onNavClick };
}

beforeEach(() => {
  mocks.accountsEnabled = false;
  mocks.loginUrl = null;
  mocks.singleUser = false;
  mocks.isAdmin = false;
  mocks.customAgentsEnabled = false;
  mocks.agentInstall = false;
  mocks.usageEnabled = false;
  mocks.enabledConnections = [];
});
afterEach(cleanup);

describe("settingsNavGroups", () => {
  // TRIUNE-FULL-AUDIT-ff5dc77caa1dc4
  it.skip("starts general preferences with a General gear entry", () => {
    const general = settingsNavGroups(false, false).find((group) => group.title === "General");
    expect(general?.items[0]).toMatchObject({
      id: "general",
      label: "General",
      icon: SettingsIcon,
    });
    expect(general?.items.slice(0, 4).map((item) => item.id)).toEqual([
      "general",
      "appearance",
      "git",
      "shortcuts",
    ]);
  });

  // TRIUNE-FULL-AUDIT-575d833ba0815e
  it.skip("flags Keyboard shortcuts as hidden on mobile, but not the other items", () => {
    const items = settingsNavGroups(false, false).flatMap((g) => g.items);
    const shortcuts = items.find((i) => i.id === "shortcuts");
    expect(shortcuts?.hideOnMobile).toBe(true);
    for (const item of items) {
      if (item.id !== "shortcuts") expect(item.hideOnMobile).toBeFalsy();
    }
  });

  // TRIUNE-FULL-AUDIT-9b50dea5408b07
  it("includes Triune account in General only for login sessions", () => {
    // First arg is hasAuthSession (login_url != null), not accounts-specific.
    // Header single-user (no session) → no Account section.
    expect(
      settingsNavGroups(false, false)
        .flatMap((g) => g.items)
        .map((i) => i.id),
    ).not.toContain("account");
    const groups = settingsNavGroups(true, false);
    const general = groups.find((group) => group.title === "General");
    expect(general?.items[0].id).toBe("general");
    expect(general?.items.map((item) => item.id)).toContain("account");
    expect(groups.some((group) => group.title === "Admin")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-cba05b93eec081
  it.skip("includes the Local CLI section only in the desktop shell", () => {
    const ids = (isDesktop: boolean) =>
      settingsNavGroups(false, isDesktop)
        .flatMap((g) => g.items)
        .map((i) => i.id);
    expect(ids(false)).not.toContain("cli");
    expect(ids(false)).not.toContain("updates");
    expect(ids(true)).toContain("cli");
    expect(ids(true)).toContain("updates");
  });

  // TRIUNE-FULL-AUDIT-f83e2c7b338cfa
  it.skip("places Desktop immediately after Customize", () => {
    expect(settingsNavGroups(false, true).map((group) => group.title)).toEqual([
      "General",
      "Customize",
      "Desktop",
      "Archived",
    ]);
  });

  // TRIUNE-FULL-AUDIT-10f44aed9674f3
  it.each([false, true])("gates multi-user administration with login=%s", (login) => {
    const member = settingsNavGroups(login, false);
    expect(member.some((group) => group.title === "Admin")).toBe(false);
    const ids = member.flatMap((group) => group.items.map((item) => item.id));
    const controls = ["members", "policies", "sharing"];
    for (const id of controls) expect(ids).not.toContain(id);
    const admin = settingsNavGroups(login, false, true).find((group) => group.title === "Admin");
    expect(admin?.items.map((item) => item.id)).toEqual(controls);
  });

  // TRIUNE-FULL-AUDIT-36dadf1b4bcb6e
  it.skip("drops Members and Sharing from the Admin group in single-user mode, keeping Policies", () => {
    // 4th arg is isSingleUser. Members (manage accounts) and Sharing (grant to
    // other users) are meaningless with no other users, so both are hidden;
    // Policies stays — global policies apply to the solo user's own sessions.
    const singleUserAdmin = settingsNavGroups(false, false, true, true).find(
      (g) => g.title === "Admin",
    );
    expect(singleUserAdmin?.items.map((i) => i.id)).toEqual(["policies"]);
  });

  // TRIUNE-FULL-AUDIT-fc2e362d10b9d5
  it.skip("includes the Sandbox Integrations item only when a connection is enabled", () => {
    // 5th arg is integrationsEnabled (enabled_connections non-empty). Absent when
    // the server has no GitHub App configured, so the nav item must not appear.
    const item = (integrationsEnabled: boolean) =>
      settingsNavGroups(false, false, false, false, integrationsEnabled)
        .flatMap((g) => g.items)
        .find((i) => i.id === "integrations");
    expect(item(false)).toBeUndefined();
    expect(item(true)).toMatchObject({ id: "integrations", label: "Sandbox Integrations" });
  });
});

describe("SettingsDirectory", () => {
  // TRIUNE-FULL-AUDIT-9afa26f7978cd3
  it.each([
    { connections: [], integrations: false },
    { connections: ["mcp"], integrations: false },
    { connections: ["github", "mcp"], integrations: true },
    { connections: ["github"], integrations: true },
  ])(
    "keeps Connectors separate from sandbox accounts: $connections",
    ({ connections, integrations }) => {
      mocks.enabledConnections = connections;
      renderBody();
      expect(screen.getByRole("link", { name: "Connectors" })).toHaveAttribute(
        "href",
        "/settings/connectors",
      );
      expect(!!screen.queryByTestId("settings-nav-integrations")).toBe(integrations);
    },
  );

  // TRIUNE-FULL-AUDIT-42b032fa973698
  it.each([false, true])("keeps the native switcher in General on mobile=%s", async (mobile) => {
    mocks.singleUser = true;
    vi.stubGlobal("omnigentNative", {
      kind: "ios",
      getServerPicker: async () => ({ currentOrigin: "https://local.example", recentServers: [] }),
      switchServer: vi.fn(),
      openServerSetup: vi.fn(),
    });
    try {
      renderBody({ mobile });
      const general = screen.getByRole("region", { name: "General" });
      expect(general).toContainElement(await screen.findByText("Switch server"));
      expect(screen.queryByRole("region", { name: "Admin" })).toBeNull();
      expect(screen.queryByTestId("settings-nav-account")).toBeNull();
      expect(screen.queryByTestId("settings-nav-members")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { mobile: true, login: "/login", admin: false },
    { mobile: false, login: "/auth/login", admin: false },
    { mobile: true, login: "/auth/login", admin: true },
    { mobile: false, login: "/login", admin: true },
  ])("separates personal and admin links for %o", ({ mobile, login, admin }) => {
    mocks.accountsEnabled = login === "/login";
    mocks.loginUrl = login;
    mocks.isAdmin = admin;
    renderBody({ mobile, path: "/settings/account" });
    const general = screen.getByRole("region", { name: "General" });
    const account = screen.getByRole("link", { name: "Triune account" });
    expect(general).toContainElement(account);
    expect(account).toHaveAttribute("href", "/settings/account");
    expect(screen.queryByText("Switch server")).toBeNull();
    const section = screen.queryByRole("region", { name: "Admin" });
    if (!admin) expect(section).toBeNull();
    for (const id of ["members", "policies", "sharing"]) {
      const link = screen.queryByTestId(`settings-nav-${id}`);
      if (admin) {
        expect(section).toContainElement(link);
        expect(link).toHaveAttribute("href", `/settings/${id}`);
      } else {
        expect(link).toBeNull();
      }
    }
  });

  // TRIUNE-FULL-AUDIT-9dea0baeef5cd8
  it.skip("uses the shared row geometry with normal-weight labels", () => {
    renderBody();
    const selected = screen.getByTestId("settings-nav-appearance");
    const unselected = screen.getByTestId("settings-nav-git");
    expect(selected).toHaveClass(
      "sidebar-row",
      "h-auto",
      "min-h-0",
      "gap-2",
      "px-2",
      "py-1.5",
      "md:py-1",
      "rounded-[var(--radius-otto-button)]",
      "font-normal",
      "bg-[var(--sidebar-active)]",
      "text-[var(--sidebar-active-foreground)]",
      "dark:hover:bg-[var(--sidebar-active)]!",
      "dark:hover:text-[var(--sidebar-active-foreground)]!",
    );
    expect(selected).not.toHaveClass("bg-muted", "font-semibold");
    expect(unselected).toHaveClass("sidebar-row", "font-normal");
    expect(selected.querySelector("svg")).toHaveClass("text-muted-foreground");
    expect(unselected.querySelector("svg")).toHaveClass("text-muted-foreground");
  });

  // TRIUNE-FULL-AUDIT-5c5a9f8366f364
  it.skip("renders group subtitles in sentence case at the text-sm tier", () => {
    renderBody();
    const heading = screen.getByRole("heading", { name: "General" });
    expect(heading).toHaveClass("h-7", "text-sm", "font-normal");
    expect(heading).not.toHaveClass("font-medium", "uppercase");
    expect(heading.parentElement?.parentElement).toHaveClass("gap-4");
    expect(heading.nextElementSibling).toHaveClass("mt-1", "density-list");
  });

  // TRIUNE-FULL-AUDIT-a36e66eeed2325
  it.skip("marks the Keyboard shortcuts nav item hidden on mobile via max-md:hidden", () => {
    renderBody();
    expect(screen.getByTestId("settings-nav-shortcuts").className).toContain("max-md:hidden");
    // Sibling items stay visible on every viewport.
    expect(screen.getByTestId("settings-nav-appearance").className).not.toContain("max-md:hidden");
    expect(screen.getByTestId("settings-nav-archived").className).not.toContain("max-md:hidden");
  });

  // TRIUNE-FULL-AUDIT-87cd98da7e79e6
  it.skip("DOES close the sidebar when a section is tapped (drills into content)", () => {
    const { onNavClick } = renderBody();
    fireEvent.click(screen.getByTestId("settings-nav-appearance"));
    expect(onNavClick).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-ac1e079ba218d7
  it.skip("renders Members / Policies sub-categories for an admin, linking under /settings", () => {
    mocks.accountsEnabled = true;
    mocks.isAdmin = true;
    renderBody();
    const members = screen.getByTestId("settings-nav-members");
    const policies = screen.getByTestId("settings-nav-policies");
    expect(members).toHaveAttribute("href", "/settings/members");
    expect(policies).toHaveAttribute("href", "/settings/policies");
  });

  // TRIUNE-FULL-AUDIT-d08c5a0f249179
  it.skip("renders the admin sub-categories for an admin under OIDC (accounts off)", () => {
    // #1489: admin chrome must surface under OIDC, where accounts is off. OIDC
    // advertises a login_url, so this is NOT single-user mode — Members shows.
    mocks.accountsEnabled = false;
    mocks.loginUrl = "/auth/login";
    mocks.isAdmin = true;
    renderBody();
    expect(screen.getByTestId("settings-nav-members")).toHaveAttribute("href", "/settings/members");
    expect(screen.getByTestId("settings-nav-policies")).toHaveAttribute(
      "href",
      "/settings/policies",
    );
  });

  it("hides Members and Sharing but keeps Policies for an admin in single-user mode", () => {
    // Explicit single-user local runtime (single_user marker set): there are
    // no other users to manage or share with, so Members and Sharing drop from
    // the nav. Policies stays — it's meaningful for a solo user's own sessions.
    mocks.accountsEnabled = false;
    mocks.loginUrl = null;
    mocks.singleUser = true;
    mocks.isAdmin = true;
    renderBody();
    expect(screen.queryByTestId("settings-nav-members")).toBeNull();
    expect(screen.queryByTestId("settings-nav-sharing")).toBeNull();
    expect(screen.getByTestId("settings-nav-policies")).toHaveAttribute(
      "href",
      "/settings/policies",
    );
  });

  // TRIUNE-FULL-AUDIT-0ff8548e5e97b0
  it.skip("hides the admin sub-categories for a non-admin", () => {
    mocks.accountsEnabled = true;
    mocks.isAdmin = false;
    renderBody();
    expect(screen.queryByTestId("settings-nav-members")).toBeNull();
    expect(screen.queryByTestId("settings-nav-policies")).toBeNull();
  });
});

describe("useSettingsRoute", () => {
  it.each([false, true])("gates Usage in the General group with usage_page=%s", (enabled) => {
    mocks.usageEnabled = enabled;
    mocks.enabledConnections = ["github"];
    renderBody({ path: "/settings/usage" });
    const general = screen.getByRole("region", { name: "General" });
    const links = within(general).getAllByRole("link");
    const usage = within(general).queryByRole("link", { name: "Usage" });
    expect(routeHook("/embed/settings/usage")).toEqual({
      inSettings: true,
      section: enabled ? "usage" : "general",
    });
    if (enabled) {
      const appearance = within(general).getByRole("link", { name: "Appearance" });
      expect(links[links.indexOf(appearance) + 1]).toBe(usage);
      expect(usage).toHaveAttribute("href", "/settings/usage");
      expect(usage).toHaveAttribute("aria-current", "page");
      expect(usage).not.toHaveClass("max-md:hidden");
    } else {
      expect(usage).toBeNull();
    }
  });

  it.each(["host & laptop / %2F?#é", "settings"])(
    "decodes an embedded host detail route once for %s",
    (hostId) => {
      expect(routeHook(`/ml/omnigent-embed/settings/hosts/${encodeURIComponent(hostId)}`)).toEqual({
        inSettings: true,
        section: "hosts",
        hostId,
      });
    },
  );

  it.each(["/settings/hosts", "/settings/hosts/%E0%A4%A"])(
    "shows the Hosts list for %s",
    (path) => {
      expect(routeHook(path)).toEqual({ inSettings: true, section: "hosts" });
    },
  );

  it.each([false, true])(
    "places Hosts directly before Harnesses and selects Hosts on a deep link (custom agents: %s)",
    (customAgentsEnabled) => {
      mocks.customAgentsEnabled = customAgentsEnabled;
      mocks.agentInstall = customAgentsEnabled;
      renderBody({ path: "/settings/hosts/laptop" });
      const hostsLink = screen.getByRole("link", { name: "Hosts" });
      const harnessesLink = screen.getByRole("link", { name: "Harnesses" });
      const section = screen.getByRole("region", {
        name: "Customize",
      });
      const links = within(section).getAllByRole("link");
      expect(links).toContain(hostsLink);
      expect(links[links.indexOf(hostsLink) + 1]).toBe(harnessesLink);
      expect(links.map((link) => link.getAttribute("href"))).toEqual([
        "/settings/hosts",
        "/settings/harnesses",
        "/settings/connectors",
        "/settings/skills",
        "/settings/plugins",
        "/settings/vault",
        ...(customAgentsEnabled ? ["/settings/custom-agents"] : []),
      ]);
      expect(hostsLink).toHaveAttribute("aria-current", "page");
      expect(hostsLink).toHaveAttribute("href", "/settings/hosts");
    },
  );

  // TRIUNE-FULL-AUDIT-d0b2cc156eab66
  it.skip("treats /settings/members and /settings/policies as in-settings sections on an accounts deploy", () => {
    // The core of the fix: Members / Policies now live UNDER /settings, so the
    // sidebar's `inSettings` gate stays true and the settings nav stays put —
    // the old standalone /members and /policies fell through to inSettings:false
    // (see the bare-path case below), which snapped the sidebar back to the
    // conversation list.
    mocks.accountsEnabled = true;
    expect(routeHook("/settings/members")).toEqual({ inSettings: true, section: "members" });
    expect(routeHook("/settings/policies")).toEqual({ inSettings: true, section: "policies" });
  });

  // TRIUNE-FULL-AUDIT-9fcb3052d56cd0
  it.skip("treats the admin sections as valid destinations even when accounts is off (OIDC)", () => {
    // #1489: Members / Policies are admin sections valid in ANY multi-user
    // mode (accounts AND OIDC). They no longer fall back to the default
    // section off an accounts deploy — the nav gates them on is_admin and the
    // pages self-gate / the server 403s. OIDC has a login_url, so it's NOT
    // single-user mode and Members stays valid.
    mocks.accountsEnabled = false;
    mocks.loginUrl = "/auth/login";
    expect(routeHook("/settings/members")).toEqual({ inSettings: true, section: "members" });
    expect(routeHook("/settings/policies")).toEqual({ inSettings: true, section: "policies" });
  });

  // TRIUNE-FULL-AUDIT-60e91c974694c5
  it.skip("keeps Members / Sharing valid on a multi-user header-auth deploy (not single_user)", () => {
    // Header-auth multi-user (SSO proxy): accounts off AND no login_url, same
    // shape as single-user, but single_user is false so the admin sections
    // stay valid. This is the regression the single_user signal fixes.
    mocks.accountsEnabled = false;
    mocks.loginUrl = null;
    mocks.singleUser = false;
    expect(routeHook("/settings/members")).toEqual({ inSettings: true, section: "members" });
    expect(routeHook("/settings/sharing")).toEqual({ inSettings: true, section: "sharing" });
  });

  // TRIUNE-FULL-AUDIT-0f960aa3cbfed2
  it.skip("redirects a direct /settings/members or /settings/sharing to the default section in single-user mode", () => {
    // Explicit single-user local runtime (single_user marker): Members and
    // Sharing are hidden, so a direct hit to either falls back to the default
    // section (General). Policies stays valid — it's functional single-user.
    mocks.accountsEnabled = false;
    mocks.loginUrl = null;
    mocks.singleUser = true;
    expect(routeHook("/settings/members")).toEqual({ inSettings: true, section: "general" });
    expect(routeHook("/settings/sharing")).toEqual({ inSettings: true, section: "general" });
    expect(routeHook("/settings/policies")).toEqual({ inSettings: true, section: "policies" });
  });

  // TRIUNE-FULL-AUDIT-0d6dbc132e23e4
  it.skip("reports NOT in settings for the legacy standalone /members and /policies paths", () => {
    // These paths only exist as redirects now; if one is ever hit directly it
    // must NOT read as in-settings (that was the bug's mechanism).
    expect(routeHook("/members").inSettings).toBe(false);
    expect(routeHook("/policies").inSettings).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-502d5917bd50c2
  it.skip("keeps explicit settings sections and defaults bare or unknown sections to General", () => {
    expect(routeHook("/settings/appearance")).toEqual({
      inSettings: true,
      section: "appearance",
    });
    expect(routeHook("/settings/updates")).toEqual({
      inSettings: true,
      section: "updates",
    });
    expect(routeHook("/settings")).toEqual({ inSettings: true, section: "general" });
    expect(routeHook("/settings/not-a-section")).toEqual({
      inSettings: true,
      section: "general",
    });
    // A non-settings route is out of settings.
    expect(routeHook("/inbox").inSettings).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-e5a3f0d99a4dd1
  it.skip("parses the harness details segment of the harnesses section", () => {
    expect(routeHook("/settings/harnesses")).toEqual({ inSettings: true, section: "harnesses" });
    expect(routeHook("/settings/harnesses/claude-native")).toEqual({
      inSettings: true,
      section: "harnesses",
      harness: "claude-native",
    });
  });

  // TRIUNE-FULL-AUDIT-11926066680e42
  it.skip("keeps General as the bare settings default when a login session exists", () => {
    mocks.loginUrl = "/login";
    expect(routeHook("/settings")).toEqual({ inSettings: true, section: "general" });
  });

  // TRIUNE-FULL-AUDIT-a6b3c15a7fd56f
  it.skip("matches the settings segment under an embed basename", () => {
    // Basename-agnostic: the sidebar rebases links behind the app's back in the
    // embed, so detection keys off the `settings` segment wherever it lands.
    mocks.accountsEnabled = true;
    expect(routeHook("/ml/omnigent-embed/settings/members")).toEqual({
      inSettings: true,
      section: "members",
    });
  });
});

it.each(["", "?tab=general", "?tab=settings"])(
  "keeps harness General on the harness detail route for %s",
  (suffix) => {
    expect(routeHook(`/embed/settings/harnesses/claude-native${suffix}`)).toEqual({
      inSettings: true,
      section: "harnesses",
      harness: "claude-native",
    });
  },
);

function routeHook(path: string) {
  const w = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
  );
  return renderHook(() => useSettingsRoute(), { wrapper: w }).result.current;
}

describe("custom agent settings availability", () => {
  // TRIUNE-FULL-AUDIT-1455c0aae1d350
  it.skip.each(["agent/space %2F?#é", "a%percent", "simple-id"])(
    "decodes the agent ID once: %s",
    (agentId) => {
      mocks.customAgentsEnabled = true;
      mocks.agentInstall = true;
      expect(
        routeHook(`/ml/omnigent-embed/settings/custom-agents/${encodeURIComponent(agentId)}`),
      ).toEqual({
        inSettings: true,
        section: "custom-agents",
        agentId,
      });
    },
  );

  // TRIUNE-FULL-AUDIT-dc4ba17d225347
  it.skip("falls back to the agent list for malformed URL escapes", () => {
    mocks.customAgentsEnabled = true;
    mocks.agentInstall = true;
    expect(routeHook("/settings/custom-agents/%E0%A4%A")).toEqual({
      inSettings: true,
      section: "custom-agents",
    });
  });

  // TRIUNE-FULL-AUDIT-1d05e2b247190b
  it.skip.each([
    [undefined, true],
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])("gates nav and direct routes with flag=%s and API=%s", (flag, api) => {
    mocks.customAgentsEnabled = flag;
    mocks.agentInstall = api;
    renderBody();
    const enabled = flag === true && api;
    expect(!!screen.queryByTestId("settings-nav-custom-agents")).toBe(enabled);
    const group = screen.getByRole("heading", { name: "Customize" });
    expect(group.parentElement).toContainElement(screen.getByTestId("settings-nav-harnesses"));
    if (enabled) {
      expect(group.parentElement).toContainElement(
        screen.getByTestId("settings-nav-custom-agents"),
      );
    }
    for (const suffix of ["", "/new", "/agent-1"]) {
      expect(routeHook(`/settings/custom-agents${suffix}`).section).toBe(
        flag && api ? "custom-agents" : "general",
      );
    }
  });

  it("redirects legacy Accounts links and keeps personal Account settings separate", () => {
    expect(routeHook("/embed/settings/accounts")).toEqual({
      inSettings: true,
      section: "harnesses",
      redirectTo: "/settings/harnesses",
    });
    expect(routeHook("/settings/account").section).toBe("account");
    renderBody();
    expect(screen.queryByRole("link", { name: "Accounts" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-2df4361e66bcfd
  it.skip("groups Harnesses and Custom agents under Customize and parses embedded detail routes", () => {
    mocks.customAgentsEnabled = true;
    mocks.agentInstall = true;
    const groups = settingsNavGroups(false, true, false, false, false, true);
    expect(groups.map((group) => group.title)).toEqual([
      "General",
      "Customize",
      "Desktop",
      "Archived",
    ]);
    expect(
      groups.find((group) => group.title === "Customize")?.items.map((item) => item.id),
    ).toEqual(["hosts", "harnesses", "connectors", "skills", "plugins", "vault", "custom-agents"]);
    expect(
      groups.flatMap((group) => group.items).filter((item) => item.id === "harnesses"),
    ).toHaveLength(1);
    expect(routeHook("/ml/omnigent-embed/settings/custom-agents/agent-1")).toEqual({
      inSettings: true,
      section: "custom-agents",
      agentId: "agent-1",
    });
  });
});
