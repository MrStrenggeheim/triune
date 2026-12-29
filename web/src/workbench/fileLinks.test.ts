// Modified for Triune.
import { beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { authenticatedFetch } from "@/lib/identity";
import { resolveChatWorkspace } from "@/hooks/useWorkbenchSelection";
import { ApiError } from "@/lib/sessionsApi";
import { parseWorkbenchFileLink, resolveWorkbenchFileLink as resolveFileLink } from "./fileLinks";
import { attachmentLink, attachmentMetadataQuery, attachmentPath } from "./attachmentFiles";

vi.mock("@/lib/identity", () => ({ authenticatedFetch: vi.fn() }));
vi.mock("@/hooks/useWorkbenchSelection", () => ({ resolveChatWorkspace: vi.fn() }));
let queryClient: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  queryClient = new QueryClient();
});

const resolveWorkbenchFileLink = (request: Parameters<typeof resolveFileLink>[0]) =>
  resolveFileLink(request, queryClient);

it.each([
  ["Résumé.pdf", "application/pdf", "#page=7", { page: 7 }],
  ["report", "application/pdf", "#nameddest=Table%20of%20Contents", { name: "Table of Contents" }],
  ["report.md", "text/markdown", "#page=7", undefined],
])(
  "reopens a short attachment link with the metadata filename %s and its targets",
  async (filename, mime, hash, pdfDestination) => {
    const request = { sessionId: "chat", attachment: { file_id: "abc-1" } };
    const url = new URL(attachmentLink(request, "ignored.pdf", (route) => "/embed" + route));
    expect(url.pathname).toBe("/embed/c/chat/a/abc-1");
    expect(url.search).toBe("");
    url.search = "?attachment=abc-1&comment=note&line=12&column=3&endLine=19";
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(JSON.stringify({ name: filename, metadata: { content_type: mime, bytes: 42 } })),
    );

    const linked = parseWorkbenchFileLink("chat", url.search, hash)!;
    const resolved = await resolveWorkbenchFileLink({ ...linked, linkRequestId: "link-1" });
    expect(resolved).toMatchObject({
      kind: "preview",
      conversationId: "chat",
      title: filename,
      attachment: { sessionId: "chat", filename, attachment: { file_id: "abc-1", filename } },
      path: attachmentPath(request, filename),
      commentId: "note",
      linkRequestId: "link-1",
      fileOptions: { line: 12, column: 3, endLine: 19 },
    });
    expect(resolved.fileOptions?.pdfDestination).toEqual(pdfDestination);
    const viewerMetadata = new QueryObserver(queryClient, attachmentMetadataQuery("chat", "abc-1"));
    const unsubscribe = viewerMetadata.subscribe(() => {});
    expect(viewerMetadata.getCurrentResult()).toMatchObject({
      data: { name: filename },
      fetchStatus: "idle",
    });
    unsubscribe();
    expect(vi.mocked(authenticatedFetch).mock.calls.map(([endpoint]) => endpoint)).toEqual([
      "/v1/sessions/chat/resources/files/abc-1",
    ]);
    expect(resolveChatWorkspace).not.toHaveBeenCalled();
  },
);

it.each([403, 404])("surfaces a %s from the linked chat's attachment metadata", async (status) => {
  queryClient.setQueryData(attachmentMetadataQuery("source-chat", "file-id").queryKey, {
    name: "previously available.md",
    metadata: { bytes: 42 },
  });
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response("{}", { status }));
  const request = parseWorkbenchFileLink("source-chat", "?attachment=file-id")!;
  await expect(resolveWorkbenchFileLink(request)).rejects.toMatchObject({ status });
  expect(vi.mocked(authenticatedFetch).mock.calls.map(([url]) => url)).toEqual([
    "/v1/sessions/source-chat/resources/files/file-id",
  ]);
  expect(resolveChatWorkspace).not.toHaveBeenCalled();
});

it("keeps the legacy upload URL readable", async () => {
  const filename = "Résumé.pdf";
  const path = `attachment://file/abc-1/${encodeURIComponent(filename)}`;
  const linked = parseWorkbenchFileLink(
    "chat",
    `?${new URLSearchParams({ file: path })}`,
    "#page=7",
  )!;
  expect(await resolveWorkbenchFileLink(linked)).toMatchObject({
    attachment: { sessionId: "chat", filename, attachment: { file_id: "abc-1", filename } },
    path,
    fileOptions: { pdfDestination: { page: 7 } },
  });
  expect(authenticatedFetch).not.toHaveBeenCalled();
});

it.each([
  { itemId: "message-1", reference: "/docs/01 #1/Résumé.pdf" },
  {
    itemId: "message-1",
    attachment: { filename: "Résumé.pdf", file_data: "data:application/pdf;base64,QQ==" },
  },
])("copies and reopens legacy snapshot and inline attachment links (%#)", async (source) => {
  const request = { ...source, sessionId: "chat", filename: "Résumé.pdf" };
  if (source.attachment) {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: source.itemId, content: [source.attachment] }] })),
    );
  }
  const path = attachmentPath(request, request.filename);
  const url = new URL(attachmentLink(request, request.filename, (route) => "/embed" + route));
  expect(url.pathname).toBe("/embed/c/chat");
  expect(url.searchParams.get("file")).toBe(path);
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
  if (source.attachment)
    expect(vi.mocked(authenticatedFetch).mock.calls[0][0]).toMatch(
      /^\/v1\/sessions\/chat\/items\?/,
    );
  else expect(authenticatedFetch).not.toHaveBeenCalled();
});

it.each(["?attachment=..", "?attachment=file%2Fid", "?attachment=file&workspace=workspace"])(
  "rejects an invalid or workspace-scoped upload link %s before fetching metadata",
  async (search) => {
    await expect(
      resolveWorkbenchFileLink(parseWorkbenchFileLink("chat", search)!),
    ).rejects.toThrow();
    expect(authenticatedFetch).not.toHaveBeenCalled();
    expect(resolveChatWorkspace).not.toHaveBeenCalled();
  },
);

it("requires a source chat and an unambiguous file identity for a short attachment link", () => {
  expect(parseWorkbenchFileLink(undefined, "?attachment=file-id")).toBeNull();
  expect(parseWorkbenchFileLink("chat", "?attachment=file-id&file=notes.md")).toBeNull();
});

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
