// Modified for Triune.
import { ContentSkeleton } from "@/components/ui/loading";
import {
  ChatAttachmentContext,
  ChatAttachment,
  InlineFileReference,
  InlinePathCode,
  FilePreviewMenu,
} from "@/components/ChatAttachment";
import { useScopedConversationId } from "@/components/chat/conversationScope";
import { QuoteSourceChip } from "@/components/chat/QuoteSourceChip";
import { QuoteBand } from "@/components/chat/QuoteBand";
import { useSentQuote } from "@/hooks/useSentQuote";
import { InlineReferencePill } from "@/components/chat/InlineReferencePill";
import { quoteSourceFromHref } from "@/lib/replyDraft";
// Markdown rendering for chat text: assistant bubbles, user bubbles, and any
// other surface that shows agent-authored markdown.
//
// Two affordances beyond plain markdown, both routing to the workspace preview so a
// file the agent names is one click away:
//
//   1. Inline-code paths (`` `src/App.tsx` ``): see `WorkspacePathInlineCode`.
//   2. Markdown links whose href is a file path: see `WorkspaceFileLink`.
//
// Lives apart from `BlockRenderer` so approval cards can render agent markdown
// without importing the block dispatcher that renders them.

import type React from "react";
import {
  createContext,
  isValidElement,
  useEffect,
  useMemo,
  useContext,
  useId,
  lazy,
  Suspense,
} from "react";
import { GitPullRequestIcon, Link2Icon } from "lucide-react";
import { defaultRemarkPlugins } from "streamdown";
import remarkBreaks from "remark-breaks";
import { normalizeExplicitMathDelimiters } from "@/components/ai-elements/mathMarkdown";
import { MessageResponse } from "@/components/ai-elements/message";
import {
  splitWorkspaceFileCitation,
  WORKSPACE_FILE_LINK_ATTR,
  WORKSPACE_IMAGE_ATTR,
} from "@/components/ai-elements/streamdown-security";
import { ZoomableImage } from "@/components/ImageLightbox";
import { VideoPlayer } from "@/components/VideoPlayer";
import { isRemoteVideoUrl, isVideoFile } from "@/lib/video";
import { useThrottledValue } from "@/hooks/useThrottledValue";
import { stripBasePath, withBasePath } from "@/lib/basePath";
import { useRebasePath } from "@/lib/routing";
import { absoluteWorkspacePath } from "@/lib/composerContext";
import { followLinkWithPopupFallback } from "@/lib/openLinkInApp";
import { cn } from "@/lib/utils";
import {
  useFileViewer,
  useFileViewerConversationId,
  useIsChangedPath,
  useSessionHostIdentity,
  useWorkspacePaths,
} from "@/shell/FileViewerContext";
import {
  looksLikeWorkspaceFilePath,
  resolveChatFilePath,
  useWorkspaceFileExists,
} from "@/hooks/useWorkspaceChangedFiles";
import { showToast } from "@/components/ui/toast";
import { buttonLabel } from "@/components/ui/tooltip";
import { canonicalSessionImages, parseSessionFileSource } from "@/lib/remoteImagePolicy";
import {
  MediaBatch,
  MediaBatchItems,
  isVisualAttachment,
  remarkMediaBatches,
  useMediaBatch,
} from "@/components/MediaBatch";
import { readChatFileMarkdown } from "@/lib/chatFileCards";
import { isPathologicalMarkdownText } from "@/lib/markdownText";
import { splitArtifactMarkdown } from "@/artifacts/artifactProtocol";
import { useCompanion } from "@/mobile/CompanionContext";
import { StreamingSvg } from "@/artifacts/StreamingSvg";
import { DesktopLinkDestinationContext } from "@/workbench/WorkbenchLinkDestination";

const VegaLiteFigure = lazy(() => import("@/artifacts/VegaLiteFigure"));

const UploadedArtifact = lazy(() =>
  import("@/artifacts/UploadedArtifact").then((module) => ({ default: module.UploadedArtifact })),
);
const loadArtifactFrame = () =>
  import("@/artifacts/ArtifactFrame").then((module) => ({ default: module.ArtifactFrame }));
const ArtifactFrame = lazy(loadArtifactFrame);

