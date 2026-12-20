// Modified for Triune; inherited notices remain applicable.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CodeBlock } from "./code-block";

afterEach(cleanup);

describe("CodeBlock — lazy Shiki highlighting", () => {
  it("keeps simultaneous highlights and cached results separate when only the middle differs", async () => {
    const source = (value: string) => `"${"a".repeat(120)}${value}${"b".repeat(120)}"`;
    const first = source("first");
    const second = source("other");
    const { container, rerender } = render(
      <>
        <CodeBlock code={first} language="json" />
        <CodeBlock code={second} language="json" />
      </>,
    );
    const highlighted = () =>
      Array.from(
        container.querySelectorAll('[data-code-highlighted="true"] code'),
        (node) => node.textContent,
      );
    await waitFor(() => expect(highlighted()).toEqual([first, second]));
    rerender(<CodeBlock code={first} language="json" />);
    expect(highlighted()).toEqual([first]);
    rerender(<CodeBlock code={second} language="json" />);
    expect(highlighted()).toEqual([second]);
  });

  it("displays the current source immediately and after pending highlights settle", async () => {
    const { container, rerender } = render(<CodeBlock code="initial" language="text" />);
    const highlighted = () =>
      container.querySelector('[data-code-highlighted="true"] code')?.textContent;
    await waitFor(() => expect(highlighted()).toBe("initial"));
    const latest = "\x1b[31mlatest";
    rerender(<CodeBlock code={latest} language="ansi" />);
    rerender(<CodeBlock code={latest} language="text" />);
    expect(container.querySelector("code")?.textContent).toBe(latest);
    await waitFor(() => expect(highlighted()).toBe(latest));
    rerender(<CodeBlock code={latest} language="ansi" />);
    expect(container.querySelector("code")?.textContent).toBe("latest");
    await waitFor(() => expect(highlighted()).toBe("latest"));
  });

  it("highlights large sources without keeping a shared cache entry", async () => {
    const source = "x".repeat(64 * 1024);
    const { container, rerender } = render(<CodeBlock code={source} language="text" />);
    const highlighted = () =>
      container.querySelector('[data-code-highlighted="true"] code')?.textContent;
    await waitFor(() => expect(highlighted()).toBe(source));
    rerender(<CodeBlock key="new-viewer" code={source} language="text" />);
    expect(highlighted()).toBeUndefined();
    await waitFor(() => expect(highlighted()).toBe(source));
  });

  // TRIUNE-FULL-AUDIT-19a946f4a8f522
  it.skip("renders the raw code immediately before the highlighter loads", () => {
    render(<CodeBlock code={"const answer = 42;"} language="typescript" />);

    // Raw tokens render synchronously so the code is visible without waiting
    // for the lazily-imported Shiki engine.
    expect(screen.getByText(/const answer = 42;/)).toBeTruthy();
    expect(document.querySelector('[data-code-highlighted="false"]')).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-2c36383f01f97c
  it.skip("highlights the code with Shiki after the lazy import resolves", async () => {
    const { container } = render(<CodeBlock code={"const answer = 42;"} language="typescript" />);

    // Once the dynamically-imported highlighter tokenizes the code, Shiki
    // splits the source into per-token spans with inline colors. The raw
    // pre-highlight path renders each line as a single span with no color.
    await waitFor(
      () => {
        const colored = container.querySelectorAll("span[style*='color']");
        expect(colored.length).toBeGreaterThan(1);
      },
      { timeout: 10000 },
    );

    expect(container.querySelector('[data-code-highlighted="true"]')).toBeTruthy();
    // The keyword and the literal end up in distinct tokens.
    expect(screen.getByText("const")).toBeTruthy();
    expect(screen.getByText("42")).toBeTruthy();
  });
});

describe("CodeBlock — soft wrap", () => {
  // TRIUNE-FULL-AUDIT-91a077274b199e
  it.skip("keeps white-space: pre by default so columns stay aligned", () => {
    const { container } = render(<CodeBlock code={"a  b  c"} language="json" />);

    const pre = container.querySelector("pre");
    expect(pre).toBeTruthy();
    expect(pre!.className).not.toContain("whitespace-pre-wrap");
  });

  // TRIUNE-FULL-AUDIT-ecce9d2be39630
  it.skip("soft-wraps long lines when wrap is set, so nothing scrolls horizontally", () => {
    const longLine = "x".repeat(2000);
    const { container } = render(<CodeBlock code={longLine} language="json" wrap />);

    // whitespace-pre-wrap allows breaking at whitespace; wrap-anywhere adds a
    // break opportunity inside unbroken runs (long paths, hashes, URLs) so a
    // single giant token still fits the panel width.
    const pre = container.querySelector("pre");
    expect(pre).toBeTruthy();
    expect(pre!.className).toContain("whitespace-pre-wrap");
    expect(pre!.className).toContain("wrap-anywhere");
  });
});
