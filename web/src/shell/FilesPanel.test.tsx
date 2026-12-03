import { visibleNotificationTitles } from "@/test/visibleNotificationTitles";
// Modified for Triune.
import {
  act,
  cleanup,
  fireEvent,
  render as renderComponent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { WorkbenchWorkspaceProvider, type WorkbenchWorkspace } from "@/lib/workbenchWorkspace";
import { panelFolderKey, readPanelFolder, setPanelFolder } from "@/lib/panelFolder";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  DEFAULT_WORKSPACE_COMPARISON,
  getWorkspaceComparison,
  setWorkspaceComparison,
} from "@/lib/workspaceComparison";
import {
  useWorkspaceComparisonChanges,
  type WorkspaceComparisonResult,
} from "@/hooks/useWorkspaceComparisons";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type WorkspaceChangedFile,
  type WorkspaceFile,
  PathUnreachableError,
  useWorkspaceAllFiles,
  useWorkspaceAsleep,
  useWorkspaceDirectories,
  useWorkspaceDirectory,
  useWorkspaceEnvironment,
  useWorkspaceFileSearch,
} from "@/hooks/useWorkspaceChangedFiles";
import type * as WorkspaceChangedFilesModule from "@/hooks/useWorkspaceChangedFiles";
import type * as WorkspacePickerModule from "./WorkspacePicker";

const { copyTextMock } = vi.hoisted(() => ({ copyTextMock: vi.fn(() => Promise.resolve()) }));
vi.mock("@/lib/clipboard", () => ({ copyText: copyTextMock }));

import * as ExplorerOperations from "@/lib/explorerOperations";
import { useSession } from "@/hooks/useSession";
import type * as ContentSearchPanelModule from "./ContentSearchPanel";
import { FilesPanel } from "./FilesPanel";
import type { ContentSearchPanel } from "./ContentSearchPanel";
import { FilesPanelDrawer } from "./FilesPanelDrawer";
import { FolderTree } from "./FolderTree";
import { SCROLL_RESTORE_BUDGET_MS } from "./useScrollRestore";

vi.mock("@/hooks/useWorkspaceChangedFiles", async (importOriginal) => ({
  // Keep the module's PURE path helpers real. relativizeToWorkspace decides
  // the wire form (and therefore the authorization level) of every request the
  // panel makes, so stubbing it would test a fiction.
  ...(await importOriginal<typeof WorkspaceChangedFilesModule>()),
  useWorkspaceAllFiles: vi.fn(),
  useWorkspaceAsleep: vi.fn(),
  useWorkspaceDirectory: vi.fn(),
  // The tree fetches expanded lazy dirs centrally via the plural hook; default
  // it to no expanded dirs (empty map). Tests that drive lazy content override.
  useWorkspaceDirectories: vi.fn(() => new Map()),
  useWorkspaceEnvironment: vi.fn(),
  useWorkspaceFileSearch: vi.fn(),
  // Real exports consumed by `instanceof` checks (FlatFileList's offline
  // hint, FilesPanel's unreachable-location message); the full module mock
  // would otherwise drop them (undefined → instanceof throws).
  RunnerOfflineError: class RunnerOfflineError extends Error {},
  PathUnreachableError: class extends Error {
    reachableRoots: string[] = [];
  },
}));

// Stub only the browser component -- its own suite covers its behaviour, and
// driving its host-filesystem fetches here would test the wrong thing. The
// real path helpers stay, since other code under test imports them.
vi.mock("./WorkspacePicker", async (importOriginal) => ({
  ...(await importOriginal<typeof WorkspacePickerModule>()),
  WorkspacePicker: ({ onSelect }: { onSelect?: (p: string) => void }) => (
    <>
      <button type="button" data-testid="stub-picker-navigate">
        browse /etc
      </button>
      <button type="button" data-testid="stub-picker-confirm" onClick={() => onSelect?.("/etc")}>
        confirm /etc
      </button>
    </>
  ),
}));

// The panel reads the session's host to point the directory browser at it.
vi.mock("@/hooks/useSession", () => ({
  useSession: vi.fn(() => ({ session: { hostId: "host_test" } })),
}));

vi.mock("@/hooks/useWorkspaceComparisons", () => ({ useWorkspaceComparisonChanges: vi.fn() }));

vi.mock("./ContentSearchPanel", async (importOriginal) => ({
  ...(await importOriginal<typeof ContentSearchPanelModule>()),
  ContentSearchPanel: ({
    embedded,
    scope,
    onFileSelect,
  }: Parameters<typeof ContentSearchPanel>[0]) => {
    return (
      <div
        data-testid="embedded-search"
        data-active={embedded?.active}
        data-scope={scope}
        data-input={JSON.stringify(embedded?.sharedField?.input)}
        data-paths={JSON.stringify(embedded?.changedPaths)}
        data-comparison={embedded?.comparisonKey}
      >
        <button type="button" onClick={() => onFileSelect("docs/current.ts", { line: 42 })}>
          Open content result
        </button>
      </div>
    );
  },
}));

function openFileMenu() {
  fireEvent.keyDown(screen.getByRole("button", { name: "More file actions" }), { key: "Enter" });
}
function showFilenameFilters() {
  fireEvent.click(screen.getByRole("button", { name: "Filename include/exclude filters" }));
}

const useAllFilesMock = vi.mocked(useWorkspaceAllFiles);
const useAsleepMock = vi.mocked(useWorkspaceAsleep);
const useComparisonChangesMock = vi.mocked(useWorkspaceComparisonChanges);
const useDirectoryMock = vi.mocked(useWorkspaceDirectory);
const useDirectoriesMock = vi.mocked(useWorkspaceDirectories);
const useEnvironmentMock = vi.mocked(useWorkspaceEnvironment);
const useSearchMock = vi.mocked(useWorkspaceFileSearch);
const allFilesRefetchMock = vi.fn(() => Promise.resolve());
const gitChangesRefetchMock = vi.fn(() => Promise.resolve());
const searchRefetchMock = vi.fn(() => Promise.resolve());

function render(ui: ReactNode, workspace: WorkbenchWorkspace | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderComponent(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkbenchWorkspaceProvider value={workspace}>{children}</WorkbenchWorkspaceProvider>
        </TooltipProvider>
      </QueryClientProvider>
    ),
  });
}

function file(path: string, bytes = 10): WorkspaceFile {
  return {
    bytes,
    modified_at: null,
    name: path.split("/").at(-1) ?? path,
    path,
    type: "file",
  };
}

function dir(path: string): WorkspaceFile {
  return {
    bytes: null,
    modified_at: null,
    name: path.split("/").at(-1) ?? path,
    path,
    type: "directory",
  };
}

function changedFile(
  path: string,
  status: WorkspaceChangedFile["status"] = "modified",
  linesAdded: number | null = null,
  linesRemoved: number | null = null,
): WorkspaceChangedFile {
  return {
    bytes: 10,
    modified_at: null,
    name: path.split("/").at(-1) ?? path,
    path,
    status,
    lines_added: linesAdded,
    lines_removed: linesRemoved,
  };
}

function allFilesResult(files: WorkspaceFile[]) {
  return {
    data: { available: true, data: files },
    error: null,
    isError: false,
    isLoading: false,
    refetch: allFilesRefetchMock,
  } as unknown as ReturnType<typeof useWorkspaceAllFiles>;
}

function changedFilesResult(
  files: WorkspaceChangedFile[] = [],
  metadata: Partial<WorkspaceComparisonResult & { turn_id: string }> = {},
) {
  return {
    data: {
      available: true,
      data: files,
      repositories: [],
      root_is_repository: false,
      ...metadata,
    },
    error: null,
    isError: false,
    isLoading: false,
    refetch: gitChangesRefetchMock,
  } as unknown as ReturnType<typeof useWorkspaceComparisonChanges>;
}

function unloadedResult() {
  return { data: undefined, error: null, isError: false, isLoading: false } as unknown;
}

function directoryResult(files: WorkspaceFile[] = []) {
  return {
    data: files,
    error: null,
    isError: false,
    isLoading: false,
  } as unknown as ReturnType<typeof useWorkspaceDirectory>;
}

function environmentResult(
  root: string | null = null,
  reachable: {
    unconfined: boolean;
    roots: { path: string; access: string; origin: string }[];
  } | null = null,
) {
  return {
    data: { available: true, root, home: "/home/user", reachable },
    isLoading: false,
    isError: false,
    error: null,
  } as unknown as ReturnType<typeof useWorkspaceEnvironment>;
}

function searchResult(
  files: WorkspaceFile[] | undefined = undefined,
  isFetching = false,
  isPlaceholderData = false,
  truncated = false,
) {
  return {
    data: files === undefined ? undefined : { files, truncated },
    isFetching,
    isPlaceholderData,
    isLoading: false,
    isError: false,
    error: null,
    refetch: searchRefetchMock,
  } as unknown as ReturnType<typeof useWorkspaceFileSearch>;
}

function renderPanel({
  workspace,
  conversationId,
  flatView = false,
  showHidden = false,
  files,
  changedFiles = [],
  onClose,
  workingDir = null,
  treeSearchResults = [],
  isSearching = false,
  isSearchPlaceholder = false,
  isSearchTruncated = false,
  reachable = null,
  onFileSelect = vi.fn(),
  listsLoaded = true,
  rootIsRepository = false,
  warning,
}: {
  workspace?: WorkbenchWorkspace;
  conversationId: string;
  flatView?: boolean;
  showHidden?: boolean;
  files: WorkspaceFile[];
  changedFiles?: WorkspaceChangedFile[];
  onClose?: () => void;
  workingDir?: string | null;
  treeSearchResults?: WorkspaceFile[] | undefined;
  isSearching?: boolean;
  isSearchPlaceholder?: boolean;
  isSearchTruncated?: boolean;
  reachable?: {
    unconfined: boolean;
    roots: { path: string; access: string; origin: string }[];
  } | null;
  onFileSelect?: (path: string) => void;
  /** False: both list queries are disabled and hold no data (nothing could serve them). */
  listsLoaded?: boolean;
  rootIsRepository?: boolean;
  warning?: string;
}) {
  useAllFilesMock.mockReturnValue(
    listsLoaded
      ? allFilesResult(files)
      : (unloadedResult() as ReturnType<typeof useWorkspaceAllFiles>),
  );
  useComparisonChangesMock.mockReturnValue(
    listsLoaded
      ? changedFilesResult(changedFiles, { root_is_repository: rootIsRepository, warning })
      : (unloadedResult() as ReturnType<typeof useWorkspaceComparisonChanges>),
  );
  useDirectoryMock.mockReturnValue(directoryResult());
  useEnvironmentMock.mockReturnValue(environmentResult(workingDir, reachable));
  useSearchMock.mockReturnValue(
    searchResult(treeSearchResults, isSearching, isSearchPlaceholder, isSearchTruncated),
  );

  const panel = () => (
    <MemoryRouter initialEntries={[`/c/${conversationId}`]}>
      <Routes>
        <Route
          path="/c/:conversationId"
          element={
            <FilesPanel
              sort="recent"
              onSortChange={vi.fn()}
              flatView={flatView}
              onFileSelect={onFileSelect}
              showHidden={showHidden}
              onShowHiddenChange={vi.fn()}
              onClose={onClose}
            />
          }
        />
      </Routes>
    </MemoryRouter>
  );
  const view = render(panel(), workspace);
  return { ...view, refreshPanel: () => view.rerender(panel()) };
}

