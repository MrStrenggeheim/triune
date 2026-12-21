// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Fragment, Schema, Slice, type Mark, type Node as DocumentNode } from "@tiptap/pm/model";
import { EditorState, Plugin, TextSelection, type Command } from "@tiptap/pm/state";
import { EditorView, type NodeViewConstructor } from "@tiptap/pm/view";
import { closeHistory, history, isHistoryTransaction, redo, undo } from "@tiptap/pm/history";
import { chainCommands, baseKeymap } from "@tiptap/pm/commands";
import { keymap } from "@tiptap/pm/keymap";
import { inlineComposerLinks, type ComposerLink } from "@/lib/composerLinks";
import { inlineMentions } from "@/lib/composerMentions";
import { ComposerLinkChip } from "./ComposerLinkChip";
import { ComposerMentionChip } from "./ComposerMentionChip";
import { isComposerAltNewlineKey } from "@/lib/composerSendShortcutPreferences";
import { isLargeComposerPaste } from "./composerMarkdown";
import {
  composerMarkdownPlugin,
  deleteFoldedMarkdown,
  pastedMarkdown,
} from "./composerMarkdownPlugin";

const schema = new Schema({
  nodes: {
    doc: { content: "inline*", whitespace: "pre" },
    text: { group: "inline" },
    lineBreak: {
      inline: true,
      group: "inline",
      selectable: false,
      parseDOM: [{ tag: "br" }],
      toDOM: () => ["br"],
    },
    mention: {
      inline: true,
      group: "inline",
      atom: true,
      toDOM: (node) => ["span", "@" + node.attrs.item.path],
      attrs: { token: {}, item: {} },
    },
    link: {
      inline: true,
      group: "inline",
      atom: true,
      toDOM: (node) => ["span", node.attrs.link.token],
      attrs: { link: {} },
    },
  },
  marks: { pastedMarkdown },
});

function appendText(nodes: DocumentNode[], text: string, marks?: Mark[]) {
  text.split(/\r\n?|\n/).forEach((line, index) => {
    if (index > 0) nodes.push(schema.nodes.lineBreak.create(null, null, marks));
    if (line) nodes.push(schema.text(line, marks));
  });
}

function linkNode(link: ComposerLink) {
  return schema.nodes.link.create({ link });
}

function documentFor(text: string, links = inlineComposerLinks(text)) {
  const nodes: DocumentNode[] = [];
  const atoms = [
    ...inlineMentions(text).map(({ start, token, item }) => ({
      start,
      token,
      node: schema.nodes.mention.create({ token, item }),
    })),
    ...links.map((link) => ({
      ...link,
      node: linkNode(link),
    })),
  ].sort((a, b) => a.start - b.start);
  let end = 0;
  for (const { start, token, node } of atoms) {
    if (start < end) continue;
    appendText(nodes, text.slice(end, start));
    nodes.push(node);
    end = start + token.length;
  }
  appendText(nodes, text.slice(end));
  return schema.topNodeType.create(null, nodes);
}

function atomText(node: DocumentNode, forClipboard = false): string {
  if (node.type === schema.nodes.lineBreak) return "\n";
  if (node.type === schema.nodes.link) return node.attrs.link.token;
  return forClipboard ? "@" + node.attrs.item.path : node.attrs.token;
}

function draftText(doc: DocumentNode, position = doc.content.size): string {
  return doc.textBetween(0, position, "", (node) => atomText(node));
}

function editorPosition(doc: DocumentNode, offset: number) {
  let position = 0;
  let remaining = offset;
  doc.forEach((node) => {
    if (remaining <= 0) return;
    const length = node.isText ? node.nodeSize : atomText(node).length;
    position += node.isText ? Math.min(remaining, length) : 1;
    remaining -= length;
  });
  return position;
}

const insertLineBreak: Command = (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(schema.nodes.lineBreak.create()).scrollIntoView());
  return true;
};

function moveCaretToDocumentEdge(edge: "start" | "end"): Command {
  return ({ doc, tr }, dispatch, view) => {
    if (dispatch) {
      const position = edge === "start" ? 0 : doc.content.size;
      dispatch(tr.setSelection(TextSelection.create(doc, position)).scrollIntoView());
      view?.focus();
    }
    return true;
  };
}