// Streamdown hands each component override the source hast node alongside the
// element's own props. Overrides here spread their props onto a DOM element, so
// they destructure `node` away first. Left in, it renders as a literal
// node="[object Object]" attribute.
type WithHastNode<T> = T & { node?: unknown };
const UserReferences = createContext<"inline" | "quote" | null>(null);

function localAppLink(href: string, rebase: (path: string) => string) {
  if (!href.startsWith("/") && !/^https?:\/\//i.test(href)) return null;
  try {
    const url = new URL(href, window.location.origin);
    if (url.origin !== window.location.origin || url.username || url.password) return null;
    const pathname = stripBasePath(url.pathname);
    const route = pathname.match(/(?:\/c\/[^/]+(?:\/[am]\/[^/]+)?|\/w\/[^/]+\/f\/[^/].*)$/)?.[0];
    if (!route || (pathname !== route && pathname !== rebase(route))) return null;
    url.pathname = withBasePath(rebase(route));
    return { href: url.href, short: !/^\/c\/[^/]+$/.test(route) };
  } catch {
    return null;
  }
}

interface MarkdownLinkNode {
  type: string;
  url?: string;
  children?: MarkdownLinkNode[];
}

// Keep relative resource URLs intact through workspace-path detection.
function preserveResourceLinks(rebase: (path: string) => string) {
  return (tree: MarkdownLinkNode, file: { value: unknown }) => {
    // Markdown can escape slashes or encode them as character references.
    if (!/(?:^|[\s(<:])\/(?!\/)|[&\\]/.test(String(file.value))) return;
    function visit(node: MarkdownLinkNode) {
      if (
        node.url &&
        /^\/(?!\/)/.test(node.url) &&
        (node.type === "link" || node.type === "definition")
      ) {
        const link = localAppLink(node.url, rebase);
        if (link?.short) node.url = link.href;
      }
      node.children?.forEach(visit);
    }
    visit(tree);
  };
}

/** What the chat renderers know about a cited path's openability. */
interface WorkspaceFileOpener {
  /**
   * Click handler opening the file in the FileViewer, or null when the text
   * isn't an openable file (no FileViewer, unresolvable path, or no such
   * file).
   */
  open: (() => void) | null;
  /**
   * True when the path is *definitively* not openable — resolution rejected
   * it outright (traversal segments, the root itself, …), or a parent
   * listing genuinely completed without finding it. False while the check is
   * still in flight, skipped, errored, or waiting on the workspace root, so
   * a link renderer can distinguish "known dead" (give the user feedback)
   * from "not verified yet" (stay inert).
   */
  unopenable: boolean;
  /** The path resolution produced, for feedback messaging; "" when none. */
  resolvedPath: string;
  /** Clipboard path: host-absolute when the root is known, else the cited path. */
  copyPath: string;
}

/**
 * Resolves `text` to an openable file, returning the click handler that opens
 * it in the FileViewer plus the openability verdict. Shared by the
 * inline-code and link renderers so both judge a path the same way.
 */
function useWorkspaceFileOpener(text: string, explicitLink = false): WorkspaceFileOpener {
  const openFile = useFileViewer();
  const isChangedPath = useIsChangedPath();
  const conversationId = useFileViewerConversationId();
  const { root, home } = useWorkspacePaths();

  // Agents cite a file with the position they mean, `docs/notes.md:12` or
  // `:12:7`. The position is not part of the filename, so no such path is ever
  // in the changed-files list or on disk; drop it before resolving, but keep
  // the line so the viewer can land on the cited change.
  const citation = splitWorkspaceFileCitation(text);
  const cited = citation.path;
  // Collapse absolute / "~"-relative forms onto a workspace-relative path
  // (matching the changed-files list and relative filesystem routes), or keep
  // an outside-workspace path host-absolute — the FileViewer opens both.
  // null = unresolvable (the root itself, traversal segments, "~" with no
  // home, …) → never a link.
  const resolution = cited ? resolveChatFilePath(cited, root, home) : null;
  const linkPath = resolution?.path ?? null;
  const copyPath = linkPath === null ? cited : (absoluteWorkspacePath(linkPath, root) ?? linkPath);

  // Only relative paths can be in the changed-files list (it speaks
  // workspace-relative); an outside-workspace absolute is never a change.
  const isChanged = !!linkPath && !linkPath.startsWith("/") && isChangedPath(linkPath);
  // Explicit links also verify basenames; inline code keeps its path heuristic.
  const { exists, settled } = useWorkspaceFileExists(
    conversationId,
    openFile && linkPath && !isChanged ? linkPath : null,
    explicitLink || (resolution?.trusted ?? false) || isVideoFile(cited),
  );

  if (!openFile || !linkPath || !(isChanged || exists)) {
    // An absolute / "~"-relative citation is unjudgeable until the workspace
    // root is known — resolution returning null then means "not yet", not
    // "never"; it self-resolves once the environment metadata loads.
    const rootPending = root === null && (cited.startsWith("/") || cited.startsWith("~"));
    return {
      open: null,
      // Without a FileViewer nothing could ever open, so "unopenable" would
      // be noise; with one, a hard-rejected resolution is final immediately
      // and a resolved path is final once its existence check settles with a
      // completed listing (skipped/pending/errored checks stay unverified).
      unopenable: !!openFile && !rootPending && (linkPath === null || (settled && !exists)),
      resolvedPath: linkPath ?? "",
      copyPath,
    };
  }
  return {
    open: () => {
      const options = citationOptions(citation);
      if (options) openFile(linkPath, options);
      else openFile(linkPath);
    },
    unopenable: false,
    resolvedPath: linkPath,
    copyPath,
  };
}

function citationOptions(citation: ReturnType<typeof splitWorkspaceFileCitation>) {
  if (citation.pdfDestination) return { pdfDestination: citation.pdfDestination };
  if (citation.line === null) return undefined;
  return {
    line: citation.line,
    ...(citation.column ? { column: citation.column } : {}),
    ...(citation.endLine ? { endLine: citation.endLine } : {}),
  };
}

/**
 * Promote implicit paths only after the source message's authorized resolver
 * confirms a file; directories, examples and unavailable references stay code.
 */
function WorkspacePathInlineCode({
  children: codeChildren,
  className,
  node: _node,
  ...codeProps
}: WithHastNode<React.ComponentPropsWithoutRef<"code">>) {
  const text = typeof codeChildren === "string" ? codeChildren : "";
  // A backtick span is prose by default (`git status`, `useState`), so a
  // non-openable one just stays styled inline code — only an explicit
  // markdown link (WorkspaceFileLink) earns dead-path feedback.
  const scope = useContext(ChatAttachmentContext);
  const fallback = (
    <InlinePathCode className={className} {...codeProps}>
      {codeChildren}
    </InlinePathCode>
  );
  const citation = splitWorkspaceFileCitation(text);
  const citedPath = citation.path;
  if (
    scope.itemId &&
    (looksLikeWorkspaceFilePath(citedPath) ||
      (citedPath.startsWith("/") && !citedPath.startsWith("//") && !/\s/.test(citedPath)))
  ) {
    return (
      <ChatAttachment
        compact
        sessionId={scope.sessionId}
        itemId={scope.itemId}
        reference={citedPath}
        fileOptions={citationOptions(citation)}
        unresolvedFallback={fallback}
      />
    );
  }
  return fallback;
}

// Streamdown's own anchor styling and marker attribute. Overriding the `a`
// slot replaces its link component wholesale, so both must be reproduced here:
// index.css keys the pointer cursor and the table-cell `overflow-wrap` rule
// (which stops a link-only table column collapsing to ~2ch) on the attribute.
const STREAMDOWN_LINK_CLASS = "wrap-anywhere font-medium text-link underline";

function githubPullRequest(href: string | undefined): string | null {
  if (!href) return null;
  try {
    const url = new URL(href);
    if (url.protocol !== "https:" || url.hostname !== "github.com") return null;
    const match = url.pathname.match(/^\/[^/]+\/([^/]+)\/pull\/(\d+)\/?$/);
    return match ? `${match[1]}#${match[2]}` : null;
  } catch {
    return null;
  }
}

function PullRequestLinkLabel({ children }: { children: React.ReactNode }) {
  const words = typeof children === "string" ? children.match(/^(\S+)([\s\S]*)$/) : null;
  const prefix = (
    <>
      <GitPullRequestIcon aria-hidden="true" className="inline-block size-[1em] align-[-0.125em]" />
      {"\u00a0"}
      {words?.[1]}
    </>
  );
  return (
    <>
      {words ? <span className="whitespace-nowrap">{prefix}</span> : prefix}
      {words ? words[2] : children}
    </>
  );
}

function fileLinkCaption(children: React.ReactNode, target: string, aliases: string[]) {
  const caption = buttonLabel(children);
  if (!caption) return undefined;
  if (caption === target) return undefined;

  const source = splitWorkspaceFileCitation(target);
  const label = splitWorkspaceFileCitation(caption);
  const filePath = label.path.replace(/^file:\/\/(?=\/)/i, "");
  if (
    [source.path, ...aliases].includes(filePath) &&
    (!label.hasPosition ||
      (label.line === source.line &&
        label.column === source.column &&
        label.endLine === source.endLine &&
        label.pdfDestination === undefined &&
        source.pdfDestination === undefined))
  ) {
    return undefined;
  }
  return caption;
}

/**
 * Anchor renderer for markdown links. A link to a workspace file, its href
 * parked on a fragment by `markWorkspaceFileLinks` and the real path moved to
 * `WORKSPACE_FILE_LINK_ATTR`, opens the FileViewer instead of navigating,
 * matching how an inline-code path behaves. Every other link (http(s), mailto,
 * in-page anchors) still carries its own href and renders as Streamdown would.
 *
 * A marked path that names no workspace file renders as plain text: its href is
 * the parked fragment, so a live link there would go nowhere.
 *
 * A marked path rendered as a link or text offers "Copy path" on right-click
 * (long-press on touch): with no href, neither the browser nor the desktop shell
 * offers to copy it.
 */
function WorkspaceFileLink({
  href,
  children,
  className,
  title,
  node: _node,
  ...props
}: WithHastNode<React.ComponentPropsWithoutRef<"a">>) {
  const marked = (props as Record<string, unknown>)[WORKSPACE_FILE_LINK_ATTR];
  const userReferences = useContext(UserReferences);
  const desktopLinkDestination = useContext(DesktopLinkDestinationContext);
  const rebase = useRebasePath();
  const filePath = typeof marked === "string" ? marked : "";
  const referenceHref = filePath || href;
  const resourceLink = href ? localAppLink(href, rebase) : null;
  const isChatReference = Boolean(
    userReferences && (resourceLink || (filePath && localAppLink(filePath, rebase))),
  );
  const path = isChatReference ? "" : filePath;
  const linkHref = resourceLink?.short ? resourceLink.href : isChatReference ? referenceHref : href;
  const attachmentScope = useContext(ChatAttachmentContext);
  const {
    open: openWorkspaceFile,
    unopenable,
    resolvedPath,
    copyPath,
  } = useWorkspaceFileOpener(attachmentScope.itemId ? "" : path, true);
  const caption = path ? fileLinkCaption(children, path, [copyPath, resolvedPath]) : undefined;
  // Scopes the desktop in-app browser route to this conversation's view.
  const conversationId = useFileViewerConversationId();
  const hostId = useSessionHostIdentity();

  if (path && attachmentScope.itemId) {
    const citation = splitWorkspaceFileCitation(path);
    const stored = parseSessionFileSource(citation.path);
    if (stored && stored.sessionId !== attachmentScope.sessionId)
      return <InlinePathCode>{caption ?? path}</InlinePathCode>;
    if (stored)
      return (
        <ChatAttachment
          compact
          requireMetadata
          unresolvedFallback={<InlinePathCode>{caption ?? path}</InlinePathCode>}
          label={caption}
          sessionId={attachmentScope.sessionId}
          itemId={attachmentScope.itemId}
          fileOptions={citationOptions(citation)}
          attachment={{
            file_id: stored.fileId,
          }}
        />
      );
    return (
      <ChatAttachment
        compact
        showUnavailable
        label={caption}
        sessionId={attachmentScope.sessionId}
        itemId={attachmentScope.itemId}
        reference={citation.path}
        fileOptions={citationOptions(citation)}
      />
    );
  }
  if (!path) {
    const quoteSource = quoteSourceFromHref(linkHref);
    if (quoteSource) return <QuoteSourceChip {...quoteSource}>{children}</QuoteSourceChip>;
    if (
      !isChatReference &&
      !resourceLink?.short &&
      typeof href === "string" &&
      isRemoteVideoUrl(href)
    ) {
      return (
        <VideoPlayer
          compact
          src={href}
          title={typeof children === "string" ? children : "Video recording"}
        />
      );
    }
    // Rebase an app-internal link (e.g. an agent's `/clear` "the new chat"
    // `/c/<id>`) under the deployment base path; no-op for external URLs, `#`
    // fragments, and at the origin root. The router basename does not reach raw
    // markdown anchors, so they are prefixed here.
    const rebased = typeof linkHref === "string" ? withBasePath(linkHref) : linkHref;
    // Streamdown renders external links with target="_blank"; those need the
    // popup fallback so a click still works where new tabs can't open.
    const target = resourceLink?.short ? undefined : props.target;
    const blankHref = target === "_blank" && typeof rebased === "string" ? rebased : null;
    const pullRequest = githubPullRequest(rebased);
    const pullRequestLabel = children === href ? pullRequest : children;
    const linkTitle = title ?? (pullRequest && !desktopLinkDestination ? rebased : undefined);
    if (rebased && (isChatReference || userReferences === "quote")) {
      return (
        <InlineReferencePill
          href={rebased}
          target={target}
          rel={props.rel}
          title={linkTitle}
          icon={isChatReference ? undefined : pullRequest ? GitPullRequestIcon : Link2Icon}
          onClick={
            blankHref
              ? (event) => {
                  props.onClick?.(event);
                  followLinkWithPopupFallback(event, blankHref, conversationId);
                }
              : undefined
          }
        >
          {pullRequest ? pullRequestLabel : children}
        </InlineReferencePill>
      );
    }
    return (
      <a
        href={rebased}
        className={cn(STREAMDOWN_LINK_CLASS, className)}
        title={linkTitle}
        data-streamdown="link"
        {...props}
        target={target}
        onClick={
          blankHref === null
            ? props.onClick
            : (event) => {
                props.onClick?.(event);
                followLinkWithPopupFallback(event, blankHref, conversationId);
              }
        }
      >
        {pullRequest ? <PullRequestLinkLabel>{pullRequestLabel}</PullRequestLinkLabel> : children}
      </a>
    );
  }

  // Marked but not an openable file. Never leave a link on the parked
  // fragment — it would navigate nowhere.
  if (!openWorkspaceFile) {
    // Known dead (the path failed to resolve, or the existence check settled
    // without finding it): keep a visible, activatable affordance that
    // explains itself. Hover shows the path (desktop); activating it explains
    // why nothing opens — which is all the feedback a touch user can get,
    // where a silent non-link reads as "tapping does nothing".
    if (unopenable) {
      // Two distinct dead ends: a path the resolver rejected outright was
      // never searched (claiming it "wasn't found" would be false), while a
      // resolved path genuinely came up absent from its parent listing.
      const explain = () =>
        showToast(
          resolvedPath
            ? `Can't open ${resolvedPath}: it wasn't found in this session's reachable filesystem.`
            : `Can't open ${path}: it doesn't resolve to an openable file path.`,
        );
      return (
        <FileLinkContextMenu path={copyPath}>
          <span
            role="button"
            tabIndex={0}
            className={cn(
              "cursor-pointer text-muted-foreground underline decoration-dotted underline-offset-2",
              className,
            )}
            title={title ?? path}
            onClick={explain}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                explain();
              }
            }}
          >
            {children}
          </span>
        </FileLinkContextMenu>
      );
    }
    // Not verified yet (existence check still in flight, or it can't run):
    // plain text, with the path on hover so it stays discoverable.
    return (
      <FileLinkContextMenu path={copyPath}>
        <span className={className} title={title ?? path}>
          {children}
        </span>
      </FileLinkContextMenu>
    );
  }

  if (conversationId && isVideoFile(resolvedPath)) {
    return (
      <VideoPlayer
        compact
        conversationId={conversationId}
        path={resolvedPath}
        title={
          typeof children === "string" ? children : (resolvedPath.split("/").pop() ?? resolvedPath)
        }
        onOpenFile={openWorkspaceFile}
      />
    );
  }

  return (
    <FileLinkContextMenu path={copyPath}>
      <span className="inline">
        <InlineFileReference
          contextRelative
          path={copyPath}
          hostId={hostId}
          filename={splitWorkspaceFileCitation(path).path.split(/[\\/]/).at(-1)}
          aria-label={props["aria-label"]}
          data-streamdown="link"
          onClick={openWorkspaceFile}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openWorkspaceFile();
            }
          }}
        >
          {caption}
        </InlineFileReference>
      </span>
    </FileLinkContextMenu>
  );
}

