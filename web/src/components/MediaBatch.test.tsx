// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  fitMediaBatch,
  groupAdjacentMedia,
  isVisualAttachment,
  isVisualOnlyMarkdown,
  isVisualOnlyMessage,
  MediaBatchItems,
  mediaPreviewSize,
  remarkMediaBatches,
} from "./MediaBatch";
import { InlineImage } from "./SessionImage";

afterEach(cleanup);

// TRIUNE-FULL-AUDIT-3c547eb576acbb
it.skip.each([
  ["![one](one.png)", true],
  ["![one](one.png) ![two](two.png)", true],
  ["![one](one.png)\n\n![two](two.png)", true],
  ["![one][asset]\n\n[asset]: one.png", true],
  ["![one][missing]", false],
  ["![one](one.png)\n\nCaption", false],
  ["Before ![one](one.png)", false],
  ["```markdown\n![one](one.png)\n```", false],
  ["<img src=one.png>", false],
  ["\\![one](one.png)", false],
  ["![unfinished](one.png", false],
  ["[File](notes.txt) ![one](one.png)", false],
  ["![one]()", false],
  ["![blocked](https://example.com/image.png)", false],
  ["![blocked](data:image/png;base64,abc)", false],
  ["![one](one.png)\n\n" + " ".repeat(50_000), false],
])("uses Markdown syntax to classify visual-only content: %s", (text, visual) => {
  expect(isVisualOnlyMarkdown(text)).toBe(visual);
  expect(isVisualOnlyMarkdown(text)).toBe(visual);
});

// TRIUNE-FULL-AUDIT-2b28477365afa7
it.skip("combines attachments and authored images only when every visible part is media", () => {
  const image = { filename: "first.png", file_id: "first" };
  expect(isVisualOnlyMessage("![second](second.png)", [image])).toBe(true);
  expect(isVisualOnlyMessage("", [image])).toBe(true);
  expect(isVisualOnlyMessage("", [])).toBe(false);
  expect(isVisualOnlyMessage("Caption", [image])).toBe(false);
  expect(isVisualOnlyMessage("![second](second.png)", [{ filename: "notes.txt" }])).toBe(false);
  expect(isVisualOnlyMessage("![second](second.png)", [{ ...image, error: "Unavailable" }])).toBe(
    false,
  );
});

// TRIUNE-FULL-AUDIT-c08ee0d4446681
it.skip("groups only adjacent visual items without crossing intervening prose or files", () => {
  const items = [
    "first.png",
    "second.svg",
    "intervening text",
    "third.webp",
    "fourth.png",
    "notes.txt",
    "last.png",
  ];
  expect(groupAdjacentMedia(items, (item) => isVisualAttachment({ filename: item }))).toEqual([
    ["first.png", "second.svg"],
    ["intervening text"],
    ["third.webp", "fourth.png"],
    ["notes.txt"],
    ["last.png"],
  ]);
});

// TRIUNE-FULL-AUDIT-29e4f5b2aacecb
it.skip("fits equal-height ordered rows within the pane and preserves the height cap", () => {
  const previews = [{ ratio: 2, framed: true }, { ratio: 0.5, framed: true }, { ratio: 1 }];
  const wide = fitMediaBatch(previews, 1000, 8);
  expect(wide).toEqual([
    { width: 514, height: 256, endMargin: 0 },
    { width: 144, height: 256, endMargin: 0 },
    { width: 256, height: 256, endMargin: 0 },
  ]);
  const narrow = fitMediaBatch(previews, 450, 8);
  expect(narrow[0].height).toBe(narrow[1].height);
  expect(narrow[0].height).toBeGreaterThanOrEqual(128);
  expect(narrow[0].width + narrow[1].width + 8).toBeLessThanOrEqual(450);
  expect(narrow[1].width).toBe(144);
  expect(narrow[2]).toEqual({ width: 256, height: 256, endMargin: 0 });
  const onePerRow = fitMediaBatch(previews, 280, 8);
  expect(onePerRow[0].width).toBeLessThanOrEqual(280);
  expect(onePerRow[1]).toEqual({ width: 144, height: 256, endMargin: 136 });
  expect(fitMediaBatch(previews, 120, 8).every(({ width }) => width === 120)).toBe(true);
});

