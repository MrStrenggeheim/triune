// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
import type { MarkSpec, Node } from "@tiptap/pm/model";
import { closeHistory } from "@tiptap/pm/history";
import { Plugin, PluginKey, TextSelection, type Command } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { composerMarkdown } from "./composerMarkdown";
import styles from "./composerMarkdown.module.css";

export const pastedMarkdown: MarkSpec = {
  attrs: { id: {} },
  inclusive: false,
  toDOM: () => ["span", 0],
};

interface Fold {
  from: number;
  to: number;
  kind: "paste" | "fence";
  language?: string;
  open?: boolean;
}

interface MarkdownPreviewState {
  folds: Fold[];
  decorations: DecorationSet;
  needsRefresh?: boolean;
}

const previewKey = new PluginKey<MarkdownPreviewState>("composerMarkdown");
const refreshPreviews = "refreshComposerMarkdown";
const overlaps = (a: Fold, b: Fold) => a.from < b.to && b.from < a.to;

function pastedRanges(doc: Node) {
  const ranges: Fold[] = [];
  let previousId: number | undefined;
  doc.forEach((node, from) => {
    const id = doc.type.schema.marks.pastedMarkdown.isInSet(node.marks)?.attrs.id;
    if (id !== undefined) {
      const last = ranges.at(-1);
      if (id === previousId && last) last.to = from + node.nodeSize;
      else ranges.push({ from, to: from + node.nodeSize, kind: "paste" });
    }
    previousId = id;
  });
  return ranges;
}

function foldControl(fold: Fold, text: string) {
  const label = fold.kind === "paste" ? "pasted text" : "code block";
  const lineCount = text.split("\n").length;
  const title = fold.kind === "paste" ? "Pasted text" : fold.language || "Code";
  const summary = `${title} · ${lineCount} ${lineCount === 1 ? "line" : "lines"}`;
  // Keep the caret after the visible control when the underlying text is hidden.
  return Decoration.widget(
    fold.open ? fold.from : fold.to,
    (view, getPos) => {
      const button = view.dom.ownerDocument.createElement("button");
      button.type = "button";
      button.className = styles.preview;
      button.textContent = fold.open ? `▾ ${summary}` : `▸ ${summary}`;
      button.setAttribute("aria-expanded", String(Boolean(fold.open)));
      button.setAttribute("aria-label", `${fold.open ? "Collapse" : "Edit"} ${label}: ${summary}`);
      button.disabled = !view.editable;
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => {
        const controlPosition = getPos();
        if (controlPosition === undefined || !view.editable || view.composing) return;
        const current = previewKey
          .getState(view.state)
          ?.folds.find(
            (range) =>
              range.kind === fold.kind &&
              range.open === fold.open &&
              (range.open ? range.from : range.to) === controlPosition,
          );
        if (!current) return;
        const position = current.open ? current.to : current.from;
        const { doc, tr } = view.state;
        tr.setMeta(previewKey, { ...current, open: !current.open }).setSelection(
          TextSelection.create(doc, position),
        );
        if (!current.open && current.kind === "paste") {
          tr.setStoredMarks(doc.resolve(position).nodeAfter?.marks ?? []);
        }
        view.dispatch(tr.scrollIntoView());
        view.focus();
      });
      return button;
    },
    {
      key: `${label}:${summary}:${fold.open}`,
      marks: [],
      side: -1,
      stopEvent: () => true,
      ignoreSelection: true,
    },
  );
}