beforeEach(() => {
  useAllFilesMock.mockReset();
  useAsleepMock.mockReturnValue(false);
  localStorage.clear();
  useComparisonChangesMock.mockReset();
  useComparisonChangesMock.mockReturnValue(changedFilesResult());
  useDirectoryMock.mockReset();
  useDirectoriesMock.mockClear();
  useEnvironmentMock.mockReset();
  useSearchMock.mockReset();
  allFilesRefetchMock.mockClear();
  gitChangesRefetchMock.mockClear();
  searchRefetchMock.mockClear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("Explorer tree actions", () => {
  // TRIUNE-FULL-AUDIT-fbb9b2ddf243d4
  it.skip("renders row menus without inline download, path-copy, or selection controls", () => {
    renderPanel({ conversationId: "row-menus", files: [file("a.ts")] });
    expect(screen.getByRole("button", { name: "Actions for a.ts" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /Download a.ts|Copy path/ })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-afdaa0b9456803
  it.skip.each([false, true])(
    "keeps only a row menu in filename results and Changes (changes=%s)",
    (flatView) => {
      renderPanel({
        conversationId: `menu-surfaces-${flatView}`,
        files: [],
        changedFiles: [changedFile("a.ts")],
        treeSearchResults: [file("a.ts")],
        flatView,
      });
      if (!flatView) {
        vi.useFakeTimers();
        fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
          target: { value: "a.ts" },
        });
        act(() => vi.advanceTimersByTime(300));
      }
      expect(screen.getByRole("button", { name: "Actions for a.ts" })).toBeInTheDocument();
      expect(screen.queryByRole("checkbox")).toBeNull();
      expect(screen.queryByRole("button", { name: /Download a.ts|Copy path/ })).toBeNull();
    },
  );

  // TRIUNE-FULL-AUDIT-8203020430c4ee
  it.skip("supports keyboard navigation, collapse all, and modifier selection in the tree", async () => {
    renderPanel({
      conversationId: "conv_explorer_keyboard",
      files: [file("src/a.ts"), file("src/b.ts")],
    });
    const folder = screen.getByRole("button", { name: "src/" });
    fireEvent.focus(folder);
    fireEvent.keyDown(folder, { key: "ArrowDown" });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^a\.ts/ }).closest("[role=treeitem]"),
      ).toHaveAttribute("aria-selected", "true"),
    );
    fireEvent.keyDown(screen.getByRole("treeitem", { selected: true }), {
      key: "ArrowDown",
      shiftKey: true,
    });
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(folder).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("a.ts")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-6b62fa1c425986
  it.skip("hides internal trash and transfer files even when hidden files are shown", () => {
    renderPanel({
      conversationId: "conv_explorer_internal",
      showHidden: true,
      files: [
        file("visible.txt"),
        file(".omnigent-trash/deleted.txt"),
        file(".omnigent-upload-123"),
        file(".env"),
      ],
    });
    expect(screen.getByText("visible.txt")).toBeInTheDocument();
    expect(screen.getByText(".env")).toBeInTheDocument();
    expect(screen.queryByText("deleted.txt")).not.toBeInTheDocument();
    expect(screen.queryByText(".omnigent-upload-123")).not.toBeInTheDocument();
  });
});

describe("FilesPanel working folder directory", () => {
  // TRIUNE-FULL-AUDIT-21c48f2c859207
  it.skip("shows the directory basename with the former heading typography", () => {
    renderPanel({
      conversationId: "conv_wdir_posix",
      files: [],
      workingDir: "/home/user/my-project",
    });
    const path = screen.getByText("my-project");
    expect(path).toHaveClass("font-medium", "text-ui");
    expect(path).not.toHaveClass("font-mono");
    expect(screen.queryByRole("button", { name: "Back to working folder" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-d0794591cd4804
  it.skip("does not use the native title tooltip because the custom tooltip shows the full path", () => {
    renderPanel({
      conversationId: "conv_wdir_title",
      files: [],
      workingDir: "/home/user/my-project",
    });
    const el = screen.getByText("my-project");
    expect(el).not.toHaveAttribute("title");
  });

  // TRIUNE-FULL-AUDIT-63b28e4891588e
  it.skip("handles Windows-style paths correctly", () => {
    renderPanel({
      conversationId: "conv_wdir_win",
      files: [],
      workingDir: "C:\\Users\\foo\\my-project",
    });
    expect(screen.getByText("my-project")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-33c6efe9c91884
  it.skip("does not render a directory label when workingDir is null", () => {
    renderPanel({ conversationId: "conv_wdir_null", files: [] });
    expect(screen.queryByText("Working folder")).toBeNull();
    // There should be no element with a title that looks like a path
    expect(screen.queryByTitle("/")).toBeNull();
  });
});

describe("FilesPanel header role", () => {
  // TRIUNE-FULL-AUDIT-b1fc7d60babcc1
  it.skip("omits the redundant Working folder heading in the standalone card", () => {
    renderPanel({ conversationId: "conv_header_card", files: [] });
    expect(screen.queryByText("Working folder")).toBeNull();
    // Content is always shown — the tree search box is part of it.
    const search = screen.getByRole("searchbox", { name: "Search all files" });
    expect(search).toBeInTheDocument();
    expect(search).toHaveAttribute("placeholder", "Find files");
    expect(screen.queryByRole("group", { name: "Search mode" })).not.toBeInTheDocument();
    expect(search.parentElement).toHaveAttribute("data-slot", "input-group");
    expect(search.parentElement).toHaveClass("[--input-group-radius:var(--radius-lg)]");
    expect(search.parentElement).not.toHaveClass("rounded-full");
  });

  // TRIUNE-FULL-AUDIT-ddcde4920a7a85
  it.skip("uses the shared folder header for Changes", () => {
    renderPanel({
      conversationId: "conv_header_changes",
      files: [],
      flatView: true,
      workingDir: "/home/user/proj",
    });
    expect(screen.queryByRole("heading", { name: "Changes" })).toBeNull();
    expect(screen.getByRole("button", { name: "Go to parent folder" })).toBeInTheDocument();
    expect(screen.getByText("proj")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Search changed files" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-c2d4cb59fcf837
  it.skip("uses the breadcrumb as the frameless inline-rail header", () => {
    useAllFilesMock.mockReturnValue(allFilesResult([]));
    useComparisonChangesMock.mockReturnValue(changedFilesResult([]));
    useDirectoryMock.mockReturnValue(directoryResult());
    useEnvironmentMock.mockReturnValue(environmentResult("/home/user/workspace"));
    useSearchMock.mockReturnValue(searchResult());

    render(
      <MemoryRouter initialEntries={["/c/conv_header_frameless"]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                frameless
                flatView={false}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.queryByText("Working folder")).toBeNull();
    expect(screen.getByText("workspace")).toHaveClass("font-medium", "text-ui");
    expect(screen.getByRole("searchbox", { name: "Search all files" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-318c7ddf551c0e
  it.skip("keeps the Close button in the drawer without a redundant heading", () => {
    renderPanel({ conversationId: "conv_header_drawer", files: [], onClose: vi.fn() });
    expect(screen.queryByText("Working folder")).toBeNull();
    expect(screen.getByRole("button", { name: "Close Finder" })).toBeInTheDocument();
  });
});

describe("FilesPanel hidden-files menu", () => {
  // TRIUNE-FULL-AUDIT-95bf1c9938eafb
  it.skip("keeps quick filters and the dot-files toggle beside filename search, with working pressed state", () => {
    renderPanel({ conversationId: "visible-controls", files: [file(".env")] }).unmount();
    function Harness() {
      const [showHidden, setShowHidden] = useState(false);
      return (
        <MemoryRouter>
          <FilesPanel
            conversationId="visible-controls"
            flatView={false}
            onFileSelect={vi.fn()}
            sort="alpha"
            onSortChange={vi.fn()}
            showHidden={showHidden}
            onShowHiddenChange={setShowHidden}
          />
        </MemoryRouter>
      );
    }
    render(<Harness />);
    const search = screen.getByRole("searchbox", { name: "Search all files" });
    const filters = screen.getByRole("button", { name: "Filename include/exclude filters" });
    const hidden = screen.getByRole("button", { name: "Show hidden files" });
    expect(search.parentElement?.parentElement).toContainElement(filters);
    expect(search.parentElement?.parentElement).toContainElement(hidden);
    expect(filters).toHaveAttribute("data-variant", "ghost");
    expect(filters).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(".env")).toBeNull();
    fireEvent.click(hidden);
    expect(screen.getByText(".env")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Hide hidden files" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(filters);
    fireEvent.change(screen.getByRole("textbox", { name: "files to include" }), {
      target: { value: "*.ts" },
    });
    expect(filters).toHaveAttribute("aria-expanded", "true");
    expect(filters).toHaveAttribute("data-icon-active", "true");
    fireEvent.click(filters);
    expect(screen.queryByRole("textbox", { name: "files to include" })).toBeNull();
    expect(filters).toHaveAttribute("data-icon-active", "true");
  });

  // TRIUNE-FULL-AUDIT-cf0f5c69b461b9
  it.skip.each([true, false])(
    "shows hidden-file state and its current icon in overflow (%s)",
    (showHidden) => {
      renderPanel({ conversationId: `conv_eye_${showHidden}`, files: [], showHidden });
      expect(screen.getByRole("button", { name: /hidden files/ })).toHaveAttribute(
        "aria-pressed",
        String(showHidden),
      );
      openFileMenu();
      const toggle = screen.getByRole("menuitemcheckbox", { name: "Show hidden files" });
      expect(toggle).toHaveAttribute("aria-checked", String(showHidden));
      expect(toggle.querySelector(showHidden ? ".lucide-eye" : ".lucide-eye-off")).not.toBeNull();
      expect(screen.queryByRole("menuitemcheckbox", { name: "Show agent changes" })).toBeNull();
    },
  );
});

describe("FilesPanel on an asleep sandbox", () => {
  // TRIUNE-FULL-AUDIT-bfa46d4b250c9a
  it.skip.each([true, false])(
    "says the sandbox is offline instead of an empty workspace (flatView=%s)",
    (flatView) => {
      useAsleepMock.mockReturnValue(true);
      renderPanel({ conversationId: "conv_asleep", flatView, files: [], listsLoaded: false });

      expect(screen.getByText("Sandbox is offline")).toBeInTheDocument();
      expect(screen.queryByText("No files in workspace")).not.toBeInTheDocument();
      expect(screen.queryByText("No workspace changes yet")).not.toBeInTheDocument();
    },
  );

  // TRIUNE-FULL-AUDIT-22035c899d48db
  it.skip("keeps showing a list cached before the sandbox went offline", () => {
    useAsleepMock.mockReturnValue(true);
    renderPanel({ conversationId: "conv_asleep", files: [file("README.md")] });

    expect(screen.getByText("README.md")).toBeInTheDocument();
    expect(screen.queryByText("Sandbox is offline")).not.toBeInTheDocument();
  });
});

describe("FilesPanel scope (fixed by the caller's Files/Changes tab)", () => {
  // TRIUNE-FULL-AUDIT-d42181a9c11133
  it.skip("does not enable the root filesystem listing while showing Changed files", () => {
    renderPanel({
      conversationId: "conv_changed_only",
      flatView: true,
      files: [file("src/App.tsx")],
      changedFiles: [changedFile("src/App.tsx")],
    });

    expect(useComparisonChangesMock).toHaveBeenCalledWith("conv_changed_only", {
      workspaceId: undefined,
      view: "changes",
      path: "",
      directories: [""],
      enabled: true,
    });
    expect(useAllFilesMock).toHaveBeenCalledWith("conv_changed_only", { enabled: false }, "");
    expect(useSearchMock).toHaveBeenCalledWith(
      "conv_changed_only",
      "",
      "",
      "",
      { enabled: false },
      "",
    );
  });

  // TRIUNE-FULL-AUDIT-e9d7868bdf7e41
  it.skip("enables the root filesystem listing while showing All files", () => {
    renderPanel({
      conversationId: "conv_all_files",
      flatView: false,
      files: [file("src/App.tsx")],
      changedFiles: [changedFile("src/App.tsx")],
    });

    expect(useAllFilesMock).toHaveBeenCalledWith("conv_all_files", { enabled: true }, "");
    expect(useSearchMock).toHaveBeenCalledWith(
      "conv_all_files",
      "",
      "",
      "",
      { enabled: false },
      "",
    );
  });

  it("does not render an in-panel scope switch (scope is the rail tab now)", () => {
    // The Changed|All segmented control was replaced by two peer rail tabs;
    // the panel itself no longer offers a scope toggle.
    renderPanel({
      conversationId: "conv_no_switch",
      flatView: false,
      files: [file("src/App.tsx")],
    });

    expect(screen.queryByRole("radiogroup", { name: "File scope" })).toBeNull();
    expect(screen.queryByRole("radio", { name: /^changed$/i })).toBeNull();
    expect(screen.queryByRole("radio", { name: /^all$/i })).toBeNull();
  });
});

describe("Explorer shared comparisons", () => {
  // TRIUNE-FULL-AUDIT-f96abdc882c42c
  it.skip("remembers Files and Changes independently and decorates rows from the active view", () => {
    const conversationId = "panel-independent";
    renderPanel({ conversationId, files: [file("live.ts")] }).unmount();
    const workspaceId = "panel-workspace";
    setWorkspaceComparison(
      { workspaceId, conversationId, view: "changes" },
      { ...DEFAULT_WORKSPACE_COMPARISON, source: "agent" },
    );
    useComparisonChangesMock.mockImplementation((id, options) =>
      changedFilesResult([
        changedFile(
          "live.ts",
          getWorkspaceComparison({
            workspaceId: options?.workspaceId,
            conversationId: id,
            view: options?.view,
          }).source === "git"
            ? "modified"
            : "created",
        ),
      ]),
    );
    function Harness() {
      const [flatView, setFlatView] = useState(false);
      const [hidden, setHidden] = useState(false);
      return (
        <MemoryRouter>
          <button type="button" onClick={() => setFlatView((value) => !value)}>
            Switch view
          </button>
          <FilesPanel
            workspaceId={workspaceId}
            conversationId={conversationId}
            flatView={flatView}
            onFileSelect={vi.fn()}
            sort="alpha"
            onSortChange={vi.fn()}
            showHidden={hidden}
            onShowHiddenChange={setHidden}
          />
        </MemoryRouter>
      );
    }
    const first = render(<Harness />);
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent("Git");
    expect(screen.getByText("live.ts")).toHaveClass("text-amber-500", "dark:text-amber-400");
    fireEvent.click(screen.getByRole("button", { name: "Switch view" }));
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent("Chat");
    expect(document.querySelector('[data-file-status="created"]')).toHaveTextContent("A");
    fireEvent.keyDown(screen.getByRole("button", { name: "Diff comparison" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: /^Git/ }));
    expect(getWorkspaceComparison({ workspaceId, view: "changes" }).source).toBe("git");
    expect(getWorkspaceComparison({ workspaceId, view: "files" }).source).toBe("git");
    fireEvent.keyDown(screen.getByRole("button", { name: "Diff comparison" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: /^Chat/ }));
    first.unmount();
    render(<Harness />);
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent("Git");
    fireEvent.click(screen.getByRole("button", { name: "Switch view" }));
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent("Chat");
  });

  // TRIUNE-FULL-AUDIT-d112c829668ff5
  it.skip("uses Chat Activity provenance and publishes a workspace browse event independently of the active chat", () => {
    const workspace = {
      id: "panel-context",
      root: "/work",
      host_id: "workspace-host",
      target_kind: "host" as const,
      capabilities: [],
      chatSessionId: "activity-chat",
    };
    setWorkspaceComparison(
      { workspaceId: workspace.id, conversationId: "activity-chat", view: "changes" },
      { source: "since", base: "old", target: "WORKTREE" },
    );
    const onBrowse = vi.fn();
    window.addEventListener("omnigent:browse-location-changed", onBrowse);
    try {
      renderPanel({
        conversationId: "unrelated-chat",
        workspace,
        workingDir: "/work",
        files: [file("src/a.ts")],
      });
      fireEvent.keyDown(screen.getByRole("button", { name: "Diff comparison" }), { key: "Enter" });
      fireEvent.click(screen.getByRole("menuitem", { name: /^Chat/ }));
      expect(
        getWorkspaceComparison({ workspaceId: workspace.id, view: "files" }).sourceChatId,
      ).toBe("activity-chat");
      fireEvent.doubleClick(screen.getByRole("button", { name: "src/" }));
      expect((onBrowse.mock.calls[0][0] as CustomEvent).detail).toEqual({
        conversationId: "unrelated-chat",
        workspaceId: workspace.id,
        location: "src",
      });
      expect(getWorkspaceComparison({ workspaceId: workspace.id, view: "changes" }).source).toBe(
        "git",
      );
      expect(screen.queryByText("Files served by host")).toBeNull();
    } finally {
      window.removeEventListener("omnigent:browse-location-changed", onBrowse);
    }
  });

  // TRIUNE-FULL-AUDIT-c31faf71d3f040
  it.skip("keeps Git deletions in Changes and refreshes the selected comparison", async () => {
    renderPanel({
      conversationId: "git_default_changes",
      flatView: true,
      files: [],
      changedFiles: [changedFile("removed.ts", "deleted")],
    });
    expect(screen.getByText("removed.ts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(gitChangesRefetchMock).toHaveBeenCalledTimes(1));
  });

  // TRIUNE-FULL-AUDIT-c907206705fb85
  it.skip("shares comparison selection with the viewer store and never reconstructs historical Files paths", () => {
    renderPanel({
      conversationId: "comparison_shared",
      files: [file("live.ts")],
      changedFiles: [changedFile("live.ts"), changedFile("missing/gone.ts", "deleted")],
    });
    act(() =>
      setWorkspaceComparison(
        { conversationId: "comparison_shared", view: "files" },
        { source: "agent", base: "", target: "" },
      ),
    );
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent("Chat");
    expect(screen.getByText("live.ts")).toBeInTheDocument();
    expect(screen.queryByText("gone.ts")).toBeNull();
    openFileMenu();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Show agent changes" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-09a573988c572e
  it.skip.each(["since", "range", "commit"] as const)(
    "resets %s before querying an explicitly selected folder",
    (source) => {
      const conversationId = `revision_navigation_${source}`;
      setWorkspaceComparison(
        { conversationId, view: "files" },
        {
          source,
          base: "old-repository-hash",
          target: "HEAD",
        },
      );
      renderPanel({
        conversationId,
        files: [file("src/a.ts")],
        workingDir: "/work",
        rootIsRepository: true,
      });
      const requests: { path: string | undefined; source: string }[] = [];
      useComparisonChangesMock.mockImplementation((id, options) => {
        requests.push({
          path: options?.path,
          source: getWorkspaceComparison({ conversationId: id, view: options?.view }).source,
        });
        return changedFilesResult([]);
      });
      fireEvent.doubleClick(screen.getByRole("button", { name: "src/" }));
      expect(getWorkspaceComparison({ conversationId, view: "files" })).toEqual(
        DEFAULT_WORKSPACE_COMPARISON,
      );
      expect(requests.filter((request) => request.path === "src")).not.toHaveLength(0);
      expect(
        requests
          .filter((request) => request.path === "src")
          .every((request) => request.source === "git"),
      ).toBe(true);
    },
  );

  // TRIUNE-AUDIT-20261203-156
  it.skip("shares folder scope across Files and Changes and applies selected-folder operations to canonical paths", async () => {
    const conversationId = "shared_scope_operations";
    const operation = vi.spyOn(ExplorerOperations, "filesystemOperation").mockResolvedValue({});
    const first = renderPanel({ conversationId, files: [file("src/a.ts")], workingDir: "/work" });
    fireEvent.doubleClick(screen.getByRole("button", { name: "src/" }));
    first.unmount();
    renderPanel({
      conversationId,
      files: [],
      flatView: true,
      workingDir: "/work",
      changedFiles: [
        changedFile("src/a.ts"),
        changedFile("src-old/outside.ts"),
        changedFile("elsewhere.ts"),
      ],
    });
    expect(screen.getByText("a.ts")).toBeInTheDocument();
    expect(screen.queryByText("outside.ts")).toBeNull();
    expect(screen.queryByText("elsewhere.ts")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^a\.ts/ }), { ctrlKey: true });
    openFileMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Move selected items to trash…" }));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() =>
      expect(operation).toHaveBeenCalledWith(conversationId, {
        operation: "trash",
        path: "src",
        paths: ["src/a.ts"],
      }),
    );
    openFileMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "New file" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "new.ts" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(operation).toHaveBeenCalledWith(conversationId, {
        operation: "create_file",
        path: "src/new.ts",
      }),
    );
    operation.mockRestore();
  });

  // TRIUNE-FULL-AUDIT-07fa5a66e20dcd
  it.skip("preserves expanded folders, selection, search and scroll through background comparison refreshes", () => {
    const view = renderPanel({
      conversationId: "stable_comparison_refresh",
      files: [file("src/a.ts"), file("src/b.ts")],
      workingDir: "/work",
      changedFiles: [changedFile("src/a.ts")],
    });
    fireEvent.click(screen.getByRole("button", { name: /^a\.ts/ }), { ctrlKey: true });
    const tree = screen.getByRole("tree", { name: "Workspace files" });
    tree.scrollTop = 40;
    fireEvent.scroll(tree);
    const selected = screen.getByRole("treeitem", { selected: true });
    useComparisonChangesMock.mockReturnValue({
      ...changedFilesResult([changedFile("src/a.ts"), changedFile("src/b.ts")]),
      isFetching: true,
    } as ReturnType<typeof useWorkspaceComparisonChanges>);
    view.refreshPanel();
    expect(screen.getByRole("treeitem", { selected: true })).toBe(selected);
    expect(screen.getByRole("button", { name: "src/" })).toHaveAttribute("aria-expanded", "true");
    expect(tree.scrollTop).toBe(40);
    const search = screen.getByRole("searchbox", { name: "Search all files" });
    fireEvent.change(search, { target: { value: "a.ts" } });
    view.refreshPanel();
    expect(search).toHaveValue("a.ts");
  });

  // TRIUNE-FULL-AUDIT-a692ec504772ff
  it.skip("keeps agent comparison scoped and shows coverage warnings", () => {
    const conversationId = "agent_selected_folder";
    setWorkspaceComparison(conversationId, { source: "agent", base: "", target: "" });
    renderPanel({
      conversationId,
      files: [],
      flatView: true,
      workingDir: "/work",
      reachable: { unconfined: true, roots: [] },
      changedFiles: [changedFile("/etc/selected.ts"), changedFile("other.ts")],
      warning: "Captured coverage is partial",
    });
    fireEvent.click(screen.getByTestId("browse-location-path"));
    fireEvent.click(screen.getByTestId("stub-picker-confirm"));
    expect(getWorkspaceComparison(conversationId).source).toBe("agent");
    expect(screen.getByText("selected.ts")).toBeInTheDocument();
    expect(screen.queryByText("other.ts")).toBeNull();
    expect(visibleNotificationTitles()).toContain("Captured coverage is partial");
  });

  // TRIUNE-FULL-AUDIT-d17bc7a532904a
  it.skip.each([false, true])(
    "keeps actions inside the path row without a Reveal or search shortcut (Changes=%s)",
    (flatView) => {
      renderPanel({
        conversationId: `merged_header_${flatView}`,
        files: [],
        workingDir: "/work",
        flatView,
      });
      const up = screen.getByRole("button", { name: "Go to parent folder" });
      const header = up.closest(".workspace-control-header");
      expect(screen.queryByRole("button", { name: "New file" })).toBeNull();
      expect(screen.queryByRole("button", { name: "New folder" })).toBeNull();
      expect(header).toContainElement(screen.getByRole("button", { name: "More file actions" }));
      expect(screen.queryByRole("button", { name: "Reveal active file" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Search folder contents" })).toBeNull();
    },
  );

  // TRIUNE-FULL-AUDIT-5a38630eed0d1d
  it.skip("decorates actual nested files without reconstructing absent change paths", async () => {
    renderPanel({
      conversationId: "git_actual_tree",
      files: [dir("repo")],
      changedFiles: [
        changedFile("repo/live.ts"),
        changedFile("repo/gone.ts", "deleted"),
        changedFile("absent/gone.ts", "deleted"),
      ],
    });
    useDirectoriesMock.mockImplementation(
      (_id, paths) => new Map(paths.map((path) => [path, directoryResult([file("repo/live.ts")])])),
    );
    fireEvent.click(screen.getByRole("button", { name: "repo/" }));
    expect(await screen.findByText("live.ts")).toHaveClass("text-amber-500", "dark:text-amber-400");
    expect(screen.queryByText("gone.ts")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "absent/" })).not.toBeInTheDocument();
    expect(useComparisonChangesMock).toHaveBeenLastCalledWith("git_actual_tree", {
      workspaceId: undefined,
      view: "files",
      path: "",
      directories: ["", "repo"],
      enabled: true,
    });
  });

  it("retains visited directories for Changes, scopes them after navigation, and caps discovery", () => {
    const files = Array.from({ length: 150 }, (_, i) =>
      file(`repo-${String(i).padStart(3, "0")}/a.ts`),
    );
    const tree = renderPanel({ conversationId: "git_visited", workingDir: "/work", files });
    expect(useComparisonChangesMock).toHaveBeenLastCalledWith("git_visited", {
      workspaceId: undefined,
      view: "files",
      path: "",
      directories: ["", ...files.slice(0, 127).map((f) => f.path.split("/")[0])],
      enabled: true,
    });
    tree.unmount();
    const changes = renderPanel({
      conversationId: "git_visited",
      workingDir: "/work",
      files: [],
      flatView: true,
    });
    expect(useComparisonChangesMock.mock.lastCall?.[1]?.directories).toHaveLength(128);
    changes.unmount();

    const scoped = renderPanel({
      conversationId: "git_scoped_dirs",
      workingDir: "/work",
      files: [file("src/nested/a.ts")],
    });
    useAllFilesMock.mockImplementation((_id, _options, location) =>
      allFilesResult(location === "src" ? [file("nested/a.ts")] : [file("src/nested/a.ts")]),
    );
    fireEvent.doubleClick(screen.getByRole("button", { name: "src/" }));
    expect(useComparisonChangesMock).toHaveBeenLastCalledWith("git_scoped_dirs", {
      workspaceId: undefined,
      view: "files",
      path: "src",
      directories: ["src", "src/nested"],
      enabled: true,
    });
    scoped.unmount();
    renderPanel({
      conversationId: "git_scoped_dirs",
      workingDir: "/work",
      files: [],
      flatView: true,
    });
    expect(useComparisonChangesMock).toHaveBeenLastCalledWith("git_scoped_dirs", {
      workspaceId: undefined,
      view: "changes",
      path: "src",
      directories: ["src", "src/nested"],
      enabled: true,
    });
  });

  it("requests absolute directory scopes when browsing outside the workspace", () => {
    renderPanel({
      conversationId: "git_absolute_scope",
      files: [file("nested/a.ts")],
      workingDir: "/work",
      reachable: { unconfined: true, roots: [] },
    });
    fireEvent.click(screen.getByTestId("browse-location-path"));
    fireEvent.click(screen.getByTestId("stub-picker-confirm"));
    expect(useComparisonChangesMock).toHaveBeenLastCalledWith("git_absolute_scope", {
      workspaceId: undefined,
      view: "files",
      path: "/etc",
      directories: ["/etc", "/etc/nested"],
      enabled: true,
    });
  });
});

describe("FilesPanel changed files search", () => {
  // TRIUNE-AUDIT-20261203-166
  it.skip("shows the search field only for the Changed view", () => {
    const files = [file("src/App.tsx")];

    const { rerender } = renderPanel({ conversationId: "conv_search_visible", files });

    expect(screen.queryByRole("searchbox", { name: "Search changed files" })).toBeNull();

    rerender(
      <MemoryRouter initialEntries={["/c/conv_search_visible"]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                flatView={true}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole("searchbox", { name: "Search changed files" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-5943a909fea44a
  it.skip("filters already-loaded changed files case-insensitively", () => {
    renderPanel({
      conversationId: "conv_search_filter",
      flatView: true,
      files: [file("src/components/Button.tsx"), file("docs/Guide.md")],
      changedFiles: [changedFile("src/components/Button.tsx"), changedFile("docs/Guide.md")],
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search changed files" }), {
      target: { value: "BUTTON" },
    });

    expect(screen.getByText((text) => text.includes("Button.tsx"))).toBeInTheDocument();
    expect(screen.queryByText("Guide.md")).toBeNull();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search changed files" }), {
      target: { value: "" },
    });

    expect(screen.getByText((text) => text.includes("Button.tsx"))).toBeInTheDocument();
    expect(screen.getByText("Guide.md")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-033a1a81cc7d66
  it.skip("clears the search query when switching from Changed to Explore view", () => {
    const { rerender } = renderPanel({
      conversationId: "conv_search_clear",
      flatView: true,
      files: [file("src/App.tsx")],
      changedFiles: [changedFile("src/App.tsx")],
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search changed files" }), {
      target: { value: "App" },
    });
    // Confirm the query is active before switching tabs
    expect(screen.getByRole("searchbox", { name: "Search changed files" })).toHaveValue("App");

    // Switch to Explore (tree) view
    rerender(
      <MemoryRouter initialEntries={["/c/conv_search_clear"]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                flatView={false}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    // Switch back to Changed view
    rerender(
      <MemoryRouter initialEntries={["/c/conv_search_clear"]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                flatView={true}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    // useEffect resets changedSearch when flatView becomes false, so the box should be empty on return
    expect(screen.getByRole("searchbox", { name: "Search changed files" })).toHaveValue("");
  });

  // TRIUNE-FULL-AUDIT-d9182bf0b78d0c
  it.skip("matches changed files by full path, not just filename", () => {
    renderPanel({
      conversationId: "conv_search_path",
      flatView: true,
      files: [file("src/components/Button.tsx"), file("docs/Guide.md")],
      changedFiles: [changedFile("src/components/Button.tsx"), changedFile("docs/Guide.md")],
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search changed files" }), {
      target: { value: "src/components" },
    });

    // Directory prefix "src/components" matches src/components/Button.tsx via f.path
    expect(screen.getByText((text) => text.includes("Button.tsx"))).toBeInTheDocument();
    // docs/Guide.md does not share the path prefix
    expect(screen.queryByText("docs/Guide.md")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-deaad0855e8fe3
  it.skip("renders a Close button in full-screen drawer mode", () => {
    // Passing `onClose` switches the panel into its full-screen layout
    // — the drawer's chrome.
    const onClose = vi.fn();
    renderPanel({
      conversationId: "conv_fullscreen",
      files: [file("src/App.tsx")],
      onClose,
    });

    const closeButton = screen.getByRole("button", { name: "Close Finder" });
    expect(closeButton).toBeInTheDocument();

    fireEvent.click(closeButton);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-847d9be6b46cb8
  it.skip("preserves inline folder expansion state when opening the drawer", () => {
    vi.useFakeTimers();
    const files = [file("docs/Guide.md"), file("src/App.tsx")];
    useAllFilesMock.mockReturnValue(allFilesResult(files));
    useComparisonChangesMock.mockReturnValue(changedFilesResult());
    useDirectoryMock.mockReturnValue(directoryResult());
    useEnvironmentMock.mockReturnValue(environmentResult());
    useSearchMock.mockReturnValue(searchResult());

    function Harness() {
      const [drawerOpen, setDrawerOpen] = useState(false);
      const [showHidden, setShowHidden] = useState(false);
      return (
        <MemoryRouter initialEntries={["/c/conv_drawer_preserves_tree"]}>
          <Routes>
            <Route
              path="/c/:conversationId"
              element={
                <>
                  <FilesPanelDrawer
                    sort="recent"
                    onSortChange={vi.fn()}
                    onChangesOnlyChange={vi.fn()}
                    open={drawerOpen}
                    onClose={() => setDrawerOpen(false)}
                    onFileSelect={vi.fn()}
                    flatView={false}
                    showHidden={showHidden}
                    onShowHiddenChange={setShowHidden}
                  />
                  {!drawerOpen && (
                    <>
                      <button type="button" onClick={() => setDrawerOpen(true)}>
                        open drawer
                      </button>
                      <FilesPanel
                        sort="recent"
                        onSortChange={vi.fn()}
                        flatView={false}
                        onFileSelect={vi.fn()}
                        showHidden={showHidden}
                        onShowHiddenChange={setShowHidden}
                      />
                    </>
                  )}
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      );
    }

    render(<Harness />);

    const drawer = screen.getByTestId("files-panel-drawer");
    expect(drawer).toHaveClass("shadow-none");
    expect(drawer).not.toHaveClass("shadow-lg");

    const srcFolder = screen.getByRole("button", { name: /^src\/$/i });
    expect(srcFolder).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("App.tsx")).toBeInTheDocument();

    fireEvent.click(srcFolder);
    expect(srcFolder).toHaveAttribute("aria-expanded", "false");
    act(() => vi.advanceTimersByTime(180));
    expect(screen.queryByText("App.tsx")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "open drawer" }));

    expect(drawer).toHaveClass("shadow-lg");
    expect(drawer).not.toHaveClass("shadow-none");
    const drawerSrcFolder = screen.getByRole("button", { name: /^src\/$/i });
    expect(drawerSrcFolder).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("App.tsx")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-c1e2886cfb8848
  it.skip("preserves show-hidden state when opening the drawer", () => {
    useAllFilesMock.mockReturnValue(allFilesResult([file("src/App.tsx")]));
    useComparisonChangesMock.mockReturnValue(changedFilesResult());
    useDirectoryMock.mockReturnValue(directoryResult());
    useEnvironmentMock.mockReturnValue(environmentResult());
    useSearchMock.mockReturnValue(searchResult());

    function Harness() {
      const [drawerOpen, setDrawerOpen] = useState(false);
      const [showHidden, setShowHidden] = useState(false);
      return (
        <MemoryRouter initialEntries={["/c/conv_drawer_preserves_eye"]}>
          <Routes>
            <Route
              path="/c/:conversationId"
              element={
                <>
                  <FilesPanelDrawer
                    sort="recent"
                    onSortChange={vi.fn()}
                    onChangesOnlyChange={vi.fn()}
                    open={drawerOpen}
                    onClose={() => setDrawerOpen(false)}
                    onFileSelect={vi.fn()}
                    flatView={false}
                    showHidden={showHidden}
                    onShowHiddenChange={setShowHidden}
                  />
                  {!drawerOpen && (
                    <>
                      <button type="button" onClick={() => setDrawerOpen(true)}>
                        open drawer
                      </button>
                      <FilesPanel
                        sort="recent"
                        onSortChange={vi.fn()}
                        flatView={false}
                        onFileSelect={vi.fn()}
                        showHidden={showHidden}
                        onShowHiddenChange={setShowHidden}
                      />
                    </>
                  )}
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      );
    }

    render(<Harness />);

    openFileMenu();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show hidden files" }));
    fireEvent.click(screen.getByRole("button", { name: "open drawer" }));
    openFileMenu();
    expect(screen.getByRole("menuitemcheckbox", { name: "Show hidden files" })).toBeChecked();
  });

  // TRIUNE-FULL-AUDIT-a0bc52ba799de5
  it.skip("keeps hidden search results hidden until the hidden-file toggle is enabled", () => {
    useAllFilesMock.mockReturnValue(allFilesResult([file(".env"), file("src/App.tsx")]));
    useComparisonChangesMock.mockReturnValue(
      changedFilesResult([changedFile(".env"), changedFile("src/App.tsx")]),
    );
    useDirectoryMock.mockReturnValue(directoryResult());
    useEnvironmentMock.mockReturnValue(environmentResult());
    useSearchMock.mockReturnValue(searchResult());

    function Harness() {
      const [showHidden, setShowHidden] = useState(false);
      return (
        <MemoryRouter initialEntries={["/c/conv_search_hidden"]}>
          <Routes>
            <Route
              path="/c/:conversationId"
              element={
                <FilesPanel
                  sort="recent"
                  onSortChange={vi.fn()}
                  flatView={true}
                  onFileSelect={vi.fn()}
                  showHidden={showHidden}
                  onShowHiddenChange={setShowHidden}
                />
              }
            />
          </Routes>
        </MemoryRouter>
      );
    }
    render(<Harness />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search changed files" }), {
      target: { value: ".env" },
    });

    expect(screen.queryByText(".env")).toBeNull();
    expect(screen.getByText('No changed files match ".env"')).toBeInTheDocument();

    openFileMenu();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show hidden files" }));

    expect(screen.getByText(".env")).toBeInTheDocument();
  });
});

describe("FilesPanel tree (Explore) search", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // TRIUNE-FULL-AUDIT-284a8746d97fb3
  it.skip("shows the search box for the Explore view but not the Changed view", () => {
    // Tree view (flatView=false) should have the tree search box
    const { rerender } = renderPanel({
      conversationId: "conv_tree_search_visible",
      files: [file("src/App.tsx")],
    });

    expect(screen.getByRole("searchbox", { name: "Search all files" })).toBeInTheDocument();
    // The changed-files search must not appear in tree mode
    expect(screen.queryByRole("searchbox", { name: "Search changed files" })).toBeNull();

    // Switch to Changed view
    rerender(
      <MemoryRouter initialEntries={["/c/conv_tree_search_visible"]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                flatView={true}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    // Changed view has its own search box; tree search must not be present
    expect(screen.getByRole("searchbox", { name: "Search changed files" })).toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "Search all files" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-86554756da22c0
  it.skip("dims ignored filename search results and keeps opening and folder reveal enabled", () => {
    vi.useFakeTimers();
    const onFileSelect = vi.fn();
    renderPanel({
      conversationId: "conv_ignored_search",
      files: [{ ...dir("cache"), git_ignored: true }],
      treeSearchResults: [
        { ...file("cache/ignored.log"), git_ignored: true },
        { ...dir("cache"), git_ignored: true },
        { ...file("tracked.log"), git_ignored: false },
        file("legacy.log"),
        dir("legacy"),
      ],
      onFileSelect,
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "cache" },
    });
    act(() => vi.advanceTimersByTime(300));

    for (const name of ["cache/ignored.log", "cache/"]) {
      const button = screen.getByRole("button", { name });
      expect(button).not.toHaveAttribute("title");
      fireEvent.focus(button);
      expect(screen.getByRole("tooltip")).toHaveTextContent("Ignored by Git");
      fireEvent.blur(button);
      expect(button).toBeEnabled();
      expect(button.querySelector("svg")).toHaveClass("opacity-50");
      expect(button.querySelector("span")).toHaveClass("opacity-50");
      expect(button.closest(".opacity-50")).toBeNull();
    }
    for (const name of ["tracked.log", "legacy.log", "legacy/"]) {
      const button = screen.getByRole("button", { name });
      expect(button).not.toHaveAttribute("title");
      expect(button.querySelector(".opacity-50")).toBeNull();
    }

    fireEvent.click(screen.getByRole("button", { name: "cache/ignored.log" }));
    expect(onFileSelect).toHaveBeenCalledWith("cache/ignored.log");
    fireEvent.click(screen.getByRole("button", { name: "cache/" }));
    expect(screen.getByRole("searchbox", { name: "Search all files" })).toHaveValue("");
    fireEvent.focus(screen.getByRole("button", { name: "cache/" }));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Ignored by Git");
  });

  // TRIUNE-FULL-AUDIT-323f068ca86cb3
  it.skip("shows search results as a flat list after the debounce fires", () => {
    vi.useFakeTimers();

    renderPanel({
      conversationId: "conv_tree_search_results",
      files: [file("src/App.tsx")],
      treeSearchResults: [file("abc/test.md"), file("src/main.py")],
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "test" },
    });

    // Before the debounce fires the tree is still shown, not search results
    expect(screen.queryByText("abc/test.md")).toBeNull();

    // Advance past the 300 ms debounce
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // Both search result paths must be visible; the tree's top-level node
    // ("src") would still be in the DOM as a folder button so we only assert
    // on the flat result paths that prove search mode is active
    expect(screen.getByText((t) => t.includes("abc/test.md"))).toBeInTheDocument();
    expect(screen.getByText((t) => t.includes("src/main.py"))).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-6d09eb76aa4bf3
  it.skip("tells the user when the server stopped searching early instead of a flat no-match", () => {
    // The hook now carries the server's truncated flag; the panel must hand it
    // to the tree so an empty result on a huge repo is not shown as definitive.
    vi.useFakeTimers();

    renderPanel({
      conversationId: "conv_tree_search_truncated",
      files: [file("src/App.tsx")],
      treeSearchResults: [],
      isSearchTruncated: true,
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "reyden" },
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(screen.getByText(/No files match "reyden"/)).toHaveTextContent(
      "the search stopped early, so results may be incomplete",
    );
  });

  // TRIUNE-FULL-AUDIT-5f1abde39e15d7
  it.skip("does not render stale results from a previous query while the new one loads", () => {
    // React Query keeps the prior term's results (placeholderData) in `data`
    // while the new term is fetching. Those must NOT render as if they matched
    // the new query — a slow runner would otherwise show a previous search's
    // answers. FilesPanel drops placeholder data, so the tree shows "Searching…".
    vi.useFakeTimers();

    renderPanel({
      conversationId: "conv_tree_search_stale",
      files: [file("src/App.tsx")],
      // These are the PREVIOUS query's results, still in `data` as placeholder.
      treeSearchResults: [file("stale/prev.md")],
      isSearching: true,
      isSearchPlaceholder: true,
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "fresh" },
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // The stale result must not appear; the loading state shows instead.
    expect(screen.queryByText((t) => t.includes("stale/prev.md"))).toBeNull();
    expect(screen.getByText("Searching…")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-da4a246ac0d29f
  it.skip("drops back to the tree synchronously when a folder result is revealed", () => {
    // Revealing a folder from search must clear the DEBOUNCED query too, not
    // just the raw input — FolderTree renders search mode off the debounced
    // value, so clearing only the raw query would leave the flat results up for
    // the 300ms window and the reveal scroll would target unmounted rows. We
    // assert the results list is gone WITHOUT advancing timers.
    vi.useFakeTimers();

    renderPanel({
      conversationId: "conv_tree_reveal_exits_search",
      files: [file("src/App.tsx"), dir("src")],
      treeSearchResults: [dir("src")],
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "src" },
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // Search mode is active: the folder shows as a result row (trailing slash).
    const folderResult = screen.getByRole("button", { name: /src\// });
    fireEvent.click(folderResult);

    // No timer advance here. If exitTreeSearch only cleared the raw query, the
    // debounced value would still be "src" and search mode would persist. The
    // hook must now be called with an empty query (tree mode) right away.
    expect(
      useSearchMock.mock.calls.at(-1)?.[1],
      "revealing a folder must clear the debounced query immediately",
    ).toBe("");
  });

  // TRIUNE-FULL-AUDIT-ed9bb534e58174
  it.skip("returns to the tree view when the search query is cleared", () => {
    vi.useFakeTimers();

    renderPanel({
      conversationId: "conv_tree_search_clear_query",
      files: [file("src/App.tsx")],
      treeSearchResults: [file("abc/test.md")],
    });

    const searchBox = screen.getByRole("searchbox", { name: "Search all files" });

    fireEvent.change(searchBox, { target: { value: "test" } });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    // Search mode is active — the flat result is visible
    expect(screen.getByText((t) => t.includes("abc/test.md"))).toBeInTheDocument();

    // Clear the query
    fireEvent.change(searchBox, { target: { value: "" } });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // Tree is back — the top-level src/ folder button is visible again
    expect(screen.getByRole("button", { name: /^src\/$/i })).toBeInTheDocument();
    // Flat search result is gone
    expect(screen.queryByText("abc/test.md")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-77d4e6782d6e4e
  it.skip("shows 'Searching…' while the search request is in flight", () => {
    // Test FolderTree's loading state directly — this is the state FilesPanel
    // passes down when useWorkspaceFileSearch returns isFetching=true with no
    // prior data (the placeholder-data policy returns undefined until the
    // first response lands).  Testing FolderTree directly avoids the 300 ms
    // debounce and focuses on the component that owns the "Searching…" text.
    render(
      <TooltipProvider>
        <FolderTree
          files={[]}
          isLoading={false}
          isError={false}
          error={null}
          onFileSelect={vi.fn()}
          conversationId="conv_tree_search_loading"
          showHidden={false}
          changedFiles={[]}
          sort="alpha"
          searchQuery="test"
          searchResults={undefined}
          isSearching={true}
        />
      </TooltipProvider>,
    );

    // isSearching=true + searchResults=undefined → in-flight indicator
    expect(screen.getByText("Searching…")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-f256b65fb2f8de
  it.skip("aligns content at the same indentation for sibling folders and files (VS Code style)", () => {
    // Regression test: the expand caret used to push folder content right
    // of file content, breaking the visible hierarchy. In the minimal VS Code
    // layout, a folder's chevron and a sibling file's icon share the same
    // leftmost content column, so both rows carry identical left indentation.
    useDirectoryMock.mockReturnValue(directoryResult());
    render(
      <TooltipProvider>
        <FolderTree
          files={[file("src/App.tsx"), file("README.md")]}
          isLoading={false}
          isError={false}
          error={null}
          onFileSelect={vi.fn()}
          conversationId="conv_tree_align"
          showHidden={false}
          changedFiles={[]}
          sort="alpha"
        />
      </TooltipProvider>,
    );

    // src/ (folder) and README.md (file) are both top-level → same depth, so
    // the chevron and the file icon start at the same x (BASE_PAD = 8px).
    // Both row types are a wrapper div carrying the indent, with the clickable
    // element nested inside — folders included, so the copy button can be a
    // sibling of the toggle rather than a button inside a button.
    const folderButton = screen.getByRole("button", { name: /^src\/$/i });
    const folderRow = folderButton.closest("div");
    const fileRow = screen.getByText("README.md").closest("div");
    if (!folderRow || !fileRow) throw new Error("row container not found");
    expect(folderRow.style.paddingLeft).toBe(fileRow.style.paddingLeft);
    expect(folderRow.style.paddingLeft).toBe("8px");

    // The folder state and hover chevron share one icon slot, so neither
    // changes the name's indentation.
    expect(folderButton.querySelectorAll("svg")).toHaveLength(2);

    // A nested file (App.tsx, depth 1) is indented one INDENT_STEP further and
    // draws a vertical indent-guide line marking its ancestor level.
    const nestedRow = screen.getByText("App.tsx").closest("div");
    if (!nestedRow) throw new Error("nested file row not found");
    expect(nestedRow.style.paddingLeft).toBe("24px");
    const guides = nestedRow.querySelectorAll(":scope > span[aria-hidden].absolute");
    expect(guides).toHaveLength(1);
  });

  // TRIUNE-FULL-AUDIT-d2685e95e8ac05
  it.skip("shows an empty-state message when the search returns no results", () => {
    vi.useFakeTimers();

    renderPanel({
      conversationId: "conv_tree_search_empty",
      files: [file("src/App.tsx")],
      treeSearchResults: [],
      isSearching: false,
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "zzznotfound" },
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(screen.getByText('No files match "zzznotfound"')).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-a1eaae8e71afaa
  it.skip("clears the tree search query when switching to the Changed tab", () => {
    vi.useFakeTimers();

    const { rerender } = renderPanel({
      conversationId: "conv_tree_search_tab_clear",
      files: [file("src/App.tsx")],
      treeSearchResults: [file("abc/test.md")],
    });

    const searchBox = screen.getByRole("searchbox", { name: "Search all files" });
    fireEvent.change(searchBox, { target: { value: "test" } });
    expect(searchBox).toHaveValue("test");

    // Switch to Changed (flat) view — this triggers the useEffect that calls
    // setTreeSearch("") so returning to tree view starts with a blank query.
    rerender(
      <MemoryRouter initialEntries={["/c/conv_tree_search_tab_clear"]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                flatView={true}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    // Switch back to Explore view
    rerender(
      <MemoryRouter initialEntries={["/c/conv_tree_search_tab_clear"]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                flatView={false}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    // The search box must be empty — treeSearch was cleared by the useEffect
    // when flatView became true.  Using rerender() (not render()) keeps the
    // same component instance so state mutations are observable across renders.
    expect(screen.getByRole("searchbox", { name: "Search all files" })).toHaveValue("");
  });

  // TRIUNE-FULL-AUDIT-2732e165b03b47
  it.skip("hides dotfile search results when showHidden is false", () => {
    vi.useFakeTimers();

    renderPanel({
      conversationId: "conv_tree_search_hidden",
      files: [],
      treeSearchResults: [file(".env"), file("src/main.py")],
      isSearching: false,
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "env" },
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // .env is a dotfile — must be hidden when showHidden=false
    expect(screen.queryByText((t) => t.includes(".env"))).toBeNull();
    // Non-hidden results are still visible
    expect(screen.getByText((t) => t.includes("src/main.py"))).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-b128d43968b23f
  it.skip("shows a search error message when the search request fails", () => {
    // Test FolderTree's error state directly — FilesPanel passes isSearchError
    // and searchError down when treeSearchQuery.isError is true.  Using a
    // direct render bypasses the debounce and focuses on the error branch.
    render(
      <TooltipProvider>
        <FolderTree
          files={[]}
          isLoading={false}
          isError={false}
          error={null}
          onFileSelect={vi.fn()}
          conversationId="conv_tree_search_error"
          showHidden={false}
          changedFiles={[]}
          sort="alpha"
          searchQuery="test"
          searchResults={undefined}
          isSearching={false}
          isSearchError={true}
          searchError={new Error("503 Service Unavailable")}
        />
      </TooltipProvider>,
    );
    // isSearchError=true → destructive error message, not "no matches"
    expect(screen.getByText(/Search failed:.*503/)).toBeInTheDocument();
    expect(screen.queryByText(/No files match/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-ad4cda6474f0f3
  it.skip("passes the debounced query to useWorkspaceFileSearch after 300ms", () => {
    vi.useFakeTimers();

    renderPanel({
      conversationId: "conv_tree_search_wiring",
      files: [file("src/App.tsx")],
      treeSearchResults: [],
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "wired" },
    });

    // Before the debounce fires, debouncedTreeSearch is still "" — the hook
    // must not yet have been called with "wired".
    expect(useSearchMock.mock.calls.some(([, q]) => q === "wired")).toBe(false);

    // Advance past the 300ms debounce threshold
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // debouncedTreeSearch has now updated to "wired" — FilesPanel re-renders
    // and calls useWorkspaceFileSearch with the debounced value.  This
    // confirms the hook is wired to debouncedTreeSearch, not the raw input.
    expect(
      useSearchMock.mock.calls.some(
        ([convId, q]) => convId === "conv_tree_search_wiring" && q === "wired",
      ),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-77f0593f4eb784
  it.skip("reveals the include/exclude glob inputs when the filters toggle is clicked", () => {
    renderPanel({
      conversationId: "conv_tree_filters_toggle",
      files: [file("src/App.tsx")],
      treeSearchResults: [],
    });

    // Hidden by default — the toggle starts collapsed.
    expect(screen.queryByRole("textbox", { name: "files to include" })).toBeNull();

    showFilenameFilters();

    // Both glob inputs become visible after the toggle is opened.
    expect(screen.getByRole("textbox", { name: "files to include" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "files to exclude" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-92e1b60307c0e0
  it.skip("passes the include glob to useWorkspaceFileSearch alongside the query", () => {
    vi.useFakeTimers();

    renderPanel({
      conversationId: "conv_tree_include",
      files: [file("src/App.tsx")],
      treeSearchResults: [file("src/main.py")],
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "main" },
    });
    showFilenameFilters();
    fireEvent.change(screen.getByRole("textbox", { name: "files to include" }), {
      target: { value: "*.py" },
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // Both the text query (2nd arg) and the include glob (3rd arg) reach the
    // hook; a missing include wiring would leave the 3rd arg "".
    expect(
      useSearchMock.mock.calls.some(
        ([convId, q, include]) =>
          convId === "conv_tree_include" && q === "main" && include === "*.py",
      ),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-23546b97ac7afc
  it.skip("passes the exclude glob to useWorkspaceFileSearch alongside the query", () => {
    vi.useFakeTimers();

    renderPanel({
      conversationId: "conv_tree_exclude",
      files: [file("src/App.tsx")],
      treeSearchResults: [],
    });

    fireEvent.change(screen.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "main" },
    });
    showFilenameFilters();
    fireEvent.change(screen.getByRole("textbox", { name: "files to exclude" }), {
      target: { value: "**/node_modules" },
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // Both the text query (2nd arg) and the exclude glob (4th arg) reach the
    // hook; a missing exclude wiring would leave the 4th arg "".
    expect(
      useSearchMock.mock.calls.some(
        ([convId, q, , exclude]) =>
          convId === "conv_tree_exclude" && q === "main" && exclude === "**/node_modules",
      ),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-1ad865badb1cc1
  it.skip("clears the include/exclude filters when switching to the Changed tab", () => {
    const { rerender } = renderPanel({
      conversationId: "conv_tree_filters_tab_clear",
      files: [file("src/App.tsx")],
      treeSearchResults: [],
    });

    showFilenameFilters();
    fireEvent.change(screen.getByRole("textbox", { name: "files to include" }), {
      target: { value: "*.ts" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "files to exclude" }), {
      target: { value: "**/node_modules" },
    });
    expect(screen.getByRole("textbox", { name: "files to include" })).toHaveValue("*.ts");
    expect(screen.getByRole("textbox", { name: "files to exclude" })).toHaveValue(
      "**/node_modules",
    );

    // Switch to Changed (flat) view — the useEffect resets the glob filters.
    rerender(
      <MemoryRouter initialEntries={["/c/conv_tree_filters_tab_clear"]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                flatView={true}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    // Switch back to Explore — the toggle stays open (UI preference persists)
    // but both filter inputs must be empty again (the values were cleared).
    rerender(
      <MemoryRouter initialEntries={["/c/conv_tree_filters_tab_clear"]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                flatView={false}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole("textbox", { name: "files to include" })).toHaveValue("");
    expect(screen.getByRole("textbox", { name: "files to exclude" })).toHaveValue("");
  });
});

describe("FilesPanel sort control", () => {
  // TRIUNE-FULL-AUDIT-e4e3d151c4dd96
  it.skip("keeps sort and filters in overflow with the saved sort checked", () => {
    renderPanel({ conversationId: "conv_all_sort", files: [file("a.txt")] });
    expect(screen.queryByRole("button", { name: /^Sort:/ })).toBeNull();
    openFileMenu();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Sort by" }), { key: "ArrowRight" });
    expect(screen.getByRole("menuitemradio", { name: "Last edited" })).toBeChecked();
    expect(screen.getByRole("menuitemradio", { name: "Filename" })).not.toBeChecked();
  });
});

describe("FilesPanel scroll position persistence", () => {
  function renderAndGetScrollSection(conversationId: string, files: WorkspaceFile[]) {
    const result = renderPanel({ conversationId, files });
    const section = result.container.querySelector("section");
    if (!section) throw new Error("scroll section not found");
    return { result, section };
  }

  // TRIUNE-FULL-AUDIT-5274233d030b4c
  it.skip("restores the saved scroll position when returning to a conversation", () => {
    const files = Array.from({ length: 50 }, (_, i) => file(`file-${i}.ts`));

    // Scroll in conversation A, then leave it.
    const a = renderAndGetScrollSection("conv_scroll_a", files);
    a.section.scrollTop = 120;
    fireEvent.scroll(a.section);
    a.result.unmount();

    // Conversation B starts at the top, unaffected by A's position.
    const b = renderAndGetScrollSection("conv_scroll_b", files);
    expect(b.section.scrollTop).toBe(0);
    b.result.unmount();

    // Returning to A restores its saved position.
    const back = renderAndGetScrollSection("conv_scroll_a", files);
    expect(back.section.scrollTop).toBe(120);
  });

  // TRIUNE-FULL-AUDIT-bb99d0bd02b58c
  it.skip("does not let the loading clamp overwrite the saved position", async () => {
    const files = Array.from({ length: 50 }, (_, i) => file(`file-${i}.ts`));
    const conversationId = "conv_scroll_clamp";

    // Scroll in the conversation, then leave it.
    const first = renderAndGetScrollSection(conversationId, files);
    first.section.scrollTop = 120;
    fireEvent.scroll(first.section);
    first.result.unmount();

    // Revisit while the queries are still disabled (environment pending):
    // data is undefined — not "loading" — and the short placeholder content
    // clamps scrollTop to 0, which fires a scroll event.
    const pending = {
      data: undefined,
      error: null,
      isError: false,
      isLoading: false,
    };
    useAllFilesMock.mockReturnValue(pending as unknown as ReturnType<typeof useWorkspaceAllFiles>);
    useComparisonChangesMock.mockReturnValue(
      pending as unknown as ReturnType<typeof useWorkspaceComparisonChanges>,
    );
    useDirectoryMock.mockReturnValue(directoryResult());
    useEnvironmentMock.mockReturnValue(environmentResult(null));
    useSearchMock.mockReturnValue(searchResult());
    // Fresh JSX per render — reusing the same element would let React bail
    // out of the re-render without re-reading the updated hook mocks.
    const panel = () => (
      <MemoryRouter initialEntries={[`/c/${conversationId}`]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                flatView={false}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    );
    const view = render(panel());
    const section = view.container.querySelector("section");
    if (!section) throw new Error("scroll section not found");
    section.scrollTop = 0;
    fireEvent.scroll(section);

    // Files arrive: the saved position survives the clamp and is restored.
    useAllFilesMock.mockReturnValue(allFilesResult(files));
    useComparisonChangesMock.mockReturnValue(changedFilesResult([]));
    view.rerender(panel());
    expect(section.scrollTop).toBe(120);

    // Let the restore's animation-frame loop settle (jsdom has no layout, so
    // the target is never "reachable" — the loop runs until its time budget
    // expires), then user scrolls are saved again.
    const expired = performance.now() + SCROLL_RESTORE_BUDGET_MS + 1;
    vi.spyOn(performance, "now").mockReturnValue(expired);
    await act(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => resolve(undefined));
        }),
    );
    vi.mocked(performance.now).mockRestore();
    section.scrollTop = 40;
    fireEvent.scroll(section);
    view.unmount();
    const back = renderAndGetScrollSection(conversationId, files);
    expect(back.section.scrollTop).toBe(40);
  });
});

describe("FolderTree expanded state across conversation switches", () => {
  function renderTree(conversationId: string, files: WorkspaceFile[]) {
    useDirectoryMock.mockReturnValue(directoryResult());
    const tree = (id: string) => (
      <TooltipProvider>
        <FolderTree
          files={files}
          isLoading={false}
          isError={false}
          error={null}
          onFileSelect={vi.fn()}
          conversationId={id}
          showHidden={false}
          changedFiles={[]}
          sort="alpha"
        />
      </TooltipProvider>
    );
    const view = render(tree(conversationId));
    return { view, tree };
  }

  // TRIUNE-FULL-AUDIT-d76e1813916b1a
  it.skip("re-syncs expanded folders when switching conversations without remounting", () => {
    vi.useFakeTimers();
    const files = [file("src/App.tsx"), file("README.md")];
    const { view, tree } = renderTree("conv_tree_resync_a", files);

    // Collapse src/ in conversation A (expanded by default).
    expect(screen.getByText("App.tsx")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /src\// }));
    act(() => vi.advanceTimersByTime(180));
    expect(screen.queryByText("App.tsx")).toBeNull();

    // Switch to conversation B in place: defaults apply, src/ is expanded.
    view.rerender(tree("conv_tree_resync_b"));
    expect(screen.getByText("App.tsx")).toBeDefined();

    // Switch back to A in place: its collapsed state is restored.
    view.rerender(tree("conv_tree_resync_a"));
    expect(screen.queryByText("App.tsx")).toBeNull();
  });
});

describe("FilesPanel browse location", () => {
  const CONFINED = {
    unconfined: false,
    roots: [{ path: "/home/user/proj", access: "write", origin: "cwd" }],
  };
  const UNCONFINED = {
    unconfined: true,
    roots: [{ path: "/home/user/proj", access: "write", origin: "cwd" }],
  };

  // TRIUNE-FULL-AUDIT-acd381c0796f61
  it.skip("stays a plain label when the session has nowhere else to go", () => {
    // A confined agent with no declared grants can only ever see its
    // workspace, so the navigation affordance must not appear at all --
    // the panel looks exactly as it did before this control existed.
    renderPanel({
      conversationId: "conv_confined",
      files: [],
      workingDir: "/home/user/proj",
      reachable: CONFINED,
    });

    expect(screen.queryByTestId("browse-location-path")).toBeNull();
    expect(screen.getByText("proj")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Go to parent folder" })).toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-123503a1952ef5
  it.skip("shows the full path, clickable, when the session is unconfined", () => {
    renderPanel({
      conversationId: "conv_unconfined",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED,
    });

    // The whole path, not just the basename -- the point of the control is to
    // tell you where you are before you decide to go elsewhere.
    const trigger = screen.getByTestId("browse-location-path");
    expect(trigger).toHaveTextContent("/home/user/proj");
    expect(trigger).toHaveClass("cursor-pointer", "hover:bg-muted");
    expect(trigger).not.toHaveClass("hover:bg-accent");
  });

  // TRIUNE-FULL-AUDIT-c14b8176e9deb4
  it.skip("navigates up one level with an icon-sm back button", () => {
    renderPanel({
      conversationId: "conv_parent_folder",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED,
    });

    const back = screen.getByRole("button", { name: "Go to parent folder" });
    expect(back).toHaveAttribute("data-size", "icon-sm");
    fireEvent.click(back);

    expect(useAllFilesMock).toHaveBeenLastCalledWith(
      "conv_parent_folder",
      expect.anything(),
      "/home/user",
    );
  });

  // TRIUNE-FULL-AUDIT-fb46ac750ccd7a
  it.skip("opens a file at an absolute browse location by its absolute path", () => {
    // Regression: after navigating OUTSIDE the workspace (e.g. /etc), the tree
    // lists files by bare name relative to that location. Opening one must
    // hand the viewer the file's ABSOLUTE path (/etc/hosts) -- otherwise the
    // viewer looks the bare name up under the workspace root and 404s.
    const onFileSelect = vi.fn();
    renderPanel({
      conversationId: "conv_open_abs",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED,
      onFileSelect,
    });

    // Re-rooting to /etc swaps the listing for one whose file is bare-named.
    useAllFilesMock.mockImplementation((_id: unknown, _opts: unknown, location?: string) =>
      location === "/etc" ? allFilesResult([file("hosts")]) : allFilesResult([]),
    );
    fireEvent.click(screen.getByTestId("browse-location-path"));
    fireEvent.click(screen.getByTestId("stub-picker-navigate"));
    fireEvent.click(screen.getByTestId("stub-picker-confirm"));

    fireEvent.click(screen.getByText("hosts"));

    expect(onFileSelect).toHaveBeenCalledWith("/etc/hosts");
  });

  // TRIUNE-FULL-AUDIT-bb2e811d4d5c01
  it.skip("re-roots both the tree and search when a directory is picked", () => {
    // The bug this feature fixes is a tree showing one directory while search
    // reports on another, so both queries must move together.
    renderPanel({
      conversationId: "conv_reroot",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED,
    });

    fireEvent.click(screen.getByTestId("browse-location-path"));
    fireEvent.click(screen.getByTestId("stub-picker-navigate"));
    expect(useAllFilesMock).not.toHaveBeenLastCalledWith("conv_reroot", expect.anything(), "/etc");
    fireEvent.click(screen.getByTestId("stub-picker-confirm"));

    expect(useAllFilesMock).toHaveBeenLastCalledWith("conv_reroot", expect.anything(), "/etc");
    expect(useSearchMock).toHaveBeenLastCalledWith(
      "conv_reroot",
      "",
      "",
      "",
      expect.anything(),
      "/etc",
    );

    const reset = screen.getByRole("button", { name: "Back to working folder" });
    expect(reset.compareDocumentPosition(screen.getByTestId("browse-location-path"))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    fireEvent.click(reset);
    expect(useAllFilesMock).toHaveBeenLastCalledWith("conv_reroot", expect.anything(), "");
    expect(screen.queryByRole("button", { name: "Back to working folder" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-fac4b8a02c72a9
  it.skip("restores the browsed location across unmount/remount (file-viewer round trip)", () => {
    // Opening a file swaps the panel for the FileViewer, unmounting it.
    // Closing the viewer must land back in the directory the file was opened
    // from, not snap to the workspace root.
    const first = renderPanel({
      conversationId: "conv_viewer_roundtrip",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED,
    });
    fireEvent.click(screen.getByTestId("browse-location-path"));
    fireEvent.click(screen.getByTestId("stub-picker-navigate"));
    fireEvent.click(screen.getByTestId("stub-picker-confirm"));
    expect(useAllFilesMock).toHaveBeenLastCalledWith(
      "conv_viewer_roundtrip",
      expect.anything(),
      "/etc",
    );

    first.unmount();
    renderPanel({
      conversationId: "conv_viewer_roundtrip",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED,
    });

    expect(useAllFilesMock).toHaveBeenLastCalledWith(
      "conv_viewer_roundtrip",
      expect.anything(),
      "/etc",
    );
  });

  // TRIUNE-FULL-AUDIT-89658f1070eb98
  it.skip("keeps a remembered location scoped to its own conversation", () => {
    // The cache must not leak one session's directory into another: a
    // different conversation opens at ITS root, exactly as before.
    const first = renderPanel({
      conversationId: "conv_loc_owner",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED,
    });
    fireEvent.click(screen.getByTestId("browse-location-path"));
    fireEvent.click(screen.getByTestId("stub-picker-navigate"));
    fireEvent.click(screen.getByTestId("stub-picker-confirm"));
    first.unmount();

    renderPanel({
      conversationId: "conv_loc_other",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED,
    });

    expect(useAllFilesMock).toHaveBeenLastCalledWith("conv_loc_other", expect.anything(), "");
  });

  // TRIUNE-FULL-AUDIT-e0c93218d063e2
  it.skip("surfaces a refused location instead of an empty tree", () => {
    // An empty tree reads as "this directory is empty", which is a different
    // fact from "you may not look here".
    const err = new PathUnreachableError("Path '/etc' is outside this session's reach", [
      "/home/user/proj",
    ]);
    useAllFilesMock.mockReturnValue({
      data: undefined,
      error: err,
      isError: true,
      isLoading: false,
    } as unknown as ReturnType<typeof useWorkspaceAllFiles>);
    useComparisonChangesMock.mockReturnValue(changedFilesResult([]));
    useDirectoryMock.mockReturnValue(directoryResult());
    useEnvironmentMock.mockReturnValue(environmentResult("/home/user/proj", CONFINED));
    useSearchMock.mockReturnValue(searchResult(undefined, false));

    render(
      <MemoryRouter initialEntries={["/c/conv_refused"]}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <FilesPanel
                sort="recent"
                onSortChange={vi.fn()}
                flatView={false}
                onFileSelect={vi.fn()}
                showHidden={false}
                onShowHiddenChange={vi.fn()}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    // Confined sessions render the plain label, so the message rides with the
    // panel rather than the (absent) location bar.
    expect(screen.getByText(/outside this session's reach/)).toBeInTheDocument();
  });
});

describe("FilesPanel browse permission", () => {
  const UNCONFINED_REACH = {
    unconfined: true,
    roots: [{ path: "/home/user/proj", access: "write", origin: "cwd" }],
  };

  afterEach(() => {
    // Restore the suite default (owner) — `vi.clearAllMocks` clears calls but
    // keeps an implementation set via mockReturnValue, which would leak.
    vi.mocked(useSession).mockReturnValue({
      session: { hostId: "host_test" },
    } as unknown as ReturnType<typeof useSession>);
  });

  it("hides the control from a collaborator who is not the session owner", () => {
    // `reachable` describes what the ENVIRONMENT can reach and is identical
    // for every viewer, so it cannot decide this on its own. Everything past
    // the workspace is the owner's own machine: a collaborator's browse is
    // refused 403, and the picker itself reads the owner-scoped host
    // filesystem endpoint — so the control would open onto an error.
    vi.mocked(useSession).mockReturnValue({
      session: { hostId: "host_test", permissionLevel: 2 },
    } as unknown as ReturnType<typeof useSession>);

    renderPanel({
      conversationId: "conv_collaborator",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED_REACH,
    });

    expect(screen.queryByTestId("browse-location-path")).toBeNull();
    // Still the plain label — the collaborator keeps the workspace view.
    expect(screen.getByText("proj")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-735867fdb5e595
  it.skip("keeps the control for the session owner", () => {
    vi.mocked(useSession).mockReturnValue({
      session: { hostId: "host_test", permissionLevel: 4 },
    } as unknown as ReturnType<typeof useSession>);

    renderPanel({
      conversationId: "conv_owner",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED_REACH,
    });

    expect(screen.getByTestId("browse-location-path")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-e27b354fc75419
  it.skip("keeps the control when the level is unknown (single-user)", () => {
    // A single-user local server reports no level at all. Treating that as
    // "not the owner" would remove browsing from the ONLY user.
    vi.mocked(useSession).mockReturnValue({
      session: { hostId: "host_test", permissionLevel: null },
    } as unknown as ReturnType<typeof useSession>);

    renderPanel({
      conversationId: "conv_single_user",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED_REACH,
    });

    expect(screen.getByTestId("browse-location-path")).toBeInTheDocument();
  });
});

describe("FilesPanel header copy path", () => {
  const UNCONFINED_REACH = {
    unconfined: true,
    roots: [{ path: "/home/user/proj", access: "write", origin: "cwd" }],
  };

  // TRIUNE-FULL-AUDIT-7b2480343d3d89
  it.skip("copies the working folder's absolute path from the header", () => {
    renderPanel({
      conversationId: "conv_copy_header",
      files: [],
      workingDir: "/home/user/proj",
    });

    openFileMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy folder path" }));

    // The header copies the ABSOLUTE path -- pasting a basename would be
    // useless, and the header is the one place the full path is on screen.
    expect(copyTextMock).toHaveBeenCalledWith("/home/user/proj");
  });

  // TRIUNE-FULL-AUDIT-85f5ec7ea9453b
  it.skip("refreshes the current tree from the header", async () => {
    renderPanel({
      conversationId: "conv_refresh_files",
      files: [dir("src")],
      workingDir: "/home/user/proj",
    });

    const refresh = screen.getByRole("button", { name: "Refresh" });
    const collapse = screen.getByRole("button", { name: "Collapse all" });
    expect(
      collapse.compareDocumentPosition(refresh) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(collapse.querySelector(".lucide-copy-minus")).not.toBeNull();

    fireEvent.click(refresh);

    await waitFor(() => expect(allFilesRefetchMock).toHaveBeenCalledTimes(1));
    expect(gitChangesRefetchMock).toHaveBeenCalledTimes(1);
    expect(useDirectoriesMock).toHaveBeenLastCalledWith(
      "conv_refresh_files",
      expect.any(Array),
      "",
      { enabled: true },
    );
  });

  // TRIUNE-FULL-AUDIT-9d95802db8fa64
  it.skip("copies the browsed directory after navigating away from the workspace", () => {
    // The header tracks wherever the panel is pointed, so the copy must
    // follow it rather than pinning to the session's workspace.
    renderPanel({
      conversationId: "conv_copy_browsed",
      files: [],
      workingDir: "/home/user/proj",
      reachable: UNCONFINED_REACH,
    });

    fireEvent.click(screen.getByTestId("browse-location-path"));
    fireEvent.click(screen.getByTestId("stub-picker-navigate"));
    fireEvent.click(screen.getByTestId("stub-picker-confirm"));

    openFileMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy folder path" }));

    expect(copyTextMock).toHaveBeenCalledWith("/etc");
  });
});

describe("FilesPanel double-click navigation", () => {
  // TRIUNE-FULL-AUDIT-5f1854d62ffd8b
  it.skip("re-roots from a double-clicked folder and asks the server relatively", () => {
    // The wire form is the point. A subfolder of the workspace must be
    // requested relative, because the server authorizes an absolute location
    // at OWNER level -- sending "/home/user/proj/src" would 403 every
    // collaborator browsing a folder they can already list.
    renderPanel({
      conversationId: "conv_dblclick",
      flatView: false,
      files: [file("src/App.tsx")],
      workingDir: "/home/user/proj",
    });

    useAllFilesMock.mockClear();
    fireEvent.doubleClick(screen.getByRole("button", { name: "src/" }));

    expect(useAllFilesMock).toHaveBeenCalledWith("conv_dblclick", { enabled: true }, "src");
    // The header still names the absolute directory the user is standing in.
    expect(screen.getByText("src")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-72da8375149353
  it.skip("re-attaches the browsed folder when opening a file the tree named", () => {
    // Tree paths are relative to where the tree is rooted, but the viewer
    // resolves against the workspace root -- so after navigating into a
    // folder, handing it the bare name would open the wrong file (or none).
    const onFileSelect = vi.fn();
    renderPanel({
      conversationId: "conv_open_after_nav",
      flatView: false,
      files: [file("src/App.tsx")],
      workingDir: "/home/user/proj",
      onFileSelect,
    });

    // Re-rooting swaps the listing for one relative to the NEW root, which is
    // why the bare name reaches the panel in the first place.
    useAllFilesMock.mockImplementation((_id: unknown, _opts: unknown, location?: string) =>
      location === "src"
        ? allFilesResult([file("App.tsx")])
        : allFilesResult([file("src/App.tsx")]),
    );

    fireEvent.doubleClick(screen.getByRole("button", { name: "src/" }));
    fireEvent.click(screen.getByText("App.tsx"));

    expect(onFileSelect).toHaveBeenCalledWith("src/App.tsx");
  });
});

describe("independent view instances", () => {
  // TRIUNE-FULL-AUDIT-0621793e310779
  it.skip("retains separate folders, filters, selection and comparison on one workspace", () => {
    useAllFilesMock.mockReturnValue(allFilesResult([dir("src"), file("a.ts"), file("b.ts")]));
    useEnvironmentMock.mockReturnValue(environmentResult("/repo"));
    useSearchMock.mockReturnValue(searchResult());
    const workspace: WorkbenchWorkspace = {
      id: "two-explorers",
      root: "/repo",
      host_id: "host",
      target_kind: "host",
      capabilities: ["files"],
      permission_level: 4,
    };
    const panels = () => (
      <>
        {["left", "right"].map((viewId) => (
          <div key={viewId} data-testid={viewId}>
            <FilesPanel
              viewId={viewId}
              conversationId="chat"
              flatView={false}
              showHidden={false}
              onShowHiddenChange={vi.fn()}
              sort="alpha"
              onSortChange={vi.fn()}
              onFileSelect={vi.fn()}
            />
          </div>
        ))}
      </>
    );
    const mounted = render(panels(), workspace);
    const left = within(screen.getByTestId("left"));
    const right = within(screen.getByTestId("right"));
    fireEvent.click(left.getByRole("button", { name: /^a\.ts$/ }), { ctrlKey: true });
    expect(
      left.getByRole("button", { name: /^a\.ts$/ }).closest("[role=treeitem]"),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      right.getByRole("button", { name: /^a\.ts$/ }).closest("[role=treeitem]"),
    ).toHaveAttribute("aria-selected", "false");
    fireEvent.change(left.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "needle" },
    });
    expect(right.getByRole("searchbox", { name: "Search all files" })).toHaveValue("");
    fireEvent.change(left.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "" },
    });
    fireEvent.doubleClick(left.getByRole("button", { name: "src/" }));
    expect(readPanelFolder(panelFolderKey(workspace.id, "left"))).toBe("/repo/src");
    expect(readPanelFolder(panelFolderKey(workspace.id, "right"))).toBeNull();
    act(() =>
      setWorkspaceComparison(
        { workspaceId: workspace.id, viewId: "left", view: "files" },
        { source: "range", base: "v1", target: "v2" },
      ),
    );
    expect(
      getWorkspaceComparison({ workspaceId: workspace.id, viewId: "right", view: "files" }),
    ).toBe(DEFAULT_WORKSPACE_COMPARISON);
    fireEvent.change(right.getByRole("searchbox", { name: "Search all files" }), {
      target: { value: "retained" },
    });
    mounted.unmount();
    render(panels(), workspace);
    expect(
      within(screen.getByTestId("right")).getByRole("searchbox", { name: "Search all files" }),
    ).toHaveValue("retained");
    expect(readPanelFolder(panelFolderKey(workspace.id, "left"))).toBe("/repo/src");
  });
});

// TRIUNE-FULL-AUDIT-8a741c327f89cb
it.skip("merges supplied location controls into the existing Files toolbar", () => {
  useAllFilesMock.mockReturnValue(allFilesResult([file("file.ts")]));
  useEnvironmentMock.mockReturnValue(environmentResult("/repo"));
  useSearchMock.mockReturnValue(searchResult());
  const mounted = render(
    <FilesPanel
      conversationId="merged-header"
      flatView={false}
      showHidden={false}
      onShowHiddenChange={vi.fn()}
      sort="alpha"
      onSortChange={vi.fn()}
      onFileSelect={vi.fn()}
      locationControls={<button type="button">Machine and folder</button>}
    />,
  );
  expect(
    screen.getByRole("button", { name: "Machine and folder" }).closest(".workspace-control-header"),
  ).toBe(
    screen.getByRole("button", { name: "More file actions" }).closest(".workspace-control-header"),
  );
  expect(mounted.container.querySelectorAll(".workspace-control-header")).toHaveLength(2);
});

describe("embedded Explorer search", () => {
  const props = {
    conversationId: "embedded-explorer",
    flatView: false,
    showHidden: false,
    onShowHiddenChange: vi.fn(),
    sort: "alpha" as const,
    onSortChange: vi.fn(),
    onFileSelect: vi.fn(),
  };

  beforeEach(() => {
    useAllFilesMock.mockReturnValue(allFilesResult([]));
    useDirectoryMock.mockReturnValue(directoryResult());
    useEnvironmentMock.mockReturnValue(environmentResult("/repo"));
    useSearchMock.mockReturnValue(searchResult());
  });

  // TRIUNE-FULL-AUDIT-33cc2233b254bd
  it.skip("keeps filename Clear and grouped Changes available without Content", () => {
    useComparisonChangesMock.mockReturnValue(
      changedFilesResult([changedFile("src/current.ts"), changedFile("README.md")]),
    );
    render(<FilesPanel {...props} viewId="filename-only" flatView onChangesOnlyChange={vi.fn()} />);
    expect(screen.queryByRole("group", { name: "Search mode" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("embedded-search")).not.toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "Search changed files" });
    expect(search).toHaveAttribute("placeholder", "Find files");
    expect(screen.getByRole("button", { name: "src/" })).toBeVisible();
    expect(screen.getByText("README.md")).toBeVisible();
    fireEvent.change(search, { target: { value: "nonmatching" } });
    expect(screen.queryByRole("button", { name: "src/" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(search).toHaveValue("");
    expect(search).toHaveFocus();
    expect(screen.getByRole("button", { name: "src/" })).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-8b6711ee8c9588
  it.skip("keeps ordinary callers on filename search and shares one search field across modes per view", () => {
    render(
      <>
        <FilesPanel {...props} viewId="ordinary" />
        <div data-testid="left-explorer">
          <FilesPanel {...props} viewId="embedded-left" showContentSearch />
        </div>
        <div data-testid="right-explorer">
          <FilesPanel {...props} viewId="embedded-right" showContentSearch />
        </div>
      </>,
    );
    expect(screen.getAllByRole("group", { name: "Search mode" })).toHaveLength(2);
    const left = within(screen.getByTestId("left-explorer"));
    const right = within(screen.getByTestId("right-explorer"));
    const filename = left.getByRole("searchbox", { name: "Search all files" });
    fireEvent.change(filename, { target: { value: "kept" } });
    fireEvent.click(left.getByRole("button", { name: "Search file contents" }));
    expect(left.getByRole("button", { name: "Search file contents" })).toHaveFocus();
    expect(right.getByRole("button", { name: "Find files by name" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(left.getByRole("searchbox", { name: "Search file contents" })).toBe(filename);
    expect(filename).toHaveValue("kept");
    fireEvent.change(filename, {
      target: { value: "edited in content" },
    });
    fireEvent.click(left.getByRole("button", { name: "Open content result" }));
    expect(props.onFileSelect).toHaveBeenCalledWith("docs/current.ts", { line: 42 });
    fireEvent.click(left.getByRole("button", { name: "Find files by name" }));
    expect(left.getByTestId("embedded-search")).toHaveAttribute("data-active", "false");
    expect(left.getByTestId("embedded-search")).not.toBeVisible();
    expect(filename).toHaveValue("edited in content");
    fireEvent.click(left.getByRole("button", { name: "Clear search" }));
    expect(filename).toHaveValue("");
    expect(filename).toHaveFocus();
    fireEvent.click(left.getByRole("button", { name: "Search file contents" }));
    expect(left.getByRole("searchbox", { name: "Search file contents" })).toHaveValue("");
  });

  it("uses the selected Explorer folder and shared filters for content search", async () => {
    const viewId = "embedded-scope";
    setPanelFolder(panelFolderKey(props.conversationId, viewId)!, "/repo/docs");
    let available = true;
    const renamed = {
      ...changedFile("/repo/docs//./current.ts"),
      previous_path: "docs/old.ts",
    };
    useComparisonChangesMock.mockImplementation((_id, options) =>
      options?.path === "docs"
        ? changedFilesResult(
            [
              renamed,
              changedFile("docs/removed.ts", "deleted"),
              { ...changedFile("docs/sub"), type: "directory" },
              changedFile("/outside/docs/foreign.ts"),
              changedFile("docs/../foreign.ts"),
            ],
            { available, repositories: ["/repo/docs"] },
          )
        : changedFilesResult([changedFile("src/original.ts")], { repositories: ["/repo"] }),
    );
    const onChangesOnlyChange = vi.fn();
    const panel = (
      <FilesPanel
        {...props}
        viewId={viewId}
        flatView
        showContentSearch
        onChangesOnlyChange={onChangesOnlyChange}
      />
    );
    const mount = render(panel);
    const changesToggle = screen.getByRole("button", { name: "Show changes only" });
    expect(changesToggle).toHaveAttribute("aria-pressed", "true");
    expect(changesToggle).toHaveTextContent(/^$/);
    fireEvent.click(changesToggle);
    expect(onChangesOnlyChange).toHaveBeenCalledWith(false);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search changed files" }), {
      target: { value: "nothing matches" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search file contents" }));
    const embedded = screen.getByTestId("embedded-search");
    expect(embedded).toHaveAttribute("data-scope", "docs");
    expect(embedded).toHaveAttribute("data-paths", JSON.stringify(["docs/current.ts"]));
    expect(JSON.parse(embedded.getAttribute("data-input")!)).toMatchObject({
      query: "nothing matches",
    });
    const key = embedded.getAttribute("data-comparison");
    fireEvent.click(screen.getByRole("button", { name: "Find files by name" }));
    expect(embedded).toHaveAttribute("data-comparison", key);
    fireEvent.click(screen.getByRole("button", { name: "Search file contents" }));
    expect(embedded).toHaveAttribute("data-comparison", key);
    available = false;
    mount.rerender(
      <FilesPanel
        {...props}
        viewId={viewId}
        flatView
        showContentSearch
        onChangesOnlyChange={onChangesOnlyChange}
      />,
    );
    expect(embedded).toHaveAttribute("data-paths", "null");
  });

  // TRIUNE-FULL-AUDIT-f6c0462ab51cac
  it.skip("keys the captured scope to the resolved comparison and accepts an authoritative empty list", () => {
    const viewId = "embedded-captured";
    setWorkspaceComparison(
      { conversationId: props.conversationId, view: "changes", viewId },
      { source: "last-turn", base: "", target: "", sourceChatId: props.conversationId },
    );
    let turn = "turn-one";
    useComparisonChangesMock.mockImplementation(() =>
      changedFilesResult([], { coverage: "observed_tools", turn_id: turn }),
    );
    const panel = () => <FilesPanel {...props} viewId={viewId} flatView showContentSearch />;
    const mount = render(panel());
    fireEvent.click(screen.getByRole("button", { name: "Search file contents" }));
    const embedded = screen.getByTestId("embedded-search");
    expect(embedded).toHaveAttribute("data-paths", "[]");
    const first = embedded.getAttribute("data-comparison");
    expect(first).toContain("turn-one");
    turn = "turn-two";
    mount.rerender(panel());
    expect(embedded.getAttribute("data-comparison")).toContain("turn-two");
    expect(embedded.getAttribute("data-comparison")).not.toBe(first);
  });
});
