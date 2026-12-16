import { authenticatedFetch } from "@/lib/identity";
import { ApiError, apiErrorFromResponse, fetchSessionItemsAround } from "@/lib/sessionsApi";
import { resolveChatWorkspace } from "@/hooks/useWorkbenchSelection";
import { citedFilePosition } from "@/shell/filePositionState";
import type { OpenWorkbenchView } from "./WorkbenchContext";
import type { WorkbenchWorkspace } from "@/lib/workbenchWorkspace";
import { parsePdfDestination } from "@/lib/fileDocumentDestination";
import { attachmentsFromContent } from "@/lib/chatAttachments";
import { attachmentRequest } from "./attachmentFiles";

export function parseWorkbenchFileLink(
  conversationId: string | undefined,
  search: string,
  hash = "",
): OpenWorkbenchView | null {
  const params = new URLSearchParams(search);
  const path = params.get("file");
  const workspaceId = params.get("workspace") || undefined;
  if ((!conversationId && !workspaceId) || !path) return null;
  const position = citedFilePosition({
    line: Number(params.get("line")),
    column: Number(params.get("column")),
    endLine: Number(params.get("endLine")),
  });
  const pdfDestination = parsePdfDestination(path, hash || `#${params.get("pdf") ?? ""}`);
  return {
    kind: "preview",
    conversationId,
    path,
    workspaceId,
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
  request: OpenWorkbenchView,
): Promise<OpenWorkbenchView> {
  if (request.path?.startsWith("attachment://")) {
    if (request.workspaceId || !request.conversationId)
      throw new Error("An attachment link requires its source chat.");
    const attachment = attachmentRequest(request.conversationId, request.path);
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
