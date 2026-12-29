import { ContentSkeleton } from "@/components/ui/loading";
import { workspaceFileUrl } from "@/workbench/resourceRoutes";
import { useCompanion } from "@/mobile/CompanionContext";
// Modified for Triune; inherited notices remain applicable.
import {
  ResourceViewIdContext,
  panelFolderKey,
  useResourceViewId,
  useResourceViewState,
} from "@/lib/panelFolder";
import { getFindContext, REQUEST_FILE_FIND_EVENT } from "@/lib/findContext";
import { useStableCallback } from "@/hooks/useStableCallback";
import { FileSelectionScope } from "./FileSelectionMenu";
import {
  FileContentReaderContext,
  FileDraftDecisionContext,
  type DraftDecision,
  type FileContentReader,
} from "./FileContentReader";
import { createPortal } from "react-dom";
// Right-panel file viewer with Shiki syntax highlighting and a comments side panel.
//
// Layout:
//   ┌─────────────────────────────────────────────────────┐
//   │ Header: [← close] · breadcrumb · [💬] · [Δ] · [⤓] │
//   ├──────────────────────────────────┬──────────────────┤
//   │  Code / diff viewer (scrollable) │  CommentsPanel   │
//   │  - Shiki highlighted             │  (toggleable)    │
//   │  - gutter icon → add comment    │                  │
//   └──────────────────────────────────┴──────────────────┘

import {
  FileViewerContext,
  useWorkspacePaths,
  useSessionHostIdentity,
  type FilePosition,
} from "./FileViewerContext";
import { revealInFileManager, revealLabel, useRevealTarget } from "./RevealInFileManager";
import {
  dismissFilePosition,
  isFilePositionDismissed,
  isFilePositionPending,
  stopFilePosition,
} from "./filePositionState";
import { toast } from "@/lib/notifications";
import { FileViewNotice } from "./FileViewNotice";
import { NotificationBell } from "@/components/NotificationCenter";
import { MobileWorkspaceTabs } from "./MobileWorkspace";
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckIcon,
  CopyIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloudOffIcon,
  CodeIcon,
  Columns2Icon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FileDiffIcon,
  FolderOpenIcon,
  Link2Icon,
  ListIcon,
  Loader2Icon,
  MessageSquareTextIcon,
  MoreHorizontalIcon,
  PencilLineIcon,
  RefreshCwIcon,
  RowsIcon,
  SearchIcon,
  SquareArrowOutUpRightIcon,
  Trash2Icon,
  WrapTextIcon,
} from "lucide-react";
import { useSearchParams, useRebasePath } from "@/lib/routing";
import { Button } from "@/components/ui/button";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { FileExplorerToggle, useFileExplorerHeader } from "./AdaptiveFileWorkspace";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  MODAL_BACKDROP_CLASS,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { downloadWorkspaceFile, useFileContent } from "@/hooks/useFileContent";
import { isVideoFile } from "@/lib/video";
import { useAgentFileDiff, useGitFileDiff } from "@/hooks/useFileDiff";
import { CodeBlock } from "@/components/ai-elements/code-block";
import {
  WorkbenchWorkspaceProvider,
  useWorkbenchWorkspace,
  queryIdentity,
} from "@/lib/workbenchWorkspace";
import { DiffComparisonControls } from "./DiffComparisonControls";
import {
  type Comment,
  useAddComment,
  useComments,
  useDeleteComment,
  useUpdateComment,
} from "@/hooks/useComments";
import { CommentSenderProvider, useOptionalCommentSender } from "@/hooks/CommentSenderContext";
import { markCommentsSeen } from "@/hooks/useSeenComments";
import { useChatStore } from "@/store/chatStore";
import { useResizablePanel } from "@/hooks/useResizablePanel";
import { useIOSNativeKeyboardInset } from "@/hooks/useIOSNativeKeyboardInset";
import { useWorkspaceGitChanges } from "@/hooks/useWorkspaceChangedFiles";
import { useWorkspaceComparisonChanges } from "@/hooks/useWorkspaceComparisons";
import {
  useWorkspaceComparison,
  getFileComparisonScope,
  type WorkspaceComparisonView,
} from "@/lib/workspaceComparison";
import { getExplorerGitScope, subscribeExplorerGitScopes } from "@/lib/explorerGitScope";
import { cn } from "@/lib/utils";
import { copyText } from "@/lib/clipboard";
import { CopyPathButton } from "./CopyPathButton";
import { FileLocationLabel, WorkspaceSelector } from "./WorkspaceSelector";
import "./ContentSearchPanel.css";
import { pdfDestinationHash, type PdfDestination } from "@/lib/fileDocumentDestination";
import { withBasePath } from "@/lib/basePath";
import { absoluteWorkspacePath } from "@/lib/composerContext";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";
import { readFileViewPreferences, writeFileViewPreferences } from "@/lib/fileViewPreferences";
import { hasCommandModifier } from "@/lib/hotkeys";
import { type ChangedSort, compareChangedFiles } from "./FlatFileList";
import {
  MONACO_SPLIT_BREAKPOINT,
  type SaveStatus,
  type SaveStatusChange,
  capturedFileFormat,
  detectLang,
  isBinaryPath,
  isImageFile,
  isMarkdownTooLargeForRichView,
  isModelFile,
  isNotebookPath,
  isPdfFile,
  openHtmlArtifactInNewTab,
} from "./codeViewerHelpers";
import { CommentsPanel, type ActiveSelection } from "./CommentsPanel";
import { useScrollRestore } from "./useScrollRestore";
import { isPdfAnchor } from "./pdfCommentHelpers";

