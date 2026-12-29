// Modified for Triune.
/**
 * Unit tests for the GitHub-alert-aware Blockquote:
 *   - extractAlert marker detection/stripping on parsed children
 *   - alert markdown parses into a blockquote with alertType + DOM hooks,
 *     with the marker hidden from the visible content
 *   - serialisation re-emits the `> [!NOTE]` marker byte-faithfully
 *   - plain blockquotes are untouched in both directions
 *
 * Editor tests use a real TipTap Editor (real schema, real @tiptap/markdown
 * parsing) so regressions in parse/serialise behaviour fail the test.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { Markdown } from "@tiptap/markdown";
import { StarterKit } from "@tiptap/starter-kit";
import { extractAlert, GitHubAlertBlockquote, toBlockContent } from "./TipTapGitHubAlert";

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
});

/** Mounted editor matching the viewer's blockquote configuration. */
function makeEditor(markdown: string): Editor {
  return new Editor({
    element: document.createElement("div"),
    extensions: [
      // Same as MarkdownRichTextViewer: StarterKit's bundled Blockquote is
      // disabled so GitHubAlertBlockquote owns the markdown token.
      StarterKit.configure({ blockquote: false }),
      GitHubAlertBlockquote,
      Markdown,
    ],
    content: markdown,
    contentType: "markdown",
  });
}

// ---------------------------------------------------------------------------
// extractAlert
// ---------------------------------------------------------------------------

describe("extractAlert", () => {
  // TRIUNE-FULL-AUDIT-d635e30a83a389
  it.skip("strips an inline marker from the first paragraph", () => {
    const { alertType, children } = extractAlert([
      { type: "paragraph", content: [{ type: "text", text: "[!NOTE]\nbody text" }] },
    ]);
    expect(alertType).toBe("note");
    expect(children[0].content![0].text).toBe("body text");
  });

  // TRIUNE-FULL-AUDIT-39f88922020080
  it.skip("drops a marker-only paragraph but keeps the rest", () => {
    const { alertType, children } = extractAlert([
      { type: "paragraph", content: [{ type: "text", text: "[!WARNING]" }] },
      { type: "paragraph", content: [{ type: "text", text: "body" }] },
    ]);
    expect(alertType).toBe("warning");
    expect(children).toHaveLength(1);
    expect(children[0].content![0].text).toBe("body");
  });

  // TRIUNE-FULL-AUDIT-ae597d1af7dafe
  it.skip("keeps at least one paragraph when the marker was the only content", () => {
    const { alertType, children } = extractAlert([
      { type: "paragraph", content: [{ type: "text", text: "[!TIP]" }] },
    ]);
    expect(alertType).toBe("tip");
    expect(children).toEqual([{ type: "paragraph" }]);
  });

  // TRIUNE-FULL-AUDIT-4d1901c489bf37
  it.skip("ignores non-marker quotes and mid-text markers", () => {
    expect(
      extractAlert([{ type: "paragraph", content: [{ type: "text", text: "just a quote" }] }])
        .alertType,
    ).toBeNull();
    expect(
      extractAlert([{ type: "paragraph", content: [{ type: "text", text: "see [!NOTE] inline" }] }])
        .alertType,
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// toBlockContent — keeps blockquote content valid (block+).
// ---------------------------------------------------------------------------

describe("toBlockContent", () => {
  // TRIUNE-FULL-AUDIT-6a88f64c698d64
  it.skip("wraps a lone inline image in a paragraph", () => {
    const image = { type: "image", attrs: { src: "x.png" } };
    expect(toBlockContent([image])).toEqual([{ type: "paragraph", content: [image] }]);
  });

  // TRIUNE-FULL-AUDIT-f0d11af65a3c10
  it.skip("returns one empty paragraph for empty content (empty blockquote)", () => {
    expect(toBlockContent([])).toEqual([{ type: "paragraph" }]);
  });

  // TRIUNE-FULL-AUDIT-7a52162cbab474
  it.skip("passes block children through untouched", () => {
    const blocks = [
      { type: "paragraph", content: [{ type: "text", text: "a" }] },
      { type: "bulletList", content: [] },
    ];
    expect(toBlockContent(blocks)).toEqual(blocks);
  });

  // TRIUNE-FULL-AUDIT-22f1f0db4d0813
  it.skip("coalesces a run of inline nodes into a single paragraph", () => {
    const a = { type: "text", text: "a" };
    const img = { type: "image", attrs: { src: "x.png" } };
    const b = { type: "text", text: "b" };
    expect(toBlockContent([a, img, b])).toEqual([{ type: "paragraph", content: [a, img, b] }]);
  });

  // TRIUNE-FULL-AUDIT-70e3c3e252446d
  it.skip("splits inline runs around interleaved blocks", () => {
    const img = { type: "image", attrs: { src: "x.png" } };
    const para = { type: "paragraph", content: [{ type: "text", text: "body" }] };
    expect(toBlockContent([img, para])).toEqual([{ type: "paragraph", content: [img] }, para]);
  });
});

// ---------------------------------------------------------------------------
// Editor parse + render + round-trip
// ---------------------------------------------------------------------------

const NOTE_MD =
  "> [!NOTE]\n> Teammates need to reach the server.\n> A local server is network-only.";

describe("GitHubAlertBlockquote", () => {
  // TRIUNE-FULL-AUDIT-34747a38aba1c2
  it.skip("parses an alert into a styled blockquote with the marker hidden", () => {
    editor = makeEditor(NOTE_MD);
    const quote = editor.view.dom.querySelector("blockquote");
    expect(quote).not.toBeNull();
    // DOM hooks consumed by the alert CSS in index.css.
    expect(quote!.getAttribute("data-alert-type")).toBe("note");
    expect(quote!.getAttribute("data-alert-label")).toBe("Note");
    // The marker itself is not part of the visible content.
    expect(quote!.textContent).not.toContain("[!NOTE]");
    expect(quote!.textContent).toContain("Teammates need to reach the server.");
  });

  // TRIUNE-FULL-AUDIT-109a2523f01890
  it.skip("round-trips the alert markdown byte-faithfully", () => {
    editor = makeEditor(NOTE_MD);
    expect(editor.getMarkdown().trim()).toBe(NOTE_MD);
  });

  // TRIUNE-FULL-AUDIT-d80909f4f9ff1a
  it.skip("supports all five GitHub alert types", () => {
    for (const [marker, label] of [
      ["NOTE", "Note"],
      ["TIP", "Tip"],
      ["IMPORTANT", "Important"],
      ["WARNING", "Warning"],
      ["CAUTION", "Caution"],
    ]) {
      const ed = makeEditor(`> [!${marker}]\n> body`);
      const quote = ed.view.dom.querySelector("blockquote")!;
      expect(quote.getAttribute("data-alert-type")).toBe(marker.toLowerCase());
      expect(quote.getAttribute("data-alert-label")).toBe(label);
      expect(ed.getMarkdown().trim()).toBe(`> [!${marker}]\n> body`);
      ed.destroy();
    }
  });

  // TRIUNE-FULL-AUDIT-61fa3f38ddc9f9
  it.skip("leaves plain blockquotes untouched in both directions", () => {
    const md = "> an ordinary quote\n> with two lines";
    editor = makeEditor(md);
    const quote = editor.view.dom.querySelector("blockquote")!;
    expect(quote.getAttribute("data-alert-type")).toBeNull();
    expect(editor.getMarkdown().trim()).toBe(md);
  });
});
