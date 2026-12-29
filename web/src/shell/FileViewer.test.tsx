// Modified for Triune; inherited notices remain applicable.
import { useFileContentReader } from "./FileContentReader";
import { CompanionContext } from "@/mobile/CompanionContext";
// Tests for FileViewer's comments-panel open/close semantics and URL sync:
//
//   1. Panel stays closed on fresh open regardless of whether the file has comments.
//   2. Panel stays closed on fresh open when the file has no comments.
//   3. Arrow navigation preserves panel-open state (open → file with no comments).
//   4. Arrow navigation preserves panel-closed state (closed → file with comments).
//   5. Late query resolution does NOT override a user's manual toggle (race condition).
//   6. ?diff=1 URL param initializes diff view on open.
//   7. Toggling diff on writes ?diff=1 to URL.
//   8. Toggling diff off removes ?diff from URL.
//   9. ?comment=<id> URL param applies linked comment and clears the param.
//  10. ?comment= with unknown ID leaves panel closed and param intact.
//  11. Copy-link button is present in the header.
//  12. Comments are marked seen (inbox-clearing registry) only while the
//      comments panel is open — never from merely opening the file.

import type * as CommentSenderModule from "@/hooks/CommentSenderContext";
import type * as TerminalsModule from "@/hooks/useTerminals";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import type { CommentsPanelProps } from "./CommentsPanel";
import { WorkbenchWorkspaceProvider } from "@/lib/workbenchWorkspace";
import userEvent from "@testing-library/user-event";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useSearchParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "@/lib/notifications";
import { visibleNotificationTitles } from "@/test/visibleNotificationTitles";
import { copyText } from "@/lib/clipboard";
import { readFilesPanelPreferences, writeFilesPanelPreferences } from "@/lib/filesPanelPreferences";
import type { Comment } from "@/hooks/useComments";
import { isFilePositionPending } from "./filePositionState";
import * as identity from "@/lib/identity";

const { codeViewerRenders, codeViewerImports } = vi.hoisted(() => ({
  codeViewerRenders: vi.fn(),
  codeViewerImports: vi.fn(),
}));
const { changedFilesFixture, agentFileDiffMock } = vi.hoisted(() => ({
  changedFilesFixture: [
    { path: "file1.py", bytes: 10, modified_at: null, name: "file1.py", status: "modified" },
  ],
  agentFileDiffMock: vi.fn(() => ({
    data: { before: "turn-before", after: "turn-after", coverage: "unknown" },
  })),
}));

vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn(() => Promise.resolve()) }));
vi.mock("@/lib/notifications", async (original) => ({
  ...(await original<typeof NotificationsModule>()),
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() },
}));

// ── Mock heavy child components ───────────────────────────────────────────────

vi.mock("./CodeViewer", () => {
  codeViewerImports();
  return {
    // Expose the resolved viewMode so tests can assert which surface FileViewer
    // routed to (preview / editor / source) without mounting the real viewer.
    // The "make dirty" button lets a test drive the editor's unsaved-edits signal
    // (onDirtyChange) so the mode-switch / navigation guard can be exercised.
    CodeViewer: ({
      path,
      position,
      viewMode,
      markdownSourceFallback,
      wrapLines,
      searchOpen,
      panelOpen,
      mediaActive,
      onCopyLineLink,
      onDirtyChange,
      onSetActiveSelection,
    }: {
      path: string;
      position?: { line: number };
      viewMode: string;
      markdownSourceFallback?: boolean;
      wrapLines?: boolean;
      searchOpen?: boolean;
      panelOpen?: boolean;
      mediaActive?: boolean;
      onCopyLineLink?: (line: number) => void;
      onDirtyChange?: (dirty: boolean) => void;
      onSetActiveSelection?: (selection: {
        start_index: number;
        end_index: number;
        anchor_content: string;
      }) => void;
    }) => {
      useFileContentReader(useCallback(() => `current buffer for ${path}`, [path]));
      codeViewerRenders({ path, position });
      return (
        <div
          data-testid="code-viewer"
          data-view-mode={viewMode}
          data-markdown-source={String(!!markdownSourceFallback)}
          data-wrap-lines={String(!!wrapLines)}
          data-search-open={String(!!searchOpen)}
          data-panel-open={String(!!panelOpen)}
          data-media-active={String(!!mediaActive)}
        >
          <button type="button" aria-label="make dirty" onClick={() => onDirtyChange?.(true)} />
          <button type="button" onClick={() => onCopyLineLink?.(12)}>
            Copy link to line 12
          </button>
          <button
            type="button"
            aria-label="Select comment range"
            onClick={() =>
              onSetActiveSelection?.({
                start_index: 10,
                end_index: 20,
                anchor_content: "selected text",
              })
            }
          />
          {viewMode === "editor" && (
            <textarea aria-label="Draft text" onChange={() => onDirtyChange?.(true)} />
          )}
        </div>
      );
    },
  };
});

vi.mock("./CommentsPanel", () => ({
  // Render a sentinel so tests can assert panel visibility without
  // pulling in CommentsPanel's full dependency tree.
  // Expose each comment as a button so tests can trigger onClickComment.
  CommentsPanel: ({
    onClickComment,
    onAddressAll,
    comments,
    addressedComments,
    activeSelection,
    annotationControl,
    recipientValid,
    onAddComment,
    onCopyCommentLink,
  }: CommentsPanelProps) => (
    <div
      data-testid="comments-panel"
      data-active-comment-id={activeSelection?.comment_id ?? ""}
      data-selection-start={activeSelection?.start_index}
      data-recipient-valid={String(recipientValid)}
    >
      {annotationControl}
      {[...(comments ?? []), ...(addressedComments ?? [])].map((c) => (
        <div key={c.id}>
          <button
            type="button"
            aria-label={`comment ${c.id}`}
            onClick={() => onClickComment?.(c)}
          />
          <button type="button" onClick={() => onCopyCommentLink?.(c.id)}>
            Copy link to comment {c.id}
          </button>
        </div>
      ))}
      <button type="button" aria-label="address all comments" onClick={onAddressAll} />
      <button
        type="button"
        aria-label="Add selected comment"
        onClick={() => onAddComment("Draft comment")}
      />
    </div>
  ),
}));

vi.mock("./MonacoDiffViewer", () => ({
  prepareDiffEditor: vi.fn(() => Promise.resolve()),
  // Surface the toggle-driven props as data attributes so tests can assert the
  // "⋯" menu wires wrap-lines / hide-whitespace through to the diff editor.
  MonacoDiffViewer: ({
    before,
    after,
    position,
    wrapLines,
    hideWhitespace,
    searchOpen,
    allowComments,
  }: {
    before: string | null;
    after: string | null;
    position?: { line: number };
    wrapLines?: boolean;
    hideWhitespace?: boolean;
    searchOpen?: boolean;
    allowComments?: boolean;
  }) => (
    <div
      data-testid="diff-viewer"
      data-before={JSON.stringify(before)}
      data-after={JSON.stringify(after)}
      data-line={position?.line}
      data-wrap-lines={String(!!wrapLines)}
      data-hide-whitespace={String(!!hideWhitespace)}
      data-search-open={String(!!searchOpen)}
      data-allow-comments={String(!!allowComments)}
    />
  ),
}));

// ── Mock hooks ────────────────────────────────────────────────────────────────

vi.mock("@/hooks/useIsMobileViewport", () => ({
  useIsMobileViewport: vi.fn(() => false),
}));

vi.mock("@/hooks/useComments", () => ({
  useComments: vi.fn(),
  useAddComment: vi.fn(() => ({ mutate: vi.fn() })),
  useUpdateComment: vi.fn(() => ({ mutate: vi.fn() })),
  useDeleteComment: vi.fn(() => ({ mutate: vi.fn() })),
  useSendCommentsToAgent: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
}));

vi.mock("@/hooks/useFileContent", () => ({
  useFileContent: vi.fn(() => ({ data: { content: "", path: "file1.py" } })),
  downloadWorkspaceFile: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/hooks/useFileDiff", () => ({
  // Diff payload present (the diff view only renders once data has loaded).
  useGitFileDiff: vi.fn(() => ({ data: { before: "old", after: "new" } })),
  useFileDiff: vi.fn(() => ({ data: { before: "session-before", after: "session-after" } })),
  useAgentFileDiff: agentFileDiffMock,
}));

vi.mock("@/hooks/useWorkspaceChangedFiles", () => ({
  useWorkspaceEnvironment: vi.fn(() => ({ data: { available: true, root: "/work" } })),
  useWorkspaceGitChanges: vi.fn(() => ({
    data: {
      available: true,
      data: changedFilesFixture,
      repositories: ["/work"],
      root_is_repository: true,
    },
  })),
}));

vi.mock("@/hooks/useWorkspaceComparisons", () => ({
  useAgentTurnChoices: vi.fn(() => ({ data: undefined, isLoading: false })),
  useWorkspaceComparisonChanges: vi.fn(() => ({
    data: {
      available: true,
      data: changedFilesFixture,
      repositories: ["/work"],
      root_is_repository: true,
    },
  })),
}));

vi.mock("@/hooks/useTerminals", async (importOriginal) => ({
  ...(await importOriginal<typeof TerminalsModule>()),
  useTerminals: () => ({ terminals: [] }),
}));

vi.mock("@/hooks/useResizablePanel", () => ({
  useResizablePanel: vi.fn(() => ({
    panelWidth: 400,
    handleProps: {
      onMouseDown: vi.fn(),
      onKeyDown: vi.fn(),
      role: "separator" as const,
      "aria-orientation": "vertical" as const,
      "aria-label": "Resize panel",
      tabIndex: 0,
    },
    isDesktop: true,
  })),
}));

vi.mock("@/hooks/CommentSenderContext", async (original) => ({
  ...(await original<typeof CommentSenderModule>()),
  useOptionalCommentSender: vi.fn(() => null),
}));

vi.mock("@/store/chatStore", () => ({
  useChatStore: vi.fn((selector: (s: { boundAgentId: null; status: string }) => unknown) =>
    selector({ boundAgentId: null, status: "idle" }),
  ),
}));

// ── Test helpers ──────────────────────────────────────────────────────────────

import { useComments, useAddComment } from "@/hooks/useComments";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";
import { useOptionalCommentSender } from "@/hooks/CommentSenderContext";
import { useGitFileDiff } from "@/hooks/useFileDiff";
import { prepareDiffEditor } from "./MonacoDiffViewer";
import { MAX_RICH_MARKDOWN_BYTES } from "./codeViewerHelpers";
import { useFileContent, downloadWorkspaceFile } from "@/hooks/useFileContent";
import { getSeenCommentIds } from "@/hooks/useSeenComments";
import { useWorkspaceGitChanges } from "@/hooks/useWorkspaceChangedFiles";
import {
  useAgentTurnChoices,
  useWorkspaceComparisonChanges,
} from "@/hooks/useWorkspaceComparisons";
import {
  DEFAULT_WORKSPACE_COMPARISON,
  getWorkspaceComparison,
  setWorkspaceComparison,
  useWorkspaceComparison,
} from "@/lib/workspaceComparison";
import { setExplorerGitScope } from "@/lib/explorerGitScope";
import { useWorkspaceResources } from "./useWorkspaceResources";
import { DiffComparisonControls } from "./DiffComparisonControls";
import { classifyAndRemapComments, FileViewer, type FileViewerAttachment } from "./FileViewer";
import { FileViewerContext, type FileNavigationGuard } from "./FileViewerContext";
import { encodePdfAnchor } from "./pdfCommentHelpers";
import { DEFAULT_FILE_VIEW_PREFERENCES, writeFileViewPreferences } from "@/lib/fileViewPreferences";
import type { ChangedSort } from "./FlatFileList";

const useCommentsMock = vi.mocked(useComments);
const useOptionalCommentSenderMock = vi.mocked(useOptionalCommentSender);

function makeCommentsQuery(data: Comment[] | undefined) {
  return { data } as ReturnType<typeof useComments>;
}

function makeComment(id: string, status: Comment["status"] = "draft"): Comment {
  return {
    id,
    conversation_id: "conv_1",
    path: "file1.py",
    start_index: 0,
    end_index: 5,
    body: "test comment",
    status,
    created_at: 0,
    updated_at: 0,
    anchor_content: "hello",
    created_by: null,
  };
}

/**
 * Renders the current URL search params into a testid element so URL-sync
 * tests can assert on param changes without reaching into router internals.
 */
function LocationDisplay() {
  const [params] = useSearchParams();
  return <div data-testid="url-params">{params.toString()}</div>;
}

interface RenderProps {
  annotationControl?: ReactNode;
  hostLabel?: string;
  attachment?: FileViewerAttachment;
  permissionLevel?: number | null;
  commentId?: string;
  initialDiff?: boolean;
  linkRequestId?: string;
  workspaceId?: string;
  comparisonScope?: "files" | "changes";
  recipientValid?: boolean;
  conversationId?: string;
  agentId?: string | null;
  syncUrl?: boolean;
  frameless?: boolean;
  mobileOverlay?: boolean;
  position?: { line: number; column?: number };
  open?: boolean;
  active?: boolean;
  mediaActive?: boolean;
  path?: string;
  /**
   * Initial URL search string (without leading "?"), e.g. "diff=1" or
   * "comment=c1". Defaults to empty (no URL params).
   */
  initialSearch?: string;
  /** Spy for the close affordance; defaults to a throwaway mock. */
  onClose?: () => void;
  /** Sort order for the prev/next navigation; defaults to the component default. */
  sort?: ChangedSort;
  /** Enables the prev/next nav header when provided. */
  onNavigateTo?: (path: string) => void;
  onRevealInExplorer?: (path: string) => void;
}

/**
 * Build the full JSX tree for a render or rerender call.
 *
 * FileViewer calls useSearchParams, so it must live inside a Router.
 * MemoryRouter lets us seed the URL (including search params) without a
 * real browser environment. A LocationDisplay sibling lets tests read
 * the current params after state changes.
 */
function viewerTree({
  annotationControl,
  hostLabel,
  attachment,
  permissionLevel,
  commentId,
  initialDiff,
  linkRequestId,
  workspaceId,
  comparisonScope,
  recipientValid,
  conversationId = "conv_1",
  agentId,
  syncUrl,
  frameless,
  mobileOverlay,
  position,
  open = false,
  active,
  mediaActive,
  path = "file1.py",
  initialSearch = "",
  onClose = vi.fn(),
  sort,
  onNavigateTo,
  onRevealInExplorer,
}: RenderProps = {}) {
  const url = initialSearch ? `/?${initialSearch}` : "/";
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[url]}>
        <LocationDisplay />
        <FileViewer
          annotationControl={annotationControl}
          hostLabel={hostLabel}
          attachment={attachment}
          permissionLevel={permissionLevel}
          commentId={commentId}
          initialDiff={initialDiff}
          linkRequestId={linkRequestId}
          syncUrl={syncUrl}
          frameless={frameless}
          mobileOverlay={mobileOverlay}
          position={position}
          open={open}
          active={active}
          mediaActive={mediaActive}
          workspaceId={workspaceId}
          comparisonScope={comparisonScope}
          recipientValid={recipientValid}
          agentId={agentId}
          conversationId={conversationId}
          path={path}
          onClose={onClose}
          sort={sort}
          onNavigateTo={onNavigateTo}
          onRevealInExplorer={onRevealInExplorer}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function renderViewer(props: RenderProps = {}) {
  return render(viewerTree(props));
}

/** Viewer context for a session running on this machine's desktop host. */
function localDesktopContext() {
  return {
    openFile: vi.fn(),
    registerNavigationGuard: () => () => {},
    openGithubTab: vi.fn(),
    isChangedPath: () => false,
    conversationId: "conv_1",
    workspaceRoot: "/repo",
    workspaceHome: null,
    sessionHostId: "this-mac",
  };
}

// ── Setup / teardown ──────────────────────────────────────────────────────────

beforeEach(() => {
  setWorkspaceComparison("conv_1", DEFAULT_WORKSPACE_COMPARISON);
  setExplorerGitScope("conv_1", { path: "", directories: [] });
  vi.mocked(useAgentTurnChoices).mockReturnValue({
    data: undefined,
    isLoading: false,
  } as ReturnType<typeof useAgentTurnChoices>);
  useCommentsMock.mockReset();
  useOptionalCommentSenderMock.mockReturnValue(null);
  vi.mocked(useFileContent).mockReturnValue({
    data: { content: "", path: "file1.py" },
  } as ReturnType<typeof useFileContent>);
  vi.mocked(useWorkspaceComparisonChanges).mockReturnValue({
    data: {
      available: true,
      data: changedFilesFixture,
      repositories: ["/work"],
      root_is_repository: true,
    },
  } as ReturnType<typeof useWorkspaceComparisonChanges>);
  vi.mocked(useGitFileDiff).mockReturnValue({ data: { before: "old", after: "new" } } as ReturnType<
    typeof useGitFileDiff
  >);
  vi.mocked(useWorkspaceGitChanges).mockReturnValue({
    data: {
      available: true,
      data: changedFilesFixture,
      repositories: ["/work"],
      root_is_repository: true,
    },
  } as ReturnType<typeof useWorkspaceGitChanges>);
  agentFileDiffMock.mockReset().mockReturnValue({
    data: { before: "turn-before", after: "turn-after", coverage: "unknown" },
  });
  // FileViewer persists global view preferences (diff/layout/preview) to
  // localStorage. Clear it between tests so a preference written by one test
  // can't leak into another that asserts the hardcoded defaults.
  localStorage.clear();
  vi.mocked(useIsMobileViewport).mockReturnValue(false);
});

async function chooseComparison(label: string) {
  await openComparisonChoices(label === "Git" ? "Git" : "Chat");
  const choice = label === "Git" ? "Uncommitted" : label === "Turn" ? "Last turn" : "Last 20 turns";
  await userEvent.click(screen.getByRole("menuitem", { name: new RegExp(`^${choice}`) }));
}

