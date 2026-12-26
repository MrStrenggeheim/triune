import { HeaderActionButton } from "@/components/HeaderActionButton";
import { ContentSkeleton } from "@/components/ui/loading";
// Modified for Triune.
import { getFindContext } from "@/lib/findContext";
import type { PdfDestination } from "@/lib/fileDocumentDestination";
import { previewSourceMarkers, renderedMarkdownSelection } from "./markdownPreviewSelection";
import { FileSelectionMenu, FileSelectionScope } from "./FileSelectionMenu";
// Syntax-highlighted file body with find-in-file, text-selection comments,
// and interleaved comment indicators.
//
// Comment UX:
//   The user selects any text in the code view. A floating "Add Comment"
//   button appears near the end of the selection. Clicking it calls
//   onSetActiveSelection with the absolute content offsets and the selected
//   text as anchor_content. The parent (FileViewer) opens CommentsPanel.
//
//   Existing comments highlight the lines they span. Clicking inside a
//   highlighted range navigates to that comment in CommentsPanel.

import { useFileViewer, type FilePosition } from "./FileViewerContext";
import { isFilePositionPending } from "./filePositionState";
import {
  createContext,
  isValidElement,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type RefObject,
  type UIEvent,
} from "react";
import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "lucide-react";
import { queryIdentity, useWorkbenchWorkspace } from "@/lib/workbenchWorkspace";
import type { BundledLanguage, ThemedToken } from "shiki";
import { highlightCode } from "@/components/ai-elements/code-block";
import { normalizeExplicitMathDelimiters } from "@/components/ai-elements/mathMarkdown";
import { preserveFenceEnding } from "./markdownFence";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkEmoji from "remark-emoji";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { rehypeGithubAlerts } from "rehype-github-alerts";
import rehypeSlug from "rehype-slug";
import { createMathPlugin } from "@streamdown/math";
import { ExternalPreviewLink } from "./ExternalPreviewLink";
import type { Comment } from "@/hooks/useComments";
import type { FileViewerAttachment } from "./FileViewer";
import {
  type FileContentResponse,
  fileContentToBlob,
  type useFileContent,
} from "@/hooks/useFileContent";
import { useCanEdit } from "@/hooks/usePermissions";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/notifications";
import { isWorkspaceRelativeSrc, resolveWorkspacePath } from "./TipTapWorkspaceImage";
import {
  type ActiveSelection,
  type SaveStatusChange,
  capturedFileFormat,
  detectLang,
  getSelectionOffsets,
  indexToLine,
  isBinaryPath,
  isImageFile,
  isModelFile,
  isNotebookPath,
  isPdfFile,
  lineOverlapsSelection,
} from "./codeViewerHelpers";
import { useScrollRestore } from "./useScrollRestore";
import { PreviewSearchBar } from "./PreviewSearchBar";
import { renderLineTokens } from "./codeViewerRendering";
import { TruncatedBanner } from "./TruncatedBanner";
import { ZoomableImage } from "@/components/ImageLightbox";
import { hasCommandModifier } from "@/lib/hotkeys";
import { MarkdownTableOfContents } from "./MarkdownTableOfContents";
import { VideoPlayer } from "@/components/VideoPlayer";
import { isVideoFile } from "@/lib/video";

// Lazy-load Monaco so small Markdown and preview surfaces avoid its bundle.
const MonacoCodeEditor = lazy(() =>
  import("./MonacoCodeEditor").then((m) => ({ default: m.MonacoCodeEditor })),
);
const MarkdownRichTextViewer = lazy(() =>
  import("./MarkdownRichTextViewer").then((m) => ({ default: m.MarkdownRichTextViewer })),
);
const NotebookPreview = lazy(() =>
  import("./NotebookPreview").then((m) => ({ default: m.NotebookPreview })),
);
const HtmlCommentViewer = lazy(() =>
  import("./HtmlCommentViewer").then((m) => ({ default: m.HtmlCommentViewer })),
);
const ArtifactFrame = lazy(() =>
  import("@/artifacts/ArtifactFrame").then((m) => ({ default: m.ArtifactFrame })),
);
const MermaidPreview = lazy(() =>
  import("./MermaidPreview").then((m) => ({ default: m.MermaidPreview })),
);
const VIEWER_LOADING = <ContentSkeleton label="Loading file…" rows={3} />;

// react-pdf + pdf.js (worker) is heavy; load it only when a PDF is actually
// viewed so it never enters the initial bundle.
const PdfViewer = lazy(() => import("./PdfViewer").then((m) => ({ default: m.PdfViewer })));

// three.js (+ its loaders) is heavy; load the 3D model viewer only when a
// model file is actually opened so it stays out of the main bundle (same
// lazy strategy as Monaco).
const ModelViewer = lazy(() => import("./ModelViewer").then((m) => ({ default: m.ModelViewer })));

// ---------------------------------------------------------------------------
// MarkdownPreview — read-only render of Markdown content via react-markdown + GFM
// ---------------------------------------------------------------------------

// Width of the line-number gutter — must match the `w-12` Tailwind class on the gutter div.
const GUTTER_WIDTH = 48;
const EMPTY_COMMENTS: Comment[] = [];

// Same TeX math config as chat (see streamdown-security.ts): only `$$…$$` opens
// math so a lone `$` stays prose. Wraps remark-math + rehype-katex, whose plugin
// tuples slot straight into react-markdown, so the preview renders formulas the
// way the chat surface already does.
const MATH_PLUGIN = createMathPlugin({ singleDollarTextMath: false });

// GFM covers tables, task lists, strikethrough, and autolinks; remark-emoji
// renders GitHub-style `:shortcode:` emoji as their unicode glyphs so docs read
// the same here as on GitHub. remark-math parses `$$…$$` into math nodes.
const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkEmoji, MATH_PLUGIN.remarkPlugin];

