import { ContentSkeleton } from "@/components/ui/loading";
// Modified for Triune.
import { TooltipButton } from "@/components/ui/tooltip";
import { useFileContentReader } from "./FileContentReader";
// TipTap-based rich text editor for markdown files.
//
// Comment UX:
//   The user selects any text in the editor.  A floating "Add Comment" button
//   appears above the selection (rendered by MarkdownCommentPlugin).  Clicking
//   it creates a transient "pending" ProseMirror Decoration (blue highlight)
//   so the range stays visible while the user types in the comment textarea,
//   then calls onSetActiveSelection with absolute char offsets into the raw
//   file.  Existing comments are highlighted as yellow spans via Decorations
//   that remap automatically through transactions.
//
// Key design choices:
//   • Decorations never touch the document → markdown serialisation is clean.
//   • Comment anchors use the validated Markdown source map, with a
//     text-offset fallback for documents the map cannot verify.

import { useCallback, useEffect, useMemo, useRef } from "react";
import { AlertTriangleIcon } from "lucide-react";
import { FileViewNotice } from "./FileViewNotice";
import { useEditor, EditorContent } from "@tiptap/react";
import type { Transaction } from "@tiptap/pm/state";
import type { Node } from "@tiptap/pm/model";
import type { Comment } from "@/hooks/useComments";
import type { ActiveSelection, SaveStatus, SaveStatusChange } from "./codeViewerHelpers";
import { useCanEdit } from "@/hooks/usePermissions";
import { useSessionActive } from "@/hooks/useWorkspaceChangedFiles";
import { followLinkWithPopupFallback } from "@/lib/openLinkInApp";
import { useFileViewer } from "./FileViewerContext";
import { isWorkspaceRelativeSrc, resolveWorkspacePath } from "./TipTapWorkspaceImage";
import { ToolbarPlugin } from "./MarkdownEditorToolbar";
import { TableHandles } from "./TableBubbleMenu";
import { TruncatedBanner } from "./TruncatedBanner";
import { useMarkdownEditorSync } from "./useMarkdownEditorSync";
import { useScrollRestore } from "./useScrollRestore";
import { useEditorAutoSave } from "./useEditorAutoSave";
import { MarkdownCommentPlugin } from "./MarkdownCommentPlugin";
import { MarkdownLinkBubble } from "./MarkdownLinkBubble";
import { MarkdownSearchBar } from "./MarkdownSearchBar";
import {
  createCommentDecorationExtension,
  type CommentDecorationState,
} from "./TipTapCommentExtension";
import {
  createSearchDecorationExtension,
  type SearchDecorationState,
} from "./TipTapSearchExtension";
import { createMarkdownDocumentExtensions } from "./markdownDocumentExtensions";
import { isUserEditUpdate } from "./codeBlockLanguageEdit";
import {
  queryIdentity,
  useWorkbenchWorkspace,
  WorkbenchWorkspaceProvider,
} from "@/lib/workbenchWorkspace";
import {
  installMarkdownParserPatch,
  installMarkdownSerializerPatch,
} from "./tiptapMarkdownPatches";

// Minimal-escaping serialiser override (see tiptapMarkdownPatches.ts) —
// installed once at module load, before any editor instance is created.
installMarkdownSerializerPatch();

// Post-parse normalisation wrapping loose inline runs (a standalone image in
// document flow, `1. ![x](y)`) in a paragraph so block+ containers never get
// a bare inline child — the crash residual #2320 documented (see
// tiptapMarkdownPatches.ts).
installMarkdownParserPatch();

// ---------------------------------------------------------------------------
// MarkdownRichTextViewer — outer shell manages the editor key for remounting
// ---------------------------------------------------------------------------

