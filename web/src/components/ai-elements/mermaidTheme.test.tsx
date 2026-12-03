// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setEmbedRoot, setEmbedScopeRoot } from "@/lib/host";
import {
  mermaidBoundary,
  mermaidContrast,
  mermaidTextOn,
  mixMermaidColor,
} from "./mermaidPresentation";
import { resolveMermaidAppearance, triuneMermaid, useMermaidAppearance } from "./mermaidTheme";

const engine = vi.hoisted(() => ({ load: vi.fn(), initialize: vi.fn(), render: vi.fn() }));
vi.mock("@streamdown/mermaid", () => {
  engine.load();
  return {
    mermaid: {
      getMermaid: (config: unknown) => {
        engine.initialize(config);
        return { render: engine.render };
      },
    },
  };
});
const engineLoadsAfterImport = engine.load.mock.calls.length;

beforeEach(() => {
  engine.initialize.mockReset();
  engine.render.mockReset();
  engine.render.mockImplementation(async (id: string) => ({
    svg: `<svg id="${id}"><text>Ready</text></svg>`,
  }));
});
afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("style");
  setEmbedRoot(null);
  setEmbedScopeRoot(null);
});

describe("resolved Mermaid theme", () => {
  // TRIUNE-FULL-AUDIT-fe2139f7192223
  it.skip("uses app tokens and measured UI typography while preserving semantic geometry", () => {
    const style = document.documentElement.style;
    style.setProperty("--workspace-content", "#fefefe");
    style.setProperty("--foreground", "#123456");
    style.setProperty("--primary", "#1c7455");
    style.setProperty("--workspace-chrome", "#eef7f3");
    style.setProperty("--ui-font-family", "Georgia");
    style.setProperty("--text-ui", "17px");
    const { config } = resolveMermaidAppearance("light");
    expect(config).toMatchObject({
      theme: "base",
      fontFamily: "Georgia",
      fontSize: 17,
      securityLevel: "strict",
      look: "classic",
      layout: "dagre",
    });
    expect(config.themeVariables).toMatchObject({
      primaryColor: "#fefefe",
      primaryTextColor: "#123456",
      activationBorderColor: "#1c7455",
      actorBkg: "#fefefe",
      fontSize: "17px",
    });
    expect(config.themeVariables).not.toHaveProperty("radius");
    expect(config.themeCSS).not.toMatch(/\brx:|\bry:|border-radius/);
    expect(config.themeCSS).toContain("font-size:17px");
    expect(config.flowchart).toMatchObject({
      nodeSpacing: 24,
      rankSpacing: 56,
      padding: 12,
      subGraphTitleMargin: { top: 4, bottom: 8 },
    });
    expect(config.flowchart?.useMaxWidth).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-3d3430c7a18746
  it.skip("composites translucent boundaries onto the actual content surface", () => {
    document.documentElement.style.setProperty("--workspace-content", "#18181b");
    document.documentElement.style.setProperty("--border", "rgba(255, 0, 0, 0.5)");
    expect(resolveMermaidAppearance("dark").config.themeVariables?.gridColor).toBe("#8c0c0e");
  });

  // TRIUNE-FULL-AUDIT-764b3ec5e732ce
  it.skip.each(["light", "dark"] as const)(
    "uses the selected accent and fill-aware contrast in %s mode",
    (mode) => {
      const style = document.documentElement.style;
      const canvas = mode === "dark" ? "#18181b" : "#fefefe";
      style.setProperty("--workspace-content", canvas);
      style.setProperty("--foreground", canvas); // Deliberately unreadable custom preference.
      style.setProperty("--primary", "#bb9900");
      style.setProperty("--link", "#ddcc44");
      style.setProperty("--border-strong", canvas);
      style.setProperty("--muted-foreground", canvas);
      const { config, surfaces } = resolveMermaidAppearance(mode);
      expect(surfaces.groups).toEqual(
        [0.08, 0.16, 0.24].map((weight) =>
          mixMermaidColor(mode === "dark" ? "#ddcc44" : "#bb9900", canvas, weight),
        ),
      );
      const tokens = config.themeVariables!;
      expect(mermaidContrast(tokens.primaryTextColor, canvas)).toBeGreaterThanOrEqual(4.5);
      for (const fill of [canvas, ...surfaces.groups]) {
        expect(mermaidContrast(tokens.clusterBorder, fill)).toBeGreaterThanOrEqual(3.15);
        expect(mermaidContrast(tokens.lineColor, fill)).toBeGreaterThanOrEqual(3.15);
      }
      for (let index = 0; index < 8; index++) {
        expect(
          mermaidContrast(tokens[`gitBranchLabel${index}`], tokens[`git${index}`]),
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          mermaidContrast(tokens[`cScaleLabel${index}`], tokens[`cScale${index}`]),
        ).toBeGreaterThanOrEqual(4.5);
      }
      expect(config).not.toHaveProperty("packet");
      expect(config).not.toHaveProperty("radar");
    },
  );

  // TRIUNE-FULL-AUDIT-181024d8e9e846
  it.skip("chooses a passing foreground when neither preference works and rejects impossible shared boundaries", () => {
    expect(mermaidTextOn("#ffffff", "#eeeeee", "#dddddd")).toBe("#000000");
    expect(mermaidTextOn("#000000", "#111111", "#222222")).toBe("#ffffff");
    expect(() => mermaidBoundary("#888888", ["#000000", "#888888", "#ffffff"], "#111111")).toThrow(
      "cannot share",
    );
  });

  // TRIUNE-FULL-AUDIT-c45207af4914d7
  it.skip("resolves the embedded dark root rather than unrelated document tokens", () => {
    const scope = document.createElement("div");
    const inner = document.createElement("div");
    document.body.append(scope);
    scope.append(inner);
    scope.style.setProperty("--foreground", "#aaaaaa");
    inner.style.setProperty("--foreground", "#abcdef");
    setEmbedScopeRoot(scope);
    setEmbedRoot(inner);
    try {
      expect(resolveMermaidAppearance("dark").config.themeVariables?.primaryTextColor).toBe(
        "#abcdef",
      );
    } finally {
      scope.remove();
    }
  });

  // TRIUNE-FULL-AUDIT-4e4585dc587f96
  it.skip("changes identity for accent, font and mode changes", () => {
    const first = resolveMermaidAppearance("light").key;
    document.documentElement.style.setProperty("--primary", "#ff0000");
    const accent = resolveMermaidAppearance("light").key;
    document.documentElement.style.setProperty("--ui-font-family", "Georgia");
    const font = resolveMermaidAppearance("light").key;
    expect(new Set([first, accent, font, resolveMermaidAppearance("dark").key]).size).toBe(4);
  });

  // TRIUNE-FULL-AUDIT-ca602c5935d39c
  it.skip("observes Appearance changes without remounting unrelated content", async () => {
    function Subject() {
      const appearance = useMermaidAppearance("light");
      return (
        <output data-testid="appearance">
          {appearance.config.themeVariables?.activationBorderColor}
        </output>
      );
    }
    render(<Subject />);
    document.documentElement.style.setProperty("--primary", "#1c7455");
    await waitFor(() => expect(screen.getByTestId("appearance")).toHaveTextContent("#1c7455"));
  });
});

describe("shared Mermaid engine queue", () => {
  // TRIUNE-FULL-AUDIT-60d5d328b08aa2
  it.skip("waits for selected fonts before initializing or measuring the diagram", async () => {
    const previous = Object.getOwnPropertyDescriptor(document, "fonts");
    let loaded!: () => void;
    const ready = new Promise<void>((resolve) => {
      loaded = resolve;
    });
    const load = vi.fn(() => ready);
    Object.defineProperty(document, "fonts", { configurable: true, value: { load, ready } });
    try {
      const result = triuneMermaid.getMermaid().render("font-ready", "flowchart LR\nA-->B");
      await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
      expect(engineLoadsAfterImport).toBe(0);
      expect(engine.initialize).not.toHaveBeenCalled();
      loaded();
      await result;
      expect(engine.load).toHaveBeenCalledTimes(1);
      expect(engine.render).toHaveBeenCalledTimes(1);
    } finally {
      if (previous) Object.defineProperty(document, "fonts", previous);
      else delete (document as { fonts?: unknown }).fonts;
    }
  });

  // TRIUNE-FULL-AUDIT-c747f9086b1db3
  it.skip("initializes inside the render queue, keeping concurrent appearances coherent", async () => {
    let release!: (result: { svg: string }) => void;
    engine.render.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const light = triuneMermaid.getMermaid({ themeVariables: { darkMode: false } });
    const dark = triuneMermaid.getMermaid({ themeVariables: { darkMode: true } });
    const first = light.render("queue-light", "flowchart LR\nA-->B");
    const second = dark.render("queue-dark", "sequenceDiagram\nA->>B: hello");
    expect(engine.initialize).not.toHaveBeenCalled();
    await waitFor(() => expect(engine.render).toHaveBeenCalledTimes(1));
    expect(engine.initialize.mock.calls[0][0].themeVariables.darkMode).toBe(false);
    release({ svg: '<svg id="queue-light" />' });
    await Promise.all([first, second]);
    expect(engine.initialize.mock.calls[1][0].themeVariables.darkMode).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-7828b2523fc6ba
  it.skip("caches source/Appearance per SVG identity, evicts errors and continues after failure", async () => {
    const instance = triuneMermaid.getMermaid();
    const first = instance.render("cache-diagram", "flowchart LR\nA-->B");
    expect(instance.render("cache-diagram", "flowchart LR\nA-->B")).toBe(first);
    await first;
    await instance.render("other-consumer", "flowchart LR\nA-->B");
    document.documentElement.style.setProperty("--primary", "#1c7455");
    await instance.render("cache-diagram", "flowchart LR\nA-->B");
    await instance.render("cache-diagram", "flowchart LR\nA-->C");
    expect(engine.render).toHaveBeenCalledTimes(4);
    engine.render.mockRejectedValueOnce(new Error("partial source"));
    await expect(instance.render("retry", "partial")).rejects.toThrow("partial source");
    await instance.render("retry", "partial");
    expect(engine.render).toHaveBeenCalledTimes(6);
  });

  it("serializes foreignObject void tags as valid SVG XML for downloads", async () => {
    engine.render.mockResolvedValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">A<br>B</div></foreignObject></svg>',
    });
    const { svg } = await triuneMermaid
      .getMermaid()
      .render("download", 'flowchart LR\nA("A<br>B")');
    expect(
      new DOMParser().parseFromString(svg, "image/svg+xml").querySelector("parsererror"),
    ).toBeNull();
    expect(svg).toContain("<br />");
  });
});
