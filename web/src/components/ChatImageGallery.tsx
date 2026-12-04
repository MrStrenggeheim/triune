// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { isTempConvId } from "@/lib/tempConversationId";
import { subscribeIdentity } from "@/lib/identity";
import { getOmnigentHostConfig } from "@/lib/host";
import { ApiError, getSessionSlim, sessionMetadataAuthority } from "@/lib/sessionsApi";
import { clearGalleryMedia, markGalleryImageDecoded, retainGalleryBlob } from "./galleryMedia";
import { useConversationChatStore } from "@/workbench/ScopedChatStore";
import {
  galleryAttachmentSeeds,
  galleryImagesFromItems,
  galleryItemsFromBlocks,
  loadChatGallery,
  mergeGalleryImages,
  type GalleryImage,
} from "./imageGallery";

type GalleryStatus = "loading" | "ready" | "error" | "revoked";
type Publish = (images: GalleryImage[], status: GalleryStatus) => void;

export interface ChatGalleryScope {
  conversationId: string;
  load: (signal: AbortSignal) => Promise<GalleryImage[]>;
  seed?: () => GalleryImage[];
  watch?: (publish: Publish) => () => void;
  registerPreview?: (
    source: string,
    src: string,
    alt: string,
    itemId?: string | null,
    blob?: Blob,
  ) => () => void;
  preview?: (source: string) => string | undefined;
  authorizeOpen?: () => boolean | Promise<boolean>;
  retainOriginal?: (source: string, blob: Blob) => void;
  imageSource?: string;
  imageItemId?: string | null;
}

interface Entry {
  sessionId: string;
  images: GalleryImage[];
  local: GalleryImage[];
  status: GalleryStatus;
  listeners: Set<Publish>;
  pending?: AbortController;
  access?: AbortController;
  expires?: ReturnType<typeof setTimeout>;
}

const MAX_SESSIONS = 8;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const RETAIN_MS = 2 * 60_000;
const ACCESS_CHECK_MS = 15_000;
const entries = new Map<string, Entry>();
const denied = new Set<string>();
let authority = "";
let observingIdentity = false;
let fetcher = getOmnigentHostConfig().fetcher;

function publish(entry: Entry) {
  for (const listener of entry.listeners) listener(entry.images, entry.status);
}

function discard(key: string, entry: Entry, revoked = false) {
  entries.delete(key);
  entry.pending?.abort();
  entry.access?.abort();
  clearTimeout(entry.expires);
  entry.images = [];
  entry.local = [];
  if (revoked) {
    denied.add(key);
    if (denied.size > MAX_SESSIONS) denied.delete(denied.values().next().value!);
    clearGalleryMedia(entry.sessionId);
    entry.status = "revoked";
    publish(entry);
  }
}

function syncAuthority() {
  if (!observingIdentity) {
    observingIdentity = true;
    subscribeIdentity(syncAuthority);
  }
  const next = sessionMetadataAuthority();
  const nextFetcher = getOmnigentHostConfig().fetcher;
  if (next !== authority || nextFetcher !== fetcher) {
    authority = next;
    fetcher = nextFetcher;
    for (const [key, entry] of entries) discard(key, entry, true);
    denied.clear();
  }
  return authority;
}

function retain(key: string, entry: Entry) {
  clearTimeout(entry.expires);
  if (!entry.listeners.size) {
    entry.expires = setTimeout(() => discard(key, entry), RETAIN_MS);
  }
  let bytes = 0;
  let count = 0;
  for (const [candidate, value] of [...entries].reverse()) {
    if (value.listeners.size) continue;
    count += 1;
    bytes += [...value.images, ...value.local].reduce(
      (sum, image) => sum + 2 * (image.source.length + image.alt.length + image.id.length + 128),
      0,
    );
    if (count > MAX_SESSIONS || bytes > MAX_INDEX_BYTES) discard(candidate, value);
  }
}

function checkAccess(key: string, entry: Entry, sessionId: string) {
  if (entry.access) return;
  const controller = new AbortController();
  entry.access = controller;
  void getSessionSlim(sessionId, { signal: controller.signal })
    .catch((error: unknown) => {
      if (
        !controller.signal.aborted &&
        error instanceof ApiError &&
        [401, 403, 404].includes(error.status)
      ) {
        discard(key, entry, true);
      }
    })
    .finally(() => {
      if (entry.access === controller) entry.access = undefined;
    });
}

const GalleryContext = createContext<ChatGalleryScope | null>(null);
export const useChatImageGallery = () => useContext(GalleryContext);