/** Right-click menu that copies the path a file link names. */
function FileLinkContextMenu({ path, children }: { path: string; children: React.ReactElement }) {
  return <FilePreviewMenu actions={{ path }}>{children}</FilePreviewMenu>;
}

// Markdown images open in the shared lightbox on click, matching uploaded and
// generated images. (Remote `src`s are still gated by Streamdown's image
// security; this only adds the zoom affordance to whatever does render.)
function ZoomableMarkdownImage({
  src,
  alt,
  node: _node,
  ...props
}: WithHastNode<React.ComponentProps<"img">>) {
  const scope = useContext(ChatAttachmentContext);
  const reference = (props as Record<string, unknown>)[WORKSPACE_IMAGE_ATTR];
  if (typeof reference === "string")
    return (
      <ChatAttachment sessionId={scope.sessionId} itemId={scope.itemId} reference={reference} />
    );
  const resolvedSrc = typeof src === "string" ? src : undefined;
  return <ZoomableImage {...props} src={resolvedSrc} alt={alt ?? ""} />;
}

/** Only an image-only paragraph forms a row; intervening text stays in place. */
function MediaParagraph({
  children,
  node: _node,
  ...props
}: WithHastNode<React.ComponentProps<"p">>) {
  const batched = useMediaBatch();
  const contents = Array.isArray(children) ? children : [children];
  const images = contents.filter((child) => !(typeof child === "string" && child.trim() === ""));
  if (
    images.length > 0 &&
    images.every((child) => isValidElement(child) && child.type === ZoomableMarkdownImage)
  ) {
    if (batched) return <div className="flex flex-nowrap items-start gap-2">{images}</div>;
    if (images.length > 1) return <MediaBatch>{images}</MediaBatch>;
  }
  return <p {...props}>{children}</p>;
}