function deleteAdjacentLink(direction: -1 | 1): Command {
  return (state, dispatch) => {
    const { selection } = state;
    if (!selection.empty) {
      let containsLink = false;
      state.doc.nodesBetween(selection.from, selection.to, (node) => {
        if (node.type === schema.nodes.link) containsLink = true;
      });
      if (!containsLink) return false;
      dispatch?.(closeHistory(state.tr.deleteSelection()).scrollIntoView());
      return true;
    }
    if (!(selection instanceof TextSelection) || !selection.$cursor) return false;
    const { pos, nodeBefore, nodeAfter } = selection.$cursor;
    const adjacent = direction === -1 ? nodeBefore : nodeAfter;
    if (adjacent?.type !== schema.nodes.link) return false;
    const start = direction === -1 ? pos - adjacent.nodeSize : pos;
    dispatch?.(closeHistory(state.tr.delete(start, start + adjacent.nodeSize)).scrollIntoView());
    return true;
  };
}

const deleteBackward = chainCommands(deleteFoldedMarkdown(-1), deleteAdjacentLink(-1));
const deleteForward = chainCommands(deleteFoldedMarkdown(1), deleteAdjacentLink(1));
const touchCommands: Partial<Record<string, Command>> = {
  deleteContentBackward: deleteBackward,
  deleteContentForward: deleteForward,
  historyUndo: undo,
  historyRedo: redo,
};

const LINK_PASTE_RANGE = "composer-link-paste-range";

interface PasteRange {
  start: number;
  end: number;
}

function insertPaste(state: EditorState, text: string, id: number) {
  const { $from, $to, empty } = state.selection;
  const start = draftText(state.doc, $from.pos).length;
  const inherited = empty ? (state.storedMarks ?? $from.marks()) : $from.marksAcross($to);
  const existingPaste = schema.marks.pastedMarkdown.isInSet(inherited ?? []);
  const pasteMark =
    existingPaste ??
    (isLargeComposerPaste(text) ? schema.marks.pastedMarkdown.create({ id }) : null);
  const nodes: DocumentNode[] = [];
  appendText(nodes, text, pasteMark ? [pasteMark] : []);
  return closeHistory(
    state.tr
      .replaceSelection(new Slice(Fragment.from(nodes), 0, 0))
      .setMeta(LINK_PASTE_RANGE, { start, end: start + text.length }),
  );
}

function linkifyTypedText(isComposing: () => boolean) {
  return new Plugin({
    appendTransaction(transactions, _, state) {
      if (
        isComposing() ||
        !transactions.some((transaction) => transaction.docChanged) ||
        transactions.some(isHistoryTransaction)
      ) {
        return null;
      }
      const { doc, selection } = state;
      const text = draftText(doc);
      const paste: PasteRange | undefined = transactions
        .map((transaction) => transaction.getMeta(LINK_PASTE_RANGE) as PasteRange | undefined)
        .find(Boolean);
      const pastedText = paste ? text.slice(paste.start, paste.end) : "";
      const standalone = inlineComposerLinks(pastedText).find((link) => link.href === pastedText);
      const transaction = state.tr;
      for (const candidate of inlineComposerLinks(text, Boolean(paste))) {
        // The full draft determines whether this position is inside prose. A standalone
        // clipboard URL keeps its exact punctuation even when followed by existing text.
        const link =
          standalone && candidate.start === paste?.start
            ? { ...standalone, start: candidate.start }
            : candidate;
        const end = link.start + link.token.length;
        if (paste && (link.start < paste.start || end > paste.end)) continue;
        const startPosition = editorPosition(doc, link.start);
        const endPosition = editorPosition(doc, end);
        // Respect existing atoms and leave a URL being typed at the caret editable.
        if (doc.textBetween(startPosition, endPosition, "") !== link.token) continue;
        if (
          !paste &&
          selection.empty &&
          selection.from > startPosition &&
          selection.from <= endPosition
        )
          continue;
        transaction.replaceWith(
          transaction.mapping.map(startPosition),
          transaction.mapping.map(endPosition),
          linkNode(link).mark(doc.resolve(startPosition).nodeAfter?.marks ?? []),
        );
      }
      return transaction.docChanged ? transaction : null;
    },
  });
}

interface ChipView {
  id: number;
  element: HTMLElement;
  content: ReactNode;
}

/** The native field remains the interface to dictation, completion, quote and draft owners.
 * ProseMirror handles browser editing, atomic selection, clipboard and undo while chips are present. */
