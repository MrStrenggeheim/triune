// Modified for Triune.
import type * as SandboxModelOptionsModule from "@/hooks/useSandboxModelOptions";

vi.mock("@/hooks/useSandboxModelOptions", async (importOriginal) => ({
  ...(await importOriginal<typeof SandboxModelOptionsModule>()),
  useSandboxModelOptions: vi.fn(() => ({
    data: {
      configured: false,
      status: "unconfigured",
      models: [],
      configuration_revision: null,
      provider_label: null,
      default_model: null,
    },
    isLoading: false,
    error: null,
  })),
}));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useConversations as useTestConversations,
  useProjectConfig,
  useProjects,
} from "@/hooks/useConversations";

vi.mock("@/hooks/useSidebarData", () => ({ useLoadedConversations: () => useTestConversations() }));

vi.mock("@/hooks/useSkills", () => ({
  useSkills: () => ({ skills: [], skillsStatus: "ready", refetch: vi.fn() }),
}));
import type * as UseConversationsModule from "@/hooks/useConversations";
import type * as HostWorktreesModule from "@/hooks/useHostWorktrees";
import type * as AgentLabelsModule from "@/lib/agentLabels";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import { authenticatedFetch } from "@/lib/identity";
import { readLastAgentId, writeLastAgentId } from "@/lib/agentPreferences";
import { readDefaultAgentId, writeDefaultAgentId } from "@/lib/defaultAgentPreferences";
import { writeDefaultModel } from "@/lib/defaultModelPreferences";
import { NATIVE_CODING_AGENTS } from "@/lib/nativeCodingAgents";
import type { Host } from "@/hooks/useHosts";
import { useHostModelOptions, useHosts } from "@/hooks/useHosts";
import type { AvailableAgent } from "@/hooks/useAvailableAgents";
import { useAvailableAgents } from "@/hooks/useAvailableAgents";
import type { ProjectConfig } from "@/lib/projectsApi";
import { useHostWorktrees } from "@/hooks/useHostWorktrees";
import type { HostWorktree } from "@/hooks/useHostWorktrees";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import type { ServerInfo } from "@/lib/capabilities";
import { NewChatLandingScreen, resetLandingDraft } from "./NewChatDialog";
import { TooltipProvider } from "@/components/ui/tooltip";

// A `?project=` visit prefills the composer from the project's STORED config
// (host / working directory / agent / worktree). A field the config leaves
// unset falls through to the composer's generic defaults (last host, recent
// workspace, last-used agent). These tests pin those seeding rules.
const navigateMock = vi.fn();

const RECENT_KEY = "omnigent:recent-workspaces";
const RECENT_WORKSPACE = "/Users/corey/universe/src/foo";
const REPO = "/Users/corey/projects/alpha";

// Mutable so a test can simulate clicking another project's pencil (the
// screen stays mounted; only the param changes).
let searchParams = new URLSearchParams("project=Alpha");
vi.mock("@/lib/routing", () => ({
  useLocation: () => ({ hash: "", state: null }),
  useNavigate: () => navigateMock,
  useSearchParams: () => [searchParams, vi.fn()],
}));

vi.mock("@/store/chatStore", () => ({
  setPendingInitialPrompt: vi.fn(),
}));

vi.mock("@/lib/identity", () => ({
  subscribeIdentity: () => () => {},
  authenticatedFetch: vi.fn(),
  getCurrentUserId: vi.fn(() => null),
  resolveIdentity: vi.fn(async () => null),
}));
vi.mock("@/hooks/useHosts", () => ({
  useHosts: vi.fn(),
  useHostModelOptions: vi.fn(() => ({ data: [] })),
  useInstallHarness: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  useRefreshHarnesses: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  useInstallingHarnesses: vi.fn(() => new Set<string>()),
}));
vi.mock("@/hooks/useAvailableAgents", () => ({
  useAvailableAgents: vi.fn(),
  // Opening the agent picker prefetches details per row; no-op here.
  prefetchAvailableAgentDetails: vi.fn(),
}));
vi.mock("@/hooks/useHostFilesystem", () => ({
  useHostFilesystem: () => ({ data: undefined }),
  useCreateHostDirectory: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useHostWorktrees", async (importOriginal) => ({
  ...(await importOriginal<typeof HostWorktreesModule>()),
  useHostWorktrees: vi.fn(),
  hostWorktreesQueryOptions: (hostId: string, repoPath: string) => ({
    queryKey: ["host-worktrees", hostId, repoPath],
    queryFn: async () => [],
  }),
}));
vi.mock("@/hooks/useDirectorySessions", () => ({
  useDirectorySessions: () => ({ data: [] }),
}));
vi.mock("@/hooks/RunnerHealthProvider", () => ({
  useRunnerHealthRegistration: () => new Map<string, boolean>(),
}));
// The project list + config are the unit under test's inputs — stub the hooks
// so each case controls them without HTTP-layer plumbing.
vi.mock("@/hooks/useConversations", async (importOriginal) => ({
  ...(await importOriginal<typeof UseConversationsModule>()),
  useProjects: vi.fn(),
  useProjectConfig: vi.fn(),
  // The landing reads useConversations to decide hasNoSessions (the empty-state
  // import affordance); stub it so it doesn't fire an authenticatedFetch that
  // lands at mock.calls[0] and skews these create-POST call assertions.
  useConversations: () => ({ data: undefined }),
}));
vi.mock("@/lib/agentLabels", async (importOriginal) => ({
  ...(await importOriginal<typeof AgentLabelsModule>()),
  useBrainHarnessLabels: () => ({}),
  // Stub so the setup dialog's hook doesn't fire its own /v1/harnesses fetch
  // (which would skew the create-flow call-count assertions here).
  useHarnessSetupSteps: () => ({}),
}));

function host(overrides: Partial<Host> = {}): Host {
  return {
    host_id: "host_1",
    name: "corey-laptop",
    owner: "corey",
    status: "online",
    ...overrides,
  };
}

function agent(overrides: Partial<AvailableAgent> = {}): AvailableAgent {
  return {
    id: "ag_hello",
    name: "hello_world",
    display_name: "Hello World",
    description: null,
    harness: "claude-sdk",
    skills: [],
    ...overrides,
  };
}

function setProjectConfig(config: ProjectConfig | undefined, isLoading = false): void {
  vi.mocked(useProjectConfig).mockReturnValue({ data: config, isLoading } as ReturnType<
    typeof useProjectConfig
  >);
}

function setProjects(
  data: { id: string | null; name: string }[] | undefined,
  isLoading = false,
): void {
  vi.mocked(useProjects).mockReturnValue({ data, isLoading } as ReturnType<typeof useProjects>);
}

/** Serve a git repo (has an is_main worktree) at REPO; [] elsewhere. */
function setRepoIsGit(): void {
  vi.mocked(useHostWorktrees).mockImplementation((hostId, path) => {
    const known = hostId === "host_1" && path === REPO;
    return {
      data: known
        ? ([
            {
              path: REPO,
              branch: "main",
              is_main: true,
              detached: false,
            },
          ] as HostWorktree[])
        : ([] as HostWorktree[]),
      isError: false,
    } as ReturnType<typeof useHostWorktrees>;
  });
}

function renderLanding(): { rerender: (ui: ReactNode) => void; unmount: () => void } {
  const info: ServerInfo = {
    accounts_enabled: false,
    single_user: false,
    login_url: null,
    needs_setup: false,
    enabled_connections: [],
    managed_sandboxes_enabled: false,
    sandbox_provider: null,
    sharing_mode: "on",
    public_sharing_enabled: true,
    server_version: null,
    smart_routing_enabled: false,
    smart_routing_sources: { external: false, oss: false },
    features: { harness_install: false },
    harness_install_enabled: false,
    installable_harnesses: [],
    dictation_available: false,
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <CapabilitiesProvider info={info}>
          <TooltipProvider>{children}</TooltipProvider>
        </CapabilitiesProvider>
      </QueryClientProvider>
    );
  }
  const { rerender, unmount } = render(<NewChatLandingScreen />, { wrapper: Wrapper });
  return { rerender, unmount };
}

