# Artifacts and inline figures

Uploaded HTML renders inline through an explicit artifact fence and in the existing HTML attachment preview, with isolated local interactions and the optional Triune kit.

## Inline figures (private preview)

Native harnesses can include these optional fenced blocks in ordinary assistant Markdown.
The client renders inline figures without an upload or another model turn.
During generation, a [live SVG preview](../.holz/records/inline-svg-streaming.json) shows drawable shapes as they arrive, before the closing fence.
The preview batches rapid changes so the chat stays responsive.
JSON figures wait for a complete block.

| Fence | Contents |
|---|---|
| `triune-svg` | A static SVG document with a viewBox for responsive scaling |
| `vega-lite` | A Vega-Lite JSON specification with inline data, visual encodings and optional local parameter bindings |
| `triune-figure` | The existing version-1 shorthand described below |

A completed `triune-svg` that fits the visible chat height leaves no [scrollbar or gutter](../.holz/records/triune-overflow-scrollbars.json).
Taller inline SVGs scroll within that height so the bottom stays reachable.

Use an ordinary `svg` or `json` fence to show source code.
Mermaid, math and Markdown use their existing renderers.
Vega-Lite plots inherit the chat font and theme, with subdued axes and a gridless, frameless plotting area by default.
An authored specification can override these defaults when a reference line or grid helps explain the data.
Uploaded sandboxed HTML supports custom JavaScript, SVG and canvas.

A `triune-figure` fence makes a small declarative visual without uploading an HTML file.
Version 1 accepts a JSON object with `v:1`, `kind` (`graph`, `plot` or `rows`) and `title`.
Graph nodes have `id`, `label`, optional `value` and `status`; edges contain `[from,to,label?]`.
Plot `series` contain `{label,values:number[]}` with optional `xLabel`, `yLabel` and increasing `xValues` matching each series length.
Rows contain `{label,value}`; node and row values are strings, numbers, booleans or null, and node status is text or null.
Optional `cases` or `steps` (not both) contain `label`, optional `caption` and `highlight` (node IDs or series/row labels).
Each variant starts from the base data, not the preceding variant.
Graph variants may replace `edges` and map node IDs to scalar values or `{value?,status?}` within `values`.
Plot and row variants may map labels to replacement arrays or scalar values within `values`.
Use unique node IDs and series/row labels; keep graphs within 24 nodes and 60 edges, plots within 8 series of 120 values and rows within 40 entries, with at most 16 variants.

````markdown
```triune-figure
{"v":1,"kind":"graph","title":"Flow","nodes":[{"id":"a","label":"Input"},{"id":"b","label":"Output","value":3}],"edges":[["a","b","3 units"]],"cases":[{"label":"Connected"},{"label":"Disconnected","edges":[],"values":{"b":0}}]}
```

```triune-figure
{"v":1,"kind":"plot","title":"Trend","xLabel":"Time","yLabel":"Quantity","xValues":[0,1,2],"series":[{"label":"A","values":[2,4,8]}]}
```

```triune-figure
{"v":1,"kind":"rows","title":"Options","rows":[{"label":"A","value":3},{"label":"B","value":5}]}
```
````

Use ordinary Markdown or Mermaid for static explanations and uploaded HTML for custom interactions.
Keep the conclusion in prose because older clients may display only the JSON source.
The bundled UI contract advertises support without claiming the active client's version is verified.
Fresh sessions receive the contract at startup; existing native threads may retain their earlier instructions.
Native Claude appends the same guidance as Codex via one composed `--append-system-prompt`, preserving authored text and the selected model.
Verify Claude delivery against its retained launch arguments and Codex delivery against its private configuration, rather than inferring either from responses.
For preview verification, reload the updated private preview runner and renderer together, then start fresh private chats with uncoached conceptual questions from unrelated domains and a prose-only control.
Assess the first reply to each natural question for correctness and inspect its rendered equations.
For every additional representation, record what the reader can infer or do with it beyond the preceding explanation.
Start with the inference the reader needs to make.
Check whether varying an input reveals its consequence, or whether the visual makes the decisive comparison directly readable.
A table should serve a distinct lookup need.
Exercise controls, fallback behavior and responsive layout independently with fixed renderer fixtures.
See `tests/runtime/test_ui_contract.py` for startup/catalog coverage.

