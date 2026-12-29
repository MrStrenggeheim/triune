// Modified for Triune.
import { createRef, useState, type ClipboardEvent, type FormEvent, type ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inlineMentionToken } from "@/lib/composerMentions";
import {
  ChatComposer,
  ComposerTextarea,
  ComposerSendButton,
  COMPOSER_LABELS_MIN_GAP_PX,
} from "./ChatComposer";

describe("ChatComposer", () => {
  it("keeps the editor and attachment actions outside the keyboard action row", async () => {
    const user = userEvent.setup();
    render(
      <ChatComposer
        keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
        input={{ "aria-label": "Draft" }}
        slots={{ attachments: <button type="button">Remove attachment</button> }}
        actions={{
          leading: <button type="button">Add</button>,
          trailing: <ComposerSendButton label="Send" />,
        }}
      />,
    );
    const draft = screen.getByRole("textbox", { name: "Draft" });
    const remove = screen.getByRole("button", { name: "Remove attachment" });
    const add = screen.getByRole("button", { name: "Add" });
    const send = screen.getByRole("button", { name: "Send" });
    const row = add.closest("[data-composer-action-row]");
    expect(row).toContainElement(send);
    expect(row).not.toContainElement(draft);
    expect(row).not.toContainElement(remove);
    await user.tab();
    expect(draft).toHaveFocus();
    await user.tab();
    expect(remove).toHaveFocus();
    await user.tab();
    expect(add).toHaveFocus();
    await user.tab();
    expect(send).toHaveFocus();
    await user.tab({ shift: true });
    expect(add).toHaveFocus();
  });

  function renderEditor(initial: string, submitWithModEnter = false) {
    const onKeyDown = vi.fn();
    function Editor() {
      const [value, setValue] = useState(initial);
      return (
        <ChatComposer
          keyboard={{ submitWithModEnter, preventsKeyboardSubmit: false }}
          input={{
            "aria-label": "Draft",
            value,
            onChange: (event) => setValue(event.target.value),
            onKeyDown,
          }}
          actions={{ leading: null, trailing: null }}
        />
      );
    }
    render(<Editor />);
    return { input: screen.getByRole("textbox") as HTMLTextAreaElement, onKeyDown };
  }

  function caretToEnd(input: HTMLTextAreaElement) {
    input.setSelectionRange(input.value.length, input.value.length);
  }

  it.each([
    ["1.", "  1. "],
    ["2)", "  2) "],
    ["-", "  - "],
    ["*", "  * "],
  ])("indents %s when typed with a space and keeps the Markdown marker", (marker, expected) => {
    const { input } = renderEditor(marker);
    caretToEnd(input);
    fireEvent.keyDown(input, { key: " " });
    expect(input).toHaveValue(expected);
  });

  it("leaves markers after other text alone", () => {
    const { input } = renderEditor("Step 1.");
    caretToEnd(input);
    fireEvent.keyDown(input, { key: " " });
    expect(input).toHaveValue("Step 1.");
  });

  it("increments numbered lists with Shift+Enter", () => {
    const { input, onKeyDown } = renderEditor("  9. First item");
    caretToEnd(input);
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(input).toHaveValue("  9. First item\n  10. ");
    expect(onKeyDown).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ shouldSubmitFromKeyboard: false }),
    );
  });

  it.each(["-", "*", "•"])("continues %s bullets with the same marker", (marker) => {
    const { input } = renderEditor(`  ${marker} First item`);
    caretToEnd(input);
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(input).toHaveValue(`  ${marker} First item\n  ${marker} `);
  });

  it("ends a list when Shift+Enter follows an empty marker", () => {
    const { input } = renderEditor("- First item\n- ");
    caretToEnd(input);
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(input).toHaveValue("- First item\n");
  });

  it("preserves the unselected marker when Shift+Enter replaces a selected list body", () => {
    const { input } = renderEditor("- selected text");
    input.setSelectionRange(2, input.value.length);
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(input).toHaveValue("- \n- ");
    expect(input.selectionStart).toBe(5);
    expect(input.selectionEnd).toBe(5);
  });

  it("leaves list continuation to a route handler that prevents Shift+Enter", () => {
    const { input, onKeyDown } = renderEditor("- First item");
    onKeyDown.mockImplementation((event) => event.preventDefault());
    caretToEnd(input);
    expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(false);
    expect(onKeyDown).toHaveBeenCalledOnce();
    expect(input).toHaveValue("- First item");
  });

  it("ignores Enter and Space while an IME composition is active", () => {
    const { input } = renderEditor("  1. 日本", true);
    caretToEnd(input);
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(input).toHaveValue("  1. 日本");
    fireEvent.change(input, { target: { value: "-" } });
    caretToEnd(input);
    fireEvent.keyDown(input, { key: " ", isComposing: true });
    expect(input).toHaveValue("-");
  });

  it("submits a list on plain Enter with the default shortcut", () => {
    const { input, onKeyDown } = renderEditor("  1. First item");
    caretToEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("  1. First item");
    expect(onKeyDown).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ shouldSubmitFromKeyboard: true }),
    );
  });

  it("continues a list on plain Enter when Mod+Enter is the send shortcut", () => {
    const { input, onKeyDown } = renderEditor("  1. First item", true);
    caretToEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("  1. First item\n  2. ");
    expect(onKeyDown).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ shouldSubmitFromKeyboard: false }),
    );
  });

  it("sends on Mod+Enter without continuing the list", () => {
    const { input, onKeyDown } = renderEditor("  1. First item", true);
    caretToEnd(input);
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(input).toHaveValue("  1. First item");
    expect(onKeyDown).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ shouldSubmitFromKeyboard: true }),
    );
  });

  it("keeps route-owned input and submit handlers on the shared surface", () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn((event: FormEvent) => event.preventDefault());
    const inputRef = createRef<HTMLTextAreaElement>();
    render(
      <form onSubmit={onSubmit}>
        <ChatComposer
          data-testid="shared-composer"
          keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
          input={{ ref: inputRef, "aria-label": "Message", onChange }}
          actions={{
            leading: <span>Context controls</span>,
            trailing: <ComposerSendButton label="Send" />,
          }}
        />
      </form>,
    );
    expect(screen.getByTestId("shared-composer")).toHaveAttribute("data-composer-card");
    expect(inputRef.current).toBe(screen.getByRole("textbox"));
    expect(inputRef.current?.parentElement).toHaveClass("relative", "overflow-hidden");
    expect(screen.getByText("Context controls").parentElement?.parentElement).toHaveClass(
      "@container/composer-actions",
    );
    fireEvent.change(inputRef.current!, { target: { value: "Keep this draft" } });
    expect(onChange).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-00127e1312af7a
  it.skip("scopes responsive draft typography to the input area, not the toolbar", () => {
    render(
      <ChatComposer
        keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
        input={{ "aria-label": "Draft" }}
        actions={{ leading: <span>Composer actions</span>, trailing: null }}
      />,
    );
    const input = screen.getByRole("textbox");
    expect(input).toHaveClass("composer-input-text", "text-ui");
    expect(input.parentElement).toHaveClass("composer-input-text", "text-ui");
    expect(input).not.toHaveClass("text-[13px]", "leading-[20.8px]");
    expect(screen.getByText("Composer actions").closest(".composer-input-text")).toBeNull();
  });

  it("preserves interrupt and pending-creation states", () => {
    const { rerender } = render(<ComposerSendButton label="Interrupt" interrupt />);
    expect(screen.getByRole("button", { name: "Interrupt" })).toBeEnabled();
    rerender(<ComposerSendButton label="Starting session" busy disabled />);
    expect(screen.getByRole("button", { name: "Starting session" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Starting session" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
  });

  // TRIUNE-FULL-AUDIT-4fa9ca93262865
  it.skip("uses the theme primary color for an enabled send action", () => {
    render(<ComposerSendButton label="Send" />);
    expect(screen.getByRole("button", { name: "Send" })).toHaveClass(
      "bg-primary",
      "text-primary-foreground",
      "disabled:bg-muted",
      "disabled:text-muted-foreground",
    );
  });

  it("uses the same button size in send and interrupt states", () => {
    const { rerender } = render(<ComposerSendButton label="Send" />);
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toHaveClass("size-8");
    expect(send.className).toContain("md:size-7");
    rerender(<ComposerSendButton label="Interrupt" interrupt />);
    const interrupt = screen.getByRole("button", { name: "Interrupt" });
    expect(interrupt).toHaveClass("size-8");
    expect(interrupt.className).toContain("md:size-7");
  });

  it("places context, overlays, attachments and controls around the same input", () => {
    const cardRef = createRef<HTMLDivElement>();
    render(
      <ChatComposer
        ref={cardRef}
        keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
        input={{ "aria-label": "Message", disabled: true }}
        slots={{
          beforeInput: <span>Quote</span>,
          inputBackdrop: <span>Highlight</span>,
          inputHint: <span>Skills</span>,
          attachments: <span>Attachment</span>,
        }}
        actions={{
          leading: <span>Add</span>,
          trailing: <ComposerSendButton label="Send" disabled />,
        }}
      />,
    );
    const input = screen.getByRole("textbox");
    const inputArea = input.parentElement!;
    expect(Array.from(inputArea.children)).toEqual([
      screen.getByText("Highlight"),
      input,
      screen.getByText("Skills"),
    ]);
    expect(Array.from(cardRef.current!.children)).toEqual([
      screen.getByText("Quote"),
      inputArea,
      screen.getByText("Attachment"),
      screen.getByText("Add").parentElement!.parentElement,
    ]);
    expect(input).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("filters composition keys before invoking controller keyboard behavior", () => {
    const onKeyDown = vi.fn();
    render(<ComposerTextarea aria-label="Draft" onKeyDown={onKeyDown} />);
    const input = screen.getByRole("textbox");
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onKeyDown).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onKeyDown).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onKeyDown).toHaveBeenCalledOnce();
  });

  it("shares send intent and touch newline precedence without submitting for the controller", () => {
    const onKeyDown = vi.fn();
    const props = {
      input: { "aria-label": "Draft", onKeyDown },
      actions: { leading: null, trailing: null },
    };
    const { rerender } = render(
      <ChatComposer
        {...props}
        keyboard={{ submitWithModEnter: true, preventsKeyboardSubmit: false }}
      />,
    );
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onKeyDown).toHaveBeenLastCalledWith(expect.anything(), {
      shouldSubmitFromKeyboard: false,
      shouldPreferSendOverCompletion: false,
      shouldSteerAllFromKeyboard: false,
    });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(onKeyDown).toHaveBeenLastCalledWith(expect.anything(), {
      shouldSubmitFromKeyboard: true,
      shouldPreferSendOverCompletion: true,
      shouldSteerAllFromKeyboard: false,
    });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, shiftKey: true });
    expect(onKeyDown).toHaveBeenLastCalledWith(expect.anything(), {
      shouldSubmitFromKeyboard: false,
      shouldPreferSendOverCompletion: false,
      shouldSteerAllFromKeyboard: true,
    });
    onKeyDown.mockClear();
    rerender(
      <ChatComposer
        {...props}
        keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
      />,
    );
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(onKeyDown).toHaveBeenLastCalledWith(expect.anything(), {
      shouldSubmitFromKeyboard: true,
      shouldPreferSendOverCompletion: false,
      shouldSteerAllFromKeyboard: true,
    });
    onKeyDown.mockClear();
    rerender(
      <ChatComposer
        {...props}
        keyboard={{ submitWithModEnter: true, preventsKeyboardSubmit: true }}
      />,
    );
    expect(fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })).toBe(true);
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
  ])(
    "inserts a line break at the caret on Alt+Enter (mod-enter: %s, touch: %s)",
    (submitWithModEnter, preventsKeyboardSubmit) => {
      const onKeyDown = vi.fn();
      const onChange = vi.fn();
      render(
        <ChatComposer
          keyboard={{ submitWithModEnter, preventsKeyboardSubmit }}
          input={{ "aria-label": "Draft", defaultValue: "firstsecond", onChange, onKeyDown }}
          actions={{ leading: null, trailing: null }}
        />,
      );
      const input = screen.getByRole<HTMLTextAreaElement>("textbox");
      input.setSelectionRange(5, 5);

      expect(fireEvent.keyDown(input, { key: "Enter", altKey: true })).toBe(false);
      expect(input).toHaveValue("first\nsecond");
      expect(input.selectionStart).toBe(6);
      expect(onChange).toHaveBeenCalledOnce();
      // Menus and send chords never see it, so it can't complete or submit.
      expect(onKeyDown).not.toHaveBeenCalled();
    },
  );

  it("leaves Alt chords with Ctrl/Cmd, or mid-composition, to the browser", () => {
    const onKeyDown = vi.fn();
    render(
      <ChatComposer
        keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
        input={{ "aria-label": "Draft", defaultValue: "draft", onKeyDown }}
        actions={{ leading: null, trailing: null }}
      />,
    );
    const input = screen.getByRole("textbox");
    expect(fireEvent.keyDown(input, { key: "Enter", altKey: true, ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Enter", altKey: true, metaKey: true })).toBe(true);
    fireEvent.compositionStart(input);
    expect(fireEvent.keyDown(input, { key: "Enter", altKey: true })).toBe(true);
    expect(input).toHaveValue("draft");
  });

  it("submits Shift+Enter and Alt+Enter line breaks around an inline reference", () => {
    const token = inlineMentionToken({
      path: "Notes",
      isDir: false,
      reference: { version: 2, url: "/c/notes", source_id: "notes", source_title: "Notes" },
    });
    const submit = vi.fn();
    function RichDraft() {
      const [value, setValue] = useState(`See ${token} first.`);
      return (
        <ChatComposer
          keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
          input={{
            value,
            "aria-label": "Draft",
            onChange: (event) => setValue(event.target.value),
            onKeyDown: (event, intent) => {
              if (!intent.shouldSubmitFromKeyboard) return;
              event.preventDefault();
              submit(value);
            },
          }}
          actions={{ leading: null, trailing: null }}
        />
      );
    }

    const { container } = render(<RichDraft />);
    const editor = screen.getByRole("textbox", { name: "Draft" });
    const mirror = container.querySelector("textarea")!;
    expect(mirror).toHaveClass("absolute!");
    fireEvent.keyDown(editor, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(editor, { key: "Enter", altKey: true });
    expect(submit).not.toHaveBeenCalled();
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(submit).toHaveBeenCalledWith(`\n\nSee ${token} first.`);
  });

  it("keeps a URL editable while typing and activates the editor at the boundary", () => {
    const url = "https://example.test/a?query=a%2Bb#part";
    const { input } = renderEditor("");
    fireEvent.change(input, { target: { value: url } });
    expect(screen.getByRole("textbox", { name: "Draft" })).toBe(input);
    fireEvent.change(input, { target: { value: `${url} ` } });
    expect(screen.getByRole("textbox", { name: "Draft" })).toHaveAttribute(
      "data-inline-mention-editor",
    );
    expect(input).toHaveValue(`${url} `);
  });

  it("waits for native composition to finish before styling Markdown", () => {
    const { input } = renderEditor("");
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "> 引用" } });
    expect(screen.getByRole("textbox", { name: "Draft" })).toBe(input);
    fireEvent.compositionEnd(input);
    const editor = screen.getByRole("textbox", { name: "Draft" });
    expect(editor.querySelector("[data-composer-markdown=quote]")).toHaveTextContent("> 引用");
    expect(input).toHaveValue("> 引用");
  });

  it("activates on a native paste and retains the rich editor when the paste is undone", async () => {
    const createRange = document.createRange.bind(document);
    const measureCaret = vi.spyOn(document, "createRange").mockImplementation(() => {
      const range = createRange();
      range.getBoundingClientRect = () => new DOMRect();
      range.getClientRects = () => [new DOMRect()] as unknown as DOMRectList;
      return range;
    });
    const user = userEvent.setup();
    const url = "https://github.com/org/repo/pull/42?diff=split#files";
    const original = "Review this today";
    const pasted = `Review ${url} today`;
    try {
      const { input } = renderEditor(original);
      await user.click(input);
      input.setSelectionRange(7, 11);
      await user.paste(url);
      const editor = screen.getByRole("textbox", { name: "Draft" });
      expect(editor).toHaveAttribute("data-inline-mention-editor");
      expect(editor).toHaveFocus();
      expect(input).toHaveValue(pasted);
      expect(input.selectionStart).toBe(7 + url.length);
      expect(screen.getByText("repo#42")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Remove link github.com" }));
      expect(input).toHaveValue("Review  today");
      expect(screen.getByRole("textbox", { name: "Draft" })).toBe(editor);
      fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
      expect(input).toHaveValue(pasted);
      fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
      expect(input).toHaveValue(original);
      expect(screen.getByRole("textbox", { name: "Draft" })).toBe(editor);
      fireEvent.keyDown(editor, { key: "z", ctrlKey: true, shiftKey: true });
      expect(input).toHaveValue(pasted);
    } finally {
      measureCaret.mockRestore();
    }
  });

  it("gives the attachment handler first refusal on a clipboard with link text", () => {
    const onPaste = vi.fn((event: ClipboardEvent<HTMLTextAreaElement>) => event.preventDefault());
    render(
      <ChatComposer
        keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
        input={{ "aria-label": "Draft", onPaste }}
        actions={{ leading: null, trailing: null }}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Draft" });
    fireEvent.paste(input, { clipboardData: { getData: () => "https://example.test/" } });
    expect(onPaste).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox", { name: "Draft" })).toBe(input);
    expect(input).toHaveValue("");
  });

  it("undoes a closing fence pasted into the native field", async () => {
    const user = userEvent.setup();
    const incomplete = "```text\nsource\n";
    const { input } = renderEditor(incomplete);
    await user.click(input);
    caretToEnd(input);
    await user.paste("```");
    const editor = screen.getByRole("textbox", { name: "Draft" });
    expect(screen.getByRole("button", { name: /^Edit code block/ })).toBeVisible();
    expect(input).toHaveValue(incomplete + "```");
    fireEvent.keyDown(editor, { key: "z", ctrlKey: true });
    expect(input).toHaveValue(incomplete);
    expect(screen.queryByRole("button", { name: /^Edit code block/ })).toBeNull();
  });

  it("keeps a native large paste through submission and mention edits", async () => {
    const user = userEvent.setup();
    const submit = vi.fn();
    const pasted = "α".repeat(2_000) + "\n  keep trailing space  ";
    const source = `Before ${pasted} after`;
    function Draft() {
      const [value, setValue] = useState("Before replace after");
      return (
        <>
          <ChatComposer
            keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
            input={{
              value,
              "aria-label": "Draft",
              onChange: (event) => setValue(event.target.value),
              onKeyDown: (event, { shouldSubmitFromKeyboard }) => {
                if (!shouldSubmitFromKeyboard) return;
                event.preventDefault();
                submit(value);
              },
            }}
            actions={{ leading: null, trailing: null }}
          />
          <button
            type="button"
            onClick={() => setValue(value + inlineMentionToken({ path: "notes.md", isDir: false }))}
          >
            Complete mention
          </button>
        </>
      );
    }

    render(<Draft />);
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Draft" });
    await user.click(field);
    field.setSelectionRange(7, 14);
    await user.paste(pasted);
    const editor = screen.getByRole("textbox", { name: "Draft" });
    expect(editor).toHaveFocus();
    expect(field).toHaveValue(source);
    expect(field.selectionStart).toBe(7 + pasted.length);
    expect(screen.getByRole("button", { name: /^Edit pasted text/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(submit).toHaveBeenCalledWith(source);

    await user.click(screen.getByRole("button", { name: "Complete mention" }));
    await user.click(screen.getByRole("button", { name: "Remove notes.md" }));
    expect(field).toHaveValue(source);
    expect(editor).toHaveFocus();
    expect(screen.getByRole("button", { name: /^Edit pasted text/ })).toBeVisible();
  });

  it("renders a restored trailing link and returns to plain input on external reset", () => {
    const url = "https://example.test/a?query=1#heading";
    const composer = (value: string) => (
      <ChatComposer
        keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
        input={{ value, "aria-label": "Draft", onChange: () => {} }}
        actions={{ leading: null, trailing: null }}
      />
    );
    const { rerender } = render(composer(url));
    expect(screen.getByRole("textbox", { name: "Draft" })).toHaveAttribute(
      "data-inline-mention-editor",
    );
    rerender(composer(""));
    expect(screen.getByRole("textbox", { name: "Draft" })).toBeInstanceOf(HTMLTextAreaElement);
  });
});

describe("ChatComposer label collapse", () => {
  class StubResizeObserver {
    static callbacks: ResizeObserverCallback[] = [];
    constructor(callback: ResizeObserverCallback) {
      StubResizeObserver.callbacks.push(callback);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  const fireResize = () => {
    for (const callback of StubResizeObserver.callbacks) callback([], {} as ResizeObserver);
  };
  // Width of a group once its label is hidden and only the icon remains.
  const ICON_WIDTH = 40;
  const ROW_PADDING = 16;

  afterEach(() => {
    StubResizeObserver.callbacks = [];
    vi.unstubAllGlobals();
  });

  /**
   * jsdom does no layout, so stand in for it: the row is `layout.rowWidth`
   * wide with 8px side padding, and each group's natural width follows the
   * text inside it (10px per character) — except that, exactly like the real
   * CSS, a collapsed row hides the labels and leaves each group its icon width.
   */
  function renderMeasuredComposer(actions: { leading: ReactNode; trailing: ReactNode }) {
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
    const layout = { rowWidth: 0 };
    const composer = (next: typeof actions) => (
      <ChatComposer
        keyboard={{ submitWithModEnter: false, preventsKeyboardSubmit: false }}
        input={{ "aria-label": "Message" }}
        actions={{ ...next, testId: "row", leadingTestId: "leading", trailingTestId: "trailing" }}
      />
    );
    const view = render(composer(actions));
    const row = screen.getByTestId("row");
    row.style.paddingLeft = "8px";
    row.style.paddingRight = "8px";
    Object.defineProperty(row, "clientWidth", { configurable: true, get: () => layout.rowWidth });
    for (const group of [screen.getByTestId("leading"), screen.getByTestId("trailing")]) {
      Object.defineProperty(group, "scrollWidth", {
        configurable: true,
        get: () =>
          row.dataset.labels === "collapsed" ? ICON_WIDTH : (group.textContent?.length ?? 0) * 10,
      });
    }
    return { row, layout, rerender: (next: typeof actions) => view.rerender(composer(next)) };
  }

  it("collapses the labels to icons once both groups stop fitting on one line with a gap", () => {
    const { row, layout } = renderMeasuredComposer({
      leading: <span>Bypass permissions</span>,
      trailing: <span>Fable 5.1 xHigh</span>,
    });
    const needed = 180 + 150 + COMPOSER_LABELS_MIN_GAP_PX;
    layout.rowWidth = needed + ROW_PADDING;
    fireResize();
    expect(row).not.toHaveAttribute("data-labels");
    layout.rowWidth = needed + ROW_PADDING - 1;
    fireResize();
    expect(row).toHaveAttribute("data-labels", "collapsed");
  });

  it("judges the expanded labels while collapsed, so icon-width room never brings them back", () => {
    const { row, layout } = renderMeasuredComposer({
      leading: <span>Bypass permissions</span>,
      trailing: <span>Fable 5.1 xHigh</span>,
    });
    layout.rowWidth = 200;
    fireResize();
    expect(row).toHaveAttribute("data-labels", "collapsed");
    // Plenty of room for two icons (2 × 40 + 24), none for the labels (354).
    layout.rowWidth = 300;
    fireResize();
    expect(row).toHaveAttribute("data-labels", "collapsed");
    layout.rowWidth = 180 + 150 + COMPOSER_LABELS_MIN_GAP_PX + ROW_PADDING;
    fireResize();
    expect(row).not.toHaveAttribute("data-labels");
  });

  it("re-measures when the controls inside the row change", async () => {
    const { row, layout, rerender } = renderMeasuredComposer({
      leading: <span>Manual</span>,
      trailing: <span>Sonnet 5</span>,
    });
    layout.rowWidth = 300;
    fireResize();
    expect(row).not.toHaveAttribute("data-labels");
    rerender({ leading: <span>Manual</span>, trailing: <span>Fable 5.1 (1M context) xHigh</span> });
    await waitFor(() => expect(row).toHaveAttribute("data-labels", "collapsed"));
    rerender({ leading: <span>Manual</span>, trailing: <span>Sonnet 5</span> });
    await waitFor(() => expect(row).not.toHaveAttribute("data-labels"));
  });
});