function markdownPreviews(doc: Node, revealed: Fold[]): MarkdownPreviewState {
  // Every non-text node occupies one document position, including each newline.
  const text = doc.textBetween(0, doc.content.size, "", (node) =>
    node.type.name === "lineBreak" ? "\n" : "\uFFFC",
  );
  const pasted = pastedRanges(doc);
  const markup = composerMarkdown(text);
  const folds = [...pasted];
  for (const range of markup) {
    if (range.kind !== "fence") continue;
    const fence = { ...range, kind: "fence" as const };
    if (!pasted.some((paste) => overlaps(fence, paste))) folds.push(fence);
  }
  const decorations: Decoration[] = [];
  for (const range of markup) {
    if (range.kind === "fence") continue;
    decorations.push(
      Decoration.inline(range.from, range.to, {
        class: range.kind === "quote" ? styles.quote : styles.code,
        "data-composer-markdown": range.kind,
      }),
    );
  }
  for (const fold of folds) {
    fold.open = revealed.some((range) => range.kind === fold.kind && overlaps(range, fold));
    decorations.push(foldControl(fold, text.slice(fold.from, fold.to)));
    if (fold.open) {
      if (fold.kind === "fence") {
        decorations.push(Decoration.inline(fold.from, fold.to, { class: styles.code }));
      }
      continue;
    }
    decorations.push(Decoration.inline(fold.from, fold.to, { class: styles.folded }));
    doc.nodesBetween(fold.from, fold.to, (node, from) => {
      if (!node.isText) {
        decorations.push(Decoration.node(from, from + node.nodeSize, { class: styles.folded }));
      }
    });
  }
  return { folds, decorations: DecorationSet.create(doc, decorations) };
}

export function composerMarkdownPlugin(isComposing: () => boolean) {
  return new Plugin<MarkdownPreviewState>({
    key: previewKey,
    state: {
      init: (_, { doc }) => markdownPreviews(doc, []),
      apply(transaction, previous) {
        const toggle = transaction.getMeta(previewKey) as Fold | undefined;
        if (!transaction.docChanged && !toggle && !transaction.getMeta(refreshPreviews))
          return previous;
        const folds = previous.folds.map((fold) => ({
          ...fold,
          from: transaction.mapping.map(fold.from, 1),
          to: transaction.mapping.map(fold.to, -1),
        }));
        if (isComposing()) {
          return {
            folds,
            decorations: previous.decorations.map(transaction.mapping, transaction.doc),
            needsRefresh: true,
          };
        }
        const revealed = folds.filter(
          (fold) => fold.open && (!toggle || toggle.from !== fold.from),
        );
        if (toggle?.open) revealed.push(toggle);
        return markdownPreviews(transaction.doc, revealed);
      },
    },
    props: {
      decorations: (state) => previewKey.getState(state)?.decorations,
      handleDOMEvents: {
        compositionend(view) {
          // Let ProseMirror finish reading the browser's composition before repainting.
          setTimeout(() => {
            if (
              !view.isDestroyed &&
              !view.composing &&
              previewKey.getState(view.state)?.needsRefresh
            ) {
              view.dispatch(view.state.tr.setMeta(refreshPreviews, true));
            }
          }, 0);
          return false;
        },
      },
    },
    appendTransaction(_, previous, state) {
      if (isComposing()) return null;
      const { selection } = state;
      const folds = previewKey.getState(state)?.folds;
      const hiddenAt = (position: number) =>
        folds?.find(({ from, to, open }) => !open && from < position && position < to);
      const start = hiddenAt(selection.from);
      if (selection.empty) {
        if (!start) return null;
        const edge = previous.selection.from >= start.to ? start.from : start.to;
        return state.tr.setSelection(TextSelection.create(state.doc, edge));
      }
      const end = hiddenAt(selection.to);
      if (!start && !end) return null;
      const from = start?.from ?? selection.from;
      const to = end?.to ?? selection.to;
      const backward = selection.anchor > selection.head;
      return state.tr.setSelection(
        TextSelection.create(state.doc, backward ? to : from, backward ? from : to),
      );
    },
    view(editor) {
      let editable = editor.editable;
      return {
        update(view) {
          if (editable === view.editable) return;
          editable = view.editable;
          view.dom.querySelectorAll<HTMLButtonElement>(`.${styles.preview}`).forEach((button) => {
            button.disabled = !editable;
          });
        },
      };
    },
  });
}

export function deleteFoldedMarkdown(direction: -1 | 1): Command {
  return (state, dispatch) => {
    if (!state.selection.empty) return false;
    const position = state.selection.from;
    const fold = previewKey
      .getState(state)
      ?.folds.find(({ from, to, open }) => !open && position === (direction < 0 ? to : from));
    if (!fold) return false;
    dispatch?.(closeHistory(state.tr.delete(fold.from, fold.to)).scrollIntoView());
    return true;
  };
}