// Stable module-level override map so MessageResponse's shallow prop compare
// never sees a new `components` identity and re-parses needlessly.
const FILE_PATH_AWARE_COMPONENTS = {
  inlineCode: WorkspacePathInlineCode,
  img: ZoomableMarkdownImage,
  a: WorkspaceFileLink,
  p: MediaParagraph,
};
function UserQuoteBand({ children }: WithHastNode<React.ComponentProps<"blockquote">>) {
  const nested = useContext(UserReferences) === "quote";
  const interaction = useSentQuote();
  return (
    <QuoteBand
      sent
      {...(!nested && interaction)}
      leading={
        !nested && (
          <button
            type="button"
            className="pointer-events-none absolute inset-0 rounded-[inherit]"
            aria-label="Go to quoted text"
            data-quote-jump=""
          />
        )
      }
      className={cn(
        "[&>div>p:first-child:has(>[data-quote-source])]:inline [&>div>p:first-child:has(>[data-quote-source])+p]:inline",
        !nested && "relative cursor-pointer select-text",
      )}
    >
      <UserReferences.Provider value="quote">{children}</UserReferences.Provider>
    </QuoteBand>
  );
}
const USER_QUOTE_COMPONENTS = { ...FILE_PATH_AWARE_COMPONENTS, blockquote: UserQuoteBand };

