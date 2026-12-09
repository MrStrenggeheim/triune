// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { artifactKit } from "./kit";
import { embedArtifactKit } from "./kitEmbedding";

type ObjectValue = Record<string, unknown>;
type Edge = [string, string, string?];
type RowValue = string | number | boolean | null;
interface Node {
  id: string;
  label: string;
  value?: RowValue;
  status?: string | null;
}
interface Series {
  label: string;
  values: number[];
}
interface Row {
  label: string;
  value: RowValue;
}
type Data =
  | { kind: "graph"; nodes: Node[]; edges: Edge[] }
  | { kind: "plot"; series: Series[]; xValues?: number[]; xLabel: string; yLabel: string }
  | { kind: "rows"; rows: Row[] };
interface State {
  label: string;
  caption: string;
  highlight: string[];
  data: Data;
}

const object = (value: unknown): value is ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const label = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 160;
const numeric = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e12;
const rowValue = (value: unknown): value is RowValue =>
  value === null ||
  typeof value === "boolean" ||
  numeric(value) ||
  (typeof value === "string" && value.length <= 500);
const points = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length > 0 && value.length <= 120 && value.every(numeric);
const bounded = (value: unknown, max: number): value is unknown[] =>
  Array.isArray(value) && value.length > 0 && value.length <= max;
const unique = (values: string[]) => new Set(values).size === values.length;

function edges(value: unknown, ids: string[]): value is Edge[] {
  return (
    Array.isArray(value) &&
    value.length <= 60 &&
    value.every(
      (edge) =>
        Array.isArray(edge) &&
        (edge.length === 2 || edge.length === 3) &&
        ids.includes(edge[0]) &&
        ids.includes(edge[1]) &&
        (edge.length === 2 || label(edge[2])),
    )
  );
}

const nodeValue = (value: unknown): value is RowValue =>
  rowValue(value) && (typeof value !== "string" || value.length <= 80);
const nodeStatus = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && value.length <= 64);

function annotate(node: Node, update: unknown): Node | null {
  if (nodeValue(update)) return { ...node, value: update };
  if (!object(update) || Object.keys(update).some((key) => key !== "value" && key !== "status"))
    return null;
  const value = Object.hasOwn(update, "value") ? update.value : node.value;
  const status = Object.hasOwn(update, "status") ? update.status : node.status;
  if ((value !== undefined && !nodeValue(value)) || (status !== undefined && !nodeStatus(status)))
    return null;
  return { ...node, value, status };
}

function parseData(input: ObjectValue): Data | null {
  if (input.kind === "graph" && bounded(input.nodes, 24)) {
    const nodes: Node[] = [];
    for (const node of input.nodes) {
      if (!object(node) || !label(node.id) || !label(node.label)) return null;
      const entry = annotate(
        { id: node.id, label: node.label },
        {
          ...(Object.hasOwn(node, "value") ? { value: node.value } : {}),
          ...(Object.hasOwn(node, "status") ? { status: node.status } : {}),
        },
      );
      if (!entry) return null;
      nodes.push(entry);
    }
    const ids = nodes.map((node) => node.id);
    if (unique(ids) && edges(input.edges, ids)) return { kind: "graph", nodes, edges: input.edges };
  }
  if (input.kind === "plot" && bounded(input.series, 8)) {
    const series: Series[] = [];
    for (const item of input.series) {
      if (!object(item) || !label(item.label) || !points(item.values)) return null;
      series.push({ label: item.label, values: item.values });
    }
    const { xValues, xLabel = "Sample", yLabel = "Value" } = input;
    if (!label(xLabel) || !label(yLabel)) return null;
    if (
      xValues !== undefined &&
      (!points(xValues) ||
        xValues.some((value, index) => index > 0 && value <= xValues[index - 1]) ||
        series.some((item) => item.values.length !== xValues.length))
    )
      return null;
    if (unique(series.map((item) => item.label)))
      return { kind: "plot", series, xValues, xLabel, yLabel };
  }
  if (input.kind === "rows" && bounded(input.rows, 40)) {
    const rows: Row[] = [];
    for (const item of input.rows) {
      if (!object(item) || !label(item.label) || !rowValue(item.value)) return null;
      rows.push({ label: item.label, value: item.value });
    }
    if (unique(rows.map((item) => item.label))) return { kind: "rows", rows };
  }
  return null;
}