/** Put this inside the conversation's source scope, around transcript previews only. */
export function ChatImageGalleryProvider({
  conversationId,
  children,
  imageSource,
  imageItemId,
}: {
  conversationId: string | null | undefined;
  children: ReactNode;
  imageSource?: string;
  imageItemId?: string | null;
}) {
  const store = useConversationChatStore();
  const scope = sessionMetadataAuthority();
  const value = useMemo<ChatGalleryScope | null>(() => {
    if (!conversationId || isTempConvId(conversationId)) return null;
    const key = JSON.stringify([scope, conversationId]);
    const capturedFetcher = getOmnigentHostConfig().fetcher;
    const valid = () =>
      syncAuthority() === scope && getOmnigentHostConfig().fetcher === capturedFetcher;
    const previews = new Map<symbol, GalleryImage & { src: string }>();
    let lastBlocks: ReturnType<typeof store.getState>["blocks"] | undefined;
    let items: ReturnType<typeof galleryItemsFromBlocks> = [];
    let attachments: GalleryImage[] = [];
    let extracted: Promise<GalleryImage[]> | undefined;
    const loadedItems = () => {
      const state = store.getState();
      if (state.conversationId !== conversationId) return [];
      if (state.blocks !== lastBlocks) {
        lastBlocks = state.blocks;
        items = galleryItemsFromBlocks(state.blocks);
        attachments = galleryAttachmentSeeds(conversationId, items);
        extracted = undefined;
      }
      return items;
    };
    const merged = (entry?: Entry) => mergeGalleryImages(entry?.images ?? [], entry?.local ?? []);
    const withMounted = (images: GalleryImage[]) => {
      const mounted = [...previews.values()].filter(
        (image) =>
          !images.some(
            (candidate) =>
              candidate.source === image.source &&
              (!image.itemId || image.itemId === candidate.itemId),
          ),
      );
      return mounted.length ? mergeGalleryImages(images, mounted) : images;
    };
    const refresh = (entry: Entry, local: GalleryImage[]) => {
      const windowItems = new Set(items.map((item) => item.id));
      entry.local = mergeGalleryImages(
        entry.local.filter((image) => !image.itemId || !windowItems.has(image.itemId)),
        local,
      );
    };
    return {
      conversationId,
      imageSource,
      imageItemId,
      load: (signal) => loadChatGallery(conversationId, signal),
      authorizeOpen() {
        if (!valid()) return false;
        if (!denied.has(key)) return true;
        return getSessionSlim(conversationId).then(
          () => valid() && (denied.delete(key), true),
          () => false,
        );
      },
      retainOriginal(source, blob) {
        if (
          valid() &&
          !denied.has(key) &&
          source.startsWith(`/v1/sessions/${encodeURIComponent(conversationId)}/`)
        ) {
          retainGalleryBlob(source, blob);
        }
      },
      registerPreview(source, src, alt, itemId, blob) {
        const handle = Symbol();
        if (blob && source.startsWith("/v1/") && valid() && !denied.has(key)) {
          markGalleryImageDecoded(retainGalleryBlob(source, blob));
        }
        previews.set(handle, {
          id: `preview:${previews.size}:${itemId ?? ""}`,
          source,
          src,
          alt,
          itemId,
          sessionId: conversationId,
        });
        return () => {
          previews.delete(handle);
        };
      },
      preview(source) {
        if (
          sessionMetadataAuthority() !== scope ||
          getOmnigentHostConfig().fetcher !== capturedFetcher
        )
          return undefined;
        return [...previews.values()].find((image) => image.source === source)?.src;
      },
      seed() {
        if (!valid()) return [];
        loadedItems();
        return withMounted(mergeGalleryImages(merged(entries.get(key)), attachments));
      },
      watch(listener) {
        if (!valid()) {
          listener([], "revoked");
          return () => {};
        }
        const retained = entries.get(key);
        const entry: Entry = retained ?? {
          sessionId: conversationId,
          images: [],
          local: [],
          status: "loading",
          listeners: new Set(),
        };
        entries.delete(key);
        entries.set(key, entry);
        clearTimeout(entry.expires);
        let seedVersion = 0;
        const emit: Publish = (_images, status) =>
          listener(status === "revoked" ? [] : withMounted(merged(entry)), status);
        entry.listeners.add(emit);
        const refreshSeed = () => {
          const version = ++seedVersion;
          if (!valid() || entries.get(key) !== entry) return;
          const loaded = loadedItems();
          // During lexer startup preserve known Markdown entries and publish attachments now.
          entry.local = mergeGalleryImages(entry.local, attachments);
          emit(entry.images, entry.status);
          extracted ??= galleryImagesFromItems(conversationId, loaded);
          void extracted.then(
            (images) => {
              if (version !== seedVersion || entries.get(key) !== entry) return;
              refresh(entry, images);
              emit(entry.images, entry.status);
            },
            () => {
              // The authorized history loader reports lexer failures and offers retry.
              extracted = undefined;
            },
          );
        };
        refreshSeed();
        const unsubscribe = store.subscribe((state, previous) => {
          if (state.blocks !== previous.blocks && state.conversationId === conversationId)
            refreshSeed();
        });
        if (retained) checkAccess(key, entry, conversationId);
        const check = () => {
          if (valid() && entries.get(key) === entry) checkAccess(key, entry, conversationId);
        };
        const timer = setInterval(check, ACCESS_CHECK_MS);
        window.addEventListener("focus", check);
        if (!entry.pending && entry.status !== "ready") {
          const controller = new AbortController();
          entry.pending = controller;
          entry.status = "loading";
          publish(entry);
          void loadChatGallery(conversationId, controller.signal, (page) => {
            if (!valid() || controller.signal.aborted) return;
            entry.images = mergeGalleryImages(page, entry.images);
            publish(entry);
            retain(key, entry);
          })
            .then(
              (images) => {
                if (!valid() || controller.signal.aborted) return;
                entry.images = images;
                entry.status = "ready";
                publish(entry);
                retain(key, entry);
              },
              (error: unknown) => {
                if (controller.signal.aborted) return;
                if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
                  discard(key, entry, true);
                } else {
                  entry.status = "error";
                  publish(entry);
                }
              },
            )
            .finally(() => {
              if (entry.pending === controller) entry.pending = undefined;
            });
        }
        return () => {
          ++seedVersion;
          unsubscribe();
          clearInterval(timer);
          window.removeEventListener("focus", check);
          entry.listeners.delete(emit);
          if (entries.get(key) === entry) retain(key, entry);
        };
      },
    };
  }, [conversationId, imageSource, imageItemId, scope, store]);
  return <GalleryContext.Provider value={value}>{children}</GalleryContext.Provider>;
}