// How often the live (growing) assistant bubble re-parses its markdown. The
// store pump commits a new, longer text up to once per animation frame (~60/s);
// without this the whole accumulated message is re-parsed on every commit. ~10/s
// is smooth to read and cuts the per-frame parse cost. Trailing-edge, so the
// final text still appears within this window of the last token.
const STREAM_MARKDOWN_THROTTLE_MS = 100;

// Defense-in-depth against a pathological text block locking the tab.
// A user message whose text is a ~50KB unbroken base64 data URL
// — e.g. an image block accidentally serialized into the text stream — both
// jams the full markdown pipeline (Shiki/KaTeX/mermaid + rehype) on the main
// thread AND forces the browser to lay out one ~50K-char line with no break
// opportunities. Either heuristic below routes such a block to plain,
// break-anywhere rendering that bypasses markdown entirely.
//
// `MAX_MARKDOWN_TEXT_LENGTH`: total size above which we never run markdown.
// `MAX_UNBROKEN_TOKEN_LENGTH`: longest run of non-whitespace chars above which
//   layout becomes pathological regardless of total size (base64, long URLs).
// `MAX_PLAINTEXT_DISPLAY_LENGTH`: hard cap on what we paint even as plain text,
//   so a multi-MB payload can't blow up the DOM; the rest is elided.
const MAX_PLAINTEXT_DISPLAY_LENGTH = 200_000;

