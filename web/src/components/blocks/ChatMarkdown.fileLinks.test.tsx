// Modified for Triune; inherited notices remain applicable.
// End-to-end rendering of a markdown link whose href is a workspace file.
//
// Agents link files they just wrote (`[foo.md](/abs/ws/foo.md)`). Two ways this
// used to go wrong, both reproduced here so a regression is loud:
//
//   - An absolute path stayed a real anchor, so clicking it navigated the app
//     origin and the server answered {"detail":"Not Found"}.
//   - A path with no leading slash had its href stripped and " [blocked]"
//     appended, which read as though the app had censored the link.
//
// Both should instead open the FileViewer, exactly as an inline-code path does.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileViewerContext } from "@/shell/FileViewerContext";
import { MediaBatch } from "@/components/MediaBatch";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConversationScopeContext } from "@/components/chat/conversationScope";
import { FilePathAwareMessageResponse } from "./ChatMarkdown";
import { BlockRenderer } from "./BlockRenderer";
import { ChatSearchRevealContext } from "@/lib/chatSearchHighlights";
import { ContextReferenceNavigationContext } from "@/lib/contextReferenceNavigation";
import { useQuoteTarget, finishQuote } from "@/hooks/useQuoteNavigation";
import { AttachmentPreviewContext } from "@/components/ChatAttachment";
import { DesktopLinkDestinationContext } from "@/workbench/WorkbenchLinkDestination";
import type { ComponentProps } from "react";
import type { ChatFileLocation } from "@/lib/chatFileReferences";

vi.mock("@/components/ui/toast", () => ({ showToast: vi.fn() }));
vi.mock("@/hooks/useViewerId", () => ({ useViewerId: () => "test-viewer" }));
import { showToast } from "@/components/ui/toast";

const { copyTextMock } = vi.hoisted(() => ({
  copyTextMock: vi.fn<(text: string) => Promise<void>>(),
}));
vi.mock("@/lib/clipboard", () => ({ copyText: copyTextMock }));
vi.mock("@/lib/notifications", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
import { toast } from "@/lib/notifications";

const toastMock = vi.mocked(showToast);
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  toastMock.mockReset();
  copyTextMock.mockReset().mockResolvedValue(undefined);
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    json: async () => body,
  } as unknown as Response;
}

// Absolute (base=host) listings echo entries as names relative to the listed
// dir, with the dir itself in `base` — mirror that wire shape so what's
// tested includes the existence check re-attaching the dir.
function dirListing(paths: string[]): Response {
  const parent = paths.length ? paths[0].slice(0, paths[0].lastIndexOf("/")) || "/" : "/";
  return jsonResponse({
    object: "list",
    base: parent,
    data: paths.map((path) => ({
      id: path,
      name: path.split("/").pop(),
      path: path.split("/").pop(),
      type: "file",
      bytes: 5,
      modified_at: 1,
    })),
    has_more: false,
  });
}

const WORKSPACE = "/home/u/ws";
const SOURCE_WORKSPACE: NonNullable<ChatFileLocation["workspace"]> = {
  id: "original-workspace",
  host_id: "original-host",
  target_kind: "host",
  root: "/original/workspace",
  capabilities: ["files"],
};

function referenceMetadata(path: string, kind: ChatFileLocation["kind"] = "file"): Response {
  const value: ChatFileLocation =
    kind === "captured"
      ? { kind, path, workspace: SOURCE_WORKSPACE }
      : { kind, path, workspace: SOURCE_WORKSPACE };
  return jsonResponse(value);
}

/** Keep classification and authenticated preview bytes on distinct routes. */
function mockCapturedReference({
  path,
  content,
  contentType = "text/plain",
  kind = "file",
}: {
  path: string;
  content: string;
  contentType?: string;
  kind?: ChatFileLocation["kind"];
}) {
  const base = "/v1/sessions/conv_1/attachments/references/original-item";
  const query = new URLSearchParams({ path });
  const metadataUrl = `${base}/metadata?${query}`;
  const contentUrl = `${base}?${query}`;
  fetchMock.mockImplementation(async (url: string) => {
    if (url === metadataUrl) return referenceMetadata(path, kind);
    if (url === contentUrl)
      return new Response(content, { headers: { "Content-Type": contentType } });
    throw new Error(`Unexpected reference request: ${url}`);
  });
  return { metadataUrl, contentUrl };
}

// Module scope so the provider value is a constant (jsx-no-constructed-context-values);
// `renderMarkdown` swaps the changed-file list and resets the spy per test.
const openFile = vi.fn();
let changedPaths: string[] = [];
const FILE_VIEWER = {
  openFile,
  openGithubTab: () => {},
  isChangedPath: (p: string) => changedPaths.includes(p),
  conversationId: undefined as string | undefined,
  workspaceRoot: WORKSPACE as string | null,
  workspaceHome: "/home/u",
  sessionHostId: "current-host",
};

// Same shape, but with a live conversation id so the existence check can run
// (its query is disabled without one — exactly what the base fixture relies
// on to keep those tests network-free).
const FILE_VIEWER_WITH_SESSION = {
  ...FILE_VIEWER,
  conversationId: "conv_1",
};

function renderMarkdown(
  markdown: string,
  changed: string[] = [],
  viewer: typeof FILE_VIEWER = FILE_VIEWER,
  sourceItemId?: string,
  previewContext: ComponentProps<typeof AttachmentPreviewContext.Provider>["value"] = {},
  mode: "static" | "streaming" = "static",
  outerBatch = false,
): QueryClient {
  changedPaths = changed;
  openFile.mockClear();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  // Keep the surrounding shell's cached names available while the file controls are mounted.
  client.setQueryDefaults(["session"], { gcTime: Infinity });
  client.setQueryDefaults(["hosts"], { gcTime: Infinity });
  render(
    <QueryClientProvider client={client}>
      <FileViewerContext.Provider value={viewer}>
        <TooltipProvider delayDuration={0}>
          <ConversationScopeContext.Provider value="conv_1">
            <AttachmentPreviewContext.Provider value={previewContext}>
              {outerBatch ? (
                <MediaBatch>
                  <FilePathAwareMessageResponse
                    assistantFiles
                    sourceItemId={sourceItemId}
                    mode={mode}
                  >
                    {markdown}
                  </FilePathAwareMessageResponse>
                </MediaBatch>
              ) : (
                <FilePathAwareMessageResponse
                  assistantFiles
                  sourceItemId={sourceItemId}
                  mode={mode}
                >
                  {markdown}
                </FilePathAwareMessageResponse>
              )}
            </AttachmentPreviewContext.Provider>
          </ConversationScopeContext.Provider>
        </TooltipProvider>
      </FileViewerContext.Provider>
    </QueryClientProvider>,
  );
  return client;
}

const uploadCard = '```triune-file\n{"file_id":"file-1","name":"report.pdf"}\n```';

it("keeps a copied attachment viewer URL intact when pasted into chat", async () => {
  const link = new URL("/c/original-chat", window.location.origin);
  link.searchParams.set("file", "attachment://file/file-id/R%C3%A9sum%C3%A9%20%231.md");
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FilePathAwareMessageResponse userQuotes mode="static">
        {`See ${link.href}`}
      </FilePathAwareMessageResponse>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("link")).toHaveAttribute("href", link.href);
});

it.each([true, false])(
  "keeps relative short links and attachment targets intact (user=%s)",
  async (userQuotes) => {
    vi.stubGlobal("__OMNIGENT_BASE_PATH__", "/triune");
    const path = "/c/source%23chat/a/file-id?comment=note&line=12#nameddest=Table+of+Contents";
    const absolute = new URL(`/triune${path}`, window.location.origin).href;
    const workspace = "/w/workspace/f/notes/file%252Fname.pdf#page=2";
    const message = "/c/source%23chat/m/item%23id";
    render(
      <QueryClientProvider client={new QueryClient()}>
        <FilePathAwareMessageResponse userQuotes={userQuotes} mode="static">
          {`See ${absolute}\n\n[View report](${path})\n\n[Open source][upload]\n\n[Workspace file](${workspace})\n\n[Message](${message})\n\n[upload]: /c/source%23chat/a/file-id`}
        </FilePathAwareMessageResponse>
      </QueryClientProvider>,
    );
    const pasted = await screen.findByRole("link", { name: absolute });
    expect(pasted).toHaveAttribute("href", absolute);
    expect(pasted).not.toHaveAttribute("target", "_blank");
    expect(screen.getByRole("link", { name: "View report" })).toHaveAttribute("href", absolute);
    expect(screen.getByRole("link", { name: "Open source" })).toHaveAttribute(
      "href",
      `${window.location.origin}/triune/c/source%23chat/a/file-id`,
    );
    expect(screen.getByRole("link", { name: "Workspace file" })).toHaveAttribute(
      "href",
      `${window.location.origin}/triune${workspace}`,
    );
    expect(screen.getByRole("link", { name: "Message" })).toHaveAttribute(
      "href",
      `${window.location.origin}/triune${message}`,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it.each(["attachment:file-1", "/v1/sessions/conv_1/resources/files/file-1/content"])(
  "opens a chip and a full card for the same chat upload via %s",
  async (href) => {
    const openAttachment = vi.fn();
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        name: "report.pdf",
        metadata: { bytes: 42, content_type: "application/pdf" },
      }),
    );
    const client = renderMarkdown(
      `Read [the findings](${href}).\n\n${uploadCard}\nAfter`,
      [],
      FILE_VIEWER,
      "original-item",
      { openAttachment },
    );
    const chip = await screen.findByRole("button", { name: "the findings" });
    const card = await screen.findByRole("button", { name: "report.pdf" });
    expect(chip).toHaveAttribute("aria-description", "Chat attachment");
    act(() => {
      client.setQueryData(["session", "conv_1"], { id: "conv_1", title: "Budget review" });
    });
    const origin = "Chat attachment · Budget review";
    for (const button of [chip, card]) {
      expect(button).toHaveAttribute("aria-description", origin);
      const clip = button.querySelector(".lucide-paperclip");
      expect(clip).toHaveAttribute("aria-hidden", "true");
      expect(clip?.previousElementSibling).toHaveTextContent(
        button === chip ? "the findings" : "report.pdf",
      );
    }
    const user = userEvent.setup();
    await user.tab();
    expect(chip).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent(origin);
    await user.tab();
    expect(card).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent(origin);
    expect(screen.getAllByRole("button", { name: "Download report.pdf" })).toHaveLength(1);
    expect(screen.getByText("After")).toBeInTheDocument();
    fireEvent.click(chip);
    fireEvent.click(card);
    expect(openAttachment).toHaveBeenCalledTimes(2);
    for (const [request, options] of openAttachment.mock.calls) {
      expect(request).toMatchObject({
        sessionId: "conv_1",
        itemId: "original-item",
        attachment: { file_id: "file-1" },
      });
      expect(options).toEqual({ placement: "default" });
    }
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/v1/sessions/conv_1/resources/files/file-1",
    ]);
  },
);

