// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactFrame } from "./ArtifactFrame";
import { UploadedArtifact } from "./UploadedArtifact";
import VegaLiteFigure from "./VegaLiteFigure";
import { renderInlineFigure } from "./inlineFigure";
import { renderInlineSvg } from "./inlineSvg";
import { TooltipProvider } from "@/components/ui/tooltip";
import userEvent from "@testing-library/user-event";
import { copyText } from "@/lib/clipboard";
import { downloadBlob } from "@/lib/explorerOperations";

const viewer = vi.hoisted(() => ({ id: "artifact-viewer-a" }));
vi.mock("@/hooks/useViewerId", () => ({ useViewerId: () => viewer.id }));
vi.mock("@/lib/explorerOperations", () => ({ downloadBlob: vi.fn() }));
vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn(async () => {}) }));
const rawRender = render;
function renderFrame(ui: React.ReactNode) {
  return rawRender(<TooltipProvider delayDuration={0}>{ui}</TooltipProvider>);
}

function htmlProps(html: string) {
  return { html, original: { format: "html" as const, source: html } };
}

async function expectSource(language: string, source: string) {
  const selector = `[data-language="${language}"] [data-code-highlighted="true"] pre code > span`;
  await waitFor(() => {
    const lines = Array.from(document.querySelectorAll(selector), (line) =>
      line.textContent === "\n" ? "" : line.textContent,
    );
    expect(lines).toEqual(source.split(/\r?\n/));
  });
  await userEvent.setup().click(screen.getByRole("button", { name: "Copy source" }));
  expect(copyText).toHaveBeenCalledWith(source);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  delete document.documentElement.dataset.listDensity;
  localStorage.clear();
  viewer.id = "artifact-viewer-a";
});

it("keeps the kit, appearance and saved state out of the original upload", async () => {
  document.documentElement.dataset.listDensity = "comfortable";
  const html = '<main data-triune-kit="1"><button>Local tool</button></main>\r\n';
  const bytes = new TextEncoder().encode("\uFEFF" + html);
  const name = "My original.htm";
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ name }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { "Content-Type": "text/html" } })),
  );
  renderFrame(
    <QueryClientProvider client={new QueryClient()}>
      <UploadedArtifact sessionId="source-chat" reference={{ file_id: "upload", title: "Tool" }} />
    </QueryClientProvider>,
  );
  const frame = (await screen.findByTitle("Tool")) as HTMLIFrameElement;
  expect(frame.srcdoc).toContain("data-triune-kit-embedded");
  expect(frame.srcdoc).toContain("comfortable");
  const channel = JSON.parse(frame.srcdoc.match(/const channel = (".*?");/)![1]);
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        data: { type: "triune-artifact:state", channel, value: { portable: "saved-value" } },
      }),
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Download artifact" }));
  const [blob, filename] = vi.mocked(downloadBlob).mock.calls.at(-1)!;
  expect(filename).toBe(name);
  expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual(Array.from(bytes));
  fireEvent.click(screen.getByRole("button", { name: "Source" }));
  await expectSource("html", html);
});

it.each([
  {
    format: "triune-svg",
    source: '  <svg viewBox="0 0 2 2"><title>α</title></svg> \r\n',
    filename: "Figure.svg",
    language: "xml",
  },
  {
    format: "triune-figure",
    source: '\n { "v":1, "kind":"rows", "title":"Test", "rows":[{"label":"x","value":2}] }\n\n',
    filename: "Figure.json",
    language: "json",
  },
  {
    format: "vega-lite",
    source: '\t{ "mark": "bar", "title": "<Chart>" }\r\n',
    filename: "Chart.vl.json",
    language: "json",
  },
] as const)("preserves $format", async ({ format, source, filename, language }) => {
  renderFrame(
    format === "vega-lite" ? (
      <VegaLiteFigure source={source} identity={format}>
        Invalid chart
      </VegaLiteFigure>
    ) : (
      <ArtifactFrame
        inline
        structuredFigure
        title="Figure"
        identity={format}
        html={(format === "triune-svg" ? renderInlineSvg(source) : renderInlineFigure(source))!}
        original={{ source, format }}
      />
    ),
  );
  const frame = await screen.findByTitle(format === "vega-lite" ? "Chart" : "Figure");
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "More" }));
  await user.click(screen.getByRole("menuitem", { name: "Show source" }));
  expect(frame).not.toBeVisible();
  await expectSource(language, source);
  await user.click(screen.getByRole("button", { name: "Download artifact" }));
  await user.click(screen.getByRole("button", { name: "More" }));
  await user.click(screen.getByRole("menuitem", { name: "Download artifact" }));
  expect(downloadBlob).toHaveBeenCalledTimes(2);
  const downloads = vi.mocked(downloadBlob).mock.calls;
  expect(downloads.map(([, name]) => name)).toEqual([filename, filename]);
  expect(await Promise.all(downloads.map(([blob]) => blob.text()))).toEqual([source, source]);
});

