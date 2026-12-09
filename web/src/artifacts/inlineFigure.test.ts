// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { describe, expect, it } from "vitest";
import { renderInlineFigure } from "./inlineFigure";
import { artifactKit } from "./kit";

const rows = { v: 1, kind: "rows", title: "Results", rows: [{ label: "Count", value: 3 }] };
const graph = {
  v: 1,
  kind: "graph",
  title: "Flow",
  nodes: [
    { id: "a", label: "Start" },
    { id: "b", label: "End" },
  ],
  edges: [["a", "b"]],
};
const plot = { v: 1, kind: "plot", title: "Trend", series: [{ label: "A", values: [-2, 0, 2] }] };
const render = (input: unknown) => renderInlineFigure(JSON.stringify(input));
const parse = (input: unknown) => new DOMParser().parseFromString(render(input)!, "text/html");

function mountControls(doc: Document) {
  const events = Object.assign(new EventTarget(), {
    TriuneArtifact: { init: (_root: Element) => {} },
  });
  const script = doc.querySelector("script:not([data-triune-kit-helper])")!.textContent!;
  new Function("document", "window", script)(doc, events);
  new Function("document", "window", "CSS", artifactKit.javascript)(doc, events, {
    escape: (id: string) => id,
  });
  events.TriuneArtifact.init(doc.querySelector(".ta-root")!);
  return events;
}

