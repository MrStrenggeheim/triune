// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
import { useCallback, useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inlineMentionToken } from "@/lib/composerMentions";
import { InlineMentionEditor } from "./InlineMentionEditor";
import { composerMarkdown } from "./composerMarkdown";

const url = "https://example.test/a?query=a%2Bb&next=%2Ffoo#part";
const removeLink = "Remove link example.test";
const mention = inlineMentionToken({ path: "notes.md", isDir: false });

function renderEditor(initialDraft: string, initialText?: string, initialPasteStart?: number) {
  let setDraft: (value: string) => void;
  function Draft() {
    const [value, setValue] = useState(initialDraft);
    setDraft = setValue;
    const positionAfterPaste = useCallback((field: HTMLTextAreaElement | null) => {
      if (field && initialText !== undefined) {
        field.setSelectionRange(initialDraft.length, initialDraft.length);
      }
    }, []);
    return (
      <>
        <textarea
          ref={positionAfterPaste}
          aria-hidden
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <InlineMentionEditor
          value={value}
          initialText={initialText}
          initialPasteStart={initialPasteStart}
          label="Draft"
        />
      </>
    );
  }
  const { container } = render(<Draft />);
  const field = container.querySelector("textarea")!;
  const editor = screen.getByRole("textbox", { name: "Draft" });
  const select = (start: number, end = start) => {
    field.setSelectionRange(start, end);
    fireEvent(field, new Event("composer-caret"));
  };
  const replaceDraft = (replacement: string) => act(() => setDraft(replacement));
  return { field, editor, select, replaceDraft };
}

function paste(editor: HTMLElement, text: string) {
  fireEvent.paste(editor, {
    clipboardData: { getData: (type: string) => (type === "text/plain" ? text : "") },
  });
}

function historyKey(editor: HTMLElement, redo = false) {
  const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform);
  fireEvent.keyDown(editor, {
    key: redo ? "Z" : "z",
    keyCode: 90,
    ctrlKey: !mac,
    metaKey: mac,
    shiftKey: redo,
  });
}