// Load the editor on diff intent, in parallel with the file requests.
const CodeViewer = lazy(() => import("./CodeViewer").then((m) => ({ default: m.CodeViewer })));
const loadMonacoDiffViewer = () => import("./MonacoDiffViewer");
const MonacoDiffViewer = lazy(() =>
  loadMonacoDiffViewer().then((m) => ({ default: m.MonacoDiffViewer })),
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isFormattedMarkdownAnchor(comment: Comment): boolean {
  return (
    !!comment.anchor_content &&
    detectLang(comment.path) === "markdown" &&
    comment.end_index - comment.start_index !== comment.anchor_content.length
  );
}

/**
 * Classify comments into open/addressed and remap open draft comments to
 * their correct absolute offsets when the file content has changed.
 *
 * - **open**: draft comment — kept with updated offsets if the anchor
 *   moved, or at stored offsets if the anchor is no longer present
 *   (never silently dropped).
 * - **addressed**: handled by the agent or user (status "addressed").
 *
 * Markdown formatting/entity spans use the source map to avoid unrelated literal copies.
 */
export function classifyAndRemapComments(
  comments: Comment[],
  fileContent: string,
  remapFormatted?: ((comment: Comment, content: string) => Comment) | null,
): { open: Comment[]; addressed: Comment[] } {
  const open: Comment[] = [];
  const addressed: Comment[] = [];

  for (const c of comments) {
    if (c.status === "addressed") {
      addressed.push(c);
      continue;
    }
    // Draft with no anchor — keep as-is.
    if (!c.anchor_content) {
      open.push(c);
      continue;
    }
    // PDF anchors store geometry in anchor_content; byte-offset remapping does
    // not apply to binary PDF content.
    if (isPdfAnchor(c.anchor_content)) {
      open.push(c);
      continue;
    }
    // File not yet loaded — keep at stored offsets rather than dropping.
    if (!fileContent) {
      open.push(c);
      continue;
    }
    // Keep raw spans while loading; a failed import (null) uses legacy search.
    if (isFormattedMarkdownAnchor(c) && remapFormatted !== null) {
      open.push(remapFormatted?.(c, fileContent) ?? c);
      continue;
    }
    // Search near the stored offset first to handle the common case of a
    // small edit before the anchor (insertion/deletion shifts the offset by
    // a few characters). Only fall back to a global search if not found
    // nearby, to avoid remapping to a different occurrence of the same text.
    const SEARCH_WINDOW = 200;
    const windowStart = Math.max(0, c.start_index - SEARCH_WINDOW);
    const windowEnd = Math.min(
      fileContent.length,
      c.start_index + c.anchor_content.length + SEARCH_WINDOW,
    );
    let nearbyIdx = -1;
    let nearbyDistance = Number.POSITIVE_INFINITY;
    let from = fileContent.indexOf(c.anchor_content, windowStart);
    while (from !== -1 && from <= windowEnd) {
      const distance = Math.abs(from - c.start_index);
      if (distance < nearbyDistance) {
        nearbyIdx = from;
        nearbyDistance = distance;
      }
      from = fileContent.indexOf(c.anchor_content, from + 1);
    }
    const idx = nearbyIdx !== -1 ? nearbyIdx : fileContent.indexOf(c.anchor_content);
    if (idx === -1) {
      // Anchor not found anywhere — keep at stored offsets rather than dropping.
      open.push(c);
      continue;
    }
    if (idx !== c.start_index) {
      // Text moved — update offsets.
      open.push({ ...c, start_index: idx, end_index: idx + c.anchor_content.length });
    } else {
      open.push(c);
    }
  }

  return { open, addressed };
}

/** Floor (px) always reserved for the file-path label, so even a 1-char name
 * keeps a little breathing room before the toolbar collapses. */
const TOOLBAR_MIN_TITLE_PX = 48;
/** Ceiling (px) on the path reserve. A very long path is `truncate`d, so past
 * this we stop letting it push the toolbar into the overflow menu — otherwise a
 * deeply-nested filename would collapse the buttons even on a wide panel. */
const TOOLBAR_MAX_TITLE_PX = 280;

/**
 * Decide whether a header's inline toolbar buttons fit, or must collapse into a
 * single overflow ("⋯") menu.
 *
 * The decision is a function of ONE live variable — the header's available
 * width — compared against a width requirement assembled from
 * *state-independent* measurements:
 *
 *   collapsed  ⇔  headerWidth  <  backWidth + navWidth + titleReserve + chipWidth + buttonsWidth + gaps
 *
 * Each piece is measured from something whose value does NOT change when the
 * toggle flips, which is what keeps the comparison monotonic (collapse and
 * expand at the same threshold, never stuck):
 *   - `backRef`    → mobile close/back button (`shrink-0`, constant; 0 in
 *                    frameless desktop mode where it's absent).
 *   - `navRef`     → prev/next cluster (`shrink-0`, constant; 0 when absent).
 *   - `chipRef`    → save-status chip (`shrink-0`, constant; 0 when idle).
 *   - `measureRef` → OFFSCREEN clone of the full button row (never reflows).
 *   - `pathMeasureRef` → an OFFSCREEN, unconstrained clone of the path label.
 *                    Its `offsetWidth` is the label's intrinsic text width,
 *                    independent of the live layout. The reserve is that width
 *                    clamped to [MIN, MAX], so a longer filename collapses the
 *                    toolbar earlier than a short one (path-aware), while an
 *                    absurdly long path can't collapse it on a wide panel.
 *
 * NOTE: we must NOT measure the live `flex-1` path span — neither `offsetWidth`
 * (its rendered box grows to fill space freed by collapsing) nor `scrollWidth`
 * (which equals the box width once the box exceeds the text) is stable across
 * the toggle, so either would move the threshold and the toggle would get
 * stuck. The offscreen clone has no such coupling.
 */
function useToolbarOverflow(
  actionsKey: string,
  active: boolean,
): {
  headerRef: React.RefObject<HTMLDivElement | null>;
  explorerRef: React.RefObject<HTMLButtonElement | null>;
  backRef: React.RefObject<HTMLDivElement | null>;
  navRef: React.RefObject<HTMLDivElement | null>;
  pathMeasureRef: React.RefObject<HTMLSpanElement | null>;
  chipRef: React.RefObject<HTMLSpanElement | null>;
  measureRef: React.RefObject<HTMLDivElement | null>;
  collapsed: boolean;
} {
  const headerRef = useRef<HTMLDivElement | null>(null);
  const explorerRef = useRef<HTMLButtonElement | null>(null);
  const backRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLDivElement | null>(null);
  const pathMeasureRef = useRef<HTMLSpanElement | null>(null);
  const chipRef = useRef<HTMLSpanElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  useLayoutEffect(() => {
    const header = headerRef.current;
    const measure = measureRef.current;
    if (!active || !header || !measure || typeof ResizeObserver === "undefined") return;
    const evaluate = () => {
      const style = getComputedStyle(header);
      const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const available = header.clientWidth - padX;
      if (available <= 0) return; // not laid out yet (or jsdom) — keep current state.

      const backWidth = backRef.current?.offsetWidth ?? 0;
      const navWidth = navRef.current?.offsetWidth ?? 0;
      const explorerWidth = explorerRef.current?.offsetWidth ?? 0;
      const chipWidth = chipRef.current?.offsetWidth ?? 0;
      const buttonsWidth = measure.scrollWidth;
      // Path-aware reserve: the label's intrinsic text width, clamped. Measured
      // from an OFFSCREEN, unconstrained clone of the label — NOT the live
      // `flex-1` span, whose scrollWidth would equal its (variable) box width
      // once the box grows wider than the text, breaking monotonicity.
      const pathNatural = pathMeasureRef.current?.offsetWidth ?? 0;
      const titleReserve = Math.min(
        Math.max(pathNatural, TOOLBAR_MIN_TITLE_PX),
        TOOLBAR_MAX_TITLE_PX,
      );
      // ~12px covers the inter-group flex gaps.
      const required =
        backWidth +
        navWidth +
        (explorerWidth ? explorerWidth + 8 : 0) +
        titleReserve +
        chipWidth +
        buttonsWidth +
        12;
      setCollapsed(available < required);
    };
    evaluate();
    // Observe only the header (the sole live variable). Content changes (action
    // set / chip / nav / path per file) are picked up by the effect re-running
    // on `actionsKey`, which calls evaluate() once.
    const ro = new ResizeObserver(evaluate);
    ro.observe(header);
    return () => ro.disconnect();
  }, [actionsKey, active]);

  return {
    headerRef,
    explorerRef,
    backRef,
    navRef,
    pathMeasureRef,
    chipRef,
    measureRef,
    collapsed,
  };
}

// ---------------------------------------------------------------------------
// FileViewer
// ---------------------------------------------------------------------------

export interface FileViewerAttachment {
  chatName: string;
  filename: string;
  link: string;
  artifactIdentity?: string;
  blobUrl?: string | null;
  fileQuery: Pick<
    ReturnType<typeof useFileContent>,
    "data" | "isLoading" | "isSuccess" | "isError" | "error"
  > & {
    refetch: (options?: { throwOnError?: boolean; cancelRefetch?: boolean }) => Promise<unknown>;
  };
  download: () => void;
}

export interface FileViewerProps {
  /** Captured bytes and actions. The path identifies the attachment for comments. */
  attachment?: FileViewerAttachment;
  viewId?: string;
  hostLabel?: string;
  /** Owner picker rendered inside Comments, reachable before selecting a chat. */
  annotationControl?: ReactNode;
  syncUrl?: boolean;
  commentId?: string;
  initialDiff?: boolean;
  linkRequestId?: string;
  workspaceId?: string;
  /** Whether Chat Activity can receive comments and supply captures for this workspace. */
  recipientValid?: boolean;
  /** Persist the opening panel with the file tab, independently of the current rail tab. */
  comparisonScope?: WorkspaceComparisonView;
  agentId?: string | null;
  position?: FilePosition;
  pdfDestination?: PdfDestination;
  onRevealInExplorer?: (path: string) => void;
  open: boolean;
  /** Pause hidden presentation work while retaining the open editor and its guard. */
  active?: boolean;
  /** Media visibility is independent of the mounted editor and its navigation guard. */
  mediaActive?: boolean;
  conversationId: string;
  path: string;
  onClose: () => void;
  onKeepOpen?: () => void;

  /** Called when the user navigates to a different file via the prev/next buttons. */
  onNavigateTo?: (path: string) => void;
  /**
   * Numeric permission level for the current user on this session
   * (1 = read, 2 = edit, 3 = manage, 4 = owner). ``null`` means
   * single-user mode (no restrictions enforced).
   */
  permissionLevel?: number | null;
  /**
   * Frameless mode: renders as a flex-1 div filling the parent instead
   * of a push-panel aside with its own width and slide animation. Used
   * when the viewer is embedded inside the inline right panel.
   */
  frameless?: boolean;
  /** The same frameless viewer fills the mobile viewport without remounting. */
  mobileOverlay?: boolean;
  /** The surrounding workspace owns full-screen positioning while retaining Explorer. */
  mobileEmbedded?: boolean;
  /** Only the active viewport mounts the diff editor and synchronizes the URL. */
  viewport?: "desktop" | "mobile";
  /** Called when the user presses Escape to close the active file tab. */
  onCloseTab?: () => void;
  /** Called when the comments panel opens or closes inside the viewer. */
  onCommentsOpenChange?: (open: boolean) => void;
  /**
   * Sort order for the prev/next navigation. Must match the order the
   * Changes list (`FilesPanel` → `FlatFileList`) is sorted by, or the
   * "X/N" index won't line up with the list. Defaults to "recent".
   */
  sort?: ChangedSort;
}

/**
 * Outer wrapper that resolves the agentId and provides a
 * `CommentSenderContext`. The body lives in `FileViewerBody`, which
 * reads the (possibly `null`) sender via `useOptionalCommentSender`.
 *
 * This keeps the "no agent registered" fallback inside the provider.
 */
export function FileViewer(props: FileViewerProps) {
  // boundAgentId is populated from the active session's agent binding —
  // works for both template agents and session-scoped agents from
  // `triune run --server`.
  const boundAgentId = useChatStore((s) =>
    s.conversationId === props.conversationId ? s.boundAgentId : null,
  );
  const workspace = useWorkbenchWorkspace(props.attachment ? null : undefined);
  const viewId = useResourceViewId(props.viewId);
  const recipientValid =
    props.recipientValid ?? (!workspace || workspace.chatSessionId === props.conversationId);
  const agentId = !recipientValid
    ? null
    : props.agentId === undefined
      ? boundAgentId
      : props.agentId;
  const viewer = (
    <ResourceViewIdContext.Provider value={viewId}>
      <CommentSenderProvider sessionId={props.conversationId} agentId={agentId}>
        <FileViewerBody {...props} agentId={agentId} recipientValid={recipientValid} />
      </CommentSenderProvider>
    </ResourceViewIdContext.Provider>
  );
  return props.attachment ? (
    <WorkbenchWorkspaceProvider value={null}>{viewer}</WorkbenchWorkspaceProvider>
  ) : (
    viewer
  );
}

function FileViewerBody({
  commentId,
  initialDiff,
  linkRequestId,
  viewId: explicitViewId,
  hostLabel,
  annotationControl,
  attachment,
  syncUrl = !attachment,
  workspaceId: explicitWorkspaceId,
  recipientValid = true,
  agentId,
  comparisonScope: originView,
  position,
  pdfDestination,
  open,
  active = true,
  mediaActive = true,
  conversationId,
  path,
  onClose,
  onCloseTab,
  onNavigateTo,
  onRevealInExplorer,
  permissionLevel,
  frameless,
  mobileOverlay = false,
  mobileEmbedded = false,
  viewport,
  onCommentsOpenChange,
  onKeepOpen,
  sort = "recent",
}: FileViewerProps) {
  // null = single-user mode (no enforcement); undefined = prop not provided (treat as unrestricted).
  // LEVEL_EDIT = 2; levels below 2 are read-only.
  const canEdit = permissionLevel == null || permissionLevel >= 2;
  const workspace = useWorkbenchWorkspace();
  const explorerHeaderTarget = useFileExplorerHeader();
  const workspaceId = attachment ? undefined : (explicitWorkspaceId ?? workspace?.id);
  const resourceIdentity = attachment
    ? `attachment:${conversationId}:${path}`
    : queryIdentity(workspaceId, conversationId)!;
  const viewId = useResourceViewId(explicitViewId);
  const uiIdentity = panelFolderKey(resourceIdentity, viewId);
  const comparisonView =
    originView ?? getFileComparisonScope({ workspaceId, conversationId, viewId }, path);
  const [searchParams, setSearchParams] = useSearchParams();
  const rebasePath = useRebasePath();
  const isMobile = useIsMobileViewport();
  const { root: activeRoot } = useWorkspacePaths();
  const activeHostId = useSessionHostIdentity();
  const workspaceRoot = attachment ? null : activeRoot;
  const hostId = attachment ? null : activeHostId;
  const fileHostLabel = attachment?.chatName ?? hostLabel ?? hostId ?? "Host";
  const absolutePath = attachment ? null : absoluteWorkspacePath(path, workspaceRoot);
  const displayPath = attachment?.filename ?? absolutePath ?? path;
  const filename = attachment?.filename ?? path;
  const selectionSource = useMemo(
    () => ({
      conversationId: recipientValid ? conversationId : "",
      path,
      workspaceRoot,
      workspaceId,
      hostId,
    }),
    [recipientValid, conversationId, path, workspaceRoot, workspaceId, hostId],
  );
  const isActiveViewport = viewport === undefined || (viewport === "mobile") === isMobile;
  const visible = open && active && isActiveViewport;
  // Capture URL params once on open — we don't want re-renders caused by our own
  // param writes to re-run the initialization logic.
  const initialDiffRef = useRef(initialDiff ?? (syncUrl && searchParams.get("diff") === "1"));
  const linkedFileRef = useRef(initialDiffRef.current ? { resourceIdentity, path } : null);
  const initialCommentIdRef = useRef(commentId ?? (syncUrl ? searchParams.get("comment") : null));
  // Seeded from the parent's persisted state on remount (e.g. returning to a
  // tab); defaults closed on a fresh open. The linked-comment / fresh-open
  // effects below only force it open, never closed, so a restored-open value
  // survives and a restored-closed value can still be opened by ?comment=.
  const [commentsOpen, setCommentsOpen] = useState(false);
  // In frameless mode the panel is embedded in the parent aside — no own
  // width or slide animation. Still call the hook unconditionally to
  // satisfy Rules of Hooks; just pass false so it never animates.
  // When the comments panel is open it takes up w-60 (240px), so require
  // enough width for both the code viewer (320px) and the comments panel.
  const COMMENTS_PANEL_WIDTH_PX = 240; // Tailwind w-60
  const minWidthPx = commentsOpen ? 480 + COMMENTS_PANEL_WIDTH_PX : undefined;
  const { panelWidth, handleProps, isDesktop } = useResizablePanel(
    frameless ? false : open,
    50,
    frameless ? undefined : minWidthPx,
  );
  // The mobile viewer is a `fixed inset-0` overlay, so the iOS shell-lock
  // (useIOSViewportLock) — which only resizes flow content inside .app-shell —
  // doesn't lift it above the soft keyboard. Pad the overlay's bottom by the
  // keyboard inset so the comments panel and its (auto-focused) textarea stay
  // visible. No-op off iOS / with the keyboard closed or in the desktop rail.
  const keyboardInset = useIOSNativeKeyboardInset((!frameless || mobileOverlay) && visible);
  // Video playback reads the complete binary on demand, never the capped JSON preview.
  const liveSession = attachment ? undefined : conversationId;
  const liveVisible = !attachment && visible;
  const liveQuery = useFileContent(liveSession, attachment || isVideoFile(path) ? null : path, {
    pdfPreview: isPdfFile(path),
    enabled: liveVisible,
  });
  const fileQuery = attachment?.fileQuery ?? liveQuery;
  const { comparison: diffComparison, setComparison: setDiffComparison } = useWorkspaceComparison({
    workspaceId,
    conversationId: recipientValid ? (workspace?.chatSessionId ?? liveSession) : undefined,
    view: comparisonView,
    viewId,
  });
  const comparisonScope = useSyncExternalStore(
    subscribeExplorerGitScopes,
    () => getExplorerGitScope({ workspaceId, conversationId, viewId }),
    () => getExplorerGitScope(undefined),
  );
  const agentComparison =
    diffComparison.source === "agent" || diffComparison.source === "last-turn";
  const changedFiles = useWorkspaceComparisonChanges(liveSession, {
    enabled: liveVisible,
    ...comparisonScope,
    viewId,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(comparisonView !== undefined ? { view: comparisonView } : {}),
    ...(recipientValid ? {} : { agentEnabled: false }),
  });
  const gitChanges = useWorkspaceGitChanges(liveSession, {
    enabled: liveVisible,
    path:
      path?.startsWith("/") &&
      (!workspaceRoot || !path.startsWith(`${workspaceRoot.replace(/\/$/, "")}/`))
        ? path.slice(0, path.lastIndexOf("/")) || "/"
        : "",
    directories:
      !attachment && path?.includes("/") ? [path.slice(0, path.lastIndexOf("/")) || "/"] : [],
  });

  // Build the navigable file list from all changed files (including deleted),
  // sorted the same way FilesPanel sorts its flat view so the "X/N" index
  // matches the Changes list position. Memoized so the sort runs only when the
  // changed-files list or sort order changes, not on every viewer re-render.
  const navigableFiles = useMemo(
    () => [...(changedFiles.data?.data ?? [])].sort(compareChangedFiles(sort)).map((f) => f.path),
    [changedFiles.data?.data, sort],
  );
  const currentNavIdx = attachment ? -1 : navigableFiles.indexOf(path);
  const prevPath = currentNavIdx > 0 ? navigableFiles[currentNavIdx - 1] : null;
  const nextPath =
    currentNavIdx >= 0 && currentNavIdx < navigableFiles.length - 1
      ? navigableFiles[currentNavIdx + 1]
      : null;
  const commentsQuery = useComments(recipientValid ? conversationId : undefined, path);
  const addComment = useAddComment(conversationId);
  const updateComment = useUpdateComment(conversationId);
  const deleteComment = useDeleteComment(conversationId);
  const commentsInitializedRef = useRef(false);
  const linkedCommentAppliedRef = useRef(false);
  const viewModeInitializedRef = useRef(false);
  const prevOpenRef = useRef(open);
  const [activeSelection, setActiveSelection] = useState<ActiveSelection | null>(null);
  // Measured width of the code/diff content area. Drives whether the
  // split/unified toggle is offered: split is only usable at >= the Monaco
  // breakpoint, so below it we hide the toggle to avoid a no-op control.
  // null = not yet measured (or zero, e.g. jsdom) — treat as "wide enough" so
  // the toggle shows by default and only hides once a real narrow width lands.
  const contentAreaRef = useRef<HTMLDivElement | null>(null);
  // The viewer's outer element, used to scope Cmd+F to when focus is inside the
  // file viewer (vs the chat/composer, which owns find-in-page). Callback ref so
  // one handle serves both the framed <aside> and the frameless <div> root.
  const viewerRootRef = useRef<HTMLElement | null>(null);
  const setViewerRoot = useCallback((el: HTMLElement | null) => {
    viewerRootRef.current = el;
  }, []);
  const [contentWidth, setContentWidth] = useState<number | null>(null);
  // Tracks the in-progress comment textarea body. Used by MarkdownCommentPlugin
  // to decide whether to preserve the pending mark when the user clicks away.
  const pendingBodyRef = useRef("");
  const [isEditorDirty, setIsEditorDirty] = useState(false);
  // Acceptance clears this synchronously before entering another navigation guard.
  const isEditorDirtyRef = useRef(false);
  const handleDirtyChange = useStableCallback((dirty: boolean) => {
    isEditorDirtyRef.current = dirty;
    if (dirty) onKeepOpen?.();
    setIsEditorDirty(dirty);
  });
  const [{ status: saveStatus, saveNow }, setSaveIndicator] = useState<{
    status: SaveStatus;
    saveNow?: () => void;
  }>({ status: "idle" });
  const setSaveStatus = useCallback<SaveStatusChange>((status, nextSave) => {
    setSaveIndicator((current) =>
      current.status === status && current.saveNow === nextSave
        ? current
        : { status, saveNow: nextSave },
    );
  }, []);
  const SaveChipContent = saveNow ? "button" : "span";
  const [mediaReload, setMediaReload] = useState(0);
  const contentReader = useRef<FileContentReader | null>(null);
  const decideDraft = useRef<((decision: DraftDecision) => void) | null>(null);
  const registerContentReader = useCallback((reader: FileContentReader) => {
    contentReader.current = reader;
    return () => {
      if (contentReader.current === reader) contentReader.current = null;
    };
  }, []);
  const copyFileContent = useCallback(async () => {
    try {
      const content = attachment
        ? fileQuery.data?.content
        : (contentReader.current?.() ?? fileQuery.data?.content);
      if (content === undefined) throw new Error("File content unavailable");
      await copyText(content);
      toast.success("File content copied");
    } catch {
      toast.error("Failed to copy file content");
    }
  }, [attachment, fileQuery.data]);

  // Brief "copied" feedback for the copy-link button.
  const [linkCopied, setLinkCopied] = useState(false);
  const linkCopiedTimerRef = useRef<number>(0);
  const [pendingAction, setPendingAction] = useState<{
    apply: () => void;
    cancel?: () => void;
  } | null>(null);
  // TOC panel state (for markdown preview)
  const [tocOpen, setTocOpen] = useState(false);
  // Reset selection state whenever the file changes.
  useEffect(() => {
    setActiveSelection(null);
    handleDirtyChange(false);
    setSaveStatus("idle");
    setTocOpen(false);
  }, [path, handleDirtyChange, setSaveStatus]);
  // Reset comments initialization when the viewer transitions from closed to open,
  // so the panel state is derived from the freshly-opened file's comments.
  // When navigating via < > arrows (path changes while already open), the
  // initialized flag remains set, preserving whatever panel state the user set.
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      commentsInitializedRef.current = false;
    }
    prevOpenRef.current = open;
  }, [open]);
  // Mark the panel as initialized once comment data arrives so re-navigating
  // between files doesn't reset the user's manual open/close choice.
  useEffect(() => {
    if (!open || commentsInitializedRef.current) return;
    if (commentsQuery.data === undefined) return;
    commentsInitializedRef.current = true;
  }, [open, commentsQuery.data]);
  // Comments count as seen only while the comments panel is OPEN on
  // this file — merely opening the file (markers in the gutter, panel
  // collapsed) must NOT clear them from the Inbox page / sidebar badge
  // (`useCommentInbox`). The panel opens via the toggle button, a
  // gutter-marker click / text selection, or an inbox "Open file"
  // deep link (?comment= auto-opens it) — all moments the comment
  // bodies are actually on screen. Re-runs whenever the comment list
  // refreshes, so a comment arriving while the panel is open is
  // marked seen too.
  useEffect(() => {
    if (!recipientValid || !visible || !commentsOpen || commentsQuery.data === undefined) return;
    markCommentsSeen(commentsQuery.data.map((c) => c.id));
  }, [recipientValid, visible, commentsOpen, commentsQuery.data]);
  // Notify parent when comments panel opens or closes (e.g. so the parent
  // can widen the inline panel to fit both the code viewer and comments).
  useEffect(() => {
    onCommentsOpenChange?.(commentsOpen);
  }, [commentsOpen, onCommentsOpenChange]);
  // Warn on browser close/refresh while there are unsaved changes.
  useEffect(() => {
    if (!isEditorDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [isEditorDirty]);

  const guardDirty = useCallback((action: () => void, cancel?: () => void) => {
    if (isEditorDirtyRef.current) {
      decideDraft.current?.("pause");
      setPendingAction({
        apply: action,
        cancel: () => {
          decideDraft.current?.("resume");
          cancel?.();
        },
      });
      return;
    }
    action();
  }, []);

  useEffect(
    () => () => {
      window.clearTimeout(linkCopiedTimerRef.current);
    },
    [],
  );

  const downloadFile = useCallback(() => {
    if (attachment) return attachment.download();
    downloadWorkspaceFile(conversationId, path, workspaceId).catch(() =>
      toast.error("Download failed"),
    );
  }, [attachment, conversationId, path, workspaceId]);

  // Pop the HTML artifact into its own browser tab. The artifact is rendered in
  // a sandboxed, opaque-origin iframe (see `openHtmlArtifactInNewTab`), so it
  // stays isolated from the host app — full-window rendering, no origin sharing.
  const openHtmlInNewTab = useCallback(() => {
    const data = fileQuery.data;
    if (!data) return;
    const opened = openHtmlArtifactInNewTab(data.content, path.split("/").pop() ?? path);
    if (!opened) {
      // window.open returned null — almost always a popup blocker. There's no
      // toast surface here, so log it rather than failing silently.
      console.warn("Open in new tab: the browser blocked the popup window.");
    }
  }, [fileQuery.data, path]);

  const visiblePdfPage = useRef<{ resourceIdentity: string; path: string; page: number } | null>(
    null,
  );
  const onPdfPageChange = useCallback(
    (page: number) => {
      visiblePdfPage.current = { resourceIdentity, path, page };
    },
    [resourceIdentity, path],
  );
  const fileLinkUrl = useCallback(
    (forComment = false) => {
      if (attachment) return new URL(attachment.link, window.location.href);
      const url = new URL(window.location.href);
      // Comments belong to a chat, even when the file belongs to a workspace.
      if (workspaceId && !forComment) {
        const link = workspaceFileUrl(workspaceId, workspaceRoot, path, rebasePath);
        if (link) {
          if (syncUrl) {
            for (const key of ["line", "column", "endLine", "diff"]) {
              const value = url.searchParams.get(key);
              if (value !== null) link.searchParams.set(key, value);
            }
          }
          return link;
        }
      }
      if (!syncUrl || forComment || workspaceId) {
        const ownerPath = conversationId ? `/c/${encodeURIComponent(conversationId)}` : "/";
        url.pathname = withBasePath(rebasePath(ownerPath));
        if (!syncUrl) url.search = "";
        if (!conversationId) url.searchParams.set("view", "workbench");
      }
      url.searchParams.set("file", path);
      if (workspaceId) url.searchParams.set("workspace", workspaceId);
      return url;
    },
    [attachment, syncUrl, rebasePath, conversationId, path, workspaceId, workspaceRoot],
  );

  const copyLineLink = useCallback(
    async (line: number) => {
      const url = fileLinkUrl();
      if (!workspaceId) url.searchParams.delete("workspace");
      for (const key of ["column", "endLine", "comment", "diff", "pdf"]) {
        url.searchParams.delete(key);
      }
      url.hash = "";
      url.searchParams.set("line", String(line));
      try {
        await copyText(url.toString());
        toast.success("Line link copied");
      } catch {
        toast.error("Could not copy line link");
      }
    },
    [fileLinkUrl, workspaceId],
  );

  const copyFileLink = useCallback(() => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    const url = fileLinkUrl(Boolean(activeSelection && syncUrl && searchParams.has("comment")));
    url.searchParams.delete("pdf");
    const reading = visiblePdfPage.current;
    const target =
      reading?.resourceIdentity === resourceIdentity && reading.path === path
        ? { page: reading.page }
        : pdfDestination;
    url.hash = target ? pdfDestinationHash(target) : "";
    if (!activeSelection) url.searchParams.delete("comment");
    navigator.clipboard.writeText(url.toString()).then(
      () => {
        setLinkCopied(true);
        window.clearTimeout(linkCopiedTimerRef.current);
        linkCopiedTimerRef.current = window.setTimeout(() => setLinkCopied(false), 2000);
      },
      (err) => console.warn("Failed to copy file link", err),
    );
  }, [activeSelection, syncUrl, searchParams, fileLinkUrl, path, resourceIdentity, pdfDestination]);

  const copyCommentLink = useCallback(
    (linkedCommentId: string) => {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
      const url = fileLinkUrl(true);
      url.searchParams.set("comment", linkedCommentId);
      navigator.clipboard
        .writeText(url.toString())
        .then(undefined, (err) => console.warn("Failed to copy comment link", err));
    },
    [fileLinkUrl],
  );

  const commentSender = useOptionalCommentSender();
  const sender = recipientValid && agentId ? commentSender : null;

  const allComments = useMemo(
    () => (recipientValid ? (commentsQuery.data ?? []) : []),
    [commentsQuery.data, recipientValid],
  );
  const fileContent = useMemo(() => fileQuery.data?.content ?? "", [fileQuery.data]);
  const [remapFormatted, setRemapFormatted] = useState<
    ((comment: Comment, content: string) => Comment) | null
  >();
  const needsMarkdownRemap = allComments.some(
    (comment) => comment.status !== "addressed" && isFormattedMarkdownAnchor(comment),
  );
  useEffect(() => {
    if (!needsMarkdownRemap || remapFormatted !== undefined) return;
    let cancelled = false;
    import("./markdownCommentRemap").then(
      ({ remapFormattedMarkdownComment }) => {
        if (!cancelled) setRemapFormatted(() => remapFormattedMarkdownComment);
      },
      (error) => {
        if (cancelled) return;
        console.warn("Unable to load Markdown comment remapping; using legacy search", error);
        setRemapFormatted(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [needsMarkdownRemap, remapFormatted]);
  const { open: openComments, addressed: addressedComments } = useMemo(
    () => classifyAndRemapComments(allComments, fileContent, remapFormatted),
    [allComments, fileContent, remapFormatted],
  );

  const handleSetActiveSelection = (selection: ActiveSelection | null) => {
    // Comment navigation supersedes a citation, including clicks outside the editor.
    if (selection && filePosition) stopFilePosition(filePosition);
    let nextSelection = selection;
    if (selection && selection.comment_id == null) {
      const comment = openComments.find(
        (c) => c.start_index === selection.start_index && c.end_index === selection.end_index,
      );
      if (comment) nextSelection = { ...selection, comment_id: comment.id };
    }
    setActiveSelection(nextSelection);
    if (selection !== null) {
      onKeepOpen?.();
      commentsInitializedRef.current = true;
      setCommentsOpen(true);
    }
  };

  useEffect(() => {
    if (commentId === undefined && linkRequestId === undefined) return;
    initialCommentIdRef.current = commentId ?? null;
    linkedCommentAppliedRef.current = false;
  }, [commentId, linkRequestId, path, resourceIdentity]);
  // Apply the linked comment (from ?comment= URL param) once per lifecycle.
  // Waits for fileQuery.data so classifyAndRemapComments has run with real content,
  // ensuring activeSelection uses remapped indices that match open comments.
  useEffect(() => {
    if (linkedCommentAppliedRef.current) return;
    const linkedCommentId = initialCommentIdRef.current;
    if (!linkedCommentId || fileQuery.data === undefined) return;
    const comment = openComments.find((c) => c.id === linkedCommentId);
    if (!comment) return;
    linkedCommentAppliedRef.current = true;
    commentsInitializedRef.current = true;
    setCommentsOpen(true);
    handleSetActiveSelection({
      start_index: comment.start_index,
      end_index: comment.end_index,
      anchor_content: comment.anchor_content ?? "",
      comment_id: comment.id,
    });
  }, [openComments, commentId, linkRequestId, path, resourceIdentity]); // eslint-disable-line react-hooks/exhaustive-deps

  // Find-in-file state lifted here so the toolbar button can open it.
  const [searchOpen, setSearchOpen] = useState(false);
  // Bumped on every Cmd+F so the Monaco surfaces re-run find (refocusing its
  // input) when the widget is already open and `searchOpen` can't change.
  const [searchFocusNonce, setSearchFocusNonce] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openSearch = useCallback(() => {
    setSearchOpen((prev) => {
      if (prev) return false;
      setTimeout(() => searchInputRef.current?.focus(), 0);
      return true;
    });
  }, [searchInputRef]);

  // Keyboard shortcut: Alt+← / Alt+→ to navigate between changed files.
  useEffect(() => {
    if (!visible || !onNavigateTo || currentNavIdx === -1) return;
    const handler = (e: KeyboardEvent) => {
      if (!syncUrl && !viewerIsActiveSurfaceRef.current) return;
      if (!e.altKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      // Don't hijack word-navigation when the user is typing in an input.
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        target.closest('textarea, input, [contenteditable="true"]')
      ) {
        return;
      }
      if (e.key === "ArrowLeft" && prevPath) {
        e.preventDefault();
        guardDirty(() => onNavigateTo(prevPath));
      } else if (e.key === "ArrowRight" && nextPath) {
        e.preventDefault();
        guardDirty(() => onNavigateTo(nextPath));
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [syncUrl, visible, onNavigateTo, currentNavIdx, prevPath, nextPath, guardDirty]);

  // Escape closes the active file tab (when search is not open).
  useEffect(() => {
    if (!visible || !onCloseTab) return;
    const handler = (e: KeyboardEvent) => {
      if (!syncUrl && !viewerIsActiveSurfaceRef.current) return;
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (searchOpen) return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        target.closest('textarea, input, [contenteditable="true"]')
      ) {
        return;
      }
      e.preventDefault();
      guardDirty(onCloseTab);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [syncUrl, visible, onCloseTab, searchOpen, guardDirty]);

  // View mode toggle — markdown defaults to the rich-text editor, HTML and
  // notebooks to their rendered preview, and everything else to source.
  const captured = attachment && capturedFileFormat(filename, fileQuery.data?.content_type);
  const lang = captured?.lang ?? detectLang(path);
  const [markdownRouting, setMarkdownRouting] = useState<{
    resourceIdentity: string;
    path: string;
    source: boolean | undefined;
  }>({ resourceIdentity, path, source: undefined });
  // Choose once per file visit so an autosave crossing the limit cannot
  // replace the editor while it contains newer unsaved edits.
  let markdownSourceFallback = markdownRouting.source;
  if (
    markdownRouting.resourceIdentity !== resourceIdentity ||
    markdownRouting.path !== path ||
    (markdownRouting.source === undefined && fileQuery.data !== undefined)
  ) {
    markdownSourceFallback = fileQuery.data
      ? isMarkdownTooLargeForRichView(lang, fileContent)
      : undefined;
    setMarkdownRouting({ resourceIdentity, path, source: markdownSourceFallback });
  }
  const svgSourceAvailable = captured?.svg && fileQuery.data?.encoding === "utf-8";
  const htmlPreview = !useCompanion() && lang === "html";
  const isPreviewable =
    (lang === "markdown" && !markdownSourceFallback) ||
    htmlPreview ||
    isNotebookPath(filename) ||
    svgSourceAvailable;
  // Images and PDFs render through CodeViewer's own viewers regardless of view
  // mode; they have no source/diff representation, so diff is suppressed for
  // them (Monaco would otherwise render the base64 payload as garbage text).
  const mime = captured ? captured.mime : fileQuery.data?.content_type;
  const isImage = isImageFile(filename, mime) && !svgSourceAvailable;
  const isPdf = isPdfFile(filename, mime);
  const isVideo = isVideoFile(filename, mime);
  // 3D models render through CodeViewer's <ModelViewer> — like images and PDFs,
  // they have no meaningful source/diff/preview text representation, so diff is
  // suppressed and they always resolve to the (viewer-owning) source surface.
  const isModel = isModelFile(filename, mime);
  // Binary/base64 files render CodeViewer's "Preview not available" notice, not
  // Monaco — mirrors CodeViewer's own base64/binary-path check.
  const isBinary =
    fileQuery.data?.encoding === "base64" || isBinaryPath(filename) || !!captured?.audio;
  const isText = !isImage && !isPdf && !isVideo && !isModel && !isBinary;
  // Historical comparisons remain available even when the working tree is clean.
  const fixedTurn =
    diffComparison.source === "last-turn" &&
    !!diffComparison.turnId &&
    diffComparison.turnId !== "current";
  const isDiffAvailable = !attachment && (fixedTurn || isText);
  const isDeletedFile =
    !attachment &&
    (gitChanges.data?.data.some((f) => f.path === path && f.status === "deleted") ?? false);
  const revealTarget = useRevealTarget(attachment ? null : path);

  // Diff is a global toggle — turning it on/off on any file carries over as you
  // navigate to the next file. Source ↔ preview is also shared across previewable
  // files (markdown/html/notebooks), while non-previewable files always render
  // as source.
  // These are app-global *preferences*, persisted to localStorage so they also
  // survive a page refresh (and seed a brand-new conversation). Seed precedence:
  //   1. an explicit ?diff=1 link (shareable override, diff only),
  //   2. the persisted preference,
  //   3. the hardcoded default.
  // Read once on mount so our own writes (and within-tab file navigation) don't
  // re-run the initializers.
  const persistedPrefsRef = useRef(readFileViewPreferences());
  const [diffActive, setDiffActive] = useResourceViewState(
    resourceIdentity,
    viewId,
    "diffActive",
    () => initialDiffRef.current || persistedPrefsRef.current.diffActive,
  );
  useEffect(() => {
    if (initialDiff === undefined) return;
    initialDiffRef.current = initialDiff;
    linkedFileRef.current = initialDiff ? { resourceIdentity, path } : null;
    setDiffActive(initialDiff);
  }, [initialDiff, linkRequestId, path, resourceIdentity, setDiffActive]);
  const requestedDiff = open && isActiveViewport && diffActive && isDiffAvailable;
  // A saved preference also applies to unchanged files; only explicit links skip discovery.
  const linkedDiff =
    requestedDiff &&
    linkedFileRef.current?.resourceIdentity === resourceIdentity &&
    linkedFileRef.current?.path === path;
  const sessionDiffQuery = useAgentFileDiff(
    attachment ? undefined : (diffComparison.sourceChatId ?? conversationId),
    attachment || (isVideo && !fixedTurn) ? null : path,
    {
      enabled: visible && requestedDiff && agentComparison && recipientValid,
      lastTurn: diffComparison.source === "last-turn",
      turnId: diffComparison.turnId,
    },
  );
  const gitDiffQuery = useGitFileDiff(liveSession, attachment || isVideo ? null : path, {
    enabled: visible && requestedDiff && !agentComparison,
    base: diffComparison.base,
    target: diffComparison.target,
    scope: diffComparison.source === "git" ? undefined : comparisonScope.path,
  });
  const diffQuery = agentComparison
    ? recipientValid
      ? sessionDiffQuery
      : { data: undefined, isLoading: false, isError: false, error: null }
    : gitDiffQuery;
  const prepareDiff =
    requestedDiff &&
    (!fixedTurn || (sessionDiffQuery.data && !sessionDiffQuery.data.patch)) &&
    (isDiffAvailable || (linkedDiff && changedFiles.data === undefined && !changedFiles.isError));
  useEffect(() => {
    if (!visible || !prepareDiff) return;
    void loadMonacoDiffViewer()
      .then((m) => m.prepareDiffEditor(lang))
      .catch(() => {
        // The mounted viewer retries initialization and surfaces load errors.
      });
  }, [visible, prepareDiff, lang]);
  const [diffLayout, setDiffLayout] = useResourceViewState<"unified" | "split">(
    resourceIdentity,
    viewId,
    "diffLayout",
    () => persistedPrefsRef.current.diffLayout,
  );
  const [hideWhitespace, setHideWhitespace] = useResourceViewState(
    resourceIdentity,
    viewId,
    "hideWhitespace",
    () => persistedPrefsRef.current.hideWhitespace,
  );
  const [wrapLines, setWrapLines] = useResourceViewState(
    resourceIdentity,
    viewId,
    "wrapLines",
    () => persistedPrefsRef.current.wrapLines,
  );
  const [previewableViewMode, setPreviewableViewMode] = useResourceViewState<
    "editor" | "preview" | "source"
  >(resourceIdentity, viewId, "previewableViewMode", () =>
    attachment ? "preview" : persistedPrefsRef.current.previewableViewMode,
  );
  // A ?comment= deep link to a markdown file must open on the rich-text editor
  // so the comment's anchor highlight is visible in context — the whole point
  // of following the link. The editor is forced regardless of the user's sticky
  // preference: the read-only Preview can't render the highlight at all, so a
  // Preview-preferring user would otherwise land on a surface where the comment
  // they came to see isn't shown. The bias is dropped the moment the user picks
  // a mode themselves, and never applies to any other file.
  //
  // This is a separate override rather than a seeded `previewableViewMode`
  // because that state is persisted globally: seeding it to "editor" would write
  // "editor" back to localStorage, clobbering the user's own preference for
  // every later markdown file. It must also be reactive — flipping this override
  // is what re-renders to the chosen surface once the user picks a mode. It's
  // the deep-linked path (not a boolean) so a navigate-away-and-back doesn't
  // re-trigger the bias on the wrong file.
  const [deepLinkBiasPath, setDeepLinkBiasPath] = useState<string | null>(() =>
    initialCommentIdRef.current ? path : null,
  );

  useEffect(() => {
    if (commentId) setDeepLinkBiasPath(path);
  }, [commentId, linkRequestId, path]);
  // Switch a markdown file to the rich-text editor — the surface where text-
  // selection commenting works. Used by the preview's "switch to edit mode"
  // hint. Coming from preview/source there are no edits to guard, so it applies
  // directly (mirrors the toolbar's switchTo for the non-editor case).
  const handleRequestEditMode = useStableCallback(() => {
    if (canEdit) onKeepOpen?.();
    setDeepLinkBiasPath(null);
    setPreviewableViewMode("editor");
  });

  // Persist the global view preferences so they survive a refresh. commentsOpen
  // is intentionally excluded — it's contextual (per-open), not a sticky
  // preference. Idempotent on mount (writes back the seeded values).
  useEffect(() => {
    if (attachment) return;
    writeFileViewPreferences({
      diffActive,
      diffLayout,
      previewableViewMode,
      hideWhitespace,
      wrapLines,
    });
  }, [attachment, diffActive, diffLayout, previewableViewMode, hideWhitespace, wrapLines]);
  // Markdown supports all three previewable modes (preview / editor / source).
  // HTML and notebooks have no rich-text editor, so their "editor" preference
  // falls back to the rendered preview; "preview" / "source" pass through. The shared
  // preference still carries across file types — opening markdown in source
  // then switching to an HTML file keeps you in source, etc.
  const fileViewMode: "editor" | "preview" | "source" = isPreviewable
    ? lang === "markdown" && !attachment
      ? deepLinkBiasPath === path
        ? "editor"
        : previewableViewMode
      : previewableViewMode === "editor"
        ? "preview"
        : previewableViewMode
    : "source";
  // Local state triggers rendering; the WeakSet preserves dismissal across remounts.
  const [dismissedPosition, setDismissedPosition] = useState<FilePosition>();
  const [appliedNavigation, setAppliedNavigation] = useState({ resourceIdentity, path, position });
  const lastNavigationRef = useRef(appliedNavigation);
  const appliedPosition =
    appliedNavigation.resourceIdentity === resourceIdentity && appliedNavigation.path === path
      ? appliedNavigation.position
      : undefined;
  const filePosition =
    appliedPosition !== dismissedPosition && !isFilePositionDismissed(appliedPosition)
      ? appliedPosition
      : undefined;
  // Citations preserve diff mode; previewable files need source to expose line numbers.
  const viewMode: "editor" | "preview" | "source" | "diff" =
    diffActive && isDiffAvailable
      ? "diff"
      : filePosition || (attachment && deepLinkBiasPath === path && isText)
        ? "source"
        : fileViewMode;
  const diffViewActive = viewMode === "diff";
  const currentFileComparison =
    diffComparison.source === "git" || diffComparison.source === "since";
  const canFind = isText && !(viewMode === "preview" && (lang === "html" || captured?.svg));
  const commentsSupported =
    (recipientValid || !!annotationControl) &&
    (!diffViewActive || currentFileComparison) &&
    (!attachment ||
      isPdf ||
      (isText && viewMode === "source") ||
      (viewMode === "preview" && lang === "markdown"));
  useEffect(() => {
    if (!commentsSupported) setCommentsOpen(false);
  }, [commentsSupported]);

  const registerNavigationGuard = useContext(FileViewerContext)?.registerNavigationGuard;
  useLayoutEffect(() => {
    if (attachment || !open || !registerNavigationGuard) return;
    return registerNavigationGuard((destination, options, navigate, cancel) => {
      if (
        (options?.workspaceId !== undefined && options.workspaceId !== workspaceId) ||
        destination !== path ||
        (options?.line && viewMode === "editor")
      ) {
        guardDirty(navigate, cancel);
      } else {
        navigate();
      }
    });
  }, [attachment, open, path, workspaceId, viewMode, guardDirty, registerNavigationGuard]);

  useEffect(() => {
    const last = lastNavigationRef.current;
    if (
      last.position === position &&
      last.path === path &&
      last.resourceIdentity === resourceIdentity
    )
      return;
    const next = { resourceIdentity, path, position };
    lastNavigationRef.current = next;
    const apply = () => setAppliedNavigation(next);
    // Switching out of the rich-text editor must preserve its unsaved-edit guard.
    if (
      position &&
      viewMode === "editor" &&
      last.path === path &&
      last.resourceIdentity === resourceIdentity
    ) {
      guardDirty(apply, () => dismissFilePosition(position));
    } else {
      apply();
    }
  }, [position, path, resourceIdentity, viewMode, guardDirty]);

  useEffect(() => {
    const el = contentAreaRef.current;
    if (!el || !filePosition) return;
    const stop = () => stopFilePosition(filePosition);
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const event of events) el.addEventListener(event, stop, { passive: true, capture: true });
    return () => {
      for (const event of events) el.removeEventListener(event, stop, { capture: true });
    };
  }, [filePosition]);

  // Cmd/Ctrl+F opens find-in-file on the Monaco-backed surfaces (code
  // source/editor and the diff view). Those surfaces would otherwise rely on
  // Monaco's own Cmd+F keybinding, which needs editor DOM focus and does not
  // fire inside the managed (same-root embed) host — so cmd+f silently did
  // nothing there. Driving `searchOpen` runs Monaco's find action imperatively
  // instead, matching how the Shiki/markdown surfaces (handled by their own
  // window listeners in CodeViewer) already open find. Gated to the Monaco
  // surfaces so it never double-handles the CodeViewer-owned ones.
  // The find toggle only reaches a Monaco surface: the diff view, or a non-diff
  // file that CodeViewer renders in Monaco. Exclude the surfaces CodeViewer
  // returns *before* the Monaco block — markdown (rich editor / its own find
  // bar), previews, and the image/PDF/model/binary viewers — otherwise Cmd+F
  // would swallow the browser's find-in-page with no find widget to show.
  const isMonacoFindSurface =
    diffViewActive ||
    ((lang !== "markdown" ||
      markdownSourceFallback ||
      (viewMode === "source" && (canEdit || !!attachment))) &&
      viewMode !== "preview" &&
      isText);
  // Cmd+F must open find-in-file only while the file viewer is the surface the
  // user is working in. The viewer stays mounted beside the chat, so `open`
  // alone can't tell them apart, and reading `document.activeElement` at
  // keypress time is unreliable — clicking a non-focusable chat area drops focus
  // to <body>, which reads the same as "nothing focused yet". Instead we track
  // the last surface the user interacted with: seeded to the viewer (opening a
  // file makes it active) and flipped by clicks / focus moves. When the user
  // works in the chat/composer, Cmd+F falls through to the browser's find.
  const viewerIsActiveSurfaceRef = useRef(true);
  useEffect(() => {
    // Opening the viewer (or switching files within it) makes it the active
    // surface again. Keyed on `open` too, so reopening the same path after the
    // user had clicked into the chat re-seeds the ref instead of staying stale.
    if (open) viewerIsActiveSurfaceRef.current = true;
  }, [open, path]);
  useEffect(() => {
    if (!visible) return;
    const track = (e: Event) => {
      const root = viewerRootRef.current;
      const target = e.target;
      if (root !== null && target instanceof Node) {
        viewerIsActiveSurfaceRef.current = root.contains(target);
      }
    };
    window.addEventListener("mousedown", track, true);
    window.addEventListener("focusin", track, true);
    return () => {
      window.removeEventListener("mousedown", track, true);
      window.removeEventListener("focusin", track, true);
    };
  }, [visible]);
  useEffect(() => {
    if (!visible || !isMonacoFindSurface) return;
    const handler = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        !(hasCommandModifier(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f")
      )
        return;
      const context = getFindContext();
      if (context ? context.region !== "file" : !viewerIsActiveSurfaceRef.current) return;
      if (context?.target && !viewerRootRef.current?.contains(context.target)) return;
      e.preventDefault();
      e.stopPropagation();
      setSearchOpen(true);
      setSearchFocusNonce((n) => n + 1);
    };
    // Capture phase so the embed claims Cmd+F ahead of the host page's own
    // listeners and the browser's native find (which would search the whole
    // host page, not the file).
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [visible, isMonacoFindSurface, setSearchOpen]);

  useEffect(() => {
    if (!visible) return;
    const find = (event: Event) => {
      const target = (event as CustomEvent<{ target: Element | null }>).detail?.target;
      if (target && !viewerRootRef.current?.contains(target)) return;
      if (!canFind) return;
      event.preventDefault();
      setSearchOpen(true);
      setSearchFocusNonce((value) => value + 1);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    };
    window.addEventListener(REQUEST_FILE_FIND_EVENT, find);
    return () => window.removeEventListener(REQUEST_FILE_FIND_EVENT, find);
  }, [visible, canFind]);

  // Reset the toggle when find is closed from inside Monaco (Escape or the
  // widget's ✕) so the next Cmd+F re-opens it instead of no-opping. Shared by
  // the diff view; the non-diff CodeViewer resets its own copy internally.
  const handleSearchHandled = useCallback(() => setSearchOpen(false), [setSearchOpen]);

  // Persist where the reader was in the content area (markdown source, plain
  // text). The view mode is part of the key because each mode renders a
  // different height, so sharing one offset across modes would drop the reader
  // at an unrelated place after a toggle; the namespace is separate from the
  // `viewer:` keys Monaco writes for its own internal scroller.
  const contentScrollKey = path ? `viewer-content:${uiIdentity}:${viewMode}:${path}` : null;
  const handleContentScroll = useScrollRestore(
    contentAreaRef,
    contentScrollKey,
    fileQuery.data !== undefined,
    !isFilePositionPending(filePosition),
    visible,
  );
  // Measure the content area so the split toggle can hide when there isn't
  // enough room for side-by-side. Only observe while the diff is shown — the
  // ref element only exists then, and it's the only mode that cares.
  useEffect(() => {
    const el = contentAreaRef.current;
    if (!visible || !el || !diffViewActive || typeof ResizeObserver === "undefined") return;
    const measure = () => setContentWidth(el.getBoundingClientRect().width);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible, diffViewActive]);
  // A measured width of 0 (pre-layout, or jsdom) is indistinguishable from
  // "unknown", so treat null/zero as wide enough — only a real sub-threshold
  // measurement hides the toggle, so it never flickers off before layout.
  const splitToggleAvailable =
    contentWidth === null || contentWidth === 0 || contentWidth >= MONACO_SPLIT_BREAKPOINT;
  useEffect(() => {
    if (viewMode !== "editor") handleDirtyChange(false);
    // Skip on mount — only clear when the user actively switches modes.
    // Clearing on mount would race with the linked-comment effect.
    if (viewModeInitializedRef.current && (viewMode === "editor" || viewMode === "preview")) {
      setActiveSelection(null);
    }
    viewModeInitializedRef.current = true;
  }, [viewMode, handleDirtyChange]);

  // Sync diff state to URL. Skip when already in sync to avoid clobbering ?file=
  // that AppShell writes (React Router v7 BrowserRouter defers via startTransition,
  // so stale searchParams seen here could emit a navigate("?") that strips it).
  useEffect(() => {
    if (!syncUrl || !visible) return;
    const wantDiff = diffActive && isDiffAvailable;
    const hasDiff = searchParams.has("diff");
    if (wantDiff === hasDiff) return; // already in sync — no navigate needed
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (wantDiff) {
          next.set("diff", "1");
        } else {
          next.delete("diff");
        }
        return next;
      },
      { replace: true },
    );
  }, [syncUrl, diffActive, isDiffAvailable, visible, searchParams, setSearchParams]);

  // Toolbar actions, declared once and rendered two ways: inline icon buttons
  // when there's room, or rows in an overflow ("⋯") menu when there isn't.
  // `active` drives the inline button's filled variant; it's omitted from the
  // dropdown rows (menu items aren't toggles). The save-status chip is NOT in
  // this list — it stays inline regardless of width.
  //
  // An action can instead carry `options`: a set of mutually-exclusive choices
  // rendered as a single dropdown (a "picker" button inline, a submenu when
  // collapsed) rather than one button per choice. Markdown's view-mode picker
  // (Preview / Edit / Source) uses this so it occupies one toolbar slot.
  interface ToolbarOption {
    key: string;
    label: string;
    tooltip?: string;
    icon: ReactNode;
    onSelect: () => void;
    active: boolean;
    /** Keep the menu open after selecting — for toggles the user may flip in a
     * row (e.g. wrap + whitespace). Action items (Find) omit it so the menu
     * closes as they hand off. */
    keepOpen?: boolean;
    /** Suppress the active check mark — for toggles whose icon already reflects
     * state (e.g. the whitespace eye flips open/closed). */
    noActiveCheck?: boolean;
  }
  interface ToolbarAction {
    key: string;
    /** Accessible name for the inline icon button. */
    label: string;
    /** Text label for the inline icon button. */
    textLabel?: string;
    /** Tooltip + dropdown row text; falls back to `label` when omitted. */
    tooltip?: string;
    icon: ReactNode;
    onSelect?: () => void;
    active?: boolean;
    /** When set, render a picker (dropdown/submenu) over these mutually
     * exclusive choices instead of a single button. `onSelect` is ignored. */
    options?: ToolbarOption[];
    /** When set, render a menu of independent items (toggles + actions) under a
     * single trigger. Unlike `options`, these are not mutually exclusive and
     * carry no "selected choice" semantics. `onSelect` is ignored. */
    menu?: ToolbarOption[];
  }
  const toolbarActions: ToolbarAction[] = [
    {
      key: "reload",
      label: "Reload file",
      icon: <RefreshCwIcon className="size-4" />,
      onSelect: async () => {
        if (isEditorDirtyRef.current || saveStatus === "saving") {
          toast.info("Save your changes before reloading this file.");
          return;
        }
        if (isVideo && !attachment) {
          setMediaReload((revision) => revision + 1);
          return;
        }
        try {
          const options = { throwOnError: true, cancelRefetch: false };
          const reads: Promise<unknown>[] = [fileQuery.refetch(options)];
          if (viewMode === "diff" && "refetch" in diffQuery) reads.push(diffQuery.refetch(options));
          await Promise.all(reads);
        } catch (error) {
          toast.error("Could not reload file", { description: String(error) });
        }
      },
    },
  ];
  if (isPreviewable && (lang === "markdown" || attachment) && viewMode !== "diff") {
    // Both the rich editor and raw source can own an unsaved draft.
    const switchTo = (mode: "preview" | "editor" | "source") => {
      // No-op when already on this surface — re-selecting the active tab must
      // not run the dirty guard (which would pop a discard dialog for nothing).
      if (mode === viewMode) return;
      // Clear the deep-link bias and set the absolute mode together, and only
      // when the switch actually proceeds — so a guarded (dirty) switch the user
      // cancels leaves both the bias and the editor intact.
      const apply = () => {
        if (mode === "editor" && canEdit) onKeepOpen?.();
        setDeepLinkBiasPath(null);
        dismissFilePosition(position);
        setDismissedPosition(position);
        setPreviewableViewMode(mode);
      };
      guardDirty(apply);
    };
    // One toolbar slot: a "view mode" picker rather than three side-by-side
    // buttons (the toolbar is tight once nav/diff/comment actions are present).
    // The trigger shows the current surface's icon so the active mode reads at
    // a glance; the menu lets the user pick another.
    const modeOptions: ToolbarOption[] = [
      {
        key: "md-preview",
        label: "Preview",
        tooltip: "Rendered preview",
        icon: <EyeIcon className="size-4" />,
        active: viewMode === "preview",
        onSelect: () => switchTo("preview"),
      },
      ...(!attachment
        ? [
            {
              key: "md-edit",
              label: "Edit",
              tooltip: "Rich text editor",
              icon: <PencilLineIcon className="size-4" />,
              active: viewMode === "editor",
              onSelect: () => switchTo("editor"),
            },
          ]
        : []),
      {
        key: "md-source",
        label: "Source",
        tooltip: lang === "markdown" ? "Raw Markdown source" : "Raw source",
        icon: <CodeIcon className="size-4" />,
        active: viewMode === "source",
        onSelect: () => switchTo("source"),
      },
    ];
    const activeMode = modeOptions.find((o) => o.active) ?? modeOptions[0];
    toolbarActions.unshift({
      key: "md-view-mode",
      label: `View mode: ${activeMode.label}`,
      textLabel: activeMode.label,
      tooltip: "View mode",
      icon: activeMode.icon,
      options: modeOptions,
    });
  } else if ((htmlPreview || isNotebookPath(path)) && viewMode !== "diff") {
    // HTML and notebooks have no rich-text editor — a single toggle flips
    // preview ↔ source.
    toolbarActions.push({
      key: "preview",
      label: viewMode === "preview" ? "View source" : "View preview",
      icon:
        viewMode === "preview" ? <CodeIcon className="size-4" /> : <EyeIcon className="size-4" />,
      // Write the absolute target keyed off the RESOLVED viewMode, not the raw
      // stored value: a shared "editor" preference (carried over from a markdown
      // file) resolves to "preview" for HTML, so a functional updater keyed on
      // "editor" would no-op the first click. Keying on viewMode makes one click
      // always reach the other surface.
      onSelect: () => {
        dismissFilePosition(position);
        setDismissedPosition(position);
        setPreviewableViewMode(viewMode === "preview" ? "source" : "preview");
      },
    });
  }
  // HTML artifacts can be popped out into their own browser tab for full-window
  // viewing. The artifact still runs in the same sandboxed, opaque-origin iframe
  // as the in-app preview (isolated from the host app) — just full-screen.
  if (!attachment && htmlPreview && fileQuery.data && viewMode !== "diff") {
    toolbarActions.push({
      key: "open-new-tab",
      label: "Open in new tab",
      icon: <SquareArrowOutUpRightIcon className="size-4" />,
      onSelect: openHtmlInNewTab,
    });
  }
  // Table of contents for markdown preview
  if (lang === "markdown" && viewMode === "preview") {
    toolbarActions.push({
      key: "toc",
      label: tocOpen ? "Hide table of contents" : "Show table of contents",
      icon: <ListIcon className="size-4" />,
      active: tocOpen,
      onSelect: () => setTocOpen((prev) => !prev),
    });
  }
  // PDFs render through PdfViewer with text-layer comment anchors.
  if (commentsSupported)
    toolbarActions.push({
      key: "comments",
      label: commentsOpen ? "Hide comments" : "Show comments",
      icon: <MessageSquareTextIcon className="size-4" />,
      active: commentsOpen,
      onSelect: () => {
        commentsInitializedRef.current = true;
        setCommentsOpen((prev) => !prev);
      },
    });
  if (!isPdf && isDiffAvailable) {
    toolbarActions.push({
      key: "diff",
      label: viewMode === "diff" ? "Exit diff view" : "Show diff",
      icon: <FileDiffIcon className="size-4" />,
      active: viewMode === "diff",
      onSelect: () =>
        guardDirty(() => {
          dismissFilePosition(position);
          setDismissedPosition(position);
          setDiffActive(viewMode !== "diff");
        }),
    });
  }
  // A single "⋯" menu folds the view controls that were previously separate
  // top-level icons: Find in file and Download (all views), plus the diff-only
  // toggles (wrap lines, whitespace changes). Grouping them frees toolbar width
  // — handy when the viewer runs in a narrow pane — and mirrors GitHub's
  // diff-settings menu. The toggles keep the menu open; actions close it as they
  // hand off.
  const settingsMenu: ToolbarOption[] = [];
  if (!attachment || canFind) {
    settingsMenu.push({
      key: "search",
      label: "Find in file",
      icon: <SearchIcon className="size-4" />,
      active: false,
      onSelect: openSearch,
    });
  }
  if (revealTarget && !isDeletedFile) {
    settingsMenu.push({
      key: "reveal",
      label: revealLabel(false),
      icon: <FolderOpenIcon className="size-4" />,
      active: false,
      onSelect: () => revealInFileManager(revealTarget),
    });
  }
  // The recording player groups workspace downloads with any chapter annotations.
  const playerHandlesDownload = isVideo && !attachment;
  if (
    !isDeletedFile &&
    !playerHandlesDownload &&
    (attachment || fileQuery.data || fileQuery.isError)
  ) {
    settingsMenu.push({
      key: "download",
      label: "Download file",
      tooltip: "Download",
      icon: <DownloadIcon className="size-4" />,
      active: false,
      onSelect: downloadFile,
    });
  }
  const wrapAction = {
    key: "wrap-lines",
    label: "Wrap lines",
    icon: <WrapTextIcon className="size-4" />,
    active: wrapLines,
    onSelect: () => setWrapLines((prev) => !prev),
  };
  if (viewMode === "source" && fileQuery.data?.encoding === "utf-8" && !isDeletedFile && isText) {
    toolbarActions.push(wrapAction);
  }
  if (viewMode === "diff") {
    settingsMenu.push({
      ...wrapAction,
      tooltip: "Soft-wrap long lines (no horizontal scroll)",
      keepOpen: true,
    });
    settingsMenu.push({
      key: "hide-whitespace",
      label: "Hide whitespace changes",
      icon: hideWhitespace ? <EyeIcon className="size-4" /> : <EyeOffIcon className="size-4" />,
      active: hideWhitespace,
      keepOpen: true,
      // The eye icon already flips open/closed to show state — no check needed.
      noActiveCheck: true,
      onSelect: () => setHideWhitespace((prev) => !prev),
    });
  }
  if (fileQuery.data?.encoding === "utf-8" && !fileQuery.data.truncated && viewMode !== "diff") {
    settingsMenu.push({
      key: "copy-content",
      label: "Copy file content",
      icon: <CopyIcon className="size-4" />,
      active: false,
      onSelect: () => {
        void copyFileContent();
      },
    });
  }
  settingsMenu.push({
    key: "copy-link",
    label: "Copy link to file",
    icon: linkCopied ? (
      <CheckIcon className="size-4 text-green-500" />
    ) : (
      <Link2Icon className="size-4" />
    ),
    active: false,
    onSelect: copyFileLink,
  });
  toolbarActions.push({
    key: "view-settings",
    label: "View settings",
    tooltip: "View settings",
    icon: <MoreHorizontalIcon className="size-4" />,
    menu: settingsMenu,
  });

  const showNavButtons = currentNavIdx !== -1 && navigableFiles.length > 1 && !!onNavigateTo;
  const {
    headerRef: toolbarHeaderRef,
    explorerRef: toolbarExplorerRef,
    backRef: toolbarBackRef,
    navRef: toolbarNavRef,
    pathMeasureRef: toolbarPathMeasureRef,
    chipRef: toolbarChipRef,
    measureRef: toolbarMeasureRef,
    collapsed: toolbarCollapsed,
  } = useToolbarOverflow(
    // Re-measure when anything that contributes to the required width changes:
    // the action set (per view mode), the save chip's presence, the prev/next
    // nav cluster's presence, or the file path (its intrinsic width feeds the
    // path-aware title reserve). Each shifts the constants the effect reads.
    [
      toolbarActions.map((a) => a.key).join(","),
      `back:${!frameless || mobileOverlay}`,
      `chip:${saveStatus}`,
      `nav:${showNavButtons}`,
      `path:${fileHostLabel}:${displayPath}`,
    ].join("|"),
    visible,
  );

  // The expanded inline row — rendered both offscreen (for measurement) and,
  // when it fits, as the visible toolbar. `interactive` is false for the
  // measurement clone so it stays out of the tab order / a11y tree.
  const renderActionButtons = (interactive: boolean) =>
    toolbarActions.map((action) =>
      action.menu ? (
        // A settings menu: one trigger opening a list of independent items
        // (toggles + actions). Toggles carry `keepOpen` so the menu stays open
        // as the user flips them; actions close it on select.
        <DropdownMenu key={action.key}>
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <HeaderActionButton
                    toolbar
                    type="button"
                    aria-label={action.label}
                    tabIndex={interactive ? undefined : -1}
                  >
                    {action.icon}
                  </HeaderActionButton>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent>{action.tooltip ?? action.label}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <DropdownMenuContent align="end" className="w-auto min-w-40">
            {action.menu.map((item) => (
              <DropdownMenuItem
                key={item.key}
                className="whitespace-nowrap"
                onSelect={
                  interactive
                    ? (e) => {
                        if (item.keepOpen) e.preventDefault();
                        item.onSelect();
                      }
                    : undefined
                }
              >
                {item.icon}
                {item.label}
                {item.active && !item.noActiveCheck && <CheckIcon className="ml-auto size-4" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : action.options ? (
        // A picker: one trigger opening a menu of mutually-exclusive choices.
        <DropdownMenu key={action.key}>
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size={action.textLabel ? "sm" : "icon-sm"}
                    aria-label={action.label}
                    tabIndex={interactive ? undefined : -1}
                  >
                    {action.icon}
                    {action.textLabel}
                    <ChevronDownIcon />
                  </Button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent>{action.tooltip ?? action.label}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <DropdownMenuContent align="end" className="w-auto min-w-40">
            <DropdownMenuLabel>{action.tooltip ?? action.label}</DropdownMenuLabel>
            {action.options.map((option) => (
              <DropdownMenuItem
                key={option.key}
                className={cn("whitespace-nowrap")}
                onSelect={interactive ? option.onSelect : undefined}
              >
                {option.icon}
                {option.label}
                {option.active && <CheckIcon className="ml-auto size-4" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <TooltipProvider key={action.key}>
          <Tooltip>
            <TooltipTrigger asChild>
              <HeaderActionButton
                toolbar
                tooltip={false}
                aria-pressed={action.active}
                iconFeedback={action.active !== undefined ? "accent-stroke" : undefined}
                aria-label={action.label}
                tabIndex={interactive ? undefined : -1}
                onMouseDown={
                  action.key === "wrap-lines" ? (event) => event.preventDefault() : undefined
                }
                onClick={interactive ? action.onSelect : undefined}
              >
                {action.icon}
              </HeaderActionButton>
            </TooltipTrigger>
            <TooltipContent>{action.tooltip ?? action.label}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      ),
    );

  const innerContent = (
    <FileSelectionScope
      value={selectionSource}
      onChooseChat={annotationControl ? () => setCommentsOpen(true) : undefined}
    >
      {mobileOverlay &&
        (mobileEmbedded ? (
          explorerHeaderTarget &&
          createPortal(<MobileWorkspaceTabs beforeNavigate={guardDirty} />, explorerHeaderTarget)
        ) : (
          <MobileWorkspaceTabs beforeNavigate={guardDirty} />
        ))}
      <div
        ref={toolbarHeaderRef}
        className="explorer-control-header workspace-control-header flex min-w-0 items-center justify-between border-b border-border px-2 [&_button[data-size^=icon]]:size-7"
      >
        <div className="flex min-w-0 flex-1 items-center gap-[inherit]">
          <TooltipProvider>
            {attachment ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="workspace-selector-details flex min-w-0 items-center gap-1 px-2 text-ui font-normal">
                    <FileLocationLabel hostLabel={fileHostLabel} path={displayPath} />
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  {fileHostLabel} · {displayPath}
                </TooltipContent>
              </Tooltip>
            ) : (
              <>
                <WorkspaceSelector
                  fileReveal
                  hostLabel={fileHostLabel}
                  path={displayPath}
                  title="Reveal in Explorer"
                  aria-label={
                    onRevealInExplorer && !isDeletedFile
                      ? `Reveal in Explorer: ${fileHostLabel} · ${displayPath}`
                      : `${fileHostLabel}:${displayPath}`
                  }
                  aria-haspopup={false}
                  disabled={!onRevealInExplorer || isDeletedFile}
                  disabledReason="Reveal in Explorer"
                  onClick={() => onRevealInExplorer?.(path)}
                />
                <CopyPathButton
                  path={absolutePath}
                  label="Copy file path"
                  accessibleLabel={`Copy file path: ${displayPath}`}
                />
              </>
            )}
          </TooltipProvider>
          {/* Back button is the dismiss affordance for the mobile full-screen
              overlay only. On desktop the viewer is embedded in the tabbed
              Files rail, where tabs (and their x buttons) own open/close, so
              the back button would be a redundant "exit viewer" mode. */}
          {(!frameless || mobileOverlay) && (
            <div ref={toolbarBackRef} className="shrink-0">
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Close file viewer"
                      onClick={() => guardDirty(onClose)}
                    >
                      <ArrowLeftIcon className="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Close</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
          )}
          {showNavButtons && (
            <div ref={toolbarNavRef} className="flex shrink-0 items-center gap-[inherit]">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Previous file"
                disabled={!prevPath}
                onClick={() => prevPath && guardDirty(() => onNavigateTo(prevPath))}
              >
                <ChevronLeftIcon className="size-4" />
              </Button>
              <span className="text-[10px] text-muted-foreground tabular-nums">
                {currentNavIdx + 1}/{navigableFiles.length}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Next file"
                disabled={!nextPath}
                onClick={() => nextPath && guardDirty(() => onNavigateTo(nextPath))}
              >
                <ChevronRightIcon className="size-4" />
              </Button>
            </div>
          )}
          {!attachment && <FileExplorerToggle buttonRef={toolbarExplorerRef} />}
        </div>
        <div
          className="relative flex min-w-0 items-center justify-end gap-[inherit]"
          data-testid="FILESTOOLBAR"
        >
          {/* Keep the shared save status visible even when actions collapse. */}
          {saveStatus !== "idle" && (
            <span
              ref={toolbarChipRef}
              aria-live="polite"
              aria-busy={saveStatus === "saving" || undefined}
              title={
                saveStatus === "offline"
                  ? "Runner offline — your changes will save when it reconnects"
                  : undefined
              }
              className={cn(
                "mr-1 flex min-w-20 shrink-0 whitespace-nowrap text-sm",
                saveStatus === "error" ? "text-destructive" : "text-muted-foreground",
              )}
            >
              <SaveChipContent
                type={saveNow ? "button" : undefined}
                title={saveNow ? (saveStatus === "error" ? "Retry save" : "Save now") : undefined}
                onMouseDown={saveNow ? (event) => event.preventDefault() : undefined}
                onClick={saveNow}
                className={cn(
                  "flex items-center gap-1",
                  saveNow && "cursor-pointer rounded hover:bg-muted",
                )}
              >
                {saveStatus === "unsaved" && (
                  <>
                    <span className="size-1.5 rounded-full bg-muted-foreground/70" />
                    Unsaved
                  </>
                )}
                {saveStatus === "saving" && (
                  <>
                    <Loader2Icon className="size-3 animate-spin" />
                    Saving…
                  </>
                )}
                {saveStatus === "saved" && (
                  <>
                    <CheckIcon className="size-3 text-green-500" />
                    Saved
                  </>
                )}
                {saveStatus === "error" && (
                  <>
                    <AlertTriangleIcon className="size-3" />
                    Save failed
                  </>
                )}
                {saveStatus === "offline" && (
                  <>
                    <CloudOffIcon className="size-3" />
                    Unsaved
                  </>
                )}
              </SaveChipContent>
            </span>
          )}
          {/* Responsive action switcher: inline icon buttons until they no
              longer fit (decided by useToolbarOverflow from the header width),
              then a single "⋯" menu with the same options. The offscreen clone
              below measures the full row's natural width. */}
          <div className="flex items-center justify-end gap-[inherit]">
            {mobileOverlay && <NotificationBell />}
            {toolbarCollapsed ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <HeaderActionButton toolbar aria-label="More actions">
                    <MoreHorizontalIcon className="size-4" />
                  </HeaderActionButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-auto min-w-40">
                  {toolbarActions.map((action) =>
                    action.options ? (
                      // A mutually-exclusive picker (e.g. view mode) collapses to
                      // a nested submenu so its "selected choice" semantics — one
                      // highlighted option — stay intact.
                      <DropdownMenuSub key={action.key}>
                        <DropdownMenuSubTrigger className="whitespace-nowrap">
                          {action.icon}
                          {action.tooltip ?? action.label}
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent>
                          {action.options.map((option) => (
                            <DropdownMenuItem
                              key={option.key}
                              className={cn(
                                "whitespace-nowrap",
                                option.active && "bg-muted dark:bg-muted/50",
                              )}
                              onSelect={(e) => {
                                if (option.keepOpen) e.preventDefault();
                                option.onSelect();
                              }}
                            >
                              {option.icon}
                              {option.label}
                              {option.active && !option.noActiveCheck && (
                                <CheckIcon className="ml-auto size-4" />
                              )}
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                    ) : action.menu ? (
                      // The settings menu's items are already independent
                      // toggles/actions, so flatten them straight into this "⋯"
                      // overflow rather than nesting a "⋯"-in-"⋯" submenu.
                      action.menu.map((option) => (
                        <DropdownMenuItem
                          key={option.key}
                          className="whitespace-nowrap"
                          onSelect={(e) => {
                            if (option.keepOpen) e.preventDefault();
                            option.onSelect();
                          }}
                        >
                          {option.icon}
                          {option.label}
                          {option.active && !option.noActiveCheck && (
                            <CheckIcon className="ml-auto size-4" />
                          )}
                        </DropdownMenuItem>
                      ))
                    ) : (
                      <DropdownMenuItem
                        key={action.key}
                        {...(action.key === "wrap-lines" && {
                          role: "menuitemcheckbox",
                          "aria-checked": action.active,
                        })}
                        data-icon-feedback={
                          action.active !== undefined ? "accent-stroke" : undefined
                        }
                        data-icon-active={action.active}
                        className="whitespace-nowrap"
                        onSelect={action.onSelect}
                      >
                        {action.icon}
                        {action.tooltip ?? action.label}
                      </DropdownMenuItem>
                    ),
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              renderActionButtons(true)
            )}
          </div>
          {/* Offscreen measurement clones — rendered out of flow and out of the
              a11y tree purely so the overflow hook can read intrinsic widths
              that don't depend on the live (flex-coupled) layout:
                · the full expanded button row → its scrollWidth,
                · the file path at its natural, unconstrained width → its
                  offsetWidth (drives the path-aware title reserve). */}
          <div
            ref={toolbarMeasureRef}
            aria-hidden
            className="pointer-events-none absolute left-[-9999px] top-0 flex flex-nowrap items-center gap-[inherit]"
          >
            {renderActionButtons(false)}
          </div>
          <span
            ref={toolbarPathMeasureRef}
            aria-hidden
            className="pointer-events-none absolute left-[-9999px] top-0 text-sm whitespace-nowrap"
          >
            {fileHostLabel} · {displayPath}
          </span>
        </div>
      </div>

      {diffViewActive && (
        <DiffComparisonControls
          value={diffComparison}
          onChange={setDiffComparison}
          repositoryRoot={changedFiles.data?.root_is_repository === true}
          targetCommit={gitDiffQuery.data?.target_commit}
          turnResult={changedFiles.data}
          sessionId={recipientValid ? (workspace?.chatSessionId ?? conversationId) : undefined}
          gitSessionId={conversationId}
          workspaceId={workspaceId}
          scopePath={comparisonScope.path}
          trailingAction={
            splitToggleAvailable && (
              <HeaderActionButton
                toolbar
                className="ms-auto"
                aria-label={diffLayout === "unified" ? "Split view" : "Unified view"}
                onClick={() =>
                  setDiffLayout((layout) => (layout === "unified" ? "split" : "unified"))
                }
              >
                {diffLayout === "unified" ? <Columns2Icon /> : <RowsIcon />}
              </HeaderActionButton>
            )
          }
        />
      )}
      {visible && diffViewActive && diffQuery.isError && diffQuery.data && (
        <FileViewNotice
          path={displayPath}
          type="error"
          message={`Failed to refresh diff: ${diffQuery.error instanceof Error ? diffQuery.error.message : String(diffQuery.error)}`}
        />
      )}
      <div className="min-h-0 flex-1 flex flex-col md:flex-row overflow-hidden">
        <div
          ref={contentAreaRef}
          onScroll={handleContentScroll}
          className="flex-1 overflow-y-auto min-w-0"
        >
          {isDeletedFile && viewMode !== "diff" ? (
            <div className="flex flex-col items-center justify-center gap-2 p-8 text-ui text-muted-foreground">
              <Trash2Icon className="size-5 opacity-40" />
              <span>This file has been deleted.</span>
              {isDiffAvailable && (
                <span className="text-sm">
                  Click <FileDiffIcon className="inline size-3.5 align-text-bottom" /> to view its
                  previous content.
                </span>
              )}
            </div>
          ) : viewMode === "diff" ? (
            // A failed diff fetch (e.g. the diff endpoint returned a
            // git_status_failed 500) surfaces the server's reason instead of
            // hanging on "Loading diff…" forever — diffQuery.data stays
            // undefined on error, which would otherwise read as still-loading.
            agentComparison && !recipientValid ? (
              <p role="status" className="p-8 text-sm text-muted-foreground">
                Select a chat in this workspace to view captured changes.
              </p>
            ) : diffQuery.isError && !diffQuery.data ? (
              <div className="flex items-center justify-center p-8 text-destructive text-ui">
                Failed to load:{" "}
                {diffQuery.error instanceof Error
                  ? diffQuery.error.message
                  : String(diffQuery.error)}
              </div>
            ) : // Wait for the diff payload before mounting Monaco. useFileDiff uses
            // null to mean new (before=null) / deleted (after=null) file, so
            // collapsing the not-yet-loaded state into null would mount with the
            // wrong content and mis-set EOL (onMount runs once). Once data is
            // present, pass the real before/after through (legitimate nulls and all).
            !diffQuery.data ? (
              <ContentSkeleton label="Loading diff…" rows={3} />
            ) : "patch" in diffQuery.data && typeof diffQuery.data.patch === "string" ? (
              <CodeBlock
                code={diffQuery.data.patch}
                language="diff"
                className="rounded-none border-0"
              />
            ) : (
              // Keep viewer state on resize without computing the CSS-hidden copy's diff.
              isActiveViewport && (
                <Suspense fallback={<ContentSkeleton label="Loading diff…" rows={3} />}>
                  {/* key={path} remounts per file so onMount re-runs (EOL + comment
                  wiring re-applied) and `ready` resets while the new grammar loads. */}
                  <MonacoDiffViewer
                    position={filePosition}
                    key={path}
                    before={diffQuery.data.before}
                    after={diffQuery.data.after}
                    path={path}
                    layout={diffLayout}
                    hideWhitespace={hideWhitespace}
                    wrapLines={wrapLines}
                    conversationId={conversationId}
                    comments={openComments}
                    allowComments={currentFileComparison}
                    activeSelection={activeSelection}
                    onSetActiveSelection={handleSetActiveSelection}
                    pendingBodyRef={pendingBodyRef}
                    searchOpen={searchOpen}
                    searchFocusNonce={searchFocusNonce}
                    onSearchHandled={handleSearchHandled}
                  />
                </Suspense>
              )
            )
          ) : (
            <FileDraftDecisionContext.Provider value={decideDraft}>
              <FileContentReaderContext.Provider value={registerContentReader}>
                {open && (
                  <Suspense fallback={<ContentSkeleton label="Loading file…" rows={3} />}>
                    <CodeViewer
                      attachment={attachment}
                      position={filePosition}
                      onCopyLineLink={copyLineLink}
                      pdfDestination={pdfDestination}
                      onPdfPageChange={onPdfPageChange}
                      conversationId={conversationId}
                      path={path}
                      fileQuery={fileQuery}
                      mediaReload={mediaReload}
                      onDirtyChange={handleDirtyChange}
                      onSaveStatusChange={setSaveStatus}
                      wrapLines={wrapLines}
                      comments={openComments}
                      addressedComments={addressedComments}
                      activeSelection={activeSelection}
                      onSetActiveSelection={handleSetActiveSelection}
                      pendingBodyRef={pendingBodyRef}
                      panelOpen={open}
                      mediaActive={visible && mediaActive}
                      searchOpen={searchOpen}
                      setSearchOpen={setSearchOpen}
                      searchFocusNonce={searchFocusNonce}
                      searchInputRef={searchInputRef}
                      viewMode={viewMode}
                      markdownSourceFallback={markdownSourceFallback ?? false}
                      tocOpen={tocOpen}
                      onTocToggle={() => setTocOpen((prev) => !prev)}
                      onRequestEditMode={
                        !attachment && lang === "markdown" ? handleRequestEditMode : undefined
                      }
                    />
                  </Suspense>
                )}
              </FileContentReaderContext.Provider>
            </FileDraftDecisionContext.Provider>
          )}
        </div>
        {commentsSupported && commentsOpen && (
          <CommentsPanel
            annotationControl={annotationControl}
            recipientValid={recipientValid}
            comments={openComments}
            addressedComments={addressedComments}
            activeSelection={activeSelection}
            pendingBodyRef={pendingBodyRef}
            onCopyCommentLink={copyCommentLink}
            onAddComment={(body) => {
              if (!recipientValid || !canEdit || activeSelection == null) return;
              addComment.mutate(
                {
                  path,
                  start_index: activeSelection.start_index,
                  end_index: activeSelection.end_index,
                  body,
                  anchor_content: activeSelection.anchor_content,
                },
                { onSuccess: () => setActiveSelection(null) },
              );
            }}
            canAddress={recipientValid && canEdit && sender !== null}
            onAddressAll={() => {
              if (!recipientValid || !canEdit || !sender) return;
              const ids = openComments.map((c) => c.id);
              sender.mutate({ comment_ids: ids });
            }}
            onClickComment={(comment) => {
              handleSetActiveSelection({
                start_index: comment.start_index,
                end_index: comment.end_index,
                anchor_content: comment.anchor_content ?? "",
                comment_id: comment.id,
              });
              // Sync the selected comment into the URL so the address bar is
              // always shareable. AppShell clears this param when the viewer closes.
              if (syncUrl)
                setSearchParams(
                  (prev) => {
                    const next = new URLSearchParams(prev);
                    if (comment.status === "draft") next.set("comment", comment.id);
                    else next.delete("comment");
                    return next;
                  },
                  { replace: true },
                );
            }}
            onEditComment={(id, body) => {
              if (recipientValid && canEdit) updateComment.mutate({ commentId: id, body });
            }}
            onDeleteComment={(id) => {
              if (!recipientValid || !canEdit) return;
              deleteComment.mutate(id);
              const deleted = [...openComments, ...addressedComments].find((c) => c.id === id);
              if (
                deleted &&
                (activeSelection?.comment_id === deleted.id ||
                  (activeSelection?.comment_id == null &&
                    activeSelection?.start_index === deleted.start_index &&
                    activeSelection?.end_index === deleted.end_index))
              )
                setActiveSelection(null);
            }}
            addressPending={sender?.isPending ?? false}
            canEdit={canEdit}
          />
        )}
      </div>
      <Dialog
        open={pendingAction !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) {
            pendingAction?.cancel?.();
            setPendingAction(null);
          }
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Unsaved changes</DialogTitle>
            <DialogDescription>
              Your edits will be lost if you leave without saving.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                pendingAction?.cancel?.();
                setPendingAction(null);
              }}
            >
              Keep editing
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                decideDraft.current?.("discard");
                handleDirtyChange(false);
                pendingAction?.apply();
                setPendingAction(null);
              }}
            >
              Discard changes
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </FileSelectionScope>
  );

  if (frameless) {
    const fullscreenOverlay = mobileOverlay && !mobileEmbedded;
    return (
      <>
        {open && fullscreenOverlay && (
          <div
            aria-hidden
            className={cn("pointer-events-none fixed inset-0 z-30", MODAL_BACKDROP_CLASS)}
          />
        )}
        <div
          ref={setViewerRoot}
          data-testid="file-viewer"
          data-context-search-region="file"
          data-file-viewer-embedded={!fullscreenOverlay || undefined}
          style={{ paddingBottom: keyboardInset || undefined }}
          className={cn(
            "flex flex-col flex-1 min-h-0 overflow-hidden bg-card",
            fullscreenOverlay && "fixed inset-0 z-40 shadow-dialog",
          )}
        >
          {innerContent}
        </div>
      </>
    );
  }

  return (
    <>
      {open && (
        <div
          aria-hidden
          className={cn("pointer-events-none fixed inset-0 z-30 md:hidden", MODAL_BACKDROP_CLASS)}
        />
      )}
      <aside
        ref={setViewerRoot}
        data-testid="file-viewer"
        data-context-search-region="file"
        style={{ width: panelWidth, paddingBottom: keyboardInset || undefined }}
        className={cn(
          "flex flex-col overflow-hidden bg-card transition-[translate,border-color,border-width] duration-150 ease-out",
          // Mobile (default): fixed full-screen overlay, slide via translate-x.
          "fixed inset-0 z-40 shadow-dialog",
          open ? "translate-x-0" : "translate-x-full",
          // Desktop: static flex sibling; inline width from resize hook.
          "md:relative md:inset-auto md:z-auto md:shadow-none md:translate-x-0 md:shrink-0",
          open ? "md:border-border md:border-l" : "md:w-0 md:border-l-0",
        )}
        aria-hidden={!open}
        data-collapsed={!open || undefined}
        inert={!open}
      >
        {/* Resize handle — desktop only (mobile is full-screen overlay) */}
        {isDesktop && (
          <div
            {...handleProps}
            className="absolute inset-y-0 left-0 z-10 w-1 cursor-col-resize hover:bg-primary/30 active:bg-primary/50 transition-colors"
          />
        )}
        {open && innerContent}
      </aside>
    </>
  );
}
