// Modified for Triune.
// Tests for the shared image lightbox: a ZoomableImage renders a button around
// an <img>; activating it opens a full-screen Dialog showing the same source,
// which closes via Escape, the "x" button or a vertical swipe at fit.

import { act, cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import type * as HostModule from "@/lib/host";
import { afterEach, describe, expect, it, vi } from "vitest";

// getEmbedRoot decides the Radix portal container; null → portal to body.
vi.mock("@/lib/host", async (importOriginal) => ({
  ...(await importOriginal<typeof HostModule>()),
  getEmbedRoot: () => null,
}));

import { fitImagePreviewSize, ImageLightboxProvider, ZoomableImage } from "./ImageLightbox";
import * as GalleryScope from "./ChatImageGallery";
import * as Identity from "@/lib/identity";

afterEach(cleanup);

describe("inline image fitting", () => {
  // TRIUNE-FULL-AUDIT-77dcd1f913fd02
  it.skip.each([
    [1600, 800, 640, 512, 256],
    [600, 1200, 640, 128, 256],
    [400, 100, 240, 240, 60],
    [120, 60, 640, 120, 60],
    [800, 600, 180, 180, 135],
  ])(
    "fits %sx%s within %spx without changing ratio",
    (width, height, maxWidth, expectedWidth, expectedHeight) => {
      const fitted = fitImagePreviewSize(width, height, maxWidth)!;
      expect(fitted.width).toBeCloseTo(expectedWidth);
      expect(fitted.height).toBeCloseTo(expectedHeight);
      expect(fitted.width / fitted.height).toBeCloseTo(width / height);
    },
  );

  // TRIUNE-FULL-AUDIT-063908dddde743
  it.skip.each([
    [0, 100],
    [100, 0],
    [-1, 100],
    [Infinity, 100],
    [100, NaN],
  ])("ignores undecoded or invalid dimensions %sx%s", (width, height) => {
    expect(fitImagePreviewSize(width, height)).toBeUndefined();
  });
});

function renderWithProvider() {
  return render(
    <ImageLightboxProvider>
      <ZoomableImage src="/pic.png" alt="diagram" className="size-10" />
    </ImageLightboxProvider>,
  );
}

describe("ZoomableImage + ImageLightboxProvider", () => {
  // TRIUNE-FULL-AUDIT-1317bda2ff82aa
  it.skip("renders a button wrapping an image (keeps the img role/name)", () => {
    renderWithProvider();
    expect(screen.getByRole("button", { name: "Zoom image: diagram" })).toBeInTheDocument();
    // The inner <img> keeps its image role and alt-derived name.
    const img = screen.getByRole("img", { name: "diagram" });
    expect(img).toHaveAttribute("src", "/pic.png");
    expect(img).toHaveClass("size-10");
  });

  // TRIUNE-FULL-AUDIT-c0ebaabbbb4d9a
  it.skip("does not render a dialog until the image is activated", () => {
    renderWithProvider();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-8570e067f6d7e1
  it.skip("opens a dialog showing the full image on click", () => {
    renderWithProvider();
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: diagram" }));
    const dialog = screen.getByRole("dialog");
    // The dialog hosts its own copy of the image at the same source.
    const dialogImg = screen.getAllByRole("img", { name: "diagram" }).at(-1)!;
    expect(dialog).toContainElement(dialogImg);
    expect(dialogImg).toHaveAttribute("src", "/pic.png");
  });

  // TRIUNE-FULL-AUDIT-8bc04b9a581892
  it.skip("closes the dialog with Escape", () => {
    renderWithProvider();
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: diagram" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-5659a01249dab5
  it.skip("closes the dialog with the x button", () => {
    renderWithProvider();
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: diagram" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-d565627b877d96
  it("zooms in and out via the toolbar, updating the scale and label", () => {
    renderWithProvider();
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: diagram" }));

    // Starts at fit (100%); zoom-out disabled, the preview img is unscaled.
    const previewImg = screen.getAllByRole("img", { name: "diagram" }).at(-1)!;
    expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("Fit");
    expect(screen.getByRole("button", { name: "Zoom out" })).toBeDisabled();
    expect(previewImg).toHaveStyle({ transform: "translate(0px, 0px) scale(1)" });

    // One zoom-in step is +0.5 → 150%, and the transform scales up.
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("150%");
    expect(screen.getByRole("button", { name: "Zoom out" })).toBeEnabled();
    expect(previewImg).toHaveStyle({ transform: "translate(0px, 0px) scale(1.5)" });

    // The percentage acts as a reset back to fit.
    fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
    expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("Fit");
    expect(previewImg).toHaveStyle({ transform: "translate(0px, 0px) scale(1)" });
  });
});

describe("content overlay visibility and gesture isolation", () => {
  /** Open the preview and return its image and the stage around it. */
  function openPreview() {
    renderWithProvider();
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: diagram" }));
    const previewImg = screen.getAllByRole("img", { name: "diagram" }).at(-1)!;
    const stage = previewImg.parentElement!;
    // jsdom has no pointer capture; panning calls it on the stage.
    stage.setPointerCapture = vi.fn();
    stage.releasePointerCapture = vi.fn();
    return { previewImg, stage };
  }

  // TRIUNE-FULL-AUDIT-c099c9a335d251
  it.skip("closes on an empty backdrop click", () => {
    const { stage } = openPreview();
    fireEvent.click(stage);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-68d87c834e5421
  it.skip("toggles the same controls when clicking image content", () => {
    const { previewImg } = openPreview();
    fireEvent.click(previewImg);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-15224e98ea3dec
  it.skip("stays open when a toolbar button is clicked", () => {
    openPreview();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-d8508b91bb0241
  it.skip("toggles controls on a plain click while zoomed in", () => {
    const { stage } = openPreview();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(stage.querySelector("img")!);
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-76e09404406827
  it.skip("stays open when a pan drag ends on the stage", () => {
    // Panning a zoomed image releases the pointer over the stage, which the
    // browser then reports as a click there. Dismissing on it would close the
    // preview every time someone repositions the image.
    const { stage } = openPreview();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));

    fireEvent.pointerDown(stage, { isPrimary: true, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 180, clientY: 140 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 180, clientY: 140 });
    fireEvent.click(stage);

    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-671c2d6d5a75aa
  it.skip("toggles only on the plain click that follows a pan", () => {
    // The drag suppression lasts for that gesture only.
    const { stage } = openPreview();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));

    fireEvent.pointerDown(stage, { isPrimary: true, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 180, clientY: 140 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 180, clientY: 140 });
    fireEvent.click(stage);

    fireEvent.pointerDown(stage, { isPrimary: true, pointerId: 2, clientX: 50, clientY: 50 });
    fireEvent.pointerUp(stage, { pointerId: 2, clientX: 50, clientY: 50 });
    fireEvent.click(stage.querySelector("img")!);

    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});

// Two indexed images have no mounted transcript preview in these cases.
const galleryImages = ["Old history", "Current screenshot", "Later output"].map((alt, index) => ({
  id: `message-${index}:0`,
  itemId: `message-${index}`,
  sessionId: "chat",
  alt,
  source: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><text y="12">${index}</text></svg>`)}`,
}));

/** Supply the layout and capture APIs that jsdom cannot measure or dispatch. */
function measureGestureStage(stage: HTMLElement) {
  const image = stage.querySelector("img")!;
  const dimensions = { width: 400, height: 600, imageWidth: 400, imageHeight: 600 };
  Object.defineProperties(stage, {
    clientWidth: { get: () => dimensions.width },
    clientHeight: { get: () => dimensions.height },
  });
  Object.defineProperties(image, {
    offsetWidth: { get: () => dimensions.imageWidth },
    offsetHeight: { get: () => dimensions.imageHeight },
  });
  stage.getBoundingClientRect = () =>
    DOMRect.fromRect({ width: dimensions.width, height: dimensions.height });
  const captured = new Set<number>();
  stage.setPointerCapture = vi.fn((pointerId) => {
    captured.add(pointerId);
  });
  stage.hasPointerCapture = (pointerId) => captured.has(pointerId);
  stage.releasePointerCapture = vi.fn((pointerId) => {
    captured.delete(pointerId);
  });
  return { image, dimensions, captured };
}

function touch(
  stage: HTMLElement,
  phase: "pointerDown" | "pointerMove" | "pointerUp" | "pointerCancel" | "lostPointerCapture",
  pointerId: number,
  clientX: number,
  clientY: number,
) {
  fireEvent[phase](stage, {
    pointerId,
    pointerType: "touch",
    isPrimary: pointerId === 1,
    button: 0,
    clientX,
    clientY,
  });
}

describe("whole-chat lightbox gallery", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it("loads visible session video frames once and releases the shared player URL on close", async () => {
    const reveal = new Map<Element, () => void>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe: (node: Element) => void;
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          this.observe = (node) => reveal.set(node, () => callback([{ isIntersecting: true }]));
        }
        disconnect() {}
      },
    );
    const revoke = vi.fn();
    vi.stubGlobal(
      "URL",
      Object.assign(class extends URL {}, {
        createObjectURL: () => "blob:frame",
        revokeObjectURL: revoke,
      }),
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const fetch = vi.spyOn(Identity, "authenticatedFetch").mockResolvedValue(new Response("video"));
    const source = "/v1/sessions/chat/resources/files/movie/content";
    const movie = { ...galleryImages[0], kind: "video" as const, source };
    vi.spyOn(GalleryScope, "useChatImageGallery").mockReturnValue({
      conversationId: "chat",
      load: async () => [
        movie,
        galleryImages[1],
        { ...movie, alt: "Other chat", source: source.replace("/chat/", "/other/") },
      ],
    });
    render(
      <ImageLightboxProvider>
        <ZoomableImage
          src="blob:current-preview"
          alt="Current screenshot"
          gallerySource={galleryImages[1].source}
          galleryItemId={galleryImages[1].itemId}
        />
      </ImageLightboxProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: Current screenshot" }));
    const thumb = await screen.findByRole("button", { name: "View video 1: Old history" });
    const foreign = screen.getByRole("button", { name: "View video 3: Other chat" });
    expect(fetch).not.toHaveBeenCalled();
    act(() => {
      reveal.get(thumb)!();
      reveal.get(foreign)!();
    });
    await waitFor(() => expect(thumb.querySelector("video")).toHaveAttribute("src", "blob:frame"));
    expect(foreign).toHaveAttribute("aria-description", "Thumbnail unavailable");
    fireEvent.loadedData(thumb.querySelector("video")!);
    expect(thumb).toHaveAttribute("aria-busy", "false");
    fireEvent.click(thumb);
    const player = screen.getByTestId("lightbox-stage").querySelector("video");
    await waitFor(() => expect(player).toHaveAttribute("src", "blob:frame"));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(source, { signal: expect.any(AbortSignal) });
    expect(revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(revoke).toHaveBeenCalledWith("blob:frame");
  });
  async function openGallery() {
    vi.spyOn(GalleryScope, "useChatImageGallery").mockReturnValue({
      conversationId: "chat",
      load: async () => galleryImages,
    });
    render(
      <ImageLightboxProvider>
        <ZoomableImage
          src="blob:current-preview"
          alt="Current screenshot"
          gallerySource={galleryImages[1].source}
          galleryItemId="message-1"
        />
      </ImageLightboxProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: Current screenshot" }));
    await screen.findByRole("button", { name: "Previous image" });
    return screen.getByRole("dialog");
  }
  it("navigates the seed immediately and retains the selected occurrence as older images arrive", async () => {
    let publish!: (images: typeof galleryImages, status: "loading" | "ready") => void;
    vi.spyOn(GalleryScope, "useChatImageGallery").mockReturnValue({
      conversationId: "chat",
      seed: () => galleryImages.slice(1),
      load: vi.fn(),
      watch: (listener) => {
        publish = listener;
        return () => {};
      },
    });
    render(
      <ImageLightboxProvider>
        <ZoomableImage
          src={galleryImages[1].source}
          alt="Current screenshot"
          gallerySource={galleryImages[1].source}
          galleryItemId={galleryImages[1].itemId}
        />
      </ImageLightboxProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: Current screenshot" }));
    expect(screen.getByRole("button", { name: "Next image" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(screen.getByRole("button", { name: "View image 2: Later output" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    act(() => publish(galleryImages, "ready"));
    expect(screen.getByRole("button", { name: "View image 3: Later output" })).toHaveAttribute(
      "aria-current",
      "true",
    );
  });

  it("moves thumbnail focus and consumes a wheel burst once, including at the boundary", async () => {
    const dialog = await openGallery();
    const strip = within(dialog).getByRole("group", { name: "Chat images" });
    const current = within(strip).getByRole("button", { name: /Current screenshot/ });
    const first = within(strip).getByRole("button", { name: /Old history/ });
    current.focus();
    fireEvent.keyDown(current, { key: "ArrowLeft" });
    expect(first).toHaveFocus();
    expect(current.tabIndex).toBe(-1);
    expect(fireEvent.wheel(strip, { deltaX: -100 })).toBe(false);
    expect(first).toHaveAttribute("aria-current", "true");
    fireEvent.wheel(strip, { deltaX: 20 });
    expect(within(dialog).getByText("1 / 3")).toBeVisible();
  });

  it.each([{ deltaY: 120 }, { deltaX: 48 }, { deltaY: 3, deltaMode: 1 }])(
    "opens each successive detent for %o",
    async (wheel) => {
      const dialog = await openGallery();
      const strip = within(dialog).getByRole("group", { name: "Chat images" });
      fireEvent.click(within(strip).getByRole("button", { name: /Old history/ }));
      fireEvent.wheel(strip, wheel);
      expect(within(dialog).getByText("2 / 3")).toBeVisible();
      fireEvent.wheel(strip, wheel);
      expect(within(dialog).getByText("3 / 3")).toBeVisible();
    },
  );

  // TRIUNE-FULL-AUDIT-efe4ced3acab90
  it.skip("opens the clicked occurrence and navigates history via arrows, keys and thumbnails", async () => {
    const dialog = await openGallery();
    expect(within(dialog).getByText("2 / 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    expect(within(dialog).getByRole("img", { name: "Old history" })).toHaveAttribute(
      "src",
      galleryImages[0].source,
    );
    expect(screen.getByRole("button", { name: "Previous image" })).toBeDisabled();
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("button", { name: "View image 3: Later output" }));
    expect(within(dialog).getByRole("img", { name: "Later output" })).toHaveAttribute(
      "src",
      galleryImages[2].source,
    );
    expect(screen.getByRole("button", { name: "Next image" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "View image 3: Later output" })).toHaveAttribute(
      "aria-current",
      "true",
    );
  });
  // TRIUNE-FULL-AUDIT-2966ee6cbcf89b
  it.skip("absorbs disabled endpoint controls and isolates enabled navigation from stage gestures", async () => {
    const dialog = await openGallery();
    const stageClick = vi.fn();
    const stage = screen.getByTestId("lightbox-stage");
    stage.addEventListener("click", stageClick);
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    const previous = screen.getByRole("button", { name: "Previous image" });
    expect(previous).toBeDisabled();
    expect(previous).toHaveClass("disabled:pointer-events-auto");
    fireEvent.click(previous);
    fireEvent.click(previous);
    expect(within(dialog).getByText("1 / 3")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    const next = screen.getByRole("button", { name: "Next image" });
    expect(next).toBeDisabled();
    fireEvent.click(next);
    expect(within(dialog).getByText("3 / 3")).toBeVisible();
    expect(stageClick).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-bd37f0d662a8e7
  it.skip("preserves hidden controls across selection and reveals them from keyboard navigation", async () => {
    const dialog = await openGallery();
    fireEvent.click(screen.getByTestId("lightbox-stage").querySelector("img")!);
    expect(document.activeElement).toBe(dialog);
    expect(screen.queryByRole("button", { name: "Next image" })).toBeNull();
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(screen.getByText("3 / 3")).toBeVisible();
    fireEvent.click(screen.getByTestId("lightbox-stage").querySelector("img")!);
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
    fireEvent.click(screen.getByTestId("lightbox-stage").querySelector("img")!);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-dee25720e4298d
  it.skip("keeps chrome hidden through swipe selection and its release click", async () => {
    await openGallery();
    const stage = screen.getByTestId("lightbox-stage");
    fireEvent.click(stage.querySelector("img")!);
    fireEvent.pointerDown(stage, { isPrimary: true, pointerId: 1, clientX: 200, clientY: 100 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.click(screen.getByTestId("lightbox-stage").querySelector("img")!);
    expect(screen.getByRole("status")).toHaveTextContent("Image 3 of 3");
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Tab" });
    expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-7f66e38363ec89
  it.skip("keeps double-click zoom independent of chrome and roll wheel independent of image zoom", async () => {
    await openGallery();
    const stage = screen.getByTestId("lightbox-stage");
    expect(stage).toHaveStyle({ cursor: "default" });
    fireEvent.click(stage.querySelector("img")!, { detail: 1 });
    fireEvent.click(stage.querySelector("img")!, { detail: 2 });
    fireEvent.doubleClick(stage);
    expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("200%");
    const roll = screen.getByRole("group", { name: "Chat images" });
    expect(fireEvent.wheel(roll, { deltaY: 40 })).toBe(false);
    expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("200%");
    fireEvent.wheel(stage, { deltaY: -40 });
    expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("250%");
  });

  // TRIUNE-FULL-AUDIT-afbf70e83cb400
  it.skip("holds the opening stage/source through delayed history, skeletons, failure and retry", async () => {
    let resolve!: (images: typeof galleryImages) => void;
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(
        () =>
          new Promise<typeof galleryImages>((done) => {
            resolve = done;
          }),
      );
    vi.spyOn(GalleryScope, "useChatImageGallery").mockReturnValue({ conversationId: "chat", load });
    render(
      <ImageLightboxProvider>
        <ZoomableImage
          src="blob:current-preview"
          alt="Current screenshot"
          gallerySource={galleryImages[1].source}
        />
      </ImageLightboxProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: Current screenshot" }));
    const stage = screen.getByTestId("lightbox-stage");
    const image = within(screen.getByRole("dialog")).getByRole("img", {
      name: "Current screenshot",
    });
    expect(stage).toHaveClass("inset-0");
    expect(stage.style.bottom).toBe("");
    fireEvent.click(await screen.findByRole("button", { name: "Retry image history" }));
    expect(screen.getByRole("status")).toHaveTextContent("Loading chat images");
    expect(screen.getByRole("status")).toHaveClass("sr-only");
    await act(async () => resolve(galleryImages));
    expect(screen.getByTestId("lightbox-stage")).toBe(stage);
    expect(
      within(screen.getByRole("dialog")).getByRole("img", { name: "Current screenshot" }),
    ).toBe(image);
    expect(image).toHaveAttribute("src", "blob:current-preview");
    expect(stage.style.bottom).toBe("");
    const thumbnail = screen.getByRole("button", { name: "View image 2: Current screenshot" });
    const thumbnailImage = thumbnail.querySelector("img")!;
    let decode!: () => void;
    thumbnailImage.decode = () =>
      new Promise<void>((done) => {
        decode = done;
      });
    expect(thumbnail).toHaveAttribute("aria-busy", "true");
    fireEvent.load(thumbnailImage);
    expect(thumbnail).toHaveAttribute("aria-busy", "true");
    await act(async () => decode());
    expect(thumbnail).toHaveAttribute("aria-busy", "false");
    expect(thumbnailImage).not.toHaveClass("opacity-0");
    expect(thumbnail.querySelector("[data-gallery-thumbnail-visual]")).toHaveClass("scale-110");
  });

  // TRIUNE-FULL-AUDIT-e80533c2bc532b
  it.skip("loads remote main images and thumbnails directly without the authenticated session loader", async () => {
    const sources = await import("./SessionImage");
    const authenticatedImageLoader = vi.spyOn(sources, "loadSessionImageSource");
    const asset = "https://github.com/user-attachments/assets/381e47c8-e3f1-4c3e-9b3d-aac5cfb3557b";
    vi.spyOn(GalleryScope, "useChatImageGallery").mockReturnValue({
      conversationId: "chat",
      load: async () => [
        galleryImages[1],
        {
          id: "remote:0",
          itemId: "remote",
          sessionId: "chat",
          source: asset,
          alt: "Remote screenshot",
        },
      ],
    });
    render(
      <ImageLightboxProvider>
        <ZoomableImage
          src={galleryImages[1].source}
          alt="Current screenshot"
          gallerySource={galleryImages[1].source}
        />
      </ImageLightboxProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: Current screenshot" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next image" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("dialog")).getByRole("img", { name: "Remote screenshot" }),
      ).toHaveAttribute("src", asset),
    );
    const remoteImages = screen.getByRole("dialog").querySelectorAll(`img[src="${asset}"]`);
    expect(remoteImages).toHaveLength(2);
    for (const image of remoteImages)
      expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(authenticatedImageLoader).not.toHaveBeenCalled();
  });
  // TRIUNE-FULL-AUDIT-37f1563048c3a0
  it.skip.each([1, 2])(
    "pinches then pans with the surviving touch after lifting pointer %s",
    async (lifted) => {
      await openGallery();
      const stage = screen.getByTestId("lightbox-stage");
      const { image, captured } = measureGestureStage(stage);
      touch(stage, "pointerDown", 1, 150, 300);
      touch(stage, "pointerDown", 2, 250, 300);
      touch(stage, "pointerMove", 1, 100, 300);
      touch(stage, "pointerMove", 2, 300, 300);
      expect(image).toHaveStyle({ transform: "translate(0px, 0px) scale(2)" });
      expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("200%");
      const remaining = lifted === 1 ? 2 : 1;
      const origin = remaining === 1 ? 100 : 300;
      touch(stage, "pointerUp", lifted, lifted === 1 ? 100 : 300, 300);
      expect(image).toHaveStyle({ transform: "translate(0px, 0px) scale(2)" });
      expect(captured).toEqual(new Set([remaining]));
      touch(stage, "pointerMove", remaining, origin + 40, 320);
      expect(image).toHaveStyle({ transform: "translate(40px, 20px) scale(2)" });
      touch(stage, "pointerUp", remaining, origin + 40, 320);
      fireEvent.click(stage);
      expect(captured.size).toBe(0);
      expect(screen.getByText("2 / 3")).toBeVisible();
      expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
    },
  );

  // TRIUNE-FULL-AUDIT-61bf99b38da7d4
  it.skip("anchors pinch zoom at its midpoint, clamps zoom and pan, and keeps edge drags in the image", async () => {
    await openGallery();
    const stage = screen.getByTestId("lightbox-stage");
    const { image } = measureGestureStage(stage);
    touch(stage, "pointerDown", 1, 150, 250);
    touch(stage, "pointerDown", 2, 250, 250);
    touch(stage, "pointerMove", 2, 350, 250);
    expect(image).toHaveStyle({ transform: "translate(50px, 50px) scale(2)" });
    touch(stage, "pointerMove", 2, 1150, 250);
    expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("800%");
    touch(stage, "pointerMove", 2, 151, 250);
    expect(image).toHaveStyle({ transform: "translate(0px, 0px) scale(1)" });
    touch(stage, "pointerUp", 2, 151, 250);
    touch(stage, "pointerMove", 1, 20, 250);
    touch(stage, "pointerUp", 1, 20, 250);
    expect(screen.getByText("2 / 3")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    touch(stage, "pointerDown", 1, 200, 300);
    touch(stage, "pointerMove", 1, -2000, -2000);
    expect(image).toHaveStyle({ transform: "translate(-100px, -150px) scale(1.5)" });
    touch(stage, "pointerMove", 1, -1990, -1990);
    expect(image).toHaveStyle({ transform: "translate(-90px, -140px) scale(1.5)" });
    touch(stage, "pointerMove", 1, 2000, 2000);
    expect(image).toHaveStyle({ transform: "translate(100px, 150px) scale(1.5)" });
    touch(stage, "pointerUp", 1, 2000, 2000);
    fireEvent.click(stage);
    expect(screen.getByText("2 / 3")).toBeVisible();
    expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-9784d2414b4127
  it.skip.each(["pointerCancel", "lostPointerCapture"] as const)(
    "clears both contacts on %s and accepts a fresh fit swipe",
    async (cancel) => {
      await openGallery();
      const stage = screen.getByTestId("lightbox-stage");
      const { captured } = measureGestureStage(stage);
      touch(stage, "pointerDown", 1, 150, 300);
      touch(stage, "pointerDown", 2, 250, 300);
      touch(stage, cancel, 2, 250, 300);
      touch(stage, "pointerMove", 1, 20, 300);
      touch(stage, "pointerUp", 1, 20, 300);
      fireEvent.click(stage);
      expect(captured.size).toBe(0);
      expect(screen.getByText("2 / 3")).toBeVisible();
      expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
      touch(stage, "pointerDown", 1, 200, 300);
      touch(stage, "pointerMove", 1, 100, 300);
      touch(stage, "pointerUp", 1, 100, 300);
      expect(screen.getByText("3 / 3")).toBeVisible();
    },
  );

  // TRIUNE-FULL-AUDIT-95b6d4cdd93bd8
  it.skip("reclamps on viewport/image changes and discards in-flight contacts across selection", async () => {
    await openGallery();
    const stage = screen.getByTestId("lightbox-stage");
    const { image, dimensions, captured } = measureGestureStage(stage);
    fireEvent.doubleClick(stage);
    touch(stage, "pointerDown", 1, 200, 300);
    touch(stage, "pointerMove", 1, 2000, 2000);
    expect(image).toHaveStyle({ transform: "translate(200px, 300px) scale(2)" });
    dimensions.width = 600;
    dimensions.height = 800;
    fireEvent(window, new Event("resize"));
    expect(captured.size).toBe(0);
    expect(image).toHaveStyle({ transform: "translate(100px, 200px) scale(2)" });
    touch(stage, "pointerMove", 1, -2000, -2000);
    touch(stage, "pointerUp", 1, -2000, -2000);
    expect(image).toHaveStyle({ transform: "translate(100px, 200px) scale(2)" });
    dimensions.imageWidth = 20;
    dimensions.imageHeight = 20;
    fireEvent.load(image);
    expect(image).toHaveStyle({ transform: "translate(0px, 0px) scale(2)" });
    touch(stage, "pointerDown", 1, 150, 300);
    touch(stage, "pointerDown", 2, 250, 300);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" });
    expect(captured.size).toBe(0);
    const nextStage = screen.getByTestId("lightbox-stage");
    touch(nextStage, "pointerMove", 1, 20, 300);
    touch(nextStage, "pointerUp", 1, 20, 300);
    fireEvent.click(nextStage);
    expect(screen.getByText("3 / 3")).toBeVisible();
    expect(screen.getByRole("button", { name: "Close" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("Fit");
  });

  // TRIUNE-FULL-AUDIT-a64d4bb02d0c63
  it.skip("clamps endpoints and permits a vertical dismiss only on a fresh fit gesture", async () => {
    await openGallery();
    let stage = screen.getByTestId("lightbox-stage");
    measureGestureStage(stage);
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    stage = screen.getByTestId("lightbox-stage");
    touch(stage, "pointerDown", 1, 200, 300);
    touch(stage, "pointerUp", 1, 100, 300);
    fireEvent.click(stage);
    expect(screen.getByText("3 / 3")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    stage = screen.getByTestId("lightbox-stage");
    touch(stage, "pointerDown", 1, 100, 300);
    touch(stage, "pointerUp", 1, 200, 300);
    expect(screen.getByText("1 / 3")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    touch(stage, "pointerDown", 1, 200, 300);
    touch(stage, "pointerUp", 1, 200, 500);
    expect(screen.getByRole("dialog")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
    touch(stage, "pointerDown", 1, 200, 300);
    touch(stage, "pointerUp", 1, 200, 500);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-883fda5062ee09
  it.skip("swipes only at fit and suppresses the release click across image changes", async () => {
    await openGallery();
    const stage = screen.getByTestId("lightbox-stage");
    stage.setPointerCapture = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.pointerDown(stage, { isPrimary: true, pointerId: 1, clientX: 200, clientY: 100 });
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.click(stage);
    expect(screen.getByText("2 / 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
    fireEvent.pointerDown(stage, { isPrimary: true, pointerId: 2, clientX: 200, clientY: 100 });
    fireEvent.pointerMove(stage, { pointerId: 2, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(stage, { pointerId: 2, clientX: 100, clientY: 100 });
    fireEvent.click(screen.getByTestId("lightbox-stage").querySelector("img")!);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("3 / 3")).toBeInTheDocument();
  });
  // TRIUNE-FULL-AUDIT-baafee0f4eede2
  it.skip("dismisses on a vertical swipe at fit", async () => {
    await openGallery();
    const stage = screen.getByTestId("lightbox-stage");
    fireEvent.pointerDown(stage, { isPrimary: true, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 110, clientY: 200 });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

it.each([
  [1, 20],
  [2, 10],
  [40, 0.5],
])("maps source pixels onto the display at density %s", (density, scale) => {
  vi.stubGlobal("devicePixelRatio", density);
  try {
    renderWithProvider();
    fireEvent.click(screen.getByRole("button", { name: "Zoom image: diagram" }));
    const picture = within(screen.getByRole("dialog")).getByRole("img", { name: "diagram" });
    Object.defineProperties(picture, { naturalWidth: { value: 1880 }, offsetWidth: { value: 94 } });
    fireEvent.load(picture);
    fireEvent.click(screen.getByRole("button", { name: "Native pixels" }));
    expect(picture.style.transform).toContain(`scale(${scale})`);
    expect(picture.getAttribute("src")).toBe("/pic.png");
    fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
    expect(picture.style.transform).toContain("scale(1)");
  } finally {
    vi.unstubAllGlobals();
  }
});
