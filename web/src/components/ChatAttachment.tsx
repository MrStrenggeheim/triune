// Modified for Triune.
import { useMediaBatch, mediaPreviewSize } from "./MediaBatch";
import { SplitDirection } from "@/workbench/dockViewport";
import "./chatAttachment.css";
import { parseSessionFileSource } from "@/lib/remoteImagePolicy";
import { useRebasePath } from "@/lib/routing";
import {
  attachmentFilename,
  attachmentLink,
  attachmentMetadataQuery,
} from "@/workbench/attachmentFiles";
import { absoluteWorkspacePath, isAbsoluteComposerPath } from "@/lib/composerContext";
import type { Host } from "@/hooks/useHosts";
import type { Session } from "@/lib/types";
import { conversationDisplayLabel } from "@/shell/sidebarNav";
import type { OpenFileOptions } from "@/shell/FileViewerContext";
import { normalizeAttachmentContent, type ChatAttachmentContent } from "@/lib/chatAttachments";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type ContextType,
  type ReactElement,
  type ReactNode,
} from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { OperationStatus } from "@/components/ui/loading";
import { fetchChatFileLocation } from "@/lib/chatFileReferences";
import {
  CopyIcon,
  DownloadIcon,
  FolderSearchIcon,
  Link2Icon,
  PanelRightIcon,
  PanelsTopLeftIcon,
  PaperclipIcon,
  PlayIcon,
} from "lucide-react";
import { authenticatedFetch } from "@/lib/identity";
import { apiErrorFromResponse } from "@/lib/sessionsApi";
import { downloadBlob } from "@/lib/explorerOperations";
import { toast } from "@/lib/notifications";
import { copyText } from "@/lib/clipboard";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { buttonLabel, TooltipButton } from "@/components/ui/tooltip";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { WorkspaceFileIcon } from "@/shell/WorkspaceFileIcon";
import { cn } from "@/lib/utils";
import {
  fitImagePreviewSize,
  useImagePreviewSize,
  useLightbox,
  ZoomableImage,
} from "./ImageLightbox";
import { useChatImageGallery } from "./ChatImageGallery";
import {
  galleryAttachmentSource,
  isAttachmentVideo,
  MAX_ATTACHMENT_PREVIEW_BYTES,
} from "./imageGallery";
import { formatBytes } from "@/shell/fileStatusUtils";
import { useSourceViewId } from "@/workbench/viewCommands";

export const ChatAttachmentContext = createContext<{
  sessionId: string | null;
  itemId: string | null;
}>({ sessionId: null, itemId: null });
export type AttachmentContent = ChatAttachmentContent;

/** Persist this identity in the dock; never replace it with a live filesystem path. */
export interface AttachmentPreviewRequest {
  sourceViewId?: string;
  sessionId: string;
  itemId?: string | null;
  reference?: string;
  attachment?: AttachmentContent;
  filename?: string;
  fileOptions?: OpenFileOptions;
}

export type AttachmentPreviewPlacement = "beside" | "tab" | "default";

export const AttachmentPreviewContext = createContext<{
  /** Resolve the default placement from the file opening preference. */
  openAttachment?: (
    request: AttachmentPreviewRequest,
    options?: { placement: AttachmentPreviewPlacement },
  ) => void;
  canOpenAttachment?: (
    request: AttachmentPreviewRequest,
    placement: AttachmentPreviewPlacement,
  ) => boolean;
  /** Optional availability veto; the Reveal endpoint authorizes the captured origin. */
  canRevealAttachment?: (request: AttachmentPreviewRequest) => boolean;
  /** Resolve the captured location, guard Explorer reuse and report failures. */
  revealAttachment?: (request: AttachmentPreviewRequest) => void | Promise<void>;
}>({});

interface FilePreviewActions {
  openBeside?: () => void;
  openTab?: () => void;
  reveal?: () => void;
  path?: string;
  link?: () => string;
  download?: () => void;
  downloading?: boolean;
}

function hasFilePreviewActions(actions: FilePreviewActions) {
  return !!(
    actions.openBeside ||
    actions.openTab ||
    actions.reveal ||
    actions.path ||
    actions.link ||
    actions.download
  );
}

