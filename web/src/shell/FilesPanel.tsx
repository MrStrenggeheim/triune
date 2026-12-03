import { useExplorerNotice } from "./useExplorerNotice";
import { HeaderActionButton, HeaderDisclosureButton } from "@/components/HeaderActionButton";
import { CloseButton } from "@/components/CloseButton";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
// Modified for Triune.
import type { ReactNode, RefObject } from "react";
import {
  ResourceViewIdContext,
  subscribePanelFolder,
  readPanelFolder,
  setPanelFolder,
  panelFolderKey,
  useResourceViewId,
  useResourceViewState,
} from "@/lib/panelFolder";
import {
  EyeIcon,
  EyeOffIcon,
  FilterIcon,
  FileMinus2Icon,
  SearchIcon,
  XIcon,
  ArrowDownAZIcon,
  FileClockIcon,
  ArrowDownWideNarrowIcon,
  FileTypeIcon,
  FileDiffIcon,
  FolderTreeIcon,
  SquareTextIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useParams } from "@/lib/routing";
import { useSession } from "@/hooks/useSession";
import { isOwnerLevel } from "@/lib/permissionsApi";
import { useSessionHostOnline, useSessionRunnerOnline } from "@/hooks/RunnerHealthProvider";
import { useChatStore } from "@/store/chatStore";
import {
  PathUnreachableError,
  joinBrowseLocation,
  relativizeToWorkspace,
  useWorkspaceAllFiles,
  useWorkspaceAsleep,
  useWorkspaceEnvironment,
  useWorkspaceFileSearch,
} from "@/hooks/useWorkspaceChangedFiles";
import {
  useWorkspaceComparisonChanges,
  type WorkspaceComparisonResult,
} from "@/hooks/useWorkspaceComparisons";
import {
  DEFAULT_WORKSPACE_COMPARISON,
  isAgentComparison,
  isRevisionComparison,
  getWorkspaceComparison,
  setWorkspaceComparison,
  useWorkspaceComparison,
  type WorkspaceComparison,
  type WorkspaceComparisonScope,
  type WorkspaceComparisonView,
} from "@/lib/workspaceComparison";
import { TooltipButton } from "@/components/ui/tooltip";
import { useWorkbenchWorkspace, queryIdentity } from "@/lib/workbenchWorkspace";
import { cn } from "@/lib/utils";
import { BrowseLocationBar } from "./BrowseLocationBar";
import { DiffComparisonControls } from "./DiffComparisonControls";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from "@/components/ui/dropdown-menu";
import { type ChangedSort, FlatFileList } from "./FlatFileList";
import { FolderTree } from "./FolderTree";
import { RunnerAsleepHint } from "./RunnerAsleepHint";
import { useScrollRestore } from "./useScrollRestore";
import { ExplorerActionsProvider, ExplorerToolbar } from "./ExplorerActions";
import { setExplorerGitScope } from "@/lib/explorerGitScope";
import {
  ContentSearchPanel,
  SearchMatchButtons,
  type MatchOptions,
  type ExplorerSearchActions,
  type ExplorerSearchField,
} from "./ContentSearchPanel";
import type { ExplorerContentSearchRequest, OpenFileOptions } from "./FileViewerContext";

export { readBrowseLocation } from "@/lib/panelFolder";

interface FilesPanelProps {
  contentSearchRequest?: ExplorerContentSearchRequest;
  revealRequest?: { path: string; token: string };
  viewId?: string;
  active?: boolean;
  hideLocation?: boolean;
  locationControls?: ReactNode;
  conversationId?: string;
  workspaceId?: string;
  /** Comparison selection owned by this Explorer surface. */
  view?: WorkspaceComparisonView;
  onFileSelect: (path: string, options?: OpenFileOptions) => void;
  showContentSearch?: boolean;
  /**
   * Which scope this panel renders: false = full folder tree, true =
   * changed-files-only flat list. Fixed by the caller (the Files vs Changes
   * rail tab / mobile drawer) rather than switched inside the panel.
   */
  flatView: boolean;
  onChangesOnlyChange?: (changesOnly: boolean) => void;
  /**
   * Whether hidden files (dot-prefixed paths) are visible. Lifted to
   * the parent so the state survives inline→drawer transitions.
   */
  showHidden: boolean;
  onShowHiddenChange: (showHidden: boolean) => void;
  /**
   * Lifted changed-files sort order. Lifted to AppShell so it survives
   * inline→drawer transitions and stays in sync with the FileViewer's
   * prev/next navigation order.
   */
  sort: ChangedSort;
  onSortChange: (sort: ChangedSort) => void;
  /**
   * When provided, the panel renders an X close button in the header and
   * fills its parent's height — dropping the rounded card chrome so it can
   * serve as the entire content of a full-screen drawer.
   */
  onClose?: () => void;
  /**
   * Frameless mode: drops the rounded card chrome and fills the parent
   * container's height (like the `onClose` drawer) — but without a close
   * button. Used by the inline right panel where the panel is embedded in a
   * split layout rather than a drawer.
   */
  frameless?: boolean;
}

const explorerHeader =
  "explorer-control-header workspace-control-header flex items-center px-2 pointer-coarse:min-h-11!";

const SORT_OPTIONS: { value: ChangedSort; label: string; Icon: typeof ArrowDownAZIcon }[] = [
  { value: "alpha", label: "Filename", Icon: ArrowDownAZIcon },
  { value: "recent", label: "Last edited", Icon: FileClockIcon },
  { value: "size", label: "Size", Icon: ArrowDownWideNarrowIcon },
  { value: "type", label: "Type", Icon: FileTypeIcon },
];