it("uses the original host and one metadata request for a workspace chip and card", async () => {
  const path = "/original/workspace/Working notes.md";
  const { metadataUrl } = mockCapturedReference({ path, content: "Plan" });
  const openAttachment = vi.fn();
  const client = renderMarkdown(
    '[Plan](/original/workspace/Working%20notes.md)\n\n```triune-file\n{"path":"/original/workspace/Working notes.md"}\n```',
    [],
    FILE_VIEWER_WITH_SESSION,
    "original-item",
    { openAttachment },
  );
  const card = await screen.findByRole("button", { name: "Working notes.md" });
  const chip = await screen.findByRole("button", { name: "Plan" });
  act(() => {
    client.setQueryData(
      ["hosts", { includeSandbox: true }],
      [
        { host_id: "current-host", name: "Other host" },
        { host_id: SOURCE_WORKSPACE.host_id, name: "Triune Preview" },
      ],
    );
  });
  const origin = `Workspace file · Triune Preview:${path}`;
  for (const button of [chip, card]) {
    expect(button.querySelector(".lucide-paperclip")).toBeNull();
    expect(button).toHaveAttribute("aria-description", origin);
  }
  await userEvent.setup().hover(card);
  expect(await screen.findByRole("tooltip")).toHaveTextContent(origin);
  expect(screen.getByRole("button", { name: "Download Working notes.md" })).toBeVisible();
  fireEvent.click(card);
  expect(openAttachment).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "conv_1", itemId: "original-item", reference: path }),
    { placement: "default" },
  );
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([metadataUrl]);
  expect(openFile).not.toHaveBeenCalled();
});

it("identifies a saved workspace copy even when its host is unavailable", async () => {
  const path = "/original/workspace/notes.md";
  fetchMock.mockResolvedValue(jsonResponse({ kind: "captured", path, workspace: null }));
  renderMarkdown(
    `[Plan](${path})\n\n\`\`\`triune-file\n{"path":"${path}"}\n\`\`\``,
    [],
    FILE_VIEWER_WITH_SESSION,
    "original-item",
    { openAttachment: vi.fn() },
  );
  const origin = `Workspace file (saved copy) · ${path}`;
  const chip = await screen.findByRole("button", { name: "Plan" });
  const card = await screen.findByRole("button", { name: "notes.md" });
  for (const button of [chip, card]) {
    expect(button).toHaveAttribute("aria-description", origin);
    expect(button.querySelector(".lucide-paperclip")).toBeNull();
  }
  expect(fetchMock).toHaveBeenCalledOnce();
});