## Original source and downloads

Use **Show source**, **Copy source** and **Download artifact** to recover the [original artifact](../.holz/records/artifact-original-source.json).
On touch screens, open **More** for the available actions.

| Input | Expected source and download |
|---|---|
| `triune-artifact` or HTML attachment | Original uploaded HTML, including authored scripts |
| `triune-svg` | Authored SVG markup |
| `vega-lite` | Original Vega-Lite JSON specification |
| `triune-figure` | Original versioned JSON with all steps or cases |

Preserve the formatting of the fence body, including its final newline, and omit the Markdown fences.
For uploads, compare the download byte for byte with the file identified by the fence.
Preview wrappers, injected kit assets, theme changes and restored form values stay in the viewer.
An HTML file that relies on the injected kit may look different outside Triune.

A generic download returns the original.
For ordinary code fences, **Copy Code** and **Download file** preserve the code body, including indentation and line endings.
For [Mermaid](../.holz/records/external-mermaid-renderer.json), **Download diagram** opens a format menu.
Choose **MMD** for the same authored text as **Copy Code**.
Choose **SVG** or **PNG** to convert the rendered diagram into a vector or raster image.

## Sub-features

- `inline`: a `triune-artifact` fence identifies one authorized uploaded HTML file in its source chat.
- `inline-spacing`: prose around inline artifacts uses the same spacing as Mermaid diagrams and Markdown tables.
- `complete`: complete HTML renders beyond the ordinary 512KiB text-preview limit, within the existing 50MiB attachment bound.
- `kit`: `.ta-root` or `data-triune-kit="1"` receives versioned first-party styles, helpers and icons.
- `appearance`: palette, density and UI typography update without remounting the document.
  An opted-in document supplies the chat font family to kit roots that inherit from the body.
- `state`: native form, disclosure and scroll state survive remount/reload; explicit application JSON is bounded to 16KiB.
- `controls`: shared controls expose the original source, download and isolated full-window view.
- `chat-actions`: inline SVG, Vega-Lite, Triune figures, HTML, Mermaid, tables and code share a floating toolbar at the upper right.
  Hover or keyboard focus reveals the controls without moving content, and opening a menu keeps them visible.
  Touch keeps actions available with larger targets.
- `retention`: hidden retained frames keep context while supported timer/animation work pauses.
- `isolation`: an opaque sandbox prevents app DOM, cookie and storage access; external networking remains blocked.
- `states`: missing files, denied access, malformed references, loading and document errors remain visible.
- `usable-height`: inline documents receive the current usable body limit through `TriuneArtifact.maximumBodyHeight` and `--ta-max-body-height`; shorter documents keep natural height.
- `dedicated-header`: HTML and SVG dedicated preview views reuse one outer header for source/preview and their downloads.
  Inline artifacts are borderless and overlay their controls on hover or keyboard focus; touch users open More.
- `inline-mermaid`: chat diagrams fit proportionally within the message width and 60% of the visible owning view.
  Copy, download and fullscreen overlay the diagram on hover or focus.
  Touch places the controls above the drawing, within the preview height limit.
  Drag over a label to select text while the transcript handles ordinary scrolling.
  Fullscreen uses a quick preview with zoom, fit and scrolling inside the modal.

## How to get to it (user POV)

- Agent output: upload complete HTML with the supported upload tool or `triune attach-file`, then include its returned file ID in the source chat:

````markdown
```triune-artifact
{"file_id":"authorized-upload-id","title":"Optional title"}
```
````

- Attachments: open an uploaded HTML file's existing preview to use the same interactive document boundary.
- Toolbar: inspect and copy source, download the original or open the isolated full-window view.
- Appearance: change theme, accent, density or font while the artifact is open.
- Linked files: open the original HTML through the normal File Editor/HTML preview.
- Phones: use the same artifact and controls within the narrow chat layout.

