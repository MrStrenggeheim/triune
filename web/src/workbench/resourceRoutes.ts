// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { withBasePath } from "@/lib/basePath";
import { isAbsoluteComposerPath } from "@/lib/composerContext";
import { relativizeToWorkspace } from "@/lib/workspacePaths";

function isRelativeFile(path: string) {
  return (
    !isAbsoluteComposerPath(path) &&
    !path.includes("\\") &&
    path.split("/").every((part) => part && part !== "." && part !== ".." && !part.includes("\0"))
  );
}

/** Leave absolute paths outside this root to the existing owner-only file route. */
export function workspaceFileUrl(
  workspaceId: string,
  root: string | null,
  path: string,
  rebase: (path: string) => string,
) {
  const relative = relativizeToWorkspace(path, root);
  if (!isRelativeFile(relative)) return null;
  const encoded = relative.split("/").map(encodeURIComponent).join("/");
  const route = rebase(`/w/${encodeURIComponent(workspaceId)}/f/${encoded}`);
  return new URL(withBasePath(route), window.location.href);
}

/** Pass path-based links to the existing resolver, retaining only position options. */
export function resourceSearch(
  route: { workspaceId?: string; attachmentId?: string; messageId?: string },
  pathname: string,
  search: string,
) {
  if (!route.workspaceId && !route.attachmentId && !route.messageId) return search;
  const params = new URLSearchParams(search);
  for (const key of ["workspace", "file", "attachment", "message"]) params.delete(key);
  if (route.workspaceId) {
    // Read raw segments to keep a literal "%2F" in a filename distinct from a slash.
    const raw = pathname.match(/\/w\/[^/]+\/f\/(.+)$/)?.[1];
    if (!raw || /%(?![\da-f]{2})/i.test(raw)) return "";
    let path: string;
    try {
      path = decodeURIComponent(raw);
    } catch (error) {
      if (error instanceof URIError) return "";
      throw error;
    }
    if (!isRelativeFile(path)) return "";
    params.set("view", "workbench");
    params.set("workspace", route.workspaceId);
    params.set("file", path);
  } else if (route.attachmentId) {
    params.set("attachment", route.attachmentId);
  } else if (route.messageId) {
    params.set("message", route.messageId);
  }
  return `?${params}`;
}