// rehype-github-alerts turns `> [!NOTE]` blockquotes into GitHub's
// `<div class="markdown-alert markdown-alert-note">…` callout markup (GFM
// itself leaves them as plain blockquotes). We keep only the alert's div/p
// classes and drop its inline <svg> octicon in sanitize below; the icon is
// redrawn from CSS (see `.markdown-alert` in index.css) so the sanitized
// output stays a tiny, fixed class surface rather than arbitrary SVG.
const ALERT_CLASS = /^markdown-alert(-\w+)?$/;
const ALERT_TITLE_CLASS = /^markdown-alert-title$/;
// Extend the default (GitHub-derived) sanitize schema minimally: allow `class`
// on the alert wrapper div (markdown-alert*) and its title p (markdown-alert-
// title) only for those exact tokens. Everything else — <script>, event
// handlers, javascript: URLs, arbitrary classes — is still stripped, so raw
// HTML in a .md file stays safe to render inline. Keep hast-util-sanitize's
// default `clobberPrefix: "user-content-"`: heading IDs derive from untrusted
// markdown (rehype-slug), and the prefix keeps them from clobbering named DOM
// access or app-owned ids. The TOC reads `el.id` off the rendered DOM, so it
// works regardless of the prefix.
// Allow common img attributes (alt, width, height, align, valign) that GitHub supports.
const MARKDOWN_SANITIZE_SCHEMA = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    div: [...(defaultSchema.attributes?.div ?? []), ["className", ALERT_CLASS]],
    p: [...(defaultSchema.attributes?.p ?? []), ["className", ALERT_TITLE_CLASS]],
    img: [...(defaultSchema.attributes?.img ?? []), "alt", "width", "height", "align", "valign"],
  },
};

// Markdown files routinely embed raw HTML that GitHub renders — <details>,
// <sub>/<sup>, <kbd>, <br>, <div align>, inline <img> — which react-markdown
// drops by default, showing the escaped tags as literal text. rehype-raw parses
// that HTML; rehype-sanitize then strips anything unsafe (<script>, event
// handlers, javascript: URLs) so this stays safe to render inline without an
// iframe. Order matters: alerts transform before sanitize, slug adds IDs to
// headings, and sanitize runs after raw parsing and GFM — only KaTeX comes
// later, rendering math from the already-sanitized tree.
const MARKDOWN_REHYPE_PLUGINS: Options["rehypePlugins"] = [
  preserveFenceEnding,
  rehypeRaw,
  rehypeSlug,
  rehypeGithubAlerts,
  [rehypeSanitize, MARKDOWN_SANITIZE_SCHEMA],
  // After sanitize: sanitize neutralises the untrusted markdown/HTML, leaving the
  // `language-math` code nodes as plain text; KaTeX then renders that trusted
  // output. Running KaTeX before sanitize would strip its MathML/spans as unknown.
  MATH_PLUGIN.rehypePlugin,
];

// Tailwind Preflight applies `img { height: auto }`, which overrides the HTML
// `width`/`height` *attributes* (presentational hints lose to any author CSS).
// GitHub honors explicit dimensions, so mirror them onto an inline style —
// which does win the cascade — for the one image being rendered. This runs
// after sanitize (React components render the already-sanitized tree), so it
// adds no attack surface. Only literal integer pixel values are forwarded.
// Path of the previewed file, so a relative link resolves against its directory.
/** The browser retains its previous decoded image while a replacement source loads. */
function MarkdownPreviewImage({
  onLoad,
  onError,
  style,
  ...props
}: ComponentPropsWithoutRef<"img">) {
  const [ready, setReady] = useState(false);
  const preparing = !!props.src && !ready;
  return (
    <span
      className="relative inline-block max-w-full"
      aria-busy={preparing || undefined}
      style={preparing ? { width: style?.width ?? 160, height: style?.height ?? 128 } : undefined}
    >
      <img
        {...props}
        style={style}
        onLoad={(event) => {
          setReady(true);
          onLoad?.(event);
        }}
        onError={(event) => {
          setReady(true);
          onError?.(event);
        }}
      />
      {preparing && (
        <ContentSkeleton
          label="Loading image…"
          rows={3}
          className="pointer-events-none absolute inset-0 bg-muted"
        />
      )}
    </span>
  );
}

const MarkdownPreviewPathContext = createContext<string | null>(null);

/**
 * Anchor for the Markdown preview. A link to another workspace file (`notes.md`,
 * `../docs/`) opens in the FileViewer: as a plain anchor the browser resolves it
 * against the app URL (`/c/<id>` → `/c/notes.md`) and loads a session that
 * doesn't exist. URLs and `mailto:` links open outside the app window (see
 * ExternalPreviewLink); in-page `#` links keep their href.
 */
function MarkdownPreviewLink({
  href,
  children,
  node: _node,
  ...props
}: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const openFile = useFileViewer();
  const filePath = useContext(MarkdownPreviewPathContext);
  if (href && !isWorkspaceRelativeSrc(href)) {
    return (
      <ExternalPreviewLink href={href} {...props}>
        {children}
      </ExternalPreviewLink>
    );
  }
  if (!href || href.startsWith("#")) {
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  }
  const target = filePath === null ? "" : resolveWorkspacePath(filePath, href);
  if (!openFile || !target) {
    return (
      <span className={props.className} title={href}>
        {children}
      </span>
    );
  }
  // No href, so a modified or middle click can't open the bogus app URL either.
  return (
    <a
      {...props}
      role="button"
      tabIndex={0}
      title={props.title ?? href}
      className={cn("cursor-pointer", props.className)}
      onClick={() => openFile(target)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openFile(target);
        }
      }}
    >
      {children}
    </a>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  a: MarkdownPreviewLink,
  pre({ children, ...props }) {
    const child = isValidElement(children) ? children : null;
    if (
      isValidElement<{ className?: string; children?: ReactNode }>(child) &&
      // Match case-insensitively so a cased fence (```Mermaid) renders a diagram
      // in the read-only preview too, matching the editor's detection.
      child.props.className?.split(/\s+/).some((c) => c.toLowerCase() === "language-mermaid")
    ) {
      return (
        <Suspense fallback={VIEWER_LOADING}>
          <MermaidPreview source={String(child.props.children ?? "")} />
        </Suspense>
      );
    }
    return <pre {...props}>{children}</pre>;
  },
  img({ node: _node, width, height, style, ...props }) {
    const px = (v: string | number | undefined) =>
      typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v)) ? `${v}px` : undefined;
    const sized = {
      ...style,
      width: px(width) ?? style?.width,
      height: px(height) ?? style?.height,
    };
    return <MarkdownPreviewImage {...props} style={sized} />;
  },
};