/**
 * Plain, break-anywhere fallback for a pathological text block — no markdown.
 * `whitespace-pre-wrap` keeps newlines; `break-all` gives the layout engine a
 * break opportunity inside an otherwise unbreakable token. Over-long payloads
 * are elided so the DOM node itself can't grow without bound.
 */
function PlainTextFallback({ text }: { text: string }) {
  const truncated = text.length > MAX_PLAINTEXT_DISPLAY_LENGTH;
  const shown = truncated ? text.slice(0, MAX_PLAINTEXT_DISPLAY_LENGTH) : text;
  return (
    <div data-chat-plain-text className="whitespace-pre-wrap break-all font-mono text-sm">
      {shown}
      {truncated && (
        <span className="text-muted-foreground">
          {`\n… [${text.length - MAX_PLAINTEXT_DISPLAY_LENGTH} more characters not shown]`}
        </span>
      )}
    </div>
  );
}

/**
 * Wraps `MessageResponse` with {@link WorkspacePathInlineCode} via Streamdown's
 * `inlineCode` slot — NOT `code` — so fenced code blocks keep their default
 * `<pre>` wrapper and Shiki highlighting. Overriding `code` here would replace
 * block rendering too, stripping `<pre>` and collapsing whitespace.
 *
 * When `breaks` is set, single newlines render as `<br>` (remark-breaks)
 * instead of collapsing to spaces per CommonMark. Used for user bubbles,
 * where people type multi-line messages without blank-line paragraph
 * separators and expect their line breaks preserved. NOTE: Streamdown's
 * `remarkPlugins` prop *replaces* its defaults rather than merging, so we
 * extend `defaultRemarkPlugins` (which carries remark-gfm) — passing
 * `[remarkBreaks]` alone would silently drop GFM tables / strikethrough.
 */
