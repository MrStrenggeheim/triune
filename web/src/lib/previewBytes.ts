// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { authenticatedFetch } from "./identity";
import type { FileContentResponse } from "@/hooks/useFileContent";

export class PreviewUnavailable extends Error {}
export const PDF_CHUNK = 256 * 1024;
export const TEXT_LIMIT = 512 * 1024;
export interface PdfSource {
  url: string;
  etag: string;
  total: number;
  first: Uint8Array;
}

// Enforce the limit even when a proxy strips Content-Length or ignores Range.
async function boundedChunks(response: Response, limit: number, prefix: boolean) {
  const tooLarge = "Preview exceeds the safe read limit. Download the original.";
  if (!prefix && Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error(tooLarge);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing preview data");
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (size <= limit) {
      // eslint-disable-next-line no-await-in-loop -- Stop pulling as soon as the byte budget is exhausted.
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value.subarray(0, limit - size));
      size += value.length;
    }
  } finally {
    if (size > limit) await reader.cancel();
  }
  if (size > limit && !prefix) throw new Error(tooLarge);
  return { chunks, size };
}

export async function readPreviewBlob(response: Response, limit: number) {
  const { chunks } = await boundedChunks(response, limit, false);
  return new Blob(chunks, { type: response.headers.get("content-type") ?? "" });
}

async function boundedBody(response: Response, limit: number, prefix: boolean) {
  const { chunks, size } = await boundedChunks(response, limit, prefix);
  const bytes = new Uint8Array(Math.min(limit, size));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, size };
}

export async function readPreviewRange(
  url: string,
  start: number,
  stop: number,
  signal: AbortSignal,
  source?: PdfSource,
  fallbackLimit = 0,
  text = false,
) {
  const response = await authenticatedFetch(url, {
    signal,
    cache: "no-store",
    headers: {
      Range: `bytes=${start}-${stop - 1}`,
      ...(source ? { "If-Match": source.etag } : {}),
    },
  });
  if (!source && [502, 503].includes(response.status)) {
    await response.body?.cancel();
    throw new PreviewUnavailable("File preview unavailable");
  }
  if (
    response.status === 416 &&
    !source &&
    text &&
    response.headers.get("content-range") === "bytes */0"
  ) {
    await response.body?.cancel();
    return { bytes: new Uint8Array(), total: 0, etag: "" };
  }
  if (response.status === 200 && !source && fallbackLimit) {
    const length = Number(response.headers.get("content-length"));
    if (!text && length > fallbackLimit) {
      await response.body?.cancel();
      throw new Error("Server does not support partial preview. Download the original.");
    }
    const { bytes, size } = await boundedBody(response, fallbackLimit, text);
    return {
      bytes,
      total: text ? Math.max(size, Number.isSafeInteger(length) ? length : 0) : size,
      etag: "",
    };
  }
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
  const total = Number(match?.[3]);
  const end = Math.min(stop, total);
  const etag = response.headers.get("etag") ?? "";
  if (
    response.status !== 206 ||
    !Number.isSafeInteger(total) ||
    total <= start ||
    Number(match?.[1]) !== start ||
    Number(match?.[2]) !== end - 1 ||
    (!text && !/^"[^"]+"$/.test(etag)) ||
    (source && (total !== source.total || etag !== source.etag))
  ) {
    await response.body?.cancel();
    throw new Error(`File changed or range unavailable (${response.status}). Reopen the preview.`);
  }
  const { bytes } = await boundedBody(response, end - start, false);
  if (bytes.length !== end - start) throw new Error("Incomplete preview range");
  return { bytes, total, etag };
}

export async function previewContent(
  url: string,
  path: string,
  mime: string | null,
  pdf: boolean,
  signal: AbortSignal,
  limit: number,
): Promise<FileContentResponse & { pdfSource?: PdfSource }> {
  const { bytes, total, etag } = await readPreviewRange(
    url,
    0,
    pdf ? PDF_CHUNK : limit,
    signal,
    undefined,
    limit,
    !pdf,
  );
  const truncated = bytes.length < total;
  return {
    object: "session.environment.filesystem.file_content",
    path,
    content_type: pdf ? "application/pdf" : mime,
    bytes: total,
    encoding: pdf ? "base64" : "utf-8",
    content: pdf ? "" : new TextDecoder().decode(bytes, { stream: truncated }),
    truncated: !pdf && truncated,
    ...(pdf ? { pdfSource: { url, etag, total, first: bytes } } : {}),
  };
}