export function MarkdownPreview({
  content,
  path,
  rootRef,
  onScroll,
  tocOpen,
  onTocOpenChange,
  commentActions,
}: {
  commentActions?: {
    conversationId: string;
    onSetActiveSelection: CodeViewerProps["onSetActiveSelection"];
  };
  content: string;
  /** Workspace path of the previewed file, e.g. ``"docs/README.md"``. */
  path: string | null;
  rootRef?: RefObject<HTMLDivElement | null>;
  onScroll?: (event: UIEvent<HTMLElement>) => void;
  tocOpen: boolean;
  onTocOpenChange: (open: boolean) => void;
}) {
  // Rewrite explicit TeX delimiters (`\(…\)`, `\[…\]`) to `$$…$$` before
  // rendering, the same as chat, so agent-authored formulas render here too;
  // remark-math only honours `$` delimiters. Safe outside code/existing math.
  const normalized = useMemo(() => {
    const offsets: number[] = [];
    return { text: normalizeExplicitMathDelimiters(content, offsets), offsets };
  }, [content]);
  const rehype = useMemo(
    () => [...(MARKDOWN_REHYPE_PLUGINS ?? []), previewSourceMarkers(content, normalized.offsets)],
    [content, normalized.offsets],
  );
  const localRoot = useRef<HTMLDivElement>(null);
  const previewRoot = rootRef ?? localRoot;
  const canComment = useCanEdit(commentActions?.conversationId ?? "");
  const [selected, setSelected] = useState<ReturnType<typeof renderedMarkdownSelection>>(null);
  useEffect(() => {
    const update = () => {
      if (document.activeElement?.closest("[data-file-selection-menu]")) return;
      if (commentActions && canComment && previewRoot.current)
        setSelected(renderedMarkdownSelection(previewRoot.current, content));
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [commentActions, canComment, previewRoot, content]);
  useEffect(() => setSelected(null), [content, path]);

  return (
    <div className="flex h-full">
      <div
        ref={previewRoot}
        onMouseUp={() => {
          if (commentActions && canComment && previewRoot.current)
            setSelected(renderedMarkdownSelection(previewRoot.current, content));
        }}
        onKeyUp={() => {
          if (commentActions && canComment && previewRoot.current)
            setSelected(renderedMarkdownSelection(previewRoot.current, content));
        }}
        onScroll={(event) => {
          setSelected(null);
          onScroll?.(event);
        }}
        data-preview-scroll
        className="markdown-preview flex-1 px-6 py-4 overflow-auto prose dark:prose-invert prose-sm max-w-none"
      >
        <MarkdownPreviewPathContext.Provider value={path}>
          <ReactMarkdown
            remarkPlugins={MARKDOWN_REMARK_PLUGINS}
            rehypePlugins={rehype}
            components={MARKDOWN_COMPONENTS}
          >
            {normalized.text}
          </ReactMarkdown>
        </MarkdownPreviewPathContext.Provider>
      </div>
      {selected && commentActions && (
        <FileSelectionMenu
          x={selected.rect.x}
          y={selected.rect.y}
          getText={() => selected.text}
          onComment={() =>
            commentActions.onSetActiveSelection({
              start_index: selected.start_index,
              end_index: selected.end_index,
              anchor_content: selected.anchor_content,
            })
          }
          onClose={() => setSelected(null)}
        />
      )}
      {tocOpen && (
        <aside className="w-64 shrink-0">
          <MarkdownTableOfContents
            content={content}
            containerRef={rootRef}
            open={tocOpen}
            onClose={() => onTocOpenChange(false)}
          />
        </aside>
      )}
    </div>
  );
}

// Markdown / notebook preview with find-in-file. The preview is React-owned
// DOM, so PreviewSearchBar highlights matches via the CSS Custom Highlight API
// (no node mutation). `contentVersion` = content string, so the match ranges
// recompute when the rendered document changes.
function PreviewWithSearch({
  content,
  path,
  isNotebook,
  truncated,
  searchOpen,
  onSearchHandled,
  searchInputRef,
  scrollKey,
  scrollReady,
  tocOpen,
  onTocOpenChange,
  commentActions,
}: {
  content: string;
  /** Workspace path of the previewed file, for resolving relative links. */
  path: string | null;
  isNotebook: boolean;
  truncated: boolean;
  searchOpen: boolean;
  onSearchHandled: () => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  /** Persist/restore the preview's scroll position under this cache key. */
  scrollKey: string | null;
  /** True once the file content backing the preview is present. */
  scrollReady: boolean;
  tocOpen: boolean;
  onTocOpenChange: (open: boolean) => void;
  commentActions?: {
    conversationId: string;
    onSetActiveSelection: CodeViewerProps["onSetActiveSelection"];
  };
}) {
  const previewRef = useRef<HTMLDivElement>(null);
  // The preview div (not the FileViewer content area) is the real scroller
  // here, so scroll persistence attaches to it directly.
  const handleScroll = useScrollRestore(previewRef, scrollKey, scrollReady);
  const bar = (
    <PreviewSearchBar
      containerRef={previewRef}
      contentVersion={content}
      open={searchOpen}
      onClose={onSearchHandled}
      inputRef={searchInputRef}
    />
  );
  const preview = isNotebook ? (
    <NotebookPreview content={content} rootRef={previewRef} onScroll={handleScroll} />
  ) : (
    <MarkdownPreview
      content={content}
      path={path}
      rootRef={previewRef}
      onScroll={handleScroll}
      tocOpen={tocOpen}
      onTocOpenChange={onTocOpenChange}
      commentActions={commentActions}
    />
  );
  // The find bar sits above the preview; a truncated preview also shows the
  // banner. The bar renders nothing when closed, so layout is unchanged then.
  return (
    <div className="flex h-full flex-col">
      {bar}
      {truncated && <TruncatedBanner />}
      <div className="min-h-0 flex-1">{preview}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ImageViewer — render an image file via a blob URL
// ---------------------------------------------------------------------------

// A subtle checkerboard so transparent regions of PNG/WebP/SVG are visible
// against either light or dark backgrounds.
const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, rgba(128,128,128,0.15) 25%, transparent 25%)," +
    "linear-gradient(-45deg, rgba(128,128,128,0.15) 25%, transparent 25%)," +
    "linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.15) 75%)," +
    "linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.15) 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0",
};

function ImageViewer({
  data,
  path,
  attachment,
}: {
  data: FileContentResponse;
  path: string;
  attachment?: FileViewerAttachment;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [errored, setErrored] = useState(false);
  const blobUrl = attachment?.blobUrl;

  // Create the object URL in an effect and revoke it on cleanup so the blob is
  // released when the file changes or the viewer unmounts (avoids a leak).
  useEffect(() => {
    // A truncated image is a partial (corrupt) byte stream — mounting it would
    // flash a broken-image icon before onError fires. Skip the blob and go
    // straight to the error/banner UI.
    if (data.truncated) {
      setUrl(null);
      setErrored(true);
      return;
    }
    setErrored(false);
    if (blobUrl) {
      setUrl(blobUrl);
      return;
    }
    const objectUrl = URL.createObjectURL(fileContentToBlob(data));
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [data, blobUrl]);

  const filename = path.split("/").pop() ?? path;

  const body = errored ? (
    <div className="flex items-center justify-center p-8 text-muted-foreground text-ui">
      {data.truncated
        ? "Image is too large to preview (truncated by the server)."
        : "Unable to render image."}
    </div>
  ) : (
    <div className="flex h-full min-h-0 flex-1 items-center justify-center overflow-auto p-4 [&>button]:max-h-full">
      {url && (
        <ZoomableImage
          src={url}
          alt={filename}
          onError={() => setErrored(true)}
          onDownload={attachment?.download}
          className="max-h-full max-w-full cursor-zoom-in object-contain"
          style={CHECKERBOARD_STYLE}
        />
      )}
    </div>
  );

  if (!data.truncated) return body;
  return (
    <div className="flex h-full flex-col">
      <TruncatedBanner />
      {body}
    </div>
  );
}

// ---------------------------------------------------------------------------
// CodeViewer — syntax-highlighted file body with interleaved comment threads
// ---------------------------------------------------------------------------

export interface CodeViewerProps {
  attachment?: FileViewerAttachment;
  position?: FilePosition;
  onCopyLineLink?: (line: number) => void;
  pdfDestination?: PdfDestination;
  onPdfPageChange?: (page: number) => void;
  conversationId: string;
  path: string;
  fileQuery: Pick<
    ReturnType<typeof useFileContent>,
    "data" | "isLoading" | "isError" | "isSuccess" | "error"
  >;
  mediaReload?: number;
  comments: Comment[];
  /** Addressed comments are available for temporarily revealing a selected anchor. */
  addressedComments?: Comment[];
  /** Highlights the selection range in the code. */
  activeSelection: ActiveSelection | null;
  /**
   * Called when the user finishes a text selection or clicks a comment
   * indicator. Passes the absolute offsets and anchor text so the parent
   * can open the CommentsPanel.
   */
  onSetActiveSelection: (
    sel: { start_index: number; end_index: number; anchor_content: string } | null,
  ) => void;
  panelOpen: boolean;
  /** Stop media in a hidden rail without unmounting unsaved editor state. */
  mediaActive?: boolean;
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;
  /**
   * Bumped by FileViewer on each Cmd+F. Forwarded to the Monaco editor so a
   * press with the find widget already open refocuses its input.
   */
  searchFocusNonce?: number;
  searchInputRef: RefObject<HTMLInputElement | null>;
  viewMode: "editor" | "preview" | "source" | "diff";
  /** FileViewer keeps this choice stable across autosaves for the current file. */
  markdownSourceFallback: boolean;
  wrapLines?: boolean;
  onDirtyChange?: (isDirty: boolean) => void;
  /** Reports the active editor's autosave state to the file header. */
  onSaveStatusChange?: SaveStatusChange;
  /** Forwarded to MarkdownRichTextViewer → MarkdownCommentPlugin. */
  pendingBodyRef?: RefObject<string>;
  /** Whether the TOC panel is open (for markdown preview). */
  tocOpen?: boolean;
  /** Callback to toggle TOC panel. */
  onTocToggle?: () => void;
  /**
   * Switches a markdown file to the rich-text editor. When set, the rendered
   * preview shows a banner pointing users there for commenting (the preview
   * itself can't anchor text-selection comments).
   */
  onRequestEditMode?: () => void;
}

export function CodeViewer(props: Parameters<typeof CodeViewerContent>[0]) {
  const workspace = useWorkbenchWorkspace();
  const value = useMemo(
    () => ({
      conversationId: props.conversationId,
      path: props.path,
      workspaceRoot: workspace?.root ?? null,
    }),
    [props.conversationId, props.path, workspace?.root],
  );
  return (
    <FileSelectionScope value={value}>
      <Suspense fallback={VIEWER_LOADING}>
        <CodeViewerContent {...props} />
      </Suspense>
    </FileSelectionScope>
  );
}
function CodeViewerContent({
  attachment,
  position,
  onCopyLineLink,
  pdfDestination,
  onPdfPageChange,
  conversationId,
  path,
  fileQuery,
  mediaReload,
  comments,
  addressedComments = EMPTY_COMMENTS,
  activeSelection,
  onSetActiveSelection,
  panelOpen,
  mediaActive = panelOpen,
  searchOpen,
  setSearchOpen,
  searchFocusNonce,
  searchInputRef,
  viewMode,
  markdownSourceFallback,
  wrapLines = false,
  onDirtyChange,
  onSaveStatusChange,
  pendingBodyRef,
  tocOpen = false,
  onTocToggle,
}: CodeViewerProps) {
  const workspace = useWorkbenchWorkspace();
  const resourceIdentity = queryIdentity(workspace, conversationId);
  const canEdit = useCanEdit(conversationId);
  const activeCommentId = activeSelection?.comment_id;
  const previewComments = useMemo(
    () => [...comments, ...addressedComments.filter((c) => c.id === activeCommentId)],
    [comments, addressedComments, activeCommentId],
  );

  const [tokenLines, setTokenLines] = useState<ThemedToken[][] | null>(null);

  // Find-in-file state — hooks must appear before early returns.
  const [searchQuery, setSearchQuery] = useState("");
  const [currentMatchIdx, setCurrentMatchIdx] = useState(0);
  const matchLineRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  // Floating "Add Comment" button state — viewport coordinates.
  const [selectionAnchor, setSelectionAnchor] = useState<{
    x: number;
    y: number;
    start_index: number;
    end_index: number;
    anchor_content: string;
  } | null>(null);

  const codeContainerRef = useRef<HTMLDivElement>(null);
  // Set to true by Cmd/Ctrl+A so the copy handler can write raw content
  // (preserving newlines and excluding gutter line numbers).
  const selectAllPendingRef = useRef(false);
  // Stable refs so the mouseup handler can access current values without
  // being recreated on every change (avoids stale closure bugs).
  const commentsRef = useRef(comments);
  useEffect(() => {
    commentsRef.current = comments;
  }, [comments]);
  const onSetActiveSelectionRef = useRef(onSetActiveSelection);
  useEffect(() => {
    onSetActiveSelectionRef.current = onSetActiveSelection;
  }, [onSetActiveSelection]);
  const canEditRef = useRef(canEdit);
  useEffect(() => {
    canEditRef.current = canEdit;
  }, [canEdit]);

  const content = fileQuery.data?.content ?? "";
  // Server returns only a prefix for very large files. Editing + saving a
  // truncated buffer would overwrite the rest of the real file, so editors
  // must drop to read-only when this is set.
  const truncated = fileQuery.data?.truncated ?? false;
  const filename = attachment?.filename ?? path;
  const captured = attachment && capturedFileFormat(filename, fileQuery.data?.content_type);
  const lang = captured?.lang ?? detectLang(path);
  const mime = captured ? captured.mime : fileQuery.data?.content_type;
  const isImage =
    isImageFile(filename, mime) &&
    !(captured?.svg && viewMode === "source" && fileQuery.data?.encoding === "utf-8");
  // Large Markdown shares the virtualized code editor and its save/permission rules.
  const showMonaco =
    markdownSourceFallback ||
    (lang === "markdown"
      ? viewMode === "source" && (canEdit || !!attachment)
      : viewMode !== "preview");
  // HTML, markdown, and notebook previews render through their own surfaces and
  // never read the Shiki tokens, so skipping them avoids a wasted full-file pass.
  const isHtmlPreview = viewMode === "preview" && lang === "html";
  const isMarkdownOrNotebookPreview =
    viewMode === "preview" &&
    ((lang === "markdown" && !markdownSourceFallback) || isNotebookPath(filename));
  const isRenderedPreview = isHtmlPreview || isMarkdownOrNotebookPreview || isImage;
  // Only the Shiki DOM path needs the per-line split; skip it for Monaco and
  // rendered previews, which never render these lines.
  const rawLines = useMemo(
    () => (showMonaco || isRenderedPreview ? [] : content.split("\n")),
    [content, showMonaco, isRenderedPreview],
  );

  // The cited line (or range) highlighted in the Shiki view, clamped to the file.
  const citedLines = position
    ? {
        start: Math.min(Math.max(1, position.line), rawLines.length),
        end: Math.min(Math.max(position.line, position.endLine ?? position.line), rawLines.length),
      }
    : null;

  const revealedPositionRef = useRef<FilePosition | undefined>(undefined);
  useEffect(() => {
    if (
      !position ||
      !isFilePositionPending(position) ||
      showMonaco ||
      viewMode !== "source" ||
      !fileQuery.isSuccess
    )
      return;
    if (revealedPositionRef.current === position) return;
    const index = Math.min(Math.max(1, position.line), rawLines.length) - 1;
    const line = matchLineRefs.current.get(index);
    if (!line) return;
    line.scrollIntoView({ block: "center" });
    revealedPositionRef.current = position;
  }, [position, showMonaco, viewMode, fileQuery.isSuccess, rawLines]);

  // Kick off Shiki highlighting whenever content or language changes.
  useEffect(() => {
    if (showMonaco) return; // Monaco does its own highlighting.
    if (viewMode === "editor" && lang === "markdown") return;
    if (isRenderedPreview) {
      // Drop stale tokens so a later switch to source view can't briefly render
      // the previous file's highlighted text.
      setTokenLines(null);
      return;
    }
    let cancelled = false;
    setTokenLines(null);
    if (!content) return;
    const cached = highlightCode(content, lang as BundledLanguage, (result) => {
      if (!cancelled) setTokenLines(result.tokens);
    });
    if (cached) setTokenLines(cached.tokens);
    return () => {
      cancelled = true;
    };
  }, [content, lang, viewMode, showMonaco, isRenderedPreview]);

  // Scroll to the line containing the active selection when it changes
  // (e.g. user clicked a comment in the panel).
  useEffect(() => {
    if (activeSelection == null) return;
    const lineNum = indexToLine(activeSelection.start_index, rawLines);
    matchLineRefs.current.get(lineNum - 1)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeSelection]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setCurrentMatchIdx(0);
  }, [searchQuery]);
  useEffect(() => {
    if (!searchOpen) setSearchQuery("");
  }, [searchOpen]);

  // Scroll the current search match into view.
  useEffect(() => {
    if (!searchQuery.trim()) return;
    const matches = rawLines
      .map((line, i) => (line.toLowerCase().includes(searchQuery.toLowerCase()) ? i : -1))
      .filter((i) => i !== -1);
    if (matches.length === 0) return;
    const idx = matches[currentMatchIdx % matches.length];
    matchLineRefs.current.get(idx)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [searchQuery, currentMatchIdx]); // eslint-disable-line react-hooks/exhaustive-deps

  const isMarkdownEditor =
    !attachment && viewMode === "editor" && lang === "markdown" && !markdownSourceFallback;
  const canUseTextSearch =
    !isHtmlPreview &&
    !isVideoFile(filename, mime) &&
    !captured?.audio &&
    !isBinaryPath(filename) &&
    fileQuery.data?.encoding !== "base64" &&
    !(fileQuery.data && (isImage || isPdfFile(filename, mime) || isModelFile(filename, mime)));

  // Markdown editor mode has its own find bar (MarkdownSearchBar), driven by the
  // shared `searchOpen` toggle. Cmd+F opens it and Escape closes it; the bar
  // also handles Escape while its input is focused, but this covers the case
  // where focus is in the editor body.
  useEffect(() => {
    if (!panelOpen || !isMarkdownEditor || !canUseTextSearch) return;
    const handler = (e: KeyboardEvent) => {
      if (hasCommandModifier(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        if (e.defaultPrevented || e.isComposing) return;
        const context = getFindContext();
        if (context && context.region !== "file") return;
        e.preventDefault();
        setSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus(), 0);
      } else if (e.key === "Escape" && searchOpen) {
        e.preventDefault();
        setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [panelOpen, isMarkdownEditor, canUseTextSearch, searchOpen, setSearchOpen, searchInputRef]);

  // Open search on Cmd+F / Ctrl+F in the Shiki source view.
  useEffect(() => {
    // Skip in Monaco mode (Monaco owns Cmd+F) and markdown editor mode (handled
    // above with its own find bar).
    if (!panelOpen || isMarkdownEditor || showMonaco || !canUseTextSearch) return;
    const handler = (e: KeyboardEvent) => {
      if (hasCommandModifier(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        if (e.defaultPrevented || e.isComposing) return;
        const context = getFindContext();
        if (context && context.region !== "file") return;
        e.preventDefault();
        setSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus(), 0);
      } else if ((e.metaKey || e.ctrlKey) && e.key === "a") {
        const container = codeContainerRef.current;
        if (!container) return;
        // Don't intercept when an input or textarea has focus (let the browser handle it).
        const active = document.activeElement;
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
        e.preventDefault();
        const selection = window.getSelection();
        if (!selection) return;
        const range = document.createRange();
        range.selectNodeContents(container);
        selection.removeAllRanges();
        selection.addRange(range);
        selectAllPendingRef.current = true;
      } else if (e.key === "Escape" && searchOpen) {
        e.preventDefault();
        setSearchOpen(false);
        setSearchQuery("");
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    panelOpen,
    isMarkdownEditor,
    showMonaco,
    canUseTextSearch,
    searchOpen,
    setSearchOpen,
    searchInputRef,
  ]);

  // In Monaco mode the custom search bar isn't rendered; the editor mirrors its
  // native find widget to `searchOpen` (open when set, close when cleared). This
  // resets the flag when find is closed from within Monaco (Escape or the
  // widget's ✕) so the toolbar toggle stays in sync with the visible widget.
  const handleSearchHandled = useCallback(() => setSearchOpen(false), [setSearchOpen]);

  // Show "Add Comment" button after the user finishes a text selection
  // within the code container. A plain click (collapsed selection) clears
  // the active comment highlight unless the user clicked a comment gutter icon.
  useEffect(() => {
    const container = codeContainerRef.current;
    if (!container) return;
    const handleMouseUp = (e: MouseEvent) => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);

      if (sel.isCollapsed) {
        // Plain click — gutter onClick handles its own comments; skip here.
        if ((e.target as Element).closest("[data-gutter-comment]")) return;
        // Check if the caret landed inside a comment range.
        if (container.contains(range.commonAncestorContainer)) {
          const offsets = getSelectionOffsets(range, container, rawLines);
          if (offsets) {
            const clicked = commentsRef.current.find(
              (c) => c.start_index <= offsets.start_index && offsets.start_index < c.end_index,
            );
            if (clicked) {
              onSetActiveSelectionRef.current({
                start_index: clicked.start_index,
                end_index: clicked.end_index,
                anchor_content: clicked.anchor_content ?? "",
              });
              return;
            }
          }
        }
        onSetActiveSelectionRef.current(null);
        return;
      }

      // Non-collapsed selection — show the "Add Comment" button.
      if (!canEditRef.current) return;
      if (!container.contains(range.commonAncestorContainer)) return;
      const anchor_content = sel.toString();
      if (!anchor_content.trim()) return;
      const offsets = getSelectionOffsets(range, container, rawLines);
      if (!offsets) return;
      // Use the first client rect so multi-line selections anchor to the
      // start of the selection rather than the bounding box of all lines.
      const firstRect = range.getClientRects()[0] ?? range.getBoundingClientRect();
      // Left-align with the selection start, but never inside the gutter.
      const containerLeft = container.getBoundingClientRect().left;
      setSelectionAnchor({
        x: Math.max(firstRect.left, containerLeft + GUTTER_WIDTH),
        y: firstRect.top - 6,
        ...offsets,
        anchor_content,
      });
    };
    container.addEventListener("mouseup", handleMouseUp);
    return () => container.removeEventListener("mouseup", handleMouseUp);
  }, [rawLines]);

  // Dismiss the floating buttons on any mousedown outside of them, or on any
  // scroll. Both the "Add comment" and "Attach to agent" buttons must be
  // exempted from the mousedown dismiss — otherwise a click on "Attach to
  // agent" clears the anchor and unmounts the portal before its own onClick
  // runs. The buttons are ``position: fixed`` at captured viewport coords, so
  // a scroll leaves them hovering over unrelated lines while the anchor's
  // char offsets still point at the original selection; clear on scroll
  // (capture phase, since scroll doesn't bubble) so a stale span can't be
  // attached. Monaco does the equivalent via ``onDidScrollChange``.
  useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest("[data-add-comment-btn], [data-attach-agent-btn]")) {
        setSelectionAnchor(null);
      }
    };
    const handleScroll = () => setSelectionAnchor(null);
    document.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, []);

  // Switching renderer (Shiki↔Monaco), view mode (preview↔editor), or file
  // invalidates the captured viewport coords + char offsets, so drop the
  // floating buttons rather than re-render them at a stale position.
  useEffect(() => {
    setSelectionAnchor(null);
  }, [showMonaco, viewMode, path]);

  // When Cmd/Ctrl+A selected the entire container, intercept the copy event
  // and write the raw file content so line numbers and flex-layout artifacts
  // are excluded and newlines are preserved exactly.
  useEffect(() => {
    const handleCopy = (e: ClipboardEvent) => {
      if (!selectAllPendingRef.current) return;
      selectAllPendingRef.current = false;
      e.preventDefault();
      e.clipboardData?.setData("text/plain", content);
    };
    // Clear the flag on any mousedown so a manual selection won't accidentally
    // trigger the raw-content override.
    const clearFlag = () => {
      selectAllPendingRef.current = false;
    };
    document.addEventListener("copy", handleCopy);
    document.addEventListener("mousedown", clearFlag);
    return () => {
      document.removeEventListener("copy", handleCopy);
      document.removeEventListener("mousedown", clearFlag);
    };
  }, [content]);

  if (!attachment && isVideoFile(path, fileQuery.data?.content_type)) {
    if (!mediaActive) return null;
    return (
      <div className="flex h-full items-center justify-center overflow-auto p-4">
        <VideoPlayer
          reloadRevision={mediaReload}
          conversationId={conversationId}
          path={path}
          title={path.split("/").pop() ?? path}
        />
      </div>
    );
  }
  if (fileQuery.isLoading) {
    return <ContentSkeleton label="Loading file…" rows={3} />;
  }
  if (fileQuery.isError && !fileQuery.data) {
    return (
      <div className="p-8 text-destructive text-ui">
        Error loading file:{" "}
        {fileQuery.error instanceof Error ? fileQuery.error.message : String(fileQuery.error)}
      </div>
    );
  }
  if (attachment && (isVideoFile(filename, mime) || captured?.audio)) {
    if (!mediaActive) return null;
    if (!attachment.blobUrl) return VIEWER_LOADING;
    const mediaProps = {
      "aria-label": filename,
      src: attachment.blobUrl,
      controls: true,
      controlsList: "nodownload",
      onError: () => toast.error("Playback unavailable. Download the file to open it locally."),
    };
    return (
      <div className="flex h-full items-center justify-center overflow-auto p-4">
        {captured?.audio ? (
          <audio {...mediaProps} className="w-full" />
        ) : (
          <video {...mediaProps} playsInline className="max-h-full max-w-full" />
        )}
      </div>
    );
  }
  if (fileQuery.data && isImage) {
    return <ImageViewer key={path} data={fileQuery.data} path={filename} attachment={attachment} />;
  }
  if (fileQuery.data && isPdfFile(filename, mime)) {
    return (
      <Suspense fallback={<ContentSkeleton label="Loading file…" rows={3} />}>
        <PdfViewer
          active={mediaActive}
          destination={pdfDestination}
          onPageChange={onPdfPageChange}
          data={fileQuery.data}
          conversationId={conversationId}
          comments={previewComments}
          activeSelection={activeSelection}
          onSetActiveSelection={onSetActiveSelection}
        />
      </Suspense>
    );
  }
  if (fileQuery.data && isModelFile(filename, mime)) {
    return (
      <Suspense fallback={<ContentSkeleton label="Loading 3D preview…" rows={3} />}>
        <ModelViewer data={fileQuery.data} path={filename} active={mediaActive} />
      </Suspense>
    );
  }
  if (fileQuery.data?.encoding === "base64" || isBinaryPath(filename)) {
    return (
      <div className="flex items-center justify-center p-8 text-muted-foreground text-ui">
        Preview not available for binary files.
      </div>
    );
  }

  if (isMarkdownEditor) {
    return (
      <MarkdownRichTextViewer
        content={content}
        conversationId={conversationId}
        path={path}
        isSettled={fileQuery.isSuccess}
        truncated={truncated}
        onDirtyChange={onDirtyChange}
        onSaveStatusChange={onSaveStatusChange}
        comments={comments}
        activeSelection={activeSelection}
        onSetActiveSelection={onSetActiveSelection}
        pendingBodyRef={pendingBodyRef}
        searchOpen={searchOpen}
        onSearchHandled={handleSearchHandled}
        searchInputRef={searchInputRef}
      />
    );
  }

  // HTML preview gets its own comment-enabled viewer (selection capture +
  // highlights relayed over a bridge into the still-sandboxed iframe), so it
  // owns the truncated banner internally.
  if (isHtmlPreview) {
    if (attachment) {
      return (
        <ArtifactFrame
          html={content}
          identity={attachment.artifactIdentity ?? `${conversationId}:${path}`}
          title={filename}
          hideToolbar
        />
      );
    }
    return (
      <HtmlCommentViewer
        conversationId={conversationId}
        content={content}
        truncated={truncated}
        comments={previewComments}
        activeSelection={activeSelection}
        onSetActiveSelection={onSetActiveSelection}
      />
    );
  }

  if (truncated && isNotebookPath(filename) && viewMode === "preview") {
    return (
      <div className="p-8 text-muted-foreground text-ui">
        This notebook is incomplete. Download the original to view all cells.
      </div>
    );
  }
  if (isMarkdownOrNotebookPreview) {
    const isNotebook = isNotebookPath(filename);
    return (
      <PreviewWithSearch
        content={content}
        path={attachment ? null : path}
        isNotebook={isNotebook}
        truncated={truncated}
        searchOpen={searchOpen}
        onSearchHandled={handleSearchHandled}
        searchInputRef={searchInputRef}
        scrollKey={conversationId && path ? `viewer-preview:${conversationId}:${path}` : null}
        scrollReady={fileQuery.data !== undefined}
        tocOpen={tocOpen}
        onTocOpenChange={(open) => !open && onTocToggle?.()}
        commentActions={
          !isNotebook && !truncated ? { conversationId, onSetActiveSelection } : undefined
        }
      />
    );
  }

  if (showMonaco) {
    return (
      <Suspense fallback={<ContentSkeleton label="Loading file…" rows={3} />}>
        <MonacoCodeEditor
          key={resourceIdentity}
          readOnly={!!attachment || truncated}
          position={position}
          onCopyLineLink={onCopyLineLink}
          content={content}
          conversationId={conversationId}
          path={path}
          isSettled={fileQuery.isSuccess}
          truncated={truncated}
          largeMarkdown={markdownSourceFallback}
          wrapLines={wrapLines}
          onDirtyChange={onDirtyChange}
          onSaveStatusChange={onSaveStatusChange}
          searchOpen={searchOpen}
          searchFocusNonce={searchFocusNonce}
          onSearchHandled={handleSearchHandled}
          comments={comments}
          activeSelection={activeSelection}
          onSetActiveSelection={onSetActiveSelection}
          pendingBodyRef={pendingBodyRef}
        />
      </Suspense>
    );
  }

  // Compute matches for the current search query.
  const matches = searchQuery.trim()
    ? rawLines
        .map((line, i) => (line.toLowerCase().includes(searchQuery.toLowerCase()) ? i : -1))
        .filter((i) => i !== -1)
    : [];
  const safeMatchIdx = matches.length > 0 ? currentMatchIdx % matches.length : 0;

  // Build a map: line number → first comment starting on that line.
  const commentByLine = new Map<number, Comment>();
  for (const c of comments) {
    const ln = indexToLine(c.start_index, rawLines);
    if (!commentByLine.has(ln)) commentByLine.set(ln, c);
  }

  // Precompute absolute start offset of each line for character-level highlighting.
  const lineStarts: number[] = [];
  {
    let off = 0;
    for (const l of rawLines) {
      lineStarts.push(off);
      off += l.length + 1;
    }
  }

  return (
    <>
      {/* Read-only source view (e.g. markdown source) can also be truncated. */}
      {truncated && <TruncatedBanner />}
      {/* Find-in-file search bar */}
      {searchOpen && (
        <div className="focus-field sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-card/90 px-3 py-1.5 backdrop-blur">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matches.length > 0) {
                e.preventDefault();
                if (e.shiftKey) {
                  setCurrentMatchIdx((i) => (i - 1 + matches.length) % matches.length);
                } else {
                  setCurrentMatchIdx((i) => (i + 1) % matches.length);
                }
              }
            }}
            placeholder="Find…"
            className="min-w-0 flex-1 bg-transparent text-sm"
          />
          <span className="shrink-0 text-sm text-muted-foreground">
            {searchQuery.trim()
              ? matches.length > 0
                ? `${safeMatchIdx + 1} / ${matches.length}`
                : "No results"
              : ""}
          </span>
          <HeaderActionButton
            type="button"
            tooltipShortcut={["Shift", "Enter"]}
            aria-label="Previous match"
            disabled={matches.length === 0}
            onClick={() => setCurrentMatchIdx((i) => (i - 1 + matches.length) % matches.length)}
          >
            <ChevronUpIcon className="size-3.5" />
          </HeaderActionButton>
          <HeaderActionButton
            type="button"
            tooltipShortcut={["Enter"]}
            aria-label="Next match"
            disabled={matches.length === 0}
            onClick={() => setCurrentMatchIdx((i) => (i + 1) % matches.length)}
          >
            <ChevronDownIcon className="size-3.5" />
          </HeaderActionButton>
          <HeaderActionButton
            type="button"
            tooltipShortcut={["Esc"]}
            aria-label="Close search"
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery("");
            }}
          >
            <XIcon className="size-3.5" />
          </HeaderActionButton>
        </div>
      )}

      {/* GitHub Light/Dark backgrounds match the shiki themes used by highlightCode */}
      <div
        ref={codeContainerRef}
        className={cn(
          "font-mono text-sm bg-white dark:bg-[#0d1117]",
          !wrapLines && "w-max min-w-full",
        )}
      >
        {rawLines.map((rawLine, idx) => {
          const lineNum = idx + 1;
          const isMatchLine =
            searchQuery.trim() !== "" &&
            rawLines[idx].toLowerCase().includes(searchQuery.toLowerCase());
          const isCurrentMatch = isMatchLine && matches[safeMatchIdx] === idx;
          const commentOnLine = commentByLine.get(lineNum);
          const isActiveRange =
            activeSelection != null &&
            lineOverlapsSelection(
              idx,
              rawLines,
              activeSelection.start_index,
              activeSelection.end_index,
            );
          const tokens = tokenLines?.[idx] ?? null;

          // Column offsets within this line for character-level highlight overlay.
          const lineAbsStart = lineStarts[idx] ?? 0;
          const selStartCol = isActiveRange
            ? Math.max(0, activeSelection!.start_index - lineAbsStart)
            : 0;
          const selEndCol = isActiveRange
            ? Math.min(rawLine.length, activeSelection!.end_index - lineAbsStart)
            : 0;

          // Per-comment overlays for this line (shown whenever comments exist).
          const commentOverlays = comments
            .filter((c) => lineOverlapsSelection(idx, rawLines, c.start_index, c.end_index))
            .map((c) => ({
              id: c.id,
              startCol: Math.max(0, c.start_index - lineAbsStart),
              endCol: Math.min(rawLine.length, c.end_index - lineAbsStart),
              isSelected:
                activeSelection?.start_index === c.start_index &&
                activeSelection?.end_index === c.end_index,
            }))
            .filter((o) => o.endCol > o.startCol);
          const hasAnyHighlight = commentOverlays.length > 0 || isActiveRange;

          return (
            <div
              key={lineNum}
              ref={(el) => {
                if (el) matchLineRefs.current.set(idx, el);
                else matchLineRefs.current.delete(idx);
              }}
              className={cn(
                (isCurrentMatch ||
                  (citedLines && lineNum >= citedLines.start && lineNum <= citedLines.end)) &&
                  "bg-yellow-200/40 dark:bg-yellow-700/30",
              )}
            >
              <div className="flex items-stretch">
                {/* Gutter — line number; MessageCircleIcon when a comment starts here */}
                <div
                  data-gutter-comment={commentOnLine ? true : undefined}
                  className={cn(
                    "relative w-12 shrink-0 select-none border-r border-border text-sm",
                    "flex items-center justify-end px-2 py-0.5 leading-5",
                    commentOnLine
                      ? "cursor-pointer text-yellow-500 dark:text-yellow-400 hover:bg-muted/60"
                      : "text-muted-foreground/50",
                    hasAnyHighlight && "bg-yellow-500/10 dark:bg-yellow-400/15",
                  )}
                  onClick={() => {
                    if (commentOnLine) {
                      onSetActiveSelection({
                        start_index: commentOnLine.start_index,
                        end_index: commentOnLine.end_index,
                        anchor_content: commentOnLine.anchor_content ?? "",
                      });
                    }
                  }}
                >
                  {onCopyLineLink ? (
                    <button
                      type="button"
                      aria-label={`Copy link to line ${lineNum}`}
                      title={`Copy link to line ${lineNum}`}
                      className="cursor-pointer rounded-sm hover:text-foreground"
                      onClick={(event) => {
                        event.stopPropagation();
                        onCopyLineLink(lineNum);
                      }}
                    >
                      {lineNum}
                    </button>
                  ) : (
                    <span>{lineNum}</span>
                  )}
                </div>

                {/* Line content — data-line attribute used for offset computation */}
                <div
                  data-line={lineNum}
                  className={cn(
                    "relative flex-1 pl-3 py-0.5 leading-5",
                    wrapLines ? "min-w-0 whitespace-pre-wrap break-all" : "whitespace-pre",
                  )}
                >
                  {/* Character-level highlight overlays (monospace: 1ch per character).
                      All comments show a dim base color; the active selection/comment
                      is rendered on top in a stronger color.
                      Known limitation: `ch` equals the advance width of "0" in the
                      font, so tabs, wide Unicode, and proportional glyphs can cause
                      slight misalignment with the actual text. Acceptable for v1. */}
                  {commentOverlays.map((o) => (
                    <span
                      key={o.id}
                      aria-hidden
                      className={cn(
                        "absolute inset-y-0 pointer-events-none",
                        o.isSelected
                          ? "bg-yellow-400/25 dark:bg-yellow-400/25"
                          : "bg-yellow-200/40 dark:bg-yellow-400/20",
                      )}
                      style={{
                        left: `calc(0.75rem + ${o.startCol}ch)`,
                        width: `${o.endCol - o.startCol}ch`,
                      }}
                    />
                  ))}
                  {/* New selection (not yet saved as a comment) gets the active color. */}
                  {isActiveRange &&
                    selEndCol > selStartCol &&
                    !comments.some(
                      (c) =>
                        c.start_index === activeSelection!.start_index &&
                        c.end_index === activeSelection!.end_index,
                    ) && (
                      <span
                        aria-hidden
                        className="absolute inset-y-0 bg-yellow-400/25 dark:bg-yellow-400/25 pointer-events-none"
                        style={{
                          left: `calc(0.75rem + ${selStartCol}ch)`,
                          width: `${selEndCol - selStartCol}ch`,
                        }}
                      />
                    )}
                  {tokens !== null
                    ? renderLineTokens(tokens, isMatchLine ? searchQuery : "", isCurrentMatch)
                    : rawLine}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {selectionAnchor && (
        <FileSelectionMenu
          x={selectionAnchor.x}
          y={selectionAnchor.y}
          getText={() => selectionAnchor.anchor_content}
          onComment={() =>
            onSetActiveSelection({
              start_index: selectionAnchor.start_index,
              end_index: selectionAnchor.end_index,
              anchor_content: selectionAnchor.anchor_content,
            })
          }
          onClose={() => {
            setSelectionAnchor(null);
            window.getSelection()?.removeAllRanges();
          }}
        />
      )}
    </>
  );
}
