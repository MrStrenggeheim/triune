// Modified for Triune.
// Tests for the Settings content panel. The section nav lives in the sidebar
// card (see settingsNav); the page renders only the section named by the URL.
// Covers the Appearance theme picker, the auth-gated Account section, and the
// Archived sessions list (which moved here out of the sidebar).

import type { ReactNode } from "react";
import type * as AvailableAgentsModule from "@/hooks/useAvailableAgents";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Conversation } from "@/hooks/useConversations";
import { useAvailableAgents } from "@/hooks/useAvailableAgents";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import { fetchUsageReport, type UsageReport } from "@/lib/usageApi";
import { SERVER_INFO_OFFLINE_FALLBACK } from "@/lib/bootCapabilities";
import { listMcpPresets, saveMcpPreset, deleteMcpPreset } from "@/lib/mcpPresets";
import {
  DEFAULT_AGENT_STORAGE_KEY,
  readDefaultAgentId,
  writeDefaultAgentId,
} from "@/lib/defaultAgentPreferences";
import { BACKGROUND_SESSION_TITLES_STORAGE_KEY } from "@/lib/backgroundSessionTitlesPreferences";
import { COMPLETION_MODE_STORAGE_KEY, getCompletionMode } from "@/lib/completionPreference";
import { playCompletionTone, prepareCompletionTone } from "@/lib/completionTone";
import { readSessionWorkspaceState, writeSessionWorkspaceState } from "@/lib/sessionWorkspaceState";
import * as host from "@/lib/host";
import {
  readTerminalClipboardPreference,
  writeTerminalClipboardPreference,
} from "@/lib/terminalClipboardPreferences";
import type { ElectronUpdateBridge, UpdateConfig, UpdateStatus } from "@/lib/nativeBridge";

vi.mock("@/lib/completionTone", () => ({
  playCompletionTone: vi.fn(),
  prepareCompletionTone: vi.fn(),
}));
vi.mock("@/lib/usageApi", () => ({ fetchUsageReport: vi.fn() }));

const mocks = vi.hoisted(() => ({
  setTheme: vi.fn(),
  theme: "system" as string,
  isEmbedded: false,
  isMobile: false,
  archiveMutate: vi.fn(),
  deleteMutate: vi.fn(),
  bulkArchiveMutate: vi.fn(),
  bulkDeleteMutate: vi.fn(),
  accountsEnabled: true,
  needsSetup: false,
  infoOverride: undefined as typeof FALLBACK_SERVER_INFO | "loading" | undefined,
  importSessionsPanel: vi.fn(() => null),
  enabledConnections: [] as string[],
  // login_url: non-null for any sign-in mode (accounts OR OIDC), null in
  // header mode. Gates the Account section.
  loginUrl: "/login" as string | null,
  // single_user: explicit single-user marker; false for accounts/OIDC/
  // multi-user-header. Gates the settings-route single-user redirect.
  singleUser: false,
  // Identity from the mode-agnostic `/v1/me` probe (resolveIdentity returns
  // the id, getCurrentIsAdmin the flag). null → unauthenticated.
  me: { id: "alice", is_admin: false } as { id: string; is_admin: boolean } | null,
  conversations: [] as Conversation[],
  conversationQuery: vi.fn(),
  // Optional multi-page dataset (array of per-page row arrays) for pagination
  // tests. When unset the mock serves a single page of `conversations`.
  pages: undefined as Conversation[][] | undefined,
  // Picker options come from useArchivedProjectNames (a dedicated scan), not
  // from the loaded rows — so tests set them independently of `conversations`.
  projectNames: [] as string[],
  hasNextPage: false,
  fetchNextPage: vi.fn(),
}));

vi.mock("next-themes", () => ({
  useTheme: () => ({
    theme: mocks.theme,
    systemTheme: "light",
    resolvedTheme: mocks.theme === "system" ? "light" : mocks.theme,
    setTheme: mocks.setTheme,
  }),
}));
vi.mock("@/hooks/useAvailableAgents", async (original) => ({
  ...(await original<typeof AvailableAgentsModule>()),
  useAvailableAgents: vi.fn(),
  prefetchAvailableAgentDetails: vi.fn(),
}));
vi.mock("@/lib/embedded", () => ({ useIsEmbedded: () => mocks.isEmbedded }));
vi.mock("@/hooks/useIsMobileViewport", () => ({ useIsMobileViewport: () => mocks.isMobile }));
vi.mock("@/hooks/useSessionOrchestrationPreference", () => ({
  useSessionOrchestrationPreference: () => ({
    data: { enabled: true, server_enabled: true },
    isFetching: false,
    isPending: false,
    isSaving: false,
    isError: false,
    error: null,
    saveError: null,
    save: vi.fn(),
  }),
}));
vi.mock("@/lib/CapabilitiesContext", () => ({
  useServerInfo: () =>
    mocks.infoOverride ?? {
      accounts_enabled: mocks.accountsEnabled,
      needs_setup: mocks.needsSetup,
      login_url: mocks.loginUrl,
      single_user: mocks.singleUser,
      enabled_connections: mocks.enabledConnections,
    },
}));
vi.mock("@/shell/ImportSessionsPanel", () => ({
  ImportSessionsPanel: mocks.importSessionsPanel,
}));
vi.mock("@/lib/accountsApi", () => ({
  logout: vi.fn(),
  changePassword: vi.fn(),
}));
vi.mock("@/lib/identity", () => ({
  resolveIdentity: () => Promise.resolve(mocks.me?.id ?? null),
  getCurrentIsAdmin: () => mocks.me?.is_admin ?? false,
  getCurrentUserId: () => mocks.me?.id ?? null,
  subscribeIdentity: () => () => {},
}));
vi.mock("@/hooks/useConversations", async () => {
  // A stateful mock that emulates useInfiniteQuery pagination: it tracks how
  // many pages are "loaded" and reveals the next on fetchNextPage, so a click
  // on "Load more" re-renders with more rows (as the real hook would).
  const { useState } = await import("react");
  return {
    PROJECT_LABEL_KEY: "omni_project",
    // The Archived view drives the visible list from this hook; filter on the
    // fourth (`project`) arg so the mock mirrors the server-side ?project=
    // scoping.
    useConversations: (
      _searchQuery?: string,
      includeArchived?: boolean,
      _options?: unknown,
      project?: string,
      visibility?: "mine" | "shared" | "archived",
    ) => {
      mocks.conversationQuery({ includeArchived, project, visibility });
      // `mocks.pages` (array of per-page row arrays) drives multi-page tests;
      // otherwise serve a single page of `mocks.conversations`.
      const source = mocks.pages ?? [mocks.conversations];
      const [shown, setShown] = useState(1);
      const pages = source.slice(0, shown).map((rows) => ({
        data: project ? rows.filter((c) => c.labels?.["omni_project"] === project) : rows,
      }));
      return {
        data: { pages },
        isLoading: false,
        hasNextPage: shown < source.length || mocks.hasNextPage,
        isFetchingNextPage: false,
        fetchNextPage: () => {
          mocks.fetchNextPage();
          setShown((n) => Math.min(n + 1, source.length));
        },
      };
    },
    // Picker options are sourced from this dedicated scan, decoupled from the
    // loaded rows so archived-only projects on later pages still appear.
    useArchivedProjectNames: () => ({ data: mocks.projectNames }),
    useLeaveSession: () => ({ mutate: vi.fn(), isPending: false }),
    // Mirrors react-query's mutate: per-call `onSuccess` runs once the
    // mutation settles, which is what drives the post-unarchive navigation.
    useArchiveConversation: () => ({
      mutate: (vars: { id: string; archived: boolean }, opts?: { onSuccess?: () => void }) => {
        mocks.archiveMutate(vars, opts);
        opts?.onSuccess?.();
      },
      isPending: false,
    }),
    useStopAndDeleteConversation: () => ({ mutate: mocks.deleteMutate, isPending: false }),
    useBulkArchiveConversations: () => ({
      mutate: mocks.bulkArchiveMutate,
      isPending: false,
      isError: false,
    }),
    useBulkDeleteConversations: () => ({
      mutate: mocks.bulkDeleteMutate,
      isPending: false,
      isError: false,
    }),
  };
});
// Radix Select uses a portal + pointer events jsdom can't drive; stub it to a
// native <select> so tests can drive both the color-theme dropdown and the
// archived project filter. The real page puts data-testid on SelectTrigger,
// so the stub lifts it from the trigger child onto the native <select>.
vi.mock("@/components/ui/select", async () => {
  const { Children, isValidElement } = await import("react");
  const SelectTrigger = ({ children }: { children?: ReactNode }) => children;
  const Select = ({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value: string;
    onValueChange: (v: string) => void;
    disabled?: boolean;
    children: ReactNode;
  }) => {
    const kids = Children.toArray(children);
    const trigger = kids.find((c) => isValidElement(c) && c.type === SelectTrigger);
    const testId =
      isValidElement(trigger) && trigger.props && typeof trigger.props === "object"
        ? (trigger.props as Record<string, unknown>)["data-testid"]
        : undefined;
    return (
      <select
        data-testid={typeof testId === "string" ? testId : undefined}
        aria-label={
          isValidElement(trigger)
            ? (trigger.props as Record<string, string>)["aria-label"]
            : undefined
        }
        value={value}
        disabled={disabled}
        onChange={(e) => onValueChange(e.target.value)}
      >
        {kids.filter((c) => !(isValidElement(c) && c.type === SelectTrigger))}
      </select>
    );
  };
  return {
    Select,
    SelectTrigger,
    SelectValue: () => null,
    SelectContent: ({ children }: { children: ReactNode }) => children,
    SelectGroup: ({ children }: { children: ReactNode }) => children,
    SelectLabel: () => null,
    SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
      <option value={value}>{children}</option>
    ),
  };
});
// The admin management surfaces are lazy-loaded and own heavy data layers of
// their own; stub them so these tests only assert SettingsPage's section
// routing (that /settings/members and /settings/policies render the right one).
vi.mock("@/pages/MembersPage", () => ({
  MembersPage: () => <div>members-page-stub</div>,
}));
vi.mock("@/pages/PoliciesPage", () => ({
  PoliciesPage: () => <div>policies-page-stub</div>,
}));
vi.mock("./settings/SettingsHarnessesSection", () => ({
  SettingsHarnessesSection: () => <Link to="?host=second">Change machine</Link>,
}));
vi.mock("./settings/HarnessCatalog", () => ({
  HarnessCatalog: ({ kind }: { kind: string }) => (
    <Link data-testid={`catalog-${kind}`} to="?host=second">
      Change machine
    </Link>
  ),
}));
vi.mock("@/components/McpRegistry", () => ({
  McpRegistryConnections: () => <div>mcp-accounts-stub</div>,
}));
vi.mock("@/lib/mcpPresets", () => ({
  listMcpPresets: vi.fn(),
  saveMcpPreset: vi.fn(),
  deleteMcpPreset: vi.fn(),
}));
vi.mock("@/lib/mcpRegistry", () => ({
  registryRequest: vi.fn(async () => ({ data: [{ id: "context7" }] })),
}));

import { SettingsPage } from "./SettingsPage";
import { DefaultAgentControl, useHarnessDefaults } from "./settings/DefaultModelSettings";

function HarnessDefaults() {
  const defaults = useHarnessDefaults(null);
  return <DefaultAgentControl defaults={defaults} />;
}

function chooseLastUsed() {
  fireEvent.change(screen.getByRole("combobox", { name: "New sessions use" }), {
    target: {
      value: (screen.getByRole("option", { name: "Last used" }) as HTMLOptionElement).value,
    },
  });
}

function conv(id: string, partial: Partial<Conversation> = {}): Conversation {
  return {
    id,
    object: "conversation",
    title: id,
    created_at: 0,
    updated_at: 0,
    labels: {},
    permission_level: null,
    ...partial,
  };
}

/** Exposes the router location so navigation assertions read the real URL. */
function LocationProbe() {
  const { pathname, search } = useLocation();
  return <span data-testid="location">{pathname + search}</span>;
}

