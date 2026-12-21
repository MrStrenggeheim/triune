// Modified for Triune; inherited notices remain applicable.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ALT_KEY, ARIA_MOD_KEY, MOD_KEY } from "@/components/KeyboardShortcut";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Agent } from "@/hooks/useAgents";
import type { Conversation } from "@/hooks/useConversations";
import type * as NativeBridgeModule from "@/lib/nativeBridge";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { FALLBACK_SERVER_INFO, type ServerInfo } from "@/lib/capabilities";
import { setOmnigentHostConfig } from "@/lib/host";
import type { Session } from "@/lib/types";
import { ChatHeader } from "./ChatHeader";
import { MobileWorkspaceProvider, type MobileWorkspaceTab } from "./MobileWorkspace";
import {
  TerminalFirstContextProvider,
  type TerminalFirstContextValue,
} from "./TerminalFirstContext";

const { isIOSShellMock, isAndroidShellMock, isMobileMock } = vi.hoisted(() => ({
  isIOSShellMock: vi.fn(() => false),
  isAndroidShellMock: vi.fn(() => false),
  isMobileMock: vi.fn(() => false),
}));

vi.mock("@/hooks/useIsMobileViewport", () => ({
  useIsMobileViewport: () => isMobileMock(),
}));

vi.mock("@/lib/nativeBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof NativeBridgeModule>();
  return {
    ...actual,
    isIOSShell: () => isIOSShellMock(),
    isAndroidShell: () => isAndroidShellMock(),
  };
});

// Legacy shell inputs supply workspace context only in this test harness.
// Production AppShell constructs the provider's tabs directly.
const mobileMenu = {
  fileViewerOpen: false,
  panelOpen: false,
  terminalFirst: false,
  executionLogsOpen: false,
  filesPanelOpen: false,
  subagentsPanelOpen: false,
  shellsPanelOpen: false,
  hideTerminalsTab: false,
  showShellsTab: false,
  terminalsLength: 0,
  debugMode: false,
  changedCount: 0,
  subagentsWorking: 0,
  agentCount: 1,
  onOpenFiles: () => {},
  onOpenChanges: () => {},
  onOpenShells: () => {},
  onOpenSubagents: () => {},
  githubPanelOpen: false,
  onOpenGithub: () => {},
  sideChatsPanelOpen: false,
  showSideChats: false,
  onOpenSideChats: () => {},
  onOpenMainExecutionLog: () => {},
};