function parseState(input: unknown, base: Data): State | null {
  if (!object(input) || !label(input.label)) return null;
  const keys =
    base.kind === "graph"
      ? base.nodes.map((node) => node.id)
      : (base.kind === "plot" ? base.series : base.rows).map((item) => item.label);
  const highlight = input.highlight === undefined ? [] : input.highlight;
  const caption = input.caption === undefined ? "" : input.caption;
  if (
    !Array.isArray(highlight) ||
    highlight.length > keys.length ||
    !highlight.every((key) => typeof key === "string" && keys.includes(key)) ||
    typeof caption !== "string" ||
    caption.length > 500
  )
    return null;
  let data = base;
  if (input.edges !== undefined) {
    if (base.kind !== "graph" || !edges(input.edges, keys)) return null;
    data = { ...base, edges: input.edges };
  }
  if (input.values !== undefined) {
    const values = input.values;
    if (!object(values) || Object.keys(values).some((key) => !keys.includes(key))) return null;
    if (base.kind === "graph") {
      const nodes: Node[] = [];
      for (const node of base.nodes) {
        const replacement = Object.hasOwn(values, node.id) ? annotate(node, values[node.id]) : node;
        if (!replacement) return null;
        nodes.push(replacement);
      }
      // Keep the independently supplied edge replacement, if any.
      data = { ...base, ...(data.kind === "graph" ? { edges: data.edges } : {}), nodes };
    } else if (base.kind === "plot") {
      const series: Series[] = [];
      for (const item of base.series) {
        const replacement = Object.hasOwn(values, item.label) ? values[item.label] : item.values;
        if (!points(replacement) || (base.xValues && replacement.length !== base.xValues.length))
          return null;
        series.push({ ...item, values: replacement });
      }
      data = { ...base, series };
    } else {
      const rows: Row[] = [];
      for (const item of base.rows) {
        const replacement = Object.hasOwn(values, item.label) ? values[item.label] : item.value;
        if (!rowValue(replacement)) return null;
        rows.push({ ...item, value: replacement });
      }
      data = { ...base, rows };
    }
  }
  return { label: input.label, caption, highlight, data };
}

const escape = (value: RowValue) =>
  String(value).replace(
    /[&<>"'=]/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "=": "&#61;" })[
        char
      ]!,
  );
const selected = (state: State, key: string) => state.highlight.includes(key);

interface GraphLayout {
  width: number;
  height: number;
  nodeWidth: number;
  nodeHeight: number;
  positions: Map<string, { x: number; y: number }>;
}