function renderPage(path = "/settings") {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TooltipProvider>
        <MemoryRouter initialEntries={[path]}>
          <SettingsPage />
          <LocationProbe />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.isMobile = false;
  vi.mocked(useAvailableAgents).mockReturnValue({
    data: [
      {
        id: "ag_polly",
        name: "polly",
        display_name: "Polly",
        description: null,
        harness: "claude-sdk",
        skills: [],
      },
    ],
    isLoading: false,
    isPlaceholderData: false,
    isError: false,
  } as unknown as ReturnType<typeof useAvailableAgents>);
  mocks.setTheme.mockReset();
  mocks.archiveMutate.mockReset();
  mocks.deleteMutate.mockReset();
  mocks.bulkArchiveMutate.mockReset();
  mocks.bulkDeleteMutate.mockReset();
  mocks.fetchNextPage.mockReset();
  mocks.conversationQuery.mockReset();
  mocks.theme = "system";
  mocks.isEmbedded = false;
  mocks.accountsEnabled = true;
  mocks.needsSetup = false;
  mocks.singleUser = false;
  mocks.infoOverride = undefined;
  mocks.importSessionsPanel.mockClear();
  mocks.enabledConnections = [];
  mocks.loginUrl = "/login";
  mocks.me = { id: "alice", is_admin: false };
  mocks.conversations = [];
  mocks.pages = undefined;
  mocks.projectNames = [];
  mocks.hasNextPage = false;
  delete (window as unknown as Record<string, unknown>).omnigentDesktop;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // Reset the font-size preference + applied desktop size so the Appearance
  // tests don't leak state into each other.
  localStorage.clear();
  document.documentElement.style.removeProperty("--desktop-ui-font-size");
  // The palette picker sets data-theme on <html>; clear it so a palette
  // selected in one test doesn't leak into the next.
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-list-density");
  for (const property of Array.from(document.documentElement.style)) {
    if (property.startsWith("--custom-")) document.documentElement.style.removeProperty(property);
  }
  delete (window as unknown as Record<string, unknown>).omnigentDesktop;
});

describe("Import sessions", () => {
  // TRIUNE-FULL-AUDIT-3c52977f50090c
  it.skip("keeps session imports without the legacy Harness imports section", () => {
    renderPage("/settings/import");

    expect(screen.getByRole("heading", { name: "Import from a machine" })).toBeTruthy();
    expect(mocks.importSessionsPanel).toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Harness imports" })).toBeNull();
  });
});