function renderHeader(props: {
  sidebarOpen: boolean;
  isChildSession?: boolean;
  subAgentName?: string | null;
  childConversationTitle?: string | null;
  conversationId?: string;
  session?: Session;
  serverInfo?: ServerInfo;
  actionConversation?: Conversation | null;
  conversationTitle?: string | null;
  projectName?: string | null;
  titleLinkTo?: string;
  boundAgent?: Agent;
  wrapperLabel?: string | null;
  canShare?: boolean;
  canFork?: boolean;
  forkDisabledReason?: string;
  shareDisabled?: boolean;
  shareDisabledReason?: string;
  hasHeaderMenu?: boolean;
  hasAgentInfo?: boolean;
  hasRailContent?: boolean;
  rightPanelOpen?: boolean;
  showFilesPanel?: boolean;
  pending?: boolean;
  mobileMenu?: typeof mobileMenu;
  onOpenSidebar?: (peek?: boolean) => void;
  onFork?: () => void;
  onShare?: () => void;
  settingsMode?: boolean;
}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (props.session) qc.setQueryData(["session", props.session.id], props.session);
  const menu = props.mobileMenu ?? mobileMenu;
  const tabs: MobileWorkspaceTab[] = [];
  const addTab = (id: string, label: string, open: () => void) =>
    tabs.push({ id, label, icon: null, open });
  if (props.conversationId && props.hasRailContent !== false && !props.pending) {
    if (props.showFilesPanel) {
      addTab("files", "Files", menu.onOpenFiles);
      addTab("changes", "Changes", menu.onOpenChanges);
    }
    if (!menu.hideTerminalsTab && (menu.showShellsTab || menu.terminalsLength > 0))
      addTab("shells", "Shells", menu.onOpenShells);
    if (menu.agentCount > 0) addTab("agents", "Agents", menu.onOpenSubagents);
    if (props.showFilesPanel) addTab("github", "Pull Requests", menu.onOpenGithub);
    if (menu.showSideChats) addTab("sidechats", "Side chats", menu.onOpenSideChats);
    if (menu.debugMode) addTab("logs", "Logs", menu.onOpenMainExecutionLog);
  }
  const active = menu.filesPanelOpen
    ? "files"
    : menu.subagentsPanelOpen
      ? "agents"
      : menu.shellsPanelOpen || (menu.panelOpen && !menu.terminalFirst)
        ? "shells"
        : menu.githubPanelOpen
          ? "github"
          : menu.sideChatsPanelOpen
            ? "sidechats"
            : menu.executionLogsOpen
              ? "logs"
              : null;
  const tree = (
    <MemoryRouter initialEntries={["/"]}>
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <MobileWorkspaceProvider sessionId={props.conversationId} tabs={tabs} active={active}>
            <ChatHeader
              sidebarOpen={props.sidebarOpen}
              onOpenSidebar={props.onOpenSidebar ?? (() => {})}
              settingsMode={props.settingsMode}
              isChildSession={props.isChildSession ?? false}
              subAgentName={props.subAgentName ?? null}
              childConversationTitle={props.childConversationTitle}
              // Defaults to no active session: PresenceAvatars / AgentInfoButton /
              // right-panel toggle / rail entries all gate on conversationId and
              // stay unmounted, isolating the left-slot affordances under test.
              conversationId={props.conversationId}
              actionConversation={props.actionConversation}
              conversationTitle={props.conversationTitle ?? null}
              projectName={props.projectName ?? null}
              titleLinkTo={props.titleLinkTo}
              boundAgent={props.boundAgent}
              wrapperLabel={props.wrapperLabel ?? null}
              canShare={props.canShare ?? false}
              canFork={props.canFork ?? false}
              forkDisabledReason={props.forkDisabledReason}
              shareDisabled={props.shareDisabled}
              shareDisabledReason={props.shareDisabledReason}
              onShare={props.onShare ?? (() => {})}
              onFork={props.onFork ?? (() => {})}
              hasAgentInfo={props.hasAgentInfo ?? false}
              onAgentInfo={() => {}}
              hasHeaderMenu={props.hasHeaderMenu ?? false}
              showFilesPanel={props.showFilesPanel ?? false}
              hasRailContent={props.hasRailContent ?? true}
              rightPanelOpen={props.rightPanelOpen ?? false}
              onToggleRightPanel={() => {}}
              pending={props.pending}
              mobileMenu={{ terminalFirst: menu.terminalFirst }}
            />
          </MobileWorkspaceProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  return render(
    <CapabilitiesProvider info={props.serverInfo ?? "loading"}>{tree}</CapabilitiesProvider>,
  );
}

afterEach(() => {
  cleanup();
  setOmnigentHostConfig({});
  isIOSShellMock.mockReturnValue(false);
  isAndroidShellMock.mockReturnValue(false);
  isMobileMock.mockReturnValue(false);
});

describe("ChatHeader — deployed Share presentation", () => {
  // TRIUNE-FULL-AUDIT-62de1b510db95e
  it.skip("matches the compact Vercel action", () => {
    renderHeader({ sidebarOpen: true, canShare: true });

    const share = screen.getByRole("button", { name: "Share session" });
    expect(share).toHaveClass(
      "h-6",
      "gap-1",
      "rounded-[6px]",
      "px-2",
      "text-ui",
      "share-button-glassy",
      "md:inline-flex",
    );
    expect(share).not.toHaveClass("h-8", "rounded-full", "px-6");
    expect(share.querySelector(".lucide-user-plus")).not.toBeNull();
  });

  // TRIUNE-FULL-AUDIT-5b4e367cc4cd5a
  it.skip("keeps the compact geometry when sharing is disabled", () => {
    renderHeader({
      sidebarOpen: true,
      canShare: true,
      shareDisabled: true,
      shareDisabledReason: "Sharing is unavailable",
    });

    const share = screen.getByRole("button", { name: "Share session" });
    expect(share).toBeDisabled();
    expect(share).not.toHaveAttribute("title");
    fireEvent.focus(screen.getByLabelText("Share session disabled: Sharing is unavailable"));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Sharing is unavailable");
    expect(share).toHaveClass(
      "h-6",
      "gap-1",
      "rounded-[6px]",
      "px-2",
      "text-ui",
      "share-button-glassy",
    );
    expect(share.querySelector(".lucide-user-plus")).not.toBeNull();
  });
});

describe("ChatHeader — pending session presentation", () => {
  // TRIUNE-FULL-AUDIT-d87bfd0c91b837
  it.skip("shows the full desktop control shell disabled while Workspace remains available", () => {
    renderHeader({
      sidebarOpen: true,
      conversationId: "temp:12345678",
      conversationTitle: "Inspect the workspace",
      pending: true,
    });

    expect(screen.getByRole("button", { name: "Add to project" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Agent tools and policies" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Chat view" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Terminal view" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Conversation actions" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Share session" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Expand right panel" })).toBeEnabled();
  });

  // TRIUNE-FULL-AUDIT-35538718477520
  it.skip("collapses pending controls into one disabled mobile actions button", () => {
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: "temp:12345678",
      conversationTitle: "Inspect the workspace",
      pending: true,
    });

    expect(screen.getByRole("button", { name: "Session actions" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Share session" })).toBeNull();
  });
});

describe("ChatHeader — workspace pane alignment", () => {
  // TRIUNE-FULL-AUDIT-e8f76fc0060a23
  it.skip("uses the desktop workspace offset without changing the mobile inset", () => {
    const { container } = renderHeader({ sidebarOpen: true });
    const header = container.querySelector("header");

    expect(header).not.toBeNull();
    expect(header).toHaveClass("inset-x-0", "md:right-[var(--workspace-panel-offset,0px)]");
  });
});

describe("ChatHeader — workspace pane shortcut", () => {
  // TRIUNE-FULL-AUDIT-8f43b5ad03cb0d
  it.skip.each([
    { rightPanelOpen: false, label: "Expand right panel" },
    { rightPanelOpen: true, label: "Collapse right panel" },
  ])("shows the shortcut when the action is '$label'", ({ rightPanelOpen, label }) => {
    vi.useFakeTimers();
    try {
      renderHeader({
        sidebarOpen: true,
        conversationId: "conv_workspace_shortcut",
        rightPanelOpen,
      });
      const trigger = screen.getByRole("button", { name: label });

      expect(trigger).toHaveAttribute("aria-keyshortcuts", `${ARIA_MOD_KEY}+Alt+]`);
      fireEvent.focus(trigger);
      act(() => vi.advanceTimersByTime(1000));

      const tooltip = screen.getByRole("tooltip");
      expect(tooltip).toHaveTextContent(label);
      expect(
        Array.from(tooltip.querySelectorAll('[data-slot="kbd"]'), (key) => key.textContent),
      ).toEqual([MOD_KEY, ALT_KEY, "]"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ChatHeader — open-sidebar toggle visibility", () => {
  // TRIUNE-FULL-AUDIT-9b1219a98a67d5
  it.skip("hides the toggle entirely when the sidebar is open", () => {
    renderHeader({ sidebarOpen: true });
    // With the sidebar open there is nothing to open — the toggle must not
    // render at all (its only job is to reopen a closed sidebar).
    expect(screen.queryByRole("button", { name: "Open sidebar" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-ed686c28cabb01
  it.skip("shows the toggle when the sidebar is closed", () => {
    renderHeader({ sidebarOpen: false });
    // Closed: the toggle is the only sidebar affordance, so it must be
    // present. A regression here would hide the only way to reopen the
    // sidebar via pointer.
    const toggle = screen.getByRole("button", { name: "Open sidebar" });
    expect(toggle).toBeInTheDocument();
    expect(toggle.querySelector("svg")).toHaveClass("lucide-panel-left");
  });

  // TRIUNE-FULL-AUDIT-9b14386c26043a
  it.skip("uses the left panel outline for the mobile sidebar toggle", () => {
    isMobileMock.mockReturnValue(true);
    renderHeader({ sidebarOpen: false });

    const button = screen.getByRole("button", { name: "Open sidebar" });
    expect(button.querySelector("svg")).toHaveAttribute("data-panel-side", "left");
    expect(button.querySelector("svg")).toHaveAttribute("data-panel-filled", "false");
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  // TRIUNE-FULL-AUDIT-b539ee71a4fdd5
  it.skip("uses a back arrow and faded header surface for the mobile settings menu", () => {
    const { container } = renderHeader({ sidebarOpen: false, settingsMode: true });

    const button = screen.getByRole("button", { name: "Back to settings menu" });
    expect(button.querySelector("svg")).toHaveClass("lucide-arrow-left");
    expect(container.querySelector("header")).toHaveClass("settings-mobile-header");
  });

  // TRIUNE-FULL-AUDIT-7f4ec6a7b91551
  it.skip("cancels the pending peek as soon as the toggle is pressed", () => {
    vi.useFakeTimers();
    const onOpenSidebar = vi.fn();
    try {
      renderHeader({ sidebarOpen: false, onOpenSidebar });
      const toggle = screen.getByRole("button", { name: "Open sidebar" });

      fireEvent.pointerEnter(toggle);
      fireEvent.pointerDown(toggle);
      act(() => vi.advanceTimersByTime(400));

      expect(onOpenSidebar).not.toHaveBeenCalledWith(true);
      fireEvent.click(toggle);
      expect(onOpenSidebar).toHaveBeenLastCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // TRIUNE-FULL-AUDIT-b833da6fb2b11a
  it.skip("suppresses the hover tooltip once the dwell fires the peek", () => {
    // The peek card fades in click-through, so the pointer keeps resting on the
    // toggle past the tooltip's own delay. The peek is the intended hover
    // reveal, so its "Open sidebar" tooltip must not also pop over the card.
    vi.useFakeTimers();
    try {
      renderHeader({ sidebarOpen: false });
      const toggle = screen.getByRole("button", { name: "Open sidebar" });

      fireEvent.pointerEnter(toggle);
      // Past the 400ms peek dwell and the tooltip's 600ms hover delay.
      act(() => vi.advanceTimersByTime(1000));

      expect(screen.queryByRole("tooltip", { name: "Open sidebar" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // TRIUNE-FULL-AUDIT-02989736a5ca3f
  it.skip("still shows the tooltip on keyboard focus (no peek armed)", () => {
    // Focus never arms a peek, so the tooltip stays available for a11y.
    vi.useFakeTimers();
    try {
      renderHeader({ sidebarOpen: false });
      const toggle = screen.getByRole("button", { name: "Open sidebar" });

      fireEvent.focus(toggle);
      act(() => vi.advanceTimersByTime(1000));

      expect(screen.getByRole("tooltip", { name: "Open sidebar" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ChatHeader — conversation breadcrumb", () => {
  // TRIUNE-FULL-AUDIT-6d21804d869b42
  it.skip("renders nothing in the breadcrumb without a resolved title", () => {
    // Landing composer (no conversationId) / snapshot still loading.
    renderHeader({ sidebarOpen: true });
    expect(screen.queryByRole("navigation", { name: "Conversation" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-c7fcf0a080e8ab
  it.skip("shows a plain title (no folder, no link) for an unfiled top-level session", () => {
    renderHeader({
      sidebarOpen: true,
      conversationId: "conv-1",
      conversationTitle: "Fix the login bug",
    });
    const title = screen.getByText("Fix the login bug");
    expect(title).toBeInTheDocument();
    // Top-level has nowhere to climb, so the title is not a link.
    expect(title.closest("a")).toBeNull();
    expect(screen.queryByLabelText(/^Project:/)).toBeNull();
    // No sub-agent segment.
    expect(screen.queryByText("Sub-agent")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-a855d005fb8c5b
  it.skip("prefixes a folder with the project name in its tooltip when filed", () => {
    renderHeader({
      sidebarOpen: true,
      conversationId: "conv-1",
      conversationTitle: "Fix the login bug",
      projectName: "Payments",
    });
    expect(screen.getByLabelText("Project: Payments")).toBeInTheDocument();
    expect(screen.getByText("Fix the login bug")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-847c26de708f0f
  it.skip("appends the sub-agent identity and links the title back to the parent", () => {
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      conversationTitle: "Fix the login bug",
      titleLinkTo: "/c/parent-123",
      boundAgent: { id: "a1", name: "check-account-eligibility" },
    });
    // The title is the way back out — it links to the parent session route.
    const back = screen.getByRole("link", { name: "Back to parent session" });
    expect(back).toHaveAttribute("href", "/c/parent-123");
    expect(back).toHaveTextContent("Fix the login bug");
    // The sub-agent's bound-agent name is appended on the right.
    expect(screen.getByText("check-account-eligibility")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-2c48d62b5bb5db
  it.skip("names the session's own sub-agent, not the parent bundle's agent row", () => {
    // A `sys_session_send` child is bound to its PARENT bundle's agent row,
    // so boundAgent.name is the parent's name. The session's own
    // sub_agent_name must win, or the child masquerades as its parent.
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      subAgentName: "comic_one",
      conversationTitle: "Joke night",
      titleLinkTo: "/c/parent-123",
      boundAgent: { id: "a1", name: "joke_director" },
    });
    expect(screen.getByText("comic_one")).toBeInTheDocument();
    expect(screen.queryByText("joke_director")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-e77198c27ed3cb
  it.skip("falls back past a blank sub_agent_name to the bound agent's name", () => {
    // An empty/whitespace sub_agent_name must not render a blank identity
    // segment — the fallback chain continues to boundAgent.name.
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      subAgentName: "  ",
      conversationTitle: "Fix the login bug",
      titleLinkTo: "/c/parent-123",
      boundAgent: { id: "a1", name: "check-account-eligibility" },
    });
    expect(screen.getByText("check-account-eligibility")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-5ef3d3fdf7c762
  it.skip.each([
    ["claude-native-ui", "claude-code-native-ui", "Claude Code"],
    ["claude-native-ui", null, "Claude Code"],
    ["codex-native-ui", "codex-native-ui", "Codex"],
  ] as const)("uses the product name for %s with wrapper %s", (name, wrapperLabel, displayName) => {
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      conversationTitle: "Fix the login bug",
      titleLinkTo: "/c/parent-123",
      boundAgent: { id: "a1", name },
      wrapperLabel,
    });
    expect(screen.getByText(displayName)).toBeInTheDocument();
    expect(screen.queryByText(name)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-c003fb66042727
  it.skip("names the product, not the internal wrapper row, on a native sub-agent", () => {
    // A Claude Code Task child is bound to its parent's `claude-native-ui`
    // agent — an Omnigent internal the server hides everywhere else
    // (`public_agent_name`). The wrapper label names the product instead.
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      conversationTitle: "Fix the login bug",
      titleLinkTo: "/c/parent-123",
      boundAgent: { id: "a1", name: "claude-native-ui" },
      wrapperLabel: "claude-code-native-ui-subagent",
    });
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    expect(screen.queryByText("claude-native-ui")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-4f9ccc0fa257ab
  it.skip("uses the child's resolved chat name before provider or agent-role fallbacks", () => {
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      childConversationTitle: "Review module",
      subAgentName: "general-purpose",
      conversationTitle: "Parent work",
      titleLinkTo: "/c/parent-123",
      boundAgent: { id: "a1", name: "claude-native-ui" },
      wrapperLabel: "claude-code-native-ui-subagent",
    });
    expect(screen.getByText("Review module")).toBeInTheDocument();
    expect(screen.queryByText("general-purpose")).toBeNull();
    expect(screen.getByRole("link", { name: "Back to parent session" })).toHaveAttribute(
      "href",
      "/c/parent-123",
    );
  });

  // TRIUNE-FULL-AUDIT-80e69b27c43847
  it.skip("prefers the vendor product name over sub_agent_name on a native sub-agent", () => {
    // A native child carries BOTH a wrapper label and a sub_agent_name; the
    // product name (matching the Agents rail and composer) outranks the raw
    // sub-agent identifier.
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      subAgentName: "general-purpose",
      conversationTitle: "Fix the login bug",
      titleLinkTo: "/c/parent-123",
      boundAgent: { id: "a1", name: "claude-native-ui" },
      wrapperLabel: "claude-code-native-ui-subagent",
    });
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    expect(screen.queryByText("general-purpose")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-e97ffd67fd173b
  it.skip("falls back to a 'Sub-agent' segment before the agent snapshot loads", () => {
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      conversationTitle: "Fix the login bug",
      titleLinkTo: "/c/parent-123",
      boundAgent: undefined,
    });
    // Title link still renders (it only needs the parent route); with no agent
    // name yet, the appended segment reads a plain "Sub-agent".
    expect(screen.getByRole("link", { name: "Back to parent session" })).toHaveAttribute(
      "href",
      "/c/parent-123",
    );
    expect(screen.getByText("Sub-agent")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-4481b0c62fc0f9
  it.skip("renders a Back control instead of the parent title on iOS/Android native", () => {
    isIOSShellMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      conversationTitle: "Fix the login bug",
      titleLinkTo: "/c/parent-123",
    });
    const back = screen.getByRole("link", { name: "Back to parent session" });
    expect(back).toHaveAttribute("href", "/c/parent-123");
    expect(back).toHaveTextContent("Back");
    expect(back).not.toHaveTextContent("Fix the login bug");
    expect(back.querySelector(".lucide-chevron-left")).not.toBeNull();
  });

  // TRIUNE-FULL-AUDIT-a8ce8866dd4d42
  it.skip("still links back to the parent when the breadcrumb title is unresolved", () => {
    // Parent outside the loaded sidebar window + snapshot title still null.
    // The climb-out must not wait on a resolved title — titleLinkTo is enough.
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      conversationTitle: null,
      titleLinkTo: "/c/parent-123",
    });
    expect(screen.getByRole("link", { name: "Back to parent session" })).toHaveAttribute(
      "href",
      "/c/parent-123",
    );
  });
});

function makeTerminalFirstCtx(
  overrides: Partial<TerminalFirstContextValue> = {},
): TerminalFirstContextValue {
  return {
    isClaudeNative: true,
    isNativeWrapper: true,
    isTerminalFirst: true,
    isShellView: false,
    view: "chat",
    terminalViewKey: null,
    setView: () => {},
    terminalsAvailable: true,
    terminalStartingUp: false,
    ...overrides,
  };
}

/**
 * Renders the header with an active session (conversationId set) under the
 * TerminalFirstContext, so the header's Chat/Terminal switcher (ViewModeToggle)
 * mounts. QueryClientProvider covers AgentInfoButton's react-query hooks; it
 * self-hides here (no agent info), leaving the toggle as the asserted control.
 */
function renderHeaderWithSession(
  ctx: TerminalFirstContextValue | null,
  overrides: Partial<ComponentProps<typeof ChatHeader>> = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const header = (
    <ChatHeader
      sidebarOpen
      onOpenSidebar={() => {}}
      isChildSession={false}
      conversationId="sess-1"
      conversationTitle={null}
      projectName={null}
      boundAgent={undefined}
      wrapperLabel={null}
      canShare={false}
      canFork={false}
      onShare={() => {}}
      onFork={() => {}}
      hasAgentInfo={false}
      onAgentInfo={() => {}}
      hasHeaderMenu={false}
      showFilesPanel={false}
      hasRailContent={false}
      rightPanelOpen={false}
      onToggleRightPanel={() => {}}
      mobileMenu={{ terminalFirst: false }}
      {...overrides}
    />
  );
  return render(
    <MemoryRouter initialEntries={["/c/sess-1"]}>
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          {ctx ? (
            <TerminalFirstContextProvider value={ctx}>{header}</TerminalFirstContextProvider>
          ) : (
            header
          )}
        </TooltipProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("ChatHeader — Chat/Terminal switcher wiring", () => {
  // TRIUNE-FULL-AUDIT-a49c2c221eec12
  it.skip("mounts the ViewModeToggle for a terminal-first session", () => {
    renderHeaderWithSession(makeTerminalFirstCtx());
    expect(
      screen.getByRole("group", { name: /switch between chat and terminal/i }),
    ).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-15490614d85def
  it.skip("omits the toggle for a non-terminal-first session", () => {
    renderHeaderWithSession(makeTerminalFirstCtx({ isTerminalFirst: false }));
    expect(screen.queryByRole("group", { name: /switch between chat and terminal/i })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-2c8717835cc43f
  it.skip("omits the toggle when there is no TerminalFirst context", () => {
    renderHeaderWithSession(null);
    expect(screen.queryByRole("group", { name: /switch between chat and terminal/i })).toBeNull();
  });
});

describe("ChatHeader — floating mobile controls", () => {
  // TRIUNE-FULL-AUDIT-4960cc21e484fd
  it.skip.each([false, true])(
    "shares compact visible geometry across all mobile header actions (owner menu=%s)",
    (owner) => {
      isMobileMock.mockReturnValue(true);
      renderHeader({
        sidebarOpen: false,
        conversationId: "conv-1",
        conversationTitle: "Greeting",
        showFilesPanel: true,
        hasRailContent: true,
        hasHeaderMenu: true,
        actionConversation: owner
          ? {
              id: "conv-1",
              object: "conversation",
              title: "Greeting",
              created_at: 1,
              updated_at: 2,
              labels: {},
              permission_level: 3,
            }
          : undefined,
      });
      const labels = [
        "Open sidebar",
        owner ? "Conversation actions" : "Session actions",
        "Notifications",
        "Open workspace",
      ];
      for (const label of labels) {
        const button = screen.getByRole("button", { name: label });
        expect(button).toHaveAttribute("data-header-action-button");
        expect(button).toHaveClass(
          "size-6",
          "max-md:size-11",
          "p-0",
          "bg-transparent",
          "hover:bg-transparent",
        );
        const surface = button.querySelector("[data-header-action-surface]")!;
        expect(surface).toHaveClass("size-6", "pointer-events-none");
        expect(surface.querySelector("svg")).toHaveClass("size-4");
        expect(surface.querySelector("svg")).not.toHaveClass("size-5");
      }
    },
  );

  // TRIUNE-FULL-AUDIT-42416295d180f0
  it.skip("keeps the mobile control clusters free of circular glass containers", () => {
    isMobileMock.mockReturnValue(true);
    renderHeader({ sidebarOpen: false, conversationId: "conv-1", canShare: true });

    const toggle = screen.getByRole("button", { name: "Open sidebar" });
    const cluster = screen.getByRole("button", { name: "Share session" }).parentElement;
    for (const surface of [toggle, cluster]) {
      expect(surface).not.toHaveClass(
        "max-md:rounded-full",
        "max-md:bg-background/70",
        "max-md:shadow-[0_6px_20px_-4px_rgb(0_0_0/0.18)]",
        "max-md:backdrop-blur-xl",
      );
    }
    // Nothing to show on the landing composer, so the empty cluster stays hidden.
    expect(cluster).toHaveClass("max-md:empty:hidden");
  });

  // TRIUNE-FULL-AUDIT-11269a6fc737d0
  it.skip("keeps the two clusters the same size around a lone control", () => {
    // Removing the visible containers must not shrink either touch target.
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: false,
      conversationId: "conv-1",
      conversationTitle: "Greeting",
      actionConversation: {
        id: "conv-1",
        object: "conversation",
        title: "Greeting",
        created_at: 1,
        updated_at: 2,
        labels: {},
        permission_level: 3,
      },
    });

    const toggle = screen.getByRole("button", { name: "Open sidebar" });
    const trigger = screen.getByRole("button", { name: "Conversation actions" });
    expect(trigger.parentElement).not.toHaveClass("max-md:px-1", "max-md:py-1");
    expect(trigger).toHaveClass("size-6", "max-md:size-11");
    expect(toggle).toHaveClass("size-6", "max-md:size-11");
  });

  // TRIUNE-FULL-AUDIT-da24a8e5b40348
  it.skip("folds the Chat/Terminal switch into the header kebab on mobile", () => {
    // The narrow mobile header can't carry the segmented track beside the "…"
    // menu, so the track is dropped and the switch rides inside the kebab.
    isMobileMock.mockReturnValue(true);
    renderHeaderWithSession(makeTerminalFirstCtx(), {
      // terminalFirst surfaces the fallback kebab even without other actions.
      mobileMenu: { terminalFirst: true },
    });

    // The segmented track is gone on mobile.
    expect(screen.queryByTestId("view-mode-toggle")).toBeNull();

    // Opening the kebab reveals the Chat/Terminal entries.
    fireEvent.pointerDown(screen.getByTestId("session-actions-menu"), { button: 0 });
    fireEvent.click(screen.getByTestId("session-actions-menu"));
    expect(screen.getByTestId("view-mode-menu-chat")).toBeInTheDocument();
    expect(screen.getByTestId("view-mode-menu-terminal")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-6c9a4da9e21ca8
  it.skip("does not add a circular container to the mobile kebab", () => {
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: "conv-1",
      canShare: true,
      hasHeaderMenu: true,
    });

    expect(screen.getByTestId("session-actions-menu")).not.toHaveClass("max-md:rounded-full");
  });

  // TRIUNE-FULL-AUDIT-d4f15ebb9652b3
  it.skip("keeps the fallback menu legible over scrolling content", () => {
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: "conv-1",
      canShare: true,
      hasHeaderMenu: true,
    });

    fireEvent.pointerDown(screen.getByTestId("session-actions-menu"), { button: 0 });
    expect(screen.getByRole("menu")).toHaveClass(
      "max-md:bg-background/70",
      "max-md:backdrop-blur-xl",
    );
  });

  // TRIUNE-FULL-AUDIT-a8ea8068be12b5
  it.skip("keeps the page touchable while the fallback menu is open on mobile", () => {
    // Modal mode's body-wide pointer-events:none leaves the menu as the only
    // touch target, so touch-target adjustment snaps outside taps onto it and
    // a phone can never dismiss the menu (see HeaderConversationMenu).
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: "conv-1",
      canShare: true,
      hasHeaderMenu: true,
    });

    fireEvent.pointerDown(screen.getByTestId("session-actions-menu"), { button: 0 });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(document.body.style.pointerEvents).not.toBe("none");
  });
});

describe("ChatHeader — title-adjacent conversation actions", () => {
  const conversation: Conversation = {
    id: "conv-1",
    object: "conversation",
    title: "A very long session title that must truncate before the overflow trigger",
    created_at: 1_700_000_000,
    updated_at: 1_700_000_100,
    labels: {},
    permission_level: 3,
  };

  const hostedSession: Session = {
    id: conversation.id,
    title: conversation.title ?? null,
    status: "idle",
    createdAt: conversation.created_at,
    agentId: "agent-1",
    agentName: null,
    hostId: "host-1",
    runnerId: "runner-1",
    runnerOnline: true,
    permissionLevel: 4,
    parentSessionId: null,
    subAgentName: null,
    kind: "default",
    items: [],
  };

  it.each([
    { mobile: false, status: "running" as const, runnerOnline: true, canStop: true },
    { mobile: true, status: "idle" as const, runnerOnline: true, canStop: true },
    { mobile: false, status: "idle" as const, runnerOnline: undefined, canStop: true },
    { mobile: true, status: "idle" as const, runnerOnline: false, canStop: false },
  ])("offers runner stop by reachability ($status, online=$runnerOnline)", (example) => {
    isMobileMock.mockReturnValue(example.mobile);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      actionConversation: conversation,
      session: { ...hostedSession, status: example.status, runnerOnline: example.runnerOnline },
    });

    fireEvent.pointerDown(screen.getByRole("button", { name: "Conversation actions" }), {
      button: 0,
    });
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
    expect(!!screen.queryByRole("menuitem", { name: "Stop session" })).toBe(example.canStop);
  });

  it.each([
    {
      mobile: false,
      sharingMode: "on" as const,
      reason: "Only the session owner can share this session",
    },
    {
      mobile: true,
      sharingMode: "off" as const,
      reason: "Sharing has been disabled for this Triune server.",
    },
  ])("keeps non-owner mutations disabled while letting them copy the link", async (example) => {
    const onShare = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    setOmnigentHostConfig({ transformShareLink: (path) => `https://preview.example.test${path}` });
    isMobileMock.mockReturnValue(example.mobile);
    try {
      renderHeader({
        sidebarOpen: true,
        conversationId: conversation.id,
        conversationTitle: conversation.title,
        session: { ...hostedSession, permissionLevel: 3 },
        serverInfo: { ...FALLBACK_SERVER_INFO, sharing_mode: example.sharingMode },
        onShare,
      });

      fireEvent.pointerDown(
        screen.getByRole("button", {
          name: example.mobile ? "Session actions" : "Conversation actions",
        }),
        { button: 0 },
      );
      const share = screen.getByRole("menuitem", { name: "Share" });
      expect(share).toHaveAccessibleDescription(example.reason);
      fireEvent.click(share);
      expect(onShare).not.toHaveBeenCalled();
      const stop = screen.getByRole("menuitem", { name: "Stop session" });
      expect(stop).toHaveAccessibleDescription("Only the session owner can stop this session");
      fireEvent.click(stop);
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy link" }));
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("https://preview.example.test/c/conv-1"),
      );
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("omits Share on single-user servers while keeping Copy link and runner stop", () => {
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      actionConversation: conversation,
      session: hostedSession,
      serverInfo: { ...FALLBACK_SERVER_INFO, single_user: true },
    });

    fireEvent.pointerDown(screen.getByRole("button", { name: "Conversation actions" }), {
      button: 0,
    });
    expect(screen.queryByRole("menuitem", { name: "Share" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Stop session" })).toBeVisible();
  });

  it("does not offer sharing or runner stop inside a child session", () => {
    renderHeader({
      sidebarOpen: true,
      isChildSession: true,
      conversationId: "child",
      session: { ...hostedSession, id: "child", parentSessionId: conversation.id },
    });

    fireEvent.pointerDown(screen.getByRole("button", { name: "Conversation actions" }), {
      button: 0,
    });
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Share" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Stop session" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-8ba4aa0284c110
  it.skip.each([
    { name: "landing", actionConversation: null },
    { name: "shared session", actionConversation: null, conversationId: "conv-1" },
    { name: "sub-agent", actionConversation: conversation, isChildSession: true },
    { name: "pending session", actionConversation: conversation, pending: true },
  ])("leaves the rename shortcut untouched on $name", (props) => {
    renderHeader({ sidebarOpen: true, conversationTitle: conversation.title, ...props });
    const pressed = new KeyboardEvent("keydown", {
      code: "KeyR",
      ctrlKey: true,
      altKey: true,
      cancelable: true,
    });
    window.dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(false);
    expect(screen.queryByRole("textbox", { name: "Session name" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-7614f1692846e7
  it.skip("keeps the overflow trigger immediately after a truncating title", () => {
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      actionConversation: conversation,
    });

    const title = screen.getByText(conversation.title as string);
    const trigger = screen.getByRole("button", { name: "Conversation actions" });
    expect(title).toHaveClass("min-w-0", "truncate");
    expect(title.parentElement).toBe(trigger.parentElement);
    expect(trigger.closest("nav.conversation-breadcrumb")).not.toHaveClass("group/breadcrumb");
    expect(title.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // TRIUNE-AUDIT-20261203-179
  it.skip("moves the trigger out of the breadcrumb on mobile", () => {
    isMobileMock.mockReturnValue(true);
    isIOSShellMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      actionConversation: conversation,
    });

    // The native shells hide the breadcrumb, so the kebab has to live in the
    // header's own control cluster to stay reachable.
    const trigger = screen.getByRole("button", { name: "Conversation actions" });
    expect(trigger.closest("nav.conversation-breadcrumb")).toBeNull();
    const bell = screen.getByRole("button", { name: "Notifications" });
    expect(trigger.compareDocumentPosition(bell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(conversation.title as string)).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-0534eb8693b58f
  it.skip("keeps the mobile Share / Agent info analytics on the owner-managed path", () => {
    // The owner-managed session hides the legacy Share · Agent info menu that
    // used to report these ids, so the kebab it yields to must report them.
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      actionConversation: conversation,
      canShare: true,
      hasHeaderMenu: true,
      hasAgentInfo: true,
    });

    const openKebab = () =>
      fireEvent.pointerDown(screen.getByRole("button", { name: "Conversation actions" }), {
        button: 0,
      });

    openKebab();
    fireEvent.click(screen.getByRole("menuitem", { name: "Share" }));
    openKebab();
    fireEvent.click(screen.getByRole("menuitem", { name: "Agent info" }));

    expect(analytics.mock.calls.map(([event]) => event.componentId)).toEqual([
      "chat.header.mobile_share",
      "chat.header.mobile_agent_info",
    ]);
  });

  // TRIUNE-FULL-AUDIT-62fe35889cc73f
  it.skip("renders a single kebab on mobile, not one per menu", () => {
    // The legacy Share · Agent info menu must yield to the full session menu,
    // or a phone header ends up with two adjacent three-dot triggers.
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      actionConversation: conversation,
      canShare: true,
      hasHeaderMenu: true,
      hasAgentInfo: true,
    });

    expect(screen.getByRole("button", { name: "Conversation actions" })).toBeInTheDocument();
    expect(screen.queryByTestId("session-actions-menu")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-f1780d80101d93
  it.skip("falls back to the Share · Agent info menu when the session isn't owner-managed", () => {
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      actionConversation: null,
      canShare: true,
      hasHeaderMenu: true,
      hasAgentInfo: true,
    });

    expect(screen.queryByRole("button", { name: "Conversation actions" })).toBeNull();
    expect(screen.getByTestId("session-actions-menu")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-28c5978952bd8e
  it.skip("keeps the desktop fallback menu limited to Fork", () => {
    const onFork = vi.fn();
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      actionConversation: null,
      canFork: true,
      hasAgentInfo: true,
      hasRailContent: true,
      showFilesPanel: true,
      onFork,
    });

    const trigger = screen.getByTestId("desktop-fork-actions-menu");
    fireEvent.pointerDown(trigger, { button: 0 });
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
      "Fork",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Fork" }));

    expect(onFork).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-d9c959ddcc0004
  it.skip.each([false, true])("disables the fallback Fork menu (mobile=%s)", (mobile) => {
    isMobileMock.mockReturnValue(mobile);
    const onFork = vi.fn();
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      actionConversation: null,
      canFork: true,
      forkDisabledReason: "Forking this sandbox session is not supported yet.",
      onFork,
    });
    fireEvent.pointerDown(
      screen.getByTestId(mobile ? "session-actions-menu" : "desktop-fork-actions-menu"),
      { button: 0 },
    );
    const fork = screen.getByRole("menuitem", { name: "Fork" });
    expect(fork).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(fork);
    fireEvent.keyDown(fork, { key: "Enter" });
    expect(onFork).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-27312ded9841cc
  it.skip("keeps the owner kebab limited to chat actions beside a separate Workspace button", () => {
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      conversationTitle: conversation.title,
      actionConversation: conversation,
      hasRailContent: true,
      showFilesPanel: true,
      mobileMenu: {
        ...mobileMenu,
        showShellsTab: true,
        showSideChats: true,
        debugMode: true,
      },
    });

    const workspace = screen.getByRole("button", { name: "Open workspace" });
    const actions = screen.getByRole("button", { name: "Conversation actions" });
    expect(workspace).toHaveClass("size-6", "max-md:size-11", "md:hidden");
    expect(workspace.parentElement).toBe(actions.parentElement);
    const bell = screen.getByRole("button", { name: "Notifications" });
    expect(actions.compareDocumentPosition(bell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bell.compareDocumentPosition(workspace) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(actions.parentElement?.lastElementChild).toBe(workspace);
    fireEvent.pointerDown(actions, { button: 0 });

    expect(screen.getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
      "Pin",
      "Copy link",
      "Export",
      "Rename",
      "Mark as unread",
      "Add to project",
      "Archive",
      "Delete",
    ]);
  });

  // TRIUNE-FULL-AUDIT-726461da8bc33a
  it.skip("opens the Files drawer directly from Workspace", () => {
    const onOpenFiles = vi.fn();
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      actionConversation: conversation,
      showFilesPanel: true,
      mobileMenu: { ...mobileMenu, onOpenFiles },
    });

    fireEvent.click(screen.getByRole("button", { name: "Open workspace" }));

    expect(onOpenFiles).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-7ccd101e436e37
  it.skip("opens Side chats when it is the only available workspace tab", () => {
    const onOpenSideChats = vi.fn();
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      mobileMenu: { ...mobileMenu, agentCount: 0, showSideChats: true, onOpenSideChats },
    });

    fireEvent.click(screen.getByRole("button", { name: "Open workspace" }));

    expect(onOpenSideChats).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("session-actions-menu")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-7533f226fcd085
  it.skip("keeps the nonowner fallback menu limited to chat actions", () => {
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      actionConversation: null,
      canShare: true,
      canFork: true,
      hasHeaderMenu: true,
      hasAgentInfo: true,
      showFilesPanel: true,
      mobileMenu: { ...mobileMenu, showShellsTab: true, showSideChats: true, debugMode: true },
    });

    expect(screen.getByRole("button", { name: "Open workspace" })).toBeEnabled();
    fireEvent.pointerDown(screen.getByTestId("session-actions-menu"), { button: 0 });

    expect(screen.getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
      "Share",
      "Fork",
      "Agent info",
    ]);
  });

  // TRIUNE-FULL-AUDIT-703da72b204d51
  it.skip("keeps Workspace reachable without an owner menu or other chat actions", () => {
    const onOpenFiles = vi.fn();
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      actionConversation: null,
      hasHeaderMenu: false,
      showFilesPanel: true,
      mobileMenu: { ...mobileMenu, onOpenFiles },
    });

    expect(screen.queryByTestId("session-actions-menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open workspace" }));
    expect(onOpenFiles).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-75e3aa6e5f20da
  it.skip("keeps Workspace expanded while its drawer is open", () => {
    isMobileMock.mockReturnValue(true);
    renderHeader({
      sidebarOpen: true,
      conversationId: conversation.id,
      actionConversation: conversation,
      showFilesPanel: true,
      mobileMenu: { ...mobileMenu, filesPanelOpen: true },
    });

    expect(screen.getByRole("button", { name: "Close workspace" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "Conversation actions" }), {
      button: 0,
    });
    expect(screen.queryByRole("menuitem", { name: "Files" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Pin" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-5e4720d25f3d0c
  it.skip.each([
    { name: "landing composer", mobile: true },
    { name: "pending session", mobile: true, conversationId: "temp:1", pending: true },
    { name: "no available tabs", mobile: true, conversationId: "conv-1", hasRailContent: false },
  ])("omits the mobile Workspace button on $name", ({ mobile, ...props }) => {
    isMobileMock.mockReturnValue(mobile);
    renderHeader({ sidebarOpen: true, ...props });

    expect(screen.queryByRole("button", { name: "Open workspace" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-88b5d1776add38
  it.skip("does not add a management menu to a sub-agent breadcrumb", () => {
    renderHeader({
      sidebarOpen: true,
      conversationId: "child-9",
      isChildSession: true,
      conversationTitle: "Parent session",
      titleLinkTo: "/c/parent-123",
      boundAgent: { id: "a1", name: "reviewer" },
    });

    expect(screen.queryByRole("button", { name: "Conversation actions" })).toBeNull();
    expect(screen.getByRole("link", { name: "Back to parent session" })).toBeInTheDocument();
    expect(screen.getByText("reviewer")).toBeInTheDocument();
  });
});
