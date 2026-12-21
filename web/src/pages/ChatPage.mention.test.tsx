// Modified for Triune.
import type * as UseWorkspaceChangedFilesModule from "@/hooks/useWorkspaceChangedFiles";
import type * as UseSessionModule from "@/hooks/useSession";
import type * as UseHostsModule from "@/hooks/useHosts";
import type * as RunnerHealthProviderModule from "@/hooks/RunnerHealthProvider";
import type * as AgentLabelsModule from "@/lib/agentLabels";
import type * as UseChildSessionsModule from "@/hooks/useChildSessions";
import type * as UseHarnessInventoryModule from "@/hooks/useHarnessInventory";
import type * as ContextReferencesModule from "@/lib/contextReferences";

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useChatStore } from "@/store/chatStore";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { WorkspaceFile } from "@/hooks/useWorkspaceChangedFiles";
import { searchReferenceChats } from "@/lib/contextReferences";

// Drill-down "@"-mention browses one directory at a time, so the test stubs
// both sources: the root listing (useWorkspaceAllFiles) and the per-directory
// listing (useWorkspaceDirectory). Root holds a "src" folder + a file; "src"
// holds two nested files reachable only by opening it.
//
// Mock returns read from mutable hoisted state so a single test can flip a
// listing to "still loading" or swap in a larger set, without re-mocking the
// module. ``resetWorkspaceMock`` (called in beforeEach) restores the defaults.
const ws = vi.hoisted(() => ({
  rootEntries: [] as unknown[],
  srcEntries: [] as unknown[],
  rootLoading: false,
  dirLoading: false,
}));
const ROOT_ENTRIES: WorkspaceFile[] = [
  { path: "src", name: "src", type: "directory", bytes: null, modified_at: null },
  { path: "readme.md", name: "readme.md", type: "file", bytes: 10, modified_at: null },
];
const SRC_ENTRIES: WorkspaceFile[] = [
  { path: "src/server.ts", name: "server.ts", type: "file", bytes: 10, modified_at: null },
  { path: "src/client.ts", name: "client.ts", type: "file", bytes: 10, modified_at: null },
];
function resetWorkspaceMock() {
  ws.rootEntries = ROOT_ENTRIES;
  ws.srcEntries = SRC_ENTRIES;
  ws.rootLoading = false;
  ws.dirLoading = false;
}
vi.mock("@/hooks/useWorkspaceChangedFiles", async (importOriginal) => {
  const actual = await importOriginal<typeof UseWorkspaceChangedFilesModule>();
  return {
    ...actual,
    useWorkspaceAllFiles: () => ({
      data: { available: true, data: ws.rootEntries },
      isLoading: ws.rootLoading,
    }),
    useWorkspaceDirectory: (_conv: string | undefined, dirPath: string | null) => ({
      data: dirPath === "src" ? ws.srcEntries : undefined,
      isLoading: ws.dirLoading,
    }),
    useWorkspaceEnvironment: () => ({ isLoading: false }),
  };
});
vi.mock("@/lib/contextReferences", async (importOriginal) => ({
  ...(await importOriginal<typeof ContextReferencesModule>()),
  searchReferenceChats: vi.fn(),
}));
const emptyChatPage = { data: [], has_more: false, next_cursor: null };