// Use the union of edges across states so a changed connection never moves a node.
function graphLayout(
  nodes: Node[],
  allNodes: Node[],
  links: Edge[],
  maxColumns: number,
): GraphLayout {
  const ids = nodes.map((node) => node.id);
  const outgoing = new Map(ids.map((id) => [id, new Set<string>()]));
  const incoming = new Map(ids.map((id) => [id, 0]));
  for (const [from, to] of links) {
    if (from === to || outgoing.get(from)!.has(to)) continue;
    outgoing.get(from)!.add(to);
    incoming.set(to, incoming.get(to)! + 1);
  }
  const roots = ids.filter((id) => incoming.get(id) === 0);
  const rank = new Map(ids.map((id) => [id, 0]));
  const order: string[] = [];
  for (const id of roots) {
    order.push(id);
    for (const to of outgoing.get(id)!) {
      rank.set(to, Math.max(rank.get(to)!, rank.get(id)! + 1));
      incoming.set(to, incoming.get(to)! - 1);
      if (incoming.get(to) === 0) roots.push(to);
    }
  }
  const acyclic = order.length === ids.length;
  const ordered = acyclic ? order : [...order, ...ids.filter((id) => !order.includes(id))];
  const columns = Math.min(maxColumns, ids.length);
  const nodeWidth = maxColumns === 2 ? 126 : 148;
  const nodeHeight = Math.max(
    66,
    ...allNodes.map(
      (node) =>
        14 +
        Math.ceil(node.label.length / 15) * 18 +
        (node.value == null ? 0 : Math.ceil(String(node.value).length / 13) * 21) +
        (node.status ? Math.ceil(node.status.length / 16) * 16 : 0),
    ),
  );
  const gapX = 30;
  const stepX = nodeWidth + gapX,
    stepY = nodeHeight + 38;
  const padX = 8,
    padY = links.some(([a, b]) => a === b) ? 34 : 10;
  const positions = new Map<string, { x: number; y: number }>();
  const layers = Array.from({ length: Math.max(...rank.values()) + 1 }, (_, index) =>
    ordered.filter((id) => rank.get(id) === index),
  );
  // A compact rank layout makes small branches and joins explicit. Otherwise a
  // serpentine ordering keeps a long path's successive nodes adjacent on reflow.
  const useLayers =
    acyclic &&
    layers.length > 1 &&
    layers.some((layer) => layer.length > 1) &&
    layers.length <= columns &&
    Math.max(...layers.map((layer) => layer.length)) <= Math.ceil(ids.length / columns) + 1;
  const usedColumns = useLayers ? layers.length : columns;
  const rows = useLayers
    ? Math.max(...layers.map((layer) => layer.length))
    : Math.ceil(ids.length / columns);
  const width = 2 * padX + usedColumns * nodeWidth + (usedColumns - 1) * gapX;
  const height = 2 * padY + rows * nodeHeight + (rows - 1) * 38;
  const point = (column: number, row: number) => ({
    x: padX + nodeWidth / 2 + column * stepX,
    y: padY + nodeHeight / 2 + row * stepY,
  });
  if (useLayers) {
    layers.forEach((layer, column) =>
      layer.forEach((id, row) => positions.set(id, point(column, row + (rows - layer.length) / 2))),
    );
  } else {
    ordered.forEach((id, index) => {
      const row = Math.floor(index / columns);
      const column = row % 2 ? columns - 1 - (index % columns) : index % columns;
      positions.set(id, point(column, row));
    });
  }
  return { width, height, nodeWidth, nodeHeight, positions };
}

// Templates are inert; only one mark tree is exposed or measured at a time.
function responsiveVisual(variants: { width: number; html: string }[]): string {
  return `<div class="figure-visual" data-layout-width="${variants[0].width}">${variants[0].html}${variants.map(({ width, html }) => `<template data-layout-width="${width}">${html}</template>`).join("")}</div>`;
}

function graph(
  state: State,
  data: Extract<Data, { kind: "graph" }>,
  index: number,
  layout: GraphLayout,
): string {
  const { width, height, nodeWidth, nodeHeight, positions } = layout;
  const position = (id: string) => positions.get(id)!;
  const boundary = (center: { x: number; y: number }, toward: { x: number; y: number }) => {
    const dx = toward.x - center.x,
      dy = toward.y - center.y;
    const ratio = Math.min((nodeWidth / 2 + 2) / Math.abs(dx), (nodeHeight / 2 + 2) / Math.abs(dy));
    return { x: center.x + dx * ratio, y: center.y + dy * ratio };
  };
  const arrow = `arrow-${index}`;
  const links = data.edges
    .map(([from, to, edgeLabel]) => {
      const a = position(from),
        b = position(to);
      let path: string;
      let midpoint: { x: number; y: number };
      if (from === to) {
        const top = a.y - nodeHeight / 2 - 2;
        path = `M${a.x - 16} ${top} C${a.x - 36} ${top - 34} ${a.x + 36} ${top - 34} ${a.x + 16} ${top}`;
        midpoint = { x: a.x, y: top - 26 };
      } else {
        const dx = b.x - a.x,
          dy = b.y - a.y;
        const reverse = data.edges.some(([start, end]) => start === to && end === from);
        const bend = reverse ? 34 / Math.hypot(dx, dy) : 0;
        const control = { x: (a.x + b.x) / 2 - dy * bend, y: (a.y + b.y) / 2 + dx * bend };
        const start = boundary(a, control),
          end = boundary(b, control);
        path = `M${start.x} ${start.y} Q${control.x} ${control.y} ${end.x} ${end.y}`;
        midpoint = {
          x: (start.x + 2 * control.x + end.x) / 4,
          y: (start.y + 2 * control.y + end.y) / 4,
        };
      }
      const description = `${from} → ${to}${edgeLabel ? `: ${edgeLabel}` : ""}`;
      return `<g><title>${escape(description)}</title><path d="${path}" marker-end="url(#${arrow})"/>${edgeLabel ? `<text class="figure-edge-label" x="${midpoint.x}" y="${midpoint.y - 5}" text-anchor="middle">${escape(edgeLabel.length > 12 ? `${edgeLabel.slice(0, 11)}…` : edgeLabel)}</text>` : ""}</g>`;
    })
    .join("");
  const nodes = data.nodes
    .map((node) => {
      const { x, y } = position(node.id);
      const value =
        node.value == null
          ? ""
          : `<strong class="figure-node-value">${escape(node.value)}</strong>`;
      const status = node.status
        ? `<span class="ta-small ta-muted figure-node-status">${escape(node.status)}</span>`
        : "";
      return `<foreignObject x="${x - nodeWidth / 2}" y="${y - nodeHeight / 2}" width="${nodeWidth}" height="${nodeHeight}"><div data-node-id="${escape(node.id)}" class="figure-node${selected(state, node.id) ? " figure-highlight" : ""}"><span>${escape(node.label)}</span>${value}${status}</div></foreignObject>`;
    })
    .join("");
  const description = data.edges
    .map(
      ([from, to, edgeLabel]) =>
        `${data.nodes.find((node) => node.id === from)!.label} → ${data.nodes.find((node) => node.id === to)!.label}${edgeLabel ? `: ${edgeLabel}` : ""}`,
    )
    .join("; ");
  const nodeDescriptions = data.nodes.map((node) =>
    [node.label, node.value, node.status, selected(state, node.id) ? "highlighted" : null]
      .filter((value) => value != null)
      .join(": "),
  );
  return `<svg class="figure-graph" style="max-width:${width}px" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(`Nodes: ${nodeDescriptions.join("; ")}. Edges: ${description || "None"}.`)}"><defs><marker id="${arrow}" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto"><path d="M0 0 L6 3 L0 6 Z" fill="var(--ta-muted)"/></marker></defs><g class="figure-edges">${links}</g>${nodes}</svg>`;
}

