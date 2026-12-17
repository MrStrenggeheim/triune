import { beforeEach, expect, it, vi } from "vitest";
import { authenticatedFetch } from "@/lib/identity";
import { resolveChatWorkspace } from "@/hooks/useWorkbenchSelection";
import { ApiError } from "@/lib/sessionsApi";
import { parseWorkbenchFileLink, resolveWorkbenchFileLink } from "./fileLinks";
import { attachmentLink, attachmentPath } from "./attachmentFiles";

vi.mock("@/lib/identity", () => ({ authenticatedFetch: vi.fn() }));
vi.mock("@/hooks/useWorkbenchSelection", () => ({ resolveChatWorkspace: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
it.each([
  {
    sessionId: "chat",
    filename: "Résumé.pdf",
    attachment: { file_id: "abc-1", filename: "Résumé.pdf" },
  },
  {
    sessionId: "chat",
    filename: "Résumé.pdf",
    itemId: "message-1",
    reference: "/docs/01 #1/Résumé.pdf",
  },
])(
  "reopens chat file and comment links with their original identity and position (%#)",
  async (request) => {
    const path = attachmentPath(request, request.filename);
    const url = new URL(attachmentLink(request.sessionId, path, (route) => "/embed" + route));
    expect(url.pathname).toBe("/embed/c/chat");
    url.searchParams.set("comment", "note");
    const linked = parseWorkbenchFileLink("chat", url.search, "#page=7")!;
    expect(await resolveWorkbenchFileLink(linked)).toMatchObject({
      kind: "preview",
      attachment: request,
      path,
      commentId: "note",
      fileOptions: { pdfDestination: { page: 7 } },
    });
    expect(resolveChatWorkspace).not.toHaveBeenCalled();
    expect(authenticatedFetch).not.toHaveBeenCalled();
  },
);

it.each([
  { path: "attachment://file/../bad.md" },
  { path: "attachment://unknown/x/file" },
  { path: "attachment://file/id/%2Fname" },
  { path: "attachment://file/x/a.md", workspaceId: "workspace" },
])("rejects malformed or mixed attachment and workspace links ($path)", async (target) => {
  await expect(
    resolveWorkbenchFileLink({
      kind: "preview",
      conversationId: "chat",
      ...target,
    }),
  ).rejects.toThrow();
  expect(resolveChatWorkspace).not.toHaveBeenCalled();
  expect(authenticatedFetch).not.toHaveBeenCalled();
});

it("captures an Inbox/file link including its exact workspace, position, comment and diff", async () => {
  const request = parseWorkbenchFileLink(
    "owner-a",
    "?file=src%2Fa.py&workspace=workspace-a&comment=comment-a&diff=1&line=12&column=3&endLine=15",
  )!;
  expect(request).toMatchObject({
    conversationId: "owner-a",
    path: "src/a.py",
    workspaceId: "workspace-a",
    commentId: "comment-a",
    initialDiff: true,
    fileOptions: { workspaceId: "workspace-a", line: 12, column: 3, endLine: 15 },
  });
  const workspace = {
    id: "workspace-a",
    root: "/captured",
    host_id: "host-a",
    target_kind: "host",
    capabilities: [],
  };
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(JSON.stringify(workspace)));
  expect(await resolveWorkbenchFileLink(request)).toMatchObject({
    conversationId: "owner-a",
    workspace,
  });
  expect(authenticatedFetch).toHaveBeenCalledWith("/v1/workbench-workspaces/workspace-a");
  expect(resolveChatWorkspace).not.toHaveBeenCalled();
});
it("never substitutes another workspace when the explicit linked identity is denied", async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response("{}", { status: 403 }));
  await expect(
    resolveWorkbenchFileLink(
      parseWorkbenchFileLink("owner-a", "?file=file.txt&workspace=unavailable")!,
    ),
  ).rejects.toBeInstanceOf(ApiError);
  expect(resolveChatWorkspace).not.toHaveBeenCalled();
});
it("retains the captured shared session when independent workspace resolution is owner-only", async () => {
  vi.mocked(resolveChatWorkspace).mockRejectedValue(new ApiError("Owner only", 403, "forbidden"));
  expect(
    await resolveWorkbenchFileLink(
      parseWorkbenchFileLink("shared-a", "?file=notes.md&comment=c1")!,
    ),
  ).toMatchObject({ conversationId: "shared-a", legacySessionResource: true, commentId: "c1" });
  expect(resolveChatWorkspace).toHaveBeenCalledExactlyOnceWith("shared-a");
  expect(authenticatedFetch).not.toHaveBeenCalled();
});
// TRIUNE-FULL-AUDIT-e2c74cf35d9712
it.skip("requires a captured file and conversation and ignores invalid positions", () => {
  expect(parseWorkbenchFileLink(undefined, "?file=file.txt")).toBeNull();
  expect(parseWorkbenchFileLink("a", "?comment=c")).toBeNull();
  expect(parseWorkbenchFileLink("a", "?file=x&line=-1&column=NaN")?.fileOptions).toEqual({});
});

// TRIUNE-FULL-AUDIT-eab6e83aa518b3
it.skip("keeps workspace-only links unowned instead of borrowing the current chat", () => {
  const request = parseWorkbenchFileLink(
    undefined,
    "?view=workbench&file=file.txt&workspace=exact&comment=unowned",
  );
  expect(request).toMatchObject({ kind: "preview", workspaceId: "exact", path: "file.txt" });
  expect(request?.conversationId).toBeUndefined();
  expect(request?.commentId).toBeUndefined();
});

// TRIUNE-FULL-AUDIT-65949bf8f3cb3e
it.skip.each([
  ["#page=7", { page: 7 }],
  ["#nameddest=Table%20of%20Contents", { name: "Table of Contents" }],
  ["#page=0", undefined],
  ["#page=1e4", undefined],
])("preserves a PDF target separately from the linked file for %s", (hash, destination) => {
  const link = parseWorkbenchFileLink("a", "?file=notes%20and%20diagrams.pdf", hash);
  expect(link?.path).toBe("notes and diagrams.pdf");
  expect(link?.fileOptions?.pdfDestination).toEqual(destination);
  expect(parseWorkbenchFileLink("a", "?file=notes.txt", hash)?.fileOptions).toEqual({});
});