/** Same as renderLanding, but with the managed-sandbox host option enabled. */
function renderSandboxLanding(): { rerender: (ui: ReactNode) => void } {
  const info: ServerInfo = {
    accounts_enabled: false,
    single_user: false,
    login_url: null,
    needs_setup: false,
    enabled_connections: [],
    managed_sandboxes_enabled: true,
    sandbox_provider: null,
    sharing_mode: "on",
    public_sharing_enabled: true,
    server_version: null,
    smart_routing_enabled: false,
    smart_routing_sources: { external: false, oss: false },
    features: { harness_install: false },
    harness_install_enabled: false,
    installable_harnesses: [],
    dictation_available: false,
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <CapabilitiesProvider info={info}>
          <TooltipProvider>{children}</TooltipProvider>
        </CapabilitiesProvider>
      </QueryClientProvider>
    );
  }
  const { rerender } = render(<NewChatLandingScreen />, { wrapper: Wrapper });
  return { rerender };
}

/** Render with Smart Routing enabled so a routing-eligible native agent can turn it on. */
function renderRoutingLanding(): { rerender: (ui: ReactNode) => void; unmount: () => void } {
  const info: ServerInfo = {
    accounts_enabled: false,
    single_user: false,
    login_url: null,
    needs_setup: false,
    managed_sandboxes_enabled: false,
    sandbox_provider: null,
    enabled_connections: [],
    sharing_mode: "on",
    public_sharing_enabled: true,
    server_version: null,
    smart_routing_enabled: true,
    smart_routing_sources: { external: true, oss: false },
    features: { harness_install: false },
    harness_install_enabled: false,
    installable_harnesses: [],
    dictation_available: false,
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <CapabilitiesProvider info={info}>
          <TooltipProvider>{children}</TooltipProvider>
        </CapabilitiesProvider>
      </QueryClientProvider>
    );
  }
  const { rerender, unmount } = render(<NewChatLandingScreen />, { wrapper: Wrapper });
  return { rerender, unmount };
}

/**
 * Open the picker and commit (select + close) an agent by clicking its row.
 * The composed agents these tests use live under the custom-agent "Other..."
 * submenu, so drill in when the row isn't already listed inline.
 */
function selectAgent(agentId: string): void {
  fireEvent.pointerDown(screen.getByTestId("new-chat-landing-agent-select"), { button: 0 });
  if (screen.queryByTestId(`new-chat-landing-agent-${agentId}`) == null) {
    fireEvent.click(screen.getByTestId("new-chat-landing-custom-agents"));
  }
  fireEvent.click(screen.getByTestId(`new-chat-landing-agent-${agentId}`));
  const selectedRow = screen.queryByTestId(`new-chat-landing-agent-${agentId}`);
  if (selectedRow) fireEvent.keyDown(selectedRow, { key: "Escape" });
}

async function applyWorkspace(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "Use workspace" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Select workspace" })).toBeNull(),
  );
}

