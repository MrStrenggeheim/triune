// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { expect, it, vi } from "vitest";
import { authenticatedFetch } from "./identity";
import {
  previewContent,
  readPreviewBlob,
  readPreviewRange,
  PDF_CHUNK,
  TEXT_LIMIT,
} from "./previewBytes";

vi.mock("./identity", () => ({ authenticatedFetch: vi.fn() }));
const fetchBytes = vi.mocked(authenticatedFetch);
const signal = new AbortController().signal;
const total = 250 * 1024 * 1024;
const etag = '"v1"';

it("preserves media type and original bytes at the preview limit", async () => {
  const response = new Response(new Uint8Array([0, 255]), {
    headers: { "Content-Type": "image/png" },
  });
  const image = await readPreviewBlob(response, 2);
  expect(image.type).toBe("image/png");
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(new Uint8Array([0, 255]));
});

it.each([null, "2", "8"])("stops oversized media with Content-Length %s", async (length) => {
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(2));
      },
      cancel,
    }),
    { headers: length ? { "Content-Length": length } : undefined },
  );
  await expect(readPreviewBlob(response, 2)).rejects.toThrow(/limit/);
  expect(cancel).toHaveBeenCalledOnce();
});

it("pins later reads of a 250 MiB scan and passes cancellation to the authenticated transport", async () => {
  fetchBytes.mockResolvedValueOnce(
    new Response(new Uint8Array(PDF_CHUNK), {
      status: 206,
      headers: { etag, "Content-Range": `bytes 0-${PDF_CHUNK - 1}/${total}` },
    }),
  );
  const file = await previewContent("/scan", "scan.pdf", null, true, signal, 10 * 1024 * 1024);
  expect(file.pdfSource?.first.length).toBe(PDF_CHUNK);
  expect(file.content).toBe("");
  fetchBytes.mockResolvedValueOnce(
    new Response("end", {
      status: 206,
      headers: { etag, "Content-Range": `bytes ${total - 3}-${total - 1}/${total}` },
    }),
  );
  const { bytes } = await readPreviewRange("/scan", total - 3, total, signal, file.pdfSource);
  expect(new TextDecoder().decode(bytes)).toBe("end");
  expect(fetchBytes).toHaveBeenLastCalledWith(
    "/scan",
    expect.objectContaining({
      signal,
      headers: { Range: `bytes=${total - 3}-${total - 1}`, "If-Match": etag },
    }),
  );
});
it.each([
  [200, etag, "ab"],
  [206, '"v2"', "ab"],
  [206, etag, "a"],
  [206, etag, "abc"],
  [403, etag, ""],
  [412, etag, ""],
  [416, etag, ""],
])(
  "rejects ignored, changed, short, long or denied continuations (%s, %s, %s)",
  async (status, version, body) => {
    fetchBytes.mockResolvedValueOnce(
      new Response(body, { status, headers: { etag: version, "Content-Range": "bytes 1-2/3" } }),
    );
    await expect(
      readPreviewRange("/file", 1, 3, signal, {
        url: "/file",
        etag,
        total: 3,
        first: new Uint8Array(1),
      }),
    ).rejects.toThrow();
  },
);
it.each([
  ['"v1"', "bytes 0-1/3"],
  ['"v1"', "bytes 1-2/4"],
  ['W/"v1"', "bytes 1-2/3"],
  ["", "bytes 1-2/3"],
])("cancels mismatched range metadata before reading (%s, %s)", async (version, range) => {
  const response = new Response("ab", {
    status: 206,
    headers: { etag: version, "Content-Range": range },
  });
  fetchBytes.mockResolvedValueOnce(response);
  await expect(
    readPreviewRange("/file", 1, 3, signal, {
      url: "/file",
      etag,
      total: 3,
      first: new Uint8Array(1),
    }),
  ).rejects.toThrow();
  expect(response.bodyUsed).toBe(true);
});
it.each([10, 50])("cancels ignored ranges above %s MiB before reading", async (mib) => {
  const limit = mib * 1024 * 1024;
  const response = new Response("unused", { headers: { "Content-Length": String(limit + 1) } });
  fetchBytes.mockResolvedValueOnce(response);
  await expect(previewContent("/file", "file.pdf", null, true, signal, limit)).rejects.toThrow();
  expect(response.bodyUsed).toBe(true);
});
it("bounds text even without a range response and omits split Unicode characters", async () => {
  fetchBytes.mockResolvedValueOnce(
    new Response("a".repeat(TEXT_LIMIT - 1) + "€" + "b".repeat(TEXT_LIMIT)),
  );
  const file = await previewContent("/file", "file.txt", "text/plain", false, signal, TEXT_LIMIT);
  expect(file.truncated).toBe(true);
  expect(file.content).toBe("a".repeat(TEXT_LIMIT - 1));
});