export function FilePathAwareMessageResponse({
  children,
  breaks = false,
  sourceItemId = null,
  userQuotes = false,
  assistantFiles = false,
  ...props
}: React.ComponentProps<typeof MessageResponse> & {
  breaks?: boolean;
  sourceItemId?: string | null;
  userQuotes?: boolean;
  assistantFiles?: boolean;
}) {
  const components = userQuotes ? USER_QUOTE_COMPONENTS : FILE_PATH_AWARE_COMPONENTS;
  const sessionId = useScopedConversationId();
  const fileLinks = assistantFiles && !userQuotes && !!sourceItemId;
  const fallbackFigureId = useId();
  const scope = useMemo(() => ({ sessionId, itemId: sourceItemId }), [sessionId, sourceItemId]);
  const rebase = useRebasePath();

  // Extend (don't replace) Streamdown's defaults so remark-gfm survives;
  // append remark-breaks only when requested. Canonicalize authorized images
  // before the existing sanitizer and remote-image hardening.
  const remarkPlugins = useMemo<React.ComponentProps<typeof MessageResponse>["remarkPlugins"]>(
    () => [
      [canonicalSessionImages, { sessionId, fileLinks }],
      [preserveResourceLinks, rebase],
      remarkMediaBatches,
      ...Object.values(defaultRemarkPlugins),
      ...(breaks ? [remarkBreaks] : []),
    ],
    [breaks, sessionId, fileLinks, rebase],
  );

  // Throttle before scanning or normalizing. A stopped stream uses its final text immediately.
  const isString = typeof children === "string";
  const rawText = isString ? children : "";
  const throttledText = useThrottledValue(rawText, STREAM_MARKDOWN_THROTTLE_MS);
  const text = props.mode === "streaming" ? throttledText : rawText;
  const streamingSvg = assistantFiles && !userQuotes && props.mode === "streaming";
  // Defense-in-depth: a string child that is huge or carries a
  // giant unbroken token (e.g. a base64 data URL serialized into the text
  // stream) would lock the tab in the markdown pipeline + layout. Render it as
  // plain break-anywhere text instead. Both call sites (assistant text blocks
  // and the user bubble) flow through here, so this one guard covers both.
  const pathological = useMemo(() => isPathologicalMarkdownText(text), [text]);
  const companion = useCompanion();
  const artifactParts = useMemo(() => {
    if (!isString || pathological) return [];
    const cards =
      fileLinks && sessionId && text.includes("triune-file")
        ? readChatFileMarkdown(text, sessionId).cards
        : undefined;
    // Keep source and offsets in the original message, including the final newline of each fence.
    return splitArtifactMarkdown(text, {
      fileCards: cards,
      graphics: userQuotes ? undefined : streamingSvg ? "streaming" : "static",
    }).map((part) =>
      part.kind === "markdown"
        ? { ...part, text: normalizeExplicitMathDelimiters(part.text) }
        : part,
    );
  }, [isString, pathological, text, userQuotes, fileLinks, sessionId, streamingSvg]);
  // Warm the lazy chunk during generation so closing the fence needn't wait on a download.
  const previewingSvg = !companion && artifactParts.at(-1)?.kind === "streaming-svg";
  useEffect(() => {
    if (previewingSvg)
      void loadArtifactFrame().catch((error) =>
        console.warn("Could not preload figure frame", error),
      );
  }, [previewingSvg]);

  if (pathological) {
    return <PlainTextFallback text={text} />;
  }

  return (
    <ChatAttachmentContext.Provider value={scope}>
      <UserReferences.Provider value={userQuotes ? "inline" : null}>
        {isString ? (
          artifactParts.map((part) =>
            part.kind === "files" ? (
              <MediaBatchItems
                key={`files:${part.offset}`}
                items={part.cards}
                isVisual={(card) =>
                  isVisualAttachment(card.attachment ?? { filename: card.reference })
                }
                renderItem={(card, index) => (
                  <ChatAttachment
                    key={index}
                    sessionId={sessionId}
                    itemId={sourceItemId}
                    requireMetadata
                    showUnavailable
                    unresolvedFallback={
                      <InlinePathCode>{card.attachment?.filename ?? card.reference}</InlinePathCode>
                    }
                    {...card}
                  />
                )}
              />
            ) : companion && part.kind !== "markdown" ? (
              <p key={part.offset} className="text-ui text-muted-foreground">
                Interactive previews are unavailable in this app.
              </p>
            ) : part.kind === "artifact" ? (
              <div key={`artifact:${part.offset}`} className="my-4 min-w-0 first:mt-0 last:mb-0">
                <Suspense fallback={<ContentSkeleton label="Loading artifact…" rows={3} />}>
                  <UploadedArtifact sessionId={sessionId} reference={part.reference} />
                </Suspense>
              </div>
            ) : part.kind !== "markdown" ? (
              <div key={`figure:${part.offset}`} className="my-4 min-w-0 first:mt-0 last:mb-0">
                <Suspense fallback={<ContentSkeleton label="Loading figure…" rows={3} />}>
                  {part.kind === "streaming-svg" ? (
                    <StreamingSvg source={part.source} />
                  ) : part.kind === "vega-lite" ? (
                    <VegaLiteFigure
                      source={part.source}
                      identity={JSON.stringify([
                        "vega-lite",
                        sessionId,
                        sourceItemId ?? fallbackFigureId,
                        part.offset,
                      ])}
                    >
                      <MessageResponse
                        {...props}
                        components={components}
                        remarkPlugins={remarkPlugins}
                        markFileLinks
                      >
                        {part.markdown}
                      </MessageResponse>
                    </VegaLiteFigure>
                  ) : (
                    <ArtifactFrame
                      inline
                      identity={JSON.stringify([
                        "figure",
                        sessionId,
                        sourceItemId ?? fallbackFigureId,
                        part.offset,
                      ])}
                      title="Figure"
                      html={part.html}
                      original={{ source: part.source, format: part.kind }}
                    />
                  )}
                </Suspense>
              </div>
            ) : (
              <MessageResponse
                key={`markdown:${part.offset}`}
                {...props}
                components={components}
                remarkPlugins={remarkPlugins}
                markFileLinks
              >
                {part.text}
              </MessageResponse>
            ),
          )
        ) : (
          <MessageResponse
            {...props}
            components={components}
            remarkPlugins={remarkPlugins}
            markFileLinks
          >
            {children}
          </MessageResponse>
        )}
      </UserReferences.Provider>
    </ChatAttachmentContext.Provider>
  );
}