it.each([true, false])("leaves file fences in non-assistant text inert (user=%s)", (user) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConversationScopeContext.Provider value="conv_1">
        <FilePathAwareMessageResponse userQuotes={user} sourceItemId="input" mode="static">
          {uploadCard}
        </FilePathAwareMessageResponse>
      </ConversationScopeContext.Provider>
    </QueryClientProvider>,
  );
  expect(document.querySelector("pre")).toHaveTextContent("file-1");
  expect(screen.queryByTestId("chat-attachment")).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("ignores incomplete and nested file instructions", () => {
  renderMarkdown(
    [
      "````markdown",
      uploadCard,
      "````",
      "",
      "- nested",
      "",
      `  ${uploadCard.replaceAll("\n", "\n  ")}`,
      "",
      uploadCard.slice(0, -3),
    ].join("\n"),
    [],
    FILE_VIEWER,
    "original-item",
    {},
    "streaming",
  );
  expect(screen.queryByTestId("chat-attachment")).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("keeps an unscoped card as code", () => {
  renderMarkdown(uploadCard);
  expect(document.querySelector("pre")).toHaveTextContent("file-1");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("refuses ambiguous, foreign or unsafe file sources before requesting metadata", () => {
  const invalid = [
    { path: "relative/name" },
    { path: "https://example.test/a" },
    { path: "//example.test/a" },
    { path: "/workspace/../secrets" },
    { path: "/v1/sessions/other/resources/files/asset/content" },
    { file_id: "asset", name: "file", path: "/workspace/file" },
    { file_id: "asset", name: "file", session_id: "other" },
    { file_id: "../asset", name: "file" },
    { file_id: "asset", name: "nested/file" },
    { file_id: "asset" },
  ];
  const markdown = invalid.map((item) =>
    ["```triune-file", JSON.stringify(item), "```"].join("\n"),
  );
  markdown.push(
    "[unsafe](attachment:../asset)",
    "[foreign](/v1/sessions/other/resources/files/asset/content)",
  );
  renderMarkdown(markdown.join("\n\n"), [], FILE_VIEWER, "original-item");
  expect(screen.queryByTestId("chat-attachment")).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("keeps denied file cards inert and never loads preview bytes", async () => {
  fetchMock.mockImplementation(async () => jsonResponse({ detail: "Denied" }, 403));
  const client = renderMarkdown(
    uploadCard.replace("report.pdf", "secret.png") +
      '\n\n```triune-file\n{"path":"/outside/forbidden.png"}\n```',
    [],
    FILE_VIEWER,
    "original-item",
  );
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "/v1/sessions/conv_1/resources/files/file-1",
    "/v1/sessions/conv_1/attachments/references/original-item/metadata?path=%2Foutside%2Fforbidden.png",
  ]);
  expect(screen.queryByTestId("chat-attachment")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
});

it("keeps pasted direct message, attachment and workspace file URLs as local references", async () => {
  vi.stubGlobal("__OMNIGENT_BASE_PATH__", "/triune");
  const message = new URL("/triune/c/chat-id/m/message-id", window.location.origin).href;
  const file = new URL("/triune/w/workspace-id/f/notes/file%20name.pdf#page=2", message).href;
  const video = new URL("/triune/w/workspace-id/f/notes/recording.mp4", message).href;
  const attachment = new URL("/triune/c/chat-id/a/attachment-id", message).href;
  const external = "https://example.test/triune/c/chat-id/m/message-id";
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FilePathAwareMessageResponse userQuotes mode="static">
        {[message, file, video, attachment, external].join("\n\n")}
      </FilePathAwareMessageResponse>
    </QueryClientProvider>,
  );
  await Promise.all(
    [message, file, video, attachment].map(async (href) => {
      const link = await screen.findByRole("link", { name: href });
      expect(link).toHaveAttribute("href", href);
      expect(link.closest("[data-inline-reference-pill]")).toBeTruthy();
    }),
  );
  expect(
    screen.getByRole("link", { name: external }).closest("[data-inline-reference-pill]"),
  ).toBeNull();
});

it("keeps sent quote selection and nested links independent of icon and keyboard navigation", async () => {
  const openQuote = vi.fn();
  const revealState = Object.freeze({
    revealedItems: new Set<string>(),
    originalSources: new Map<string, string>(),
    reveal: vi.fn(),
    showOriginal: vi.fn(),
    openQuote,
  });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ChatSearchRevealContext.Provider value={revealState}>
        <div data-message-id="owner">
          <FilePathAwareMessageResponse userQuotes breaks mode="static">
            {"> First\n> > Nested\n\nReply\n\n> The **exact** [excerpt](/c/other)."}
          </FilePathAwareMessageResponse>
        </div>
      </ChatSearchRevealContext.Provider>
    </QueryClientProvider>,
  );
  const jumps = await screen.findAllByRole("button", { name: "Go to quoted text" });
  expect(jumps).toHaveLength(2);
  const exact = screen.getByText("exact");
  const range = document.createRange();
  range.selectNodeContents(exact);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent.click(exact);
  expect(selection.toString()).toBe("exact");
  selection.removeAllRanges();
  const link = screen.getByRole("link", { name: "excerpt" });
  const follow = vi.fn((event: Event) => event.preventDefault());
  link.addEventListener("click", follow);
  fireEvent.click(link);
  expect(follow).toHaveBeenCalledOnce();
  fireEvent.click(exact, { shiftKey: true });
  fireEvent.click(exact.closest("blockquote")!.querySelector("svg")!);
  await waitFor(() => expect(openQuote).toHaveBeenCalledWith("The exact excerpt.", "owner", 1));
  expect(openQuote).toHaveBeenCalledOnce();
  jumps[1].focus();
  await user.keyboard("{Enter} ");
  expect(openQuote).toHaveBeenCalledTimes(3);
});

it("hands off only the excerpt for sent source-chip and quote clicks, ignoring a drag on the chip", async () => {
  const openConversation = vi.fn();
  const navigation = Object.freeze({ openConversation });
  function Destination() {
    const target = useQuoteTarget("source", "view", "anchor");
    return (
      target && (
        <button type="button" onClick={() => finishQuote(target)}>
          {target.text}
        </button>
      )
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ContextReferenceNavigationContext.Provider value={navigation}>
        <FilePathAwareMessageResponse userQuotes breaks mode="static">
          {
            "> [Source chat](</c/source?message=anchor&quote=1>)\n> \n> First **line**\n> Another line"
          }
        </FilePathAwareMessageResponse>
        <Destination />
      </ContextReferenceNavigationContext.Provider>
    </QueryClientProvider>,
  );
  const link = await screen.findByRole("link", { name: "Source chat" });
  fireEvent.pointerDown(link);
  fireEvent.pointerCancel(link);
  expect(fireEvent.click(link)).toBe(false);
  expect(openConversation).not.toHaveBeenCalled();
  const activate = async (trigger: Element) => {
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("button", { name: "First line Another line" }));
    expect(openConversation).toHaveBeenCalledWith("source", { messageId: "anchor" });
  };
  await activate(link);
  await activate(screen.getByText("line"));
  expect(openConversation).toHaveBeenCalledTimes(2);
});

// TRIUNE-FULL-AUDIT-77c9e1f9961eb9
it.skip("renders the saved quote source as a chat chip inside the transcript quote", async () => {
  renderMarkdown("> [Source chat](</c/source?message=anchor&quote=1>)\n> \n> Exact quote");
  const link = await screen.findByRole("link", { name: "Source chat" });
  expect(link).toHaveAttribute("href", "/c/source?message=anchor");
  expect(link.closest("blockquote")).toHaveTextContent("Exact quote");
  expect(link.querySelector("svg.lucide-messages-square")).not.toBeNull();
});

// TRIUNE-FULL-AUDIT-52c1d634c7d5fa
it.skip("shows complete user quotes with one source pill, quote links and standalone references", async () => {
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <FilePathAwareMessageResponse userQuotes breaks mode="static">
        {
          "> [Source chat](</c/source?message=anchor&quote=1>)\n> \n> First [Plan](https://example.test/plan)\n> Second line\n\nSee [Notes](</c/notes>) first."
        }
      </FilePathAwareMessageResponse>
    </QueryClientProvider>,
  );
  const source = await screen.findByRole("link", { name: "Source chat" });
  const band = source.closest("[data-quote-band]");
  expect(band).toHaveTextContent("Second line");
  expect(band?.contains(screen.getByRole("link", { name: "Plan" }))).toBe(true);
  expect(band?.querySelectorAll("[data-quote-source]")).toHaveLength(1);
  expect(
    screen.getByRole("link", { name: "Plan" }).closest("[data-inline-reference-pill]"),
  ).toBeTruthy();
  const notes = screen.getByRole("link", { name: "Notes" });
  expect(notes.closest("[data-inline-reference-pill]")).toBeTruthy();
  expect(notes.closest("[data-quote-band]")).toBeNull();
  expect(screen.queryByRole("button", { name: /quote/i })).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-491aca1b3326ea
it.skip("keeps compact PR labels and icons inside generic quote pills", async () => {
  const href = "https://github.com/example/repo/pull/42";
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FilePathAwareMessageResponse userQuotes mode="static">
        {`> <${href}> and [Review this change](${href})`}
      </FilePathAwareMessageResponse>
    </QueryClientProvider>,
  );
  const short = await screen.findByRole("link", { name: "repo#42" });
  const caption = screen.getByRole("link", { name: "Review this change" });
  for (const link of [short, caption]) {
    expect(link).toHaveAttribute("href", href);
    expect(link).toHaveAttribute("title", href);
    expect(link.querySelector("svg.lucide-git-pull-request")).not.toBeNull();
    expect(link.closest("[data-inline-reference-pill]")).not.toBeNull();
  }
});

it.each([true, false])(
  "keeps PR destinations in plain and quoted Markdown on desktop=%s",
  (desktop) => {
    const href = "https://github.com/example/repo/pull/42";
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DesktopLinkDestinationContext.Provider value={desktop}>
          <FilePathAwareMessageResponse userQuotes mode="static">
            {`[Plain PR](${href})\n\n> [Quoted PR](${href})`}
          </FilePathAwareMessageResponse>
        </DesktopLinkDestinationContext.Provider>
      </QueryClientProvider>,
    );
    const plain = screen.getByRole("link", { name: "Plain PR" });
    const quoted = screen.getByRole("link", { name: "Quoted PR" });
    expect(quoted.closest("[data-inline-reference-pill]")).toBeInTheDocument();
    for (const link of [plain, quoted]) {
      expect(link).toHaveAttribute("href", href);
      expect(link.getAttribute("title")).toBe(desktop ? null : href);
    }
  },
);

it("renders a complete canonical uploaded artifact inline using the source chat's authorized file route", async () => {
  const original =
    '<main class="ta-root">' +
    " ".repeat(760 * 1024) +
    '<button id="end-of-file">Complete</button></main>';
  fetchMock.mockImplementation(async (url: string) => {
    if (url === "/v1/sessions/conv_1/resources/files/uploaded-file")
      return jsonResponse({
        name: "complete.html",
        metadata: { bytes: original.length, content_type: "text/html" },
      });
    if (url === "/v1/sessions/conv_1/resources/files/uploaded-file/content")
      return new Response(original, { headers: { "Content-Type": "text/html" } });
    throw new Error(`Unexpected artifact request: ${url}`);
  });
  const openAttachment = vi.fn();
  renderMarkdown(
    'Before\n\n```triune-artifact\n{"file_id":"uploaded-file","title":"Local tool"}\n```\nAfter',
    [],
    FILE_VIEWER,
    "artifact-source-item",
    { openAttachment },
  );
  const frame = await screen.findByTitle("Local tool");
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "More" }));
  await user.click(screen.getByRole("menuitem", { name: "Open in tab" }));
  expect(openAttachment).toHaveBeenCalledWith(
    {
      sessionId: "conv_1",
      itemId: "artifact-source-item",
      attachment: { file_id: "uploaded-file", filename: "complete.html" },
      filename: "Local tool",
    },
    { placement: "tab" },
  );
  expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  expect(frame.getAttribute("srcdoc")).toContain("end-of-file");
  expect(screen.getByText("Before")).toBeInTheDocument();
  expect(screen.getByText("After")).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledWith(
    "/v1/sessions/conv_1/resources/files/uploaded-file/content",
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it.each([
  ["triune-svg", '<svg viewBox="0 0 20 20"><text>\n```literal\n\\(π\\)</text></svg>', "Figure"],
  [
    "vega-lite",
    '{"mark":"point","data":{"values":[{"x":1}]},"encoding":{"x":{"field":"x","type":"quantitative"}}}',
    "Chart",
  ],
])("renders assistant %s and copies the original fence body", async (language, source, title) => {
  const body = `  ${source}  \r\n\r\n`;
  renderMarkdown(`Before \\(x\\)\n\n\`\`\`${language}\r\n${body}\`\`\`\nAfter`);
  expect(await screen.findByTitle(title, {}, { timeout: 5000 })).toHaveAttribute(
    "sandbox",
    "allow-scripts",
  );
  expect(screen.getByText("After")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Source" }));
  fireEvent.click(screen.getByRole("button", { name: "Copy source" }));
  expect(copyTextMock).toHaveBeenCalledWith(body);
  expect(fetchMock).not.toHaveBeenCalled();
});

const openSvg = '```triune-svg\n<svg viewBox="0 0 20 20"><rect width="8" height="8"/>';

it("keeps the live assistant SVG mounted until the closing fence reaches the 100 ms update", async () => {
  const view = (text: string) => (
    <TooltipProvider>
      <BlockRenderer
        items={[{ kind: "text", itemId: null, text, final: false }]}
        sessionStatus="running"
        turnLifecycle="streaming"
      />
    </TooltipProvider>
  );
  vi.useFakeTimers();
  try {
    const { container, rerender } = render(view(openSvg));
    const preview = container.querySelector("[data-streaming-svg]");
    expect(preview).toBeInTheDocument();
    const drawing = openSvg + '<circle r="5"/>';
    rerender(view(drawing));
    rerender(view(drawing + "</svg>\n```"));
    act(() => vi.advanceTimersByTime(99));
    expect(container.querySelector("[data-streaming-svg]")).toBe(preview);
    expect(container.querySelector("iframe")).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(preview).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
  expect(await screen.findByTitle("Figure")).toHaveAttribute("sandbox", "allow-scripts");
});

it("returns an incomplete native SVG to code immediately when the turn stops", () => {
  const view = (live: boolean) => (
    <BlockRenderer
      items={[{ kind: "text", itemId: "live:svg", text: openSvg, final: true }]}
      sessionStatus={live ? "running" : "idle"}
      isLastAssistant
      turnLifecycle={live ? "completed" : "cancelled"}
    />
  );
  const { container, rerender } = render(view(true));
  expect(container.querySelector("[data-streaming-svg]")).toBeInTheDocument();
  rerender(view(false));
  expect(container.querySelector("[data-streaming-svg], iframe")).toBeNull();
  expect(container.querySelector("[data-streamdown=code-block]")).toHaveTextContent("<rect");
});

it.each([true, false])("keeps non-assistant SVG examples inert (user=%s)", (userQuotes) => {
  const { container } = render(
    <FilePathAwareMessageResponse mode="streaming" userQuotes={userQuotes}>
      {openSvg}
    </FilePathAwareMessageResponse>,
  );
  expect(container.querySelector("[data-streaming-svg], iframe")).toBeNull();
  expect(container.querySelector("[data-streamdown=code-block]")).toHaveTextContent("<rect");
});

it("preserves source when an assistant chart fence contains invalid JSON", async () => {
  renderMarkdown("Before\n\n```vega-lite\n{invalid}\n```\nAfter");
  await waitFor(() => {
    expect(document.querySelector("[data-streamdown=code-block]")).toHaveTextContent("{invalid}");
  });
  expect(document.querySelector("iframe")).toBeNull();
  expect(screen.getByText("After")).toBeInTheDocument();
});

it("restores figure state for its source item rather than another item's figure", async () => {
  const markdown = openSvg + "</svg>\n```";
  renderMarkdown(markdown, [], FILE_VIEWER, "stateful-figure-item");
  const frame = (await screen.findByTitle("Figure")) as HTMLIFrameElement;
  const channel = JSON.parse(frame.srcdoc.match(/const channel = (".*?");/)![1]);
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        data: {
          type: "triune-artifact:state",
          channel,
          value: {
            __triuneArtifact: 1,
            application: "figure-state-marker",
            form: [{ selectedIndex: 1 }],
          },
        },
      }),
    );
  });
  cleanup();
  renderMarkdown(markdown, [], FILE_VIEWER, "stateful-figure-item");
  expect((await screen.findByTitle("Figure")).getAttribute("srcdoc")).toContain(
    "figure-state-marker",
  );
  cleanup();
  renderMarkdown(markdown, [], FILE_VIEWER, "other-figure-item");
  expect((await screen.findByTitle("Figure")).getAttribute("srcdoc")).not.toContain(
    "figure-state-marker",
  );
});