const colors = ["primary", "info", "success", "warning", "error", "text", "muted", "brand"];
const dashes = ["none", "6 3", "2 3", "8 3 2 3", "10 4", "4 4", "1 3", "12 3 3 3"];
function wrapLabel(text: string, limit: number): string[] {
  const lines: string[] = [];
  let remaining = text;
  while (remaining.length > limit && lines.length < 3) {
    const split = remaining.lastIndexOf(" ", limit);
    const end = split > 0 ? split : limit;
    lines.push(remaining.slice(0, end));
    remaining = remaining.slice(end).trimStart();
  }
  lines.push(remaining.length > limit ? remaining.slice(0, limit - 1) + "…" : remaining);
  return lines;
}

function plot(
  state: State,
  data: Extract<Data, { kind: "plot" }>,
  domain: { min: number; max: number; count: number },
): string {
  const xValues = data.xValues;
  const seriesDescription = data.series
    .map((item) => `${item.label}: ${item.values[0]} to ${item.values.at(-1)!}`)
    .join("; ");
  const visual = responsiveVisual(
    [300, 480, 640, 720].map((width) => ({
      width,
      html: plotSvg(state, data, domain, width, seriesDescription),
    })),
  );
  return `<figure class="figure-plot-wrap"><figcaption class="ta-small ta-muted">${escape(data.yLabel)}</figcaption>${visual}<p class="ta-small ta-muted figure-x-label">${escape(data.xLabel)}</p></figure><details class="ta-details"><summary>Exact values</summary><table class="ta-table"><tbody>${xValues ? `<tr><th scope="row">${escape(data.xLabel)}</th><td>${xValues.join(", ")}</td></tr>` : ""}${data.series.map((item) => `<tr><th scope="row">${escape(item.label)}</th><td>${item.values.join(", ")}</td></tr>`).join("")}</tbody></table></details>`;
}

