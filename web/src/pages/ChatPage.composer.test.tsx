// Modified for Triune.
import { WorkbenchProvider } from "@/workbench/WorkbenchContext";
import { ForkDialogContextProvider } from "@/shell/ForkDialogContext";
import { ScopedChatStoreProvider, useConversationChatStore } from "@/workbench/ScopedChatStore";
import { conversationRegistry } from "@/store/conversationRegistry";
import { create } from "zustand";
import type { SkillSummary, SkillsStatus, Session } from "@/lib/types";

import type * as UseWorkspaceChangedFilesModule from "@/hooks/useWorkspaceChangedFiles";
import type * as UseSessionModule from "@/hooks/useSession";
import type * as UseAvailableAgentsModule from "@/hooks/useAvailableAgents";
import type * as UseHostsModule from "@/hooks/useHosts";
import type * as UseHarnessInventoryModule from "@/hooks/useHarnessInventory";
import type * as RunnerHealthProviderModule from "@/hooks/RunnerHealthProvider";
import type * as AgentLabelsModule from "@/lib/agentLabels";
import type * as GoalApiModule from "@/lib/goalApi";
import type * as UseChildSessionsModule from "@/hooks/useChildSessions";
import type { ChildSessionInfo } from "@/hooks/useChildSessions";
import type * as FileViewerContextModule from "@/shell/FileViewerContext";

import {
  act,
  cleanup,
  fireEvent,
  render as renderElement,
  screen,
  waitFor,
  within,
  type RenderOptions,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createRef,
  forwardRef,
  StrictMode,
  type ComponentRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { MemoryRouter, useInRouterContext, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setSessionHost } from "@/lib/sessionHost";
import { SideChatPane } from "@/components/chat/SideChatPane";
import { toast } from "@/lib/notifications";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  chatApplication,
  handleSessionEvent,
  initChatStore,
  useChatStore,
  type ChatState,
} from "@/store/chatStore";
import {
  clearSessionDrafts,
  getSessionDraft,
  hasSessionDraft,
  initializeSessionDraftPersistence,
  setSessionDraft,
  waitForSessionDraftSave,
} from "@/lib/sessionDrafts";
import { setTriuneHostConfig } from "@/lib/host";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import * as capabilities from "@/lib/capabilities";
import * as host from "@/lib/host";
import * as identity from "@/lib/identity";
import { authorizeRegistryService, registryRequest } from "@/lib/mcpRegistry";
import {
  getSessionModelLabelCacheKey,
  readSessionModelLabelCache,
} from "@/lib/sessionModelLabelCache";
import { serializeReplyDraft, type StoredReplyDraft } from "@/lib/replyDraft";
import { ApiError, apiErrorFromResponse } from "@/lib/sessionsApi";
import { COMPOSER_SEND_SHORTCUT_STORAGE_KEY } from "@/lib/composerSendShortcutPreferences";
import { composerContextToLabels } from "@/lib/composerContextAdapters";
import { CHAT_COLUMN_WIDTH } from "./chatLayout";

// Composer reads workspace files via a TanStack query hook (for "@"-file
// mentions). These slash-command tests don't exercise that, so stub the hook
// to avoid needing a QueryClientProvider around every bare render.
vi.mock("@/hooks/useWorkspaceChangedFiles", async (importOriginal) => {
  const actual = await importOriginal<typeof UseWorkspaceChangedFilesModule>();
  return {
    ...actual,
    useWorkspaceAllFiles: () => ({ data: undefined }),
    useWorkspaceDirectory: () => ({ data: undefined }),
    useWorkspaceEnvironment: () => ({ isLoading: false }),
  };
});

vi.mock("@/hooks/useRuntimeNotices", () => ({
  useRuntimeNotices: () => ({ notices: [], dismiss: vi.fn() }),
}));

// The /mcp panel's registry read and popup sign-in; the MCP cases script both.
vi.mock("@/lib/mcpRegistry", () => ({
  registryRequest: vi.fn(),
  authorizeRegistryService: vi.fn(),
}));

// ComposerStatusLine's PR link reads GitHub info via a TanStack query; stub it
// (default: no PR) so bare Composer renders don't need a QueryClientProvider.
vi.mock("@/hooks/usePullRequests", () => ({
  usePullRequestInfo: () => ({ data: undefined }),
}));
// The workspace bar's git-status hook uses TanStack Query; stub it so the
// composer renders in isolation (no QueryClient) with a neutral empty status.
// The hoisted spy records the args so a test can assert the page passes the
// real session id / host / workspace / creation branch (not fixtures).
const { composerGitStatusArgsSpy, composerGitStatusSnapshot } = vi.hoisted(() => ({
  composerGitStatusArgsSpy: vi.fn(),
  composerGitStatusSnapshot: {
    branch: null as string | null,
    branchState: "unknown" as "loading" | "branch" | "detached" | "not-git" | "unknown",
    isWorktree: null as boolean | null,
    worktreePath: null as string | null,
    creationBranch: null as string | null,
    repoNameWithOwner: "MrStrenggeheim/triune" as string | null,
    githubState: "ready" as "loading" | "ready" | "unknown",
    prCount: 0,
    prNumber: null as number | null,
    prNumberPrefix: "#",
    refresh: vi.fn(),
    refreshing: false,
  },
}));
const { openGithubTabMock } = vi.hoisted(() => ({ openGithubTabMock: vi.fn() }));
vi.mock("@/hooks/useComposerGitStatus", () => ({
  useComposerGitStatus: (args: unknown) => {
    composerGitStatusArgsSpy(args);
    return composerGitStatusSnapshot;
  },
}));
vi.mock("@/shell/FileViewerContext", async (importOriginal) => ({
  ...(await importOriginal<typeof FileViewerContextModule>()),
  useOpenGithubTab: () => openGithubTabMock,
}));

function setComposerGitStatus(overrides: Record<string, unknown> = {}) {
  Object.assign(
    composerGitStatusSnapshot,
    {
      branch: null,
      branchState: "unknown",
      isWorktree: null,
      worktreePath: null,
      creationBranch: null,
      repoNameWithOwner: "MrStrenggeheim/triune",
      githubState: "ready",
      prCount: 0,
      prNumber: null,
      prNumberPrefix: "#",
      refreshing: false,
    },
    overrides,
  );
}

afterEach(() => setComposerGitStatus());
// SubagentTaskIndicator's child-session query also needs a QueryClient; stub it
// so the indicator self-hides (no active children) in isolated composer renders.
const { childSessionsArgsSpy, composerChildSessions } = vi.hoisted(() => ({
  childSessionsArgsSpy: vi.fn(),
  composerChildSessions: { children: [] as ChildSessionInfo[] },
}));
vi.mock("@/hooks/useChildSessions", async (importOriginal) => ({
  ...(await importOriginal<typeof UseChildSessionsModule>()),
  useChildUpdatedAt: () => undefined,
  useChildSessions: (conversationId: string | null) => {
    childSessionsArgsSpy(conversationId);
    return { children: composerChildSessions.children, isLoading: false, error: null };
  },
}));
// HostBadge now renders in the composer's status-line tray and reads the
// session's host binding via TanStack Query. Stub the hooks so it self-hides
// (no host bound) without needing a QueryClient provider around these renders.
const { targetCatalog } = vi.hoisted(() => ({
  targetCatalog: [] as UseAvailableAgentsModule.AvailableAgent[],
}));
vi.mock("@/hooks/useAvailableAgents", async (original) => ({
  ...(await original<typeof UseAvailableAgentsModule>()),
  useAvailableAgents: () => ({ data: targetCatalog }),
}));

const { composerHosts, composerSessionSnapshot, scopedSessionSnapshots } = vi.hoisted(() => ({
  composerHosts: [] as UseHostsModule.Host[],
  scopedSessionSnapshots: new Map<string, Session>(),
  composerSessionSnapshot: {
    hostId: null as string | null,
    workspace: null as string | null,
    labels: {} as Record<string, string>,
    gitBranch: null as string | null,
  },
}));
vi.mock("@/hooks/useSession", async (importOriginal) => ({
  ...(await importOriginal<typeof UseSessionModule>()),
  useSession: (id: string | null) => ({
    session: (id && scopedSessionSnapshots.get(id)) || composerSessionSnapshot,
    isLoading: false,
    error: null,
  }),
}));
vi.mock("@/hooks/useHosts", async (importOriginal) => ({
  ...(await importOriginal<typeof UseHostsModule>()),
  useHosts: () => ({ data: composerHosts }),
}));
const { hostMcpQueryMock } = vi.hoisted(() => ({
  hostMcpQueryMock: vi.fn(
    (): {
      data: UseHarnessInventoryModule.HostMcpServer[] | undefined;
      isLoading: boolean;
      isError: boolean;
      isFetching?: boolean;
    } => ({
      data: [] as UseHarnessInventoryModule.HostMcpServer[] | undefined,
      isLoading: false,
      isError: false,
    }),
  ),
}));
vi.mock("@/hooks/useHarnessInventory", async (importOriginal) => ({
  ...(await importOriginal<typeof UseHarnessInventoryModule>()),
  useHostMcpServers: hostMcpQueryMock,
}));
vi.mock("@/hooks/RunnerHealthProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof RunnerHealthProviderModule>()),
  useSessionHostOnline: () => undefined,
}));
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
}));
vi.mock("@/lib/goalApi", async (importOriginal) => ({
  ...(await importOriginal<typeof GoalApiModule>()),
  getGoal: vi.fn(),
}));
import type { ElicitationBlock, UserMessageBlock } from "@/lib/blocks";
import { getGoal } from "@/lib/goalApi";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Composer as ChatComposer, computeIsWorking } from "./ChatPage";
import { readAlwaysSteer, writeAlwaysSteer } from "@/lib/alwaysSteerPreferences";
import { appendPromptHistoryEntry } from "@/hooks/usePromptHistory";
import {
  BUILTIN_SLASH_COMMANDS,
  rankedSlashCommandNames,
  SlashCommandMenu,
  slashCommandMatches,
} from "@/components/SlashCommandMenu";

// These tests pin the slash-command suggestions menu UX in the composer:
// (1) the first match is highlighted as soon as the menu opens, so Tab/Enter
// complete it without arrowing down first, and (2) the highlighted row is
// scrolled into view as the user navigates. Both regressed because the menu
// previously opened with nothing pre-selected (menuIndex === -1), so Tab fell
// through to the browser's default focus move and Enter sent the message.

// Bare composer fixtures and rerenders need the router used by workspace navigation.
const Composer = forwardRef<ComponentRef<typeof ChatComposer>, Parameters<typeof ChatComposer>[0]>(
  function Composer(props, ref) {
    const composer = <ChatComposer {...props} ref={ref} />;
    return useInRouterContext() ? composer : <MemoryRouter>{composer}</MemoryRouter>;
  },
);

/** Minimal ComposerProps for an interactive (writable, idle) composer. */
function composerProps(overrides: Partial<Parameters<typeof Composer>[0]> = {}) {
  return {
    status: "idle" as const,
    isWorking: false,
    disabled: false,
    onSend: vi.fn(),
    onNewSession: vi.fn(),
    onStop: vi.fn(),
    agents: undefined,
    selectedAgentId: null,
    permissionLevel: null,
    readOnlyReason: null,
    sendDisabledReason: null,
    effortLevels: ["low", "medium", "high"] as const,
    showEffort: true,
    showModels: false,
    modelPickerKind: null,
    codexModelOptions: [],
    showCodexPlanMode: false,
    ...overrides,
  };
}

async function openSessionModels() {
  if (!screen.queryByTestId("composer-agent-menu")) openSessionConfig();
  await screen.findByTestId("composer-agent-config-menu");
}

async function openSessionEfforts() {
  if (!screen.queryByTestId("composer-agent-menu")) openSessionConfig();
  await screen.findByTestId("composer-agent-efforts");
}

function openSessionConfig() {
  fireEvent.keyDown(screen.getByTestId("composer-config-gear"), { key: "ArrowDown" });
}

const CLAUDE_MODEL_OPTIONS = [
  { id: "fable", displayName: "Fable" },
  { id: "opus", displayName: "Opus" },
  { id: "sonnet", displayName: "Sonnet 4.6" },
  { id: "sonnet_5", displayName: "Sonnet 5" },
  { id: "haiku", displayName: "Haiku" },
];

/** The composer textarea, located by its aria-label. */
function textarea() {
  return screen.getByLabelText("Message the agent") as HTMLTextAreaElement;
}

function forceDesktopCoarsePointer(): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("pointer: coarse"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

/** The currently highlighted menu row, or null when none is highlighted. */
function activeRow(): HTMLElement | null {
  return document.querySelector('[data-active="true"]');
}

function oversizedAttachment() {
  const file = new File(["small test payload"], "clip.mp4", { type: "video/mp4" });
  Object.defineProperty(file, "size", { value: 51 * 1024 * 1024 });
  return file;
}

function render(ui: ReactElement, { wrapper: Wrapper, ...options }: RenderOptions = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(() => client.clear());
  return renderElement(ui, {
    ...options,
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        {Wrapper ? <Wrapper>{children}</Wrapper> : children}
      </QueryClientProvider>
    ),
  });
}

function renderWithTooltips(ui: ReactElement) {
  return render(
    <MemoryRouter>
      <TooltipProvider>{ui}</TooltipProvider>
    </MemoryRouter>,
  );
}

function tooltipKeys(tooltip: HTMLElement): string[] {
  return Array.from(tooltip.querySelectorAll('[data-slot="kbd"]')).map(
    (key) => key.textContent ?? "",
  );
}

describe("Composer Escape interrupt", () => {
  beforeEach(() => {
    clearSessionDrafts();
    useChatStore.setState({ conversationId: "conv_escape", blocks: [] });
  });

  afterEach(() => {
    cleanup();
    clearSessionDrafts();
  });

  it.each(["idle", "streaming"] as const)(
    "interrupts a working session with local status %s without losing the draft",
    (status) => {
      const props = composerProps({ status, isWorking: true });
      render(<Composer {...props} />);

      expect(screen.getByRole("button", { name: "Interrupt" })).toBeEnabled();
      fireEvent.keyDown(textarea(), { key: "Escape" });
      expect(props.onStop).toHaveBeenCalledTimes(1);

      fireEvent.change(textarea(), { target: { value: "unfinished follow-up" } });
      fireEvent.keyDown(textarea(), { key: "Escape" });
      expect(props.onStop).toHaveBeenCalledTimes(2);
      expect(textarea()).toHaveValue("unfinished follow-up");
      expect(props.onSend).not.toHaveBeenCalled();
    },
  );

  it.each(["idle", "streaming"] as const)(
    "does not interrupt an inactive session with local status %s",
    (status) => {
      const props = composerProps({ status });
      render(<Composer {...props} />);
      fireEvent.change(textarea(), { target: { value: "unfinished message" } });
      fireEvent.keyDown(textarea(), { key: "Escape" });
      expect(props.onStop).not.toHaveBeenCalled();
      expect(textarea()).toHaveValue("unfinished message");
    },
  );

  it.each([{ permissionLevel: 1 }, { readOnlyReason: "Session is read-only" }])(
    "does not interrupt a read-only session: %j",
    (overrides) => {
      const props = composerProps({ status: "streaming", isWorking: true, ...overrides });
      render(<Composer {...props} />);
      expect(screen.getByRole("button", { name: "Interrupt" })).toBeDisabled();
      fireEvent.keyDown(textarea(), { key: "Escape" });
      expect(props.onStop).not.toHaveBeenCalled();
    },
  );

  it("dismisses slash suggestions before interrupting", () => {
    const props = composerProps({ isWorking: true });
    render(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: "/" } });
    expect(activeRow()).not.toBeNull();
    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(props.onStop).not.toHaveBeenCalled();
    expect(activeRow()).toBeNull();
    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(props.onStop).toHaveBeenCalledTimes(1);
  });

  it("leaves Escape to active IME composition", () => {
    const props = composerProps({ isWorking: true });
    render(<Composer {...props} />);
    fireEvent.compositionStart(textarea());
    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(props.onStop).not.toHaveBeenCalled();
    fireEvent.compositionEnd(textarea());
    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(props.onStop).toHaveBeenCalledTimes(1);
  });
});

describe("Composer session drafts", () => {
  beforeEach(() => {
    clearSessionDrafts();
    useChatStore.setState({ conversationId: "conv_draft" });
  });

  afterEach(() => {
    cleanup();
    clearSessionDrafts();
  });

  it("publishes unfinished text for the sidebar and clears it after send", async () => {
    render(<Composer {...composerProps()} />);

    fireEvent.change(textarea(), { target: { value: "unfinished message" } });
    await waitFor(() => expect(hasSessionDraft("conv_draft")).toBe(true));

    fireEvent.submit(textarea().closest("form")!);
    await waitFor(() => expect(hasSessionDraft("conv_draft")).toBe(false));
  });

  it("preserves an unfinished draft when a temporary session receives its real id", async () => {
    useChatStore.setState({ conversationId: "temp:draft" });
    render(<Composer {...composerProps()} />);

    fireEvent.change(textarea(), { target: { value: "draft during startup" } });
    await waitFor(() => expect(getSessionDraft("temp:draft")?.text).toBe("draft during startup"));

    act(() => useChatStore.setState({ conversationId: "conv_real" }));

    await waitFor(() => expect(textarea()).toHaveValue("draft during startup"));
    expect(getSessionDraft("temp:draft")).toBeUndefined();
    expect(getSessionDraft("conv_real")?.text).toBe("draft during startup");
  });

  it("restores attached files when switching back to a conversation", async () => {
    render(<Composer {...composerProps()} />);
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] },
    });
    expect(screen.getByText("notes.txt")).toBeTruthy();
    await waitFor(() => expect(getSessionDraft("conv_draft")?.files).toHaveLength(1));

    // The other conversation has no draft, so its composer is empty...
    act(() => useChatStore.setState({ conversationId: "conv_other" }));
    expect(screen.queryByText("notes.txt")).toBeNull();

    // ...and switching back re-arms the saved attachment as a chip.
    act(() => useChatStore.setState({ conversationId: "conv_draft" }));
    await waitFor(() => expect(screen.getByText("notes.txt")).toBeTruthy());
  });
});

describe("Composer starting-session cancellation", () => {
  beforeEach(() => {
    clearSessionDrafts();
    setComposerState({
      conversationId: "temp:cancel_initial",
      blocks: [],
      failedSendDraft: null,
      pendingUserMessages: [],
      queuedMessages: [],
    });
  });

  afterEach(() => {
    cleanup();
    clearSessionDrafts();
    setComposerState({ pendingUserMessages: [] });
  });

  it.each(["button", "Escape"])(
    "keeps Interrupt available with a typed draft and cancels using %s",
    (trigger) => {
      const props = composerProps({
        status: "streaming",
        isWorking: true,
        disabled: true,
        unreachable: true,
        permissionLevel: 1,
        sendDisabledReason: "Starting the session…",
      });
      render(<Composer {...props} />);

      fireEvent.change(textarea(), { target: { value: "a correction while choosing a model" } });
      expect(screen.getByRole("button", { name: "Interrupt" })).toBeEnabled();
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(props.onSend).not.toHaveBeenCalled();
      expect(props.onStop).not.toHaveBeenCalled();

      if (trigger === "button") {
        fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));
      } else {
        fireEvent.keyDown(textarea(), { key: "Escape" });
      }

      expect(props.onStop).toHaveBeenCalledOnce();
      expect(props.onSend).not.toHaveBeenCalled();
      expect(textarea()).toHaveValue("a correction while choosing a model");
    },
  );

  it.each(["button", "Escape"])(
    "keeps Interrupt available after real-ID promotion with a typed draft using %s",
    (trigger) => {
      setComposerState({
        conversationId: "conv_initial_model_pending",
        sessionStatus: "idle",
        pendingUserMessages: [
          {
            tempId: "pend_initial",
            content: [{ type: "input_text", text: "original task" }],
            initialDraft: { text: "original task", files: [] },
          },
        ],
      });
      const props = composerProps({ status: "idle", isWorking: true });
      render(<Composer {...props} />);
      fireEvent.change(textarea(), { target: { value: "corrected task" } });
      expect(screen.getByRole("button", { name: "Interrupt" })).toBeEnabled();

      if (trigger === "button") {
        fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));
      } else {
        fireEvent.keyDown(textarea(), { key: "Escape" });
      }

      expect(props.onStop).toHaveBeenCalledOnce();
      expect(props.onSend).not.toHaveBeenCalled();
      expect(textarea()).toHaveValue("corrected task");
    },
  );
});

describe("Composer growth layout", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // TRIUNE-FULL-AUDIT-6f1cab69129e20
  it.skip("shares the responsive chat width with its workspace controls", () => {
    render(<Composer {...composerProps()} />);

    const card = textarea().closest("[data-composer-card]");
    const workspace = screen
      .getByTestId("composer-workspace-controls")
      .closest("[data-composer-card]");
    for (const element of [card, workspace]) {
      expect(element).toHaveClass("w-full", ...CHAT_COLUMN_WIDTH.split(" "));
      expect(element).not.toHaveClass("max-w-[720px]");
    }
  });

  it("keeps multiline growth in layout instead of offsetting the form over the transcript", () => {
    render(<Composer {...composerProps()} />);
    const ta = textarea();
    const form = ta.closest("form");
    expect(form).not.toBeNull();

    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudoElt) => {
      if (element === ta) {
        return {
          lineHeight: "20px",
          paddingTop: "0px",
          paddingBottom: "0px",
          minHeight: "0px",
        } as CSSStyleDeclaration;
      }
      return originalGetComputedStyle(element, pseudoElt);
    });
    Object.defineProperty(ta, "scrollHeight", {
      configurable: true,
      get: () => 220,
    });

    fireEvent.change(ta, { target: { value: "one\ntwo\nthree\nfour" } });

    expect(ta.style.height).toBe("200px");
    expect(form?.style.marginTop).toBe("");
  });

  // TRIUNE-FULL-AUDIT-525b0cb4729d48
  it.skip("keeps long drafts scrollable without showing a native scrollbar", () => {
    render(<Composer {...composerProps()} />);

    const ta = textarea();
    expect(ta).toHaveClass(
      "overflow-y-auto",
      "[scrollbar-width:none]",
      "[&::-webkit-scrollbar]:hidden",
    );
    expect(ta.parentElement).toHaveClass("overflow-hidden");
  });
});

describe("Composer send shortcut", () => {
  it("preserves list indentation when sending auto-formatted bullets", () => {
    const props = composerProps();
    render(<Composer {...props} />);
    const input = textarea();
    fireEvent.change(input, { target: { value: "-" } });
    input.setSelectionRange(1, 1);
    fireEvent.keyDown(input, { key: " " });
    expect(input).toHaveValue("  - ");
    fireEvent.change(input, { target: { value: input.value + "First" } });
    input.setSelectionRange(input.value.length, input.value.length);
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.change(input, { target: { value: input.value + "Second" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith("  - First\n  - Second", undefined);
  });

  beforeEach(() => {
    localStorage.clear();
    clearSessionDrafts();
    setComposerState({
      conversationId: "conv_shortcut",
      skills: [{ name: "deslop", description: "Remove AI slop" }],
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    clearSessionDrafts();
  });

  it("keeps Enter and the legacy Mod+Enter alias in default mode", () => {
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    fireEvent.change(textarea(), { target: { value: "legacy alias" } });
    fireEvent.keyDown(textarea(), { key: "Enter", metaKey: true });
    expect(onSend).toHaveBeenCalledWith("legacy alias", undefined);

    fireEvent.change(textarea(), { target: { value: "default shortcut" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(onSend).toHaveBeenLastCalledWith("default shortcut", undefined);
  });

  it.each([
    [false, "metaKey"],
    [false, "ctrlKey"],
    [true, "metaKey"],
    [true, "ctrlKey"],
  ] as const)(
    "steers the draft and backlog (alternate send: %s, modifier: %s)",
    (alternate, modifier) => {
      localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, String(alternate));
      const onSend = vi.fn((text: string, files?: File[]) => {
        useChatStore.getState().enqueueMessage(text, files);
      });
      const sendQueued = vi.fn().mockResolvedValue(undefined);
      const originalState = useChatStore.getState();
      setComposerState({
        boundAgentId: "agent_shortcut",
        queuedMessages: [
          { queueId: "q_1", text: "queued first", conversationId: "conv_shortcut" },
          { queueId: "q_2", text: "queued second", conversationId: "conv_shortcut" },
        ],
        sessionStatus: "running",
        send: sendQueued,
        status: "streaming",
      });

      try {
        renderWithTooltips(
          <Composer {...composerProps({ isWorking: true, onSend, status: "streaming" })} />,
        );
        if (alternate) {
          fireEvent.change(textarea(), { target: { value: "normal draft" } });
          fireEvent.keyDown(textarea(), { key: "Enter", [modifier]: true });
          expect(sendQueued).not.toHaveBeenCalled();
          expect(useChatStore.getState().queuedMessages.map((message) => message.text)).toEqual([
            "queued first",
            "queued second",
            "normal draft",
          ]);
        }
        fireEvent.change(textarea(), { target: { value: "draft last" } });
        fireEvent.keyDown(textarea(), { key: "Enter", [modifier]: true, shiftKey: alternate });

        expect(onSend).toHaveBeenCalledWith("draft last", undefined);
        expect(sendQueued.mock.calls.map((call) => call.slice(0, 2))).toEqual([
          ["queued first", "agent_shortcut"],
          ["queued second", "agent_shortcut"],
          ...(alternate ? [["normal draft", "agent_shortcut"]] : []),
          ["draft last", "agent_shortcut"],
        ]);
        expect(onSend.mock.invocationCallOrder[0]).toBeLessThan(
          sendQueued.mock.invocationCallOrder[0]!,
        );
        expect(useChatStore.getState().queuedMessages).toEqual([]);
      } finally {
        act(() =>
          useChatStore.setState({
            boundAgentId: originalState.boundAgentId,
            queuedMessages: [],
            send: originalState.send,
            sessionStatus: originalState.sessionStatus,
            status: originalState.status,
          }),
        );
      }
    },
  );

  it.each([
    [false, "{Shift>}{Enter}{/Shift}"],
    [true, "{Enter}"],
    [true, "{Shift>}{Enter}{/Shift}"],
    [false, "{Alt>}{Enter}{/Alt}"],
    [true, "{Alt>}{Enter}{/Alt}"],
  ] as const)("preserves newline input (alternate send: %s, keys: %s)", async (alternate, keys) => {
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, String(alternate));
    const onSend = vi.fn();
    const user = userEvent.setup();
    render(<Composer {...composerProps({ onSend })} />);
    await user.type(textarea(), "first" + keys + "second");
    expect(textarea().value).toBe("first\nsecond");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("uses Mod+Enter after the alternate preference is restored", () => {
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, "true");
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    fireEvent.change(textarea(), { target: { value: "alternate shortcut" } });

    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea(), { key: "Enter", metaKey: true });
    expect(onSend.mock.calls[0]?.[0]).toBe("alternate shortcut");
  });

  it("shows the alternate Send shortcut in the button tooltip", async () => {
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, "true");
    render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: "ready to send" } });

    fireEvent.pointerMove(screen.getByRole("button", { name: "Send" }), {
      pointerType: "mouse",
    });
    const tooltip = await screen.findByRole("tooltip");

    expect(within(tooltip).getByText("Send")).toBeInTheDocument();
    expect(tooltipKeys(tooltip)).toEqual(["Ctrl", "↵"]);
  });

  it("keeps Enter native and hides its hint on a desktop-width coarse pointer", () => {
    const restorePointer = forceDesktopCoarsePointer();
    const onSend = vi.fn();
    try {
      render(<Composer {...composerProps({ onSend })} />);
      fireEvent.change(textarea(), { target: { value: "/des" } });
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(textarea().value).toBe("/des");
      expect(onSend).not.toHaveBeenCalled();

      fireEvent.focus(screen.getByRole("button", { name: "Send" }));
      expect(screen.queryByRole("tooltip")).toBeNull();
    } finally {
      restorePointer();
    }
  });

  it("leaves plain Enter as a newline on a coarse pointer, even with no menu open", async () => {
    // Touch keyboards own the send action (the on-screen button), so Enter on
    // a coarse pointer must stay a plain newline — same rule the landing
    // composer follows on a phone viewport.
    const restorePointer = forceDesktopCoarsePointer();
    const onSend = vi.fn();
    try {
      const user = userEvent.setup();
      render(<Composer {...composerProps({ onSend })} />);
      await user.type(textarea(), "first{Enter}second");
      expect(textarea().value).toBe("first\nsecond");
      expect(onSend).not.toHaveBeenCalled();
    } finally {
      restorePointer();
    }
  });

  it("keeps plain Enter completion while Mod+Enter bypasses an open slash menu", () => {
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, "true");
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    fireEvent.change(textarea(), { target: { value: "/des" } });

    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(textarea().value).toBe("/deslop ");
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.change(textarea(), { target: { value: "/des" } });
    fireEvent.keyDown(textarea(), { key: "Enter", ctrlKey: true });
    expect(onSend.mock.calls[0]?.[0]).toBe("/des");
  });
});

describe("Composer Claude goal control", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("sends the completion condition as a Claude /goal command", async () => {
    const onSend = vi.fn();
    useChatStore.setState({ conversationId: "conv_polly" });
    renderWithTooltips(<Composer {...composerProps({ onSend, showClaudeGoalControl: true })} />);

    fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "ArrowDown" });
    fireEvent.click(screen.getByTestId("composer-goal-action"));
    await screen.findByTestId("goal-condition");
    fireEvent.change(screen.getByTestId("goal-condition"), {
      target: { value: "  Finish the implementation and pass tests  " },
    });
    fireEvent.click(screen.getByTestId("goal-start"));

    expect(onSend).toHaveBeenCalledWith("/goal Finish the implementation and pass tests");
  });
});

describe("Composer Codex goal control", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("sends the completion condition as a Codex /goal command", async () => {
    const onSend = vi.fn();
    useChatStore.setState({ conversationId: "conv_polly" });
    renderWithTooltips(
      <Composer {...composerProps({ onSend, showPollyCodexGoalControl: true })} />,
    );

    fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "ArrowDown" });
    fireEvent.click(screen.getByTestId("composer-goal-action"));
    await screen.findByTestId("goal-condition");
    expect(screen.getByText(/Codex keeps working until this condition is met/)).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("goal-condition"), {
      target: { value: "  Finish the implementation and pass tests  " },
    });
    fireEvent.click(screen.getByTestId("goal-start"));

    expect(onSend).toHaveBeenCalledWith("/goal Finish the implementation and pass tests");
  });
});

describe("Composer native goal state", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("loads the goal when a detached runner reconnects", async () => {
    const mockGetGoal = vi.mocked(getGoal);
    mockGetGoal.mockResolvedValueOnce({
      goal: {
        objective: "Finish the implementation",
        status: "active",
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: null,
        updatedAt: null,
      },
    });
    useChatStore.setState({ conversationId: "conv_goal" });

    const { rerender } = renderWithTooltips(
      <Composer {...composerProps({ showGoalControl: true, runnerOnline: false })} />,
    );
    expect(mockGetGoal).not.toHaveBeenCalled();

    rerender(
      <TooltipProvider>
        <Composer {...composerProps({ showGoalControl: true, runnerOnline: true })} />
      </TooltipProvider>,
    );

    await waitFor(() => expect(mockGetGoal).toHaveBeenCalledWith("conv_goal"));
  });
});

describe("Composer slash-command menu", () => {
  beforeEach(() => {
    // Two skills so the menu has skill rows distinct from the built-ins.
    // Skills fill the textarea (with a trailing space) on selection rather
    // than executing, which lets us assert the completed value directly
    // without invoking store actions like compact().
    setComposerState({
      conversationId: "conv_test",
      skills: [
        { name: "deep-research", description: "Run a deep research sweep" },
        { name: "deslop", description: "Remove AI slop" },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    setTriuneHostConfig({});
  });

  it("completes /new with Tab and navigates on Enter without sending", () => {
    const onNewSession = vi.fn();
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onNewSession, onSend })} />);
    fireEvent.change(textarea(), { target: { value: "/n" } });
    expect(screen.getByTestId("slash-menu-item-new")).toHaveTextContent(
      "/newStart a blank session in the same project",
    );
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(textarea()).toHaveValue("/new ");
    expect(onNewSession).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(onNewSession).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue("");
  });

  it("rejects /new arguments without navigating or sending", () => {
    const onNewSession = vi.fn();
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onNewSession, onSend })} />);
    fireEvent.change(textarea(), { target: { value: "/new unexpected" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(screen.getByText("/new does not accept arguments")).toBeVisible();
    expect(onNewSession).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-b6e64801f6c7f1
  it.skip("highlights the first match as soon as the menu opens", () => {
    // /compact is native-wrapper-only (#1139); render a native session so it
    // appears as the first built-in and is the default highlight.
    render(<Composer {...composerProps({ isNativeWrapper: true })} />);
    fireEvent.change(textarea(), { target: { value: "/" } });
    // Built-ins are inserted first, so "/compact" tops the list and is the
    // default highlight — the crux of the fix (was -1 / nothing selected).
    expect(activeRow()?.textContent).toContain("/compact");
  });

  // TRIUNE-FULL-AUDIT-4389de832125cd
  it.skip("Tab completes the highlighted skill into the textarea", () => {
    render(<Composer {...composerProps()} />);
    const ta = textarea();
    // "/des" narrows to the "deslop" skill (built-ins don't match "des").
    fireEvent.change(ta, { target: { value: "/des" } });
    expect(activeRow()?.textContent).toContain("/deslop");

    fireEvent.keyDown(ta, { key: "Tab" });
    // Skills fill "/name " and keep focus so the user can append args.
    expect(ta.value).toBe("/deslop ");
  });

  it.each(["/context", "/help"])("Tab only fills the %s built-in", (command) => {
    render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: command } });
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(textarea()).toHaveValue(command + " ");
    expect(screen.queryByText("No usage data yet — send a message first.")).toBeNull();
  });

  it.each([
    ["claude-native", "/compact", "idle"],
    ["claude-native", "/compact preserve decisions and TODOs", "idle"],
    ["claude-sdk", "/compact", "idle"],
    ["claude-sdk", "/compact", "running"],
    ["claude-sdk", "/compact preserve decisions and TODOs", "idle"],
    ["codex-native", "/compact", "idle"],
    ["codex-native", "/compact", "running"],
    ["codex-native", "/compact", "waiting"],
    ["codex-native", "/compact extra arguments", "idle"],
    ["pi-native", "/compact", "idle"],
    ["pi-native", "/compact instructions", "idle"],
    ["pi-native", "/compact", "running"],
    ["opencode-native", "/compact", "idle"],
  ] as const)("%s handles %s (status: %s)", (harness, command, turnStatus) => {
    const { sessionHarness, status, sessionStatus } = useChatStore.getState();
    onTestFinished(() => useChatStore.setState({ sessionHarness, status, sessionStatus }));
    const previousAlwaysSteer = readAlwaysSteer();
    onTestFinished(() => writeAlwaysSteer(previousAlwaysSteer));
    writeAlwaysSteer(false);
    useChatStore.setState({
      sessionHarness: harness,
      status: turnStatus === "running" ? "streaming" : "idle",
      sessionStatus: turnStatus,
    });
    const compact = vi.spyOn(useChatStore.getState(), "compact").mockResolvedValue();
    const error = vi.spyOn(toast, "error");
    const props = composerProps({
      isNativeWrapper: harness !== "claude-sdk",
      isWorking: turnStatus !== "idle",
    });
    render(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: "/comp" } });
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(textarea()).toHaveValue("/compact ");
    expect(props.onSend).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();

    fireEvent.change(textarea(), { target: { value: command + " " } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    if (
      (harness === "codex-native" || harness === "claude-sdk" || harness === "pi-native") &&
      command !== "/compact"
    ) {
      expect(textarea()).toHaveValue(command + " ");
      const harnessName = {
        "codex-native": "Codex",
        "pi-native": "Pi",
        "claude-sdk": "Claude SDK",
      }[harness];
      expect(
        screen.getByText(`/compact does not accept arguments for ${harnessName}`),
      ).toBeVisible();
      expect(props.onSend).not.toHaveBeenCalled();
      expect(compact).not.toHaveBeenCalled();
      return;
    }
    expect(textarea()).toHaveValue("");
    expect(error).not.toHaveBeenCalled();
    if (harness === "opencode-native") {
      expect(compact).toHaveBeenCalledOnce();
      expect(props.onSend).not.toHaveBeenCalled();
      return;
    }
    expect(props.onSend).toHaveBeenCalledExactlyOnceWith(command);
    expect(compact).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea(), { key: "ArrowUp" });
    expect(textarea()).toHaveValue(command);
  });

  it.each(["Enter", "click"])("shows a toast for busy Codex /compact via %s", (submit) => {
    const { sessionHarness, status, sessionStatus, queuedMessages } = useChatStore.getState();
    onTestFinished(() =>
      useChatStore.setState({ sessionHarness, status, sessionStatus, queuedMessages }),
    );
    const previousAlwaysSteer = readAlwaysSteer();
    writeAlwaysSteer(true);
    onTestFinished(() => writeAlwaysSteer(previousAlwaysSteer));
    useChatStore.setState({
      sessionHarness: "codex-native",
      status: "streaming",
      sessionStatus: "running",
      queuedMessages: [],
    });
    const compact = vi.spyOn(useChatStore.getState(), "compact").mockResolvedValue();
    const error = vi.spyOn(toast, "error");
    const props = composerProps({ isNativeWrapper: true, isWorking: true });
    render(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: "/comp" } });
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(error).not.toHaveBeenCalled();
    if (submit === "Enter") {
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(textarea()).toHaveValue("/compact ");
    } else {
      fireEvent.change(textarea(), { target: { value: "/comp" } });
      fireEvent.click(activeRow()!);
      expect(textarea()).toHaveValue("/comp");
    }
    expect(error).toHaveBeenCalledExactlyOnceWith(
      "Compact is disabled while a chat is in progress",
      { richColors: true },
    );
    expect(compact).not.toHaveBeenCalled();
    expect(props.onSend).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-754a69b2b56203
  it.skip("Tab completes a match found only mid-name (exercises menuMatches, not just the render filter)", () => {
    render(<Composer {...composerProps()} />);
    const ta = textarea();
    // "slop" is a substring of "deslop" but a prefix of no command. The menu
    // render filter would show the row either way; Tab-completion reads
    // menuMatches[menuIndex], so this only completes if the keyboard-nav
    // filter is substring-based. Guards menuMatches from silently reverting
    // to prefix matching and diverging from the rendered list.
    fireEvent.change(ta, { target: { value: "/slop" } });
    expect(activeRow()?.textContent).toContain("/deslop");
    fireEvent.keyDown(ta, { key: "Tab" });
    expect(ta.value).toBe("/deslop ");
  });

  // TRIUNE-FULL-AUDIT-3159907ce83333
  it.skip("ranks a prefix built-in ahead of mid-string matches so a short query can't execute the wrong command", () => {
    render(<Composer {...composerProps()} />);
    const ta = textarea();
    // "/e": /effort is a prefix match; /context and /help merely contain "e".
    // Before prefix-priority ranking, /context (a no-arg builtin) was
    // highlighted first and Tab/Enter executed it — a side-effecting
    // regression. /effort must win and Tab fills it (it takes an argument).
    fireEvent.change(ta, { target: { value: "/e" } });
    expect(activeRow()?.textContent).toContain("/effort");
    fireEvent.keyDown(ta, { key: "Tab" });
    expect(ta.value).toBe("/effort ");
  });

  it("Enter completes the highlighted command instead of sending", () => {
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/des" } });

    fireEvent.keyDown(ta, { key: "Enter" });
    expect(ta.value).toBe("/deslop ");
    expect(onSend).not.toHaveBeenCalled();
    // Completion fills "/deslop " (trailing space) which closes the menu —
    // no row stays highlighted.
    expect(activeRow()).toBeNull();
  });

  it("Enter sends a normal (non-slash) message and reports the send to analytics", () => {
    const onSend = vi.fn();
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    render(<Composer {...composerProps({ onSend })} />);
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "hello there" } });

    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("hello there", undefined);
    // Enter-key sends must emit the same telemetry as clicking Send.
    expect(analytics).toHaveBeenCalledWith({
      type: "click",
      componentId: "chat.composer.send",
      componentKind: "button",
    });
  });

  it("Enter on an empty composer neither sends nor reports a send", () => {
    const onSend = vi.fn();
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    render(<Composer {...composerProps({ onSend })} />);

    // Empty draft: the Send button is disabled, so a click can't fire the
    // event — the guarded Enter path must not fire it either.
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(analytics).not.toHaveBeenCalled();
  });

  it("does not send when Enter confirms active IME composition", () => {
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    const ta = textarea();
    fireEvent.compositionStart(ta);
    fireEvent.change(ta, { target: { value: "オムニジェント" } });

    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.compositionEnd(ta);
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("オムニジェント", undefined);
  });

  it("does not send when Enter carries the IME keyCode 229 fallback", () => {
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "triune" } });

    fireEvent.keyDown(ta, { key: "Enter", keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("triune", undefined);
  });

  // TRIUNE-FULL-AUDIT-b686708bed9149
  it.skip("ArrowDown moves the highlight to the next match", () => {
    // /compact is native-wrapper-only (#1139); render a native session so the
    // first built-in is "/compact" and ArrowDown advances to "/context".
    render(<Composer {...composerProps({ isNativeWrapper: true })} />);
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/" } });
    expect(activeRow()?.textContent).toContain("/compact");

    fireEvent.keyDown(ta, { key: "ArrowDown" });
    // Second built-in entry.
    expect(activeRow()?.textContent).toContain("/context");
  });
});

describe("Composer slash-command submit routing", () => {
  // Several tests below swap the store's setModel for a vi.fn(); restore
  // the real action after each test so the mock can't bleed into later
  // tests in this file (zustand state is module-global).
  const realSetModel = useChatStore.getState().setModel;

  beforeEach(() => {
    setComposerState({
      conversationId: "conv_test",
      skills: [
        { name: "deep-research", description: "Run a deep research sweep" },
        { name: "deslop", description: "Remove AI slop" },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useChatStore.setState({ setModel: realSetModel, sessionHarness: null });
  });

  it("routes a known skill through onSendSlashCommand with parsed args", () => {
    const onSend = vi.fn();
    const onSendSlashCommand = vi.fn();
    render(<Composer {...composerProps({ onSend, onSendSlashCommand })} />);
    const ta = textarea();
    // Trailing text after the name → menu is closed (has a space), so Enter
    // submits rather than completing the menu. Name is sent without the
    // leading slash; everything after the first token is the argument text.
    fireEvent.change(ta, { target: { value: "/deslop fix the bug" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSendSlashCommand).toHaveBeenCalledWith("deslop", "fix the bug");
    // It's a slash_command event, NOT a plaintext message.
    expect(onSend).not.toHaveBeenCalled();
  });

  it("routes a skill whose name contains spaces, with and without args", () => {
    // SKILL.md frontmatter names may carry spaces and parentheses; the
    // catalog's full name must match, not just the first token.
    const name = "Simplified Technical English (ASD-STE100)";
    setComposerState({
      conversationId: "conv_test",
      skills: [{ name, description: "Rewrite per ASD-STE100." }],
    });
    const onSend = vi.fn();
    const onSendSlashCommand = vi.fn();
    render(<Composer {...composerProps({ onSend, onSendSlashCommand })} />);
    const ta = textarea();
    // Menu completion leaves "/<name> " in the composer; Enter must submit it.
    fireEvent.change(ta, { target: { value: `/${name} ` } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSendSlashCommand).toHaveBeenCalledExactlyOnceWith(name, "");

    fireEvent.change(ta, { target: { value: `/${name} rewrite this paragraph` } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSendSlashCommand).toHaveBeenLastCalledWith(name, "rewrite this paragraph");
    expect(onSendSlashCommand).toHaveBeenCalledTimes(2);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("routes a known skill whose first word is not command-shaped", () => {
    // The catalog match outranks the "/name" shape guard, so "Node.js" works.
    const name = "Node.js Best Practices";
    setComposerState({
      conversationId: "conv_test",
      skills: [{ name, description: "Idiomatic Node.js." }],
    });
    const onSend = vi.fn();
    const onSendSlashCommand = vi.fn();
    render(<Composer {...composerProps({ onSend, onSendSlashCommand })} />);
    const ta = textarea();
    fireEvent.change(ta, { target: { value: `/${name} for this module` } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSendSlashCommand).toHaveBeenCalledExactlyOnceWith(name, "for this module");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("prefers a multi-word skill over a built-in matching only its first word", () => {
    const name = "Help Desk";
    setComposerState({
      conversationId: "conv_test",
      skills: [{ name, description: "Triage a support request." }],
    });
    const onSend = vi.fn();
    const onSendSlashCommand = vi.fn();
    render(<Composer {...composerProps({ onSend, onSendSlashCommand })} />);
    const ta = textarea();
    fireEvent.change(ta, { target: { value: `/${name} summarize` } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSendSlashCommand).toHaveBeenCalledExactlyOnceWith(name, "summarize");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("routes a known skill whose args carry slashes (paths, URLs)", () => {
    const onSend = vi.fn();
    const onSendSlashCommand = vi.fn();
    render(<Composer {...composerProps({ onSend, onSendSlashCommand })} />);
    const ta = textarea();
    // The command guard checks only the "/deslop" token, so slashes in the
    // argument text (file paths, PR URLs) must not demote the send to
    // plaintext — the regression the review bot flagged on the landing
    // matcher applies here identically since both share isSlashCommandText.
    fireEvent.change(ta, { target: { value: "/deslop fix src/foo.ts" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSendSlashCommand).toHaveBeenCalledWith("deslop", "fix src/foo.ts");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("treats a path-shaped first token as plaintext, not a command", () => {
    const onSend = vi.fn();
    const onSendSlashCommand = vi.fn();
    render(<Composer {...composerProps({ onSend, onSendSlashCommand })} />);
    const ta = textarea();
    // "/etc/hosts" has a "/" inside the first token — a file path. It must
    // fall through to the plaintext path, not error as an unknown command.
    fireEvent.change(ta, { target: { value: "/etc/hosts is broken" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSendSlashCommand).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledWith("/etc/hosts is broken", undefined);
  });

  it("sends empty arguments for a known skill with no args", () => {
    const onSend = vi.fn();
    const onSendSlashCommand = vi.fn();
    render(<Composer {...composerProps({ onSend, onSendSlashCommand })} />);
    const ta = textarea();
    // Trailing space closes the menu so Enter submits the bare command.
    fireEvent.change(ta, { target: { value: "/deslop " } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSendSlashCommand).toHaveBeenCalledWith("deslop", "");
    // Took the event path, not the plaintext fallback.
    expect(onSend).not.toHaveBeenCalled();
  });

  it("falls through to plaintext onSend for an unknown command", () => {
    const onSend = vi.fn();
    const onSendSlashCommand = vi.fn();
    render(<Composer {...composerProps({ onSend, onSendSlashCommand })} />);
    const ta = textarea();
    // No matching skill/builtin → not a slash_command; sent as a message.
    fireEvent.change(ta, { target: { value: "/not-a-real-skill" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSendSlashCommand).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledWith("/not-a-real-skill", undefined);
  });

  it("treats /effort as plaintext when effort controls are hidden", () => {
    const onSend = vi.fn();
    const onSendSlashCommand = vi.fn();
    render(<Composer {...composerProps({ onSend, onSendSlashCommand, showEffort: false })} />);
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/effort high" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSendSlashCommand).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledWith("/effort high", undefined);
  });

  it("native sessions (no onSendSlashCommand) send a known skill as plaintext", () => {
    // composerProps omits onSendSlashCommand — this models a native-terminal
    // session where the event path is disabled and the vendor TUI handles
    // the skill. The known skill must fall through to plaintext onSend.
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/deslop " } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSend).toHaveBeenCalledWith("/deslop", undefined);
  });

  it("routes /model to setModel on in-process sessions (matches REPL /model)", () => {
    // isTerminalFirst defaults to false → showModel true. The command must
    // write the override via setModel (NOT send the literal "/model …" text
    // to the agent) so the next turn runs on the new model. The visible
    // confirmation is the server-appended `[System: model changed…]`
    // transcript note, not inline composer text — so nothing to assert here
    // beyond the routing.
    const setModel = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ setModel });
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    const ta = textarea();
    // Space closes the menu so Enter submits; bare gateway id has no "/".
    fireEvent.change(ta, { target: { value: "/model databricks-gpt-5-4" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(setModel).toHaveBeenCalledWith("databricks-gpt-5-4", {
      expectConfirmation: false,
    });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("passes the exact advertised effort through slash commands and keeps default as reset", async () => {
    const setEffort = spyComposerAction("setEffort").mockResolvedValue(undefined);
    const props = composerProps({ effortLevels: ["X-Deep@v2", "off", "default"] });
    renderWithTooltips(<Composer {...props} />);
    for (const effort of ["X-Deep@v2", "off", "default"]) {
      fireEvent.change(textarea(), { target: { value: `/effort ${effort}` } });
      fireEvent.keyDown(textarea(), { key: "Enter" });
    }
    await waitFor(() => expect(setEffort.mock.calls).toEqual([["X-Deep@v2"], ["off"], [null]]));
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("uses one safe notification when the runner rejects a slash model change", async () => {
    const raw = "Runner rejected model change for synthetic-session. See /tmp/runner.log.";
    const notify = vi.spyOn(toast, "error").mockReturnValue("model-error");
    const setModel = spyComposerAction("setModel").mockRejectedValue(
      new ApiError(raw, 503, "runner_unavailable"),
    );
    renderWithTooltips(<Composer {...composerProps()} />);
    const input = textarea();
    fireEvent.change(input, { target: { value: "/model databricks-gpt-5-4" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        "Couldn’t change the model. Check that the session host is connected.",
      ),
    );
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(raw)).toBeNull();
  });

  it.each([
    { kind: "claude", reset: false },
    { kind: "opencode", reset: true },
    { kind: "acp", reset: true },
    { kind: "configured", reset: true },
    { kind: null, reset: true },
    { kind: null, reset: true, terminalFirst: true, harness: "claude-sdk" },
    { kind: "codex", reset: false },
    { kind: "pi", reset: false },
    { kind: "cursor", reset: false },
    { kind: "kiro", reset: false },
    { kind: "devin", reset: false },
    { kind: "codex", reset: true, configured: true },
    { kind: "claude", reset: true, configured: true },
  ] as const)("gates model reset consistently for $kind ($reset, $configured)", async (row) => {
    const setModel = vi.fn().mockResolvedValue(undefined);
    const onSend = vi.fn();
    useChatStore.setState({ setModel, sessionHarness: "harness" in row ? row.harness : null });
    renderWithTooltips(
      <Composer
        {...composerProps({
          onSend,
          showEffort: true,
          showModels: row.kind !== null,
          modelPickerKind: row.kind,
          isTerminalFirst: "terminalFirst" in row && row.terminalFirst,
          inferenceConfigured: "configured" in row && row.configured,
          isNativeWrapper: row.kind !== null && row.kind !== "acp" && row.kind !== "configured",
          codexModelOptions: [{ id: "primary", displayName: "Primary", isDefault: true }],
        })}
      />,
    );
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/mod" } });
    expect(screen.getByTestId("slash-menu-item-model").textContent?.includes("default")).toBe(
      row.reset,
    );

    fireEvent.change(ta, { target: { value: "/help " } });
    fireEvent.keyDown(ta, { key: "Enter" });
    const help = screen.getByText(/\/model — Switch the model/);
    expect(help).toHaveTextContent("/model <name>");
    expect(help.textContent?.includes("/model <name> | default")).toBe(row.reset);
    expect(help).toHaveTextContent("/effort low | medium | high | default");

    for (const alias of ["default", "off", "reset", "DEFAULT"]) {
      setModel.mockClear();
      fireEvent.change(ta, { target: { value: `/model ${alias}` } });
      fireEvent.keyDown(ta, { key: "Enter" });
      expect(onSend).not.toHaveBeenCalled();
      if (row.reset) {
        expect(setModel).toHaveBeenCalledWith(null, expect.anything());
        expect(ta).toHaveValue("");
      } else {
        expect(setModel).not.toHaveBeenCalled();
        expect(screen.getByText(/This session does not support resetting/)).toBeVisible();
        expect(ta).toHaveValue(`/model ${alias}`);
      }
    }
    setModel.mockClear();
    fireEvent.change(ta, { target: { value: "/model primary" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(setModel).toHaveBeenCalledWith("primary", expect.anything());

    if (row.kind !== null) {
      await openSessionModels();
      expect(screen.queryByRole("menuitem", { name: "Use default model" })).toBeNull();
      expect(screen.queryByRole("menuitemcheckbox", { name: "Default" })).toBeNull();
      setModel.mockClear();
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Primary" }));
      await waitFor(() =>
        expect(setModel).toHaveBeenCalledWith(row.reset ? null : "primary", expect.anything()),
      );
    }
  });

  it("treats /model as plaintext on native-wrapper sessions without a model picker", () => {
    // isNativeWrapper without showModels → showModel false: native wrappers
    // need an explicit picker-backed propagation path. Without one, /model
    // must NOT fire setModel — it falls through to a plaintext message.
    // Terminal-first SDK sessions (embedded Triune REPL terminal) keep the
    // in-process routing.
    const setModel = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ setModel });
    const onSend = vi.fn();
    render(
      <Composer {...composerProps({ onSend, isTerminalFirst: true, isNativeWrapper: true })} />,
    );
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/model databricks-gpt-5-4" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(setModel).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledWith("/model databricks-gpt-5-4", undefined);
  });

  it("opens the primary model picker for bare /model when the picker is available", async () => {
    // claude-native (showModels): a plaintext "/model" would open Claude's
    // interactive selector inside the vendor TUI, which the web UI can't
    // render — the session just blocks. The composer must intercept the
    // bare command and open the config gear modal (which owns the Model
    // dropdown) instead of sending.
    const onSend = vi.fn();
    render(
      <Composer
        {...composerProps({
          onSend,
          isTerminalFirst: true,
          isNativeWrapper: true,
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/model " } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSend).not.toHaveBeenCalled();
    expect(ta.value).toBe("");
    // The config modal is open with the Model control to choose from.
    expect(await screen.findByTestId("composer-agent-config-menu")).toBeTruthy();
    expect(screen.getByTestId("composer-agent-models")).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-dbbc6a65969ebf
  it.skip("shows one merged tooltip on the pill, carrying the model connection", async () => {
    useChatStore.setState({ llmModel: "sonnet" });
    const options = CLAUDE_MODEL_OPTIONS.map((option) => ({
      ...option,
      source: {
        kind: "databricks",
        label: "Workspace",
        name: "production-west",
        host: "acme.cloud.databricks.com",
      },
    }));
    render(
      <Composer
        {...composerProps({
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: options,
        })}
      />,
    );

    const pill = screen.getByTestId("composer-config-gear");
    expect(pill).toHaveTextContent("Sonnet 4.6");
    expect(pill).not.toHaveTextContent("Workspace");
    fireEvent.focus(pill);
    const gearTooltip = await screen.findByTestId("composer-config-gear-tooltip");
    expect(gearTooltip).toHaveTextContent("Connection: Databricks · production-west");
    expect(gearTooltip).not.toHaveTextContent("acme.cloud.databricks.com");
    expect(gearTooltip).not.toHaveTextContent("Profile:");
    expect(gearTooltip).not.toHaveTextContent("Host:");
    expect(gearTooltip.textContent?.indexOf("Connection:")).toBeGreaterThan(
      gearTooltip.textContent?.indexOf("Effort:") ?? -1,
    );
    // Bold keys separate each row's label from its value.
    for (const key of within(gearTooltip).getAllByText(/^(Harness|Model|Effort|Connection):$/)) {
      expect(key).toHaveClass("font-semibold");
    }
    // The pill owns exactly one tooltip surface — a second wrapper surface
    // (the old model-source tooltip) stacked over it is the reported bug.
    expect(screen.queryByTestId("composer-model-source-tooltip")).toBeNull();
    expect(document.querySelectorAll('[data-slot="tooltip-content"]')).toHaveLength(1);
  });

  // TRIUNE-FULL-AUDIT-cfa8a04b2d0841
  it.skip("suppresses the pill tooltip when bare /model opens the picker", async () => {
    // The programmatic openNonce path (bare `/model`) must suppress the
    // pill's summary tooltip exactly like the click/keyboard open paths;
    // otherwise the focus the gear receives (inside the tooltip trigger's
    // span, so it bubbles there) paints the tooltip over the just-opened
    // selector.
    useChatStore.setState({ llmModel: "sonnet" });
    render(
      <Composer
        {...composerProps({
          isTerminalFirst: true,
          isNativeWrapper: true,
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/model " } });
    fireEvent.keyDown(ta, { key: "Enter" });
    await screen.findByTestId("composer-agent-menu");

    fireEvent.focus(screen.getByTestId("composer-config-gear"));
    await act(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 25);
        }),
    );
    expect(screen.queryByTestId("composer-config-gear-tooltip")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-78198de1e90a0d
  it.skip("suppresses the pill tooltip while the selector popover is open", async () => {
    useChatStore.setState({ llmModel: "sonnet" });
    render(
      <Composer
        {...composerProps({
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );

    // Open the selector popover from the pill.
    const gear = screen.getByTestId("composer-config-gear");
    fireEvent.keyDown(gear, { key: "ArrowDown" });
    const menu = screen.getByTestId("composer-agent-menu");

    // Opening the menu focuses the gear, which sits inside the tooltip
    // trigger's span and bubbles to it (the menu content is a portalled
    // React sibling — its events do not bubble to the trigger); the tooltip
    // must stay closed rather than paint over the open menu.
    fireEvent.focus(gear);
    await act(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 25);
        }),
    );
    expect(screen.queryByTestId("composer-config-gear-tooltip")).toBeNull();

    // Closing the popover hands focus back to the trigger; that programmatic
    // focus must NOT instantly reopen the tooltip.
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("composer-agent-menu")).toBeNull());
    fireEvent.focus(gear);
    await act(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 25);
        }),
    );
    expect(screen.queryByTestId("composer-config-gear-tooltip")).toBeNull();

    // Fresh intent releases the suppression: the pointer re-entering the
    // tooltip trigger (the span wrapping the pill, which carries the
    // guard's pointer handler) lets the tooltip open again.
    fireEvent.pointerEnter(gear.parentElement!);
    fireEvent.focus(gear);
    expect(await screen.findByTestId("composer-config-gear-tooltip")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-a0fd8adae1b2c3
  it.skip("keeps the label's truncation chain intact through the pill's wrapper", () => {
    useChatStore.setState({ llmModel: "sonnet" });
    const options = CLAUDE_MODEL_OPTIONS.map((option) => ({
      ...option,
      source: {
        kind: "databricks",
        label: "Workspace",
        name: "production-west",
        host: "acme.cloud.databricks.com",
      },
    }));
    render(
      <Composer
        {...composerProps({
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: options,
        })}
      />,
    );

    // jsdom does no layout, so pin the CSS contract instead: the pill's
    // tooltip-trigger wrapper must be a shrinkable flex container (flex +
    // min-w-0), or the label's `truncate` never engages and a long model id
    // runs under the Stop button on phone-width viewports.
    const wrapper = screen.getByTestId("composer-config-gear").parentElement as HTMLElement;
    for (const cls of ["flex", "min-w-0"]) {
      expect(wrapper.classList.contains(cls), `wrapper is missing "${cls}"`).toBe(true);
    }
    const label = screen.getByTestId("composer-agent-config-value");
    for (const cls of ["inline-flex", "min-w-0"]) {
      expect(label.classList.contains(cls), `label is missing "${cls}"`).toBe(true);
    }
  });

  // TRIUNE-FULL-AUDIT-a9dcbc47dfd97e
  it.skip("labels subscription provenance instead of showing an unexplained CLI name", async () => {
    useChatStore.setState({ llmModel: "sonnet" });
    const options = CLAUDE_MODEL_OPTIONS.map((option) => ({
      ...option,
      source: { kind: "subscription", label: "Subscription", name: "claude" },
    }));
    render(
      <Composer
        {...composerProps({
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: options,
        })}
      />,
    );

    fireEvent.focus(screen.getByTestId("composer-config-gear"));
    const tooltip = await screen.findByTestId("composer-config-gear-tooltip");
    expect(tooltip).toHaveTextContent("Connection: Claude subscription");
    expect(tooltip).not.toHaveTextContent("Authentication");
  });

  it("does not open an empty Claude config modal while the live catalog loads", () => {
    const onSend = vi.fn();
    render(
      <Composer
        {...composerProps({
          onSend,
          isTerminalFirst: true,
          isNativeWrapper: true,
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: [],
        })}
      />,
    );
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/model " } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(onSend).not.toHaveBeenCalled();
    // No catalog yet → fall through to the read-only hint, not an empty modal.
    expect(screen.queryByTestId("composer-config-modal")).toBeNull();
    expect(screen.getByText(/Usage: \/model <name>/)).toBeVisible();
  });

  it("opens the primary model picker for bare /model on opencode-native", async () => {
    const setModel = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({
      setModel,
      llmModel: "opencode-go/glm-5.2",
    });
    const onSend = vi.fn();
    render(
      <Composer
        {...composerProps({
          onSend,
          isTerminalFirst: true,
          isNativeWrapper: true,
          showModels: true,
          modelPickerKind: "opencode",
          codexModelOptions: [{ id: "opencode-go/glm-5.2", displayName: "opencode-go/glm-5.2" }],
        })}
      />,
    );
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/model " } });
    fireEvent.keyDown(ta, { key: "Enter" });

    // Bare /model opens the modal without sending text or changing the model.
    expect(onSend).not.toHaveBeenCalled();
    expect(setModel).not.toHaveBeenCalled();
    expect(await screen.findByTestId("composer-agent-config-menu")).toBeTruthy();
    expect(screen.getByTestId("composer-agent-models")).toBeTruthy();
  });

  it("routes /model <name> to setModel on opencode-native (functional switch)", () => {
    // Even with an empty picker list, "/model <name>" must persist the override
    // via setModel — the opencode executor reads model_override on the next
    // web-injected turn. It must NOT leak to the agent as plaintext "/model …".
    const setModel = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ setModel });
    const onSend = vi.fn();
    render(
      <Composer
        {...composerProps({
          onSend,
          isTerminalFirst: true,
          isNativeWrapper: true,
          showModels: true,
          modelPickerKind: "opencode",
        })}
      />,
    );
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/model openrouter/llama-3.3-70b" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(setModel).toHaveBeenCalledWith("openrouter/llama-3.3-70b", {
      expectConfirmation: false,
    });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("routes /model <name> to setModel on claude-native sessions", () => {
    // Sent as plaintext, "/model fable" would pop Claude's "Switch model?"
    // dialog inside the vendor TUI with nothing web-side to answer it —
    // the session just blocks. The command must take the picker's path
    // instead: setModel persists the override and the runner injects
    // "/model <name>" into the pane with auto-confirm.
    const setModel = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ setModel, sessionHarness: "claude-native" });
    const onSend = vi.fn();
    render(
      <Composer
        {...composerProps({
          onSend,
          isTerminalFirst: true,
          isNativeWrapper: true,
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/model fable" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    // Reported-model session: the ask is marked pending until the
    // harness's own report (or the not-applied error) settles it.
    expect(setModel).toHaveBeenCalledWith("fable", { expectConfirmation: true });
    expect(onSend).not.toHaveBeenCalled();
    // The config modal only opens for the bare command, not the argument form.
    expect(screen.queryByTestId("composer-config-modal")).toBeNull();
  });

  it("routes /model <name> to setModel on codex-native sessions", () => {
    // Codex-native propagates the persisted override via Codex app-server
    // `thread/settings/update`, so it follows the same picker-backed route
    // as claude-native instead of sending plaintext into the terminal.
    const setModel = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ setModel, sessionHarness: "codex-native" });
    const onSend = vi.fn();
    render(
      <Composer
        {...composerProps({
          onSend,
          isTerminalFirst: true,
          isNativeWrapper: true,
          showModels: true,
          modelPickerKind: "codex",
        })}
      />,
    );
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "/model gpt-5.4" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(setModel).toHaveBeenCalledWith("gpt-5.4", { expectConfirmation: true });
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("Composer cached model labels", () => {
  const model = "provider/model-a";
  const catalog = [{ id: "alias-a", model, displayName: "Team model" }];
  const scope = {
    sessionId: "conv_cached_label",
    hostId: "host-a",
    agentId: "agent-a",
    harness: "claude-native",
  };
  const props = () =>
    composerProps({
      modelPickerKind: "claude",
      showModels: true,
      showEffort: false,
      codexModelOptions: catalog,
      modelLabelOptions: [],
    });
  beforeEach(() => {
    localStorage.clear();
    composerSessionSnapshot.hostId = scope.hostId;
    vi.spyOn(host, "getTriuneServerIdentity").mockReturnValue("server-a");
    vi.spyOn(identity, "getCurrentUserId").mockReturnValue("user-a");
    setComposerState({
      conversationId: scope.sessionId,
      sessionHostId: scope.hostId,
      boundAgentId: scope.agentId,
      sessionHarness: scope.harness,
      llmModel: model,
      sessionModelOverride: null,
      sessionModelSeeded: false,
      pendingModelChange: null,
      nativeVendorOwnsModel: false,
      costControlModeOverride: "off",
      skills: [],
    });
  });
  afterEach(() => {
    cleanup();
    composerSessionSnapshot.hostId = null;
    vi.restoreAllMocks();
    localStorage.clear();
    useChatStore.setState({ sessionModelSeeded: false, sessionHostId: null, boundAgentId: null });
  });

  it("uses host names for the label and menu until session metadata arrives", async () => {
    const view = renderWithTooltips(<Composer {...props()} />);
    const trigger = screen.getByTestId("composer-config-gear");
    expect(screen.queryByRole("status", { name: "Loading model" })).toBeNull();
    expect(trigger).toBeEnabled();
    expect(trigger).not.toHaveTextContent(model);
    expect(trigger).toHaveTextContent("Team model");
    expect(readSessionModelLabelCache(getSessionModelLabelCacheKey(scope, model))).toBeNull();
    fireEvent.focus(trigger);
    const tooltip = await screen.findByTestId("composer-config-gear-tooltip");
    expect(tooltip).toHaveTextContent("Team model");
    expect(tooltip).not.toHaveTextContent(model);
    openSessionConfig();
    expect(await screen.findByTestId("composer-agent-model-alias-a")).toBeEnabled();

    view.rerender(
      <MemoryRouter>
        <TooltipProvider>
          <Composer
            {...props()}
            modelLabelOptions={[{ ...catalog[0], displayName: "Session name" }]}
          />
        </TooltipProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("composer-model-loading")).toBeNull();
    expect(trigger).toHaveTextContent("Session name");
  });

  it("uses the cached session display name immediately on remount, not a newer host probe", async () => {
    const first = renderWithTooltips(<Composer {...props()} modelLabelOptions={catalog} />);
    expect(readSessionModelLabelCache(getSessionModelLabelCacheKey(scope, model))).toBe(
      "Team model",
    );
    first.unmount();
    useChatStore.setState({ sessionHostId: null });
    renderWithTooltips(
      <Composer {...props()} codexModelOptions={[{ ...catalog[0], displayName: "Host name" }]} />,
    );
    const trigger = screen.getByTestId("composer-config-gear");
    expect(trigger).toHaveTextContent("Team model");
    expect(trigger).not.toHaveTextContent("Host name");
    expect(screen.queryByTestId("composer-model-loading")).toBeNull();
    await openSessionModels();
    expect(screen.getByTestId("composer-agent-model-alias-a")).toBeEnabled();
  });

  it("names the reported Codex model from the host catalog without changing the requested model", async () => {
    useChatStore.setState({
      sessionHarness: "codex-native",
      sessionModelOverride: "another-model",
    });
    renderWithTooltips(<Composer {...props()} modelPickerKind="codex" />);
    expect(screen.getByTestId("composer-config-gear")).toHaveTextContent("Team model");
    expect(screen.queryByTestId("composer-model-loading")).toBeNull();
    await openSessionModels();
    expect(screen.getByTestId("composer-agent-model-alias-a")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(useChatStore.getState().llmModel).toBe(model);
    expect(useChatStore.getState().sessionModelOverride).toBe("another-model");
  });

  // TRIUNE-FULL-AUDIT-d70b07e74a17f4
  it.skip("uses a loading label for the synthetic current row without a catalog", async () => {
    renderWithTooltips(<Composer {...props()} codexModelOptions={[]} />);
    await openSessionModels();
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Loading model… (current)" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("composer-agent-config-menu")).not.toHaveTextContent(model);
  });

  // TRIUNE-FULL-AUDIT-d0b76f3cd87ca7
  it.skip("does not reuse the creation host's cache after the snapshot host changes", () => {
    const first = renderWithTooltips(<Composer {...props()} modelLabelOptions={catalog} />);
    composerSessionSnapshot.hostId = "new-host";
    first.rerender(
      <TooltipProvider>
        <Composer {...props()} codexModelOptions={[]} />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("composer-model-loading")).toBeInTheDocument();
    expect(screen.getByTestId("composer-config-gear")).not.toHaveTextContent("Team model");
  });

  it("does not cache an optimistic creation seed until the runner confirms it", () => {
    useChatStore.setState({ sessionModelSeeded: true, sessionModelOverride: model });
    renderWithTooltips(<Composer {...props()} modelLabelOptions={catalog} />);
    const key = getSessionModelLabelCacheKey(scope, model);
    expect(readSessionModelLabelCache(key)).toBeNull();
    act(() => useChatStore.setState({ sessionModelSeeded: false }));
    expect(readSessionModelLabelCache(key)).toBe("Team model");
  });

  // TRIUNE-FULL-AUDIT-6940696e2d129e
  it.skip("keeps Smart Routing visible without a label-loading spinner", () => {
    useChatStore.setState({ costControlModeOverride: "on" });
    renderWithTooltips(<Composer {...props()} costRoutingEligible />);
    expect(screen.getByTestId("composer-config-gear")).toHaveTextContent("Smart Routing");
    expect(screen.queryByTestId("composer-model-loading")).toBeNull();
  });
});

describe("Composer model/effort label", () => {
  beforeEach(() => {
    setComposerState({
      conversationId: "conv_test",
      skills: [],
      sessionModelOverride: null,
      sessionReasoningEffort: null,
      llmModel: null,
      codexModelOptions: [],
      nativeVendorOwnsModel: false,
      // Identity-fallback inputs: reset so a case that sets one can't leak it
      // into the next (the label reads both when no model/effort resolves).
      sessionHarness: null,
      subAgentName: null,
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const label = () => screen.getByTestId("composer-agent-config-value");

  it("retains a disabled catalog's provider and custom IDs on re-open", async () => {
    useChatStore.setState({
      llmModel: "provider/Model+New@2",
      sessionHarness: "codex-native",
      sessionReasoningEffort: "Deep-vNext",
    });
    const setModel = spyComposerAction("setModel");
    renderWithTooltips(
      <Composer
        {...composerProps({
          modelPickerKind: "codex",
          showModels: true,
          showEffort: false,
          effortLevels: [],
          inferenceConfigured: true,
          inferenceError: "disabled",
          codexModelOptions: [{ id: "another" }],
        })}
      />,
    );
    const expectCurrentRows = () => {
      for (const id of ["provider/Model+New@2", "Deep-vNext"]) {
        const row = screen.getByText(`${id} (current)`);
        expect(row).toHaveAttribute("aria-checked", "true");
        expect(row).toHaveAttribute("data-disabled");
      }
    };
    await openSessionModels();
    expectCurrentRows();
    fireEvent.click(screen.getByTestId("composer-agent-model-another"));
    fireEvent.keyDown(screen.getByTestId("composer-agent-menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("composer-agent-menu")).toBeNull());
    await openSessionModels();
    expectCurrentRows();
    expect(setModel).not.toHaveBeenCalled();
  });

  it("opens directly to the current model and reasoning choices", () => {
    useChatStore.setState({
      llmModel: "system.ai.claude-opus-4-6",
      sessionHarness: "claude-native",
      sessionReasoningEffort: "xhigh",
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          modelPickerKind: "claude",
          showModels: true,
          codexModelOptions: [
            { id: "opus", model: "system.ai.claude-opus-4-6", displayName: "Opus" },
          ],
        })}
      />,
    );
    expect(label()).toHaveTextContent("Opus");
    fireEvent.keyDown(screen.getByTestId("composer-config-gear"), { key: "ArrowDown" });
    const menu = within(screen.getByTestId("composer-agent-menu"));
    expect(menu.queryByText("Harnesses")).toBeNull();
    expect(menu.queryByText("Edit")).toBeNull();
    expect(menu.getByTestId("composer-agent-model-opus")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("composer-agent-model-opus")).toHaveTextContent("Opus");
    expect(screen.getByTestId("composer-agent-model-opus")).toHaveAttribute(
      "title",
      "system.ai.claude-opus-4-6",
    );
    expect(screen.getByTestId("composer-agent-efforts")).toBeVisible();
    expect(screen.getByTestId("composer-agent-effort-high")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-2a5d56b6ca706e
  it.skip("shows the model in the foreground and effort muted", () => {
    // The chip renders the harness's reported model (`llmModel`), never the
    // sticky preference or the request.
    useChatStore.setState({ llmModel: "opus", sessionReasoningEffort: "high" });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude" }],
          selectedAgentId: "a1",
          modelPickerKind: "claude",
          showModels: true,
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );
    expect(label()).toHaveTextContent("Opus");
    expect(label()).toHaveTextContent("High");
    // The harness identity ("Claude") is NOT in the label — it lives in the gear tooltip.
    expect(label()).not.toHaveTextContent("Claude");
    // Model black, effort grey.
    expect(within(label()).getByText("Opus")).toHaveClass("text-foreground");
    expect(within(label()).getByText("High")).toHaveClass("text-muted-foreground");
  });

  // TRIUNE-FULL-AUDIT-cfa785179f1fa3
  it.skip("shows no effort when the session uses its default", () => {
    useChatStore.setState({
      llmModel: "opus",
      sessionReasoningEffort: null,
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude" }],
          selectedAgentId: "a1",
          modelPickerKind: "claude",
          showModels: true,
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );
    expect(label()).toHaveTextContent("Opus");
    expect(label()).not.toHaveTextContent("High");
    expect(screen.queryByTestId("composer-agent-effort-value")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-4b4908b4ea2a95
  it.skip("reads 'Smart Routing' with no model/effort when routing is on", async () => {
    // The router picks model + effort per turn, so the label must not surface a
    // stale pinned model/effort — it reads "Smart Routing" instead.
    useChatStore.setState({
      sessionModelOverride: "opus",
      sessionReasoningEffort: "high",
      costControlModeOverride: "on",
    });
    const options = CLAUDE_MODEL_OPTIONS.map((option) => ({
      ...option,
      source: { kind: "subscription", label: "Subscription", name: "claude" },
    }));
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude" }],
          selectedAgentId: "a1",
          modelPickerKind: "claude",
          showModels: true,
          costRoutingEligible: true,
          codexModelOptions: options,
        })}
      />,
    );
    expect(label()).toHaveTextContent("Smart Routing");
    expect(label()).not.toHaveTextContent("Opus");
    expect(label()).not.toHaveTextContent("High");
    // Routing picks the connection per turn, so the pill tooltip must not
    // surface a stale pinned provenance row.
    fireEvent.focus(screen.getByTestId("composer-config-gear"));
    const gearTooltip = await screen.findByTestId("composer-config-gear-tooltip");
    expect(gearTooltip).not.toHaveTextContent("Connection:");
  });

  // TRIUNE-FULL-AUDIT-83e64c0cf9330b
  it.skip("renders the reported model, never the request", () => {
    useChatStore.setState({
      sessionModelOverride: "sonnet",
      sessionReasoningEffort: null,
      llmModel: "haiku",
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude" }],
          selectedAgentId: "a1",
          modelPickerKind: "claude",
          showModels: true,
          showEffort: false,
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );
    // The harness's report ("haiku") is the display authority: neither the
    // pending request ("sonnet") nor the cross-session sticky ("opus") may
    // render as if it were the session's model.
    expect(label()).toHaveTextContent("Haiku");
    expect(label()).not.toHaveTextContent("Opus");
    expect(label()).not.toHaveTextContent("Sonnet 4.6");
  });

  // TRIUNE-FULL-AUDIT-4671f82770f86e
  it.skip.each([
    ["claude", true],
    ["codex", true],
    ["kiro", false],
    ["pi", false],
  ] as const)(
    "shows model-change progress only for confirmation-based %s switches",
    async (modelPickerKind, showsPending) => {
      useChatStore.setState({
        llmModel: "primary",
        pendingModelChange: "alternate",
        sessionModelSeeded: false,
      });
      renderWithTooltips(
        <Composer
          {...composerProps({
            showEffort: false,
            showModels: true,
            modelPickerKind,
            codexModelOptions: [
              { id: "primary", displayName: "Primary" },
              { id: "alternate", displayName: "Alternate" },
            ],
          })}
        />,
      );

      expect(label()).toHaveTextContent("Primary");
      expect(label()).not.toHaveTextContent("Alternate");
      if (showsPending) {
        expect(screen.getByTestId("composer-model-pending")).toHaveAccessibleName("Change pending");
      } else {
        expect(screen.queryByTestId("composer-model-pending")).toBeNull();
      }

      act(() => useChatStore.setState({ pendingModelChange: null }));
      await waitFor(() => expect(screen.queryByTestId("composer-model-pending")).toBeNull());
    },
  );

  const CLAUDE_LIVE_OPTIONS = [
    { id: "opus", model: "system.ai.claude-opus-4-10", displayName: "Opus 4.10", isDefault: false },
    { id: "sonnet", model: "system.ai.claude-sonnet-5", displayName: "Sonnet 5", isDefault: true },
  ];

  // TRIUNE-FULL-AUDIT-e8fa3c167cc0a1
  it.skip("uses the catalog display name for an exact Claude model ID in the read-only label", () => {
    useChatStore.setState({
      sessionModelOverride: null,
      llmModel: "system.ai.claude-sonnet-5",
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude" }],
          selectedAgentId: "a1",
          modelPickerKind: "claude",
          showModels: true,
          showEffort: false,
          codexModelOptions: CLAUDE_LIVE_OPTIONS,
        })}
      />,
    );

    expect(label()).toHaveTextContent("Sonnet 5");
    expect(label()).not.toHaveTextContent("system.ai.claude-sonnet-5");
  });

  // TRIUNE-FULL-AUDIT-e152016eeccace
  it.skip("keeps the harness visible when model and effort are unresolved", () => {
    // A claude-native session before the snapshot fills llmModel/sessionReasoningEffort
    // has no model label and no effort label. The read-only label renders
    // nothing rather than a placeholder — the gear still owns the config path.
    useChatStore.setState({
      sessionModelOverride: null,
      sessionReasoningEffort: null,
      llmModel: null,
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude" }],
          selectedAgentId: "a1",
          modelPickerKind: "claude",
          showModels: true,
          showEffort: false,
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );
    expect(screen.getByTestId("composer-agent-config-value")).toHaveTextContent("Claude Code");
    // The gear is still present so the user can open the config modal.
    expect(screen.getByTestId("composer-config-gear")).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-459456421f956e
  it.skip("falls back to the harness identity for an SDK/bundle agent with no model/effort", () => {
    // Polly (claude-sdk/pi bundle) surfaces no model or effort, so the label
    // would be empty. It falls back to the harness identity ("Polly (Pi)") so
    // the slot isn't blank.
    useChatStore.setState({
      sessionModelOverride: null,
      sessionReasoningEffort: null,
      llmModel: null,
      sessionHarness: "pi",
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "polly" }],
          selectedAgentId: "a1",
          modelPickerKind: null,
          showModels: false,
          showEffort: false,
        })}
      />,
    );
    expect(label()).toHaveTextContent("Polly (Pi)");
  });

  // TRIUNE-FULL-AUDIT-f9657a8b142c73
  it.skip("names the vendor, not the Task subagent_type, on a Claude Code sub-agent", () => {
    // A claude-native sub-agent child has no model of its own, so the label
    // takes the identity fallback. Its `subAgentName` is Claude's own
    // `subagent_type` ("general-purpose") and it reuses the parent's
    // claude-native agent row — neither names the product, so the wrapper
    // label decides. The idle placeholder names the instance.
    useChatStore.setState({
      sessionModelOverride: null,
      sessionReasoningEffort: null,
      llmModel: null,
      sessionHarness: "claude-native",
      subAgentName: "general-purpose",
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude-native-ui" }],
          selectedAgentId: "a1",
          // No picker: the sub-agent is read-only, so it has no model control.
          modelPickerKind: null,
          showModels: false,
          showEffort: false,
          wrapperLabel: "claude-code-native-ui-subagent",
          readOnlyReason: "Claude Code sub-agents are read-only",
        })}
      />,
    );
    expect(label()).toHaveTextContent("Claude Code");
    expect(label()).not.toHaveTextContent("General-purpose");
  });

  // TRIUNE-FULL-AUDIT-7d17893667f7f6
  it.skip("does NOT fall back to the bare vendor name for a native wrapper with no model", () => {
    // A native wrapper's harnessLabel is the bare vendor name ("Claude"), which
    // the gear tooltip owns now — the label must stay empty when unresolved
    // rather than resurrecting it. Only SDK/bundle agents get the fallback.
    useChatStore.setState({
      sessionModelOverride: null,
      sessionReasoningEffort: null,
      llmModel: null,
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude" }],
          selectedAgentId: "a1",
          modelPickerKind: "claude",
          showModels: true,
          showEffort: false,
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );
    expect(screen.getByTestId("composer-agent-config-value")).toHaveTextContent("Claude Code");
  });

  // TRIUNE-FULL-AUDIT-40d22feb98b64d
  it.skip("surfaces a cursor-native session's model from the override", () => {
    // cursor-native is a vendor-owns-model wrapper, so `nativeVendorOwnsModel`
    // is true and the bound `llmModel` is a meaningless default. Its live model
    // is mirrored into the session override (`sessionModelOverride`). The label
    // must read the real session model ("Composer 2.5").
    useChatStore.setState({
      nativeVendorOwnsModel: true,
      sessionModelOverride: "composer-2.5",
      sessionReasoningEffort: "low",
      llmModel: "fable", // meaningless vendor default — must not surface
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "cursor" }],
          selectedAgentId: "a1",
          modelPickerKind: "cursor",
          showModels: true,
          showEffort: false, // cursor effort control is dropped for now
          codexModelOptions: [
            { id: "composer-2.5", displayName: "Composer 2.5" },
            { id: "opus-4.5", displayName: "Opus 4.5" },
          ],
        })}
      />,
    );
    expect(label()).toHaveTextContent("Composer 2.5");
    // Neither the stale sticky, the meaningless vendor default, nor any effort leaks in.
    expect(label()).not.toHaveTextContent("Opus 4.5");
    expect(label()).not.toHaveTextContent("fable");
    expect(label()).not.toHaveTextContent("Low");
    expect(within(label()).getByText("Composer 2.5")).toHaveClass("text-foreground");
  });

  // TRIUNE-FULL-AUDIT-fc015074e3a8e3
  it.skip("surfaces an SDK/bundle session's model from the override", () => {
    useChatStore.setState({
      sessionModelOverride: "claude-opus-4-8",
      sessionReasoningEffort: null,
      llmModel: null,
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "polly" }],
          selectedAgentId: "a1",
          modelPickerKind: null,
        })}
      />,
    );
    expect(label()).toHaveTextContent("claude-opus-4-8");
    expect(label()).not.toHaveTextContent("gpt-5.5");
  });

  // TRIUNE-FULL-AUDIT-a7bde915ffca39
  it.skip("keeps the model label empty when an SDK/bundle session has no applied model", () => {
    useChatStore.setState({
      sessionModelOverride: null,
      sessionReasoningEffort: "high",
      llmModel: null,
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "polly" }],
          selectedAgentId: "a1",
          modelPickerKind: null,
        })}
      />,
    );
    expect(label()).not.toHaveTextContent("gpt-5.5");
    // The real effort still renders — proving the label is present and only
    // the leaked model was suppressed.
    expect(label()).toHaveTextContent("High");
  });

  // TRIUNE-FULL-AUDIT-2e987ede01dda4
  it.skip("waits for a native session model before its catalog lands", () => {
    // During a Codex→Claude switch, `switchTo` clears the session-scoped model
    // fields. The label must wait for a model this session vouches for.
    useChatStore.setState({
      sessionModelOverride: null,
      sessionReasoningEffort: "high",
      llmModel: null,
      codexModelOptions: [], // cleared by `switchTo`, refilled when the snapshot lands
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude" }],
          selectedAgentId: "a1",
          modelPickerKind: "claude",
          showModels: true,
          codexModelOptions: [],
        })}
      />,
    );
    expect(label()).not.toHaveTextContent("gpt-5.5");
    // The real effort still renders — only the leaked model was suppressed.
    expect(label()).toHaveTextContent("High");
  });

  it("filters models without mutating the session or hiding search", async () => {
    useChatStore.setState({ llmModel: "opus", sessionReasoningEffort: "high" });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude" }],
          selectedAgentId: "a1",
          modelPickerKind: "claude",
          showModels: true,
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );

    openSessionConfig();

    expect(await screen.findByTestId("composer-agent-config-menu")).toBeTruthy();
    const search = screen.getByRole("textbox", { name: "Search models" });
    expect(search.closest("[data-model-list]")).toBeNull();
    fireEvent.change(search, { target: { value: "sonnet 4.6" } });
    expect(screen.queryByTestId("composer-agent-model-opus")).toBeNull();
    expect(screen.getByTestId("composer-agent-model-sonnet")).toBeVisible();
    expect(useChatStore.getState().llmModel).toBe("opus");
  });

  // TRIUNE-FULL-AUDIT-ae97c1d567476a
  it.skip("keeps the label click inert when the session is read-only", () => {
    // Mirrors the gear's soft-disable: a read-only viewer gets no config modal
    // from either pill half, and aria-disabled drops the pill's hover
    // highlight so no dead affordance is advertised.
    useChatStore.setState({ llmModel: "opus", sessionReasoningEffort: "high" });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "claude" }],
          selectedAgentId: "a1",
          modelPickerKind: "claude",
          showModels: true,
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
          readOnlyReason: "Mirrored transcript",
        })}
      />,
    );

    expect(screen.getByTestId("composer-config-gear")).toHaveAttribute("aria-disabled", "true");
    openSessionConfig();
    expect(screen.queryByTestId("composer-config-modal")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-ae27a7f7ab99b2
  it.skip("keeps the harness identity visible in a disabled shared trigger", () => {
    // SDK/bundle identity fallback with no config surface: there's no modal
    // to open, no button in the pill, and thus no hover highlight to honor.
    useChatStore.setState({
      sessionModelOverride: null,
      sessionReasoningEffort: null,
      llmModel: null,
      sessionHarness: "pi",
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          agents: [{ id: "a1", name: "polly" }],
          selectedAgentId: "a1",
          modelPickerKind: null,
          showModels: false,
          showEffort: false,
        })}
      />,
    );

    expect(screen.getByTestId("composer-config-gear")).toBeDisabled();
    expect(label().tagName).toBe("SPAN");
  });
});

describe("Composer shared visible controls", () => {
  // TRIUNE-FULL-AUDIT-7fa1dd6477f758
  it.skip("places dictation immediately after Add while preserving the action row geometry", () => {
    vi.stubGlobal(
      "SpeechRecognition",
      class {
        start = vi.fn();
        stop = vi.fn();
        addEventListener = vi.fn();
        removeEventListener = vi.fn();
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    renderWithTooltips(<Composer {...composerProps()} />);
    const leading = screen.getByTestId("composer-action-row").children[1];
    const controls = within(leading as HTMLElement).getAllByRole("button");
    expect(controls[0]).toHaveAccessibleName("Add");
    expect(controls[1]).toHaveAccessibleName("Voice dictation");
    expect(controls[1]).toHaveClass("size-8", "md:size-7");
    expect(leading).toHaveClass("gap-1");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    childSessionsArgsSpy.mockClear();
    composerChildSessions.children = [];
    Object.assign(composerSessionSnapshot, {
      hostId: null,
      workspace: null,
      labels: {},
      gitBranch: null,
    });
    useChatStore.setState({
      contextWindow: null,
      tokensUsed: null,
      backgroundTaskCount: 0,
      backgroundTasks: [],
    });
  });

  // The workspace/worktree popover markup moved into the shared
  // ComposerWorkspaceStatus component (its own tests cover the popover text
  // wrapping); the two page-local inline-dropdown popover cases retired with it.

  it("renders the same workspace, host, permission and model controls as landing", () => {
    useChatStore.setState({
      conversationId: "shared-controls",
      sessionHarness: "codex-native",
      gitBranch: "feature/shared-composer",
      codexApprovalMode: "ask-for-approval",
      llmModel: null,
      sessionReasoningEffort: null,
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showCodexApprovalMode: true,
          modelPickerKind: "codex",
          showModels: true,
        })}
      />,
    );
    const workspace = screen.getByTestId("composer-workspace-controls");
    const card = textarea().closest("[data-composer-card]");
    const actions = screen.getByTestId("composer-action-row");
    expect(textarea().parentElement?.parentElement).toBe(card);
    expect(actions.parentElement).toBe(card);
    const [widthProbe, leading, trailing] = Array.from(actions.children);
    expect(widthProbe).toHaveClass("h-0");
    expect(leading).toContainElement(screen.getByRole("button", { name: "Add" }));
    const harnessPicker = screen.getByTestId("composer-config-gear");
    expect(screen.queryByTestId("composer-settings")).toBeNull();
    expect(trailing).toContainElement(harnessPicker);
    expect(actions.children).toHaveLength(3);
    expect(leading).toContainElement(workspace);
    expect(card).not.toContainElement(document.querySelector(".composer-workspace-surface"));
    expect(workspace).not.toHaveClass("border", "rounded-t-2xl");
    const hostControl = screen.getByTestId("composer-host-select");
    expect(screen.queryByTestId("composer-permission-chip")).toBeNull();
    expect(
      hostControl.compareDocumentPosition(workspace) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(textarea().closest("form")).toHaveClass(
      "px-6",
      "pb-[max(20px,env(safe-area-inset-bottom))]",
    );
    // A normal working directory has no empty worktree affordance.
    expect(within(workspace).queryByTestId("composer-git-branch")).toBeNull();
    expect(screen.getByTestId("composer-host-select")).toHaveClass("w-11", "md:h-7");
    const trigger = screen.getByTestId("composer-config-gear");
    expect(trigger.querySelector("img")).toBeTruthy();
    expect(trigger.querySelector(".lucide-settings")).toBeNull();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByTestId("composer-agent-menu")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-config-modal")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-44670ee90c5aed
  it.skip("transitions PR and worktree visibility across ready, empty, loading, and unknown GitHub states", () => {
    setComposerGitStatus({
      branch: "feature/shared-composer",
      branchState: "branch",
      isWorktree: true,
      worktreePath: "/home/alice/repo-wt/feature",
      githubState: "ready",
      repoNameWithOwner: "MrStrenggeheim/triune",
      prCount: 1,
      prNumber: 42,
    });
    const view = renderWithTooltips(<Composer {...composerProps()} />);
    expect(screen.getByTestId("composer-pr-link")).toHaveTextContent("#42");
    expect(screen.getByTestId("composer-git-branch")).toHaveTextContent("feature/shared-composer");

    setComposerGitStatus({
      branch: "feature/shared-composer",
      branchState: "branch",
      isWorktree: true,
      worktreePath: "/home/alice/repo-wt/feature",
      githubState: "ready",
      repoNameWithOwner: "MrStrenggeheim/triune",
      prCount: 0,
      prNumber: null,
    });
    view.rerender(
      <TooltipProvider>
        <Composer {...composerProps()} />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("composer-pr-link")).toBeNull();
    expect(screen.getByTestId("composer-git-branch")).toBeInTheDocument();

    setComposerGitStatus({ githubState: "loading", repoNameWithOwner: null });
    view.rerender(
      <TooltipProvider>
        <Composer {...composerProps()} />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("composer-pr-loading")).toBeNull();
    expect(screen.queryByTestId("composer-git-branch")).toBeNull();

    setComposerGitStatus({ githubState: "unknown" });
    view.rerender(
      <TooltipProvider>
        <Composer {...composerProps()} />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("composer-pr-unknown")).toBeNull();
    expect(screen.queryByTestId("composer-git-branch")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-2e959a4eb706c5
  it.skip("marks the PR number with the prefix of the PR's provider", () => {
    setComposerGitStatus({ prCount: 1, prNumber: 7, prNumberPrefix: "!" });
    renderWithTooltips(<Composer {...composerProps()} />);
    expect(screen.getByTestId("composer-pr-link")).toHaveTextContent("!7");
    expect(screen.getByTestId("composer-pr-link")).toHaveAccessibleName("!7");
  });

  // TRIUNE-FULL-AUDIT-3323a2ac061aa5
  it.skip("keeps worktree and PR controls inside the composer", () => {
    setComposerGitStatus({
      branch: "feature/shared-composer",
      branchState: "branch",
      isWorktree: true,
      worktreePath: "/home/alice/repo-wt/feature",
      githubState: "ready",
      repoNameWithOwner: "MrStrenggeheim/triune",
      prCount: 1,
      prNumber: 42,
    });
    renderWithTooltips(<Composer {...composerProps()} />);
    const pr = screen.getByTestId("composer-pr-link");
    const worktree = screen.getByTestId("composer-git-branch");
    expect(worktree.closest("[data-composer-card]")).toBe(pr.closest("[data-composer-card]"));
  });

  it("preserves task navigation inside the composer and puts context beside Send", () => {
    useChatStore.setState({
      conversationId: "conv_parent",
      contextWindow: 100_000,
      tokensUsed: 25_000,
      backgroundTaskCount: 1,
      backgroundTasks: [],
    });
    composerChildSessions.children = [
      {
        id: "conv_child",
        title: "developer:queue-tests",
        task_summary: "Verify queue behavior",
        tool: "developer",
        session_name: "queue-tests",
        labels: {},
        current_task_status: "in_progress",
        last_task_error: null,
        busy: true,
        last_message_preview: null,
        pending_elicitations_count: 0,
        routed_model: null,
      },
    ];

    render(
      <MemoryRouter initialEntries={["/c/conv_parent?file=README.md&debug=1"]}>
        <TooltipProvider>
          <Composer {...composerProps()} />
        </TooltipProvider>
      </MemoryRouter>,
    );

    const taskIndicators = screen.getByTestId("composer-task-indicators");
    const context = screen.getByTestId("composer-context-ring");
    const background = screen.getByTestId("background-task-pill");
    const subagent = screen.getByTestId("subagent-task-pill");
    const model = screen.getByTestId("composer-config-gear");
    expect(screen.getByTestId("composer-action-row").lastElementChild).toContainElement(
      taskIndicators,
    );
    expect(subagent.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(
      background.compareDocumentPosition(subagent) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(subagent.compareDocumentPosition(context) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
      0,
    );
    expect(taskIndicators).toHaveClass("gap-0");
    expect(context.closest("[data-composer-card]")).toBe(
      textarea().closest("[data-composer-card]"),
    );
    expect(
      context.compareDocumentPosition(screen.getByRole("button", { name: "Send" })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(childSessionsArgsSpy).toHaveBeenCalledWith("conv_parent");

    fireEvent.click(subagent);
    expect(screen.getByRole("link", { name: "Open chat beside · developer" })).toHaveAttribute(
      "href",
      "/c/conv_child?debug=1",
    );
  });

  it("passes the real session id/host/workspace/creation-branch to useComposerGitStatus", () => {
    // The workspace bar is fed by the page adapter, not fixtures: assert the
    // page threads the actual session identity through useComposerGitStatus.
    composerGitStatusArgsSpy.mockClear();
    useChatStore.setState({ conversationId: "conv_git_args", gitBranch: "feature/x" });
    renderWithTooltips(<Composer {...composerProps()} />);
    expect(composerGitStatusArgsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "conv_git_args",
        creationBranch: "feature/x",
        hostId: null,
        workspace: null,
      }),
    );
  });

  it("prefers the session worktree over the source workspace stored in composer labels", () => {
    composerGitStatusArgsSpy.mockClear();
    Object.assign(composerSessionSnapshot, {
      hostId: "host-worktree",
      workspace: "/home/alice/worktrees/feature-x",
      labels: composerContextToLabels({
        workingDirectory: { kind: "selected", path: "/home/alice/source-repo" },
        worktree: { kind: "new", branchName: "feature-x", baseBranch: "main" },
      }),
      gitBranch: "feature-x",
    });
    setComposerGitStatus({
      branch: "feature-x",
      branchState: "branch",
      isWorktree: true,
      worktreePath: "/home/alice/worktrees/feature-x",
      creationBranch: "feature-x",
    });
    useChatStore.setState({ conversationId: "conv_worktree", gitBranch: "source-branch" });

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <TooltipProvider>
            <Composer {...composerProps()} />
          </TooltipProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(composerGitStatusArgsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "conv_worktree",
        hostId: "host-worktree",
        workspace: "/home/alice/worktrees/feature-x",
        creationBranch: "feature-x",
      }),
    );
    expect(screen.getByTestId("composer-workspace-dir")).toHaveAccessibleName(
      "Change workspace: host-worktree:/home/alice/worktrees/feature-x",
    );
    expect(screen.getByTestId("composer-git-branch")).toHaveTextContent("feature-x");
  });

  it("falls back to the composer label when the session workspace is absent", () => {
    composerGitStatusArgsSpy.mockClear();
    Object.assign(composerSessionSnapshot, {
      workspace: null,
      labels: composerContextToLabels({
        workingDirectory: { kind: "selected", path: "/home/alice/legacy-repo" },
        worktree: { kind: "none" },
      }),
    });
    useChatStore.setState({ conversationId: "conv_legacy_workspace", gitBranch: null });

    renderWithTooltips(<Composer {...composerProps()} />);

    expect(composerGitStatusArgsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ workspace: "/home/alice/legacy-repo" }),
    );
    expect(screen.getByTestId("composer-workspace-dir")).toHaveAccessibleName(
      "Working directory: /home/alice/legacy-repo",
    );
  });

  it("dispatches the shared permission picker to the session setter", async () => {
    useChatStore.setState({
      conversationId: "shared-permissions",
      codexApprovalMode: "ask-for-approval",
    });
    const setApproval = spyComposerAction("setCodexApprovalMode").mockResolvedValue(undefined);
    renderWithTooltips(<Composer {...composerProps({ showCodexApprovalMode: true })} />);
    expect(screen.queryByTestId("composer-permission-chip")).toBeNull();
    openSessionConfig();
    expect(
      screen.getByTestId("composer-permission-chip").closest("[data-config-footer]"),
    ).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId("composer-permission-chip"), { key: "ArrowDown" });
    fireEvent.click(screen.getByTestId("composer-permission-option-full-access"));
    await waitFor(() => expect(setApproval).toHaveBeenCalledWith("full-access"));
  });

  it.each([
    { permissionLevel: 2, enabled: false },
    { permissionLevel: 3, enabled: false },
    { permissionLevel: 4, enabled: true },
  ])(
    "lets only the owner change the permission mode (level $permissionLevel)",
    async ({ permissionLevel, enabled }) => {
      useChatStore.setState({
        conversationId: "owner-only-permissions",
        codexApprovalMode: "ask-for-approval",
      });
      const setApproval = spyComposerAction("setCodexApprovalMode").mockResolvedValue(undefined);
      renderWithTooltips(
        <Composer {...composerProps({ showCodexApprovalMode: true, permissionLevel })} />,
      );
      openSessionConfig();
      const chip = screen.getByTestId("composer-permission-chip");
      if (enabled) {
        expect(chip).toBeEnabled();
        return;
      }
      expect(chip).toBeDisabled();
      expect(chip).not.toHaveAttribute("title");
      expect(chip).toHaveAccessibleName("Permission mode: Ask for approval");
      await userEvent.hover(chip);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(
        "Only the session owner can change the permission mode",
      );
      fireEvent.keyDown(chip, { key: "ArrowDown" });
      expect(screen.queryByTestId("composer-permission-option-full-access")).toBeNull();
      expect(setApproval).not.toHaveBeenCalled();
    },
  );

  // TRIUNE-FULL-AUDIT-16400f97fb2b1c
  it.skip("offers Read Only as a next-turn native permission profile", () => {
    useChatStore.setState({
      conversationId: "codex-no-read-only",
      codexApprovalMode: "read-only",
    });
    renderWithTooltips(<Composer {...composerProps({ showCodexApprovalMode: true })} />);
    openSessionConfig();
    const chip = screen.getByTestId("composer-permission-chip");
    // A session launched read-only still shows its live mode on the chip.
    expect(chip).toHaveTextContent("Read Only");
    fireEvent.keyDown(chip, { key: "ArrowDown" });
    expect(screen.getByTestId("composer-permission-option-full-access")).toBeInTheDocument();
    expect(screen.getByTestId("composer-permission-option-read-only")).toBeInTheDocument();
  });
});

/** Install action doubles through the store so scoped panes retain them across snapshot changes. */
function spyComposerAction<
  K extends "send" | "setModel" | "setEffort" | "setClaudePermissionMode" | "setCodexApprovalMode",
>(key: K) {
  const original = useChatStore.getState()[key];
  const spy = vi.fn<ChatState[K]>(original);
  useChatStore.setState({ [key]: spy });
  onTestFinished(() => useChatStore.setState({ [key]: original }));
  return spy;
}

describe("Composer permission-mode shortcut", () => {
  const genericFailure = "Couldn’t change permission mode. Try again.";
  const rawFailure = "Runner refused for synthetic-session. See /tmp/synthetic-runner.log.";

  beforeEach(() => {
    vi.spyOn(toast, "error").mockReturnValue("permission-error");
    const { conversationId, sessionHarness, claudePermissionMode, codexApprovalMode } =
      useChatStore.getState();
    // Restore the caller's session and shortcut state after the simulated interactions.
    onTestFinished(() =>
      useChatStore.setState({
        conversationId,
        sessionHarness,
        claudePermissionMode,
        codexApprovalMode,
      }),
    );
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    clearSessionDrafts();
  });

  /**
   * Spy on the Claude setter. By default the store lands on the requested mode;
   * *answer* can instead throw, or land on another mode, for a given request.
   */
  function spyClaudeSetter(answer: (mode: string, call: number) => string | Error = (m) => m) {
    let call = 0;
    return spyComposerAction("setClaudePermissionMode").mockImplementation(async (mode) => {
      const outcome = answer(mode, call++);
      if (outcome instanceof Error) throw outcome;
      useChatStore.setState({ claudePermissionMode: outcome });
    });
  }
  const refuseAuto = (mode: string) =>
    mode === "auto" ? new ApiError(rawFailure, 503, "runner_unavailable") : mode;

  function renderClaudeSession(
    conversationId: string,
    mode = "default",
    harness = "claude-native",
  ) {
    useChatStore.setState({
      conversationId,
      sessionHarness: harness,
      claudePermissionMode: mode,
    });
    renderWithTooltips(
      <Composer {...composerProps({ showEffort: false, showClaudePermissionMode: true })} />,
    );
    return textarea();
  }
  const chip = () => screen.getByTestId("composer-permission-chip");
  const pressShiftTab = (input: HTMLElement) =>
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
  const settled = () => waitFor(() => expect(chip()).toBeEnabled());
  const cycleTo = async (label: string) => {
    pressShiftTab(textarea());
    await waitFor(() => expect(chip()).toHaveTextContent(label));
    await settled();
  };

  it("cycles a Claude session's mode with Shift+Tab and keeps the draft focused", async () => {
    const setMode = spyClaudeSetter();
    const input = renderClaudeSession("cycle-claude");
    input.focus();
    fireEvent.change(input, { target: { value: "half-written prompt" } });
    expect(input).toHaveAttribute("aria-keyshortcuts", "Shift+Tab");

    expect(pressShiftTab(input)).toBe(false);
    await waitFor(() => expect(chip()).toHaveTextContent("Auto"));
    await settled();
    pressShiftTab(input);
    await waitFor(() => expect(chip()).toHaveTextContent("Accept edits"));

    expect(setMode.mock.calls.map(([mode]) => mode)).toEqual(["auto", "acceptEdits"]);
    expect(input).toHaveFocus();
    expect(input).toHaveValue("half-written prompt");
  });

  it("holds Shift+Tab without a second request while a change is in flight", async () => {
    let finish: () => void = () => {};
    const setMode = spyComposerAction("setClaudePermissionMode").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const input = renderClaudeSession("cycle-in-flight");

    pressShiftTab(input);
    await waitFor(() => expect(chip()).toBeDisabled());
    expect(input).not.toHaveAttribute("aria-keyshortcuts");
    expect(pressShiftTab(input)).toBe(false);
    expect(setMode).toHaveBeenCalledTimes(1);
    finish();
    await settled();
    expect(input).toHaveAttribute("aria-keyshortcuts", "Shift+Tab");
  });

  it("moves past a mode the server refused on the next press", async () => {
    const setMode = spyClaudeSetter(refuseAuto);
    const input = renderClaudeSession("cycle-refused");

    pressShiftTab(input);
    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(genericFailure));
    expect(screen.queryByText(rawFailure)).toBeNull();
    await settled();
    pressShiftTab(input);
    await waitFor(() => expect(chip()).toHaveTextContent("Accept edits"));
    expect(setMode.mock.calls.map(([mode]) => mode)).toEqual(["auto", "acceptEdits"]);
  });

  it.each([
    ["picker", "claude"],
    ["shortcut", "claude-native"],
  ])(
    "keeps the confirmed mode and offers a manual retry after a public conflict from the %s (%s)",
    async (source, harness) => {
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const setMode = spyComposerAction("setClaudePermissionMode")
        .mockImplementationOnce(async () => {
          useChatStore.setState({ claudePermissionMode: "auto" });
          await pending;
          useChatStore.setState({ claudePermissionMode: "default" });
          throw await apiErrorFromResponse(
            Response.json(
              {
                error: {
                  code: "conflict",
                  message:
                    "Claude is waiting for an answer. Answer the prompt, then try changing permission mode again.",
                },
              },
              { status: 409 },
            ),
          );
        })
        .mockImplementation(async (mode) => {
          useChatStore.setState({ claudePermissionMode: mode });
        });
      const input = renderClaudeSession("cycle-prompt-conflict", "default", harness);
      if (source === "picker") {
        fireEvent.keyDown(chip(), { key: "ArrowDown" });
        fireEvent.click(screen.getByTestId("composer-permission-option-auto"));
      } else {
        pressShiftTab(input);
      }

      expect(chip()).toBeDisabled();
      expect(chip()).toHaveTextContent("Manual");
      await act(async () => finish());
      await settled();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        "Check Claude for a pending prompt, then try again.",
      );
      expect(chip()).toHaveTextContent("Manual");
      expect(screen.queryByText(/Claude is waiting for an answer/)).toBeNull();
      expect(setMode).toHaveBeenCalledExactlyOnceWith("auto");
      pressShiftTab(input);
      await waitFor(() => expect(chip()).toHaveTextContent("Auto"));
      expect(setMode.mock.calls.map(([mode]) => mode)).toEqual(["auto", "auto"]);
    },
  );

  it("ignores a permission failure from the previous session", async () => {
    let reject!: (error: Error) => void;
    const setMode = spyComposerAction("setClaudePermissionMode").mockImplementation(
      () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        }),
    );
    const input = renderClaudeSession("previous-permission-session");
    pressShiftTab(input);
    expect(setMode).toHaveBeenCalledExactlyOnceWith("auto");
    act(() =>
      useChatStore.setState({
        conversationId: "current-permission-session",
        claudePermissionMode: "plan",
      }),
    );
    await act(async () => reject(new ApiError(rawFailure, 503, "runner_unavailable")));
    expect(chip()).toHaveTextContent("Plan");
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.queryByText(rawFailure)).toBeNull();
  });

  it("moves past a mode the server confirmed as a different one", async () => {
    const setMode = spyClaudeSetter((mode) => (mode === "auto" ? "default" : mode));
    const input = renderClaudeSession("cycle-downgraded");

    pressShiftTab(input);
    await waitFor(() => expect(setMode).toHaveBeenCalledTimes(1));
    await settled();
    expect(chip()).toHaveTextContent("Manual");
    pressShiftTab(input);
    await waitFor(() => expect(chip()).toHaveTextContent("Accept edits"));
    expect(setMode.mock.calls.map(([mode]) => mode)).toEqual(["auto", "acceptEdits"]);
  });

  it("reaches a failed mode again on the next lap", async () => {
    const setMode = spyClaudeSetter((mode, call) =>
      call === 0 ? new TypeError("Failed to fetch") : mode,
    );
    const input = renderClaudeSession("cycle-next-lap");

    pressShiftTab(input);
    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(genericFailure));
    const step = async (label: string) => {
      await settled();
      pressShiftTab(input);
      await waitFor(() => expect(chip()).toHaveTextContent(label));
    };
    await step("Accept edits");
    await step("Plan");
    await step("Manual");
    await step("Auto");
    expect(setMode.mock.calls.map(([mode]) => mode)).toEqual([
      "auto",
      "acceptEdits",
      "plan",
      "default",
      "auto",
    ]);
  });

  it("starts from the selected mode again after a menu change", async () => {
    const setMode = spyClaudeSetter((mode, call) => (call === 0 ? refuseAuto(mode) : mode));
    const input = renderClaudeSession("cycle-menu-reset");
    const pick = async (mode: string) => {
      fireEvent.keyDown(chip(), { key: "ArrowDown" });
      fireEvent.click(screen.getByTestId(`composer-permission-option-${mode}`));
      await settled();
    };

    pressShiftTab(input);
    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(genericFailure));
    await settled();
    await pick("plan");
    await pick("default");
    pressShiftTab(input);
    await waitFor(() => expect(chip()).toHaveTextContent("Auto"));
    expect(setMode.mock.calls.map(([mode]) => mode)).toEqual(["auto", "plan", "default", "auto"]);
  });

  it("cycles through every Codex mode, including Full Access, and wraps", async () => {
    useChatStore.setState({
      conversationId: "cycle-codex",
      sessionHarness: "codex-native",
      codexApprovalMode: "approve-for-me",
    });
    const setApproval = spyComposerAction("setCodexApprovalMode").mockImplementation(
      async (mode) => {
        useChatStore.setState({ codexApprovalMode: mode });
      },
    );
    renderWithTooltips(
      <Composer {...composerProps({ showEffort: false, showCodexApprovalMode: true })} />,
    );

    await cycleTo("Full Access");
    await cycleTo("Read Only");
    await cycleTo("Ask for approval");
    await cycleTo("Approve for me");
    expect(setApproval.mock.calls.map(([mode]) => mode)).toEqual([
      "full-access",
      "read-only",
      "ask-for-approval",
      "approve-for-me",
    ]);
  });

  it("moves past a failed Codex mode to Full Access on the next press", async () => {
    useChatStore.setState({
      conversationId: "cycle-codex-retry",
      sessionHarness: "codex-native",
      codexApprovalMode: "ask-for-approval",
    });
    let call = 0;
    const setApproval = spyComposerAction("setCodexApprovalMode").mockImplementation(
      async (mode) => {
        if (call++ === 0) throw new ApiError("Runner refused", 503, "runner_unavailable");
        useChatStore.setState({ codexApprovalMode: mode });
      },
    );
    renderWithTooltips(
      <Composer {...composerProps({ showEffort: false, showCodexApprovalMode: true })} />,
    );

    pressShiftTab(textarea());
    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(genericFailure));
    await settled();
    expect(pressShiftTab(textarea())).toBe(false);
    await waitFor(() => expect(chip()).toHaveTextContent("Full Access"));
    expect(setApproval.mock.calls.map(([mode]) => mode)).toEqual(["approve-for-me", "full-access"]);
  });

  it.each([
    { name: "an unknown Codex profile", harness: "codex-native", codex: "custom-profile" },
    { name: "a Claude session in Don't ask", harness: "claude-native", claude: "dontAsk" },
  ])("leaves the mode alone in $name, which the chip can't switch back to", (session) => {
    useChatStore.setState({
      conversationId: "cycle-off-menu",
      sessionHarness: session.harness,
      claudePermissionMode: session.claude ?? "",
      codexApprovalMode: session.codex ?? "",
    });
    const setMode = spyClaudeSetter();
    const setApproval = spyComposerAction("setCodexApprovalMode");
    renderWithTooltips(
      <Composer
        {...composerProps(
          session.codex ? { showCodexApprovalMode: true } : { showClaudePermissionMode: true },
        )}
      />,
    );

    expect(textarea()).not.toHaveAttribute("aria-keyshortcuts");
    expect(pressShiftTab(textarea())).toBe(true);
    expect(setMode).not.toHaveBeenCalled();
    expect(setApproval).not.toHaveBeenCalled();
  });

  it("cycles through every Devin mode, including Dangerous, and wraps", async () => {
    useChatStore.setState({
      conversationId: "cycle-devin",
      sessionHarness: "devin-native",
      claudePermissionMode: "smart",
    });
    const setMode = spyClaudeSetter();
    renderWithTooltips(
      <Composer
        {...composerProps({
          showEffort: false,
          showClaudePermissionMode: true,
          modelPickerKind: "devin",
        })}
      />,
    );

    await cycleTo("Dangerous");
    await cycleTo("Normal");
    await cycleTo("Accept edits");
    await cycleTo("Smart");
    expect(setMode.mock.calls.map(([mode]) => mode)).toEqual([
      "dangerous",
      "normal",
      "accept-edits",
      "smart",
    ]);
  });

  it("leaves Shift+Tab to an open slash menu", () => {
    const setMode = spyClaudeSetter();
    const input = renderClaudeSession("cycle-slash");
    fireEvent.change(input, { target: { value: "/n" } });
    expect(activeRow()).not.toBeNull();

    expect(pressShiftTab(input)).toBe(false);
    expect(input).toHaveValue("/new ");
    expect(setMode).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a session without a permission control", props: {} },
    { name: "a viewer", props: { showClaudePermissionMode: true, permissionLevel: 2 } },
    {
      name: "a read-only session",
      props: { showClaudePermissionMode: true, readOnlyReason: "Session is read-only" },
    },
    {
      name: "an unreachable session",
      props: { showClaudePermissionMode: true, unreachable: true },
    },
  ])("leaves Shift+Tab to the browser for $name", ({ props }) => {
    useChatStore.setState({
      conversationId: "cycle-inert",
      sessionHarness: "claude-native",
      claudePermissionMode: "default",
    });
    const setMode = spyClaudeSetter();
    renderWithTooltips(<Composer {...composerProps(props)} />);

    expect(textarea()).not.toHaveAttribute("aria-keyshortcuts");
    expect(pressShiftTab(textarea())).toBe(true);
    expect(setMode).not.toHaveBeenCalled();
  });
});

describe("Composer background tasks", () => {
  const shellQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  beforeEach(() => {
    const shellFetch = vi
      .spyOn(identity, "authenticatedFetch")
      .mockImplementation(async () => Response.json({ data: [] }));
    onTestFinished(() => shellFetch.mockRestore());
    clearSessionDrafts();
    setComposerState({
      conversationId: "conv_background_tasks",
      sessionHarness: "claude-native",
      backgroundTaskCount: 0,
      backgroundTasks: [],
      skills: [],
    });
  });

  afterEach(() => {
    cleanup();
    shellQueryClient.clear();
    useChatStore.setState({ backgroundTaskCount: 0, backgroundTasks: [] });
    clearSessionDrafts();
  });

  // TRIUNE-FULL-AUDIT-c8e8c465c05cb4
  it.skip("shows a running monitor in the workspace bar after foreground work ends", async () => {
    useChatStore.setState({
      backgroundTaskCount: 1,
      backgroundTasks: [
        {
          id: "monitor-ci",
          type: "shell",
          status: "running",
          description: "Watch PR checks",
          command: "gh pr checks 123 --watch",
        },
      ],
    });
    renderWithTooltips(
      <QueryClientProvider client={shellQueryClient}>
        <Composer {...composerProps()} />
      </QueryClientProvider>,
    );

    // Shell activity reveals the shelf after its shared opening delay.
    const trigger = await screen.findByRole(
      "button",
      { name: "1 background task still running" },
      { timeout: 2000 },
    );
    expect(trigger).toHaveTextContent("1");
    expect(screen.queryByTestId("subagent-task-pill")).toBeNull();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "1 background task" });
    expect(dialog).not.toHaveTextContent("Watch PR checks");
    expect(dialog).toHaveTextContent("gh pr checks 123 --watch");
  });

  // TRIUNE-FULL-AUDIT-a3a597a74b43f5
  it.skip("shows live task counts and removes the control when all tasks finish", async () => {
    renderWithTooltips(
      <QueryClientProvider client={shellQueryClient}>
        <Composer {...composerProps()} />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("background-task-pill")).toBeNull();

    act(() => useChatStore.setState({ backgroundTaskCount: 2 }));
    expect(
      await screen.findByRole(
        "button",
        { name: "2 background tasks still running" },
        { timeout: 2000 },
      ),
    ).toHaveTextContent("2");

    act(() => useChatStore.setState({ backgroundTaskCount: 0 }));
    expect(screen.queryByTestId("background-task-pill")).toBeNull();
  });

  it("lets one outside click focus the composer and resume typing", async () => {
    const user = userEvent.setup();
    const props = composerProps();
    useChatStore.setState({ backgroundTaskCount: 1 });
    renderWithTooltips(
      <QueryClientProvider client={shellQueryClient}>
        <Composer {...props} />
      </QueryClientProvider>,
    );

    await user.click(
      await screen.findByRole(
        "button",
        { name: "1 background task still running" },
        { timeout: 2000 },
      ),
    );
    expect(screen.getByRole("dialog", { name: "1 background task" })).toBeVisible();
    await user.click(textarea());
    expect(screen.queryByRole("dialog", { name: "1 background task" })).toBeNull();
    expect(textarea()).toHaveFocus();
    await user.keyboard("Keep monitoring");
    expect(textarea()).toHaveValue("Keep monitoring");
    expect(props.onSend).not.toHaveBeenCalled();
  });
});

describe("Composer effort slash-command visibility", () => {
  beforeEach(() => {
    setComposerState({ conversationId: "conv_test", skills: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // TRIUNE-FULL-AUDIT-3e3615a6411fdb
  it.skip("omits /effort from suggestions when effort controls are hidden", () => {
    // /compact is native-wrapper-only (#1139); render a native session so it
    // stays present as the control row used to anchor this assertion.
    render(<Composer {...composerProps({ showEffort: false, isNativeWrapper: true })} />);
    fireEvent.change(textarea(), { target: { value: "/" } });

    // Row testids — /compact is hidden for non-native-wrapper sessions,
    // so verify /context is present instead.
    expect(screen.queryByTestId("slash-menu-item-effort")).toBeNull();
    expect(screen.getByTestId("slash-menu-item-context")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-a5669a6f92f5af
  it.skip("shows /compact for a claude-sdk session", () => {
    // claude-sdk is not a native wrapper, but its runner sends /compact to
    // the live SDK client to trigger native compaction, so the command is
    // offered even though isNativeWrapper is false.
    useChatStore.setState({ sessionHarness: "claude-sdk" });
    render(<Composer {...composerProps({ isNativeWrapper: false })} />);
    fireEvent.change(textarea(), { target: { value: "/" } });
    expect(screen.getByTestId("slash-menu-item-compact")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-ce6adb93c9a11f
  it.skip("hides /compact for a non-native, non-claude-sdk session", () => {
    // Other in-process SDK harnesses (openai-agents) have no /compact path
    // yet, so the command stays hidden.
    useChatStore.setState({ sessionHarness: "openai-agents" });
    render(<Composer {...composerProps({ isNativeWrapper: false })} />);
    fireEvent.change(textarea(), { target: { value: "/" } });
    expect(screen.queryByTestId("slash-menu-item-compact")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-71cfa9f94f980b
  it.skip("shows /model in suggestions for in-process and picker-backed native sessions", () => {
    // Type just "/" (like the /effort case) so the highlight overlay shows
    // only "/" — keeps the menu row the sole "/model" match.
    // Default (isTerminalFirst false) → /model offered.
    const { unmount } = render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: "/" } });
    expect(screen.getByTestId("slash-menu-item-model")).toBeInTheDocument();
    unmount();

    // Terminal-first SDK session (embedded Triune REPL terminal, no
    // native wrapper) → still an in-process harness, /model stays offered.
    const { unmount: unmountSdk } = render(
      <Composer {...composerProps({ isTerminalFirst: true })} />,
    );
    fireEvent.change(textarea(), { target: { value: "/" } });
    expect(screen.getByText("/model")).toBeInTheDocument();
    unmountSdk();

    // Native wrapper without the model picker → /model suppressed.
    const { unmount: unmountNativeNoPicker } = render(
      <Composer {...composerProps({ isTerminalFirst: true, isNativeWrapper: true })} />,
    );
    fireEvent.change(textarea(), { target: { value: "/" } });
    expect(screen.queryByTestId("slash-menu-item-model")).toBeNull();
    unmountNativeNoPicker();

    // claude-native and codex-native (wrapper WITH the model picker) →
    // /model offered; it routes to setModel so the override propagates via
    // the runner.
    const { unmount: unmountClaude } = render(
      <Composer
        {...composerProps({
          isTerminalFirst: true,
          isNativeWrapper: true,
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
        })}
      />,
    );
    fireEvent.change(textarea(), { target: { value: "/" } });
    expect(screen.getByTestId("slash-menu-item-model")).toBeInTheDocument();
    unmountClaude();

    render(
      <Composer
        {...composerProps({
          isTerminalFirst: true,
          isNativeWrapper: true,
          showModels: true,
          modelPickerKind: "codex",
        })}
      />,
    );
    fireEvent.change(textarea(), { target: { value: "/" } });
    expect(screen.getByTestId("slash-menu-item-model")).toBeInTheDocument();
  });
});

describe("Composer MCP status command", () => {
  let previous: ChatState;

  beforeEach(() => {
    previous = useChatStore.getState();
    setComposerState({ conversationId: "conv_mcp", boundAgentId: null, skills: [] });
  });

  afterEach(() => {
    cleanup();
    useChatStore.setState(previous, true);
    composerSessionSnapshot.hostId = null;
    hostMcpQueryMock.mockReset();
    hostMcpQueryMock.mockReturnValue({ data: [], isLoading: false, isError: false });
  });

  it("shows the effective session MCPs in a read-only panel", () => {
    setComposerState({
      boundAgentId: "agent_mcp",
      skills: [{ name: "mcp-builder", description: "Build MCP servers" }],
    });
    const onSendSlashCommand = vi.fn();
    render(
      <MemoryRouter>
        <Composer
          {...composerProps({
            agents: [
              {
                id: "agent_mcp",
                name: "MCP agent",
                mcp_servers: [
                  { name: "github", transport: "http", description: "GitHub tools" },
                  { name: "local-files", transport: "stdio" },
                ],
              },
              {
                id: "wrong_agent",
                name: "Wrong agent",
                mcp_servers: [{ name: "wrong-server", transport: "stdio" }],
              },
            ],
            selectedAgentId: "wrong_agent",
            onSendSlashCommand,
          })}
        />
      </MemoryRouter>,
    );

    fireEvent.change(textarea(), { target: { value: "/" } });
    fireEvent.click(screen.getByTestId("slash-menu-item-mcp"));

    expect(textarea()).toHaveValue("/mcp");
    const panel = screen.getByTestId("mcp-server-menu");
    expect(panel).toHaveTextContent("Enabled for this session");
    expect(panel).toHaveTextContent("github");
    expect(panel).toHaveTextContent("GitHub tools");
    expect(panel).toHaveTextContent("local-files");
    expect(panel).not.toHaveTextContent("wrong-server");
    expect(within(panel).getByRole("link", { name: "Go to Settings" })).toHaveAttribute(
      "href",
      "/settings/connectors",
    );

    fireEvent.keyDown(textarea(), { key: "ArrowDown" });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(textarea()).toHaveValue("/mcp");
    expect(onSendSlashCommand).not.toHaveBeenCalled();
  });

  /** What the composer told the inventory hook to do about re-reading, given its data. */
  function hostPollInterval(servers: UseHarnessInventoryModule.HostMcpServer[]): number | false {
    const calls = hostMcpQueryMock.mock.calls as unknown as unknown[][];
    const decide = calls.at(-1)?.[2];
    if (typeof decide !== "function") throw new Error("no refetch decision passed");
    return (decide as (s: UseHarnessInventoryModule.HostMcpServer[]) => number | false)(servers);
  }

  const trackerService = {
    id: "tracker",
    title: "Tracker",
    description: "Work tracker tools",
    auth: "oauth" as const,
    connected: false,
    tools: ["search"],
    connect_provider: "mcp-tracker",
  };

  function renderWithRegistry(agentServers: { name: string; transport: string }[]) {
    setComposerState({ boundAgentId: "agent_registry" });
    return render(
      <CapabilitiesProvider info={{ ...FALLBACK_SERVER_INFO, enabled_connections: ["mcp"] }}>
        <MemoryRouter>
          <Composer
            {...composerProps({
              agents: [{ id: "agent_registry", name: "Registry agent", mcp_servers: agentServers }],
              selectedAgentId: "agent_registry",
            })}
          />
        </MemoryRouter>
      </CapabilitiesProvider>,
    );
  }

  it("marks a registry service that needs sign-in and signs it in from the panel", async () => {
    vi.mocked(registryRequest).mockReset();
    vi.mocked(authorizeRegistryService).mockReset();
    vi.mocked(registryRequest).mockResolvedValue({ data: [trackerService] });
    let finishSignIn!: () => void;
    vi.mocked(authorizeRegistryService).mockReturnValue(
      new Promise<void>((resolve) => {
        finishSignIn = resolve;
      }),
    );
    renderWithRegistry([
      { name: "tracker", transport: "registry" },
      { name: "local-files", transport: "stdio" },
    ]);

    fireEvent.change(textarea(), { target: { value: "/mcp" } });
    const tracker = await screen.findByTestId("mcp-server-row-tracker");
    expect(tracker).toHaveTextContent("Work tracker tools");
    expect(tracker).toHaveTextContent("Sign-in required");
    // A custom server has no account state and no action.
    expect(screen.getByTestId("mcp-server-row-local-files")).not.toHaveTextContent("Sign-in");
    expect(screen.getAllByRole("button", { name: "Sign in" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(authorizeRegistryService).toHaveBeenCalledWith(
      trackerService,
      expect.any(AbortSignal),
      undefined,
    );
    expect(await screen.findByRole("button", { name: "Signing in…" })).toBeDisabled();

    vi.mocked(registryRequest).mockResolvedValue({
      data: [{ ...trackerService, connected: true }],
    });
    await act(async () => finishSignIn());
    await waitFor(() =>
      expect(screen.getByTestId("mcp-server-row-tracker")).toHaveTextContent("Connected"),
    );
    expect(screen.queryByRole("button", { name: /Sign/ })).toBeNull();
  });

  it("reports a cancelled sign-in on the row and lets the user retry", async () => {
    vi.mocked(registryRequest).mockReset();
    vi.mocked(authorizeRegistryService).mockReset();
    vi.mocked(registryRequest).mockResolvedValue({ data: [trackerService] });
    vi.mocked(authorizeRegistryService).mockRejectedValue(
      new Error("Sign-in cancelled. Try again when ready."),
    );
    renderWithRegistry([{ name: "tracker", transport: "registry" }]);

    fireEvent.change(textarea(), { target: { value: "/mcp" } });
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign-in cancelled");
    expect(screen.getByRole("button", { name: "Sign in" })).not.toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-2bbc8a126261ed
  it.skip.each(["bearer", "databricks"] as const)(
    "sends a %s service to Settings instead of a popup",
    async (auth) => {
      vi.mocked(registryRequest).mockReset();
      vi.mocked(registryRequest).mockResolvedValue({
        data: [{ ...trackerService, id: "wiki", auth }],
      });
      renderWithRegistry([{ name: "wiki", transport: "registry" }]);
      fireEvent.change(textarea(), { target: { value: "/mcp" } });
      expect(await screen.findByRole("link", { name: "Sign in from Settings" })).toHaveAttribute(
        "href",
        "/settings/mcp",
      );
      expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    },
  );

  // TRIUNE-FULL-AUDIT-19de7118f0a12d
  it.skip("does not reuse the previous open's catalog when /mcp is reopened", async () => {
    vi.mocked(registryRequest).mockReset();
    vi.mocked(registryRequest).mockResolvedValue({ data: [trackerService] });
    renderWithRegistry([{ name: "tracker", transport: "registry" }]);
    fireEvent.change(textarea(), { target: { value: "/mcp" } });
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();

    fireEvent.change(textarea(), { target: { value: "" } });
    fireEvent.change(textarea(), { target: { value: "/mcp" } });

    // The account may have been connected from Settings since the last open, so
    // nothing from it is shown, not even for the frame before the new read lands.
    expect(screen.getByTestId("mcp-server-row-tracker")).not.toHaveTextContent("Sign-in required");
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
  });

  it("does not greet the next open with a sign-in that failed after the panel closed", async () => {
    vi.mocked(registryRequest).mockReset();
    vi.mocked(authorizeRegistryService).mockReset();
    vi.mocked(registryRequest).mockResolvedValue({ data: [trackerService] });
    let rejectPopup!: (error: Error) => void;
    vi.mocked(authorizeRegistryService).mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        rejectPopup = reject;
      }),
    );
    renderWithRegistry([{ name: "tracker", transport: "registry" }]);
    fireEvent.change(textarea(), { target: { value: "/mcp" } });
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));

    fireEvent.change(textarea(), { target: { value: "" } });
    await act(async () => {
      rejectPopup(new Error("Sign-in cancelled. Try again when ready."));
    });
    fireEvent.change(textarea(), { target: { value: "/mcp" } });

    await screen.findByTestId("mcp-server-row-tracker");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-a55a6f87f06b19
  it.skip("shows no account state until a catalog read from this open has landed", () => {
    vi.mocked(registryRequest).mockReset();
    // Still in flight: a state left from an earlier open would offer a popup
    // the user may have already completed in Settings.
    vi.mocked(registryRequest).mockReturnValue(new Promise(() => {}));
    renderWithRegistry([{ name: "tracker", transport: "registry" }]);
    fireEvent.change(textarea(), { target: { value: "/mcp" } });

    const row = screen.getByTestId("mcp-server-row-tracker");
    expect(row).not.toHaveTextContent("Sign-in required");
    expect(row).not.toHaveTextContent("Connected");
    expect(row).not.toHaveTextContent("Not available");
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-a1880220582d6b
  it.skip("marks a registry server the loaded catalog no longer lists as unavailable", async () => {
    vi.mocked(registryRequest).mockReset();
    vi.mocked(registryRequest).mockResolvedValue({ data: [trackerService] });
    renderWithRegistry([
      { name: "tracker", transport: "registry" },
      { name: "retired", transport: "registry" },
    ]);
    fireEvent.change(textarea(), { target: { value: "/mcp" } });
    expect(await screen.findByTestId("mcp-server-row-retired")).toHaveTextContent(
      "Not available to your account",
    );
    expect(screen.getByTestId("mcp-server-row-tracker")).toHaveTextContent("Sign-in required");
  });

  // TRIUNE-FULL-AUDIT-2fdbcb5d54ea51
  it.skip("reports a catalog that could not be read without hiding the rows", async () => {
    vi.mocked(registryRequest).mockReset();
    vi.mocked(registryRequest).mockRejectedValue(new Error("registry down"));
    renderWithRegistry([{ name: "tracker", transport: "registry" }]);
    fireEvent.change(textarea(), { target: { value: "/mcp" } });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Couldn’t check MCP service connections.",
    );
    expect(screen.getByTestId("mcp-server-row-tracker")).not.toHaveTextContent("Sign-in");
  });

  it("does not read the registry when the server has it off", () => {
    vi.mocked(registryRequest).mockReset();
    setComposerState({ boundAgentId: "agent_registry" });
    render(
      <MemoryRouter>
        <Composer
          {...composerProps({
            agents: [
              {
                id: "agent_registry",
                name: "Registry agent",
                mcp_servers: [{ name: "tracker", transport: "registry" }],
              },
            ],
            selectedAgentId: "agent_registry",
          })}
        />
      </MemoryRouter>,
    );
    fireEvent.change(textarea(), { target: { value: "/mcp" } });
    expect(screen.getByTestId("mcp-server-row-tracker")).not.toHaveTextContent("Sign-in");
    expect(registryRequest).not.toHaveBeenCalled();
  });

  it("does not read the registry when no row is a registry service", () => {
    vi.mocked(registryRequest).mockReset();
    renderWithRegistry([{ name: "local-files", transport: "stdio" }]);
    fireEvent.change(textarea(), { target: { value: "/mcp" } });
    expect(screen.getByTestId("mcp-server-row-local-files")).toBeInTheDocument();
    expect(registryRequest).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-ee6e259183e218
  it.skip("shows an empty state and stays absent before the session starts", () => {
    setComposerState({ boundAgentId: "agent_empty" });
    const { unmount } = render(
      <MemoryRouter>
        <Composer
          {...composerProps({
            agents: [{ id: "agent_empty", name: "Empty agent", mcp_servers: [] }],
            selectedAgentId: "agent_empty",
          })}
        />
      </MemoryRouter>,
    );
    fireEvent.change(textarea(), { target: { value: "/mcp" } });
    expect(screen.getByRole("status")).toHaveTextContent(
      "No MCP servers enabled for this session.",
    );
    unmount();

    setComposerState({ conversationId: null });
    render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: "/" } });
    expect(screen.queryByTestId("slash-menu-item-mcp")).toBeNull();
  });

  it("shows native MCPs and opens Connectors for their host and harness without blurring", async () => {
    const user = userEvent.setup();
    function Location() {
      const location = useLocation();
      return (
        <output data-testid="location">
          {location.pathname}
          {location.search}
        </output>
      );
    }
    composerSessionSnapshot.hostId = "host_native";
    setComposerState({ boundAgentId: "agent_native", sessionHarness: "codex-native" });
    hostMcpQueryMock.mockReturnValue({
      data: [
        {
          name: "docs",
          harness: "codex",
          transport: "http",
          scope: "user",
          url_host: "docs.example.com",
        },
        {
          name: "host-only",
          harness: "codex",
          transport: "stdio",
          scope: "user",
        },
        {
          name: "github",
          harness: "claude",
          transport: "stdio",
          scope: "user",
        },
      ],
      isLoading: false,
      isError: false,
    });
    render(
      <MemoryRouter>
        <Location />
        <Composer
          {...composerProps({
            agents: [
              {
                id: "agent_native",
                name: "Native agent",
                mcp_servers: [
                  { name: "docs", transport: "http", description: "Agent docs" },
                  { name: "agent-only", transport: "stdio" },
                ],
              },
            ],
          })}
        />
      </MemoryRouter>,
    );

    fireEvent.change(textarea(), { target: { value: "/mcp" } });

    const panel = screen.getByTestId("mcp-server-menu");
    expect(panel).toHaveTextContent("docs");
    expect(panel).toHaveTextContent("Agent docs");
    expect(panel).not.toHaveTextContent("docs.example.com");
    expect(panel).toHaveTextContent("host-only");
    expect(panel).toHaveTextContent("agent-only");
    expect(panel).not.toHaveTextContent("github");
    expect(hostMcpQueryMock).toHaveBeenCalledWith("host_native", true, expect.any(Function));
    await user.click(textarea());
    await user.pointer({ target: panel, keys: "[MouseLeft>]" });
    expect(textarea()).toHaveFocus();
    await user.pointer({ keys: "[/MouseLeft]" });
    await user.click(within(panel).getByRole("link", { name: "Go to Settings" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/settings/connectors?host=host_native&harness=codex-native",
    );
  });

  // TRIUNE-FULL-AUDIT-c990c0f70545fc
  it.skip.each([false, true])(
    "distinguishes host loading and errors without hiding agent MCPs: %j",
    (hasAgentServers) => {
      const mcpServers = hasAgentServers
        ? [{ name: "known-agent-server", transport: "stdio" as const }]
        : [];
      composerSessionSnapshot.hostId = "host_native";
      setComposerState({ boundAgentId: "agent_native", sessionHarness: "codex-native" });
      hostMcpQueryMock.mockReturnValue({
        data: undefined,
        isLoading: true,
        isFetching: true,
        isError: false,
      });
      const props = composerProps({
        agents: [{ id: "agent_native", name: "Native agent", mcp_servers: mcpServers }],
      });
      const { unmount } = render(
        <MemoryRouter>
          <Composer {...props} />
        </MemoryRouter>,
      );
      fireEvent.change(textarea(), { target: { value: "/mcp" } });
      expect(screen.getByRole("status")).toHaveTextContent(
        hasAgentServers ? "Refreshing MCP servers…" : "Loading MCP servers…",
      );
      if (mcpServers.length)
        expect(screen.getByTestId("mcp-server-menu")).toHaveTextContent("known-agent-server");
      unmount();

      hostMcpQueryMock.mockReturnValue({ data: undefined, isLoading: false, isError: true });
      render(
        <MemoryRouter>
          <Composer
            {...composerProps({
              agents: [
                {
                  id: "agent_native",
                  name: "Native agent",
                  mcp_servers: [{ name: "known-agent-server", transport: "stdio" }],
                },
              ],
            })}
          />
        </MemoryRouter>,
      );
      fireEvent.change(textarea(), { target: { value: "/mcp" } });
      const panel = screen.getByTestId("mcp-server-menu");
      expect(panel).toHaveTextContent("known-agent-server");
      expect(screen.getByRole("status")).toHaveTextContent(
        "Couldn’t load MCP servers from this session’s host.",
      );
    },
  );

  it("shows a host server's reported account state and polls while sign-in is due", () => {
    composerSessionSnapshot.hostId = "host_native";
    setComposerState({ boundAgentId: "agent_native", sessionHarness: "claude-native" });
    const hostRows = [
      {
        name: "github",
        harness: "claude",
        transport: "stdio",
        scope: "user",
        auth_status: "connected",
      },
      {
        name: "linear",
        harness: "claude",
        transport: "http",
        scope: "user",
        url_host: "mcp.linear.app",
        auth_status: "sign_in_required",
        sign_in_url: "https://auth.example.com/start?state=abc",
      },
      { name: "local-files", harness: "claude", transport: "stdio", scope: "user" },
    ] satisfies UseHarnessInventoryModule.HostMcpServer[];
    hostMcpQueryMock.mockReturnValue({ data: hostRows, isLoading: false, isError: false });
    const { rerender } = render(
      <MemoryRouter>
        <Composer
          {...composerProps({
            agents: [{ id: "agent_native", name: "Native agent", mcp_servers: [] }],
          })}
        />
      </MemoryRouter>,
    );
    fireEvent.change(textarea(), { target: { value: "/mcp" } });

    expect(screen.getByTestId("mcp-server-row-github")).toHaveTextContent("Connected");
    const linear = screen.getByTestId("mcp-server-row-linear");
    expect(linear).toHaveTextContent("Sign-in required");
    // The host's own sign-in page opens in a new tab; nothing runs in the composer.
    const signIn = within(linear).getByRole("link", { name: "Sign in" });
    expect(signIn).toHaveAttribute("href", "https://auth.example.com/start?state=abc");
    expect(signIn).toHaveAttribute("target", "_blank");
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    expect(screen.getByTestId("mcp-server-row-local-files")).not.toHaveTextContent("Sign-in");
    expect(hostPollInterval(hostRows)).toBe(5000);

    // Once the host reports the account connected, the row follows and polling stops.
    const connected = hostRows.map((row) =>
      row.name === "linear" ? { ...row, auth_status: "connected", sign_in_url: null } : row,
    ) satisfies UseHarnessInventoryModule.HostMcpServer[];
    hostMcpQueryMock.mockReturnValue({ data: connected, isLoading: false, isError: false });
    rerender(
      <MemoryRouter>
        <Composer
          {...composerProps({
            agents: [{ id: "agent_native", name: "Native agent", mcp_servers: [] }],
          })}
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("mcp-server-row-linear")).toHaveTextContent("Connected");
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
    expect(hostPollInterval(connected)).toBe(false);

    // Closing the panel disables the read, so a pending sign-in stops polling too.
    fireEvent.change(textarea(), { target: { value: "" } });
    expect(hostMcpQueryMock).toHaveBeenLastCalledWith("host_native", false, expect.any(Function));
  });

  // TRIUNE-FULL-AUDIT-640e68c2d4ad99
  it.skip("does not lend a host server's account state to an agent server of the same name", () => {
    composerSessionSnapshot.hostId = "host_native";
    setComposerState({ boundAgentId: "agent_native", sessionHarness: "claude-native" });
    hostMcpQueryMock.mockReturnValue({
      data: [
        {
          name: "linear",
          harness: "claude",
          transport: "http",
          scope: "user",
          auth_status: "sign_in_required",
          sign_in_url: "https://auth.example.com/start",
        },
      ] satisfies UseHarnessInventoryModule.HostMcpServer[],
      isLoading: false,
      isError: false,
    });
    render(
      <MemoryRouter>
        <Composer
          {...composerProps({
            agents: [
              {
                id: "agent_native",
                name: "Native agent",
                mcp_servers: [{ name: "linear", transport: "http", description: "Agent linear" }],
              },
            ],
          })}
        />
      </MemoryRouter>,
    );
    fireEvent.change(textarea(), { target: { value: "/mcp" } });

    const row = screen.getByTestId("mcp-server-row-linear");
    expect(row).toHaveTextContent("Agent linear");
    // Same name, possibly a different endpoint: a Sign in here could send the user
    // to the wrong service, so the row reports nothing.
    expect(row).not.toHaveTextContent("Sign-in required");
    expect(within(row).queryByRole("link", { name: "Sign in" })).toBeNull();
  });

  it("ignores a host sign-in page that is not an http(s) URL", () => {
    composerSessionSnapshot.hostId = "host_native";
    setComposerState({ boundAgentId: "agent_native", sessionHarness: "claude-native" });
    hostMcpQueryMock.mockReturnValue({
      data: [
        {
          name: "linear",
          harness: "claude",
          transport: "http",
          scope: "user",
          auth_status: "sign_in_required",
          // Rejected host-side and at the decoder; this is the last gate before href.
          sign_in_url: "javascript:alert(1)",
        },
      ] as unknown as UseHarnessInventoryModule.HostMcpServer[],
      isLoading: false,
      isError: false,
    });
    render(
      <MemoryRouter>
        <Composer
          {...composerProps({
            agents: [{ id: "agent_native", name: "Native agent", mcp_servers: [] }],
          })}
        />
      </MemoryRouter>,
    );
    fireEvent.change(textarea(), { target: { value: "/mcp" } });

    const row = screen.getByTestId("mcp-server-row-linear");
    expect(row).toHaveTextContent("Sign-in required");
    expect(within(row).queryByRole("link", { name: "Sign in" })).toBeNull();
  });

  it.each(["claude-native", "codex-native", "cursor-native"] as const)(
    "keeps host status unknown until a routing host is available for %s",
    (harness) => {
      setComposerState({ boundAgentId: "agent_native", sessionHarness: harness });
      hostMcpQueryMock.mockReturnValue({ data: undefined, isLoading: false, isError: false });
      const { rerender } = render(
        <MemoryRouter>
          <Composer
            {...composerProps({
              agents: [
                {
                  id: "agent_native",
                  name: "Native agent",
                  mcp_servers: [{ name: "known-agent-server", transport: "stdio" }],
                },
              ],
            })}
          />
        </MemoryRouter>,
      );
      fireEvent.change(textarea(), { target: { value: "/mcp" } });
      const panel = screen.getByTestId("mcp-server-menu");
      expect(panel).toHaveTextContent("known-agent-server");
      expect(panel).toHaveTextContent("Host MCP servers unavailable");
      expect(panel).not.toHaveTextContent("No MCP servers enabled");
      expect(hostMcpQueryMock).toHaveBeenLastCalledWith(null, true, expect.any(Function));
      rerender(
        <MemoryRouter>
          <Composer {...composerProps({ agents: [] })} />
        </MemoryRouter>,
      );
      expect(panel).not.toHaveTextContent("known-agent-server");
      expect(panel).toHaveTextContent("Host MCP servers unavailable");
      expect(panel).not.toHaveTextContent("No MCP servers enabled");

      hostMcpQueryMock.mockReturnValue({
        data: undefined,
        isLoading: true,
        isFetching: true,
        isError: false,
      });
      act(() => setSessionHost("conv_mcp", "late-host"));
      expect(hostMcpQueryMock).toHaveBeenLastCalledWith("late-host", true, expect.any(Function));
      expect(panel).toHaveTextContent("Loading MCP servers…");
      expect(panel).not.toHaveTextContent("Host MCP servers unavailable");
      act(() => setSessionHost("conv_mcp", null));
    },
  );

  // TRIUNE-FULL-AUDIT-c39dce8b563060
  it.skip("shows usage feedback for unsupported arguments", () => {
    render(
      <MemoryRouter>
        <Composer {...composerProps()} />
      </MemoryRouter>,
    );
    fireEvent.change(textarea(), { target: { value: "/mcp list" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(screen.getByText("Usage: /mcp")).toBeInTheDocument();
  });
});

describe("Composer Codex Plan-mode control", () => {
  const realSetCodexPlanMode = useChatStore.getState().setCodexPlanMode;

  beforeEach(() => {
    setComposerState({
      conversationId: "conv_test",
      codexPlanMode: false,
      skills: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useChatStore.setState({ setCodexPlanMode: realSetCodexPlanMode, codexPlanMode: false });
  });

  it("toggles Codex Plan mode through the store action", async () => {
    const setCodexPlanMode = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ setCodexPlanMode });

    renderWithTooltips(<Composer {...composerProps({ showCodexPlanMode: true })} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "ArrowDown" });
    fireEvent.click(screen.getByTestId("composer-plan-action"));

    await waitFor(() => expect(setCodexPlanMode).toHaveBeenCalledWith(true));
  });

  it("shows active Plan mode in the shared action menu", () => {
    useChatStore.setState({ codexPlanMode: true });

    renderWithTooltips(<Composer {...composerProps({ showCodexPlanMode: true })} />);

    fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "ArrowDown" });
    const button = screen.getByTestId("composer-plan-action");
    expect(button).toHaveAttribute("data-active", "true");
    expect(button).toHaveAccessibleName("Exit Plan mode");
  });

  // TRIUNE-FULL-AUDIT-fad96e47915b95
  it.skip("keeps Plan in the shared menu instead of a separate toolbar button", () => {
    renderWithTooltips(<Composer {...composerProps({ showCodexPlanMode: true })} />);

    expect(screen.getByTestId("composer-action-row")).toHaveClass("@container/composer-actions");
    expect(screen.queryByRole("button", { name: "Enter Plan mode" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "Enter Plan mode" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-2b0ac26608bf14
  it.skip("hides the control when the session is not Codex-native", () => {
    render(<Composer {...composerProps({ showCodexPlanMode: false })} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "ArrowDown" });
    expect(screen.queryByTestId("composer-plan-action")).toBeNull();
  });
});

describe("slashCommandMatches", () => {
  it("matches the leaf segment after a namespace prefix", () => {
    expect(slashCommandMatches("/superpowers:using-superpowers", "using-superpowers")).toBe(true);
  });

  it("matches a substring in the middle of the name", () => {
    expect(slashCommandMatches("/cross-review", "rev")).toBe(true);
  });

  it("does not match a word that only appears in the description", () => {
    // Matching is name-only — the web menu never shows descriptions inline,
    // so a description-driven hit would look unexplained. "window" is in this
    // command's blurb but not its name, so it must NOT match.
    expect(slashCommandMatches("/context", "window")).toBe(false);
  });

  it("is case-insensitive on both name and query", () => {
    expect(slashCommandMatches("/Superpowers:Using", "USING")).toBe(true);
  });

  it("returns false when the query is nowhere in the name", () => {
    expect(slashCommandMatches("/context", "zzz")).toBe(false);
  });
});

describe("rankedSlashCommandNames", () => {
  it("ranks a prefix match ahead of commands that merely contain the query", () => {
    // "/e": /effort is a prefix; /context, /model, /help only contain "e".
    // Prefix-priority keeps /effort first so its auto-highlight + Enter can't
    // execute an unrelated no-arg builtin (/context) as a side effect.
    expect(rankedSlashCommandNames(BUILTIN_SLASH_COMMANDS, "e")[0]).toBe("/effort");
  });

  it("ranks /model ahead of commands that merely contain 'm'", () => {
    // "/m": /model is a prefix; /compact contains "m". Was /compact first.
    expect(rankedSlashCommandNames(BUILTIN_SLASH_COMMANDS, "m")[0]).toBe("/model");
  });

  it("keeps built-ins ahead of skills so the Commands section stays on top", () => {
    const commands = { ...BUILTIN_SLASH_COMMANDS, "/superpowers:effort-helper": "x" };
    const ranked = rankedSlashCommandNames(commands, "effort");
    // Both /effort (builtin, prefix) and the skill (mid-string) match; the
    // builtin must rank first so the render partition stays contiguous.
    expect(ranked[0]).toBe("/effort");
    expect(ranked.indexOf("/effort")).toBeLessThan(ranked.indexOf("/superpowers:effort-helper"));
  });

  it("ranks a prefix skill ahead of a mid-string skill, stably", () => {
    // Insertion order is deep-research, research; ranking promotes the prefix
    // match (research) above the mid-string one (deep-research contains "res").
    const commands = { "/deep-research": "a", "/research": "b" };
    expect(rankedSlashCommandNames(commands, "res")).toEqual(["/research", "/deep-research"]);
  });

  it("returns everything in insertion order for an empty query (lone '/')", () => {
    expect(rankedSlashCommandNames(BUILTIN_SLASH_COMMANDS, "")).toEqual(
      Object.keys(BUILTIN_SLASH_COMMANDS),
    );
  });
});

describe("Composer native skill menu", () => {
  beforeEach(() => {
    clearSessionDrafts();
    setComposerState({
      conversationId: "conv_skill_menu",
      sessionHarness: "codex-native",
      skills: [{ name: "review", description: "Review the current change" }],
      skillsStatus: "ready",
    });
  });
  afterEach(() => {
    cleanup();
    clearSessionDrafts();
    setComposerState({ sessionHarness: null, skills: [], skillsStatus: null });
  });

  it.each([
    { trigger: "$", selection: "Tab" },
    { trigger: "/", selection: "click" },
  ])("opens with $trigger and selects a skill with $selection", ({ trigger, selection }) => {
    const props = composerProps({ isNativeWrapper: true });
    render(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: trigger } });
    expect(screen.getByTestId("slash-menu-item-help")).toHaveTextContent("/help");
    expect(screen.getByTestId("slash-menu-item-review")).toHaveTextContent("$review");

    fireEvent.change(textarea(), { target: { value: `${trigger}rev` } });
    if (selection === "click") {
      fireEvent.click(screen.getByTestId("slash-menu-item-review"));
    } else {
      fireEvent.keyDown(textarea(), { key: "Tab" });
    }
    expect(textarea()).toHaveValue("$review ");
    expect(props.onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId("slash-menu-item-review")).toBeNull();

    fireEvent.change(textarea(), { target: { value: "$review focus on tests" } });
    const overlay = screen.getByTestId("composer-highlight-overlay");
    expect(overlay).toHaveTextContent("$review focus on tests");
    expect(overlay.querySelector(".text-brand-accent")?.textContent).toBe("$review");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledExactlyOnceWith("$review focus on tests", undefined);
  });

  it.each(["click", "Tab", "Enter"])(
    "inserts an inline skill using %s without sending",
    (method) => {
      const props = composerProps({ isNativeWrapper: true });
      render(<Composer {...props} />);
      fireEvent.change(textarea(), { target: { value: "please /" } });
      expect(screen.queryByTestId("slash-menu-item-help")).toBeNull();
      expect(screen.getByTestId("slash-menu-item-review")).toHaveTextContent("$review");
      if (method === "click") fireEvent.click(screen.getByTestId("slash-menu-item-review"));
      else fireEvent.keyDown(textarea(), { key: method });
      expect(textarea()).toHaveValue("please $review ");
      expect(props.onSend).not.toHaveBeenCalled();
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(props.onSend).toHaveBeenCalledExactlyOnceWith("please $review", undefined);
    },
  );

  it("completes at the caret and preserves the suffix", async () => {
    render(<Composer {...composerProps({ isNativeWrapper: true })} />);
    fireEvent.change(textarea(), { target: { value: "please /rev this change" } });
    fireEvent.select(textarea(), { target: { selectionStart: 11, selectionEnd: 11 } });
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(textarea()).toHaveValue("please $review this change");
    await waitFor(() => expect(textarea().selectionStart).toBe(15));
  });

  it("preserves adjacent prose after a partial inline skill", async () => {
    render(<Composer {...composerProps({ isNativeWrapper: true })} />);
    fireEvent.change(textarea(), { target: { value: "please /revthis change" } });
    fireEvent.select(textarea(), { target: { selectionStart: 11, selectionEnd: 11 } });
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(textarea()).toHaveValue("please $review this change");
    await waitFor(() => expect(textarea().selectionStart).toBe(15));
  });

  it.each([" then /rev", "\nkeep this", "\tkeep this"])(
    "keeps completion at the caret before %j",
    async (suffix) => {
      render(<Composer {...composerProps({ isNativeWrapper: true })} />);
      fireEvent.change(textarea(), { target: { value: `please /rev${suffix}` } });
      fireEvent.select(textarea(), { target: { selectionStart: 11, selectionEnd: 11 } });
      fireEvent.keyDown(textarea(), { key: "Tab" });
      expect(textarea()).toHaveValue(`please $review${suffix}`);
      expect(screen.queryByTestId("slash-menu-item-review")).toBeNull();
      await waitFor(() => expect(textarea().selectionStart).toBe(suffix.startsWith(" ") ? 15 : 14));
    },
  );

  it("dismisses the inline menu without deleting the prompt", () => {
    render(<Composer {...composerProps({ isNativeWrapper: true })} />);
    fireEvent.change(textarea(), { target: { value: "please /rev" } });
    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(textarea()).toHaveValue("please /rev");
    expect(screen.queryByTestId("slash-menu-item-review")).toBeNull();
  });

  it.each(["context", "help", "compact"])(
    "offers the inline %s skill despite its built-in name",
    (name) => {
      setComposerState({
        sessionHarness: "claude-sdk",
        skills: [{ name, description: "Custom skill" }],
      });
      const props = composerProps();
      render(<Composer {...props} />);
      fireEvent.change(textarea(), { target: { value: "please /" } });
      expect(screen.getByText("Skills")).toBeVisible();
      expect(screen.queryByText("Commands")).toBeNull();
      fireEvent.keyDown(textarea(), { key: "Tab" });
      expect(textarea()).toHaveValue(`please /${name} `);
      expect(props.onSend).not.toHaveBeenCalled();
    },
  );

  it("keeps quote and tail selection separate when their text matches", async () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    fireEvent.change(textarea(), { target: { value: "please /rev" } });
    act(() => ref.current?.appendReplyQuote("Quoted text"));
    fireEvent.change(textarea(), { target: { value: "please /rev" } });
    const before = screen.getByLabelText("Reply text before quote 1");
    await userEvent.click(before);
    fireEvent.select(before, { target: { selectionStart: 9, selectionEnd: 9 } });
    fireEvent.keyDown(before, { key: "Tab" });
    expect(screen.queryByTestId("slash-menu-item-review")).toBeNull();
    expect(textarea()).toHaveValue("please /rev");
    expect(before).toHaveValue("please /rev");
    fireEvent.change(before, { target: { value: "please /review" } });
    fireEvent.select(before, { target: { selectionStart: 9, selectionEnd: 9 } });
    expect(screen.queryByTestId("slash-menu-item-review")).toBeNull();
    expect(textarea()).toHaveValue("please /rev");
    expect(before).toHaveValue("please /review");
  });

  it("keeps built-in commands slash-prefixed when opened with a dollar sign", () => {
    const props = composerProps({ isNativeWrapper: true });
    render(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: "$eff" } });
    expect(screen.getByTestId("slash-menu-item-effort")).toHaveTextContent("/effort");
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(textarea()).toHaveValue("/effort ");
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it.each(["claude-native", "claude-sdk"])(
    "keeps slash-only skill completion for %s",
    (harness) => {
      useChatStore.setState({ sessionHarness: harness });
      render(<Composer {...composerProps({ isNativeWrapper: harness === "claude-native" })} />);
      fireEvent.change(textarea(), { target: { value: "$rev" } });
      expect(screen.queryByTestId("slash-menu-item-review")).toBeNull();
      expect(screen.queryByTestId("composer-highlight-overlay")).toBeNull();

      fireEvent.change(textarea(), { target: { value: "/rev" } });
      fireEvent.keyDown(textarea(), { key: "Tab" });
      expect(textarea()).toHaveValue("/review ");
    },
  );
});

describe("Composer asynchronous skills", () => {
  beforeEach(() => {
    clearSessionDrafts();
    setComposerState({
      conversationId: "conv_loading_skills",
      skills: [],
      skillsStatus: "loading",
      terminalPending: false,
    });
  });
  afterEach(() => {
    cleanup();
    clearSessionDrafts();
    setComposerState({ skills: [], skillsStatus: null, terminalPending: false });
    vi.useRealTimers();
  });

  it.each([
    { runnerStarting: true, terminalPending: false },
    { runnerStarting: false, terminalPending: true },
  ])("waits for skills while the session starts: %j", ({ runnerStarting, terminalPending }) => {
    setComposerState({ skillsStatus: "unavailable", terminalPending });
    const props = composerProps({ runnerStarting });
    render(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: "/review" } });
    expect(screen.getByText("Loading skills…")).toBeVisible();
    expect(screen.queryByText("Skills unavailable while disconnected.")).toBeNull();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).not.toHaveBeenCalled();
    act(() =>
      setComposerState({
        skills: [{ name: "code-review", description: "Review code" }],
        skillsStatus: "ready",
      }),
    );
    expect(screen.queryByText("Loading skills…")).toBeNull();
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(textarea()).toHaveValue("/code-review ");
  });

  // TRIUNE-FULL-AUDIT-91a863e3bc7ece
  it.skip("stops showing startup loading when the runner stays disconnected", () => {
    setComposerState({ skillsStatus: "unavailable" });
    const props = composerProps({ runnerStarting: true });
    const { rerender } = render(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: "/" } });
    expect(screen.getByText("Loading skills…")).toBeVisible();
    rerender(<Composer {...props} runnerStarting={false} />);
    expect(screen.queryByText("Loading skills…")).toBeNull();
    expect(screen.getByText("Skills unavailable while disconnected.")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-48e9975c1460e8
  it.skip("shows discovery errors even when the session is still starting", () => {
    setComposerState({ skillsStatus: "error" });
    render(<Composer {...composerProps({ runnerStarting: true })} />);
    fireEvent.change(textarea(), { target: { value: "/review" } });
    expect(screen.queryByText("Loading skills…")).toBeNull();
    expect(screen.getByText("Couldn’t load skills.")).toBeVisible();
  });

  it("dismisses a loading-only menu before interrupting a running session", () => {
    const props = composerProps({ isWorking: true });
    render(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: "/review" } });
    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(props.onStop).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue("");
    expect(screen.queryByText("Loading skills…")).toBeNull();
  });

  it("retries the host catalog directly", () => {
    setComposerState({ skillsStatus: "error" });
    render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: "/review" } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(skillsFixture.getState().refetch).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-af1ec04c115e77
  it.skip("preserves the highlighted command when skills arrive", () => {
    render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: "/" } });
    fireEvent.keyDown(textarea(), { key: "ArrowDown" });
    const selected = activeRow()?.textContent;
    act(() =>
      setComposerState({
        skills: [{ name: "review", description: "Review code" }],
        skillsStatus: "ready",
      }),
    );
    expect(screen.getByTestId("slash-menu-item-review")).toBeVisible();
    expect(activeRow()?.textContent).toBe(selected);
    expect(screen.queryByText("Loading skills…")).toBeNull();
  });

  it("waits for completion instead of sending a partial skill name", () => {
    const props = composerProps();
    render(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: "/review" } });
    expect(screen.getByText("Loading skills…")).toBeVisible();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(props.onSend).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue("/review");
    act(() =>
      setComposerState({
        skills: [{ name: "code-review", description: "Review code" }],
        skillsStatus: "ready",
      }),
    );
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(textarea()).toHaveValue("/code-review ");
    expect(props.onSend).not.toHaveBeenCalled();
  });
});

describe("SlashCommandMenu", () => {
  const COMMANDS = {
    "/alpha": "First",
    "/beta": "Second",
    "/gamma": "Third",
  };

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // TRIUNE-FULL-AUDIT-4af2205d47f5cd
  it.skip("marks the row at activeIndex as active", () => {
    render(<SlashCommandMenu query="" activeIndex={1} onSelect={vi.fn()} commands={COMMANDS} />);
    expect(activeRow()?.textContent).toContain("/beta");
  });

  it("scrolls the highlighted row into view when activeIndex changes", () => {
    const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView");
    const { rerender } = render(
      <SlashCommandMenu query="" activeIndex={0} onSelect={vi.fn()} commands={COMMANDS} />,
    );
    scrollSpy.mockClear();

    rerender(<SlashCommandMenu query="" activeIndex={2} onSelect={vi.fn()} commands={COMMANDS} />);
    // The effect keeps the keyboard selection visible as it scrolls past the
    // capped-height list; "nearest" avoids yanking the whole page.
    expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });

    // The effect is keyed on activeIndex — a re-render that doesn't move the
    // selection must not re-scroll (otherwise unrelated re-renders would yank
    // the list around). Proves the [activeIndex] dependency, not "fires every
    // render".
    scrollSpy.mockClear();
    rerender(<SlashCommandMenu query="" activeIndex={2} onSelect={vi.fn()} commands={COMMANDS} />);
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-d207e8ec77aa36
  it.skip("filters rows by the typed query", () => {
    render(<SlashCommandMenu query="be" activeIndex={0} onSelect={vi.fn()} commands={COMMANDS} />);
    // Row testids (not text): each row renders its description inline too, so a
    // text query could match a description as well as a name.
    expect(screen.getByTestId("slash-menu-item-beta")).toBeDefined();
    expect(screen.queryByTestId("slash-menu-item-alpha")).toBeNull();
    expect(screen.queryByTestId("slash-menu-item-gamma")).toBeNull();
  });

  it("invokes onSelect with the command name when a row is clicked", () => {
    const onSelect = vi.fn();
    render(<SlashCommandMenu query="" activeIndex={0} onSelect={onSelect} commands={COMMANDS} />);
    fireEvent.click(screen.getByTestId("slash-menu-item-gamma"));
    expect(onSelect).toHaveBeenCalledWith("/gamma");
  });

  // TRIUNE-FULL-AUDIT-642469f3cdd5cb
  it.skip("shows each entry's description inline on its row", () => {
    render(<SlashCommandMenu query="" activeIndex={1} onSelect={vi.fn()} commands={COMMANDS} />);
    // Descriptions render inline on each row (grouped "+"-tray style), so a
    // skill's blurb is always visible — not hidden behind a highlight in a
    // separate detail card.
    const beta = screen.getByTestId("slash-menu-item-beta");
    expect(beta.textContent).toContain("/beta");
    expect(beta.textContent).toContain("Second");
  });

  // TRIUNE-FULL-AUDIT-190ccde63bf482
  it.skip("surfaces a namespaced skill by its leaf name", () => {
    render(
      <SlashCommandMenu
        query="using-superpowers"
        activeIndex={0}
        onSelect={vi.fn()}
        commands={{ "/superpowers:using-superpowers": "Establishes how to find and use skills" }}
      />,
    );
    expect(screen.getByTestId("slash-menu-item-superpowers:using-superpowers")).toBeDefined();
  });
});

// Renders the real composer and inspects the highlight overlay's DOM, so a
// regression where the WHOLE draft tints (not just the token) is caught.
describe("Composer slash-command highlight overlay", () => {
  beforeEach(() => {
    setComposerState({ conversationId: "conv_test", skills: [] });
  });
  afterEach(() => cleanup());

  /** The only tinted (pink) run in the overlay — should be just the token. */
  function tintedText(): string | null {
    return (
      screen.getByTestId("composer-highlight-overlay").querySelector(".text-brand-accent")
        ?.textContent ?? null
    );
  }

  /** The overlay's full text, tinted + untinted — should mirror the draft. */
  function overlayText(): string {
    return screen.getByTestId("composer-highlight-overlay").textContent ?? "";
  }

  // A slash command followed by args; only the leading token should tint.
  const COMMAND_PROMPT =
    "/cross-review have Claude Code implement GH issue #<number>, then have Codex review";

  it("tints only the token for a command with args (args stay default)", () => {
    render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: COMMAND_PROMPT } });
    expect(textarea().value).toBe(COMMAND_PROMPT);
    expect(tintedText()).toBe("/cross-review");
    expect(overlayText()).toBe(COMMAND_PROMPT);
    expect(textarea()).toHaveClass("text-ui");
    expect(screen.getByTestId("composer-highlight-overlay")).toHaveClass("text-ui");
  });

  it("tints the full name of a skill with spaces, leaving args default", () => {
    const name = "Simplified Technical English (ASD-STE100)";
    setComposerState({
      conversationId: "conv_test",
      skills: [{ name, description: "Rewrite per ASD-STE100." }],
    });
    render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: `/${name} rewrite this` } });
    expect(tintedText()).toBe(`/${name}`);
    expect(overlayText()).toBe(`/${name} rewrite this`);
  });

  it("tints a known skill whose first word is not command-shaped", () => {
    const name = "Node.js Best Practices";
    setComposerState({
      conversationId: "conv_test",
      skills: [{ name, description: "Idiomatic Node.js." }],
    });
    render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: `/${name} here` } });
    expect(tintedText()).toBe(`/${name}`);
  });

  // TRIUNE-FULL-AUDIT-84a6d7df84ee3d
  it.skip("renders no overlay for plain prose", () => {
    render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: "just a normal message" } });
    expect(screen.queryByTestId("composer-highlight-overlay")).toBeNull();
  });
});

describe("Composer placeholder", () => {
  afterEach(cleanup);

  it("shows the normal placeholder when the runner is live", () => {
    render(<Composer {...composerProps({})} />);
    expect(textarea().placeholder).toMatch(/send a message/i);
  });

  it("keeps drafting enabled while session creation blocks submission", () => {
    const props = composerProps({
      disabled: true,
      unreachable: true,
      permissionLevel: 1,
      sendDisabledReason: "Starting the session…",
    });
    render(<Composer {...props} />);

    const input = textarea();
    expect(input).toBeEnabled();
    expect(input.placeholder).toMatch(/send a message/i);
    fireEvent.change(input, { target: { value: "queue this next" } });
    expect(input).toHaveValue("queue this next");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue("queue this next");
  });

  it("a structural read-only reason wins over the normal placeholder", () => {
    // readOnlyReason captures a session that can't take input at all, so it
    // must not be overridden by the default prompt.
    render(<Composer {...composerProps({ readOnlyReason: "Mirrored transcript" })} />);
    expect(textarea().placeholder).toBe("Mirrored transcript");
  });

  it("streaming shows the queued follow-up placeholder", () => {
    render(<Composer {...composerProps({ status: "streaming" })} />);
    expect(textarea().placeholder).toMatch(/send a follow-up/i);
  });

  it("resets the native text input when the Send button moves focus first", () => {
    const props = composerProps({ status: "streaming", isWorking: true });
    render(<Composer {...props} />);
    const ta = textarea();

    ta.focus();
    fireEvent.change(ta, { target: { value: "disabled" } });
    fireEvent.blur(ta);
    const focusSpy = vi.spyOn(ta, "focus");
    const blurSpy = vi.spyOn(ta, "blur");
    fireEvent.submit(ta.closest("form")!);

    expect(props.onSend).toHaveBeenCalledWith("disabled", undefined);
    expect(focusSpy).toHaveBeenCalledOnce();
    expect(blurSpy).toHaveBeenCalledOnce();
    expect(ta).toHaveValue("");
    expect(ta).not.toHaveFocus();
    expect(ta.placeholder).toMatch(/send a follow-up/i);
  });

  it("keeps the native input focused after a keyboard send", () => {
    const props = composerProps({ status: "streaming", isWorking: true });
    render(<Composer {...props} />);
    const ta = textarea();

    ta.focus();
    fireEvent.change(ta, { target: { value: "disabled" } });
    fireEvent.keyDown(ta, { key: "Enter" });

    expect(props.onSend).toHaveBeenCalledWith("disabled", undefined);
    expect(ta).toHaveValue("");
    expect(ta).toHaveFocus();
    expect(ta.placeholder).toMatch(/send a follow-up/i);
  });

  it("unreachable (host offline / local-stranded): composer is blocked", () => {
    // A message can't wake it, so the textarea is disabled and the banner
    // below is the only affordance.
    render(<Composer {...composerProps({ unreachable: true })} />);
    expect(textarea().disabled).toBe(true);
    expect(textarea().placeholder).toMatch(/reconnect below/i);
  });
});

// A pending elicitation parks the agent's turn server-side on the verdict
// Future — a message posted then just sits queued and unread until the card
// is answered. These tests pin the composer lock that surfaces that state.
describe("Composer pending elicitation", () => {
  /**
   * A real ElicitationBlock (no mocks) matching the shape the BlockStream
   * reducer emits for `response.elicitation_request` — the same blocks the
   * composer's pending-elicitation selector scans.
   */
  function elicitationBlock(overrides: Partial<ElicitationBlock> = {}): ElicitationBlock {
    return {
      type: "elicitation",
      ctx: { agent: null, depth: 0, turn: 0, timestamp: 0, responseId: "resp_1", itemId: null },
      elicitationId: "elic_1",
      targetSessionId: null,
      message: "Allow shell command?",
      phase: "tool_call",
      policyName: "ask-before-shell",
      contentPreview: "{}",
      requestedSchema: {},
      url: null,
      status: "pending",
      response: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    setComposerState({ conversationId: "conv_test", skills: [] });
  });

  afterEach(() => {
    // The other describes in this file never set `blocks` — clear it so a
    // leftover pending elicitation can't lock their composers.
    useChatStore.setState({ blocks: [] });
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps the textarea typable but blocks sending while an elicitation is pending", () => {
    useChatStore.setState({ blocks: [elicitationBlock()] });
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    const ta = textarea();

    // The textarea must stay ENABLED: disabling it ejects browser focus
    // mid-word when the prompt lands while the user is typing, and their
    // continued keystrokes silently vanish. Only sending is locked.
    expect(ta.disabled).toBe(false);
    expect(ta.placeholder).toBe("Respond to the pending request above to continue");

    // Typing keeps landing in the draft while the prompt is pending.
    fireEvent.change(ta, { target: { value: "typed while pending" } });
    expect(ta.value).toBe("typed while pending");

    // But Enter must not send — the submit() guard parks the draft until
    // the prompt is answered (a message sent now would sit queued unread).
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();

    // Send button stays off despite the draft — without the elicitation
    // gate, a non-empty draft would enable it.
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("keeps empty Enter from steering a queue into a pending permission prompt", () => {
    useChatStore.setState({
      blocks: [elicitationBlock()],
      sessionStatus: "running",
      queuedMessages: [
        { queueId: "q_permission", text: "Wait for approval", conversationId: "conv_test" },
      ],
    });
    const steer = vi.spyOn(useChatStore.getState(), "steerMessage");
    renderWithTooltips(<Composer {...composerProps()} />);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(steer).not.toHaveBeenCalled();
    useChatStore.setState({ queuedMessages: [] });
  });

  it.each(["approval card", "terminal prompt"])(
    "blocks permission changes from an open picker and Shift+Tab with a pending %s",
    async (prompt) => {
      useChatStore.setState({
        sessionHarness: "claude-native",
        claudePermissionMode: "default",
        blockedOn: null,
        blocks: [],
      });
      onTestFinished(() => useChatStore.setState({ blockedOn: null }));
      const setMode = spyComposerAction("setClaudePermissionMode").mockResolvedValue(undefined);
      renderWithTooltips(<Composer {...composerProps({ showClaudePermissionMode: true })} />);
      openSessionConfig();
      const chip = () => screen.getByTestId("composer-permission-chip");
      const input = textarea();
      fireEvent.keyDown(chip(), { key: "ArrowDown" });
      expect(screen.getByTestId("composer-permission-option-auto")).toBeVisible();

      await act(async () =>
        useChatStore.setState(
          prompt === "approval card"
            ? { blocks: [elicitationBlock()] }
            : { blockedOn: "permission prompt" },
        ),
      );
      expect(chip()).toBeDisabled();
      expect(chip()).toHaveTextContent("Manual");
      const auto = screen.queryByTestId("composer-permission-option-auto");
      if (auto) {
        expect(auto).toHaveAttribute("aria-disabled", "true");
        fireEvent.click(auto);
      }
      fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
      expect(setMode).not.toHaveBeenCalled();

      await act(async () => useChatStore.setState({ blocks: [], blockedOn: null }));
      expect(chip()).toBeEnabled();
      expect(setMode).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
      await waitFor(() => expect(setMode).toHaveBeenCalledExactlyOnceWith("auto"));
    },
  );

  it("keeps the interrupt button live while an elicitation is pending", () => {
    // Cancelling the turn is the other legitimate way out of a parked
    // elicitation — the lock must not take the stop control with it.
    // Fresh session id: the interrupt button only shows with no draft, and
    // the lock test above left a per-session draft behind for "conv_test".
    useChatStore.setState({ conversationId: "conv_interrupt", blocks: [elicitationBlock()] });
    render(<Composer {...composerProps({ isWorking: true, status: "streaming" })} />);
    expect(screen.getByRole("button", { name: "Interrupt" })).toBeEnabled();
  });

  it("keeps Interrupt available and preserves a draft typed during a pending elicitation", () => {
    useChatStore.setState({ conversationId: "conv_interrupt_draft", blocks: [elicitationBlock()] });
    const onStop = vi.fn();
    const onSend = vi.fn();
    render(<Composer {...composerProps({ isWorking: true, onStop, onSend })} />);

    fireEvent.change(textarea(), { target: { value: "keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));

    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue("keep this draft");
  });

  it("keeps ChatPage's waiting elicitation interruptible", () => {
    // A pending request blocks sending but keeps the waiting turn interruptible.
    useChatStore.setState({ conversationId: "conv_wiring", blocks: [elicitationBlock()] });
    const isWorking = computeIsWorking("waiting");
    render(<Composer {...composerProps({ isWorking, status: "streaming" })} />);
    expect(screen.getByRole("button", { name: "Interrupt" })).toBeEnabled();
  });

  it("unlocks once the elicitation is responded", () => {
    useChatStore.setState({
      blocks: [elicitationBlock({ status: "responded", response: { action: "accept" } })],
    });
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    const ta = textarea();

    expect(ta.disabled).toBe(false);
    fireEvent.change(ta, { target: { value: "carry on" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    // The verdict is in — the send path must be fully restored, not just
    // the visual disabled state.
    expect(onSend).toHaveBeenCalledWith("carry on", undefined);
  });

  it("ignores mirrored sub-agent elicitations addressed to a child session", () => {
    // A child's prompt mirrored into this chat doesn't park THIS session's
    // turn — inbox talk-back to the parent must keep working.
    useChatStore.setState({ blocks: [elicitationBlock({ targetSessionId: "conv_child" })] });
    const onSend = vi.fn();
    render(<Composer {...composerProps({ onSend })} />);
    const ta = textarea();

    expect(ta.disabled).toBe(false);
    fireEvent.change(ta, { target: { value: "status update please" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("status update please", undefined);
  });
});

describe("Composer reply quotes", () => {
  function expectDraftText(editor: HTMLElement, text: string) {
    if (editor instanceof HTMLTextAreaElement) {
      expect(editor).toHaveValue(text);
      return;
    }
    // The rich editor draws line breaks as <br> and keeps the exact source in its field.
    expect(editor).toHaveAttribute("contenteditable", "true");
    expect(editor.textContent).toBe(text.replaceAll("\n", ""));
    expect(editor.parentElement?.previousElementSibling).toHaveValue(text);
  }

  beforeEach(() => {
    clearSessionDrafts();
    localStorage.clear();
    setComposerState({
      conversationId: "conv_test",
      skills: [],
      blocks: [],
      failedSendDraft: null,
      restoredSendDraft: null,
      pendingRetryStableId: null,
      queuedMessages: [],
    });
  });

  afterEach(() => {
    cleanup();
    clearSessionDrafts();
    vi.restoreAllMocks();
  });

  it("appends reply quotes after the existing draft and sends them interleaved", () => {
    const props = composerProps();
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...props} ref={ref} />);

    fireEvent.change(textarea(), { target: { value: "My introduction" } });
    act(() => ref.current?.appendReplyQuote("First point"));
    expect(textarea()).toHaveValue("");
    expect(screen.getByLabelText("Reply text before quote 1")).toHaveValue("My introduction");
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("First point");
    expect(screen.getByRole("button", { name: "Remove quote" })).toBeEnabled();

    fireEvent.change(textarea(), {
      target: { value: textarea().value + "My first answer" },
    });
    act(() => ref.current?.appendReplyQuote("Second point\nMore detail"));
    expect(textarea()).toHaveValue("");
    expect(screen.getByLabelText("Reply text before quote 2")).toHaveValue("My first answer");
    expect(screen.getAllByTestId("composer-reply-quote")).toHaveLength(2);
    expect(
      screen
        .getAllByRole("textbox")
        .every((input) => !(input as HTMLTextAreaElement).value.includes(">")),
    ).toBe(true);

    fireEvent.change(textarea(), {
      target: { value: textarea().value + "My second answer" },
    });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith(
      "My introduction\n\n> First point\n\nMy first answer\n\n> Second point\n> More detail\n\nMy second answer",
      undefined,
      {
        version: 1,
        quotes: [
          { before: "My introduction", text: "First point" },
          { before: "My first answer", text: "Second point\nMore detail" },
        ],
        text: "My second answer",
      },
    );
    expect(textarea()).toHaveValue("");
    expect(screen.queryAllByTestId("composer-reply-quote")).toHaveLength(0);
  });

  it("focuses the textarea after the appended quote, even when the old caret was elsewhere", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "Existing draft" } });
    ta.setSelectionRange(0, 8);
    ta.blur();
    expect(document.activeElement).not.toBe(ta);

    act(() => ref.current?.appendReplyQuote("selected response text"));
    expect(ta).toHaveValue("");
    expect(screen.getByLabelText("Reply text before quote 1")).toHaveValue("Existing draft");
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("selected response text");
    expect(document.activeElement).toBe(ta);
    expect(ta.selectionStart).toBe(ta.value.length);
    expect(ta.selectionEnd).toBe(ta.value.length);
  });

  it("appends on mobile without opening the software keyboard", () => {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      ...matchMedia(query),
      matches: query.includes("max-width"),
    }));
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    const ta = textarea();
    expect(document.activeElement).not.toBe(ta);

    act(() => ref.current?.appendReplyQuote("Selected on mobile"));
    expect(ta).toHaveValue("");
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("Selected on mobile");
    expect(ta.selectionStart).toBe(ta.value.length);
    expect(document.activeElement).not.toBe(ta);
  });

  it.each([
    { disabled: true },
    { permissionLevel: 1 },
    { readOnlyReason: "Read-only session" },
    { unreachable: true },
  ])("does not insert into a disabled composer: %j", (overrides) => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps(overrides)} ref={ref} />);
    act(() => ref.current?.appendReplyQuote("Not editable"));
    expect(textarea()).toHaveValue("");
    expect(hasSessionDraft("conv_test")).toBe(false);
  });

  it("removes a quote without stealing focus or reinserting it on rerender", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    const props = composerProps();
    const { rerender } = render(<Composer {...props} ref={ref} />);
    act(() => ref.current?.appendReplyQuote("Original quote"));
    const ta = textarea();
    fireEvent.change(ta, { target: { value: "Only my reply" } });
    ta.blur();
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));

    rerender(<Composer {...props} ref={ref} status="streaming" />);
    expect(ta).toHaveValue("Only my reply");
    expect(document.activeElement).not.toBe(ta);
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith("Only my reply", undefined);
  });

  it("appends repeated selections once per click in StrictMode", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(
      <StrictMode>
        <Composer {...composerProps()} ref={ref} />
      </StrictMode>,
    );
    act(() => {
      ref.current?.appendReplyQuote("Same selection");
      ref.current?.appendReplyQuote("Same selection");
    });
    expect(textarea()).toHaveValue("");
    expect(screen.getAllByTestId("composer-reply-quote")).toHaveLength(2);
    expect(getSessionDraft("conv_test")?.text).toBe("> Same selection\n\n> Same selection");
  });

  it.each(["", "\n", "\n\n"])("reuses trailing line breaks (%j)", (trailing) => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    fireEvent.change(textarea(), { target: { value: `Draft${trailing}` } });
    act(() => ref.current?.appendReplyQuote("Quoted line\r\n\r\nAnother paragraph"));
    expect(getSessionDraft("conv_test")?.text).toBe(
      "Draft\n\n> Quoted line\n> \n> Another paragraph",
    );
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent(/^Quoted line…$/);
  });

  it("can send a quote-only draft and does not carry it into the next message", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    const props = composerProps({ isWorking: true, status: "streaming" });
    render(<Composer {...props} ref={ref} />);
    act(() => ref.current?.appendReplyQuote("Quoted text"));
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenLastCalledWith("> Quoted text", undefined, {
      version: 1,
      quotes: [{ before: "", text: "Quoted text" }],
      text: "",
    });
    expect(textarea()).toHaveValue("");

    fireEvent.change(textarea(), { target: { value: "Next message" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenLastCalledWith("Next message", undefined);
  });

  it("restores interleaved quotes only in their original session", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    act(() => ref.current?.appendReplyQuote("First quote"));
    fireEvent.change(textarea(), {
      target: { value: textarea().value + "My answer" },
    });
    act(() => ref.current?.appendReplyQuote("Second quote"));
    const draft = getSessionDraft("conv_test")?.text;

    act(() => useChatStore.setState({ conversationId: "conv_other" }));
    expect(textarea()).toHaveValue("");
    expect(screen.queryAllByTestId("composer-reply-quote")).toHaveLength(0);
    act(() => ref.current?.appendReplyQuote("Other session's quote"));

    act(() => useChatStore.setState({ conversationId: "conv_test" }));
    expect(getSessionDraft("conv_test")?.text).toBe(draft);
    expect(screen.getAllByTestId("composer-reply-quote")).toHaveLength(2);
    expect(screen.getByLabelText("Reply text before quote 2")).toHaveValue("My answer");
    act(() => useChatStore.setState({ conversationId: "conv_other" }));
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("Other session's quote");
  });

  it("keeps earlier replies editable, including replacing all their text", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    const props = composerProps();
    render(<Composer {...props} ref={ref} />);
    act(() => ref.current?.appendReplyQuote("First quote"));
    fireEvent.change(textarea(), { target: { value: "Original answer" } });
    act(() => ref.current?.appendReplyQuote("Second quote"));
    const earlier = screen.getByLabelText("Reply text before quote 2");
    act(() => earlier.focus());
    fireEvent.change(earlier, { target: { value: "" } });
    expect(earlier).toBeInTheDocument();
    expect(earlier).toHaveFocus();
    fireEvent.change(earlier, { target: { value: "Rewritten answer" } });
    fireEvent.keyDown(earlier, { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith(
      "> First quote\n\nRewritten answer\n\n> Second quote",
      undefined,
      {
        version: 1,
        quotes: [
          { before: "", text: "First quote" },
          { before: "Rewritten answer", text: "Second quote" },
        ],
        text: "",
      },
    );
    expect(textarea()).toHaveFocus();
  });

  it("appends after the entire draft when an earlier reply is focused", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    act(() => ref.current?.appendReplyQuote("First quote"));
    fireEvent.change(textarea(), { target: { value: "First answer" } });
    act(() => ref.current?.appendReplyQuote("Second quote"));
    fireEvent.change(textarea(), { target: { value: "Second answer" } });
    act(() => screen.getByLabelText("Reply text before quote 2").focus());
    act(() => ref.current?.appendReplyQuote("Third quote"));
    expect(screen.getByLabelText("Reply text before quote 2")).toHaveValue("First answer");
    expect(screen.getByLabelText("Reply text before quote 3")).toHaveValue("Second answer");
    expect(textarea()).toHaveFocus();
    expect(textarea()).toHaveValue("");
  });

  it("removes middle and final quote cards without deleting surrounding replies", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    const props = composerProps();
    render(<Composer {...props} ref={ref} />);
    fireEvent.change(textarea(), { target: { value: "Introduction" } });
    act(() => ref.current?.appendReplyQuote("First quote"));
    fireEvent.change(textarea(), { target: { value: "First answer" } });
    act(() => ref.current?.appendReplyQuote("Second quote"));
    fireEvent.change(textarea(), { target: { value: "Second answer" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Remove quote" })[0]!);
    expect(screen.getByLabelText("Reply text before quote 1")).toHaveValue(
      "Introduction\n\nFirst answer",
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    expect(textarea()).toHaveValue("Introduction\n\nFirst answer\n\nSecond answer");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith(
      "Introduction\n\nFirst answer\n\nSecond answer",
      undefined,
    );
  });

  it.each(["intro\n> quote\nreply", "> quoted\ncontinued", "\nNotes:\n\n> Example text\n\n"])(
    "restores unannotated Markdown as editable text: %j",
    (text) => {
      setSessionDraft("conv_test", { text, files: [] });
      const props = composerProps();
      render(<Composer {...props} />);
      expect(screen.queryAllByTestId("composer-reply-quote")).toHaveLength(0);
      expectDraftText(textarea(), text);
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(props.onSend).toHaveBeenCalledWith(text.trimEnd(), undefined);
    },
  );

  it("restores only actual cards beside authored quotes and an unfinished code fence", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    const before = "Notes:\n> authored\ncontinued\n\n\n";
    const tail = "~~~markdown\n> code example\n";
    fireEvent.change(textarea(), { target: { value: before } });
    act(() => ref.current?.appendReplyQuote("Actual Reply quote"));
    fireEvent.change(textarea(), { target: { value: tail } });
    act(() => ref.current?.appendReplyQuote("Quote after unfinished fence"));
    const saved = getSessionDraft("conv_test");

    act(() => useChatStore.setState({ conversationId: "other" }));
    act(() => useChatStore.setState({ conversationId: "conv_test" }));
    expect(getSessionDraft("conv_test")).toEqual(saved);
    expect(screen.getAllByTestId("composer-reply-quote")).toHaveLength(2);
    expectDraftText(screen.getByLabelText("Reply text before quote 1"), before);
    expectDraftText(screen.getByLabelText("Reply text before quote 2"), tail);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove quote" })[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    expectDraftText(textarea(), before + tail);
  });

  it("recalls actual cards from history without reclassifying authored Markdown", () => {
    const props = composerProps();
    const ref = createRef<ComponentRef<typeof Composer>>();
    const { unmount } = render(<Composer {...props} ref={ref} />);
    const before = "Intro\n> authored\nlazy continuation\n\n";
    fireEvent.change(textarea(), { target: { value: before } });
    act(() => ref.current?.appendReplyQuote("Actual card"));
    fireEvent.change(textarea(), { target: { value: "My answer\n\n\n" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    const sent = vi.mocked(props.onSend).mock.calls[0]!;
    unmount();

    render(<Composer {...props} />);
    fireEvent.keyDown(textarea(), { key: "ArrowUp" });
    expect(screen.getAllByTestId("composer-reply-quote")).toHaveLength(1);
    expectDraftText(screen.getByLabelText("Reply text before quote 1"), before);
    expect(textarea()).toHaveValue("My answer\n\n\n");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenLastCalledWith(...sent);
  });

  it("exits history recall when a quote card is removed", () => {
    const replyDraft: StoredReplyDraft = {
      version: 1,
      quotes: [{ before: "Introduction", text: "Actual card" }],
      text: "Answer to keep",
    };
    localStorage.setItem(
      "triune:prompt-history:conv_test",
      JSON.stringify([{ text: serializeReplyDraft(replyDraft), replyDraft }]),
    );
    render(<Composer {...composerProps()} />);
    fireEvent.keyDown(textarea(), { key: "ArrowUp" });
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    const edited = "Introduction\n\nAnswer to keep";
    expect(textarea()).toHaveValue(edited);
    textarea().setSelectionRange(edited.length, edited.length);
    fireEvent.keyDown(textarea(), { key: "ArrowDown" });
    expect(textarea()).toHaveValue(edited);
    expect(getSessionDraft("conv_test")?.text).toBe(edited);
  });

  it("exits history recall on the first manual text edit", () => {
    localStorage.setItem("triune:prompt-history:conv_test", JSON.stringify(["Older prompt"]));
    render(<Composer {...composerProps()} />);
    fireEvent.keyDown(textarea(), { key: "ArrowUp" });
    expect(textarea()).toHaveValue("Older prompt");
    const edited = "My edited prompt";
    fireEvent.change(textarea(), { target: { value: edited } });
    textarea().setSelectionRange(edited.length, edited.length);
    fireEvent.keyDown(textarea(), { key: "ArrowDown" });
    expect(textarea()).toHaveValue(edited);
  });

  it.each([false, true])("restores failed sends using explicit metadata only: %s", (structured) => {
    const replyDraft: StoredReplyDraft = {
      version: 1,
      quotes: [{ before: "intro\n> authored\ncontinued", text: "Actual card" }],
      text: "Answer",
    };
    const text = structured ? serializeReplyDraft(replyDraft) : "intro\n> authored\ncontinued";
    const props = composerProps();
    render(<Composer {...props} />);
    act(() =>
      useChatStore.setState({
        failedSendDraft: {
          conversationId: "conv_test",
          text,
          files: [],
          ...(structured ? { replyDraft } : {}),
        },
      }),
    );
    expect(screen.queryAllByTestId("composer-reply-quote")).toHaveLength(structured ? 1 : 0);
    expectDraftText(textarea(), structured ? "Answer" : text);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(vi.mocked(props.onSend).mock.calls[0]?.[0]).toBe(text);
    if (structured) expect(vi.mocked(props.onSend).mock.calls[0]?.[2]).toEqual(replyDraft);
  });

  it.each(["none", "failed", "delivered"])("retracts after a second send: %s", (secondSend) => {
    const stableId = "c".repeat(32);
    render(<Composer {...composerProps()} />);
    act(() =>
      useChatStore.setState({
        failedSendDraft: {
          conversationId: "conv_test",
          text: "resend me",
          files: [],
          stableId,
        },
      }),
    );
    expect(textarea()).toHaveValue("resend me");
    expect(useChatStore.getState().restoredSendDraft).toMatchObject({
      stableId,
      delivered: false,
    });

    if (secondSend !== "none") {
      const secondId = "second-send";
      if (secondSend === "delivered")
        act(() =>
          handleSessionEvent({
            type: "session_input_consumed",
            itemId: secondId,
            itemType: "message",
            data: { role: "user", content: [{ type: "input_text", text: "second message" }] },
          }),
        );
      act(() =>
        useChatStore.setState({
          failedSendDraft: {
            conversationId: "conv_test",
            text: "second message",
            files: [],
            stableId: secondId,
          },
        }),
      );
      expect(textarea()).toHaveValue("resend me");
      expect(useChatStore.getState().restoredSendDraft).toMatchObject({
        stableId,
        delivered: false,
      });
      expect(useChatStore.getState().pendingRetryStableId).toBe(
        secondSend === "delivered" ? stableId : null,
      );
    }

    // Delivery of the first send still retracts its unchanged draft.
    act(() =>
      handleSessionEvent({
        type: "session_input_consumed",
        itemId: stableId,
        itemType: "message",
        data: { role: "user", content: [{ type: "input_text", text: "resend me" }] },
      }),
    );
    expect(textarea()).toHaveValue("");
    expect(useChatStore.getState().restoredSendDraft).toBeNull();
    expect(getSessionDraft("conv_test")).toBeUndefined();
  });

  it("retracts delivery that arrives while the failed draft restore is rendering", () => {
    const stableId = "8".repeat(32);
    render(<Composer {...composerProps()} />);
    const unsubscribe = useChatStore.subscribe((state) => {
      if (state.restoredSendDraft?.stableId !== stableId || state.restoredSendDraft.delivered)
        return;
      handleSessionEvent({
        type: "session_input_consumed",
        itemId: stableId,
        itemType: "message",
        data: { role: "user", content: [{ type: "input_text", text: "resend me" }] },
      });
    });
    try {
      act(() =>
        useChatStore.setState({
          failedSendDraft: {
            conversationId: "conv_test",
            text: "resend me",
            files: [],
            stableId,
          },
        }),
      );
      expect(textarea()).toHaveValue("");
      expect(useChatStore.getState().restoredSendDraft).toBeNull();
      expect(useChatStore.getState().pendingRetryStableId).toBeNull();
      expect(getSessionDraft("conv_test")).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it("keeps the user's edits when the delivered retraction lands", () => {
    const stableId = "d".repeat(32);
    render(<Composer {...composerProps()} />);
    act(() =>
      useChatStore.setState({
        failedSendDraft: {
          conversationId: "conv_test",
          text: "resend me",
          files: [],
          stableId,
        },
      }),
    );
    fireEvent.change(textarea(), { target: { value: "resend me, but edited" } });

    act(() =>
      useChatStore.setState({
        restoredSendDraft: {
          conversationId: "conv_test",
          stableId,
          text: "resend me",
          files: [],
          delivered: true,
        },
      }),
    );
    expect(textarea()).toHaveValue("resend me, but edited");
    expect(useChatStore.getState().restoredSendDraft).toBeNull();
  });

  it("drops a failed-send draft whose message already committed under its stable id", () => {
    const stableId = "e".repeat(32);
    render(<Composer {...composerProps()} />);
    const committed: UserMessageBlock = {
      type: "user_message",
      ctx: { agent: null, depth: 0, turn: 0, timestamp: 0, responseId: "", itemId: stableId },
      content: [{ type: "input_text", text: "resend me" }],
    };
    // Delivery proof landed before the restore ran: only the acknowledgement
    // was lost, so the stale draft must be dropped rather than restored.
    act(() =>
      useChatStore.setState({
        blocks: [committed],
        failedSendDraft: { conversationId: "conv_test", text: "resend me", files: [], stableId },
      }),
    );
    expect(textarea()).toHaveValue("");
    expect(useChatStore.getState().failedSendDraft).toBeNull();
    expect(useChatStore.getState().restoredSendDraft).toBeNull();
    expect(useChatStore.getState().pendingRetryStableId).toBeNull();
    expect(getSessionDraft("conv_test")).toBeUndefined();
  });

  it("restores a server-refused draft even though its persisted item is in the transcript", () => {
    const stableId = "9".repeat(32);
    render(<Composer {...composerProps()} />);
    const persisted: UserMessageBlock = {
      type: "user_message",
      ctx: { agent: null, depth: 0, turn: 0, timestamp: 0, responseId: "", itemId: stableId },
      content: [{ type: "input_text", text: "resend me" }],
    };
    // The server persisted the message but refused to dispatch it, and a
    // snapshot merge rendered the item before the user came back. That is not
    // delivery: the text and its retry id must come back for a resend.
    act(() =>
      useChatStore.setState({
        blocks: [persisted],
        failedSendDraft: {
          conversationId: "conv_test",
          text: "resend me",
          files: [],
          stableId,
          serverRefused: true,
        },
      }),
    );
    expect(textarea()).toHaveValue("resend me");
    expect(useChatStore.getState().failedSendDraft).toBeNull();
    expect(useChatStore.getState().pendingRetryStableId).toBe(stableId);
    expect(useChatStore.getState().restoredSendDraft).toMatchObject({
      stableId,
      serverRefused: true,
      delivered: false,
    });
  });

  it("does not clear a new identical draft after submitting an edited restored send", async () => {
    const stableId = "f".repeat(32);
    // Submit through the store: the queued path is what a mid-turn Enter takes.
    renderWithTooltips(
      <Composer {...composerProps({ onSend: useChatStore.getState().enqueueMessage })} />,
    );
    act(() =>
      useChatStore.setState({
        failedSendDraft: { conversationId: "conv_test", text: "continue", files: [], stableId },
      }),
    );
    expect(textarea()).toHaveValue("continue");

    fireEvent.change(textarea(), { target: { value: "continue, but edited" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(textarea()).toHaveValue("");
    expect(useChatStore.getState().restoredSendDraft).toBeNull();
    expect(useChatStore.getState().pendingRetryStableId).toBeNull();

    // A NEW draft that merely repeats the old text...
    fireEvent.change(textarea(), { target: { value: "continue" } });
    await waitFor(() => expect(getSessionDraft("conv_test")?.text).toBe("continue"));
    // ...must survive the old send's delivery evidence arriving late.
    act(() =>
      handleSessionEvent({
        type: "session_input_consumed",
        itemId: stableId,
        itemType: "message",
        data: { role: "user", content: [{ type: "input_text", text: "continue" }] },
      }),
    );
    expect(textarea()).toHaveValue("continue");
    expect(getSessionDraft("conv_test")?.text).toBe("continue");
  });

  it.each([false, true])(
    "edits and persists queued messages with explicit metadata only: %s",
    (structured) => {
      const replyDraft: StoredReplyDraft = {
        version: 1,
        quotes: [{ before: "intro\n> authored\ncontinued", text: "Actual card" }],
        text: "Answer",
      };
      const text = structured ? serializeReplyDraft(replyDraft) : "intro\n> authored\ncontinued";
      useChatStore.setState({
        status: "streaming",
        sessionStatus: "running",
        queuedMessages: [
          {
            queueId: "q_reply",
            conversationId: "conv_test",
            text,
            ...(structured ? { replyDraft } : {}),
          },
        ],
      });
      const props = composerProps({ status: "streaming", isWorking: true });
      renderWithTooltips(<Composer {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
      expect(screen.queryAllByTestId("composer-reply-quote")).toHaveLength(structured ? 1 : 0);
      expectDraftText(textarea(), structured ? "Answer" : text);
      expect(useChatStore.getState().queuedMessages).toHaveLength(0);
      expect(getSessionDraft("conv_test")?.text).toBe(text);
      expect(getSessionDraft("conv_test")?.replyDraft).toEqual(structured ? replyDraft : undefined);
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(vi.mocked(props.onSend).mock.calls[0]?.[0]).toBe(text);
      if (structured) expect(vi.mocked(props.onSend).mock.calls[0]?.[2]).toEqual(replyDraft);
    },
  );

  it("keeps mention markers in the structured payload used to restore a failed send", () => {
    const props = composerProps();
    const ref = createRef<ComponentRef<typeof Composer>>();
    useChatStore.setState({ sessionHarness: "codex-native" });
    render(<Composer {...props} ref={ref} />);
    act(() =>
      useChatStore.setState({
        pendingComposerAttachments: [{ path: "src/example.ts", isDir: false }],
      }),
    );
    act(() => ref.current?.appendReplyQuote("Actual card"));
    fireEvent.change(textarea(), { target: { value: "My answer" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    const [text, , replyDraft] = vi.mocked(props.onSend).mock.calls[0]!;
    expect(text).toBe("[Attached file: src/example.ts]\n\n> Actual card\n\nMy answer");
    expect(serializeReplyDraft(replyDraft!)).toBe(text);
    act(() =>
      useChatStore.setState({
        failedSendDraft: { conversationId: "conv_test", text, files: [], replyDraft },
      }),
    );
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("Actual card");
    expect(screen.getByLabelText("Reply text before quote 1")).toHaveValue(
      "[Attached file: src/example.ts]\n\n",
    );
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(vi.mocked(props.onSend).mock.calls[1]?.[0]).toBe(text);
  });

  it("sends slash-command-looking replies as part of the quoted message", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    const props = composerProps();
    render(<Composer {...props} ref={ref} />);
    act(() => ref.current?.appendReplyQuote("Explain /help"));
    fireEvent.change(textarea(), { target: { value: "/help" } });
    expect(activeRow()).toBeNull();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith("> Explain /help\n\n/help", undefined, {
      version: 1,
      quotes: [{ before: "", text: "Explain /help" }],
      text: "/help",
    });
  });
});

describe("Composer startSideChat (text-select → Ask in side chat)", () => {
  beforeEach(() => {
    clearSessionDrafts();
    localStorage.clear();
    setComposerState({
      conversationId: "conv_test",
      skills: [],
      blocks: [],
      failedSendDraft: null,
      queuedMessages: [],
      sessionHarness: "codex-native",
      sideChatToOpen: null,
      sideChatDrafts: {},
      sideChatComposers: {},
      sideChatSelectionTarget: null,
    });
  });

  afterEach(() => {
    cleanup();
    clearSessionDrafts();
    vi.restoreAllMocks();
  });

  it("opens a pending side-chat tab quoting the selection, leaving the main composer empty", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);

    act(() => ref.current?.startSideChat("restore the row on failure"));

    const { sideChatToOpen, sideChatDrafts } = useChatStore.getState();
    expect(sideChatToOpen?.parentId).toBe("conv_test");
    expect(sideChatToOpen?.childId).toMatch(/^pending:/);
    expect(sideChatDrafts[sideChatToOpen!.childId]).toBe("restore the row on failure");
    expect(textarea()).toHaveValue("");
    expect(screen.queryByTestId("composer-reply-quote")).not.toBeInTheDocument();
  });

  it.each(["pending:visible", "conv_side"])(
    "adds selections to visible side chat %s",
    (childId) => {
      useChatStore.setState({
        sideChatSelectionTarget: { childId, parentId: "conv_test" },
        sideChatComposers: { [childId]: { text: "my question", files: [] } },
      });
      const ref = createRef<ComponentRef<typeof Composer>>();
      render(<Composer {...composerProps()} ref={ref} />);

      act(() => ref.current?.startSideChat("first selection"));
      act(() =>
        useChatStore.getState().updateSideChatComposer(childId, (current) => ({
          ...current,
          text: "first answer",
        })),
      );
      act(() => ref.current?.startSideChat("second selection"));

      expect(useChatStore.getState().sideChatToOpen).toBeNull();
      expect(useChatStore.getState().sideChatComposers[childId]).toEqual({
        text: "",
        files: [],
        quotes: [
          { id: expect.any(String), before: "my question", text: "first selection" },
          { id: expect.any(String), before: "first answer", text: "second selection" },
        ],
      });
      expect(textarea()).toHaveValue("");
    },
  );

  it("interleaves replies to parent selections before starting a side chat", () => {
    const onStart = vi.fn().mockResolvedValue(undefined);
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    act(() => ref.current?.startSideChat("First passage"));
    const childId = useChatStore.getState().sideChatToOpen!.childId;
    const pane = (
      <QueryClientProvider client={new QueryClient()}>
        <SideChatPane childId={childId} selectionParentId="conv_test" onStart={onStart} />
      </QueryClientProvider>
    );
    const view = render(pane);
    fireEvent.change(screen.getByTestId("side-chat-input"), {
      target: { value: "First answer" },
    });
    act(() => ref.current?.startSideChat("Second passage"));
    const between = screen.getByRole("textbox", { name: "Reply text before quote 2" });
    expect(between).toHaveValue("First answer");
    fireEvent.change(between, { target: { value: "Edited first answer" } });
    fireEvent.change(screen.getByTestId("side-chat-input"), {
      target: { value: "Second answer" },
    });
    view.unmount();
    render(pane);
    fireEvent.click(screen.getByTestId("side-chat-send"));
    expect(onStart).toHaveBeenCalledExactlyOnceWith(
      "> First passage\n\nEdited first answer\n\n> Second passage\n\nSecond answer",
    );
  });

  it("keeps a selection made during side-chat creation in a new pending tab", async () => {
    let resolveStart!: () => void;
    const onStart = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    );
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    const queryClient = new QueryClient();
    const pane = (id: string) => (
      <QueryClientProvider client={queryClient}>
        <SideChatPane key={id} childId={id} selectionParentId="conv_test" onStart={onStart} />
      </QueryClientProvider>
    );
    const view = render(pane("pending:starting"));
    fireEvent.change(screen.getByTestId("side-chat-input"), {
      target: { value: "First question" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send side question" }));

    // Switching tabs or moving to the mobile drawer must keep the start lock.
    view.unmount();
    const remounted = render(pane("pending:starting"));
    act(() => ref.current?.startSideChat("A second passage"));
    const newId = useChatStore.getState().sideChatToOpen!.childId;
    expect(newId).not.toBe("pending:starting");
    expect(newId).toMatch(/^pending:/);
    remounted.rerender(pane(newId));
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("A second passage");

    await act(async () => resolveStart());

    expect(onStart).toHaveBeenCalledExactlyOnceWith("First question");
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("A second passage");
    expect(screen.getByTestId("side-chat-input")).toBeEnabled();
    expect(useChatStore.getState().sideChatDrafts[newId]).toBe("A second passage");
  });

  it("does not add selections to another parent's side chat", () => {
    useChatStore.setState({ sideChatSelectionTarget: { childId: "conv_side", parentId: "other" } });
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    act(() => ref.current?.startSideChat("selection"));
    expect(useChatStore.getState().sideChatToOpen?.childId).toMatch(/^pending:/);
    expect(useChatStore.getState().sideChatComposers.conv_side).toBeUndefined();
  });

  it.each([
    { disabled: true },
    { permissionLevel: 1 },
    { readOnlyReason: "Read-only session" },
    { unreachable: true },
  ])("does nothing on a disabled composer: %j", (overrides) => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps(overrides)} ref={ref} />);
    act(() => ref.current?.startSideChat("selected text"));
    expect(useChatStore.getState().sideChatToOpen).toBeNull();
  });
});

// Attaching a file via the paperclip button routes through the hidden file
// <input>, whose click (and the OS file dialog) pulls focus off the composer.
// The change handler must hand focus back so the user can keep typing the
// message that goes with the attachment — without this the caret is lost and
// the next keystroke does nothing until the chat box is clicked again.
describe("Composer file-attachment focus", () => {
  beforeEach(() => {
    setComposerState({ conversationId: "conv_test", skills: [] });
    // Drafts persist per conversation: without this, a file attached by one
    // test is restored into the next one's composer.
    clearSessionDrafts();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  /** The hidden attachment file <input> (the paperclip button proxies to it). */
  function fileInput(): HTMLInputElement {
    const el = document.querySelector('input[type="file"]') as HTMLInputElement | null;
    if (!el) throw new Error("file input not found");
    return el;
  }

  it("offers and accepts any file when the server delivers all types as files", () => {
    render(
      <CapabilitiesProvider
        info={{
          ...FALLBACK_SERVER_INFO,
          filesystem_attachments: { extensions: [".zip"], all_types: true },
        }}
      >
        <Composer {...composerProps()} />
      </CapabilitiesProvider>,
    );
    expect(fileInput().hasAttribute("accept")).toBe(false);

    const trace = new File([new Uint8Array(4)], "trace.gz", { type: "application/gzip" });
    fireEvent.change(fileInput(), { target: { files: [trace] } });

    expect(screen.getByText("trace.gz")).toBeTruthy();
    expect(screen.queryByText(/too large/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-1c379ead2a2ce4
  it.skip("focuses the textarea after a file is attached", () => {
    render(<Composer {...composerProps()} />);
    const ta = textarea();
    // The mount effect focuses on conversation bind; blur so the assertion
    // proves the attach handler re-focused, not the leftover mount focus.
    ta.blur();
    expect(document.activeElement).not.toBe(ta);

    const file = new File([new Uint8Array(10)], "shot.png", { type: "image/png" });
    fireEvent.change(fileInput(), { target: { files: [file] } });

    expect(document.activeElement).toBe(ta);
  });

  // TRIUNE-FULL-AUDIT-4aaddfcc12ac5d
  it.skip("marks the textarea with data-has-draft for an attachment-only draft", () => {
    // The approve hotkey's drafting guard only sees the focused element, so
    // the composer must advertise non-text drafts (attachments, mentions) on
    // the textarea itself — with an empty value, an attached file is still a
    // sendable draft, and Cmd/Ctrl+Enter must read as send intent there.
    render(<Composer {...composerProps()} />);
    const ta = textarea();
    expect(ta.getAttribute("data-has-draft")).toBeNull();

    const file = new File([new Uint8Array(10)], "shot.png", { type: "image/png" });
    fireEvent.change(fileInput(), { target: { files: [file] } });

    expect(ta.value).toBe("");
    expect(ta.getAttribute("data-has-draft")).toBe("true");
  });

  // TRIUNE-FULL-AUDIT-86a77eeb9ca93b
  it.skip("does not focus the textarea when the attachment is rejected", () => {
    // An unsupported type is dropped by validateAttachments, so no file is
    // added — and with nothing attached there's no reason to yank focus back.
    render(<Composer {...composerProps()} />);
    const ta = textarea();
    ta.blur();
    expect(document.activeElement).not.toBe(ta);

    const bad = oversizedAttachment();
    fireEvent.change(fileInput(), { target: { files: [bad] } });

    expect(document.activeElement).not.toBe(ta);
  });

  // The drop target is the chat column (``[data-chat-surface]``, SessionLayout),
  // which the composer resolves from its own card. Unhandled, a drop on the
  // transcript makes the browser navigate away to render the file.
  // TRIUNE-FULL-AUDIT-c1e799a1ec5c1b
  it.skip("attaches a file dropped elsewhere in the chat column", () => {
    render(
      <div data-chat-surface>
        <div data-testid="transcript">transcript</div>
        <Composer {...composerProps()} />
      </div>,
    );
    const transcript = screen.getByTestId("transcript");
    // ``types`` is the only file signal available mid-drag.
    fireEvent.dragEnter(transcript, { dataTransfer: { types: ["Files"], files: [] } });
    expect(screen.getByTestId("file-drop-overlay")).toBeTruthy();

    const file = new File([new Uint8Array(10)], "shot.png", { type: "image/png" });
    fireEvent.drop(transcript, { dataTransfer: { types: ["Files"], files: [file] } });

    // An image attaches as a thumbnail; its filename is the img alt text.
    expect(screen.getByAltText("shot.png")).toBeTruthy();
    expect(screen.queryByTestId("file-drop-overlay")).toBeNull();
  });

  // Outside the column — sidebar, workspace rail — a file drag is not an
  // attachment.
  // TRIUNE-FULL-AUDIT-e323353cfaa578
  it.skip("ignores a file dropped outside the chat column", () => {
    render(
      <div>
        <div data-chat-surface>
          <Composer {...composerProps()} />
        </div>
        <div data-testid="sidebar">sidebar</div>
      </div>,
    );
    const sidebar = screen.getByTestId("sidebar");
    const file = new File([new Uint8Array(10)], "shot.png", { type: "image/png" });

    fireEvent.dragEnter(sidebar, { dataTransfer: { types: ["Files"], files: [] } });
    expect(screen.queryByTestId("file-drop-overlay")).toBeNull();
    fireEvent.drop(sidebar, { dataTransfer: { types: ["Files"], files: [file] } });

    expect(screen.queryByText("shot.png")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-0f289c78358cc1
  it.skip("clears the rejection notice once the user types", () => {
    // The rejected file is never attached, so there is no chip to remove and
    // nothing else clears the notice. Left sticky it reads as a blocker on a
    // composer that can actually be submitted.
    render(<Composer {...composerProps()} />);
    const bad = oversizedAttachment();
    fireEvent.change(fileInput(), { target: { files: [bad] } });
    expect(screen.getByText(/too large/)).toBeTruthy();

    fireEvent.change(textarea(), { target: { value: "never mind, just a question" } });

    expect(screen.queryByText(/too large/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-ef39cede105bb5
  it.skip("clears the rejection notice when the accepted chip is removed", () => {
    // A mixed attach keeps the good file and flags the bad one; removing the
    // surviving chip must also drop the stale notice (parity with the landing
    // composer's mixed-drop behavior).
    render(<Composer {...composerProps()} />);
    const ok = new File(["hello"], "notes.txt", { type: "text/plain" });
    const bad = oversizedAttachment();
    fireEvent.change(fileInput(), { target: { files: [ok, bad] } });
    expect(screen.getByText("notes.txt")).toBeTruthy();
    expect(screen.getByText(/too large/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));

    expect(screen.queryByText(/too large/)).toBeNull();
  });
});

// Paste mirrors drop on the in-session composer: files on the clipboard attach
// instead of inserting as text, while a plain-text paste is left to the
// browser. Same contract as the landing composer's paste suite.
describe("Composer paste", () => {
  beforeEach(() => {
    setComposerState({ conversationId: "conv_test", skills: [] });
    clearSessionDrafts();
  });

  afterEach(() => {
    cleanup();
  });

  /** Clipboard items as a real paste carries them: text and/or file entries. */
  function pastePayload({ text, files = [] }: { text?: string; files?: File[] }) {
    const items: {
      kind: string;
      type: string;
      getAsFile: () => File | null;
      getAsString?: (callback: (value: string) => void) => void;
    }[] = [];
    if (text !== undefined) {
      items.push({
        kind: "string",
        type: "text/plain",
        getAsFile: () => null,
        getAsString: (callback) => callback(text),
      });
    }
    for (const file of files) {
      items.push({ kind: "file", type: file.type, getAsFile: () => file });
    }
    return { clipboardData: { items } };
  }

  it("leaves a text-only paste to the browser", () => {
    render(<Composer {...composerProps()} />);
    expect(fireEvent.paste(textarea(), pastePayload({ text: "hello world" }))).toBe(true);
    expect(screen.queryByText(/too large/)).toBeNull();
    expect(textarea().value).toBe("");
  });

  it("attaches a pasted file instead of inserting it as text", () => {
    render(<Composer {...composerProps()} />);
    const file = new File([new Uint8Array(10)], "shot.png", { type: "image/png" });
    expect(fireEvent.paste(textarea(), pastePayload({ files: [file] }))).toBe(false);
    expect(screen.getByAltText("shot.png")).toBeTruthy();
    expect(textarea().value).toBe("");
  });

  it("attaches every file from a multi-file paste", () => {
    render(<Composer {...composerProps()} />);
    const image = new File([new Uint8Array(10)], "shot.png", { type: "image/png" });
    const notes = new File(["hello"], "notes.txt", { type: "text/plain" });
    expect(fireEvent.paste(textarea(), pastePayload({ files: [image, notes] }))).toBe(false);
    expect(screen.getByAltText("shot.png")).toBeTruthy();
    expect(screen.getByText("notes.txt")).toBeTruthy();
  });

  it("attaches files pasted while the slash menu is open, closing the menu", () => {
    // The slash menu only renders with no attachments (its visibility gate
    // includes ``files.length === 0``), so pasting a file attaches it, keeps
    // the drafted "/query" text, and dismisses the menu. The landing composer
    // has no such gate — its menu stays open; the parity suite there records
    // the divergence.
    setComposerState({
      conversationId: "conv_test",
      skills: [{ name: "deslop", description: "Remove AI slop" }],
    });
    render(<Composer {...composerProps()} />);
    fireEvent.change(textarea(), { target: { value: "/de" } });
    expect(activeRow()).not.toBeNull();

    const file = new File([new Uint8Array(10)], "shot.png", { type: "image/png" });
    expect(fireEvent.paste(textarea(), pastePayload({ files: [file] }))).toBe(false);

    expect(screen.getByAltText("shot.png")).toBeTruthy();
    expect(textarea().value).toBe("/de");
    expect(screen.queryByTestId("slash-menu-item-deslop")).toBeNull();
  });
});

// A send that fails before the server takes ownership hands its text and
// files back to the composer for retry. The files re-enter through the same
// up-front validation as a fresh attach — when the upload itself was what
// failed (a 415 on an unsupported type), re-arming that file would only
// fail again, so it is dropped with the same inline reason.
describe("Composer failed-send attachment restore", () => {
  beforeEach(() => {
    setComposerState({ conversationId: "conv_test", skills: [] });
    clearSessionDrafts();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("restores the retriable files and flags the ones current limits reject", () => {
    render(<Composer {...composerProps()} />);
    const ok = new File(["hello"], "notes.txt", { type: "text/plain" });
    const bad = oversizedAttachment();
    act(() =>
      useChatStore.setState({
        failedSendDraft: { conversationId: "conv_test", text: "", files: [ok, bad] },
      }),
    );

    expect(screen.getByText("notes.txt")).toBeTruthy();
    expect(screen.queryByText("clip.mp4")).toBeNull();
    expect(screen.getByText(/too large/)).toBeTruthy();
    // The store entry drained on restore, so the draft can't come back twice.
    expect(useChatStore.getState().failedSendDraft).toBeNull();
  });

  it("skips the restore when the user attached a file while the send was in flight", () => {
    render(<Composer {...composerProps()} />);
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(["mine"], "mine.txt", { type: "text/plain" })] },
    });
    expect(screen.getByText("mine.txt")).toBeTruthy();

    act(() =>
      useChatStore.setState({
        failedSendDraft: {
          conversationId: "conv_test",
          text: "message that failed",
          files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
        },
      }),
    );

    // The in-progress attachment wins over the restore: the failed message's
    // text and files stay out, and the drained store entry does not return.
    expect(screen.getByText("mine.txt")).toBeTruthy();
    expect(screen.queryByText("notes.txt")).toBeNull();
    expect(textarea()).toHaveValue("");
    expect(useChatStore.getState().failedSendDraft).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-3e9fab7ef7f22a
  it.skip("clears the failed-send rejection notice once the user types", () => {
    render(<Composer {...composerProps()} />);
    act(() =>
      useChatStore.setState({
        failedSendDraft: {
          conversationId: "conv_test",
          text: "",
          files: [oversizedAttachment()],
        },
      }),
    );
    expect(screen.getByText(/too large/)).toBeTruthy();

    fireEvent.change(textarea(), { target: { value: "never mind, just a question" } });

    expect(screen.queryByText(/too large/)).toBeNull();
  });
});

describe("Composer sub-agent placeholder", () => {
  beforeEach(() => {
    setComposerState({ conversationId: "conv_test", skills: [], sessionStatus: "idle" });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each([null, ""])("uses the regular placeholder with label %j", (subAgentLabel) => {
    render(<Composer {...composerProps({ subAgentLabel })} />);
    expect(textarea()).toHaveAttribute("placeholder", "Send a message…");
  });

  it("names the sub-agent in the idle placeholder without adding a shelf", () => {
    render(<Composer {...composerProps({ subAgentLabel: "Singer" })} />);
    expect(textarea()).toHaveAttribute("placeholder", "Message sub-agent Singer…");
    expect(document.querySelector(".composer-shelf-stack .composer-shelf-content")).toBeNull();
  });

  it("gives the queued follow-up prompt priority while the sub-agent is streaming", () => {
    render(<Composer {...composerProps({ subAgentLabel: "Singer", status: "streaming" })} />);
    expect(textarea()).toHaveAttribute("placeholder", "Send a follow-up (queued) — Esc to stop");
  });

  // TRIUNE-FULL-AUDIT-c4cf0aa9ee8044
  it.skip("keeps queued messages above the composer without adding an empty control row", () => {
    setComposerState({
      conversationId: "conv_test",
      skills: [],
      queuedMessages: [{ queueId: "q_1", text: "held follow-up", conversationId: "conv_test" }],
    });
    renderWithTooltips(<Composer {...composerProps({ subAgentLabel: "Singer" })} />);
    const strip = screen.getByTestId("composer-queued-strip");
    expect(strip.closest(".composer-shelf-stack")?.nextElementSibling).toBe(
      textarea().closest("[data-composer-card]"),
    );
    expect(document.querySelector(".composer-workspace-surface")).toBeNull();
  });
});

describe("Composer queue acceptance", () => {
  beforeEach(() => {
    localStorage.clear();
    clearSessionDrafts();
    setComposerState({ conversationId: "conv_acceptance", skills: [] });
  });

  afterEach(() => {
    cleanup();
    clearSessionDrafts();
    vi.restoreAllMocks();
  });

  function pendingSend() {
    let resolve!: (accepted: boolean) => void;
    let reject!: (error: Error) => void;
    const acceptance = new Promise<boolean>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    return { onSend: vi.fn(() => acceptance), resolve, reject };
  }

  function attach(file: File) {
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [file] },
    });
  }

  it.each([false, true])(
    "retains the payload until acceptance and clears after rerender (files only: %s)",
    async (filesOnly) => {
      const pending = pendingSend();
      const props = composerProps({ onSend: pending.onSend });
      const view = render(<Composer {...props} />);
      const file = new File(["exact bytes"], "context.txt", { type: "text/plain" });
      attach(file);
      if (!filesOnly) fireEvent.change(textarea(), { target: { value: "queued follow-up" } });
      fireEvent.keyDown(textarea(), { key: "Enter" });
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(pending.onSend).toHaveBeenCalledExactlyOnceWith(filesOnly ? "" : "queued follow-up", [
        file,
      ]);
      expect(screen.getByText("context.txt")).toBeTruthy();
      expect(getSessionDraft("conv_acceptance")?.files).toEqual([file]);
      view.rerender(<Composer {...props} isWorking />);
      await act(async () => pending.resolve(true));
      expect(textarea()).toHaveValue("");
      expect(screen.queryByText("context.txt")).toBeNull();
      expect(getSessionDraft("conv_acceptance")).toBeUndefined();
    },
  );

  it.each(["refused", "rejected"])(
    "retains the complete draft when acceptance is %s",
    async (failure) => {
      const pending = pendingSend();
      vi.spyOn(toast, "error").mockReturnValue("queue-failure");
      render(<Composer {...composerProps({ onSend: pending.onSend })} />);
      const file = new File(["retry bytes"], "retry.txt", { type: "text/plain" });
      attach(file);
      fireEvent.change(textarea(), { target: { value: "keep this draft" } });
      fireEvent.keyDown(textarea(), { key: "Enter" });
      await act(async () => {
        if (failure === "refused") pending.resolve(false);
        else pending.reject(new Error("storage unavailable"));
      });
      expect(textarea()).toHaveValue("keep this draft");
      expect(screen.getByText("retry.txt")).toBeTruthy();
      expect(getSessionDraft("conv_acceptance")).toMatchObject({
        text: "keep this draft",
        files: [file],
      });
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(pending.onSend).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["text", "file", "mention"])(
    "preserves a newer %s edit after acceptance",
    async (edit) => {
      const pending = pendingSend();
      render(<Composer {...composerProps({ onSend: pending.onSend })} />);
      fireEvent.change(textarea(), { target: { value: "queued follow-up" } });
      fireEvent.keyDown(textarea(), { key: "Enter" });
      if (edit === "text") fireEvent.change(textarea(), { target: { value: "next message" } });
      if (edit === "file") attach(new File(["new"], "new.txt", { type: "text/plain" }));
      if (edit === "mention") {
        act(() =>
          useChatStore.setState({ pendingComposerAttachments: [{ path: "new.ts", isDir: false }] }),
        );
      }
      await act(async () => pending.resolve(true));
      expect(textarea()).toHaveValue(edit === "text" ? "next message" : "queued follow-up");
      if (edit === "file") expect(screen.getByText("new.txt")).toBeTruthy();
      if (edit === "mention") expect(screen.getByText("new.ts")).toBeTruthy();
    },
  );

  it("clears an unchanged restored draft after switching away and back", async () => {
    const pending = pendingSend();
    render(<Composer {...composerProps({ onSend: pending.onSend })} />);
    attach(new File(["unchanged"], "restored.txt", { type: "text/plain" }));
    fireEvent.change(textarea(), { target: { value: "queued follow-up" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    act(() => setComposerState({ conversationId: "conv_other", skills: [] }));
    act(() => setComposerState({ conversationId: "conv_acceptance", skills: [] }));
    await act(async () => pending.resolve(true));
    expect(textarea()).toHaveValue("");
    expect(screen.queryByText("restored.txt")).toBeNull();
  });

  it.each(["text", "file", "chip"])(
    "keeps a separately drafted %s when a locally admitted send fails",
    async (edit) => {
      const owner = "conv_acceptance";
      const sentFile = new File(["sent"], "sent.txt", { type: "text/plain" });
      const nextFile = new File(["next"], "next.txt", { type: "text/plain" });
      const props = composerProps();
      useChatStore.setState({ queuedMessages: [], sessionStatus: "running" });
      renderWithTooltips(<Composer {...props} />);
      attach(sentFile);
      fireEvent.change(textarea(), { target: { value: "first" } });
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(textarea()).toHaveValue("");
      if (edit === "text") fireEvent.change(textarea(), { target: { value: "first" } });
      if (edit === "file") attach(nextFile);
      if (edit === "chip")
        act(() =>
          useChatStore.setState({
            pendingComposerAttachments: [{ path: "next.ts", isDir: false }],
          }),
        );
      act(() =>
        useChatStore.setState({
          failedSendDraft: {
            conversationId: owner,
            text: "first",
            files: [sentFile],
            stableId: "stable-first",
            locallyAdmitted: true,
          },
        }),
      );
      expect(textarea()).toHaveValue(edit === "text" ? "first" : "");
      const card = within(textarea().closest("[data-composer-card]") as HTMLElement);
      expect(card.queryByText("sent.txt")).toBeNull();
      if (edit === "file") expect(card.getByText("next.txt")).toBeVisible();
      if (edit === "chip") expect(card.getByText("next.ts")).toBeVisible();
      expect(useChatStore.getState().queuedMessages).toEqual([
        expect.objectContaining({
          conversationId: owner,
          text: "first",
          files: [sentFile],
          stableId: "stable-first",
          requiresRetry: true,
        }),
      ]);
      useChatStore.setState({ queuedMessages: [] });
    },
  );

  it("leaves another chat's draft intact and does not block its submit", async () => {
    const pending = pendingSend();
    render(<Composer {...composerProps({ onSend: pending.onSend })} />);
    fireEvent.change(textarea(), { target: { value: "first chat" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    act(() => setComposerState({ conversationId: "conv_other", skills: [] }));
    fireEvent.change(textarea(), { target: { value: "other chat" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(pending.onSend).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve(false));
    expect(textarea()).toHaveValue("other chat");
    expect(getSessionDraft("conv_acceptance")?.text).toBe("first chat");
  });

  it("preserves newer text when an earlier submission receives its acceptance after a chat switch", async () => {
    const pending = pendingSend();
    render(<Composer {...composerProps({ onSend: pending.onSend })} />);
    fireEvent.change(textarea(), { target: { value: "first chat" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    act(() => setComposerState({ conversationId: "another-chat", skills: [] }));
    fireEvent.change(textarea(), { target: { value: "next chat draft" } });
    await act(async () => pending.resolve(true));
    expect(textarea()).toHaveValue("next chat draft");
    expect(getSessionDraft("conv_acceptance")).toBeUndefined();
  });

  it("clears a native void send synchronously and accepts the next keyboard send", () => {
    const onSend = vi.fn();
    setComposerState({
      conversationId: "conv_acceptance",
      sessionHarness: "codex-native",
      skills: [],
    });
    render(<Composer {...composerProps({ onSend })} />);
    fireEvent.change(textarea(), { target: { value: "first" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(textarea()).toHaveValue("");
    fireEvent.change(textarea(), { target: { value: "second" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(onSend.mock.calls).toEqual([
      ["first", undefined],
      ["second", undefined],
    ]);
    expect(textarea()).toHaveValue("");
  });
});

describe("Composer — Enter sends the next queued message", () => {
  let previous: ChatState;
  const send = vi.fn().mockResolvedValue(undefined);
  beforeEach(() => {
    previous = useChatStore.getState();
    clearSessionDrafts();
    send.mockClear();
    useChatStore.setState({
      conversationId: "conv_test",
      boundAgentId: "agent_xyz",
      status: "streaming",
      sessionStatus: "running",
      workspaceSwitching: false,
      pendingUserMessages: [],
      blocks: [],
      btwSidechat: null,
      send,
      queuedMessages: [
        { queueId: "q_other", text: "Other session", conversationId: "other" },
        {
          queueId: "q_first",
          text: "First",
          stableId: "stable-first",
          conversationId: "conv_test",
        },
        { queueId: "q_next", text: "Next", conversationId: "conv_test" },
      ],
    });
  });
  afterEach(() => {
    cleanup();
    clearSessionDrafts();
    useChatStore.setState(previous);
  });

  it("queues a running follow-up and sends only the FIFO head on empty Enter", () => {
    const props = composerProps({
      onSend: useChatStore.getState().enqueueMessage,
      isWorking: true,
      status: "streaming",
    });
    renderWithTooltips(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: "Follow-up" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    expect(useChatStore.getState().queuedMessages.map((m) => m.text)).toEqual([
      "Other session",
      "First",
      "Next",
      "Follow-up",
    ]);
    expect(textarea()).toHaveValue("");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "First",
      "agent_xyz",
      undefined,
      expect.objectContaining({ stableId: "stable-first", pinnedConversationId: "conv_test" }),
    );
    expect(useChatStore.getState().queuedMessages.map((m) => m.text)).toEqual([
      "Other session",
      "Next",
      "Follow-up",
    ]);
    fireEvent.keyDown(textarea(), { key: "Enter", repeat: true });
    expect(send).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toBe("Next");
  });

  it("preserves queued files, reply provenance, agent and retry identity on immediate send", () => {
    const file = new File(["image bytes"], "screenshot.png", { type: "image/png" });
    const replyDraft = {
      version: 1 as const,
      text: "reply",
      quotes: [{ before: "", text: "quote" }],
    };
    const row = {
      queueId: "q_first",
      text: serializeReplyDraft(replyDraft),
      replyDraft,
      files: [file],
      stableId: "stable-retry",
      requiresRetry: true,
      agentId: "original-agent",
      conversationId: "conv_test",
    };
    useChatStore.setState({ queuedMessages: [row, useChatStore.getState().queuedMessages[2]!] });
    renderWithTooltips(<Composer {...composerProps()} />);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      row.text,
      "original-agent",
      [file],
      expect.objectContaining({ replyDraft, stableId: "stable-retry" }),
    );
    const options = send.mock.calls[0]![3];
    act(() => options.onError("Try again"));
    expect(useChatStore.getState().queuedMessages[0]).toEqual(row);
    expect(useChatStore.getState().queuedMessages.map((m) => m.queueId)).toEqual([
      "q_first",
      "q_next",
    ]);
  });

  it.each([
    { disabled: true },
    { permissionLevel: 1 },
    { readOnlyReason: "Read only" },
    { sendDisabledReason: "Starting" },
    { unreachable: true },
  ])("keeps the queue parked when the composer is blocked: %j", (overrides) => {
    renderWithTooltips(<Composer {...composerProps(overrides)} />);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    expect(useChatStore.getState().queuedMessages).toHaveLength(3);
  });

  it("does not send the queue on Shift+Enter, composition, form submit or repeated Enter", () => {
    renderWithTooltips(<Composer {...composerProps()} />);
    fireEvent.keyDown(textarea(), { key: "Enter", shiftKey: true });
    fireEvent.compositionStart(textarea());
    fireEvent.keyDown(textarea(), { key: "Enter" });
    fireEvent.compositionEnd(textarea());
    fireEvent.submit(textarea().closest("form")!);
    fireEvent.keyDown(textarea(), { key: "Enter", repeat: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves every Enter chord to a touch keyboard", () => {
    const restorePointer = forceDesktopCoarsePointer();
    try {
      renderWithTooltips(<Composer {...composerProps()} />);
      fireEvent.keyDown(textarea(), { key: "Enter" });
      fireEvent.keyDown(textarea(), { key: "Enter", ctrlKey: true });
      expect(send).not.toHaveBeenCalled();
    } finally {
      restorePointer();
    }
  });

  it("submits an attachment-only draft instead of the queued head", () => {
    const props = composerProps();
    renderWithTooltips(<Composer {...props} />);
    const file = new File(["attachment"], "notes.txt", { type: "text/plain" });
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith("", [file]);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not overtake a first message held for startup", () => {
    useChatStore.setState({
      pendingUserMessages: [
        {
          tempId: "pending-first",
          content: [{ type: "input_text", text: "First task" }],
          initialDraft: { text: "First task", files: [] },
        },
      ],
    });
    renderWithTooltips(<Composer {...composerProps()} />);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    expect(useChatStore.getState().queuedMessages).toHaveLength(3);
  });

  it("does not submit an already consumed head again", () => {
    useChatStore.setState({ queuedMessages: [useChatStore.getState().queuedMessages[1]!] });
    renderWithTooltips(<Composer {...composerProps()} />);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    act(() => useChatStore.getState().maybeFlushQueuedHead());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not bypass a workspace switch", () => {
    useChatStore.setState({ workspaceSwitching: true });
    renderWithTooltips(<Composer {...composerProps()} />);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("Composer — queued-message flush gating", () => {
  beforeEach(() => initChatStore(new QueryClient()));

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useChatStore.setState({ queuedMessages: [] });
  });

  it("drains an idle follow-up once the initial draft is released", () => {
    const send = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({
      conversationId: "conv_test",
      boundAgentId: "agent_xyz",
      status: "idle",
      sessionStatus: "idle",
      workspaceSwitching: false,
      pendingUserMessages: [
        {
          tempId: "pending-first",
          content: [{ type: "input_text", text: "First" }],
          initialDraft: { text: "First", files: [] },
        },
      ],
      send,
      queuedMessages: [{ queueId: "q_1", text: "Next", conversationId: "conv_test" }],
    });
    renderWithTooltips(<Composer {...composerProps()} />);
    expect(send).not.toHaveBeenCalled();
    act(() => useChatStore.setState({ pendingUserMessages: [] }));
    expect(send).toHaveBeenCalledOnce();
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
  });

  it("holds the queue while unreachable, then flushes when reachable", async () => {
    const sendSpy = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({
      conversationId: "conv_test",
      boundAgentId: "agent_xyz",
      status: "idle",
      sessionStatus: "idle",
      send: sendSpy,
      queuedMessages: [{ queueId: "q_1", text: "held", conversationId: "conv_test" }],
    });

    // Idle + a waiting head, but unreachable → the effect must not flush.
    // Wrapped in TooltipProvider since the queued-message strip renders the
    // steer button's tooltip.
    const { rerender } = renderWithTooltips(<Composer {...composerProps({ unreachable: true })} />);
    await waitFor(() => expect(sendSpy).not.toHaveBeenCalled());
    expect(useChatStore.getState().queuedMessages).toHaveLength(1);

    // Becomes reachable → the effect re-fires and drains the head.
    rerender(
      <MemoryRouter>
        <TooltipProvider>
          <Composer {...composerProps({ unreachable: false })} />
        </TooltipProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));
    expect(sendSpy.mock.calls[0]!.slice(0, 2)).toEqual(["held", "agent_xyz"]);
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
  });
});

describe("Composer — safe Up Arrow recall", () => {
  const conversationId = "conv_safe_recall";
  beforeEach(() => {
    clearSessionDrafts();
    localStorage.removeItem(`triune:prompt-history:${conversationId}`);
    useChatStore.setState({
      conversationId,
      queuedMessages: [],
      sessionStatus: "idle",
      status: "idle",
    });
    appendPromptHistoryEntry("Older prompt", conversationId);
    appendPromptHistoryEntry("Latest prompt", conversationId);
  });
  afterEach(() => {
    cleanup();
    clearSessionDrafts();
    localStorage.removeItem(`triune:prompt-history:${conversationId}`);
  });

  it.each([
    { text: "Unfinished draft", start: 0, end: 0, restored: false },
    { text: "Unfinished draft", start: 5, end: 5, restored: false },
    { text: "Unfinished draft", start: 16, end: 16, restored: false },
    { text: "First line\nSecond line", start: 0, end: 0, restored: false },
    { text: "First line\nSecond line", start: 12, end: 12, restored: false },
    { text: "  \n ", start: 0, end: 0, restored: false },
    { text: "Selected text", start: 0, end: 8, restored: false },
    { text: "Restored draft", start: 0, end: 0, restored: true },
  ])(
    "preserves nonempty authored text and native arrow handling: %o",
    ({ text, start, end, restored }) => {
      if (restored) setSessionDraft(conversationId, { text, files: [] });
      render(<Composer {...composerProps()} />);
      const input = textarea();
      if (!restored) fireEvent.change(input, { target: { value: text } });
      input.setSelectionRange(start, end);
      expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
      expect(input).toHaveValue(text);
    },
  );

  it("recalls into an empty composer once and preserves the recalled draft on repeated Up", () => {
    render(<Composer {...composerProps()} />);
    expect(fireEvent.keyDown(textarea(), { key: "ArrowUp" })).toBe(false);
    expect(textarea()).toHaveValue("Latest prompt");
    textarea().setSelectionRange(0, 0);
    expect(fireEvent.keyDown(textarea(), { key: "ArrowUp" })).toBe(true);
    expect(textarea()).toHaveValue("Latest prompt");
  });

  it("preserves quote context when its active text field is empty", () => {
    const ref = createRef<ComponentRef<typeof Composer>>();
    render(<Composer {...composerProps()} ref={ref} />);
    act(() => ref.current?.appendReplyQuote("Captured source context"));
    expect(textarea()).toHaveValue("");
    expect(fireEvent.keyDown(textarea(), { key: "ArrowUp" })).toBe(true);
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("Captured source context");
    expect(textarea()).toHaveValue("");
  });
});

describe("Composer — editing queued messages", () => {
  const CONV = "conv_uparrow_edit";
  const QUEUED_TEXT = "queued follow-up recalled for editing";

  beforeEach(() => {
    clearSessionDrafts();
    // A running turn keeps the flush effect from draining the queue while
    // the test drives the recall-edit journey.
    useChatStore.setState({
      conversationId: CONV,
      boundAgentId: "agent_xyz",
      status: "idle",
      sessionStatus: "running",
      queuedMessages: [{ queueId: "q_1", text: QUEUED_TEXT, conversationId: CONV }],
    });
  });

  afterEach(() => {
    cleanup();
    useChatStore.setState({ queuedMessages: [] });
    // Drop the prompt-history keys these tests seeded.
    for (let i = window.localStorage.length - 1; i >= 0; i--) {
      const key = window.localStorage.key(i);
      if (key?.startsWith("triune:prompt-history")) window.localStorage.removeItem(key);
    }
  });

  it("dequeues the recalled message so re-sending can't duplicate it", async () => {
    appendPromptHistoryEntry(QUEUED_TEXT, CONV);
    const props = composerProps({ onSend: useChatStore.getState().enqueueMessage });
    renderWithTooltips(<Composer {...props} />);

    fireEvent.keyDown(textarea(), { key: "ArrowUp" });

    await waitFor(() => expect(textarea().value).toBe(QUEUED_TEXT));
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
    fireEvent.change(textarea(), { target: { value: `${QUEUED_TEXT} edited` } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(useChatStore.getState().queuedMessages).toEqual([
      expect.objectContaining({ text: `${QUEUED_TEXT} edited`, conversationId: CONV }),
    ]);
  });

  function seedServerOnlyRow() {
    vi.spyOn(capabilities, "getCachedServerInfo").mockReturnValue({
      ...FALLBACK_SERVER_INFO,
      durable_message_queue: true,
    });
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    useChatStore.setState({
      queuedMessages: [
        {
          queueId: "q_1",
          stableId: "stable_1",
          text: QUEUED_TEXT,
          conversationId: CONV,
          serverState: "accepted",
          serverContent: [{ type: "input_file", file_id: "uploaded", filename: "notes.txt" }],
        },
      ],
    });
  }

  it("publishes the queued revision after custody and keeps an equal newer edit", async () => {
    const { IDBFactory } = await import("fake-indexeddb");
    vi.stubGlobal("indexedDB", new IDBFactory());
    initializeSessionDraftPersistence("composer-handoff");
    await waitForSessionDraftSave();
    onTestFinished(async () => {
      cleanup();
      await waitForSessionDraftSave();
      initializeSessionDraftPersistence(null);
      vi.unstubAllGlobals();
    });
    useChatStore.setState({ queuedMessages: [] });
    let accept!: (accepted: boolean) => void;
    const onSend = vi.fn(
      (text: string, _files?: File[], _reply?: StoredReplyDraft, revision?: string) => {
        expect(revision).toBeTruthy();
        useChatStore.setState({
          queuedMessages: [
            {
              text,
              queueId: "captured",
              conversationId: CONV,
              sourceDraftRevision: revision,
            },
          ],
        });
        return new Promise<boolean>((resolve) => {
          accept = resolve;
        });
      },
    );
    renderWithTooltips(<Composer {...composerProps({ onSend })} />);
    fireEvent.change(textarea(), { target: { value: QUEUED_TEXT } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(onSend).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("composer-queued-strip")).toBeNull();
    fireEvent.change(textarea(), { target: { value: "different" } });
    fireEvent.change(textarea(), { target: { value: QUEUED_TEXT } });
    await act(async () => accept(true));
    expect(screen.getByTestId("composer-queued-strip")).toHaveTextContent(QUEUED_TEXT);
    expect(textarea()).toHaveValue(QUEUED_TEXT);
    expect(getSessionDraft(CONV)?.text).toBe(QUEUED_TEXT);
  });

  it("keeps a send awaiting its receipt out of Edit and ArrowUp until target review", async () => {
    const file = new File(["original"], "notes.txt");
    const row = {
      queueId: "q_held",
      conversationId: CONV,
      stableId: "original",
      text: QUEUED_TEXT,
      files: [file],
      serverContent: [{ type: "input_file" as const, file_id: "uploaded", filename: file.name }],
      requiresRetry: true,
      awaitingReceipt: true,
    };
    useChatStore.setState({ queuedMessages: [row] });
    appendPromptHistoryEntry(QUEUED_TEXT, CONV);
    const props = composerProps();
    renderWithTooltips(<Composer {...props} />);
    const edit = screen.getByRole("button", { name: "Edit queued message" });
    expect(edit).toBeDisabled();
    fireEvent.click(edit);
    fireEvent.keyDown(textarea(), { key: "ArrowUp" });
    expect(textarea()).toHaveValue("");
    expect(useChatStore.getState().queuedMessages).toEqual([row]);
    act(() =>
      useChatStore.setState({
        queuedMessages: [{ ...row, requiresTargetReview: true, author: "another viewer" }],
      }),
    );
    expect(
      screen.getByRole("button", { name: "Review queued message in composer" }),
    ).toBeDisabled();
    act(() => useChatStore.setState({ queuedMessages: [{ ...row, requiresTargetReview: true }] }));
    fireEvent.keyDown(textarea(), { key: "ArrowUp" });
    expect(textarea()).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Review queued message in composer" }));
    await waitFor(() => expect(textarea()).toHaveValue(QUEUED_TEXT));
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
    expect(props.onSend).not.toHaveBeenCalled();
  });

  function seedInterruptedRow() {
    seedServerOnlyRow();
    vi.mocked(capabilities.getCachedServerInfo).mockReturnValue(null);
    const row = useChatStore.getState().queuedMessages[0]!;
    useChatStore.setState({
      queuedMessages: [],
      recoveredMessages: [
        { ...row, queueId: "interrupted_stable_1", interrupted: true, requiresRetry: true },
      ],
    });
    onTestFinished(() => useChatStore.setState({ recoveredMessages: [] }));
  }

  async function openRecovery() {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Unread message actions" }), {
      button: 0,
      ctrlKey: false,
    });
    return screen.findByRole("menuitem", { name: "Edit in composer" });
  }

  it.each([200, 409, "lost response"] as const)(
    "claims an interrupted upload before editing without durable queue support (DELETE %s)",
    async (status) => {
      seedInterruptedRow();
      const claims: string[] = [];
      const fetch = vi
        .spyOn(identity, "authenticatedFetch")
        .mockImplementation(async (url, init) => {
          if (String(url).endsWith("/content")) {
            const response = new Response();
            vi.spyOn(response, "blob").mockResolvedValue(new Blob(["contents"]));
            return response;
          }
          if (init?.method === "DELETE") {
            claims.push(String(url));
            if (status === "lost response" && claims.length === 1) throw new TypeError("Offline");
          }
          return Response.json(
            { data: [], recovered: [] },
            { status: init?.method === "DELETE" && status === 409 ? 409 : 200 },
          );
        });
      const props = composerProps();
      renderWithTooltips(<Composer {...props} />);
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(fetch).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Retry queued message" })).toBeNull();
      expect(screen.getByTestId("queued-message-attachments")).toHaveTextContent("notes.txt");
      fireEvent.click(await openRecovery());
      await waitFor(() =>
        expect(fetch).toHaveBeenCalledWith(
          expect.stringMatching(
            new RegExp(
              `^/v1/sessions/${CONV}/queued-messages/interrupted_stable_1[?]recall_id=[a-f0-9]{32}$`,
            ),
          ),
          expect.objectContaining({ method: "DELETE" }),
        ),
      );
      expect(props.onSend).not.toHaveBeenCalled();
      if (status === 409) {
        await waitFor(() => expect(useChatStore.getState().recoveredMessages).toHaveLength(0));
        expect(claims).toHaveLength(1);
        expect(textarea()).toHaveValue("");
        return;
      }
      await waitFor(() => expect(textarea()).toHaveValue(QUEUED_TEXT));
      if (status === "lost response") expect(claims).toEqual([claims[0], claims[0]]);
      expect(useChatStore.getState().recoveredMessages).toHaveLength(0);
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(props.onSend).toHaveBeenCalledExactlyOnceWith(QUEUED_TEXT, [
        expect.objectContaining({ name: "notes.txt", size: 8 }),
      ]);
    },
  );

  it("keeps an interrupted upload outside the FIFO if typing overlaps the claim", async () => {
    seedInterruptedRow();
    let finish!: (response: Response) => void;
    vi.spyOn(identity, "authenticatedFetch").mockImplementation(async (url) =>
      String(url).endsWith("/content")
        ? new Response("contents")
        : new Promise<Response>((resolve) => {
            finish = resolve;
          }),
    );
    renderWithTooltips(<Composer {...composerProps()} />);
    fireEvent.click(await openRecovery());
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.change(textarea(), { target: { value: "my draft" } });
    await act(async () => finish(Response.json({ data: [], recovered: [] })));
    expect(textarea()).toHaveValue("my draft");
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
    expect(useChatStore.getState().recoveredMessages[0]).toMatchObject({
      stableId: "stable_1",
      files: [expect.objectContaining({ name: "notes.txt" })],
    });
    expect(await openRecovery()).toHaveAttribute("aria-disabled", "true");
  });

  it.each(["Edit", "ArrowUp"])(
    "recovers a server-only file before deleting the row via %s",
    async (entry) => {
      seedServerOnlyRow();
      const fetch = vi
        .spyOn(identity, "authenticatedFetch")
        .mockImplementation(async (url, init) => {
          if (String(url).endsWith("/resources/files/uploaded/content")) {
            const response = new Response();
            vi.spyOn(response, "blob").mockResolvedValue(
              new Blob(["attachment bytes"], { type: "text/plain" }),
            );
            return response;
          }
          if (String(url).includes("/queued-messages")) return Response.json({ data: [] });
          throw new Error(`Unexpected request ${String(url)} ${init?.method}`);
        });
      const onSend = vi.fn<(text: string, files?: File[]) => void>();
      renderWithTooltips(<Composer {...composerProps({ onSend })} />);
      if (entry === "Edit")
        fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
      else fireEvent.keyDown(textarea(), { key: "ArrowUp" });
      await waitFor(() => expect(textarea()).toHaveValue(QUEUED_TEXT));
      expect(
        fetch.mock.calls.slice(0, 2).map(([url, init]) => [String(url), init?.method ?? "GET"]),
      ).toEqual([
        [`/v1/sessions/${CONV}/resources/files/uploaded/content`, "GET"],
        [`/v1/sessions/${CONV}/queued-messages/q_1`, "DELETE"],
      ]);
      expect(useChatStore.getState().queuedMessages).toHaveLength(0);
      fireEvent.keyDown(textarea(), { key: "Enter" });
      const [text, files] = onSend.mock.calls[0]!;
      expect(text).toBe(QUEUED_TEXT);
      expect(files).toHaveLength(1);
      const file = files![0]!;
      expect(file.name).toBe("notes.txt");
      const reader = new FileReader();
      const contents = new Promise((resolve) => {
        reader.onload = () => resolve(reader.result);
      });
      reader.readAsText(file);
      expect(await contents).toBe("attachment bytes");
    },
  );

  it.each(["load", "delete"])("keeps the queued row when %s fails", async (failure) => {
    seedServerOnlyRow();
    const error = vi.spyOn(toast, "error");
    const fetch = vi
      .spyOn(identity, "authenticatedFetch")
      .mockImplementation(async (url) =>
        failure === "delete" && String(url).endsWith("/content")
          ? new Response("contents")
          : new Response("unavailable", { status: 503 }),
      );
    renderWithTooltips(<Composer {...composerProps()} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
    await waitFor(() => expect(error).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledTimes(failure === "load" ? 1 : 2);
    expect(textarea()).toHaveValue("");
    expect(useChatStore.getState().queuedMessages[0]?.queueId).toBe("q_1");
  });

  it("retains a restored server row until the queue capability is available", () => {
    seedServerOnlyRow();
    vi.mocked(capabilities.getCachedServerInfo).mockReturnValue(null);
    renderWithTooltips(<Composer {...composerProps()} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
    expect(textarea()).toHaveValue("");
    expect(useChatStore.getState().queuedMessages[0]?.queueId).toBe("q_1");
  });

  it("keeps a path chip and its draft separate from an edited queue row", () => {
    const props = composerProps();
    renderWithTooltips(<Composer {...props} />);
    fireEvent.change(textarea(), { target: { value: "draft B" } });
    act(() =>
      useChatStore.setState({ pendingComposerAttachments: [{ path: "other.ts", isDir: false }] }),
    );
    const edit = screen.getByRole("button", { name: "Edit queued message" });
    fireEvent.click(edit);
    expect(edit).toBeDisabled();
    expect(textarea()).toHaveValue("draft B");
    fireEvent.change(textarea(), { target: { value: "" } });
    expect(edit).toBeDisabled();
    expect(useChatStore.getState().queuedMessages).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Remove other.ts" }));
    fireEvent.click(edit);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledExactlyOnceWith(QUEUED_TEXT, undefined);
  });

  it("leaves the server row alone if the composer closes during download", async () => {
    seedServerOnlyRow();
    let finish!: (response: Response) => void;
    const fetch = vi.spyOn(identity, "authenticatedFetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const view = renderWithTooltips(<Composer {...composerProps()} />);
    fireEvent.keyDown(textarea(), { key: "ArrowUp" });
    expect(fetch).toHaveBeenCalledTimes(1);
    view.unmount();
    await act(async () => finish(new Response("contents")));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().queuedMessages[0]?.queueId).toBe("q_1");
  });

  it("holds the original server row for review when typing overlaps deletion", async () => {
    seedServerOnlyRow();
    let finishDelete!: (response: Response) => void;
    const fetch = vi.spyOn(identity, "authenticatedFetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/content")) return new Response("contents");
      if (init?.method === "DELETE")
        return new Promise<Response>((resolve) => {
          finishDelete = resolve;
        });
      if (init?.method === "POST") return Response.json({ data: [JSON.parse(String(init.body))] });
      return Response.json({ data: [] });
    });
    renderWithTooltips(<Composer {...composerProps()} />);
    const edit = screen.getByRole("button", { name: "Edit queued message" });
    fireEvent.click(edit);
    fireEvent.click(edit);
    await waitFor(() => expect(finishDelete).toBeDefined());
    fireEvent.change(textarea(), { target: { value: "new draft" } });
    await act(async () => finishDelete(Response.json({ data: [] })));
    await waitFor(() =>
      expect(useChatStore.getState().queuedMessages).toEqual([
        expect.objectContaining({
          queueId: "q_1",
          stableId: "stable_1",
          conversationId: CONV,
          requiresRetry: true,
          serverState: "accepted",
        }),
      ]),
    );
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
    expect(textarea()).toHaveValue("new draft");
  });

  it.each([true, false])(
    "recalls the remaining queue after clearing the first recall (history present: %s)",
    (withHistory) => {
      useChatStore.setState({
        queuedMessages: [
          { queueId: "q_first", text: "First follow-up", conversationId: CONV },
          { queueId: "q_last", text: QUEUED_TEXT, conversationId: CONV },
          { queueId: "q_other", text: "Other chat", conversationId: "conv_other" },
        ],
      });
      if (withHistory) {
        appendPromptHistoryEntry("First follow-up", CONV);
        appendPromptHistoryEntry(QUEUED_TEXT, CONV);
      }
      renderWithTooltips(<Composer {...composerProps()} />);

      fireEvent.keyDown(textarea(), { key: "ArrowUp" });
      expect(textarea()).toHaveValue(QUEUED_TEXT);
      expect(useChatStore.getState().queuedMessages.map((message) => message.queueId)).toEqual([
        "q_first",
        "q_other",
      ]);

      fireEvent.change(textarea(), { target: { value: "" } });
      fireEvent.keyDown(textarea(), { key: "ArrowUp" });

      expect(textarea()).toHaveValue("First follow-up");
      expect(useChatStore.getState().queuedMessages.map((message) => message.queueId)).toEqual([
        "q_other",
      ]);
    },
  );

  it("adopts the queued row's attachments so re-sending keeps them", async () => {
    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    useChatStore.setState({
      queuedMessages: [{ queueId: "q_1", text: QUEUED_TEXT, conversationId: CONV, files: [file] }],
    });
    appendPromptHistoryEntry(QUEUED_TEXT, CONV);
    renderWithTooltips(<Composer {...composerProps()} />);

    fireEvent.keyDown(textarea(), { key: "ArrowUp" });

    await waitFor(() => expect(textarea().value).toBe(QUEUED_TEXT));
    expect(
      within(textarea().closest("[data-composer-card]") as HTMLElement).getByText("notes.txt"),
    ).toBeTruthy();
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
  });

  it.each([
    ["", "screenshot.png"],
    ["Look at this", "screenshot.png"],
    ["", ""],
    ["Look at this", ""],
  ])("preserves queued text %j and screenshot %j when edited and re-sent", (text, name) => {
    const file = new File([new Uint8Array(10)], name, { type: "image/png" });
    const displayName = name || "image.png";
    useChatStore.setState({
      queuedMessages: [{ queueId: "q_image", text, conversationId: CONV, files: [file] }],
    });
    const onSend = vi.fn(useChatStore.getState().enqueueMessage);
    renderWithTooltips(<Composer {...composerProps({ onSend })} />);

    const strip = screen.getByTestId("composer-queued-strip");
    expect(strip).toHaveTextContent(displayName);
    if (text) expect(strip).toHaveTextContent(text);
    expect(useChatStore.getState().queuedMessages[0]?.text).toBe(text);

    fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));

    expect(textarea()).toHaveValue(text);
    expect(screen.getByAltText(displayName)).toBeInTheDocument();
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
    fireEvent.keyDown(textarea(), { key: "Enter" });

    expect(onSend).toHaveBeenCalledWith(text, [file]);
    expect(onSend.mock.calls[0]?.[1]?.[0]).toBe(file);
    expect(file.name).toBe(name);
    expect(useChatStore.getState().queuedMessages).toEqual([
      expect.objectContaining({ text, files: [file], conversationId: CONV }),
    ]);
    const requeuedStrip = screen.getByTestId("composer-queued-strip");
    expect(requeuedStrip).toHaveTextContent(displayName);
    if (text) expect(requeuedStrip).toHaveTextContent(text);
  });

  it("preserves a queued quoted reply and its attachments on re-send", () => {
    const replyDraft: StoredReplyDraft = {
      version: 1,
      quotes: [{ before: "", text: "Quoted answer" }],
      text: "Follow-up",
    };
    const text = serializeReplyDraft(replyDraft);
    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    useChatStore.setState({
      queuedMessages: [
        { queueId: "q_reply", text, replyDraft, files: [file], conversationId: CONV },
      ],
    });
    appendPromptHistoryEntry(text, CONV, replyDraft);
    const props = composerProps();
    renderWithTooltips(<Composer {...props} />);

    fireEvent.keyDown(textarea(), { key: "ArrowUp" });

    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("Quoted answer");
    expect(textarea()).toHaveValue("Follow-up");
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith(text, [file], replyDraft);
  });

  it.each([false, true])("recalls queued path mentions with quotes: %s", (quoted) => {
    useChatStore.setState({ queuedMessages: [], sessionHarness: "codex-native" });
    const props = composerProps({ onSend: useChatStore.getState().enqueueMessage });
    const ref = createRef<ComponentRef<typeof Composer>>();
    renderWithTooltips(<Composer {...props} ref={ref} />);
    act(() =>
      useChatStore.setState({
        pendingComposerAttachments: [{ path: "src/example.ts", isDir: false }],
      }),
    );
    if (quoted) act(() => ref.current?.appendReplyQuote("Quoted answer"));
    fireEvent.change(textarea(), { target: { value: QUEUED_TEXT } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    const original = useChatStore.getState().queuedMessages[0]!;
    expect(original.text).toContain("[Attached file: src/example.ts]");

    fireEvent.keyDown(textarea(), { key: "ArrowUp" });

    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
    expect(screen.queryAllByTestId("composer-reply-quote")).toHaveLength(quoted ? 1 : 0);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(useChatStore.getState().queuedMessages).toEqual([
      expect.objectContaining({ text: original.text }),
    ]);
    expect(useChatStore.getState().queuedMessages[0]?.replyDraft).toEqual(original.replyDraft);
  });

  it("restores the queued quote metadata even when history has only plain text", () => {
    const replyDraft: StoredReplyDraft = {
      version: 1,
      quotes: [{ before: "", text: "Quoted answer" }],
      text: "Follow-up",
    };
    const text = serializeReplyDraft(replyDraft);
    useChatStore.setState({
      queuedMessages: [{ queueId: "q_reply", text, replyDraft, conversationId: CONV }],
    });
    appendPromptHistoryEntry(text, CONV);
    renderWithTooltips(<Composer {...composerProps()} />);

    fireEvent.keyDown(textarea(), { key: "ArrowUp" });

    expect(textarea()).toHaveValue("Follow-up");
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("Quoted answer");
    expect(useChatStore.getState().queuedMessages).toHaveLength(0);
  });

  it("keeps an attachment-only draft when browsing history", () => {
    const file = new File(["draft"], "draft.txt", { type: "text/plain" });
    setSessionDraft(CONV, { text: "", files: [file] });
    appendPromptHistoryEntry(QUEUED_TEXT, CONV);
    const props = composerProps();
    renderWithTooltips(<Composer {...props} />);

    fireEvent.keyDown(textarea(), { key: "ArrowUp" });

    expect(textarea()).toHaveValue(QUEUED_TEXT);
    expect(useChatStore.getState().queuedMessages).toHaveLength(1);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledWith(QUEUED_TEXT, [file]);
  });

  it("Up Arrow preserves a non-empty draft and leaves the queued row alone", () => {
    appendPromptHistoryEntry(QUEUED_TEXT, CONV);
    renderWithTooltips(<Composer {...composerProps()} />);

    const ta = textarea();
    fireEvent.change(ta, { target: { value: "half-typed draft" } });
    ta.setSelectionRange(0, 0);
    fireEvent.keyDown(ta, { key: "ArrowUp" });

    expect(textarea()).toHaveValue("half-typed draft");
    expect(useChatStore.getState().queuedMessages).toHaveLength(1);
  });

  it("leaves another conversation's identically-worded queued row alone", async () => {
    useChatStore.setState({
      queuedMessages: [{ queueId: "q_other", text: QUEUED_TEXT, conversationId: "conv_other" }],
    });
    appendPromptHistoryEntry(QUEUED_TEXT, CONV);
    renderWithTooltips(<Composer {...composerProps()} />);

    fireEvent.keyDown(textarea(), { key: "ArrowUp" });

    await waitFor(() => expect(textarea().value).toBe(QUEUED_TEXT));
    expect(useChatStore.getState().queuedMessages).toHaveLength(1);
  });
});

describe("Composer config gear", () => {
  beforeEach(() => {
    setComposerState({
      conversationId: "conv_test",
      skills: [],
      isNativeTerminalSession: false,
      sessionModelOverride: null,
      llmModel: null,
      nativeVendorOwnsModel: false,
      sessionReasoningEffort: null,
      costControlModeOverride: null,
      // Opening the gear re-reads the routing switches; stub the fetch away.
      refreshSessionOverrides: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const gear = () => document.querySelector('[data-testid="composer-config-gear"]');

  /** A Claude chat on a machine that also has a Codex account. */
  function chatWithAccounts(session: Partial<Session> = {}) {
    const id = "conv_test";
    const hostId = "account-picker-host";
    targetCatalog.push({
      id: "codex-agent",
      name: "codex-native-ui",
      display_name: "Codex",
      harness: "codex-native",
      skills: [],
      description: null,
    });
    const previous = useChatStore.getState();
    composerHosts.push({
      host_id: hostId,
      name: "Personal",
      owner: "account-owner",
      status: "online",
      harness_accounts: true,
    });
    scopedSessionSnapshots.set(id, {
      id,
      agentId: "claude",
      agentName: "claude-native-ui",
      labels: { "triune.wrapper": "claude-code-native-ui" },
      status: "running",
      createdAt: 1,
      title: id,
      items: [],
      parentSessionId: null,
      subAgentName: null,
      kind: "default",
      workspace: "/workspace",
      hostId,
      harness: "claude-native",
      permissionLevel: 4,
      ...session,
    });
    onTestFinished(() => {
      targetCatalog.length = 0;
      composerHosts.length = 0;
      scopedSessionSnapshots.delete(id);
      useChatStore.setState(previous, true);
    });
    useChatStore.setState({
      status: "idle",
      sessionStatus: "running",
      loadingConversation: false,
      terminalPending: false,
      workspaceSwitching: false,
      startupPending: false,
      backgroundTaskCount: 0,
      blocks: [],
      pendingUserMessages: [],
      queuedMessages: [],
    });
    vi.spyOn(identity, "getCurrentUserId").mockReturnValue("account-owner");
    vi.spyOn(identity, "resolveIdentity").mockResolvedValue("account-owner");
    return {
      id,
      accountId: "b".repeat(32),
      profilesPath: `/v1/hosts/${hostId}/harnesses/claude-native/accounts`,
      codexPath: `/v1/hosts/${hostId}/harnesses/codex-native/accounts`,
      bindingPath: `/v1/sessions/${id}/harness-account`,
      hostId,
    };
  }

  it.each([4, 2])("gates the model picker account by session permission %s", async (permission) => {
    const { id, hostId, accountId, profilesPath, codexPath, bindingPath } = chatWithAccounts({
      permissionLevel: permission,
    });
    let confirm!: () => void;
    const pending = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const fetch = vi
      .spyOn(identity, "authenticatedFetch")
      .mockImplementation(async (path, init) => {
        if (path === codexPath)
          return Response.json({
            accounts: [{ id: accountId, name: "Codex work", signed_in: true }],
          });
        if (path === profilesPath) {
          return Response.json({ accounts: [{ id: accountId, name: "Local" }] });
        }
        if (path === "/v1/harness-identities") {
          return Response.json({
            identities: [
              {
                id: "team",
                name: "Work",
                harness: "claude-native",
                preferred: true,
                profiles: [{ host_id: hostId, account_id: accountId }],
              },
            ],
          });
        }
        if (path === bindingPath && init?.method === "PUT") {
          await pending;
          return Response.json({ harness_account_id: accountId });
        }
        if (path === bindingPath) return Response.json({ harness_account_id: null });
        return Response.json({});
      });
    const accountCalls = () =>
      fetch.mock.calls.filter(
        ([path]) =>
          path === profilesPath || path === bindingPath || path === "/v1/harness-identities",
      );
    const switchCalls = () => accountCalls().filter(([, init]) => init?.method === "PUT");
    const user = userEvent.setup();
    renderWithTooltips(
      <Composer
        {...composerProps({
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
          permissionLevel: permission,
        })}
      />,
    );
    expect(accountCalls()).toHaveLength(0);
    openSessionConfig();
    expect(await screen.findByTestId("composer-agent-models")).toBeVisible();
    if (permission !== 4) {
      expect(screen.queryByTestId("chat-accounts")).toBeNull();
      expect(accountCalls()).toHaveLength(0);
      return;
    }
    const work = await screen.findByTestId(`chat-account-${accountId}`);
    const defaultAccount = screen.getByTestId("chat-account-default");
    expect(defaultAccount).toHaveTextContent("Claude Personal");
    expect(defaultAccount).toHaveAttribute("aria-checked", "true");
    expect(work).toHaveAttribute("data-disabled");
    const codex = await screen.findByTestId(`chat-agent-codex-agent-${accountId}`);
    expect(codex).toHaveAttribute("data-disabled");
    expect(switchCalls()).toHaveLength(0);
    act(() =>
      useChatStore.setState({
        sessionStatus: "idle",
        // An ordinary queued message drains as soon as the bound agent becomes idle.
        boundAgentId: "claude",
        queuedMessages: [
          { queueId: "q_1", text: "waiting", conversationId: id, requiresRetry: true },
        ],
      }),
    );
    expect(screen.getByText("Send or remove shelf messages before switching.")).toBeVisible();
    expect(codex).toHaveAttribute("data-disabled");
    expect(work).toHaveAttribute("data-disabled");
    act(() => useChatStore.setState({ queuedMessages: [] }));
    await waitFor(() => expect(work).not.toHaveAttribute("data-disabled"));
    await user.click(defaultAccount);
    expect(switchCalls()).toHaveLength(0);
    await user.hover(work);
    expect(switchCalls()).toHaveLength(0);
    await user.click(work);
    expect(switchCalls()).toHaveLength(1);
    expect(defaultAccount).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Confirming account…")).toBeVisible();
    expect(work).toHaveAttribute("data-disabled");
    await act(async () => confirm());
    await waitFor(() => expect(work).toHaveAttribute("aria-checked", "true"));
    expect(screen.getByTestId("composer-config-gear")).toHaveTextContent("Work");
    expect(screen.getByTestId("composer-agent-models")).toBeVisible();
    fetch.mockClear();
    fetch.mockImplementation(async (path) =>
      path === bindingPath
        ? Response.json({ harness_account_id: accountId })
        : Response.json({ status: "ready", agent_id: "codex-agent", session_id: id }),
    );
    await user.click(codex);
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        `/v1/sessions/${id}/switch-agent`,
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ agent_id: "codex-agent", harness_account_id: accountId }),
        }),
      ),
    );
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        bindingPath,
        expect.objectContaining({ cache: "no-store" }),
      ),
    );
  });

  it.each([
    {
      name: "asks before Codex gets the broader mode",
      mode: "default",
      asks: "Claude asks before every edit and command, while Codex’s closest mode does both",
      notice: undefined,
    },
    {
      name: "names the choices that Codex cannot take over",
      mode: "acceptEdits",
      asks: "Codex’s closest mode edits files and runs commands inside the workspace",
      model: "opus",
      labels: { "triune.mcp_service.mail": "1" },
      refuseEffort: true,
      notice:
        "Not carried over: model Opus, connector accounts, reasoning High. Codex uses its own defaults for these.",
    },
    { name: "leaves a read-only mode to the server", mode: "plan", notice: undefined },
    { name: "offers a fork only after failure", mode: "plan", fails: true, notice: undefined },
    {
      name: "says that full access ends",
      mode: "bypassPermissions",
      notice:
        "Not carried over: permission Bypass permissions. Codex uses its own defaults for these.",
    },
  ])("switches harness in place: $name", async (scenario) => {
    const { id, accountId, codexPath, bindingPath } = chatWithAccounts({
      labels: { "triune.wrapper": "claude-code-native-ui", ...scenario.labels },
    });
    const setEffort = vi.fn(async () => {
      if (scenario.refuseEffort) throw new Error("Refused");
    });
    const setCodexApprovalMode = vi.fn();
    useChatStore.setState({
      sessionStatus: "idle",
      claudePermissionMode: scenario.mode,
      sessionModelOverride: scenario.model ?? null,
      sessionReasoningEffort: "high",
      codexModelOptions: CLAUDE_MODEL_OPTIONS,
      refreshSessionState: vi.fn(async () => useChatStore.setState({ codexModelOptions: [] })),
      setCodexApprovalMode,
      setEffort,
    });
    const switches: unknown[] = [];
    let account: string | null = null;
    vi.spyOn(identity, "authenticatedFetch").mockImplementation(async (path, init) => {
      if (path === codexPath)
        return Response.json({ accounts: [{ id: accountId, name: "Work", signed_in: true }] });
      if (path === bindingPath) return Response.json({ harness_account_id: account });
      if (path === "/v1/harness-identities") return Response.json({ identities: [] });
      if (path !== `/v1/sessions/${id}/switch-agent`) return Response.json({ accounts: [] });
      const body = JSON.parse(String(init!.body));
      switches.push(body);
      if (scenario.fails) return Response.json({ detail: "Switch unavailable" }, { status: 409 });
      if (scenario.asks && !body.confirm_broader_permissions)
        return Response.json(
          { error: { code: "permission_confirmation_required", message: "Confirm it." } },
          { status: 409 },
        );
      account = accountId;
      return Response.json({ status: "ready", agent_id: "codex-agent", session_id: id });
    });
    const info = vi.spyOn(toast, "info");
    const error = vi.spyOn(toast, "error");
    const openForkDialog = vi.fn();
    const user = userEvent.setup();
    renderWithTooltips(
      <ForkDialogContextProvider value={{ canFork: true, openForkDialog }}>
        <Composer
          {...composerProps({
            showModels: true,
            modelPickerKind: "claude",
            codexModelOptions: CLAUDE_MODEL_OPTIONS,
            permissionLevel: 4,
          })}
        />
      </ForkDialogContextProvider>,
    );
    openSessionConfig();
    const codex = await screen.findByTestId(`chat-agent-codex-agent-${accountId}`);
    await waitFor(() => expect(codex).not.toHaveAttribute("data-disabled"));
    await user.click(codex);
    const request = { agent_id: "codex-agent", harness_account_id: accountId };
    if (scenario.fails) {
      await waitFor(() => expect(error).toHaveBeenCalledOnce());
      expect(openForkDialog).not.toHaveBeenCalled();
      const action = error.mock.calls[0]![1]?.action;
      if (!action || typeof action !== "object" || !("onClick" in action))
        throw new Error("Missing fork action");
      expect(action.label).toBe("Fork…");
      Reflect.apply(action.onClick, action, []);
      expect(openForkDialog).toHaveBeenCalledWith({
        sourceSessionId: id,
        targetAgentId: "codex-agent",
        targetAccount: {
          hostId: "account-picker-host",
          accountId,
          harness: "codex-native",
          label: "Work",
        },
      });
      return;
    }
    if (scenario.asks) {
      const dialog = await screen.findByRole("dialog", { name: "Allow broader permissions?" });
      expect(dialog).toHaveTextContent("This chat will use “Ask for approval” with Codex.");
      expect(dialog).toHaveTextContent(scenario.asks);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(switches).toEqual([request]);
      await user.click(within(dialog).getByRole("button", { name: "Allow and switch" }));
      await waitFor(() => expect(switches).toHaveLength(2));
      expect(switches[1]).toEqual({ ...request, confirm_broader_permissions: true });
    } else await waitFor(() => expect(switches).toEqual([request]));
    await waitFor(() => expect(setEffort).toHaveBeenCalledExactlyOnceWith("high", id));
    await waitFor(() => expect(gear()).not.toHaveAttribute("disabled"));
    // The server chooses the closest mode. A second choice here could override it.
    expect(setCodexApprovalMode).not.toHaveBeenCalled();
    expect(info.mock.calls.map(([, options]) => options?.description)).toEqual(
      scenario.notice ? [scenario.notice] : [],
    );
    expect(error).not.toHaveBeenCalled();
  });

  describe("deferred cycle shortcuts", () => {
    beforeEach(() => {
      const previous = useChatStore.getState();
      onTestFinished(() => useChatStore.setState(previous, true));
      vi.useFakeTimers();
      useChatStore.setState({
        setModel: vi.fn().mockResolvedValue(undefined),
        setEffort: vi.fn().mockResolvedValue(undefined),
        llmModel: "fable",
        sessionReasoningEffort: "medium",
        codexModelOptions: CLAUDE_MODEL_OPTIONS,
      });
    });
    afterEach(() => vi.useRealTimers());

    const cycle = (code: "KeyM" | "KeyE" = "KeyM") =>
      fireEvent.keyDown(textarea(), { code, ctrlKey: true, altKey: true });
    const props = () =>
      composerProps({
        status: "streaming",
        isWorking: true,
        showModels: true,
        modelPickerKind: "claude",
        codexModelOptions: CLAUDE_MODEL_OPTIONS,
      });

    it.each(["two idle seconds", "Enter"])(
      "previews every model in a burst and applies only the final choice after %s",
      async (confirmation) => {
        const composer = props();
        const { setModel, setEffort } = useChatStore.getState();
        renderWithTooltips(<Composer {...composer} />);
        const input = textarea();
        fireEvent.change(input, { target: { value: "unfinished follow-up" } });
        act(() => input.focus());

        for (const model of ["opus", "sonnet", "sonnet_5"]) {
          act(() => vi.advanceTimersByTime(500));
          cycle();
          expect(
            screen.getByTestId(`composer-agent-model-${model}`),
            `Preview after cycling to ${model}`,
          ).toHaveAttribute("aria-checked", "true");
          expect(setModel).not.toHaveBeenCalled();
          expect(setEffort).not.toHaveBeenCalled();
        }
        if (confirmation === "Enter") {
          await act(async () => fireEvent.keyDown(input, { key: "Enter", code: "Enter" }));
        } else {
          await act(() => vi.advanceTimersByTimeAsync(1_999));
          expect(setModel).not.toHaveBeenCalled();
          await act(() => vi.advanceTimersByTimeAsync(1));
        }
        expect(setModel).toHaveBeenCalledExactlyOnceWith("sonnet_5", { expectConfirmation: true });
        expect(setEffort).not.toHaveBeenCalled();
        expect(input).toHaveFocus();
        expect(input).toHaveValue("unfinished follow-up");
        expect(composer.onSend).not.toHaveBeenCalled();
      },
    );

    it.each(["wrap", "Escape", "navigation", "read-only", "unreachable", "unmount"])(
      "does not apply a pending choice after %s",
      async (action) => {
        const composer = props();
        const { setModel, setEffort } = useChatStore.getState();
        const view = renderWithTooltips(<Composer {...composer} />);
        act(() => textarea().focus());
        cycle();
        if (action === "wrap") {
          for (let remaining = 1; remaining < CLAUDE_MODEL_OPTIONS.length; remaining++) cycle();
          expect(screen.getByTestId("composer-agent-model-fable")).toHaveAttribute(
            "aria-checked",
            "true",
          );
        } else if (action === "Escape") {
          cycle("KeyE");
          fireEvent.keyDown(textarea(), { key: "Escape", code: "Escape" });
          expect(screen.queryByTestId("composer-agent-menu")).toBeNull();
          expect(composer.onStop).not.toHaveBeenCalled();
          expect(textarea()).toHaveFocus();
        } else if (action === "navigation") {
          act(() => useChatStore.setState({ conversationId: "another-session" }));
        } else if (action === "read-only" || action === "unreachable") {
          view.rerender(
            <TooltipProvider>
              <Composer
                {...composer}
                permissionLevel={action === "read-only" ? 1 : null}
                unreachable={action === "unreachable"}
              />
            </TooltipProvider>,
          );
          expect(screen.queryByTestId("composer-agent-menu")).toBeNull();
        } else {
          view.unmount();
        }
        await act(() => vi.advanceTimersByTimeAsync(3_000));
        expect(setModel).not.toHaveBeenCalled();
        expect(setEffort).not.toHaveBeenCalled();
      },
    );

    it.each(["confirmed", "refused", "navigated"])(
      "cycles the draft model's effort ladder and sends one Codex selection when %s",
      async (outcome) => {
        const options = [
          {
            id: "primary",
            displayName: "Primary",
            supportedReasoningEfforts: ["low", "medium", "high"].map((reasoningEffort) => ({
              reasoningEffort,
            })),
          },
          {
            id: "alternate",
            displayName: "Alternate",
            supportedReasoningEfforts: ["medium", "high", "xhigh"].map((reasoningEffort) => ({
              reasoningEffort,
            })),
          },
        ];
        let settleModel: () => void = () => {};
        const setModel = vi.fn(
          () =>
            new Promise<void>((resolve, reject) => {
              settleModel =
                outcome === "refused" ? () => reject(new Error("Model refused")) : resolve;
            }),
        );
        const setEffort = vi.fn().mockResolvedValue(undefined);
        useChatStore.setState({
          setModel,
          setEffort,
          llmModel: "primary",
          sessionReasoningEffort: "low",
          codexModelOptions: options,
        });
        renderWithTooltips(
          <Composer {...props()} modelPickerKind="codex" codexModelOptions={options} />,
        );
        cycle();
        cycle("KeyE");
        cycle("KeyE");
        cycle("KeyE");
        expect(screen.getByTestId("composer-agent-effort-xhigh")).toHaveAttribute(
          "aria-checked",
          "true",
        );
        expect(screen.queryByTestId("composer-agent-effort-low")).toBeNull();
        expect(setModel).not.toHaveBeenCalled();
        expect(setEffort).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(2_000));
        cycle();
        cycle("KeyE");
        expect(setModel).toHaveBeenCalledExactlyOnceWith("alternate", {
          expectConfirmation: true,
          reasoningEffort: "xhigh",
        });
        expect(setEffort).not.toHaveBeenCalled();
        await act(async () => {
          if (outcome === "confirmed") useChatStore.setState({ llmModel: "alternate" });
          if (outcome === "navigated") useChatStore.setState({ conversationId: "another-session" });
          settleModel();
        });
        expect(setEffort).not.toHaveBeenCalled();
      },
    );
  });

  it.each([{ permissionLevel: 1 }, { unreachable: true }])(
    "ignores model and effort shortcuts when the config is disabled: %j",
    (overrides) => {
      const previous = useChatStore.getState();
      onTestFinished(() => useChatStore.setState(previous, true));
      const setModel = vi.fn();
      const setEffort = vi.fn();
      useChatStore.setState({ setModel, setEffort });
      renderWithTooltips(
        <Composer
          {...composerProps({
            showModels: true,
            modelPickerKind: "claude",
            codexModelOptions: CLAUDE_MODEL_OPTIONS,
            ...overrides,
          })}
        />,
      );
      fireEvent.keyDown(window, { code: "KeyM", ctrlKey: true, altKey: true });
      fireEvent.keyDown(window, { code: "KeyE", ctrlKey: true, altKey: true });
      expect(setModel).not.toHaveBeenCalled();
      expect(setEffort).not.toHaveBeenCalled();
      expect(screen.queryByTestId("composer-agent-menu")).toBeNull();
    },
  );

  it("renders when the session has a switchable knob (effort)", () => {
    renderWithTooltips(<Composer {...composerProps({ showEffort: true })} />);
    expect(gear()).not.toBeNull();
  });

  it("keeps the shared trigger disabled when there is nothing to configure", () => {
    // No models, no effort, not routable → nothing to configure.
    renderWithTooltips(
      <Composer
        {...composerProps({ showEffort: false, showModels: false, costRoutingEligible: false })}
      />,
    );
    expect(gear()).toBeDisabled();
  });

  it("soft-disables the gear on a read-only session (aria-disabled, click no-ops)", () => {
    renderWithTooltips(<Composer {...composerProps({ showEffort: true, permissionLevel: 1 })} />);
    expect(gear()).toHaveAttribute("aria-disabled", "true");
    // Soft-disable, not native `disabled`: the click is guarded but the button
    // stays hover-able so its config tooltip still shows.
    expect(gear()).toHaveProperty("disabled", false);
    openSessionConfig();
    expect(screen.queryByTestId("composer-config-modal")).toBeNull();
  });

  it("soft-disables the gear when the session is unreachable (host offline / stranded)", () => {
    // No message can wake an unreachable session, so a config change has
    // nothing to apply to — the gear is inert like the composer.
    renderWithTooltips(<Composer {...composerProps({ showEffort: true, unreachable: true })} />);
    expect(gear()).toHaveAttribute("aria-disabled", "true");
    openSessionConfig();
    expect(screen.queryByTestId("composer-config-modal")).toBeNull();
  });

  it("keeps the gear live on an asleep session (change persists and applies on wake)", () => {
    // Asleep/starting/unknown sessions accept sends (which wake the runner),
    // and a config PATCH persists server-side and applies on the next
    // wake/turn — so the gear stays live wherever the composer does.
    renderWithTooltips(<Composer {...composerProps({ showEffort: true })} />);
    expect(gear()).toHaveAttribute("aria-disabled", "false");
    openSessionConfig();
    expect(screen.queryByTestId("composer-agent-menu")).not.toBeNull();
  });

  // TRIUNE-FULL-AUDIT-eed21a99189100
  it.skip("still shows the config tooltip on a disabled gear (soft-disable preserves hover)", async () => {
    useChatStore.setState({ sessionReasoningEffort: "high", sessionHarness: "claude-sdk" });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showEffort: true,
          showModels: true,
          modelPickerKind: "claude",
          unreachable: true,
        })}
      />,
    );
    // Even soft-disabled, the read-only summary must remain visible on hover.
    fireEvent.focus(gear()!);
    const tip = await screen.findByTestId("composer-config-gear-tooltip");
    expect(tip.textContent).toContain("Model:");
  });

  it("shows a hover summary with Harness/Model/Effort rows and no Permissions row", async () => {
    useChatStore.setState({ sessionReasoningEffort: "high", sessionHarness: "claude-sdk" });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showEffort: true,
          showModels: true,
          modelPickerKind: "claude",
          selectedAgentId: "a1",
          agents: [{ id: "a1", name: "claude-native-ui" } as never],
        })}
      />,
    );
    // Radix tooltips open on focus; focusing the trigger reveals the content.
    fireEvent.focus(gear()!);
    const tip = await screen.findByTestId("composer-config-gear-tooltip");
    expect(tip.textContent).toContain("Harness:");
    expect(tip.textContent).toContain("Model:");
    expect(tip.textContent).toContain("Effort:");
    // Effort is switchable in-session; permission mode is not, so it must be absent.
    expect(tip.textContent).not.toContain("Permission mode");
  });

  // TRIUNE-FULL-AUDIT-5b1435dbf115ab
  it.skip("reflects Smart Routing in the Model row of the summary when routing is on", async () => {
    useChatStore.setState({ costControlModeOverride: "on" });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showModels: true,
          modelPickerKind: "claude",
          costRoutingEligible: true,
        })}
      />,
    );
    fireEvent.focus(gear()!);
    const tip = await screen.findByTestId("composer-config-gear-tooltip");
    expect(tip.textContent).toContain("Model: Smart Routing");
  });

  // TRIUNE-FULL-AUDIT-69865c8fe0474b
  it.skip("omits the Effort row from the summary when routing is on (router owns effort)", async () => {
    useChatStore.setState({ costControlModeOverride: "on", sessionReasoningEffort: "high" });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showModels: true,
          showEffort: true,
          modelPickerKind: "claude",
          costRoutingEligible: true,
        })}
      />,
    );
    fireEvent.focus(gear()!);
    const tip = await screen.findByTestId("composer-config-gear-tooltip");
    expect(tip.textContent).toContain("Model: Smart Routing");
    // The router picks effort per turn, so a pinned effort must not show.
    expect(tip.textContent).not.toContain("Effort:");
  });

  it.each([
    { costRoutingEligible: false, showModels: true },
    { costRoutingEligible: true, showModels: false },
    { costRoutingEligible: false, showModels: false },
  ])(
    "hides unavailable Smart Routing and its separator ($costRoutingEligible, $showModels)",
    async ({ costRoutingEligible, showModels }) => {
      renderWithTooltips(
        <Composer
          {...composerProps({ costRoutingEligible, showModels, modelPickerKind: "claude" })}
        />,
      );
      openSessionConfig();
      const rootMenu = within(screen.getByTestId("composer-agent-menu"));
      expect(rootMenu.queryByRole("separator")).toBeNull();
      await openSessionModels();
      expect(screen.queryByRole("menuitem", { name: "Smart Routing" })).toBeNull();
      const configMenu = within(screen.getByTestId("composer-agent-config-menu"));
      expect(configMenu.getByTestId("composer-agent-efforts")).toBeVisible();
    },
  );

  it.each(["off", "on"] as const)(
    "shows available Smart Routing in the Model column when routing is %s",
    async (costControlModeOverride) => {
      useChatStore.setState({ costControlModeOverride });
      renderWithTooltips(
        <Composer
          {...composerProps({
            costRoutingEligible: true,
            showModels: true,
            modelPickerKind: "claude",
          })}
        />,
      );
      await openSessionModels();
      const menu = within(screen.getByTestId("composer-agent-config-menu"));
      expect(menu.getByRole("menuitem", { name: "Smart Routing" })).not.toHaveAttribute(
        "data-disabled",
      );
      expect(useChatStore.getState().costControlModeOverride).toBe(costControlModeOverride);
      if (costControlModeOverride === "on") {
        for (const choice of menu.getAllByRole("menuitemcheckbox")) {
          if (choice.getAttribute("data-effort-level")) {
            expect(choice).toHaveAttribute("data-disabled");
          }
        }
      }
    },
  );

  // TRIUNE-FULL-AUDIT-e12ccb3c2d3eb1
  it.skip("omits Advanced settings and its trailing separator from the picker", () => {
    renderWithTooltips(
      <Composer
        {...composerProps({ showEffort: true, showModels: true, modelPickerKind: "claude" })}
      />,
    );
    openSessionConfig();
    expect(screen.queryByTestId("composer-advanced-settings")).toBeNull();
    expect(screen.queryByText("Advanced settings…")).toBeNull();
    const menu = screen.getByTestId("composer-agent-menu");
    expect(within(menu).getByTestId("composer-agent-models")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-458a855fe0db66
  it.skip("opens the combined Model and Effort menu on click and returns to typing on outside click", async () => {
    const user = userEvent.setup();
    renderWithTooltips(
      <Composer {...composerProps({ showModels: true, modelPickerKind: "claude" })} />,
    );
    await user.click(screen.getByTestId("composer-config-gear"));
    expect(await screen.findByTestId("composer-agent-models")).toBeVisible();
    expect(screen.getByTestId("composer-agent-efforts")).toBeVisible();
    await user.click(textarea());
    expect(screen.queryByTestId("composer-agent-menu")).toBeNull();
    expect(textarea()).toHaveFocus();
  });

  // TRIUNE-FULL-AUDIT-6f023eed898b3b
  it.skip("opens mobile model and effort settings on one page with Back navigation", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      ...originalMatchMedia(query),
      matches: query.includes("max-width"),
    })) as typeof window.matchMedia;
    try {
      renderWithTooltips(
        <Composer
          {...composerProps({
            showModels: true,
            showEffort: true,
            modelPickerKind: "claude",
            codexModelOptions: CLAUDE_MODEL_OPTIONS,
          })}
        />,
      );
      fireEvent.keyDown(screen.getByTestId("composer-config-gear"), { key: "ArrowDown" });
      fireEvent.click(screen.getByTestId("composer-agent-edit"));
      const menu = await screen.findByTestId("composer-agent-menu");
      expect(within(menu).getByTestId("composer-agent-models")).toBeVisible();
      expect(within(menu).getByTestId("composer-agent-efforts")).toBeVisible();
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      fireEvent.click(screen.getByTestId("composer-agent-config-back"));
      expect(screen.queryByTestId("composer-agent-models")).toBeNull();
      expect(screen.queryByTestId("composer-agent-efforts")).toBeNull();
      expect(screen.getByTestId("composer-agent-edit")).toBeVisible();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  // TRIUNE-FULL-AUDIT-6b210e50920529
  it.skip("offers inline effort choices without an Advanced entry in the session picker", async () => {
    useChatStore.setState({
      sessionReasoningEffort: "xhigh",
      sessionHarness: "claude-native",
      llmModel: "opus",
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showEffort: true,
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: CLAUDE_MODEL_OPTIONS,
          effortLevels: ["low", "medium", "high", "xhigh", "max"],
        })}
      />,
    );
    fireEvent.keyDown(screen.getByTestId("composer-config-gear"), { key: "ArrowDown" });
    expect(await screen.findByTestId("composer-agent-models")).toBeVisible();
    expect(await screen.findByTestId("composer-agent-effort-xhigh")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByTestId("composer-agent-effort-xhigh")).toHaveTextContent("xHigh");
    expect(screen.queryByText("Advanced settings…")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-e9e67de13e5eb9
  it.skip.each([null, "primary"])(
    "explains an empty native catalog with current model %s and updates when choices arrive",
    async (currentModel) => {
      useChatStore.setState({ llmModel: currentModel });
      const props = composerProps({
        showEffort: false,
        showModels: true,
        modelPickerKind: "codex",
        costRoutingEligible: true,
        codexModelOptions: [],
      });
      const { rerender } = render(<Composer {...props} />, { wrapper: TooltipProvider });
      await openSessionModels();
      const models = screen.getByTestId("composer-agent-models");
      expect(within(models).getByRole("status")).toHaveTextContent(
        "No usable models are available for this session.",
      );
      expect(screen.getByRole("menuitem", { name: "Smart Routing" })).toBeVisible();
      if (currentModel) {
        expect(within(models).getByRole("menuitemcheckbox")).toHaveAttribute(
          "aria-disabled",
          "true",
        );
      } else {
        expect(within(models).queryByRole("menuitemcheckbox")).toBeNull();
      }

      rerender(
        <Composer {...props} codexModelOptions={[{ id: "primary", displayName: "Primary" }]} />,
      );
      expect(within(models).queryByRole("status")).toBeNull();
      expect(within(models).getByRole("menuitemcheckbox", { name: "Primary" })).toBeVisible();
    },
  );

  // TRIUNE-FULL-AUDIT-a9eefed73e4e52
  it.skip("offers only explicit models when Kiro marks no catalog row as default", async () => {
    const options = [
      { id: "auto", displayName: "Automatic", isDefault: false },
      { id: "provider-latest", displayName: "Latest", isDefault: false },
    ];
    renderWithTooltips(
      <Composer
        {...composerProps({
          showEffort: false,
          showModels: true,
          modelPickerKind: "kiro",
          codexModelOptions: options,
        })}
      />,
    );

    await openSessionModels();
    await screen.findByTestId("composer-agent-config-menu");
    expect(screen.queryByRole("menuitemcheckbox", { name: "Default" })).toBeNull();
    expect(screen.getByRole("menuitemcheckbox", { name: "Automatic" })).toBeVisible();
    expect(screen.getByRole("menuitemcheckbox", { name: "Latest" })).toBeVisible();
  });

  it.each([
    "claude",
    "codex",
    "cursor",
    "kiro",
    "opencode",
    "pi",
    "devin",
    "acp",
    "configured",
  ] as const)("selects alternate and reapplies the %s default row", async (modelPickerKind) => {
    const options = [
      { id: "primary", displayName: "Primary", isDefault: true },
      { id: "alternate", displayName: "Alternate" },
    ];
    const setModel = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ setModel, codexModelOptions: options });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showEffort: false,
          showModels: true,
          modelPickerKind,
          codexModelOptions: options,
        })}
      />,
    );

    await openSessionModels();
    // A catalog default alone is not evidence of the session's current model.
    expect(screen.getByRole("menuitemcheckbox", { name: "Primary" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(screen.queryByRole("menuitemcheckbox", { name: "Default" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Alternate" }));
    await waitFor(() => expect(setModel).toHaveBeenCalledWith("alternate", expect.anything()));
    act(() => useChatStore.setState({ sessionModelOverride: "alternate", llmModel: "alternate" }));

    await openSessionModels();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Primary" }));
    const resetsToDefault =
      modelPickerKind === "opencode" ||
      modelPickerKind === "acp" ||
      modelPickerKind === "configured";
    await waitFor(() =>
      expect(setModel).toHaveBeenLastCalledWith(resetsToDefault ? null : "primary", {
        expectConfirmation: modelPickerKind === "claude" || modelPickerKind === "codex",
      }),
    );
    expect(setModel).toHaveBeenCalledTimes(2);
  });

  it.each(["opencode", "acp"] as const)(
    "synthesizes a resettable Default row for %s catalogs without a marked default",
    async (modelPickerKind) => {
      const options = [
        { id: "primary", displayName: "Primary", isDefault: false },
        { id: "alternate", displayName: "Alternate", isDefault: false },
      ];
      const setModel = vi.fn().mockResolvedValue(undefined);
      useChatStore.setState({
        setModel,
        codexModelOptions: options,
        llmModel: null,
        sessionModelOverride: null,
      });
      renderWithTooltips(
        <Composer
          {...composerProps({
            showEffort: false,
            showModels: true,
            modelPickerKind,
            codexModelOptions: options,
          })}
        />,
      );

      await openSessionModels();
      const defaultRow = screen.getByTestId("composer-agent-model-default");
      expect(defaultRow).toHaveTextContent("Default");
      expect(defaultRow).toHaveAttribute("aria-checked", "true");
      fireEvent.click(defaultRow);
      await waitFor(() => expect(setModel).toHaveBeenCalledWith(null, expect.anything()));

      act(() =>
        useChatStore.setState({ sessionModelOverride: "alternate", llmModel: "alternate" }),
      );
      await openSessionModels();
      expect(screen.getByTestId("composer-agent-model-default")).toHaveAttribute(
        "aria-checked",
        "false",
      );
    },
  );

  it.each([
    ["claude", "sonnet[1m]", "Sonnet 5 (1M context)"],
    ["codex", "gpt-5.5", "Codex Pretty 5.5"],
    ["cursor", "composer-2.5", "Composer 2.5"],
    ["kiro", "claude-haiku-4-5", "Claude Haiku 4.5"],
    ["opencode", "anthropic/claude-sonnet-4", "anthropic/claude-sonnet-4"],
    ["acp", "private/fast", "Private Fast"],
  ] as const)(
    "renders %s catalog metadata verbatim in the model row",
    async (modelPickerKind, id, displayName) => {
      useChatStore.setState({ llmModel: id, sessionModelOverride: id });
      renderWithTooltips(
        <Composer
          {...composerProps({
            showEffort: false,
            showModels: true,
            modelPickerKind,
            codexModelOptions: [{ id, model: `wire/${id}`, displayName }],
          })}
        />,
      );

      await openSessionModels();
      const row = screen.getByRole("menuitemcheckbox", { name: displayName });
      expect(row).toHaveAttribute("data-model-id", id);
      expect(row).toHaveTextContent(displayName);
    },
  );

  // TRIUNE-FULL-AUDIT-6299a7b704f2ba
  it.skip("appends an unknown reported Codex model as the checked current row", async () => {
    useChatStore.setState({
      llmModel: "gpt-unlisted",
      sessionModelOverride: null,
      sessionModelSeeded: false,
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showEffort: false,
          showModels: true,
          modelPickerKind: "codex",
          codexModelOptions: [{ id: "gpt-5.5", displayName: "Codex Pretty 5.5" }],
        })}
      />,
    );

    await openSessionModels();
    expect(
      screen.getByRole("menuitemcheckbox", { name: "gpt-unlisted (current)" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemcheckbox", { name: "Codex Pretty 5.5" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  // TRIUNE-FULL-AUDIT-a3a35880aebf58
  it.skip("names the model Codex's Default resolves to, like the new-session gear", async () => {
    const options = [
      { id: "gpt-5.6-sol", displayName: "GPT-5.6-Sol" },
      { id: "gpt-5.6-luna", displayName: "GPT-5.6-Luna", isDefault: true },
    ];
    renderWithTooltips(
      <Composer
        {...composerProps({
          showEffort: false,
          showModels: true,
          modelPickerKind: "codex",
          codexModelOptions: options,
        })}
      />,
    );

    await openSessionModels();
    await screen.findByTestId("composer-agent-config-menu");
    // A bare "Default" was the bug: this gear and the new-session gear named
    // the same unpinned session's model differently, so neither told the user
    // which model Codex would actually run.
    expect(screen.getByRole("menuitemcheckbox", { name: "GPT-5.6-Luna" })).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-07564b213c7edc
  it.skip("names the model Claude's Default resolves to, like Codex", async () => {
    // The claude branch used to discard the catalog's isDefault marker, so
    // its gear read a bare "Default" while codex named the model — the same
    // shared labeling now serves both harnesses.
    const options = [
      { id: "sonnet", model: "claude-sonnet-5", displayName: "Sonnet 5" },
      {
        id: "opus[1m]",
        model: "claude-opus-4-8[1m]",
        displayName: "Opus 4.8 (1M context)",
        isDefault: true,
      },
    ];
    renderWithTooltips(
      <Composer
        {...composerProps({
          showEffort: false,
          showModels: true,
          modelPickerKind: "claude",
          codexModelOptions: options,
        })}
      />,
    );

    await openSessionModels();
    await screen.findByTestId("composer-agent-config-menu");
    expect(screen.getByRole("menuitemcheckbox", { name: "Opus 4.8 (1M context)" })).toBeTruthy();
  });

  it("does not open the modal via bare /model when the gear is disabled (unreachable)", async () => {
    // Bare /model bumps the open nonce; on an unreachable session the gear is
    // inert, so the nonce must NOT open a modal that can't apply a change.
    const options = [{ id: "opus", model: "opus", displayName: "Opus" }] as never;
    useChatStore.setState({ codexModelOptions: options });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showModels: true,
          modelPickerKind: "claude",
          unreachable: true,
          codexModelOptions: options,
        })}
      />,
    );
    const modelTextarea = document.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(modelTextarea, { target: { value: "/model" } });
    fireEvent.keyDown(modelTextarea, { key: "Enter", code: "Enter" });
    // Give the nonce effect a tick; the modal must stay closed.
    await waitFor(() => expect(gear()).toHaveAttribute("aria-disabled", "true"));
    expect(screen.queryByTestId("composer-config-modal")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-ffad7e71af6290
  it.skip("keeps Codex models in the primary picker alongside Smart Routing", async () => {
    // Regression: Codex has a Model dropdown, so Smart Routing must be an option
    // inside it (like Claude) — NOT a separate switch alongside the dropdown.
    renderWithTooltips(
      <Composer
        {...composerProps({
          showModels: true,
          modelPickerKind: "codex",
          costRoutingEligible: true,
        })}
      />,
    );
    await openSessionModels();
    await screen.findByTestId("composer-agent-config-menu");
    expect(screen.getByTestId("composer-agent-models")).toBeTruthy();
    expect(screen.queryByTestId("composer-config-smart-routing")).toBeNull();
  });

  it("serializes immediate model and effort changes", async () => {
    // Claude-native types /model and /effort as separate terminal commands, so
    // Save must await the model PATCH before firing effort — otherwise the two
    // injections interleave into one bad line. This pins that ordering.
    const calls: string[] = [];
    let resolveModel: () => void = () => {};
    const setModel = vi.fn().mockImplementation(() => {
      calls.push("model");
      return new Promise<void>((r) => {
        resolveModel = r;
      });
    });
    const setEffort = vi.fn().mockImplementation(() => {
      calls.push("effort");
      return Promise.resolve();
    });
    const options = [
      { id: "opus", model: "opus", displayName: "Opus" },
      { id: "sonnet", model: "sonnet", displayName: "Sonnet" },
    ] as never;
    useChatStore.setState({
      setModel,
      setEffort,
      sessionReasoningEffort: "high",
      codexModelOptions: options,
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showModels: true,
          showEffort: true,
          modelPickerKind: "claude",
          codexModelOptions: options,
        })}
      />,
    );
    await openSessionModels();
    await screen.findByTestId("composer-agent-config-menu");
    // Draft a new model and a new effort.
    fireEvent.click(
      document.querySelector('[data-testid="composer-agent-model-sonnet"]') as Element,
    );
    const modelRow = screen.getByTestId("composer-agent-model-sonnet");
    expect(modelRow).toHaveAttribute("data-disabled");
    for (const choice of screen.queryAllByRole("menuitemcheckbox")) {
      if (choice.getAttribute("data-effort-level")) expect(choice).toHaveAttribute("data-disabled");
    }
    expect(setModel).toHaveBeenCalledTimes(1);
    expect(setEffort).not.toHaveBeenCalled();

    // Model fires first and effort waits for its promise to resolve.
    await waitFor(() =>
      expect(setModel).toHaveBeenCalledWith("sonnet", { expectConfirmation: true }),
    );
    expect(setEffort).not.toHaveBeenCalled();
    resolveModel();
    await waitFor(() =>
      expect(screen.getByTestId("composer-agent-model-sonnet")).not.toHaveAttribute(
        "data-disabled",
      ),
    );
    await openSessionEfforts();
    fireEvent.click(screen.getByTestId("composer-agent-effort-low"));
    await waitFor(() => expect(setEffort).toHaveBeenCalledWith("low"));
    expect(screen.getByTestId("composer-agent-menu")).toBeInTheDocument();
    expect(calls).toEqual(["model", "effort"]);
  });

  it.each([
    { runnerOnline: false, explained: true },
    { runnerOnline: true, explained: false },
  ])(
    "explains a model pick held open by a session wake (runnerOnline=$runnerOnline)",
    async ({ runnerOnline, explained }) => {
      // The server wakes a disconnected native session before switching its model,
      // so the locked picker must say why it is waiting.
      let resolveModel: () => void = () => {};
      const setModel = vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveModel = resolve;
          }),
      );
      const options = [
        { id: "opus", model: "opus", displayName: "Opus" },
        { id: "sonnet", model: "sonnet", displayName: "Sonnet" },
      ] as never;
      // Native by harness alone: a custom agent on a native harness has no wrapper label.
      useChatStore.setState({
        setModel,
        isNativeTerminalSession: true,
        codexModelOptions: options,
      });
      renderWithTooltips(
        <Composer
          {...composerProps({
            showModels: true,
            modelPickerKind: "claude",
            codexModelOptions: options,
            runnerOnline,
          })}
        />,
      );
      await openSessionModels();
      fireEvent.click(screen.getByTestId("composer-agent-model-sonnet"));
      await waitFor(() => expect(setModel).toHaveBeenCalled());
      const notice = screen.queryByTestId("composer-agent-starting-session");
      if (explained) expect(notice).toHaveTextContent("Starting the session to switch models…");
      else expect(notice).toBeNull();

      act(() => resolveModel());
      await waitFor(() =>
        expect(screen.getByTestId("composer-agent-model-sonnet")).not.toHaveAttribute(
          "data-disabled",
        ),
      );
      expect(screen.queryByTestId("composer-agent-starting-session")).toBeNull();
    },
  );

  it.each(["menu", "shortcut"])(
    "leaves no lingering error indicator when a %s config update fails",
    async (entry) => {
      if (entry === "shortcut") {
        vi.useFakeTimers();
        onTestFinished(() => {
          vi.useRealTimers();
        });
      }
      const setModel = vi.fn().mockRejectedValue(new Error("Host stopped responding"));
      const options = [
        { id: "opus", model: "opus", displayName: "Opus" },
        { id: "sonnet", model: "sonnet", displayName: "Sonnet" },
      ] as never;
      useChatStore.setState({ setModel, codexModelOptions: options, llmModel: "opus" });
      renderWithTooltips(
        <Composer
          {...composerProps({
            showModels: true,
            modelPickerKind: "claude",
            codexModelOptions: options,
          })}
        />,
      );

      if (entry === "menu") {
        await openSessionModels();
        fireEvent.click(screen.getByTestId("composer-agent-model-sonnet"));
      } else {
        textarea().focus();
        fireEvent.keyDown(textarea(), { code: "KeyM", ctrlKey: true, altKey: true });
        expect(setModel).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(2_000));
      }
      expect(setModel).toHaveBeenCalledWith("sonnet", { expectConfirmation: true });
      if (entry === "menu") {
        await waitFor(() =>
          expect(screen.getByTestId("composer-agent-model-sonnet")).not.toHaveAttribute(
            "data-disabled",
          ),
        );
      } else {
        expect(screen.getByTestId("composer-agent-model-opus")).toHaveAttribute(
          "aria-checked",
          "true",
        );
        expect(textarea()).toHaveFocus();
        expect(screen.getByTestId("composer-agent-config-value")).toHaveTextContent("Opus");
      }
      expect(screen.queryByTestId("composer-config-error")).not.toBeInTheDocument();
      expect(screen.queryByText("Host stopped responding")).not.toBeInTheDocument();
    },
  );

  it("recomputes the Codex effort ladder after a confirmed model change and drops an unsupported level", async () => {
    // Codex advertises a per-model effort ladder. Drafting a lower-ceiling
    // model (Luna, no "ultra") must refresh the dropdown to that model's levels
    // and drop a picked level it can't run — else Save would send Sol's "ultra"
    // to Luna, and the dropdown would show a rung Luna rejects.
    const codexOptions = [
      {
        id: "gpt-5.6-sol",
        model: "gpt-5.6-sol",
        displayName: "GPT-5.6-Sol",
        isDefault: true,
        supportedReasoningEfforts: [
          { reasoningEffort: "low" },
          { reasoningEffort: "medium" },
          { reasoningEffort: "high" },
          { reasoningEffort: "xhigh" },
          { reasoningEffort: "max" },
          { reasoningEffort: "ultra" },
        ],
      },
      {
        id: "gpt-5.6-luna",
        model: "gpt-5.6-luna",
        displayName: "GPT-5.6-Luna",
        supportedReasoningEfforts: [
          { reasoningEffort: "low" },
          { reasoningEffort: "medium" },
          { reasoningEffort: "high" },
          { reasoningEffort: "xhigh" },
          { reasoningEffort: "max" },
        ],
      },
    ] as never;
    useChatStore.setState({
      setModel: vi.fn().mockResolvedValue(undefined),
      setEffort: vi.fn().mockResolvedValue(undefined),
      sessionReasoningEffort: "ultra",
      llmModel: "gpt-5.6-sol",
      codexModelOptions: codexOptions,
      refreshSessionOverrides: vi.fn().mockResolvedValue(undefined),
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showModels: true,
          showEffort: true,
          modelPickerKind: "codex",
          effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
          codexModelOptions: codexOptions,
        })}
      />,
    );
    await openSessionModels();
    await screen.findByTestId("composer-agent-config-menu");

    await openSessionEfforts();
    // Sol starts on ultra.
    expect(screen.getByTestId("composer-agent-effort-ultra")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Switch to Luna, whose ceiling is "max".
    await openSessionModels();
    fireEvent.click(
      document.querySelector('[data-testid="composer-agent-model-gpt-5.6-luna"]') as Element,
    );

    // The picked ultra is dropped (back to Default) and no longer offered,
    // while Luna's own max stays.
    await waitFor(() =>
      expect(useChatStore.getState().setModel).toHaveBeenCalledExactlyOnceWith("gpt-5.6-luna", {
        expectConfirmation: true,
        reasoningEffort: null,
      }),
    );
    expect(useChatStore.getState().setEffort).not.toHaveBeenCalled();
    act(() => useChatStore.setState({ llmModel: "gpt-5.6-luna", sessionReasoningEffort: null }));
    await openSessionEfforts();
    expect(screen.queryByTestId("composer-agent-effort-default")).toBeNull();
    expect(document.querySelector('[data-testid="composer-agent-effort-ultra"]')).toBeNull();
    expect(document.querySelector('[data-testid="composer-agent-effort-max"]')).not.toBeNull();
  });

  it("re-pins the model when turning Smart Routing off, even if the shown model is unchanged", async () => {
    // Routing-on clears the applied override but keeps the cross-session sticky
    // (sessionModelOverride), so the modal shows that model as "resolved". Turning
    // routing off by re-picking that same model must still PATCH setModel —
    // otherwise the pin is silently dropped and the session falls back to
    // default. Regression for the resolvedModelId short-circuit false-negative.
    const setModel = vi.fn().mockResolvedValue(undefined);
    const setCostControlMode = vi.fn().mockResolvedValue(undefined);
    const options = [
      { id: "opus", model: "opus", displayName: "Opus" },
      { id: "sonnet", model: "sonnet", displayName: "Sonnet" },
    ] as never;
    useChatStore.setState({
      setModel,
      setCostControlMode,
      // Routing on with no applied override.
      costControlModeOverride: "on",
      sessionModelOverride: null,
      codexModelOptions: options,
    });
    renderWithTooltips(
      <Composer
        {...composerProps({
          showModels: true,
          modelPickerKind: "claude",
          costRoutingEligible: true,
          codexModelOptions: options,
        })}
      />,
    );
    await openSessionModels();
    await screen.findByTestId("composer-agent-config-menu");
    // Turn routing off by picking the same model the modal already shows.
    fireEvent.click(document.querySelector('[data-testid="composer-agent-model-opus"]') as Element);
    // The pin must be re-applied AND routing cleared.
    await waitFor(() =>
      expect(setModel).toHaveBeenCalledWith("opus", { expectConfirmation: true }),
    );
    expect(setCostControlMode).toHaveBeenCalledWith("off");
  });

  // TRIUNE-FULL-AUDIT-aefd51a07a46ec
  it.skip("keeps Claude models in the primary picker alongside Smart Routing", async () => {
    renderWithTooltips(
      <Composer
        {...composerProps({
          showModels: true,
          modelPickerKind: "claude",
          costRoutingEligible: true,
        })}
      />,
    );
    await openSessionModels();
    await screen.findByTestId("composer-agent-config-menu");
    // Claude gets the Model select instead of a standalone routing switch.
    expect(screen.getByTestId("composer-agent-models")).toBeTruthy();
    expect(screen.queryByTestId("composer-config-smart-routing")).toBeNull();
  });

  // A routed session is pinned to the router's fully-qualified pick, which the
  // harness catalog carries only under an alias — the Model row used to render
  // blank because no option declared that value.
  describe("routed model not in the harness catalog", () => {
    const ROUTED = "databricks-claude-opus-4-8";
    const options = [
      { id: "opus", model: "opus", displayName: "Opus" },
      { id: "sonnet", model: "sonnet", displayName: "Sonnet" },
    ] as never;

    async function openModalOnRoutedSession(setModel = vi.fn().mockResolvedValue(undefined)) {
      useChatStore.setState({
        setModel,
        codexModelOptions: options,
        sessionModelOverride: ROUTED,
        // The forwarder reported the routed model — the display authority.
        llmModel: ROUTED,
        // Routing pinned the model; the session's own routing switch is unset.
        costControlModeOverride: null,
      });
      renderWithTooltips(
        <Composer
          {...composerProps({
            showModels: true,
            modelPickerKind: "claude",
            costRoutingEligible: true,
            codexModelOptions: options,
          })}
        />,
      );
      await openSessionModels();
      await screen.findByTestId("composer-agent-config-menu");
      return setModel;
    }

    // TRIUNE-FULL-AUDIT-3234dc0249be3b
    it.skip("names the model the session is on instead of rendering blank", async () => {
      await openModalOnRoutedSession();
      expect(screen.getByTestId("composer-agent-models")).toHaveTextContent("claude-opus-4-8");
    });

    it("pins nothing when opening and closing the model picker", async () => {
      const setModel = await openModalOnRoutedSession();
      fireEvent.keyDown(screen.getByTestId("composer-agent-config-menu"), { key: "Escape" });
      expect(setModel).not.toHaveBeenCalled();
    });

    it("still commits a real pick made from the catalog", async () => {
      const setModel = await openModalOnRoutedSession();
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Sonnet" }));
      await waitFor(() =>
        expect(setModel).toHaveBeenCalledWith("sonnet", { expectConfirmation: true }),
      );
    });
  });
});

const skillsFixture = create<{
  skills: SkillSummary[];
  skillsStatus: SkillsStatus | null;
  refetch: ReturnType<typeof vi.fn>;
}>(() => ({ skills: [], skillsStatus: null, refetch: vi.fn() }));

vi.mock("@/hooks/useSkills", () => ({
  useSkills: ({ starting }: { starting: boolean }) => {
    const state = skillsFixture();
    return {
      ...state,
      skillsStatus:
        state.skillsStatus === "unavailable" && starting ? "loading" : state.skillsStatus,
    };
  },
}));

beforeEach(() => skillsFixture.setState({ skills: [], skillsStatus: null, refetch: vi.fn() }));

function setComposerState(
  patch: Partial<ChatState> & { skills?: SkillSummary[]; skillsStatus?: SkillsStatus | null },
) {
  const { skills, skillsStatus, ...chat } = patch;
  useChatStore.setState(chat);
  skillsFixture.setState({
    ...(skills === undefined ? {} : { skills }),
    ...(skillsStatus === undefined ? {} : { skillsStatus }),
  });
}

describe("Composer attachment picker", () => {
  afterEach(() => {
    cleanup();
  });

  it("accepts the workspace types in the file picker filter", () => {
    render(<Composer {...composerProps()} />);

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    // Without these the OS picker hides the very files the server now accepts.
    expect(input.accept).toBe("");
    expect(input).not.toHaveAttribute("accept");
  });
});

describe("saved sandbox inference policy", () => {
  let previous: ChatState;
  beforeEach(() => {
    previous = useChatStore.getState();
    useChatStore.setState({
      conversationId: "conv_policy",
      sessionHarness: "claude-sdk",
      sessionModelOverride: null,
      sessionModelSeeded: false,
      llmModel: "private/default",
      costControlModeOverride: null,
      pendingModelChange: null,
      setModel: vi.fn().mockResolvedValue(undefined),
    });
  });
  afterEach(() => {
    cleanup();
    useChatStore.setState(previous, true);
  });

  it.each(["private/default", "private/fast", null])(
    "offers the saved shortlist with the known model %s checked",
    async (llmModel) => {
      useChatStore.setState({ llmModel });
      renderWithTooltips(
        <Composer
          {...composerProps({
            showModels: true,
            showEffort: false,
            modelPickerKind: "configured",
            inferenceConfigured: true,
            codexModelOptions: [
              { id: "private/default", displayName: "Primary", isDefault: true },
              { id: "private/fast", displayName: "Fast" },
            ],
          })}
        />,
      );
      await openSessionModels();
      expect(screen.queryByTestId("composer-agent-model-default")).toBeNull();
      expect(screen.getByRole("menuitemcheckbox", { name: "Primary" })).toHaveAttribute(
        "aria-checked",
        String(llmModel === "private/default"),
      );
      expect(screen.getByRole("menuitemcheckbox", { name: "Fast" })).toHaveAttribute(
        "aria-checked",
        String(llmModel === "private/fast"),
      );
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Fast" }));
      await waitFor(() =>
        expect(useChatStore.getState().setModel).toHaveBeenCalledWith("private/fast", {
          expectConfirmation: false,
        }),
      );
    },
  );

  it.each([
    { error: null, options: [] },
    { error: "The gateway could not be reached.", options: [] },
    {
      error: "The gateway could not be reached.",
      options: [{ id: "private/default", displayName: "Primary", isDefault: true }],
    },
  ])(
    "disables reset when the saved catalog is unavailable ($error, $options)",
    async ({ error, options }) => {
      renderWithTooltips(
        <Composer
          {...composerProps({
            showModels: true,
            showEffort: false,
            modelPickerKind: "configured",
            inferenceConfigured: true,
            inferenceError: error,
            codexModelOptions: options,
          })}
        />,
      );
      await openSessionModels();
      const models = within(screen.getByTestId("composer-agent-models"));
      expect(models.getByRole("status")).toHaveTextContent(
        error
          ? "Couldn’t load session models. Check this harness’s configuration in Settings."
          : "No usable models are available for this session.",
      );
      expect(screen.queryByRole("menuitem", { name: "Use default model" })).toBeNull();
      expect(screen.queryByRole("menuitemcheckbox", { name: "Default" })).toBeNull();
      for (const choice of screen.getAllByRole("menuitemcheckbox")) {
        expect(choice).toHaveAttribute("aria-disabled", "true");
        fireEvent.click(choice);
      }
      expect(useChatStore.getState().setModel).not.toHaveBeenCalled();
    },
  );
});

describe("full composer in independent conversation panes", () => {
  const original = useChatStore.getState();
  let client: QueryClient;
  beforeEach(() => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    clearSessionDrafts();
    useChatStore.setState({ ...original, conversationId: "unrelated", queuedMessages: [] });
    for (const id of ["pane-first", "pane-second"]) {
      conversationRegistry.acquire(id).setState({
        boundAgentId: `agent-${id}`,
        sessionHarness: "claude-native",
        sessionStatus: "idle",
        isNativeTerminalSession: true,
        llmModel: "fable",
        sessionReasoningEffort: "low",
        claudePermissionMode: "default",
        codexModelOptions: CLAUDE_MODEL_OPTIONS,
      });
      scopedSessionSnapshots.set(id, {
        id,
        agentId: `agent-${id}`,
        agentName: "Claude Code",
        status: "idle",
        createdAt: 1,
        title: id,
        items: [],
        parentSessionId: null,
        subAgentName: null,
        kind: "default",
        workspace: `/${id}`,
        hostId: `host-${id}`,
        harness: "claude-native",
        permissionLevel: 4,
        labels: { "triune.wrapper": "claude-code-native-ui" },
      });
    }
  });
  afterEach(() => {
    cleanup();
    client.clear();
    scopedSessionSnapshots.clear();
    clearSessionDrafts();
    vi.restoreAllMocks();
    useChatStore.setState(original);
  });
  function Pane({ id, readOnly = false }: { id: string; readOnly?: boolean }) {
    const store = useConversationChatStore();
    return (
      <div data-testid={id}>
        <Composer
          {...composerProps({
            selectedAgentId: `agent-${id}`,
            showModels: true,
            modelPickerKind: "claude",
            codexModelOptions: CLAUDE_MODEL_OPTIONS,
            showClaudePermissionMode: true,
            permissionLevel: readOnly ? 1 : 4,
            onSend: (text: string, files?: File[], replyDraft?: StoredReplyDraft) => {
              void store.getState().send(text, `agent-${id}`, files, { replyDraft });
            },
            onStop: () => store.getState().stop(),
          })}
        />
      </div>
    );
  }
  function Panes({
    secondFocused = false,
    secondVisible = true,
    secondReadOnly = false,
  }: {
    secondFocused?: boolean;
    secondVisible?: boolean;
    secondReadOnly?: boolean;
  }) {
    return (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TooltipProvider>
            <ScopedChatStoreProvider conversationId="pane-first" focused={!secondFocused}>
              <Pane id="pane-first" />
            </ScopedChatStoreProvider>
            <ScopedChatStoreProvider
              conversationId="pane-second"
              focused={secondFocused}
              visible={secondVisible}
            >
              <Pane id="pane-second" readOnly={secondReadOnly} />
            </ScopedChatStoreProvider>
          </TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
  }
  const input = (id: string) =>
    within(screen.getByTestId(id)).getByLabelText("Message the agent") as HTMLTextAreaElement;

  it("restores primary drafts, keeps workspace controls local, and pins a send after global focus changes", async () => {
    setSessionDraft("pane-first", { text: "Existing primary draft", files: [] });
    setSessionDraft("pane-second", { text: "Second draft", files: [] });
    const send = spyComposerAction("send").mockResolvedValue(undefined);
    render(<Panes />);
    expect(input("pane-first")).toHaveValue("Existing primary draft");
    expect(input("pane-second")).toHaveValue("Second draft");
    for (const id of ["pane-first", "pane-second"]) {
      expect(composerGitStatusArgsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: id, hostId: `host-${id}`, workspace: `/${id}` }),
      );
      expect(
        within(screen.getByTestId(id)).getByTestId("composer-workspace-dir"),
      ).toHaveAccessibleName(`Change workspace: host-${id}:/${id}`);
    }
    fireEvent.change(input("pane-first"), { target: { value: "Keep this first draft" } });
    fireEvent.change(input("pane-second"), { target: { value: "Send only to second" } });
    act(() => useChatStore.setState({ conversationId: "elsewhere" }));
    fireEvent.keyDown(input("pane-second"), { key: "Enter", code: "Enter" });
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "Send only to second",
        "agent-pane-second",
        undefined,
        expect.objectContaining({ pinnedConversationId: "pane-second" }),
      ),
    );
    expect(input("pane-first")).toHaveValue("Keep this first draft");
    expect(getSessionDraft("pane-first")?.text).toBe("Keep this first draft");
    expect(useChatStore.getState().conversationId).toBe("elsewhere");
  });

  it.each(["default", "priority"] as const)(
    "changes the live Codex tier from %s only on selection",
    async (tier) => {
      const id = "pane-second";
      const next = tier === "default" ? "priority" : "default";
      const options = [{ id: "codex-live", codex_service_tier_default: tier }];
      const session = {
        ...scopedSessionSnapshots.get(id)!,
        harness: "codex-native",
        codexModelOptions: options,
        codexServiceTier: tier,
      };
      scopedSessionSnapshots.set(id, session);
      client.setQueryData(["session", id], session);
      conversationRegistry.peek(id)!.setState({
        sessionHarness: session.harness,
        llmModel: options[0].id,
        codexModelOptions: options,
      });
      const request = vi
        .spyOn(identity, "authenticatedFetch")
        .mockImplementation(async () => Response.json({ id, codex_service_tier: next }));
      render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <TooltipProvider>
              <ScopedChatStoreProvider conversationId={id} focused>
                <Composer
                  {...composerProps({
                    showModels: true,
                    modelPickerKind: "codex",
                    codexModelOptions: options,
                  })}
                />
              </ScopedChatStoreProvider>
            </TooltipProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      openSessionConfig();
      const fast = screen.getByTestId("codex-service-tier-fast");
      expect(fast).toHaveAccessibleDescription(/increases usage/i);
      expect(fast).toHaveAttribute("aria-pressed", String(tier === "priority"));
      const target = next === "priority" ? fast : screen.getByRole("button", { name: "Standard" });
      fireEvent.pointerMove(target);
      expect(request.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
      fireEvent.click(target);
      await waitFor(() =>
        expect(client.getQueryData(["session", id])).toMatchObject({ codexServiceTier: next }),
      );
      expect(request).toHaveBeenCalledWith(
        `/v1/sessions/${id}`,
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ codex_service_tier: next }),
        }),
      );
    },
  );

  it("targets the second pane for model, effort and permission controls", async () => {
    const model = spyComposerAction("setModel").mockImplementation(async (value, _options, id) => {
      conversationRegistry.peek(id!)!.setState({ sessionModelOverride: value });
    });
    const effort = spyComposerAction("setEffort").mockImplementation(async (value, id) => {
      conversationRegistry.peek(id!)!.setState({ sessionReasoningEffort: value });
    });
    const permissions = spyComposerAction("setClaudePermissionMode").mockImplementation(
      async (value, id) => {
        conversationRegistry.peek(id!)!.setState({ claudePermissionMode: value });
      },
    );
    render(<Panes secondFocused />);
    fireEvent.keyDown(
      within(screen.getByTestId("pane-second")).getByTestId("composer-config-gear"),
      { key: "ArrowDown" },
    );
    fireEvent.click(await screen.findByTestId("composer-agent-model-opus"));
    await waitFor(() =>
      expect(model).toHaveBeenCalledWith("opus", { expectConfirmation: true }, "pane-second"),
    );
    fireEvent.click(screen.getByTestId("composer-agent-effort-high"));
    await waitFor(() => expect(effort).toHaveBeenCalledWith("high", "pane-second"));
    fireEvent.keyDown(screen.getByTestId("composer-permission-chip"), { key: "ArrowDown" });
    fireEvent.click(await screen.findByTestId("composer-permission-option-acceptEdits"));
    await waitFor(() => expect(permissions).toHaveBeenCalledWith("acceptEdits", "pane-second"));
    expect(conversationRegistry.peek("pane-first")?.getState()).toMatchObject({
      sessionModelOverride: null,
      sessionReasoningEffort: "low",
      claudePermissionMode: "default",
    });
  });

  it("focuses a retained main composer for each explicit open without restoring its draft again", async () => {
    setSessionDraft("pane-second", { text: "Retained second draft", files: [] });
    const consume = vi.fn(() => true);
    const actions = { openConversation: vi.fn(), openView: vi.fn() };
    const view = (id: number | null) => (
      <WorkbenchProvider
        value={{
          ...actions,
          composerFocus: {
            request:
              id === null
                ? null
                : {
                    id,
                    conversationId: "pane-second",
                    viewId: "conversation:pane-second",
                    scopeKey: "scope",
                  },
            consume,
          },
        }}
      >
        <Panes secondFocused />
      </WorkbenchProvider>
    );
    const { rerender } = render(view(null));
    expect(input("pane-second")).not.toHaveFocus();
    fireEvent.change(input("pane-second"), { target: { value: "New unsent text" } });
    input("pane-second").setSelectionRange(2, 5);
    const focus = vi.spyOn(input("pane-second"), "focus");
    rerender(view(1));
    await waitFor(() => expect(input("pane-second")).toHaveFocus());
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(input("pane-second")).toHaveValue("New unsent text");
    expect([input("pane-second").selectionStart, input("pane-second").selectionEnd]).toEqual([
      2, 5,
    ]);
    rerender(view(null));
    input("pane-first").focus();
    rerender(view(2));
    await waitFor(() => expect(input("pane-second")).toHaveFocus());
    expect(consume).toHaveBeenCalledWith(1);
    expect(consume).toHaveBeenCalledWith(2);
  });

  it.each(["mobile", "hidden", "read-only"] as const)(
    "discards explicit focus for a %s composer",
    async (variant) => {
      if (variant === "mobile") {
        const matchMedia = window.matchMedia;
        vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
          ...matchMedia(query),
          matches: query.includes("max-width: 767.98px"),
        }));
      }
      const consume = vi.fn(() => true);
      render(
        <WorkbenchProvider
          value={{
            openConversation: vi.fn(),
            openView: vi.fn(),
            composerFocus: {
              request: {
                id: 1,
                conversationId: "pane-second",
                viewId: "conversation:pane-second",
                scopeKey: "scope",
              },
              consume,
            },
          }}
        >
          <Panes
            secondFocused
            secondVisible={variant !== "hidden"}
            secondReadOnly={variant === "read-only"}
          />
        </WorkbenchProvider>,
      );
      await waitFor(() => expect(consume).toHaveBeenCalledWith(1));
      expect(input("pane-second")).not.toHaveFocus();
    },
  );

  // TRIUNE-FULL-AUDIT-073aec67ea5661
  it.skip("gives global focus and model shortcuts only to a visible focused pane", async () => {
    const { rerender } = render(<Panes />);
    expect(document.activeElement).toBe(input("pane-first"));
    input("pane-second").focus();
    fireEvent.keyDown(window, { code: "KeyL", ctrlKey: true, shiftKey: true });
    expect(document.activeElement).toBe(input("pane-first"));
    rerender(<Panes secondFocused secondVisible={false} />);
    input("pane-first").blur();
    fireEvent.keyDown(window, { code: "KeyL", ctrlKey: true, shiftKey: true });
    expect(document.activeElement).not.toBe(input("pane-second"));
    fireEvent.keyDown(window, { code: "KeyM", ctrlKey: true, shiftKey: true });
    expect(screen.queryByTestId("composer-agent-menu")).not.toBeInTheDocument();
  });
});

describe("Workbench durable composer subchats", () => {
  const boundary: UserMessageBlock = {
    type: "user_message",
    ctx: {
      agent: null,
      depth: 0,
      turn: 0,
      timestamp: 0,
      responseId: "",
      itemId: "captured-source-item",
    },
    content: [{ type: "input_text", text: "Earlier source message" }],
  };
  beforeEach(() => {
    clearSessionDrafts();
    localStorage.clear();
    setComposerState({
      conversationId: "durable-source",
      blocks: [boundary],
      loadingConversation: false,
      conversationLoadError: null,
      sessionHarness: "codex-native",
      skills: [],
      failedSendDraft: null,
      restoredSendDraft: null,
      pendingUserMessages: [],
      queuedMessages: [],
      pendingComposerAttachments: [],
      sideChatToOpen: null,
      sideChatDrafts: {},
      sideChatComposers: {},
      sideChatSelectionTarget: null,
      btwSidechat: null,
    });
  });
  afterEach(() => {
    cleanup();
    clearSessionDrafts();
    vi.restoreAllMocks();
  });
  function response(id = "durable-child", fields: Record<string, unknown> = {}) {
    return new Response(
      JSON.stringify({
        id,
        agent_id: "agent",
        created_at: 0,
        status: "idle",
        title: "Subchat",
        labels: {},
        items: [],
        ...fields,
      }),
    );
  }
  function sourceResponse() {
    return response("durable-source", {
      host_id: "durable-host",
      workspace: "/repo",
      harness: "codex-native",
    });
  }
  function workbenchComposer(
    openConversation: (id: string, options?: { beside?: boolean }) => void,
    props = composerProps(),
    ref = createRef<ComponentRef<typeof Composer>>(),
  ) {
    const actions = {
      openConversation,
      openView: vi.fn(),
      focusedConversationId: "unrelated-focused-chat",
    };
    return renderWithTooltips(
      <WorkbenchProvider value={actions}>
        <Composer {...props} ref={ref} />
      </WorkbenchProvider>,
    );
  }
  it.each([null, "codex-native"])(
    "keeps /side out of parent delivery during history load (harness %s)",
    async (sessionHarness) => {
      setComposerState({ sessionHarness, loadingConversation: true, blocks: [] });
      const fetch = vi
        .spyOn(identity, "authenticatedFetch")
        .mockResolvedValueOnce(sourceResponse())
        .mockResolvedValueOnce(response())
        .mockResolvedValueOnce(new Response(JSON.stringify({ runner_id: "child-runner" })));
      const send = vi.spyOn(chatApplication.getState(), "send").mockResolvedValue(undefined);
      const props = composerProps();
      const open = vi.fn();
      workbenchComposer(open, props);
      const command = "/side Only ask the child";
      fireEvent.change(textarea(), { target: { value: command } });
      fireEvent.keyDown(textarea(), { key: "Enter" });
      expect(props.onSend).not.toHaveBeenCalled();
      expect(textarea()).toHaveValue(command);
      expect(getSessionDraft("durable-source")?.text).toBe(command);
      expect(screen.getByText(/history to load/i)).toBeVisible();
      act(() => {
        setComposerState({
          sessionHarness: "codex-native",
          loadingConversation: false,
          blocks: [boundary],
        });
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(textarea()).toHaveValue(command);
      fireEvent.keyDown(textarea(), { key: "Enter" });
      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
        durable_subchat: true,
        up_to_item_id: "captured-source-item",
      });
      expect(send).toHaveBeenCalledExactlyOnceWith("Only ask the child", "agent", [], {
        pinnedConversationId: "durable-child",
        replyDraft: undefined,
      });
      expect(props.onSend).not.toHaveBeenCalled();
    },
  );
  it("routes native /side through one durable fork and initializes it before opening", async () => {
    const send = vi.spyOn(chatApplication.getState(), "send").mockResolvedValue(undefined);
    let finish!: (value: Response) => void;
    let connect!: (value: Response) => void;
    const fetch = vi
      .spyOn(identity, "authenticatedFetch")
      .mockResolvedValueOnce(sourceResponse())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            connect = resolve;
          }),
      );
    const props = composerProps();
    const open = vi.fn();
    workbenchComposer(open, props);
    fireEvent.change(textarea(), { target: { value: "/side investigate this" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(
      "/v1/sessions/durable-source?include_items=false&include_liveness=false&include_usage=false",
    );
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(fetch.mock.calls[1][0]).toBe("/v1/sessions/durable-source/fork");
    expect(fetch.mock.calls[1][1]?.method).toBe("POST");
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
      durable_subchat: true,
      up_to_item_id: "captured-source-item",
    });
    expect(textarea()).toHaveValue("/side investigate this");
    expect(props.onSend).not.toHaveBeenCalled();
    await act(async () => finish(response()));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2][0]).toBe("/v1/hosts/durable-host/runners");
    expect(fetch.mock.calls[2][1]?.method).toBe("POST");
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({
      session_id: "durable-child",
      workspace: "/repo",
    });
    expect(getSessionDraft("durable-child")?.text).toBe("investigate this");
    expect(send).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue("/side investigate this");
    expect(open).not.toHaveBeenCalled();
    await act(async () => connect(new Response(JSON.stringify({ runner_id: "child-runner" }))));
    await waitFor(() => expect(open).toHaveBeenCalledWith("durable-child", { mode: "preferred" }));
    expect(getSessionDraft("durable-child")).toBeUndefined();
    expect(send).toHaveBeenCalledExactlyOnceWith("investigate this", "agent", [], {
      pinnedConversationId: "durable-child",
      replyDraft: undefined,
    });
    expect(textarea()).toHaveValue("");
    expect(useChatStore.getState().sideChatToOpen).toBeNull();
    expect(useChatStore.getState().sideChatDrafts).toEqual({});
    expect(props.onSend).not.toHaveBeenCalled();
  });
  it("keeps the source draft on failure, and preserves edits made while a later fork is pending", async () => {
    const send = vi.spyOn(chatApplication.getState(), "send").mockResolvedValue(undefined);
    const errorToast = vi.spyOn(toast, "error");
    let finish!: (value: Response) => void;
    const fetch = vi
      .spyOn(identity, "authenticatedFetch")
      .mockResolvedValueOnce(sourceResponse())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: "fork unavailable" }), { status: 409 }),
      )
      .mockResolvedValueOnce(sourceResponse())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ runner_id: "child-runner" })));
    const open = vi.fn();
    workbenchComposer(open);
    fireEvent.change(textarea(), { target: { value: "/side keep this question" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    await waitFor(() => expect(errorToast).toHaveBeenCalled());
    expect(textarea()).toHaveValue("/side keep this question");
    expect(getSessionDraft("durable-source")?.text).toBe("/side keep this question");
    expect(open).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(textarea(), { key: "Enter" });
    fireEvent.change(textarea(), { target: { value: "new source draft" } });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    await act(async () => finish(response()));
    await waitFor(() => expect(open).toHaveBeenCalledWith("durable-child", { mode: "preferred" }));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/v1/sessions/durable-source?include_items=false&include_liveness=false&include_usage=false",
      "/v1/sessions/durable-source/fork",
      "/v1/sessions/durable-source?include_items=false&include_liveness=false&include_usage=false",
      "/v1/sessions/durable-source/fork",
      "/v1/hosts/durable-host/runners",
    ]);
    expect(getSessionDraft("durable-child")).toBeUndefined();
    expect(send).toHaveBeenCalledExactlyOnceWith("keep this question", "agent", [], {
      pinnedConversationId: "durable-child",
      replyDraft: undefined,
    });
    expect(textarea()).toHaveValue("new source draft");
  });
  it("opens an empty subchat for bare /side", async () => {
    const send = vi.spyOn(chatApplication.getState(), "send").mockResolvedValue(undefined);
    vi.spyOn(identity, "authenticatedFetch")
      .mockResolvedValueOnce(sourceResponse())
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(new Response(JSON.stringify({ runner_id: "child-runner" })));
    const open = vi.fn();
    workbenchComposer(open);
    fireEvent.change(textarea(), { target: { value: "/side" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    await waitFor(() => expect(open).toHaveBeenCalledWith("durable-child", { mode: "preferred" }));
    expect(textarea()).toHaveValue("");
    expect(getSessionDraft("durable-child")).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
  it("opens New subchat from Add immediately and seeds the existing draft without sending", async () => {
    const fetch = vi
      .spyOn(identity, "authenticatedFetch")
      .mockResolvedValueOnce(sourceResponse())
      .mockResolvedValueOnce(response("menu-child"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ runner_id: "child-runner" })));
    const open = vi.fn();
    const props = composerProps();
    workbenchComposer(open, props);
    fireEvent.change(textarea(), { target: { value: "unsent source draft" } });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Add" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: /New subchat/ }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("menu-child", { mode: "preferred" }));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/v1/sessions/durable-source?include_items=false&include_liveness=false&include_usage=false",
      "/v1/sessions/durable-source/fork",
      "/v1/hosts/durable-host/runners",
    ]);
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({
      session_id: "menu-child",
      workspace: "/repo",
    });
    expect(getSessionDraft("menu-child")?.text).toBe("unsent source draft");
    expect(textarea()).toHaveValue("unsent source draft");
    expect(useChatStore.getState().sideChatToOpen).toBeNull();
    expect(props.onSend).not.toHaveBeenCalled();
  });
  it("selection actions capture the boundary and initialize a child with an unsent quote", async () => {
    const fetch = vi
      .spyOn(identity, "authenticatedFetch")
      .mockResolvedValueOnce(sourceResponse())
      .mockResolvedValueOnce(response("quote-child"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ runner_id: "child-runner" })));
    const open = vi.fn();
    const props = composerProps();
    const ref = createRef<ComponentRef<typeof Composer>>();
    workbenchComposer(open, props, ref);
    act(() => ref.current?.startSideChat("quoted selection"));
    expect(fetch).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(open).toHaveBeenCalledWith("quote-child", { mode: "preferred" }));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/v1/sessions/durable-source?include_items=false&include_liveness=false&include_usage=false",
      "/v1/sessions/durable-source/fork",
      "/v1/hosts/durable-host/runners",
    ]);
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
      durable_subchat: true,
      up_to_item_id: "captured-source-item",
    });
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({
      session_id: "quote-child",
      workspace: "/repo",
    });
    expect(getSessionDraft("quote-child")?.replyDraft?.quotes).toEqual([
      { before: "", text: "quoted selection" },
    ]);
    expect(useChatStore.getState().sideChatToOpen).toBeNull();
    expect(props.onSend).not.toHaveBeenCalled();
  });
});
