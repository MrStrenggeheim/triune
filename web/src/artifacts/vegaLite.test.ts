// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { describe, expect, it } from "vitest";
import { compile } from "vega-lite";
import { parse, View, type Spec } from "vega";
import { renderVegaLite } from "./vegaLite";

const spec = {
  data: {
    values: [
      { x: 1, y: 2 },
      { x: 2, y: 4 },
    ],
  },
  params: [{ name: "factor", value: 2, bind: { input: "range", min: 1, max: 5 } }],
  transform: [{ calculate: "datum.y * factor", as: "result" }],
  mark: "bar",
  encoding: { x: { field: "x", type: "ordinal" }, y: { field: "result", type: "quantitative" } },
};

// Compile the configuration used by the actual embedded script, then render with Vega.
async function renderChart(input: unknown) {
  const doc = new DOMParser().parseFromString(renderVegaLite(JSON.stringify(input))!, "text/html");
  let compiled: Spec | undefined;
  class CaptureView {
    runAsync() {
      return new Promise(() => {});
    }
  }
  new Function(
    "document",
    "window",
    "vegaLite",
    "vega",
    "getComputedStyle",
    doc.scripts[4].textContent!,
  )(
    doc,
    new EventTarget(),
    { compile },
    { parse: (value: Spec) => (compiled = value), View: CaptureView },
    () => ({ fontFamily: "system-ui" }),
  );
  expect(compiled).toBeDefined();
  const view = new View(parse(compiled!), { renderer: "none" });
  try {
    return {
      chart: new DOMParser().parseFromString(await view.toSVG(), "image/svg+xml"),
      compiled: compiled!,
    };
  } finally {
    view.finalize();
  }
}

const seriesChart = {
  width: 420,
  height: 260,
  title: "Distance",
  data: {
    values: [
      { x: 1, y: 2, series: "A" },
      { x: 2, y: 4, series: "B" },
    ],
  },
  mark: "point",
  encoding: {
    x: { field: "x", type: "quantitative" },
    y: { field: "y", type: "quantitative" },
    color: { field: "series", type: "nominal" },
  },
};

describe("Vega-Lite artifacts", () => {
  it.each(["", "{", "null", "[]", "{}", '"bar"'])("rejects invalid input %s", (raw) => {
    expect(renderVegaLite(raw)).toBeNull();
  });

  it("embeds the specification and local runtimes as a complete kit document", () => {
    const html = renderVegaLite(JSON.stringify(spec))!;
    const document = new DOMParser().parseFromString(html, "text/html");
    expect(document.querySelector(".ta-root #chart")).not.toBeNull();
    expect(JSON.parse(document.querySelector("#spec")!.textContent!)).toEqual(spec);
    expect(document.querySelectorAll("script[src], link[href]")).toHaveLength(0);
    expect(document.querySelectorAll("script")).toHaveLength(5);
    expect(html).toContain("Vega Interpreter\nCopyright");
    expect(html).toContain("Redistribution and use in source and binary forms");
  });

  it("keeps markup in JSON inert", () => {
    const title = "</script><script>alert(1)</script>";
    const html = renderVegaLite(JSON.stringify({ ...spec, title }))!;
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelectorAll("script")).toHaveLength(5);
    expect(JSON.parse(doc.querySelector("#spec")!.textContent!).title).toBe(title);
  });

  it.each([
    { ...spec, data: { url: "https://example.test/data.csv" } },
    { layer: [{ ...spec, data: { url: "data.csv" } }] },
    { ...spec, transform: [{ lookup: "x", from: { data: { url: "data.csv" }, key: "x" } }] },
  ])("rejects external data at any specification level", (input) => {
    expect(renderVegaLite(JSON.stringify(input))).toBeNull();
  });

  it("allows inline rows containing a url field", () => {
    expect(
      renderVegaLite(JSON.stringify({ ...spec, data: { values: [{ url: "label" }] } })),
    ).not.toBeNull();
  });

  it("renders quiet axes and no plot frame, with the unchanged nominal color mapping", async () => {
    const { chart, compiled } = await renderChart(seriesChart);
    expect(chart.querySelector(".role-axis-grid")).toBeNull();
    expect(chart.querySelector(".role-frame .background")?.getAttribute("stroke")).toBeNull();
    expect(chart.querySelector(".role-axis-title text")?.getAttribute("font-weight")).not.toBe(
      "bold",
    );
    expect(chart.querySelector(".role-axis-label text")?.getAttribute("font-family")).toBe(
      "system-ui",
    );
    const marks = [...chart.querySelectorAll(".role-mark path")];
    expect(marks.map((mark) => mark.getAttribute("stroke"))).toEqual(["#4c78a8", "#f58518"]);
    expect(
      [...chart.querySelectorAll(".role-legend-label text")].map((label) => label.textContent),
    ).toEqual(["A", "B"]);
    expect(compiled.legends?.[0].orient ?? compiled.config?.legend?.orient).toBe("bottom");
  });

  it("preserves deliberate frame, grid, type and legend overrides", async () => {
    const { chart, compiled } = await renderChart({
      ...seriesChart,
      config: { view: { stroke: "#bb1122" }, axis: { titleFontWeight: "bold" } },
      encoding: {
        ...seriesChart.encoding,
        x: { ...seriesChart.encoding.x, axis: { grid: true, labelFontSize: 16 } },
        color: {
          ...seriesChart.encoding.color,
          legend: { orient: "right" },
          scale: { range: ["#bb1122", "#229944"] },
        },
      },
    });
    expect(chart.querySelectorAll(".role-axis-grid")).toHaveLength(1);
    expect(chart.querySelector(".role-frame .background")?.getAttribute("stroke")).toBe("#bb1122");
    expect(chart.querySelector(".role-axis-label text")?.getAttribute("font-size")).toBe("16px");
    expect(chart.querySelector(".role-axis-title text")?.getAttribute("font-weight")).toBe("bold");
    expect(
      [...chart.querySelectorAll(".role-mark path")].map((mark) => mark.getAttribute("stroke")),
    ).toEqual(["#bb1122", "#229944"]);
    expect(compiled.legends?.[0].orient).toBe("right");
  });
});
