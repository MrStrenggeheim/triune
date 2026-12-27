// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
import { useEffect, useRef, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as Identity from "@/lib/identity";
import type { FileContentResponse } from "@/hooks/useFileContent";

const { documentLoads, pageRenders, observe, disconnect } = vi.hoisted(() => {
  vi.stubGlobal("Worker", vi.fn());
  return { documentLoads: vi.fn(), pageRenders: vi.fn(), observe: vi.fn(), disconnect: vi.fn() };
});
vi.mock("@/hooks/usePermissions", () => ({ useCanEdit: () => true }));
vi.mock("./FileSelectionMenu", () => ({ FileSelectionMenu: () => null }));
vi.mock("react-pdf", () => ({
  pdfjs: {
    GlobalWorkerOptions: {},
    PDFDataRangeTransport: class {
      onDataRange = vi.fn();
    },
  },
  Document: ({
    file,
    children,
    onLoadSuccess,
  }: {
    file: Blob;
    children: ReactNode;
    onLoadSuccess: (doc: {
      numPages: number;
      getOutline: () => Promise<unknown>;
      getDestination: () => Promise<unknown>;
    }) => void;
  }) => {
    const load = useRef(onLoadSuccess);
    load.current = onLoadSuccess;
    useEffect(() => {
      documentLoads(file);
      load.current({
        numPages: file.size === 1 ? 1000 : 2,
        getOutline: async () => [{ title: "Contents", dest: [1], items: [] }],
        getDestination: async () => [1],
      });
    }, [file]);
    return <div data-testid="pdf-document">{children}</div>;
  },
  Page: (props: {
    pageNumber: number;
    renderMode: string;
    renderTextLayer: boolean;
    renderAnnotationLayer: boolean;
    onLoadSuccess?: (page: { getViewport: () => { width: number; height: number } }) => void;
  }) => {
    const { pageNumber, onLoadSuccess } = props;
    const load = useRef(onLoadSuccess);
    load.current = onLoadSuccess;
    pageRenders(props);
    useEffect(() => {
      load.current?.({
        getViewport: () => ({ width: 200, height: pageNumber === 999 ? 1000000 : 300 }),
      });
    }, [pageNumber]);
    return <div data-testid={`pdf-page-${pageNumber}`} data-page-number={pageNumber} />;
  },
}));

import { PdfViewer } from "./PdfViewer";
import { encodePdfAnchor } from "./pdfCommentHelpers";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

// TRIUNE-FULL-AUDIT-d2d14b88004d59
it("defers a hidden PDF, cancels hidden page rendering and retains document, zoom and geometry across A/B/A", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = observe;
      disconnect = disconnect;
    },
  );
  const data: FileContentResponse = {
    object: "session.environment.filesystem.file_content",
    path: "notes.pdf",
    content_type: "application/pdf",
    encoding: "base64",
    content: "AAAA",
    bytes: 4,
    truncated: false,
  };
  const view = render(<PdfViewer data={data} conversationId="chat" active={false} />);
  expect(documentLoads).not.toHaveBeenCalled();
  expect(observe).not.toHaveBeenCalled();
  view.rerender(<PdfViewer data={data} conversationId="chat" active />);
  await waitFor(() => expect(screen.getByLabelText("of 2 pages")).toBeInTheDocument());
  const document = screen.getByTestId("pdf-document");
  const page = screen.getByTestId("pdf-page-1");
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("125%");
  const layout = page.parentElement!;
  const height = layout.style.height;
  expect(height).toBe("300px");
  const selection = encodePdfAnchor(1, [], "selected comment");
  const scrollIntoView = vi.fn();
  page.scrollIntoView = scrollIntoView;
  view.rerender(<PdfViewer data={data} conversationId="chat" active activeSelection={selection} />);
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
  view.rerender(
    <PdfViewer data={data} conversationId="chat" active={false} activeSelection={selection} />,
  );
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(pageRenders).toHaveBeenLastCalledWith(
    expect.objectContaining({
      renderMode: "none",
      renderTextLayer: false,
      renderAnnotationLayer: false,
    }),
  );
  expect(screen.getByTestId("pdf-page-1")).toBe(page);
  expect(page.parentElement).toBe(layout);
  expect(layout.style.height).toBe(height);
  view.rerender(<PdfViewer data={data} conversationId="chat" active activeSelection={selection} />);
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("pdf-document")).toBe(document);
  expect(documentLoads).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("125%");
  expect(observe).toHaveBeenCalledTimes(2);
  expect(pageRenders).toHaveBeenLastCalledWith(expect.objectContaining({ renderMode: "canvas" }));
});