// ComposerStatusLine's PR link reads GitHub info via a TanStack query; stub it
// (default: no PR) so bare Composer renders don't need a QueryClientProvider.
vi.mock("@/hooks/usePullRequests", () => ({
  usePullRequestInfo: () => ({ data: undefined }),
}));
vi.mock("@/hooks/useComposerGitStatus", () => ({
  useComposerGitStatus: () => ({ branchState: "unknown", prCount: 0 }),
}));
vi.mock("@/hooks/useSkills", () => ({
  useSkills: () => ({ skills: [], skillsStatus: "ready", refetch: vi.fn() }),
}));
vi.mock("@/hooks/useHarnessInventory", async (importOriginal) => ({
  ...(await importOriginal<typeof UseHarnessInventoryModule>()),
  useHostMcpServers: () => ({ data: [], isLoading: false, isError: false }),
}));
vi.mock("@/hooks/useChildSessions", async (importOriginal) => ({
  ...(await importOriginal<typeof UseChildSessionsModule>()),
  useChildSessions: () => ({ children: [] }),
  useChildUpdatedAt: () => undefined,
}));
// HostBadge now renders in the composer's status-line tray and reads the
// session's host binding via TanStack Query. Stub the hooks so it self-hides
// (no host bound) without needing a QueryClient provider around these renders.
vi.mock("@/hooks/useSession", async (importOriginal) => ({
  ...(await importOriginal<typeof UseSessionModule>()),
  useSession: () => ({ session: { hostId: null }, isLoading: false, error: null }),
}));
vi.mock("@/hooks/useHosts", async (importOriginal) => ({
  ...(await importOriginal<typeof UseHostsModule>()),
  useHosts: () => ({ data: [] }),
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

import { Composer, detectMentionAt, mentionMarkerFor } from "./ChatPage";

function composerProps(overrides: Partial<Parameters<typeof Composer>[0]> = {}) {
  return {
    status: "idle" as const,
    isWorking: false,
    disabled: false,
    onSend: vi.fn(),
    onNewSession: vi.fn(),
    onStop: vi.fn(),
    agents: undefined,
    agentsLoading: false,
    selectedAgentId: null,
    onSelectAgent: vi.fn(),
    permissionLevel: null,
    readOnlyReason: null,
    effortLevels: ["low", "medium", "high"] as const,
    showEffort: true,
    showModels: false,
    modelPickerKind: null,
    codexModelOptions: [],
    showCodexPlanMode: false,
    ...overrides,
  };
}

function textarea() {
  return screen.getByLabelText("Message the agent") as HTMLTextAreaElement;
}

/** Type `text` into the composer with the caret at the end. */
function type(text: string) {
  const input = textarea();
  if (input instanceof HTMLTextAreaElement) {
    fireEvent.change(input, { target: { value: text, selectionStart: text.length } });
  } else {
    fireEvent.paste(input, { clipboardData: { files: [], items: [], getData: () => text } });
  }
}

function renderWithTooltips(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(() => client.clear());
  return render(<TooltipProvider>{ui}</TooltipProvider>, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    ),
  });
}

describe("detectMentionAt", () => {
  // TRIUNE-FULL-AUDIT-c3aa012815968f
  it.skip("triggers on an @ at line start", () => {
    expect(detectMentionAt("@ser", 4)).toEqual({ query: "ser", start: 0, end: 4 });
  });

  // TRIUNE-FULL-AUDIT-536cada3ed5cd2
  it.skip("triggers on an @ after whitespace, capturing only the token", () => {
    expect(detectMentionAt("look @src/cli", 13)).toEqual({ query: "src/cli", start: 5, end: 13 });
  });

  // TRIUNE-FULL-AUDIT-1fb09dd5711266
  it.skip("does NOT trigger when the @ is glued to a preceding word (e.g. an email)", () => {
    // WHY: "me@host" is an email, not a mention — gluing to a word must not
    // open the file browser mid-typing.
    expect(detectMentionAt("me@host", 7)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-ac816c51321cb8
  it.skip("includes spaces but stops at a newline", () => {
    expect(detectMentionAt("@Design review ", 15)).toEqual({
      query: "Design review ",
      start: 0,
      end: 15,
    });
    expect(detectMentionAt("@Design\n", 8)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-46e52fe1d60795
  it.skip("reads the token at the caret, ignoring text after it (mid-token edit)", () => {
    // WHY: the user can move the caret back into a token to refine it; only the
    // text up to the caret defines the active query, never the trailing text.
    expect(detectMentionAt("@server.ts and more", 4)).toEqual({
      query: "ser",
      start: 0,
      end: 4,
    });
  });

  // TRIUNE-FULL-AUDIT-070edffec93579
  it.skip("triggers after a newline (the @ sits at the start of a later line)", () => {
    // WHY: ^ anchors to the start of the sliced string, but a preceding newline
    // counts as \s, so an "@" beginning a second line still triggers.
    expect(detectMentionAt("hello\n@src", 10)).toEqual({ query: "src", start: 6, end: 10 });
  });

  // TRIUNE-FULL-AUDIT-dcd5fa3ed22cf7
  it.skip("triggers on a bare '@/' (root-relative path opener)", () => {
    expect(detectMentionAt("@/", 2)).toEqual({ query: "/", start: 0, end: 2 });
  });

  // TRIUNE-FULL-AUDIT-878f174c15271a
  it.skip("captures only the LAST @ when several appear", () => {
    // WHY: a second "@" after whitespace starts a fresh token; an earlier one
    // in the line must not bleed into the query.
    expect(detectMentionAt("@a @b", 5)).toEqual({ query: "b", start: 3, end: 5 });
  });
});

describe("mentionMarkerFor", () => {
  // Wording is load-bearing: codex echoes its own "[Attached file: …]" form
  // back in the mirrored transcript, while claude/pi/cursor use "[Attached: …]".
  // TRIUNE-FULL-AUDIT-84942e33c4365e
  it.skip("uses the 'Attached file:' wording for codex", () => {
    expect(mentionMarkerFor("codex-native", "src/a.ts")).toBe("[Attached file: src/a.ts]");
  });

  // TRIUNE-FULL-AUDIT-9df2aa2bdb7634
  it.skip("uses the plain 'Attached:' wording for claude/pi/cursor", () => {
    expect(mentionMarkerFor("claude-native", "src/a.ts")).toBe("[Attached: src/a.ts]");
    expect(mentionMarkerFor("pi-native", "src/a.ts")).toBe("[Attached: src/a.ts]");
    expect(mentionMarkerFor("cursor-native", "src/a.ts")).toBe("[Attached: src/a.ts]");
  });

  // TRIUNE-FULL-AUDIT-e6560faa81b13b
  it.skip("resolves an aliased harness through the registry, not a raw string compare", () => {
    // WHY (H6): "native-pi" is a reversed spelling the registry folds to
    // "pi-native"; routing through nativeCodingAgentForHarness means it still
    // produces the plain wording rather than being treated as unknown.
    // (The codex reversed form "native-codex" is NOT in the frontend alias map
    // — aligning that map with the server is M10, out of this staged scope.)
    expect(mentionMarkerFor("native-pi", "a.ts")).toBe("[Attached: a.ts]");
  });

  // TRIUNE-FULL-AUDIT-2e34b0fd68c4c9
  it.skip("falls back to the plain wording for a null / unknown harness", () => {
    // WHY (L11): the drain effect can apply a queued chip before sessionHarness
    // resolves, so mentionMarkerFor(null, …) must not throw and must pick a
    // sane default.
    expect(mentionMarkerFor(null, "a.ts")).toBe("[Attached: a.ts]");
    expect(mentionMarkerFor("some-sdk-harness", "a.ts")).toBe("[Attached: a.ts]");
  });
});

describe("Composer @-file-mention browser (native sessions)", () => {
  // Each test gets a fresh conversation id and a cleared draft store: the
  // module-scoped ``sessionDrafts`` map (persisted to localStorage) is keyed by
  // conversationId, so reusing one id leaks an unsent "@…" draft into the next
  // test's freshly-mounted composer, which then re-derives the wrong mention
  // state (L12). Distinct ids keep every test self-contained.
  let convSeq = 0;
  beforeEach(() => {
    resetWorkspaceMock();
    vi.mocked(searchReferenceChats).mockReset().mockResolvedValue(emptyChatPage);
    localStorage.clear();
    useChatStore.setState({
      conversationId: `conv_test_${++convSeq}`,
      sessionHarness: "claude-native",
      pendingComposerAttachments: [],
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // TRIUNE-FULL-AUDIT-04a245e18ce72f
  it.skip("lists the root directory's folders and files when '@' is typed", () => {
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@");
    expect(screen.getByRole("button", { name: "src/" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "readme.md" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-814ec35963683f
  it.skip("gives Shift+Tab to the open menu before the permission-mode shortcut", async () => {
    const { setClaudePermissionMode } = useChatStore.getState();
    // Zustand copies the spy into later states, so put the real setter back.
    onTestFinished(() =>
      useChatStore.setState({ setClaudePermissionMode, claudePermissionMode: "" }),
    );
    useChatStore.setState({ claudePermissionMode: "default" });
    const setMode = vi
      .spyOn(useChatStore.getState(), "setClaudePermissionMode")
      .mockResolvedValue(undefined);
    renderWithTooltips(<Composer {...composerProps({ showClaudePermissionMode: true })} />);
    type("@");
    expect(screen.getByRole("button", { name: "readme.md" })).toBeInTheDocument();

    fireEvent.keyDown(textarea(), { key: "Tab", shiftKey: true });
    expect(screen.getByText("src/")).toBeInTheDocument();
    expect(setMode).not.toHaveBeenCalled();

    // Attaching a folder closes the menu, so the next press cycles the mode.
    fireEvent.keyDown(textarea(), { key: "Tab", shiftKey: true });
    await waitFor(() => expect(setMode).toHaveBeenCalledWith("auto"));
  });

  // TRIUNE-FULL-AUDIT-cf41b0dda09dfa
  it.skip("opens a folder to reveal nested files, then delivers the chosen file", async () => {
    const onSend = vi.fn();
    renderWithTooltips(<Composer {...composerProps({ onSend })} />);

    type("@src");
    // Nested files are NOT visible until the folder is opened (drill-down).
    expect(screen.queryByRole("button", { name: "server.ts" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "src/" }));

    // Now inside src: nested files appear.
    fireEvent.click(screen.getByRole("button", { name: "server.ts" }));
    expect(screen.getByText("src/server.ts")).toBeInTheDocument();

    await Promise.resolve();
    type(" explain this");
    fireEvent.submit(textarea().closest("form")!);

    // The WHY: the agent reads the on-disk nested file from this exact marker.
    // No File is uploaded (second arg undefined).
    expect(onSend).toHaveBeenCalledWith("[Attached: src/server.ts] explain this", undefined);
  });

  // TRIUNE-FULL-AUDIT-79244fd991a392
  it.skip("attaches a whole folder as a single trailing-slash marker", async () => {
    const onSend = vi.fn();
    renderWithTooltips(<Composer {...composerProps({ onSend })} />);

    type("@src");
    fireEvent.click(screen.getByLabelText("Attach whole folder src"));
    expect(screen.getByText("src/")).toBeInTheDocument();

    await Promise.resolve();
    type(" review the module");
    fireEvent.submit(textarea().closest("form")!);

    // A folder is delivered with a trailing "/" so the agent opens the dir.
    expect(onSend).toHaveBeenCalledWith("[Attached: src/] review the module", undefined);
  });

  // TRIUNE-FULL-AUDIT-8d3938eb40575b
  it.skip.each([
    ["claude-native", "[Attached: src/server.ts] go"],
    ["pi-native", "[Attached: src/server.ts] go"],
    ["cursor-native", "[Attached: src/server.ts] go"],
    ["codex-native", "[Attached file: src/server.ts] go"],
  ])("delivers the harness-correct marker on %s", async (harness, expected) => {
    useChatStore.setState({ sessionHarness: harness });
    const onSend = vi.fn();
    renderWithTooltips(<Composer {...composerProps({ onSend })} />);
    type("@src");
    fireEvent.click(screen.getByRole("button", { name: "src/" }));
    fireEvent.click(screen.getByRole("button", { name: "server.ts" }));
    await Promise.resolve();
    type(" go");
    fireEvent.submit(textarea().closest("form")!);
    expect(onSend).toHaveBeenCalledWith(expected, undefined);
  });

  // TRIUNE-FULL-AUDIT-808f18082745b0
  it.skip("drains a file-viewer 'Attach to agent' line range into a chip and marker", () => {
    const onSend = vi.fn();
    // Simulate the file viewer's button having queued a line span.
    useChatStore.setState({
      pendingComposerAttachments: [
        { path: "bob-max-gain/docker-compose.yml", isDir: false, lineRange: { start: 2, end: 9 } },
      ],
    });
    renderWithTooltips(<Composer {...composerProps({ onSend })} />);

    // The composer drained the queue into a chip showing the path + lines
    // (the line span renders in its own node so it never truncates away)...
    expect(screen.getByText("bob-max-gain/docker-compose.yml")).toBeInTheDocument();
    expect(screen.getByText(":2-9")).toBeInTheDocument();
    // ...and the store queue was cleared so it can't double-apply.
    expect(useChatStore.getState().pendingComposerAttachments).toEqual([]);

    type("explain this service");
    fireEvent.submit(textarea().closest("form")!);

    // Delivered as "path:start-end" inside the marker so the agent reads
    // exactly those lines.
    expect(onSend).toHaveBeenCalledWith(
      "[Attached: bob-max-gain/docker-compose.yml:2-9]\n\nexplain this service",
      undefined,
    );
  });

  // TRIUNE-FULL-AUDIT-3cde9e3a4fbe0e
  it.skip("does NOT show the mention menu on non-native (in-process SDK) harnesses", () => {
    useChatStore.setState({ sessionHarness: "claude-sdk" });
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@src");
    expect(screen.queryByRole("button", { name: "src/" })).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-e14bc22317ed11
  it.skip("opens the menu on an aliased native harness (native-pi → pi-native)", () => {
    // WHY (H6): the composer's "@" gate and the file viewer's attach gate must
    // agree on "is this native?". Both now resolve through the agent registry,
    // which folds the reversed "native-pi" spelling — a literal string compare
    // would open the viewer's attach button but leave "@" dead here.
    useChatStore.setState({ sessionHarness: "native-pi" });
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@");
    expect(screen.getByRole("button", { name: "src/" })).toBeInTheDocument();
  });

  // ── Keyboard navigation (H4) ────────────────────────────────────────────
  // The slash menu has keyboard tests; the mention menu's Arrow/Enter/Tab/Esc
  // branches were entirely uncovered, so a regression would pass silently.

  // TRIUNE-FULL-AUDIT-24d04f55e8d765
  it.skip("ArrowDown moves to the next row and Enter acts on the highlighted one", () => {
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@");
    const ta = textarea();
    // Row 0 (src, folders-first) is preselected; move to row 1 (readme.md).
    fireEvent.keyDown(ta, { key: "ArrowDown" });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(screen.getByText("readme.md")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-7a707542574758
  it.skip("ArrowUp from the top row wraps to the last row", () => {
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@");
    // From row 0, ArrowUp wraps to the last row (readme.md), not -1.
    fireEvent.keyDown(textarea(), { key: "ArrowUp" });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(screen.getByText("readme.md")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-600afb46dc6f9c
  it.skip("Enter on a directory row drills in rather than attaching", () => {
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@");
    // Row 0 is the "src" folder: Enter must open it (reveal nested files), and
    // must NOT produce a chip — drilling is navigation, not attachment. (The
    // token becomes "@src/" in the textarea; a chip would instead surface a
    // "Remove src" button, which must be absent.)
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(screen.getByRole("button", { name: "server.ts" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Remove src")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-5bf992c2c857ca
  it.skip("Tab attaches the highlighted folder as a whole-directory unit", () => {
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@");
    // Tab on the "src" folder attaches it as a unit (trailing-slash chip),
    // distinct from Enter's drill-in.
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(screen.getByText("src/")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-ce551af396e9e6
  it.skip("Escape closes the mention menu", () => {
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@");
    expect(screen.getByRole("button", { name: "src/" })).toBeInTheDocument();
    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(screen.queryByRole("button", { name: "src/" })).not.toBeInTheDocument();
    type("@s");
    expect(document.querySelector("[data-context-reference-picker]")).toBeNull();
    type("@s @src");
    expect(screen.getByRole("button", { name: "src/" })).toBeVisible();
  });

  // ── Chip lifecycle + dedup (M8, M2) ──────────────────────────────────────

  // TRIUNE-FULL-AUDIT-b0039a52c4f616
  it.skip("removes a tagged chip when its ✕ is clicked", () => {
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@");
    fireEvent.click(screen.getByRole("button", { name: "readme.md" }));
    expect(screen.getByText("readme.md")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Remove readme.md"));
    expect(screen.queryByText("readme.md")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-f3072088859da0
  it.skip("keeps repeated selections of the same file at both insertion points", async () => {
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@");
    fireEvent.click(screen.getByRole("button", { name: "readme.md" }));
    await Promise.resolve();
    type("@");
    fireEvent.click(screen.getByRole("button", { name: "readme.md" }));
    // Each selection is an independently removable occurrence.
    expect(screen.getAllByText("readme.md")).toHaveLength(2);
  });

  // TRIUNE-FULL-AUDIT-0e0d1a976344ec
  it.skip("keeps two distinct line ranges of the same file as separate chips", () => {
    // WHY (M2): the dedup key is path + dir-ness + line range, NOT path alone.
    // A path-only key would silently drop the second range — but two ranges of
    // one file are genuinely distinct attachments the agent should receive.
    useChatStore.setState({
      pendingComposerAttachments: [
        { path: "a.ts", isDir: false, lineRange: { start: 2, end: 9 } },
        { path: "a.ts", isDir: false, lineRange: { start: 20, end: 30 } },
      ],
    });
    renderWithTooltips(<Composer {...composerProps()} />);
    expect(screen.getAllByText("a.ts")).toHaveLength(2);
    expect(screen.getByText(":2-9")).toBeInTheDocument();
    expect(screen.getByText(":20-30")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-ad0b15503a63a7
  it.skip("collapses identical queued attachments to one chip on drain", () => {
    // The store dedups on insert, but the drain must also dedup within a batch
    // (and against already-tagged chips) so a duplicated queue can't double up.
    useChatStore.setState({
      pendingComposerAttachments: [
        { path: "a.ts", isDir: false, lineRange: { start: 2, end: 9 } },
        { path: "a.ts", isDir: false, lineRange: { start: 2, end: 9 } },
      ],
    });
    renderWithTooltips(<Composer {...composerProps()} />);
    expect(screen.getAllByText(":2-9")).toHaveLength(1);
  });

  // ── Dismissal + loading feedback (M3, M1, M6) ─────────────────────────────

  // TRIUNE-FULL-AUDIT-9c901461dc4488
  it.skip("dismisses the menu when the textarea loses focus", () => {
    // WHY (M3): the menu's visibility derives from the caret on change; without
    // a blur dismiss it lingers when the user clicks a chip ✕ or another field.
    renderWithTooltips(<Composer {...composerProps()} />);
    type("@");
    expect(screen.getByRole("button", { name: "src/" })).toBeInTheDocument();
    fireEvent.blur(textarea());
    expect(screen.queryByRole("button", { name: "src/" })).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-d6b4d2b1868448
  it.skip("waits for the file listing even after chat search returns empty", async () => {
    ws.rootLoading = true;
    ws.rootEntries = [];
    const onSend = vi.fn();
    const props = composerProps({ onSend });
    const view = renderWithTooltips(<Composer {...props} />);
    type("@comp");
    await act(async () => {});
    expect(screen.getByLabelText("Loading files…")).toBeInTheDocument();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    ws.rootLoading = false;
    view.rerender(
      <TooltipProvider>
        <Composer {...props} onSend={vi.fn()} />
      </TooltipProvider>,
    );
    expect(screen.getByText("No matching references")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-7c90f2aaf86521
  it.skip("guards pending Enter and lets the composer send a settled zero-match query", async () => {
    let finish!: (page: typeof emptyChatPage) => void;
    vi.mocked(searchReferenceChats).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const onSend = vi.fn();
    renderWithTooltips(<Composer {...composerProps({ onSend })} />);
    type("ping @no match");
    expect(screen.getByLabelText("Loading mentions…")).toBeInTheDocument();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    await act(() => finish(emptyChatPage));
    expect(screen.queryByLabelText("Loading mentions…")).not.toBeInTheDocument();
    expect(screen.getByText("No matching references")).toBeVisible();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("ping @no match", undefined);
    expect(screen.queryByText("No matching references")).toBeNull();
  });

  it("recovers a nested file after a typo and respects Escape on an empty picker", async () => {
    const user = userEvent.setup();
    renderWithTooltips(<Composer {...composerProps()} />);
    const input = textarea();
    await user.type(input, "@src/ser");
    expect(screen.getByRole("option")).toHaveTextContent("server.ts");
    await user.keyboard("xx");
    expect(await screen.findByText("No matching references")).toBeVisible();
    for (const key of ["ArrowUp", "ArrowDown", "Tab"])
      expect(fireEvent.keyDown(input, { key })).toBe(true);
    await user.keyboard("{Backspace}");
    expect(await screen.findByText("No matching references")).toBeVisible();
    await user.keyboard("{Backspace}");
    expect(screen.getByRole("option")).toHaveTextContent("server.ts");
    await user.keyboard("x");
    await screen.findByText("No matching references");
    await user.keyboard("{Escape}");
    expect(screen.queryByText("No matching references")).toBeNull();
    await user.keyboard("{Backspace}");
    expect(screen.queryByRole("option")).toBeNull();
    await user.keyboard(" @read");
    expect(screen.getByRole("option")).toHaveTextContent("readme.md");
  });

  it("restores multiword chat matches on correction and closes on selection", async () => {
    vi.mocked(searchReferenceChats).mockImplementation(async (query) => ({
      ...emptyChatPage,
      data: query === "Design review" ? [{ id: "design", title: query, parent_id: null }] : [],
    }));
    renderWithTooltips(<Composer {...composerProps()} />);
    type("See @Design review");
    expect(await screen.findByRole("option")).toHaveTextContent("Design review");
    type("See @Design reviewx");
    await screen.findByText("No matching references");
    type("See @Design review");
    expect(await screen.findByRole("option")).toHaveTextContent("Design review");
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(screen.getByRole("link", { name: "Design review" })).toBeVisible();
    expect(screen.queryByRole("option")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-f5d48c7bd23679
  it.skip("continues a chat search across spaces and replaces only the query at the caret", async () => {
    const onSend = vi.fn();
    vi.mocked(searchReferenceChats).mockResolvedValue({
      ...emptyChatPage,
      data: [{ id: "design-chat", title: "Design review", parent_id: null }],
    });
    renderWithTooltips(<Composer {...composerProps({ onSend })} />);
    type("See this for details");
    const input = textarea();
    input.focus();
    fireEvent.change(input, {
      target: { value: "See @Design this for details", selectionStart: 11, selectionEnd: 11 },
    });
    await screen.findByRole("button", { name: "Design review" });
    expect(searchReferenceChats).toHaveBeenLastCalledWith(
      "Design",
      false,
      expect.any(AbortSignal),
      undefined,
      false,
    );
    fireEvent.change(input, {
      target: {
        value: "See @Design review this for details",
        selectionStart: 18,
        selectionEnd: 18,
      },
    });
    await screen.findByRole("button", { name: "Design review" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("link", { name: "Design review" })).toBeVisible();
    fireEvent.submit(input.closest("form")!);
    expect(onSend).toHaveBeenCalledWith(
      `See [Design review](<${window.location.origin}/c/design-chat>) this for details`,
      undefined,
    );
  });
});