interface MarkdownRichTextViewerProps {
  content: string;
  conversationId: string;
  path: string;
  isSettled: boolean;
  /**
   * Server returned only a prefix of a large file. Editing is disabled
   * (read-only) so a save can't overwrite the unsent remainder.
   */
  truncated?: boolean;
  onDirtyChange?: (isDirty: boolean) => void;
  onSaveStatusChange?: SaveStatusChange;
  /** All saved comments for this file, used to restore highlights on mount. */
  comments: Comment[];
  /** The parent's current active selection. */
  activeSelection: ActiveSelection | null;
  onSetActiveSelection: (sel: ActiveSelection | null) => void;
  /** Ref to the in-progress comment body; forwarded to MarkdownCommentPlugin. */
  pendingBodyRef?: React.RefObject<string>;
  /** True when the toolbar "Find in file" toggle wants the search bar open. */
  searchOpen?: boolean;
  /** Called when the search bar is closed (Escape / ✕) so the parent can reset the toggle. */
  onSearchHandled?: () => void;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
}

export function MarkdownRichTextViewer(props: MarkdownRichTextViewerProps) {
  const workspace = useWorkbenchWorkspace();
  const resourceIdentity = queryIdentity(workspace, props.conversationId)!;
  return (
    <WorkbenchWorkspaceProvider value={workspace}>
      <MarkdownRichTextViewerState
        key={resourceIdentity}
        {...props}
        resourceIdentity={resourceIdentity}
      />
    </WorkbenchWorkspaceProvider>
  );
}

function MarkdownRichTextViewerState({
  resourceIdentity,
  content,
  conversationId,
  path,
  isSettled,
  truncated = false,
  onDirtyChange,
  onSaveStatusChange,
  comments,
  activeSelection,
  onSetActiveSelection,
  pendingBodyRef,
  searchOpen,
  onSearchHandled,
  searchInputRef,
}: MarkdownRichTextViewerProps & { resourceIdentity: string }) {
  // A truncated buffer must never be editable, regardless of permission.
  const canEdit = useCanEdit(conversationId) && !truncated;

  // True while the owning session's agent turn is in flight — used to warn
  // before edits that would be overwritten by the agent's next write.
  const sessionActive = useSessionActive(conversationId);

  // Callback registered by the inner component once its TipTap editor is ready.
  // The sync hook calls this instead of remounting (setEditorKey) when an
  // external content update arrives on a clean editor — scroll and cursor are
  // preserved because the editor DOM is never torn down.
  const setContentRef = useRef<((content: string) => void) | null>(null);

  const {
    editorKey,
    isDirty,
    setDirty,
    hasExternalUpdate,
    discardAndApplyExternal,
    dismissExternalUpdate,
    markSaved,
    reconcileServerContent,
  } = useMarkdownEditorSync({
    content,
    path,
    isSettled,
    onDirtyChange,
    setContentRef,
  });

  // This ref is shared across remounts — the ProseMirror plugin reads it.
  const commentStateRef = useRef<CommentDecorationState | null>(null);
  // Shared with the search plugin (find-in-file highlights).
  const searchStateRef = useRef<SearchDecorationState | null>(null);

  return (
    <MarkdownRichTextViewerInner
      key={`${resourceIdentity}:${editorKey}`}
      resourceIdentity={resourceIdentity}
      content={content}
      conversationId={conversationId}
      path={path}
      canEdit={canEdit}
      sessionActive={sessionActive}
      truncated={truncated}
      isDirty={isDirty}
      setDirty={setDirty}
      onSaveStatusChange={onSaveStatusChange}
      hasExternalUpdate={hasExternalUpdate}
      discardAndApplyExternal={discardAndApplyExternal}
      dismissExternalUpdate={dismissExternalUpdate}
      markSaved={markSaved}
      reconcileServerContent={reconcileServerContent}
      comments={comments}
      activeSelection={activeSelection}
      onSetActiveSelection={onSetActiveSelection}
      pendingBodyRef={pendingBodyRef}
      commentStateRef={commentStateRef}
      searchStateRef={searchStateRef}
      searchOpen={searchOpen ?? false}
      onSearchHandled={onSearchHandled}
      searchInputRef={searchInputRef}
      setContentRef={setContentRef}
    />
  );
}

// ---------------------------------------------------------------------------
// MarkdownRichTextViewerInner — TipTap editor instance
// ---------------------------------------------------------------------------