function plotSvg(
  state: State,
  data: Extract<Data, { kind: "plot" }>,
  domain: { min: number; max: number; count: number },
  width: number,
  description: string,
): string {
  const { min, max, count } = domain;
  const xValues = data.xValues ?? Array.from({ length: count }, (_, index) => index + 1);
  const xMin = xValues[0],
    xMax = xValues.at(-1)!;
  const left = 48,
    right = width - (width <= 300 ? 112 : 176);
  const labelX = right + 15;
  const labels = data.series.map((item) =>
    wrapLabel(item.label, Math.floor((width - labelX - 4) / 7)),
  );
  const labelLines = Math.max(...labels.map((lines) => lines.length));
  const labelGap = 15 * (labelLines + 1);
  const top = 18 + (labelLines - 1) * 7;
  const bottom = Math.max(top + 140, top + labelGap * (data.series.length - 1));
  const height = bottom + 34 + (labelLines - 1) * 3;
  const y = (value: number) => top + (bottom - top) * ((max - value) / (max - min));
  const xCoord = (value: number) =>
    left + (xMax === xMin ? 0 : (right - left) * ((value - xMin) / (xMax - xMin)));
  const x = (index: number) => xCoord(xValues[index]);
  const format = (value: number) => String(Number(value.toPrecision(5)));
  const endpoints = data.series
    .map((item, index) => ({ index, y: y(item.values.at(-1)!) }))
    .sort((a, b) => a.y - b.y);
  const labelYs = new Map<number, number>();
  let previous = top - labelGap;
  endpoints.forEach((endpoint, index) => {
    const labelY = Math.max(
      previous + labelGap,
      Math.min(endpoint.y, bottom - labelGap * (endpoints.length - 1 - index)),
    );
    labelYs.set(endpoint.index, labelY);
    previous = labelY;
  });
  const marks = data.series
    .map((item, index) => {
      const color = `var(--ta-${colors[index]})`;
      const path = item.values.map((value, offset) => `${x(offset)},${y(value)}`).join(" ");
      const end = item.values.at(-1)!,
        endX = x(item.values.length - 1),
        endY = y(end),
        labelY = labelYs.get(index)!;
      const lines = labels[index];
      return `<g stroke="${color}" stroke-width="${selected(state, item.label) ? 3.5 : 2}" fill="none"><polyline points="${path}" stroke-dasharray="${dashes[index]}"/>${item.values.map((value, offset) => `<circle cx="${x(offset)}" cy="${y(value)}" r="2" fill="${color}"/>`).join("")}</g><g class="figure-direct-label"><title>${escape(item.label)}: ${escape(end)}</title><path d="M${endX} ${endY} L${right + 4} ${endY} L${right + 10} ${labelY}" stroke="${color}" fill="none" stroke-dasharray="${dashes[index]}"/><text x="${labelX}" y="${labelY - (lines.length - 1) * 7 - 2}"${selected(state, item.label) ? ' font-weight="600"' : ""}>${lines.map((line, i) => `<tspan x="${labelX}" dy="${i === 0 ? 0 : 13}">${escape(line)}</tspan>`).join("")}<tspan x="${labelX}" dy="13" class="figure-end-value">${escape(format(end))}</tspan></text></g>`;
    })
    .join("");
  const ticks = Array.from({ length: 3 }, (_, i) => max - ((max - min) * i) / 2)
    .map(
      (value) =>
        `<line x1="${left}" x2="${right}" y1="${y(value)}" y2="${y(value)}"/><text x="${left - 5}" y="${y(value) + 4}" text-anchor="end">${escape(format(value))}</text>`,
    )
    .join("");
  // Choose actual sample positions rather than inventing fractional sample ticks.
  const capacity = Math.min(xValues.length, Math.max(2, Math.floor((right - left) / 52) + 1));
  const xTicks =
    capacity === 1
      ? [xMin]
      : Array.from(
          { length: capacity },
          (_, i) => xValues[Math.round((i * (xValues.length - 1)) / (capacity - 1))],
        );
  return `<svg class="figure-plot" style="max-width:${width}px" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(`${data.yLabel} by ${data.xLabel}. ${description}`)}"><g class="figure-axis">${ticks}${xTicks.map((value) => `<text x="${xCoord(value)}" y="${height - 8}" text-anchor="middle">${escape(format(value))}</text>`).join("")}</g>${marks}</svg>`;
}

function renderRows(state: State, data: Extract<Data, { kind: "rows" }>): string {
  return `<table class="ta-table"><tbody>${data.rows.map((item) => `<tr${selected(state, item.label) ? ' class="figure-highlight"' : ""}><th scope="row">${escape(item.label)}</th><td>${escape(item.value)}</td></tr>`).join("")}</tbody></table>`;
}

