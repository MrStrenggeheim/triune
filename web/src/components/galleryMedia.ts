// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { getOmnigentHostConfig } from "@/lib/host";
import { authenticatedFetch, subscribeIdentity } from "@/lib/identity";
import { readPreviewBlob } from "@/lib/previewBytes";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import { MAX_ATTACHMENT_PREVIEW_BYTES } from "./imageGallery";

const MAX_IMAGES = 32;
const MAX_BYTES = 48 * 1024 * 1024;
const RETAIN_MS = 2 * 60_000;
const media = new Map<
  string,
  { src: string; bytes: number; expires: ReturnType<typeof setTimeout> }
>();
const inFlight = new Map<string, { controller: AbortController; result: Promise<string> }>();
const decoded = new Set<string>();
let bytes = 0;
let authority = "";
let observingIdentity = false;
let fetcher = getOmnigentHostConfig().fetcher;

function evict(path: string) {
  const entry = media.get(path);
  if (!entry) return;
  media.delete(path);
  clearTimeout(entry.expires);
  bytes -= entry.bytes;
  decoded.delete(entry.src);
  URL.revokeObjectURL(entry.src);
}

function syncMediaAuthority() {
  if (!observingIdentity) {
    observingIdentity = true;
    subscribeIdentity(syncMediaAuthority);
  }
  const current = sessionMetadataAuthority();
  const nextFetcher = getOmnigentHostConfig().fetcher;
  if (current === authority && nextFetcher === fetcher) return;
  authority = current;
  fetcher = nextFetcher;
  for (const path of media.keys()) evict(path);
  for (const request of inFlight.values()) request.controller.abort();
  inFlight.clear();
  decoded.clear();
}

export function clearGalleryMedia(sessionId: string) {
  const prefix = `/v1/sessions/${encodeURIComponent(sessionId)}/`;
  for (const path of media.keys()) if (path.startsWith(prefix)) evict(path);
  for (const [path, request] of inFlight) {
    if (!path.startsWith(prefix)) continue;
    inFlight.delete(path);
    request.controller.abort();
  }
}

export function peekSessionImage(path: string) {
  if (!media.has(path)) return undefined;
  if (sessionMetadataAuthority() !== authority || getOmnigentHostConfig().fetcher !== fetcher)
    return undefined;
  return media.get(path)?.src;
}

export function cachedSessionImage(path: string) {
  syncMediaAuthority();
  const entry = media.get(path);
  if (!entry) return undefined;
  media.delete(path);
  media.set(path, entry);
  clearTimeout(entry.expires);
  entry.expires = setTimeout(() => evict(path), RETAIN_MS);
  return entry.src;
}

export function retainGalleryBlob(path: string, blob: Blob): string {
  const existing = cachedSessionImage(path);
  if (existing) return existing;
  const src = URL.createObjectURL(blob);
  media.set(path, { src, bytes: blob.size, expires: setTimeout(() => evict(path), RETAIN_MS) });
  bytes += blob.size;
  while (media.size > 1 && (media.size > MAX_IMAGES || bytes > MAX_BYTES)) {
    const oldest = media.keys().next().value;
    if (oldest) evict(oldest);
  }
  return src;
}

export function loadSessionImageSource(path: string): Promise<string> {
  const cached = cachedSessionImage(path);
  if (cached) return Promise.resolve(cached);
  const pending = inFlight.get(path);
  if (pending) return pending.result;
  const controller = new AbortController();
  const { signal } = controller;
  const result = authenticatedFetch(path, { signal })
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return readPreviewBlob(response, MAX_ATTACHMENT_PREVIEW_BYTES);
    })
    .then((blob) => {
      syncMediaAuthority();
      signal.throwIfAborted();
      return retainGalleryBlob(path, blob);
    })
    .finally(() => {
      if (inFlight.get(path)?.controller === controller) inFlight.delete(path);
    });
  inFlight.set(path, { controller, result });
  return result;
}

export function isDecodedGalleryImage(src: string) {
  return decoded.has(src);
}

export function markGalleryImageDecoded(src: string) {
  // Retain only URLs owned by this cache, so unmounted transcript elements
  // cannot leave stale borrowed URLs or large inline strings behind.
  if ([...media.values()].some((entry) => entry.src === src)) decoded.add(src);
}