it("leaves all commands to the file viewer when the toolbar is hidden", async () => {
  renderFrame(<ArtifactFrame hideToolbar html="<main>File</main>" identity="file" title="File" />);
  expect(await screen.findByTitle("File")).toHaveAttribute("sandbox", "allow-scripts");
  expect(screen.queryByRole("button")).toBeNull();
});

it("binds state and size messages to the actual frame/channel and restores state only for its viewer and identity", async () => {
  const html = '<main class="ta-root"><input aria-label="Draft"></main>';
  const first = renderFrame(
    <ArtifactFrame {...htmlProps(html)} identity="source-chat:file-one" title="Stateful" />,
  );
  const frame = (await screen.findByTitle("Stateful")) as HTMLIFrameElement;
  const channel = JSON.parse(frame.srcdoc.match(/const channel = (".*?");/)![1]);
  function message(source: Window | null, data: unknown) {
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { source, data }));
    });
  }
  message(window, { type: "triune-artifact:resize", channel, height: 800 });
  message(frame.contentWindow, {
    type: "triune-artifact:resize",
    channel: "another-frame",
    height: 800,
  });
  message(frame.contentWindow, { type: "triune-artifact:resize", channel, height: 50000 });
  expect(frame.style.height).toBe("360px");
  message(frame.contentWindow, { type: "triune-artifact:resize", channel, height: 800 });
  expect(frame.style.height).toBe("800px");
  message(frame.contentWindow, { type: "triune-artifact:resize", channel, height: 80 });
  expect(frame.style.height).toBe("80px");
  message(frame.contentWindow, {
    type: "triune-artifact:state",
    channel,
    value: { counter: "private-counter-seven" },
  });
  await waitFor(() =>
    expect(
      Object.keys(localStorage).some((key) => key.startsWith("omnigent:artifact-state:1:")),
    ).toBe(true),
  );
  const documentBefore = frame.srcdoc;
  fireEvent.click(screen.getByRole("button", { name: "Source" }));
  fireEvent.click(screen.getByRole("button", { name: "Source" }));
  expect(screen.getByTitle("Stateful")).toBe(frame);
  expect(frame.srcdoc).toBe(documentBefore);
  first.unmount();
  const second = renderFrame(
    <ArtifactFrame {...htmlProps(html)} identity="source-chat:file-one" title="Restored" />,
  );
  const restored = (await screen.findByTitle("Restored")) as HTMLIFrameElement;
  expect(restored.srcdoc).toContain("private-counter-seven");
  second.unmount();
  viewer.id = "artifact-viewer-b";
  renderFrame(
    <ArtifactFrame {...htmlProps(html)} identity="source-chat:file-one" title="Other viewer" />,
  );
  const other = (await screen.findByTitle("Other viewer")) as HTMLIFrameElement;
  expect(other.srcdoc).not.toContain("private-counter-seven");
});

it("shows escaped HTML through the shared highlighter and copies complete source with remembered wrapping", async () => {
  const html =
    '<!doctype html>\n<script>window.sourceMustNotRun=true</script>\n<p title="&amp;">&lt;literal&gt;</p>';
  renderFrame(<ArtifactFrame {...htmlProps(html)} identity="source:test" title="Source test" />);
  await screen.findByTitle("Source test");
  fireEvent.click(screen.getByRole("button", { name: "Source" }));
  expect(document.querySelector("script")).toBeNull();
  await expectSource("html", html);
  const wrap = screen.getByRole("button", { name: "Toggle word wrap" });
  expect(wrap).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(wrap);
  expect(wrap).toHaveAttribute("aria-pressed", "false");
  expect(localStorage.getItem("omnigent:wrap:chat")).toBe("false");
});