it("keeps shared rows fitted and caps a wrapped attachment at its intrinsic preview size", () => {
  const previews = [
    { ratio: 480 / 150, framed: true, fittedHeight: 150 },
    { ratio: 480 / 270, framed: true, fittedHeight: 256 },
  ];
  const shared = fitMediaBatch(previews, 768, 8);
  expect(shared[0].height).toBe(shared[1].height);
  expect(shared[0].width + shared[1].width + 8).toBeCloseTo(768, -1);
  const wrapped = fitMediaBatch(previews, 640, 8);
  expect(wrapped[0]).toEqual({ width: 482, height: 150, endMargin: 158 });
  expect(wrapped[1].height).toBe(256);
});

// TRIUNE-FULL-AUDIT-db35856354b341
it.skip("gives an extreme panorama a separate row before it shrinks adjacent portraits", () => {
  const fitted = fitMediaBatch([{ ratio: 0.25 }, { ratio: 0.4 }, { ratio: 30 }], 500, 8);
  expect(fitted).toEqual([
    { width: 144, height: 256, endMargin: 0 },
    { width: 144, height: 256, endMargin: 204 },
    { width: 500, height: 500 / 30, endMargin: 0 },
  ]);
});

// TRIUNE-FULL-AUDIT-aa76778bd12f20
it.skip.each([
  [0, 1, 2],
  [2, 1, 0],
])("fits decoded geometry independently of load order (%i, %i, %i)", async (...order) => {
  const images = [
    { filename: "landscape.png", width: 3000, height: 100 },
    { filename: "portrait.png", width: 600, height: 1200 },
    { filename: "tiny.png", width: 2, height: 1 },
  ];
  const bounds = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 500, 500));
  try {
    render(
      <MediaBatchItems
        items={images}
        renderItem={(image) => (
          <InlineImage
            key={image.filename}
            src={`data:image/png;base64,${image.filename}`}
            alt={image.filename}
          />
        )}
      />,
    );
    const batch = screen.getByRole("group", { name: "Media previews" });
    const previews = Array.from(batch.querySelectorAll<HTMLElement>("[data-media-preview]"));
    for (const index of order) {
      const image = images[index];
      const img = screen.getByRole("img", { name: image.filename });
      Object.defineProperties(img, {
        naturalWidth: { value: image.width },
        naturalHeight: { value: image.height },
      });
      fireEvent.load(img);
      expect(previews[index]).toHaveAttribute(
        "data-media-preview",
        String(image.width / image.height),
      );
      const fitted = fitMediaBatch(
        previews.map((preview) => ({
          ratio: Number(preview.dataset.mediaPreview),
        })),
        500,
        0,
      );
      // Each load is a separate browser event. Verify its layout before delivering the next.
      // oxlint-disable-next-line eslint/no-await-in-loop
      await waitFor(() => {
        expect(
          previews.map((preview) =>
            parseFloat(preview.style.getPropertyValue("--media-batch-width")),
          ),
        ).toEqual(fitted.map(({ width }) => width));
        expect(
          previews.map((preview) =>
            parseFloat(preview.style.getPropertyValue("--media-batch-height")),
          ),
        ).toEqual(fitted.map(({ height }) => height));
      });
    }
    await waitFor(() => {
      const heights = previews.map((preview) =>
        parseFloat(preview.style.getPropertyValue("--media-batch-height")),
      );
      expect(heights[0]).toBeCloseTo(500 / 30);
      expect(heights[1]).toBe(heights[2]);
      expect(heights[1]).toBeGreaterThanOrEqual(128);
    });
    expect(screen.getByRole("img", { name: "tiny.png" })).toHaveStyle({ width: "2px" });
  } finally {
    bounds.mockRestore();
  }
  expect(mediaPreviewSize({ width: 2, height: 1 }, false)).toEqual({ width: 2, height: 1 });
});

// TRIUNE-FULL-AUDIT-8b84302835da14
it.skip("joins adjacent image paragraphs without crossing text or altering image order", () => {
  const image = (url: string) => ({ type: "paragraph", children: [{ type: "image", url }] });
  const text = { type: "paragraph", children: [{ type: "text", value: "Boundary" }] };
  const first = image("one");
  const tree = { type: "root", children: [first, image("two"), text, image("three")] };
  remarkMediaBatches()(tree);
  expect(tree.children).toHaveLength(3);
  expect(first.children.filter((node) => node.type === "image").map((node) => node.url)).toEqual([
    "one",
    "two",
  ]);
  expect(tree.children[1]).toBe(text);
});