async function openComparisonChoices(label: "Chat" | "Git") {
  await userEvent.click(screen.getByRole("button", { name: "Diff comparison" }));
  const row = screen.getByRole("menuitem", { name: label });
  act(() => row.focus());
  fireEvent.keyDown(row, { key: "ArrowRight" });
}

it("loads CodeViewer only after opening and retains the dirty editor through A/B/A visibility", async () => {
  useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  const props = { frameless: true, syncUrl: false, path: "notes.md" };
  const view = renderViewer({ ...props, open: false });
  expect(codeViewerImports).not.toHaveBeenCalled();
  expect(screen.queryByTestId("code-viewer")).toBeNull();
  view.rerender(viewerTree({ ...props, open: true }));
  const draft = await screen.findByRole("textbox", { name: "Draft text" });
  fireEvent.change(draft, { target: { value: "Unsaved A draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Select comment range" }));
  view.rerender(viewerTree({ ...props, open: true, active: false }));
  expect(useFileContent).toHaveBeenLastCalledWith("conv_1", "notes.md", {
    enabled: false,
    pdfPreview: false,
  });
  expect(useWorkspaceGitChanges).toHaveBeenLastCalledWith(
    "conv_1",
    expect.objectContaining({ enabled: false }),
  );
  expect(useWorkspaceComparisonChanges).toHaveBeenLastCalledWith(
    "conv_1",
    expect.objectContaining({ enabled: false }),
  );
  expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-panel-open", "true");
  expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-media-active", "false");
  view.rerender(viewerTree({ ...props, open: true, active: true }));
  expect(screen.getByRole("textbox", { name: "Draft text" })).toBe(draft);
  expect(draft).toHaveValue("Unsaved A draft");
  expect(screen.getByTestId("comments-panel")).toHaveAttribute("data-selection-start", "10");
  await userEvent.click(screen.getByRole("button", { name: "View mode: Edit" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /Source/ }));
  expect(screen.getByRole("dialog")).toHaveTextContent("Unsaved changes");
  expect(codeViewerImports).toHaveBeenCalledTimes(1);
});

// TRIUNE-FULL-AUDIT-cc6ca17ab975ac
it.skip("reloads clean file contents and keeps an unsaved draft intact", async () => {
  useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  const refetch = vi.fn().mockResolvedValue({});
  vi.mocked(useFileContent).mockReturnValue({
    data: { content: "test", path: "notes.md" },
    refetch,
  } as unknown as ReturnType<typeof useFileContent>);
  renderViewer({ open: true, path: "notes.md" });
  const reload = await screen.findByRole("button", { name: "Reload file" });
  fireEvent.click(reload);
  expect(refetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "make dirty" }));
  fireEvent.click(reload);
  expect(refetch).toHaveBeenCalledTimes(1);
});

