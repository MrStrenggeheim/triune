// Modified for Triune.
import {
  readReferenceDraft,
  writeReferenceDraft,
  subscribeReferenceDraft,
} from "@/lib/contextReferenceDrafts";
import { referenceIdentity, type ComposerReference } from "@/lib/contextReferences";
import { toast } from "@/lib/notifications";
import {
  type KeyboardEvent,
  type RefObject,
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
} from "react";

import {
  inlineMentionToken,
  mentionAfterEdit,
  type MentionItem,
  type MentionState,
} from "@/lib/composerMentions";
import type { WorkspaceFile } from "@/hooks/useWorkspaceChangedFiles";

/**
 * Inputs the host composer supplies. The data source (workspace API vs. host
 * filesystem) and the mention-token state live in the composer — only the
 * stateful glue (selection index, tagged chips, attach/drill/remove handlers,
 * keyboard navigation, top-row preselect) is shared here, so the two composers
 * can't drift.
 */
export interface MentionBrowserParams {
  /** Active mention token, owned by the composer (recomputed on text change). */
  referenceDraftKey?: string;
  mention: MentionState | null;
  /** Clear or replace the active token (e.g. on attach, drill, or dismiss). */
  setMention: (next: MentionState | null) => void;
  /** Current directory's entries — already filtered, folders-first, capped. */
  mentionEntries: WorkspaceFile[];
  /** The textarea value and a setter (which may also flag the draft dirty). */
  text: string;
  setText: (next: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** On mobile, Enter inserts a newline rather than acting on the menu. */
  isMobile?: boolean;
}

export interface MentionBrowser {
  mentionIndex: number;
  mentionOpen: boolean;
  mentionedItems: MentionItem[];
  setMentionedItems: React.Dispatch<React.SetStateAction<MentionItem[]>>;
  /** Attach a file (isDir=false) or whole folder (isDir=true) as a chip. */
  attachReference: (reference: ComposerReference) => void;
  attachMention: (path: string, isDir: boolean) => void;
  /** Drill into a folder: rewrite the token to ``@<dir>/`` and keep browsing. */
  openMentionDir: (path: string) => void;
  removeMentionedItem: (index: number) => void;
  /** Handle a key event for the open menu; returns true when it consumed it. */
  handleKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  updateMention: (input: HTMLTextAreaElement, previous?: string) => void;
  onSelectionChange: (input: HTMLTextAreaElement) => void;
  dismiss: () => void;
  onBlur: (event: React.FocusEvent<HTMLTextAreaElement>) => void;
}

function inheritedQuote(reference: ComposerReference) {
  return reference.version === 1 && reference.scope === "quote" && Boolean(reference.inherited_by);
}

function editableReferences(id: string): ComposerReference[] {
  return readReferenceDraft(id).filter((reference) => !inheritedQuote(reference));
}

function referenceMention(reference: ComposerReference): MentionItem {
  return { path: reference.source_title, isDir: false, reference };
}

/**
 * Shared ``@``-file-mention controller for the in-session composer and the
 * new-session launcher. Owns the selection index, the tagged-chip list, and
 * the attach/drill/remove + keyboard behaviour; the composer owns the token
 * state and supplies the directory listing (its data source differs).
 */
export function useMentionBrowser(params: MentionBrowserParams): MentionBrowser {
  const {
    mention,
    setMention,
    mentionEntries,
    text,
    setText,
    textareaRef,
    isMobile = false,
  } = params;
  const [mentionIndex, setMentionIndex] = useState(-1);
  const [mentionedItems, setMentionedItems] = useState<MentionItem[]>(() =>
    params.referenceDraftKey
      ? editableReferences(params.referenceDraftKey).map(referenceMention)
      : [],
  );
  const mentionOpen = mention != null;
  const referenceKey = params.referenceDraftKey;
  const loadedKey = useRef(referenceKey);
  if (loadedKey.current !== referenceKey) {
    loadedKey.current = referenceKey;
    setMentionedItems(referenceKey ? editableReferences(referenceKey).map(referenceMention) : []);
  }
  useEffect(() => {
    if (!referenceKey || loadedKey.current !== referenceKey) return;
    try {
      // The quote carries its source inline. Keep the saved provenance for a retried insertion.
      writeReferenceDraft(referenceKey, [
        ...readReferenceDraft(referenceKey).filter(inheritedQuote),
        ...mentionedItems.flatMap((item) => (item.reference ? [item.reference] : [])),
      ]);
    } catch {
      toast.error("Could not save chat references for reload. Keep this draft open.");
    }
  }, [referenceKey, mentionedItems]);
  useEffect(() => {
    if (!referenceKey) return;
    return subscribeReferenceDraft(referenceKey, () => {
      const references = editableReferences(referenceKey);
      setMentionedItems((current) => {
        const existing = current.flatMap((item) =>
          item.reference ? [referenceIdentity(item.reference)] : [],
        );
        if (existing.join() === references.map(referenceIdentity).join()) return current;
        return [...current.filter((item) => !item.reference), ...references.map(referenceMention)];
      });
    });
  }, [referenceKey]);
  const pendingCaret = useRef<{ value: string; offset: number } | null>(null);
  useLayoutEffect(() => {
    const pending = pendingCaret.current;
    const input = textareaRef.current;
    if (!input || !pending || pending.value !== text) return;
    pendingCaret.current = null;
    input.setSelectionRange(pending.offset, pending.offset);
    if (input.dispatchEvent(new Event("composer-caret", { cancelable: true }))) input.focus();
  }, [text, textareaRef]);

  const insertMention = (item: MentionItem) => {
    if (!mention) return;
    const token = inlineMentionToken(item);
    const caret = mention.start + token.length;
    const next = text.slice(0, mention.start) + token + text.slice(mention.end);
    pendingCaret.current = { value: next, offset: caret };
    setText(next);
    setMention(null);
    setMentionIndex(-1);
  };
  const attachReference = (reference: ComposerReference) =>
    insertMention({ path: reference.source_title, isDir: false, reference });

  // Pre-select the top row whenever the listing changes — lets Enter/Tab act on
  // the top hit without arrowing first. Keyed by type+path so a file and a dir
  // of the same name stay distinct. (Render-phase state adjustment, the React
  // "store-previous-props" pattern — mirrors the slash menu's reset.)
  const prevMentionMatchesRef = useRef<string[]>([]);
  const mentionEntryKeys = mentionEntries.map((e) => `${e.type}:${e.path}`);
  if (
    mentionEntryKeys.length !== prevMentionMatchesRef.current.length ||
    mentionEntryKeys.some((k, i) => k !== prevMentionMatchesRef.current[i])
  ) {
    prevMentionMatchesRef.current = mentionEntryKeys;
    setMentionIndex(mentionEntryKeys.length > 0 ? 0 : -1);
  }

  const attachMention = (path: string, isDir: boolean) => insertMention({ path, isDir });

  const openMentionDir = (path: string) => {
    if (!mention) return;
    const inserted = `@${path}/`;
    const next = text.slice(0, mention.start) + inserted + text.slice(mention.end);
    const caret = mention.start + inserted.length;
    pendingCaret.current = { value: next, offset: caret };
    setText(next);
    setMention({ query: `${path}/`, start: mention.start, end: caret });
    setMentionIndex(0);
  };

  const removeMentionedItem = (index: number) =>
    setMentionedItems((prev) => prev.filter((_, i) => i !== index));

  const dismiss = () => {
    setMention(null);
    setMentionIndex(-1);
  };
  const onBlur: MentionBrowser["onBlur"] = ({ relatedTarget }) => {
    if (!(
      relatedTarget instanceof Element && relatedTarget.closest("[data-context-reference-picker]")
    ))
      dismiss();
  };
  const updateMention: MentionBrowser["updateMention"] = (input, previous = text) =>
    setMention(mentionAfterEdit(previous, input.value, input.selectionStart, mention));
  const onSelectionChange: MentionBrowser["onSelectionChange"] = (input) => {
    if (
      mention &&
      input.value === text &&
      (input.selectionStart !== mention.end || input.selectionEnd !== mention.end)
    )
      dismiss();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!mentionOpen) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      dismiss();
      return true;
    }
    if (mentionEntries.length === 0) return false;
    const active = mentionIndex >= 0 ? mentionEntries[mentionIndex] : undefined;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setMentionIndex((i) => (i + 1) % mentionEntries.length);
      return true;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setMentionIndex((i) => (i <= 0 ? mentionEntries.length - 1 : i - 1));
      return true;
    }
    // Enter: open a folder (drill in) or attach a file. Tab: attach the
    // highlighted row as a unit — whole folder or file — without drilling.
    if (e.key === "Enter" && !e.shiftKey && !isMobile && active) {
      e.preventDefault();
      if (active.type === "directory") openMentionDir(active.path);
      else attachMention(active.path, false);
      return true;
    }
    if (e.key === "Tab" && active) {
      e.preventDefault();
      attachMention(active.path, active.type === "directory");
      return true;
    }
    return false;
  };

  return {
    mentionIndex,
    mentionOpen,
    mentionedItems,
    setMentionedItems,
    attachMention,
    attachReference,
    openMentionDir,
    removeMentionedItem,
    handleKeyDown,
    updateMention,
    onSelectionChange,
    dismiss,
    onBlur,
  };
}