/** File cards and chips share context actions on right-click, long press and Shift+F10. */
export function FilePreviewMenu({
  children,
  actions,
  onOpenChange,
}: {
  children: ReactElement;
  actions: FilePreviewActions;
  onOpenChange?: (open: boolean) => void;
}) {
  const direction = useContext(SplitDirection);
  if (!hasFilePreviewActions(actions)) return children;
  const items = (
    <>
      {actions.openBeside && direction && (
        <ContextMenuItem onSelect={actions.openBeside}>
          <PanelRightIcon className={direction === "bottom" ? "rotate-90" : undefined} />
          {direction === "bottom" ? "Open below chat" : "Open beside chat"}
        </ContextMenuItem>
      )}
      {actions.openTab && (
        <ContextMenuItem onSelect={actions.openTab}>
          <PanelsTopLeftIcon /> Open as tab
        </ContextMenuItem>
      )}
      {actions.reveal && (
        <ContextMenuItem onSelect={actions.reveal}>
          <FolderSearchIcon /> Reveal in Finder
        </ContextMenuItem>
      )}
      {actions.path && (
        <ContextMenuItem
          onSelect={() =>
            void copyText(actions.path!).then(
              () => toast.success("Copied path"),
              () => toast.error("Couldn't copy the path"),
            )
          }
        >
          <CopyIcon /> Copy path
        </ContextMenuItem>
      )}
      {actions.link && (
        <ContextMenuItem
          onSelect={async () => {
            try {
              await copyText(actions.link!());
              toast.success("Link copied");
            } catch {
              toast.error("Couldn't copy the link");
            }
          }}
        >
          <Link2Icon /> Copy link
        </ContextMenuItem>
      )}
      {actions.download && (
        <ContextMenuItem disabled={actions.downloading} onSelect={actions.download}>
          <DownloadIcon /> Download
        </ContextMenuItem>
      )}
    </>
  );
  return (
    <ContextMenu onOpenChange={onOpenChange}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>{items}</ContextMenuContent>
    </ContextMenu>
  );
}

type FileOrigin =
  | { kind: "chat"; sessionId: string | null }
  | { kind: "workspace"; path: string; hostId?: string | null; saved?: boolean }
  | { kind: "attachment" };

/** Follow names already loaded by the chat and host picker without fetching per file. */
function useFileDescription(origin: FileOrigin) {
  const client = useContext(QueryClientContext);
  const sessionId = origin.kind === "chat" ? origin.sessionId : null;
  const hostId = origin.kind === "workspace" ? origin.hostId : null;
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!client || (!sessionId && !hostId)) return () => {};
      return client.getQueryCache().subscribe(({ query, type }) => {
        if (type !== "updated" && type !== "removed" && type !== "added") return;
        const [key, id] = query.queryKey;
        if ((key === "session" && sessionId && id === sessionId) || (key === "hosts" && hostId))
          notify();
      });
    },
    [client, sessionId, hostId],
  );
  const readName = () => {
    if (sessionId) {
      const session = client?.getQueryData<Session>(["session", sessionId]);
      if (!session) return undefined;
      return conversationDisplayLabel({
        id: sessionId,
        title: session.title,
        labels: session.labels ?? {},
      });
    }
    if (hostId) {
      for (const includeSandbox of [true, false]) {
        const hosts = client?.getQueryData<Host[]>(["hosts", { includeSandbox }]);
        const host = hosts?.find((row) => row.host_id === hostId);
        if (host?.name) return host.name;
      }
      return hostId;
    }
    return undefined;
  };
  const name = useSyncExternalStore(subscribe, readName, readName);
  if (origin.kind === "chat") return name ? `Chat attachment · ${name}` : "Chat attachment";
  if (origin.kind === "attachment") return "Attachment";
  const source = origin.saved ? "Workspace file (saved copy)" : "Workspace file";
  return `${source} · ${name ? `${name}:` : ""}${origin.path}`;
}