interface InnerProps {
  resourceIdentity: string;
  content: string;
  conversationId: string;
  path: string;
  canEdit: boolean;
  /** True while the owning session's agent turn is in flight. */
  sessionActive: boolean;
  truncated: boolean;
  isDirty: boolean;
  setDirty: (dirty: boolean) => void;
  onSaveStatusChange?: SaveStatusChange;
  hasExternalUpdate: boolean;
  discardAndApplyExternal: () => void;
  dismissExternalUpdate: () => void;
  markSaved: (content: string) => void;
  reconcileServerContent: (serverContent: string) => boolean;
  comments: Comment[];
  activeSelection: ActiveSelection | null;
  onSetActiveSelection: (sel: ActiveSelection | null) => void;
  pendingBodyRef?: React.RefObject<string>;
  commentStateRef: React.RefObject<CommentDecorationState | null>;
  searchStateRef: React.RefObject<SearchDecorationState | null>;
  searchOpen: boolean;
  onSearchHandled?: () => void;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  setContentRef: React.RefObject<((content: string) => void) | null>;
}

function MarkdownRichTextViewerInner({
  resourceIdentity,
  content,
  conversationId,
  path,
  canEdit,
  sessionActive,
  truncated,
  isDirty,
  setDirty,
  onSaveStatusChange,
  hasExternalUpdate,
  discardAndApplyExternal,
  dismissExternalUpdate,
  markSaved,
  reconcileServerContent,
  comments,
  activeSelection,
  onSetActiveSelection,
  pendingBodyRef,
  commentStateRef,
  searchStateRef,
  searchOpen,
  onSearchHandled,
  searchInputRef,
  setContentRef,
}: InnerProps) {
  const workspace = useWorkbenchWorkspace();
  const sourceWorkspaceRef = useRef(workspace?.id ?? null);
  const openFile = useFileViewer();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const linkMouseDownRef = useRef<{ x: number; y: number } | null>(null);
  // Persist/restore the editor's scroll position across unmount/remount and
  // session switches. Content is present at mount (the parent gates on the
  // file query), so the restore is ready immediately.
  const handleScrollPersist = useScrollRestore(
    scrollContainerRef,
    resourceIdentity && path ? `viewer-mdedit:${resourceIdentity}:${path}` : null,
    true,
  );
  // Fall back to a local ref when the parent doesn't pass one (the toolbar
  // path always does; this keeps the bar usable in isolation/tests).
  const fallbackSearchInputRef = useRef<HTMLInputElement>(null);
  const localSearchInputRef = searchInputRef ?? fallbackSearchInputRef;

  // Baseline used to detect actual edits vs TipTap normalisation.
  const baselineRef = useRef<string | null>(null);
  // Immutable snapshots share unchanged subtrees, so dirty checks need no
  // Markdown serialization and undo can still restore a clean document.
  const baselineDocRef = useRef<Node | null>(null);
  const savingDocRef = useRef<Node | null>(null);

  // Gates every save path: true only after a focused editor update (a real user
  // edit). TipTap's markdown round-trip isn't byte-stable, so getMarkdown() can
  // drift from the baseline with no edit (e.g. baseline captured against a
  // different editor instance across StrictMode's mount→unmount→remount); without
  // this gate an unmount/blur flush would persist that drift as a rewrite.
  const hasUserEditedRef = useRef(false);

  // Lets the auto-save / dirty accessors read the live editor without
  // re-creating callbacks. Assigned after useEditor returns.
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);

  // Live dirty check (editor vs baseline, not React state) — used by auto-save
  // to decide whether there's anything to persist. Requires a real user edit so
  // a load-time normalisation drift can never be flushed to disk.
  const isEditorDirty = useCallback(() => {
    const ed = editorRef.current;
    return (
      hasUserEditedRef.current &&
      ed != null &&
      !ed.isDestroyed &&
      baselineDocRef.current !== null &&
      !ed.state.doc.eq(baselineDocRef.current)
    );
  }, []);

  const getContent = useCallback(() => {
    const ed = editorRef.current;
    if (!ed) return "";
    savingDocRef.current = ed.state.doc;
    const markdown = ed.getMarkdown();
    // Document attributes can change without changing the saved Markdown.
    // The shared save hook skips the write (and markSaved) in that case.
    if (markdown === baselineRef.current) baselineDocRef.current = savingDocRef.current;
    return markdown;
  }, []);

  const markDocumentSaved = useCallback(
    (markdown: string) => {
      // Single-flight saves capture one snapshot; newer typing must not become
      // the baseline when an older write finishes.
      baselineDocRef.current = savingDocRef.current;
      markSaved(markdown);
    },
    [markSaved],
  );

  // All save orchestration — write mutation, mid-turn conflict check, teardown
  // guard, and debounce/flush wiring — lives in the shared hook, identical to
  // the Monaco editor. This surface only supplies its own content access.
  const { autoSave, saveDisabled, writeFile } = useEditorAutoSave({
    conversationId,
    path,
    canEdit,
    isDirty,
    setDirty,
    hasExternalUpdate,
    markSaved: markDocumentSaved,
    reconcileServerContent,
    dismissExternalUpdate,
    baselineRef,
    getContent,
    isEditorDirty,
    discardDraft: () => {
      if (hasExternalUpdate) discardAndApplyExternal();
      else setContentRef.current?.(baselineRef.current ?? content);
    },
  });

  const canSaveNow = canEdit && isDirty && !saveDisabled && !hasExternalUpdate;
  const saveNow = useCallback(() => {
    if (canSaveNow) autoSave.flush();
  }, [autoSave, canSaveNow]);

  let saveStatus: SaveStatus = "idle";
  if (canEdit) {
    if (writeFile.isPending) saveStatus = "saving";
    else if (isDirty && saveDisabled) saveStatus = "offline";
    else if (isDirty && writeFile.isError) saveStatus = "error";
    else if (isDirty) saveStatus = "unsaved";
    else if (writeFile.isSuccess) saveStatus = "saved";
  }
  const saveAction =
    canSaveNow && (saveStatus === "unsaved" || saveStatus === "error") ? saveNow : undefined;

  useEffect(() => {
    if (!onSaveStatusChange) return;
    onSaveStatusChange(saveStatus, saveAction);
    if (saveStatus !== "saved") return;
    const timer = window.setTimeout(() => onSaveStatusChange("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [onSaveStatusChange, saveStatus, saveAction]);

  useEffect(() => () => onSaveStatusChange?.("idle"), [onSaveStatusChange]);

  // Extensions are created once per component mount.
  const extensions = useMemo(
    () => [
      ...createMarkdownDocumentExtensions(conversationId, path, sourceWorkspaceRef.current),
      createCommentDecorationExtension(commentStateRef),
      createSearchDecorationExtension(searchStateRef),
    ],
    // Resource and path changes remount the editor; image reads retain this source workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const editor = useEditor({
    // Create after commit so a concurrent render cannot outlive TipTap's mount timer.
    immediatelyRender: false,
    extensions,
    // contentType: 'markdown' tells @tiptap/markdown to parse the content
    // string as markdown rather than treating it as HTML/JSON.
    content,
    contentType: "markdown",
    editable: canEdit,
    onUpdate: ({ editor: ed, transaction }) => {
      // A transaction that changed no document is a no-op for our purposes (e.g.
      // setEditable's synthetic update). It can't have altered the markdown, so
      // re-baselining on it would only clobber an unsaved edit — skip entirely.
      if (transaction && !transaction.docChanged) return;
      // Only a genuine user edit should flag dirty. The first update, or any
      // update before the user focuses, is TipTap re-serialising the freshly
      // loaded doc — its markdown round-trip isn't byte-stable, so getMarkdown()
      // drifts from the on-disk bytes. Re-baseline instead of flagging dirty so
      // merely opening a file never autosaves a normalised rewrite. A code-block
      // language change is a user edit even though it arrives blurred (the
      // picker holds focus), so isUserEditUpdate also honours its flag.
      if (baselineDocRef.current === null || !isUserEditUpdate(ed.isFocused, transaction)) {
        baselineRef.current = ed.getMarkdown();
        baselineDocRef.current = ed.state.doc;
        setDirty(false);
        return;
      }
      // A focused update is a real user edit — from here a save may write.
      hasUserEditedRef.current = true;
      setDirty(!ed.state.doc.eq(baselineDocRef.current));
    },
    onCreate: ({ editor: ed }) => {
      // Capture baseline after the initial content has been parsed.
      baselineRef.current = ed.getMarkdown();
      baselineDocRef.current = ed.state.doc;
    },
  });
  editorRef.current = editor;
  useFileContentReader(
    useCallback(
      () => (canEdit && editor && !editor.isDestroyed ? editor.getMarkdown() : content),
      [canEdit, editor, content],
    ),
  );

  // Auto-save wiring: debounce on edit, flush on blur. A programmatic
  // setContentRef (emitUpdate=false) emits no "update", so we never re-save
  // our own injected content.
  useEffect(() => {
    if (!editor) return;
    // Schedule only on user edits; a pre-focus normalisation update re-baselines
    // in onUpdate above and must not trigger a write. A blurred code-block
    // language change is a user edit (flagged on its transaction), so schedule
    // it too — otherwise the picker's change never persists.
    const onUpdate = (props?: { transaction?: Transaction }) => {
      // Mirror the onUpdate-config guard: a no-op transaction changed no markdown,
      // so there is nothing to save — never schedule a write for it.
      if (props?.transaction && !props.transaction.docChanged) return;
      if (isUserEditUpdate(editor.isFocused, props?.transaction)) autoSave.schedule();
    };
    const onBlur = () => autoSave.flush();
    editor.on("update", onUpdate);
    editor.on("blur", onBlur);
    return () => {
      editor.off("update", onUpdate);
      editor.off("blur", onBlur);
    };
  }, [editor, autoSave]);

  // Register an in-place content setter so the outer sync hook can update
  // the editor without triggering a full remount (preserves scroll/cursor).
  // emitUpdate=false suppresses onUpdate so we recapture baseline manually,
  // preventing the editor from being incorrectly flagged as dirty.
  //
  // Scroll is saved and restored via requestAnimationFrame: ProseMirror's
  // selectionToDOM re-establishes the cursor in the new DOM, which can cause
  // the browser to scroll the selection into view after the full-document
  // replace — undoing the user's scroll position.
  useEffect(() => {
    if (!editor) return;
    setContentRef.current = (newContent: string) => {
      if (editor.isDestroyed) return;
      const savedScroll = scrollContainerRef.current?.scrollTop ?? 0;
      editor.commands.setContent(newContent, { emitUpdate: false, contentType: "markdown" });
      baselineRef.current = editor.getMarkdown();
      baselineDocRef.current = editor.state.doc;
      // Programmatic replace establishes a fresh baseline — no user edits relative to it.
      hasUserEditedRef.current = false;
      setDirty(false);
      requestAnimationFrame(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = savedScroll;
        }
      });
    };
    return () => {
      setContentRef.current = null;
    };
  }, [editor, setContentRef, setDirty, path]);

  // Keep editor editable flag in sync with canEdit changes. Pass emitUpdate:
  // false so toggling editability doesn't fire a doc-less "update" (which the
  // onUpdate guard also ignores, but there's no reason to emit it at all).
  useEffect(() => {
    editor?.setEditable(canEdit, false);
  }, [editor, canEdit]);

  return (
    <div className="relative flex flex-col h-full">
      {truncated && <TruncatedBanner />}
      <MarkdownSearchBar
        editor={editor}
        searchStateRef={searchStateRef}
        open={searchOpen}
        onClose={() => onSearchHandled?.()}
        inputRef={localSearchInputRef}
      />
      {canEdit && (
        <ToolbarPlugin
          editor={editor}
          onSave={saveNow}
          showSaveStatus={!onSaveStatusChange}
          isSaving={writeFile.isPending}
          isDirty={isDirty}
          saveError={writeFile.isError}
          saveDisabled={saveDisabled}
          hasExternalUpdate={hasExternalUpdate}
        />
      )}
      <div
        ref={scrollContainerRef}
        onScroll={handleScrollPersist}
        className="relative flex-1 overflow-auto px-8 py-6"
        onMouseDown={(event) => {
          linkMouseDownRef.current = { x: event.clientX, y: event.clientY };
        }}
        // Follow links with one click in both modes. Alt-click places the
        // editing caret; Shift-click and dragging retain text selection.
        onClick={(event) => {
          const mouseDown = linkMouseDownRef.current;
          linkMouseDownRef.current = null;
          if (event.defaultPrevented || event.button !== 0) return;
          const anchor = (event.target as Element).closest("a[href]");
          if (!anchor) return;
          const href = anchor.getAttribute("href");
          // The editor may collapse a previous selection only after click.
          // Suppress navigation for a selection gesture, not that stale range.
          const selectingText =
            window.getSelection()?.isCollapsed === false &&
            (event.detail > 1 ||
              (mouseDown &&
                (Math.abs(event.clientX - mouseDown.x) > 4 ||
                  Math.abs(event.clientY - mouseDown.y) > 4)));
          if (
            !href ||
            /^[?#]/.test(href) ||
            selectingText ||
            (canEdit && !event.metaKey && !event.ctrlKey && (event.altKey || event.shiftKey))
          ) {
            event.preventDefault();
            return;
          }
          if (isWorkspaceRelativeSrc(href)) {
            event.preventDefault();
            const filePath = resolveWorkspacePath(path, href);
            if (filePath) openFile?.(filePath);
            return;
          }
          followLinkWithPopupFallback(event, href, conversationId);
          // Contenteditable anchors have no native navigation, including
          // modified clicks and the desktop shell's external-browser path.
          if (!event.defaultPrevented) {
            event.preventDefault();
            window.open(href, "_blank", "noopener,noreferrer");
          }
        }}
      >
        {!editor && <ContentSkeleton label="Preparing editor…" rows={6} />}
        <EditorContent
          editor={editor}
          className="outline-none max-w-none text-ui text-foreground tiptap-md-content"
        />
      </div>
      {canEdit && editor && (
        <TableHandles editor={editor} scrollContainerRef={scrollContainerRef} />
      )}
      {canEdit && editor && (
        <MarkdownLinkBubble editor={editor} path={path} scrollContainerRef={scrollContainerRef} />
      )}
      {canEdit && sessionActive && !isDirty && !hasExternalUpdate && (
        <FileViewNotice
          path={path}
          message="Triune is still working — edits you make now may be overwritten when it saves this file. Wait for it to finish, or copy your changes first."
        />
      )}
      {canEdit && isDirty && hasExternalUpdate && (
        <div className="absolute bottom-0 left-0 right-0 z-10 flex items-center gap-2 border-t border-border bg-warning/10 px-4 py-1.5 text-sm text-foreground backdrop-blur-sm">
          <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" />
          <span className="flex-1">This file was modified externally while you were editing.</span>
          <TooltipButton
            type="button"
            className="rounded px-2 py-0.5 font-medium hover:bg-muted transition-colors"
            onClick={dismissExternalUpdate}
          >
            Keep mine
          </TooltipButton>
          <TooltipButton
            type="button"
            className="rounded bg-primary px-2 py-0.5 font-medium text-primary-foreground hover:opacity-90 transition-opacity"
            onClick={discardAndApplyExternal}
          >
            Load latest
          </TooltipButton>
        </div>
      )}
      {canEdit && isDirty && !hasExternalUpdate && saveDisabled && (
        <FileViewNotice
          path={path}
          message="Runner offline — changes will save once it reconnects."
        />
      )}
      <MarkdownCommentPlugin
        editor={editor}
        content={content}
        commentStateRef={commentStateRef}
        comments={comments}
        isDirty={isDirty}
        activeSelection={activeSelection}
        onSetActiveSelection={onSetActiveSelection}
        pendingBodyRef={pendingBodyRef}
        canEdit={canEdit}
      />
    </div>
  );
}
