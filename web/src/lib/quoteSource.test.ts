// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { expect, it, vi } from "vitest";
import { quoteAnchor } from "./quoteAnchors";
import { earlierQuoteSource, quoteRange } from "./quoteSource";
import { fetchSessionItemsPage } from "./sessionsApi";

vi.mock("./quoteAnchors", () => ({ quoteAnchor: vi.fn() }));
vi.mock("./sessionsApi", () => ({ fetchSessionItemsPage: vi.fn() }));

const text = "The exact excerpt.";
const owner = { itemId: "reply", rowId: "reply", text: "> " + text, aliases: ["stable"] };
const original = {
  itemId: "section",
  rowId: "response",
  text: "The **exact** [excerpt](https://example.test).",
};
const repeated = { itemId: "other", rowId: "later", text };
const signal = new AbortController().signal;

it("infers only a unique earlier passage, excluding links, quote echoes, the reply itself and later matches", async () => {
  const sources = [
    { ...repeated, text: "> The exact excerpt.\n\nQuestion" },
    { ...repeated, text: "[label](<The exact excerpt.>)" },
    owner,
    repeated,
  ];
  const find = (rows: typeof sources) =>
    earlierQuoteSource("chat", rows, "reply", 0, text, false, signal);
  expect(await find(sources)).toBeUndefined();
  expect(await find([original, ...sources])).toBe("section");
  expect(await find([original, repeated, ...sources])).toBeUndefined();
  expect(await find([original])).toBeUndefined();
});

it("checks a saved response against earlier sections and falls back when the hint is stale", async () => {
  vi.mocked(quoteAnchor).mockReturnValueOnce("response").mockReturnValueOnce("later");
  const find = (rows: (typeof original)[]) =>
    earlierQuoteSource("chat", rows, "reply", 2, text, false, signal);
  expect(await find([original, repeated, owner])).toBe("section");
  expect(quoteAnchor).toHaveBeenCalledWith("chat", ["reply", "stable"], 2);
  expect(await find([original, owner, repeated])).toBe("section");
});

it("reads older items by cursor only within the owning conversation and ignores tool echoes", async () => {
  vi.mocked(fetchSessionItemsPage).mockResolvedValueOnce({
    items: [
      {
        id: "earlier",
        response_id: "r",
        status: "completed",
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
      {
        id: "tool",
        response_id: "r",
        status: "completed",
        type: "function_call_output",
        output: text,
      },
    ],
    hasMore: false,
  });
  expect(await earlierQuoteSource("chat", [owner], "reply", 0, text, true, signal)).toBe("earlier");
  expect(fetchSessionItemsPage).toHaveBeenCalledWith(
    "chat",
    expect.objectContaining({ olderThan: "reply", signal }),
  );
});

it("maps only literal, visible text across inline formatting inside the selected section", () => {
  const row = document.createElement("div");
  row.innerHTML =
    '<div class="message-markdown" data-search-item-id="another">The exact excerpt.</div>' +
    '<div class="message-markdown" data-search-item-id="section"><blockquote>The exact excerpt.</blockquote>' +
    "<p>Prefix. The <strong>exact</strong> <code>excerpt</code>. Suffix.</p></div>";
  const range = quoteRange(row, text, "section");
  expect(range?.toString()).toBe(text);
  expect(range?.commonAncestorContainer).toBe(row.querySelector("p"));
  expect(quoteRange(row, "the exact excerpt.", "section")).toBeNull();
  expect(quoteRange(row, "The exact excerpt!", "section")).toBeNull();
});
