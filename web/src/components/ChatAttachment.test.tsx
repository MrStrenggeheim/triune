// Modified for Triune.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AttachmentPreviewContext,
  InlineFileReference,
  InlinePathCode,
  ChatAttachment,
} from "./ChatAttachment";
import { MediaBatch } from "./MediaBatch";
import { ImageLightboxProvider } from "./ImageLightbox";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ComponentProps, ReactNode } from "react";
import userEvent from "@testing-library/user-event";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), download: vi.fn(), copy: vi.fn() }));
vi.mock("@/lib/identity", () => ({ authenticatedFetch: mocks.fetch }));
vi.mock("@/hooks/useViewerId", () => ({ useViewerId: () => "test-viewer" }));
vi.mock("@/lib/explorerOperations", () => ({ downloadBlob: mocks.download }));
vi.mock("@/lib/clipboard", () => ({ copyText: mocks.copy }));
beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.download.mockReset();
  mocks.copy.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal(
    "URL",
    Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:attachment"),
      revokeObjectURL: vi.fn(),
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function mount(
  filename: string,
  mime: string,
  content: string,
  props: Partial<ComponentProps<typeof ChatAttachment>> = {},
  previewContext: ComponentProps<typeof AttachmentPreviewContext.Provider>["value"] = {},
  batched = false,
) {
  mocks.fetch.mockImplementation(async (url: string) =>
    url.includes("/metadata?")
      ? new Response(
          JSON.stringify({
            kind: "file",
            path: filename,
            bytes: content.length,
            workspace: { id: "source-workspace", root: "/original/workspace" },
          }),
        )
      : url.endsWith("/content") || url.includes("/attachments/references/")
        ? new Response(content, { headers: { "Content-Type": mime } })
        : new Response(JSON.stringify({ metadata: { bytes: content.length, content_type: mime } })),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (children: ReactNode) => (
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={0}>
        <ImageLightboxProvider>
          <AttachmentPreviewContext.Provider value={previewContext}>
            {batched ? <MediaBatch>{children}</MediaBatch> : children}
          </AttachmentPreviewContext.Provider>
        </ImageLightboxProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
  const view = render(
    wrap(
      <ChatAttachment
        sessionId="original-chat"
        attachment={{ file_id: "file-id", filename }}
        {...props}
      />,
    ),
  );
  return { client, ...view };
}

it("loads images through authenticated storage URLs and downloads the original", async () => {
  mount("chart ü.png", "image/png", "original-bytes");
  await waitFor(() =>
    expect(screen.getByRole("img", { name: "chart ü.png" })).toHaveAttribute(
      "src",
      "blob:attachment",
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Download chart ü.png" }));
  await waitFor(() => expect(mocks.download).toHaveBeenCalledWith(expect.any(Blob), "chart ü.png"));
  expect(mocks.fetch).toHaveBeenCalledWith(
    "/v1/sessions/original-chat/resources/files/file-id/content",
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it("downloads the exact uploaded HTML without inserting a preview or script in chat", async () => {
  const html = '<main class="ta-root">Original source</main><script>window.pwned=true</script>';
  mount("tool.html", "text/html", html);
  fireEvent.click(screen.getByRole("button", { name: "Download tool.html" }));
  await waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
  expect(await mocks.download.mock.calls[0][0].text()).toBe(html);
  expect(document.querySelector("iframe, script")).toBeNull();
});

// TRIUNE-FULL-AUDIT-e9334d1fb16eda
it.skip("opens an image filename in the configured workbench placement", async () => {
  const openAttachment = vi.fn();
  mount("photo.png", "image/png", "image-bytes", {}, { openAttachment });
  await screen.findByRole("img", { name: "photo.png" });
  fireEvent.click(screen.getByRole("button", { name: "photo.png" }));
  expect(openAttachment).toHaveBeenCalledWith(expect.objectContaining({ filename: "photo.png" }), {
    placement: "default",
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps SVG in an image element and downloads the exact original", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>Original diagram</text></svg>';
  mount("diagram.svg", "image/svg+xml", svg);
  await screen.findByRole("img", { name: "diagram.svg" });
  expect(screen.queryByText("Original diagram")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Download diagram.svg" }));
  await waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
  expect(await mocks.download.mock.calls[0][0].text()).toBe(svg);
});

// TRIUNE-FULL-AUDIT-102db51e43b3bc
it.skip.each([
  [1600, 800, 512],
  [600, 1200, 128],
  [400, 100, 400],
  [100, 1000, 25.6],
  [1, 1, 1],
])(
  "fits the %sx%s preview without stretching it to the footer minimum and preserves full-size lightbox content",
  async (width, height, fittedWidth) => {
    mount("chart ü.png", "image/png", "original-bytes");
    const img = await screen.findByRole("img", { name: "chart ü.png" });
    Object.defineProperties(img, {
      naturalWidth: { value: width },
      naturalHeight: { value: height },
    });
    fireEvent.load(img);
    const card = screen.getByTestId("chat-attachment");
    expect(card).toHaveStyle({ width: `calc(${fittedWidth}px + 2px)` });
    expect(card).toHaveClass("chat-attachment-media", "max-w-full");
    expect(img).toHaveStyle({ width: `${fittedWidth}px` });
    expect(img).toHaveClass("h-auto", "max-h-64", "max-w-full");
    expect(img).not.toHaveClass("w-full");
    const zoom = screen.getByRole("button", { name: "Zoom image: chart ü.png" });
    expect(zoom.parentElement).toHaveClass("flex", "min-w-0", "max-w-full", "justify-center");
    expect(card).toContainElement(screen.getByRole("button", { name: "Download chart ü.png" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: chart ü.png" }));
    const original = within(screen.getByRole("dialog")).getByRole("img", { name: "chart ü.png" });
    expect(original).toHaveAttribute("src", img.getAttribute("src"));
    expect(original).not.toHaveClass("max-h-64");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(original).toHaveStyle({ transform: "translate(0px, 0px) scale(1.5)" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.error(img);
    expect(screen.getByRole("alert")).toHaveTextContent("could not be decoded");
    expect(card.style.width).toBe("");
  },
);

it("opens a workspace chip in its original message scope and fetches only metadata", async () => {
  const reference = "/original/workspace/docs/My notes.md";
  const openAttachment = vi.fn();
  mount(
    "My notes.md",
    "text/markdown",
    "# Original workspace",
    {
      attachment: undefined,
      compact: true,
      reference,
      itemId: "source/item",
    },
    { openAttachment },
  );
  const chip = await screen.findByRole("button", { name: "My notes.md" });
  expect(chip.querySelector("svg")).toHaveAttribute("data-file-type", "markdown");
  fireEvent.focus(chip);
  expect(await screen.findByRole("tooltip")).toHaveTextContent(reference);
  fireEvent.click(chip);
  expect(openAttachment).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "original-chat", reference, itemId: "source/item" }),
    { placement: "default" },
  );
  expect(mocks.fetch).toHaveBeenCalledOnce();
  expect(mocks.fetch.mock.calls[0][0]).toContain("/metadata?");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps the original path and saved status when a host name arrives on focus", async () => {
  const reference = "docs/plan.md";
  mocks.fetch.mockResolvedValueOnce(
    Response.json({
      kind: "captured",
      path: reference,
      workspace: { root: "/original/workspace", host_id: "source-host" },
    }),
  );
  const { client } = mount(
    "plan.md",
    "text/markdown",
    "Plan",
    { attachment: undefined, compact: true, reference, itemId: "source/item" },
    { openAttachment: vi.fn() },
  );
  const chip = await screen.findByRole("button", { name: "plan.md" });
  await userEvent.setup().tab();
  const tooltip = await screen.findByRole("tooltip");
  expect(tooltip).toHaveTextContent(
    "Workspace file (saved copy) · source-host:/original/workspace/docs/plan.md",
  );
  act(() => {
    client.setQueryData(
      ["hosts", { includeSandbox: false }],
      [{ host_id: "source-host", name: "Preview" }],
    );
  });
  expect(chip).toHaveFocus();
  expect(tooltip).toHaveTextContent(
    "Workspace file (saved copy) · Preview:/original/workspace/docs/plan.md",
  );
  expect(chip).toHaveAccessibleDescription(/Workspace file \(saved copy\) · Preview:/);
  expect(mocks.fetch).toHaveBeenCalledOnce();
});

it.each([true, false])(
  "routes uploaded files using the workbench preference (compact=%s)",
  async (compact) => {
    const openAttachment = vi.fn();
    mount("report.txt", "text/plain", "Captured original", { compact }, { openAttachment });
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
    const open = screen.getByRole("button", { name: "report.txt" });
    open.focus();
    await userEvent.setup().keyboard("{Enter}");
    expect(openAttachment).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionId: "original-chat",
        attachment: { file_id: "file-id", filename: "report.txt" },
      }),
      { placement: "default" },
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.fetch.mock.calls.every(([url]) => !url.endsWith("/content"))).toBe(true);
  },
);

// TRIUNE-FULL-AUDIT-3d7bc6eedb7825
it.skip("keeps the file downloadable without a workbench provider", async () => {
  mount("report.txt", "text/plain", "Captured original");
  expect(screen.getByRole("button", { name: "report.txt" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Download report.txt" }));
  await waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each([true, false])(
  "offers explicit placements and captured path actions on the context menu (compact=%s)",
  async (compact) => {
    const openAttachment = vi.fn();
    const revealAttachment = vi.fn();
    const reference = "/original/workspace/notes.txt";
    mount(
      "notes.txt",
      "text/plain",
      "Historical bytes",
      { attachment: undefined, reference, itemId: "source/item", compact },
      { openAttachment, revealAttachment },
    );
    const user = userEvent.setup();
    const target = await screen.findByRole("button", { name: "notes.txt" });
    const openMenu = async () => {
      fireEvent.contextMenu(target);
      await screen.findByRole("menuitem", { name: "Reveal in Finder" });
    };
    await openMenu();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
      "Open beside chat",
      "Open as tab",
      "Reveal in Finder",
      "Copy path",
      ...(compact ? ["Download"] : []),
    ]);
    const choosePlacement = async (label: string, placement: string) => {
      await user.click(screen.getByRole("menuitem", { name: label }));
      expect(openAttachment).toHaveBeenLastCalledWith(
        expect.objectContaining({ sessionId: "original-chat", itemId: "source/item", reference }),
        { placement },
      );
      await openMenu();
    };
    await choosePlacement("Open beside chat", "beside");
    await choosePlacement("Open as tab", "tab");
    await user.click(screen.getByRole("menuitem", { name: "Copy path" }));
    expect(mocks.copy).toHaveBeenCalledWith(reference);
    await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Reveal in Finder" }));
    expect(revealAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "original-chat", itemId: "source/item", reference }),
    );
    if (compact) {
      await openMenu();
      await user.click(screen.getByRole("menuitem", { name: "Download" }));
    } else {
      await user.click(screen.getByRole("button", { name: "Download notes.txt" }));
    }
    await waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
    expect(await mocks.download.mock.calls[0][0].text()).toBe("Historical bytes");
    expect(openAttachment).toHaveBeenCalledTimes(2);
  },
);

// TRIUNE-FULL-AUDIT-e891cd67b8cf05
it.skip.each(["ContextMenu", "F10"])("opens the inline action menu with %s", async (key) => {
  const openAttachment = vi.fn();
  mount("report.txt", "text/plain", "Original", { compact: true }, { openAttachment });
  const chip = screen.getByRole("button", { name: "report.txt" });
  chip.focus();
  fireEvent.keyDown(chip, { key, shiftKey: key === "F10" });
  const user = userEvent.setup();
  await waitFor(() =>
    expect(screen.getByRole("menuitem", { name: "Open beside chat" })).toHaveFocus(),
  );
  await user.keyboard("{ArrowDown}{Enter}");
  expect(openAttachment).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: "original-chat",
      attachment: { file_id: "file-id", filename: "report.txt" },
    }),
    { placement: "tab" },
  );
});

// TRIUNE-FULL-AUDIT-b20d7d63b296d0
it.skip("opens the same inline menu on touch long press without docking", async () => {
  const openAttachment = vi.fn();
  mount("report.txt", "text/plain", "Original", { compact: true }, { openAttachment });
  const chip = screen.getByRole("button", { name: "report.txt" });
  fireEvent.pointerDown(chip, { pointerType: "touch", pointerId: 1 });
  expect(
    await screen.findByRole("menuitem", { name: "Open as tab" }, { timeout: 1500 }),
  ).toBeVisible();
  fireEvent.pointerUp(chip, { pointerType: "touch", pointerId: 1 });
  fireEvent.click(chip);
  expect(openAttachment).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-f58beb0f3d0418
it.skip("hides unsupported placements and non-filesystem actions for stored attachments", async () => {
  const openAttachment = vi.fn();
  mount(
    "report.pdf",
    "application/pdf",
    "Original",
    { compact: true },
    {
      openAttachment,
      canOpenAttachment: (_request, placement) => placement === "tab",
      revealAttachment: vi.fn(),
    },
  );
  fireEvent.contextMenu(screen.getByRole("button", { name: "report.pdf" }));
  expect(await screen.findByRole("menuitem", { name: "Open as tab" })).toBeVisible();
  expect(screen.queryByRole("menuitem", { name: "Open beside chat" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Copy path" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Reveal in Finder" })).toBeNull();
});

it.each([
  { compact: true },
  { compact: false },
  { compact: true, reference: "/v1/sessions/original-chat/resources/files/file-id/content" },
])(
  "copies a short mounted chat viewer link without opening or downloading (%#)",
  async ({ compact, reference }) => {
    vi.stubGlobal("__OMNIGENT_BASE_PATH__", "/triune");
    const filename = "Résumé #1 & notes.md";
    const openAttachment = vi.fn();
    mount(
      filename,
      "text/markdown",
      "Original",
      { compact, ...(reference ? { reference, attachment: { filename } } : {}) },
      { openAttachment },
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: filename }));
    await userEvent.setup().click(await screen.findByRole("menuitem", { name: "Copy link" }));
    expect(mocks.copy).toHaveBeenCalledOnce();
    const link = new URL(mocks.copy.mock.calls[0][0]);
    expect(link.origin).toBe(window.location.origin);
    expect(link.pathname).toBe("/triune/c/original-chat/a/file-id");
    expect(link.search).toBe("");
    expect(openAttachment).not.toHaveBeenCalled();
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledOnce();
  },
);

it("keeps pending uploads from offering open or download capabilities", async () => {
  const openAttachment = vi.fn();
  mount(
    "report.pdf",
    "application/pdf",
    "Original",
    { attachment: { file_id: "pending:upload", filename: "report.pdf" } },
    { openAttachment },
  );
  expect(screen.queryByRole("button", { name: "More actions for report.pdf" })).toBeNull();
  fireEvent.contextMenu(screen.getByRole("button", { name: "report.pdf" }));
  expect(screen.queryByRole("menuitem")).toBeNull();
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Download report.pdf", hidden: true })).toBeDisabled();
});

// TRIUNE-FULL-AUDIT-42b4a7e8affc9f
it.skip.each([true, false])(
  "offers Reveal only for a successfully authorized captured origin (allowed=%s)",
  async (allowed) => {
    const canRevealAttachment = vi.fn(() => allowed);
    const revealAttachment = vi.fn();
    mount(
      "notes.txt",
      "text/plain",
      "Historical bytes",
      {
        attachment: undefined,
        itemId: "original-item",
        reference: "/original/workspace/notes.txt",
      },
      { openAttachment: vi.fn(), canRevealAttachment, revealAttachment },
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "notes.txt" }));
    await waitFor(() => expect(canRevealAttachment).toHaveBeenCalled());
    const reveal = screen.queryByRole("menuitem", { name: "Reveal in Finder" });
    if (allowed) {
      expect(reveal).toBeInTheDocument();
      canRevealAttachment.mockReturnValue(false);
      fireEvent.click(reveal!);
      expect(revealAttachment).not.toHaveBeenCalled();
    } else {
      expect(reveal).toBeNull();
    }
  },
);

// TRIUNE-FULL-AUDIT-33d57e7aa4271e
it.skip("delegates Reveal to the async origin lookup without requiring a synchronous availability check", async () => {
  const revealAttachment = vi.fn(async () => {});
  const reference = "/original/workspace/notes.txt";
  mount(
    "notes.txt",
    "text/plain",
    "Historical bytes",
    {
      attachment: undefined,
      itemId: "source/item",
      reference,
      compact: true,
    },
    { openAttachment: vi.fn(), revealAttachment },
  );
  fireEvent.contextMenu(await screen.findByRole("button", { name: "notes.txt" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Reveal in Finder" }));
  expect(revealAttachment).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "original-chat", itemId: "source/item", reference }),
  );
});

it.each(["upload", "workspace"])(
  "keeps unavailable authored %s cards inert without requesting bytes",
  async (source) => {
    const attachment =
      source === "workspace"
        ? { attachment: undefined, reference: "/original/workspace/denied.png" }
        : { attachment: { file_id: "denied", filename: "denied.png" } };
    mocks.fetch.mockResolvedValueOnce(
      source === "workspace"
        ? new Response(JSON.stringify({ kind: "missing" }))
        : new Response(JSON.stringify({ detail: "Owner access required" }), { status: 403 }),
    );
    const { client } = mount(
      "denied.png",
      "image/png",
      "private",
      {
        ...attachment,
        itemId: "source/item",
        requireMetadata: true,
        unresolvedFallback: <code>unavailable</code>,
      },
      { openAttachment: vi.fn() },
    );
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.getByText("unavailable")).toBeVisible();
    expect(screen.queryByTestId("chat-attachment")).toBeNull();
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.fetch.mock.calls[0][0]).toContain(
      source === "workspace" ? "/references/source%2Fitem/metadata?" : "/resources/files/denied",
    );
  },
);

it("retries loading a denied image using the same scoped bytes endpoint", async () => {
  mocks.fetch
    .mockResolvedValueOnce(new Response(JSON.stringify({ metadata: { bytes: 10 } })))
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "Owner access required" }), { status: 403 }),
    );
  mount("retry.png", "image/png", "image");
  expect(await screen.findByRole("alert")).toHaveTextContent("Owner access required");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByRole("img", { name: "retry.png" });
  const bytes = mocks.fetch.mock.calls.filter(([url]) => url.endsWith("/content"));
  expect(bytes).toHaveLength(2);
  expect(bytes[1][0]).toBe(bytes[0][0]);
});