function FileReferenceButton({
  origin,
  filename,
  size,
  children,
  ...props
}: ComponentPropsWithoutRef<"button"> & {
  origin: FileOrigin;
  filename: string;
  size?: string | null;
}) {
  const description = useFileDescription(origin);
  return (
    <TooltipButton
      {...props}
      type="button"
      aria-description={description}
      tooltip={filename}
      tooltipDescription={description}
    >
      {children}
      {origin.kind === "chat" && (
        <PaperclipIcon
          aria-hidden
          className="pointer-events-none size-3.5 shrink-0 self-center text-muted-foreground"
        />
      )}
      {size && (
        <span className="chat-attachment-size ml-auto shrink-0 pl-1 text-xs font-normal text-muted-foreground">
          {size}
        </span>
      )}
    </TooltipButton>
  );
}

/** Inline file label with a filename fallback and the origin of the opened file. */
export function InlineFileReference({
  path,
  filename = path.split(/[\\/]/).at(-1) || "Attachment",
  hostId,
  origin,
  children,
  mimeType,
  className,
  contextRelative = false,
  ...props
}: ComponentPropsWithoutRef<"button"> & {
  path: string;
  filename?: string;
  hostId?: string | null;
  origin?: FileOrigin;
  mimeType?: string;
  contextRelative?: boolean;
}) {
  return (
    <FileReferenceButton
      {...props}
      origin={origin ?? { kind: "workspace", path, hostId }}
      filename={filename}
      className={cn(
        "surface-chip not-prose inline-flex max-w-full items-baseline gap-1.5 rounded-md border border-border/60 px-1.5 py-0.5 align-baseline text-sm leading-none text-foreground",
        contextRelative && "text-[1em]",
        className,
      )}
    >
      <WorkspaceFileIcon path={filename} mimeType={mimeType} className="self-center" />
      <span className="truncate leading-normal">{buttonLabel(children) || filename}</span>
    </FileReferenceButton>
  );
}

/** The same context-relative sizing as ordinary Streamdown inline code. */
export function InlinePathCode({ className, ...props }: ComponentPropsWithoutRef<"code">) {
  return (
    <code
      {...props}
      data-streamdown="inline-code"
      className={cn("rounded bg-muted px-1.5 py-0.5 font-mono text-[0.875em]", className)}
    />
  );
}