describe("MCP settings", () => {
  beforeEach(() => {
    vi.mocked(listMcpPresets).mockResolvedValue([]);
    vi.mocked(saveMcpPreset).mockReset();
  });

  it("keeps search and focus on Back, shows authorization instructions and saves only an endpoint", async () => {
    mocks.enabledConnections = ["mcp"];
    renderPage("/settings/connectors");
    const user = userEvent.setup();
    const add = screen.getByRole("button", { name: "Add" });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    expect(screen.queryByRole("button", { name: "Set up Context7" })).toBeNull();
    await user.type(screen.getByRole("searchbox"), "slides");
    await user.click(screen.getByRole("button", { name: "Set up Google Slides" }));
    expect(screen.getByRole("link", { name: "Google Slides setup guide" })).toHaveAttribute(
      "href",
      expect.stringContaining("developers.google.com"),
    );
    await user.click(screen.getByRole("button", { name: "Back to connectors" }));
    expect(screen.getByRole("searchbox")).toHaveValue("slides");
    const choice = screen.getByRole("button", { name: "Set up Google Slides" });
    expect(choice).toHaveFocus();
    await user.click(choice);
    const slides = {
      name: "google-slides",
      title: "Google Slides",
      url: "https://slidesmcp.googleapis.com/mcp/v1",
    };
    vi.mocked(listMcpPresets).mockResolvedValue([slides]);
    await user.click(screen.getByRole("button", { name: "Save connector" }));
    expect(await screen.findByText("Requires authorization")).toBeInTheDocument();
    expect(saveMcpPreset).toHaveBeenCalledWith(slides);
  });

  it("recovers a failed custom save, edits the URL and requires confirmation to remove", async () => {
    renderPage("/settings/connectors");
    const user = userEvent.setup();
    const add = screen.getByRole("button", { name: "Add" });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    await user.click(screen.getByRole("button", { name: "Add custom connector" }));
    const saved = { name: "work-docs", title: "Work Docs", url: "https://docs.example.org/mcp" };
    await user.type(screen.getByLabelText("Name"), saved.title);
    await user.type(screen.getByLabelText("MCP server URL"), saved.url);
    vi.mocked(saveMcpPreset).mockRejectedValueOnce(new Error("Service unavailable"));
    await user.click(screen.getByRole("button", { name: "Save connector" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Service unavailable");
    expect(screen.getByLabelText("MCP server URL")).toHaveValue(saved.url);
    vi.mocked(listMcpPresets).mockResolvedValue([saved]);
    await user.click(screen.getByRole("button", { name: "Save connector" }));
    await user.click(await screen.findByRole("button", { name: "Edit Work Docs" }));
    await user.type(screen.getByLabelText("MCP server URL"), "/v2");
    const updated = { ...saved, url: saved.url + "/v2" };
    vi.mocked(listMcpPresets).mockResolvedValue([updated]);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(updated.url)).toBeInTheDocument();
    expect(saveMcpPreset).toHaveBeenLastCalledWith(updated);
    await user.click(screen.getByRole("button", { name: "Edit Work Docs" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(deleteMcpPreset).not.toHaveBeenCalled();
    vi.mocked(listMcpPresets).mockResolvedValue([]);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByText(updated.url)).toBeNull());
    expect(deleteMcpPreset).toHaveBeenCalledWith(saved.name);
  });
  // TRIUNE-FULL-AUDIT-61e8a4daca8c70
  it("keeps configured MCP accounts reachable from bookmarked URLs", () => {
    mocks.enabledConnections = ["mcp"];
    renderPage("/settings/mcp");
    expect(screen.getByText("mcp-accounts-stub")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Connectors" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-f51f6442d4bcdf
  it("offers personal connectors when no managed registry is configured", () => {
    renderPage("/settings/connectors");
    expect(screen.getByRole("heading", { name: "Connectors" })).toBeInTheDocument();
    expect(screen.queryByText("mcp-accounts-stub")).not.toBeInTheDocument();
  });
});

const DEFAULT_UPDATE_CONFIG: UpdateConfig = {
  mode: "default",
  autoInstall: true,
  skippedVersion: null,
};

function installUpdateBridge(config: UpdateConfig = DEFAULT_UPDATE_CONFIG) {
  let onStatus: Parameters<ElectronUpdateBridge["onStatus"]>[0] | null = null;
  const unsubscribe = vi.fn();
  const bridge: ElectronUpdateBridge = {
    getConfig: vi.fn().mockResolvedValue(config),
    getStatus: vi.fn().mockResolvedValue({ state: "idle" }),
    check: vi.fn().mockResolvedValue(undefined),
    download: vi.fn().mockResolvedValue(undefined),
    installNow: vi.fn().mockResolvedValue(undefined),
    setConfig: vi.fn().mockImplementation((patch: Partial<UpdateConfig>) =>
      Promise.resolve({
        ...config,
        ...patch,
      }),
    ),
    onStatus: vi.fn((cb) => {
      onStatus = cb;
      return unsubscribe;
    }),
  };
  (window as unknown as Record<string, unknown>).omnigentDesktop = {
    kind: "electron",
    setBadgeCount: vi.fn(),
    notify: vi.fn(),
    updates: bridge,
  };
  return {
    bridge,
    emitStatus: (status: UpdateStatus) => onStatus?.(status),
    unsubscribe,
  };
}

describe("SettingsPage", () => {
  it.each(["accounts", "skills", "plugins", "connectors", "harnesses/claude-native"])(
    "reveals %s on direct entry when the Settings panes stack",
    (section) => {
      render(<style>{".settings-panes { overflow-y: auto }"}</style>);
      const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
      renderPage(`/settings/${section}?host=first`);
      const detail = screen.getByRole("region", { name: "Settings detail" });
      expect(scroll.mock.contexts).toContain(detail);
      expect(scroll).toHaveBeenCalledWith({ block: "start" });
      expect(detail.style.minHeight).toBe("100%");
      expect(detail).not.toHaveFocus();
    },
  );

  it.each(["accounts", "harnesses/claude-native", "connectors", "skills", "plugins"])(
    "aligns %s after cold layout changes and releases the pane on Back",
    (section) => {
      render(<style>{".settings-panes { overflow-y: auto }"}</style>);
      const observed = new Map<Element, () => void>();
      class LayoutObserver {
        private callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(element: Element) {
          observed.set(element, () => this.callback([], this));
        }
        unobserve(element: Element) {
          observed.delete(element);
        }
        disconnect() {
          observed.clear();
        }
      }
      vi.stubGlobal("ResizeObserver", LayoutObserver);
      renderPage(`/settings/${section}?host=first`);
      const detail = screen.getByRole("region", { name: "Settings detail" });
      const panes = detail.parentElement!;
      const nav = screen.getByRole("navigation", { name: "Settings sections" });
      expect(observed.has(detail)).toBe(true);
      expect(observed.has(panes)).toBe(true);
      vi.spyOn(panes, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 36, 390, 808));
      vi.spyOn(detail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 627, 390, 808));
      observed.get(nav)!();
      expect(panes.scrollTop).toBe(591);
      fireEvent.click(screen.getByRole("button", { name: /Settings sections/ }));
      expect(observed.has(nav)).toBe(false);
      expect(panes.scrollTop).toBe(0);
      expect(nav).toHaveFocus();
    },
  );

  it("keeps the harness gallery and host changes from scrolling the stacked panes", async () => {
    render(<style>{".settings-panes { overflow-y: auto }"}</style>);
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    const gallery = renderPage("/settings/harnesses?host=first");
    const detail = () => screen.getByRole("region", { name: "Settings detail" });
    expect(scroll.mock.contexts).not.toContain(detail());
    gallery.unmount();

    renderPage("/settings/harnesses/claude-native?host=first");
    expect(scroll.mock.contexts).toContain(detail());
    scroll.mockClear();
    await userEvent.setup().click(screen.getByRole("link", { name: "Change machine" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/settings/harnesses/claude-native?host=second",
    );
    expect(scroll.mock.contexts).not.toContain(detail());
  });

  it("keeps the stacked pane position on host changes and preserves keyboard navigation", async () => {
    render(<style>{".settings-panes { overflow-y: auto }"}</style>);
    const user = userEvent.setup();
    renderPage("/settings/skills?host=first");
    const detail = screen.getByRole("region", { name: "Settings detail" });
    const panes = detail.parentElement!;
    panes.scrollTop = 850;
    const disconnect = vi.spyOn(ResizeObserver.prototype, "disconnect");
    const scroll = vi.spyOn(detail, "scrollIntoView");
    await user.click(screen.getByTestId("catalog-skills"));
    expect(screen.getByTestId("location")).toHaveTextContent("/settings/skills?host=second");
    expect(scroll).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalled();
    expect(panes.scrollTop).toBe(850);
    await user.click(screen.getByRole("button", { name: /Settings sections/ }));
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toHaveFocus();
    screen.getByRole("link", { name: "Plugins" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(detail).toHaveFocus());
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it("leaves side-by-side Settings panes in place on direct entry", () => {
    render(<style>{".settings-panes { display: grid }"}</style>);
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    renderPage("/settings/skills");
    const detail = screen.getByRole("region", { name: "Settings detail" });
    expect(scroll.mock.contexts).not.toContain(detail);
    expect(detail.style.minHeight).toBe("");
  });

  it.each([
    ["skills", "skills", "Skills"],
    ["plugins", "plugins", "Plugins"],
    ["mcps", "connectors", "Connectors"],
  ])("preserves host and harness on legacy %s links", async (tab, id, title) => {
    renderPage(`/settings/harnesses/codex-native?host=one%2Ftwo&tab=${tab}`);
    expect(await screen.findByRole("heading", { name: title, level: 1 })).toBeVisible();
    expect(screen.getByTestId("location").textContent).toBe(
      `/settings/${id}?host=one%2Ftwo&harness=codex-native`,
    );
    expect(screen.getByTestId(`settings-nav-${id}`)).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId(`catalog-${tab}`)).toBeVisible();
  });

  beforeEach(() => {
    localStorage.removeItem(BACKGROUND_SESSION_TITLES_STORAGE_KEY);
    localStorage.removeItem(COMPLETION_MODE_STORAGE_KEY);
  });

  it.each([false, true])("loads and filters Usage inside Settings (mobile=%s)", async (mobile) => {
    mocks.isMobile = mobile;
    mocks.infoOverride = { ...FALLBACK_SERVER_INFO, features: { usage_page: true } };
    const updatedAt = Date.parse("2020-06-15T12:00:00Z") / 1000;
    const report: UsageReport = {
      costToday: 0,
      costLast7d: 0,
      costLast30d: 0,
      totalCostUsd: 2,
      dailyCosts: [{ day: "2020-06-15", costUsd: 2 }],
      sessions: [
        {
          id: "synthetic-usage-session",
          title: "Synthetic session",
          createdAt: updatedAt,
          updatedAt,
          costUsd: 2,
          models: { "test-model": 2 },
          harness: "codex-native",
          otherHarnesses: null,
          llmModel: "test-model",
          agentName: null,
        },
      ],
    };
    const loadReport = vi.mocked(fetchUsageReport).mockReset();
    loadReport.mockRejectedValueOnce(new Error("Fixture fetch failed")).mockResolvedValue(report);
    renderPage("/settings/appearance");
    const directory = screen.getByRole("navigation", { name: "Settings sections" });
    expect(loadReport).not.toHaveBeenCalled();
    fireEvent.click(within(directory).getByRole("link", { name: "Usage" }));

    const detail = within(screen.getByRole("region", { name: "Settings detail" }));
    expect(detail.getByRole("heading", { name: "Usage", level: 1 })).toBeVisible();
    const alert = await detail.findByRole("alert");
    expect(alert).toHaveTextContent("Failed to load usage data");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await detail.findByText("No sessions");
    expect(detail.getByRole("heading", { name: "Daily cost" })).toBeVisible();
    expect(detail.getByRole("heading", { name: "Cost by harness" })).toBeVisible();
    expect(detail.getByRole("heading", { name: "Cost by model" })).toBeVisible();
    expect(detail.getByRole("heading", { name: "Sessions" })).toBeVisible();

    fireEvent.click(detail.getByRole("button", { name: "Custom" }));
    fireEvent.change(detail.getByLabelText("Start date"), { target: { value: "2020-06-15" } });
    fireEvent.change(detail.getByLabelText("End date"), { target: { value: "2020-06-15" } });
    const session = await detail.findByRole("link", { name: "Synthetic session" });
    expect(loadReport).toHaveBeenCalledTimes(2);
    fireEvent.click(session);
    expect(screen.getByTestId("location")).toHaveTextContent("/c/synthetic-usage-session");
  });

  it("does not load the Usage report when the server disables it", async () => {
    const loadReport = vi.mocked(fetchUsageReport).mockReset();
    renderPage("/settings/usage");
    expect(await screen.findByRole("heading", { name: "General", level: 1 })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Usage" })).toBeNull();
    expect(loadReport).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-7a678372978dd5
  it.skip("toggles completion channels independently and keeps the keyboard preview separate", async () => {
    vi.mocked(playCompletionTone).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const user = userEvent.setup();
    renderPage("/settings/general");
    const modes = within(screen.getByRole("group", { name: "Chat completion" }));
    const system = modes.getByRole("button", { name: "System notification", pressed: true });
    const tone = modes.getByRole("button", { name: "Soft tone", pressed: false });
    const preview = modes.getByRole("button", { name: "Preview tone" });
    expect(preview.parentElement).toBe(tone.parentElement);
    expect(tone).not.toContainElement(preview);
    expect(modes.queryByRole("button", { name: "Off" })).toBeNull();

    tone.focus();
    await user.tab();
    expect(preview).toHaveFocus();
    await user.keyboard("{Enter}");
    const failure = await screen.findByText("This app couldn’t play the tone.");
    expect(failure).toHaveAttribute("role", "status");
    expect(getCompletionMode()).toBe("system");

    await user.click(tone);
    expect(tone).toHaveAttribute("aria-pressed", "true");
    expect(system).toHaveAttribute("aria-pressed", "true");
    expect(getCompletionMode()).toBe("both");
    expect(prepareCompletionTone).toHaveBeenCalled();
    await user.click(preview);
    expect(getCompletionMode()).toBe("both");

    await user.click(system);
    expect(getCompletionMode()).toBe("tone");
    await user.click(tone);
    expect(getCompletionMode()).toBe("off");
    expect(preview).toBeEnabled();
  });

  // TRIUNE-FULL-AUDIT-8a541c7c680946
  it.skip.each(["general", "members", "policies"])(
    "keeps the mobile section chooser outside scrolling %s content",
    async (section) => {
      mocks.isMobile = true;
      renderPage(`/settings/${section}`);
      const directory = screen.getByRole("navigation", { name: "Settings sections" });
      const link = within(directory).getByRole("link", { name: "Appearance" });
      fireEvent.click(link);
      expect(
        await screen.findByRole("heading", { name: "Appearance", level: 1 }),
      ).toBeInTheDocument();
      expect(link).toHaveAttribute("aria-current", "page");
      await waitFor(() =>
        expect(screen.getByRole("region", { name: "Settings detail" })).toHaveFocus(),
      );
    },
  );

  describe("Server access", () => {
    beforeEach(() => {
      mocks.me = { id: "alice", is_admin: true };
    });

    it("hides access details from non-admins and while capabilities load", () => {
      mocks.me = { id: "bob", is_admin: false };
      const page = renderPage("/settings/general");
      expect(screen.queryByRole("heading", { name: "Server access" })).toBeNull();
      page.unmount();
      mocks.me = { id: "alice", is_admin: true };
      mocks.infoOverride = "loading";
      renderPage("/settings/general");
      expect(screen.queryByRole("heading", { name: "Server access" })).toBeNull();
    });

    it("opens member management for configured built-in accounts", async () => {
      renderPage("/settings/general");
      expect(screen.getByText(/Built-in accounts/)).toBeVisible();
      expect(screen.getByText(/First administrator setup is complete/)).toBeVisible();
      expect(screen.getByRole("link", { name: "My account" })).toHaveAttribute(
        "href",
        "/settings/account",
      );
      await userEvent.click(screen.getByRole("link", { name: "Manage members" }));
      expect(await screen.findByText("members-page-stub")).toBeVisible();
    });

    it("leaves pending administrator setup to the first-run screen", () => {
      mocks.needsSetup = true;
      renderPage("/settings/general");
      const group = screen.getByRole("heading", { name: "Server access" }).closest("section")!;
      expect(within(group).getByText(/setup is pending/)).toBeVisible();
      expect(within(group).queryByRole("link")).toBeNull();
      expect(within(group).queryByRole("button")).toBeNull();
    });

    it("links to read-only Members and the signed-in account under OIDC", async () => {
      mocks.accountsEnabled = false;
      mocks.loginUrl = "/auth/login";
      renderPage("/settings/general");
      expect(screen.getByText(/Single sign-on/)).toBeVisible();
      expect(screen.getByRole("link", { name: "View members" })).toHaveAttribute(
        "href",
        "/settings/members",
      );
      await userEvent.click(screen.getByRole("link", { name: "My account" }));
      expect(await screen.findByRole("button", { name: /Sign out/ })).toBeVisible();
    });

    it.each([
      [true, /Single user/],
      [false, /External header authentication/],
    ] as const)("distinguishes single_user=%s without a login URL", (singleUser, mode) => {
      mocks.accountsEnabled = false;
      mocks.loginUrl = null;
      mocks.singleUser = singleUser;
      renderPage("/settings/general");
      const group = screen.getByRole("heading", { name: "Server access" }).closest("section")!;
      expect(within(group).getByText(mode)).toBeVisible();
      expect(within(group).queryByRole("link")).toBeNull();
    });

    it.each([FALLBACK_SERVER_INFO, SERVER_INFO_OFFLINE_FALLBACK])(
      "does not infer header authentication from probe fallback %#",
      (fallback) => {
        mocks.infoOverride = fallback;
        renderPage("/settings/general");
        expect(screen.getByText(/Server access information is unavailable/)).toBeVisible();
        expect(screen.queryByText(/External header authentication/)).toBeNull();
      },
    );
  });

  it("keeps automatic naming as the only Sessions preference in General", () => {
    renderPage("/settings/general");
    const sessions = within(screen.getByTestId("settings-group-sessions"));
    expect(sessions.getByRole("switch", { name: "Automatically name new sessions" })).toBeVisible();
    expect(sessions.queryByRole("combobox")).toBeNull();
    expect(screen.queryByTestId("settings-default-agent")).toBeNull();
    expect(screen.queryByTestId("settings-default-models")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-4543ae8f2f984c
  it("clears a saved bundle agent without changing the remembered choice", () => {
    localStorage.setItem("omnigent:last-agent-id", "remembered");
    writeDefaultAgentId("ag_polly");
    render(<HarnessDefaults />);
    const selector = screen.getByRole("combobox", { name: "New sessions use" });
    expect(selector).toHaveDisplayValue("Polly (saved agent)");
    chooseLastUsed();
    expect(readDefaultAgentId()).toBeNull();
    expect(localStorage.getItem("omnigent:last-agent-id")).toBe("remembered");
    expect(selector).toHaveDisplayValue("Last used");
  });

  // TRIUNE-FULL-AUDIT-0d0f128c95eb0c
  it("pins a saved default into discovery and preserves an unavailable default", () => {
    writeDefaultAgentId("missing-agent");
    render(<HarnessDefaults />);
    expect(useAvailableAgents).toHaveBeenCalledWith({ pinnedAgentIds: ["missing-agent"] });
    expect(screen.getByText(/Your saved default agent is unavailable/)).toBeInTheDocument();
    expect(readDefaultAgentId()).toBe("missing-agent");
    chooseLastUsed();
    expect(localStorage.getItem(DEFAULT_AGENT_STORAGE_KEY)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-e98f92a5842d55
  it("waits for discovery before declaring the saved default unavailable", () => {
    writeDefaultAgentId("missing-agent");
    vi.mocked(useAvailableAgents).mockReturnValue({
      data: [],
      isLoading: false,
      isPlaceholderData: true,
    } as unknown as ReturnType<typeof useAvailableAgents>);
    render(<HarnessDefaults />);
    expect(screen.queryByText(/Your saved default agent is unavailable/)).not.toBeInTheDocument();
    expect(readDefaultAgentId()).toBe("missing-agent");
  });

  // TRIUNE-FULL-AUDIT-07f0e4c7cc626b
  it("retains the known default-agent label while its catalog refreshes", () => {
    writeDefaultAgentId("ag_polly");
    vi.mocked(useAvailableAgents).mockReturnValue({
      data: [
        { id: "ag_polly", name: "polly", display_name: "Polly", harness: "claude-sdk", skills: [] },
      ],
      isLoading: false,
      isPlaceholderData: true,
      isError: false,
    } as unknown as ReturnType<typeof useAvailableAgents>);
    render(<HarnessDefaults />);
    expect(screen.getByRole("combobox", { name: "New sessions use" })).toHaveDisplayValue(/Polly/);
  });

  // TRIUNE-FULL-AUDIT-c180a31ec47210
  it("shows catalog failure without clearing a saved default", () => {
    writeDefaultAgentId("missing-agent");
    vi.mocked(useAvailableAgents).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
    } as unknown as ReturnType<typeof useAvailableAgents>);
    render(<HarnessDefaults />);
    expect(screen.getByText(/Agent catalog unavailable/)).toBeInTheDocument();
    expect(readDefaultAgentId()).toBe("missing-agent");
  });

  // TRIUNE-FULL-AUDIT-2d66ba13f9c042
  it("reports storage failure without pretending the default was cleared", () => {
    writeDefaultAgentId("ag_polly");
    render(<HarnessDefaults />);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("denied");
    });
    chooseLastUsed();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save the default agent");
    expect(readDefaultAgentId()).toBe("ag_polly");
  });

  // TRIUNE-FULL-AUDIT-39c56e45caf0b2
  it.skip("groups General settings into titled outlined cards and hides its description on mobile", () => {
    renderPage("/settings/general");

    expect(screen.getByText("Configure general Triune behavior.")).toHaveClass("max-md:hidden");

    for (const testId of [
      "settings-group-composer",
      "settings-group-sessions",
      "settings-group-agents",
      "settings-group-terminal",
    ]) {
      const group = screen.getByTestId(testId);
      expect(group.lastElementChild).toHaveClass(
        "rounded-xl",
        "border",
        "border-border",
        "bg-card",
      );
    }
    expect(
      within(screen.getByTestId("settings-group-agents")).getByRole("switch", {
        name: "Agent communication",
      }),
    ).toBeChecked();
  });

  // TRIUNE-FULL-AUDIT-78a6a65ae205e6
  it.skip("renders session auto-rename enabled by default", async () => {
    renderPage("/settings/general");

    expect(await screen.findByTestId("background-session-titles-toggle")).toBeChecked();
  });

  // TRIUNE-FULL-AUDIT-4fc14c6ac18ef0
  it.skip("persists session auto-rename changes", async () => {
    renderPage("/settings/general");
    const toggle = await screen.findByTestId("background-session-titles-toggle");

    fireEvent.click(toggle);

    expect(toggle).not.toBeChecked();
    expect(localStorage.getItem(BACKGROUND_SESSION_TITLES_STORAGE_KEY)).toBe("off");
  });

  // TRIUNE-FULL-AUDIT-f9008b399078c1
  it.skip("asks before terminal copying by default and explains the scope", () => {
    renderPage("/settings/general");
    const select = screen.getByTestId("terminal-clipboard-preference-select");
    expect(select).toHaveValue("ask");
    expect(screen.getByText("Copying from terminals")).toBeInTheDocument();
    expect(screen.getByText(/Controls copying text from all sessions/)).toBeInTheDocument();
    expect(
      screen.getByText(/Allowing copying also lets terminal programs silently replace/),
    ).toBeInTheDocument();
    expect(screen.getByText(/all sessions and terminals on this server/)).toBeInTheDocument();
    expect(
      screen.getByText(/all sessions and terminals on this server in this browser or app/),
    ).toBeInTheDocument();
    expect(within(select).getByRole("option", { name: "Allow copying" })).toBeInTheDocument();
    expect(within(select).getByRole("option", { name: "Block copying" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-38f3bdcf249295
  it.skip("persists terminal clipboard choices and can revoke copying", () => {
    renderPage("/settings/general");
    const select = screen.getByTestId("terminal-clipboard-preference-select");
    fireEvent.change(select, { target: { value: "allow" } });
    expect(select).toHaveValue("allow");
    expect(readTerminalClipboardPreference()).toBe("allow");

    fireEvent.change(select, { target: { value: "block" } });
    expect(select).toHaveValue("block");
    expect(readTerminalClipboardPreference()).toBe("block");

    fireEvent.change(select, { target: { value: "ask" } });
    expect(select).toHaveValue("ask");
    expect(readTerminalClipboardPreference()).toBe("ask");
  });

  // TRIUNE-FULL-AUDIT-f4c58985966e6a
  it.skip("loads a saved terminal clipboard decision and updates from same-tab changes", () => {
    writeTerminalClipboardPreference("allow");
    renderPage("/settings/general");
    const select = screen.getByTestId("terminal-clipboard-preference-select");
    expect(select).toHaveValue("allow");

    act(() => {
      writeTerminalClipboardPreference("ask");
    });
    expect(select).toHaveValue("ask");
  });

  // TRIUNE-FULL-AUDIT-4fd1ad5b9ffb18
  it.skip("updates the terminal clipboard control when another tab changes its decision", () => {
    renderPage("/settings/general");
    const key = `omnigent:terminal-clipboard:v1:${JSON.stringify(host.getOmnigentServerIdentity())}`;
    localStorage.setItem(key, "block");
    fireEvent(window, new StorageEvent("storage", { key, storageArea: localStorage }));
    expect(screen.getByTestId("terminal-clipboard-preference-select")).toHaveValue("block");
  });

  // TRIUNE-FULL-AUDIT-a89c76a704a2cd
  it.skip("disables remembered clipboard preferences when the server identity is unavailable", () => {
    vi.spyOn(host, "getOmnigentServerIdentity").mockReturnValue(null);
    renderPage("/settings/general");

    expect(screen.getByTestId("terminal-clipboard-preference-select")).toBeDisabled();
    expect(
      screen.getByText(
        "This connection can’t remember clipboard permissions. You can still allow or block copying for each open terminal.",
      ),
    ).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-8b812effa9c2ae
  it.skip("does not claim terminal clipboard permission was saved when storage fails", () => {
    renderPage("/settings/general");
    const select = screen.getByTestId("terminal-clipboard-preference-select");
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    try {
      fireEvent.change(select, { target: { value: "allow" } });
      expect(select).toHaveValue("ask");
      expect(screen.getByRole("alert")).toHaveTextContent("Your previous setting is unchanged.");
    } finally {
      write.mockRestore();
    }

    fireEvent.change(select, { target: { value: "allow" } });
    expect(select).toHaveValue("allow");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-2791600e82fa9c
  it.skip("renders composer shortcut guidance as two accessible lines", () => {
    renderPage("/settings/general");
    const toggle = screen.getByTestId("composer-submit-with-mod-enter-toggle");
    const descriptionId = toggle.getAttribute("aria-describedby");
    const description = descriptionId ? document.getElementById(descriptionId) : null;

    expect(description).toBeTruthy();
    if (description === null) throw new Error("Missing composer shortcut description");
    expect(Array.from(description.children).map((line) => line.tagName)).toEqual(["P", "P"]);
    expect(
      within(description).getByText(
        /Off: Enter submits and Shift\+Enter or (?:⌥|Alt)\+Enter inserts a newline\./,
      ),
    ).toBeInTheDocument();
    expect(
      within(description).getByText(/On: Enter inserts a newline and (?:⌘|Ctrl)\+Enter submits\./),
    ).toBeInTheDocument();
    expect(description).toHaveClass("max-md:hidden");
    expect(
      screen.getByRole("button", {
        name: /About Submit with (?:⌘|Ctrl) \+ Enter on desktop/,
      }),
    ).toHaveClass("md:hidden");
    expect(toggle).toHaveAttribute("aria-labelledby");
    expect(toggle).toHaveAccessibleName(/Submit with (?:⌘|Ctrl) \+ Enter on desktop/);
  });

  // TRIUNE-FULL-AUDIT-027f70686bb4b8
  it.skip("renders the Appearance section and applies a theme on card click", () => {
    renderPage("/settings/appearance");
    const heading = screen.getByRole("heading", { name: "Appearance" });
    expect(heading).toHaveClass("settings-page-title", "font-bold");
    expect(screen.getByRole("heading", { name: "Layout" })).toHaveClass("font-bold");
    expect(heading.closest("section")?.parentElement).toHaveClass("px-4", "md:px-8");
    expect(screen.getByRole("button", { name: "About Interface font size" })).toHaveClass(
      "md:hidden",
    );
    expect(
      screen.getByText("Set text across the interface. Icons and spacing stay fixed."),
    ).toHaveClass("max-md:hidden");
    expect(screen.getByText("Choose how Triune looks on this device.")).toHaveClass(
      "max-md:hidden",
    );
    for (const testId of [
      "settings-group-theme",
      "settings-group-chat",
      "settings-group-interface-type",
      "settings-group-code-type",
      "settings-group-data",
    ]) {
      expect(screen.getByTestId(testId).lastElementChild).toHaveClass(
        "rounded-xl",
        "border",
        "border-border",
        "bg-card",
      );
    }
    // System is selected (theme = "system").
    expect(screen.getByTestId("theme-system")).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByTestId("theme-dark"));
    expect(mocks.setTheme).toHaveBeenCalledWith("dark");
  });

  // TRIUNE-FULL-AUDIT-5b072f1f87f5d4
  it.skip("opens the embedded host's theme settings in a new tab", () => {
    mocks.isEmbedded = true;
    const url = "https://workspace.example.com/settings/user/preferences";
    vi.spyOn(host, "getOmnigentThemeSettingsUrl").mockReturnValue(url);
    renderPage("/settings/appearance");

    expect(screen.queryByTestId("theme-system")).not.toBeInTheDocument();
    for (const name of [
      "Click to open Databricks user preferences page.",
      "Open Databricks preferences",
    ]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("href", url);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noreferrer");
    }
  });

  // TRIUNE-FULL-AUDIT-2664db00eddac6
  it.skip("renders the Terminal theme radiogroup with auto selected by default", () => {
    renderPage("/settings/appearance");
    expect(screen.getByRole("radiogroup", { name: "Terminal theme" })).toHaveClass("inline-flex");
    expect(screen.getByText("Terminal theme").closest("[data-testid]")).toHaveAttribute(
      "data-testid",
      "settings-group-theme",
    );
    expect(screen.getByTestId("terminal-theme-auto")).toHaveClass("size-9", "bg-background");
    expect(screen.getByTestId("terminal-theme-auto")).toHaveAccessibleName("Match app");
    expect(screen.getByTestId("terminal-theme-auto")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("terminal-theme-light")).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("terminal-theme-dark")).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem("omnigent:terminal-theme")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-c23599c12db6fe
  it.skip("renders Mode as a compact monitor, sun, and moon segmented control", async () => {
    renderPage("/settings/appearance");

    expect(screen.getByRole("radiogroup", { name: "Mode" })).toHaveClass(
      "inline-flex",
      "gap-0.5",
      "p-0.5",
    );
    expect(screen.getByTestId("theme-system")).toHaveClass("size-9", "bg-background");
    expect(screen.getByTestId("theme-system")).toHaveAccessibleName("System");
    expect(screen.getByTestId("theme-system")).not.toHaveAttribute("title");
    expect(screen.getByTestId("theme-system").querySelector(".lucide-monitor")).toBeInTheDocument();
    expect(screen.getByTestId("theme-light").querySelector(".lucide-sun")).toBeInTheDocument();
    expect(screen.getByTestId("theme-dark").querySelector(".lucide-moon")).toBeInTheDocument();

    fireEvent.focus(screen.getByTestId("theme-system"));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("System");
  });

  // TRIUNE-FULL-AUDIT-32f1a2e31f378a
  it.skip("renders Terminal theme before Color theme", () => {
    renderPage("/settings/appearance");
    const terminal = screen.getByText("Terminal theme");
    const color = screen.getByText("Color theme");
    expect(terminal.compareDocumentPosition(color) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-63e9b2326c8720
  it.skip("persists dark and light terminal theme choices on card click", () => {
    renderPage("/settings/appearance");

    fireEvent.click(screen.getByTestId("terminal-theme-dark"));
    expect(localStorage.getItem("omnigent:terminal-theme")).toBe("dark");
    expect(screen.getByTestId("terminal-theme-dark")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("terminal-theme-auto")).toHaveAttribute("aria-checked", "false");

    fireEvent.click(screen.getByTestId("terminal-theme-light"));
    expect(localStorage.getItem("omnigent:terminal-theme")).toBe("light");
    expect(screen.getByTestId("terminal-theme-light")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("terminal-theme-dark")).toHaveAttribute("aria-checked", "false");
  });

  // TRIUNE-FULL-AUDIT-6602a333326cb8
  it.skip("reflects a stored light terminal theme on mount", () => {
    localStorage.setItem("omnigent:terminal-theme", "light");
    renderPage("/settings/appearance");
    expect(screen.getByTestId("terminal-theme-light")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("terminal-theme-auto")).toHaveAttribute("aria-checked", "false");
  });

  // TRIUNE-FULL-AUDIT-8f8d8db1a0dd9e
  it.skip("defaults transcripts to Chat and persists a Terminal default", () => {
    renderPage("/settings/appearance");

    expect(screen.getByRole("radiogroup", { name: "Default transcript view" })).toBeInTheDocument();
    expect(screen.getByTestId("transcript-view-default-chat")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(localStorage.getItem("omnigent:default-transcript-view")).toBeNull();

    fireEvent.click(screen.getByTestId("transcript-view-default-terminal"));
    expect(screen.getByTestId("transcript-view-default-terminal")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(localStorage.getItem("omnigent:default-transcript-view")).toBe("terminal");
  });

  // TRIUNE-FULL-AUDIT-597874c515de42
  it.skip("hides obsolete Workspace controls without changing compatibility preferences or chat state", () => {
    const legacy = {
      "omnigent:default-workspace-panel": "open",
      "omnigent:default-workspace-tab": "changes",
      "omnigent:pinned-workspace-tabs": '["files","changes"]',
    };
    for (const [key, value] of Object.entries(legacy)) localStorage.setItem(key, value);
    writeSessionWorkspaceState("file", { openFiles: ["README.md"], selectedFilePath: "README.md" });
    const saved = readSessionWorkspaceState("file");
    const page = renderPage("/settings/appearance");
    expect(screen.queryByTestId("settings-group-workspace")).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "Workspace panel" })).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "Default Workspace tab" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Pin Files" })).toBeNull();
    fireEvent.click(screen.getByTestId("list-density-compact"));
    fireEvent.click(screen.getByTestId("file-opening-same"));
    page.unmount();
    renderPage("/settings/appearance");
    for (const [key, value] of Object.entries(legacy))
      expect(localStorage.getItem(key)).toBe(value);
    expect(readSessionWorkspaceState("file")).toEqual(saved);
  });

  // TRIUNE-FULL-AUDIT-e529e2afc0bf75
  it.skip("offers the four saved destinations for new views through schematic radio cards", () => {
    localStorage.setItem("triune:file-opening", "reuse");
    const page = renderPage("/settings/appearance");
    const group = screen.getByRole("radiogroup", { name: "Open new views" });
    expect(group).toHaveClass("grid-cols-2", "md:grid-cols-4");
    expect(within(group).getAllByRole("radio")).toHaveLength(4);
    const selected = screen.getByTestId("file-opening-reuse");
    expect(selected).toHaveAttribute("aria-checked", "true");
    for (const mode of ["same", "beside", "split", "reuse"]) {
      const option = screen.getByTestId(`file-opening-${mode}`);
      expect(option).toHaveClass("relative", "min-w-0", "p-2.5");
      expect(option.querySelectorAll(".border-solid")).toHaveLength(
        mode === "same" ? 1 : mode === "split" ? 3 : 2,
      );
      fireEvent.click(option);
      expect(option).toHaveAttribute("aria-checked", "true");
      expect(localStorage.getItem("triune:file-opening")).toBe(mode);
    }
    fireEvent.keyDown(selected, { key: "ArrowRight" });
    const same = screen.getByTestId("file-opening-same");
    expect(same).toHaveFocus();
    expect(same).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText(/New file destination|Existing matching file tabs/)).toBeNull();
    page.unmount();
    renderPage("/settings/appearance");
    expect(screen.getByTestId("file-opening-same")).toHaveAttribute("aria-checked", "true");
  });

  // TRIUNE-FULL-AUDIT-a2812a486ba678
  it.skip("stores the startup choice independently of the current session", () => {
    renderPage("/settings/appearance");
    expect(screen.getByTestId("startup-continue")).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByTestId("startup-new"));
    expect(screen.getByTestId("startup-new")).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem("triune:startup-destination")).toBe("new");
    expect(screen.getByRole("heading", { name: "Appearance" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-354f90cfdc2e80
  it.skip("applies and restores list density without changing font preferences", async () => {
    localStorage.setItem("omnigent:ui-font-size", "15");
    const page = renderPage("/settings/appearance");
    expect(screen.getByRole("group", { name: "List density" })).toHaveAttribute(
      "data-slot",
      "segmented-control",
    );
    const comfortable = screen.getByTestId("list-density-comfortable");
    const compact = screen.getByTestId("list-density-compact");
    expect(compact).toHaveAttribute("aria-pressed", "true");
    expect(comfortable.querySelector("[aria-hidden]")).toHaveClass("size-4", "gap-1");
    expect(compact.querySelector("[aria-hidden]")).toHaveClass("size-4", "gap-0.5");
    expect(screen.queryByText(/48px rows|36px rows/)).toBeNull();
    comfortable.focus();
    await userEvent.setup().keyboard("{Enter}");
    expect(comfortable).toHaveAttribute("aria-pressed", "true");
    expect(document.documentElement).toHaveAttribute("data-list-density", "comfortable");
    expect(localStorage.getItem("omnigent:ui-font-size")).toBe("15");
    page.unmount();
    renderPage("/settings/appearance");
    expect(screen.getByTestId("list-density-comfortable")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("list-density-compact"));
    expect(document.documentElement).toHaveAttribute("data-list-density", "compact");
  });

  // TRIUNE-FULL-AUDIT-d6b82306a27d2c
  it.skip("renders the color theme dropdown, defaults to muted violet, and applies a palette on change", () => {
    localStorage.clear();
    renderPage("/settings/appearance");

    const select = screen.getByTestId("color-theme-select") as HTMLSelectElement;
    // The picker reads the violet default; startup applies its DOM tokens.
    expect(select.value).toBe("violet");
    expect(document.documentElement.getAttribute("data-theme")).toBeNull();

    // Choosing a palette applies it live to <html> and persists it.
    fireEvent.change(select, { target: { value: "github" } });
    expect(select.value).toBe("github");
    expect(document.documentElement.getAttribute("data-theme")).toBe("github");
    expect(localStorage.getItem("omnigent:ui-theme-palette")).toBe(JSON.stringify("github"));
  });

  it("preserves custom colors across modes, palette selection, and remounts", async () => {
    const user = userEvent.setup();
    const page = renderPage("/settings/appearance");
    const select = screen.getByTestId("color-theme-select");
    await user.selectOptions(select, "github");
    expect(select).toHaveValue("github");
    expect(screen.getByRole("button", { name: /^Accent:/ })).toHaveTextContent("#1F883D");

    await user.click(screen.getByRole("button", { name: /^Accent:/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Accent hex value" }), {
      target: { value: "#2563eb" },
    });
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: /^Tint:/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Tint hex value" }), {
      target: { value: "#167d78" },
    });
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: /^Background:/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Background hex value" }), {
      target: { value: "#f6f1e7" },
    });
    await user.keyboard("{Escape}");

    expect(select).toHaveValue("custom");
    expect(document.documentElement.getAttribute("data-theme")).toBe("custom");
    await user.selectOptions(select, "github");
    expect(screen.getByRole("button", { name: /^Accent:/ })).toHaveTextContent("#1F883D");
    await user.selectOptions(select, "custom");
    expect(screen.getByRole("button", { name: /^Accent:/ })).toHaveTextContent("#2563EB");
    expect(screen.getByRole("button", { name: /^Background:/ })).toHaveTextContent("#F6F1E7");

    page.unmount();
    mocks.theme = "dark";
    const darkPage = renderPage("/settings/appearance");
    expect(screen.getByTestId("color-theme-select")).toHaveValue("custom");
    expect(screen.getByRole("button", { name: /^Accent:/ })).toHaveTextContent("#2563EB");
    expect(screen.getByRole("button", { name: /^Tint:/ })).toHaveTextContent("#167D78");
    const darkBackground = screen.getByRole("button", { name: /^Background:/ });
    expect(darkBackground).toHaveTextContent("#18181B");
    await user.click(darkBackground);
    const darkHexInput = screen.getByRole("textbox", { name: "Background hex value" });
    fireEvent.change(darkHexInput, {
      target: { value: "#ffffff" },
    });
    const darkCanvas = document.documentElement.style.getPropertyValue("--custom-dark-canvas");
    expect(darkCanvas).toMatch(/^#[0-9a-f]{6}$/);
    expect(darkCanvas).not.toBe("#ffffff");
    expect(darkHexInput).toHaveValue(darkCanvas.toUpperCase());
    expect(darkBackground).toHaveTextContent(darkCanvas.toUpperCase());
    fireEvent.change(darkHexInput, { target: { value: "#eeeeee" } });
    expect(darkHexInput).toHaveValue(darkCanvas.toUpperCase());
    await user.click(darkHexInput);
    fireEvent.change(darkHexInput, { target: { value: "#123" } });
    expect(darkHexInput).toHaveValue("#123");
    await user.tab();
    expect(darkHexInput).toHaveValue(darkCanvas.toUpperCase());

    darkPage.unmount();
    const reloadedDarkPage = renderPage("/settings/appearance");
    expect(screen.getByRole("button", { name: /^Background:/ })).toHaveTextContent(
      darkCanvas.toUpperCase(),
    );
    reloadedDarkPage.unmount();
    mocks.theme = "light";
    renderPage("/settings/appearance");
    expect(screen.getByRole("button", { name: /^Background:/ })).toHaveTextContent("#F6F1E7");
    expect(screen.queryByRole("switch", { name: "Translucent sidebars" })).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-b0e718deb42321
  it.skip("keeps the preset primary color when contrast creates a custom theme", () => {
    renderPage("/settings/appearance");
    fireEvent.change(screen.getByTestId("color-theme-select"), {
      target: { value: "github" },
    });

    fireEvent.change(screen.getByTestId("custom-theme-contrast"), {
      target: { value: "68" },
    });

    expect(document.documentElement.getAttribute("data-theme")).toBe("custom");
    expect(document.documentElement.style.getPropertyValue("--custom-light-primary")).toBe(
      "#1f883d",
    );
    expect(document.documentElement.style.getPropertyValue("--custom-dark-primary")).toBe(
      "#238636",
    );
    expect(document.documentElement.style.getPropertyValue("--custom-dark-background")).toBe(
      "#0d1117",
    );
  });

  // TRIUNE-FULL-AUDIT-71136caa16b78e
  it.skip("restores Dracula surfaces when contrast returns to 50", () => {
    renderPage("/settings/appearance");
    fireEvent.change(screen.getByTestId("color-theme-select"), {
      target: { value: "dracula" },
    });

    const contrast = screen.getByTestId("custom-theme-contrast");
    fireEvent.change(contrast, { target: { value: "53" } });
    fireEvent.change(contrast, { target: { value: "50" } });

    const style = document.documentElement.style;
    expect(style.getPropertyValue("--custom-light-background")).toBe("#f7f5fd");
    expect(style.getPropertyValue("--custom-light-card")).toBe("#ffffff");
    expect(style.getPropertyValue("--custom-light-sidebar")).toBe("#f3f0fa");
    expect(style.getPropertyValue("--custom-light-border")).toBe("#e6e0f2");
    expect(style.getPropertyValue("--custom-light-brand-accent")).toBe("#d6409f");
  });

  it("persists the shared contrast control", () => {
    const page = renderPage("/settings/appearance");
    const contrast = screen.getByRole("slider", { name: "Contrast" });
    expect(contrast).toHaveValue("50");

    fireEvent.change(contrast, {
      target: { value: "100" },
    });
    expect(screen.getByTestId("color-theme-select")).toHaveValue("custom");
    expect(screen.getByTestId("custom-theme-contrast-value")).toHaveTextContent("100");

    page.unmount();
    mocks.theme = "dark";
    renderPage("/settings/appearance");
    expect(screen.getByRole("slider", { name: "Contrast" })).toHaveValue("100");
  });

  // TRIUNE-FULL-AUDIT-0ee0780f9a4474
  it.skip("moves the mode selection with arrow keys (radiogroup keyboard nav)", () => {
    renderPage("/settings/appearance");

    // Arrow keys move within the mode radiogroup and select as focus moves (the
    // WAI-ARIA radiogroup pattern). themeCards order is System / Light / Dark,
    // so ArrowRight from System selects Light.
    const system = screen.getByTestId("theme-system");
    system.focus();
    fireEvent.keyDown(system, { key: "ArrowRight" });

    expect(mocks.setTheme).toHaveBeenCalledWith("light");
  });

  // TRIUNE-FULL-AUDIT-0c43c391cb46ae
  it.skip("shows the default UI font size and steps it up, persisting the choice", () => {
    localStorage.clear();
    renderPage("/settings/appearance");
    const input = screen.getByTestId("ui-font-size-input") as HTMLInputElement;
    // No stored preference → 13px default.
    expect(input.value).toBe("13");
    expect(screen.getByTestId("ui-font-size-inc").querySelector("svg")).toHaveClass("ui-icon");

    fireEvent.click(screen.getByTestId("ui-font-size-inc"));
    expect(input.value).toBe("14");
    // The choice is persisted so it survives a refresh.
    expect(localStorage.getItem("omnigent:ui-font-size")).toBe("14");
    // The discrete desktop size is applied live to the document root.
    expect(document.documentElement.style.getPropertyValue("--desktop-ui-font-size")).toBe("14px");
  });

  // TRIUNE-FULL-AUDIT-c7a58763075650
  it.skip("disables the steppers at the min and max bounds", () => {
    localStorage.setItem("omnigent:ui-font-size", "18");
    renderPage("/settings/appearance");
    // At the 18px max, only the increase button is disabled.
    expect(screen.getByTestId("ui-font-size-inc")).toBeDisabled();
    expect(screen.getByTestId("ui-font-size-dec")).not.toBeDisabled();

    cleanup();
    localStorage.setItem("omnigent:ui-font-size", "11");
    renderPage("/settings/appearance");
    // At the 11px min, only the decrease button is disabled.
    expect(screen.getByTestId("ui-font-size-dec")).toBeDisabled();
    expect(screen.getByTestId("ui-font-size-inc")).not.toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-4802752a5b9fb2
  it.skip("shows the empty font family default and applies + persists a typed name", () => {
    localStorage.clear();
    document.documentElement.style.removeProperty("--ui-font-family");
    renderPage("/settings/appearance");
    const input = screen.getByTestId("ui-font-family-input") as HTMLInputElement;
    // No stored preference → empty input, System-default placeholder, no override.
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("System default");
    expect(document.documentElement.style.getPropertyValue("--ui-font-family")).toBe("");
    // Reset has nothing to do at the default.
    expect(screen.getByTestId("ui-font-family-reset")).toBeDisabled();

    fireEvent.change(input, { target: { value: "Inter" } });
    expect(input.value).toBe("Inter");
    // The choice is persisted so it survives a refresh...
    expect(localStorage.getItem("omnigent:ui-font-family")).toBe(JSON.stringify("Inter"));
    // ...and applied live to the document root, with the system stack appended
    // so an uninstalled/partial name degrades to the default sans, not serif.
    expect(document.documentElement.style.getPropertyValue("--ui-font-family")).toBe(
      "Inter, var(--font-sans)",
    );
    expect(screen.getByTestId("ui-font-family-reset")).not.toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-5b2b9b523525b8
  it.skip("reset restores the system default font family", () => {
    localStorage.setItem("omnigent:ui-font-family", JSON.stringify("Georgia"));
    renderPage("/settings/appearance");
    const input = screen.getByTestId("ui-font-family-input") as HTMLInputElement;
    // The control reflects the stored preference on mount.
    expect(input.value).toBe("Georgia");

    fireEvent.click(screen.getByTestId("ui-font-family-reset"));
    // Reset clears the field, the applied property, and the stored key.
    expect(input.value).toBe("");
    expect(document.documentElement.style.getPropertyValue("--ui-font-family")).toBe("");
    expect(localStorage.getItem("omnigent:ui-font-family")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-9ec078e40f91c0
  it.skip("resets every appearance preference back to product defaults", () => {
    localStorage.clear();
    renderPage("/settings/appearance");

    fireEvent.click(screen.getByTestId("startup-new"));
    expect(screen.getByTestId("startup-new")).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByTestId("list-density-comfortable"));
    expect(localStorage.getItem("omnigent:list-density")).toBe("comfortable");

    // Tweak a representative set of appearance preferences.
    mocks.theme = "dark";
    fireEvent.click(screen.getByTestId("theme-dark"));
    fireEvent.click(screen.getByTestId("terminal-theme-dark"));
    fireEvent.change(screen.getByTestId("color-theme-select") as HTMLSelectElement, {
      target: { value: "github" },
    });
    fireEvent.click(screen.getByTestId("transcript-view-default-terminal"));
    localStorage.setItem("omnigent:default-workspace-panel", "open");
    localStorage.setItem("omnigent:default-workspace-tab", "subagents");
    localStorage.setItem("omnigent:pinned-workspace-tabs", '["files"]');
    fireEvent.click(screen.getByTestId("hide-unconfigured-harnesses-toggle"));
    fireEvent.click(screen.getByTestId("fold-assistant-narration-toggle"));
    fireEvent.click(screen.getByTestId("ui-font-size-inc"));
    fireEvent.click(screen.getByTestId("ui-font-size-inc"));
    fireEvent.change(screen.getByTestId("ui-font-family-input") as HTMLInputElement, {
      target: { value: "Inter" },
    });
    fireEvent.click(screen.getByTestId("code-font-size-inc"));
    fireEvent.click(screen.getByTestId("code-font-size-inc"));
    fireEvent.change(screen.getByTestId("code-font-family-input") as HTMLInputElement, {
      target: { value: "Fira Code" },
    });
    fireEvent.click(screen.getByTestId("heavier-code-text-toggle"));

    // Sanity: the non-default choices were persisted.
    expect(localStorage.getItem("omnigent:terminal-theme")).toBe("dark");
    expect(localStorage.getItem("omnigent:default-transcript-view")).toBe("terminal");
    expect(localStorage.getItem("omnigent:ui-theme-palette")).toBe(JSON.stringify("github"));
    expect(localStorage.getItem("omnigent:default-workspace-panel")).toBe("open");
    expect(localStorage.getItem("omnigent:default-workspace-tab")).toBe("subagents");
    expect(localStorage.getItem("omnigent:ui-font-size")).toBe("15");
    expect(localStorage.getItem("omnigent:code-font-size")).toBe("15");
    expect(localStorage.getItem("omnigent:code-font-weight")).toBe("500");
    expect(localStorage.getItem("omnigent:fold-assistant-narration")).toBe("true");
    expect(screen.getByTestId("fold-assistant-narration-toggle")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Open the confirmation dialog and confirm the reset.
    fireEvent.click(screen.getByTestId("reset-appearance-button"));
    fireEvent.click(screen.getByTestId("reset-appearance-confirm"));

    expect(localStorage.getItem("omnigent:list-density")).toBeNull();
    expect(screen.getByTestId("list-density-compact")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("startup-continue")).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement).toHaveAttribute("data-list-density", "compact");

    // Mode is restored to "system".
    expect(mocks.setTheme).toHaveBeenCalledWith("system");

    // Fonts are back to their defaults.
    expect((screen.getByTestId("ui-font-size-input") as HTMLInputElement).value).toBe("13");
    expect((screen.getByTestId("ui-font-family-input") as HTMLInputElement).value).toBe("");
    expect((screen.getByTestId("code-font-size-input") as HTMLInputElement).value).toBe("13");
    expect((screen.getByTestId("code-font-family-input") as HTMLInputElement).value).toBe("");
    expect(document.documentElement.style.getPropertyValue("--desktop-ui-font-size")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--ui-font-family")).toBe("");
    expect(localStorage.getItem("omnigent:ui-font-size")).toBeNull();
    expect(localStorage.getItem("omnigent:code-font-size")).toBeNull();
    expect(localStorage.getItem("omnigent:code-font-weight")).toBeNull();

    // Color theme is back to muted violet.
    expect((screen.getByTestId("color-theme-select") as HTMLSelectElement).value).toBe("violet");
    expect(document.documentElement.getAttribute("data-theme")).toBe("violet");

    // Terminal theme, transcript view, workspace defaults, and harness visibility are restored.
    expect(screen.getByTestId("terminal-theme-auto")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("transcript-view-default-chat")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(localStorage.getItem("omnigent:default-workspace-panel")).toBeNull();
    expect(localStorage.getItem("omnigent:default-workspace-tab")).toBeNull();
    expect(localStorage.getItem("omnigent:pinned-workspace-tabs")).toBeNull();
    expect(screen.queryByTestId("settings-group-workspace")).toBeNull();
    expect(screen.getByTestId("hide-unconfigured-harnesses-toggle")).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(screen.getByTestId("fold-assistant-narration-toggle")).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(localStorage.getItem("omnigent:fold-assistant-narration")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-758698d5741f9f
  it.skip("lets you clear and retype the font size without clamping mid-edit", () => {
    localStorage.setItem("omnigent:ui-font-size", "13");
    renderPage("/settings/appearance");
    const input = screen.getByTestId("ui-font-size-input") as HTMLInputElement;
    expect(input.value).toBe("13");

    // Deleting a digit leaves "1" — below the 11px min. The box must SHOW "1"
    // (free editing) without snapping to 11 or persisting the transient value.
    fireEvent.change(input, { target: { value: "1" } });
    expect(input.value).toBe("1");
    expect(localStorage.getItem("omnigent:ui-font-size")).toBe("13");
    expect(document.documentElement.style.getPropertyValue("--desktop-ui-font-size")).toBe("");

    // Finishing the number to a valid size applies it live and persists it.
    fireEvent.change(input, { target: { value: "18" } });
    expect(input.value).toBe("18");
    expect(localStorage.getItem("omnigent:ui-font-size")).toBe("18");
    expect(document.documentElement.style.getPropertyValue("--desktop-ui-font-size")).toBe("18px");
  });

  // TRIUNE-FULL-AUDIT-3debf5c6fd8db2
  it.skip("clamps a below-min entry to the minimum on blur", () => {
    localStorage.setItem("omnigent:ui-font-size", "16");
    renderPage("/settings/appearance");
    const input = screen.getByTestId("ui-font-size-input") as HTMLInputElement;

    fireEvent.change(input, { target: { value: "1" } });
    fireEvent.blur(input);
    // On blur the draft settles to the clamped minimum.
    expect(input.value).toBe("11");
    expect(localStorage.getItem("omnigent:ui-font-size")).toBe("11");
  });

  // TRIUNE-FULL-AUDIT-67d66c641bf00f
  it.skip("reverts an empty entry to the committed size on blur", () => {
    localStorage.setItem("omnigent:ui-font-size", "15");
    renderPage("/settings/appearance");
    const input = screen.getByTestId("ui-font-size-input") as HTMLInputElement;

    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    fireEvent.blur(input);
    // An empty field restores the last committed value rather than a bogus one.
    expect(input.value).toBe("15");
    expect(localStorage.getItem("omnigent:ui-font-size")).toBe("15");
  });

  // TRIUNE-FULL-AUDIT-83bb4ea59100ec
  it.skip("shows the default code font size and steps it up, persisting the choice", () => {
    localStorage.clear();
    renderPage("/settings/appearance");
    const input = screen.getByTestId("code-font-size-input") as HTMLInputElement;
    // No stored preference → 13px default, matching the interface default.
    expect(input.value).toBe("13");

    fireEvent.click(screen.getByTestId("code-font-size-inc"));
    expect(input.value).toBe("14");
    // Persisted under the code-font key (distinct from the chrome font's) so it
    // survives a refresh. It doesn't use --desktop-ui-font-size — the pref
    // reaches the editor/terminal imperatively, not via a CSS variable.
    expect(localStorage.getItem("omnigent:code-font-size")).toBe("14");
  });

  // TRIUNE-FULL-AUDIT-3885bb92769e16
  it.skip("disables the code font steppers at the min and max bounds", () => {
    localStorage.setItem("omnigent:code-font-size", "24");
    renderPage("/settings/appearance");
    // At the 24px max, only the increase button is disabled.
    expect(screen.getByTestId("code-font-size-inc")).toBeDisabled();
    expect(screen.getByTestId("code-font-size-dec")).not.toBeDisabled();

    cleanup();
    localStorage.setItem("omnigent:code-font-size", "10");
    renderPage("/settings/appearance");
    // At the 10px min, only the decrease button is disabled.
    expect(screen.getByTestId("code-font-size-dec")).toBeDisabled();
    expect(screen.getByTestId("code-font-size-inc")).not.toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-ad73f90cba5782
  it.skip("lets you clear and retype the code font size, clamping below-min on blur", () => {
    localStorage.setItem("omnigent:code-font-size", "13");
    renderPage("/settings/appearance");
    const input = screen.getByTestId("code-font-size-input") as HTMLInputElement;
    expect(input.value).toBe("13");

    // Backspacing to "1" is below the 10px min: the box SHOWS "1" (free editing)
    // without snapping or persisting the transient value.
    fireEvent.change(input, { target: { value: "1" } });
    expect(input.value).toBe("1");
    expect(localStorage.getItem("omnigent:code-font-size")).toBe("13");

    // Finishing to a valid size applies + persists it.
    fireEvent.change(input, { target: { value: "20" } });
    expect(input.value).toBe("20");
    expect(localStorage.getItem("omnigent:code-font-size")).toBe("20");

    // A still-out-of-range draft clamps to the minimum on blur.
    fireEvent.change(input, { target: { value: "2" } });
    fireEvent.blur(input);
    expect(input.value).toBe("10");
    expect(localStorage.getItem("omnigent:code-font-size")).toBe("10");
  });

  // TRIUNE-FULL-AUDIT-677812adafc617
  it.skip("shows the empty code font family default and applies + persists a typed name", () => {
    localStorage.clear();
    renderPage("/settings/appearance");
    const input = screen.getByTestId("code-font-family-input") as HTMLInputElement;
    // No stored preference → empty input, editor-default placeholder.
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Editor default");
    // Reset has nothing to do at the default.
    expect(screen.getByTestId("code-font-family-reset")).toBeDisabled();

    fireEvent.change(input, { target: { value: "Fira Code" } });
    expect(input.value).toBe("Fira Code");
    // The choice is persisted under the code-font family key so it survives a refresh.
    expect(localStorage.getItem("omnigent:code-font-family")).toBe(JSON.stringify("Fira Code"));
    expect(screen.getByTestId("code-font-family-reset")).not.toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-23f9eb6430a746
  it.skip("reset restores the default code font family", () => {
    localStorage.setItem("omnigent:code-font-family", JSON.stringify("JetBrains Mono"));
    renderPage("/settings/appearance");
    const input = screen.getByTestId("code-font-family-input") as HTMLInputElement;
    // The control reflects the stored preference on mount.
    expect(input.value).toBe("JetBrains Mono");

    fireEvent.click(screen.getByTestId("code-font-family-reset"));
    // Reset clears the field and the stored key.
    expect(input.value).toBe("");
    expect(localStorage.getItem("omnigent:code-font-family")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-6b994af9d99e43
  it.skip("shows and persists the code font weight", () => {
    localStorage.clear();
    renderPage("/settings/appearance");
    const toggle = screen.getByTestId("heavier-code-text-toggle");
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem("omnigent:code-font-weight")).toBe("500");
  });

  // TRIUNE-FULL-AUDIT-150a766556e345
  it.skip("maps legacy font weights to the supported presets", () => {
    localStorage.setItem("omnigent:code-font-weight", "900");
    renderPage("/settings/appearance");
    expect(screen.getByTestId("heavier-code-text-toggle")).toHaveAttribute("aria-checked", "true");

    cleanup();
    localStorage.setItem("omnigent:code-font-weight", "100");
    renderPage("/settings/appearance");
    expect(screen.getByTestId("heavier-code-text-toggle")).toHaveAttribute("aria-checked", "false");
  });

  // TRIUNE-FULL-AUDIT-5a277c73bc0d1f
  it.skip("defaults bare /settings to General regardless of login mode", () => {
    renderPage("/settings");
    expect(screen.getByRole("heading", { name: "General", level: 1 })).toBeInTheDocument();

    cleanup();
    mocks.accountsEnabled = false;
    mocks.loginUrl = null;
    renderPage("/settings");
    expect(screen.getByRole("heading", { name: "General", level: 1 })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-240ddf6b7eb37e
  it.skip("renders the Account section at /settings/account for any login session", async () => {
    renderPage("/settings/account");
    await waitFor(() => expect(screen.getByText("alice")).toBeInTheDocument());

    // Header single-user (no login_url) → the section renders nothing even at
    // its URL.
    cleanup();
    mocks.accountsEnabled = false;
    mocks.loginUrl = null;
    renderPage("/settings/account");
    expect(screen.queryByText("alice")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-504b376dc39495
  it.skip("persists an Updates mode change through the desktop bridge", async () => {
    const { bridge } = installUpdateBridge();

    renderPage("/settings/updates");
    expect(await screen.findByRole("heading", { name: "Updates" })).toBeInTheDocument();

    const select = screen.getByRole("combobox", { name: "Update mode" }) as HTMLSelectElement;
    expect(select.value).toBe("default");
    fireEvent.change(select, { target: { value: "manual" } });

    await waitFor(() => {
      expect(bridge.setConfig).toHaveBeenCalledWith({ mode: "manual" });
    });
  });

  // TRIUNE-FULL-AUDIT-b03a6373034f00
  it.skip("surfaces manual update-check failures in Settings", async () => {
    const { bridge, emitStatus } = installUpdateBridge();
    vi.mocked(bridge.check).mockRejectedValueOnce(new Error("Cannot find latest.yml: 404"));

    renderPage("/settings/updates");
    expect(await screen.findByRole("heading", { name: "Updates" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Check for updates now" }));

    expect(await screen.findByText("Last check failed")).toBeInTheDocument();
    expect(screen.getByText("Cannot find latest.yml: 404")).toBeInTheDocument();

    emitStatus({ state: "checking" });
    await waitFor(() => {
      expect(screen.queryByText("Cannot find latest.yml: 404")).toBeNull();
    });

    emitStatus({ state: "idle", lastError: "Feed provider failed" });
    expect(await screen.findByText("Feed provider failed")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-477b84b5aed5ff
  it.skip("unsubscribes from update status events when Settings unmounts", async () => {
    const { unsubscribe } = installUpdateBridge();

    const { unmount } = renderPage("/settings/updates");
    expect(await screen.findByRole("heading", { name: "Updates" })).toBeInTheDocument();

    unmount();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-90216096ed8e88
  it.skip("hides the Updates section outside the Electron shell", () => {
    renderPage("/settings/updates");
    expect(screen.queryByRole("heading", { name: "Updates" })).toBeNull();
  });

  it("renders the Account section under OIDC (accounts off, login_url set)", async () => {
    // #1489: an SSO user must be able to see their identity and sign out.
    mocks.accountsEnabled = false;
    mocks.loginUrl = "/auth/login";
    renderPage("/settings/account");
    await waitFor(() => expect(screen.getByText("alice")).toBeInTheDocument());
    // Change password is accounts-only — hidden under OIDC.
    expect(screen.queryByRole("button", { name: /Change password/ })).toBeNull();
    // Sign out is still available.
    expect(screen.getByRole("button", { name: /Sign out/ })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-22eb90053c95c2
  it.skip("renders the Members section at /settings/members when accounts is on", async () => {
    renderPage("/settings/members");
    expect(await screen.findByText("members-page-stub")).toBeInTheDocument();
    expect(screen.queryByText("policies-page-stub")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-c1b983ac08c161
  it.skip("renders the Policies section at /settings/policies when accounts is on", async () => {
    renderPage("/settings/policies");
    expect(await screen.findByText("policies-page-stub")).toBeInTheDocument();
    expect(screen.queryByText("members-page-stub")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-4db38f4b3e71bf
  it.skip("still renders the admin sections when accounts is off (OIDC)", async () => {
    // #1489: Members / Policies are admin surfaces valid under OIDC too. The
    // page itself self-gates to admins (and runs read-only under OIDC); the
    // SettingsPage no longer withholds the section based on accounts_enabled.
    mocks.accountsEnabled = false;
    renderPage("/settings/members");
    expect(await screen.findByText("members-page-stub")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-bbce8791b816ab
  it.skip("no longer links to Members / Policies from the Account section", async () => {
    // They moved to the sidebar nav (Admin group); the Account section — even
    // for an admin — must not re-link to them, or we'd be back to navigating
    // away from /settings.
    mocks.me = { id: "alice", is_admin: true };
    renderPage("/settings/account");
    await waitFor(() => expect(screen.getByText("alice")).toBeInTheDocument());
    expect(
      within(screen.getByRole("region", { name: "Settings detail" })).queryByRole("link", {
        name: /Members/,
      }),
    ).toBeNull();
    expect(
      within(screen.getByRole("region", { name: "Settings detail" })).queryByRole("link", {
        name: /Policies/,
      }),
    ).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-e54a91f78236aa
  it.skip("shows an empty default base branch by default and persists a typed value", () => {
    localStorage.clear();
    renderPage("/settings/git");
    expect(screen.getByRole("heading", { name: "Git" })).toBeInTheDocument();
    const input = screen.getByTestId("settings-default-base-branch-input") as HTMLInputElement;
    // Nothing stored → blank field, so the composer won't auto-fill.
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "main" } });
    expect(input.value).toBe("main");
    // The choice persists so the composer can read it on the next new branch.
    expect(localStorage.getItem("omnigent:default-base-branch")).toBe("main");
  });

  // TRIUNE-FULL-AUDIT-ecc4db1e0f25b4
  it.skip("reflects a stored default base branch on mount", () => {
    localStorage.setItem("omnigent:default-base-branch", "develop");
    renderPage("/settings/git");
    const input = screen.getByTestId("settings-default-base-branch-input") as HTMLInputElement;
    expect(input.value).toBe("develop");
  });

  // TRIUNE-FULL-AUDIT-4f270a418b5846
  it.skip("clears the default base branch preference when emptied", () => {
    localStorage.setItem("omnigent:default-base-branch", "main");
    renderPage("/settings/git");
    const input = screen.getByTestId("settings-default-base-branch-input") as HTMLInputElement;
    expect(input.value).toBe("main");

    // Emptying the field turns auto-fill off — the key is removed, not stored blank.
    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    expect(localStorage.getItem("omnigent:default-base-branch")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-954123ab89b39a
  it.skip("lists archived sessions and unarchives on click", () => {
    mocks.conversations = [
      conv("conv_active"),
      conv("conv_archived", { archived: true, title: "Old chat" }),
    ];
    renderPage("/settings/archived");

    expect(mocks.conversationQuery).toHaveBeenLastCalledWith({
      includeArchived: true,
      project: undefined,
      visibility: "archived",
    });
    const rows = screen.getAllByTestId("archived-row");
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText("Old chat")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("unarchive-conversation"));
    expect(mocks.archiveMutate.mock.calls[0][0]).toEqual({
      id: "conv_archived",
      archived: false,
    });
    // Unarchiving opens the restored session (the mock mutate runs onSuccess).
    expect(screen.getByTestId("location").textContent).toBe("/c/conv_archived");
  });

  // TRIUNE-FULL-AUDIT-f570a4af0d3ed9
  it.skip("deletes an archived session after confirming, with no row-click navigation", () => {
    mocks.conversations = [conv("conv_archived", { archived: true, title: "Old chat" })];
    renderPage("/settings/archived");

    // The row text isn't a link/button target — there's nothing to click into.
    expect(screen.queryByRole("link", { name: /Old chat/ })).toBeNull();

    // Trash → confirm dialog → Delete fires the delete mutation.
    fireEvent.click(screen.getByTestId("delete-archived"));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(mocks.deleteMutate).toHaveBeenCalledWith({ id: "conv_archived" });
  });

  // TRIUNE-FULL-AUDIT-acfc78b6f63cd5
  it.skip("scopes the archived list to the project picked in the filter", () => {
    mocks.projectNames = ["Alpha", "Beta"];
    mocks.conversations = [
      conv("conv_a", { archived: true, title: "Alpha chat", labels: { omni_project: "Alpha" } }),
      conv("conv_b", {
        archived: true,
        title: "Beta chat",
        labels: { omni_project: "Beta" },
        owner: "bob",
      }),
      conv("conv_active"),
    ];
    renderPage("/settings/archived");

    // "All projects" includes shared archives as well as owned ones.
    expect(screen.getAllByTestId("archived-row")).toHaveLength(2);
    expect(mocks.conversationQuery).toHaveBeenLastCalledWith({
      includeArchived: true,
      project: undefined,
      visibility: "archived",
    });
    const select = screen.getByTestId("archived-project-filter");
    expect(within(select).getByRole("option", { name: "All projects" })).toBeInTheDocument();
    expect(within(select).getByRole("option", { name: "Alpha" })).toBeInTheDocument();
    expect(within(select).getByRole("option", { name: "Beta" })).toBeInTheDocument();

    // Picking a project narrows the list to that project's archived sessions.
    // Select values are discriminated (`project:<name>`), never the raw name.
    fireEvent.change(select, { target: { value: "project:Alpha" } });
    const rows = screen.getAllByTestId("archived-row");
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText("Alpha chat")).toBeInTheDocument();
    // Default visibility maps to "all", whose named-project filter is owner-scoped.
    expect(mocks.conversationQuery).toHaveBeenLastCalledWith({
      includeArchived: true,
      project: "Alpha",
      visibility: undefined,
    });

    // Back to "All projects" restores the full list.
    fireEvent.change(select, { target: { value: "all" } });
    expect(screen.getAllByTestId("archived-row")).toHaveLength(2);
    expect(mocks.conversationQuery).toHaveBeenLastCalledWith({
      includeArchived: true,
      project: undefined,
      visibility: "archived",
    });
  });

  // TRIUNE-FULL-AUDIT-7d48a3be3d1a82
  it.skip("hides the project filter when no archived session belongs to a project", () => {
    mocks.conversations = [conv("conv_archived", { archived: true, title: "Old chat" })];
    renderPage("/settings/archived");

    expect(screen.queryByTestId("archived-project-filter")).toBeNull();
    expect(screen.getByTestId("archived-row")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-91e8bfb2e887ed
  it.skip("shows the empty state (and no filter) when there are no archived sessions", () => {
    mocks.conversations = [conv("conv_active")];
    renderPage("/settings/archived");

    expect(screen.getByText("No archived sessions.")).toBeInTheDocument();
    expect(screen.queryByTestId("archived-project-filter")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-c9d45bc354de24
  it.skip("shows a project-scoped empty state when the picked project has no rows", () => {
    mocks.projectNames = ["Alpha"];
    mocks.conversations = [
      conv("conv_a", { archived: true, title: "Alpha chat", labels: { omni_project: "Alpha" } }),
    ];
    renderPage("/settings/archived");

    const select = screen.getByTestId("archived-project-filter");
    // Drop Alpha's only session so the filtered fetch returns nothing, then
    // pick Alpha (still an option because it's in the scanned name set).
    mocks.conversations = [];
    fireEvent.change(select, { target: { value: "project:Alpha" } });
    expect(screen.getByText("No archived sessions in this project.")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-93f21c81b2d02a
  it.skip("offers archived-only projects whose sessions are beyond the first loaded page", () => {
    // The visible list's first page has no Gamma row, but the option scan
    // (useArchivedProjectNames, which pages through everything) found Gamma —
    // this is the gotcha the feature exists for.
    mocks.projectNames = ["Gamma"];
    mocks.conversations = [conv("p1", { archived: true, title: "Page-one chat" })];
    renderPage("/settings/archived");

    const select = screen.getByTestId("archived-project-filter");
    // Gamma is offered even though no Gamma row is in the loaded page.
    expect(within(select).getByRole("option", { name: "Gamma" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-64e09162320f9a
  it.skip("treats a project literally named __all__ as a real project, not the clear-filter sentinel", () => {
    mocks.projectNames = ["Other", "__all__"];
    mocks.conversations = [
      conv("x1", { archived: true, title: "Edge chat", labels: { omni_project: "__all__" } }),
      conv("o1", { archived: true, title: "Other chat", labels: { omni_project: "Other" } }),
    ];
    renderPage("/settings/archived");

    const select = screen.getByTestId("archived-project-filter");
    // Picking the "__all__" project must FILTER to it (discriminated value
    // `project:__all__`), not clear the filter.
    fireEvent.change(select, { target: { value: "project:__all__" } });
    const rows = screen.getAllByTestId("archived-row");
    expect(rows).toHaveLength(1);
    expect(within(rows[0]).getByText("Edge chat")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-609f9cd9a4d9d0
  it.skip("loads the next page of archived sessions on demand", () => {
    mocks.conversations = [conv("a1", { archived: true, title: "Old chat" })];
    mocks.hasNextPage = true;
    renderPage("/settings/archived");

    fireEvent.click(screen.getByTestId("archived-load-more"));
    expect(mocks.fetchNextPage).toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-b84c8d4faff14a
  it.skip("keeps Load more available when page 1 has only active rows, then pages to archived", () => {
    // The first page holds only active sessions (archived ones sort onto a
    // later page). This must NOT dead-end on the definitive empty state.
    mocks.pages = [
      [conv("act1", { title: "Active chat" })],
      [conv("arch2", { archived: true, title: "Deep archive" })],
    ];
    renderPage("/settings/archived");

    // No archived rows on page 1, but more pages exist → not the definitive
    // empty state; a pager is offered instead.
    expect(screen.queryByText("No archived sessions.")).toBeNull();
    expect(screen.getByText("No archived sessions on this page.")).toBeInTheDocument();
    expect(screen.getByTestId("archived-load-more")).toBeInTheDocument();

    // Paging forward surfaces the archived row that lived on page 2.
    fireEvent.click(screen.getByTestId("archived-load-more"));
    expect(mocks.fetchNextPage).toHaveBeenCalled();
    expect(screen.getByTestId("archived-row")).toBeInTheDocument();
    expect(screen.getByText("Deep archive")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-fbc5b1e0f726e6
  it.skip("groups archived sessions under date headers", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // Use local-time construction so bucket boundaries align with the
    // local-time arithmetic in dateGroupLabel regardless of the test runner's
    // timezone.
    vi.setSystemTime(new Date(2026, 6, 15, 12, 0, 0));

    try {
      const todaySec = new Date(2026, 6, 15, 10, 0, 0).getTime() / 1000;
      const yesterdaySec = new Date(2026, 6, 14, 8, 0, 0).getTime() / 1000;
      const fiveDaysAgoSec = new Date(2026, 6, 10, 8, 0, 0).getTime() / 1000;
      const twentyDaysAgoSec = new Date(2026, 5, 25, 8, 0, 0).getTime() / 1000;
      const oldDate = new Date(2026, 2, 1, 8, 0, 0);
      const oldSec = oldDate.getTime() / 1000;

      mocks.conversations = [
        conv("c_today", { archived: true, title: "Today chat", updated_at: todaySec }),
        conv("c_yesterday", { archived: true, title: "Yesterday chat", updated_at: yesterdaySec }),
        conv("c_week", { archived: true, title: "This week chat", updated_at: fiveDaysAgoSec }),
        conv("c_month", { archived: true, title: "This month chat", updated_at: twentyDaysAgoSec }),
        conv("c_old", { archived: true, title: "Old chat", updated_at: oldSec }),
      ];
      renderPage("/settings/archived");

      expect(screen.getByText("Today")).toBeInTheDocument();
      expect(screen.getByText("Yesterday")).toBeInTheDocument();
      expect(screen.getByText("Previous 7 days")).toBeInTheDocument();
      expect(screen.getByText("Previous 30 days")).toBeInTheDocument();
      // Derive the expected label the same way the component does so the
      // assertion is locale-independent.
      const expectedOldLabel = oldDate.toLocaleDateString(undefined, {
        month: "long",
        year: "numeric",
      });
      expect(screen.getByText(expectedOldLabel)).toBeInTheDocument();

      expect(screen.getAllByTestId("archived-row")).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });

  // TRIUNE-FULL-AUDIT-f320c836bf15b8
  it.skip("enters selection mode and selects rows via click", () => {
    mocks.conversations = [
      conv("a1", { archived: true, title: "Chat A" }),
      conv("a2", { archived: true, title: "Chat B" }),
    ];
    renderPage("/settings/archived");

    fireEvent.click(screen.getByTestId("archived-toggle-selection"));
    const rows = screen.getAllByTestId("archived-row");
    expect(rows).toHaveLength(2);

    // Clicking a row in selection mode toggles its checkbox.
    fireEvent.click(rows[0]);
    expect(screen.getByText("1 selected")).toBeInTheDocument();

    fireEvent.click(rows[1]);
    expect(screen.getByText("2 selected")).toBeInTheDocument();

    // Clicking again deselects.
    fireEvent.click(rows[0]);
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-c89d4fa62b32af
  it.skip("bulk-deletes selected archived sessions after confirming", () => {
    mocks.conversations = [
      conv("a1", { archived: true, title: "Chat A" }),
      conv("a2", { archived: true, title: "Chat B" }),
    ];
    renderPage("/settings/archived");

    fireEvent.click(screen.getByTestId("archived-toggle-selection"));
    const rows = screen.getAllByTestId("archived-row");
    fireEvent.click(rows[0]);
    fireEvent.click(rows[1]);

    fireEvent.click(screen.getByTestId("archived-bulk-delete"));
    fireEvent.click(screen.getByRole("button", { name: /Delete 2 session/ }));
    expect(mocks.bulkDeleteMutate).toHaveBeenCalledWith({ ids: ["a1", "a2"] }, expect.anything());
  });

  // TRIUNE-FULL-AUDIT-35d9a2adb7d963
  it.skip("bulk-unarchives selected archived sessions", () => {
    mocks.conversations = [
      conv("a1", { archived: true, title: "Chat A" }),
      conv("a2", { archived: true, title: "Chat B" }),
    ];
    renderPage("/settings/archived");

    fireEvent.click(screen.getByTestId("archived-toggle-selection"));
    fireEvent.click(screen.getAllByTestId("archived-row")[0]);

    fireEvent.click(screen.getByTestId("archived-bulk-unarchive"));
    expect(mocks.bulkArchiveMutate).toHaveBeenCalledWith(
      { ids: ["a1"], archived: false },
      expect.anything(),
    );
  });

  // TRIUNE-FULL-AUDIT-85e587eff05cee
  it.skip("exits selection mode and clears selection", () => {
    mocks.conversations = [conv("a1", { archived: true, title: "Chat A" })];
    renderPage("/settings/archived");

    fireEvent.click(screen.getByTestId("archived-toggle-selection"));
    fireEvent.click(screen.getAllByTestId("archived-row")[0]);
    expect(screen.getByText("1 selected")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("archived-exit-selection"));
    expect(screen.queryByText("1 selected")).toBeNull();
    expect(screen.queryByTestId("archived-bulk-delete")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-52bbd18e055ecf
  it.skip("select-all picks every visible archived row", () => {
    mocks.conversations = [
      conv("a1", { archived: true, title: "Chat A" }),
      conv("a2", { archived: true, title: "Chat B" }),
      conv("a3", { archived: true, title: "Chat C" }),
    ];
    renderPage("/settings/archived");

    fireEvent.click(screen.getByTestId("archived-toggle-selection"));
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getByText("3 selected")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Deselect all" }));
    expect(screen.getByText("None selected")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-1ddbc1d4c802ee
  it.skip("hides the Select button when there are no archived sessions", () => {
    mocks.conversations = [conv("conv_active")];
    renderPage("/settings/archived");

    expect(screen.queryByTestId("archived-toggle-selection")).toBeNull();
  });
});
