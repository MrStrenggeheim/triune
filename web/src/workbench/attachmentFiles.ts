// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { queryOptions } from "@tanstack/react-query";
import type { AttachmentPreviewRequest } from "@/components/ChatAttachment";
import { withBasePath } from "@/lib/basePath";
import { authenticatedFetch } from "@/lib/identity";
import { parseSessionFileSource } from "@/lib/remoteImagePolicy";
import { apiErrorFromResponse } from "@/lib/sessionsApi";

export function attachmentFileId(request: AttachmentPreviewRequest) {
  const stored = parseSessionFileSource(request.reference ?? "");
  return (
    request.attachment?.file_id ??
    (stored?.sessionId === request.sessionId ? stored.fileId : undefined)
  );
}

/** Build the same source-chat URL from a transcript action or a docked viewer. */
export function attachmentLink(
  request: AttachmentPreviewRequest,
  filename: string,
  rebase: (path: string) => string,
) {
  const fileId = attachmentFileId(request);
  const chat = `/c/${encodeURIComponent(request.sessionId)}`;
  const route = fileId ? `${chat}/a/${encodeURIComponent(fileId)}` : chat;
  const link = new URL(withBasePath(rebase(route)), window.location.href);
  if (!fileId) link.searchParams.set("file", attachmentPath(request, filename));
  return link.href;
}

/** Keep the established attachment path for the dock, comments and document routing. */
export function attachmentPath(request: AttachmentPreviewRequest, filename: string) {
  const fileId = attachmentFileId(request);
  const name = encodeURIComponent(filename);
  if (fileId) return `attachment://file/${encodeURIComponent(fileId)}/${name}`;
  const item = encodeURIComponent(request.itemId ?? "");
  if (request.reference)
    return `attachment://reference/${item}/${encodeURIComponent(request.reference)}/${name}`;
  return `attachment://inline/${item}/${name}`;
}

export function attachmentRequest(sessionId: string, path: string): AttachmentPreviewRequest {
  if (!path.startsWith("attachment://")) throw new Error("Invalid attachment link.");
  const [kind, id, ...parts] = path
    .slice("attachment://".length)
    .split("/")
    .map(decodeURIComponent);
  const filename = parts.pop();
  if (
    kind === "file" &&
    id &&
    parts.length === 0 &&
    (filename === undefined || validFilename(filename))
  ) {
    const source = `/v1/sessions/${encodeURIComponent(sessionId)}/resources/files/${encodeURIComponent(id)}/content`;
    if (parseSessionFileSource(source))
      return { sessionId, filename, attachment: { file_id: id, filename } };
  }
  if (id && filename && validFilename(filename)) {
    if (kind === "reference" && parts.length === 1 && parts[0])
      return { sessionId, itemId: id, reference: parts[0], filename };
    if (kind === "inline" && parts.length === 0) return { sessionId, itemId: id, filename };
  }
  throw new Error("Invalid attachment link.");
}

function validFilename(filename: string) {
  return !!filename && !/[/\\]/.test(filename);
}

export function attachmentMetadataQuery(sessionId: string, fileId: string) {
  return queryOptions({
    queryKey: ["chat-attachment-metadata", sessionId, fileId],
    retry: false,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const response = await authenticatedFetch(
        `/v1/sessions/${encodeURIComponent(sessionId)}/resources/files/${encodeURIComponent(fileId)}`,
        { signal },
      );
      if (!response.ok) throw await apiErrorFromResponse(response);
      return response.json() as Promise<{
        name?: string;
        metadata: { bytes: number; content_type?: string };
      }>;
    },
  });
}

export function attachmentFilename(name: string) {
  return name.split(/[\\/]/).at(-1) || "Attachment";
}