function useObjectUrl(blob: Blob | undefined) {
  const [value, setValue] = useState<{ blob: Blob; url: string }>();
  useEffect(() => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    setValue({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return value?.blob === blob ? value?.url : undefined;
}

export function useAttachmentResource(
  {
    sessionId,
    attachment: rawAttachment,
    reference,
    itemId,
    filename: requestedFilename,
  }: Omit<AttachmentPreviewRequest, "sessionId"> & { sessionId: string | null },
  {
    preview = false,
    loadImages = false,
    requireMetadata = false,
    deferPreview,
  }: {
    preview?: boolean;
    loadImages?: boolean;
    requireMetadata?: boolean;
    deferPreview?: (name: string, mime?: string) => boolean;
  } = {},
) {
  const gallery = useChatImageGallery();
  const attachment = normalizeAttachmentContent(rawAttachment);
  const filenameHint =
    attachment?.filename ?? requestedFilename ?? reference?.split(/[\\/]/).at(-1) ?? "Attachment";
  const storedReference = reference ? parseSessionFileSource(reference) : null;
  const foreignReference = !!storedReference && storedReference.sessionId !== sessionId;
  const fileId =
    attachment?.file_id ??
    (storedReference && !foreignReference ? storedReference.fileId : undefined);
  const base = `/v1/sessions/${encodeURIComponent(sessionId ?? "")}`;
  const url = fileId?.startsWith("pending:")
    ? undefined
    : fileId
      ? `${base}/resources/files/${encodeURIComponent(fileId)}/content`
      : reference && itemId && !storedReference
        ? `${base}/attachments/references/${encodeURIComponent(itemId)}?${new URLSearchParams({ path: reference })}`
        : undefined;
  const inline = attachment?.image_url ?? attachment?.file_data;
  const workspaceReference = !!reference && !!itemId && !fileId && !storedReference;
  const metadata = useQuery({
    ...attachmentMetadataQuery(sessionId ?? "", fileId ?? ""),
    enabled: !!sessionId && !!fileId && !fileId.startsWith("pending:"),
  });
  const filename = attachmentFilename(metadata.data?.name ?? filenameHint);
  const image =
    /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i.test(filename) || inline?.startsWith("data:image/");
  const video = isAttachmentVideo(filename, inline);
  const previewUrl =
    url && sessionId && deferPreview?.(filename, metadata.data?.metadata.content_type ?? undefined)
      ? url
      : undefined;
  const content = useQuery({
    queryKey: ["chat-attachment-bytes", sessionId, fileId ?? itemId, reference, inline],
    enabled:
      ((!!url && !!sessionId) || !!inline?.startsWith("data:")) &&
      (!requireMetadata || metadata.isSuccess) &&
      (!deferPreview || !fileId || metadata.isSuccess) &&
      ((loadImages && (image || video)) || (preview && !previewUrl)),
    retry: false,
    gcTime: 30_000,
    staleTime: workspaceReference ? 0 : Infinity,
    queryFn: async ({ signal }) => {
      let response: Response;
      if (url) response = await authenticatedFetch(url, { signal });
      else if (inline?.startsWith("data:")) {
        const match = inline.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/);
        if (!match || match[2].length > 70 * 1024 * 1024)
          throw new Error("Invalid inline attachment");
        response = new Response(
          Uint8Array.from(atob(match[2]), (char) => char.charCodeAt(0)),
          { headers: { "Content-Type": match[1] } },
        );
      } else throw new Error("This attachment has no accessible content.");
      if (!response.ok) throw await apiErrorFromResponse(response);
      if (Number(response.headers.get("Content-Length")) > MAX_ATTACHMENT_PREVIEW_BYTES)
        throw new Error("Preview exceeds 50 MB. Download from Files instead.");
      const blob = await response.blob();
      if (blob.size > MAX_ATTACHMENT_PREVIEW_BYTES) throw new Error("Preview exceeds 50 MB.");
      signal.throwIfAborted();
      if (image && url && gallery?.conversationId === sessionId)
        gallery.retainOriginal?.(url, blob);
      return blob;
    },
  });
  const blobUrl = useObjectUrl(content.data);
  const error = attachment?.error ? new Error(attachment.error) : (content.error ?? metadata.error);
  async function download() {
    try {
      const blob =
        !workspaceReference && content.data
          ? content.data
          : (await content.refetch({ throwOnError: true })).data;
      if (!blob) throw new Error("The file is unavailable. Retry opening it.");
      downloadBlob(blob, filename);
    } catch (failure) {
      toast.error("Could not download attachment", { description: String(failure) });
    }
  }
  const available = !!url || !!inline?.startsWith("data:");
  const size =
    metadata.data || content.data
      ? formatBytes(content.data?.size ?? metadata.data!.metadata.bytes)
      : null;
  return {
    attachment,
    filename,
    fileId,
    storedReference,
    previewUrl,
    available,
    image,
    video,
    metadata,
    content,
    blobUrl,
    error,
    download,
    size,
    resourceKey: JSON.stringify([sessionId, fileId ?? itemId, reference]),
  };
}

/** One authenticated file surface for uploads, agent artifacts and captured Markdown references. */
export function ChatAttachment({
  sessionId,
  attachment: rawAttachment,
  reference,
  itemId,
  compact = false,
  requireMetadata = false,
  fileOptions,
  label,
  showUnavailable = false,
  unresolvedFallback,
}: {
  sessionId: string | null;
  attachment?: AttachmentContent;
  reference?: string;
  itemId?: string | null;
  compact?: boolean;
  /** Authored cards must resolve their message-scoped source before rendering or fetching bytes. */
  requireMetadata?: boolean;
  fileOptions?: OpenFileOptions;
  /** Preserve an authored Markdown caption independently of captured file metadata. */
  label?: ReactNode;
  showUnavailable?: boolean;
  /** Implicit prose stays unchanged until its captured reference resolves to a file. */
  unresolvedFallback?: ReactNode;
}) {
  const batched = useMediaBatch();
  const rebase = useRebasePath();
  const lightbox = useLightbox();
  const gallery = useChatImageGallery();
  const [videoSize, setVideoSize] = useState<{ src: string; width: number; height: number }>();
  const [menuOpen, setMenuOpen] = useState(false);
  const [failedImage, setFailedImage] = useState<string>();
  const storedReference = reference ? parseSessionFileSource(reference) : null;
  const liveWorkspaceFile =
    !!reference && !!itemId && !!sessionId && !storedReference && !rawAttachment?.file_id;
  const resolveWorkspace = liveWorkspaceFile && (compact || requireMetadata);
  const location = useQuery({
    queryKey: ["chat-file-location", sessionId, itemId, reference],
    enabled: resolveWorkspace,
    queryFn: ({ signal }) => fetchChatFileLocation(sessionId!, itemId!, reference!, signal),
    staleTime: 30_000,
    retry: false,
  });
  const workspaceResolved =
    location.isSuccess && (location.data.kind === "file" || location.data.kind === "captured");
  const previewContext = useContext(AttachmentPreviewContext);
  const resource = useAttachmentResource(
    { sessionId, attachment: rawAttachment, reference, itemId },
    {
      preview: menuOpen && liveWorkspaceFile && (!resolveWorkspace || workspaceResolved),
      loadImages: !compact && (!resolveWorkspace || workspaceResolved),
      requireMetadata: requireMetadata && !liveWorkspaceFile,
    },
  );
  const {
    attachment,
    filename,
    fileId,
    available,
    image,
    video,
    metadata,
    content,
    blobUrl,
    error,
    download,
    size: storedSize,
  } = resource;
  const size =
    location.data?.kind === "file" && location.data.bytes != null
      ? formatBytes(location.data.bytes)
      : storedSize;
  const media = !compact && (image || video);
  const preview = useImagePreviewSize(blobUrl);
  const fittedSize = video && videoSize?.src === blobUrl ? videoSize : preview.size;
  const mediaSize = failedImage !== blobUrl ? mediaPreviewSize(fittedSize, batched) : undefined;
  const mediaWidth = mediaSize ? `calc(${mediaSize.width}px + 2px)` : "160px";
  const mediaStageHeight = batched ? "var(--media-batch-height, 256px)" : undefined;
  const sourceViewId = useSourceViewId();
  const request: AttachmentPreviewRequest = {
    sourceViewId,
    sessionId: sessionId ?? "",
    attachment,
    reference,
    itemId,
    filename,
    ...(fileOptions ? { fileOptions } : {}),
  };
  const canOpen = (placement: AttachmentPreviewPlacement) =>
    !!sessionId &&
    available &&
    !attachment?.error &&
    !!previewContext.openAttachment &&
    previewContext.canOpenAttachment?.(request, placement) !== false;
  const openDock = (placement: AttachmentPreviewPlacement) => {
    if (canOpen(placement)) previewContext.openAttachment?.(request, { placement });
  };
  const menuActions: FilePreviewActions = {
    openBeside: canOpen("beside") ? () => openDock("beside") : undefined,
    openTab: canOpen("tab") ? () => openDock("tab") : undefined,
    reveal: canRevealAttachment(request, resource, previewContext)
      ? () => {
          if (canRevealAttachment(request, resource, previewContext))
            void previewContext.revealAttachment?.(request);
        }
      : undefined,
    path: reference && !resource.storedReference ? reference : undefined,
    link:
      sessionId &&
      available &&
      !attachment.error &&
      !fileId?.startsWith("pending:") &&
      !resource.metadata.isError &&
      (fileId || (itemId && (!reference || location.data?.kind === "captured")))
        ? () => attachmentLink(request, filename, rebase)
        : undefined,
    download: compact && available && !attachment?.error ? () => void download() : undefined,
    downloading: content.isFetching,
  };
  const openPreview = () => openDock("default");
  const openVideo = (trigger: HTMLButtonElement) => {
    if (!blobUrl) return;
    const source = sessionId
      ? galleryAttachmentSource(sessionId, attachment, reference, itemId)
      : undefined;
    const message = trigger.closest<HTMLElement>("[data-search-item-id], [data-user-message-id]");
    const occurrences = Array.from(
      message?.querySelectorAll<HTMLButtonElement>("[data-gallery-video]") ?? [],
    ).filter((button) => button.dataset.galleryVideo === trigger.dataset.galleryVideo);
    lightbox.open({
      kind: "video",
      src: blobUrl,
      source,
      alt: filename,
      filename,
      itemId: itemId ?? message?.dataset.searchItemId ?? message?.dataset.userMessageId,
      occurrence: fileId ? Math.max(0, occurrences.indexOf(trigger)) : undefined,
      gallery: source && gallery?.conversationId === sessionId ? gallery : null,
      blob: content.data,
      download,
    });
  };
  const lastError = useRef<unknown>(null);
  useEffect(() => {
    if (compact && error && menuOpen && lastError.current !== error) {
      lastError.current = error;
      toast.error(`Could not open ${filename}`, { description: error.message });
    }
  }, [compact, error, menuOpen, filename]);
  if (resolveWorkspace && !workspaceResolved) {
    const fallback = unresolvedFallback ?? <InlinePathCode>{label ?? reference}</InlinePathCode>;
    if (showUnavailable && (location.isError || location.data?.kind === "missing")) {
      return (
        <span>
          {fallback}{" "}
          <span role="alert" className="text-xs text-destructive">
            Workspace file unavailable.
          </span>
        </span>
      );
    }
    return fallback;
  }
  if (
    requireMetadata &&
    !liveWorkspaceFile &&
    (!available || !metadata.isSuccess || attachment.error)
  )
    return unresolvedFallback ?? null;
  const workspace = location.data?.workspace;
  const origin: FileOrigin =
    fileId && !fileId.startsWith("pending:")
      ? { kind: "chat", sessionId }
      : reference && !storedReference
        ? {
            kind: "workspace",
            path: isAbsoluteComposerPath(reference)
              ? reference
              : (absoluteWorkspacePath(location.data?.path ?? reference, workspace?.root) ??
                reference),
            hostId: workspace?.host_id,
            saved: location.data?.kind === "captured",
          }
        : { kind: "attachment" };
  return (
    <FilePreviewMenu actions={menuActions} onOpenChange={setMenuOpen}>
      <span
        className={
          compact
            ? "not-prose inline"
            : cn(
                "not-prose my-2 flex w-fit min-w-0 max-w-full flex-col rounded-lg border border-border bg-background",
                media &&
                  "chat-attachment-media @container/attachment min-w-[min(100%,144px)] wrap-anywhere",
                batched && "my-0 shrink-0",
              )
        }
        style={
          media
            ? {
                width: batched
                  ? `var(--media-batch-width, ${mediaWidth})`
                  : mediaSize
                    ? mediaWidth
                    : undefined,
              }
            : undefined
        }
        data-media-preview={
          media && batched
            ? mediaSize
              ? mediaSize.width / mediaSize.height
              : 160 / 256
            : undefined
        }
        data-testid="chat-attachment"
        data-media-fitted-height={mediaSize && batched ? fittedSize?.height : undefined}
      >
        {!compact && image && blobUrl && failedImage !== blobUrl && (
          <span className="chat-attachment-stage flex min-w-0 max-w-full items-center justify-center overflow-hidden rounded-t-lg">
            <ZoomableImage
              src={blobUrl}
              alt={filename}
              gallerySource={
                sessionId
                  ? galleryAttachmentSource(sessionId, attachment, reference, itemId)
                  : undefined
              }
              galleryItemId={itemId}
              gallerySessionId={sessionId}
              galleryBlob={content.data}
              className="block h-auto max-h-64 max-w-full object-contain"
              style={{ width: batched ? "100%" : preview.size?.width, maxHeight: mediaStageHeight }}
              onLoad={preview.onLoad}
              onError={() => setFailedImage(blobUrl)}
            />
          </span>
        )}
        {!compact && video && blobUrl && (
          <span className="chat-attachment-stage flex items-center justify-center overflow-hidden rounded-t-lg">
            <TooltipButton
              type="button"
              aria-label={`Open video: ${filename}`}
              data-gallery-video={fileId ?? ""}
              className="relative inline-flex min-w-0 max-w-full overflow-hidden"
              onClick={(event) => openVideo(event.currentTarget)}
            >
              <video
                src={blobUrl}
                muted
                playsInline
                preload="metadata"
                aria-hidden="true"
                className="block h-auto max-h-64 max-w-full object-contain"
                style={{ width: batched ? "100%" : undefined, maxHeight: mediaStageHeight }}
                onLoadedMetadata={(event) => {
                  const { videoWidth, videoHeight } = event.currentTarget;
                  const fittedVideo = fitImagePreviewSize(videoWidth, videoHeight);
                  if (fittedVideo) setVideoSize({ src: blobUrl, ...fittedVideo });
                }}
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 grid place-items-center"
              >
                <span className="rounded-full bg-background/80 p-2 text-foreground shadow-sm ring-1 ring-foreground/10 backdrop-blur-xs">
                  <PlayIcon className="size-5" />
                </span>
              </span>
            </TooltipButton>
          </span>
        )}
        {compact ? (
          <InlineFileReference
            contextRelative
            path={reference ?? filename}
            origin={origin}
            filename={filename}
            mimeType={metadata.data?.metadata.content_type}
            onClick={openPreview}
            disabled={!canOpen("default")}
          >
            {label}
          </InlineFileReference>
        ) : (
          <span className="chat-attachment-footer flex min-w-0 items-center rounded-b-lg">
            <FileReferenceButton
              aria-label={filename}
              origin={origin}
              filename={filename}
              size={size}
              className="flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-md text-left text-sm font-semibold enabled:hover:text-link"
              disabled={!canOpen("default")}
              onClick={openPreview}
            >
              <span className="chat-attachment-file-icon flex size-7 shrink-0 items-center justify-center rounded-md bg-muted">
                <WorkspaceFileIcon
                  path={filename}
                  mimeType={metadata.data?.metadata.content_type}
                  className="size-5"
                />
              </span>
              <span className="truncate">{filename}</span>
            </FileReferenceButton>
            <HeaderActionButton
              toolbar
              aria-label={`Download ${filename}`}
              tooltip="Download"
              disabled={!available || !!attachment?.error || content.isFetching}
              onClick={() => void download()}
            >
              <DownloadIcon />
            </HeaderActionButton>
          </span>
        )}
        {content.isFetching && (
          <OperationStatus className={compact ? "sr-only" : "text-xs"}>
            Loading file…
          </OperationStatus>
        )}
        {blobUrl && failedImage === blobUrl && (
          <span role="alert" className="text-xs text-destructive">
            This image could not be decoded. Download the original to open it.
          </span>
        )}
        {error && !compact && (
          <span role="alert" className="text-xs text-destructive">
            {error.message}{" "}
            <TooltipButton
              type="button"
              className="underline"
              onClick={() => {
                void content.refetch();
                if (fileId) void metadata.refetch();
              }}
            >
              Retry
            </TooltipButton>
          </span>
        )}
        {!available && !attachment?.error && (
          <span className="text-xs text-muted-foreground">
            {fileId?.startsWith("pending:")
              ? "Uploading…"
              : "File is not attached. Ask the agent to use triune attach-file."}
          </span>
        )}
      </span>
    </FilePreviewMenu>
  );
}

type AttachmentResource = ReturnType<typeof useAttachmentResource>;

function canRevealAttachment(
  request: AttachmentPreviewRequest,
  resource: AttachmentResource,
  context: ContextType<typeof AttachmentPreviewContext>,
) {
  return (
    !!request.itemId &&
    !!request.reference &&
    !resource.storedReference &&
    !!resource.content.data &&
    !resource.error &&
    !!context.revealAttachment &&
    context.canRevealAttachment?.(request) !== false
  );
}

export function ScopedChatAttachment({ reference }: { reference: string }) {
  const { sessionId, itemId } = useContext(ChatAttachmentContext);
  return <ChatAttachment sessionId={sessionId} itemId={itemId} reference={reference} compact />;
}