// TRIUNE-FULL-AUDIT-d9fcf279458445
it("navigates PDF fragments, scoped keys, page numbers and outline links", async () => {
  const data: FileContentResponse = {
    object: "session.environment.filesystem.file_content",
    path: "notes.pdf",
    content_type: "application/pdf",
    encoding: "base64",
    content: "AAAA",
    bytes: 4,
  };
  render(<PdfViewer data={data} conversationId="chat" destination={{ name: "Contents" }} />);
  const field = screen.getByRole("textbox", { name: "Page number" });
  await waitFor(() => expect(field).toHaveValue("2"));
  fireEvent.keyDown(screen.getByLabelText("PDF document"), { key: "ArrowLeft" });
  expect(field).toHaveValue("1");
  fireEvent.change(field, { target: { value: "2" } });
  fireEvent.submit(field.closest("form")!);
  expect(field).toHaveValue("2");
  fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
  fireEvent.click(screen.getByRole("button", { name: "PDF sidebar" }));
  fireEvent.click(screen.getByRole("button", { name: "Outline" }));
  fireEvent.click(await screen.findByRole("button", { name: "Contents" }));
  await waitFor(() => expect(field).toHaveValue("2"));
});

it("mounts a bounded window, including distant comment targets and oversized pages", async () => {
  const data: FileContentResponse = {
    object: "session.environment.filesystem.file_content",
    path: "long.pdf",
    encoding: "base64",
    content: "AA==",
    bytes: 1,
    content_type: "application/pdf",
  };
  const view = render(<PdfViewer data={data} conversationId="chat" />);
  await screen.findByTestId("pdf-page-1");
  expect(screen.getAllByTestId(/^pdf-page-/).length).toBeLessThan(5);
  view.rerender(
    <PdfViewer
      data={data}
      conversationId="chat"
      activeSelection={encodePdfAnchor(999, [], "comment")}
    />,
  );
  await screen.findByTestId("pdf-page-999");
  expect(screen.queryByTestId("pdf-page-1")).toBeNull();
  const rendered = pageRenders.mock.calls
    .map(([props]) => props)
    .find((props) => props.pageNumber === 999 && props.renderMode === "canvas");
  expect(rendered.devicePixelRatio * 1000000).toBeLessThanOrEqual(8192);
  const cleanupPage = vi.fn();
  rendered.onRenderSuccess({ cleanup: cleanupPage });
  expect(cleanupPage).toHaveBeenCalledOnce();
});

async function openRangeDocument() {
  const data: FileContentResponse = {
    object: "session.environment.filesystem.file_content",
    path: "long.pdf",
    encoding: "base64",
    content: "",
    bytes: 1000,
    content_type: "application/pdf",
    pdfSource: { url: "/pdf", etag: '"v1"', total: 1000, first: new Uint8Array(100) },
  };
  render(<PdfViewer data={data} conversationId="chat" />);
  await screen.findByTestId("pdf-page-1");
  return documentLoads.mock.calls[0][0].range;
}

it("bounds simultaneous page lookups and drops queued ranges on close", async () => {
  const requests: ((response: Response) => void)[] = [];
  const fetch = vi.spyOn(Identity, "authenticatedFetch").mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        requests.push(resolve);
      }),
  );
  try {
    const range = await openRangeDocument();
    for (let start = 100; start < 900; start += 10) range.requestDataRange(start, start + 10);
    expect(fetch).toHaveBeenCalledTimes(6);
    requests[0](
      new Response(new Uint8Array(10), {
        status: 206,
        headers: { etag: '"v1"', "Content-Range": "bytes 100-109/1000" },
      }),
    );
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(7));
    expect(range.onDataRange).toHaveBeenCalledWith(100, new Uint8Array(10));
    range.abort();
    expect(fetch.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
    range.requestDataRange(900, 910);
    expect(fetch).toHaveBeenCalledTimes(7);
  } finally {
    fetch.mockRestore();
  }
});

it("stops showing stale pages when a later range loses access", async () => {
  const fetch = vi
    .spyOn(Identity, "authenticatedFetch")
    .mockResolvedValue(new Response(null, { status: 403 }));
  try {
    const range = await openRangeDocument();
    range.requestDataRange(100, 200);
    await screen.findByText(/Reopen the file/);
    expect(screen.queryByTestId("pdf-page-1")).toBeNull();
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  } finally {
    fetch.mockRestore();
  }
});
