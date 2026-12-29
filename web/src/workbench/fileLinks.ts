// Modified for Triune.
import type { QueryClient } from "@tanstack/react-query";
import { authenticatedFetch } from "@/lib/identity";
import { ApiError, apiErrorFromResponse, fetchSessionItemsAround } from "@/lib/sessionsApi";
import { resolveChatWorkspace } from "@/hooks/useWorkbenchSelection";
import { citedFilePosition } from "@/shell/filePositionState";
import type { OpenWorkbenchView } from "./WorkbenchContext";
import type { WorkbenchWorkspace } from "@/lib/workbenchWorkspace";
import { parsePdfDestination } from "@/lib/fileDocumentDestination";
import { attachmentsFromContent } from "@/lib/chatAttachments";
import { capturedFileFormat, isPdfFile } from "@/shell/codeViewerHelpers";
import {
  attachmentFilename,
  attachmentPath,
  attachmentRequest,
  attachmentMetadataQuery,
} from "./attachmentFiles";

type WorkbenchFileLink = OpenWorkbenchView & { attachmentPdfHash?: string };

export function parseWorkbenchFileLink(
  conversationId: string | undefined,
  search: string,
  hash = "",
): WorkbenchFileLink | null {
  const params = new URLSearchParams(search);
  const fileId = params.get("attachment");
  if (fileId && (!conversationId || params.has("file"))) return null;
  const path = fileId ? `attachment://file/${encodeURIComponent(fileId)}` : params.get("file");
  const workspaceId = params.get("workspace") || undefined;
  if ((!conversationId && !workspaceId) || !path) return null;
  const position = citedFilePosition({
    line: Number(params.get("line")),
    column: Number(params.get("column")),
    endLine: Number(params.get("endLine")),
  });
  const pdfHash = hash || (params.has("pdf") ? `#${params.get("pdf")}` : "");
  const pdfDestination = fileId ? undefined : parsePdfDestination(path, pdfHash);
  return {
    kind: "preview",
    conversationId,
    path,
    workspaceId,
    ...(fileId && pdfHash ? { attachmentPdfHash: pdfHash } : {}),
    fileOptions: {
      ...position,
      ...(pdfDestination ? { pdfDestination } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    },
    ...(conversationId && params.get("comment") ? { commentId: params.get("comment")! } : {}),
    ...(params.has("diff") ? { initialDiff: params.get("diff") === "1" } : {}),
  };
}

/** An explicit workspace link is never resolved through whichever chat is now focused. */
export async function resolveWorkbenchFileLink(
  { attachmentPdfHash, ...request }: WorkbenchFileLink,
  queryClient: QueryClient,
): Promise<OpenWorkbenchView> {
  if (request.path?.startsWith("attachment://")) {
    if (request.workspaceId || !request.conversationId)
      throw new Error("An attachment link requires its source chat.");
    const attachment = attachmentRequest(request.conversationId, request.path);
    const fileId = attachment.attachment?.file_id;
    if (fileId && attachment.filename === undefined) {
      // Recheck access on navigation and share the result with the mounted preview.
      const { name, metadata } = await queryClient.fetchQuery({
        ...attachmentMetadataQuery(request.conversationId, fileId),
        staleTime: 0,
      });
      if (typeof name !== "string" || !name)
        throw new Error("The attachment filename is unavailable.");
      const filename = attachmentFilename(name);
      const { mime } = capturedFileFormat(filename, metadata.content_type);
      const pdfDestination = isPdfFile(filename, mime)
        ? parsePdfDestination(".pdf", attachmentPdfHash ?? "")
        : undefined;
      attachment.filename = filename;
      attachment.attachment = { file_id: fileId, filename };
      return {
        ...request,
        title: filename,
        path: attachmentPath(attachment, filename),
        attachment,
        ...(pdfDestination ? { fileOptions: { ...request.fileOptions, pdfDestination } } : {}),
      };
    }
    if (!attachment.attachment && !attachment.reference && attachment.itemId) {
      const { items } = await fetchSessionItemsAround(request.conversationId, attachment.itemId);
      const item = items.find((entry) => entry.id === attachment.itemId);
      const matches =
        item && "content" in item && Array.isArray(item.content)
          ? attachmentsFromContent(item.content).filter(
              (file) => !file.file_id && (file.filename ?? "Attachment") === attachment.filename,
            )
          : [];
      if (matches.length !== 1) throw new Error("This inline attachment is unavailable.");
      attachment.attachment = matches[0];
    }
    return { ...request, title: attachment.filename, attachment };
  }
  if (request.workspaceId) {
    const response = await authenticatedFetch(
      `/v1/workbench-workspaces/${encodeURIComponent(request.workspaceId)}`,
    );
    if (!response.ok) throw await apiErrorFromResponse(response);
    const workspace = (await response.json()) as WorkbenchWorkspace;
    if (workspace.id !== request.workspaceId || typeof workspace.root !== "string")
      throw new Error("The linked workspace identity is unavailable.");
    return { ...request, workspace };
  }
  if (!request.conversationId) throw new Error("A linked file requires its owning conversation.");
  try {
    return { ...request, workspace: await resolveChatWorkspace(request.conversationId) };
  } catch (error) {
    if (error instanceof ApiError && [403, 404, 405, 501].includes(error.status))
      return { ...request, legacySessionResource: true };
    throw error;
  }
}