it("routes Open in tab through its consumer and uses the same opaque sandbox in a separate window", async () => {
  const onOpenTab = vi.fn();
  const document = window.document.implementation.createHTMLDocument("");
  const popup = { document, opener: window };
  const open = vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
  renderFrame(
    <ArtifactFrame
      {...htmlProps('<main class="ta-root">Local</main>')}
      identity="open:test"
      title="Open test"
      onOpenTab={onOpenTab}
    />,
  );
  await screen.findByTitle("Open test");
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "More" }));
  await user.click(screen.getByRole("menuitem", { name: "Open in tab" }));
  expect(onOpenTab).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "More" }));
  await user.click(screen.getByRole("menuitem", { name: "Open in new window" }));
  expect(open).toHaveBeenCalledWith("about:blank", "_blank", expect.stringContaining("popup"));
  expect(popup.opener).toBeNull();
  const frame = document.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(frame.srcdoc).toContain("data-triune-kit-embedded");
  open.mockRestore();
});

it("caps inline documents to their dock view and expands through the existing route while retaining the iframe", async () => {
  const onOpenTab = vi.fn();
  const geometry = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue({ top: 0, bottom: 400 } as DOMRect);
  try {
    renderFrame(
      <div data-workbench-view="chat">
        <ArtifactFrame
          inline
          {...htmlProps("<main>Retained</main>")}
          identity="inline:test"
          title="Inline"
          onOpenTab={onOpenTab}
        />
      </div>,
    );
    const frame = (await screen.findByTitle("Inline")) as HTMLIFrameElement;
    const document = frame.srcdoc;
    const container = frame.closest<HTMLElement>("[data-triune-artifact]")!;
    expect(container.style.maxHeight).toContain("240px");
    const scroller = screen.getByRole("region", { name: "Inline preview" });
    const channel = JSON.parse(frame.srcdoc.match(/const channel = (".*?");/)![1]);
    act(() =>
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frame.contentWindow,
          data: { type: "triune-artifact:resize", channel, height: 4096 },
        }),
      ),
    );
    expect(parseFloat(frame.style.height)).toBeLessThanOrEqual(240);
    expect(scroller).toHaveClass("overflow-hidden");
    fireEvent.click(screen.getByRole("button", { name: "Expand artifact" }));
    expect(onOpenTab).toHaveBeenCalledOnce();
    expect(screen.getByTitle("Inline")).toBe(frame);
    expect(frame.srcdoc).toBe(document);
  } finally {
    geometry.mockRestore();
  }
});

it("lets structured figures flow up to one view height while keeping tall figures bounded", async () => {
  const geometry = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue({ top: 0, bottom: 400 } as DOMRect);
  try {
    renderFrame(
      <div data-workbench-view="chat">
        <ArtifactFrame
          inline
          structuredFigure
          html="<main>Graph</main>"
          original={{ format: "triune-figure", source: "{}" }}
          identity="figure:cap"
          title="Figure"
        />
      </div>,
    );
    const frame = (await screen.findByTitle("Figure")) as HTMLIFrameElement;
    const container = frame.closest<HTMLElement>("[data-triune-artifact]")!;
    const channel = JSON.parse(frame.srcdoc.match(/const channel = (".*?");/)![1]);
    const resize = (height: number) =>
      act(() =>
        window.dispatchEvent(
          new MessageEvent("message", {
            source: frame.contentWindow,
            data: { type: "triune-artifact:resize", channel, height },
          }),
        ),
      );
    expect(container.style.maxHeight).toContain("400px");
    resize(320);
    expect(parseFloat(frame.style.height)).toBe(320);
    resize(4096);
    expect(parseFloat(frame.style.height)).toBeLessThanOrEqual(400);
  } finally {
    geometry.mockRestore();
  }
});