export function InlineMentionEditor({
  value,
  initialText,
  initialPasteStart,
  label,
  disabled,
  testId,
  onSelectionChange,
}: {
  value: string;
  initialText?: string;
  initialPasteStart?: number;
  label: string;
  disabled?: boolean;
  testId?: string;
  onSelectionChange?: (input: HTMLTextAreaElement) => void;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const beforeFirstPaste = useRef(initialText);
  const firstPasteStart = useRef(initialPasteStart);
  const selectionChange = useRef(onSelectionChange);
  selectionChange.current = onSelectionChange;
  const [chips, setChips] = useState<ChipView[]>([]);
  useLayoutEffect(() => {
    const host = mount.current!;
    const field = host.previousElementSibling as HTMLTextAreaElement;
    const views = new Set<ChipView>();
    let nextChipId = 0;
    let nextPasteId = 0;
    const restoreCaret = (event?: Event) => {
      event?.preventDefault();
      const { doc } = view.state;
      const selection = TextSelection.create(
        doc,
        editorPosition(doc, field.selectionStart),
        editorPosition(doc, field.selectionEnd),
      );
      if (!selection.eq(view.state.selection)) view.dispatch(view.state.tr.setSelection(selection));
      view.focus();
    };
    const chipView: NodeViewConstructor = (node, editor, getPos) => {
      const element = host.ownerDocument.createElement("span");
      element.contentEditable = "false";
      element.className = "inline-flex h-[1lh] max-w-full items-center pe-0.5 align-top";
      const remove = () => {
        const pos = getPos();
        if (pos === undefined || !editor.editable) return;
        const transaction = editor.state.tr.delete(pos, pos + node.nodeSize);
        editor.dispatch(
          closeHistory(transaction.setSelection(TextSelection.create(transaction.doc, pos))),
        );
        editor.focus();
      };
      const chip = {
        id: nextChipId++,
        element,
        content:
          node.type === schema.nodes.link ? (
            <ComposerLinkChip link={node.attrs.link} onRemove={remove} />
          ) : (
            <ComposerMentionChip item={node.attrs.item} onRemove={remove} inline />
          ),
      };
      views.add(chip);
      return {
        dom: element,
        stopEvent: () => true,
        ignoreMutation: () => true,
        destroy: () => {
          views.delete(chip);
        },
      };
    };
    const before = beforeFirstPaste.current;
    const currentText = field.value;
    const { selectionStart, selectionEnd } = field;
    const seededPaste = before !== undefined && before !== currentText;
    const initialDoc = seededPaste ? documentFor(before, []) : documentFor(currentText);
    const initialEnd = seededPaste
      ? Math.max(0, selectionStart + before.length - currentText.length)
      : selectionEnd;
    const initialStart = seededPaste ? (firstPasteStart.current ?? initialEnd) : selectionStart;
    const view = new EditorView(host, {
      state: EditorState.create({
        doc: initialDoc,
        selection: TextSelection.create(
          initialDoc,
          editorPosition(initialDoc, initialStart),
          editorPosition(initialDoc, initialEnd),
        ),
        plugins: [
          history(),
          linkifyTypedText(() => viewRef.current?.composing ?? false),
          composerMarkdownPlugin(() => viewRef.current?.composing ?? false),
          keymap({
            "Mod-z": undo,
            "Mod-Shift-z": redo,
            "Mod-y": redo,
            "Ctrl-Home": moveCaretToDocumentEdge("start"),
            "Ctrl-End": moveCaretToDocumentEdge("end"),
            Backspace: deleteBackward,
            Delete: deleteForward,
            Enter: insertLineBreak,
            "Shift-Enter": insertLineBreak,
          }),
          keymap(baseKeymap),
        ],
      }),
      editable: () => !field.disabled && !field.readOnly,
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "data-inline-mention-editor": "",
        class:
          "[&_img.ProseMirror-separator]:inline composer-input-text min-h-[1lh] max-h-[180px] overflow-y-auto whitespace-pre-wrap break-words text-ui text-foreground outline-none md:min-h-[42px]",
      },
      nodeViews: { mention: chipView, link: chipView },
      dispatchTransaction(tr) {
        if (tr.getMeta("uiEvent") === "cut") closeHistory(tr);
        view.updateState(view.state.apply(tr));
        const { doc, selection } = view.state;
        const next = draftText(doc);
        const changed = field.value !== next;
        if (changed)
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
            field,
            next,
          );
        field.setSelectionRange(
          draftText(doc, selection.from).length,
          draftText(doc, selection.to).length,
        );
        if (changed) field.dispatchEvent(new Event("input", { bubbles: true }));
        else if (tr.selectionSet) selectionChange.current?.(field);
        if (tr.docChanged) setChips([...views]);
      },
      clipboardTextSerializer: (slice) =>
        slice.content.textBetween(0, slice.content.size, "", (node) => atomText(node, true)),
      handlePaste(_view, event) {
        const forwarded = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(forwarded, "clipboardData", { value: event.clipboardData });
        if (!field.dispatchEvent(forwarded)) return true;
        const text = (event.clipboardData?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n");
        view.dispatch(insertPaste(view.state, text, nextPasteId++));
        return true;
      },
      handleDOMEvents: {
        keydown(editor, event) {
          if (editor.composing || event.isComposing || event.keyCode === 229) return false;
          if (isComposerAltNewlineKey(event)) {
            event.preventDefault();
            return insertLineBreak(editor.state, editor.dispatch);
          }
          const forwarded = new KeyboardEvent("keydown", event);
          if (field.dispatchEvent(forwarded)) return false;
          event.preventDefault();
          return true;
        },
        beforeinput(editor, event) {
          if (!editor.editable || editor.composing || event.isComposing || !event.cancelable)
            return false;
          const command = touchCommands[event.inputType];
          if (!command?.(editor.state, editor.dispatch)) return false;
          event.preventDefault();
          return true;
        },
        focus() {
          field.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
          return false;
        },
        blur(_, event) {
          field.dispatchEvent(
            new FocusEvent("focusout", { bubbles: true, relatedTarget: event.relatedTarget }),
          );
          return false;
        },
      },
    });
    viewRef.current = view;
    if (seededPaste) {
      view.dispatch(
        insertPaste(view.state, currentText.slice(initialStart, selectionStart), nextPasteId++),
      );
    }
    setChips([...views]);
    field.addEventListener("composer-caret", restoreCaret);
    field.addEventListener("focus", restoreCaret);
    if (field === document.activeElement) restoreCaret();
    return () => {
      const focused = view.hasFocus() || view.dom.contains(document.activeElement);
      const start = field.selectionStart;
      viewRef.current = null;
      field.removeEventListener("composer-caret", restoreCaret);
      field.removeEventListener("focus", restoreCaret);
      view.destroy();
      if (focused)
        queueMicrotask(() => {
          if (field.isConnected && !field.disabled && document.activeElement === document.body) {
            field.focus();
            field.setSelectionRange(start, start);
          }
        });
    };
  }, []);
  useLayoutEffect(() => {
    const view = viewRef.current!;
    const { doc } = view.state;
    if (draftText(doc) !== value) {
      const next = documentFor(value);
      // Keep pasted ranges in untouched text when completion or dictation updates the draft.
      const children: DocumentNode[] = [];
      doc.forEach((node) => children.push(node.mark([])));
      const plain = Fragment.from(children);
      const from = plain.findDiffStart(next.content);
      if (from !== null) {
        const { a, b } = plain.findDiffEnd(next.content)!;
        const overlap = Math.max(0, from - Math.min(a, b));
        const to = a + overlap;
        const replacement = next.slice(from, b + overlap);
        const start = doc.resolve(from);
        const inherited = from === to ? start.marks() : (start.nodeAfter?.marks ?? []);
        const mark = schema.marks.pastedMarkdown.isInSet(inherited);
        const transaction = view.state.tr.replace(from, to, replacement);
        if (mark && (from === to || mark.isInSet(doc.resolve(to).nodeBefore?.marks ?? []))) {
          transaction.addMark(from, from + replacement.size, mark);
        }
        view.dispatch(transaction);
      }
    }
    view.setProps({ editable: () => !disabled });
    view.dom.setAttribute("aria-label", label);
    view.dom.setAttribute("aria-disabled", String(Boolean(disabled)));
    if (testId) view.dom.dataset.testid = testId;
  }, [value, label, disabled, testId]);
  return (
    <div ref={mount}>
      {chips.map((chip) => createPortal(chip.content, chip.element, String(chip.id)))}
    </div>
  );
}