describe("inline figure v1", () => {
  it("renders graph nodes, directed edges, and replacement edges", () => {
    const doc = parse({
      ...graph,
      steps: [{ label: "Before" }, { label: "After", edges: [], highlight: ["b"] }],
    });
    const panels = doc.querySelectorAll(".figure-panel");
    expect(panels[0].querySelectorAll(".figure-node")).toHaveLength(2);
    expect(panels[0].querySelector(".figure-edges path")?.getAttribute("marker-end")).toBe(
      "url(#arrow-0)",
    );
    expect(panels[1].querySelector(".figure-edges path")).toBeNull();
    expect(panels[1].querySelector(".figure-highlight")?.textContent).toBe("End");
  });

  it("reflows a path into a single wide row and a compact narrow snake without moving state selection", () => {
    const doc = parse({
      ...graph,
      nodes: [
        { id: "d", label: "Finish" },
        { id: "b", label: "Second" },
        { id: "a", label: "First" },
        { id: "c", label: "Third" },
      ],
      edges: [
        ["a", "b"],
        ["b", "c"],
        ["c", "d"],
      ],
      cases: [{ label: "Before" }, { label: "After", values: { d: 4 } }],
    });
    const root = doc.querySelector<HTMLElement>(".figure-root")!;
    let width = 320;
    Object.defineProperty(root, "clientWidth", { get: () => width });
    let reflow: () => void = () => {};
    const observer = class {
      constructor(callback: () => void) {
        reflow = callback;
      }
      observe() {}
    };
    const events = new EventTarget();
    const script = doc.querySelector("script:not([data-triune-kit-helper])")!.textContent!;
    new Function("document", "window", "ResizeObserver", "getComputedStyle", script)(
      doc,
      events,
      observer,
      () => ({ paddingLeft: "0", paddingRight: "0" }),
    );
    const select = doc.querySelector("select")!;
    select.selectedIndex = 1;
    select.dispatchEvent(new Event("change"));
    const panel = doc.querySelector(".figure-panel:not([hidden])")!;
    const position = (id: string) => {
      const el = panel.querySelector(`[data-node-id="${id}"]`)!.parentElement!;
      return [Number(el.getAttribute("x")), Number(el.getAttribute("y"))];
    };
    expect(position("a")[1]).toBe(position("b")[1]);
    expect(position("b")[0]).toBe(position("c")[0]);
    expect(position("c")[1]).toBe(position("d")[1]);
    width = 740;
    reflow();
    expect(new Set(["a", "b", "c", "d"].map((id) => position(id)[1])).size).toBe(1);
    expect(position("a")[0]).toBeLessThan(position("d")[0]);
    expect(panel.querySelector('[data-node-id="d"] strong')?.textContent).toBe("4");
    expect(select.selectedIndex).toBe(1);
    width = 320;
    reflow();
    expect(position("b")[0]).toBe(position("c")[0]);
    expect(select.selectedIndex).toBe(1);
  });

  it("groups a branching graph into topology ranks rather than a fixed grid", () => {
    const doc = parse({
      ...graph,
      nodes: [
        { id: "root", label: "Root" },
        { id: "b", label: "Branch B" },
        { id: "a", label: "Branch A" },
      ],
      edges: [
        ["root", "a"],
        ["root", "b"],
      ],
    });
    const svg = doc.querySelector(".figure-graph")!;
    const location = (id: string) => svg.querySelector(`[data-node-id="${id}"]`)!.parentElement!;
    expect(location("a").getAttribute("x")).toBe(location("b").getAttribute("x"));
    expect(Number(location("root").getAttribute("x"))).toBeLessThan(
      Number(location("a").getAttribute("x")),
    );
  });

  it("keeps node positions stable, merges annotations by ID, clears fields and separates reciprocal edges", () => {
    const doc = parse({
      ...graph,
      nodes: [
        { id: "a", label: "Start", value: 4, status: "Idle" },
        { id: "b", label: "End", value: 0 },
      ],
      edges: [
        ["a", "b", "Send"],
        ["b", "a", "Ack"],
      ],
      steps: [
        { label: "Before" },
        {
          label: "Running",
          values: { a: { value: 3 }, b: { value: false, status: "Active" } },
          edges: [["b", "a", "Ack"]],
        },
        { label: "Clear", values: { a: { status: null, value: null }, b: 7 } },
      ],
    });
    const panels = doc.querySelectorAll(".figure-panel");
    const node = (panel: number, id: string) =>
      panels[panel].querySelector(`[data-node-id="${id}"]`)!;
    expect(node(0, "a").textContent).toBe("Start4Idle");
    expect(node(1, "a").textContent).toBe("Start3Idle");
    expect(node(1, "b").textContent).toBe("EndfalseActive");
    expect(node(2, "a").textContent).toBe("Start");
    expect(node(2, "b").textContent).toBe("End7");
    expect(node(0, "a").parentElement?.outerHTML.split("><")[0]).toBe(
      node(1, "a").parentElement?.outerHTML.split("><")[0],
    );
    const paths = panels[0].querySelectorAll(".figure-edges path");
    const route = (path: Element) =>
      path.getAttribute("d")!.split(" Q")[1].split(" ").slice(0, 2).map(Number);
    expect(route(paths[0])[1]).toBeGreaterThan(route(paths[1])[1]);
    expect(panels[0].querySelectorAll(".figure-edge-label")[1].textContent).toBe("Ack");
    expect(panels[1].querySelectorAll(".figure-edge-label")).toHaveLength(1);
    expect(panels[1].querySelector("svg")?.getAttribute("aria-label")).toContain(
      "End: false: Active",
    );
  });

  it("uses a common plot scale and exposes exact values including a single constant sample", () => {
    const doc = parse({
      ...plot,
      cases: [{ label: "Base" }, { label: "Alternative", values: { A: [0, 10] } }],
    });
    const paths = doc.querySelectorAll("polyline");
    expect(paths).toHaveLength(2);
    expect(paths[0].getAttribute("points")?.split(" ")[1].split(",")[1]).toBe(
      paths[1].getAttribute("points")?.split(" ")[0].split(",")[1],
    );
    expect(doc.querySelectorAll("td")[1].textContent).toBe("0, 10");
    expect(render({ ...plot, series: [{ label: "A", values: [0] }] })).not.toMatch(
      /(?:NaN|Infinity)/,
    );
  });

  it("plots irregular coordinates proportionally, names units and directly labels endpoints", () => {
    const doc = parse({
      ...plot,
      xValues: [0, 1, 4],
      xLabel: "Time (s)",
      yLabel: "Distance (m)",
      series: [
        { label: "Measured", values: [0, 2, 8] },
        { label: "Expected", values: [0, 3, 8] },
      ],
    });
    const coordinates = doc
      .querySelector("polyline")!
      .getAttribute("points")!
      .split(" ")
      .map((point) => Number(point.split(",")[0]));
    expect((coordinates[1] - coordinates[0]) / (coordinates[2] - coordinates[0])).toBeCloseTo(0.25);
    expect(doc.querySelector("figcaption")?.textContent).toBe("Distance (m)");
    expect(doc.querySelector(".figure-x-label")?.textContent).toBe("Time (s)");
    const labels = doc.querySelectorAll(".figure-direct-label text");
    expect(labels[0].textContent).toBe("Measured8");
    expect(labels[1].textContent).toBe("Expected8");
    expect(labels[0].getAttribute("y")).not.toBe(labels[1].getAttribute("y"));
  });

  it("uses wide plot geometry without growing proportionally in height and wraps endpoint labels on narrow views", () => {
    const doc = parse({
      ...plot,
      xValues: [0, 1, 2],
      series: [{ label: "Kitchen 8/min (today; any cashier speed)", values: [0, 4, 8] }],
    });
    const narrow = doc.querySelector(".figure-plot")!;
    const wide = doc
      .querySelector<HTMLTemplateElement>('template[data-layout-width="720"]')!
      .content.querySelector("svg")!;
    const bounds = (svg: Element) => svg.getAttribute("viewBox")!.split(" ").map(Number);
    expect(bounds(wide)[2]).toBeGreaterThan(bounds(narrow)[2] * 2);
    expect(bounds(wide)[3]).toBeLessThanOrEqual(bounds(narrow)[3]);
    const lines = [
      ...narrow.querySelectorAll(".figure-direct-label text tspan:not(.figure-end-value)"),
    ];
    expect(lines.map((line) => line.textContent).join(" ")).toContain(
      "Kitchen 8/min (today; any cashier speed)",
    );
    expect(
      Number(narrow.querySelector(".figure-direct-label text")!.getAttribute("y")),
    ).toBeGreaterThanOrEqual(12);
  });

  it("uses direct case tabs with kit keyboard behavior and restores independent row overrides", () => {
    const doc = parse({
      ...rows,
      cases: [{ label: "Changed", values: { Count: 8 }, caption: "New count" }, { label: "Base" }],
    });
    const select = doc.querySelector("select")!;
    const panels = doc.querySelectorAll<HTMLElement>(".figure-panel");
    const tabs = doc.querySelectorAll<HTMLButtonElement>("[role=tab]");
    expect(tabs).toHaveLength(2);
    expect(select.closest("[hidden]")).not.toBeNull();
    expect(panels[0].querySelector("td")?.textContent).toBe("8");
    expect(panels[1].querySelector("td")?.textContent).toBe("3");
    expect(panels[1].hidden).toBe(true);
    const events = mountControls(doc);
    tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(select.selectedIndex).toBe(1);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(panels[0].hidden).toBe(true);
    expect(panels[1].hidden).toBe(false);
    select.selectedIndex = 0;
    events.dispatchEvent(new Event("triune-artifact:restored"));
    expect(panels[0].hidden).toBe(false);
    expect(tabs[0].tabIndex).toBe(0);
    tabs[1].click();
    expect(select.selectedIndex).toBe(1);
  });

  it("steps forward and back, reports progress, bounds navigation and restores state", () => {
    const doc = parse({
      ...rows,
      steps: [
        { label: "First" },
        { label: "Second", values: { Count: 4 } },
        { label: "Third", values: { Count: 5 } },
      ],
    });
    const events = mountControls(doc);
    const previous = doc.querySelector<HTMLButtonElement>("#figure-prev")!;
    const next = doc.querySelector<HTMLButtonElement>("#figure-next")!;
    const progress = doc.querySelector("progress")!;
    expect(previous.disabled).toBe(true);
    next.click();
    expect(progress.value).toBe(2);
    expect(doc.querySelector(".figure-panel:not([hidden]) td")?.textContent).toBe("4");
    next.click();
    expect(next.disabled).toBe(true);
    expect(progress.value).toBe(3);
    previous.click();
    expect(progress.value).toBe(2);
    doc.querySelector("select")!.selectedIndex = 0;
    events.dispatchEvent(new Event("triune-artifact:restored"));
    expect(progress.value).toBe(1);
    expect(previous.disabled).toBe(true);
  });

  it("retains a labeled native select for larger case sets", () => {
    const doc = parse({
      ...rows,
      cases: Array.from({ length: 6 }, (_, i) => ({ label: `Case ${i}` })),
    });
    expect(doc.querySelector("select")?.closest("label")?.textContent).toContain("Case");
    expect(doc.querySelector("[role=tablist]")).toBeNull();
  });

  it("escapes untrusted strings and embeds the local kit", () => {
    const attack = '</script><img src=x onerror="alert(1)">& data-triune-kit-embedded="1"';
    const doc = parse({
      ...rows,
      title: attack,
      rows: [{ label: attack, value: attack }],
      cases: [{ label: attack, caption: attack }],
    });
    expect(doc.title).toBe(attack);
    expect(doc.querySelector("td")?.textContent).toBe(attack);
    expect(doc.querySelector("option")?.textContent).toBe(attack);
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.querySelectorAll("script")).toHaveLength(2);
    expect(doc.querySelector("style[data-triune-kit-embedded]")).not.toBeNull();
  });

  it.each([
    null,
    {},
    { ...rows, v: 2 },
    { ...rows, title: "" },
    { ...rows, kind: "other" },
    { ...graph, nodes: [graph.nodes[0], graph.nodes[0]] },
    { ...graph, edges: [["a", "missing"]] },
    { ...graph, edges: [["a", "b", 5]] },
    { ...graph, nodes: [{ id: "a", label: "A", status: 1 }, graph.nodes[1]] },
    { ...graph, steps: [{ label: "Invalid", values: { a: { unknown: 2 } } }] },
    { ...graph, steps: [{ label: "Invalid", values: { a: { value: [] } } }] },
    { ...graph, steps: [{ label: "Invalid", values: { c: 3 } }] },
    { ...plot, xValues: [0, 2, 1] },
    { ...plot, xValues: [0, 1] },
    { ...plot, xValues: [0, 1, 2], steps: [{ label: "Invalid", values: { A: [1] } }] },
    { ...plot, series: [{ label: "A", values: [1e13] }] },
    { ...plot, series: [{ label: "A", values: ["3"] }] },
    { ...plot, series: [{ label: "A", values: Array(121).fill(1) }] },
    { ...rows, rows: Array(41).fill(rows.rows[0]) },
    { ...rows, cases: [{ label: "Bad", highlight: ["missing"] }] },
    { ...rows, cases: [{ label: "Bad", values: { missing: 1 } }] },
    { ...rows, cases: [{ label: "Bad", edges: [] }] },
    { ...plot, steps: [{ label: "Bad", values: { A: 4 } }] },
    { ...rows, steps: [], cases: [] },
    { ...rows, cases: null },
    { ...rows, cases: [{ label: "Bad", caption: null }] },
    { ...rows, cases: [{ label: "Bad", highlight: null }] },
    { ...rows, steps: Array(17).fill({ label: "Step" }) },
  ])("rejects invalid input %#", (input) => expect(render(input)).toBeNull());

  it("rejects incomplete JSON and oversized source", () => {
    expect(renderInlineFigure('{"v":1')).toBeNull();
    expect(renderInlineFigure(" ".repeat(65_537))).toBeNull();
  });
});