function isWithinFolder(path: string, folder: string): boolean {
  return !folder || path === folder || path.startsWith(`${folder.replace(/\/$/, "")}/`);
}

function comparisonSearchPaths(
  result: WorkspaceComparisonResult,
  workspaceRoot: string | null,
): string[] | null {
  const paths = new Set<string>();
  for (const file of result.data) {
    // Both comparison APIs name a rename by its destination in `path`.
    if (file.status === "deleted" || file.type === "directory") continue;
    if (!workspaceRoot && file.path.startsWith("/")) return null;
    const relative = relativizeToWorkspace(file.path, workspaceRoot);
    if (relative.startsWith("/")) continue;
    const parts = relative.split("/");
    if (parts.includes("..") || relative.includes("\0")) continue;
    const path = parts.filter((part) => part && part !== ".").join("/");
    if (path) paths.add(path);
  }
  return [...paths].sort();
}

function EmbeddedExplorerSearch({
  comparison,
  comparisonScope,
  comparisonQuery,
  locationParam,
  workspaceRoot,
  conversationId,
  flatView,
  active,
  sharedField,
  inputRef,
  onFileSelect,
}: {
  comparison: WorkspaceComparison;
  comparisonScope: WorkspaceComparisonScope & { agentEnabled?: boolean };
  comparisonQuery: ReturnType<typeof useWorkspaceComparisonChanges>;
  locationParam: string;
  workspaceRoot: string | null;
  conversationId?: string;
  flatView: boolean;
  active: boolean;
  sharedField: ExplorerSearchField;
  inputRef: RefObject<HTMLInputElement | null>;
  onFileSelect: FilesPanelProps["onFileSelect"];
}) {
  const resourceIdentity = queryIdentity(comparisonScope.workspaceId, conversationId);
  const searchComparisonData = comparisonQuery.data as
    (WorkspaceComparisonResult & { has_more?: boolean; turn_id?: string | null }) | undefined;
  const changedPaths = useMemo(() => {
    if (!flatView) return undefined;
    if (
      locationParam.startsWith("/") ||
      comparisonQuery.isPlaceholderData ||
      comparisonQuery.isError ||
      !searchComparisonData?.available ||
      searchComparisonData.coverage === "unavailable" ||
      searchComparisonData.has_more ||
      // The captured changes endpoint can stop at its 10,000-row cap.
      (isAgentComparison(comparison) && searchComparisonData.data.length >= 10_000)
    )
      return null;
    return comparisonSearchPaths(searchComparisonData, workspaceRoot);
  }, [
    flatView,
    locationParam,
    comparisonQuery.isPlaceholderData,
    comparisonQuery.isError,
    searchComparisonData,
    comparison,
    workspaceRoot,
  ]);
  const comparisonKey = flatView
    ? JSON.stringify([
        resourceIdentity,
        comparisonScope.view,
        locationParam,
        comparison.source,
        comparison.base,
        comparison.target,
        comparison.sourceChatId,
        searchComparisonData?.turn_id ?? comparison.turnId,
        searchComparisonData?.repositories ? [...searchComparisonData.repositories].sort() : [],
      ])
    : undefined;
  return (
    <ContentSearchPanel
      viewId={comparisonScope.viewId}
      conversationId={conversationId ?? ""}
      scope={locationParam}
      onFileSelect={onFileSelect}
      inputRef={inputRef}
      embedded={{ sharedField, active, changedPaths, comparisonKey }}
    />
  );
}

// ---------------------------------------------------------------------------
// SearchFilterInput — labeled glob input for "files to include" / "exclude"
// ---------------------------------------------------------------------------

