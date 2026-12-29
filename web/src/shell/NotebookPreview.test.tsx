// Modified for Triune.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotebookPreview } from "./NotebookPreview";

// Stub Shiki (same rationale as CodeViewer.test.tsx) — render code verbatim so
// assertions can target cell source without async highlighting.
vi.mock("@/components/ai-elements/code-block", () => ({
  CodeBlockContent: ({ code }: { code: string }) => <pre data-testid="code-cell">{code}</pre>,
}));

import typicalRaw from "./__fixtures__/01_typical.ipynb?raw";
import edgecasesRaw from "./__fixtures__/02_edgecases.ipynb?raw";
import brokenRaw from "./__fixtures__/03_broken.ipynb?raw";

afterEach(cleanup);

describe("NotebookPreview — typical notebook", () => {
  // TRIUNE-FULL-AUDIT-e9661f9b380a55
  it.skip("renders markdown cells as formatted markdown", () => {
    render(<NotebookPreview content={typicalRaw} />);
    expect(screen.getByRole("heading", { name: "Sales Analysis" })).toBeInTheDocument();
    // **Q3 data** renders as <strong>, proving markdown is not shown raw.
    expect(screen.getByText("Q3 data").tagName).toBe("STRONG");
  });

  // TRIUNE-FULL-AUDIT-74c5f936e04e3e
  it.skip("renders code cells with source and execution counts", () => {
    render(<NotebookPreview content={typicalRaw} />);
    expect(screen.getAllByTestId("code-cell")[0]).toHaveTextContent("import pandas as pd");
    expect(screen.getByText("In [1]:")).toBeInTheDocument();
    expect(screen.getByText("In [3]:")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-91d960efbf157c
  it.skip("renders stream output text", () => {
    render(<NotebookPreview content={typicalRaw} />);
    expect(screen.getByText(/rows: 1523/)).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-d3e0f405b93b75
  it.skip("suppresses text/html output and falls back to text/plain with a note", () => {
    const { container } = render(<NotebookPreview content={typicalRaw} />);
    // The DataFrame html table must NOT be injected into the DOM …
    expect(container.querySelector("table")).toBeNull();
    // … the plain-text repr is shown instead, with an explanatory note.
    expect(screen.getByText(/count\s+1523\.0/)).toBeInTheDocument();
    expect(screen.getByText(/Rich HTML output hidden/)).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-d51a284448d565
  it.skip("renders image/png output as an inert data-URI img", () => {
    const { container } = render(<NotebookPreview content={typicalRaw} />);
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
  });

  // TRIUNE-FULL-AUDIT-4e10f2fb9ecc74
  it.skip("strips all whitespace from base64 images (CRLF-split payloads stay valid)", () => {
    // A payload split across array lines with CRLF endings and a stray space —
    // a data-URI containing any whitespace is rejected by the browser.
    const nb = JSON.stringify({
      nbformat: 4,
      cells: [
        {
          cell_type: "code",
          execution_count: 1,
          source: [],
          outputs: [
            {
              output_type: "display_data",
              data: { "image/png": ["iVBORw0K\r\n", "GgoA AAAN\n"] },
            },
          ],
        },
      ],
    });
    const { container } = render(<NotebookPreview content={nb} />);
    const src = container.querySelector("img")!.getAttribute("src")!;
    expect(src).toBe("data:image/png;base64,iVBORw0KGgoAAAAN");
    expect(src).not.toMatch(/\s/);
  });

  // TRIUNE-FULL-AUDIT-248c32588b4d92
  it.skip("falls back to a note (not a broken img) for corrupt base64 images", () => {
    // length % 4 === 1 is never valid base64 — a browser rejects the data-URI
    // with ERR_INVALID_URL. Show the text/plain repr with a note instead.
    const nb = JSON.stringify({
      nbformat: 4,
      cells: [
        {
          cell_type: "code",
          execution_count: 1,
          source: [],
          outputs: [
            {
              output_type: "display_data",
              data: {
                "image/png": "not@valid#base64!",
                "text/plain": "<Figure size 640x480 with 1 Axes>",
              },
            },
          ],
        },
      ],
    });
    const { container } = render(<NotebookPreview content={nb} />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(/could not be decoded/)).toBeInTheDocument();
    expect(screen.getByText(/Figure size 640x480/)).toBeInTheDocument();
  });
});

describe("NotebookPreview — markdown links", () => {
  // TRIUNE-FULL-AUDIT-24af7dedbe014b
  it.skip("opens URLs outside the app window", () => {
    // Same rule as the Markdown preview: a same-window URL navigates the app
    // itself off its server.
    const notebook = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        {
          cell_type: "markdown",
          metadata: {},
          source: "[docs](https://example.com/docs), [plan](plan.md) and [below](#usage)",
        },
      ],
    };
    render(<NotebookPreview content={JSON.stringify(notebook)} />);

    const link = screen.getByText("docs");
    expect(link.getAttribute("href")).toBe("https://example.com/docs");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    // Only URLs open outside the app window; relative and in-page links are unchanged.
    for (const [text, href] of [
      ["plan", "plan.md"],
      ["below", "#usage"],
    ]) {
      const unchanged = screen.getByText(text);
      expect(unchanged.getAttribute("href")).toBe(href);
      expect(unchanged.getAttribute("target")).toBeNull();
    }
  });
});

describe("NotebookPreview — edge cases", () => {
  // TRIUNE-FULL-AUDIT-1145074e3a81f5
  it.skip("renders error tracebacks (ANSI codes handled, not shown raw)", () => {
    const { container } = render(<NotebookPreview content={edgecasesRaw} />);
    expect(screen.getAllByText(/ZeroDivisionError/).length).toBeGreaterThan(0);
    // ansi-to-react must consume the escape sequences, not print them.
    expect(container.textContent).not.toContain("[0;31m");
    // Long unbroken traceback runs (separator rules, paths) must scroll within
    // the cell, not widen the layout — the output <pre> owns the overflow.
    const tb = screen.getAllByText(/ZeroDivisionError/)[0].closest("pre");
    expect(tb!.className).toContain("overflow-x-auto");
  });

  // TRIUNE-FULL-AUDIT-bfd2b3786fc1a4
  it.skip("never executes or injects script from hostile text/html outputs", () => {
    const { container } = render(<NotebookPreview content={edgecasesRaw} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(screen.getByText(/Rich HTML output hidden/)).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-7577655c8a6012
  it.skip("renders stderr streams distinctly from stdout", () => {
    render(<NotebookPreview content={edgecasesRaw} />);
    const stderr = screen.getByText(/warning: deprecated/).closest("pre");
    const stdout = screen.getByText("done").closest("pre");
    expect(stderr!.className).toContain("bg-destructive");
    expect(stdout!.className).not.toContain("bg-destructive");
  });

  // TRIUNE-FULL-AUDIT-1b866885cf0237
  it.skip("renders raw cells verbatim and empty execution counts as In [ ]", () => {
    render(<NotebookPreview content={edgecasesRaw} />);
    expect(screen.getByText(/raw cell content/)).toBeInTheDocument();
    expect(screen.getByText(/In \[ \]:/)).toBeInTheDocument();
  });
});

describe("NotebookPreview — invalid input", () => {
  // TRIUNE-FULL-AUDIT-cd1cbb5210d56f
  it.skip("shows a parse error with a pointer to the source view", () => {
    render(<NotebookPreview content={brokenRaw} />);
    expect(screen.getByText(/Cannot render notebook/)).toBeInTheDocument();
    expect(screen.getByText(/source view/)).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-00a9633fb7d60b
  it.skip("rejects valid JSON that is not a notebook", () => {
    render(<NotebookPreview content='{"foo": 1}' />);
    expect(screen.getByText(/missing cells array/)).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-f6e01782e4d56e
  it.skip("recovers from raw control characters (unescaped ANSI) in cell output", () => {
    // A notebook whose stream output carries a bare ESC (0x1B) and newline —
    // strict JSON.parse rejects these, but the preview escapes and recovers.
    const nb = `{"nbformat": 4, "cells": [
      {"cell_type": "code", "execution_count": 1, "source": ["print(x)"],
       "outputs": [{"output_type": "stream", "name": "stdout",
         "text": ["\x1b[31mred\x1b[0m line one\nline two"]}]}
    ]}`;
    render(<NotebookPreview content={nb} />);
    // Parse recovered (no error state) and the output text is rendered.
    expect(screen.queryByText(/Cannot render notebook/)).toBeNull();
    expect(screen.getByText(/line one/)).toBeInTheDocument();
  });
});