function stateControls(states: State[], mode: "steps" | "cases"): string {
  const options = states
    .map((state, index) => `<option value="${index}">${escape(state.label)}</option>`)
    .join("");
  const select = `<select class="ta-select" id="figure-state">${options}</select>`;
  if (mode === "steps")
    return `<div class="ta-stack"><div class="ta-row ta-between"><button type="button" class="ta-btn ta-btn--secondary" id="figure-prev" disabled>Previous</button><span class="ta-small" id="figure-step" role="status">1 / ${states.length}: ${escape(states[0].label)}</span><button type="button" class="ta-btn ta-btn--secondary" id="figure-next"${states.length === 1 ? " disabled" : ""}>Next</button></div><progress id="figure-progress" aria-label="Step progress" value="1" max="${states.length}"></progress><div hidden>${select}</div></div>`;
  if (states.length > 5)
    return `<label class="ta-field"><span class="ta-label">Case</span>${select}</label>`;
  return `<div class="ta-tabs figure-tabs" role="tablist" aria-label="Cases">${states.map((state, index) => `<button type="button" class="ta-tab" role="tab" id="figure-tab-${index}" aria-controls="figure-panel-${index}" aria-selected="${index === 0}" tabindex="${index === 0 ? 0 : -1}">${escape(state.label)}</button>`).join("")}</div><div hidden>${select}</div>`;
}

const stateScript = `(() => {
  const root = document.querySelector('.figure-root');
  const visuals = [...document.querySelectorAll('.figure-visual')];
  function reflow() {
    if (!root || !visuals.length) return;
    const style = getComputedStyle(root);
    const width = root.clientWidth - parseFloat(style.paddingLeft || '0') - parseFloat(style.paddingRight || '0');
    if (width <= 0) return;
    visuals.forEach(visual => {
      const choices = [...visual.querySelectorAll('template')];
      const next = choices.filter(choice => Number(choice.dataset.layoutWidth) <= width).at(-1) || choices[0];
      if (next.dataset.layoutWidth === visual.dataset.layoutWidth) return;
      visual.firstElementChild.replaceWith(next.content.cloneNode(true));
      visual.dataset.layoutWidth = next.dataset.layoutWidth;
    });
  }
  if (root && visuals.length && typeof ResizeObserver !== 'undefined') new ResizeObserver(reflow).observe(root);
  reflow();
  const control = document.getElementById('figure-state');
  if (!control) return;
  const panels = [...document.querySelectorAll('.figure-panel')];
  const tabs = [...document.querySelectorAll('.figure-tabs [role=tab]')];
  const previous = document.getElementById('figure-prev');
  const next = document.getElementById('figure-next');
  function update() {
    const index = Math.max(0, control.selectedIndex);
    control.selectedIndex = index;
    panels.forEach((panel, i) => { panel.hidden = i !== index; });
    tabs.forEach((tab, i) => { tab.setAttribute('aria-selected', String(i === index)); tab.tabIndex = i === index ? 0 : -1; });
    if (previous && next) {
      previous.disabled = index === 0;
      next.disabled = index === panels.length - 1;
      document.getElementById('figure-step').textContent = (index + 1) + ' / ' + panels.length + ': ' + control.options[index].textContent;
      document.getElementById('figure-progress').value = index + 1;
    }
  }
  function choose(index) {
    control.selectedIndex = index;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  }
  control.addEventListener('change', update);
  if (tabs.length) {
    const syncTabs = () => {
      const index = tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true');
      if (index !== -1 && index !== control.selectedIndex) choose(index);
    };
    const list = tabs[0].parentElement;
    list.addEventListener('click', syncTabs);
    list.addEventListener('keydown', syncTabs);
  }
  previous?.addEventListener('click', () => {
    if (control.selectedIndex > 0) choose(control.selectedIndex - 1);
    if (previous.disabled && !next.disabled) next.focus();
  });
  next?.addEventListener('click', () => {
    if (control.selectedIndex < panels.length - 1) choose(control.selectedIndex + 1);
    if (next.disabled && !previous.disabled) previous.focus();
  });
  window.addEventListener('triune-artifact:restored', update);
  update();
})();`;