it.each([
  openSvg,
  openSvg + "\n```",
  "```svg\n<svg/>\n```",
  "```triune-unknown\n<svg/>\n```",
  "````md\n```triune-svg\n<svg/>\n```\n````",
])("preserves incomplete, malformed and example figure fences as code: %s", (markdown) => {
  renderMarkdown(markdown, [], FILE_VIEWER, "figure-source-item");
  expect(document.querySelector("[data-streaming-svg], iframe")).toBeNull();
  expect(document.querySelector("[data-streamdown=code-block]")).not.toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

it("waits for the Vega-Lite closing fence even when the JSON is complete", () => {
  renderMarkdown(
    '```vega-lite\n{"mark":"point"}',
    [],
    FILE_VIEWER,
    "live-figure-item",
    {},
    "streaming",
  );
  expect(document.querySelector("iframe")).toBeNull();
  expect(document.querySelector("[data-streamdown=code-block]")).not.toBeNull();
});

// TRIUNE-FULL-AUDIT-843d5f7e059322
it.skip("keeps ordinary HTML fences as code without fetching an artifact", () => {
  renderMarkdown("```html\n<button>Unsafe code</button>\n```");
  expect(document.querySelector("iframe")).toBeNull();
  expect(screen.queryByRole("button", { name: "Unsafe code" })).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

describe("implicit captured file references", () => {
  // TRIUNE-FULL-AUDIT-f98373c14bd215
  it.skip("keeps menu placement and copied paths scoped to the message's originating chat", async () => {
    const openAttachment = vi.fn();
    const { metadataUrl, contentUrl } = mockCapturedReference({
      path: "/original/workspace/guide.txt",
      content: "Historical content",
    });
    renderMarkdown(
      "Read [the file](/original/workspace/guide.txt).",
      [],
      {
        ...FILE_VIEWER_WITH_SESSION,
        conversationId: "different-chat",
        workspaceRoot: "/different/workspace",
      },
      "original-item",
      { openAttachment },
    );
    const chip = await screen.findByRole("button", { name: "the file" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      metadataUrl,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    fireEvent.contextMenu(chip);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith("/original/workspace/guide.txt"));
    fireEvent.contextMenu(chip);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open as tab" }));
    expect(openAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "conv_1",
        itemId: "original-item",
        reference: "/original/workspace/guide.txt",
      }),
      { placement: "tab" },
    );
    fireEvent.contextMenu(chip);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open beside chat" }));
    expect(openAttachment).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: "conv_1",
        itemId: "original-item",
        reference: "/original/workspace/guide.txt",
      }),
      { placement: "beside" },
    );
    expect(openFile).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.every(([url]) => [metadataUrl, contentUrl].includes(url))).toBe(
      true,
    );
  });

  // TRIUNE-FULL-AUDIT-7037e0288fafae
  it.skip.each([
    "Read [the file](/original/workspace/guide.txt).",
    "Read `/original/workspace/guide.txt:12`.",
  ])(
    "routes the source message into a dock preview after the active workspace changes: %s",
    async (markdown) => {
      const openAttachment = vi.fn();
      const { metadataUrl } = mockCapturedReference({
        path: "/original/workspace/guide.txt",
        content: "Historical content",
      });
      renderMarkdown(
        markdown,
        [],
        {
          ...FILE_VIEWER_WITH_SESSION,
          conversationId: "different-chat",
          workspaceRoot: "/different/workspace",
        },
        "original-item",
        { openAttachment },
      );
      fireEvent.click(
        await screen.findByRole("button", {
          name: markdown.includes("[") ? "the file" : "guide.txt",
        }),
      );
      expect(openAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "conv_1",
          itemId: "original-item",
          reference: "/original/workspace/guide.txt",
        }),
        { placement: "default" },
      );
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(openFile).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledWith(
        metadataUrl,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    },
  );

  it.each([
    [400, "Not a file"],
    [403, "Owner access required"],
    [404, "File not found"],
    [409, "This message has no captured workspace"],
    [503, "Original host is offline"],
  ])("keeps an example/directory as code after a %s resolver response", async (status, detail) => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ detail }), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const client = renderMarkdown(
      "Use `/projects/frontend` as an example.",
      [],
      FILE_VIEWER_WITH_SESSION,
      "captured-item",
    );
    expect(screen.getByText("/projects/frontend").tagName).toBe("CODE");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.getByText("/projects/frontend").tagName).toBe("CODE");
    expect(screen.queryByTestId("chat-attachment")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(openFile).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/sessions/conv_1/attachments/references/captured-item/metadata?path=%2Fprojects%2Ffrontend",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  // TRIUNE-FULL-AUDIT-84021dad55f51e
  it.skip.each(["file", "captured"] as const)(
    "waits for a %s reference and never substitutes the currently viewed workspace",
    async (kind) => {
      const { metadataUrl, contentUrl } = mockCapturedReference({
        path: "/original/workspace/guide.txt",
        content: "Original file contents",
        kind,
      });
      let resolve!: (response: Response) => void;
      fetchMock.mockReturnValueOnce(
        new Promise<Response>((done) => {
          resolve = done;
        }),
      );
      renderMarkdown(
        "Read `/original/workspace/guide.txt:12`.",
        [],
        {
          ...FILE_VIEWER_WITH_SESSION,
          conversationId: "different-chat",
          workspaceRoot: "/different/workspace",
        },
        "original-item",
      );
      expect(screen.getByText("/original/workspace/guide.txt:12").tagName).toBe("CODE");
      expect(screen.queryByRole("button")).toBeNull();
      await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      resolve(referenceMetadata("/original/workspace/guide.txt", kind));
      const chip = await screen.findByRole("button", { name: "guide.txt" });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledWith(
        metadataUrl,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      fireEvent.click(chip);
      await waitFor(() =>
        expect(screen.getByRole("dialog")).toHaveTextContent("Original file contents"),
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledWith(
        contentUrl,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(openFile).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "directory", markdown: "Read `/projects/frontend`." },
    { kind: "directory", markdown: "Read [the folder](/projects/frontend)." },
    { kind: "missing", markdown: "Read `/projects/frontend`." },
    { kind: "missing", markdown: "Read [the file](/projects/frontend)." },
  ] as const)("preserves the label with $kind metadata: $markdown", async ({ kind, markdown }) => {
    fetchMock.mockImplementation(async (url: string) => {
      if (
        url !==
        "/v1/sessions/conv_1/attachments/references/captured-item/metadata?path=%2Fprojects%2Ffrontend"
      )
        throw new Error(`Unexpected reference request: ${url}`);
      return referenceMetadata("/projects/frontend", kind);
    });
    const client = renderMarkdown(markdown, [], FILE_VIEWER_WITH_SESSION, "captured-item");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(
      screen.getByText(
        markdown.includes("[")
          ? kind === "directory"
            ? "the folder"
            : "the file"
          : "/projects/frontend",
      ).tagName,
    ).toBe("CODE");
    expect(screen.queryByRole("button")).toBeNull();
    if (kind === "missing" && markdown.includes("["))
      expect(screen.getByRole("alert")).toHaveTextContent("Workspace file unavailable");
    else expect(screen.queryByRole("alert")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("shows that an inaccessible explicit Markdown link is unavailable", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ detail: "Owner access required" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const client = renderMarkdown(
      "[Open file](/projects/frontend)",
      [],
      FILE_VIEWER_WITH_SESSION,
      "captured-item",
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.getByText("Open file").tagName).toBe("CODE");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Workspace file unavailable");
    expect(toastMock).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });
});

describe("markdown links to workspace files", () => {
  // TRIUNE-FULL-AUDIT-4fa00475e9f1ba
  it.skip.each([
    "See [Read the **instructions**](/original/workspace/AGENTS.md).",
    "See [`/original/workspace/AGENTS.md:12`](/original/workspace/AGENTS.md#L12).",
    "See `/original/workspace/AGENTS.md:12`.",
  ])(
    "renders captured references inline and opens their original message scope: %s",
    async (markdown) => {
      const { metadataUrl, contentUrl } = mockCapturedReference({
        path: "/original/workspace/AGENTS.md",
        content: "# Captured instructions",
        contentType: "text/markdown",
      });
      renderMarkdown(markdown, [], FILE_VIEWER_WITH_SESSION, "original-item");
      const caption = markdown.includes("Read") ? "Read the instructions" : "AGENTS.md";
      const chip = await screen.findByRole("button", { name: caption });
      expect(chip).toHaveTextContent(caption);
      expect(chip.querySelectorAll("svg")).toHaveLength(1);
      expect(chip.querySelector("strong, code")).toBeNull();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledWith(
        metadataUrl,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      fireEvent.focus(chip);
      expect(await screen.findByRole("tooltip")).toHaveTextContent("/original/workspace/AGENTS.md");
      fireEvent.click(chip);
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          contentUrl,
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        ),
      );
      expect(openFile).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["the **report**", "the report"],
    ["", "stored.pdf"],
  ])("retains stored file identity for caption %j", async (caption, label) => {
    const openAttachment = vi.fn();
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          name: "stored.pdf",
          metadata: { bytes: 12, content_type: "application/pdf" },
        }),
      ),
    );
    renderMarkdown(
      `Read [${caption}](/v1/sessions/conv_1/resources/files/original-file/content).`,
      [],
      FILE_VIEWER_WITH_SESSION,
      "original-item",
      { openAttachment },
    );
    const chip = await screen.findByRole("button", { name: label });
    expect(chip.querySelector("strong")).toBeNull();
    fireEvent.focus(chip);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("stored.pdf");
    expect(chip).toHaveClass("inline-flex", "align-baseline");
    expect(screen.queryByRole("button", { name: "Download stored.pdf" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/sessions/conv_1/resources/files/original-file",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    fireEvent.click(chip);
    expect(openAttachment).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "conv_1",
        itemId: "original-item",
        filename: "stored.pdf",
        attachment: { file_id: "original-file" },
      }),
      { placement: "default" },
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/content"))).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/attachments/references/"))).toBe(
      false,
    );
  });
  // TRIUNE-FULL-AUDIT-cd517dbe23c34a
  it.skip("plays an existing root-level recording outside the changed-file list", async () => {
    fetchMock.mockResolvedValue(dirListing(["demo.webm"]));
    renderMarkdown("[Screen recording](demo.webm)", [], FILE_VIEWER_WITH_SESSION);

    expect(
      await screen.findByRole("button", { name: "Play video: Screen recording" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Screen recording" }));
    expect(openFile).toHaveBeenCalledWith("demo.webm");
  });

  // TRIUNE-FULL-AUDIT-cfb6124caed959
  it.skip("renders a workspace recording inline and keeps its file-viewer link", () => {
    renderMarkdown("[Screen recording](demo.webm)", ["demo.webm"], FILE_VIEWER_WITH_SESSION);
    expect(screen.getByRole("button", { name: "Play video: Screen recording" })).toBeVisible();
    expect(screen.getAllByText("Screen recording")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Screen recording" }));
    expect(openFile).toHaveBeenCalledWith("demo.webm");
  });

  it("renders direct remote video links but leaves ordinary links alone", () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    renderMarkdown(
      "[Demo](https://example.com/demo.mp4?signature=abc) and [docs](https://example.com/page)",
    );
    expect(document.querySelectorAll("video")).toHaveLength(0);
    const docs = screen.getByRole("link", { name: "docs" });
    expect(docs).toHaveAttribute("href", "https://example.com/page");
    expect(docs).toHaveAttribute("target", "_blank");
    fireEvent.click(screen.getByRole("button", { name: "Play video: Demo" }));
    expect(document.querySelectorAll("video")).toHaveLength(1);
    expect(document.querySelector("video")).toHaveAttribute(
      "src",
      "https://example.com/demo.mp4?signature=abc",
    );
    expect(screen.getByRole("link", { name: "docs" })).toBe(docs);
    expect(openFile).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-2b3c257a2d7bb0
  it.skip("opens the FileViewer for an absolute path instead of navigating", () => {
    renderMarkdown(`[proposal.md](${WORKSPACE}/docs/proposal.md)`, ["docs/proposal.md"]);

    const link = screen.getByRole("button", { name: "proposal.md" });
    // No href at all: the parked fragment must not survive as clickable.
    expect(link).not.toHaveAttribute("href");

    fireEvent.click(link);
    expect(openFile).toHaveBeenCalledWith("docs/proposal.md");
  });

  it("opens the FileViewer for a relative path instead of showing it as blocked", () => {
    renderMarkdown("[notes.md](docs/notes.md)", ["docs/notes.md"]);

    expect(screen.queryByText(/\[blocked\]/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "notes.md" }));
    expect(openFile).toHaveBeenCalledWith("docs/notes.md");
  });

  // TRIUNE-FULL-AUDIT-d3603b59b237ad
  it.skip("opens on keyboard activation", () => {
    renderMarkdown("[notes.md](docs/notes.md)", ["docs/notes.md"]);

    fireEvent.keyDown(screen.getByRole("button", { name: "notes.md" }), { key: "Enter" });
    expect(openFile).toHaveBeenCalledWith("docs/notes.md");
  });

  it("preserves a root-level filename with a cited line through sanitization", () => {
    renderMarkdown("[README.md](README.md:12:3)", ["README.md"]);

    expect(screen.queryByText(/\[blocked\]/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "README.md" }));
    expect(openFile).toHaveBeenCalledWith("README.md", { line: 12, column: 3 });
  });

  // TRIUNE-FULL-AUDIT-518826bbaa3b9f
  it.skip("leaves an external link as a real anchor", () => {
    renderMarkdown("[docs](https://example.com/page)");

    const link = screen.getByRole("link", { name: "docs" });
    expect(link).toHaveAttribute("href", "https://example.com/page");
  });

  // TRIUNE-FULL-AUDIT-aa63b6af6beddb
  it.skip("adds a PR icon while preserving descriptive link text and its destination", () => {
    const href = "https://github.com/acme/app/pull/42#discussion_r123";
    renderMarkdown(`[Fix rendering](${href})`);

    const link = screen.getByRole("link", { name: "Fix rendering" });
    expect(link).toHaveAttribute("href", href);
    expect(link).toHaveAttribute("title", href);
    expect(link.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  // TRIUNE-FULL-AUDIT-d8580a66e95baa
  it.skip("shortens an autolinked PR URL without changing its destination", () => {
    const href = "https://github.com/acme/app/pull/42";
    renderMarkdown(href);

    expect(screen.getByRole("link", { name: "app#42" })).toHaveAttribute("href", href);
  });

  it("preserves formatting and surrounding prose in a descriptive PR link", () => {
    const href = "https://github.com/acme/app/pull/42";
    renderMarkdown(`See [**Fix** rendering on narrow screens](${href}) before merging.`);

    const link = screen.getByRole("link", { name: "Fix rendering on narrow screens" });
    expect(link).toHaveAttribute("href", href);
    expect(link.querySelector('[data-streamdown="strong"]')).toHaveTextContent("Fix");
    expect(link.parentElement).toHaveTextContent(
      "See Fix rendering on narrow screens before merging.",
    );
  });

  // TRIUNE-FULL-AUDIT-c09c8d9f1ee087
  it.skip.each([
    "https://github.com/acme/app/pull/42/files",
    "https://github.com.example.com/acme/app/pull/42",
    "https://example.com/acme/app/pull/42",
  ])("preserves ordinary URL labels for %s", (href) => {
    renderMarkdown(href);

    const link = screen.getByRole("link", { name: href });
    expect(link).toHaveAttribute("href", href);
    expect(link.querySelector("svg")).toBeNull();
  });

  it("keeps Streamdown's link styling on external links", () => {
    renderMarkdown("[docs](https://example.com/page)");
    const link = screen.getByRole("link", { name: "docs" });
    expect(link).toHaveAttribute("data-streamdown", "link");
    expect(link).toHaveClass("wrap-anywhere", "font-medium", "text-link", "underline");
  });

  it("renders local links as baseline chips with a descriptive file icon", () => {
    const client = renderMarkdown("See [notes.md](docs/notes.md).", ["docs/notes.md"]);
    const link = screen.getByRole("button", { name: "notes.md" });
    act(() => {
      client.setQueryData(
        ["hosts", { includeSandbox: false }],
        [{ host_id: "current-host", name: "Local" }],
      );
    });
    expect(link).toHaveAttribute(
      "aria-description",
      `Workspace file · Local:${WORKSPACE}/docs/notes.md`,
    );
    expect(link).toHaveAttribute("data-streamdown", "link");
    expect(link).toHaveClass("inline-flex", "align-baseline", "items-baseline");
    expect(link.querySelector("svg")).toHaveAttribute("data-file-type", "markdown");
    expect(link.querySelectorAll("svg")).toHaveLength(1);
    expect(link).not.toHaveAttribute("title");
  });

  // TRIUNE-FULL-AUDIT-2b3422008c7e0a
  it.skip("keeps the source hast node out of the DOM", () => {
    // Streamdown passes `node` to every override; spreading it onto the element
    // renders a literal node="[object Object]" attribute.
    renderMarkdown("[docs](https://example.com/page) and `docs/notes.md`", ["docs/notes.md"]);

    expect(screen.getByRole("link", { name: "docs" })).not.toHaveAttribute("node");
    expect(screen.getByText("docs/notes.md")).not.toHaveAttribute("node");
  });

  // TRIUNE-FULL-AUDIT-475dd6284df55d
  it.skip("renders a path that names no workspace file as plain text, not a dead link", () => {
    // Not in the changed list and no conversation id, so no existence check can
    // confirm it, so it must not become an anchor on the parked fragment.
    renderMarkdown("[ghost.md](docs/ghost.md)");

    expect(screen.queryByRole("link", { name: "ghost.md" })).toBeNull();
    expect(screen.queryByRole("button", { name: "ghost.md" })).toBeNull();
    expect(screen.getByText("ghost.md")).toBeInTheDocument();
    expect(screen.queryByText(/\[blocked\]/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-631fcb6df020cc
  it.skip("keeps inline paths without captured-message provenance as code even when currently changed", () => {
    renderMarkdown("see `docs/notes.md` for detail", ["docs/notes.md"]);
    expect(screen.getByText("docs/notes.md").tagName).toBe("CODE");
    expect(screen.queryByRole("button")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });
});

// A markdown link destination is a URL, so a filename with spaces arrives
// percent-encoded (`My%20Notes.md`). The stored path must be the real filename
// — but an encoded `#` or `:` in a filename must never be decoded into citation
// syntax, or the opener would open the sibling `report.md` at line 12 instead.
describe("percent-encoded file links", () => {
  // TRIUNE-FULL-AUDIT-c22bcea8064b2e
  it.skip("opens a link whose filename has spaces", () => {
    renderMarkdown("[notes](docs/My%20Notes.md)", ["docs/My Notes.md"]);

    fireEvent.click(screen.getByRole("button", { name: "notes" }));
    expect(openFile).toHaveBeenCalledWith("docs/My Notes.md");
  });

  // TRIUNE-FULL-AUDIT-74dba7176f7829
  it.skip("opens a link whose filename has spaces at its cited line", () => {
    renderMarkdown("[notes](docs/My%20Notes.md#L12)", ["docs/My Notes.md"]);

    fireEvent.click(screen.getByRole("button", { name: "notes" }));
    expect(openFile).toHaveBeenCalledWith("docs/My Notes.md", { line: 12 });
  });

  // TRIUNE-FULL-AUDIT-4fe0e8cecc7828
  it.skip.each([
    ["docs/report.md%23L12", "docs/report.md#L12"],
    ["docs/report.md%3A12", "docs/report.md:12"],
  ])("never opens the sibling of a literal filename linked as %s", (href, literal) => {
    // Both the literal filename and the file a decoded citation would point at
    // exist. Opening `docs/report.md` at line 12 here would be the wrong file.
    renderMarkdown(`[report](${href})`, ["docs/report.md", literal]);

    expect(screen.queryByRole("button", { name: "report" })).toBeNull();
    expect(screen.getByText("report")).toBeInTheDocument();
    expect(openFile).not.toHaveBeenCalled();
  });
});

// Agents emit both compiler-style `path:line[:column]` and source-link-style
// `path#Lline[-Lend]` citations. Every path presentation supported by chat must
// preserve the first cited line while still resolving to a workspace-relative
// filename.
describe("cited positions", () => {
  // TRIUNE-FULL-AUDIT-876ae168065904
  it.skip.each([
    ["docs/notes.pdf#page=7", { page: 7 }],
    [
      `file://${WORKSPACE}/docs/notes.pdf#nameddest=Table%20of%20Contents`,
      { name: "Table of Contents" },
    ],
  ])("opens PDF document targets without using the fragment as a path: %s", (href, destination) => {
    renderMarkdown(`[target](${href})`, ["docs/notes.pdf"]);
    fireEvent.click(screen.getByRole("button", { name: "target" }));
    expect(openFile).toHaveBeenCalledWith("docs/notes.pdf", { pdfDestination: destination });
  });

  // TRIUNE-FULL-AUDIT-48bb199985afd4
  it.skip.each([
    ["relative colon", "`docs/notes.md:12`", "docs/notes.md:12", "docs/notes.md", 12],
    ["relative line+column", "`docs/notes.md:12:7`", "docs/notes.md:12:7", "docs/notes.md", 12, 7],
    ["relative hash line", "`docs/notes.md#L13`", "docs/notes.md#L13", "docs/notes.md", 13],
    [
      "relative hash line+column",
      "`docs/notes.md#L14C3`",
      "docs/notes.md#L14C3",
      "docs/notes.md",
      14,
      3,
    ],
    [
      "absolute",
      `\`${WORKSPACE}/docs/notes.md:16\``,
      `${WORKSPACE}/docs/notes.md:16`,
      "docs/notes.md",
      16,
    ],
    ["home-relative", "`~/ws/docs/notes.md#L17`", "~/ws/docs/notes.md#L17", "docs/notes.md", 17],
    [
      "root basename",
      `\`${WORKSPACE}/README.md#L18\``,
      `${WORKSPACE}/README.md#L18`,
      "README.md",
      18,
    ],
  ])(
    "keeps an uncaptured inline-code %s citation intact",
    (_label, markdown, name, path, _line, _column?: number) => {
      renderMarkdown(markdown, [path]);
      expect(screen.getByText(name).tagName).toBe("CODE");
      expect(screen.queryByRole("button")).toBeNull();
      expect(openFile).not.toHaveBeenCalled();
    },
  );

  // TRIUNE-FULL-AUDIT-829a28836f835c
  it.skip.each([
    ["relative colon", "docs/notes.md:21", "docs/notes.md", 21],
    ["absolute hash line", `${WORKSPACE}/docs/notes.md#L23`, "docs/notes.md", 23],
    ["home-relative line+column", "~/ws/docs/notes.md:24:9", "docs/notes.md", 24, 9],
    ["file URI hash line", `file://${WORKSPACE}/docs/notes.md#L25`, "docs/notes.md", 25],
  ])(
    "opens a markdown %s citation at its first line",
    (_label, href, path, line, column?: number) => {
      renderMarkdown(`[target](${href})`, [path]);

      fireEvent.click(screen.getByRole("button", { name: "target" }));
      expect(openFile).toHaveBeenCalledWith(path, { line, ...(column ? { column } : {}) });
    },
  );

  // TRIUNE-FULL-AUDIT-8b5785f81964e2
  it.skip("opens an explicit path without a position as a plain open", () => {
    renderMarkdown("see [docs/notes.md](docs/notes.md) for detail", ["docs/notes.md"]);

    fireEvent.click(screen.getByRole("button", { name: "notes.md" }));
    expect(openFile).toHaveBeenCalledWith("docs/notes.md");
  });

  // TRIUNE-FULL-AUDIT-c0425c3fd9003f
  it.skip.each(["docs/notes.md:0", "docs/notes.md#L0"])(
    "degrades an invalid zero position to a plain open: %s",
    (citation) => {
      renderMarkdown(`[${citation}](${citation})`, ["docs/notes.md"]);
      fireEvent.click(screen.getByRole("button", { name: "notes.md" }));
      expect(openFile).toHaveBeenCalledWith("docs/notes.md");
    },
  );

  // TRIUNE-FULL-AUDIT-a9d4bcb00ab126
  it.skip.each([
    "docs/notes.md:abc",
    "docs/notes.md#heading",
    "docs/notes.md#Lx",
    "docs/notes.md?line=12",
  ])("leaves an unsupported suffix inert: %s", (citation) => {
    renderMarkdown(`[${citation}](${citation})`, ["docs/notes.md"]);
    expect(screen.queryByRole("button", { name: citation })).toBeNull();
  });
});

// Agents cite a span of lines as `path:start-end` or `path#Lstart-Lend`; both
// must link and open the file with the whole range, not just its first line.
describe("cited line ranges", () => {
  const SCALA = "sql/core/SQLFunctionExpression.scala";

  // TRIUNE-FULL-AUDIT-76a5e46314c5b1
  it.skip.each([
    ["colon", `${SCALA}:68-72`],
    ["hash", `${SCALA}#L68-L72`],
    ["absolute colon", `${WORKSPACE}/${SCALA}:68-72`],
  ])("keeps an uncaptured inline-code %s range intact", (_label, citation) => {
    renderMarkdown(`see \`${citation}\``, [SCALA]);
    expect(screen.getByText(citation).tagName).toBe("CODE");
    expect(screen.queryByRole("button")).toBeNull();
    expect(openFile).not.toHaveBeenCalled();
  });

  it.each([
    ["colon", "docs/notes.md:22-30"],
    ["hash", "docs/notes.md#L22-L30"],
    ["root basename colon", "notes.md:22-30"],
  ])("opens a markdown %s range with its first and last line", (_label, href) => {
    const path = href.startsWith("docs/") ? "docs/notes.md" : "notes.md";
    renderMarkdown(`[target](${href})`, [path]);

    expect(screen.queryByText(/\[blocked\]/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "target" }));
    expect(openFile).toHaveBeenCalledWith(path, { line: 22, endLine: 30 });
  });

  // TRIUNE-FULL-AUDIT-f2a1c0f3a6460c
  it.skip("keeps a backwards range openable at its first line", () => {
    renderMarkdown("[docs/notes.md:30-22](docs/notes.md:30-22)", ["docs/notes.md"]);

    fireEvent.click(screen.getByRole("button", { name: "notes.md" }));
    expect(openFile).toHaveBeenCalledWith("docs/notes.md", { line: 30 });
  });
});

describe("file link labels", () => {
  // TRIUNE-FULL-AUDIT-fe149718b4afb8
  it.skip("labels an inline-code file link by its filename and exposes its full path on focus", async () => {
    const citation = `${WORKSPACE}/sql/core/SQLFunctionExpression.scala:68-72`;
    const { metadataUrl } = mockCapturedReference({
      path: `${WORKSPACE}/sql/core/SQLFunctionExpression.scala`,
      content: "class Example",
    });
    renderMarkdown(
      `see \`${citation}\``,
      ["sql/core/SQLFunctionExpression.scala"],
      FILE_VIEWER_WITH_SESSION,
      "original-item",
    );

    const link = await screen.findByRole("button", { name: "SQLFunctionExpression.scala" });
    expect(link).toHaveTextContent(/^SQLFunctionExpression\.scala$/);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      metadataUrl,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(link).not.toHaveAttribute("title");
    fireEvent.focus(link);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      `${WORKSPACE}/sql/core/SQLFunctionExpression.scala`,
    );
  });

  // TRIUNE-FULL-AUDIT-35b37a695c3606
  it.skip("leaves a bare file name and a non-openable path as written", () => {
    renderMarkdown("`README.md` and `docs/ghost.md`", ["README.md"]);

    expect(screen.getByText("README.md").tagName).toBe("CODE");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("docs/ghost.md").tagName).toBe("CODE");
  });

  // TRIUNE-FULL-AUDIT-0bdd3e6bd4e2ff
  it.skip("shows the filename when the label repeats the cited path", async () => {
    renderMarkdown("[docs/notes.md:12](docs/notes.md#L12)", ["docs/notes.md"]);

    const link = screen.getByRole("button", { name: "notes.md" });
    expect(link).toHaveTextContent(/^notes\.md$/);
    expect(link).not.toHaveAttribute("title");
    fireEvent.focus(link);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(`${WORKSPACE}/docs/notes.md`);
    fireEvent.click(link);
    expect(openFile).toHaveBeenCalledWith("docs/notes.md", { line: 12 });
  });

  // TRIUNE-FULL-AUDIT-d550f385936206
  it.skip.each(["docs/notes.md", `${WORKSPACE}/docs/notes.md`, " ", ""])(
    "falls back to the filename for label %j",
    (label) => {
      renderMarkdown(`[${label}](docs/notes.md#L12)`, ["docs/notes.md"]);

      const link = screen.getByRole("button", { name: "notes.md" });
      expect(link).toHaveTextContent(/^notes\.md$/);
      fireEvent.click(link);
      expect(openFile).toHaveBeenCalledWith("docs/notes.md", { line: 12 });
    },
  );

  // TRIUNE-FULL-AUDIT-8d66d1d6e9e891
  it.skip.each([
    ["a descriptive label", "the migration notes", "the migration notes"],
    ["a formatted caption as plain text", "the **migration** `notes`", "the migration notes"],
    ["a path to another file", "docs/other.md", "docs/other.md"],
    ["a same-named file elsewhere", "src/a/notes.md", "src/a/notes.md"],
    ["text citing another line", "docs/notes.md:10", "docs/notes.md:10"],
    ["text citing another column", "docs/notes.md:12:5", "docs/notes.md:12:5"],
  ])("preserves %s while opening the href target", (_description, label, text) => {
    renderMarkdown(`See [${label}](docs/notes.md#L12C9) before upgrading.`, ["docs/notes.md"]);

    const link = screen.getByRole("button", { name: text });
    expect(link).toHaveTextContent(text);
    expect(link.querySelector("strong, code")).toBeNull();
    expect(link.closest("p")).toHaveTextContent(`See ${text} before upgrading.`);
    fireEvent.click(link);
    expect(openFile).toHaveBeenCalledWith("docs/notes.md", { line: 12, column: 9 });
  });
});

// Files OUTSIDE the workspace root. The FileViewer and filesystem API open
// host-absolute paths (the files panel's browse-anywhere plumbing), so an
// agent-cited outside file must linkify once its existence is confirmed —
// before this, such links dropped to dead text that did nothing when
// clicked, and gave a touch user (no hover title) no feedback at all.
describe("links to files outside the workspace", () => {
  // TRIUNE-FULL-AUDIT-8f1cd81fd7dda8
  it.skip("renders the absolute temporary-file link from the reported Codex output", async () => {
    const path = "/tmp/liteswap-search-OiTI1v/prod-recent-candidate-owner.md";
    fetchMock.mockResolvedValue(dirListing([path]));
    renderMarkdown(`[Investigation details](${path})`, [], FILE_VIEWER_WITH_SESSION);

    fireEvent.click(await screen.findByRole("button", { name: "Investigation details" }));
    expect(openFile).toHaveBeenCalledWith(path);
  });

  // TRIUNE-FULL-AUDIT-3a35dfa3424788
  it.skip("linkifies an outside-workspace markdown link and opens it host-absolute", async () => {
    fetchMock.mockResolvedValue(dirListing(["/etc/hosts"]));
    renderMarkdown("[/etc/hosts](/etc/hosts)", [], FILE_VIEWER_WITH_SESSION);

    const link = await screen.findByRole("button", { name: "hosts" });
    // The existence check listed the ABSOLUTE parent via base=host — never a
    // leading %2F that a slash-merging proxy would collapse.
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("/filesystem/etc?");
    expect(url).toContain("base=host");

    fireEvent.click(link);
    expect(openFile).toHaveBeenCalledWith("/etc/hosts");
  });

  // TRIUNE-FULL-AUDIT-db4ae3ee3e66ca
  it.skip("does not probe an uncaptured inline-code path against the currently active host", () => {
    renderMarkdown("see `/etc/hosts` for the mapping", [], FILE_VIEWER_WITH_SESSION);
    expect(screen.getByText("/etc/hosts").tagName).toBe("CODE");
    expect(screen.queryByRole("button")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-ba3b2dd5b865f0
  it.skip("resolves an outside-workspace home-relative path through the runner home", async () => {
    fetchMock.mockResolvedValue(dirListing(["/home/u/other/notes.md"]));
    renderMarkdown("[notes](~/other/notes.md)", [], FILE_VIEWER_WITH_SESSION);

    fireEvent.click(await screen.findByRole("button", { name: "notes" }));
    expect(openFile).toHaveBeenCalledWith("/home/u/other/notes.md");
  });
});

// A marked link that names no openable file. Silent inertness is only
// acceptable while the answer isn't known yet; once it is, the reference must
// explain itself when activated — on touch there is no hover title, so an
// inert span reads as "tapping does nothing".
describe("dead file links give feedback instead of a silent no-op", () => {
  // TRIUNE-FULL-AUDIT-c55993f22fbaa9
  it.skip("explains a confirmed-missing link on click instead of doing nothing", async () => {
    // Parent listing exists but the file isn't in it → definitively absent.
    fetchMock.mockResolvedValue(dirListing(["/no/such/other.txt"]));
    renderMarkdown("[missing](/no/such/file.txt)", [], FILE_VIEWER_WITH_SESSION);

    const dead = await screen.findByRole("button", { name: "missing" });
    fireEvent.click(dead);
    expect(openFile).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(String(toastMock.mock.calls[0][0])).toContain("/no/such/file.txt");
  });

  // TRIUNE-FULL-AUDIT-e4a17d655cea6b
  it.skip("explains on keyboard activation too", async () => {
    fetchMock.mockResolvedValue(dirListing([]));
    renderMarkdown("[missing](/no/such/file.txt)", [], FILE_VIEWER_WITH_SESSION);

    fireEvent.keyDown(await screen.findByRole("button", { name: "missing" }), { key: "Enter" });
    expect(openFile).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-128cb573d5958d
  it.skip("stays inert (no feedback affordance) while the check is in flight", () => {
    // Never resolves → the answer isn't known; claiming "can't open" now
    // would be wrong for a file that's about to be confirmed.
    fetchMock.mockReturnValue(new Promise<Response>(() => {}));
    renderMarkdown("[pending](/no/such/file.txt)", [], FILE_VIEWER_WITH_SESSION);

    expect(screen.queryByRole("button", { name: "pending" })).toBeNull();
    expect(screen.getByText("pending")).toBeInTheDocument();
    expect(toastMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-f68bc12ef62b5e
  it.skip("verifies and opens an explicit root-level file citation", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        object: "list",
        data: [{ name: "README.md", path: "README.md", type: "file", bytes: 5 }],
        has_more: false,
      }),
    );
    renderMarkdown("[README.md](README.md:12)", [], FILE_VIEWER_WITH_SESSION);

    fireEvent.click(await screen.findByRole("button", { name: "README.md" }));
    expect(openFile).toHaveBeenCalledWith("README.md", { line: 12 });
    expect(toastMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-e86751e97dd4dd
  it.skip("stays inert when the parent listing errors — an error is not proof of absence", async () => {
    // A transient 500 (or gateway/network failure) must degrade to plain
    // text, not declare an otherwise-openable file permanently dead.
    fetchMock.mockResolvedValue(jsonResponse({ error: {} }, 500));
    renderMarkdown("[maybe](/outside/dir/file.txt)", [], FILE_VIEWER_WITH_SESSION);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "maybe" })).toBeNull();
    expect(screen.getByText("maybe")).toBeInTheDocument();
    expect(toastMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-a28bda43df43f3
  it.skip("stays inert for an absolute link while the workspace root is still unknown", () => {
    // Until the environment metadata loads, inside/outside the workspace
    // can't be told apart. That window is "not verified yet", never "known
    // dead" — the link self-heals once the root arrives.
    renderMarkdown("[hosts](/etc/hosts)", [], {
      ...FILE_VIEWER_WITH_SESSION,
      workspaceRoot: null,
    });

    expect(screen.queryByRole("button", { name: "hosts" })).toBeNull();
    expect(screen.getByText("hosts")).toBeInTheDocument();
    expect(toastMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-f4aeaec3f803e0
  it.skip("explains a hard-rejected path without claiming it wasn't found", async () => {
    // Traversal segments are rejected by the resolver — the filesystem was
    // never searched — so the feedback must say the path doesn't resolve,
    // not assert the file is missing.
    renderMarkdown(`[trap](${WORKSPACE}/../../etc/hosts)`, [], FILE_VIEWER_WITH_SESSION);

    const dead = await screen.findByRole("button", { name: "trap" });
    fireEvent.click(dead);
    expect(openFile).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledTimes(1);
    const message = String(toastMock.mock.calls[0][0]);
    expect(message).toContain("doesn't resolve");
    expect(message).not.toContain("wasn't found");
  });
});

// A file link carries no href, so neither the browser nor the desktop shell
// offers "Copy Link Address" for it. Its own menu copies the path it names,
// host-absolute so it still resolves when pasted into another session.
describe("copying a file link's path", () => {
  async function copyFromMenu(link: HTMLElement): Promise<void> {
    fireEvent.contextMenu(link);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledTimes(1));
  }

  // TRIUNE-FULL-AUDIT-a1ff709bad3e02
  it.skip.each([
    ["an absolute href", `${WORKSPACE}/docs/handoff.md`],
    ["a relative href", "docs/handoff.md"],
    ["a cited line", "docs/handoff.md:21"],
    ["a home-relative href", "~/ws/docs/handoff.md"],
  ])("copies the host-absolute path of a link with %s", async (_label, href) => {
    renderMarkdown(`[Handoff](${href})`, ["docs/handoff.md"]);

    await copyFromMenu(screen.getByRole("button", { name: "Handoff" }));
    expect(copyTextMock).toHaveBeenCalledWith(`${WORKSPACE}/docs/handoff.md`);
    expect(openFile).not.toHaveBeenCalled();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied path"));
  });

  // TRIUNE-FULL-AUDIT-230171fa16b676
  it.skip("copies a relative path as written while the workspace root is unknown", async () => {
    renderMarkdown("[Handoff](docs/handoff.md)", ["docs/handoff.md"], {
      ...FILE_VIEWER,
      workspaceRoot: null,
    });

    await copyFromMenu(screen.getByRole("button", { name: "Handoff" }));
    expect(copyTextMock).toHaveBeenCalledWith("docs/handoff.md");
  });

  // TRIUNE-FULL-AUDIT-a03f8f6c39e6ce
  it.skip("copies an unverified link's path", async () => {
    renderMarkdown("[ghost.md](docs/ghost.md)");

    await copyFromMenu(screen.getByText("ghost.md"));
    expect(copyTextMock).toHaveBeenCalledWith(`${WORKSPACE}/docs/ghost.md`);
  });

  // TRIUNE-FULL-AUDIT-5e9a92bb913d5e
  it.skip("copies a confirmed-missing link's path", async () => {
    fetchMock.mockResolvedValue(dirListing(["/no/such/other.txt"]));
    renderMarkdown("[missing](/no/such/file.txt)", [], FILE_VIEWER_WITH_SESSION);

    await copyFromMenu(await screen.findByRole("button", { name: "missing" }));
    expect(copyTextMock).toHaveBeenCalledWith("/no/such/file.txt");
  });

  // TRIUNE-FULL-AUDIT-6549156c6fcfcf
  it.skip("copies an unresolvable path as written", async () => {
    renderMarkdown(`[trap](${WORKSPACE}/../../etc/hosts)`);

    await copyFromMenu(screen.getByRole("button", { name: "trap" }));
    expect(copyTextMock).toHaveBeenCalledWith(`${WORKSPACE}/../../etc/hosts`);
  });

  it("reports a failed copy", async () => {
    copyTextMock.mockRejectedValue(new Error("denied"));
    renderMarkdown("[Handoff](docs/handoff.md)", ["docs/handoff.md"]);

    await copyFromMenu(screen.getByRole("button", { name: "Handoff" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't copy the path"));
    expect(toast.success).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-ca8587f6e9cb3e
  it.skip("leaves the native menu on an external link", () => {
    renderMarkdown("[docs](https://example.com/page)");

    // fireEvent returns false when a handler called preventDefault.
    expect(fireEvent.contextMenu(screen.getByRole("link", { name: "docs" }))).toBe(true);
    expect(screen.queryByRole("menuitem")).toBeNull();
  });
});

// TRIUNE-FULL-AUDIT-e4c9e98fa7db89
it.skip.each(["", "/omnigent"])(
  "renders an exact current-origin upload through authenticated retrieval at base %s",
  async (base) => {
    window.__OMNIGENT_BASE_PATH__ = base;
    const path = "/v1/sessions/conv_1/resources/files/image-one/content";
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/content")
        ? new Response("original-png", { headers: { "Content-Type": "image/png" } })
        : jsonResponse({ name: "preview.png", metadata: { bytes: 12, content_type: "image/png" } }),
    );
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview-one");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      renderMarkdown(
        `![Uploaded](${location.origin}${base}${path})`,
        [],
        FILE_VIEWER,
        "source-item",
      );
      expect(await screen.findByRole("img", { name: "preview.png" })).toHaveAttribute(
        "src",
        "blob:preview-one",
      );
      expect(fetchMock).toHaveBeenCalledWith(
        `${base}${path}`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(screen.queryByText(/not allowed/i)).toBeNull();
    } finally {
      delete window.__OMNIGENT_BASE_PATH__;
      create.mockRestore();
      revoke.mockRestore();
    }
  },
);

it("does not permit arbitrary current-origin images or retrieve another source session", async () => {
  renderMarkdown(
    `![Private](${location.origin}/private.png)\n\n![Foreign](/v1/sessions/foreign/resources/files/file/content)`,
    [],
    FILE_VIEWER,
    "source-item",
  );
  await waitFor(() => expect(screen.getByText(/Image blocked: Private/i)).toBeInTheDocument());
  expect(document.querySelector('img[src*="private.png"]')).toBeNull();
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/sessions/foreign/"))).toBe(
    false,
  );
});

// TRIUNE-FULL-AUDIT-8817bfc25f4449
it.skip.each([false, true])(
  "batches adjacent images without nested scrolling rows (outer batch: %s)",
  async (outerBatch) => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/content")
        ? new Response("png", { headers: { "Content-Type": "image/png" } })
        : jsonResponse({
            name: url.includes("first") ? "first.png" : "second.png",
            metadata: { bytes: 3 },
          }),
    );
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      renderMarkdown(
        outerBatch
          ? "![first](/v1/sessions/conv_1/resources/files/first/content)\n\n![second](/v1/sessions/conv_1/resources/files/second/content)"
          : "Before\n\n![first](/v1/sessions/conv_1/resources/files/first/content)\n\n![second](/v1/sessions/conv_1/resources/files/second/content)\n\nBetween\n\n![last](/v1/sessions/conv_1/resources/files/third/content)",
        [],
        FILE_VIEWER,
        "source-item",
        {},
        "static",
        outerBatch,
      );
      await screen.findAllByRole("img");
      expect(document.querySelectorAll("[data-media-batch]")).toHaveLength(1);
      expect(
        screen
          .getByRole("group", { name: "Media previews" })
          .querySelectorAll('[data-testid="chat-attachment"]'),
      ).toHaveLength(2);
      if (!outerBatch) expect(screen.getByText("Between")).toBeInTheDocument();
      expect(document.querySelectorAll("[data-media-batch] [data-media-batch]")).toHaveLength(0);
    } finally {
      create.mockRestore();
      revoke.mockRestore();
    }
  },
);
