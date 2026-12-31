// Modified for Triune.

import type * as SandboxModelOptionsModule from "@/hooks/useSandboxModelOptions";
import { IDBFactory } from "fake-indexeddb";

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
import { webcrypto } from "node:crypto";
import type * as ExecutionDefaultsModule from "@/hooks/useExecutionDefaults";
import { useConversations as useTestConversations } from "@/hooks/useConversations";

const { defaults } = vi.hoisted(() => ({
  defaults: { new_chats: {}, agents: {} } as ExecutionDefaultsModule.ExecutionDefaults,
}));
vi.mock("@/hooks/useExecutionDefaults", async (original) => ({
  ...(await original<typeof ExecutionDefaultsModule>()),
  useExecutionDefaults: () => ({ data: defaults }),
}));

vi.mock("@/hooks/useSidebarData", () => ({ useLoadedConversations: () => useTestConversations() }));

vi.mock("@/hooks/useSkills", () => ({
  useSkills: ({ target, enabled }: { target: { agentId?: string } | null; enabled?: boolean }) => ({
    skills:
      useAvailableAgents().data?.find((candidate) => candidate.id === target?.agentId)?.skills ??
      [],
    skillsStatus: enabled === false || target === null ? "unavailable" : "ready",
    refetch: vi.fn(),
  }),
}));
import type * as UseConversationsModule from "@/hooks/useConversations";
import type * as HostWorktreesModule from "@/hooks/useHostWorktrees";
import type * as AgentLabelsModule from "@/lib/agentLabels";
import type { SessionListWireItem } from "@/lib/sessionListCache";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import { authenticatedFetch, getCurrentUserId, subscribeIdentity } from "@/lib/identity";
import { preferredHarnessAccountKey } from "@/lib/harnessAccountBinding";
import * as modelWorkspace from "@/lib/nativeWorkspace";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import { readQueuedMessages, writeQueuedMessages } from "@/lib/queuedMessagePersistence";
import {
  confirmLandingInput,
  getLandingDraftStore,
  readLandingFiles,
  savedLandingSends,
} from "./landingDrafts";
import { conversationRegistry } from "@/store/conversationRegistry";
import { reloadAfterChunkError } from "@/lib/chunkLoadRecovery";
import { authorizeRegistryService, registryRequest } from "@/lib/mcpRegistry";

vi.mock("@/lib/mcpRegistry", () => ({
  authorizeRegistryService: vi.fn(),
  registryRequest: vi.fn(),
}));
import { composerContextToLabels } from "@/lib/composerContextAdapters";
import { clearOptimisticTitles, getOptimisticTitle } from "@/lib/optimisticTitles";
import { clearSessionDrafts, setSessionDraft } from "@/lib/sessionDrafts";
import type { Host } from "@/hooks/useHosts";
import { useHostModelOptions, useHosts } from "@/hooks/useHosts";
import type { AvailableAgent } from "@/hooks/useAvailableAgents";
import { useAvailableAgents } from "@/hooks/useAvailableAgents";
import {
  NewChatLandingScreen,
  resetLandingDraft,
  sanitizeInitialPrompt,
  type EmbeddedNewChat,
} from "./NewChatDialog";
import { readLastAgentId, writeLastAgentId } from "@/lib/agentPreferences";
import { writeDefaultBaseBranch } from "@/lib/baseBranchPreferences";
import { writeDefaultAgentId } from "@/lib/defaultAgentPreferences";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import type { ServerInfo } from "@/lib/capabilities";
import { TooltipProvider } from "@/components/ui/tooltip";

// The landing screen drives the real Web-start flow end to end: the host and
// first agent auto-select, the working directory seeds from the host's most-
// recent path, the composer message is the first prompt, and hitting send
// POSTs /v1/sessions then navigates. The branches under test are the request
// body the screen builds (host_id + workspace + agent_id), the terminal-
// wrapper labels for the claude-native agent, the permission-mode
// terminal_launch_args, the git worktree fields, and the sanitized prompt
// handoff. The host list, agent catalog, conflict hooks, navigation and HTTP
// layers are stubbed so the test isolates that wiring.
const navigateMock = vi.fn();
const setPendingInitialPromptMock = vi.fn();
const beginLocalConversationMock = vi.fn();
const hasPendingLocalMessageMock = vi.fn();
const hydrateLocalConversationMock = vi.fn();
const removeLocalConversationMock = vi.fn();
let searchParams = new URLSearchParams();
let projects: { id: string | null; name: string }[] = [];

const RECENT_KEY = "triune:recent-workspaces";
// Prompt history is scoped per conversation; the landing composer writes under
// the newly created session id (``conv_new`` in these tests), so the recall
// stack lives at the prefixed key, not the bare one.
const PROMPT_HISTORY_KEY = "triune:prompt-history:conv_new";
// The seeded working directory (from the host's persisted recent) that the
// create body must carry through.
const SEEDED_WORKSPACE = "/Users/corey/universe/src/foo";

// The landing screen navigates via the embed-aware routing abstraction
// (`@/lib/routing`), not react-router directly — mock that so the create
// flow's navigate() lands on our spy regardless of router/provider setup.
vi.mock("@/lib/routing", () => ({
  useLocation: () => ({ hash: "", state: null }),
  useNavigate: () => navigateMock,
  useSearchParams: () => [searchParams, vi.fn()],
}));

// The screen hands the first message to ChatPage through the chatStore
// (keyed by conversation id), not router state — assert on that call.
vi.mock("@/store/chatStore", () => ({
  beginLocalConversation: (...args: unknown[]) => beginLocalConversationMock(...args),
  hasPendingLocalMessage: (...args: unknown[]) => hasPendingLocalMessageMock(...args),
  hydrateLocalConversation: (...args: unknown[]) => hydrateLocalConversationMock(...args),
  removeLocalConversation: (...args: unknown[]) => removeLocalConversationMock(...args),
  setPendingInitialPrompt: (...args: unknown[]) => setPendingInitialPromptMock(...args),
}));

// The create races the POST against the updates stream's announcement of the
// new session row. Stub the stream so a test decides when (and with what row)
// that announcement lands, and can inspect the matcher the screen built to
// tell its own session apart from everything else the stream pushes.
const pushMatchers: ((item: SessionListWireItem) => boolean)[] = [];
let announcePushedSession: ((row: SessionListWireItem | null) => void) | null = null;
vi.mock("@/lib/sessionUpdatesSocket", () => ({
  nextPushedSession: (match: (item: SessionListWireItem) => boolean, signal: AbortSignal) => {
    pushMatchers.push(match);
    return new Promise<SessionListWireItem | null>((resolve) => {
      announcePushedSession = resolve;
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
  },
  // Inert transport for anything else in the tree that observes connectivity.
  sessionUpdatesSocket: {
    subscribeStatus: () => () => {},
    isConnected: () => true,
  },
}));

vi.mock("@/lib/identity", () => ({
  subscribeIdentity: vi.fn(() => () => {}),
  authenticatedFetch: vi.fn(),
  getCurrentUserId: vi.fn(() => null),
  resolveIdentity: vi.fn(async () => null),
}));
vi.mock("@/hooks/useHosts", () => ({
  useHosts: vi.fn(),
  useHostModelOptions: vi.fn(() => ({
    data: [
      { id: "opus", displayName: "Opus" },
      { id: "sonnet", displayName: "Sonnet" },
      { id: "haiku", displayName: "Haiku" },
    ],
  })),
  useInstallHarness: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  useRefreshHarnesses: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  useInstallingHarnesses: vi.fn(() => new Set<string>()),
}));
vi.mock("@/hooks/useAvailableAgents", () => ({
  useAvailableAgents: vi.fn(),
  prefetchAvailableAgentDetails: vi.fn(),
}));
// The home listing is only consulted when there's no recent; the recent is
// always set here, so keep this inert (returns no listing).
vi.mock("@/hooks/useHostFilesystem", () => ({
  useHostFilesystem: () => ({ data: undefined }),
  // WorkspacePicker reads this on mount when the file browser opens;
  // an idle mutation keeps it inert for these tests.
  useCreateHostDirectory: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useHostWorktrees", async (importOriginal) => ({
  ...(await importOriginal<typeof HostWorktreesModule>()),
  useHostWorktrees: (_hostId: string | null, path: string | null) => ({
    data:
      path === "/Users/corey/universe/src/foo"
        ? [
            {
              path,
              branch: "main",
              is_main: true,
              detached: false,
            },
          ]
        : path === null
          ? undefined
          : [],
    isPlaceholderData: false,
  }),
  hostWorktreesQueryOptions: (hostId: string, repoPath: string) => ({
    queryKey: ["host-worktrees", hostId, repoPath],
    queryFn: async () =>
      repoPath === "/Users/corey/universe/src/foo"
        ? [
            {
              path: repoPath,
              branch: "main",
              is_main: true,
              detached: false,
            },
          ]
        : [],
  }),
}));
// No other sessions in scope — keep the conflict hooks inert so they don't
// issue their own /health fetch or surface a warning. The warning is covered
// in NewChatDialog.test.tsx.
vi.mock("@/hooks/useDirectorySessions", () => ({
  useDirectorySessions: () => ({ data: [] }),
}));
vi.mock("@/hooks/RunnerHealthProvider", () => ({
  useRunnerHealthRegistration: () => new Map<string, boolean>(),
}));
vi.mock("@/hooks/useConversations", async (importOriginal) => ({
  ...(await importOriginal<typeof UseConversationsModule>()),
  useProjects: () => ({ data: projects }),
  useProjectConfig: () => ({ data: null, isLoading: false }),
  // Same reason as useProjects above: the landing reads useConversations for
  // hasNoSessions, so stub it to avoid an authenticatedFetch skewing calls[0].
  useConversations: () => ({ data: undefined }),
}));
// Dynamic harness-label fetching is covered separately. Keep it synchronous
// here so exact create-POST call-count assertions only observe the POST.
vi.mock("@/lib/agentLabels", async (importOriginal) => ({
  ...(await importOriginal<typeof AgentLabelsModule>()),
  useBrainHarnessLabels: () => ({
    "claude-sdk": "Claude SDK",
    codex: "Codex",
    cursor: "Cursor",
    pi: "Pi",
    antigravity: "Antigravity",
    copilot: "Copilot",
  }),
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
  const name = overrides.name ?? "hello_world";
  const harnessByName: Record<string, string> = {
    "antigravity-native-ui": "antigravity-native",
    "claude-native-ui": "claude-native",
    "codex-native-ui": "codex-native",
    "cursor-native-ui": "cursor-native",
    "opencode-native-ui": "opencode-native",
  };
  return {
    id: "ag_hello",
    name,
    display_name: "Hello World",
    description: null,
    harness: harnessByName[name] ?? "claude-sdk",
    skills: [],
    ...overrides,
  };
}

function setHosts(hosts: Host[]): void {
  vi.mocked(useHosts).mockReturnValue({ data: hosts } as ReturnType<typeof useHosts>);
}

function setAgents(agents: AvailableAgent[]): void {
  vi.mocked(useAvailableAgents).mockReturnValue({ data: agents } as ReturnType<
    typeof useAvailableAgents
  >);
}

function renderLanding(
  cachedSessionIds: string[] = [],
  infoOverrides: Partial<ServerInfo> = {},
  embedded?: EmbeddedNewChat,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  if (cachedSessionIds.length > 0) {
    // Sessions already on screen when the create starts. "Never seen by this
    // tab" is part of how the screen recognizes its own announced row, so the
    // case that covers that seeds the cache the check reads.
    client.setQueryData(["conversations", "", false], {
      pages: [
        {
          data: cachedSessionIds.map((id) => ({ id })),
          first_id: cachedSessionIds[0],
          last_id: cachedSessionIds.at(-1),
          has_more: false,
        },
      ],
      pageParams: [undefined],
    });
  }
  const info = {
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
    smart_routing_enabled: false,
    smart_routing_sources: { external: false, oss: false },
    features: {},
    harness_install_enabled: false,
    installable_harnesses: [],
    dictation_available: false,
    ...infoOverrides,
  } as ServerInfo;
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <CapabilitiesProvider info={info}>
          <TooltipProvider>{children}</TooltipProvider>
        </CapabilitiesProvider>
      </QueryClientProvider>
    );
  }
  return render(<NewChatLandingScreen embedded={embedded} />, { wrapper: Wrapper });
}

/**
 * Type the composer message that doubles as the first prompt. Submit is
 * disabled until this is non-empty, so every create path needs it.
 */
function typeMessage(text: string): void {
  fireEvent.change(screen.getByTestId("new-chat-landing-input"), {
    target: { value: text },
  });
}

function openHostOptions(): void {
  fireEvent.click(screen.getByTestId("new-chat-landing-workspace-chip"));
  fireEvent.pointerDown(screen.getByTestId("new-chat-landing-host-chip"), { button: 0 });
}

function selectSandbox(): void {
  fireEvent.click(screen.getByTestId("new-chat-landing-workspace-chip"));
  fireEvent.click(screen.getByTestId("new-chat-landing-sandbox-option"));
}

/** Wait for the working directory to seed from the recent before submitting. */
async function waitForWorkspaceSeed(): Promise<void> {
  // The chip shows the basename ("foo") once the seed effect runs.
  await waitFor(() =>
    expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("foo"),
  );
}

function openWorktree(): void {
  fireEvent.click(screen.getByTestId("new-chat-landing-workspace-chip"));
}

async function applyWorktree(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "Use workspace" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Select workspace" })).toBeNull(),
  );
}

function selectAgent(agentId: string): void {
  openAgentModels(agentId);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
}

function openAgentModels(agentId: string): void {
  if (!screen.queryByRole("menu")) {
    fireEvent.pointerDown(screen.getByTestId("new-chat-landing-agent-select"), { button: 0 });
  }
  if (!screen.queryByTestId(`new-chat-landing-agent-${agentId}-default`)) return;
  fireEvent.click(screen.getByTestId(`new-chat-landing-agent-${agentId}-default`));
}

/** Open a configurable agent's advanced brain-harness settings. */
function openAgentConfig(agentId: string): void {
  openAgentModels(agentId);
}

function pickPermissionOption(value: string): void {
  if (!screen.queryByTestId("new-chat-landing-permission-chip")) {
    fireEvent.pointerDown(screen.getByTestId("new-chat-landing-agent-select"), { button: 0 });
  }
  fireEvent.pointerDown(screen.getByTestId("new-chat-landing-permission-chip"), { button: 0 });
  fireEvent.click(screen.getByTestId(`new-chat-landing-permission-option-${value}`));
}

/** Open a Radix Select trigger (opens on pointerdown in jsdom). */
function openSelect(testId: string): void {
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0 });
  fireEvent.click(screen.getByTestId(testId));
}

/** Open the config-modal Select at <triggerTestId> and click the option labeled <label>. */
function pickSelectOption(triggerTestId: string, label: string): void {
  openSelect(triggerTestId);
  fireEvent.click(screen.getByText(label));
}

/** Close the inline config after its selection applies immediately. */
function closeAgentConfig(): void {
  fireEvent.keyDown(document, { key: "Escape" });
}

beforeEach(() => {
  vi.mocked(getCurrentUserId).mockReturnValue(null);
  navigateMock.mockReset();
  setPendingInitialPromptMock.mockReset();
  beginLocalConversationMock.mockReset();
  beginLocalConversationMock.mockReturnValue(null);
  hasPendingLocalMessageMock.mockReset();
  hasPendingLocalMessageMock.mockReturnValue(true);
  hydrateLocalConversationMock.mockReset();
  removeLocalConversationMock.mockReset();
  removeLocalConversationMock.mockReturnValue(false);
  pushMatchers.length = 0;
  announcePushedSession = null;
  vi.mocked(authenticatedFetch).mockReset();
  vi.mocked(registryRequest).mockReset();
  vi.mocked(authorizeRegistryService).mockReset();
  // Clear the module-level landing draft so a base branch (or other field)
  // left behind by an unmounting test doesn't seed the next one.
  resetLandingDraft();
  clearOptimisticTitles();
  clearSessionDrafts();
  localStorage.clear();
  searchParams = new URLSearchParams();
  projects = [];
  vi.mocked(useHostModelOptions).mockReturnValue({
    data: [
      { id: "opus", displayName: "Opus" },
      { id: "sonnet", displayName: "Sonnet" },
      { id: "haiku", displayName: "Haiku" },
    ],
    isLoading: false,
  } as unknown as ReturnType<typeof useHostModelOptions>);
  // Seed host_1's recent so the working directory pre-fills deterministically
  // (the create body must carry SEEDED_WORKSPACE through).
  localStorage.setItem(RECENT_KEY, JSON.stringify({ host_1: [SEEDED_WORKSPACE] }));
  setHosts([host()]);
  setAgents([agent()]);
});

