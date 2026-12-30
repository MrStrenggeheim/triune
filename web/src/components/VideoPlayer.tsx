import { HeaderActionButton } from "@/components/HeaderActionButton";
// Modified for Triune.
import { ContentSkeleton, OperationStatus } from "@/components/ui/loading";
import { useEffect, useId, useRef, useState } from "react";
import {
  DownloadIcon,
  ExternalLinkIcon,
  PanelRightCloseIcon,
  PanelRightIcon,
  PlayIcon,
  VideoIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { TooltipButton, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  downloadWorkspaceFile,
  fetchWorkspaceFileBlob,
  workspaceFileUrl,
  useFileContent,
} from "@/hooks/useFileContent";
import { useWorkbenchWorkspace } from "@/lib/workbenchWorkspace";
import { getCurrentUserId } from "@/lib/identity";
import { getTriuneHostConfig, isHostRoutingEnabled } from "@/lib/host";
import { isAndroidShell, isIOSShell } from "@/lib/nativeBridge";
import { withBasePath } from "@/lib/basePath";
import { showToast } from "@/components/ui/toast";
import { followLinkWithPopupFallback } from "@/lib/openLinkInApp";
import { cn } from "@/lib/utils";
import { formatVideoTime } from "@/lib/video";
import { parseVideoChapters, type VideoChapter } from "@/lib/videoChapters";

type VideoSource = { conversationId: string; path: string } | { src: string };
export type VideoPlayerProps = VideoSource & {
  title: string;
  reloadRevision?: number;
  className?: string;
  compact?: boolean;
  onOpenFile?: () => void;
};

/** Reset playback and release media when a transcript slot or file tab changes source. */
export function VideoPlayer(props: VideoPlayerProps) {
  const key = "src" in props ? props.src : `${props.conversationId}:${props.path}`;
  return <VideoPlayerContent key={key} {...props} />;
}

function VideoPlayerContent(props: VideoPlayerProps) {
  const { title, className, compact = false, onOpenFile } = props;
  const remoteSrc = "src" in props ? props.src : undefined;
  const conversationId = "conversationId" in props ? props.conversationId : undefined;
  const path = "path" in props ? props.path : undefined;
  const workspace = useWorkbenchWorkspace();
  function downloadRecording(annotations = false) {
    if (!path || (!conversationId && !workspace)) return;
    const target = annotations ? `${path}.chapters.vtt` : path;
    void downloadWorkspaceFile(conversationId || undefined, target, workspace ?? undefined).catch(
      () =>
        showToast(annotations ? "Unable to download annotations." : "Unable to download video."),
    );
  }
  const reloadRevision = props.reloadRevision ?? 0;
  const previousRevision = useRef(reloadRevision);
  const [requested, setRequested] = useState(false);
  useEffect(() => {
    if (previousRevision.current === reloadRevision) return;
    previousRevision.current = reloadRevision;
    setRequested(true);
  }, [reloadRevision]);
  const [blobSrc, setBlobSrc] = useState<string>();
  const src = requested ? (remoteSrc ?? blobSrc) : undefined;
  const [failed, setFailed] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState<number | null>(null);
  const [wide, setWide] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(true);
  const actionsId = useId();
  const cardRef = useRef<HTMLSpanElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const pendingSeek = useRef<number | null>(null);
  const chapterQuery = useFileContent(conversationId, path ? `${path}.chapters.vtt` : null, {
    retry: false,
  });
  const chapterContent = chapterQuery.data;
  const [chapters, setChapters] = useState<VideoChapter[]>([]);
  useEffect(() => {
    if (chapterQuery.isError) return;
    if (chapterContent?.encoding !== "utf-8" || chapterContent.truncated) {
      setChapters([]);
      return;
    }
    const controller = new AbortController();
    void parseVideoChapters(chapterContent.content, controller.signal).then((parsed) => {
      if (!controller.signal.aborted) setChapters(parsed);
    });
    return () => controller.abort();
  }, [chapterContent, chapterQuery.isError]);
  const activeChapter = chapters.findLastIndex(
    (chapter) => chapter.time <= time && time < chapter.end,
  );
  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 640));
    observer.observe(card);
    return () => observer.disconnect();
  }, []);
  const seek = (target: number) => {
    const video = videoRef.current;
    if (video && video.readyState >= 1) {
      video.currentTime = target;
    } else {
      pendingSeek.current = target;
      setRequested(true);
    }
    setTime(target);
  };

  // Recordings can be large. Fetch only on Play, and release bytes on close.
  useEffect(() => {
    if (!requested || (!conversationId && !workspace) || !path) return;
    setFailed(false);
    setBlobSrc(undefined);
    setFrameReady(false);
    // The local browser can seek directly. Embedded and header-authenticated hosts need authenticatedFetch.
    if (
      getCurrentUserId() === "local" &&
      !getTriuneHostConfig().fetcher &&
      !isHostRoutingEnabled() &&
      !isAndroidShell() &&
      !isIOSShell()
    ) {
      setBlobSrc(
        withBasePath(
          workspaceFileUrl(conversationId, path, { download: "true" }, workspace ?? undefined),
        ),
      );
      return;
    }
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void fetchWorkspaceFileBlob(conversationId, path, controller.signal, workspace ?? undefined)
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobSrc(objectUrl);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [requested, conversationId, path, workspace, reloadRevision]);

  useEffect(() => {
    // Capture the element before React clears its ref on unmount.
    const video = videoRef.current;
    return () => video?.pause();
  }, [src, failed]);

  const loading = requested && !src && !failed;

  return (
    <span
      ref={cardRef}
      className={cn(
        "my-2 inline-flex max-w-full flex-col overflow-hidden rounded-xl border border-border bg-sidebar align-top text-sm text-foreground",
        compact ? "w-80" : "w-[64rem]",
        className,
      )}
    >
      <span className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] border-b border-border">
        <span className="flex min-h-12 min-w-0 items-center gap-2 px-3 py-2">
          <VideoIcon className="size-4 shrink-0 text-muted-foreground" />
          {onOpenFile ? (
            <TooltipButton
              type="button"
              className="min-w-0 flex-1 truncate text-left underline decoration-dotted underline-offset-2 hover:text-primary"
              title={title}
              onClick={onOpenFile}
            >
              {title}
            </TooltipButton>
          ) : (
            <span className="min-w-0 flex-1 truncate" title={title}>
              {title}
            </span>
          )}
        </span>
        <span className="flex min-h-12 items-center gap-2 px-3 py-2">
          {remoteSrc ? (
            <a
              href={remoteSrc}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Open video in new tab: ${title}`}
              title="Open video in new tab"
              className="rounded p-1 hover:bg-accent"
              onClick={(event) => followLinkWithPopupFallback(event, remoteSrc, undefined)}
            >
              <ExternalLinkIcon aria-hidden="true" className="size-4" />
            </a>
          ) : chapters.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <HeaderActionButton
                  type="button"
                  aria-label={`Download recording: ${title}`}
                  title="Download recording"
                >
                  <DownloadIcon className="size-4" />
                </HeaderActionButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => downloadRecording()}>
                  Download video
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => downloadRecording(true)}>
                  Download annotations (.vtt)
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <TooltipButton
              type="button"
              aria-label={`Download video: ${title}`}
              className="rounded p-1 hover:bg-accent"
              onClick={() => downloadRecording()}
            >
              <DownloadIcon className="size-4" />
            </TooltipButton>
          )}
          {!compact && chapterQuery.isLoading && chapters.length === 0 && (
            <ContentSkeleton label="Loading recording actions…" rows={2} />
          )}
          {!compact && chapters.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={actionsOpen ? "Hide recording actions" : "Show recording actions"}
                  aria-expanded={actionsOpen}
                  aria-controls={actionsId}
                  className="border-none text-muted-foreground hover:text-foreground"
                  onClick={() => setActionsOpen((open) => !open)}
                >
                  {actionsOpen ? (
                    <PanelRightCloseIcon aria-hidden="true" className="size-4" />
                  ) : (
                    <PanelRightIcon aria-hidden="true" className="size-4" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <span>{actionsOpen ? "Collapse actions" : "Expand actions"}</span>
              </TooltipContent>
            </Tooltip>
          )}
        </span>
      </span>
      <span
        className={cn(
          "grid min-w-0",
          !compact && chapters.length && actionsOpen && wide && "grid-cols-[minmax(0,1fr)_18rem]",
        )}
      >
        <span className="flex min-w-0 flex-col">
          {src && !failed ? (
            <span className="relative block">
              <video
                key={reloadRevision}
                ref={videoRef}
                src={src}
                aria-label={title}
                controls
                controlsList={remoteSrc ? undefined : "nodownload"}
                playsInline
                preload="auto"
                className={cn(
                  "w-full bg-black object-contain",
                  compact ? "aspect-[16/10]" : "aspect-video max-h-[70vh]",
                )}
                onError={() => setFailed(true)}
                onWaiting={() => setBuffering(true)}
                onStalled={() => setBuffering(true)}
                onPlaying={() => setBuffering(false)}
                onPause={() => setBuffering(false)}
                onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
                onSeeked={(event) => setTime(event.currentTarget.currentTime)}
                onDurationChange={(event) => {
                  if (Number.isFinite(event.currentTarget.duration))
                    setDuration(event.currentTarget.duration);
                }}
                onLoadedMetadata={(event) => {
                  const video = event.currentTarget;
                  if (Number.isFinite(video.duration)) setDuration(video.duration);
                  if (pendingSeek.current !== null) {
                    video.currentTime = Number.isFinite(video.duration)
                      ? Math.min(pendingSeek.current, video.duration)
                      : pendingSeek.current;
                    pendingSeek.current = null;
                  }
                }}
                onLoadedData={() => {
                  setFrameReady(true);
                  setBuffering(false);
                  // Playback after an async fetch may need a second click on some WebViews.
                  if (requested) void videoRef.current?.play().catch(() => {});
                }}
              />
              {!frameReady && (
                <ContentSkeleton
                  label="Preparing video…"
                  rows={5}
                  className="pointer-events-none absolute inset-0 bg-muted"
                />
              )}
              {frameReady && buffering && (
                <OperationStatus className="pointer-events-none absolute left-3 top-3 rounded bg-background px-2 py-1">
                  Buffering video…
                </OperationStatus>
              )}
            </span>
          ) : (
            <span
              className={cn(
                "flex w-full flex-col items-center justify-center gap-3 bg-muted p-4 text-muted-foreground",
                compact ? "aspect-[16/10]" : "aspect-video max-h-[70vh]",
              )}
            >
              {failed ? (
                <>
                  <VideoIcon className="size-8" />
                  <span role="status">
                    {remoteSrc
                      ? "Unable to play this video here. Try opening it in a new tab."
                      : "Unable to play this video. Download it to watch locally."}
                  </span>
                  <TooltipButton
                    type="button"
                    className="rounded-md border px-3 py-1.5 hover:bg-accent"
                    onClick={() => {
                      setFailed(false);
                      setFrameReady(false);
                      setBuffering(false);
                      setRequested(false);
                      setBlobSrc(undefined);
                      setTime(0);
                      setDuration(null);
                      pendingSeek.current = null;
                    }}
                  >
                    Retry
                  </TooltipButton>
                </>
              ) : loading ? (
                <ContentSkeleton label="Loading video…" rows={5} />
              ) : (
                <TooltipButton
                  type="button"
                  aria-label={`Play video: ${title}`}
                  className="flex flex-col items-center gap-3 rounded-lg p-4 hover:bg-accent hover:text-foreground"
                  onClick={() => setRequested(true)}
                >
                  <PlayIcon className="size-10" />
                  <span>Play recording</span>
                </TooltipButton>
              )}
            </span>
          )}
        </span>
        {!compact && chapters.length > 0 && (
          <span
            id={actionsId}
            hidden={!actionsOpen}
            role="group"
            aria-label={`Recording actions: ${title}`}
            className={cn(
              "flex min-w-0 flex-col border-border",
              wide ? "relative border-l" : "border-t",
              !actionsOpen && "hidden",
            )}
          >
            <span className={cn("flex min-h-0 flex-col", wide && "absolute inset-0")}>
              <span
                className={cn(
                  "flex min-h-0 flex-col gap-1 overflow-y-auto overscroll-contain p-2",
                  wide ? "flex-1" : "max-h-72",
                )}
              >
                {chapters.map((chapter, index) => (
                  <TooltipButton
                    type="button"
                    key={`${chapter.time}:${chapter.end}:${chapter.title}`}
                    aria-current={index === activeChapter ? "step" : undefined}
                    disabled={failed || (duration !== null && chapter.time >= duration)}
                    className={cn(
                      "flex shrink-0 items-start gap-2 rounded-md p-2 text-left hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50",
                      index === activeChapter && "bg-accent text-accent-foreground",
                    )}
                    onClick={() => seek(chapter.time)}
                  >
                    <PlayIcon
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="min-w-0 flex-1 break-words">{chapter.title}</span>
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      {formatVideoTime(chapter.time)}
                    </span>
                  </TooltipButton>
                ))}
              </span>
              {chapterQuery.isFetching && (
                <OperationStatus className="shrink-0 px-3 py-2 text-xs">
                  Updating actions…
                </OperationStatus>
              )}
            </span>
          </span>
        )}
      </span>
    </span>
  );
}