function SearchFilterInput({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="font-medium text-[10px] text-muted-foreground uppercase tracking-wide">
        {label}
      </span>
      <Input
        aria-label={label}
        className="h-7 font-mono max-md:h-11 pointer-coarse:h-11"
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        type="text"
        value={value}
      />
    </label>
  );
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

/**
 * Browse location per conversation, surviving unmount/remount within a JS
 * session. Opening a file swaps this panel for the FileViewer (see
 * WorkspacePanel's content slot), which unmounts it — with plain state,
 * closing the viewer snapped the tree back to the workspace root instead of
 * the directory the file was opened from. Same pattern as FolderTree's
 * expandedPathsCache. Keyed by conversation, so a session switch still lands
 * on that session's own last location (or its root), never another's.
 */
const ROOT_DIRECTORIES = [""];
const visitedDirectoriesCache = new Map<string, string[]>();
const directoryListeners = new Set<() => void>();

function subscribeDirectories(onChange: () => void) {
  directoryListeners.add(onChange);
  return () => directoryListeners.delete(onChange);
}

/**
 * Right-side Files card. Always visible on desktop.
 *
 * - Flat view: changed files only (registry-backed, any depth).
 * - Tree view: all on-disk files in the workspace root, expandable folders.
 *
 * Uploaded/attached files are rendered inline in the message thread and are
 * intentionally not listed here.
 */
export function FilesPanel(props: FilesPanelProps) {
  const viewId = useResourceViewId(props.viewId);
  return (
    <ResourceViewIdContext.Provider value={viewId}>
      <FilesPanelContent {...props} viewId={viewId} />
    </ResourceViewIdContext.Provider>
  );
}

function FilesPanelContent({
  contentSearchRequest,
  revealRequest,
  conversationId: sessionId,
  workspaceId: explicitWorkspaceId,
  viewId: explicitViewId,
  hideLocation = false,
  locationControls,
  active = true,
  view: requestedView,
  onFileSelect,
  showContentSearch = false,
  flatView,
  onChangesOnlyChange,
  showHidden,
  onShowHiddenChange,
  sort: changedSort,
  onSortChange,
  onClose,
  frameless,
}: FilesPanelProps) {
  const { conversationId: routeId } = useParams<{ conversationId: string }>();
  const workspace = useWorkbenchWorkspace();
  const viewId = useResourceViewId(explicitViewId);
  const workspaceId = explicitWorkspaceId ?? workspace?.id;
  const conversationId = sessionId ?? (viewId ? undefined : routeId);
  const browseOwner = panelFolderKey(workspaceId ?? conversationId, viewId);
  const sourceChatId = workspace ? (workspace.chatSessionId ?? undefined) : conversationId;
  const resourceIdentity = queryIdentity(workspaceId, conversationId);
  const [searchMode, setSearchMode] = useResourceViewState<"filename" | "content">(
    browseOwner,
    viewId,
    "explorer-search-mode",
    "filename",
  );
  const contentMode = showContentSearch && searchMode === "content";
  const filenameActive = active && !contentMode;
  const panelRef = useRef<HTMLDivElement>(null);
  const focusMode = useRef(false);
  const contentFormId = useId();
  const [replaceSlot, setReplaceSlot] = useState<HTMLSpanElement | null>(null);
  const [formSlot, setFormSlot] = useState<HTMLDivElement | null>(null);
  const contentActions = useRef<ExplorerSearchActions | null>(null);
  const explorerInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!focusMode.current) return;
    focusMode.current = false;
    panelRef.current
      ?.querySelector<HTMLButtonElement>(`[data-explorer-search-mode="${searchMode}"]`)
      ?.focus();
  }, [searchMode]);
  // The runner went offline (e.g. its host restarted): `sessionStatus`
  // is "failed", set by `_on_runner_disconnect` server-side when the
  // runner's tunnel drops (and also client-side in chatStore when the
  // SSE stream itself dies). Either way the session can't be reached and
  // a message reconnects it. A brand-new session whose runner just hasn't
  // started is never "failed", so this distinguishes "asleep, send a
  // message to reconnect" from a fresh session that should show the
  // normal empty state — a real liveness signal, not an inference from
  // chat history.
  const runnerWentOffline = useChatStore(
    (s) => s.conversationId === conversationId && s.sessionStatus === "failed",
  );
  const sandboxAsleep = useWorkspaceAsleep(conversationId);
  // The runner is offline but the host still holds the workspace on disk,
  // so the server serves the panel by reading the workspace over the host
  // tunnel. Show a passive "served from host" badge — the panel keeps
  // working and no message/agent wake-up is triggered. Only when the host
  // is also down (or the session isn't host-bound) do the file queries
  // surface RunnerOfflineError and fall back to the reconnect hint.
  const runnerOnline = useSessionRunnerOnline(conversationId);
  const hostOnline = useSessionHostOnline(conversationId);
  const servedFromHost = !workspace && runnerOnline === false && hostOnline === true;
  const [changedSearch, setChangedSearch] = useResourceViewState(
    browseOwner,
    viewId,
    "changedSearch",
    "",
  );
  const [treeSearch, setTreeSearch] = useResourceViewState(browseOwner, viewId, "treeSearch", "");
  const lastSearchRequest = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (
      !active ||
      !showContentSearch ||
      !contentSearchRequest ||
      lastSearchRequest.current === contentSearchRequest.token
    )
      return;
    if (!contentMode) {
      setSearchMode("content");
      return;
    }
    lastSearchRequest.current = contentSearchRequest.token;
    if (contentSearchRequest.query !== undefined) setTreeSearch(contentSearchRequest.query);
    const focus = contentSearchRequest.autoFocus !== false;
    if (contentSearchRequest.replace) contentActions.current?.openReplace(focus);
    else if (focus) explorerInput.current?.focus();
  }, [active, showContentSearch, contentSearchRequest, contentMode, setSearchMode, setTreeSearch]);
  const [debouncedTreeSearch, setDebouncedTreeSearch] = useState("");
  // "files to include" / "files to exclude" glob filters (VSCode-style),
  // revealed by the filters toggle in the Explore search bar.
  const [treeInclude, setTreeInclude] = useResourceViewState(
    browseOwner,
    viewId,
    "treeInclude",
    "",
  );
  const [debouncedTreeInclude, setDebouncedTreeInclude] = useState("");
  const [treeExclude, setTreeExclude] = useResourceViewState(
    browseOwner,
    viewId,
    "treeExclude",
    "",
  );
  const [match, setMatch] = useResourceViewState<MatchOptions>(
    browseOwner,
    viewId,
    "explorer-match",
    { caseSensitive: false, wholeWord: false, regex: false },
  );
  const [useIgnore, setUseIgnore] = useResourceViewState(
    browseOwner,
    viewId,
    "explorer-respect-ignore",
    true,
  );
  const usesChangedQuery = flatView && !showContentSearch;
  const query = usesChangedQuery ? changedSearch : treeSearch;
  const sharedInput = useMemo(
    () => ({ ...match, useIgnore, showHidden, query, include: treeInclude, exclude: treeExclude }),
    [match, useIgnore, showHidden, query, treeInclude, treeExclude],
  );
  const [debouncedTreeExclude, setDebouncedTreeExclude] = useState("");
  const [showSearchFilters, setShowSearchFilters] = useResourceViewState(
    browseOwner,
    viewId,
    "showSearchFilters",
    false,
  );
  const queryClient = useQueryClient();
  const refreshInFlight = useRef(false);
  const [refreshingFiles, setRefreshingFiles] = useState(false);
  // The drawer (onClose) adds an X close button to the header. Both the drawer
  // and the inline rail (frameless) fill their parent's height and drop the
  // rounded card chrome; only the standalone card caps content at max-h.
  const isDrawer = onClose !== undefined;
  const fillHeight = isDrawer || frameless === true;
  const view = requestedView ?? (flatView ? "changes" : "files");
  const { comparison, setComparison } = useWorkspaceComparison({
    workspaceId,
    conversationId: sourceChatId,
    view,
    viewId,
  });
  const envQuery = useWorkspaceEnvironment(conversationId, {
    enabled: active,
  });
  const workspaceRoot = envQuery.data?.root ?? null;
  // The picker browses the host's filesystem, the same source the new-session
  // workspace chip uses.
  const { session } = useSession(conversationId);
  const permissionLevel = workspace
    ? (workspace.permission_level ?? null)
    : (session?.permissionLevel ?? null);
  const hostId = workspace ? workspace.host_id : (session?.hostId ?? null);
  // Absolute path currently browsed. Null tracks the workspace root. Seeded
  // from the per-conversation cache so the location survives the panel
  // unmounting while a file is open in the viewer.
  const browseLocation = useSyncExternalStore(
    subscribePanelFolder,
    () => readPanelFolder(browseOwner),
    () => null,
  );
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [revealPath, setRevealPath] = useState<string | null>(null);
  const [revealToken, setRevealToken] = useState(0);
  const workingDir = browseLocation ?? workspaceRoot;
  // The wire form: "" means the workspace root (the historical relative
  // contract). A location INSIDE the workspace is sent relative to it, and
  // only a genuinely outside one is sent absolute. That distinction is not
  // cosmetic: the server gates absolute paths at owner level, so sending an
  // absolute path for a subfolder would 403 every collaborator browsing the
  // workspace they can already read.
  const locationParam = relativizeToWorkspace(browseLocation, workspaceRoot);
  // Retain discovered directories across Files/Changes mounts.
  // Refresh only these bounded scopes.
  const directoryKey = JSON.stringify([browseOwner, workspaceRoot, locationParam]);
  const directories = useSyncExternalStore(
    subscribeDirectories,
    () => visitedDirectoriesCache.get(directoryKey) ?? ROOT_DIRECTORIES,
    () => ROOT_DIRECTORIES,
  );
  const onDirectoriesChange = useCallback(
    (expanded: string[]) => {
      const previous = visitedDirectoriesCache.get(directoryKey) ?? ROOT_DIRECTORIES;
      const next = Array.from(new Set([...previous, ...expanded]))
        .sort()
        .slice(0, 128);
      if (next.length === previous.length && next.every((path, i) => path === previous[i])) return;
      visitedDirectoriesCache.set(directoryKey, next);
      for (const listener of directoryListeners) listener();
    },
    [directoryKey],
  );
  const gitDirectories = useMemo(
    () => directories.map((dir) => joinBrowseLocation(locationParam, dir)),
    [directories, locationParam],
  );
  useEffect(() => {
    setExplorerGitScope(
      { workspaceId, conversationId, viewId },
      { path: locationParam, directories: gitDirectories },
    );
  }, [workspaceId, conversationId, viewId, locationParam, gitDirectories]);
  const comparisonScope = {
    workspaceId,
    view,
    viewId,
    ...(workspace && !sourceChatId ? { agentEnabled: false } : {}),
  };
  const comparisonQuery = useWorkspaceComparisonChanges(conversationId, {
    ...comparisonScope,
    path: locationParam,
    directories: gitDirectories,
    enabled: active,
  });
  const changedFiles = useMemo(
    () =>
      (comparisonQuery.data?.data ?? [])
        .map((file) => ({ ...file, path: relativizeToWorkspace(file.path, workspaceRoot) }))
        .filter((file) => {
          if (!locationParam) return !file.path.startsWith("/");
          const scopedPath =
            locationParam.startsWith("/") && !file.path.startsWith("/") && workspaceRoot
              ? joinBrowseLocation(workspaceRoot, file.path)
              : file.path;
          return isWithinFolder(scopedPath, locationParam);
        }),
    [comparisonQuery.data, workspaceRoot, locationParam],
  );
  const changedQuery = {
    ...comparisonQuery,
    data:
      comparisonQuery.data === undefined
        ? undefined
        : { ...comparisonQuery.data, data: changedFiles },
  };

  const navigateTo = useCallback(
    (absolutePath: string) => {
      if (absolutePath === workingDir) return;
      // Revision hashes belong to the selected repository and cannot follow a new folder.
      for (const comparisonView of ["files", "changes"] as const) {
        const scope = { workspaceId, conversationId, viewId, view: comparisonView };
        if (isRevisionComparison(getWorkspaceComparison(scope)))
          setWorkspaceComparison(scope, DEFAULT_WORKSPACE_COMPARISON);
      }
      setBrowseError(null);
      const next = absolutePath === workspaceRoot ? null : absolutePath;
      if (browseOwner) setPanelFolder(browseOwner, next);
      window.dispatchEvent(
        new CustomEvent("omnigent:browse-location-changed", {
          detail: {
            conversationId,
            ...(workspaceId ? { workspaceId } : {}),
            ...(viewId ? { viewId } : {}),
            location: relativizeToWorkspace(next, workspaceRoot),
          },
        }),
      );
    },
    [workspaceRoot, workspaceId, conversationId, viewId, browseOwner, workingDir],
  );

  const navigateToChild = useCallback(
    (relativePath: string) => {
      if (!workingDir) return;
      navigateTo(`${workingDir.replace(/\/$/, "")}/${relativePath}`);
    },
    [workingDir, navigateTo],
  );

  /**
   * Open a file the TREE named. Tree paths are relative to the browsed
   * location, so the location is re-attached before handing the file to the
   * viewer. For an in-workspace location that yields a workspace-relative
   * path; for a location OUTSIDE the workspace it yields the file's absolute
   * path, which the viewer fetches host-absolutely (see `fetchFileContent`).
   * Without this a file opened while browsing an absolute location like
   * `/tmp` would be looked up by its bare name under the workspace root and
   * 404.
   */
  const openTreeFile = useCallback(
    (path: string) => {
      onFileSelect(joinBrowseLocation(locationParam, path));
    },
    [onFileSelect, locationParam],
  );

  const allFilesQuery = useWorkspaceAllFiles(
    conversationId,
    { enabled: !flatView && active },
    locationParam,
  );
  // A refused location must say so on the bar. Rendering an empty tree instead
  // would read as "this directory is empty", which is a different fact.
  const unreachable =
    allFilesQuery.error instanceof PathUnreachableError ? allFilesQuery.error : null;
  const locationError =
    browseError ??
    (unreachable
      ? unreachable.reachableRoots.length > 0
        ? `${unreachable.message}. Reachable: ${unreachable.reachableRoots.join(", ")}`
        : unreachable.message
      : null);

  useEffect(() => {
    if (showContentSearch || onChangesOnlyChange) return;
    if (!flatView) setChangedSearch("");
    if (flatView) {
      setTreeSearch("");
      setDebouncedTreeSearch("");
      setTreeInclude("");
      setDebouncedTreeInclude("");
      setTreeExclude("");
      setDebouncedTreeExclude("");
    }
  }, [
    flatView,
    onChangesOnlyChange,
    showContentSearch,
    setChangedSearch,
    setTreeSearch,
    setTreeInclude,
    setTreeExclude,
  ]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedTreeSearch(treeSearch);
      setDebouncedTreeInclude(treeInclude);
      setDebouncedTreeExclude(treeExclude);
    }, 300);
    return () => clearTimeout(timer);
  }, [treeSearch, treeInclude, treeExclude]);

  // Exit search when a folder is revealed from the results. Clears BOTH the raw
  // and debounced queries: FolderTree renders search mode off the debounced
  // value, so clearing only `treeSearch` would leave the flat results list up
  // for the ~300ms debounce window — during which the tree's reveal scroll
  // fires against rows that aren't mounted yet and never re-fires. Clearing the
  // debounced value too drops back to the tree synchronously so the scroll lands.
  const exitTreeSearch = useCallback(() => {
    setTreeSearch("");
    setDebouncedTreeSearch("");
  }, [setTreeSearch]);

  // Only fire search queries on the Explore tab. The include/exclude globs
  // narrow an active text query; globs alone do not search.
  const treeSearchQuery = useWorkspaceFileSearch(
    conversationId,
    debouncedTreeSearch,
    debouncedTreeInclude,
    debouncedTreeExclude,
    {
      ...(showContentSearch ? { ...match, useIgnore, showHidden } : {}),
      enabled: filenameActive && !flatView && debouncedTreeSearch.trim().length > 0,
    },
    locationParam,
  );
  useEffect(() => {
    if (!debouncedTreeSearch || treeSearchQuery.isPlaceholderData) return;
    onDirectoriesChange(
      (treeSearchQuery.data?.files ?? []).map((file) =>
        file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "",
      ),
    );
  }, [
    debouncedTreeSearch,
    treeSearchQuery.data,
    treeSearchQuery.isPlaceholderData,
    onDirectoriesChange,
  ]);
  // Highlight the filters toggle when include/exclude carry a value.
  const treeFiltersActive = treeInclude.trim().length > 0 || treeExclude.trim().length > 0;

  const refreshFiles = useCallback(
    async (background = false) => {
      if (refreshInFlight.current) return;
      refreshInFlight.current = true;
      if (!background) setRefreshingFiles(true);
      try {
        const changeRefreshes = [comparisonQuery.refetch()];
        if (contentMode && !background) {
          await Promise.all([...changeRefreshes, contentActions.current?.refresh()]);
          return;
        }
        const refreshes = flatView
          ? changeRefreshes
          : [
              allFilesQuery.refetch(),
              ...changeRefreshes,
              queryClient.invalidateQueries({
                predicate: ({ queryKey }) =>
                  queryKey[0] === "workspace-dir" &&
                  queryKey[1] === resourceIdentity &&
                  queryKey[3] === locationParam,
              }),
              ...(debouncedTreeSearch.trim() ? [treeSearchQuery.refetch()] : []),
            ];
        await Promise.all(refreshes);
      } finally {
        refreshInFlight.current = false;
        setRefreshingFiles(false);
      }
    },
    [
      allFilesQuery,
      comparisonQuery,
      contentMode,
      debouncedTreeSearch,
      flatView,
      queryClient,
      resourceIdentity,
      locationParam,
      treeSearchQuery,
    ],
  );

  // Persist/restore the list's scroll position across conversation and view
  // switches. Keyed per conversation + view (Changed vs All) since the two
  // lists have independent heights. Readiness is data presence rather than
  // `isLoading` — the files queries are disabled (not loading) until the
  // environment query resolves.
  const scrollRef = useRef<HTMLElement>(null);
  const scrollKey = browseOwner ? `files:${browseOwner}:${flatView ? "changed" : "all"}` : null;
  const dataReady = flatView ? changedQuery.data !== undefined : allFilesQuery.data !== undefined;
  const noticeScope = `explorer:${browseOwner ?? viewId ?? contentFormId}`;
  useExplorerNotice(
    noticeScope + ":files",
    "error",
    active && (flatView ? changedQuery : allFilesQuery).isError && dataReady
      ? "Could not refresh files. Showing the last loaded listing."
      : null,
  );
  useExplorerNotice(
    noticeScope + ":comparison",
    "warning",
    active
      ? comparisonQuery.isError
        ? `Comparison unavailable: ${comparisonQuery.error?.message ?? "Could not load comparison."}`
        : comparisonQuery.data?.warning
      : null,
  );
  useExplorerNotice(
    noticeScope + ":host",
    "info",
    active && servedFromHost ? "Agent is asleep. Files are served by the host." : null,
  );
  const handleScroll = useScrollRestore(scrollRef, scrollKey, dataReady, true, filenameActive);
  // An idle-stopped managed sandbox is asleep, not failed: its status stays
  // idle, and with neither a runner nor a host to read the workspace from, the
  // lists can't load. Say so rather than "No files in workspace"; a list
  // cached before it slept still renders.
  const showAsleepHint = sandboxAsleep && !dataReady;

  // The host may change files while its session runner sleeps. Refresh only
  // the visible panel and expanded directories, never a recursive home scan.
  const liveRefresh = useRef(refreshFiles);
  liveRefresh.current = refreshFiles;
  useEffect(() => {
    if (!active) return;
    const refreshVisible = () => {
      if (document.visibilityState === "visible") void liveRefresh.current(true);
    };
    const timer = setInterval(refreshVisible, 10_000);
    window.addEventListener("focus", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [active, conversationId, locationParam]);

  const hiddenFilesToggle = (
    <HeaderActionButton
      toolbar
      aria-label={showHidden ? "Hide hidden files" : "Show hidden files"}
      iconFeedback="accent-stroke"
      aria-pressed={showHidden}
      tooltip={showHidden ? "Hide hidden files" : "Show hidden files"}
      onClick={() => onShowHiddenChange(!showHidden)}
    >
      {showHidden ? <EyeIcon /> : <EyeOffIcon />}
    </HeaderActionButton>
  );
  const filterToggle = (
    <HeaderDisclosureButton
      aria-label={contentMode ? "Filter files" : "Filename include/exclude filters"}
      tooltip={contentMode ? "Filter files" : "Filename include/exclude filters"}
      aria-expanded={showSearchFilters}
      active={treeFiltersActive}
      onClick={() => setShowSearchFilters((value) => !value)}
    >
      <FilterIcon aria-hidden />
    </HeaderDisclosureButton>
  );
  const searchModeControl = showContentSearch && (
    <SegmentedControl aria-label="Search mode" className="h-7 w-fit">
      {(
        [
          ["filename", "Find files by name", FolderTreeIcon],
          ["content", "Search file contents", SquareTextIcon],
        ] as const
      ).map(([mode, label, Icon]) => (
        <SegmentedControlItem
          key={mode}
          label={label}
          active={searchMode === mode}
          iconOnly
          tooltipSide="bottom"
          className="size-7 p-0"
          data-explorer-search-mode={mode}
          onClick={() => {
            if (searchMode === mode) return;
            focusMode.current = true;
            setSearchMode(mode);
          }}
        >
          <Icon className="size-4" aria-hidden />
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );

  const revealFileInTree = useCallback(
    (path: string) => {
      if (contentMode) setSearchMode("filename");
      if (flatView) onChangesOnlyChange?.(false);
      exitTreeSearch();
      const absolute = path.startsWith("/") ? path : joinBrowseLocation(workspaceRoot ?? "", path);
      if (workingDir && !absolute.startsWith(`${workingDir.replace(/\/$/, "")}/`)) {
        navigateTo(absolute.slice(0, absolute.lastIndexOf("/")) || "/");
      }
      if (path.split("/").some((part) => part.startsWith("."))) onShowHiddenChange(true);
      setRevealPath(relativizeToWorkspace(path, workspaceRoot));
      setRevealToken((token) => token + 1);
    },
    [
      contentMode,
      setSearchMode,
      flatView,
      onChangesOnlyChange,
      exitTreeSearch,
      workspaceRoot,
      workingDir,
      navigateTo,
      onShowHiddenChange,
    ],
  );
  const lastReveal = useRef<string | null>(null);
  useEffect(() => {
    if (!active || !workspaceRoot || !revealRequest || lastReveal.current === revealRequest.token)
      return;
    lastReveal.current = revealRequest.token;
    revealFileInTree(revealRequest.path);
  }, [active, workspaceRoot, revealRequest, revealFileInTree]);

  return (
    <div
      ref={panelRef}
      data-context-search-region="explorer"
      className={cn(
        "@container/filespanel overflow-hidden bg-card",
        fillHeight ? "flex h-full min-h-0 flex-col" : "flex min-h-0 flex-col",
        contentMode && "[&>[data-touch-context-menu]]:flex-none",
      )}
    >
      <ExplorerActionsProvider
        key={`${browseOwner}:${flatView}:${locationParam}`}
        conversationId={conversationId}
        base={locationParam}
        entryBase={flatView ? "" : locationParam}
        workspaceRoot={workspaceRoot}
        hostId={hostId}
        writable={
          (permissionLevel == null || permissionLevel >= 2) &&
          (!locationParam.startsWith("/") || isOwnerLevel(permissionLevel))
        }
        onRefresh={refreshFiles}
        onRevealFile={revealFileInTree}
      >
        {/* Shared folder scope and actions for Files and Changes. */}
        <div className={cn(explorerHeader, "border-b border-border")}>
          {locationControls ??
            (!hideLocation && workingDir && workspaceRoot && (
              <BrowseLocationBar
                current={workingDir}
                workspace={workspaceRoot}
                hostId={hostId}
                canBrowseOutside={isOwnerLevel(permissionLevel)}
                reach={envQuery.data?.reachable ?? null}
                onNavigate={navigateTo}
                error={locationError}
              />
            ))}
          <div className="ml-auto flex items-center gap-[inherit]">
            <DiffComparisonControls
              value={comparison}
              sessionId={sourceChatId}
              gitSessionId={conversationId}
              workspaceId={workspaceId}
              scopePath={locationParam}
              onChange={setComparison}
              repositoryRoot={comparisonQuery.data?.root_is_repository ?? false}
              turns={comparisonQuery.data?.turns}
              compact
            />
            <ExplorerToolbar
              inline
              onRefresh={() => void refreshFiles()}
              refreshing={refreshingFiles}
              onCollapse={() => {
                setShowSearchFilters(false);
                if (contentMode) contentActions.current?.collapse();
              }}
              viewOptions={
                <>
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      <ArrowDownAZIcon />
                      Sort by
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      <DropdownMenuRadioGroup
                        value={changedSort}
                        onValueChange={(value) => onSortChange(value as ChangedSort)}
                      >
                        {SORT_OPTIONS.map(({ value, label, Icon }) => (
                          <DropdownMenuRadioItem key={value} value={value}>
                            <Icon />
                            {label}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                  <DropdownMenuCheckboxItem
                    checked={showHidden}
                    onCheckedChange={onShowHiddenChange}
                  >
                    {showHidden ? <EyeIcon /> : <EyeOffIcon />}Show hidden files
                  </DropdownMenuCheckboxItem>
                  {(!flatView || onChangesOnlyChange) && (
                    <DropdownMenuItem onSelect={() => setShowSearchFilters((value) => !value)}>
                      <FilterIcon />
                      {showSearchFilters
                        ? "Hide filename filters"
                        : "Filename include/exclude filters"}
                      {treeFiltersActive ? " •" : ""}
                    </DropdownMenuItem>
                  )}
                </>
              }
            />
            {onClose && (
              <TooltipButton
                type="button"
                aria-label="Close Finder"
                className="cursor-pointer rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={onClose}
              >
                <XIcon className="size-4" />
              </TooltipButton>
            )}
          </div>
        </div>
        <div
          data-explorer-search-controls
          className="workspace-control-box"
          onClick={(e) => e.stopPropagation()}
        >
          <div data-explorer-search-header className={cn(explorerHeader, "overflow-x-auto")}>
            <div className="flex min-w-0 flex-1 items-center gap-[inherit]">
              {searchModeControl}
              <InputGroup className="h-7! min-w-fit flex-1 [--input-group-radius:var(--radius-lg)] [--input-group-action-inset:2px] max-md:h-11! pointer-coarse:h-11!">
                <InputGroupAddon align="inline-start" className="py-0">
                  <SearchIcon aria-hidden />
                </InputGroupAddon>
                <InputGroupInput
                  ref={explorerInput}
                  size={1}
                  aria-label={
                    contentMode
                      ? "Search file contents"
                      : flatView
                        ? "Search changed files"
                        : "Search all files"
                  }
                  form={contentMode ? contentFormId : undefined}
                  className="h-full min-w-10 [&::-webkit-search-cancel-button]:hidden"
                  onChange={(event) =>
                    (usesChangedQuery ? setChangedSearch : setTreeSearch)(event.target.value)
                  }
                  placeholder={contentMode ? "Search file content" : "Find files"}
                  type="search"
                  value={query}
                />
                {(showContentSearch || query) && (
                  <InputGroupAddon align="inline-end" actions aria-label="Search options">
                    {query && (
                      <CloseButton
                        placement="input"
                        aria-label="Clear search"
                        tooltip="Clear search"
                        className="size-[22px] text-muted-foreground hover:bg-transparent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                        onClick={() => {
                          if (usesChangedQuery) setChangedSearch("");
                          else exitTreeSearch();
                          explorerInput.current?.focus();
                        }}
                      >
                        <XIcon aria-hidden="true" data-icon-size="14" className="size-3.5" />
                      </CloseButton>
                    )}
                    {showContentSearch && (
                      <SearchMatchButtons
                        options={match}
                        onToggle={(key) =>
                          setMatch((previous) => ({ ...previous, [key]: !previous[key] }))
                        }
                      />
                    )}
                  </InputGroupAddon>
                )}
              </InputGroup>
              {hiddenFilesToggle}
              {onChangesOnlyChange && (
                <HeaderActionButton
                  toolbar
                  aria-label="Show changes only"
                  tooltip="Show changes only"
                  iconFeedback="accent-stroke"
                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  aria-pressed={flatView}
                  onClick={() => onChangesOnlyChange(!flatView)}
                >
                  <FileDiffIcon aria-hidden />
                </HeaderActionButton>
              )}

              {filterToggle}
              {showContentSearch && <span ref={setReplaceSlot} className="contents" />}
            </div>
          </div>

          {showContentSearch && <div ref={setFormSlot} hidden={!contentMode} />}
          {showSearchFilters && (
            <div className="flex flex-col gap-1.5 px-3 py-2">
              <div className="flex items-end gap-1">
                <SearchFilterInput
                  label="files to include"
                  placeholder="e.g. *.ts, src/**"
                  value={treeInclude}
                  onChange={setTreeInclude}
                />
                {showContentSearch && (
                  <HeaderActionButton
                    toolbar
                    aria-label="Respect .gitignore"
                    tooltip="Respect .gitignore"
                    aria-pressed={useIgnore}
                    onClick={() => setUseIgnore(!useIgnore)}
                    iconFeedback="accent-stroke"
                  >
                    <FileMinus2Icon aria-hidden />
                  </HeaderActionButton>
                )}
              </div>
              <SearchFilterInput
                label="files to exclude"
                placeholder="e.g. **/node_modules, *.test.ts"
                value={treeExclude}
                onChange={setTreeExclude}
              />
            </div>
          )}
        </div>
        <section
          hidden={contentMode}
          role="tree"
          aria-label={flatView ? "Changed files" : "Workspace files"}
          aria-multiselectable="true"
          ref={scrollRef}
          className={cn(
            "overflow-y-auto p-2",
            fillHeight ? "min-h-0 flex-1" : "max-h-72",
            contentMode && "hidden",
          )}
          onScroll={handleScroll}
        >
          {showAsleepHint && <RunnerAsleepHint sandboxOffline />}
          {!showAsleepHint && flatView && (
            <FlatFileList
              files={changedQuery.data?.data}
              repositories={comparisonQuery.data?.repositories}
              workspaceRoot={workspaceRoot}
              isLoading={changedQuery.isLoading}
              isError={changedQuery.isError}
              error={changedQuery.error}
              onFileSelect={onFileSelect}
              showHidden={showHidden}
              onShowHidden={() => onShowHiddenChange(true)}
              searchQuery={query}
              {...(showContentSearch ? { ...match, useIgnore } : {})}
              include={treeInclude}
              exclude={treeExclude}
              filterRoot={locationParam}
              groupDirectories
              sort={changedSort}
              conversationId={conversationId}
              runnerWentOffline={runnerWentOffline}
              emptyMessage={
                comparison.source === "git"
                  ? "No Git changes in the selected folder"
                  : "No changes in this comparison for the selected folder"
              }
            />
          )}
          {!showAsleepHint && !flatView && (
            <FolderTree
              active={filenameActive}
              viewId={viewId}
              files={allFilesQuery.data?.data}
              isLoading={allFilesQuery.isLoading}
              isError={allFilesQuery.isError}
              error={allFilesQuery.error}
              onFileSelect={openTreeFile}
              conversationId={conversationId}
              showHidden={showHidden}
              onShowHidden={() => onShowHiddenChange(true)}
              changedFiles={changedFiles}
              includeMissingChanges={false}
              sort={changedSort}
              runnerWentOffline={runnerWentOffline}
              searchQuery={debouncedTreeSearch}
              // Suppress keep-previous placeholder data: while a new query is in
              // flight React Query returns the PRIOR term's results (isPlaceholderData),
              // which would otherwise render as if they matched the new term. Drop
              // them so the tree shows "Searching…" until the real results land.
              searchResults={
                treeSearchQuery.isPlaceholderData ? undefined : treeSearchQuery.data?.files
              }
              searchTruncated={
                !treeSearchQuery.isPlaceholderData && (treeSearchQuery.data?.truncated ?? false)
              }
              isSearching={treeSearchQuery.isFetching}
              isSearchError={treeSearchQuery.isError}
              searchError={treeSearchQuery.error instanceof Error ? treeSearchQuery.error : null}
              browseLocation={locationParam}
              workspaceRoot={workspaceRoot}
              onDirectoriesChange={onDirectoriesChange}
              onNavigateDir={navigateToChild}
              onExitSearch={exitTreeSearch}
              scrollParentRef={scrollRef}
              revealPath={revealPath}
              revealToken={revealToken}
            />
          )}
        </section>
      </ExplorerActionsProvider>
      {showContentSearch && (
        <div
          hidden={!contentMode}
          className={cn("min-h-0 flex-1 flex-col", contentMode ? "flex" : "hidden")}
        >
          <EmbeddedExplorerSearch
            comparison={comparison}
            comparisonScope={comparisonScope}
            comparisonQuery={comparisonQuery}
            locationParam={locationParam}
            workspaceRoot={workspaceRoot}
            conversationId={conversationId}
            flatView={flatView}
            active={active && contentMode}
            inputRef={explorerInput}
            sharedField={{
              input: sharedInput,
              formId: contentFormId,
              actionsRef: contentActions,
              replaceSlot,
              formSlot,
            }}
            onFileSelect={onFileSelect}
          />
        </div>
      )}
    </div>
  );
}