afterEach(() => {
  cleanup();
  vi.mocked(subscribeIdentity).mockReset();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("saved execution defaults", () => {
  const claude = agent({ id: "ag_claude", name: "claude-native-ui", display_name: "Claude Code" });
  const reviewer = agent({
    id: "ag_review",
    name: "reviewer",
    display_name: "Reviewer",
    harness: "claude-native",
    mine: true,
  });

  afterEach(() => {
    defaults.new_chats = {};
    defaults.agents = {};
  });

  async function sendAndReadBody() {
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    return JSON.parse(vi.mocked(authenticatedFetch).mock.calls[0]![1]!.body as string);
  }

  beforeEach(() => {
    setAgents([claude, reviewer]);
    vi.mocked(authenticatedFetch).mockResolvedValue(Response.json({ id: "conv_new" }));
  });

  describe("native landing model picker", () => {
    let state: { open: boolean; revision: string } | null;
    let handle: modelWorkspace.NativeHandler;
    beforeEach(() => {
      vi.mocked(getCurrentUserId).mockReturnValue("viewer");
      vi.spyOn(modelWorkspace, "useNativeAvailable").mockReturnValue(true);
      vi.spyOn(modelWorkspace, "useNativeSurface").mockImplementation(
        (surface, scope, data, handler) => {
          if (surface !== "model") return false;
          state = data as typeof state;
          handle = handler;
          return !!scope && !!data;
        },
      );
      defaults.new_chats = { harness: "claude-native", model: "sonnet", effort: "high" };
      vi.mocked(useHostModelOptions).mockReturnValue({
        data: [
          {
            id: "sonnet",
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          },
          { id: "provider/opus", supportedReasoningEfforts: [{ reasoningEffort: "persistent" }] },
          { id: "small", supportedReasoningEfforts: [] },
        ],
        isLoading: false,
      } as unknown as ReturnType<typeof useHostModelOptions>);
    });
    afterEach(() => {
      vi.mocked(modelWorkspace.useNativeSurface).mockRestore();
      vi.mocked(modelWorkspace.useNativeAvailable).mockRestore();
    });

    async function openSheet() {
      await waitForWorkspaceSeed();
      await waitFor(() => expect(state?.open).toBe(false));
      fireEvent.pointerDown(screen.getByTestId("new-chat-landing-agent-select"), { button: 0 });
      expect(state?.open).toBe(true);
      expect(screen.queryByTestId("new-chat-landing-agent-models")).toBeNull();
    }

    async function command(type: string, id?: string, value?: string) {
      let accepted = false;
      await act(async () => {
        accepted = await handle({ type, id, value, detail: state?.revision });
      });
      return accepted;
    }

    it("validates the draft catalog and commits a pair to the first send only on confirmation", async () => {
      renderLanding();
      typeMessage("keep the draft");
      await openSheet();
      expect(state).toMatchObject({
        model: "sonnet",
        effort: "high",
        models: [
          { id: "sonnet", efforts: [{ id: "" }, { id: "high" }] },
          { id: "provider/opus", efforts: [{ id: "" }, { id: "persistent" }] },
          { id: "small", efforts: [] },
        ],
      });
      expect(await command("confirm", "provider/opus", "high")).toBe(false);
      expect(await command("confirm", "small", "persistent")).toBe(false);
      expect(await command("confirm", "provider/opus", "persistent")).toBe(true);
      expect(state).toMatchObject({ open: false, model: "provider/opus", effort: "persistent" });
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("keep the draft");
      expect(authenticatedFetch).not.toHaveBeenCalled();
      expect(await sendAndReadBody()).toMatchObject({
        agent_id: "ag_claude",
        model_override: "provider/opus",
        reasoning_effort: "persistent",
      });
    });

    it("cancels without editing the saved choice, draft or permissions", async () => {
      defaults.new_chats.approval = "plan";
      renderLanding();
      typeMessage("draft before cancel");
      await openSheet();
      const before = localStorage.getItem("triune:last-mode-by-harness");
      expect(await command("dismiss")).toBe(true);
      expect(localStorage.getItem("triune:last-mode-by-harness")).toBe(before);
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("draft before cancel");
      expect(await sendAndReadBody()).toMatchObject({
        model_override: "sonnet",
        reasoning_effort: "high",
        terminal_launch_args: ["--permission-mode", "plan"],
      });
    });

    it("preserves restored text and attachments through cancellation and full settings", async () => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      const first = renderLanding();
      await waitForWorkspaceSeed();
      typeMessage("restore the attachment");
      const file = new File(["startup context"], "context.txt", { type: "text/plain" });
      fireEvent.change(screen.getByTestId("new-chat-landing-file-input"), {
        target: { files: [file] },
      });
      await waitFor(() => expect(screen.getByTestId("new-chat-landing-submit")).toBeEnabled());
      first.unmount();
      resetLandingDraft(true);
      renderLanding();
      await screen.findByText("context.txt");
      await openSheet();
      expect(await command("dismiss")).toBe(true);
      await openSheet();
      expect(await command("configure")).toBe(true);
      closeAgentConfig();
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("restore the attachment");
      expect(screen.getByText("context.txt")).toBeVisible();
      expect(getLandingDraftStore().draft?.files[0]?.size).toBe(file.size);
      expect(authenticatedFetch).not.toHaveBeenCalled();
    });

    it("rejects a detached pane and hands agent changes back to the full menu", async () => {
      let current = true;
      const pane = {
        draftId: "native",
        active: true,
        isCurrent: () => current,
        onCreated: vi.fn(),
      };
      renderLanding([], {}, pane);
      typeMessage("same draft");
      await openSheet();
      current = false;
      expect(await command("confirm", "provider/opus", "persistent")).toBe(false);
      current = true;
      const stale = handle;
      const detail = state?.revision;
      expect(await command("configure")).toBe(true);
      fireEvent.click(await screen.findByTestId("new-chat-landing-agent-ag_review-default"));
      closeAgentConfig();
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveTextContent("Review");
      expect(
        await stale({ type: "confirm", id: "provider/opus", value: "persistent", detail }),
      ).toBe(false);
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("same draft");
    });

    it("withdraws a stale catalog when the host goes offline and retains the draft", async () => {
      const view = renderLanding();
      typeMessage("waiting for my host");
      await openSheet();
      const stale = handle;
      const detail = state?.revision;
      setHosts([host({ status: "offline" })]);
      view.rerender(<NewChatLandingScreen />);
      expect(state).toBeNull();
      expect(
        await stale({ type: "confirm", id: "provider/opus", value: "persistent", detail }),
      ).toBe(false);
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("waiting for my host");
      setHosts([host()]);
      view.rerender(<NewChatLandingScreen />);
      await openSheet();
      expect(state).toMatchObject({ model: "sonnet", effort: "high" });
    });

    it("uses the chosen account without changing the machine login's saved pair", async () => {
      vi.mocked(getCurrentUserId).mockReturnValue("corey");
      const accountId = "a".repeat(32);
      setHosts([host({ harness_accounts: true, configured_harnesses: { "claude-native": true } })]);
      const created = vi.fn();
      vi.mocked(authenticatedFetch).mockImplementation(async (path, init) => {
        if (path === "/v1/harness-identities") return Response.json({ identities: [] });
        if (path === "/v1/hosts/host_1/harnesses/claude-native/accounts")
          return Response.json({ accounts: [{ id: accountId, name: "Team", signed_in: true }] });
        if (path === "/v1/sessions" && init?.method === "POST") {
          created(JSON.parse(String(init.body)));
          return Response.json({ id: "conv_new" });
        }
        throw new Error(`Unexpected request: ${path}`);
      });
      renderLanding();
      typeMessage("use team");
      await openSheet();
      expect(await command("configure")).toBe(true);
      fireEvent.click(await screen.findByTestId(`new-chat-landing-account-${accountId}`));
      closeAgentConfig();
      await openSheet();
      expect(state).toMatchObject({ accountOrAgent: "Team" });
      const before = localStorage.getItem("triune:last-mode-by-harness");
      expect(await command("confirm", "provider/opus", "persistent")).toBe(true);
      expect(localStorage.getItem("triune:last-mode-by-harness")).toBe(before);
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("use team");
      fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
      await waitFor(() => expect(created).toHaveBeenCalledOnce());
      expect(created).toHaveBeenCalledWith(
        expect.objectContaining({
          harness_account_id: accountId,
          model_override: "provider/opus",
          reasoning_effort: "persistent",
        }),
      );
    });

    it("can clear saved defaults through the catalog's actual reset row", async () => {
      renderLanding();
      await openSheet();
      expect(await command("confirm", "provider/opus", "persistent")).toBe(true);
      await openSheet();
      expect(await command("confirm", "sonnet", "")).toBe(true);
      expect(await sendAndReadBody()).toMatchObject({
        model_override: null,
        reasoning_effort: null,
      });
    });
  });

  it("starts a chat with the General choices", async () => {
    defaults.new_chats = {
      harness: "claude-native",
      model: "sonnet",
      effort: "high",
      approval: "plan",
    };
    renderLanding();
    await waitForWorkspaceSeed();
    expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveTextContent("Sonnet");
    expect(await sendAndReadBody()).toMatchObject({
      agent_id: "ag_claude",
      model_override: "sonnet",
      reasoning_effort: "high",
      terminal_launch_args: ["--permission-mode", "plan"],
    });
  });

  it.each([
    { general: "nothing", harness: undefined, expected: "ag_review" },
    { general: "Last used", harness: { last_used: true } as const, expected: "ag_claude" },
    { general: "an ACP harness", harness: "acp:example", expected: "ag_acp" },
  ])(
    "starts $expected when General has $general and this browser an older default",
    async ({ harness, expected }) => {
      setAgents([
        claude,
        reviewer,
        agent({ id: "ag_acp", name: "example", display_name: "Example", harness: "acp:example" }),
      ]);
      vi.mocked(getCurrentUserId).mockReturnValue("viewer@example.test");
      writeDefaultAgentId("ag_review");
      writeLastAgentId("ag_claude");
      defaults.new_chats = harness ? { harness } : {};
      renderLanding();
      await waitForWorkspaceSeed();
      expect((await sendAndReadBody()).agent_id).toBe(expected);
    },
  );

  it("starts a sandbox without the saved account and speed", async () => {
    setAgents([agent({ id: "ag_codex", name: "codex-native-ui", display_name: "Codex" })]);
    defaults.new_chats = { harness: "codex-native", account: "team", speed: "priority" };
    renderLanding([], { managed_sandboxes_enabled: true });
    selectSandbox();
    expect(await sendAndReadBody()).toMatchObject({
      host_type: "managed",
      harness_account_id: null,
      codex_service_tier: null,
    });
  });

  it("lets a choice in the picker win, including the harness default", async () => {
    defaults.new_chats = { harness: "claude-native", model: "sonnet" };
    renderLanding();
    await waitForWorkspaceSeed();
    openAgentModels("ag_claude");
    fireEvent.click(screen.getByTestId("new-chat-landing-agent-model-default"));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    // The server fills absent fields from the defaults, so clearing one is sent as null.
    expect((await sendAndReadBody()).model_override).toBeNull();
  });

  it("applies an agent's own settings and drops them for the next target", async () => {
    defaults.agents = { ag_review: { model: "opus", approval: "bypassPermissions" } };
    renderLanding();
    await waitForWorkspaceSeed();
    selectAgent("ag_review");
    const trigger = screen.getByTestId("new-chat-landing-agent-select");
    expect(trigger).toHaveTextContent(/^Review.* · Opus/);
    selectAgent("ag_claude");
    expect(trigger).not.toHaveTextContent("Opus");
    const body = await sendAndReadBody();
    expect(body.agent_id).toBe("ag_claude");
    expect(body).not.toHaveProperty("model_override");
    expect(body).not.toHaveProperty("terminal_launch_args");
  });

  it("clears an agent's saved choices when another SDK runs this chat", async () => {
    setAgents([agent({ id: "ag_polly", name: "polly", display_name: "Polly" })]);
    defaults.agents = { ag_polly: { model: "opus", effort: "high" } };
    renderLanding();
    await waitForWorkspaceSeed();
    openAgentModels("ag_polly");
    fireEvent.click(screen.getByText("Codex"));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(await sendAndReadBody()).toMatchObject({
      harness_override: "codex",
      model_override: null,
      reasoning_effort: null,
    });
  });

  it("starts Codex at the saved speed", async () => {
    setAgents([agent({ id: "ag_codex", name: "codex-native-ui", display_name: "Codex" })]);
    vi.mocked(useHostModelOptions).mockReturnValue({
      data: [
        { id: "gpt", displayName: "GPT", isDefault: true, codex_service_tier_default: "default" },
      ],
      isLoading: false,
    } as unknown as ReturnType<typeof useHostModelOptions>);
    defaults.new_chats = { harness: "codex-native", speed: "priority" };
    renderLanding();
    await waitForWorkspaceSeed();
    expect((await sendAndReadBody()).codex_service_tier).toBe("priority");
  });

  it.each([
    { saved: "linked here", hostId: "host_1", pickMachine: false },
    { saved: "replaced by the machine login", hostId: "host_1", pickMachine: true },
    { saved: "linked on another machine", hostId: "host_2", pickMachine: true },
    { saved: "deleted", hostId: null, pickMachine: true },
  ])("resolves a saved account that is $saved", async ({ saved, hostId, pickMachine }) => {
    const accountId = "a".repeat(32);
    const submitted = vi.fn();
    defaults.new_chats = { harness: "claude-native", account: "team" };
    vi.mocked(getCurrentUserId).mockReturnValue("corey");
    setHosts([host({ harness_accounts: true })]);
    vi.mocked(authenticatedFetch).mockImplementation(async (path, init) => {
      if (path === "/v1/harness-identities")
        return Response.json({
          identities: hostId
            ? [
                {
                  id: "team",
                  name: "Team",
                  harness: "claude-native",
                  preferred: false,
                  profiles: [{ host_id: hostId, account_id: accountId }],
                },
              ]
            : [],
        });
      if (path === "/v1/hosts/host_1/harnesses/claude-native/accounts")
        return Response.json({ accounts: [{ id: accountId, name: "Local" }] });
      if (path === "/v1/sessions" && init?.method === "POST") {
        submitted(JSON.parse(String(init.body)));
        return Response.json({ id: "conv_new" });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("go");
    const send = screen.getByTestId("new-chat-landing-submit");
    if (hostId !== "host_1") {
      const problem = saved === "deleted" ? /saved account no longer exists/i : /isn’t linked/i;
      expect(await screen.findAllByText(problem)).not.toHaveLength(0);
      expect(send).toBeDisabled();
    }
    if (pickMachine) {
      openAgentModels("ag_claude");
      fireEvent.click(screen.getByTestId("new-chat-landing-account-default"));
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    }
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect(submitted).toHaveBeenCalledOnce());
    // Null tells the server not to fill in the saved account again.
    expect(submitted.mock.calls[0][0].harness_account_id).toBe(pickMachine ? null : accountId);
  });
});

describe("NewChatLandingScreen create flow", () => {
  it("blocks machine login during identity retry and launches with the recovered viewer’s preference", async () => {
    const listeners = new Set<() => void>();
    vi.mocked(subscribeIdentity).mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    setHosts([host({ harness_accounts: true })]);
    setAgents([agent({ id: "ag_codex", name: "codex-native-ui", display_name: "Codex" })]);
    const accountId = "a".repeat(32);
    const submitted = vi.fn();
    vi.mocked(authenticatedFetch).mockImplementation(async (path, init) => {
      if (path === "/v1/harness-identities")
        return Response.json({
          identities: [
            {
              id: "team",
              name: "Team",
              harness: "codex-native",
              preferred: true,
              profiles: [{ host_id: "host_1", account_id: accountId }],
            },
          ],
        });
      if (path === "/v1/hosts/host_1/harnesses/codex-native/accounts")
        return Response.json({ accounts: [{ id: accountId, name: "Local" }] });
      if (path === "/v1/sessions" && init?.method === "POST") {
        submitted(JSON.parse(String(init.body)));
        return Response.json({ id: "conv_recovered" });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("start after retry");
    const send = screen.getByTestId("new-chat-landing-submit");
    expect(send).toBeDisabled();
    fireEvent.keyDown(screen.getByTestId("new-chat-landing-input"), { key: "Enter" });
    expect(submitted).not.toHaveBeenCalled();
    vi.mocked(getCurrentUserId).mockReturnValue("corey");
    act(() => listeners.forEach((notify) => notify()));
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() =>
      expect(submitted).toHaveBeenCalledWith(
        expect.objectContaining({ harness_account_id: accountId }),
      ),
    );
  });

  it.each([true, false])(
    "waits for fresh preferences with explicit override=%s",
    async (override) => {
      vi.mocked(getCurrentUserId).mockReturnValue("corey");
      setHosts([host({ harness_accounts: true })]);
      setAgents([agent({ id: "ag_codex", name: "codex-native-ui", display_name: "Codex" })]);
      const client = new QueryClient();
      const queryKey = ["harness-identities", sessionMetadataAuthority()];
      client.setQueryData(queryKey, []);
      let resolve!: (response: Response) => void;
      const lookup = new Promise<Response>((done) => {
        resolve = done;
      });
      const id = "a".repeat(32);
      vi.mocked(authenticatedFetch).mockImplementation(async (path) => {
        if (path === "/v1/harness-identities") return lookup;
        if (path === "/v1/hosts/host_1/harnesses/codex-native/accounts")
          return Response.json({ accounts: [{ id, name: "Local" }] });
        throw new Error(`Unexpected request: ${path}`);
      });
      renderLanding([], {}, undefined, client);
      await waitForWorkspaceSeed();
      typeMessage("start this chat");
      openAgentModels("ag_codex");
      const row = await screen.findByTestId(`new-chat-landing-account-${id}`);
      const send = screen.getByTestId("new-chat-landing-submit");
      expect(send).toBeDisabled();
      if (override) {
        fireEvent.click(row);
        await waitFor(() => expect(send).toBeEnabled());
      }
      await act(async () => {
        resolve(
          Response.json({
            identities: [
              {
                id: "work",
                name: "Team",
                harness: "codex-native",
                preferred: true,
                profiles: [{ host_id: "host_2", account_id: id }],
              },
            ],
          }),
        );
        await lookup;
      });
      await waitFor(() => expect(client.getQueryData(queryKey)).toHaveLength(1));
      if (override) {
        expect(row).toHaveAttribute("aria-checked", "true");
        expect(send).toBeEnabled();
      } else {
        expect(await screen.findAllByText(/isn’t linked/i)).not.toHaveLength(0);
        expect(send).toBeDisabled();
      }
    },
  );

  it.each([
    { choice: "stale browser preference", useNamed: false },
    { choice: "explicit local", useNamed: true },
    { choice: "central", useNamed: true },
    { choice: "unlinked", useNamed: false },
    { choice: "signed out", useNamed: false },
    { choice: "lookup failed", useNamed: false },
    { choice: "explicit machine", useNamed: false },
    { choice: "preferred machine", useNamed: false },
    { choice: "removed", useNamed: false },
    { choice: "empty", useNamed: false },
    { choice: "another viewer", useNamed: false },
  ])("starts New Chat with $choice account selection", async ({ choice, useNamed }) => {
    const accountId = "a".repeat(32);
    vi.mocked(getCurrentUserId).mockReturnValue("corey");
    setHosts([host({ harness_accounts: true })]);
    setAgents([agent({ id: "ag_codex", name: "codex-native-ui", display_name: "Codex" })]);
    if (choice !== "empty") {
      localStorage.setItem(
        preferredHarnessAccountKey(
          choice === "another viewer" ? "another-user" : "corey",
          "host_1",
          "codex-native",
        )!,
        accountId,
      );
    }
    const submitted = vi.fn();
    vi.mocked(authenticatedFetch).mockImplementation(async (path, init) => {
      if (path === "/v1/harness-identities") {
        if (choice === "lookup failed") throw new Error("offline");
        return Response.json({
          identities: [
            "central",
            "unlinked",
            "signed out",
            "removed",
            "explicit machine",
            "preferred machine",
            "explicit local",
          ].includes(choice)
            ? [
                {
                  id: "subscription",
                  name: "Team",
                  harness: "codex-native",
                  preferred: true,
                  profiles: [
                    {
                      host_id: choice === "unlinked" ? "host_2" : "host_1",
                      account_id: choice === "preferred machine" ? null : "b".repeat(32),
                    },
                  ],
                },
              ]
            : [],
        });
      }
      if (path === "/v1/hosts/host_1/harnesses/codex-native/accounts") {
        return Response.json({
          accounts: ["empty", "removed", "unlinked"].includes(choice)
            ? []
            : [
                { id: accountId, name: "Work profile" },
                { id: "b".repeat(32), name: "Local", signed_in: choice !== "signed out" },
              ],
        });
      }
      if (path === "/v1/sessions" && init?.method === "POST") {
        submitted(JSON.parse(String(init.body)));
        return Response.json({ id: "conv_profile" });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("start this chat");
    if (["unlinked", "signed out", "lookup failed"].includes(choice)) {
      openAgentModels("ag_codex");
      expect(
        await screen.findAllByText(/isn’t linked|Sign in to Team|verify account preferences/i),
      ).not.toHaveLength(0);
      expect(screen.getByTestId("new-chat-landing-submit")).toBeDisabled();
      const machine = screen.getByTestId("new-chat-landing-account-default");
      expect(machine).toHaveAttribute("aria-checked", "false");
      fireEvent.click(machine);
    } else if (choice === "explicit local") {
      openAgentModels("ag_codex");
      fireEvent.click(await screen.findByTestId(`new-chat-landing-account-${accountId}`));
    } else if (choice === "preferred machine") {
      openAgentModels("ag_codex");
      const machine = await screen.findByTestId("new-chat-landing-account-default");
      await waitFor(() => expect(machine).toHaveTextContent("Team"));
      expect(machine).toHaveAttribute("aria-checked", "true");
    } else if (choice === "explicit machine" || choice === "removed") {
      openAgentModels("ag_codex");
      if (choice === "removed") {
        expect(await screen.findAllByText(/selected account is unavailable/i)).not.toHaveLength(0);
        expect(screen.getByTestId("new-chat-landing-submit")).toBeDisabled();
      }
      const machine = await screen.findByTestId("new-chat-landing-account-default");
      expect(machine).toHaveTextContent("Codex Personal");
      fireEvent.click(machine);
    }
    const send = screen.getByTestId("new-chat-landing-submit");
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);
    await waitFor(() => expect(submitted).toHaveBeenCalledOnce());
    const payload = submitted.mock.calls[0][0];
    if (useNamed) {
      expect(payload.harness_account_id).toBe(choice === "central" ? "b".repeat(32) : accountId);
      expect(payload).not.toHaveProperty("model_override");
    } else {
      if (
        [
          "unlinked",
          "signed out",
          "lookup failed",
          "explicit machine",
          "removed",
          "preferred machine",
        ].includes(choice)
      )
        expect(payload.harness_account_id).toBeNull();
      else expect(payload).not.toHaveProperty("harness_account_id");
    }
  });

  it.each([
    { harness: "codex-native", multipart: false, readiness: true },
    { harness: "codex-native", multipart: true, readiness: "needs-auth" },
    { harness: "claude-native", multipart: false, readiness: "needs-auth" },
    { harness: "claude-native", multipart: false, readiness: "auth-probe-failed" },
  ])(
    "launches the chosen $harness account with readiness=$readiness and multipart=$multipart",
    async ({ harness, multipart, readiness }) => {
      vi.mocked(getCurrentUserId).mockReturnValue("corey");
      const accountId = "a".repeat(32);
      setHosts([
        host({
          harness_accounts: true,
          configured_harnesses: { [harness]: readiness },
        }),
      ]);
      setAgents([agent({ id: "ag_native", name: `${harness}-ui`, display_name: harness })]);
      const modelsForHost = [{ id: "opus", displayName: "Opus" }];
      vi.mocked(useHostModelOptions).mockImplementation(
        (hostId, requested, enabled) =>
          ({
            data:
              enabled && hostId === "host_1" && requested === harness ? modelsForHost : undefined,
            isLoading: false,
          }) as unknown as ReturnType<typeof useHostModelOptions>,
      );
      const submitted = vi.fn();
      vi.mocked(authenticatedFetch).mockImplementation(async (path, init) => {
        if (path === "/v1/harness-identities") return Response.json({ identities: [] });
        if (path === `/v1/hosts/host_1/harnesses/${harness}/accounts`) {
          return Response.json({ accounts: [{ id: accountId, name: "Uni", signed_in: true }] });
        }
        if (path === "/v1/sessions" && init?.method === "POST") {
          const body = init.body;
          submitted(
            body instanceof FormData
              ? JSON.parse(String(body.get("metadata")))
              : JSON.parse(String(body)),
          );
          return Response.json({ id: "conv_profile" });
        }
        throw new Error(`Unexpected request: ${path}`);
      });
      renderLanding([], { durable_host_initial_input: multipart });
      await waitForWorkspaceSeed();
      await waitFor(() =>
        expect(screen.queryByTestId("new-chat-landing-agent-warning")).toBeNull(),
      );
      typeMessage("use the selected account");
      if (readiness !== true) expect(screen.getByTestId("new-chat-landing-submit")).toBeDisabled();
      openAgentModels("ag_native");
      const accounts = await screen.findByTestId("new-chat-landing-accounts");
      const models = screen.getByTestId("new-chat-landing-agent-models");
      expect(
        accounts.compareDocumentPosition(models) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      const named = await screen.findByTestId(`new-chat-landing-account-${accountId}`);
      expect(named).toHaveAttribute("aria-checked", "false");
      fireEvent.click(named);
      expect(named).toHaveAttribute("aria-checked", "true");
      expect(screen.getByTestId("new-chat-landing-agent-select")).toHaveTextContent("Uni");
      expect(models).toBeVisible();
      if (harness === "claude-native") {
        fireEvent.click(await screen.findByTestId("new-chat-landing-agent-model-opus"));
      }
      if (multipart) {
        const file = new File(["fixture"], "context.txt", { type: "text/plain" });
        fireEvent.change(screen.getByTestId("new-chat-landing-file-input"), {
          target: { files: [file] },
        });
        await waitFor(() => expect(screen.getByTestId("new-chat-landing-submit")).toBeEnabled());
      }
      fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
      await waitFor(() => expect(submitted).toHaveBeenCalledOnce());
      expect(submitted).toHaveBeenCalledWith(
        expect.objectContaining({
          harness_account_id: accountId,
          host_id: "host_1",
          workspace: SEEDED_WORKSPACE,
        }),
      );
      expect(submitted.mock.calls[0][0].labels).not.toHaveProperty("triune.harness_account_id");
      expect(submitted.mock.calls[0][0].model_override).toBe(
        harness === "claude-native" ? "opus" : undefined,
      );
    },
  );

  // TRIUNE-FULL-AUDIT-2b273461eecd6a
  it.skip("keeps embedded and global drafts independent across remounts", async () => {
    const embedded = (draftId: string): EmbeddedNewChat => ({
      draftId,
      active: true,
      isCurrent: () => true,
      onCreated: vi.fn(),
    });
    const first = renderLanding([], {}, embedded("first"));
    await waitForWorkspaceSeed();
    typeMessage("first pane draft");
    first.unmount();
    const second = renderLanding([], {}, embedded("second"));
    expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("");
    typeMessage("second pane draft");
    second.unmount();
    const global = renderLanding();
    expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("");
    global.unmount();
    renderLanding([], {}, embedded("first"));
    expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("first pane draft");
  });

  it("promotes an embedded chat only after admission, carrying files without navigating", async () => {
    let admit!: (response: Response) => void;
    vi.mocked(authenticatedFetch).mockReturnValue(
      new Promise((resolve) => {
        admit = resolve;
      }),
    );
    const onCreated = vi.fn();
    renderLanding(
      [],
      { durable_host_initial_input: true },
      { draftId: "admission", active: true, isCurrent: () => true, onCreated },
    );
    await waitForWorkspaceSeed();
    typeMessage("fresh pane chat");
    const file = new File(["context"], "context.txt", { type: "text/plain" });
    fireEvent.change(screen.getByTestId("new-chat-landing-file-input"), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledOnce());
    expect(onCreated).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(beginLocalConversationMock).not.toHaveBeenCalled();
    const form = vi.mocked(authenticatedFetch).mock.calls[0]![1]!.body as FormData;
    expect(JSON.parse(form.get("metadata") as string).initial_input).toMatchObject({
      type: "message",
    });
    expect(
      [...form.values()].some((entry) => entry instanceof File && entry.name === "context.txt"),
    ).toBe(true);
    await act(async () => admit(new Response(JSON.stringify({ id: "fresh" }))));
    await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith("fresh"));
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("retains an embedded failed input and create identity for a retry", async () => {
    vi.mocked(authenticatedFetch)
      .mockResolvedValueOnce(new Response("offline", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ data: [], has_more: false }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "fresh" })));
    const onCreated = vi.fn();
    renderLanding(
      [],
      { durable_host_initial_input: true },
      { draftId: "retry", active: true, isCurrent: () => true, onCreated },
    );
    await waitForWorkspaceSeed();
    typeMessage("retry this draft");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await screen.findByTestId("new-chat-landing-error");
    expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("retry this draft");
    expect(onCreated).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith("fresh"));
    const tokens = vi
      .mocked(authenticatedFetch)
      .mock.calls.filter(([, init]) => init?.method === "POST")
      .map((call) => JSON.parse(call[1]!.body as string).labels["triune.client_create_token"]);
    expect(tokens[0]).toBe(tokens[1]);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("hands a late embedded create to its captured tab without navigating", async () => {
    let admit!: (response: Response) => void;
    vi.mocked(authenticatedFetch).mockReturnValue(
      new Promise((resolve) => {
        admit = resolve;
      }),
    );
    const onCreated = vi.fn();
    const embedded = { draftId: "late", active: true, isCurrent: () => true, onCreated };
    const view = renderLanding([], { durable_host_initial_input: true }, embedded);
    await waitForWorkspaceSeed();
    typeMessage("finish after navigation");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledOnce());
    view.rerender(
      <NewChatLandingScreen embedded={{ ...embedded, active: false, isCurrent: () => false }} />,
    );
    await act(async () => admit(new Response(JSON.stringify({ id: "fresh" }))));
    await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith("fresh"));
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("ignores a send from an embedded draft that no longer owns focus", async () => {
    renderLanding(
      [],
      {},
      { draftId: "hidden", active: false, isCurrent: () => false, onCreated: vi.fn() },
    );
    await waitForWorkspaceSeed();
    typeMessage("keep this draft");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    expect(authenticatedFetch).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "restores a failed startup's text, attachment bytes and create token after reload (embedded=%s)",
    async (isEmbedded) => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      vi.mocked(getCurrentUserId).mockReturnValue("owner@example.test");
      vi.mocked(authenticatedFetch).mockImplementation(async (_, init) =>
        init?.method === "POST"
          ? new Response("offline", { status: 503 })
          : Response.json({ data: [], has_more: false }),
      );
      const embedded = isEmbedded
        ? { draftId: "reload", active: true, isCurrent: () => true, onCreated: vi.fn() }
        : undefined;
      renderLanding([], { durable_host_initial_input: true } as Partial<ServerInfo>, embedded);
      await waitForWorkspaceSeed();
      typeMessage("recover without retyping");
      const file = new File(["startup context"], "context.txt", { type: "text/plain" });
      fireEvent.change(screen.getByTestId("new-chat-landing-file-input"), {
        target: { files: [file] },
      });
      await waitFor(() => expect(screen.getByTestId("new-chat-landing-submit")).toBeEnabled());
      fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
      await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledOnce());
      const form = vi.mocked(authenticatedFetch).mock.calls[0]![1]!.body as FormData;
      const metadata = JSON.parse(form.get("metadata") as string);
      const scope = [...Array(sessionStorage.length)]
        .map((_, i) => sessionStorage.key(i)!)
        .find((key) => key.startsWith("initial-input:"))!;
      const saved = await readQueuedMessages(scope);
      expect(saved[0]?.files?.[0]?.name).toBe("context.txt");
      expect(saved[0]?.files?.[0]?.size).toBe(file.size);
      await waitFor(() => expect(screen.getByTestId("new-chat-landing-error")).toBeInTheDocument());
      cleanup();
      resetLandingDraft(true);
      renderLanding([], { durable_host_initial_input: true } as Partial<ServerInfo>, embedded);
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("recover without retyping");
      expect(screen.getByTestId("new-chat-landing-error")).toBeInTheDocument();
      await screen.findByText("context.txt");
      expect(JSON.parse(sessionStorage.getItem(scope)!).createToken).toBe(
        metadata.labels["triune.client_create_token"],
      );
      await waitFor(() => expect(screen.getByTestId("new-chat-landing-submit")).toBeEnabled());
      fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
      await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(3));
      const retry = vi.mocked(authenticatedFetch).mock.calls[2]![1]!.body as FormData;
      expect(JSON.parse(retry.get("metadata") as string)).toEqual(metadata);
      await waitFor(() => expect(screen.getByTestId("new-chat-landing-submit")).toBeEnabled());
      typeMessage("changed startup input");
      fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
      await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(4));
      const changed = vi.mocked(authenticatedFetch).mock.calls[3]![1]!.body as FormData;
      expect(
        JSON.parse(changed.get("metadata") as string).labels["triune.client_create_token"],
      ).not.toBe(metadata.labels["triune.client_create_token"]);
    },
  );

  it.each([false, true])(
    "never restores the old file after a replacement write fails (embedded=%s)",
    async (pane) => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      vi.mocked(getCurrentUserId).mockReturnValue("owner@example.test");
      const embedded = pane
        ? { draftId: "replace", active: true, isCurrent: () => true, onCreated: vi.fn() }
        : undefined;
      const mount = () => renderLanding([], {}, embedded);
      const attach = (file: File) =>
        fireEvent.change(screen.getByTestId("new-chat-landing-file-input"), {
          target: { files: [file] },
        });
      mount();
      await waitForWorkspaceSeed();
      typeMessage("same text");
      attach(new File(["A"], "A.txt", { type: "text/plain" }));
      cleanup();
      const scope = Object.keys(sessionStorage).find((key) => key.startsWith("initial-input:"))!;
      await waitFor(async () =>
        expect((await readQueuedMessages(scope))[0]?.files?.[0]?.name).toBe("A.txt"),
      );
      mount();
      fireEvent.click(screen.getByLabelText("Remove A.txt"));
      const bytes = vi.fn().mockRejectedValue(new Error("unreadable replacement"));
      attach(
        Object.assign(new File(["B"], "B.txt", { type: "text/plain" }), { arrayBuffer: bytes }),
      );
      cleanup();
      await waitFor(() => expect(bytes).toHaveBeenCalled());
      resetLandingDraft(true);
      mount();
      await waitForWorkspaceSeed();
      await act(async () => {
        await readQueuedMessages(scope);
      });
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("same text");
      expect(screen.queryByText("A.txt")).toBeNull();
    },
  );

  it.each([true, false])(
    "defers a chunk reload until the mounted replacement commits (success=%s)",
    async (success) => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      const reload = vi.fn();
      vi.stubGlobal("location", { ...location, reload });
      vi.mocked(getCurrentUserId).mockReturnValue("owner");
      renderLanding();
      await waitForWorkspaceSeed();
      typeMessage("unchanged");
      const input = screen.getByTestId("new-chat-landing-file-input");
      fireEvent.change(input, { target: { files: [new File(["A"], "A.txt")] } });
      const scope = Object.keys(sessionStorage).find((key) => key.startsWith("initial-input:"))!;
      await waitFor(async () =>
        expect((await readQueuedMessages(scope))[0]?.files?.[0]?.name).toBe("A.txt"),
      );
      const old = await readQueuedMessages(scope);
      fireEvent.click(screen.getByLabelText("Remove A.txt"));
      let finish!: () => void;
      const bytes = vi.fn(
        () =>
          new Promise<ArrayBuffer>((resolve, reject) => {
            finish = () =>
              success ? resolve(new Uint8Array([66]).buffer) : reject(new Error("quota"));
          }),
      );
      fireEvent.change(input, {
        target: { files: [Object.assign(new File(["B"], "B.txt"), { arrayBuffer: bytes })] },
      });
      const attempt = reloadAfterChunkError();
      await waitFor(() => expect(bytes).toHaveBeenCalled());
      expect(reload).not.toHaveBeenCalled();
      expect(sessionStorage.getItem("triune:chunk-reload-at")).toBeNull();
      await act(async () => {
        finish();
        expect(await attempt).toBe(success);
      });
      expect(reload).toHaveBeenCalledTimes(success ? 1 : 0);
      if (!success) {
        expect(sessionStorage.getItem("triune:chunk-reload-at")).toBeNull();
        expect(screen.getByText("B.txt")).toBeVisible();
      }
      bytes.mockRejectedValue(new Error("quota"));
      cleanup();
      // Simulate a stale write from a duplicated tab sharing the same storage key.
      if (!success) await writeQueuedMessages(scope, old);
      resetLandingDraft(true);
      renderLanding();
      await waitForWorkspaceSeed();
      await waitFor(() => expect(screen.getByTestId("new-chat-landing-submit")).toBeEnabled());
      expect(screen.queryByText("A.txt")).toBeNull();
      if (success) expect(screen.getByText("B.txt")).toBeVisible();
    },
  );

  it("changes the create token when identical file metadata hides different bytes", async () => {
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.mocked(getCurrentUserId).mockReturnValue("owner");
    vi.mocked(authenticatedFetch).mockImplementation(
      async () => new Response("offline", { status: 503 }),
    );
    renderLanding([], { durable_host_initial_input: true });
    await waitForWorkspaceSeed();
    typeMessage("same text");
    const send = async (data: string) => {
      const file = new File([data], "same.txt", { type: "text/plain", lastModified: 123 });
      fireEvent.change(screen.getByTestId("new-chat-landing-file-input"), {
        target: { files: [file] },
      });
      await waitFor(() => expect(screen.getByTestId("new-chat-landing-submit")).toBeEnabled());
      fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
      await screen.findByTestId("new-chat-landing-error");
      const form = vi.mocked(authenticatedFetch).mock.lastCall![1]!.body as FormData;
      return JSON.parse(String(form.get("metadata"))).labels["triune.client_create_token"];
    };
    const original = await send("A");
    fireEvent.click(screen.getByLabelText("Remove same.txt"));
    expect(await send("B")).not.toBe(original);
    typeMessage("private unsent edit");
    cleanup();
    resetLandingDraft(true);
    sessionStorage.clear();
    vi.mocked(getCurrentUserId).mockReturnValue("another viewer");
    renderLanding();
    expect(screen.queryByRole("button", { name: "Check status" })).toBeNull();
    cleanup();
    vi.mocked(getCurrentUserId).mockReturnValue("owner");
    const restored = renderLanding([], { durable_host_initial_input: true });
    fireEvent.click(await screen.findByText("Review 2 pending sends"));
    expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("");
    const saved = savedLandingSends(getLandingDraftStore());
    const content = await Promise.all(
      saved.map(async (entry) => {
        expect(entry.draft.message).toBe("same text");
        const [file] = await readLandingFiles(entry);
        return new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsText(file);
        });
      }),
    );
    expect(content.sort()).toEqual(["A", "B"]);
    expect(authenticatedFetch).toHaveBeenCalledTimes(2);
    const [existing, unresolved] = saved;
    vi.mocked(authenticatedFetch).mockImplementation(async (path, init) => {
      if (init?.method === "POST")
        return Response.json({ id: "created", initial_input_id: "receipt" });
      if (String(path).startsWith("/v1/sessions/original?"))
        return Response.json({
          id: "original",
          labels: { "triune.client_create_token": existing.token },
          pending_inputs: [
            { item_id: "5ac601ca84a25bb6802ca9f4f64aa137", created_by: "owner", content: [] },
          ],
        });
      if (String(path).includes("after=decoy"))
        return Response.json({
          data: [{ id: "original", labels: { "triune.client_create_token": existing.token } }],
          has_more: false,
        });
      return Response.json({
        data: [
          { id: "decoy", title: "same text", labels: {} },
          {
            id: "child",
            parent_session_id: "original",
            labels: { "triune.client_create_token": unresolved.token },
          },
        ],
        has_more: true,
        last_id: "decoy",
      });
    });
    fireEvent.click(screen.getAllByRole("button", { name: "Check status" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Open existing chat" }));
    expect(navigateMock).toHaveBeenCalledWith("/c/original");
    await waitFor(() =>
      expect(savedLandingSends(getLandingDraftStore()).map((entry) => entry.token)).toEqual([
        unresolved.token,
      ]),
    );
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    typeMessage("another draft");
    const restore = await screen.findByRole("button", { name: "Restore in composer" });
    expect(restore).toBeDisabled();
    expect(restore).toHaveAccessibleDescription("Use an empty composer to restore this send.");
    typeMessage("");
    searchParams = new URLSearchParams("project=Elsewhere");
    restored.rerender(<NewChatLandingScreen />);
    expect(restore).toBeDisabled();
    expect(restore).toHaveAccessibleDescription("Open New Chat outside a project to restore.");
    searchParams = new URLSearchParams();
    restored.rerender(<NewChatLandingScreen />);
    expect(restore).toBeEnabled();
    fireEvent.click(await screen.findByRole("button", { name: "Restore in composer" }));
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("same text"),
    );
    expect(screen.getByLabelText("Remove same.txt")).toBeVisible();
    expect(screen.getByText("Recovered first message")).toBeVisible();
    const posts = () =>
      vi.mocked(authenticatedFetch).mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts()).toHaveLength(2);
    await waitFor(() => expect(screen.getByTestId("new-chat-landing-submit")).toBeEnabled());
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(posts()).toHaveLength(3));
    const retry = posts()[2][1]!.body as FormData;
    expect(JSON.parse(String(retry.get("metadata"))).labels["triune.client_create_token"]).toBe(
      unresolved.token,
    );
  });

  it("keeps a pending file save and its cleanup with the original viewer", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.mocked(getCurrentUserId).mockReturnValue("alice");
    const listeners = new Set<() => void>();
    vi.mocked(subscribeIdentity).mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("private text");
    let release!: (value: ArrayBuffer) => void;
    const pending = new Promise<ArrayBuffer>((resolve) => {
      release = resolve;
    });
    const file = Object.assign(new File(["A"], "private.txt", { type: "text/plain" }), {
      arrayBuffer: () => pending,
    });
    fireEvent.change(screen.getByTestId("new-chat-landing-file-input"), {
      target: { files: [file] },
    });
    vi.mocked(getCurrentUserId).mockReturnValue("bob");
    act(() => listeners.forEach((notify) => notify()));
    expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("");
    expect(screen.queryByText("private.txt")).toBeNull();
    typeMessage("bob text");
    cleanup();
    release(new ArrayBuffer(1));
    const scopes = Object.keys(sessionStorage).filter((key) => key.startsWith("initial-input:"));
    const alice = scopes.find((key) => key.includes("alice"))!;
    const bob = scopes.find((key) => key.includes("bob"))!;
    await waitFor(async () =>
      expect((await readQueuedMessages(alice))[0]?.files?.[0]?.name).toBe("private.txt"),
    );
    expect(JSON.parse(sessionStorage.getItem(bob)!).message).toBe("bob text");
    expect(await readQueuedMessages(bob)).toEqual([]);
  });

  it.each([true, false])(
    "restores legacy bytes only with matching tab metadata (present=%s)",
    async (present) => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      vi.mocked(getCurrentUserId).mockReturnValue("owner");
      sessionStorage.setItem("triune.landingDraftTab", "legacy");
      const scope = "initial-input:" + location.origin + ":owner:legacy";
      if (present)
        sessionStorage.setItem(scope, JSON.stringify({ message: "", files: [], project: "" }));
      await writeQueuedMessages(scope, [
        {
          queueId: "initial-input",
          conversationId: "landing",
          text: "",
          files: [new File(["A"], "legacy.txt")],
        },
      ]);
      renderLanding();
      await waitForWorkspaceSeed();
      if (present) await screen.findByText("legacy.txt");
      else expect(screen.queryByText("legacy.txt")).toBeNull();
    },
  );

  it("waits for durable host acceptance before dropping the landing recovery copy", async () => {
    vi.mocked(getCurrentUserId).mockReturnValue("owner@example.test");
    let accepted!: (response: Response) => void;
    vi.mocked(authenticatedFetch).mockReturnValue(
      new Promise((resolve) => {
        accepted = resolve;
      }),
    );
    renderLanding([], { durable_host_initial_input: true } as Partial<ServerInfo>);
    await waitForWorkspaceSeed();
    typeMessage("save before work");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledOnce());
    const request = vi.mocked(authenticatedFetch).mock.calls[0]![1]!;
    expect(JSON.parse(request.body as string).initial_input).toMatchObject({
      type: "message",
      data: { content: [{ type: "input_text", text: "save before work" }] },
    });
    const savedKeys = () =>
      [...Array(sessionStorage.length)]
        .map((_, i) => sessionStorage.key(i)!)
        .filter((key) => key.startsWith("initial-input:"));
    expect(savedKeys()).toHaveLength(1);
    expect(pushMatchers).toHaveLength(0);
    await act(async () => {
      accepted(new Response(JSON.stringify({ id: "accepted", initial_input_id: "first" })));
    });
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/accepted"));
    expect(savedKeys()).toHaveLength(0);
    expect(savedLandingSends(getLandingDraftStore())).toEqual([]);
    expect(setPendingInitialPromptMock).not.toHaveBeenCalled();
  });

  it("keeps the composer while the server accepts a send when browser storage is full", async () => {
    vi.mocked(getCurrentUserId).mockReturnValue("owner");
    let accept!: (response: Response) => void;
    vi.mocked(authenticatedFetch).mockReturnValue(
      new Promise((resolve) => {
        accept = resolve;
      }),
    );
    renderLanding([], { durable_host_initial_input: true });
    await waitForWorkspaceSeed();
    typeMessage("keep until accepted");
    const write = Storage.prototype.setItem;
    const blocked = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (this === localStorage) throw new DOMException("Full", "QuotaExceededError");
      write.call(this, key, value);
    });
    try {
      fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
      await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledOnce());
      expect(beginLocalConversationMock).not.toHaveBeenCalled();
      expect(navigateMock).not.toHaveBeenCalled();
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("keep until accepted");
      await act(async () => accept(Response.json({ id: "saved", initial_input_id: "receipt" })));
      await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/saved"));
    } finally {
      blocked.mockRestore();
    }
  });

  it("restores a matched legacy first input into its empty chat with the original identity", async () => {
    vi.mocked(getCurrentUserId).mockReturnValue("owner");
    const fetch = vi.mocked(authenticatedFetch);
    fetch.mockResolvedValueOnce(new Response("lost response", { status: 503 }));
    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("original legacy input");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await screen.findByTestId("new-chat-landing-error");
    const request = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    cleanup();
    resetLandingDraft(true);
    sessionStorage.clear();
    renderLanding();
    const store = getLandingDraftStore();
    const [send] = savedLandingSends(store);
    const id = "legacy-recovery";
    const snapshot = {
      id,
      labels: request.labels,
      host_id: request.host_id,
      workspace: request.workspace,
      permission_level: 4,
      agent_id: request.agent_id,
      status: "idle",
    };
    let items: object[] = [];
    let verdict: object = {};
    fetch.mockImplementation(async (path) => {
      if (String(path).startsWith("/v1/sessions?"))
        return Response.json({ data: [snapshot], has_more: false });
      if (String(path).includes("/items?")) return Response.json({ data: items, has_more: false });
      return Response.json({ ...snapshot, ...verdict });
    });
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore in existing chat" }));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/" + id));
    expect(conversationRegistry.peek(id)?.getState().failedSendDraft).toMatchObject({
      conversationId: id,
      stableId: send.token,
      text: send.draft.message,
      unsettled: true,
    });
    expect(setPendingInitialPromptMock).not.toHaveBeenCalled();
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    const echo = {
      id: "native-item",
      type: "message",
      role: "user",
      status: "completed",
      response_id: "turn",
      input_stable_id: send.token,
      created_by: "owner",
    };
    items = [
      { ...echo, created_by: "other" },
      { ...echo, communication: { kind: "system" } },
      { ...echo, is_meta: true },
    ];
    await confirmLandingInput(store, send, id);
    expect(savedLandingSends(store)).toHaveLength(1);
    items = [echo];
    verdict = { last_task_error: { code: "runner_rejected_event", item_id: send.token } };
    await confirmLandingInput(store, send, id);
    expect(savedLandingSends(store)).toHaveLength(1);
    verdict = {};
    await act(async () => {
      await confirmLandingInput(store, send, id);
    });
    expect(savedLandingSends(store)).toEqual([]);
    conversationRegistry.release(id);
  });

  it("keeps navigation on the user's destination if the checkpoint finishes after unmount", async () => {
    vi.mocked(getCurrentUserId).mockReturnValue("owner");
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(
      Response.json({ id: "created", initial_input_id: "receipt" }),
    );
    const view = renderLanding([], { durable_host_initial_input: true });
    await waitForWorkspaceSeed();
    typeMessage("finish without following me");
    let finish!: () => void;
    getLandingDraftStore().writes = new Promise((resolve) => {
      finish = resolve;
    });
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    view.unmount();
    await act(async () => finish());
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledOnce());
    expect(beginLocalConversationMock).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it.each([
    { query: "canvas=main", canvasId: "main", project: undefined },
    {
      query: "canvas=proj_alpha&project=Alpha",
      canvasId: "proj_alpha",
      project: { id: "proj_alpha", name: "Alpha" },
    },
  ])(
    "keeps a Canvas create on its board through temporary and real routes ($canvasId)",
    async ({ query, canvasId, project }) => {
      searchParams = new URLSearchParams(query);
      projects = project ? [project] : [];
      const tempConvId = "temp:1234567890abcdef1234567890abcdef";
      beginLocalConversationMock.mockReturnValue({
        tempConvId,
        pendingMsgTempId: "pend_canvas",
        createToken: "1234567890abcdef1234567890abcdef",
      });
      vi.mocked(authenticatedFetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "conv_new" }),
      } as unknown as Response);
      renderLanding([], { features: { canvas: true } });
      await waitForWorkspaceSeed();
      typeMessage("Create a session from Canvas");
      fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

      const search = canvasId === "main" ? "" : `?canvas=${canvasId}`;
      await waitFor(() =>
        expect(navigateMock).toHaveBeenCalledWith({
          pathname: `/canvas/c/${encodeURIComponent(tempConvId)}`,
          search,
        }),
      );
      await waitFor(() => expect(hydrateLocalConversationMock).toHaveBeenCalledOnce());
      const hydrateNavigate = hydrateLocalConversationMock.mock.calls[0][7];
      hydrateNavigate("/c/conv_new", { replace: true });
      expect(navigateMock).toHaveBeenLastCalledWith(
        { pathname: "/canvas/c/conv_new", search },
        { replace: true },
      );
      const stillViewing = hydrateLocalConversationMock.mock.calls[0][8];
      const previousUrl = window.location.href;
      try {
        window.history.replaceState({}, "", `/canvas/c/${encodeURIComponent(tempConvId)}${search}`);
        expect(stillViewing()).toBe(true);
        window.history.replaceState({}, "", "/canvas");
        expect(stillViewing()).toBe(false);
      } finally {
        window.history.replaceState({}, "", previousUrl);
      }
    },
  );

  it("returns a server-first Canvas create to its project", async () => {
    searchParams = new URLSearchParams("canvas=proj_alpha&project=Alpha");
    projects = [{ id: "proj_alpha", name: "Alpha" }];
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);
    renderLanding([], { features: { canvas: true } });
    await waitForWorkspaceSeed();
    typeMessage("Create from the project board");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() =>
      expect(navigateMock).toHaveBeenCalledWith({
        pathname: "/canvas/c/conv_new",
        search: "?canvas=proj_alpha",
      }),
    );
  });

  it("ignores a Canvas return parameter when the feature is off", async () => {
    searchParams = new URLSearchParams("canvas=main");
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);
    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("Create a regular session");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/conv_new"));
  });

  it("keeps the Canvas project and draft when a temporary create fails", async () => {
    searchParams = new URLSearchParams("canvas=proj_alpha&project=Alpha");
    projects = [{ id: "proj_alpha", name: "Alpha" }];
    const previousUrl = window.location.href;
    navigateMock.mockImplementation((to: string | { pathname: string; search: string }) => {
      window.history.replaceState({}, "", typeof to === "string" ? to : to.pathname + to.search);
    });
    beginLocalConversationMock.mockReturnValue({
      tempConvId: "temp:1234567890abcdef1234567890abcdef",
      pendingMsgTempId: "pend_canvas",
      createToken: "1234567890abcdef1234567890abcdef",
    });
    removeLocalConversationMock.mockReturnValue(true);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "Host unavailable" }), { status: 503 }),
    );
    try {
      renderLanding([], { features: { canvas: true } });
      await waitForWorkspaceSeed();
      typeMessage("Keep this Canvas draft");
      fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
      await waitFor(() =>
        expect(navigateMock).toHaveBeenLastCalledWith({
          pathname: "/",
          search: "?canvas=proj_alpha&project=Alpha",
        }),
      );
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("Keep this Canvas draft");
      expect(hydrateLocalConversationMock).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState({}, "", previousUrl);
    }
  });

  it.each(["host", "sandbox", "embedded"] as const)(
    "ignores legacy MCP launch preferences in the %s composer",
    async (surface) => {
      localStorage.setItem("triune:last-mcp-services", JSON.stringify(["tracker"]));
      const submitted = vi.fn();
      vi.mocked(authenticatedFetch).mockImplementation(async (path, init) => {
        if (path !== "/v1/sessions" || init?.method !== "POST") {
          throw new Error(`Unexpected request: ${path}`);
        }
        submitted(JSON.parse(String(init.body)));
        return Response.json({ id: "conv_without_launch_mcp" });
      });
      const embedded =
        surface === "embedded"
          ? { draftId: "legacy-mcp", active: true, isCurrent: () => true, onCreated: vi.fn() }
          : undefined;
      renderLanding(
        [],
        { managed_sandboxes_enabled: surface === "sandbox", enabled_connections: ["mcp"] },
        embedded,
      );
      if (surface === "sandbox") {
        selectSandbox();
      } else {
        await waitForWorkspaceSeed();
      }
      expect(screen.queryByTestId("new-chat-landing-mcp-registry-chip")).toBeNull();
      typeMessage("Start with the configured agent");
      const submit = screen.getByTestId("new-chat-landing-submit");
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);
      await waitFor(() => expect(submitted).toHaveBeenCalledOnce());
      const payload = submitted.mock.calls[0][0];
      expect(payload).not.toHaveProperty("mcp_registry_services");
      expect(payload).toHaveProperty("agent_id", agent().id);
      expect(registryRequest).not.toHaveBeenCalled();
      expect(authorizeRegistryService).not.toHaveBeenCalled();
    },
  );

  it("keeps project placement on the provisional and rekeyed conversation", async () => {
    searchParams = new URLSearchParams("project=Alpha");
    projects = [{ id: "proj_alpha", name: "Alpha" }];
    beginLocalConversationMock.mockReturnValue({
      tempConvId: "temp:1234567890abcdef1234567890abcdef",
      pendingMsgTempId: "pend_1",
      createToken: "1234567890abcdef1234567890abcdef",
    });
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("inspect the repo");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    const project = { id: "proj_alpha", name: "Alpha" };
    await waitFor(() =>
      expect(beginLocalConversationMock).toHaveBeenCalledWith(
        "inspect the repo",
        [],
        expect.any(Object),
        project,
        expect.objectContaining({ boundAgentId: "ag_hello", reasoningEffort: null }),
      ),
    );
    await waitFor(() =>
      expect(hydrateLocalConversationMock).toHaveBeenCalledWith(
        "temp:1234567890abcdef1234567890abcdef",
        "conv_new",
        "ag_hello",
        "inspect the repo",
        [],
        "pend_1",
        null,
        navigateMock,
        expect.any(Function),
        project,
        false,
        expect.any(Function),
        undefined,
      ),
    );
  });

  it("posts host_id, workspace and agent_id to /v1/sessions and navigates", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("inspect the repo");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));

    const [url, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/sessions");
    expect(init.method).toBe("POST");
    // The host (auto-selected), seeded workspace and default agent must all
    // reach the server. A missing host_id/workspace would create an unbound
    // session; a wrong agent_id would launch the wrong assistant.
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      agent_id: "ag_hello",
      host_id: "host_1",
      workspace: SEEDED_WORKSPACE,
    });
    expect(body.id).toBeUndefined();
    expect(body.labels).toEqual({
      "triune.client_create_token": expect.stringMatching(/^[0-9a-f]{32}$/),
      ...composerContextToLabels({
        workingDirectory: { kind: "selected", path: SEEDED_WORKSPACE },
        worktree: { kind: "none" },
      }),
    });

    // On success the screen routes to the freshly created session.
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/conv_new"));
  });

  it("resolves a navigate-first create from the exact-token top-level pushed row", async () => {
    let resolveCreate!: (response: Response) => void;
    vi.mocked(authenticatedFetch).mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveCreate = resolve;
      }) as ReturnType<typeof authenticatedFetch>,
    );
    beginLocalConversationMock.mockReturnValue({
      tempConvId: "temp:1234567890abcdef1234567890abcdef",
      pendingMsgTempId: "pend_1",
      createToken: "1234567890abcdef1234567890abcdef",
    });

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("inspect the repo");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() =>
      expect(navigateMock).toHaveBeenCalledWith("/c/temp:1234567890abcdef1234567890abcdef"),
    );
    await waitFor(() => expect(pushMatchers).toHaveLength(1));
    const isOurs = pushMatchers[0]!;
    expect(
      isOurs({
        id: "conv_pushed",
        parent_session_id: null,
        labels: { "triune.client_create_token": "1234567890abcdef1234567890abcdef" },
      }),
    ).toBe(true);
    expect(
      isOurs({
        id: "conv_wrong",
        parent_session_id: null,
        labels: { "triune.client_create_token": "ffffffffffffffffffffffffffffffff" },
      }),
    ).toBe(false);
    expect(isOurs({ id: "conv_missing", parent_session_id: null })).toBe(false);
    expect(
      isOurs({
        id: "conv_child",
        parent_session_id: "conv_parent",
        labels: { "triune.client_create_token": "1234567890abcdef1234567890abcdef" },
      }),
    ).toBe(false);

    act(() =>
      announcePushedSession?.({
        id: "conv_pushed",
        parent_session_id: null,
        labels: { "triune.client_create_token": "1234567890abcdef1234567890abcdef" },
      }),
    );
    await waitFor(() =>
      expect(hydrateLocalConversationMock).toHaveBeenCalledWith(
        "temp:1234567890abcdef1234567890abcdef",
        "conv_pushed",
        "ag_hello",
        "inspect the repo",
        [],
        "pend_1",
        null,
        navigateMock,
        expect.any(Function),
        undefined,
        false,
        expect.any(Function),
        undefined,
      ),
    );
    expect(resolveCreate).toBeTypeOf("function");
  });

  it("keeps a managed create on its temp route until the HTTP response succeeds", async () => {
    let resolveCreate!: (response: Response) => void;
    vi.mocked(authenticatedFetch).mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveCreate = resolve;
      }) as ReturnType<typeof authenticatedFetch>,
    );
    beginLocalConversationMock.mockReturnValue({
      tempConvId: "temp:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      pendingMsgTempId: "pend_managed",
      createToken: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });

    renderLanding([], { managed_sandboxes_enabled: true });
    selectSandbox();
    typeMessage("start a sandbox");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() =>
      expect(navigateMock).toHaveBeenCalledWith("/c/temp:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    );
    expect(pushMatchers).toHaveLength(0);
    expect(hydrateLocalConversationMock).not.toHaveBeenCalled();

    resolveCreate({
      ok: true,
      json: async () => ({ id: "conv_managed" }),
    } as unknown as Response);
    await waitFor(() =>
      expect(hydrateLocalConversationMock).toHaveBeenCalledWith(
        "temp:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "conv_managed",
        "ag_hello",
        "start a sandbox",
        [],
        "pend_managed",
        null,
        navigateMock,
        expect.any(Function),
        undefined,
        false,
        expect.any(Function),
        undefined,
      ),
    );
  });

  it("removes a managed temp conversation when the HTTP response rejects it", async () => {
    let resolveCreate!: (response: Response) => void;
    vi.mocked(authenticatedFetch).mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveCreate = resolve;
      }) as ReturnType<typeof authenticatedFetch>,
    );
    beginLocalConversationMock.mockReturnValue({
      tempConvId: "temp:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      pendingMsgTempId: "pend_managed_fail",
      createToken: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });

    renderLanding([], { managed_sandboxes_enabled: true });
    selectSandbox();
    typeMessage("start a sandbox");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    expect(pushMatchers).toHaveLength(0);

    resolveCreate({
      ok: false,
      status: 503,
      json: async () => ({ detail: "managed launch rejected" }),
    } as unknown as Response);
    await waitFor(() =>
      expect(removeLocalConversationMock).toHaveBeenCalledWith(
        "temp:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      ),
    );
    expect(hydrateLocalConversationMock).not.toHaveBeenCalled();
  });

  it.each(["original task", "corrected task", ""])(
    "returns only the canceled draft after creation fails: %j",
    async (corrected) => {
      const tempConvId = "temp:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      let resolveCreate!: (response: Response) => void;
      vi.mocked(authenticatedFetch).mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveCreate = resolve;
        }) as ReturnType<typeof authenticatedFetch>,
      );
      beginLocalConversationMock.mockReturnValue({
        tempConvId,
        pendingMsgTempId: "pend_cancel",
        createToken: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      });
      renderLanding();
      await waitForWorkspaceSeed();
      typeMessage("original task");
      fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
      await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
      cleanup();

      hasPendingLocalMessageMock.mockReturnValue(false);
      setSessionDraft(tempConvId, { text: corrected, files: [] });
      await act(async () => {
        resolveCreate({
          ok: false,
          status: 503,
          json: async () => ({ detail: "host unavailable" }),
        } as unknown as Response);
      });
      await waitFor(() => expect(removeLocalConversationMock).toHaveBeenCalledWith(tempConvId));

      renderLanding();
      expect(screen.getByTestId("new-chat-landing-input")).toHaveValue(corrected);
      expect(hydrateLocalConversationMock).not.toHaveBeenCalled();
    },
  );

  it("restores the recovered temp-draft files onto the still-mounted landing after a failed create", async () => {
    // The create is rejected while the landing is still on screen, and the
    // optimistic temp conversation accumulated its own draft meanwhile. The
    // recovered draft (submitted draft + temp draft) must be restored onto
    // the live composer — a missing restore would leave only the submitted
    // chip and go red here, unlike the unmount path where the remount
    // re-seeds from the stashed draft either way.
    const tempConvId = "temp:cccccccccccccccccccccccccccccccc";
    let resolveCreate!: (response: Response) => void;
    vi.mocked(authenticatedFetch).mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveCreate = resolve;
      }) as ReturnType<typeof authenticatedFetch>,
    );
    beginLocalConversationMock.mockReturnValue({
      tempConvId,
      pendingMsgTempId: "pend_restore",
      createToken: "cccccccccccccccccccccccccccccccc",
    });

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("original task");
    const submitted = new File(["hello"], "notes.txt", { type: "text/plain" });
    fireEvent.change(screen.getByTestId("new-chat-landing-file-input"), {
      target: { files: [submitted] },
    });
    expect(screen.getByText("notes.txt")).toBeTruthy();
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));

    // A file the landing composer never had lands in the temp draft.
    const carried = new File(["world"], "extra.txt", { type: "text/plain" });
    act(() => {
      setSessionDraft(tempConvId, { text: "more context", files: [carried] });
    });
    await act(async () => {
      resolveCreate({
        ok: false,
        status: 503,
        json: async () => ({ detail: "host unavailable" }),
      } as unknown as Response);
    });

    await waitFor(() => expect(screen.getByText("extra.txt")).toBeTruthy());
    expect(screen.getByText("notes.txt")).toBeTruthy();
    expect(screen.getByTestId("new-chat-landing-input")).toHaveValue(
      "original task\n\nmore context",
    );
  });

  it("keeps a failed create's restored draft when a newer create succeeds", async () => {
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    vi.mocked(authenticatedFetch)
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        }) as ReturnType<typeof authenticatedFetch>,
      )
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        }) as ReturnType<typeof authenticatedFetch>,
      );
    beginLocalConversationMock
      .mockReturnValueOnce({
        tempConvId: "temp:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        pendingMsgTempId: "pend_a",
        createToken: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      })
      .mockReturnValueOnce({
        tempConvId: "temp:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        pendingMsgTempId: "pend_b",
        createToken: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      });

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("restore this draft");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    cleanup();

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("newer successful create");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(2));
    expect(pushMatchers).toHaveLength(2);
    const firstRow = {
      id: "conv_first",
      parent_session_id: null,
      labels: { "triune.client_create_token": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    };
    const secondRow = {
      id: "conv_second",
      parent_session_id: null,
      labels: { "triune.client_create_token": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
    };
    expect(pushMatchers[0]?.(firstRow)).toBe(true);
    expect(pushMatchers[0]?.(secondRow)).toBe(false);
    expect(pushMatchers[1]?.(firstRow)).toBe(false);
    expect(pushMatchers[1]?.(secondRow)).toBe(true);
    cleanup();

    resolveFirst({
      ok: false,
      status: 500,
      json: async () => ({ detail: "first create failed" }),
    } as unknown as Response);
    await waitFor(() =>
      expect(removeLocalConversationMock).toHaveBeenCalledWith(
        "temp:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
    );

    resolveSecond({
      ok: true,
      json: async () => ({ id: "conv_second" }),
    } as unknown as Response);
    await waitFor(() =>
      expect(hydrateLocalConversationMock).toHaveBeenCalledWith(
        "temp:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "conv_second",
        "ag_hello",
        "newer successful create",
        [],
        "pend_b",
        null,
        navigateMock,
        expect.any(Function),
        undefined,
        false,
        expect.any(Function),
        undefined,
      ),
    );

    renderLanding();
    expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("restore this draft");
  });

  it("records the launched workspace under its host without corrupting other recents", async () => {
    // Write-back hygiene for triune:recent-workspaces: the launched path
    // moves to the front of ITS host's list (deduplicated, not appended
    // twice), and other hosts' lists survive untouched. A corrupted or
    // cross-host write here is what later feeds recent[0] into the composer's
    // generic workspace seeding.
    localStorage.setItem(
      RECENT_KEY,
      JSON.stringify({
        host_1: ["/Users/corey/projects/other", SEEDED_WORKSPACE],
        host_2: ["/srv/elsewhere"],
      }),
    );
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    // The auto-seed takes the most-recent path for host_1.
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("other"),
    );
    typeMessage("inspect the repo");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/conv_new"));

    const stored = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "{}") as Record<string, string[]>;
    // Launched path stays a single front entry — re-launching the same
    // workspace must not insert a duplicate or reorder the rest.
    expect(stored.host_1).toEqual(["/Users/corey/projects/other", SEEDED_WORKSPACE]);
    // Another host's recents are untouched by the write-back.
    expect(stored.host_2).toEqual(["/srv/elsewhere"]);
  });

  it("opens the session on the stream's announcement instead of waiting for the create", async () => {
    // POST /v1/sessions doesn't answer until the host has spawned a runner — a
    // process boot, seconds of it — but the session row exists, and is
    // announced on the updates stream, almost immediately. Hold the POST open
    // for the whole test: if the screen still routes, it routed on the
    // announcement, which is the entire point.
    vi.mocked(authenticatedFetch).mockReturnValueOnce(
      new Promise<Response>(() => {}) as ReturnType<typeof authenticatedFetch>,
    );

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("inspect the repo");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(announcePushedSession).not.toBeNull());
    const [, createInit] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const token = JSON.parse(createInit.body as string).labels["triune.client_create_token"];
    act(() =>
      announcePushedSession?.({
        id: "conv_pushed",
        parent_session_id: null,
        labels: { "triune.client_create_token": token },
      }),
    );

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/conv_pushed"));
    // The first message is handed off under the same id. That coupling is why
    // the id has to be RIGHT and not merely early — a wrong one would post the
    // user's message into somebody else's conversation.
    expect(setPendingInitialPromptMock).toHaveBeenCalledWith(
      "conv_pushed",
      expect.objectContaining({ text: "inspect the repo" }),
    );
  });

  it("recognizes only the session it just asked for among the stream's pushes", async () => {
    vi.mocked(authenticatedFetch).mockReturnValueOnce(
      new Promise<Response>(() => {}) as ReturnType<typeof authenticatedFetch>,
    );

    renderLanding(["conv_existing"]);
    await waitForWorkspaceSeed();
    typeMessage("inspect the repo");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(pushMatchers).toHaveLength(1));
    const isOurs = pushMatchers[0]!;
    const [, createInit] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const token = JSON.parse(createInit.body as string).labels["triune.client_create_token"];
    const ours: SessionListWireItem = {
      id: "conv_mine",
      parent_session_id: null,
      labels: { "triune.client_create_token": token },
    };
    expect(isOurs(ours)).toBe(true);

    expect(
      isOurs({
        ...ours,
        labels: { "triune.client_create_token": "ffffffffffffffffffffffffffffffff" },
      }),
    ).toBe(false);
    expect(isOurs({ ...ours, labels: undefined })).toBe(false);
    expect(isOurs({ ...ours, parent_session_id: "conv_parent" })).toBe(false);
  });

  it("shows a busy spinner on the submit button while the create is in flight", async () => {
    // The create awaits the backend (session bootstrap + worktree setup) before
    // navigating, so the landing screen lingers for the whole round-trip. Hold
    // the POST open with a deferred promise to freeze that window, and assert
    // the submit button flips to a busy/spinning state so the click reads as
    // "working", not "frozen". Without feedback the button just goes inert and
    // the message sits in the composer, so the user thinks nothing was sent.
    let resolveCreate!: (res: Response) => void;
    vi.mocked(authenticatedFetch).mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveCreate = resolve;
      }) as ReturnType<typeof authenticatedFetch>,
    );

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("inspect the repo");

    const submit = screen.getByTestId("new-chat-landing-submit");
    // Before submitting, the button is idle: enabled, not busy, arrow (no spin).
    expect(submit).not.toBeDisabled();
    expect(submit).toHaveAttribute("aria-busy", "false");
    expect(submit.querySelector(".animate-spin")).toBeNull();

    fireEvent.click(submit);

    // While the POST is pending the button is disabled + aria-busy, its label
    // reflects the in-flight state, and the spinner icon is mounted.
    await waitFor(() => expect(submit).toBeDisabled());
    expect(submit).toHaveAttribute("aria-busy", "true");
    expect(submit).toHaveAttribute("aria-label", "Starting session");
    expect(submit.querySelector(".animate-spin")).not.toBeNull();
    // Navigation hasn't happened yet — we're still in the "frozen" window.
    expect(navigateMock).not.toHaveBeenCalled();

    // Let the backend respond: the flow completes and navigates away.
    resolveCreate({ ok: true, json: async () => ({ id: "conv_new" }) } as unknown as Response);
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/conv_new"));
  });

  // TRIUNE-FULL-AUDIT-c5cd2aa3e99dda
  it.skip("keeps the seeded working directory when the already-selected host is re-picked", async () => {
    renderLanding();
    await waitForWorkspaceSeed();

    // The first online host auto-selects, so the menu row the user is most
    // likely to click is the one that's already active. Re-picking it must
    // not clear the seeded directory: selectHost used to setWorkspace("")
    // unconditionally, and on a same-host pick none of the seeding effect's
    // inputs (host id, recents, derived home) change, so nothing ever
    // re-filled the field — the chip dropped back to its empty placeholder.
    openHostOptions();
    fireEvent.click(screen.getByTestId("new-chat-landing-host-host_1"));

    expect(screen.getByTestId("new-chat-landing-workspace-chip").textContent).toContain("foo");
  });

  it("does not create a session when Enter is pressed with an empty message", async () => {
    // Host, agent and workspace all seed automatically, so the only thing
    // gating submit is a non-empty message. The Send button is disabled in
    // this state, but Enter calls handleCreate() directly — its guard must
    // mirror canSubmit (the disabled condition) or this path POSTs a
    // blank-prompt session behind the disabled button. Regression for the
    // empty-message bug.
    renderLanding();
    await waitForWorkspaceSeed();

    // Submit button reflects the gate: disabled while the message is empty.
    expect(screen.getByTestId("new-chat-landing-submit")).toBeDisabled();

    // Enter on the empty textarea must be a no-op, not a create.
    fireEvent.keyDown(screen.getByTestId("new-chat-landing-input"), { key: "Enter" });

    // No POST fired and no navigation happened — the guard short-circuited.
    // Before the fix the old guard (host/agent/workspace/creating only) let
    // this through and created an unintended empty session.
    expect(authenticatedFetch).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("does not create a session when Enter confirms active IME composition", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    const input = screen.getByTestId("new-chat-landing-input");
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "オムニジェント" } });

    fireEvent.keyDown(input, { key: "Enter" });
    expect(authenticatedFetch).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/conv_new"));
  });

  it("does not create a session when Enter carries the IME keyCode 229 fallback", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    const input = screen.getByTestId("new-chat-landing-input");
    fireEvent.change(input, { target: { value: "triune" } });

    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(authenticatedFetch).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/conv_new"));
  });

  it("hands the sanitized message to the chatStore, not the create body", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    // Surrounding whitespace + an embedded control char (\x07 bell) prove the
    // screen sanitizes the message before handing it off.
    typeMessage("  - read the README\x07\n  - refactor  ");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));

    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // Anchor on a required field so the absence checks below can't pass
    // vacuously against a malformed/empty body.
    expect(body.agent_id).toBe("ag_hello");
    // The prompt must NOT ride in the create body: for host sessions
    // initial_items are persisted history-only and never fire a turn, so the
    // agent would never respond. It goes through the normal message path from
    // ChatPage instead.
    expect(body.initialPrompt).toBeUndefined();
    expect(body.initial_items).toBeUndefined();

    // It's stashed in the chatStore (keyed by the new conversation id),
    // control-char-stripped with list indentation intact, for ChatPage to send.
    await waitFor(() =>
      expect(setPendingInitialPromptMock).toHaveBeenCalledWith("conv_new", {
        stableId: expect.stringMatching(/^[a-f0-9]{32}$/),
        onAccepted: expect.any(Function),
        text: "  - read the README\n  - refactor",
        skill: null,
        files: [],
      }),
    );
    expect(navigateMock).toHaveBeenCalledWith("/c/conv_new");
  });

  it("stashes the first prompt as the session's optimistic label", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("  read the README\nand refactor  ");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    // The sidebar reads this while the server's seed title is still in
    // flight — same whitespace-collapsed text the seed will carry, so the
    // swap is invisible.
    await waitFor(() =>
      expect(getOptimisticTitle("conv_new")).toBe("read the README and refactor"),
    );
    expect(navigateMock).toHaveBeenCalledWith("/c/conv_new");
  });

  it("carries attached files into the chatStore handoff", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    const file = new File(["x"], "diagram.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("new-chat-landing-file-input"), {
      target: { files: [file] },
    });
    typeMessage("what is in this image?");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    // The picked File rides the pending-prompt handoff so ChatPage's
    // auto-dispatched first turn sends it — files never go in the create
    // body (same reason as the prompt text: initial_items never fire a turn).
    await waitFor(() =>
      expect(setPendingInitialPromptMock).toHaveBeenCalledWith("conv_new", {
        stableId: expect.stringMatching(/^[a-f0-9]{32}$/),
        onAccepted: expect.any(Function),
        text: "what is in this image?",
        skill: null,
        files: [file],
      }),
    );
  });

  it("enables Send for a file-only draft and creates the session without text", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();

    // An attached image alone is a sendable draft: the send path omits the
    // input_text block for blank text, so nothing downstream needs typing.
    const file = new File(["x"], "screenshot.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("new-chat-landing-file-input"), {
      target: { files: [file] },
    });

    const submit = screen.getByTestId("new-chat-landing-submit");
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);

    await waitFor(() =>
      expect(setPendingInitialPromptMock).toHaveBeenCalledWith("conv_new", {
        stableId: expect.stringMatching(/^[a-f0-9]{32}$/),
        onAccepted: expect.any(Function),
        text: "",
        skill: null,
        files: [file],
      }),
    );
  });

  it("hands a bundled-skill first message off as a structured invocation", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);
    setAgents([
      agent({
        skills: [{ name: "review-pr", description: "Review a pull request" }],
      }),
    ]);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("/review-pr 123 focus on auth");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    // The skill payload is what ChatPage's auto-send keys off to post a
    // slash_command instead of a plain message. If matching regressed (or
    // the handoff dropped the skill), the agent would receive literal
    // "/review-pr 123 focus on auth" text — the original bug.
    await waitFor(() =>
      expect(setPendingInitialPromptMock).toHaveBeenCalledWith("conv_new", {
        stableId: expect.stringMatching(/^[a-f0-9]{32}$/),
        onAccepted: expect.any(Function),
        text: "/review-pr 123 focus on auth",
        skill: { name: "review-pr", args: "123 focus on auth" },
        files: [],
      }),
    );
  });

  it("keeps an unknown slash command as plain text (no skill payload)", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);
    setAgents([
      agent({
        skills: [{ name: "review-pr", description: "Review a pull request" }],
      }),
    ]);

    renderLanding();
    await waitForWorkspaceSeed();
    // Unknown names fall through to plain text, as in the session composer.
    typeMessage("/typo do something");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() =>
      expect(setPendingInitialPromptMock).toHaveBeenCalledWith("conv_new", {
        stableId: expect.stringMatching(/^[a-f0-9]{32}$/),
        onAccepted: expect.any(Function),
        text: "/typo do something",
        skill: null,
        files: [],
      }),
    );
  });

  it("keeps slash text plain for native terminal agents", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);
    // A native agent with a (hypothetical) bundled skill of the same name:
    // the vendor CLI interprets slash commands itself, so the handoff must
    // not intercept them even when the name would match.
    setAgents([
      agent({
        id: "ag_claude",
        name: "claude-native-ui",
        display_name: "Claude Code",
        harness: "claude-native",
        skills: [{ name: "review-pr", description: "Review a pull request" }],
      }),
    ]);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("/review-pr 123");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() =>
      expect(setPendingInitialPromptMock).toHaveBeenCalledWith("conv_new", {
        stableId: expect.stringMatching(/^[a-f0-9]{32}$/),
        onAccepted: expect.any(Function),
        text: "/review-pr 123",
        skill: null,
        files: [],
      }),
    );
  });

  it("records the sanitized prompt in composer history for ArrowUp recall in the new chat", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    // Same sanitization vehicle as the chatStore handoff test — the history
    // entry must be the SENT prompt (control-char stripped), so a
    // recall + resend reproduces exactly what was sent.
    typeMessage("  read the README\x07 and refactor  ");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/c/conv_new"));
    // appendPromptHistoryEntry is unmocked, so it really wrote to conv_new's
    // scoped key — the one the chat composer reads once bound to that session.
    const history = JSON.parse(localStorage.getItem(PROMPT_HISTORY_KEY) ?? "[]");
    // The stored entry is the SANITIZED prompt: the \x07 bell is gone (proving
    // sanitizeInitialPrompt ran — a bare trim would have kept it) and the
    // indentation is preserved. So a recall + resend reproduces
    // exactly what was sent, not the raw keystrokes.
    expect(history[0]).not.toContain("\x07");
    expect(history).toEqual(["  read the README and refactor"]);
  });

  it("attaches terminal-wrapper labels when the claude-native agent is chosen", async () => {
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("do the thing");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));

    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // The claude-native session opens terminal-first; these labels are what
    // the UI keys off to render the terminal wrapper. Dropping them would make
    // a native Claude Code session render as a plain chat.
    expect(body.labels).toEqual({
      "triune.ui": "terminal",
      "triune.wrapper": "claude-code-native-ui",
      "triune.client_create_token": expect.stringMatching(/^[0-9a-f]{32}$/),
      ...composerContextToLabels({
        workingDirectory: { kind: "selected", path: SEEDED_WORKSPACE },
        worktree: { kind: "none" },
      }),
    });
  });

  it("attaches terminal-wrapper labels when the antigravity-native agent is chosen", async () => {
    setAgents([
      agent({ id: "ag_agy", name: "antigravity-native-ui", display_name: "Antigravity" }),
    ]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_agy" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("do the thing");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));

    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // antigravity-native opens terminal-first too; the wrapper value is the
    // agent name (unlike claude, whose wrapper is "claude-code-native-ui").
    // The runner/server key off exactly this value to boot the agy terminal.
    expect(body.labels).toEqual({
      "triune.ui": "terminal",
      "triune.wrapper": "antigravity-native-ui",
      "triune.client_create_token": expect.stringMatching(/^[0-9a-f]{32}$/),
      ...composerContextToLabels({
        workingDirectory: { kind: "selected", path: SEEDED_WORKSPACE },
        worktree: { kind: "none" },
      }),
    });
  });

  it("posts --permission-mode <mode> when a non-default mode is picked for claude-native", async () => {
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    // The hand dropdown's selection must travel as Claude's two-token CLI flag.
    pickPermissionOption("bypassPermissions");
    // Permissions stay separate from the agent/model trigger.
    expect(screen.getByTestId("new-chat-landing-agent-select").textContent).not.toContain("(");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // Exactly the two-token flag pair Claude expects. A wrong value (or a
    // bare single token) means the runner would launch claude with the wrong
    // permission mode.
    expect(body.terminal_launch_args).toEqual(["--permission-mode", "bypassPermissions"]);
    expect(
      JSON.parse(localStorage.getItem("triune:last-mode-by-harness") ?? "{}")["claude-native"]
        ?.mode,
    ).toBe("bypassPermissions");
  });

  it("seeds the permission mode from the last pick for claude-native on a new session", async () => {
    // A returning user's last pick for this harness is on record; the new
    // session must auto-fill it (the "Mode:" pill reflects it) and post it
    // WITHOUT the user re-opening the pill.
    localStorage.setItem(
      "triune:last-mode-by-harness",
      JSON.stringify({ "claude-native": { mode: "plan" } }),
    );
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    // Seeded without opening the picker — submitting proves the state was
    // pre-filled from storage and rides along to the create.
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.terminal_launch_args).toEqual(["--permission-mode", "plan"]);
  });

  it.each([
    {
      harness: "codex-native",
      agentName: "codex-native-ui",
      displayName: "Codex",
      mode: "full-access",
      expectedArgs: ["--sandbox", "danger-full-access", "--ask-for-approval", "never"],
    },
    {
      harness: "cursor-native",
      agentName: "cursor-native-ui",
      displayName: "Cursor",
      mode: "plan",
      expectedArgs: ["--mode", "plan"],
    },
    {
      harness: "antigravity-native",
      agentName: "antigravity-native-ui",
      displayName: "Antigravity",
      mode: "skip",
      expectedArgs: ["--dangerously-skip-permissions"],
    },
  ])("seeds the last launched mode for $harness", async (testCase) => {
    localStorage.setItem(
      "triune:last-mode-by-harness",
      JSON.stringify({ [testCase.harness]: { mode: testCase.mode } }),
    );
    setAgents([
      agent({
        id: `ag_${testCase.harness}`,
        name: testCase.agentName,
        display_name: testCase.displayName,
      }),
    ]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: `conv_${testCase.harness}` }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).terminal_launch_args).toEqual(testCase.expectedArgs);
  });

  it("persists the picked permission mode for claude-native so the next session seeds it", async () => {
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    pickPermissionOption("acceptEdits");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    // The successfully-created session leaves its launched mode as the next
    // session's default.
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem("triune:last-mode-by-harness") ?? "{}")["claude-native"]
          ?.mode,
      ).toBe("acceptEdits"),
    );
  });

  it("persists Codex bypass so the next session shows it instead of Default", async () => {
    setAgents([agent({ id: "ag_codex", name: "codex-native-ui", display_name: "Codex" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_codex" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    pickPermissionOption("bypass");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem("triune:last-mode-by-harness") ?? "{}")["codex-native"]
          ?.mode,
      ).toBe("bypass"),
    );

    cleanup();
    renderLanding();
    await waitForWorkspaceSeed();
    fireEvent.pointerDown(screen.getByTestId("new-chat-landing-agent-select"), { button: 0 });
    expect(screen.getByTestId("new-chat-landing-permission-chip")).toHaveAccessibleName(
      "Permission mode: Bypass approvals & sandbox",
    );
  });

  it("does not leak one harness's mode onto another harness", async () => {
    // Codex has a pick on record; selecting Claude Code (no pick) must stay on
    // its default — modes are keyed per harness, not shared.
    localStorage.setItem(
      "triune:last-mode-by-harness",
      JSON.stringify({ "codex-native": { mode: "full-access" } }),
    );
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);

    renderLanding();
    await waitForWorkspaceSeed();
    // Claude's hand menu stays on Manual and never offers Codex approval presets.
    fireEvent.pointerDown(screen.getByTestId("new-chat-landing-agent-select"), { button: 0 });
    expect(screen.getByTestId("new-chat-landing-permission-chip")).toHaveAccessibleName(
      "Permission mode: Manual",
    );
    fireEvent.pointerDown(screen.getByTestId("new-chat-landing-permission-chip"), { button: 0 });
    expect(screen.getByTestId("new-chat-landing-permission-option-default")).toHaveTextContent(
      "Manual",
    );
    expect(screen.queryByTestId("new-chat-landing-permission-option-full-access")).toBeNull();
    expect(screen.queryByTestId("new-chat-landing-permission-option-bypass")).toBeNull();
  });

  it.each(["full-access", "bypass"])("clears Codex %s when switching to OpenCode", async (mode) => {
    // OpenCode declares no mode capability (no permission picker) — `opencode
    // attach` has no permission/sandbox CLI flag, and emitting Codex's
    // `--sandbox`/`--ask-for-approval` presets is exactly what crashed the TUI.
    // So a "Full access" pick on Codex must NOT bleed into OpenCode's launch:
    // switching to OpenCode posts no terminal_launch_args at all.
    setAgents([
      agent({ id: "ag_codex", name: "codex-native-ui", display_name: "Codex" }),
      agent({ id: "ag_opencode", name: "opencode-native-ui", display_name: "OpenCode" }),
    ]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_opencode" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    pickPermissionOption(mode);

    // Switch to OpenCode by clicking its row. It has no mode knobs, so no gear
    // shows for it — its launch posts no terminal_launch_args.
    selectAgent("ag_opencode");
    expect(screen.queryByTestId("new-chat-landing-permission-chip")).toBeNull();

    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.labels?.["triune.wrapper"]).toBe("opencode-native-ui");
    expect(body.labels?.["triune.codex_native.bypass_sandbox"]).toBeUndefined();
    expect(body.terminal_launch_args).toBeUndefined();
  });

  it("keeps a custom ACP selection free of the previous native approval mode", async () => {
    setAgents([
      agent({ id: "ag_codex", name: "codex-native-ui", display_name: "Codex" }),
      agent({
        id: "ag_acp",
        name: "custom",
        display_name: "Custom",
        harness: "acp:custom",
        acpHarness: true,
      }),
    ]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_acp" }),
    } as unknown as Response);
    renderLanding();
    await waitForWorkspaceSeed();
    pickPermissionOption("bypass");
    selectAgent("ag_acp");
    expect(screen.queryByTestId("new-chat-landing-permission-chip")).toBeNull();
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.agent_id).toBe("ag_acp");
    expect(body.labels?.["triune.wrapper"]).toBeUndefined();
    expect(body.labels?.["triune.codex_native.bypass_sandbox"]).toBeUndefined();
    expect(body.terminal_launch_args).toBeUndefined();
  });

  it("records the launched harness so the picker can promote it later", async () => {
    // The picker promotes previously-launched harnesses out of "More"; this is
    // the write half of that contract. OpenCode isn't fully supported, so
    // without this record it would stay behind "More" forever.
    setAgents([
      agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" }),
      agent({ id: "ag_opencode", name: "opencode-native-ui", display_name: "OpenCode" }),
    ]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_opencode" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    expect(localStorage.getItem("triune:recent-harnesses")).toBeNull();

    selectAgent("ag_opencode");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    // Stored under the canonical harness id, not the agent name or wrapper.
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem("triune:recent-harnesses") ?? "[]")).toEqual([
        "opencode-native",
      ]),
    );
  });

  it("does not record a harness when the create fails", async () => {
    // Only a successful launch earns a primary slot — a failed create must not
    // promote the harness the user merely attempted.
    setAgents([agent({ id: "ag_opencode", name: "opencode-native-ui", display_name: "OpenCode" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ detail: "boom" }),
      text: async () => "boom",
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem("triune:recent-harnesses")).toBeNull();
  });

  it("omits terminal_launch_args when permission mode is left at default for claude-native", async () => {
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    // Untouched default mode → the pill reads as just the agent name, with
    // no "(Default)" suffix.
    expect(screen.getByTestId("new-chat-landing-agent-select").textContent).not.toContain("(");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // Anchor on the wrapper label so the absence check below isn't vacuous
    // against a malformed body.
    expect(body.labels?.["triune.wrapper"]).toBe("claude-code-native-ui");
    // "Default" → no flag persisted (undefined is dropped by JSON.stringify),
    // so the runner launches claude with its own default.
    expect(body.terminal_launch_args).toBeUndefined();
  });

  it("posts --dangerously-skip-permissions when the bypass is picked for antigravity-native", async () => {
    setAgents([
      agent({ id: "ag_agy", name: "antigravity-native-ui", display_name: "Antigravity" }),
    ]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_agy" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    pickPermissionOption("skip");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // agy's ONLY pre-emptive control, as a bare single token. Claude's
    // `["--permission-mode", ...]` pair would be rejected by agy, which has no
    // such flag — so assert the exact spelling, not merely "some args".
    expect(body.terminal_launch_args).toEqual(["--dangerously-skip-permissions"]);
    expect(
      JSON.parse(localStorage.getItem("triune:last-mode-by-harness") ?? "{}")["antigravity-native"]
        ?.mode,
    ).toBe("skip");
  });

  it("remembers the launched execution mode for cursor-native", async () => {
    setAgents([agent({ id: "ag_cursor", name: "cursor-native-ui", display_name: "Cursor" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_cursor" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    pickPermissionOption("plan");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).terminal_launch_args).toEqual(["--mode", "plan"]);
    const stored = JSON.parse(localStorage.getItem("triune:last-mode-by-harness") ?? "{}")[
      "cursor-native"
    ];
    expect(stored?.mode).toBe("plan");
  });

  it("omits terminal_launch_args when antigravity-native permissions are left at default", async () => {
    setAgents([
      agent({ id: "ag_agy", name: "antigravity-native-ui", display_name: "Antigravity" }),
    ]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_agy" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // Anchor so the absence check is not vacuous against a malformed body.
    expect(body.labels?.["triune.wrapper"]).toBe("antigravity-native-ui");
    // Untouched → agy keeps its own request-review prompt.
    expect(body.terminal_launch_args).toBeUndefined();
  });

  it("shows a danger banner while the antigravity-native bypass is selected", async () => {
    setAgents([
      agent({ id: "ag_agy", name: "antigravity-native-ui", display_name: "Antigravity" }),
    ]);
    renderLanding();
    await waitForWorkspaceSeed();
    // agy exposes no firing pre-tool hook, so Triune cannot re-gate tools
    // once this is armed — the banner is the only guardrail the user gets.
    expect(screen.queryByTestId("new-chat-landing-agy-skip-banner")).toBeNull();
    pickPermissionOption("skip");
    expect(screen.getByTestId("new-chat-landing-agy-skip-banner")).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("new-chat-landing-agy-skip-banner")).toHaveTextContent(
      "all tool permission prompts disabled",
    );
    pickPermissionOption("default");
    expect(screen.queryByTestId("new-chat-landing-agy-skip-banner")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-62fb99848315a8
  it.skip("omits model + effort on create when the picker is untouched for claude-native", async () => {
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    // No model/effort default is forced: leaving the picker untouched omits
    // both from the create (undefined is dropped by JSON.stringify), so Claude
    // Code launches on its own configured model rather than a UI-forced one.
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.model_override).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-d61297ffd45884
  it.skip("rides a picked model + effort along to create for claude-native", async () => {
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    // Model and effort selections apply directly from the Edit submenu.
    openAgentModels("ag_native");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Opus" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "High" }));
    fireEvent.keyDown(screen.getByTestId("new-chat-landing-agent-models"), { key: "Escape" });
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.model_override).toBe("opus");
    expect(body.reasoning_effort).toBe("high");
  });

  // TRIUNE-FULL-AUDIT-3706489f327fea
  it.skip("rides a triune-setup model along to create for pi-native", async () => {
    setAgents([
      agent({
        id: "ag_pi",
        name: "pi-native-ui",
        display_name: "Pi",
        harness: "pi-native",
      }),
    ]);
    vi.mocked(useHostModelOptions).mockReturnValue({
      data: [
        {
          id: "triune-openai/team.gpt-5-6-sol",
          model: "triune-openai/team.gpt-5-6-sol",
          displayName: "GPT 5.6 Sol",
        },
        {
          id: "triune/claude-sonnet-4-6",
          model: "triune/claude-sonnet-4-6",
          displayName: "Claude Sonnet 4.6",
        },
      ],
      isLoading: false,
    } as unknown as ReturnType<typeof useHostModelOptions>);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_pi" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    openAgentModels("ag_pi");
    const fullNameRow = document.querySelector(
      '[data-testid="new-chat-landing-agent-model-triune-openai/team.gpt-5-6-sol"]',
    );
    expect(fullNameRow).not.toBeNull();
    expect(fullNameRow).toHaveTextContent("GPT 5.6 Sol");
    expect(fullNameRow).toHaveAttribute("title", "triune-openai/team.gpt-5-6-sol");
    fireEvent.change(screen.getByTestId("new-chat-landing-agent-model-search"), {
      target: { value: "gpt sol" },
    });
    expect(screen.getByText("GPT 5.6 Sol")).toBeInTheDocument();
    expect(screen.queryByText("Claude Sonnet 4.6")).toBeNull();
    fireEvent.click(screen.getByText("GPT 5.6 Sol"));
    fireEvent.keyDown(screen.getByTestId("new-chat-landing-agent-models"), { key: "Escape" });
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.model_override).toBe("triune-openai/team.gpt-5-6-sol");
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.labels?.["triune.wrapper"]).toBe("pi-native-ui");
    expect(
      JSON.parse(localStorage.getItem("triune:last-mode-by-harness") ?? "{}")["pi-native"]?.model,
    ).toBe("triune-openai/team.gpt-5-6-sol");
  });

  // TRIUNE-FULL-AUDIT-e1ec299d952180
  it.skip("seeds the model + effort from the last pick for claude-native on a new session", async () => {
    // A returning user's last model/effort pick for this harness is on record;
    // the new session must auto-fill it and post it WITHOUT re-opening the
    // picker — the same remember-your-pick behavior the permission mode has.
    localStorage.setItem(
      "triune:last-mode-by-harness",
      JSON.stringify({ "claude-native": { model: "opus", effort: "high" } }),
    );
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.model_override).toBe("opus");
    expect(body.reasoning_effort).toBe("high");
  });

  // TRIUNE-FULL-AUDIT-a1fbdfa0ea25f8
  it.skip("clears remembered model + effort when both create-composer picks return to Default", async () => {
    localStorage.setItem(
      "triune:last-mode-by-harness",
      JSON.stringify({ "claude-native": { model: "opus", effort: "high" } }),
    );
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    openAgentModels("ag_native");
    expect(screen.getByTestId("new-chat-landing-agent-model-opus")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByTestId("new-chat-landing-agent-effort-high")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    fireEvent.click(screen.getByTestId("new-chat-landing-agent-model-default"));
    fireEvent.click(screen.getByTestId("new-chat-landing-agent-effort-default"));
    const stored = JSON.parse(localStorage.getItem("triune:last-mode-by-harness") ?? "{}")[
      "claude-native"
    ];
    expect(stored?.model).toBe("");
    expect(stored?.effort).toBe("");

    fireEvent.keyDown(screen.getByTestId("new-chat-landing-agent-models"), { key: "Escape" });
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.model_override).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("persists a picked model for claude-native, preserving the stored effort", async () => {
    // Effort is already on record. Picking only the model must merge — not
    // clobber — so the next session seeds BOTH from storage.
    localStorage.setItem(
      "triune:last-mode-by-harness",
      JSON.stringify({ "claude-native": { effort: "high" } }),
    );
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    openAgentModels("ag_native");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Opus" }));
    fireEvent.keyDown(screen.getByTestId("new-chat-landing-agent-models"), { key: "Escape" });
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));

    // The launched snapshot contains both the new model and seeded effort.
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("triune:last-mode-by-harness") ?? "{}")[
        "claude-native"
      ];
      expect(stored?.model).toBe("opus");
      expect(stored?.effort).toBe("high");
    });
  });

  // TRIUNE-FULL-AUDIT-af41f129b88cc5
  it.skip("ignores a retired stored model id and omits the override on create", async () => {
    // A stale stored model no longer in the picker's vocab must not ride along —
    // resolve to unselected so the create never posts a dead model id (and the
    // valid stored effort still seeds).
    localStorage.setItem(
      "triune:last-mode-by-harness",
      JSON.stringify({ "claude-native": { model: "ancient-model", effort: "high" } }),
    );
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.model_override).toBeUndefined();
    expect(body.reasoning_effort).toBe("high");
  });

  // TRIUNE-FULL-AUDIT-65ddde857784b2
  it.skip("omits model_override / reasoning_effort for a non-claude-native agent", async () => {
    // hello_world (harness null) has no permission-mode capability, so the
    // model/effort picker never renders and the create carries no model/effort.
    setAgents([agent()]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_x" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    expect(screen.queryByTestId("new-chat-landing-model-trigger")).toBeNull();
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.model_override).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("posts sandbox + approval args when a non-default preset is picked for codex-native", async () => {
    setAgents([agent({ id: "ag_codex", name: "codex-native-ui", display_name: "Codex" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_codex" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    pickPermissionOption("full-access");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.terminal_launch_args).toEqual([
      "--sandbox",
      "danger-full-access",
      "--ask-for-approval",
      "never",
    ]);
    expect(
      JSON.parse(localStorage.getItem("triune:last-mode-by-harness") ?? "{}")["codex-native"]?.mode,
    ).toBe("full-access");
  });

  it("omits terminal_launch_args when approval mode is left at default for codex-native", async () => {
    setAgents([agent({ id: "ag_codex", name: "codex-native-ui", display_name: "Codex" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_codex" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    expect(screen.getByTestId("new-chat-landing-agent-select").textContent).not.toContain("(");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.labels?.["triune.wrapper"]).toBe("codex-native-ui");
    expect(body.terminal_launch_args).toBeUndefined();
  });

  it("posts harness_override when a brain harness is picked from the harness menu", async () => {
    // polly's spec declares claude-sdk; the harness dropdown offers the
    // override set.
    setAgents([
      agent({ id: "ag_polly", name: "polly", display_name: "Polly", harness: "claude-sdk" }),
    ]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    // Open Polly's inline config and pick the Pi harness.
    openAgentConfig("ag_polly");
    pickSelectOption("new-chat-landing-config-harness", "Pi");
    closeAgentConfig();
    expect(screen.getByTestId("new-chat-landing-agent-select").textContent).not.toContain("(");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // The pick must travel at create time — the harness spawns on the first
    // turn, so there is no later surface to apply it.
    expect(body.harness_override).toBe("pi");
    expect(body.agent_id).toBe("ag_polly");
  });

  it("omits harness_override and shows the spec default when no harness is picked", async () => {
    setAgents([
      agent({ id: "ag_polly", name: "polly", display_name: "Polly", harness: "claude-sdk" }),
    ]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    // With no explicit pick the pill shows the agent and its declared SDK.
    expect(screen.getByTestId("new-chat-landing-agent-select").textContent).toContain("Polly");
    expect(screen.getByTestId("new-chat-landing-agent-select").textContent).toContain("Claude SDK");
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // Default kept → no override sent, so the session tracks the agent
    // spec's declared harness even if the bundle updates later.
    expect(body.harness_override).toBeUndefined();
  });

  it("re-picking the spec default clears a previous harness override", async () => {
    setAgents([
      agent({ id: "ag_polly", name: "polly", display_name: "Polly", harness: "claude-sdk" }),
    ]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    // Pick Pi, then change mind back to the spec default (Claude SDK).
    openAgentConfig("ag_polly");
    pickSelectOption("new-chat-landing-config-harness", "Pi");
    closeAgentConfig();
    openAgentConfig("ag_polly");
    pickSelectOption("new-chat-landing-config-harness", "Claude SDK");
    closeAgentConfig();
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // Re-picking the default must CLEAR the override (not post it
    // explicitly) so the session tracks the spec like an untouched one.
    expect(body.harness_override).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-4767bf9b7348a5
  it.skip("no longer renders a standalone smart-routing composer toggle", async () => {
    // Smart Routing belongs in the model menu, not a separate composer toggle.
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    renderLanding();
    await waitForWorkspaceSeed();
    expect(screen.queryByTestId("cost-toggle-trigger")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-e1a620ce34fb9b
  it.skip("renders the inline config surface without a gray tray or top border", async () => {
    setAgents([
      agent({ id: "ag_polly", name: "polly", display_name: "Polly", harness: "claude-sdk" }),
    ]);
    renderLanding();
    await waitForWorkspaceSeed();
    openAgentConfig("ag_polly");

    const configMenu = screen.getAllByRole("menu").at(-1);
    expect(configMenu).toHaveClass("composer-agent-config-menu");
    expect(configMenu?.className).not.toMatch(/bg-muted|border-t/);
    expect(screen.queryByTestId("new-chat-landing-config-save")).toBeNull();
  });

  it("omits cost_control_mode_override when Smart Routing is left unpicked", async () => {
    setAgents([agent({ id: "ag_native", name: "claude-native-ui", display_name: "Claude Code" })]);
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_native" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("go");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    // Anchor on a required field so the absence check can't pass vacuously.
    expect(body.agent_id).toBe("ag_native");
    // Unset = defer to the spec default; the field must be absent.
    expect(body.cost_control_mode_override).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-731d2c9a1d4448
  it.skip("reveals the base-branch field only after a branch name is entered", () => {
    renderLanding();
    openWorktree();
    // Base ref is meaningless without a worktree, so it stays hidden until the
    // user names a branch — then it appears.
    expect(screen.queryByTestId("new-chat-landing-base-branch-input")).toBeNull();
    fireEvent.change(screen.getByTestId("new-chat-landing-branch-input"), {
      target: { value: "feature/login" },
    });
    expect(screen.getByTestId("new-chat-landing-base-branch-input")).toBeInTheDocument();
  });

  // The base branch auto-fills from the Settings › Git default when the user
  // names a new-worktree branch, and is then left to the user: any edit
  // (including clearing it) stands, even when the dropdown is reopened. Only
  // clearing the branch name — starting the worktree over — re-arms the
  // auto-fill so the next named branch seeds from the current default again.
  describe("base-branch field seeding", () => {
    const baseInput = () =>
      screen.getByTestId("new-chat-landing-base-branch-input") as HTMLInputElement;
    const setBranch = (value: string) =>
      fireEvent.change(screen.getByTestId("new-chat-landing-branch-input"), {
        target: { value },
      });
    const reopen = async () => {
      await applyWorktree();
      openWorktree();
    };

    // TRIUNE-FULL-AUDIT-fd720abaebdd40
    it.skip("auto-fills from the stored default when a branch is named", () => {
      localStorage.setItem("triune:default-base-branch", "main");
      renderLanding();
      openWorktree();
      setBranch("feature/login");
      expect(baseInput().value).toBe("main");
    });

    it("leaves the field blank when no default is stored, and lets the user type", () => {
      renderLanding();
      openWorktree();
      setBranch("feature/login");
      expect(baseInput().value).toBe("");

      // The user can type freely; it doesn't touch the setting.
      fireEvent.change(baseInput(), { target: { value: "whatever" } });
      expect(baseInput().value).toBe("whatever");
      expect(localStorage.getItem("triune:default-base-branch")).toBeNull();
    });

    // TRIUNE-FULL-AUDIT-c48e0c26f68245
    it.skip("keeps a base the user CLEARED, even after reopening the dialog", async () => {
      // The reported bug: explicitly emptying the base must stick — reopening
      // the dropdown must not re-fill it from the default.
      localStorage.setItem("triune:default-base-branch", "main");
      renderLanding();
      openWorktree();
      setBranch("feature/login");
      expect(baseInput().value).toBe("main");

      fireEvent.change(baseInput(), { target: { value: "" } });
      expect(baseInput().value).toBe("");

      await reopen();
      expect(baseInput().value).toBe("");
    });

    // TRIUNE-FULL-AUDIT-d41090ef4d3cc8
    it.skip("keeps a base the user typed, even after reopening the dialog", async () => {
      localStorage.setItem("triune:default-base-branch", "main");
      renderLanding();
      openWorktree();
      setBranch("feature/login");
      fireEvent.change(baseInput(), { target: { value: "release/2.0" } });

      await reopen();
      // The user's choice stands — not re-seeded from the default.
      expect(baseInput().value).toBe("release/2.0");
    });

    // TRIUNE-FULL-AUDIT-1d2687911b4bfd
    it.skip("re-arms auto-fill when the branch name is cleared and re-entered", () => {
      localStorage.setItem("triune:default-base-branch", "main");
      renderLanding();
      openWorktree();
      setBranch("feature/login");
      fireEvent.change(baseInput(), { target: { value: "custom" } });
      expect(baseInput().value).toBe("custom");

      // Clear the branch name (start the worktree over) — the base field goes
      // away and the auto-fill re-arms.
      setBranch("");
      // Name a branch again: seeds fresh from the current default.
      setBranch("feature/other");
      expect(baseInput().value).toBe("main");
    });

    // TRIUNE-FULL-AUDIT-1da389bd9058aa
    it.skip("seeds from the current default after it changes, on a re-entered branch", () => {
      localStorage.setItem("triune:default-base-branch", "main");
      renderLanding();
      openWorktree();
      setBranch("feature/login");
      expect(baseInput().value).toBe("main");

      // Change the setting, then start the worktree over.
      act(() => writeDefaultBaseBranch("develop"));
      setBranch("");
      setBranch("feature/other");
      expect(baseInput().value).toBe("develop");
    });
  });

  it("posts the stored default base branch without the user touching the field", async () => {
    localStorage.setItem("triune:default-base-branch", "main");
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    openWorktree();
    fireEvent.change(screen.getByTestId("new-chat-landing-branch-input"), {
      target: { value: "feature/login" },
    });
    await applyWorktree();
    typeMessage("start the branch");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    // The auto-filled default reaches the server just like a typed base would.
    const body = JSON.parse(init.body as string);
    expect(body.git).toEqual({ branch_name: "feature/login", base_branch: "main" });
  });

  it("posts git.branch_name and git.base_branch when both are provided", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    openWorktree();
    fireEvent.change(screen.getByTestId("new-chat-landing-branch-input"), {
      target: { value: "feature/login" },
    });
    fireEvent.change(screen.getByTestId("new-chat-landing-base-branch-input"), {
      target: { value: "main" },
    });
    await applyWorktree();
    typeMessage("start the branch");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    // Both the new branch and its base must reach the server so the host
    // creates the worktree off the requested ref, not HEAD.
    const body = JSON.parse(init.body as string);
    expect(body.git).toEqual({ branch_name: "feature/login", base_branch: "main" });
  });

  it("omits base_branch when blank so the host branches from current HEAD", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    openWorktree();
    fireEvent.change(screen.getByTestId("new-chat-landing-branch-input"), {
      target: { value: "feature/login" },
    });
    await applyWorktree();
    typeMessage("start the branch");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    // No base_branch key (undefined is dropped by JSON.stringify) → the host
    // falls back to the source repo's current HEAD.
    const body = JSON.parse(init.body as string);
    expect(body.git).toEqual({ branch_name: "feature/login" });
  });

  it("surfaces the server's reason and does not navigate on a failed create", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ detail: "host is offline" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("inspect the repo");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    // The error message is shown inline, and we stay on the landing page (no
    // navigation to a session that wasn't created).
    await waitFor(() =>
      expect(screen.getByTestId("new-chat-landing-error").textContent).toContain("host is offline"),
    );
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("remembers the launched agent and preselects it on the next visit", async () => {
    vi.mocked(getCurrentUserId).mockReturnValue("viewer@example.test");
    setAgents([agent(), agent({ id: "ag_two", name: "second_agent", display_name: "Second" })]);

    renderLanding();
    await waitForWorkspaceSeed();
    selectAgent("ag_two");
    expect(readLastAgentId()).toBeNull();
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_first" }),
    } as unknown as Response);
    typeMessage("first");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));
    await waitFor(() => expect(readLastAgentId()).toBe("ag_two"));

    // A fresh mount (the "next visit") must start on the remembered agent:
    // submitting without touching the picker posts ag_two, not the
    // catalog-default ag_hello.
    cleanup();
    resetLandingDraft();
    vi.mocked(authenticatedFetch).mockClear();
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);
    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("again");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).agent_id).toBe("ag_two");
  });

  it("falls back to the default agent when the remembered id is no longer listed", async () => {
    vi.mocked(getCurrentUserId).mockReturnValue("viewer@example.test");
    // A persisted pick can outlive its agent (unregistered between visits).
    // The stale id must lose to the catalog default — not yield an unusable
    // composer or post a dangling agent_id.
    writeLastAgentId("ag_gone");
    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: "conv_new" }),
    } as unknown as Response);

    renderLanding();
    await waitForWorkspaceSeed();
    typeMessage("inspect the repo");
    fireEvent.click(screen.getByTestId("new-chat-landing-submit"));

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    const [, init] = vi.mocked(authenticatedFetch).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).agent_id).toBe("ag_hello");
  });
});

describe("sanitizeInitialPrompt", () => {
  // TRIUNE-FULL-AUDIT-b31a3e94a159a4
  it.skip.each([
    ["trims trailing whitespace and preserves indentation", "  hello  ", "  hello"],
    ["still trims native slash commands", "  /side explain this  ", "/side explain this"],
    // \n and \t must survive — multi-line prompts depend on it.
    ["preserves newlines and tabs", "line1\n\tline2", "line1\n\tline2"],
    // C0/C1 controls (bell \x07, NUL \x00, DEL \x7f) corrupt tmux
    // send-keys for native terminal agents, so they're stripped.
    ["strips embedded control chars", "a\x07b\x00c\x7fd", "abcd"],
    // Whitespace-only must collapse so the caller sends nothing.
    ["collapses whitespace-only to empty", "  \n\t ", ""],
    ["returns empty for empty input", "", ""],
  ])("%s", (_label, input, expected) => {
    expect(sanitizeInitialPrompt(input)).toBe(expected);
  });
});

describe("create-session input on touch-primary devices", () => {
  it("Enter inserts a newline instead of submitting when the pointer is coarse", async () => {
    // Phones have no practical Shift+Enter, so an Enter-submit in the
    // create-session composer was an unrecoverable accidental send. On
    // coarse-pointer devices the composer must let Enter fall through to the
    // textarea's native newline; sending stays an explicit tap.
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      query.includes("pointer: coarse")
        ? ({
            matches: true,
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          } as MediaQueryList)
        : ({
            matches: false,
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          } as MediaQueryList),
    );

    try {
      renderLanding();
      await waitForWorkspaceSeed();
      const input = screen.getByTestId("new-chat-landing-input");
      fireEvent.change(input, { target: { value: "first line of a long prompt" } });

      fireEvent.keyDown(input, { key: "Enter" });

      // No session was created and no navigation happened: Enter was not
      // intercepted, so the composer still holds the user's draft.
      expect(authenticatedFetch).not.toHaveBeenCalled();
      expect(navigateMock).not.toHaveBeenCalled();

      fireEvent.focus(screen.getByTestId("new-chat-landing-submit"));
      expect(screen.queryByRole("tooltip")).toBeNull();
    } finally {
      matchMediaSpy.mockRestore();
    }
  });
});
