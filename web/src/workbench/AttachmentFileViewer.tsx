// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useState } from "react";
import { useAttachmentResource, type AttachmentPreviewRequest } from "@/components/ChatAttachment";
import { ChatImageGalleryProvider } from "@/components/ChatImageGallery";
import { galleryAttachmentSource } from "@/components/imageGallery";
import { useSession } from "@/hooks/useSession";
import type { FileContentResponse } from "@/hooks/useFileContent";
import { useRebasePath } from "@/lib/routing";
import { isVideoFile } from "@/lib/video";
import { conversationDisplayLabel } from "@/shell/sidebarNav";
import { FileViewer, type FileViewerProps } from "@/shell/FileViewer";
import {
  capturedFileFormat,
  isImageFile,
  isModelFile,
  isPdfFile,
  isNotebookPath,
} from "@/shell/codeViewerHelpers";
import { attachmentPath } from "./attachmentFiles";

const TEXT_LIMIT = 512 * 1024;

/** Reuse the authenticated attachment bytes. Only PDF and model viewers need base64. */
function useCapturedContent(blob: Blob | undefined, filename: string, mime: string | undefined) {
  const [result, setResult] = useState<{
    blob: Blob;
    filename: string;
    data?: FileContentResponse;
    error?: Error;
  }>();
  useEffect(() => {
    if (!blob) return;
    const format = capturedFileFormat(filename, mime);
    const type = format.mime;
    const binary = isPdfFile(filename, type) || isModelFile(filename, type);
    const media =
      format.audio || isVideoFile(filename, type) || (isImageFile(filename, type) && !format.svg);
    const text =
      format.lang !== "text" ||
      type?.startsWith("text/") ||
      isNotebookPath(filename) ||
      /\.(txt|log|csv|tsv)$/i.test(filename);
    const limit = format.lang === "html" || format.svg ? blob.size : TEXT_LIMIT;
    const finish = (content: string, encoding: FileContentResponse["encoding"]) => {
      setResult({
        blob,
        filename,
        data: {
          object: "session.environment.filesystem.file_content",
          path: filename,
          content_type: type ?? null,
          encoding,
          content,
          bytes: blob.size,
          truncated: encoding === "utf-8" && blob.size > limit,
        },
      });
    };
    if (media || (!binary && !text)) {
      finish("", "base64");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result);
      if (binary) finish(value.slice(value.indexOf(",") + 1), "base64");
      else finish(value, "utf-8");
    };
    reader.onerror = () =>
      setResult({ blob, filename, error: reader.error ?? new Error("Could not read attachment") });
    if (binary) reader.readAsDataURL(blob);
    else reader.readAsText(blob.slice(0, limit));
    return () => reader.abort();
  }, [blob, filename, mime]);
  return result && result.blob === blob && result.filename === filename ? result : undefined;
}

/** Adapt the chat's immutable resource to the same file view used by Finder. */
export function AttachmentFileViewer({
  request,
  ...props
}: Pick<
  FileViewerProps,
  "viewId" | "active" | "onClose" | "commentId" | "linkRequestId" | "position" | "pdfDestination"
> & {
  request: AttachmentPreviewRequest;
}) {
  const { sessionId } = request;
  const { session } = useSession(sessionId);
  const rebase = useRebasePath();
  const resource = useAttachmentResource(request, { preview: true });
  const { filename, metadata, content, fileId, blobUrl } = resource;
  const mime = metadata.data?.metadata.content_type || content.data?.type;
  const decoded = useCapturedContent(content.data, filename, mime);
  const path = attachmentPath(request, filename);
  const link = new URL(rebase(`/c/${encodeURIComponent(sessionId)}`), window.location.href);
  link.searchParams.set("file", path);
  const error =
    resource.error ??
    decoded?.error ??
    (!resource.available ? new Error("This attachment is unavailable.") : null);
  const source = galleryAttachmentSource(
    sessionId,
    request.attachment,
    request.reference,
    request.itemId,
  );
  return (
    <ChatImageGalleryProvider
      conversationId={sessionId}
      imageSource={source}
      imageItemId={request.itemId}
    >
      <div data-resource-view={props.viewId} className="flex h-full min-h-0 min-w-0 flex-col">
        <FileViewer
          {...props}
          open
          frameless
          syncUrl={false}
          mediaActive={props.active}
          conversationId={sessionId}
          recipientValid
          agentId={session?.agentId ?? null}
          permissionLevel={session?.permissionLevel}
          path={path}
          attachment={{
            filename,
            chatName: session
              ? conversationDisplayLabel({
                  id: sessionId,
                  title: session.title,
                  labels: session.labels ?? {},
                })
              : "Chat",
            link: link.href,
            artifactIdentity: fileId ? `${sessionId}:${fileId}` : resource.resourceKey,
            blobUrl,
            download: resource.download,
            fileQuery: {
              data: error ? undefined : decoded?.data,
              error,
              isError: !!error,
              isLoading: !error && !decoded?.data,
              isSuccess: !error && !!decoded?.data,
              refetch: (options) =>
                Promise.all([
                  content.refetch(options),
                  ...(fileId ? [metadata.refetch(options)] : []),
                ]),
            },
          }}
        />
      </div>
    </ChatImageGalleryProvider>
  );
}