## Driving it with the repro environment

Preconditions: follow the [verification skill](skills/verify-omnigent/SKILL.md), build the checkout once and use temporary HTML files with an isolated authenticated chat.

- Script execution and opaque browser boundary: `tests/browser_ui/chat/test_inline_artifact_boundary.py` uses a browser document without the Triune SPA/server.
- Canonical fences, code examples and invalid path/URL references: `web/src/artifacts/artifactProtocol.test.ts`.
- Source/channel validation, bounded resize/state, retained identity and viewer-scoped restoration: `web/src/artifacts/ArtifactFrame.test.tsx`.
- The [original source check](../.holz/records/render-artifact-original-source.json) covers all four formats and compares both HTML download routes after interaction.
  `tests/browser_ui/chat/test_inline_artifact_source.py` covers the desktop figure controls, the touch HTML menu and live SVG updates.
- [Mermaid source and image export](../.holz/records/render-mermaid-source-actions.json) covers the diagram menu.
  `web/src/components/ai-elements/message.test.tsx` checks exact source text for diagrams and ordinary code fences.
- Document preparation and kit injection: `web/src/artifacts/artifactDocument.test.ts`.
- Mixed controls: `test_kit_control_row_keeps_labeled_controls_aligned` in the browser boundary test measures default/sm/xs geometry, wrapping and large fonts directly from generated kit CSS.
- Large HTML and source-chat routes: `web/src/components/ChatAttachment.test.tsx` and `web/src/components/blocks/ChatMarkdown.fileLinks.test.tsx`.
- Mixed reply spacing: `test_inline_artifact_matches_other_prose_block_spacing` compares artifacts, Mermaid and tables in desktop and touch Chromium.
- Original bytes, source deletion, session association and permission denial: `tests/server/routes/test_chat_attachments.py`.
- Upload a 740KiB+ HTML tool and render its fence; interact near its tail, then change Appearance and density.
- Hide/reveal, reload and inspect restored state; inspect source/downloads, then try its file ID from another chat and expect access denial.
- On desktop and touch, compare displayed source, clipboard text and downloads against each [original input](#original-source-and-downloads) after interacting and changing Appearance.
- For the [live SVG check](../.holz/records/render-inline-svg-streaming.json), stream a rectangle and then a circle in one open `triune-svg` fence, pausing between shapes and midway through an attribute.
  Verify both stages appear before completion, the last image stays visible between shapes and the chat still scrolls during bursts.
  Use `web/src/artifacts/StreamingSvg.test.tsx` to check parsing and image preparation work across token boundaries.
  Close the fence and check the final image, source and overflow at narrow and wide sizes.
  Interrupt an open fence and check that the original code returns without temporary closing tags.
  A user message containing the same example stays code.

### Kit control rows

- Use `.ta-control-row` for buttons beside labeled fields; labels stay in normal flow and controls align at the bottom of each wrapped line.
- Match `.ta-btn--sm` with `.ta-input--sm`/`.ta-select--sm`, or the corresponding `--xs` classes: default/sm/xs minima are 32/28/24px, growing for larger text and 44px coarse targets.
- Keep `.ta-row` for centered content; button variants share geometry, and field size classes preserve the field radius.

```html
<div class="ta-control-row">
  <button class="ta-btn ta-btn--sm">Apply</button>
  <button class="ta-btn ta-btn--secondary ta-btn--sm">Reset</button>
  <label class="ta-field">
    <span class="ta-label">Appearance</span>
    <select class="ta-select ta-select--sm">
      <option>Light</option>
      <option>Dark</option>
    </select>
  </label>
</div>
```

### Kit header actions

Use the native header action button for compact icon actions.
Add `data-ta-toolbar` for the shared 28px toolbar surface.
The kit provides the 24px default surface, a 44px coarse pointer target and the same hover, press, open and focus tokens as the app.

```html
<button type="button" class="ta-btn ta-btn--header-action" aria-label="Copy table" data-ta-tip="Copy table">
  <span class="ta-header-action-surface">
    <svg class="ta-icon" aria-hidden="true"><use href="#ta-icon-copy"></use></svg>
  </span>
</button>
```

The local sprite includes Lucide Copy, Download and Maximize.
For icons outside the sprite, use the original [Lucide](https://lucide.dev/icons/) SVG locally with its ISC attribution and the `ta-icon` class.
The class applies the kit's icon size, current color, rounded caps and joins, and a 2-unit stroke that can be set with `--ta-icon-stroke-width`.

### Kit native form controls

Checkboxes inside a kit root use the app's 16px surface, 4px corners, check and mixed glyphs.
Wrap each checkbox in `.ta-choice` so its label supplies the coarse target; `data-ta-mixed` initializes native `indeterminate` once.
All native ranges in an opted-in root use the app's 6px track and 12px thumb with native min/max/step/value, labels and disabled state.
`TriuneArtifact.init(root)` updates range fill on input, change and reset; call `TriuneArtifact.refresh(root)` after silent programmatic writes.
Native `<progress>` uses the app's 4px rounded track; `.ta-progress--usage` selects the flat 3px usage track.
Omit progress value when the amount is unknown.
The adapters keep native keyboard, form and input/change behavior and support forced-colors.

```html
<main class="ta-root" data-ta-init>
  <label class="ta-choice"><input type="checkbox" name="include" data-ta-mixed>Include results</label>
  <label class="ta-field"><span class="ta-label">Amount</span><input type="range" name="amount" min="0" max="100" value="40"></label>
  <progress class="ta-progress--usage" aria-label="Usage" value="40" max="100"></progress>
</main>
```

Source checks: `web/src/artifacts/kit/formControls.test.ts` and `test_kit_native_checkbox_range_and_progress` in the source browser boundary.

### Integration7 Mermaid loading candidate

Adjacent Mermaid previews defer their engine until first diagram rendering in the [integration7 delivery](../docs/custom-fork.md#integration7-delivery).
Highlighting themes and WASM retain dynamic imports while Shiki core/engines stay grouped; `shikiManualChunk.test.ts` guards that boundary.
HTML artifact isolation, kit injection and document restoration retain their existing owners.
Checks: `web/src/components/ai-elements/mermaidTheme.test.tsx`, `web/src/components/ai-elements/mermaidPresentation.test.ts`, `web/src/components/ai-elements/MermaidError.test.tsx` and `web/src/shell/MermaidPreview.theme.test.tsx`.
Built-SPA entry points and failed-chunk recovery: `tests/browser_ui/files/test_mermaid_lazy_loading.py`.

- Cold-load an empty page, then open the first diagram: engine loading moves to first use; measure the combined SPA before claiming initial-load savings.
- Open diagrams from chat, reasoning, File Preview and TipTap on desktop and phone in light and dark themes.
  Compare Copy Code and MMD against the original text, including whitespace.
  Check SVG and PNG against the visible diagram, then expand it and verify its fonts and appearance.
- Block the engine chunk: expect the existing error card and preserved source; restore the asset and reload to verify recovery.

The standalone source probe postpones engine requests while increasing first-use cost; it does not establish full-SPA or production-network savings.
Same-document retry after a failed module import remains unproven; a stale removed chunk can require a new document/build.

## Gotchas

- Ordinary `html` fences remain code; only an explicit artifact fence requests execution.
- Arbitrary server paths and URLs do not substitute for authorized file identities.
- Uploaded bytes survive source deletion. The file viewer downloads the original bytes.
- Fresh installs serve kit assets under `artifacts/kit/1.0.0/` beneath the app base path; CDNs are unnecessary.
- Inline scripts/styles and data/blob media are available; external scripts, fetch, images and frame navigation are blocked.
- There is no privileged host API.
- `window.TriuneArtifactState.set(value)` saves bounded JSON; `.get()` restores it on initialization.
- Password/file inputs are excluded from automatic restoration; arbitrary heap state requires explicit serialization.
- Browser phone emulation does not establish physical mobile-wrapper behavior.