describe("FileViewer comparison sources", () => {
  beforeEach(() => useCommentsMock.mockReturnValue(makeCommentsQuery([])));

  // TRIUNE-FULL-AUDIT-632efd2d1028ef
  it.skip("follows the opening panel's selection and updates only that panel", async () => {
    const files = {
      workspaceId: "viewer-origin",
      conversationId: "conv_1",
      view: "files" as const,
    };
    const changes = { ...files, view: "changes" as const };
    setWorkspaceComparison(files, {
      ...DEFAULT_WORKSPACE_COMPARISON,
      source: "agent",
      sourceChatId: "captured-chat",
    });
    setWorkspaceComparison(changes, DEFAULT_WORKSPACE_COMPARISON);
    const { rerender } = renderViewer({
      open: true,
      initialSearch: "diff=1",
      workspaceId: files.workspaceId,
      comparisonScope: "files",
    });
    expect(await screen.findByTestId("diff-viewer")).toHaveAttribute(
      "data-before",
      JSON.stringify("turn-before"),
    );
    expect(agentFileDiffMock).toHaveBeenLastCalledWith(
      "captured-chat",
      "file1.py",
      expect.objectContaining({ enabled: true }),
    );
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent(
      "Last 20 turns",
    );
    rerender(
      viewerTree({
        open: true,
        initialSearch: "diff=1",
        workspaceId: files.workspaceId,
        comparisonScope: "changes",
      }),
    );
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent(
      "Uncommitted",
    );
    expect(screen.getByTestId("diff-viewer")).toHaveAttribute("data-before", JSON.stringify("old"));
    await chooseComparison("Chat");
    expect(getWorkspaceComparison(changes).sourceChatId).toBe("conv_1");
    expect(getWorkspaceComparison(files).sourceChatId).toBe("captured-chat");
    expect(useWorkspaceComparisonChanges).toHaveBeenLastCalledWith(
      "conv_1",
      expect.objectContaining({ workspaceId: "viewer-origin", view: "changes" }),
    );
  });

  // TRIUNE-FULL-AUDIT-d52be9fbdeaf16
  it.skip("suppresses comments and captured diffs when Chat Activity belongs to another workspace", async () => {
    setWorkspaceComparison(
      { workspaceId: "mismatch", conversationId: "conv_1", view: "changes" },
      { ...DEFAULT_WORKSPACE_COMPARISON, source: "agent" },
    );
    renderViewer({
      open: true,
      initialSearch: "diff=1",
      workspaceId: "mismatch",
      comparisonScope: "changes",
      recipientValid: false,
    });
    expect(useComments).toHaveBeenLastCalledWith(undefined, "file1.py");
    expect(agentFileDiffMock).toHaveBeenLastCalledWith(
      "conv_1",
      "file1.py",
      expect.objectContaining({ enabled: false }),
    );
    expect(screen.queryByTestId("diff-viewer")).toBeNull();
    expect(screen.queryByRole("button", { name: /comments/i })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-0f92d6a4060d67
  it.skip("synchronizes the list comparison, changed counter, and viewer navigation in both directions", async () => {
    const liveFiles = [
      { ...changedFilesFixture[0], path: "a.py", name: "a.py" },
      changedFilesFixture[0],
      { ...changedFilesFixture[0], path: "z.py", name: "z.py" },
    ];
    const capturedFiles = [changedFilesFixture[0], liveFiles[2]];
    vi.mocked(useWorkspaceComparisonChanges).mockImplementation((sessionId) => {
      const { comparison } = useWorkspaceComparison(sessionId);
      return {
        data: {
          available: true,
          data: comparison.source === "git" ? liveFiles : capturedFiles,
          repositories: ["/work"],
          root_is_repository: true,
        },
      } as ReturnType<typeof useWorkspaceComparisonChanges>;
    });
    function ListComparison() {
      const { comparison, setComparison } = useWorkspaceComparison("conv_1");
      const resources = useWorkspaceResources({ sessionId: "conv_1", permissionLevel: 2 });
      return (
        <section data-testid="list-comparison">
          <DiffComparisonControls
            value={comparison}
            onChange={setComparison}
            compact
            repositoryRoot
          />
          <output aria-label="Changed count">{resources.changedCount}</output>
          <output aria-label="Live-only path changed">
            {String(resources.isChangedPath("a.py"))}
          </output>
        </section>
      );
    }
    const onNavigateTo = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ListComparison />
          <section data-testid="viewer-comparison">
            <FileViewer
              open
              syncUrl={false}
              conversationId="conv_1"
              path="file1.py"
              onClose={vi.fn()}
              onNavigateTo={onNavigateTo}
              sort="alpha"
            />
          </section>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const list = within(screen.getByTestId("list-comparison"));
    const viewer = within(screen.getByTestId("viewer-comparison"));
    await userEvent.click(viewer.getByRole("button", { name: "Show diff" }));
    expect(await viewer.findByTestId("diff-viewer")).toHaveAttribute(
      "data-before",
      JSON.stringify("old"),
    );
    expect(list.getByLabelText("Changed count")).toHaveTextContent("3");
    expect(viewer.getByText("2/3")).toBeInTheDocument();

    await userEvent.click(list.getByRole("button", { name: "Diff comparison" }));
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Chat" }), { key: "ArrowRight" });
    await userEvent.click(screen.getByRole("menuitem", { name: /^Last 20 turns/ }));
    expect(viewer.getByRole("button", { name: "Diff comparison" })).toHaveTextContent(
      "Last 20 turns",
    );
    expect(viewer.getByTestId("diff-viewer")).toHaveAttribute(
      "data-before",
      JSON.stringify("turn-before"),
    );
    expect(list.getByLabelText("Changed count")).toHaveTextContent("2");
    expect(list.getByLabelText("Live-only path changed")).toHaveTextContent("false");
    expect(viewer.getByText("1/2")).toBeInTheDocument();
    expect(viewer.getByRole("button", { name: "Previous file" })).toBeDisabled();
    await userEvent.click(viewer.getByRole("button", { name: "Next file" }));
    expect(onNavigateTo).toHaveBeenCalledExactlyOnceWith("z.py");

    await userEvent.click(viewer.getByRole("button", { name: "Diff comparison" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /^Git/ }));
    expect(list.getByRole("button", { name: "Diff comparison" })).toHaveTextContent("Uncommitted");
    expect(list.getByLabelText("Changed count")).toHaveTextContent("3");
    expect(list.getByLabelText("Live-only path changed")).toHaveTextContent("true");
    expect(viewer.getByText("2/3")).toBeInTheDocument();
    expect(viewer.getByTestId("diff-viewer")).toHaveAttribute("data-after", JSON.stringify("new"));
  });

  it("loads captured turn choices for the panel root and applies the selected turn", async () => {
    setExplorerGitScope("conv_1", { path: "repo", directories: ["repo"] });
    vi.mocked(useAgentTurnChoices).mockReturnValue({
      data: {
        turns: [
          {
            id: "turn-2",
            label: "codex_turn-2",
            initiating_message: { item_id: "turn-2", excerpt: "Fix parser" },
            finished: true,
          },
        ],
      },
      isLoading: false,
    } as ReturnType<typeof useAgentTurnChoices>);
    renderViewer({ open: true, initialSearch: "diff=1" });
    expect(await screen.findByTestId("diff-viewer")).toHaveAttribute(
      "data-before",
      JSON.stringify("old"),
    );
    expect(useAgentTurnChoices).not.toHaveBeenCalledWith("conv_1", "repo", true);
    await openComparisonChoices("Chat");
    expect(useAgentTurnChoices).toHaveBeenLastCalledWith("conv_1", "repo", true);
    expect(getWorkspaceComparison("conv_1")).toEqual(DEFAULT_WORKSPACE_COMPARISON);
    expect(screen.getByTestId("diff-viewer")).toHaveAttribute("data-before", JSON.stringify("old"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Fix parser" }));
    expect(getWorkspaceComparison("conv_1")).toEqual({
      ...DEFAULT_WORKSPACE_COMPARISON,
      source: "last-turn",
      turnId: "turn-2",
      sourceChatId: "conv_1",
    });
    expect(agentFileDiffMock).toHaveBeenLastCalledWith("conv_1", "file1.py", {
      enabled: true,
      lastTurn: true,
      turnId: "turn-2",
    });
    expect(useWorkspaceComparisonChanges).toHaveBeenLastCalledWith("conv_1", {
      enabled: true,
      viewId: undefined,
      path: "repo",
      directories: ["repo"],
    });
    expect(screen.getByTestId("diff-viewer")).toHaveAttribute(
      "data-after",
      JSON.stringify("turn-after"),
    );
  });

  it("forwards the selected repository scope for a since-commit comparison", async () => {
    const base = "a".repeat(40);
    vi.spyOn(identity, "authenticatedFetch").mockResolvedValueOnce(
      Response.json({
        object: "list",
        data: [{ id: base, subject: "Release fixture", timestamp: 1 }],
      }),
    );
    setExplorerGitScope("conv_1", { path: "repo", directories: ["repo/nested"] });
    renderViewer({ open: true, initialSearch: "diff=1" });
    await openComparisonChoices("Git");
    expect(getWorkspaceComparison("conv_1")).toEqual(DEFAULT_WORKSPACE_COMPARISON);
    fireEvent.click(screen.getByRole("menuitem", { name: "Since…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Compare" }));
    expect(useGitFileDiff).toHaveBeenLastCalledWith("conv_1", "file1.py", {
      enabled: true,
      base,
      target: "WORKTREE",
      scope: "repo",
    });
  });

  // TRIUNE-FULL-AUDIT-18f41f7f6c6f49
  it.skip.each(["git", "agent"] as const)(
    "gates commit modes by the panel root during a %s comparison, even with nested repositories",
    async (source) => {
      setWorkspaceComparison("conv_1", { ...DEFAULT_WORKSPACE_COMPARISON, source });
      const rootContext = {
        data: {
          available: true,
          data: changedFilesFixture,
          repositories: ["nested/repo"],
          root_is_repository: false,
        },
      };
      vi.mocked(useWorkspaceComparisonChanges).mockReturnValue(
        rootContext as ReturnType<typeof useWorkspaceComparisonChanges>,
      );
      vi.mocked(useWorkspaceGitChanges).mockReturnValue(
        rootContext as ReturnType<typeof useWorkspaceGitChanges>,
      );
      renderViewer({ open: true, initialSearch: "diff=1" });
      await openComparisonChoices("Git");
      const since = screen.getByRole("menuitem", { name: "Since…" });
      expect(since).toHaveAttribute("aria-disabled", "true");
      expect(
        screen.queryByText("Select a repository root as the panel folder to compare commits."),
      ).toBeNull();
      fireEvent.click(since);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Uncommitted" })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
    },
  );

  // TRIUNE-FULL-AUDIT-3a97647026d16c
  it.skip.each(["agent", "last-turn", "range", "commit"] as const)(
    "closes and hides current-file comments for historical %s comparisons",
    async (source) => {
      useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("historical-comment")]));
      renderViewer({ open: true, initialSearch: "diff=1" });
      await screen.findByTestId("diff-viewer");
      fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
      expect(screen.getByTestId("comments-panel")).toBeInTheDocument();
      act(() =>
        setWorkspaceComparison("conv_1", {
          source,
          base: "v1",
          target: "v2",
          ...(source === "last-turn" ? { turnId: "captured-turn" } : {}),
        }),
      );
      expect(screen.queryByTestId("comments-panel")).not.toBeInTheDocument();
      expect(screen.getByTestId("diff-viewer")).toHaveAttribute("data-allow-comments", "false");
      expect(
        screen.queryByRole("button", { name: /^(Show|Hide) comments$/ }),
      ).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Exit diff view" }));
      expect(screen.getByTestId("code-viewer")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
      expect(
        screen.getByRole("button", { name: "comment historical-comment" }),
      ).toBeInTheDocument();
    },
  );

  // TRIUNE-FULL-AUDIT-3567fd8bb3806f
  it.skip("keeps current-file comments available for since-commit comparisons", async () => {
    setWorkspaceComparison("conv_1", { source: "since", base: "v1", target: "WORKTREE" });
    useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("current-comment")]));
    renderViewer({ open: true, initialSearch: "diff=1" });
    await screen.findByTestId("diff-viewer");
    expect(screen.getByTestId("diff-viewer")).toHaveAttribute("data-allow-comments", "true");
    fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
    expect(screen.getByRole("button", { name: "comment current-comment" })).toBeInTheDocument();
  });

  it("keeps routine coverage guidance out of notifications for a usable agent diff", async () => {
    setWorkspaceComparison("conv_1", { ...DEFAULT_WORKSPACE_COMPARISON, source: "last-turn" });
    agentFileDiffMock.mockReturnValue({
      data: {
        before: "turn-before",
        after: "turn-after",
        coverage: "partial",
        warning: "Some edits were not captured.",
      },
    } as ReturnType<typeof agentFileDiffMock>);
    renderViewer({ open: true, initialSearch: "diff=1" });
    expect(await screen.findByTestId("diff-viewer")).toHaveAttribute(
      "data-after",
      JSON.stringify("turn-after"),
    );
    expect(visibleNotificationTitles()).not.toContain("Some edits were not captured.");
    expect(screen.queryByText(/Failed to load/)).not.toBeInTheDocument();
  });

  it("opens comparison for an unchanged text file and forwards its saved commit and picked range", async () => {
    const base = "a".repeat(40);
    const target = "b".repeat(40);
    const fetch = vi.spyOn(identity, "authenticatedFetch").mockResolvedValueOnce(
      Response.json({
        object: "list",
        data: [
          { id: target, subject: "New revision", timestamp: 2 },
          { id: base, subject: "Old revision", timestamp: 1 },
        ],
      }),
    );
    vi.mocked(useWorkspaceGitChanges).mockReturnValue({
      data: { available: true, data: [], repositories: ["/work"] },
    } as unknown as ReturnType<typeof useWorkspaceGitChanges>);
    renderViewer({ open: true, path: "unchanged.py" });
    fireEvent.click(screen.getByRole("button", { name: "Show diff" }));
    expect(await screen.findByTestId("diff-viewer")).toHaveAttribute(
      "data-before",
      JSON.stringify("old"),
    );
    expect(useGitFileDiff).toHaveBeenLastCalledWith("conv_1", "unchanged.py", {
      enabled: true,
      base: "HEAD",
      target: "WORKTREE",
      scope: undefined,
    });
    act(() =>
      setWorkspaceComparison("conv_1", {
        source: "commit",
        base: "abc123^",
        target: "abc123",
      }),
    );
    expect(useGitFileDiff).toHaveBeenLastCalledWith("conv_1", "unchanged.py", {
      enabled: true,
      base: "abc123^",
      target: "abc123",
      scope: "",
    });
    await openComparisonChoices("Git");
    fireEvent.click(screen.getByRole("menuitem", { name: "Compare two commits…" }));
    await screen.findByRole("button", { name: "Compare" });
    expect(fetch).toHaveBeenCalledWith(
      "/v1/sessions/conv_1/resources/environments/default/git?operation=commits&path=",
      { signal: expect.any(AbortSignal) },
    );
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect(useGitFileDiff).toHaveBeenLastCalledWith("conv_1", "unchanged.py", {
      enabled: true,
      base,
      target: "HEAD",
      scope: "",
    });
  });

  // TRIUNE-FULL-AUDIT-04ff37bc163a6b
  it.skip.each(["Chat", "Turn"])(
    "selects %s with the Explorer agent overlay disabled and switches back to Git",
    async (label) => {
      writeFilesPanelPreferences({ showAgentChanges: false });
      renderViewer({ open: true, initialSearch: "diff=1" });
      const git = await screen.findByTestId("diff-viewer");
      expect(git).toHaveAttribute("data-before", JSON.stringify("old"));
      expect(git).toHaveAttribute("data-after", JSON.stringify("new"));
      await chooseComparison(label);
      const agent = await screen.findByTestId("diff-viewer");
      expect(agent).toHaveAttribute("data-before", JSON.stringify("turn-before"));
      expect(agent).toHaveAttribute("data-after", JSON.stringify("turn-after"));
      expect(agentFileDiffMock).toHaveBeenCalled();
      expect(readFilesPanelPreferences().showAgentChanges).toBe(false);
      expect(useGitFileDiff).toHaveBeenLastCalledWith(
        "conv_1",
        "file1.py",
        expect.objectContaining({ enabled: false }),
      );
      await chooseComparison("Git");
      expect(await screen.findByTestId("diff-viewer")).toHaveAttribute(
        "data-before",
        JSON.stringify("old"),
      );
      expect(readFilesPanelPreferences().showAgentChanges).toBe(false);
    },
  );

  it("shows an unavailable agent baseline clearly and keeps the selector usable", async () => {
    agentFileDiffMock.mockReturnValue({
      data: undefined,
      isError: true,
      error: new Error("No agent baseline is available for this file"),
    } as unknown as ReturnType<typeof agentFileDiffMock>);
    vi.mocked(useWorkspaceComparisonChanges).mockReturnValue({
      data: { available: true, data: [] },
    } as unknown as ReturnType<typeof useWorkspaceComparisonChanges>);
    renderViewer({ open: true, initialSearch: "diff=1" });
    await chooseComparison("Chat");
    expect(
      screen.getByText(/Failed to load: No agent baseline is available for this file/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Loading diff…")).not.toBeInTheDocument();
    expect(screen.queryByTestId("diff-viewer")).not.toBeInTheDocument();
    await chooseComparison("Git");
    expect(getWorkspaceComparison("conv_1")).toEqual(DEFAULT_WORKSPACE_COMPARISON);
    expect(useGitFileDiff).toHaveBeenLastCalledWith("conv_1", "file1.py", {
      enabled: true,
      base: "HEAD",
      target: "WORKTREE",
      scope: undefined,
    });
    expect(await screen.findByTestId("diff-viewer")).toHaveAttribute(
      "data-after",
      JSON.stringify("new"),
    );
  });

  // TRIUNE-FULL-AUDIT-686bac0c0bee6c
  it.skip("suppresses comparisons for content identified as binary even with a text extension", async () => {
    await vi.mocked(useFileContent).withImplementation(
      () =>
        ({ data: { content: "AAEC", encoding: "base64", path: "payload.txt" } }) as ReturnType<
          typeof useFileContent
        >,
      async () => {
        renderViewer({ open: true, path: "payload.txt", initialSearch: "diff=1" });
        await act(async () => {});
        expect(screen.queryByRole("button", { name: "Show diff" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Diff comparison" })).not.toBeInTheDocument();
        expect(screen.queryByTestId("diff-viewer")).not.toBeInTheDocument();
        expect(useGitFileDiff).toHaveBeenLastCalledWith(
          "conv_1",
          "payload.txt",
          expect.objectContaining({ enabled: false }),
        );
      },
    );
  });

  // TRIUNE-FULL-AUDIT-149754a9609848
  it.skip("returns to the current file after an agent comparison contains an old deletion", async () => {
    await vi.mocked(useWorkspaceComparisonChanges).withImplementation(
      () =>
        ({
          data: { available: true, data: [{ ...changedFilesFixture[0], status: "deleted" }] },
        }) as ReturnType<typeof useWorkspaceComparisonChanges>,
      async () => {
        renderViewer({ open: true, initialSearch: "diff=1" });
        await chooseComparison("Turn");
        fireEvent.click(screen.getByRole("button", { name: "Exit diff view" }));
        expect(screen.getByTestId("code-viewer")).toBeInTheDocument();
        expect(screen.queryByText("This file has been deleted.")).not.toBeInTheDocument();
      },
    );
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  // Restore any getBoundingClientRect spy installed by the width-gating tests.
  vi.restoreAllMocks();
});

/**
 * Drive FileViewer's content-area width measurement: define a ResizeObserver
 * (jsdom has none, so the measure effect would otherwise no-op) and make every
 * element's getBoundingClientRect report `width`. FileViewer calls measure()
 * synchronously in the effect, so the width lands on first render.
 */
function installContentWidth(width: number): void {
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", StubResizeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width,
    height: 0,
    top: 0,
    left: 0,
    right: width,
    bottom: 0,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
}

/**
 * Force the header's inline toolbar into its collapsed "⋯" overflow state.
 *
 * useToolbarOverflow bails in jsdom (no ResizeObserver, zero clientWidth, and
 * empty computed padding → NaN reserve), so the toolbar never collapses on its
 * own. This stubs a ResizeObserver so the measure effect runs, numeric header
 * padding so the reserve math resolves, and a tiny-but-positive header width
 * that sits below the minimum required width (the title reserve alone is 48px),
 * which flips `collapsed` to true. getComputedStyle is proxied (not replaced)
 * so Radix's own positioning reads still see real values.
 */
function installCollapsedToolbar(): void {
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", StubResizeObserver);
  const originalGetComputedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    const real = originalGetComputedStyle(el, pseudo ?? undefined);
    return new Proxy(real, {
      get(target, prop) {
        if (prop === "paddingLeft" || prop === "paddingRight") return "0px";
        const val = Reflect.get(target, prop);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(10);
}

/**
 * Simulate the iOS native shell and its live visual viewport. The keyboard
 * "opens" by shrinking the visual viewport below the layout viewport
 * (window.innerHeight); useIOSNativeKeyboardInset reads the delta. Pass
 * visibleHeight === layoutHeight to model a closed keyboard (inset 0).
 */
function setIOSViewport(layoutHeight: number, visibleHeight: number): void {
  (window as unknown as Record<string, unknown>).triuneNative = { kind: "ios" };
  vi.stubGlobal("innerHeight", layoutHeight);
  vi.stubGlobal("visualViewport", {
    offsetTop: 0,
    height: visibleHeight,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

function clearIOSViewport(): void {
  delete (window as unknown as Record<string, unknown>).triuneNative;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

// The mobile viewer is a `fixed inset-0` overlay that the iOS shell-lock (which
// only resizes flow content inside .app-shell) can't lift above the soft
// keyboard. It pads its own bottom by the keyboard inset so the comments panel
// and its auto-focused textarea stay visible instead of hiding behind the
// keyboard.
describe("FileViewer mobile keyboard inset", () => {
  afterEach(() => {
    clearIOSViewport();
  });

  // TRIUNE-FULL-AUDIT-51cd8c373550a0
  it.skip.each([false, true])(
    "pads the mobile overlay with the iOS keyboard open (frameless=%s)",
    (frameless) => {
      useCommentsMock.mockReturnValue(makeCommentsQuery([]));
      setIOSViewport(800, 500); // keyboard covers 300px of the 800px layout
      renderViewer({ open: true, frameless, mobileOverlay: true });

      expect(screen.getByTestId("file-viewer")).toHaveStyle({ paddingBottom: "300px" });
    },
  );

  // TRIUNE-FULL-AUDIT-a733705570fdca
  it.skip("does not pad the desktop rail for the iOS keyboard", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    setIOSViewport(800, 500);
    renderViewer({ open: true, frameless: true });
    expect(screen.getByTestId("file-viewer").style.paddingBottom).toBe("");
  });

  // TRIUNE-FULL-AUDIT-817a9b1b077f71
  it.skip("applies no bottom padding when the keyboard is closed", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    setIOSViewport(800, 800); // visible viewport fills the layout — no keyboard
    renderViewer({ open: true });

    expect(screen.getByTestId("file-viewer").style.paddingBottom).toBe("");
  });

  // TRIUNE-FULL-AUDIT-daea8be15d4905
  it.skip("applies no bottom padding off the iOS shell even when the viewport shrinks", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    // A shrunk visual viewport but no iOS shell marker: the browser/Electron
    // keyboard is handled by normal layout, so the overlay must not pad itself.
    vi.stubGlobal("innerHeight", 800);
    vi.stubGlobal("visualViewport", {
      offsetTop: 0,
      height: 500,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    renderViewer({ open: true });

    expect(screen.getByTestId("file-viewer").style.paddingBottom).toBe("");
  });
});

describe("FileViewer comments panel open/close semantics", () => {
  // TRIUNE-FULL-AUDIT-a283fd2f4f5e80
  it.skip("keeps the panel closed on fresh open even when the file has comments", () => {
    // The panel no longer auto-opens — users open it manually via the icon.
    useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("c1")]));
    const { rerender } = renderViewer({ open: false });

    expect(screen.queryByTestId("comments-panel")).toBeNull();

    // Transition to open — panel should auto-open because data has comments.
    rerender(viewerTree({ open: true, path: "file1.py" }));

    expect(screen.queryByTestId("comments-panel")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-f2b41be20f1f51
  it.skip("leaves the panel closed on fresh open when the file has no comments", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    const { rerender } = renderViewer({ open: false });

    rerender(viewerTree({ open: true, path: "file1.py" }));

    expect(screen.queryByTestId("comments-panel")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-a656b26e61e4c6
  it.skip("preserves panel-open state when navigating to a file with no comments", () => {
    // Open the viewer and manually open the comments panel.
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    const { rerender } = renderViewer({ open: true, path: "file1.py" });

    fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
    expect(screen.getByTestId("comments-panel")).toBeInTheDocument();

    // Arrow navigation: same `open=true`, different path, no comments.
    // The initialized flag must stay set so the user's manual open choice is preserved.
    rerender(viewerTree({ open: true, path: "file2.py" }));

    // Panel should remain open — the user hasn't toggled it.
    expect(screen.getByTestId("comments-panel")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-f4f32dd48f2258
  it.skip("preserves panel-closed state when navigating to a file with comments", () => {
    // First open: panel stays closed (no manual toggle).
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    const { rerender } = renderViewer({ open: false });

    rerender(viewerTree({ open: true, path: "file1.py" }));
    expect(screen.queryByTestId("comments-panel")).toBeNull();

    // Navigate to a file with comments — panel should stay closed.
    useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("c2")]));
    rerender(viewerTree({ open: true, path: "file2.py" }));

    expect(screen.queryByTestId("comments-panel")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-7e13895128d453
  it.skip("does not override a manual user toggle when query data arrives late", () => {
    // Viewer opens while data is still loading.
    useCommentsMock.mockReturnValue(makeCommentsQuery(undefined));
    const { rerender } = renderViewer({ open: false });

    rerender(viewerTree({ open: true, path: "file1.py" }));
    // Panel is closed (data not yet available).
    expect(screen.queryByTestId("comments-panel")).toBeNull();

    // User manually opens the panel before data arrives.
    fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
    expect(screen.getByTestId("comments-panel")).toBeInTheDocument();

    // Data arrives with no comments — must not close the manually-opened panel.
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    rerender(viewerTree({ open: true, path: "file1.py" }));

    // User's manual open must be preserved.
    expect(screen.getByTestId("comments-panel")).toBeInTheDocument();
  });
});

describe("FileViewer comment seen marking", () => {
  // TRIUNE-FULL-AUDIT-964f35bf374edc
  it.skip("does not mark comments seen while the panel is closed", () => {
    // The inbox-clearing contract: merely opening a file (markers in
    // the gutter, panel collapsed) must NOT count as reading its
    // comments — the user reported exactly this over-clearing. If
    // this fails with a populated registry, the mark-seen effect
    // lost its commentsOpen gate.
    useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("c1")]));
    renderViewer({ open: true, path: "file1.py" });

    expect(screen.queryByTestId("comments-panel")).toBeNull();
    expect(getSeenCommentIds().has("c1")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-5095d2064ca3c8
  it.skip("marks comments seen when the panel is opened", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("c1")]));
    renderViewer({ open: true, path: "file1.py" });
    expect(getSeenCommentIds().has("c1")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Show comments" }));

    // Panel visible ⇒ the comment bodies are on screen ⇒ seen.
    expect(screen.getByTestId("comments-panel")).toBeInTheDocument();
    expect(getSeenCommentIds().has("c1")).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-f504ee3ffb3275
  it.skip("marks the linked comment seen when ?comment= auto-opens the panel", () => {
    // The inbox "Open file" deep link relies on this: the linked
    // comment opens the panel, which is what records it as seen and
    // clears the inbox item.
    useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("c1")]));
    renderViewer({ open: true, path: "file1.py", initialSearch: "comment=c1" });

    expect(screen.getByTestId("comments-panel")).toBeInTheDocument();
    expect(getSeenCommentIds().has("c1")).toBe(true);
  });
});

describe("FileViewer prev/next navigation order", () => {
  // Three changed files whose alphabetical order (a, b, c) differs from their
  // recency order (b newest → c → a oldest). Viewing b.py, the "X/N" index must
  // follow whichever sort the Changes list is using, or it won't match the list
  // position the user clicked from.
  const changedFiles = [
    { path: "a.py", bytes: 1, modified_at: 100, name: "a.py", status: "modified" as const },
    { path: "b.py", bytes: 1, modified_at: 300, name: "b.py", status: "modified" as const },
    { path: "c.py", bytes: 1, modified_at: 200, name: "c.py", status: "modified" as const },
  ];

  // alpha: [a, b, c] → b is 2nd → "2/3". recent: [b, c, a] → b is 1st → "1/3".
  // TRIUNE-FULL-AUDIT-694eeac0af6a0e
  it.skip.each([
    { sort: "alpha" as const, expected: "2/3" },
    { sort: "recent" as const, expected: "1/3" },
  ])("renders the index per the $sort sort prop", ({ sort, expected }) => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    vi.mocked(useWorkspaceComparisonChanges).mockReturnValue({
      data: { available: true, data: changedFiles },
    } as ReturnType<typeof useWorkspaceComparisonChanges>);
    try {
      renderViewer({ open: true, path: "b.py", sort, onNavigateTo: vi.fn() });

      // The index span sits between the prev/next buttons. Its text proves the
      // navigation list was sorted by `sort`; before the fix it was hard-coded
      // alphabetical, so "recent" would wrongly show "2/3" here.
      const prev = screen.getByRole("button", { name: "Previous file" });
      const indexSpan = prev.parentElement?.querySelector("span.tabular-nums");
      expect(indexSpan?.textContent).toBe(expected);
    } finally {
      // Restore the default single-file mock for later tests.
      vi.mocked(useWorkspaceComparisonChanges).mockReturnValue({
        data: {
          available: true,
          data: [
            {
              path: "file1.py",
              bytes: 10,
              modified_at: null,
              name: "file1.py",
              status: "modified",
            },
          ],
        },
      } as ReturnType<typeof useWorkspaceComparisonChanges>);
    }
  });
});

describe("FileViewer URL sync — diff param", () => {
  // TRIUNE-FULL-AUDIT-31cdb9f2e13528
  it.skip.each(
    [false, true].flatMap((isMobile) =>
      ["file1.py", "notes.md"].map((path) => ({ isMobile, path })),
    ),
  )(
    "only the active viewer writes the $path URL through resizing (mobile=$isMobile)",
    async ({ isMobile, path }) => {
      await vi.mocked(useWorkspaceComparisonChanges).withImplementation(
        () =>
          ({
            data: { available: true, data: [{ path, name: path, status: "modified", bytes: 10 }] },
          }) as ReturnType<typeof useWorkspaceComparisonChanges>,
        async () => {
          vi.mocked(useIsMobileViewport).mockReturnValue(isMobile);
          useCommentsMock.mockReturnValue(makeCommentsQuery([]));
          const client = new QueryClient();
          function Viewers() {
            return (
              <QueryClientProvider client={client}>
                <MemoryRouter initialEntries={[`/?file=${path}`]}>
                  <LocationDisplay />
                  {(["desktop", "mobile"] as const).map((viewport) => (
                    <div key={viewport} data-testid={viewport}>
                      <FileViewer
                        viewport={viewport}
                        open
                        path={path}
                        conversationId="conv_1"
                        onClose={vi.fn()}
                      />
                    </div>
                  ))}
                </MemoryRouter>
              </QueryClientProvider>
            );
          }
          const { rerender } = render(<Viewers />);
          const first = within(screen.getByTestId(isMobile ? "mobile" : "desktop"));
          const second = within(screen.getByTestId(isMobile ? "desktop" : "mobile"));
          fireEvent.click(first.getByRole("button", { name: "Show diff" }));
          expect(await first.findByTestId("diff-viewer")).toBeInTheDocument();
          expect(second.queryByTestId("diff-viewer")).toBeNull();
          expect(screen.getByTestId("url-params")).toHaveTextContent("diff=1");

          // Resizing transfers URL ownership without changing either viewer's mode.
          vi.mocked(useIsMobileViewport).mockReturnValue(!isMobile);
          rerender(<Viewers />);
          expect(screen.getByTestId("url-params")).not.toHaveTextContent("diff=");
          fireEvent.click(second.getByRole("button", { name: "Show diff" }));
          expect(await second.findByTestId("diff-viewer")).toBeInTheDocument();
          expect(first.queryByTestId("diff-viewer")).toBeNull();
          expect(screen.getByTestId("url-params")).toHaveTextContent("diff=1");
          fireEvent.click(second.getByRole("button", { name: "Exit diff view" }));
          expect(screen.getByTestId("url-params")).not.toHaveTextContent("diff=");
          expect(first.queryByTestId("diff-viewer")).toBeNull();

          vi.mocked(useIsMobileViewport).mockReturnValue(isMobile);
          rerender(<Viewers />);
          expect(await first.findByTestId("diff-viewer")).toBeInTheDocument();
          expect(screen.getByTestId("url-params")).toHaveTextContent("diff=1");
          fireEvent.click(first.getByRole("button", { name: "Exit diff view" }));
          expect(screen.getByTestId("url-params")).not.toHaveTextContent("diff=");
        },
      );
    },
  );

  // TRIUNE-FULL-AUDIT-dbfb9beba4617b
  it.skip("restores the active diff param after another navigation replaces the search params", async () => {
    function FileNavigation() {
      const [, setParams] = useSearchParams();
      return (
        <button type="button" onClick={() => setParams({ file: "file1.py", tab: "files" })}>
          Open file citation
        </button>
      );
    }
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/?file=file1.py&diff=1"]}>
          <LocationDisplay />
          <FileNavigation />
          <FileViewer open conversationId="conv_1" path="file1.py" onClose={vi.fn()} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open file citation" }));

    expect(screen.getByTestId("diff-viewer")).toBeInTheDocument();
    expect(screen.getByTestId("url-params")).toHaveTextContent("diff=1");
    expect(screen.getByTestId("url-params")).toHaveTextContent("file=file1.py");
    expect(screen.getByTestId("url-params")).toHaveTextContent("tab=files");
  });

  // TRIUNE-FULL-AUDIT-7f25580697aad6
  it.skip("initializes diff view when URL contains ?diff=1 and the file is in the changed list", async () => {
    // file1.py is returned by the useWorkspaceComparisonChanges mock → isDiffAvailable=true.
    // Starting with ?diff=1 means diffActive is initialized to true, so viewMode="diff".
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    renderViewer({ open: true, path: "file1.py", initialSearch: "diff=1" });

    // The diff view must render (not CodeViewer) when diff is active.
    // Failure: diffActive was not initialized from the URL param (remained false).
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
    expect(screen.queryByTestId("code-viewer")).toBeNull();
  });

  it("prepares a linked Git diff during discovery and follows the active text file", async () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    await vi.mocked(useWorkspaceComparisonChanges).withImplementation(
      () => ({ data: undefined }) as ReturnType<typeof useWorkspaceComparisonChanges>,
      async () => {
        const { rerender } = render(viewerTree({ open: true, initialSearch: "diff=1" }));
        await waitFor(() => expect(prepareDiffEditor).toHaveBeenCalledWith("python"));
        expect(useGitFileDiff).toHaveBeenLastCalledWith("conv_1", "file1.py", {
          enabled: true,
          base: "HEAD",
          target: "WORKTREE",
          scope: undefined,
        });
        expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();

        rerender(viewerTree({ open: true, path: "other.py", initialSearch: "diff=1" }));
        expect(useGitFileDiff).toHaveBeenLastCalledWith("conv_1", "other.py", {
          enabled: true,
          base: "HEAD",
          target: "WORKTREE",
          scope: undefined,
        });
      },
    );
  });

  it("allows Git comparison when changed-file discovery has failed", async () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    await vi.mocked(useWorkspaceComparisonChanges).withImplementation(
      () =>
        ({ data: undefined, isError: true }) as ReturnType<typeof useWorkspaceComparisonChanges>,
      async () => {
        renderViewer({ open: true, initialSearch: "diff=1" });
        expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
        expect(prepareDiffEditor).toHaveBeenCalledWith("python");
        expect(useGitFileDiff).toHaveBeenLastCalledWith("conv_1", "file1.py", {
          enabled: true,
          base: "HEAD",
          target: "WORKTREE",
          scope: undefined,
        });
      },
    );
  });

  it.each(["image.png", "document.pdf", "model.stl", "archive.bin"])(
    "does not prepare a diff for %s even with an explicit link",
    async (path) => {
      useCommentsMock.mockReturnValue(makeCommentsQuery([]));
      renderViewer({ open: true, path, initialSearch: "diff=1" });
      await act(async () => {});
      expect(prepareDiffEditor).not.toHaveBeenCalled();
      expect(useGitFileDiff).toHaveBeenLastCalledWith("conv_1", path, {
        enabled: false,
        base: "HEAD",
        target: "WORKTREE",
        scope: undefined,
      });
      expect(screen.queryByRole("button", { name: "Show diff" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Diff comparison" })).not.toBeInTheDocument();
    },
  );

  // TRIUNE-FULL-AUDIT-5fbfefc0cb383a
  it.skip("writes ?diff=1 to the URL when the diff toggle button is clicked", async () => {
    // Start with no URL params and diff inactive.
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    renderViewer({ open: true, path: "file1.py" });

    // Baseline: CodeViewer shown, no diff param in URL.
    expect(screen.getByTestId("code-viewer")).toBeInTheDocument();
    expect(screen.getByTestId("url-params").textContent).not.toContain("diff=");

    fireEvent.click(screen.getByRole("button", { name: "Show diff" }));

    // After toggle: diff view shown, ?diff=1 added to URL.
    // Failure: diff sync useEffect did not call setSearchParams after diffActive changed.
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
    expect(screen.getByTestId("url-params").textContent).toContain("diff=1");
  });

  // TRIUNE-FULL-AUDIT-e3b2b3564ef4de
  it.skip("removes ?diff from the URL when diff is toggled off", async () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    renderViewer({ open: true, path: "file1.py", initialSearch: "diff=1" });

    // Baseline: diff view active.
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Exit diff view" }));

    // After toggle off: CodeViewer shown, ?diff param removed.
    // Failure: setSearchParams was not called to delete the diff param.
    expect(screen.queryByTestId("diff-viewer")).toBeNull();
    expect(screen.getByTestId("url-params").textContent).not.toContain("diff=");
  });

  // TRIUNE-FULL-AUDIT-1067d149b43c71
  it.skip("shows a loading state until the diff payload loads (no collapsed-null mount)", () => {
    // While the diff query is in flight `data` is undefined. We must NOT mount
    // Monaco yet: useGitFileDiff uses null for new/deleted files, so collapsing the
    // loading state into null would mount with the wrong content and mis-set EOL
    // (onMount runs once). Failure here = the diff mounts before data arrives.
    vi.mocked(useGitFileDiff).mockReturnValue({ data: undefined } as ReturnType<
      typeof useGitFileDiff
    >);
    try {
      useCommentsMock.mockReturnValue(makeCommentsQuery([]));
      renderViewer({ open: true, path: "file1.py", initialSearch: "diff=1" });
      expect(screen.queryByTestId("diff-viewer")).toBeNull();
      expect(screen.getByText("Loading diff…")).toBeInTheDocument();
    } finally {
      // Restore the default (payload present) so later tests render the diff.
      vi.mocked(useGitFileDiff).mockReturnValue({
        data: { before: "old", after: "new" },
      } as ReturnType<typeof useGitFileDiff>);
    }
  });

  // TRIUNE-FULL-AUDIT-926386aa5f272a
  it.skip("surfaces the server's reason instead of hanging on the loading state when the diff fetch fails", () => {
    // On error, useGitFileDiff's `data` stays undefined — which would otherwise
    // read as still-loading forever. The diff view must show the failure
    // reason (e.g. a git_status_failed 500) so the read error is visible.
    vi.mocked(useGitFileDiff).mockReturnValue({
      data: undefined,
      isError: true,
      error: new Error("git status timed out after 5.0s"),
    } as ReturnType<typeof useGitFileDiff>);
    try {
      useCommentsMock.mockReturnValue(makeCommentsQuery([]));
      renderViewer({ open: true, path: "file1.py", initialSearch: "diff=1" });
      expect(screen.queryByTestId("diff-viewer")).toBeNull();
      expect(screen.queryByText("Loading diff…")).toBeNull();
      expect(
        screen.getByText(/Failed to load:\s*git status timed out after 5\.0s/),
      ).toBeInTheDocument();
    } finally {
      // Restore the default (payload present) so later tests render the diff.
      vi.mocked(useGitFileDiff).mockReturnValue({
        data: { before: "old", after: "new" },
      } as ReturnType<typeof useGitFileDiff>);
    }
  });
});

describe("FileViewer URL sync — comment param", () => {
  // TRIUNE-FULL-AUDIT-23c5c244285e78
  it.skip("opens the comments panel when ?comment= matches a loaded comment", () => {
    const comment = makeComment("c1");
    useCommentsMock.mockReturnValue(makeCommentsQuery([comment]));

    renderViewer({ open: true, path: "file1.py", initialSearch: "comment=c1" });

    // Panel must open because the linked comment was found and applied.
    // Failure: linkedCommentAppliedRef logic did not run, or commentsQuery.data
    // was not available when the effect fired.
    expect(screen.getByTestId("comments-panel")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-40543c5735a462
  it.skip("applies the linked comment only once per component lifecycle", () => {
    // The one-shot ref (linkedCommentAppliedRef) prevents the effect from
    // re-applying the comment when comment data refreshes mid-session
    // (e.g. a polling refetch). The ?comment= param is intentionally kept in
    // the URL while the viewer is open; it's cleared by AppShell on close or
    // when the user navigates to a different file.
    const comment = makeComment("c1");
    useCommentsMock.mockReturnValue(makeCommentsQuery([comment]));
    const { rerender } = renderViewer({
      open: true,
      path: "file1.py",
      initialSearch: "comment=c1",
    });

    // First apply: panel opens.
    expect(screen.getByTestId("comments-panel")).toBeInTheDocument();

    // User manually closes the panel.
    fireEvent.click(screen.getByRole("button", { name: "Hide comments" }));
    expect(screen.queryByTestId("comments-panel")).toBeNull();

    // Comment data refreshes — same comment ID still in deps, effect would
    // re-apply if not for the one-shot ref.
    useCommentsMock.mockReturnValue(makeCommentsQuery([comment, makeComment("c2")]));
    rerender(viewerTree({ open: true, path: "file1.py", initialSearch: "comment=c1" }));

    // Panel must stay closed — linkedCommentAppliedRef.current=true prevents
    // the effect from applying the comment a second time.
    // Failure: the ref guard was removed, causing the panel to reopen on data refresh.
    expect(screen.queryByTestId("comments-panel")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-9b293e769d4646
  it.skip("leaves the panel closed when ?comment= ID is not found in the loaded data", () => {
    // If the linked comment no longer exists (e.g. was deleted), the panel must
    // not open — the guard `if (!comment) return` prevents it.
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));

    renderViewer({ open: true, path: "file1.py", initialSearch: "comment=nonexistent" });

    // Panel must stay closed — no comment was matched.
    // Failure: the guard was removed, causing the panel to open even when the
    // comment could not be found.
    expect(screen.queryByTestId("comments-panel")).toBeNull();
  });
});

describe("FileViewer URL sync — comment param (write)", () => {
  // TRIUNE-FULL-AUDIT-a15d5ae0a8b5fa
  it.skip("adds ?comment=<id> to the URL when a comment is clicked in the panel", () => {
    // Clicking a comment in CommentsPanel should sync its ID into the URL so
    // the address bar is always shareable without needing the explicit Copy Link button.
    // Failure: onClickComment handler doesn't call setSearchParams, so the param
    // is never written and the URL has no ?comment= after the click.
    const comment = makeComment("c1");
    useCommentsMock.mockReturnValue(makeCommentsQuery([comment]));

    renderViewer({ open: true, path: "file1.py" });

    // Manually open the panel.
    fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
    expect(screen.getByTestId("comments-panel")).toBeInTheDocument();

    // Click the comment via the mock's exposed button.
    fireEvent.click(screen.getByRole("button", { name: "comment c1" }));

    // ?comment=c1 must now appear in the URL.
    // Failure: setSearchParams was not called from onClickComment.
    expect(screen.getByTestId("url-params").textContent).toContain("comment=c1");
  });

  // TRIUNE-FULL-AUDIT-7da8a67fd8f2c2
  it.skip("updates ?comment= in the URL when a different comment is clicked", () => {
    // Clicking a second comment should replace the existing ?comment= param,
    // not accumulate multiple IDs.
    // Failure: setSearchParams was not called, or the param was appended
    // instead of replaced, leaving both IDs in the URL.
    const c1 = makeComment("c1");
    const c2 = makeComment("c2");
    useCommentsMock.mockReturnValue(makeCommentsQuery([c1, c2]));

    renderViewer({ open: true, path: "file1.py" });

    // Manually open the panel.
    fireEvent.click(screen.getByRole("button", { name: "Show comments" }));

    fireEvent.click(screen.getByRole("button", { name: "comment c1" }));
    expect(screen.getByTestId("url-params").textContent).toContain("comment=c1");

    fireEvent.click(screen.getByRole("button", { name: "comment c2" }));

    // URL must reflect the NEW selection, not accumulate both.
    expect(screen.getByTestId("url-params").textContent).toContain("comment=c2");
    expect(screen.getByTestId("url-params").textContent).not.toContain("comment=c1");
  });

  // TRIUNE-FULL-AUDIT-db8d1a87cb1a33
  it.skip("does not write an addressed card selection to the URL", () => {
    const open = makeComment("c1");
    const addressed = makeComment("c2", "addressed");
    useCommentsMock.mockReturnValue(makeCommentsQuery([open, addressed]));

    renderViewer({ open: true, path: "file1.py" });
    fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
    fireEvent.click(screen.getByRole("button", { name: "comment c1" }));
    expect(screen.getByTestId("url-params").textContent).toContain("comment=c1");

    fireEvent.click(screen.getByRole("button", { name: "comment c2" }));

    expect(screen.getByTestId("url-params").textContent).not.toContain("comment=");
    expect(screen.getByTestId("comments-panel")).toHaveAttribute("data-active-comment-id", "c2");
  });
});

describe("FileViewer addressed selection", () => {
  // TRIUNE-FULL-AUDIT-69c5476dbb8f54
  it.skip("keeps the selected comment active while Address All moves it", () => {
    const mutate = vi.fn();
    useOptionalCommentSenderMock.mockReturnValue({ mutate, isPending: false });
    const comment = makeComment("c1");
    useCommentsMock.mockReturnValue(makeCommentsQuery([comment]));

    renderViewer({ open: true, path: "file1.py", agentId: "recipient-agent" });
    fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
    fireEvent.click(screen.getByRole("button", { name: "comment c1" }));
    fireEvent.click(screen.getByRole("button", { name: "address all comments" }));

    expect(mutate).toHaveBeenCalledWith({ comment_ids: ["c1"] });
    expect(screen.getByTestId("comments-panel")).toHaveAttribute("data-active-comment-id", "c1");
  });
});

describe("FileViewer copy-link action", () => {
  // TRIUNE-FULL-AUDIT-a928c683a7ba94
  it.skip("keeps Copy link in the three-dot menu instead of the header toolbar", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    renderViewer({ open: true });

    expect(screen.queryByRole("button", { name: "Copy link to file" })).toBeNull();
    fireEvent.pointerDown(screen.getByRole("button", { name: "View settings" }), { button: 0 });
    expect(screen.getByRole("menuitem", { name: "Copy link to file" })).toBeInTheDocument();
  });
});

describe("FileViewer clickable file path", () => {
  beforeEach(() => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    vi.mocked(copyText).mockReset().mockResolvedValue(undefined);
  });

  // TRIUNE-FULL-AUDIT-40f9bf2bd5fb9f
  it.skip.each(["editor", "preview", "source"] as const)(
    "copies the complete displayed path from Markdown %s mode",
    async (mode) => {
      writeFileViewPreferences({ ...DEFAULT_FILE_VIEW_PREFERENCES, previewableViewMode: mode });
      const path = "/home/user/work notes/design-review/compat-doc-full.md";
      renderViewer({ open: true, path });
      const pathButton = screen.getByRole("button", { name: `Copy file path: ${path}` });
      expect(screen.getByText(path)).toBeInTheDocument();

      fireEvent.click(pathButton);

      expect(copyText).toHaveBeenCalledWith(path);
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Path copied", { description: path }),
      );
    },
  );

  // TRIUNE-FULL-AUDIT-720d27c551cd53
  it.skip("copies the absolute workspace path after the path prop changes", () => {
    const context = localDesktopContext();
    const { rerender } = render(
      <FileViewerContext.Provider value={context}>
        {viewerTree({ open: true, path: "src/first.py" })}
      </FileViewerContext.Provider>,
    );
    rerender(
      <FileViewerContext.Provider value={context}>
        {viewerTree({ open: true, path: "src/second.py" })}
      </FileViewerContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy file path: /repo/src/second.py" }));

    expect(copyText).toHaveBeenCalledWith("/repo/src/second.py");
  });

  // TRIUNE-FULL-AUDIT-f03d2b376e4a82
  it.skip.each([
    ["/", "notes.md", "/notes.md"],
    ["C:\\work\\", "docs\\notes.md", "C:\\work\\docs\\notes.md"],
    ["/repo", "/tmp/notes.md", "/tmp/notes.md"],
  ])("copies the host path for root %s and file %s", (root, path, expectedPath) => {
    const context = localDesktopContext();
    context.workspaceRoot = root;
    render(
      <FileViewerContext.Provider value={context}>
        {viewerTree({ open: true, path })}
      </FileViewerContext.Provider>,
    );

    const copyButton = screen.getByRole("button", { name: `Copy file path: ${expectedPath}` });
    expect(screen.getByText(expectedPath)).toBeInTheDocument();
    fireEvent.click(copyButton);

    expect(copyText).toHaveBeenCalledWith(expectedPath);
  });

  it("does not claim to copy a relative path while the workspace root is unknown", () => {
    renderViewer({ open: true, path: "src/file.py" });

    fireEvent.click(screen.getByRole("button", { name: "Copy file path: src/file.py" }));

    expect(copyText).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Workspace path unavailable");
  });

  // TRIUNE-FULL-AUDIT-d0c9549b042ba7
  it.skip("keeps the path clickable when the mobile toolbar collapses", () => {
    vi.mocked(useIsMobileViewport).mockReturnValue(true);
    installCollapsedToolbar();
    const context = localDesktopContext();
    render(
      <FileViewerContext.Provider value={context}>
        {viewerTree({ open: true, path: "notes.md" })}
      </FileViewerContext.Provider>,
    );
    expect(screen.getByRole("button", { name: "More actions" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy file path: /repo/notes.md" }));

    expect(copyText).toHaveBeenCalledWith("/repo/notes.md");
  });

  it("reports a clipboard failure without claiming the path was copied", async () => {
    vi.mocked(copyText).mockRejectedValue(new Error("Clipboard unavailable"));
    renderViewer({ open: true, path: "/repo/file1.py" });

    fireEvent.click(screen.getByRole("button", { name: "Copy file path: /repo/file1.py" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not copy path", {
        description: "Clipboard unavailable",
      }),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});

function makeAnchoredComment(
  overrides: Partial<Comment> &
    Pick<Comment, "id" | "start_index" | "end_index" | "anchor_content">,
): Comment {
  return {
    conversation_id: "conv_1",
    path: "file1.py",
    body: "comment body",
    status: "draft",
    created_at: 0,
    created_by: null,
    ...overrides,
  } as Comment;
}

describe("classifyAndRemapComments", () => {
  // TRIUNE-FULL-AUDIT-7950292d94b70b
  it.skip("uses legacy search after the Markdown remapping module fails to load", () => {
    const comment = makeAnchoredComment({
      id: "failed-load",
      path: "doc.md",
      start_index: 0,
      end_index: 16,
      anchor_content: "say word now",
    });
    const addressed = { ...comment, id: "addressed", status: "addressed" as const };
    expect(classifyAndRemapComments([comment], "prefix say word now").open).toEqual([comment]);
    expect(classifyAndRemapComments([comment, addressed], "prefix say word now", null)).toEqual({
      open: [{ ...comment, start_index: 7, end_index: 19 }],
      addressed: [addressed],
    });
  });
  // TRIUNE-FULL-AUDIT-e54066665e8530
  it.skip("uses source-aware remapping only for open formatted Markdown anchors", () => {
    const formatted = makeAnchoredComment({
      id: "formatted",
      path: "doc.md",
      start_index: 0,
      end_index: 16,
      anchor_content: "say word now",
    });
    const literal = { ...formatted, id: "literal", end_index: 12 };
    const addressed = { ...formatted, id: "addressed", status: "addressed" as const };
    const remapped = { ...formatted, start_index: 7, end_index: 19 };
    const remap = vi.fn(() => remapped);
    const result = classifyAndRemapComments(
      [formatted, literal, addressed],
      "prefix say word now",
      remap,
    );
    expect(result.open).toEqual([remapped, { ...literal, start_index: 7, end_index: 19 }]);
    expect(result.addressed).toEqual([addressed]);
    expect(remap).toHaveBeenCalledExactlyOnceWith(formatted, "prefix say word now");
  });
  // TRIUNE-FULL-AUDIT-ca7aa00a742dea
  it.skip.each(["doc.md", "doc.markdown", "doc.MD"])(
    "preserves a markup-spanning raw range in %s instead of relocating to a literal copy",
    (path) => {
      const comment = makeAnchoredComment({
        id: "split-word",
        path,
        start_index: 21,
        end_index: 27,
        anchor_content: "word",
      });

      expect(classifyAndRemapComments([comment], "[Details](word) word wo**rd**").open).toEqual([
        comment,
      ]);
    },
  );

  // TRIUNE-FULL-AUDIT-33d76fbf0b6c0a
  it.skip.each(["file1.py", "doc.md"])("still remaps literal source selections in %s", (path) => {
    const comment = makeAnchoredComment({
      id: "literal-word",
      path,
      start_index: 0,
      end_index: 4,
      anchor_content: "word",
    });

    expect(classifyAndRemapComments([comment], "prefix word").open).toEqual([
      { ...comment, start_index: 7, end_index: 11 },
    ]);
  });

  // TRIUNE-FULL-AUDIT-7fa06b4544a34f
  it.skip("buckets addressed comments separately and never remaps them", () => {
    const fileContent = "AAAA\nhello world\n";
    const addressed = makeAnchoredComment({
      id: "c_done",
      status: "addressed",
      start_index: 0,
      end_index: 5,
      anchor_content: "hello",
    });

    const result = classifyAndRemapComments([addressed], fileContent);

    expect(result.open).toHaveLength(0);
    expect(result.addressed).toHaveLength(1);
    expect(result.addressed[0].start_index).toBe(0);
    expect(result.addressed[0].end_index).toBe(5);
  });

  // TRIUNE-FULL-AUDIT-e736b250731e12
  it.skip("keeps a draft comment at its stored offsets when the anchor still matches", () => {
    const c = makeAnchoredComment({
      id: "c1",
      start_index: 0,
      end_index: 5,
      anchor_content: "hello",
    });

    const result = classifyAndRemapComments([c], "hello world");

    expect(result.open).toHaveLength(1);
    expect(result.open[0].start_index).toBe(0);
    expect(result.open[0].end_index).toBe(5);
  });

  // TRIUNE-FULL-AUDIT-cc28c0371a266a
  it.skip("keeps a short duplicate anchor at the closest stored occurrence", () => {
    const fileContent = "foo bar foo baz";
    const c = makeAnchoredComment({
      id: "c_short_duplicate",
      start_index: 8,
      end_index: 11,
      anchor_content: "foo",
    });

    const result = classifyAndRemapComments([c], fileContent);

    expect(result.open).toHaveLength(1);
    expect(result.open[0].start_index).toBe(8);
    expect(result.open[0].end_index).toBe(11);
  });

  // TRIUNE-FULL-AUDIT-af3dcaaf9a8536
  it.skip("remaps a draft comment's offsets when an edit above the anchor shifts it", () => {
    const anchor = "target text";
    const originalStart = 12;
    const fileContent = "NEW HEADER\npadding line\n" + anchor + " trailing";
    const newStart = fileContent.indexOf(anchor);
    expect(newStart).not.toBe(originalStart); // the anchor really moved

    const c = makeAnchoredComment({
      id: "c2",
      start_index: originalStart,
      end_index: originalStart + anchor.length,
      anchor_content: anchor,
    });

    const result = classifyAndRemapComments([c], fileContent);

    expect(result.open).toHaveLength(1);
    expect(result.open[0].start_index).toBe(newStart);
    expect(result.open[0].end_index).toBe(newStart + anchor.length);
  });

  // TRIUNE-FULL-AUDIT-81a444aa91cfad
  it.skip("keeps a draft comment (detached) when its anchor was deleted from the file", () => {
    const c = makeAnchoredComment({
      id: "c3",
      start_index: 40,
      end_index: 60,
      anchor_content: "def deleted_function():",
    });

    // Anchor text is absent — comment must be kept at stored offsets, not dropped.
    const result = classifyAndRemapComments([c], "completely different content");

    expect(result.open).toHaveLength(1);
    expect(result.open[0].id).toBe("c3");
    expect(result.open[0].start_index).toBe(40);
    expect(result.open[0].end_index).toBe(60);
  });

  // TRIUNE-FULL-AUDIT-6d49eddde57722
  it.skip("falls back to a global search when no occurrence is near the stored offset", () => {
    // Only occurrence is ~600 chars from the stale stored offset (outside the
    // ±200 nearby window), so the global-search fallback must still find it.
    const anchor = "x = 1";
    const fileContent = "y = 2\n".repeat(100) + anchor;
    const realIdx = fileContent.indexOf(anchor);

    const c = makeAnchoredComment({
      id: "c4",
      start_index: 0,
      end_index: anchor.length,
      anchor_content: anchor,
    });

    const result = classifyAndRemapComments([c], fileContent);

    expect(result.open).toHaveLength(1);
    expect(result.open[0].start_index).toBe(realIdx);
    expect(result.open[0].end_index).toBe(realIdx + anchor.length);
  });

  // TRIUNE-FULL-AUDIT-47641888a8f029
  it.skip("keeps draft comments at stored offsets while file content is still loading", () => {
    // Empty fileContent (query unresolved) must not drop comments.
    const c = makeAnchoredComment({
      id: "c5",
      start_index: 10,
      end_index: 20,
      anchor_content: "something",
    });

    const result = classifyAndRemapComments([c], "");

    expect(result.open).toHaveLength(1);
    expect(result.open[0].start_index).toBe(10);
    expect(result.open[0].end_index).toBe(20);
  });

  // TRIUNE-FULL-AUDIT-70bd50fd502c8e
  it.skip("keeps an anchor-less draft comment unchanged", () => {
    const c = makeAnchoredComment({
      id: "c6",
      start_index: 0,
      end_index: 0,
      anchor_content: null,
    });

    const result = classifyAndRemapComments([c], "any content");

    expect(result.open).toHaveLength(1);
    expect(result.open[0].id).toBe("c6");
  });

  // TRIUNE-FULL-AUDIT-d012d96868e726
  it.skip("skips remapping for PDF geometry anchors", () => {
    const anchor = encodePdfAnchor(1, [{ x: 0.1, y: 0.2, w: 0.3, h: 0.04 }], "Hello PDF");
    const c = makeAnchoredComment({
      id: "c_pdf",
      start_index: anchor.start_index,
      end_index: anchor.end_index,
      anchor_content: anchor.anchor_content,
    });

    const result = classifyAndRemapComments([c], "%PDF-1.4 binary bytes");

    expect(result.open).toHaveLength(1);
    expect(result.open[0]).toEqual(c);
  });

  // Spec/xfail: a draft comment whose anchor can no longer be found
  // is currently returned in `open` at its stale stored offsets with no marker,
  // so the UI shows it as if still attached. The desired behavior is a
  // first-class detached/stale flag the UI can surface. `it.fails` asserts the
  // current code does NOT yet flag detached comments; flip to a normal `it`
  // once that lands.
  it.fails("flags a draft comment as detached when its anchor was deleted", () => {
    const c = makeAnchoredComment({
      id: "c_detached",
      start_index: 40,
      end_index: 60,
      anchor_content: "def deleted_function():",
    });

    const result = classifyAndRemapComments([c], "completely different content");

    // Spec: the un-remappable comment carries an explicit detached/stale marker.
    const flagged = result.open[0] as Comment & { detached?: boolean; stale?: boolean };
    expect(flagged.detached ?? flagged.stale).toBe(true);
  });
});

// ── Header close affordance ─────────────────────────────────────────────────
//
// The left-side ← back arrow is the dismiss affordance for the mobile
// full-screen overlay (non-frameless). On desktop the viewer is embedded in
// the tabbed Files rail (frameless), where tabs own open/close, so the back
// button is hidden there.

describe("FileViewer header close affordance", () => {
  // TRIUNE-FULL-AUDIT-97cdc5fb039ee3
  it.skip.each([false, true])(
    "invokes onClose for a mobile overlay (frameless=%s)",
    (frameless) => {
      useCommentsMock.mockReturnValue(makeCommentsQuery([]));
      const onClose = vi.fn();
      render(viewerTree({ open: true, onClose, frameless, mobileOverlay: true }));

      fireEvent.click(screen.getByRole("button", { name: "Close file viewer" }));

      // Clicking the back arrow dismisses the mobile overlay. A failure here
      // means the back button was removed from the mobile path too (it should
      // only be gated out in frameless/desktop mode).
      expect(onClose).toHaveBeenCalledTimes(1);
    },
  );

  // TRIUNE-FULL-AUDIT-4542e0ff1a7721
  it.skip("hides the back button in frameless (desktop rail) mode", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/"]}>
          <FileViewer frameless open conversationId="conv_1" path="file1.py" onClose={vi.fn()} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // No back button in the embedded tabbed editor — the absence proves the
    // [aria-label="Close file viewer"] mode toggle is gone on desktop. A
    // failure here means the gating regressed and the button reappeared.
    expect(screen.queryByRole("button", { name: "Close file viewer" })).toBeNull();
  });
});

// The comments panel defaults closed on each mount; toggling it open renders
// the panel. (Cross-remount persistence was removed with the single Files tab.)
describe("FileViewer comments panel", () => {
  // TRIUNE-FULL-AUDIT-f17697ce290d13
  it.skip("defaults closed and renders when the user opens it", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    render(viewerTree({ open: true }));

    expect(screen.queryByTestId("comments-panel")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
    expect(screen.getByTestId("comments-panel")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Hide comments" }));
    expect(screen.queryByTestId("comments-panel")).toBeNull();
  });
});

// ── localStorage persistence (survive a page refresh) ───────────────────────
//
// The diff/layout/preview choices are global preferences persisted to
// localStorage so they survive a full page reload — modeled as an unmount +
// a brand-new mount with NO URL params (the state a refresh starts from).
// commentsOpen is deliberately not persisted.

describe("FileViewer view-preference persistence across refresh", () => {
  // TRIUNE-FULL-AUDIT-f058a9cf2f06f9
  it.skip("a fresh mount restores the diff + split layout chosen by a previous instance", async () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));

    // First instance: user turns diff on and switches to split. The viewer's
    // persist effect writes both to localStorage.
    const first = render(viewerTree({ open: true }));
    fireEvent.click(screen.getByRole("button", { name: "Show diff" }));
    fireEvent.click(screen.getByRole("button", { name: "Split view" }));

    // Simulate a page refresh: tear the tree down and mount a brand-new viewer
    // with no URL params. The only way it can come up in split-diff is by
    // reading the persisted preference.
    first.unmount();
    render(viewerTree({ open: true }));

    // The split diff actually renders: the diff viewer is present and the
    // toggle offers "Unified view" (its label is the *other* layout). If the
    // write or seed-read were broken, diff would be off and the viewer absent.
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unified view" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-ce3c8ecd7ba8ee
  it.skip("?diff=1 forces diff on even when the persisted preference is diff-off", async () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));

    // First instance: turn diff on then back off so a diff-off preference is
    // written to storage.
    const first = render(viewerTree({ open: true }));
    fireEvent.click(screen.getByRole("button", { name: "Show diff" }));
    fireEvent.click(screen.getByRole("button", { name: "Exit diff view" }));
    first.unmount();

    // A shared link with ?diff=1 must still open in diff view, overriding the
    // persisted diff-off preference.
    render(viewerTree({ open: true, initialSearch: "diff=1" }));

    // The diff viewer is present — diffActive=true came from ?diff=1, not
    // storage (which holds false). If the URL override were dropped the viewer
    // would be absent.
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
  });
});

// ── Markdown preview / edit / source modes ──────────────────────────────────
//
// HTML has always had a rendered "preview" pane; markdown had editor ↔ source.
// A read-only rendered preview was added for markdown as a third mode: markdown
// opens in the rich-text editor by default, with the preview and raw source one
// tap away in the "View mode" dropdown.

describe("FileViewer markdown preview/edit/source modes", () => {
  beforeEach(() => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  });

  const viewModeOf = () => screen.getByTestId("code-viewer").getAttribute("data-view-mode");

  // Markdown's three modes live behind a single "View mode" dropdown (the
  // toolbar was too full for three side-by-side buttons). Open it, then click
  // the wanted option. Radix menus open on pointerdown, not click.
  const openModeMenu = () =>
    fireEvent.pointerDown(screen.getByRole("button", { name: /^View mode/ }), { button: 0 });
  const selectMode = (mode: "Preview" | "Edit" | "Source") => {
    openModeMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: mode }));
  };

  // TRIUNE-FULL-AUDIT-6d150d80cdaacf
  it.skip("opens a markdown file in the rich-text editor by default", () => {
    // notes.md is not a changed file, so no diff view competes — the default
    // previewable mode ("editor") must reach CodeViewer for markdown. Preview
    // and source are reachable from the toolbar dropdown, not the default.
    renderViewer({ open: true, path: "notes.md" });
    expect(viewModeOf()).toBe("editor");
  });

  // TRIUNE-FULL-AUDIT-da4dec201ca2b2
  it.skip("offers Preview, Edit, and Source options in the view-mode menu", () => {
    renderViewer({ open: true, path: "notes.md" });
    openModeMenu();
    expect(screen.getByRole("menuitem", { name: "Preview" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Source" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-0c8075c2d3e77c
  it.skip("switches markdown to the rich-text editor when Edit is chosen", () => {
    renderViewer({ open: true, path: "notes.md" });
    selectMode("Edit");
    expect(viewModeOf()).toBe("editor");
  });

  // TRIUNE-FULL-AUDIT-6072bd4a1548e2
  it.skip("switches markdown to raw source when Source is chosen", () => {
    renderViewer({ open: true, path: "notes.md" });
    selectMode("Source");
    expect(viewModeOf()).toBe("source");
  });

  it("soft wraps Markdown Source through the shared preference and hides the control in Edit", async () => {
    vi.mocked(useFileContent).mockReturnValue({
      data: { path: "notes.md", content: "# Notes", encoding: "utf-8" },
    } as ReturnType<typeof useFileContent>);
    renderViewer({ open: true, path: "notes.md" });
    const viewer = await screen.findByTestId("code-viewer");
    selectMode("Source");
    const wrap = screen.getByRole("button", { name: "Wrap lines" });
    expect(wrap).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(wrap);
    expect(viewer).toHaveAttribute("data-wrap-lines", "true");
    selectMode("Edit");
    expect(screen.queryByRole("button", { name: "Wrap lines" })).toBeNull();
    selectMode("Source");
    expect(screen.getByRole("button", { name: "Wrap lines" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  // TRIUNE-FULL-AUDIT-5447d52988f5eb
  it.skip("returns markdown to the preview from another mode", () => {
    renderViewer({ open: true, path: "notes.md" });
    selectMode("Source");
    expect(viewModeOf()).toBe("source");
    selectMode("Preview");
    expect(viewModeOf()).toBe("preview");
  });

  // TRIUNE-FULL-AUDIT-a7ce2ad50be043
  it.skip("does not offer the markdown view-mode menu for HTML files", () => {
    // HTML has no rich-text editor — only a single preview ↔ source toggle, not
    // the markdown tri-state picker. The "View mode" dropdown must not appear.
    renderViewer({ open: true, path: "page.html" });
    expect(screen.queryByRole("button", { name: /^View mode/ })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-acd68720261fc7
  it.skip("keeps HTML's preview-default and preview ↔ source toggle intact", () => {
    renderViewer({ open: true, path: "page.html" });
    expect(viewModeOf()).toBe("preview");
    // In preview, the single toggle switches to source (existing behavior).
    fireEvent.click(screen.getByRole("button", { name: "View source" }));
    expect(viewModeOf()).toBe("source");
  });

  it.each([
    ["Edit", "editor", "Source", "source"],
    ["Source", "source", "Preview", "preview"],
  ] as const)(
    "guards unsaved Markdown edits when switching from %s",
    async (from, fromMode, to, toMode) => {
      renderViewer({ open: true, path: "notes.md" });
      await screen.findByTestId("code-viewer");
      selectMode(from);
      expect(viewModeOf()).toBe(fromMode);
      // Mark the editor dirty (the mock forwards onDirtyChange).
      fireEvent.click(screen.getByRole("button", { name: "make dirty" }));
      // Leaving the editor with unsaved edits must NOT switch immediately — it
      // pops the discard confirmation and stays in the editor.
      selectMode(to);
      expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
      expect(viewModeOf()).toBe(fromMode);
      // Confirming the discard performs the deferred switch.
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
      expect(viewModeOf()).toBe(toMode);
    },
  );

  it("switches out of a clean markdown editor immediately, with no discard dialog", () => {
    renderViewer({ open: true, path: "notes.md" });
    selectMode("Edit");
    expect(viewModeOf()).toBe("editor");
    // No dirty signal — switching is immediate and raises no dialog.
    selectMode("Preview");
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect(viewModeOf()).toBe("preview");
  });

  it("does not pop a discard dialog when re-selecting the active markdown mode while dirty", () => {
    renderViewer({ open: true, path: "notes.md" });
    selectMode("Edit");
    fireEvent.click(screen.getByRole("button", { name: "make dirty" }));
    // Choosing the mode you are already on is a no-op — it must not run the
    // dirty guard (which would otherwise confusingly offer to discard edits).
    selectMode("Edit");
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    expect(viewModeOf()).toBe("editor");
  });

  // TRIUNE-FULL-AUDIT-62c0007965d3b1
  it.skip("reaches HTML source in a single click even when the shared preference is 'editor'", () => {
    // A user who picked the markdown rich-text editor leaves "editor" in the
    // shared preference. Opening an HTML file resolves that to preview (HTML has
    // no editor); the source toggle must reach source on the FIRST click, not
    // no-op because the raw stored value isn't "preview".
    writeFileViewPreferences({
      diffActive: false,
      diffLayout: "unified",
      previewableViewMode: "editor",
      hideWhitespace: false,
      wrapLines: false,
    });
    renderViewer({ open: true, path: "page.html" });
    expect(viewModeOf()).toBe("preview");
    fireEvent.click(screen.getByRole("button", { name: "View source" }));
    expect(viewModeOf()).toBe("source");
  });

  // TRIUNE-FULL-AUDIT-7874583793203f
  it.skip("falls back to preview (not editor) for HTML when the shared preference is 'editor'", () => {
    // HTML has no rich-text editor, so a carried-over "editor" preference must
    // resolve to the rendered preview and never offer an Edit toggle.
    writeFileViewPreferences({
      diffActive: false,
      diffLayout: "unified",
      previewableViewMode: "editor",
      hideWhitespace: false,
      wrapLines: false,
    });
    renderViewer({ open: true, path: "page.html" });
    expect(viewModeOf()).toBe("preview");
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-850a50a3151566
  it.skip("restores the chosen markdown mode across a remount (persistence)", () => {
    // Mirror the diff/layout refresh test for the tri-state previewable mode:
    // pick Source, tear the tree down, remount with no URL params, and confirm
    // the seed-on-mount read restores Source rather than the preview default.
    const first = render(viewerTree({ open: true, path: "notes.md" }));
    selectMode("Source");
    expect(viewModeOf()).toBe("source");
    first.unmount();
    render(viewerTree({ open: true, path: "notes.md" }));
    expect(viewModeOf()).toBe("source");
  });

  // TRIUNE-FULL-AUDIT-4597d861d44d6d
  it.skip.each(["preview", "source"] as const)(
    "forces the editor on a ?comment= deep link even when the preference is %s",
    (pref) => {
      // Following a comment link must land on the rich-text editor so the
      // comment's anchor highlight is visible — that's the whole point of the
      // link. This holds regardless of the user's sticky preference: Preview
      // can't render the highlight at all, and even Source is overridden so the
      // deep link is consistent. Seed a non-editor preference so the bias (not
      // the default) is what's under test.
      writeFileViewPreferences({
        diffActive: false,
        diffLayout: "unified",
        previewableViewMode: pref,
        hideWhitespace: false,
        wrapLines: false,
      });
      useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("c1")]));
      renderViewer({ open: true, path: "notes.md", initialSearch: "comment=c1" });
      expect(viewModeOf()).toBe("editor");
      // Once the user explicitly picks a mode, the deep-link bias is dropped.
      selectMode("Preview");
      expect(viewModeOf()).toBe("preview");
    },
  );

  // TRIUNE-FULL-AUDIT-dd2a4d60f92532
  it.skip("keeps a dirty deep-linked editor when the discard dialog is cancelled", () => {
    // The bias must only drop when the switch actually proceeds: cancelling the
    // discard prompt has to leave the editor (and its unsaved edits) intact, not
    // fall through to preview. Seed Preview so the bias (not the default) is
    // what puts us in the editor.
    writeFileViewPreferences({
      diffActive: false,
      diffLayout: "unified",
      previewableViewMode: "preview",
      hideWhitespace: false,
      wrapLines: false,
    });
    useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("c1")]));
    renderViewer({ open: true, path: "notes.md", initialSearch: "comment=c1" });
    expect(viewModeOf()).toBe("editor");
    fireEvent.click(screen.getByRole("button", { name: "make dirty" }));
    selectMode("Preview");
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(viewModeOf()).toBe("editor");
  });
});

// ── Split/unified toggle width gating ───────────────────────────────────────
//
// Side-by-side ("split") is only usable once the diff area clears Monaco's
// 900px breakpoint; below that the toggle is hidden so users aren't offered a
// no-op control. file1.py is a changed file, so diff is available.

describe("FileViewer split-toggle width gating", () => {
  it("switches layouts in the comparison row when the diff area is at least 900px wide", async () => {
    installContentWidth(1000);
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    renderViewer({ open: true });
    expect(screen.queryByRole("button", { name: "Split view" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show diff" }));
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
    const row = screen
      .getByRole("button", { name: "Diff comparison" })
      .closest<HTMLElement>(".workspace-control-header")!;
    const split = screen.getByRole("button", { name: "Split view" });
    expect(row).toContainElement(split);
    fireEvent.click(split);
    fireEvent.click(within(row).getByRole("button", { name: "Unified view" }));
    expect(within(row).getByRole("button", { name: "Split view" })).toBeInTheDocument();
  });

  it("hides the split/unified toggle when the diff area is narrower than 900px", async () => {
    installContentWidth(600);
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    renderViewer({ open: true, initialSearch: "diff=1" });

    // Diff is still shown — only the layout toggle is gated. At 600px (< 900)
    // split would be forced inline by Monaco, so the toggle is suppressed.
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Split view" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Unified view" })).toBeNull();
  });
});

// ── View settings "⋯" menu ──────────────────────────────────────────────────
//
// Find, Download, and the diff-only toggles (wrap lines, hide whitespace) are
// folded into one "View settings" overflow menu to save toolbar width. The
// toggles keep the menu open and drive props on the diff viewer; the diff-only
// items are hidden outside diff view. Radix menus open on pointerdown.

describe("FileViewer view-settings menu", () => {
  beforeEach(() => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  });

  const openSettingsMenu = () =>
    fireEvent.pointerDown(screen.getByRole("button", { name: "View settings" }), { button: 0 });

  it("offers Find and Download but no diff toggles outside diff view", () => {
    render(viewerTree({ open: true }));
    openSettingsMenu();
    expect(screen.getByRole("menuitem", { name: "Find in file" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Download file" })).toBeInTheDocument();
    // Source owns its own wrap button outside the settings menu.
    expect(screen.queryByRole("menuitem", { name: "Wrap lines" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Hide whitespace changes" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-de2b9a8b340ce8
  it.skip("offers the file manager reveal for a file on this machine", async () => {
    const revealFile = vi.fn(() => Promise.resolve(true));
    vi.stubGlobal("triuneDesktop", {
      kind: "electron",
      revealFile,
      getHostIdentity: () => Promise.resolve({ cliInstalled: true, hostId: "this-mac" }),
    });
    const context = localDesktopContext();
    render(
      <FileViewerContext.Provider value={context}>
        {viewerTree({ open: true })}
      </FileViewerContext.Provider>,
    );
    await act(() => Promise.resolve());
    openSettingsMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /^Show in / }));
    expect(revealFile).toHaveBeenCalledWith("this-mac", "/repo/file1.py");
  });

  // TRIUNE-FULL-AUDIT-e22694a44d8b4e
  it.skip("adds the wrap-lines and whitespace toggles in diff view", async () => {
    render(viewerTree({ open: true, initialSearch: "diff=1" }));
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
    openSettingsMenu();
    expect(screen.getByRole("menuitem", { name: "Wrap lines" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Hide whitespace changes" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-4653b79cdd912d
  it.skip("toggling Wrap lines flips the diff viewer's wrapLines prop", async () => {
    render(viewerTree({ open: true, initialSearch: "diff=1" }));
    const diff = await screen.findByTestId("diff-viewer");
    expect(diff).toHaveAttribute("data-wrap-lines", "false");
    openSettingsMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Wrap lines" }));
    // The prop flips without re-opening — the toggle drives the diff editor.
    expect(screen.getByTestId("diff-viewer")).toHaveAttribute("data-wrap-lines", "true");
  });

  // TRIUNE-FULL-AUDIT-eec456708ec45f
  it.skip("toggling Hide whitespace flips the diff viewer's hideWhitespace prop", async () => {
    render(viewerTree({ open: true, initialSearch: "diff=1" }));
    const diff = await screen.findByTestId("diff-viewer");
    expect(diff).toHaveAttribute("data-hide-whitespace", "false");
    openSettingsMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide whitespace changes" }));
    expect(screen.getByTestId("diff-viewer")).toHaveAttribute("data-hide-whitespace", "true");
  });

  // TRIUNE-FULL-AUDIT-cb0c13a567577f
  it.skip("persists the wrap-lines choice across a refresh", async () => {
    const first = render(viewerTree({ open: true, initialSearch: "diff=1" }));
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
    openSettingsMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Wrap lines" }));
    expect(screen.getByTestId("diff-viewer")).toHaveAttribute("data-wrap-lines", "true");

    // A fresh mount (refresh) can only come up wrapped by reading the persisted
    // preference — ?diff=1 restores diff view, wrap comes from localStorage.
    first.unmount();
    render(viewerTree({ open: true, initialSearch: "diff=1" }));
    expect(await screen.findByTestId("diff-viewer")).toHaveAttribute("data-wrap-lines", "true");
  });
});

// ── Collapsed toolbar overflow "⋯" menu ─────────────────────────────────────
//
// When the header is too narrow for the inline action buttons, they all fold
// into one "⋯" ("More actions") overflow menu. The settings menu's items
// (Find, Download, and the diff-only wrap/whitespace toggles) are already
// independent, so they flatten straight into this overflow rather than nesting
// a second "⋯" submenu inside it. The mutually-exclusive view-mode picker still
// collapses to a submenu (its "one selected choice" semantics need it).

describe("FileViewer collapsed-toolbar overflow menu", () => {
  beforeEach(() => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    installCollapsedToolbar();
  });

  const openOverflowMenu = () =>
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions" }), { button: 0 });

  it("copies the attachment link from the narrow toolbar and keeps one download action", async () => {
    const attachment = capturedFile("notes.md", "text/markdown");
    const user = userEvent.setup();
    renderViewer({ open: true, attachment, path: attachment.fileQuery.data!.path });
    openOverflowMenu();
    expect(screen.getAllByRole("menuitem", { name: /Download/ })).toHaveLength(1);
    expect(screen.queryByRole("menuitem", { name: /diff/i })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Copy link to file" }));
    expect(await navigator.clipboard.readText()).toBe(attachment.link);
  });

  // TRIUNE-FULL-AUDIT-43eefba37fd5fb
  it.skip("collapses the inline actions into a single '⋯' overflow menu", () => {
    render(viewerTree({ open: true }));
    // The inline buttons are gone; only the single overflow trigger remains.
    expect(screen.getByRole("button", { name: "More actions" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-d6be9e6369c0ad
  it.skip("flattens the settings items into the overflow menu (no '⋯'-in-'⋯' submenu)", () => {
    render(viewerTree({ open: true }));
    openOverflowMenu();
    // The settings items appear as flat rows in the overflow menu…
    expect(screen.getByRole("menuitem", { name: "Find in file" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Download file" })).toBeInTheDocument();
    // …and there is no nested "View settings" submenu trigger wrapping them.
    expect(screen.queryByRole("menuitem", { name: "View settings" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-d66d363396e664
  it.skip("flattens the diff-only wrap/whitespace toggles too, and they still work", async () => {
    render(viewerTree({ open: true, initialSearch: "diff=1" }));
    const diff = await screen.findByTestId("diff-viewer");
    expect(diff).toHaveAttribute("data-wrap-lines", "false");
    openOverflowMenu();
    // Diff toggles are flat rows here, not behind a "View settings" submenu.
    expect(screen.queryByRole("menuitem", { name: "View settings" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Wrap lines" }));
    expect(screen.getByTestId("diff-viewer")).toHaveAttribute("data-wrap-lines", "true");
  });

  // TRIUNE-FULL-AUDIT-d27d63564cfc26
  it.skip("keeps the mutually-exclusive view-mode picker as a submenu", () => {
    render(viewerTree({ open: true, path: "notes.md" }));
    openOverflowMenu();
    // Markdown's Preview/Edit/Source picker still nests (a submenu trigger),
    // since it carries a single highlighted "selected choice".
    expect(screen.getByRole("menuitem", { name: "View mode" })).toBeInTheDocument();
    // Its choices are not surfaced at the top level of the overflow menu.
    expect(screen.queryByRole("menuitem", { name: "Preview" })).toBeNull();
  });
});

describe("FileViewer keyboard shortcut — Alt+← / Alt+→", () => {
  const multipleFiles = [
    { path: "a.py", bytes: 1, modified_at: 100, name: "a.py", status: "modified" as const },
    { path: "b.py", bytes: 1, modified_at: 200, name: "b.py", status: "modified" as const },
    { path: "c.py", bytes: 1, modified_at: 300, name: "c.py", status: "modified" as const },
  ];

  beforeEach(() => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    vi.mocked(useWorkspaceComparisonChanges).mockReturnValue({
      data: { available: true, data: multipleFiles },
    } as ReturnType<typeof useWorkspaceComparisonChanges>);
  });

  afterEach(() => {
    vi.mocked(useWorkspaceComparisonChanges).mockReturnValue({
      data: {
        available: true,
        data: [
          { path: "file1.py", bytes: 10, modified_at: null, name: "file1.py", status: "modified" },
        ],
      },
    } as ReturnType<typeof useWorkspaceComparisonChanges>);
  });

  // TRIUNE-FULL-AUDIT-8cf739156bb6a5
  it.skip("navigates to the previous file on Alt+← when focus is not in a text field", () => {
    // alpha sort: [a.py, b.py, c.py]. Viewing b.py → prevPath=a.py.
    const onNavigateTo = vi.fn();
    renderViewer({ open: true, path: "b.py", sort: "alpha", onNavigateTo });

    // Event fired on body — not in any text field.
    // Failure: onNavigateTo was not called (shortcut was incorrectly suppressed).
    fireEvent.keyDown(document.body, { key: "ArrowLeft", altKey: true });

    expect(onNavigateTo).toHaveBeenCalledWith("a.py");
  });

  // TRIUNE-FULL-AUDIT-38fc854c0bd10f
  it.skip("navigates to the next file on Alt+→ when focus is not in a text field", () => {
    // alpha sort: [a.py, b.py, c.py]. Viewing b.py → nextPath=c.py.
    const onNavigateTo = vi.fn();
    renderViewer({ open: true, path: "b.py", sort: "alpha", onNavigateTo });

    fireEvent.keyDown(document.body, { key: "ArrowRight", altKey: true });

    expect(onNavigateTo).toHaveBeenCalledWith("c.py");
  });

  // TRIUNE-FULL-AUDIT-936edd5dfead80
  it.skip("keeps the changed file until the dirty draft is discarded", async () => {
    const browse = vi.fn();
    renderViewer({ open: true, path: "b.py", sort: "alpha", onNavigateTo: browse });
    fireEvent.click(await screen.findByRole("button", { name: "make dirty" }));
    fireEvent.click(screen.getByRole("button", { name: "Next file" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(browse).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Previous file" }));
    expect(browse).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(browse).toHaveBeenCalledExactlyOnceWith("a.py");
  });

  // TRIUNE-FULL-AUDIT-29f2f98980844b
  it.skip("does not navigate on Alt+← when the event target is a textarea (chat box)", () => {
    const onNavigateTo = vi.fn();
    renderViewer({ open: true, path: "b.py", sort: "alpha", onNavigateTo });

    // Simulate option+← typed while the chat textarea has focus.
    // Failure: onNavigateTo is called — word-navigation was stolen.
    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "ArrowLeft", altKey: true });

    expect(onNavigateTo).not.toHaveBeenCalled();

    document.body.removeChild(textarea);
  });

  // TRIUNE-FULL-AUDIT-3dd16b9e78c9f0
  it.skip("does not navigate on Alt+→ when the event target is a textarea (chat box)", () => {
    const onNavigateTo = vi.fn();
    renderViewer({ open: true, path: "b.py", sort: "alpha", onNavigateTo });

    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "ArrowRight", altKey: true });

    expect(onNavigateTo).not.toHaveBeenCalled();

    document.body.removeChild(textarea);
  });

  // TRIUNE-FULL-AUDIT-7777a4be3c9318
  it.skip("does not navigate on Alt+← when the event target is an input element", () => {
    const onNavigateTo = vi.fn();
    renderViewer({ open: true, path: "b.py", sort: "alpha", onNavigateTo });

    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: "ArrowLeft", altKey: true });

    expect(onNavigateTo).not.toHaveBeenCalled();

    document.body.removeChild(input);
  });

  // TRIUNE-FULL-AUDIT-62bf34b2333bb3
  it.skip("does not navigate on Alt+→ when the event target is an input element", () => {
    const onNavigateTo = vi.fn();
    renderViewer({ open: true, path: "b.py", sort: "alpha", onNavigateTo });

    // Simulate option+→ typed while a search input or other text field has focus.
    // Failure: onNavigateTo is called — word-navigation was stolen.
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: "ArrowRight", altKey: true });

    expect(onNavigateTo).not.toHaveBeenCalled();

    document.body.removeChild(input);
  });
});

describe("FileViewer Cmd+F opens find on Monaco surfaces", () => {
  // The Monaco-backed surfaces (code source/editor and the diff view) open
  // find via the shared `searchOpen` toggle rather than Monaco's own Cmd+F
  // keybinding — the keybinding needs editor focus and doesn't fire inside the
  // managed same-root embed, so cmd+f silently did nothing there. These assert
  // that a Cmd/Ctrl+F flips the toggle FileViewer hands each surface.
  let platform: string;

  beforeEach(() => {
    platform = "MacIntel";
    vi.spyOn(navigator, "platform", "get").mockImplementation(() => platform);
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  });

  const searchOpenOf = (testId: string) =>
    screen.getByTestId(testId).getAttribute("data-search-open");

  // TRIUNE-FULL-AUDIT-a4d943a85b3ee9
  it.skip("opens find on the code (source) surface with Cmd+F", () => {
    renderViewer({ open: true, path: "file1.py" });
    expect(searchOpenOf("code-viewer")).toBe("false");
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(searchOpenOf("code-viewer")).toBe("true");
  });

  // TRIUNE-FULL-AUDIT-85e279b2d4235e
  it.skip("opens find on the code surface with Ctrl+F (Windows/Linux)", () => {
    platform = "Linux x86_64";
    renderViewer({ open: true, path: "file1.py" });
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(searchOpenOf("code-viewer")).toBe("true");
  });

  // TRIUNE-FULL-AUDIT-2ca32df2c2a9dd
  it.skip("does not intercept Ctrl+F on macOS", () => {
    renderViewer({ open: true, path: "file1.py" });
    const event = new KeyboardEvent("keydown", {
      key: "f",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(searchOpenOf("code-viewer")).toBe("false");
  });

  // TRIUNE-FULL-AUDIT-af6d4c057c2e0e
  it.skip("opens find in the diff view with Cmd+F", async () => {
    renderViewer({ open: true, path: "file1.py", initialSearch: "diff=1" });
    // Diff view renders MonacoDiffViewer, not CodeViewer.
    expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
    expect(searchOpenOf("diff-viewer")).toBe("false");
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(searchOpenOf("diff-viewer")).toBe("true");
  });

  // TRIUNE-FULL-AUDIT-116c4e2978194a
  it.skip("does not intercept Cmd+Shift+F (leaves other chords alone)", () => {
    renderViewer({ open: true, path: "file1.py" });
    fireEvent.keyDown(window, { key: "f", metaKey: true, shiftKey: true });
    expect(searchOpenOf("code-viewer")).toBe("false");
  });

  // TRIUNE-FULL-AUDIT-13d5325eb5762e
  it.skip("leaves the markdown editor surface to CodeViewer's own find handler", () => {
    // Markdown defaults to the rich-text editor — a non-Monaco surface whose
    // Cmd+F is owned by CodeViewer, so FileViewer's handler must stay inert
    // (the mocked CodeViewer never flips searchOpen on its own).
    renderViewer({ open: true, path: "notes.md" });
    expect(screen.getByTestId("code-viewer").getAttribute("data-view-mode")).toBe("editor");
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(searchOpenOf("code-viewer")).toBe("false");
  });

  const insideButton = () =>
    within(screen.getByTestId("file-viewer")).getByRole("button", { name: "make dirty" });

  // TRIUNE-FULL-AUDIT-159c3377162626
  it.skip("opens find when the last interaction was inside the file viewer", () => {
    renderViewer({ open: true, path: "file1.py" });
    fireEvent.mouseDown(insideButton());
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(searchOpenOf("code-viewer")).toBe("true");
  });

  // TRIUNE-FULL-AUDIT-a259c3d56a72a4
  it.skip("does NOT open file find when focus moves to the chat composer (outside the viewer)", () => {
    renderViewer({ open: true, path: "file1.py" });
    // The viewer stays mounted beside the chat; focusing the composer must leave
    // Cmd+F to the browser's find-in-page, not the file's find.
    const composer = document.createElement("textarea");
    document.body.appendChild(composer);
    composer.focus();
    fireEvent.keyDown(composer, { key: "f", metaKey: true });
    expect(searchOpenOf("code-viewer")).toBe("false");
    document.body.removeChild(composer);
  });

  // TRIUNE-FULL-AUDIT-92bdc78fc32e8a
  it.skip("does NOT open file find after the user clicks a non-focusable chat area", () => {
    renderViewer({ open: true, path: "file1.py" });
    // Clicking a non-focusable region of the chat page drops focus to <body>,
    // but the click marks the chat as the active surface — the exact case that
    // used to still open the file's find.
    const chatArea = document.createElement("div");
    document.body.appendChild(chatArea);
    fireEvent.mouseDown(chatArea);
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(searchOpenOf("code-viewer")).toBe("false");
    document.body.removeChild(chatArea);
  });

  // TRIUNE-FULL-AUDIT-50a3d62f8640cc
  it.skip("re-claims Cmd+F after the user clicks back into the viewer", () => {
    renderViewer({ open: true, path: "file1.py" });
    const chatArea = document.createElement("div");
    document.body.appendChild(chatArea);
    fireEvent.mouseDown(chatArea); // leave the viewer
    fireEvent.mouseDown(insideButton()); // click back into the viewer
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(searchOpenOf("code-viewer")).toBe("true");
    document.body.removeChild(chatArea);
  });

  // TRIUNE-FULL-AUDIT-d2740675f82643
  it.skip.each(["pic.png", "doc.pdf", "widget.stl", "blob.bin"])(
    "does NOT claim Cmd+F on non-Monaco viewers (%s)",
    (path) => {
      // Images, PDFs, 3D models, and binary files render CodeViewer's own
      // viewers / "preview not available" notice, not Monaco — there is no find
      // widget, so Cmd+F must fall through to the browser's find-in-page.
      renderViewer({ open: true, path });
      fireEvent.keyDown(window, { key: "f", metaKey: true });
      expect(searchOpenOf("code-viewer")).toBe("false");
    },
  );

  // TRIUNE-FULL-AUDIT-b10bc8cecebd8f
  it.skip("re-seeds the active surface when the viewer reopens the same path", () => {
    const { rerender } = renderViewer({ open: true, path: "file1.py" });
    // User clicks into the chat → the viewer is no longer the active surface.
    const chatArea = document.createElement("div");
    document.body.appendChild(chatArea);
    fireEvent.mouseDown(chatArea);
    // Close, then reopen the SAME path (no path change to re-seed on).
    rerender(viewerTree({ open: false, path: "file1.py" }));
    rerender(viewerTree({ open: true, path: "file1.py" }));
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(searchOpenOf("code-viewer")).toBe("true");
    document.body.removeChild(chatArea);
  });
});

describe("FileViewer Escape closes the active tab", () => {
  // Escape closes the open file tab via onCloseTab, but only when the press
  // wasn't already consumed (in-file search or an overlay) and focus isn't in
  // a text field — so dismissing a dialog or hitting Escape while typing never
  // collapses the tab out from under the user.
  function renderWithCloseTab(onCloseTab: () => void) {
    useCommentsMock.mockReturnValue(makeCommentsQuery(undefined));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/"]}>
          <FileViewer
            open
            conversationId="conv_1"
            path="file1.py"
            onClose={vi.fn()}
            onCloseTab={onCloseTab}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  // TRIUNE-FULL-AUDIT-1bd28feaede265
  it.skip("closes the tab on Escape when nothing else handled the key", () => {
    const onCloseTab = vi.fn();
    renderWithCloseTab(onCloseTab);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseTab).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-77c98ce897470d
  it.skip("ignores Escape while focus is in a text field", () => {
    const onCloseTab = vi.fn();
    renderWithCloseTab(onCloseTab);
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onCloseTab).not.toHaveBeenCalled();
    document.body.removeChild(input);
  });

  // TRIUNE-FULL-AUDIT-d08b7c92a3f21f
  it.skip("ignores Escape already consumed by an overlay (defaultPrevented)", () => {
    const onCloseTab = vi.fn();
    renderWithCloseTab(onCloseTab);
    // A Radix dialog dismisses on Escape in the capture phase and calls
    // preventDefault; mirror that here so the tab-close guard bails.
    const swallow = (e: KeyboardEvent) => {
      if (e.key === "Escape") e.preventDefault();
    };
    window.addEventListener("keydown", swallow, { capture: true });
    fireEvent.keyDown(window, { key: "Escape" });
    window.removeEventListener("keydown", swallow, { capture: true });
    expect(onCloseTab).not.toHaveBeenCalled();
  });
});

describe("FileViewer video files", () => {
  it("skips capped content and diff reads and suppresses diff controls", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    vi.mocked(useWorkspaceGitChanges).mockReturnValue({
      data: {
        available: true,
        data: [
          {
            path: "demo.webm",
            name: "demo.webm",
            bytes: 100,
            modified_at: null,
            status: "created",
          },
        ],
      },
    } as ReturnType<typeof useWorkspaceGitChanges>);
    renderViewer({ open: true, path: "demo.webm" });
    expect(useFileContent).toHaveBeenCalledWith("conv_1", null, {
      enabled: true,
      pdfPreview: false,
    });
    expect(useGitFileDiff).toHaveBeenCalledWith("conv_1", null, {
      enabled: false,
      base: "HEAD",
      target: "WORKTREE",
      scope: undefined,
    });
    expect(screen.queryByRole("button", { name: "Show diff" })).toBeNull();
  });
});

describe("FileViewer 3D model files", () => {
  // Models render through CodeViewer's <ModelViewer> like images: they always
  // resolve to the source surface and have no diff representation, so the diff
  // toggle must be suppressed even when the model is a changed file (Monaco
  // would otherwise render the base64 payload as garbage).
  beforeEach(() => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  });

  const viewModeOf = () => screen.getByTestId("code-viewer").getAttribute("data-view-mode");

  // TRIUNE-FULL-AUDIT-43eb8b0f2fd46f
  it.skip("resolves a model file to the source surface", () => {
    renderViewer({ open: true, path: "widget.stl" });
    expect(viewModeOf()).toBe("source");
  });

  // TRIUNE-FULL-AUDIT-ec04a0960d30d8
  it.skip("suppresses the diff toggle for a model file even when it is a changed file", () => {
    // Report the model as a changed file — an ordinary changed file would get a
    // "Show diff" button; a model must not.
    vi.mocked(useWorkspaceGitChanges).mockReturnValue({
      data: {
        available: true,
        data: [
          {
            path: "widget.stl",
            bytes: 10,
            modified_at: null,
            name: "widget.stl",
            status: "modified",
          },
        ],
      },
    } as ReturnType<typeof useWorkspaceGitChanges>);
    renderViewer({ open: true, path: "widget.stl" });
    expect(screen.queryByRole("button", { name: "Show diff" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-0ee24384faf404
  it.skip("does not offer the markdown/html view-mode controls for a model file", () => {
    renderViewer({ open: true, path: "mesh.obj" });
    expect(screen.queryByRole("button", { name: /^View mode/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "View source" })).toBeNull();
  });
});

describe("file position navigation", () => {
  beforeEach(() => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  });
  // TRIUNE-FULL-AUDIT-192a172f6351de
  it.skip("comment selection supersedes a citation, while a later citation is a fresh request", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("c1")]));
    const position = { line: 100 };
    const { rerender } = renderViewer({ open: true, path: "file1.py", position });
    fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
    expect(isFilePositionPending(position)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "comment c1" }));
    expect(isFilePositionPending(position)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Hide comments" }));
    const next = { line: 100 };
    rerender(viewerTree({ open: true, path: "file1.py", position: next }));
    expect(isFilePositionPending(next)).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-0af323255838ac
  it.skip("a linked comment supersedes a citation supplied alongside it", () => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("c1")]));
    const position = { line: 100 };
    renderViewer({ open: true, path: "file1.py", position, initialSearch: "comment=c1" });
    expect(screen.getByTestId("comments-panel")).toHaveAttribute("data-active-comment-id", "c1");
    expect(isFilePositionPending(position)).toBe(false);
  });
  // TRIUNE-FULL-AUDIT-aec3eff1b744d7
  it.skip("never passes the previous file's citation into the next file's first render", () => {
    writeFileViewPreferences({
      diffActive: false,
      diffLayout: "unified",
      previewableViewMode: "source",
      hideWhitespace: false,
      wrapLines: false,
    });
    const { rerender } = renderViewer({ open: true, path: "file1.md", position: { line: 12 } });
    codeViewerRenders.mockClear();
    rerender(viewerTree({ open: true, path: "file2.md" }));
    expect(codeViewerRenders).toHaveBeenCalled();
    for (const [props] of codeViewerRenders.mock.calls) {
      expect(props).toEqual({ path: "file2.md", position: undefined });
    }
  });

  // TRIUNE-FULL-AUDIT-317f66fde2da11
  it.skip("keeps a manually selected preview when the viewer remounts with the old citation", () => {
    const props = { open: true, path: "file1.md", position: { line: 12 } };
    const { unmount } = renderViewer(props);
    fireEvent.pointerDown(screen.getByRole("button", { name: /^View mode/ }), { button: 0 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Preview/ }));
    unmount();
    renderViewer(props);
    expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-view-mode", "preview");
  });

  // TRIUNE-FULL-AUDIT-0358f4d619be4b
  it.skip("opens source instead of a preferred Markdown preview and allows switching back", () => {
    writeFileViewPreferences({
      diffActive: false,
      diffLayout: "unified",
      previewableViewMode: "preview",
      hideWhitespace: false,
      wrapLines: false,
    });
    renderViewer({ open: true, path: "file1.md", position: { line: 12 } });
    expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-view-mode", "source");
    fireEvent.pointerDown(screen.getByRole("button", { name: /^View mode/ }), { button: 0 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Preview/ }));
    expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-view-mode", "preview");
  });

  // TRIUNE-FULL-AUDIT-333319dab14783
  it.skip.each(["file1.py", "file1.md"])(
    "keeps diff mode for repeated citations to %s",
    async (path) => {
      vi.mocked(useWorkspaceGitChanges).mockReturnValue({
        data: {
          available: true,
          data: [{ path, name: path, bytes: 10, modified_at: null, status: "modified" }],
        },
      } as ReturnType<typeof useWorkspaceGitChanges>);
      const { rerender } = renderViewer({
        open: true,
        path,
        position: { line: 12 },
        initialSearch: "diff=1",
      });
      expect(await screen.findByTestId("diff-viewer")).toHaveAttribute("data-line", "12");
      expect(screen.queryByTestId("code-viewer")).toBeNull();
      expect(screen.getByTestId("url-params")).toHaveTextContent("diff=1");
      rerender(viewerTree({ open: true, path, position: { line: 30 } }));
      expect(await screen.findByTestId("diff-viewer")).toHaveAttribute("data-line", "30");
      expect(screen.getByTestId("url-params")).toHaveTextContent("diff=1");
    },
  );

  // TRIUNE-FULL-AUDIT-a6c9d04d167262
  it.skip("keeps normal view when a cited file has a diff available", () => {
    vi.mocked(useWorkspaceGitChanges).mockReturnValue({
      data: {
        available: true,
        data: [
          { path: "file1.py", name: "file1.py", bytes: 10, modified_at: null, status: "modified" },
        ],
      },
    } as ReturnType<typeof useWorkspaceGitChanges>);
    renderViewer({ open: true, path: "file1.py", position: { line: 12 } });
    expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-view-mode", "source");
    expect(screen.queryByTestId("diff-viewer")).toBeNull();
    expect(screen.getByTestId("url-params")).not.toHaveTextContent("diff=1");
  });

  it("guards a dirty same-path workspace switch and retains the draft when cancelled", () => {
    let guard: FileNavigationGuard | undefined;
    const contextValue = Object.freeze({
      ...localDesktopContext(),
      registerNavigationGuard: (next: FileNavigationGuard) => {
        guard = next;
        return () => {};
      },
    });
    render(
      <FileViewerContext.Provider value={contextValue}>
        {viewerTree({ open: true, path: "file1.md", workspaceId: "original-workspace" })}
      </FileViewerContext.Provider>,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Draft text" }), {
      target: { value: "Unsaved workspace draft" },
    });
    const navigate = vi.fn();
    act(() => guard!("file1.md", { workspaceId: "different-workspace" }, navigate));
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Draft text" })).toHaveValue(
      "Unsaved workspace draft",
    );
    act(() => guard!("file1.md", { workspaceId: "original-workspace" }, navigate));
    expect(navigate).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-c35a896cde3043
  it.skip("preserves the editor and draft across chat and recipient changes in the same workspace", () => {
    const workspace = {
      id: "stable-editor",
      root: "/repo",
      host_id: "host",
      target_kind: "host" as const,
      capabilities: [],
    };
    function Tree({
      conversationId,
      agentId,
      recipientValid,
    }: {
      conversationId: string;
      agentId: string | null;
      recipientValid: boolean;
    }) {
      return (
        <WorkbenchWorkspaceProvider
          value={{ ...workspace, chatSessionId: recipientValid ? conversationId : null }}
        >
          {viewerTree({ open: true, path: "file1.md", conversationId, agentId, recipientValid })}
        </WorkbenchWorkspaceProvider>
      );
    }
    const { rerender } = render(<Tree conversationId="chat-a" agentId="agent-a" recipientValid />);
    const draft = screen.getByRole("textbox", { name: "Draft text" });
    fireEvent.change(draft, { target: { value: "Workspace draft" } });
    rerender(<Tree conversationId="chat-b" agentId={null} recipientValid={false} />);
    expect(screen.getByRole("textbox", { name: "Draft text" })).toBe(draft);
    expect(draft).toHaveValue("Workspace draft");
    rerender(<Tree conversationId="chat-c" agentId="agent-c" recipientValid />);
    expect(screen.getByRole("textbox", { name: "Draft text" })).toBe(draft);
    expect(draft).toHaveValue("Workspace draft");
  });

  it("confirms external navigation before applying it, and does not confirm twice", () => {
    let guard: FileNavigationGuard | undefined;
    const unregister = vi.fn();
    const registerNavigationGuard = vi.fn((next: FileNavigationGuard) => {
      guard = next;
      return unregister;
    });
    function GuardedViewer({ mediaActive = true }: { mediaActive?: boolean }) {
      const contextValue = useMemo(
        () => ({
          openFile: vi.fn(),
          registerNavigationGuard,
          openGithubTab: vi.fn(),
          isChangedPath: () => false,
          conversationId: "conv_1",
          workspaceRoot: null,
          workspaceHome: null,
        }),
        [],
      );
      return (
        <FileViewerContext.Provider value={contextValue}>
          {viewerTree({ open: true, mediaActive, path: "file1.md" })}
        </FileViewerContext.Provider>
      );
    }
    const { rerender, unmount } = render(<GuardedViewer />);
    const draft = screen.getByRole("textbox", { name: "Draft text" });
    fireEvent.change(draft, { target: { value: "Unsaved draft" } });
    // Opening the Files drawer hides the rail but must keep its dirty guard registered.
    rerender(<GuardedViewer mediaActive={false} />);
    expect(unregister).not.toHaveBeenCalled();
    const navigate = vi.fn();
    act(() => guard!("file2.md", { line: 12 }, navigate));
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(navigate).not.toHaveBeenCalled();
    expect(draft).toHaveValue("Unsaved draft");

    // Viewer-owned navigation may already have a guard when it reaches AppShell.
    act(() => guard!("file2.md", { line: 12 }, () => guard!("file2.md", { line: 12 }, navigate)));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    unmount();
    expect(unregister).toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps unsaved Markdown edits when a line navigation is cancelled (diff preference=%s)",
    (diffActive) => {
      writeFileViewPreferences({
        diffActive,
        diffLayout: "unified",
        previewableViewMode: "editor",
        hideWhitespace: false,
        wrapLines: false,
      });
      const { rerender, unmount } = renderViewer({ open: true, path: "file1.md" });
      if (diffActive) fireEvent.click(screen.getByRole("button", { name: "Exit diff view" }));
      const request = { line: 12 };
      const draft = screen.getByRole("textbox", { name: "Draft text" });
      fireEvent.change(draft, { target: { value: "Unsaved Markdown draft" } });
      rerender(viewerTree({ open: true, path: "file1.md", position: request }));
      expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-view-mode", "editor");
      expect(screen.getByRole("textbox", { name: "Draft text" })).toBe(draft);
      expect(draft).toHaveValue("Unsaved Markdown draft");
      unmount();
      renderViewer({ open: true, path: "file1.md", position: request });
      expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-view-mode", "editor");
    },
  );
});

describe("large Markdown file routing", () => {
  const large = "a".repeat(MAX_RICH_MARKDOWN_BYTES + 1);
  const setContent = (content: string | undefined) => {
    vi.mocked(useFileContent).mockReturnValue({
      data: content === undefined ? undefined : { content, encoding: "utf-8" },
    } as ReturnType<typeof useFileContent>);
  };
  beforeEach(() => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  });
  afterEach(() => setContent(""));

  // TRIUNE-FULL-AUDIT-9a88e2f748b6c4
  it.skip.each(["editor", "preview", "source"] as const)(
    "overrides %s without changing the preference",
    (mode) => {
      writeFileViewPreferences({
        diffActive: false,
        diffLayout: "unified",
        previewableViewMode: mode,
        hideWhitespace: false,
        wrapLines: false,
      });
      setContent(large);
      const view = render(viewerTree({ open: true, path: "large.md" }));
      expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-view-mode", "source");
      expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-markdown-source", "true");
      expect(screen.queryByRole("button", { name: /^View mode/ })).not.toBeInTheDocument();
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
      expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-search-open", "true");
      setContent("# Small");
      view.rerender(viewerTree({ open: true, path: "small.md" }));
      expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-view-mode", mode);
      expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-markdown-source", "false");
    },
  );

  // TRIUNE-FULL-AUDIT-b5a8a444ca8202
  it.skip.each([true, false])(
    "keeps the initial editor across size-changing saves (large=%s)",
    (initiallyLarge) => {
      setContent(undefined);
      const props = { open: true, path: "changing.md" };
      const view = render(viewerTree(props));
      setContent(initiallyLarge ? large : "# Small");
      view.rerender(viewerTree(props));
      setContent(initiallyLarge ? "# Small" : large);
      view.rerender(viewerTree(props));
      expect(screen.getByTestId("code-viewer")).toHaveAttribute(
        "data-markdown-source",
        String(initiallyLarge),
      );
    },
  );
});

import type * as NotificationsModule from "@/lib/notifications";

it("copies a link to the clicked source line using the file's workspace", async () => {
  vi.mocked(copyText).mockClear().mockResolvedValue(undefined);
  useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  renderViewer({
    open: true,
    syncUrl: false,
    workspaceId: "workspace-1",
    path: "docs/My Notes.md",
    initialSearch: "line=3&column=4&endLine=8&comment=other&diff=1",
  });
  fireEvent.click(screen.getByRole("button", { name: "Copy link to line 12" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Line link copied"));
  const link = new URL(vi.mocked(copyText).mock.calls[0]![0]);
  expect(link.pathname).toBe("/w/workspace-1/f/docs/My%20Notes.md");
  expect(Object.fromEntries(link.searchParams)).toEqual({ line: "12" });
});

it("keeps a copied workspace file comment tied to its source chat behind a base path", async () => {
  vi.stubGlobal("__TRIUNE_BASE_PATH__", "/triune");
  try {
    const user = userEvent.setup();
    useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("note")]));
    renderViewer({
      open: true,
      syncUrl: false,
      workspaceId: "workspace-1",
      path: "docs/My Notes.md",
      commentId: "note",
    });
    await user.click(await screen.findByRole("button", { name: "Copy link to comment note" }));
    const link = new URL(await navigator.clipboard.readText());
    expect(link.pathname).toBe("/triune/c/conv_1");
    expect(Object.fromEntries(link.searchParams)).toEqual({
      file: "docs/My Notes.md",
      workspace: "workspace-1",
      comment: "note",
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

// TRIUNE-FULL-AUDIT-e980b50ecb543b
it.skip("copies the active editor buffer through the three-dot menu", async () => {
  vi.mocked(copyText).mockClear().mockResolvedValue(undefined);
  vi.mocked(useFileContent).mockReturnValue({
    data: { content: "saved contents", path: "file1.py", encoding: "utf-8" },
  } as ReturnType<typeof useFileContent>);
  useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  renderViewer({ open: true });
  expect(screen.queryByRole("button", { name: "Copy file content" })).toBeNull();
  fireEvent.pointerDown(screen.getByRole("button", { name: "View settings" }), { button: 0 });
  fireEvent.click(screen.getByRole("menuitem", { name: "Copy file content" }));
  await waitFor(() => expect(copyText).toHaveBeenCalledWith("current buffer for file1.py"));
  expect(toast.success).toHaveBeenCalledWith("File content copied");
});

// TRIUNE-FULL-AUDIT-347636d5856758
it.skip("applies captured comment/diff links without reading another pane's URL", async () => {
  useCommentsMock.mockReturnValue(makeCommentsQuery([makeComment("captured")]));
  const view = renderViewer({
    open: true,
    syncUrl: false,
    commentId: "captured",
    initialDiff: true,
    linkRequestId: "link-1",
    initialSearch: "comment=unrelated&file=other.py&diff=0",
  });
  expect(await screen.findByTestId("diff-viewer")).toBeInTheDocument();
  expect(screen.getByTestId("comments-panel")).toBeInTheDocument();
  expect(getSeenCommentIds().has("captured")).toBe(true);
  expect(screen.getByTestId("url-params")).toHaveTextContent("comment=unrelated");
  view.rerender(
    viewerTree({ open: true, syncUrl: false, initialDiff: false, linkRequestId: "link-2" }),
  );
  expect(screen.queryByTestId("diff-viewer")).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-80cdfc0747d478
it.skip.each([false, true])(
  "opens unowned Comments from the toolbar (collapsed: %s)",
  (collapsed) => {
    useCommentsMock.mockReturnValue(makeCommentsQuery([]));
    if (collapsed) installCollapsedToolbar();
    renderViewer({
      open: true,
      recipientValid: false,
      conversationId: "",
      annotationControl: <button type="button">Choose comments chat</button>,
    });
    expect(screen.queryByRole("button", { name: "Choose comments chat" })).toBeNull();
    if (collapsed) {
      fireEvent.pointerDown(screen.getByRole("button", { name: "More actions" }), { button: 0 });
      fireEvent.click(screen.getByRole("menuitem", { name: "Show comments" }));
    } else fireEvent.click(screen.getByRole("button", { name: "Show comments" }));
    const sidebar = screen.getByTestId("comments-panel");
    expect(
      within(sidebar).getByRole("button", { name: "Choose comments chat" }),
    ).toBeInTheDocument();
    expect(sidebar).toHaveAttribute("data-recipient-valid", "false");
    expect(useComments).toHaveBeenLastCalledWith(undefined, "file1.py");
  },
);

it("keeps the editor and selection while choosing a comment owner and gates mutation", () => {
  useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  const mutate = vi.fn();
  vi.mocked(useAddComment).mockReturnValue({ mutate } as unknown as ReturnType<
    typeof useAddComment
  >);
  const workspace = {
    id: "choose-owner",
    root: "/repo",
    host_id: "host-a",
    target_kind: "host" as const,
    capabilities: [],
  };
  function Harness() {
    const [owner, setOwner] = useState("");
    return (
      <WorkbenchWorkspaceProvider value={{ ...workspace, chatSessionId: owner || null }}>
        {viewerTree({
          open: true,
          frameless: true,
          path: "notes.md",
          conversationId: owner,
          recipientValid: !!owner,
          annotationControl: (
            <button type="button" onClick={() => setOwner("chat-b")}>
              Choose comments chat
            </button>
          ),
        })}
      </WorkbenchWorkspaceProvider>
    );
  }
  render(<Harness />);
  const draft = screen.getByRole("textbox", { name: "Draft text" });
  fireEvent.change(draft, { target: { value: "Unsaved editor draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Select comment range" }));
  expect(screen.getByTestId("comments-panel")).toHaveAttribute("data-selection-start", "10");
  fireEvent.click(screen.getByRole("button", { name: "Add selected comment" }));
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Choose comments chat" }));
  expect(screen.getByTestId("comments-panel")).toHaveAttribute("data-selection-start", "10");
  expect(screen.getByTestId("comments-panel")).toHaveAttribute("data-recipient-valid", "true");
  expect(screen.getByRole("textbox", { name: "Draft text" })).toBe(draft);
  expect(draft).toHaveValue("Unsaved editor draft");
  fireEvent.click(screen.getByRole("button", { name: "Add selected comment" }));
  expect(mutate).toHaveBeenCalledWith(
    expect.objectContaining({ path: "notes.md", start_index: 10, end_index: 20 }),
    expect.any(Object),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

// TRIUNE-FULL-AUDIT-d7b6dd76a85055
it.skip("shows one Host and absolute file path as the first header control", () => {
  useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  const context = localDesktopContext();
  const reveal = vi.fn();
  render(
    <FileViewerContext.Provider value={context}>
      {viewerTree({
        open: true,
        frameless: true,
        path: "src/notes.py",
        hostLabel: "My Host",
        onRevealInExplorer: reveal,
      })}
    </FileViewerContext.Provider>,
  );
  const pathButton = screen.getByRole("button", {
    name: "Reveal in Explorer: My Host · /repo/src/notes.py",
  });
  expect(pathButton.querySelectorAll("svg")).toHaveLength(1);
  expect(pathButton.lastElementChild).toHaveClass("lucide-external-link");
  expect(pathButton).toHaveTextContent("My Host · /repo/src/notes.py");
  expect(screen.getAllByRole("button", { name: /Copy file path/ })).toHaveLength(1);
  expect(screen.getAllByRole("button")[0]).toBe(pathButton);
  fireEvent.click(pathButton);
  expect(reveal).toHaveBeenCalledWith("src/notes.py");
  expect(
    screen.queryByRole("button", { name: /Location|Up one folder|Select workspace:/ }),
  ).toBeNull();
  const settings = screen.getByRole("button", { name: "View settings" });
  expect(settings).toHaveAttribute("data-header-action-button");
  expect(settings.querySelector("svg")).toHaveClass("lucide-ellipsis");
});

function capturedFile(filename: string, mime: string): FileViewerAttachment {
  const path = `attachment://file/id/${filename}`;
  return {
    chatName: "Project review",
    filename,
    link: `https://triune.example/c/conv_1?file=${encodeURIComponent(path)}`,
    download: vi.fn(),
    fileQuery: {
      data: {
        object: "session.environment.filesystem.file_content",
        path,
        content_type: mime,
        encoding: "utf-8",
        content: "example",
        bytes: 7,
      },
      isLoading: false,
      isSuccess: true,
      isError: false,
      error: null,
      refetch: vi.fn().mockResolvedValue(undefined),
    },
  };
}

const companion = {
  profile: {
    version: 1 as const,
    operator: "Example",
    recipients: ["Example AI"],
    privacy_url: "https://example.org/privacy/",
  },
  report: vi.fn(),
  withdraw: vi.fn(),
  show: vi.fn(),
  hidden: new Set<string>(),
};

it("offers HTML source without an executable preview or pop-out in the mobile companion", async () => {
  useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  const attachment = capturedFile("dashboard.html", "text/html");
  render(
    <CompanionContext.Provider value={companion}>
      {viewerTree({ open: true, path: attachment.fileQuery.data!.path, attachment })}
    </CompanionContext.Provider>,
  );
  expect(await screen.findByTestId("code-viewer")).toHaveAttribute("data-view-mode", "source");
  expect(screen.queryByRole("button", { name: /view mode|view preview/i })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "View settings" }));
  expect(screen.queryByRole("menuitem", { name: "Open in new tab" })).toBeNull();
});

it.each([
  ["notes.md", "text/markdown"],
  ["diagram.svg", "image/svg+xml"],
  ["dashboard.html", "text/html"],
])("offers preview and read-only source for a chat capture of %s", async (filename, mime) => {
  useCommentsMock.mockReturnValue(makeCommentsQuery([]));
  const attachment = capturedFile(filename, mime);
  const path = attachment.fileQuery.data!.path;
  render(
    <WorkbenchWorkspaceProvider
      value={{
        id: "other",
        chatSessionId: "other_chat",
        root: "/repo",
        host_id: "host",
        target_kind: "host",
        capabilities: [],
      }}
    >
      {viewerTree({ open: true, path, attachment, initialDiff: true })}
    </WorkbenchWorkspaceProvider>,
  );
  expect(await screen.findByTestId("code-viewer")).toHaveAttribute("data-view-mode", "preview");
  expect(screen.getByText("Project review")).toBeVisible();
  expect(screen.getByText(filename)).toBeVisible();
  expect(useComments).toHaveBeenLastCalledWith("conv_1", path);
  expect(useFileContent).toHaveBeenLastCalledWith(undefined, null, {
    enabled: false,
    pdfPreview: false,
  });
  expect(useWorkspaceGitChanges).toHaveBeenLastCalledWith(
    undefined,
    expect.objectContaining({ enabled: false }),
  );
  expect(useWorkspaceComparisonChanges).toHaveBeenLastCalledWith(
    undefined,
    expect.objectContaining({ enabled: false }),
  );
  expect(useGitFileDiff).toHaveBeenLastCalledWith(
    undefined,
    null,
    expect.objectContaining({ enabled: false }),
  );
  expect(screen.queryByRole("button", { name: "Show diff" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Reload file" }));
  expect(attachment.fileQuery.refetch).toHaveBeenCalledOnce();
  await userEvent.click(screen.getByRole("button", { name: "View mode: Preview" }));
  expect(screen.queryByRole("menuitem", { name: "Edit" })).toBeNull();
  await userEvent.click(screen.getByRole("menuitem", { name: "Source" }));
  expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-view-mode", "source");
  fireEvent.click(screen.getByRole("button", { name: "Wrap lines" }));
  expect(screen.getByTestId("code-viewer")).toHaveAttribute("data-wrap-lines", "true");
  await userEvent.click(screen.getByRole("button", { name: "View settings" }));
  expect(screen.getByRole("menuitem", { name: "Find in file" })).toBeVisible();
  expect(screen.getByRole("menuitem", { name: "Copy file content" })).toBeVisible();
  expect(screen.getByRole("menuitem", { name: "Copy link to file" })).toBeVisible();
  await userEvent.click(screen.getByRole("menuitem", { name: /Download/ }));
  expect(attachment.download).toHaveBeenCalledOnce();
  expect(downloadWorkspaceFile).not.toHaveBeenCalled();
});