describe("inline composer links", () => {
  beforeEach(() => {
    const createRange = document.createRange.bind(document);
    vi.spyOn(document, "createRange").mockImplementation(() => {
      const range = createRange();
      range.getClientRects = () => [new DOMRect(0, 0, 1, 1)] as unknown as DOMRectList;
      range.getBoundingClientRect = () => new DOMRect(0, 0, 1, 1);
      return range;
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it("keeps first paste and removal separate in undo and redo", () => {
    const { editor, field } = renderEditor(`Read ${url}`, "Read this", 5);
    const chip = screen.getByRole("button", { name: removeLink });
    expect(field).toHaveValue(`Read ${url}`);

    fireEvent.click(chip);
    expect(field).toHaveValue("Read ");
    expect(editor).toHaveFocus();
    expect(field.selectionStart).toBe(5);

    historyKey(editor);
    expect(field).toHaveValue(`Read ${url}`);
    expect(screen.getByRole("button", { name: removeLink })).toBeVisible();
    historyKey(editor);
    expect(field).toHaveValue("Read this");
    expect([field.selectionStart, field.selectionEnd]).toEqual([5, 9]);
    expect(screen.queryByRole("button", { name: removeLink })).toBeNull();

    historyKey(editor, true);
    expect(field).toHaveValue(`Read ${url}`);
    expect(screen.getByRole("button", { name: removeLink })).toBeVisible();
    historyKey(editor, true);
    expect(field).toHaveValue("Read ");
  });

  it("moves the focused caret across a restored chip before immediate input", async () => {
    const { editor, field, select } = renderEditor(url, "", 0);
    select(url.length);
    historyKey(editor);
    expect(field).toHaveValue("");
    historyKey(editor, true);
    expect(screen.getByRole("button", { name: removeLink })).toBeVisible();

    expect(fireEvent.keyDown(editor, { key: "Home", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(field.selectionStart).toBe(url.length);
    expect(fireEvent.keyDown(editor, { key: "Home", ctrlKey: true })).toBe(false);
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 0]);
    expect(editor).toHaveFocus();

    await act(async () => {
      const selection = document.getSelection()!;
      const text = document.createTextNode("Review ");
      selection.getRangeAt(0).insertNode(text);
      selection.collapse(text, text.length);
      fireEvent.input(editor, { inputType: "insertText", data: text.data });
    });
    await waitFor(() => expect(field).toHaveValue(`Review ${url}`));

    expect(fireEvent.keyDown(editor, { key: "End", ctrlKey: true })).toBe(false);
    expect([field.selectionStart, field.selectionEnd]).toEqual([
      field.value.length,
      field.value.length,
    ]);
    expect(editor).toHaveFocus();
  });

  it.each([".", ")"])("keeps a standalone first-paste URL ending in %s intact", (ending) => {
    const prefix = "Review ";
    const pasted = `https://example.test/a${ending}`;
    const { editor, field } = renderEditor(prefix + pasted, prefix, prefix.length);
    expect(screen.getByRole("button", { name: removeLink })).toBeVisible();
    fireEvent.keyDown(editor, { key: "Backspace" });
    expect(field).toHaveValue(prefix);
    historyKey(editor);
    expect(field).toHaveValue(prefix + pasted);
  });

  it("keeps standalone URL punctuation and leaves sentence punctuation outside the chip", () => {
    const prefix = `${mention}\nReview `;
    const { editor, field, select } = renderEditor(prefix);
    select(prefix.length);
    paste(editor, "https://example.test/a.");
    fireEvent.keyDown(editor, { key: "Backspace" });
    expect(field).toHaveValue(prefix);

    paste(editor, "See (https://example.test/a). Thanks");
    fireEvent.click(screen.getByRole("button", { name: removeLink }));
    expect(field).toHaveValue(`${prefix}See (). Thanks`);
  });

  it.each(["Backspace", "Delete", "touch"])("removes a whole URL with %s", (action) => {
    const prefix = `${mention}\nBefore `;
    const { editor, field, select } = renderEditor(`${prefix}${url} after`);
    select(prefix.length + (action === "Delete" ? 0 : url.length));

    if (action === "touch") {
      fireEvent(
        editor,
        new InputEvent("beforeinput", {
          inputType: "deleteContentBackward",
          bubbles: true,
          cancelable: true,
        }),
      );
    } else {
      fireEvent.keyDown(editor, { key: action });
    }
    expect(field).toHaveValue(`${prefix} after`);
    expect(field.selectionStart).toBe(prefix.length);
    expect(screen.getByRole("button", { name: "Remove notes.md" })).toBeVisible();
    expect(screen.queryByRole("button", { name: removeLink })).toBeNull();
    historyKey(editor);
    expect(screen.getByRole("button", { name: removeLink })).toBeVisible();
  });

  it("pastes immediately and copies and cuts the literal URL with mentions and newlines", () => {
    const { editor, field, select } = renderEditor(`${mention}\n`);
    select(field.value.length);
    paste(editor, url);
    expect(screen.getByRole("button", { name: removeLink })).toBeVisible();
    expect(field).toHaveValue(`${mention}\n${url}`);
    expect(field.selectionStart).toBe(field.value.length);
    select(0, field.value.length);

    const clipboardData = { setData: vi.fn(), clearData: vi.fn() };
    fireEvent.copy(editor, { clipboardData });
    expect(clipboardData.setData).toHaveBeenCalledWith("text/plain", `@notes.md\n${url}`);
    clipboardData.setData.mockClear();
    fireEvent.cut(editor, { clipboardData });
    expect(clipboardData.setData).toHaveBeenCalledWith("text/plain", `@notes.md\n${url}`);
    expect(field).toHaveValue("");
    historyKey(editor);
    expect(field).toHaveValue(`${mention}\n${url}`);
    expect(screen.getByRole("button", { name: removeLink })).toBeVisible();
  });

  it("leaves a typed URL editable until whitespace completes it", async () => {
    const prefix = `${mention}\nRead `;
    const { editor, field, select } = renderEditor(prefix);
    select(prefix.length);
    const text = editor.lastChild as Text;
    const type = async (input: string) => {
      await act(async () => {
        text.appendData(input);
        document.getSelection()?.collapse(text, text.length);
        fireEvent.input(editor, { inputType: "insertText", data: input });
      });
    };

    await type(url);
    await waitFor(() => expect(field).toHaveValue(prefix + url));
    expect(screen.queryByRole("button", { name: removeLink })).toBeNull();
    await type(" ");
    expect(await screen.findByRole("button", { name: removeLink })).toBeVisible();
    expect(field).toHaveValue(`${prefix}${url} `);
    expect(field.selectionStart).toBe(field.value.length);
  });

  it("keeps pasted and typed URLs inside a fenced block as text alongside chips", async () => {
    const prefix = `${mention}\n\`\`\`sh\ncommand `;
    const { editor, field, select } = renderEditor(`${prefix}end\n\`\`\`\n${url}`);
    fireEvent.click(screen.getByRole("button", { name: /^Edit code block/ }));
    select(prefix.length);
    paste(editor, `${url} `);
    expect(field).toHaveValue(`${prefix}${url} end\n\`\`\`\n${url}`);
    expect(screen.getAllByRole("button", { name: removeLink })).toHaveLength(1);

    const selection = document.getSelection()!;
    await act(async () => {
      const text = selection.focusNode as Text;
      const position = selection.focusOffset;
      text.insertData(position, `${url} `);
      selection.collapse(text, position + url.length + 1);
      fireEvent.input(editor, { inputType: "insertText", data: `${url} ` });
    });
    await waitFor(() => expect(field).toHaveValue(`${prefix}${url} ${url} end\n\`\`\`\n${url}`));
    expect(screen.getAllByRole("button", { name: removeLink })).toHaveLength(1);
  });

  it("decorates authored quotes and code spans while copying and editing their literal syntax", () => {
    const raw = "> Run `git status`\nPlain > text\n`unfinished";
    const { editor, select, field } = renderEditor(raw);
    expect(editor.querySelector("[data-composer-markdown=quote]")).toHaveTextContent("> Run");
    const [code] = editor.querySelectorAll("[data-composer-markdown=code]");
    expect(code).toHaveTextContent("`git status`");
    expect(editor.querySelectorAll("[data-composer-markdown=code]")).toHaveLength(1);
    select(0, raw.length);
    const clipboardData = { setData: vi.fn(), clearData: vi.fn() };
    fireEvent.copy(editor, { clipboardData });
    expect(clipboardData.setData).toHaveBeenCalledWith("text/plain", raw);
    select(0, 1);
    fireEvent.keyDown(editor, { key: "Backspace" });
    expect(field).toHaveValue(raw.slice(1));
    expect(editor.querySelector("[data-composer-markdown=quote]")).toBeNull();
  });

  it("pairs matching code delimiters across a soft line break without crossing paragraphs", () => {
    const source = "Use ``one\n`two`\nthree``\n\n`unmatched\n\nplain`";
    const spans = composerMarkdown(source)
      .filter(({ kind }) => kind === "code")
      .map(({ from, to }) => source.slice(from, to));
    expect(spans).toEqual(["``one\n`two`\nthree``"]);
  });

  it("keeps incomplete fences editable and folds matching fences with their exact contents", () => {
    const incomplete = "Before\n~~~~js\n  const value = 'π';\n\n~~~";
    const { editor, field, select } = renderEditor(incomplete);
    expect(screen.queryByRole("button", { name: /^Edit code block/ })).toBeNull();
    select(field.value.length);
    paste(editor, "~  \nAfter");
    const full = incomplete + "~  \nAfter";
    const control = screen.getByRole("button", { name: /^Edit code block/ });
    expect(control).toHaveAttribute("aria-expanded", "false");
    select(0, full.length);
    const clipboardData = { setData: vi.fn(), clearData: vi.fn() };
    fireEvent.copy(editor, { clipboardData });
    expect(clipboardData.setData).toHaveBeenCalledWith("text/plain", full);

    fireEvent.click(control);
    expect(screen.getByRole("button", { name: /^Collapse code block/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(editor).toHaveFocus();
    const content = full.indexOf("π");
    select(content, content + 1);
    paste(editor, "λ");
    expect(field).toHaveValue(full.replace("π", "λ"));
    fireEvent.click(screen.getByRole("button", { name: /^Collapse code block/ }));
    const collapsed = screen.getByRole("button", { name: /^Edit code block/ });
    const caret = window.getSelection()!;
    expect(caret.anchorNode).toBe(editor);
    expect(editor.childNodes[caret.anchorOffset - 1]).toBe(collapsed);
    expect(field).toHaveValue(full.replace("π", "λ"));
  });

  it("keeps a large paste folded through copy, deletion and undo alongside existing chips", () => {
    const prefix = `${mention} ${url}\n`;
    const large = Array.from({ length: 12 }, (_, line) => `\tline ${line}  `).join("\n");
    const { editor, field, select } = renderEditor(prefix);
    select(prefix.length);
    paste(editor, large);
    expect(screen.getByRole("button", { name: /^Edit pasted text/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: removeLink })).toBeInTheDocument();
    expect(field.selectionStart).toBe(prefix.length + large.length);
    select(prefix.length, prefix.length + 2);
    expect(field.selectionEnd).toBe(prefix.length + large.length);
    const clipboardData = { setData: vi.fn(), clearData: vi.fn() };
    fireEvent.copy(editor, { clipboardData });
    expect(clipboardData.setData).toHaveBeenCalledWith("text/plain", large);

    select(field.value.length);
    fireEvent.keyDown(editor, { key: "Backspace" });
    expect(field).toHaveValue(prefix);
    historyKey(editor);
    expect(field).toHaveValue(prefix + large);
    expect(screen.getByRole("button", { name: /^Edit pasted text/ })).toBeInTheDocument();
    historyKey(editor);
    expect(field).toHaveValue(prefix);
    historyKey(editor, true);
    fireEvent.click(screen.getByRole("button", { name: /^Edit pasted text/ }));
    select(prefix.length + 1, prefix.length + 5);
    paste(editor, "row");
    expect(field).toHaveValue(prefix + large.replace("line", "row"));
    expect(screen.getByRole("button", { name: /^Collapse pasted text/ })).toBeInTheDocument();
  });

  it("keeps a completed file mention inside its revealed paste", () => {
    const large = "@notes\n" + "source ".repeat(300);
    const { editor, field, replaceDraft } = renderEditor("");
    paste(editor, large);
    fireEvent.click(screen.getByRole("button", { name: /^Edit pasted text/ }));

    const completed = large.replace("@notes", mention);
    replaceDraft(completed);
    expect(field).toHaveValue(completed);
    const fold = screen.getByRole("button", { name: /^Collapse pasted text/ });
    expect(screen.getByRole("button", { name: "Remove notes.md" })).toBeVisible();
    fireEvent.click(fold);
    expect(screen.getByRole("button", { name: /^Edit pasted text.*2 lines/ })).toBeInTheDocument();
    fireEvent.keyDown(editor, { key: "Backspace" });
    expect(field).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Remove notes.md" })).toBeNull();
  });

  it("lets the existing paste handler claim clipboard attachments", () => {
    const { editor, field, select } = renderEditor(mention);
    select(field.value.length);
    const claimPaste = vi.fn((event: Event) => event.preventDefault());
    field.addEventListener("paste", claimPaste);
    paste(editor, url);
    expect(claimPaste).toHaveBeenCalledOnce();
    expect(field).toHaveValue(mention);
    expect(screen.queryByRole("button", { name: removeLink })).toBeNull();
  });

  it("does not delete a link during an IME backspace", () => {
    const { editor, field, select } = renderEditor(url);
    select(url.length);
    fireEvent.compositionStart(editor);
    fireEvent.keyDown(editor, { key: "Backspace", isComposing: true });
    fireEvent(
      editor,
      new InputEvent("beforeinput", {
        inputType: "deleteContentBackward",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(field).toHaveValue(url);
    expect(screen.getByRole("button", { name: removeLink })).toBeVisible();
    fireEvent.compositionEnd(editor);
  });
});