/** Render a bounded v1 triune-figure JSON document, or return null for invalid input. */
export function renderInlineFigure(source: string): string | null {
  if (source.length > 65_536) return null;
  let input: unknown;
  try {
    input = JSON.parse(source);
  } catch {
    return null;
  }
  if (!object(input) || input.v !== 1 || !label(input.title)) return null;
  const base = parseData(input);
  if (!base || (input.cases !== undefined && input.steps !== undefined)) return null;
  const variants = input.cases === undefined ? input.steps : input.cases;
  const states: State[] = [];
  if (variants !== undefined) {
    if (!bounded(variants, 16)) return null;
    for (const variant of variants) {
      const state = parseState(variant, base);
      if (!state) return null;
      states.push(state);
    }
  } else states.push({ label: "Default", caption: "", highlight: [], data: base });
  const allSeries = [base, ...states.map((state) => state.data)].flatMap((data) =>
    data.kind === "plot" ? data.series : [],
  );
  const values = allSeries.flatMap((item) => item.values);
  let min = Math.min(...values),
    max = Math.max(...values);
  if (min === max) {
    min -= Math.max(1, Math.abs(min) * 0.1);
    max += Math.max(1, Math.abs(max) * 0.1);
  }
  const domain = { min, max, count: Math.max(...allSeries.map((item) => item.values.length)) };
  const controls =
    variants === undefined
      ? ""
      : stateControls(states, input.steps !== undefined ? "steps" : "cases");
  // All state layouts reserve the same positions and annotation bounds.
  const graphStates = [base, ...states.map((state) => state.data)].filter(
    (data) => data.kind === "graph",
  );
  const graphNodes = graphStates.flatMap((data) => data.nodes);
  const graphEdges = graphStates.flatMap((data) => data.edges);
  const layouts =
    base.kind === "graph"
      ? [2, 3, 4]
          .filter((columns, index) => index === 0 || columns <= base.nodes.length)
          .map((columns) => graphLayout(base.nodes, graphNodes, graphEdges, columns))
          .sort((a, b) => a.width - b.width)
      : [];
  const tabs = input.cases !== undefined && states.length <= 5;
  const panels = states
    .map(
      (state, index) =>
        `<section id="figure-panel-${index}" class="ta-stack figure-panel"${tabs ? ` role="tabpanel" aria-labelledby="figure-tab-${index}"` : ""}${index ? " hidden" : ""}>${state.data.kind === "graph" ? responsiveVisual(layouts.map((layout) => ({ width: layout.width, html: graph(state, state.data as Extract<Data, { kind: "graph" }>, index, layout) }))) : state.data.kind === "plot" ? plot(state, state.data, domain) : renderRows(state, state.data)}${state.caption ? `<p class="ta-muted">${escape(state.caption)}</p>` : ""}</section>`,
    )
    .join("");
  return embedArtifactKit(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(input.title)}</title><style>
body{margin:0}
.figure-root{padding:var(--ta-space-3);overflow-wrap:anywhere}
.figure-tabs{flex-wrap:wrap}
.figure-tabs .ta-tab{max-width:100%;overflow-wrap:anywhere}
.figure-visual{width:100%;min-width:0}
.figure-graph,.figure-plot{display:block;width:100%;height:auto;margin-inline:auto}
.figure-plot-wrap{width:100%;margin-inline:auto}
.figure-x-label{text-align:center}
.figure-node{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;text-align:center;overflow:auto;padding:5px;border:1px solid var(--ta-border);border-radius:var(--ta-radius-md);background:var(--ta-content);line-height:1.25}
.figure-node-value{font-size:1.2em;font-variant-numeric:tabular-nums}
.figure-highlight{background:var(--ta-selected);font-weight:600}
.figure-edges{stroke:var(--ta-muted);stroke-width:1.5;fill:none}
.figure-edge-label{fill:var(--ta-text);stroke:var(--ta-content);stroke-width:3px;paint-order:stroke;font-size:11px;font-weight:500}
.figure-axis line{stroke:var(--ta-border)}
.figure-axis text,.figure-end-value{fill:var(--ta-muted);font-size:12px}
.figure-direct-label text{fill:var(--ta-text);font-size:12px}
.figure-direct-label .figure-end-value{font-size:11px}
</style></head><body><main class="ta-root ta-stack figure-root"><h1 class="ta-heading">${escape(input.title)}</h1>${controls}<div aria-live="polite">${panels}</div></main><script>
${stateScript}
</script></body></html>`,
    artifactKit,
  );
}