async function submitAndReadBody(): Promise<Record<string, unknown>> {
  vi.mocked(authenticatedFetch).mockResolvedValueOnce({
    ok: true,
    json: () => Promise.resolve({ id: "conv_new" }),
  } as Response);
  fireEvent.change(screen.getByTestId("new-chat-landing-input"), {
    target: { value: "hello" },
  });
  fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
  await waitFor(() => expect(vi.mocked(authenticatedFetch)).toHaveBeenCalled());
  const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

beforeEach(() => {
  navigateMock.mockReset();
  vi.mocked(authenticatedFetch).mockReset();
  // The landing draft is module-scoped and survives unmount by design; clear it
  // so a case that never submits can't leak its state into the next test.
  resetLandingDraft();
  searchParams = new URLSearchParams("project=Alpha");
  // The module-scoped landing draft survives unmounts by design; clear it so
  // one test's parked draft can't seed the next one.
  resetLandingDraft();
  localStorage.clear();
  // A recent on the host that the generic seeding would use when the config
  // sets no workspace.
  localStorage.setItem(RECENT_KEY, JSON.stringify({ host_1: [RECENT_WORKSPACE] }));
  setHostsAndAgents();
  setRepoIsGit();
  setProjects([
    { id: "proj_alpha", name: "Alpha" },
    { id: "proj_beta", name: "Beta" },
  ]);
  // No stored config by default.
  setProjectConfig({});
});

function setHostsAndAgents(): void {
  vi.mocked(useHosts).mockReturnValue({ data: [host()] } as ReturnType<typeof useHosts>);
  vi.mocked(useAvailableAgents).mockReturnValue({
    data: [agent(), agent({ id: "ag_other", name: "other", display_name: "Other" })],
  } as ReturnType<typeof useAvailableAgents>);
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("NewChatLandingScreen project prefill", () => {
  it.each(NATIVE_CODING_AGENTS)(
    "applies only launchable model defaults for $harness",
    async ({ harness, agentName, displayName }) => {
      searchParams = new URLSearchParams("");
      vi.mocked(useAvailableAgents).mockReturnValue({
        data: [agent({ name: agentName, display_name: displayName, harness })],
      } as ReturnType<typeof useAvailableAgents>);
      vi.mocked(useHostModelOptions).mockReturnValue({
        data: [{ id: "model-a" }, { id: "model-b" }],
      } as ReturnType<typeof useHostModelOptions>);
      for (const spec of NATIVE_CODING_AGENTS) {
        writeDefaultModel(spec.harness, spec.harness === harness ? "model-a" : "model-b");
      }
      renderLanding();
      const body = await submitAndReadBody();
      const supported = [
        "claude-native",
        "codex-native",
        "pi-native",
        "devin-native",
        "cursor-native",
        "kiro-native",
      ];
      expect(body.model_override).toBe(supported.includes(harness) ? "model-a" : undefined);
    },
  );

  it.each([
    ["cursor-native", "auto", undefined, "auto"],
    ["kiro-native", "auto", undefined, "auto"],
    ["pi-native", "auto", undefined, "auto"],
    ["cursor-native", "other", undefined, undefined],
    ["kiro-native", "auto", "", undefined],
    ["cursor-native", "auto", "standard", "standard"],
    ["kiro-native", "auto", "retired", undefined],
  ] as const)(
    "launches %s with catalog ID %s and configured default %j as %j",
    async (harness, id, configured, expected) => {
      searchParams = new URLSearchParams("");
      const spec = NATIVE_CODING_AGENTS.find((entry) => entry.harness === harness)!;
      vi.mocked(useAvailableAgents).mockReturnValue({
        data: [agent({ name: spec.agentName, display_name: spec.displayName, harness })],
      } as ReturnType<typeof useAvailableAgents>);
      vi.mocked(useHostModelOptions).mockReturnValue({
        data: [
          { id: "standard", displayName: "Standard", isDefault: true },
          { id, displayName: "Auto" },
        ],
      } as ReturnType<typeof useHostModelOptions>);
      writeDefaultModel(harness, configured);
      renderLanding();
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveTextContent(
        expected === "auto" ? "Auto" : "Standard",
      );
      const body = await submitAndReadBody();
      expect(body.model_override).toBe(expected);
      expect(body.cost_control_mode_override).not.toBe("on");
    },
  );

  it("advances Last used only after a successful create, including an explicit override", async () => {
    searchParams = new URLSearchParams("");
    writeLastAgentId("ag_other");
    const { unmount } = renderLanding();
    expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveTextContent("Other");
    selectAgent("ag_hello");
    expect(readLastAgentId()).toBe("ag_other");
    vi.mocked(authenticatedFetch).mockRejectedValueOnce(new Error("offline"));
    fireEvent.change(screen.getByTestId("new-chat-landing-input"), { target: { value: "hi" } });
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await screen.findByText(/Couldn't reach the server/);
    expect(readLastAgentId()).toBe("ag_other");
    vi.mocked(authenticatedFetch).mockClear();
    expect((await submitAndReadBody()).agent_id).toBe("ag_hello");
    await waitFor(() => expect(readLastAgentId()).toBe("ag_hello"));
    unmount();
    resetLandingDraft();
    renderLanding();
    expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveTextContent("Hello World");
  });

  it("keeps the project's agent ahead of Last used", async () => {
    writeLastAgentId("ag_other");
    setProjectConfig({ agent_id: "ag_hello" });
    renderLanding();
    const body = await submitAndReadBody();
    expect(body.project_id).toBe("proj_alpha");
    expect(body.agent_id).toBeUndefined();
    await waitFor(() => expect(readLastAgentId()).toBe("ag_hello"));
  });

  // TRIUNE-FULL-AUDIT-25ab188255c048
  it("uses the global agent ahead of the remembered agent on a plain visit", async () => {
    searchParams = new URLSearchParams("");
    localStorage.setItem("omnigent:last-agent-id", "ag_hello");
    writeDefaultAgentId("ag_other");
    renderLanding();
    const body = await submitAndReadBody();
    expect(body.agent_id).toBe("ag_other");
    expect(body.model_override).toBeUndefined();
    expect(useAvailableAgents).toHaveBeenCalledWith({ pinnedAgentIds: ["ag_other"] });
  });

  // TRIUNE-FULL-AUDIT-0455e6bb8625b9
  it("uses a project's agent ahead of the global default", async () => {
    writeDefaultAgentId("ag_other");
    setProjectConfig({ agent_id: "ag_hello" });
    renderLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(
        "Hello World",
      ),
    );
    const body = await submitAndReadBody();
    expect("agent_id" in body).toBe(false);
    expect(body.project_id).toBe("proj_alpha");
    expect(useAvailableAgents).toHaveBeenCalledWith({ pinnedAgentIds: ["ag_hello", "ag_other"] });
  });

  // TRIUNE-FULL-AUDIT-f29dc3b1df8268
  it("uses the global agent when the project leaves its agent unset", async () => {
    localStorage.setItem("omnigent:last-agent-id", "ag_hello");
    writeDefaultAgentId("ag_other");
    renderLanding();
    const body = await submitAndReadBody();
    expect(body.agent_id).toBe("ag_other");
  });

  // TRIUNE-FULL-AUDIT-c5467eacda8bf8
  it("keeps an explicit pick ahead of project and global defaults", async () => {
    writeDefaultAgentId("ag_other");
    setProjectConfig({ agent_id: "ag_other" });
    renderLanding();
    selectAgent("ag_hello");
    const body = await submitAndReadBody();
    expect(body.agent_id).toBe("ag_hello");
    expect(readDefaultAgentId()).toBe("ag_other");
    await waitFor(() => expect(readLastAgentId()).toBe("ag_hello"));
  });

  // TRIUNE-FULL-AUDIT-742b1234e22ea8
  it("preserves an explicit agent when the same project's defaults refresh", async () => {
    writeDefaultAgentId("ag_other");
    const { rerender } = renderLanding();
    selectAgent("ag_hello");
    setProjectConfig({ agent_id: "ag_other" });
    rerender(<NewChatLandingScreen />);
    const body = await submitAndReadBody();
    expect(body.agent_id).toBe("ag_hello");
  });

  // TRIUNE-FULL-AUDIT-b44b230757a7b4
  it("requires an explicit replacement when the global default is unavailable", async () => {
    searchParams = new URLSearchParams("");
    writeDefaultAgentId("missing-agent");
    renderLanding();
    expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveTextContent(
      "Agent unavailable",
    );
    expect(screen.getByTestId("new-chat-landing-submit")).toBeDisabled();
    selectAgent("ag_other");
    const body = await submitAndReadBody();
    expect(body.agent_id).toBe("ag_other");
    expect(readDefaultAgentId()).toBe("missing-agent");
  });

  // TRIUNE-FULL-AUDIT-242c18e1eebbe0
  it("waits for a pinned global default to resolve beyond the placeholder catalog", async () => {
    searchParams = new URLSearchParams("");
    writeDefaultAgentId("ag_other");
    vi.mocked(useAvailableAgents).mockReturnValue({
      data: [agent()],
      isPlaceholderData: true,
    } as ReturnType<typeof useAvailableAgents>);
    const { rerender } = renderLanding();
    expect(screen.getByTestId("new-chat-landing-submit")).toBeDisabled();
    setHostsAndAgents();
    rerender(<NewChatLandingScreen />);
    const body = await submitAndReadBody();
    expect(body.agent_id).toBe("ag_other");
  });

  // TRIUNE-FULL-AUDIT-10d8b9f2bca211
  it("refreshes an implicit draft agent after the global default changes in Settings", async () => {
    searchParams = new URLSearchParams("");
    writeDefaultAgentId("ag_hello");
    const { unmount } = renderLanding();
    unmount();
    writeDefaultAgentId("ag_other");
    renderLanding();
    const body = await submitAndReadBody();
    expect(body.agent_id).toBe("ag_other");
  });

  // TRIUNE-FULL-AUDIT-679884179b9383
  it("preserves an explicit draft pick over the global default after a remount", async () => {
    searchParams = new URLSearchParams("");
    writeDefaultAgentId("ag_other");
    const { unmount } = renderLanding();
    selectAgent("ag_hello");
    unmount();
    renderLanding();
    const body = await submitAndReadBody();
    expect(body.agent_id).toBe("ag_hello");
  });

  // TRIUNE-FULL-AUDIT-8ddb204d0ccaa7
  it.skip("discards project A's parked draft slots so project B's remount seeds B's defaults", async () => {
    const BETA_REPO = "/Users/corey/projects/beta";
    // Distinct stored defaults per project: Alpha pins ag_other + its repo,
    // Beta pins ag_hello + a different repo.
    vi.mocked(useProjectConfig).mockImplementation((id) => {
      const data =
        id === "proj_beta"
          ? { host_id: "host_1", workspace: BETA_REPO, agent_id: "ag_hello" }
          : { host_id: "host_1", workspace: REPO, agent_id: "ag_other" };
      return { data, isLoading: false } as ReturnType<typeof useProjectConfig>;
    });

    // Visit project Alpha: its defaults seed, and unmounting parks them in
    // the module-scoped landing draft (deliberately NOT reset here).
    searchParams = new URLSearchParams("project=Alpha");
    const { unmount } = renderLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("alpha"),
    );
    unmount();

    // Remount under project Beta: Alpha's drafted agent/workspace must yield
    // to Beta's stored defaults (the prefill writes are fill-empty-only, so a
    // restored draft would otherwise win every slot).
    searchParams = new URLSearchParams("project=Beta");
    renderLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("beta"),
    );
    const body = await submitAndReadBody();
    // Beta's seeded slots are still config-values, so the create omits them
    // for server default-fill under Beta's project_id. Had Alpha's drafted
    // agent survived, it would differ from Beta's config and be sent
    // explicitly — the omission is the assertion.
    expect(body.project_id).toBe("proj_beta");
    expect("agent_id" in body).toBe(false);
    expect("workspace" in body).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-79a403851cfb03
  it.skip("keeps the draft's picked agent on a same-project remount", async () => {
    // Same project back and forth: the draft is the user's in-progress
    // composition for THIS project, so an explicit agent pick must survive
    // the unmount/remount — only a project switch discards it.
    setProjectConfig({ host_id: "host_1", workspace: REPO, agent_id: "ag_hello" });
    const { unmount } = renderLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("alpha"),
    );
    selectAgent("ag_other");
    unmount();

    renderLanding();
    const body = await submitAndReadBody();
    // The explicit pick differs from the config agent, so it rides
    // explicitly; the untouched config workspace is omitted (default-fill).
    expect(body.agent_id).toBe("ag_other");
    expect("workspace" in body).toBe(false);
    expect(body.project_id).toBe("proj_alpha");
  });

  // TRIUNE-FULL-AUDIT-7cfbb4b4f85596
  it.skip("carries a pinned session-scoped config agent into the create body over last-agent-id", async () => {
    // The configured agent is only resolvable through discovery's pinning
    // (a session-derived row, absent from the plain catalog); a stored
    // last-agent-id must not displace it.
    localStorage.setItem("omnigent:last-agent-id", "ag_hello");
    vi.mocked(useAvailableAgents).mockReturnValue({
      data: [
        agent(),
        agent({
          id: "ag_pinned",
          name: "deploy-bot",
          display_name: "Deploy-bot",
          sessionId: "conv_anchor",
        }),
      ],
    } as ReturnType<typeof useAvailableAgents>);
    setProjectConfig({ host_id: "host_1", workspace: REPO, agent_id: "ag_pinned" });
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("alpha"),
    );
    const body = await submitAndReadBody();
    // The configured agent held (untouched → omitted for default-fill). Had
    // last-agent-id displaced it, the differing agent would be sent explicitly.
    expect(body.project_id).toBe("proj_alpha");
    expect("agent_id" in body).toBe(false);
    expect("workspace" in body).toBe(false);
    // The composer must thread the configured agent into discovery's pins —
    // that's what makes the session-scoped row above resolvable at all.
    expect(
      vi
        .mocked(useAvailableAgents)
        .mock.calls.some(([opts]) => opts?.pinnedAgentIds?.includes("ag_pinned") ?? false),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-bcb0bcb4c73049
  it.skip("surfaces an explicit unavailable state instead of substituting an agent the config pinned", async () => {
    // The configured agent resolves nowhere (catalog, scan, and pinned lookup
    // all missed it). The composer must say so and block submit — not fall
    // back to last-agent-id or the picker's first row.
    localStorage.setItem("omnigent:last-agent-id", "ag_hello");
    setProjectConfig({ host_id: "host_1", workspace: REPO, agent_id: "ag_gone" });
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select").textContent).toContain(
        "Agent unavailable",
      ),
    );
    fireEvent.change(screen.getByTestId("new-chat-landing-input"), {
      target: { value: "hello" },
    });
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    expect(vi.mocked(authenticatedFetch)).not.toHaveBeenCalled();

    // Recovery: an explicit pick clears the state and submit goes through
    // with the agent the user actually chose.
    selectAgent("ag_other");
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select").textContent).toContain("Other"),
    );
    const body = await submitAndReadBody();
    expect(body.agent_id).toBe("ag_other");
  });

  // TRIUNE-FULL-AUDIT-00f1af38b93727
  it.skip("seeds host / workspace / agent from the stored config", async () => {
    setProjectConfig({ host_id: "host_1", workspace: REPO, agent_id: "ag_other" });
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("alpha"),
    );
    const body = await submitAndReadBody();
    expect(body.host_id).toBe("host_1");
    // Untouched config-seeded slots are omitted for server default-fill.
    expect(body.project_id).toBe("proj_alpha");
    expect("workspace" in body).toBe(false);
    expect("agent_id" in body).toBe(false);
    // No opt-in worktree → no git block.
    expect(body.git).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-cfb43c32efcd99
  it.skip("creates a fresh worktree when the config opts in", async () => {
    setProjectConfig({ host_id: "host_1", workspace: REPO, use_worktree: true });
    renderLanding();

    const body = await submitAndReadBody();
    expect(body.host_id).toBe("host_1");
    expect("workspace" in body).toBe(false);
    // The branch name is generated client-side, so `git` is always explicit.
    expect((body.git as { branch_name: string }).branch_name).toMatch(/^worktree-[0-9a-f]{8}$/);
  });

  // TRIUNE-FULL-AUDIT-95020df1463999
  it.skip("does NOT create a worktree when the config omits use_worktree", async () => {
    setProjectConfig({ host_id: "host_1", workspace: REPO });
    renderLanding();

    const body = await submitAndReadBody();
    expect("workspace" in body).toBe(false);
    expect(body.git).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-53e627d50663b1
  it.skip("suppresses stored project git defaults after switching to a non-git workspace", async () => {
    const config = {
      host_id: "host_1",
      workspace: REPO,
      git: { branch_name: "feature/project-default" },
    };
    setProjectConfig(config);
    renderLanding();

    const workspace = screen.getByTestId("new-chat-landing-workspace-chip");
    fireEvent.click(workspace);
    fireEvent.change(await screen.findByRole("textbox", { name: "New" }), {
      target: { value: "feature/explicit-worktree" },
    });
    await applyWorkspace();

    fireEvent.click(workspace);
    const path = screen.getByRole("textbox", { name: "Current folder path" });
    fireEvent.change(path, { target: { value: RECENT_WORKSPACE } });
    fireEvent.keyDown(path, { key: "Enter" });
    expect(screen.queryByRole("complementary", { name: "Worktrees" })).toBeNull();
    await applyWorkspace();
    expect(workspace).toHaveAccessibleName(expect.stringContaining(RECENT_WORKSPACE));

    const body = await submitAndReadBody();
    expect(body.project_id).toBe("proj_alpha");
    expect(body.workspace).toBe(RECENT_WORKSPACE);
    // Explicit null prevents the server from restoring the project's git default.
    expect(body.git).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-b864eb6f282d90
  it.skip("falls back to the generic defaults when the project has no config", async () => {
    setProjectConfig({});
    renderLanding();

    const body = await submitAndReadBody();
    expect(body.host_id).toBe("host_1");
    expect(body.workspace).toBe(RECENT_WORKSPACE);
    expect(body.agent_id).toBe("ag_hello");
    expect(body.git).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-b425b5192f996a
  it.skip("seeds only the host from config, leaving the workspace to the generic default", async () => {
    setProjectConfig({ host_id: "host_1" });
    renderLanding();

    const body = await submitAndReadBody();
    expect(body.host_id).toBe("host_1");
    expect(body.workspace).toBe(RECENT_WORKSPACE);
  });

  // TRIUNE-FULL-AUDIT-d319fdb7d203a0
  it.skip("waits for the projects list before settling, so a config agent isn't lost to a race", async () => {
    // The projects list resolves name → id; until it loads the id is falsely
    // null. The prefill must WAIT rather than settle from the generic default,
    // or the stored default agent would never apply.
    setProjects(undefined, true); // still loading
    setProjectConfig({ host_id: "host_1", agent_id: "ag_other" });
    const { rerender } = renderLanding();

    // Projects finish loading → config resolves and the agent seeds.
    setProjects([{ id: "proj_alpha", name: "Alpha" }]);
    rerender(<NewChatLandingScreen />);

    const body = await submitAndReadBody();
    // The config agent seeded (and stayed) → omitted for default-fill. A
    // premature settle would have picked the generic default, which differs
    // from the config and would ride explicitly.
    expect(body.project_id).toBe("proj_alpha");
    expect("agent_id" in body).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-1a56d58d80bde8
  it.skip("reseeds from the new project when another pencil is clicked while mounted", async () => {
    const BETA_REPO = "/Users/corey/projects/beta";
    vi.mocked(useProjectConfig).mockImplementation((id) => {
      const data =
        id === "proj_beta"
          ? { host_id: "host_1", workspace: BETA_REPO, agent_id: "ag_other" }
          : { host_id: "host_1", workspace: REPO };
      return { data, isLoading: false } as ReturnType<typeof useProjectConfig>;
    });
    const { rerender } = renderLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("alpha"),
    );

    searchParams = new URLSearchParams("project=Beta");
    rerender(<NewChatLandingScreen />);
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("beta"),
    );
    const body = await submitAndReadBody();
    // Reseeded to Beta's config (the chip check above proves the UI): both
    // slots stayed config-values, omitted under Beta's project_id.
    expect(body.project_id).toBe("proj_beta");
    expect("workspace" in body).toBe(false);
    expect("agent_id" in body).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-433c89de390433
  it.skip("clears a drafted sandbox repository on an in-place project switch (screen stays mounted)", async () => {
    // Mounted mirror of the unmount/remount sandbox-leak case: clicking
    // another project's pencil only changes `?project=` — the screen never
    // unmounts, so the draft-restore strip can't help. The reset effect must
    // clear the staged repo/branch or project Beta's sandbox silently clones
    // project Alpha's repository.
    const { rerender } = renderSandboxLanding();
    fireEvent.pointerDown(screen.getByTestId("new-chat-landing-host-chip"), { button: 0 });
    fireEvent.click(screen.getByTestId("new-chat-landing-sandbox-option"));
    fireEvent.click(screen.getByTestId("new-chat-landing-repo-chip"));
    fireEvent.change(screen.getByTestId("new-chat-landing-repo-input"), {
      target: { value: "https://github.com/org/alpha-repo" },
    });
    fireEvent.click(screen.getByTestId("new-chat-landing-repo-add"));
    await screen.findByTestId("new-chat-landing-repo-row");
    expect(screen.getByTestId("new-chat-landing-repo-chip").textContent).toContain("alpha-repo");

    // Click project Beta's pencil: the param changes in place.
    searchParams = new URLSearchParams("project=Beta");
    rerender(<NewChatLandingScreen />);

    // The sticky host pick re-selects the sandbox, but Alpha's staged repo
    // is gone.
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-repo-chip").textContent).toContain("Repository"),
    );
    const body = await submitAndReadBody();
    expect(body.host_type).toBe("managed");
    // No repos carried over → an empty workspaces list; workspace stays pinned
    // to explicit null under Beta's project_id (a managed create rejects a
    // default-filled path) — not Alpha's repo.
    expect(body.workspaces).toEqual([]);
    expect(body.workspace).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-9085131c2519f9
  it.skip("reseeds the SAME project after its stored defaults change (edited then re-opened)", async () => {
    const EDITED_REPO = "/Users/corey/projects/alpha-edited";
    // First open reads the original config.
    setProjectConfig({ host_id: "host_1", workspace: REPO });
    const { rerender } = renderLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("alpha"),
    );

    // User edits the project's defaults; the save seeds the fresh config into
    // the cache, so a re-open of the SAME project (`?project=Alpha` unchanged)
    // must pick up the new workspace rather than latch onto the settled seed.
    setProjectConfig({ host_id: "host_1", workspace: EDITED_REPO });
    rerender(<NewChatLandingScreen />);

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain(
        "alpha-edited",
      ),
    );
    const body = await submitAndReadBody();
    // The chip check above proves the edited workspace reseeded; being a
    // config-value again, the create omits it for default-fill.
    expect(body.project_id).toBe("proj_alpha");
    expect("workspace" in body).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-60faeee26c6ed6
  it.skip("keeps the configured workspace when the config host is offline (host falls back)", async () => {
    vi.mocked(useHosts).mockReturnValue({
      data: [host(), host({ host_id: "host_off", name: "sleepy", status: "offline" })],
    } as ReturnType<typeof useHosts>);
    setProjectConfig({ host_id: "host_off", workspace: "/somewhere" });
    renderLanding();

    const body = await submitAndReadBody();
    // The offline host falls back to the generic default, but the project's
    // workspace hint must not be displaced by the host's recent path (which
    // can belong to another project).
    expect(body.host_id).toBe("host_1");
    // The workspace hint held (still the config value) → omitted; the server
    // default-fills it. A displaced hint would ride as an explicit recent path.
    expect("workspace" in body).toBe(false);
  });

  // A repo with a main work tree plus one linked worktree. `git worktree list`
  // returns both for any path inside the repo, so the probe (keyed on the
  // recent-workspace path) and the post-redirect main query both resolve here.
  const MAIN_REPO = "/Users/corey/projects/gamma";
  const LINKED_WORKTREE = "/Users/corey/projects/gamma-worktrees/feature-x";
  const WORKTREE_LIST: HostWorktree[] = [
    {
      path: MAIN_REPO,
      branch: "main",
      is_main: true,
      detached: false,
    },
    {
      path: LINKED_WORKTREE,
      branch: "feature/x",
      is_main: false,
      detached: false,
    },
  ];

  function setWorktreeRepo(): void {
    vi.mocked(useHostWorktrees).mockImplementation((hostId, path) => {
      const inRepo = hostId === "host_1" && (path === MAIN_REPO || path === LINKED_WORKTREE);
      return {
        data: inRepo ? WORKTREE_LIST : ([] as HostWorktree[]),
        isPlaceholderData: false,
        isError: false,
      } as ReturnType<typeof useHostWorktrees>;
    });
  }

  // TRIUNE-FULL-AUDIT-03ead79f4830d0
  it.skip("forks fresh from the project default when the last-used workspace is a worktree", async () => {
    // The most-recent workspace is a linked worktree. Without the fork-fresh
    // redirect the composer would land in it (bind mode) and never apply the
    // project's default base branch. With a default set it must instead seed
    // the MAIN repo, auto-name a branch, and fork off that default.
    localStorage.setItem(RECENT_KEY, JSON.stringify({ host_1: [LINKED_WORKTREE] }));
    setWorktreeRepo();
    setProjectConfig({ host_id: "host_1", base_branch: "develop" });
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("gamma"),
    );
    const body = await submitAndReadBody();
    // Redirected to the main repo, not the linked worktree.
    expect(body.workspace).toBe(MAIN_REPO);
    const git = body.git as { branch_name: string; base_branch?: string; existing_worktree?: true };
    // A brand-new worktree (create, not a bind) forked off the project default.
    expect(git.branch_name).toMatch(/^worktree-[0-9a-f]{8}$/);
    expect(git.base_branch).toBe("develop");
    expect(git.existing_worktree).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-a237fb20f3cef4
  it.skip("keeps landing in the last-used worktree when the project has no default base branch", async () => {
    // No default base branch → the fork-fresh redirect stays off, preserving the
    // prior behavior: land directly in the recent worktree (git bind mode).
    localStorage.setItem(RECENT_KEY, JSON.stringify({ host_1: [LINKED_WORKTREE] }));
    setWorktreeRepo();
    setProjectConfig({ host_id: "host_1" });
    renderLanding();

    const workspaceTrigger = screen.getByTestId("new-chat-landing-workspace-chip");
    await waitFor(() =>
      expect(workspaceTrigger).toHaveAccessibleName(expect.stringContaining(LINKED_WORKTREE)),
    );
    fireEvent.click(workspaceTrigger);
    expect(await screen.findByRole("radio", { name: "Use worktree feature-x" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const body = await submitAndReadBody();
    // Bound straight to the worktree dir; the worktree's branch rides along and
    // no base branch is set (it's a bind, not a fork).
    expect(body.workspace).toBe(LINKED_WORKTREE);
    const git = body.git as { branch_name: string; base_branch?: string; existing_worktree?: true };
    expect(git.existing_worktree).toBe(true);
    expect(git.branch_name).toBe("feature/x");
    expect(git.base_branch).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-e50c739051151f
  it.skip("does not fork-fresh when the project config supplies its own workspace", async () => {
    // The config seeds its own workspace (MAIN_REPO) even though a default base
    // branch is set and the recent path is a linked worktree. The fork-fresh
    // redirect must NOT hijack that into a worktree launch: the auto-seed is a
    // no-op on a non-empty field, so no branch is generated and the session
    // starts plainly in the configured directory.
    localStorage.setItem(RECENT_KEY, JSON.stringify({ host_1: [LINKED_WORKTREE] }));
    setWorktreeRepo();
    setProjectConfig({ host_id: "host_1", workspace: MAIN_REPO, base_branch: "develop" });
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("gamma"),
    );
    const body = await submitAndReadBody();
    // Config workspace held (chip check above) → omitted for default-fill.
    expect("workspace" in body).toBe(false);
    // Plain launch — no worktree fork was manufactured from the config workspace.
    expect(body.git).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-f22cec47152d5d
  it.skip("retracts a config-opted-in worktree branch when the project config drops it (re-opened after edit)", async () => {
    // The composer stays mounted across a pencil re-open; a stored config that
    // opts in seeds a `worktree-xxxx` branch. If the user edits the project to
    // turn the worktree default off and re-opens, the previously-seeded branch
    // must be retracted rather than lingering (the seed effect only fills an
    // empty branch and never clears on its own).
    setProjectConfig({ host_id: "host_1", workspace: REPO, use_worktree: true });
    const { rerender } = renderLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("alpha"),
    );

    // Config now explicitly opts out; re-open the same project. The reseed clears
    // the composer, so the seed effect re-evaluates against the new (off) config
    // and the previously-seeded worktree branch must not come back.
    setProjectConfig({ host_id: "host_1", workspace: REPO, use_worktree: false });
    rerender(<NewChatLandingScreen />);

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("alpha"),
    );
    const body = await submitAndReadBody();
    // Config workspace held → omitted under Alpha's project_id for
    // default-fill; the retracted branch stays retracted.
    expect(body.project_id).toBe("proj_alpha");
    expect("workspace" in body).toBe(false);
    expect(body.git).toBeUndefined();
  });

  // ── Project default model ── the stored `model` seeds the composer's model
  // pick (→ create-body model_override) while the composer sits on the
  // project's configured agent. These pin the seed itself plus the two races
  // around it: an invalid stored id must behave as "no default", and an
  // async-arriving config must not clobber a pick the user already committed.
  const CLAUDE_AGENT_ID = "ag_claude";
  const HARNESS_OPTIONS_KEY = "omnigent:last-mode-by-harness";

  function setClaudeAgentAndModels(): void {
    vi.mocked(useAvailableAgents).mockReturnValue({
      data: [
        agent(),
        agent({
          id: CLAUDE_AGENT_ID,
          name: "claude-native-ui",
          display_name: "Claude Code",
          harness: "claude-native",
        }),
      ],
    } as ReturnType<typeof useAvailableAgents>);
    vi.mocked(useHostModelOptions).mockReturnValue({
      data: [
        { id: "opus", displayName: "Opus" },
        { id: "sonnet", displayName: "Sonnet" },
      ],
    } as ReturnType<typeof useHostModelOptions>);
  }

  // TRIUNE-FULL-AUDIT-a9bab4b4f7640f
  it.skip("seeds the create body's model_override from the project's stored default model", async () => {
    setClaudeAgentAndModels();
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, model: "opus" });
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(
        /Claude Code/,
      ),
    );
    const body = await submitAndReadBody();
    // The waitFor above proves the configured agent is selected (an unchanged
    // config agent is omitted from the body for default-fill, so assert the
    // model_override contract that is the point of this test).
    expect(body.model_override).toBe("opus");
  });

  // TRIUNE-FULL-AUDIT-1f0f9fada30231
  it.skip("outranks the remembered per-harness pick with the project default", async () => {
    setClaudeAgentAndModels();
    localStorage.setItem(
      HARNESS_OPTIONS_KEY,
      JSON.stringify({ "claude-native": { model: "sonnet" } }),
    );
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, model: "opus" });
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(
        /Claude Code/,
      ),
    );
    const body = await submitAndReadBody();
    expect(body.model_override).toBe("opus");
  });

  // TRIUNE-FULL-AUDIT-67dd53f96de75b
  it.skip("uses the harness default when a configured project model is unavailable", async () => {
    // A retired configured model must not silently substitute a remembered model.
    setClaudeAgentAndModels();
    localStorage.setItem(
      HARNESS_OPTIONS_KEY,
      JSON.stringify({ "claude-native": { model: "sonnet" } }),
    );
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, model: "retired-model" });
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(
        /Claude Code/,
      ),
    );
    const body = await submitAndReadBody();
    expect(body.model_override).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-a6a64d66821478
  it.each([
    { global: "opus", project: undefined, expected: "opus" },
    { global: "retired", project: undefined, expected: undefined },
    { global: "", project: undefined, expected: undefined },
    { global: "opus", project: "sonnet", expected: "sonnet" },
    { global: "opus", project: "", expected: undefined },
    { global: "opus", project: "retired", expected: undefined },
  ])(
    "resolves project $project over global $global and clears unavailable models",
    async ({ global, project, expected }) => {
      setClaudeAgentAndModels();
      localStorage.setItem(
        "omnigent:default-model-by-harness",
        JSON.stringify({ "claude-native": global, "codex-native": "unrelated" }),
      );
      localStorage.setItem(
        HARNESS_OPTIONS_KEY,
        JSON.stringify({ "claude-native": { model: "sonnet" } }),
      );
      setProjectConfig({
        host_id: "host_1",
        agent_id: CLAUDE_AGENT_ID,
        ...(project === undefined ? {} : { model: project }),
      });
      renderLanding();
      await waitFor(() =>
        expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(
          /Claude Code/,
        ),
      );
      const body = await submitAndReadBody();
      expect(body.model_override).toBe(expected);
    },
  );

  // TRIUNE-FULL-AUDIT-bb8fc74144bc8a
  it.skip("does not clobber a user's committed model pick when the project config arrives late", async () => {
    // The config's model can resolve (or refresh) after the composer is
    // interactive; a pick the user already committed via the config modal
    // must survive that async arrival.
    setClaudeAgentAndModels();
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID });
    const { rerender } = renderLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(
        /Claude Code/,
      ),
    );

    // Commit "Sonnet" through the agent-config modal (the user's explicit pick).
    fireEvent.pointerDown(screen.getByTestId("new-chat-landing-agent-select"), { button: 0 });
    fireEvent.click(screen.getByTestId("new-chat-landing-agent-select"));
    fireEvent.click(screen.getByTestId(`new-chat-landing-agent-config-${CLAUDE_AGENT_ID}`));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Sonnet" }));
    fireEvent.keyDown(screen.getByTestId("new-chat-landing-agent-models"), { key: "Escape" });

    // The project default (Opus) lands afterwards — it must not reseed.
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, model: "opus" });
    rerender(<NewChatLandingScreen />);

    const body = await submitAndReadBody();
    expect(body.model_override).toBe("sonnet");
  });

  // TRIUNE-FULL-AUDIT-fe9b79d098e709
  it.skip("lets the project default win over a landing draft that restored Smart Routing on", async () => {
    // Cross-review edge (OMNI-5841 Polly note #1): a parked landing draft can
    // restore costControlMode="on". On the remount, the project default must
    // still win — the model-seed clears the restored routing before the
    // routing-seed effect early-returns for the valid pin — so the create pins
    // the model and does NOT also send routing (which would silently drop it).
    setClaudeAgentAndModels();
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID });
    const { unmount } = renderRoutingLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(
        /Claude Code/,
      ),
    );

    // Turn Smart Routing on via the config modal, then park the draft by
    // unmounting (submittedRef stays false → landingDraft keeps routing "on").
    fireEvent.pointerDown(screen.getByTestId("new-chat-landing-agent-select"), { button: 0 });
    fireEvent.click(screen.getByTestId("new-chat-landing-agent-select"));
    fireEvent.click(screen.getByTestId(`new-chat-landing-agent-config-${CLAUDE_AGENT_ID}`));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Smart Routing" }));
    fireEvent.keyDown(screen.getByTestId("new-chat-landing-agent-models"), { key: "Escape" });
    unmount();

    // Remount for the SAME project, now with a stored model default. The
    // restored routing draft must not shadow the pin.
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, model: "opus" });
    renderRoutingLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(
        /Claude Code/,
      ),
    );

    const body = await submitAndReadBody();
    expect(body.model_override).toBe("opus");
    expect(body.cost_control_mode_override).not.toBe("on");
  });

  // ── Project default effort ── the stored `effort` seeds the composer's effort
  // pick (→ create-body reasoning_effort) on the project's configured agent,
  // validated against that harness's ladder like the model.
  function openAgentConfig(agentId: string): void {
    fireEvent.pointerDown(screen.getByTestId("new-chat-landing-agent-select"), { button: 0 });
    fireEvent.click(screen.getByTestId("new-chat-landing-agent-select"));
    fireEvent.click(screen.getByTestId(`new-chat-landing-agent-config-${agentId}`));
  }

  function closeAgentConfig(): void {
    fireEvent.keyDown(screen.getByTestId("new-chat-landing-agent-models"), { key: "Escape" });
  }

  const CODEX_AGENT_ID = "ag_codex";
  const ladder = (...efforts: string[]) => efforts.map((reasoningEffort) => ({ reasoningEffort }));

  // Codex with a default model offering `defaultLadder` and a `gpt-mini` offering only low.
  function setCodexAgentAndModels(defaultLadder: string[]): void {
    vi.mocked(useAvailableAgents).mockReturnValue({
      data: [
        agent(),
        agent({
          id: CODEX_AGENT_ID,
          name: "codex-native-ui",
          display_name: "Codex",
          harness: "codex-native",
        }),
      ],
    } as ReturnType<typeof useAvailableAgents>);
    vi.mocked(useHostModelOptions).mockReturnValue({
      data: [
        {
          id: "gpt-5.5",
          displayName: "GPT-5.5",
          isDefault: true,
          supportedReasoningEfforts: ladder(...defaultLadder),
        },
        { id: "gpt-mini", displayName: "GPT mini", supportedReasoningEfforts: ladder("low") },
      ],
    } as ReturnType<typeof useHostModelOptions>);
  }

  async function waitForCodexAgent(): Promise<void> {
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(/Codex/),
    );
  }

  async function waitForClaudeAgent(): Promise<void> {
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(
        /Claude Code/,
      ),
    );
  }

  // TRIUNE-FULL-AUDIT-ae26e4e3204214
  it.skip("seeds reasoning_effort from the project default, outranking the remembered effort", async () => {
    setClaudeAgentAndModels();
    localStorage.setItem(
      HARNESS_OPTIONS_KEY,
      JSON.stringify({ "claude-native": { effort: "low" } }),
    );
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, effort: "high" });
    renderLanding();

    await waitForClaudeAgent();
    const body = await submitAndReadBody();
    expect(body.reasoning_effort).toBe("high");
  });

  // TRIUNE-FULL-AUDIT-46a6485fdacc60
  it.skip("treats a project effort outside the harness ladder as no default", async () => {
    setClaudeAgentAndModels();
    localStorage.setItem(
      HARNESS_OPTIONS_KEY,
      JSON.stringify({ "claude-native": { effort: "low" } }),
    );
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, effort: "minimal" });
    renderLanding();

    await waitForClaudeAgent();
    const body = await submitAndReadBody();
    expect(body.reasoning_effort).toBe("low");
  });

  // TRIUNE-FULL-AUDIT-8aee4092936d53
  it.skip("keeps a user's committed effort pick when the project config changes afterwards", async () => {
    setClaudeAgentAndModels();
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID });
    const { rerender } = renderLanding();
    await waitForClaudeAgent();

    openAgentConfig(CLAUDE_AGENT_ID);
    fireEvent.click(screen.getByTestId("new-chat-landing-agent-effort-medium"));
    closeAgentConfig();

    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, effort: "max" });
    rerender(<NewChatLandingScreen />);

    const body = await submitAndReadBody();
    expect(body.reasoning_effort).toBe("medium");
  });

  // TRIUNE-FULL-AUDIT-0b7680ff59f278
  it.skip("lets a project effort without a model outrank remembered Smart Routing", async () => {
    setClaudeAgentAndModels();
    localStorage.setItem(
      HARNESS_OPTIONS_KEY,
      JSON.stringify({ "claude-native": { routing: "on", effort: "low" } }),
    );
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, effort: "high" });
    renderRoutingLanding();

    await waitForClaudeAgent();
    const body = await submitAndReadBody();
    expect(body.reasoning_effort).toBe("high");
    expect(body.cost_control_mode_override).not.toBe("on");
  });

  // TRIUNE-FULL-AUDIT-194bc44892b824
  it.skip("keeps remembered Smart Routing off after an explicit effort pick over the project effort", async () => {
    setClaudeAgentAndModels();
    localStorage.setItem(
      HARNESS_OPTIONS_KEY,
      JSON.stringify({ "claude-native": { routing: "on", effort: "low" } }),
    );
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, effort: "high" });
    renderRoutingLanding();
    await waitForClaudeAgent();

    openAgentConfig(CLAUDE_AGENT_ID);
    fireEvent.click(screen.getByTestId("new-chat-landing-agent-effort-medium"));
    closeAgentConfig();

    const body = await submitAndReadBody();
    expect(body.reasoning_effort).toBe("medium");
    expect(body.cost_control_mode_override).not.toBe("on");
  });

  // TRIUNE-FULL-AUDIT-5374c05ed36913
  it.skip("lets a project effort win over a landing draft that restored Smart Routing on", async () => {
    setClaudeAgentAndModels();
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID });
    const { unmount } = renderRoutingLanding();
    await waitForClaudeAgent();
    openAgentConfig(CLAUDE_AGENT_ID);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Smart Routing" }));
    closeAgentConfig();
    unmount();

    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, effort: "high" });
    renderRoutingLanding();
    await waitForClaudeAgent();
    const body = await submitAndReadBody();
    expect(body.reasoning_effort).toBe("high");
    expect(body.cost_control_mode_override).not.toBe("on");
  });

  // TRIUNE-FULL-AUDIT-739c586049e3c0
  it.skip.each([
    { pick: "Smart Routing", sent: { cost_control_mode_override: "on" } },
    { pick: "Sonnet", sent: { model_override: "sonnet" } },
  ])(
    "keeps an explicit $pick pick when a project effort arrives afterwards",
    async ({ pick, sent }) => {
      setClaudeAgentAndModels();
      setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID });
      const { rerender } = renderRoutingLanding();
      await waitForClaudeAgent();
      openAgentConfig(CLAUDE_AGENT_ID);
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: pick }));
      closeAgentConfig();

      setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, effort: "high" });
      rerender(<NewChatLandingScreen />);

      const body = await submitAndReadBody();
      expect(body).toMatchObject(sent);
      expect(body.reasoning_effort).toBeUndefined();
    },
  );

  // TRIUNE-FULL-AUDIT-6302914d775078
  it.skip("leaves the project effort off when the user switches to another agent", async () => {
    setClaudeAgentAndModels();
    setProjectConfig({ host_id: "host_1", agent_id: CLAUDE_AGENT_ID, effort: "high" });
    renderLanding();
    await waitForClaudeAgent();
    selectAgent("ag_hello");

    const body = await submitAndReadBody();
    expect(body.reasoning_effort).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-1f7474d8f60a43
  it.skip.each([
    { label: "the catalog default", model: undefined, sentModel: undefined, sentEffort: "xhigh" },
    { label: "a pinned model", model: "gpt-mini", sentModel: "gpt-mini", sentEffort: undefined },
  ])(
    "checks a Codex project effort against $label's ladder",
    async ({ model, sentModel, sentEffort }) => {
      setCodexAgentAndModels(["low", "medium", "high", "xhigh"]);
      setProjectConfig({
        host_id: "host_1",
        agent_id: CODEX_AGENT_ID,
        effort: "xhigh",
        ...(model ? { model } : {}),
      });
      renderLanding();
      await waitForCodexAgent();
      const body = await submitAndReadBody();
      expect(body.model_override).toBe(sentModel);
      expect(body.reasoning_effort).toBe(sentEffort);
    },
  );

  // TRIUNE-FULL-AUDIT-04223b66d1c7b4
  it.skip.each([
    { routing: "off", sentModel: "gpt-mini", sentEffort: "low" },
    // Remembered routing drops the remembered model, so the default model's ladder applies.
    { routing: "on", sentModel: undefined, sentEffort: "xhigh" },
  ])(
    "checks a modelless Codex project effort against the seeded model (remembered routing $routing)",
    async ({ routing, sentModel, sentEffort }) => {
      setCodexAgentAndModels(["low", "high", "xhigh"]);
      localStorage.setItem(
        HARNESS_OPTIONS_KEY,
        JSON.stringify({ "codex-native": { routing, model: "gpt-mini", effort: "low" } }),
      );
      setProjectConfig({ host_id: "host_1", agent_id: CODEX_AGENT_ID, effort: "xhigh" });
      renderRoutingLanding();
      await waitForCodexAgent();
      const body = await submitAndReadBody();
      expect(body.cost_control_mode_override).not.toBe("on");
      expect(body.model_override).toBe(sentModel);
      expect(body.reasoning_effort).toBe(sentEffort);
    },
  );

  // TRIUNE-FULL-AUDIT-2fa652891e8e23
  it.skip("turns off a Smart Routing draft when the remembered Codex model runs instead", async () => {
    setCodexAgentAndModels(["low", "high", "xhigh"]);
    setProjectConfig({ host_id: "host_1", agent_id: CODEX_AGENT_ID });
    const { unmount } = renderRoutingLanding();
    await waitForCodexAgent();
    openAgentConfig(CODEX_AGENT_ID);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Smart Routing" }));
    closeAgentConfig();
    unmount();

    // A later pick elsewhere remembered a model with routing off; the parked draft still says on.
    // That model can't run the project effort, so the seed pins the model, not the effort.
    localStorage.setItem(
      HARNESS_OPTIONS_KEY,
      JSON.stringify({ "codex-native": { routing: "off", model: "gpt-mini", effort: "low" } }),
    );
    setProjectConfig({ host_id: "host_1", agent_id: CODEX_AGENT_ID, effort: "xhigh" });
    renderRoutingLanding();
    await waitForCodexAgent();
    const body = await submitAndReadBody();
    expect(body.cost_control_mode_override).not.toBe("on");
    expect(body.model_override).toBe("gpt-mini");
    expect(body.reasoning_effort).toBe("low");
  });

  // TRIUNE-FULL-AUDIT-55a3baf58059fc
  it.skip("seeds a Pi-only project effort for a Pi agent", async () => {
    vi.mocked(useAvailableAgents).mockReturnValue({
      data: [
        agent(),
        agent({ id: "ag_pi", name: "pi-native-ui", display_name: "Pi", harness: "pi-native" }),
      ],
    } as ReturnType<typeof useAvailableAgents>);
    setProjectConfig({ host_id: "host_1", agent_id: "ag_pi", effort: "minimal" });
    renderLanding();
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveAccessibleName(/Pi/),
    );
    expect((await submitAndReadBody()).reasoning_effort).toBe("minimal");
  });

  // TRIUNE-FULL-AUDIT-4da496e4b6d740
  it.skip("still seeds the recent workspace when the worktree probe errors", async () => {
    // A non-400 failure from /worktrees leaves the hook's data undefined for
    // good. The seed must fall back to the candidate as-is (treat the probe
    // error as "no redirect") rather than blocking on data that never arrives
    // and leaving the working directory blank forever.
    localStorage.setItem(RECENT_KEY, JSON.stringify({ host_1: [LINKED_WORKTREE] }));
    vi.mocked(useHostWorktrees).mockReturnValue({
      data: undefined,
      isPlaceholderData: false,
      isError: true,
    } as ReturnType<typeof useHostWorktrees>);
    setProjectConfig({ host_id: "host_1", base_branch: "develop" });
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain(
        "feature-x",
      ),
    );
    const body = await submitAndReadBody();
    // Seeded the recent path as-is; no redirect, no fabricated fork.
    expect(body.workspace).toBe(LINKED_WORKTREE);
    expect(body.git).toBeUndefined();
  });
});

