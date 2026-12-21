// Modified for Triune.
import {
  forwardRef,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ComponentPropsWithoutRef,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { ArrowUpIcon, Loader2Icon, SquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { isImeCompositionKeyEvent } from "@/lib/ime";
import {
  isComposerAltNewlineKey,
  isComposerSendKey,
  isComposerSteerAllKey,
} from "@/lib/composerSendShortcutPreferences";
import { CHAT_COLUMN_WIDTH } from "@/pages/chatLayout";
import "./composerShelves.css";
import { InlineMentionEditor } from "./InlineMentionEditor";
import { composerMarkdown, isLargeComposerPaste } from "./composerMarkdown";
import { inlineComposerLinks } from "@/lib/composerLinks";
import { inlineMentions } from "@/lib/composerMentions";

export const COMPOSER_COLUMN_WIDTH = `w-full ${CHAT_COLUMN_WIDTH}`;

/**
 * Content aligns 8px inside the card. Docked trays keep their own 12px inset.
 */
export const COMPOSER_CONTENT_INSET_CLASS = "px-2";
export const COMPOSER_TEXT_INSET_CLASS = "px-3 pt-3 pb-1";
export const COMPOSER_BLOCK_INSET_CLASS = "mx-2";
export const COMPOSER_TRAY_INSET_CLASS = "mx-3";

/**
 * Minimum free space (px) the action row keeps between its leading and
 * trailing groups. Once the row is narrower than both groups plus this gap,
 * the controls' text labels collapse to icons instead of wrapping.
 */
export const COMPOSER_LABELS_MIN_GAP_PX = 24;

/** Hides a control's text label while the action row is collapsed to icons. */
export const COMPOSER_COLLAPSED_LABEL_CLASS =
  "group-data-[labels=collapsed]/composer-actions:hidden";

/**
 * Hides a workspace-bar chip's text label while the bar is collapsed to icons.
 * Only the directory and branch chips carry it: the PR number and the context
 * percentage are short and informative, so they stay visible.
 */
export const COMPOSER_WORKSPACE_COLLAPSED_LABEL_CLASS =
  "group-data-[labels=collapsed]/composer-workspace:hidden group-data-[labels=collapsed]/composer-actions:hidden";

export interface ComposerKeyIntent {
  shouldSubmitFromKeyboard: boolean;
  shouldPreferSendOverCompletion: boolean;
  shouldSteerAllFromKeyboard: boolean;
}

interface ChatComposerProps extends Omit<ComponentPropsWithoutRef<"div">, "children"> {
  keyboard: {
    submitWithModEnter: boolean;
    preventsKeyboardSubmit: boolean;
  };
  input: Omit<ComponentPropsWithRef<"textarea">, "onKeyDown"> & {
    onMentionSelectionChange?: (input: HTMLTextAreaElement) => void;
    onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>, intent: ComposerKeyIntent) => void;
    "data-testid"?: string;
    "data-slash-command"?: string;
    "data-has-draft"?: string;
  };
  slots?: {
    beforeInput?: ReactNode;
    inputPrefix?: ReactNode;
    inputBackdrop?: ReactNode;
    inputHint?: ReactNode;
    attachments?: ReactNode;
  };
  actions: {
    leading: ReactNode;
    trailing: ReactNode;
    testId?: string;
    leadingTestId?: string;
    trailingTestId?: string;
  };
}

export const ChatComposer = forwardRef<HTMLDivElement, ChatComposerProps>(function ChatComposer(
  { className, input, keyboard, slots, actions, ...props },
  ref,
) {
  const actionRowRef = useRef<HTMLDivElement>(null);
  const actionWidthRef = useRef<HTMLDivElement>(null);
  const leadingRef = useRef<HTMLDivElement>(null);
  const trailingRef = useRef<HTMLDivElement>(null);
  useCollapsedComposerLabels(actionRowRef, actionWidthRef, leadingRef, trailingRef);
  return (
    <div
      ref={ref}
      data-composer-card
      className={cn(
        "composer-reference-surface relative flex w-full flex-col rounded-[var(--composer-outer-radius)] border transition-shadow duration-150 md:min-h-[105px]",
        className,
      )}
      {...props}
    >
      {slots?.beforeInput}
      <ComposerInputArea
        className={slots?.inputPrefix ? "max-h-[320px] overflow-y-auto" : undefined}
      >
        {slots?.inputPrefix}
        <ComposerTextInput input={input} keyboard={keyboard} backdrop={slots?.inputBackdrop} />
        {slots?.inputHint}
      </ComposerInputArea>
      {slots?.attachments}
      <ComposerActionRow ref={actionRowRef} data-testid={actions.testId}>
        {/* Zero-height width probe: resize-observed instead of the row itself,
            whose height the collapse verdict can change. */}
        <div ref={actionWidthRef} className="absolute inset-x-0 top-0 h-0" />
        <ComposerActionGroup ref={leadingRef} side="left" data-testid={actions.leadingTestId}>
          {actions.leading}
        </ComposerActionGroup>
        <ComposerActionGroup ref={trailingRef} side="right" data-testid={actions.trailingTestId}>
          {actions.trailing}
        </ComposerActionGroup>
      </ComposerActionRow>
    </div>
  );
});

/**
 * Collapse the action row's text labels to icons whenever its leading and
 * trailing groups would not fit on one line with `COMPOSER_LABELS_MIN_GAP_PX`
 * between them, and restore them as soon as they fit again. The verdict lands
 * on the row as `data-labels="collapsed"`, which `COMPOSER_COLLAPSED_LABEL_CLASS`
 * turns into `display: none` on each label.
 *
 * Every measurement probes the expanded layout: the attribute is removed, the
 * groups' natural widths are read, and the verdict is written back within the
 * same task, so the probe never paints and the verdict never depends on the
 * previous one. Re-measured when the row's width changes and when the controls
 * inside it change.
 */
function useCollapsedComposerLabels(
  rowRef: RefObject<HTMLDivElement | null>,
  widthRef: RefObject<HTMLDivElement | null>,
  leadingRef: RefObject<HTMLDivElement | null>,
  trailingRef: RefObject<HTMLDivElement | null>,
) {
  useLayoutEffect(() => {
    const row = rowRef.current;
    const width = widthRef.current;
    const leading = leadingRef.current;
    const trailing = trailingRef.current;
    if (!row || !width || !leading || !trailing) return;
    const measure = () => {
      const style = getComputedStyle(row);
      const available =
        row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      // Not laid out yet (hidden, or jsdom): keep the current verdict.
      if (!(available > 0)) return;
      delete row.dataset.labels;
      const gap = Math.max(parseFloat(style.columnGap) || 0, COMPOSER_LABELS_MIN_GAP_PX);
      if (leading.scrollWidth + trailing.scrollWidth + gap > available)
        row.dataset.labels = "collapsed";
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(width);
    const mutationObserver = new MutationObserver(measure);
    mutationObserver.observe(row, { childList: true, characterData: true, subtree: true });
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, [rowRef, widthRef, leadingRef, trailingRef]);
}

/**
 * Collapse the workspace bar's directory and branch labels to icons whenever
 * the bar cannot show every label in full — a label is truncating (the PR
 * number included, since freeing the directory and branch text gives it room),
 * or the row overflows its width — and restore them once they fit again. The
 * verdict lands on the bar as `data-labels="collapsed"`, which
 * `COMPOSER_WORKSPACE_COLLAPSED_LABEL_CLASS` turns into `display: none` on the
 * labels that carry it.
 *
 * The bar's height is fixed, so it is safe to resize-observe directly — the
 * collapse never changes the observed box, so there is no probe element and no
 * observer loop. That holds only while the bar is mounted in a width-constrained
 * parent (it is, in both composers); a shrink-to-fit parent would let the
 * collapse change the bar's width and re-fire the observer. Every measure probes
 * the expanded layout first (labels shown), so the verdict never feeds on its
 * own collapsed widths.
 */
export function useCollapsedWorkspaceLabels(barRef: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const measure = () => {
      delete bar.dataset.labels;
      // Not laid out yet (hidden, or jsdom): keep the current verdict.
      if (!(bar.clientWidth > 0)) return;
      const labels = bar.querySelectorAll<HTMLElement>("[data-workspace-collapse-label]");
      const cramped =
        bar.scrollWidth > bar.clientWidth + 1 ||
        Array.from(labels).some((label) => label.scrollWidth > label.clientWidth + 1);
      if (cramped) bar.dataset.labels = "collapsed";
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(bar);
    const mutationObserver = new MutationObserver(measure);
    mutationObserver.observe(bar, { childList: true, characterData: true, subtree: true });
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, [barRef]);
}

/**
 * Replace ``[start, end)`` (default: the selection) as typed input, so onChange
 * sees it. The editing commands also keep it on the undo stack; the fallback
 * covers environments without them.
 */
function insertComposerText(
  textarea: HTMLTextAreaElement,
  text: string,
  start = textarea.selectionStart,
  end = textarea.selectionEnd,
) {
  textarea.setSelectionRange(start, end);
  const inserted =
    textarea === textarea.ownerDocument.activeElement &&
    typeof document.execCommand === "function" &&
    (text || start === end
      ? document.execCommand("insertText", false, text)
      : document.execCommand("delete"));
  if (inserted) return;
  textarea.setRangeText(text, start, end, "end");
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

export function ComposerTextInput({
  input: { onMentionSelectionChange, ...input },
  keyboard,
  backdrop,
}: Pick<ChatComposerProps, "input" | "keyboard"> & { backdrop?: ReactNode }) {
  const [edit, setEdit] = useState<{
    value: string;
    richEditor: boolean;
    paste?: { text: string; start: number };
  } | null>(null);
  const pendingPaste = useRef<{ text: string; start: number; large: boolean } | undefined>(
    undefined,
  );
  const composing = useRef(false);
  const value = String(input.value ?? edit?.value ?? input.defaultValue ?? "");
  const currentEdit = edit?.value === value ? edit : null;
  // An external draft replacement ends this editing history.
  if (edit && !currentEdit) setEdit(null);
  const richEditor =
    currentEdit?.richEditor ??
    (inlineComposerLinks(value).length > 0 || composerMarkdown(value).length > 0);
  const rich = richEditor || inlineMentions(value).length > 0;
  return (
    <>
      {!rich && backdrop}
      <ComposerTextarea
        {...input}
        onChange={(event) => {
          const next = event.currentTarget.value;
          const paste = pendingPaste.current;
          const hasMarkdown = !richEditor && composerMarkdown(next).length > 0;
          const keepRichEditor =
            rich ||
            (!composing.current &&
              (inlineComposerLinks(next, paste !== undefined).length > 0 ||
                hasMarkdown ||
                paste?.large === true));
          // Keep the native field mounted during composition and while a URL is unfinished.
          if (currentEdit || keepRichEditor || hasMarkdown || inlineComposerLinks(next).length) {
            setEdit({ value: next, richEditor: keepRichEditor, paste });
          }
          input.onChange?.(event);
        }}
        onCompositionStart={(event) => {
          composing.current = true;
          input.onCompositionStart?.(event);
        }}
        onCompositionEnd={(event) => {
          composing.current = false;
          const next = event.currentTarget.value;
          if (
            !rich &&
            next === value &&
            (inlineComposerLinks(next, false).length || composerMarkdown(next).length)
          ) {
            setEdit({ value: next, richEditor: true });
          }
          input.onCompositionEnd?.(event);
        }}
        onPaste={(event) => {
          input.onPaste?.(event);
          if (rich || event.defaultPrevented || input.disabled || input.readOnly) return;
          const text = (event.clipboardData?.getData?.("text/plain") ?? "").replace(/\r\n?/g, "\n");
          const field = event.currentTarget;
          const { value: previous, selectionStart, selectionEnd } = field;
          const large = isLargeComposerPaste(text);
          const next = previous.slice(0, selectionStart) + text + previous.slice(selectionEnd);
          if (
            !large &&
            !composerMarkdown(next).length &&
            !(inlineComposerLinks(text).length && inlineComposerLinks(next).length)
          )
            return;
          event.preventDefault();
          pendingPaste.current = { text: previous, start: selectionStart, large };
          try {
            insertComposerText(field, text);
          } finally {
            pendingPaste.current = undefined;
          }
        }}
        onSelect={(event) => {
          input.onSelect?.(event);
          onMentionSelectionChange?.(event.currentTarget);
        }}
        {...(rich
          ? {
              // Keep the focus proxy at 1px even when auto-grow sets its height.
              // A full-width field here scrolls the paragraph inset away on refocus.
              className: "sr-only absolute! size-px! md:min-h-0",
              tabIndex: -1,
              "aria-hidden": true,
              "aria-label": undefined,
              "data-testid": undefined,
            }
          : {})}
        onKeyDown={(event) => {
          // A newline in every mode and on touch devices; completion menus never see it.
          if (isComposerAltNewlineKey({ ...event, isComposing: event.nativeEvent.isComposing })) {
            event.preventDefault();
            insertComposerText(event.currentTarget, "\n");
            return;
          }
          if (keyboard.preventsKeyboardSubmit && event.key === "Enter") return;
          const insertNewline =
            event.key === "Enter" &&
            (event.shiftKey || keyboard.submitWithModEnter) &&
            !event.altKey &&
            !event.metaKey &&
            !event.ctrlKey;
          const listEdit = insertNewline ? composerListEdit(event.currentTarget) : null;
          const listStartEdit =
            event.key === " " &&
            !event.altKey &&
            !event.shiftKey &&
            !event.metaKey &&
            !event.ctrlKey
              ? composerListStartEdit(event.currentTarget)
              : null;
          const shouldSubmitFromKeyboard = isComposerSendKey(
            { ...event, isComposing: event.nativeEvent.isComposing },
            keyboard.submitWithModEnter,
            keyboard.preventsKeyboardSubmit,
          );
          const shouldSteerAllFromKeyboard = isComposerSteerAllKey(
            { ...event, isComposing: event.nativeEvent.isComposing },
            keyboard.submitWithModEnter,
            keyboard.preventsKeyboardSubmit,
          );
          input.onKeyDown?.(event, {
            shouldSubmitFromKeyboard,
            shouldPreferSendOverCompletion: keyboard.submitWithModEnter && shouldSubmitFromKeyboard,
            shouldSteerAllFromKeyboard,
          });
          if (event.defaultPrevented) return;
          const listChange = listStartEdit ?? listEdit;
          if (listChange) {
            event.preventDefault();
            insertComposerText(
              event.currentTarget,
              listChange.text,
              listChange.start,
              listChange.end,
            );
          }
        }}
      />
      {rich && (
        <InlineMentionEditor
          value={value}
          initialText={currentEdit?.paste?.text}
          initialPasteStart={currentEdit?.paste?.start}
          label={input["aria-label"] ?? input.placeholder ?? "Message"}
          disabled={input.disabled || input.readOnly}
          testId={input["data-testid"]}
          onSelectionChange={onMentionSelectionChange}
        />
      )}
    </>
  );
}

function composerListStartEdit(textarea: HTMLTextAreaElement) {
  const { value, selectionStart, selectionEnd } = textarea;
  if (selectionStart !== selectionEnd) return null;
  const lineStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
  const prefix = value.slice(lineStart, selectionStart);
  const match = prefix.match(/^([ \t]*)([-*]|\d+[.)])$/);
  if (!match) return null;
  const [, indent, marker] = match;
  return {
    start: lineStart,
    end: selectionStart,
    text: `${indent || "  "}${marker} `,
  };
}

function composerListEdit(textarea: HTMLTextAreaElement) {
  const { value, selectionStart, selectionEnd } = textarea;
  const lineStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
  const lineEndIndex = value.indexOf("\n", selectionEnd);
  const lineEnd = lineEndIndex < 0 ? value.length : lineEndIndex;
  const prefix = value.slice(lineStart, selectionStart);
  const match = prefix.match(/^([ \t]*)([-*•]|\d+[.)])([ \t]+)(.*)$/);
  if (!match) return null;
  const [, indent, marker, spacing, content] = match;
  const suffix = value.slice(selectionEnd, lineEnd);
  if (selectionStart === selectionEnd && !content.trim() && !suffix.trim()) {
    return { start: lineStart, end: lineEnd, text: "" };
  }
  // Keep the typed bullet so the draft stays valid Markdown.
  const nextMarker = /^\d/.test(marker)
    ? `${Number.parseInt(marker, 10) + 1}${marker.at(-1)}`
    : marker;
  return { start: selectionStart, end: selectionEnd, text: `\n${indent}${nextMarker}${spacing}` };
}

export function ComposerInputArea({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      data-composer-input-area
      className={cn(
        "composer-input-text relative overflow-hidden text-ui",
        COMPOSER_TEXT_INSET_CLASS,
        className,
      )}
      {...props}
    />
  );
}

/**
 * One wrapping row of chips (attachment tiles, mention chips) on the shared
 * inset line. Chips are measured through their own boxes, so the row pads
 * rather than margins; the chip type picks its gap via ``className``.
 * Past three tile rows the row scrolls, so many chips cannot push the input
 * and Send off screen; ``-mt-1 pt-1`` keeps corner remove buttons unclipped.
 */
export function ComposerChipRow({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      className={cn(
        "-mt-1 flex max-h-[208px] flex-wrap items-start gap-2 overflow-y-auto pt-1 pb-2",
        COMPOSER_CONTENT_INSET_CLASS,
        className,
      )}
      {...props}
    />
  );
}

/**
 * One feedback line under the input (rejected attachments, slash-command
 * errors and /help output). The row's own border box sits on the shared
 * inset line, so it margins rather than pads.
 */
export function ComposerFeedbackRow({
  tone = "muted",
  className,
  ...props
}: ComponentPropsWithoutRef<"div"> & { tone?: "muted" | "error" }) {
  return (
    <div
      className={cn(
        "pb-2 text-sm whitespace-pre-wrap",
        COMPOSER_BLOCK_INSET_CLASS,
        tone === "error" ? "text-destructive" : "text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export const ComposerTextarea = forwardRef<
  HTMLTextAreaElement,
  ComponentPropsWithoutRef<"textarea">
>(function ComposerTextarea(
  { className, onKeyDown, onCompositionStart, onCompositionEnd, ...props },
  ref,
) {
  const isComposingRef = useRef(false);
  return (
    <textarea
      ref={ref}
      className={cn(
        "composer-input-text relative max-h-[180px] w-full resize-none overflow-y-auto border-none bg-transparent p-0 text-ui text-foreground outline-none [scrollbar-width:none] placeholder:text-muted-foreground disabled:opacity-60 md:min-h-[42px] md:select-text [&::-webkit-scrollbar]:hidden",
        className,
      )}
      {...props}
      onCompositionStart={(event) => {
        isComposingRef.current = true;
        onCompositionStart?.(event);
      }}
      onCompositionEnd={(event) => {
        isComposingRef.current = false;
        onCompositionEnd?.(event);
      }}
      onKeyDown={(event) => {
        if (!isImeCompositionKeyEvent(event, isComposingRef.current)) onKeyDown?.(event);
      }}
    />
  );
});

export const ComposerActionRow = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<"div">>(
  function ComposerActionRow({ className, ...props }, ref) {
    return (
      <div
        ref={ref}
        data-composer-action-row
        className={cn(
          "group/composer-actions @container/composer-actions relative flex min-w-0 flex-nowrap items-center justify-between gap-2 data-[labels=collapsed]:gap-1 pt-1 pb-2",
          COMPOSER_CONTENT_INSET_CLASS,
          className,
        )}
        {...props}
      />
    );
  },
);

export const ComposerActionGroup = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<"div"> & { side: "left" | "right" }
>(function ComposerActionGroup({ side, className, ...props }, ref) {
  return (
    <div
      ref={ref}
      className={cn(
        "flex min-w-0 items-center gap-1",
        side === "left" ? "flex-none overflow-visible" : "ml-auto max-w-full shrink-0",
        className,
      )}
      {...props}
    />
  );
});

export const ComposerSendButton = forwardRef<
  HTMLButtonElement,
  Omit<ComponentPropsWithoutRef<typeof Button>, "children"> & {
    label: string;
    busy?: boolean;
    interrupt?: boolean;
  }
>(function ComposerSendButton(
  { label, busy = false, interrupt = false, className, ...props },
  ref,
) {
  return (
    <Button
      ref={ref}
      type="submit"
      size="icon"
      variant={interrupt ? "destructive" : "default"}
      className={cn(
        "size-8 shrink-0 rounded-full bg-clip-border md:size-7",
        !interrupt && "disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100",
        className,
      )}
      aria-label={label}
      aria-busy={busy}
      {...props}
    >
      {busy ? (
        <Loader2Icon className="size-4 animate-spin" />
      ) : interrupt ? (
        <SquareIcon className="size-4 fill-current" />
      ) : (
        <ArrowUpIcon className="size-4" viewBox="4 4 16 16" />
      )}
      <span className="sr-only">{label}</span>
    </Button>
  );
});
