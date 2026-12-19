// Modified for Triune.
import { describe, expect, it } from "vitest";
import {
  appendReplyQuote,
  emptyReplyLine,
  readComposerDraft,
  removeReplyQuote,
  moveReplyQuote,
  restoreReplyDraft,
  serializeReplyDraft,
  snapshotReplyDraft,
  type ReplyDraft,
} from "./replyDraft";

const interleaved: ReplyDraft = {
  quotes: [
    { id: "first", before: "Introduction", text: "First line\n\nNext paragraph" },
    { id: "second", before: "First answer", text: "Second quote" },
  ],
  text: "Second answer",
};

describe("reply drafts", () => {
  it.each(["", "\n", "\n\n", "\n\n\n"])(
    "keeps authored line breaks through append, restore and removal (%j)",
    (ending) => {
      const original = { ...interleaved, text: "My answer" + ending };
      const draft = appendReplyQuote(original, "Next");
      const saved = snapshotReplyDraft(draft);
      const restored = restoreReplyDraft(serializeReplyDraft(draft), saved);
      const inserted = restored.quotes.at(-1)!;
      expect(inserted.before).toBe(original.text);
      expect(snapshotReplyDraft(removeReplyQuote(restored, inserted.id))).toEqual(
        snapshotReplyDraft(original),
      );
    },
  );

  it("uses only the caret's empty line in an earlier answer and keeps the remaining draft", () => {
    const input = document.createElement("textarea");
    input.dataset.replyTextId = "second";
    input.value = "First\n\n\n  following";
    document.body.append(input);
    try {
      input.setSelectionRange(6, 6);
      const position = emptyReplyLine(input);
      expect(position).toEqual({ textId: "second", offset: 6 });
      input.setSelectionRange(6, 7);
      expect(emptyReplyLine(input)).toBeUndefined();
      input.setSelectionRange(5, 5);
      expect(emptyReplyLine(input)).toBeUndefined();
      const first = interleaved.quotes[0]!;
      const second = { ...interleaved.quotes[1]!, before: input.value };
      const draft = appendReplyQuote(
        { ...interleaved, quotes: [first, second] },
        "New",
        undefined,
        position,
      );
      expect(draft.quotes).toEqual([
        first,
        expect.objectContaining({ text: "New", before: "First\n" }),
        { ...second, before: "\n  following" },
      ]);
      expect(draft.text).toBe(interleaved.text);
    } finally {
      input.remove();
    }
  });

  it("keeps the suffix after an inserted quote and round-trips the Markdown and anchor", () => {
    const original = { text: "First\n\nLast" };
    const anchor = { conversationId: "chat", itemId: "original" };
    const draft = appendReplyQuote(
      original,
      "Quoted",
      { ...anchor, sameChat: true },
      { textId: null, offset: 6 },
    );
    expect(draft.text).toBe("Last");
    const markdown = serializeReplyDraft(draft);
    expect(markdown).toBe("First\n\n> Quoted\n\nLast");
    const restored = restoreReplyDraft(markdown, snapshotReplyDraft(draft));
    const inserted = restored.quotes[0]!;
    expect(inserted.anchor).toEqual(anchor);
    expect(removeReplyQuote(restored, inserted.id).text).toBe(original.text);
  });

  it("restores a same-chat target without adding a source link or a chip", () => {
    const anchor = { conversationId: "chat", itemId: "selected" };
    const draft = appendReplyQuote({ text: "Intro" }, "Excerpt", { ...anchor, sameChat: true });
    const text = serializeReplyDraft(draft);
    expect(text).toBe("Intro\n\n> Excerpt");
    const restored = restoreReplyDraft(text, snapshotReplyDraft(draft));
    expect(restored.quotes[0]?.anchor).toEqual(anchor);
    expect(restored.quotes[0]?.source).toBeUndefined();
    expect(serializeReplyDraft(restored)).toBe(text);
  });

  // TRIUNE-FULL-AUDIT-753d7308593273
  it.skip("moves an atomic quote into the middle of tail text without changing authored text order", () => {
    const moved = moveReplyQuote(interleaved, "first", null, 7);
    expect(moved.quotes.map((quote) => quote.id)).toEqual(["second", "first"]);
    expect(moved.quotes[0]!.before).toBe("IntroductionFirst answer");
    expect(moved.quotes[1]).toEqual({ ...interleaved.quotes[0], before: "Second " });
    expect(moved.text).toBe("answer");
    expect(interleaved.quotes[0]!.before).toBe("Introduction");
  });

  // TRIUNE-FULL-AUDIT-d1170946ff76e1
  it.skip("moves backward into an earlier text field and retains Unicode and whitespace", () => {
    const draft: ReplyDraft = {
      quotes: [
        { id: "a", before: "Hi 🙂 world\n", text: "A" },
        { id: "b", before: " B before ", text: "B" },
      ],
      text: " tail",
    };
    const moved = moveReplyQuote(draft, "b", "a", 5);
    expect(moved).toEqual({
      quotes: [
        { id: "b", before: "Hi 🙂", text: "B" },
        { id: "a", before: " world\n", text: "A" },
      ],
      text: " B before  tail",
    });
  });

  // TRIUNE-FULL-AUDIT-8de3a512935bec
  it.skip("remaps a removed quote's own and following text fields without losing characters", () => {
    const draft: ReplyDraft = { quotes: [{ id: "a", before: "abc", text: "A" }], text: "def" };
    expect(moveReplyQuote(draft, "a", "a", 1)).toEqual({
      quotes: [{ id: "a", before: "a", text: "A" }],
      text: "bcdef",
    });
    expect(moveReplyQuote(draft, "a", null, 1)).toEqual({
      quotes: [{ id: "a", before: "abcd", text: "A" }],
      text: "ef",
    });
    expect(moveReplyQuote(draft, "a", "a", 3)).toBe(draft);
    expect(moveReplyQuote(draft, "a", "missing", 0)).toBe(draft);
    expect(moveReplyQuote(draft, "missing", null, 0)).toBe(draft);
  });
  it("round-trips explicit interleaved text and multiline quotes without persisting UI ids", () => {
    const text =
      "Introduction\n\n> First line\n> \n> Next paragraph\n\nFirst answer\n\n> Second quote\n\nSecond answer";
    expect(serializeReplyDraft(interleaved)).toBe(text);
    const saved = snapshotReplyDraft(interleaved);
    expect(saved).toEqual({
      version: 1,
      quotes: [
        { before: "Introduction", text: "First line\n\nNext paragraph" },
        { before: "First answer", text: "Second quote" },
      ],
      text: "Second answer",
    });
    const restored = restoreReplyDraft(text, saved);
    expect(snapshotReplyDraft(restored)).toEqual(saved);
    expect(restored.quotes[0]!.id).not.toBe("first");
    expect(restored.quotes[0]!.id).not.toBe(restored.quotes[1]!.id);
    expect(serializeReplyDraft(restored)).toBe(text);
  });

  it.each([
    "",
    "Plain text\n\n",
    "    indented code",
    "prefix > inline text",
    "intro\n> quote\nreply",
    "> quoted\ncontinued",
    "\n\nNotes:\n\n> Example text\n\n\n",
    "Notes:\r\n> Quoted\r\nlazy continuation\r\n",
    "```markdown\n> Example, not a reply\n```",
    "~~~markdown\n~~~~not a closing fence\n> Still a code example",
  ])("keeps unannotated content editable and byte-stable: %j", (text) => {
    expect(readComposerDraft(text)).toEqual({ text });
    expect(restoreReplyDraft(text)).toEqual({ quotes: [], text });
    expect(serializeReplyDraft(restoreReplyDraft(text))).toBe(text);
    expect(snapshotReplyDraft(restoreReplyDraft(text))).toBeUndefined();
  });

  it("keeps explicit cards separate from authored blockquotes and unclosed fences", () => {
    const draft: ReplyDraft = {
      quotes: [
        { id: "a", before: "\nNotes:\n> authored\nlazy continuation\n\n\n", text: "Real quote" },
        { id: "b", before: "~~~markdown\n> code example\n", text: "Another real quote" },
      ],
      text: "\n\n> authored tail\ncontinued\n\n",
    };
    const text = serializeReplyDraft(draft);
    const saved = snapshotReplyDraft(draft);
    const restored = restoreReplyDraft(text, saved);
    expect(snapshotReplyDraft(restored)).toEqual(saved);
    expect(restored.quotes).toHaveLength(2);
    expect(restored.text).toBe(draft.text);
    expect(serializeReplyDraft(restored)).toBe(text);
  });

  // TRIUNE-FULL-AUDIT-02cb7dbfeb478b
  it.skip.each([
    undefined,
    null,
    { version: 2, quotes: [{ before: "", text: "Example" }], text: "" },
    { version: 1, quotes: null, text: "" },
    { version: 1, quotes: [null], text: "" },
    { version: 1, quotes: [{ before: 5, text: "Example" }], text: "" },
    { version: 1, quotes: [{ before: "", text: [] }], text: "" },
    { version: 1, quotes: [{ before: "", text: "Example" }], text: null },
    { version: 1, quotes: [{ before: "", text: "Different content" }], text: "" },
  ])(
    "falls back to the original text for invalid or mismatched quote metadata: %j",
    (replyDraft) => {
      const text = "> Example\ncontinued\n\n";
      expect(readComposerDraft({ text, replyDraft })).toEqual({ text });
    },
  );

  // TRIUNE-FULL-AUDIT-f45fb6769edf9c
  it.skip.each([null, [], 1, true, { text: null }, { quotes: [] }])(
    "rejects entries without fallback text: %j",
    (value) => expect(readComposerDraft(value)).toBeUndefined(),
  );

  // TRIUNE-FULL-AUDIT-5d1a954e1a2228
  it.skip("does not accept metadata that disagrees only on authored whitespace", () => {
    const replyDraft = snapshotReplyDraft(interleaved);
    const text = serializeReplyDraft(interleaved) + "\n";
    expect(readComposerDraft({ text, replyDraft })).toEqual({ text });
  });

  // TRIUNE-FULL-AUDIT-14b27c842c9f90
  it.skip("removes first and final cards without discarding either adjacent text block", () => {
    const removed = removeReplyQuote(interleaved, "first");
    expect(serializeReplyDraft(removed)).toBe(
      "Introduction\n\nFirst answer\n\n> Second quote\n\nSecond answer",
    );
    expect(serializeReplyDraft(removeReplyQuote(removed, "second"))).toBe(
      "Introduction\n\nFirst answer\n\nSecond answer",
    );
  });

  // TRIUNE-FULL-AUDIT-9b0d8378021c3d
  it.skip("preserves all authored text and whitespace when removing actual cards", () => {
    const before = "\nintro\n> authored\nlazy continuation\n\n\n";
    const after = "\n\n> also authored\ncontinued\n";
    const draft: ReplyDraft = {
      quotes: [{ id: "real", before, text: "Selected with Reply" }],
      text: after,
    };
    expect(removeReplyQuote(draft, "real")).toEqual({ quotes: [], text: before + after });
    expect(removeReplyQuote(draft, "missing")).toBe(draft);
  });

  // TRIUNE-FULL-AUDIT-79f5ce6d13d10c
  it.skip("does not drop whitespace-only text when removing a card", () => {
    const draft: ReplyDraft = {
      quotes: [{ id: "real", before: "  \n", text: "Selected" }],
      text: "",
    };
    expect(removeReplyQuote(draft, "real")).toEqual({ quotes: [], text: "  \n" });
  });
});
