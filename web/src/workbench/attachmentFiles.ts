// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { AttachmentPreviewRequest } from "@/components/ChatAttachment";
import { withBasePath } from "@/lib/basePath";
import { parseSessionFileSource } from "@/lib/remoteImagePolicy";

/** Build the same source-chat URL from a transcript action or a docked viewer. */
export function attachmentLink(sessionId: string, path: string, rebase: (path: string) => string) {
  const route = rebase(`/c/${encodeURIComponent(sessionId)}`);
  const link = new URL(withBasePath(route), window.location.href);
  link.searchParams.set("file", path);
  return link.href;
}

/** The chat scopes both comments and deep links. Keep the filename last for document routing. */
export function attachmentPath(request: AttachmentPreviewRequest, filename: string) {
  const fileId =
    request.attachment?.file_id ?? parseSessionFileSource(request.reference ?? "")?.fileId;
  const name = encodeURIComponent(filename);
  if (fileId) return `attachment://file/${encodeURIComponent(fileId)}/${name}`;
  const item = encodeURIComponent(request.itemId ?? "");
  if (request.reference)
    return `attachment://reference/${item}/${encodeURIComponent(request.reference)}/${name}`;
  return `attachment://inline/${item}/${name}`;
}

export function attachmentRequest(sessionId: string, path: string): AttachmentPreviewRequest {
  const [kind, id, ...parts] = path
    .slice("attachment://".length)
    .split("/")
    .map(decodeURIComponent);
  const filename = parts.pop();
  if (id && filename && !/[/\\]/.test(filename)) {
    if (kind === "file" && parts.length === 0) {
      const source = `/v1/sessions/${encodeURIComponent(sessionId)}/resources/files/${encodeURIComponent(id)}/content`;
      if (parseSessionFileSource(source))
        return { sessionId, filename, attachment: { file_id: id, filename } };
    }
    if (kind === "reference" && parts.length === 1 && parts[0])
      return { sessionId, itemId: id, reference: parts[0], filename };
    if (kind === "inline" && parts.length === 0) return { sessionId, itemId: id, filename };
  }
  throw new Error("Invalid attachment link.");
}