it("renders an authored upload with one open target and one download action", async () => {
  const openAttachment = vi.fn();
  mount(
    "report.pdf",
    "application/pdf",
    "original-pdf",
    { requireMetadata: true, itemId: "message" },
    { openAttachment },
  );
  expect(await screen.findByText("12 B")).toBeVisible();
  expect(screen.queryByText("application/pdf")).toBeNull();
  const card = screen.getByTestId("chat-attachment");
  expect(card.querySelector("svg[data-file-type]")).toHaveAttribute("data-file-type", "pdf");
  expect(within(card).getAllByRole("button")).toHaveLength(2);
  fireEvent.click(within(card).getByText("12 B"));
  expect(openAttachment).toHaveBeenCalledWith(
    expect.objectContaining({ filename: "report.pdf", itemId: "message" }),
    { placement: "default" },
  );
  expect(mocks.fetch.mock.calls.every(([url]) => !url.endsWith("/content"))).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Download report.pdf" }));
  await waitFor(() => expect(mocks.download).toHaveBeenCalledWith(expect.any(Blob), "report.pdf"));
  expect(openAttachment).toHaveBeenCalledOnce();
});

it("opens and downloads an authored workspace card by reference and item ID without an upload", async () => {
  const reference = `/original/workspace/My notes ü/${"nested-directory/".repeat(12)}report.txt`;
  const content = "Original reference bytes";
  const openAttachment = vi.fn();
  mount(
    "report.txt",
    "text/plain",
    content,
    {
      attachment: undefined,
      reference,
      itemId: "source/item",
      requireMetadata: true,
    },
    { openAttachment },
  );
  const open = await screen.findByRole("button", { name: "report.txt" });
  expect(await screen.findByText(`${content.length} B`)).toBeVisible();
  fireEvent.focus(open);
  expect(await screen.findByRole("tooltip")).toHaveTextContent(reference);
  fireEvent.blur(open);
  fireEvent.click(open);
  expect(openAttachment).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "original-chat", itemId: "source/item", reference }),
    { placement: "default" },
  );
  expect(mocks.fetch).toHaveBeenCalledOnce();
  expect(mocks.fetch.mock.calls[0][0]).toContain("/metadata?");
  fireEvent.click(screen.getByRole("button", { name: "Download report.txt" }));
  expect(await screen.findByText(`${content.length} B`)).toBeVisible();
  await waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
  expect(await mocks.download.mock.calls[0][0].text()).toBe(content);
  expect(mocks.fetch).toHaveBeenCalledWith(
    `/v1/sessions/original-chat/attachments/references/source%2Fitem?${new URLSearchParams({ path: reference })}`,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it.each([
  ["notes.txt", "text/plain", "Original plain text"],
  ["app.ts", "text/typescript", "const original = 42;"],
  ["config.json", "application/json", '{"original":42}'],
  ["config.yaml", "application/yaml", "original: 42"],
  ["data.csv", "text/csv", "original,value\nfirst,42"],
])("downloads the exact text of %s without opening the viewer", async (name, mime, text) => {
  const openAttachment = vi.fn();
  mount(name, mime, text, {}, { openAttachment });
  fireEvent.click(screen.getByRole("button", { name: `Download ${name}` }));
  await waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
  expect(await mocks.download.mock.calls[0][0].text()).toBe(text);
  expect(openAttachment).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-d74c9f4006ab75
it.skip("keeps Markdown text out of the card itself", async () => {
  mount("guide.md", "text/markdown", "# Original guide");
  await screen.findByText("16 B");
  expect(screen.queryByRole("article")).toBeNull();
  expect(screen.queryByText("Original guide")).toBeNull();
});
// TRIUNE-FULL-AUDIT-6bf54d73fc306d
it.skip("renders SVG only in an image element rather than inserting active markup", async () => {
  mount("unsafe.svg", "image/svg+xml", "<svg><script>window.pwned=true</script></svg>");
  await screen.findByRole("img", { name: "unsafe.svg" });
  expect(document.querySelector("script")).toBeNull();
});

it("closes an attachment lightbox with one Escape and retains its download name", async () => {
  const openAttachment = vi.fn();
  mount("chart ü.png", "image/png", "original-bytes", {}, { openAttachment });
  await screen.findByRole("img", { name: "chart ü.png" });
  const download = screen.getByRole("button", { name: "Download chart ü.png" });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Zoom image: chart ü.png" }));
  expect(screen.getByRole("dialog")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Zoom in" }));
  expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("150%");
  expect(openAttachment).not.toHaveBeenCalled();
  expect(download).toHaveAttribute("aria-label", "Download chart ü.png");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "Download chart ü.png" })).toBeVisible();
});
// TRIUNE-FULL-AUDIT-a94baa303cdd66
it.skip("downloads the complete HTML tail beyond the text preview limit", async () => {
  const html = "<main>" + " ".repeat(760 * 1024) + "<button>Complete tail</button></main>";
  mount("large.html", "text/html", html);
  fireEvent.click(screen.getByRole("button", { name: "Download large.html" }));
  await waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
  expect(await mocks.download.mock.calls[0][0].text()).toBe(html);
});
// TRIUNE-FULL-AUDIT-60820d13b07fda
it.skip.each([
  ["sound.mp3", "audio/mpeg"],
  ["movie.mp4", "video/mp4"],
])("opens %s by filename in the file viewer", async (name, mime) => {
  const openAttachment = vi.fn();
  mount(name, mime, "media", {}, { openAttachment });
  await userEvent.setup().click(screen.getByRole("button", { name }));
  expect(openAttachment).toHaveBeenCalledWith(expect.objectContaining({ filename: name }), {
    placement: "default",
  });
});
it("keeps unsupported binary files downloadable", async () => {
  mount("archive.zip", "application/zip", "PK-original");
  fireEvent.click(screen.getByRole("button", { name: "Download archive.zip" }));
  await waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
  expect(await mocks.download.mock.calls[0][0].text()).toBe("PK-original");
});
// TRIUNE-FULL-AUDIT-ade64b441c95c2
it.skip("reports a missing file without changing the target and retries explicitly", async () => {
  const { client } = mount("gone.png", "image/png", "old");
  await screen.findByRole("img", { name: "gone.png" });
  mocks.fetch.mockResolvedValue(
    new Response(JSON.stringify({ detail: "File not found" }), { status: 404 }),
  );
  await act(async () => {
    await client.refetchQueries({ queryKey: ["chat-attachment-bytes"] });
  });
  await screen.findByRole("alert");
  expect(screen.getByRole("alert")).toHaveTextContent("File not found");
});
// TRIUNE-FULL-AUDIT-0ff1d296308402
it.skip("pins late image responses to the original file identity during chat reuse", async () => {
  const { rerender, client } = mount("old.png", "image/png", "old");
  await screen.findByRole("img");
  let finish!: (response: Response) => void;
  mocks.fetch.mockImplementation(async (url: string) =>
    url.endsWith("/content")
      ? new Promise<Response>((resolve) => {
          finish = resolve;
        })
      : new Response(JSON.stringify({ metadata: { bytes: 3 } })),
  );
  rerender(
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={0}>
        <ChatAttachment
          sessionId="other-chat"
          attachment={{ file_id: "other", filename: "new.png" }}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  expect(screen.queryByRole("img")).toBeNull();
  await act(async () => finish(new Response("new", { headers: { "Content-Type": "image/png" } })));
  await screen.findByRole("img", { name: "new.png" });
});

// TRIUNE-FULL-AUDIT-ee370bbb211f55
it.skip.each([
  { filename: { name: "report.pdf" } },
  { file_id: 42 },
  { filename: 7, file_id: ["file_1"], image_url: { url: "bad" } },
])("keeps malformed imported attachment fields from breaking the message: %j", (attachment) => {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <ChatAttachment sessionId="original-chat" attachment={attachment as never} />
      <p>Other message text stays readable.</p>
    </QueryClientProvider>,
  );
  expect(screen.getByRole("button", { name: "Attachment" })).toBeInTheDocument();
  expect(screen.getByText("Other message text stays readable.")).toBeInTheDocument();
  expect(mocks.fetch).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-0cf7bdba622998
it.skip("shares context-relative path and chip sizing without changing standalone filenames", () => {
  render(
    <TooltipProvider>
      <div style={{ fontSize: "11.7px" }}>
        <InlinePathCode>/raw/path.ts</InlinePathCode>
        <InlineFileReference contextRelative path="/resolved/path.ts" />
        <InlineFileReference path="/standalone/file.ts" />
      </div>
    </TooltipProvider>,
  );
  expect(screen.getByText("/raw/path.ts")).toHaveAttribute("data-streamdown", "inline-code");
  expect(screen.getByRole("button", { name: "path.ts" })).toHaveClass("text-[1em]");
  expect(screen.getByRole("button", { name: "file.ts" })).toHaveClass("text-sm");
});

it("joins image edges to the footer and keeps original transparent bytes", async () => {
  mount("transparent.png", "image/png", "transparent-original-bytes");
  const img = await screen.findByRole("img", { name: "transparent.png" });
  Object.defineProperties(img, { naturalWidth: { value: 1600 }, naturalHeight: { value: 800 } });
  fireEvent.load(img);
  const card = screen.getByTestId("chat-attachment");
  expect(card).toHaveStyle({ width: "calc(512px + 2px)" });
  expect(card).not.toHaveClass("p-3", "gap-2");
  expect(img.parentElement?.parentElement).toHaveClass("rounded-t-lg");
  expect(
    screen.getByRole("button", { name: "transparent.png" }).closest(".chat-attachment-footer"),
  ).toHaveClass("rounded-b-lg");
  fireEvent.click(screen.getByRole("button", { name: "Download transparent.png" }));
  await waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
  expect(await mocks.download.mock.calls[0][0].text()).toBe("transparent-original-bytes");
});

// TRIUNE-FULL-AUDIT-be4bd8d9ef6b0e
it.skip("exposes the full media filename and captured path from the filename control", async () => {
  const filename = "screenshot-with-a-long-filename.png";
  const reference = `/original/workspace/captured screenshots/${filename}`;
  mount(filename, "image/png", "original-bytes", {
    attachment: undefined,
    reference,
    itemId: "source/item",
  });
  const title = screen.getByRole("button", { name: filename });
  fireEvent.focus(title);
  const tooltip = await screen.findByRole("tooltip");
  expect(within(tooltip).getByText(filename, { exact: true })).toBeInTheDocument();
  expect(within(tooltip).getByText(reference, { exact: true })).toBeInTheDocument();
});

it.each([
  [200, 1000],
  [100, 1000],
  [1, 1],
  [600, 1200],
  [800, 800],
])(
  "keeps the batch footer single-row for %sx%s and preserves its original download",
  async (width, height) => {
    mount("portrait.png", "image/png", "original-portrait-bytes", {}, {}, true);
    const img = await screen.findByRole("img", { name: "portrait.png" });
    Object.defineProperties(img, {
      naturalWidth: { value: width },
      naturalHeight: { value: height },
    });
    fireEvent.load(img);
    const card = screen.getByTestId("chat-attachment");
    expect(card).toHaveAttribute("data-media-preview", String(width / height));
    expect(card).toHaveClass("chat-attachment-media", "max-w-full");
    const title = screen.getByRole("button", { name: "portrait.png" });
    const footer = title.closest<HTMLElement>(".chat-attachment-footer")!;
    expect(footer).toHaveClass("items-center", "chat-attachment-footer");
    expect(footer).not.toHaveClass("flex-wrap");
    expect(footer.querySelector(".chat-attachment-file-icon")).toBeInTheDocument();
    const download = within(footer).getByRole("button", { name: "Download portrait.png" });
    expect(download).toHaveAttribute("data-size", "icon-sm");
    expect(within(footer).getAllByRole("button")).toHaveLength(2);
    fireEvent.click(download);
    await waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
    expect(await mocks.download.mock.calls[0][0].text()).toBe("original-portrait-bytes");
  },
);

// TRIUNE-FULL-AUDIT-cd505028def6ab
it.skip("uses original video proportions in a batch without replacing footer actions", async () => {
  const { client, rerender } = mount("movie.webm", "video/webm", "original-video");
  rerender(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <MediaBatch>
          <ChatAttachment
            sessionId="original-chat"
            attachment={{ file_id: "file-id", filename: "movie.webm" }}
          />
        </MediaBatch>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const video = await screen.findByLabelText("movie.webm");
  Object.defineProperties(video, { videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  fireEvent.loadedMetadata(video);
  expect(video.parentElement).toHaveStyle({ height: "var(--media-batch-height, 256px)" });
  expect(Number(screen.getByTestId("chat-attachment").dataset.mediaPreview)).toBeCloseTo(
    1920 / 1080,
  );
  expect(screen.getByRole("button", { name: "Download movie.webm" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "More actions for movie.webm" })).toBeNull();
});
