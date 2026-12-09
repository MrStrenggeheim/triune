// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import vega from "vega/build/vega.min.js?raw";
import vegaLite from "vega-lite/build/vega-lite.min.js?raw";
import interpreter from "vega-interpreter/build/vega-interpreter.min.js?raw";
import vegaLicense from "vega/LICENSE?raw";
import vegaLiteLicense from "vega-lite/LICENSE?raw";
import interpreterLicense from "vega-interpreter/LICENSE?raw";

const licenses = [
  `Vega\n${vegaLicense}`,
  `Vega-Lite\n${vegaLiteLicense}`,
  `Vega Interpreter\n${interpreterLicense}`,
].join("\n\n");

function script(source: string): string {
  return `<script>${source.replace(/\/\/# sourceMappingURL=.*$/gm, "").replace(/<\/script/gi, "<\\/script")}\n</script>`;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExternalData(spec: unknown): boolean {
  const pending = [spec];
  while (pending.length) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const item of node) pending.push(item);
    } else if (record(node)) {
      if (record(node.data) && "url" in node.data) return true;
      for (const [key, value] of Object.entries(node)) {
        if (key !== "values" && key !== "datasets") pending.push(value);
      }
    }
  }
  return false;
}

const runtime = `(() => {
  const chart = document.getElementById('chart');
  const error = document.getElementById('error');
  const fail = () => {
    error.hidden = false;
    error.textContent = 'Unable to render this Vega-Lite chart. Use a valid specification with inline data.';
  };
  try {
    const spec = JSON.parse(document.getElementById('spec').textContent);
    if (spec.width === undefined && (spec.mark || spec.layer)) spec.width = 'container';
    const text = 'var(--ta-text, #27272a)';
    const muted = 'var(--ta-muted, #69636f)';
    const border = 'var(--ta-border, #e4e1e9)';
    const config = {
      background: 'transparent',
      font: getComputedStyle(chart).fontFamily || 'system-ui, sans-serif',
      axis: {
        grid: false, gridColor: border, domainColor: border, tickColor: border,
        tickSize: 3, tickCount: 5, labelPadding: 5, titlePadding: 8,
        labelColor: muted, titleColor: muted,
        labelFontSize: 12, titleFontSize: 12, titleFontWeight: 'normal'
      },
      legend: { orient: 'bottom', labelColor: text, titleColor: muted, labelFontSize: 12, titleFontSize: 12, titleFontWeight: 'normal' },
      title: { anchor: 'start', color: text, subtitleColor: muted, fontSize: 13, fontWeight: 600, subtitleFontSize: 12 },
      header: { labelColor: muted, titleColor: text, labelFontSize: 12, titleFontSize: 12, titleFontWeight: 'normal' },
      text: { color: text, fontSize: 12 },
      view: { stroke: null },
      mark: { color: 'var(--ta-primary, #68518b)' }
    };
    const compiled = vegaLite.compile(spec, { config }).spec;
    const denied = async () => { throw new Error('External resources are disabled'); };
    const view = new vega.View(vega.parse(compiled, null, { ast: true }), {
      expr: vega.expressionInterpreter,
      renderer: 'svg',
      container: chart,
      loader: { load: denied, sanitize: denied },
      hover: true
    });
    window.addEventListener('triune-artifact:restored', () => {
      chart.querySelectorAll('input, select').forEach(input => {
        if (input.type === 'radio' && !input.checked) return;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    });
    // A numeric width is the preferred plot width, not a reason to shrink the text.
    const preferredWidth = typeof spec.width === 'number' && (spec.mark || spec.layer) && !spec.autosize
      ? spec.width : null;
    const fit = async () => {
      if (preferredWidth !== null && chart.clientWidth > 0) {
        // Text and guides can wrap after a resize, so remeasure the new bounds.
        for (let attempt = 0; attempt < 3; attempt++) {
          const svg = chart.querySelector('svg');
          const outerWidth = Number(svg?.getAttribute('width'));
          if (!(outerWidth > 0)) break;
          const guidesWidth = Math.max(0, outerWidth - view.width());
          const next = Math.min(preferredWidth, Math.max(80, chart.clientWidth - guidesWidth));
          if (Math.abs(next - view.width()) < 1) break;
          await view.width(next).resize().runAsync();
        }
      } else await view.resize().runAsync();
    };
    view.runAsync().then(async () => {
      await fit();
      let width = chart.clientWidth;
      new ResizeObserver(() => {
        if (width === chart.clientWidth || chart.clientWidth === 0) return;
        width = chart.clientWidth;
        fit().catch(fail);
      }).observe(chart);
    }).catch(fail);
  } catch (cause) { console.error(cause); fail(); }
})();`;

/** Return a self-contained sandbox document, or null for malformed JSON or non-chart input. */
export function renderVegaLite(raw: string): string | null {
  if (raw.length > 256_000) return null;
  let spec: unknown;
  try {
    spec = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !record(spec) ||
    !["mark", "layer", "facet", "repeat", "concat", "hconcat", "vconcat"].some((key) => key in spec)
  )
    return null;
  if (hasExternalData(spec)) return null;
  const json = raw.replaceAll("<", "\\u003c");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Vega-Lite chart</title><!--\n${licenses.replaceAll("--", "- -")}\n--><style>
body{margin:0}
#chart{width:100%;min-width:0}
#chart > svg{display:block;max-width:100%;height:auto}
.vega-bindings{display:flex;flex-wrap:wrap;gap:var(--ta-space-2,8px);font:inherit}
.vega-bind{display:flex;align-items:center;gap:var(--ta-space-2,8px);max-width:100%;flex-wrap:wrap}
.vega-bind input,.vega-bind select{max-width:100%;font:inherit;color:inherit;accent-color:var(--ta-primary);background:var(--ta-control-surface);border-color:var(--ta-border)}
</style></head><body><main class="ta-root" style="padding:var(--ta-space-3,12px)"><div id="chart"></div><p id="error" role="alert" hidden></p></main><script type="application/json" id="spec">${json}</script>${script(vega)}${script(vegaLite)}${script(interpreter)}${script(runtime)}</body></html>`;
}
