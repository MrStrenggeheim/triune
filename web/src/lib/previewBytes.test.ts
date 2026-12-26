// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { expect, it, vi } from "vitest";
import { authenticatedFetch } from "./identity";
import { previewContent, readPreviewRange, PDF_CHUNK, TEXT_LIMIT } from "./previewBytes";

vi.mock("./identity", () => ({ authenticatedFetch: vi.fn() }));
const fetchBytes = vi.mocked(authenticatedFetch);
const signal = new AbortController().signal;
const total = 250 * 1024 * 1024;
const etag = '"v1"';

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
