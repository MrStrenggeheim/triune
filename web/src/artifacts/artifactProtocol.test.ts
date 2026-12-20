// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { expect, it, vi } from "vitest";
import {
  parseArtifactReference,
  serializeArtifactState,
  splitArtifactMarkdown,
} from "./artifactProtocol";

it("recognizes only complete canonical artifact fences and keeps neighboring prose", () => {
  const parts = splitArtifactMarkdown(
    'Before\n\n```triune-artifact\n{"file_id":"uploaded-id","title":"Chart"}\n```\nAfter',
  );
  expect(parts.map((part) => part.kind)).toEqual(["markdown", "artifact", "markdown"]);
  expect(parts[1]).toMatchObject({ reference: { file_id: "uploaded-id", title: "Chart" } });
  expect(parts[0]).toMatchObject({ text: "Before\n\n" });
  expect(parts[2]).toMatchObject({ text: "After" });
  expect(splitArtifactMarkdown('```triune-artifact\n{"file_id":"uploaded-id"}')).toHaveLength(1);
});

it("leaves ordinary HTML, examples in longer fences and invalid file/path references as code", () => {
  for (const text of [
    "```html\n<script>alert(1)</script>\n```",
    '````md\n```triune-artifact\n{"file_id":"uploaded-id"}\n```\n````',
    '```triune-artifact\n{"path":"/etc/passwd"}\n```',
    '```triune-artifact\n{"file_id":"../../etc/passwd"}\n```',
  ])
    expect(splitArtifactMarkdown(text)).toEqual([{ kind: "markdown", text, offset: 0 }]);
  expect(parseArtifactReference('{"file_id":"id","url":"https://example.test"}')).toBeNull();
});

it("bounds state messages before storing or reflecting untrusted values", () => {
  expect(serializeArtifactState({ count: 2 })).toBe('{"count":2}');
  expect(serializeArtifactState("x".repeat(16384))).toBeNull();
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  expect(serializeArtifactState(cycle)).toBeNull();
});

it.each([
  ["vega-lite", '  {"mark":"point"}  \r\n'],
  ["triune-figure", '\n{ "kind": "rows" }\n\n'],
  ["triune-svg", "<svg><text>\\(π\\)</text></svg>  \r\n"],
])("preserves the original %s body in enabled, complete fences", (format, source) => {
  const fence = `\`\`\`${format}\r\n${source}\`\`\``;
  const render = () => "<main>Figure</main>";
  for (const text of [fence.slice(0, -3), `\`\`\`\`markdown\n${fence}\n\`\`\`\``]) {
    expect(splitArtifactMarkdown(text, render)).toEqual([{ kind: "markdown", text, offset: 0 }]);
  }
  expect(splitArtifactMarkdown(fence)).toEqual([{ kind: "markdown", text: fence, offset: 0 }]);
  const parts = splitArtifactMarkdown(`Before\n${fence}\nAfter`, render);
  expect(parts.map((part) => part.kind)).toEqual([
    "markdown",
    format === "vega-lite" ? "vega-lite" : "figure",
    "markdown",
  ]);
  expect(parts[1]).toMatchObject({ source, offset: "Before\n".length });
  if (format !== "vega-lite") expect(parts[1]).toMatchObject({ format, html: render() });
});

it("previews only the open SVG body and validates it once the matching fence closes", () => {
  const render = vi.fn(() => null);
  const opening = "Before\n~~~~triune-svg\r\n";
  const source = "  <svg>\r\n<rect/>\r\n~~~";
  const text = opening + source;
  expect(splitArtifactMarkdown(text, render, undefined, true)).toEqual([
    { kind: "markdown", text: "Before\n", offset: 0 },
    { kind: "streaming-svg", source, offset: "Before\n".length },
  ]);
  expect(render).not.toHaveBeenCalled();
  const closed = text + "~";
  expect(splitArtifactMarkdown(closed, render, undefined, true)).toEqual([
    { kind: "markdown", text: closed, offset: 0 },
  ]);
  expect(render).toHaveBeenCalledWith("  <svg>\r\n<rect/>\r\n", "triune-svg");
});

it("leaves other languages, nested examples and unfinished info strings in Markdown", () => {
  for (const text of [
    "```svg\n<svg>",
    "```vega-lite\n{}",
    "```triune-figure\n{}",
    "```triune-svg",
    "```triune-svg example\n<svg>",
    "````markdown\n```triune-svg\n<svg>",
    "> ```triune-svg\n> <svg>",
    "    ```triune-svg\n    <svg>",
    "- Example\n  ```triune-svg\n  <svg/>",
    "<pre>\n```triune-svg\n<svg/>",
  ]) {
    expect(splitArtifactMarkdown(text, () => "preview", undefined, true)).toEqual([
      { kind: "markdown", text, offset: 0 },
    ]);
  }
});

it("distinguishes a top-level indented SVG from one in a list", () => {
  const example = "- Example\n  ```triune-svg\n  <svg/>\n  ```\n\nOutside\n";
  const text = example + "  ```triune-svg\n  <svg/>";
  expect(splitArtifactMarkdown(text, () => "preview", undefined, true)).toEqual([
    { kind: "markdown", text: example, offset: 0 },
    { kind: "streaming-svg", source: "  <svg/>", offset: example.length },
  ]);
});