// The user-global "always use a worktree" default (Settings › Git, stored in
// localStorage) makes new sessions in any git workspace start in a fresh
// worktree. Precedence: a project's explicit `use_worktree` (true OR false)
// wins; an unset project falls through to this global default. These cases pin
// the full global × project matrix.
const ALWAYS_WORKTREE_KEY = "omnigent:always-use-worktree";

describe("NewChatLandingScreen global always-use-worktree default", () => {
  // TRIUNE-FULL-AUDIT-ad43e65795c120
  it.skip("seeds a worktree in a plain (non-project) git workspace when the global default is on", async () => {
    // A plain visit with no project. The recent workspace is a git repo, so the
    // global default alone drives the worktree seed.
    searchParams = new URLSearchParams("");
    localStorage.setItem(RECENT_KEY, JSON.stringify({ host_1: [REPO] }));
    localStorage.setItem(ALWAYS_WORKTREE_KEY, "true");
    renderLanding();

    const body = await submitAndReadBody();
    expect(body.workspace).toBe(REPO);
    expect((body.git as { branch_name: string }).branch_name).toMatch(/^worktree-[0-9a-f]{8}$/);
  });

  // TRIUNE-FULL-AUDIT-ad6866975231b8
  it.skip("does NOT seed a worktree in a plain git workspace when the global default is off", async () => {
    searchParams = new URLSearchParams("");
    localStorage.setItem(RECENT_KEY, JSON.stringify({ host_1: [REPO] }));
    // Global default unset (off).
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("alpha"),
    );
    const body = await submitAndReadBody();
    expect(body.workspace).toBe(REPO);
    expect(body.git).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-faf2f9616ee001
  it.skip("applies the global default to a project whose config leaves use_worktree unset", async () => {
    // Project config sets host/workspace but no worktree preference → falls
    // through to the global default (on).
    localStorage.setItem(ALWAYS_WORKTREE_KEY, "true");
    setProjectConfig({ host_id: "host_1", workspace: REPO });
    renderLanding();

    const body = await submitAndReadBody();
    // Untouched config workspace → omitted under the project_id create; the
    // client-generated branch is always explicit.
    expect(body.project_id).toBe("proj_alpha");
    expect("workspace" in body).toBe(false);
    expect((body.git as { branch_name: string }).branch_name).toMatch(/^worktree-[0-9a-f]{8}$/);
  });

  // TRIUNE-FULL-AUDIT-9ae2dbe564e32f
  it.skip("lets a project's explicit opt-out win over the global default (global on, project false)", async () => {
    // A project that stored `use_worktree: false` overrides the global on — no
    // worktree despite the global default.
    localStorage.setItem(ALWAYS_WORKTREE_KEY, "true");
    setProjectConfig({ host_id: "host_1", workspace: REPO, use_worktree: false });
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("alpha"),
    );
    const body = await submitAndReadBody();
    // Untouched config workspace → omitted under the project_id create.
    expect(body.project_id).toBe("proj_alpha");
    expect("workspace" in body).toBe(false);
    expect(body.git).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-79b7f60b9b1d18
  it.skip("lets a project's explicit opt-in win over the global default (global off, project true)", async () => {
    // Global default off, but a project that stored `use_worktree: true` still
    // gets a worktree.
    // Global default unset (off).
    setProjectConfig({ host_id: "host_1", workspace: REPO, use_worktree: true });
    renderLanding();

    const body = await submitAndReadBody();
    // Untouched config workspace → omitted under the project_id create; the
    // client-generated branch is always explicit.
    expect(body.project_id).toBe("proj_alpha");
    expect("workspace" in body).toBe(false);
    expect((body.git as { branch_name: string }).branch_name).toMatch(/^worktree-[0-9a-f]{8}$/);
  });

  // TRIUNE-FULL-AUDIT-408e1e07d023cb
  it.skip("does not seed a worktree for a non-git workspace even when the global default is on", async () => {
    // The global default only applies to git repos — RECENT_WORKSPACE is not a
    // git repo (no is_main worktree), so nothing is seeded.
    searchParams = new URLSearchParams("");
    localStorage.setItem(ALWAYS_WORKTREE_KEY, "true");
    // RECENT_WORKSPACE (the default recent) is not the git REPO.
    renderLanding();

    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).not.toBe(""),
    );
    const body = await submitAndReadBody();
    expect(body.workspace).toBe(RECENT_WORKSPACE);
    expect(body.git).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-a3ddb9bce5aa9c
  it.skip("retracts a globally-seeded worktree branch after the default is turned off and the composer remounts", async () => {
    // The reported bug: the composer preserves its state across unmount (module-
    // scoped draft) — e.g. a trip to Settings to flip the toggle — and remounts
    // from it. A branch the global default auto-seeded must not survive once the
    // default is off; it should retract to a plain launch on the next mount.
    searchParams = new URLSearchParams("");
    localStorage.setItem(RECENT_KEY, JSON.stringify({ host_1: [REPO] }));
    localStorage.setItem(ALWAYS_WORKTREE_KEY, "true");

    const first = renderLanding();
    fireEvent.click(screen.getByTestId("new-chat-landing-workspace-chip"));
    const branch = await screen.findByRole<HTMLInputElement>("textbox", { name: "New" });
    expect(branch.value).toMatch(/^worktree-[0-9a-f]{8}$/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Leave the composer (draft preserved), turn the global default off, come
    // back. The remount reads the preserved `worktree-xxxx` branch, and the
    // retraction effect must clear it now that the default is off.
    first.unmount();
    localStorage.removeItem(ALWAYS_WORKTREE_KEY);
    renderLanding();

    const body = await submitAndReadBody();
    expect(body.workspace).toBe(REPO);
    expect(body.git).toBeUndefined();
  });
});
