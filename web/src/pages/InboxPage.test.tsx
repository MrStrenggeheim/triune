// Modified for Triune.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/identity", async (original) => ({
  ...(await original<typeof identity>()),
  authenticatedFetch: vi.fn(),
}));
vi.mock("@/hooks/useScopeCache", () => import("@/test/mockScopeCache"));
import { SidebarDataProvider } from "@/hooks/useSidebarData";
// Tests for the Inbox page (`/inbox`) — the cross-session list of pending
// approval prompts and unseen file comments.
//
// The page composes several live data sources, so we mock at their seams:
//  - `useConversations` (the session list + its paging drain),
//  - `useCommentInbox` (the comment side of the inbox),
//  - `getSession` / `approve` (per-session snapshot fetch + the verdict POST).
// The pure assembly helper `collectInboxItems` and the display helpers are
// left REAL, so raw events follow the production parse path. Native delivery
// tests also use the real ApprovalCard; other prompts use an Accept-button stub.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { InboxPage } from "./InboxPage";
import * as identity from "@/lib/identity";
import type * as approvalCard from "@/components/blocks/ApprovalCard";
import type { ComponentProps } from "react";
import type { Conversation } from "@/hooks/useConversations";
import * as conversationsHook from "@/hooks/useConversations";
import * as commentInboxHook from "@/hooks/useCommentInbox";
import * as sessionsApi from "@/lib/sessionsApi";
import type { CommentInbox } from "@/hooks/useCommentInbox";
import {
  isExplicitlyUnread,
  resetReadStateForTests,
  seedReadState,
} from "@/hooks/useUnseenConversations";

// Keep real controls for native delivery and directory grants.
vi.mock("@/components/blocks/ApprovalCard", async (importActual) => {
  const actual = await importActual<typeof approvalCard>();
  return {
    ApprovalCard: (props: ComponentProps<typeof actual.ApprovalCard>) => {
      const properties = props.requestedSchema?.properties;
      if (
        props.nativeDelivery ||
        props.phase.startsWith("codex_") ||
        props.runnerDelivery ||
        props.permissionDirectories ||
        (properties && typeof properties === "object" && "branch" in properties)
      )
        return <actual.ApprovalCard {...props} />;
      const { elicitationId, message, status, allowAutoMode, onSubmit, requester } = props;
      return (
        <div data-testid="approval-card" data-status={status}>
          <span>{message}</span>
          {requester && (
            <span data-testid="approval-card-requester">
              {requester.sessionId} under {requester.ancestorSessionId}
            </span>
          )}
          <button type="button" onClick={() => onSubmit!(elicitationId, "accept")}>
            Stub Accept
          </button>
          {allowAutoMode && (
            <button
              type="button"
              onClick={() => onSubmit!(elicitationId, "accept", { allow_auto_mode: true })}
            >
              Stub Auto Mode
            </button>
          )}
        </div>
      );
    },
  };
});

vi.mock("@/hooks/useConversations", async (importActual) => ({
  ...(await importActual<typeof conversationsHook>()),
  useConversations: vi.fn(),
}));
vi.mock("@/hooks/useCommentInbox", () => ({ useCommentInbox: vi.fn() }));
vi.mock("@/lib/sessionsApi", async (importActual) => ({
  ApiError: (await importActual<typeof sessionsApi>()).ApiError,
  isElicitationUnavailable: (await importActual<typeof sessionsApi>()).isElicitationUnavailable,
  getSession: vi.fn(),
  approve: vi.fn(),
  fetchSessionItemsPage: vi.fn(),
}));

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: "sess_1",
    object: "conversation",
    title: "My Session",
    created_at: 1_700_000_000,
    updated_at: 1_700_000_000,
    labels: {},
    permission_level: null,
    pending_elicitations_count: 1,
    archived: false,
    ...overrides,
  };
}

/** A raw `response.elicitation_request` event dict, as a snapshot replays it. */
function rawElicitation(id: string, message: string, extra: Record<string, unknown> = {}) {
  return {
    elicitation_id: id,
    params: { message, mode: "form", ...extra },
  };
}

/** Build a useConversations infinite-query stub for the given rows/paging. */
function conversationsStub(rows: Conversation[], overrides: Record<string, unknown> = {}) {
  return {
    data: { pages: [{ data: rows }] },
    isLoading: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    ...overrides,
  } as unknown as ReturnType<typeof conversationsHook.useConversations>;
}

/** Build a CommentInbox stub; empty and settled by default. */
function commentInboxStub(overrides: Partial<CommentInbox> = {}): CommentInbox {
  return {
    items: [],
    isLoading: false,
    failedCount: 0,
    retryFailed: vi.fn(),
    ...overrides,
  };
}

function renderPage(
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(pageTree(queryClient));
}

function pageTree(queryClient: QueryClient) {
  return (
    <QueryClientProvider client={queryClient}>
      <SidebarDataProvider>
        <MemoryRouter>
          <InboxPage />
        </MemoryRouter>
      </SidebarDataProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([]));
  vi.mocked(commentInboxHook.useCommentInbox).mockReturnValue(commentInboxStub());
  vi.mocked(sessionsApi.getSession).mockResolvedValue({
    pendingElicitations: [],
  } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
  vi.mocked(sessionsApi.approve).mockResolvedValue(
    {} as Awaited<ReturnType<typeof sessionsApi.approve>>,
  );
  vi.mocked(sessionsApi.fetchSessionItemsPage).mockResolvedValue({ items: [], hasMore: false });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  resetReadStateForTests();
  localStorage.clear();
});

/** A finished session whose latest turn the viewer hasn't opened yet. */
function unreadConversation(overrides: Partial<Conversation> = {}): Conversation {
  const row = conversation({
    id: "sess_unread",
    title: "Unread Session",
    status: "idle",
    pending_elicitations_count: 0,
    updated_at: 1_700_000_100,
    ...overrides,
  });
  // Last seen before the turn finished — the sidebar dot's condition.
  seedReadState([{ id: row.id, viewer_last_seen: row.updated_at - 100 }]);
  return row;
}

function assistantReply(text: string) {
  return {
    id: "item_reply",
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text }],
  } as unknown as Awaited<ReturnType<typeof sessionsApi.fetchSessionItemsPage>>["items"][number];
}

function selectTab(name: string) {
  // Radix tabs activate on focus; jsdom's click doesn't move focus.
  const tab = screen.getByRole("tab", { name });
  fireEvent.focus(tab);
  fireEvent.click(tab);
}

describe("InboxPage states", () => {
  // TRIUNE-FULL-AUDIT-e9b2189bf30877
  it.skip("shows a loading state while the session list is still loading", () => {
    // WHY: an in-flight (assembling) list with no items yet must show the
    // loading row, never the empty state.
    vi.mocked(conversationsHook.useConversations).mockReturnValue(
      conversationsStub([], { isLoading: true }),
    );
    renderPage();
    expect(screen.getByText("Loading inbox…")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-83ea30c76e777b
  it.skip("shows the empty state once settled with nothing waiting", async () => {
    // WHY: a settled list with no approvals and no comments shows the
    // "Nothing waiting on you" empty state.
    renderPage();
    expect(await screen.findByText("Nothing waiting on you")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-c3431211911e72
  it.skip("offers manual loading when older sessions remain", () => {
    // WHY: `hasNextPage` keeps the inbox in the assembling state — an empty
    // `items` then only means "not done paging", so no empty state.
    vi.mocked(conversationsHook.useConversations).mockReturnValue(
      conversationsStub([], { hasNextPage: true }),
    );
    renderPage();
    expect(screen.getByRole("button", { name: "Load more sessions" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-6d9e8f6efd5d9e
  it.skip("loads additional scope pages only after a click", async () => {
    // WHY: an awaiting session may sit below the first page, so the inbox
    // calls fetchNextPage whenever another page is available.
    const fetchNextPage = vi.fn();
    vi.mocked(conversationsHook.useConversations).mockReturnValue(
      conversationsStub([], { hasNextPage: true, fetchNextPage }),
    );
    renderPage();
    expect(fetchNextPage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Load more sessions" }));
    await waitFor(() => expect(fetchNextPage).toHaveBeenCalled());
  });
});

describe("InboxPage approval items", () => {
  // TRIUNE-FULL-AUDIT-00d6af2abd78f5
  it.skip("renders an approval card for a session with a pending prompt", async () => {
    // WHY: a row with a pending count fetches its snapshot, whose parsed
    // elicitation becomes a card; the first card is expanded by default.
    const row = conversation({ id: "sess_1", title: "My Session" });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [rawElicitation("eli_1", "Approve this dangerous op?")],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    renderPage();

    expect(await screen.findByText("Approve this dangerous op?")).toBeInTheDocument();
    const item = screen.getByTestId("inbox-item");
    expect(item).toHaveAttribute("data-expanded", "true");
    // Header reflects the count summary.
    expect(screen.getByText(/1 approval/)).toBeInTheDocument();
  });

  it("excludes archived rows and rows with no pending prompts", async () => {
    // WHY: `rows` filters to non-archived rows with pending_elicitations_count
    // > 0, so neither an archived row nor a zero-count row mounts a snapshot.
    const rows = [
      conversation({ id: "archived", pending_elicitations_count: 3, archived: true }),
      conversation({ id: "settled", pending_elicitations_count: 0 }),
    ];
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub(rows));
    renderPage();

    expect(await screen.findByText("Nothing waiting on you")).toBeInTheDocument();
    expect(sessionsApi.getSession).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-2fe051ebbfdeb9
  it.skip("collapses an item when its toggle is clicked and hides the card", async () => {
    // WHY: clicking the row toggle flips the expanded override, collapsing the
    // (otherwise-default-expanded) first item so its ApprovalCard unmounts.
    const row = conversation({ id: "sess_1" });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [rawElicitation("eli_1", "Claude wants to call **Bash**")],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    renderPage();

    const item = await screen.findByTestId("inbox-item");
    const toggle = within(item).getByRole("button", { name: /My Session/ });
    expect(toggle).toHaveClass("cursor-pointer");
    fireEvent.click(toggle);
    await waitFor(() => expect(item).toHaveAttribute("data-expanded", "false"));
    expect(screen.queryByTestId("approval-card")).not.toBeInTheDocument();
    expect(within(item).getByText("Permission")).toBeVisible();
    expect(within(item).getByText("My Session")).toBeVisible();
    expect(within(item).getByRole("link", { name: "Open session" })).toHaveAttribute(
      "href",
      "/c/sess_1",
    );
    expect(item).not.toHaveTextContent("Claude wants to call");
  });

  it("keeps a Codex choice after transport loss and retires only the stale offer", async () => {
    const row = conversation();
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    const snapshot = {
      pendingElicitations: [
        rawElicitation("eli_1", "Pick?", {
          phase: "codex_request_user_input",
          ask_user_question: {
            questions: [{ id: "pick", question: "Pick?", options: [{ label: "Blue" }] }],
          },
        }),
      ],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>;
    vi.mocked(sessionsApi.getSession).mockResolvedValue(snapshot);
    let reject!: (error: Error) => void;
    vi.mocked(sessionsApi.approve)
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            reject = fail;
          }),
      );
    const client = new QueryClient();
    renderPage(client);
    const choice = await screen.findByLabelText("Blue");
    fireEvent.click(choice);
    const submit = screen.getByRole("button", { name: /Submit/ });
    fireEvent.click(submit);
    await waitFor(() => expect(submit).toBeEnabled());
    expect(choice).toBeChecked();
    fireEvent.click(submit);
    expect(submit).toBeDisabled();
    expect(screen.queryByText("Answered")).toBeNull();
    await act(async () => reject(new sessionsApi.ApiError("Gone", 409, "elicitation_unavailable")));
    expect(screen.getByText("Expired · unanswered")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Submit|Decline/ })).toBeNull();
    expect(sessionsApi.approve).toHaveBeenLastCalledWith("sess_1", "eli_1", {
      action: "accept",
      content: { pick: "Blue" },
    });
    await act(async () => {
      client.setQueryData(["inbox-elicitations", row.id], snapshot);
    });
    expect(await screen.findByLabelText("Blue")).toBeEnabled();
    expect(sessionsApi.approve).toHaveBeenCalledTimes(2);
  });

  it("submits an approve verdict via approve() and flips the card to responded", async () => {
    // WHY: clicking Accept optimistically marks responded then POSTs the
    // verdict through `approve()` to the resolve-target session.
    const row = conversation({ id: "sess_1" });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [rawElicitation("eli_1", "Approve this?")],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Stub Accept" }));

    await waitFor(() =>
      expect(sessionsApi.approve).toHaveBeenCalledWith("sess_1", "eli_1", { action: "accept" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("approval-card")).toHaveAttribute("data-status", "responded"),
    );
  });

  it("offers auto mode from a snapshot and sends the choice to the owning session", async () => {
    const row = conversation({ id: "parent" });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [
        rawElicitation("eli_auto", "Claude needs permission", {
          target_session_id: "child",
          allow_auto_mode: true,
        }),
      ],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Stub Auto Mode" }));
    await waitFor(() =>
      expect(sessionsApi.approve).toHaveBeenCalledWith("child", "eli_auto", {
        action: "accept",
        content: { allow_auto_mode: true },
      }),
    );
    expect(screen.getByTestId("approval-card")).toHaveAttribute("data-status", "responded");
  });

  it("shows directory access from a snapshot and submits only the user's consent", async () => {
    const row = conversation({ id: "sess_directory" });
    const directories = ["/worktrees/branch", "/mount/real-branch"];
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [
        rawElicitation("eli_directory", "Claude wants to call **Edit**", {
          permission_directories: directories,
        }),
      ],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    renderPage();

    const button = await screen.findByRole("button", {
      name: "Approve & allow directories for this session",
    });
    for (const directory of directories) {
      expect(screen.getByText(directory, { selector: "code" })).toBeInTheDocument();
    }
    fireEvent.click(button);
    await waitFor(() =>
      expect(sessionsApi.approve).toHaveBeenCalledWith("sess_directory", "eli_directory", {
        action: "accept",
        content: { allow_directories: true },
      }),
    );
    expect(screen.getByText("Approved · directory access for this session")).toBeInTheDocument();
  });

  it("rolls back the optimistic verdict when approve() rejects", async () => {
    // WHY: a failed resolve POST deletes the responded entry so the card
    // returns to pending and the user can retry.
    const row = conversation({ id: "sess_1" });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [rawElicitation("eli_1", "Approve this?")],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    vi.mocked(sessionsApi.approve).mockRejectedValue(new Error("nope"));
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Stub Accept" }));
    // After the rejection settles, the card is back to pending.
    await waitFor(() =>
      expect(screen.getByTestId("approval-card")).toHaveAttribute("data-status", "pending"),
    );
  });

  it("clears a stale verdict when a snapshot refresh still shows the elicitation as pending", async () => {
    // WHY: when a hook retry re-parks the same elicitation id, the local
    // `responded` entry from the first approval keeps the card stuck on
    // "Approved". After the snapshot query delivers fresh data that still
    // lists the id as pending, the stale verdict must be cleared so the
    // approve button reappears.
    const row = conversation({ id: "sess_1" });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [rawElicitation("eli_1", "Approve this?")],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <SidebarDataProvider>
          <MemoryRouter>
            <InboxPage />
          </MemoryRouter>
        </SidebarDataProvider>
      </QueryClientProvider>,
    );

    // Approve the card — it flips to responded.
    fireEvent.click(await screen.findByRole("button", { name: "Stub Accept" }));
    await waitFor(() =>
      expect(screen.getByTestId("approval-card")).toHaveAttribute("data-status", "responded"),
    );

    // Simulate a snapshot refresh that still lists the same elicitation
    // (hook retry re-parked it). Update the row's updated_at so the
    // query key changes, which triggers a refetch with fresh data.
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [rawElicitation("eli_1", "Approve this?")],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    const updatedRow = conversation({ id: "sess_1", updated_at: 1_700_000_001 });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([updatedRow]));
    rerender(
      <QueryClientProvider client={queryClient}>
        <SidebarDataProvider>
          <MemoryRouter>
            <InboxPage />
          </MemoryRouter>
        </SidebarDataProvider>
      </QueryClientProvider>,
    );

    // The stale verdict should be cleared — card reverts to pending.
    await waitFor(() =>
      expect(screen.getByTestId("approval-card")).toHaveAttribute("data-status", "pending"),
    );
  });

  it("routes the verdict to the child session when the prompt is mirrored", async () => {
    // WHY: a mirrored child prompt carries target_session_id; the resolve POST
    // must target that session, not the row it surfaced under.
    const row = conversation({ id: "parent" });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [
        rawElicitation("eli_child", "Child approval?", { target_session_id: "child" }),
      ],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Stub Accept" }));
    await waitFor(() =>
      expect(sessionsApi.approve).toHaveBeenCalledWith("child", "eli_child", { action: "accept" }),
    );
    // The card names the child, since the row it surfaced under is the parent.
    expect(screen.getByTestId("approval-card-requester")).toHaveTextContent("child under parent");
  });

  it("does not attribute a session's own prompt to a sub-agent", async () => {
    // WHY: only mirrored prompts carry a requester; a row's own prompt must
    // not read as coming from a sub-agent.
    const row = conversation({ id: "parent" });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [rawElicitation("eli_own", "Own approval?")],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    renderPage();

    expect(await screen.findByRole("button", { name: "Stub Accept" })).toBeInTheDocument();
    expect(screen.queryByTestId("approval-card-requester")).toBeNull();
  });
});

describe("InboxPage comments and errors", () => {
  // TRIUNE-FULL-AUDIT-f083c9356a9999
  it.skip("renders unseen file comments with author, path, and body", async () => {
    // Opening the chat itself leaves the comment available to read in its file.
    vi.mocked(commentInboxHook.useCommentInbox).mockReturnValue(
      commentInboxStub({
        items: [
          {
            row: conversation({ id: "sess_1", pending_elicitations_count: 0 }),
            comment: {
              id: "cm_1",
              path: "src/app.ts",
              body: "Please reconsider this line.",
              created_by: "alice",
              created_at: 1_700_000_000,
              updated_at: 1_700_000_000_000,
              status: "draft",
            } as CommentInbox["items"][number]["comment"],
          },
        ],
      }),
    );
    renderPage();

    const item = await screen.findByTestId("inbox-comment");
    expect(item).toHaveAttribute("data-expanded", "false");
    expect(within(item).queryByRole("img", { name: "Unread" })).not.toBeInTheDocument();
    expect(item).not.toHaveTextContent("Please reconsider this line.");
    fireEvent.click(within(item).getByRole("link", { name: "Open session" }));
    expect(item).toHaveAttribute("data-expanded", "false");
    expect(screen.getByText("1 comment")).toBeInTheDocument();

    fireEvent.click(within(item).getByRole("button", { name: /Comment: My Session/ }));
    expect(item).toHaveAttribute("data-expanded", "true");
    expect(within(item).getByText("src/app.ts")).toBeInTheDocument();
    expect(within(item).getByText("Please reconsider this line.")).toBeInTheDocument();
    expect(within(item).getByRole("link", { name: /Open file/ })).toHaveAttribute(
      "href",
      "/c/sess_1?file=src%2Fapp.ts&comment=cm_1",
    );
  });

  // TRIUNE-FULL-AUDIT-add643f031c6a1
  it.skip("shows the load-error banner and retries failed sources on click", async () => {
    // WHY: failed snapshot/comment fetches block the empty state and surface a
    // banner whose Retry button re-runs the failed comment queries.
    const retryFailed = vi.fn();
    vi.mocked(commentInboxHook.useCommentInbox).mockReturnValue(
      commentInboxStub({ failedCount: 2, retryFailed }),
    );
    renderPage();

    const banner = await screen.findByTestId("inbox-load-error");
    expect(within(banner).getByText(/Couldn.t load inbox items from 2/)).toBeInTheDocument();
    fireEvent.click(within(banner).getByRole("button", { name: /Retry/ }));
    expect(retryFailed).toHaveBeenCalled();
    // The error path also suppresses the empty state.
    expect(screen.queryByText("Nothing waiting on you")).not.toBeInTheDocument();
  });
});

describe("InboxPage unread sessions", () => {
  // TRIUNE-FULL-AUDIT-3088e2ad24e2b6
  it.skip("lists a session with unseen output, previewing its latest reply", async () => {
    // WHY: agents often finish with output that needs follow-up but raise no
    // approval; the inbox surfaces the same sessions the sidebar dots.
    const row = unreadConversation();
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.fetchSessionItemsPage).mockResolvedValue({
      items: [assistantReply("Refactor finished; 3 files changed.")],
      hasMore: false,
    });
    renderPage();

    const item = await screen.findByTestId("inbox-unread");
    expect(item).toHaveAttribute("data-kind", "done");
    expect(within(item).getByText("Unread Session")).toBeInTheDocument();
    fireEvent.click(within(item).getByRole("button", { name: /Unread Session/ }));
    expect(
      await within(item).findByText(/Refactor finished; 3 files changed\./),
    ).toBeInTheDocument();
    expect(sessionsApi.fetchSessionItemsPage).toHaveBeenCalledWith("sess_unread", { limit: 12 });
    expect(screen.getByText("1 unread")).toBeInTheDocument();
    expect(screen.queryByText("Nothing waiting on you")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-bf2d70307a2379
  it.skip("labels a failed unseen turn as an error", async () => {
    const row = unreadConversation({ status: "failed" });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    renderPage();

    const item = await screen.findByTestId("inbox-unread");
    expect(item).toHaveAttribute("data-kind", "error");
    expect(within(item).getByText("Error")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-e6b96545014cba
  it.skip("leaves sessions the viewer has already read out of the inbox", async () => {
    const row = conversation({ id: "sess_read", status: "idle", pending_elicitations_count: 0 });
    seedReadState([{ id: row.id, viewer_last_seen: row.updated_at }]);
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    renderPage();

    expect(await screen.findByText("Nothing waiting on you")).toBeInTheDocument();
    expect(screen.queryByTestId("inbox-unread")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-5bce1ee3cf6df5
  it.skip("expands to the session actions and drops the row on Mark as read", async () => {
    // WHY: marking read writes the shared read-state mirror, which the page
    // subscribes to — the row must clear at once, not on the next list poll.
    const row = unreadConversation();
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    renderPage();

    const item = await screen.findByTestId("inbox-unread");
    expect(item).toHaveAttribute("data-expanded", "false");
    fireEvent.click(within(item).getByRole("button", { name: /Unread Session/ }));
    expect(item).toHaveAttribute("data-expanded", "true");
    expect(within(item).getByRole("link", { name: /Open session/ })).toHaveAttribute(
      "href",
      "/c/sess_unread",
    );

    fireEvent.click(within(item).getByRole("button", { name: /Mark as read/ }));
    await waitFor(() => expect(screen.queryByTestId("inbox-unread")).not.toBeInTheDocument());
    expect(screen.getByText("Nothing waiting on you")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-c7f7b28ced8bf8
  it.skip("clears an explicitly marked-unread session when opened from the inbox", async () => {
    // WHY: a freshly mounted chat keeps an explicit "Mark as unread" override,
    // so Open session must mark the session read itself or the row lingers.
    const row = conversation({
      id: "sess_flagged",
      title: "Flagged Session",
      status: "idle",
      pending_elicitations_count: 0,
    });
    seedReadState([{ id: row.id, viewer_last_seen: row.updated_at - 1, viewer_unread: true }]);
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    renderPage();

    const item = await screen.findByTestId("inbox-unread");
    fireEvent.click(within(item).getByRole("link", { name: /Open session/ }));

    await waitFor(() => expect(screen.queryByTestId("inbox-unread")).not.toBeInTheDocument());
    expect(isExplicitlyUnread("sess_flagged")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-01bf5201490a87
  it.skip("re-surfaces a row collapsed after it was expanded and marked read", async () => {
    // WHY: the expand toggle is dropped on read, so a later reply on the same
    // session lands collapsed like any new unread row.
    const row = unreadConversation();
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <SidebarDataProvider>
          <MemoryRouter>
            <InboxPage />
          </MemoryRouter>
        </SidebarDataProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(tree());

    const item = await screen.findByTestId("inbox-unread");
    fireEvent.click(within(item).getByRole("button", { name: /Unread Session/ }));
    fireEvent.click(within(item).getByRole("button", { name: /Mark as read/ }));
    await waitFor(() => expect(screen.queryByTestId("inbox-unread")).not.toBeInTheDocument());

    // A new reply lands after the read baseline (which is anchored at "now").
    const replied = { ...row, updated_at: Math.floor(Date.now() / 1000) + 60 };
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([replied]));
    rerender(tree());

    expect(await screen.findByTestId("inbox-unread")).toHaveAttribute("data-expanded", "false");
  });

  // TRIUNE-FULL-AUDIT-368aed17e481dd
  it.skip("keeps the row usable when its preview fetch fails", async () => {
    // WHY: a missing preview isn't a load failure — the row still renders
    // without one, raises no error banner, and can be marked read.
    const row = unreadConversation();
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.fetchSessionItemsPage).mockRejectedValue(new Error("boom"));
    renderPage();

    const item = await screen.findByTestId("inbox-unread");
    // The preview query retries once before settling into its error state.
    await waitFor(() => expect(sessionsApi.fetchSessionItemsPage).toHaveBeenCalledTimes(2), {
      timeout: 3_000,
    });
    expect(item).toHaveTextContent("Unread Session");
    expect(item).not.toHaveTextContent("—");
    expect(screen.queryByTestId("inbox-load-error")).not.toBeInTheDocument();

    fireEvent.click(within(item).getByRole("button", { name: /Unread Session/ }));
    fireEvent.click(within(item).getByRole("button", { name: /Mark as read/ }));
    await waitFor(() => expect(screen.queryByTestId("inbox-unread")).not.toBeInTheDocument());
  });
});

describe("InboxPage recency groups", () => {
  // TRIUNE-FULL-AUDIT-e305b9f9daf12b
  it.skip("interleaves kinds newest first under recency headers", async () => {
    // WHY: items of every kind share one timeline, so a fresh reply sits
    // above an older approval — the approval still opens by default.
    const nowSeconds = Math.floor(Date.now() / 1000);
    const approvalRow = conversation({
      id: "sess_approval",
      title: "Approval Session",
      updated_at: nowSeconds - 3 * 86_400,
    });
    const unreadRow = unreadConversation({ updated_at: nowSeconds - 30 });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(
      conversationsStub([approvalRow, unreadRow]),
    );
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [rawElicitation("eli_1", "Approve this?")],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    renderPage();

    await screen.findByTestId("inbox-item");
    const headings = screen.getAllByRole("heading", { level: 2 });
    expect(headings.map((heading) => heading.textContent)).toEqual(["Just now", "This week"]);
    expect(headings[0].nextElementSibling).toBe(screen.getByTestId("inbox-unread"));
    expect(headings[1].nextElementSibling).toBe(screen.getByTestId("inbox-item"));
    expect(screen.getByTestId("inbox-item")).toHaveAttribute("data-expanded", "true");
    // The header pill totals every kind; its label spells out the breakdown.
    expect(screen.getByText("1 approval · 1 unread")).toBeInTheDocument();
  });
});

describe("InboxPage filter tabs", () => {
  function renderMixedInbox() {
    const approvalRow = conversation({ id: "sess_approval", title: "Approval Session" });
    const unreadRow = unreadConversation();
    vi.mocked(conversationsHook.useConversations).mockReturnValue(
      conversationsStub([approvalRow, unreadRow]),
    );
    vi.mocked(sessionsApi.getSession).mockResolvedValue({
      pendingElicitations: [rawElicitation("eli_1", "Approve this?")],
    } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
    renderPage();
  }

  // TRIUNE-FULL-AUDIT-c1a33c086bf119
  it.skip("shows every kind under All, then narrows to one kind per tab", async () => {
    renderMixedInbox();
    expect(await screen.findByTestId("inbox-item")).toBeInTheDocument();
    expect(screen.getByTestId("inbox-unread")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "All" })).toHaveAttribute("aria-selected", "true");

    selectTab("Awaiting response");
    expect(screen.getByTestId("inbox-item")).toBeInTheDocument();
    expect(screen.queryByTestId("inbox-unread")).not.toBeInTheDocument();

    selectTab("Unread");
    expect(screen.getByTestId("inbox-unread")).toBeInTheDocument();
    expect(screen.queryByTestId("inbox-item")).not.toBeInTheDocument();
    // The header still totals every kind, so other tabs' contents stay visible.
    expect(screen.getByText("1 approval · 1 unread")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-5a194c3e407475
  it.skip("restores the persisted tab on the next visit", async () => {
    renderMixedInbox();
    await screen.findByTestId("inbox-item");
    selectTab("Unread");
    expect(localStorage.getItem("omnigent:inbox-filter")).toBe("unread");
    cleanup();

    renderMixedInbox();
    expect(screen.getByRole("tab", { name: "Unread" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByTestId("inbox-unread")).toBeInTheDocument();
    expect(screen.queryByTestId("inbox-item")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-6feb4875f5b577
  it.skip("shows a tab-specific empty state", async () => {
    renderPage();
    await screen.findByText("Nothing waiting on you");
    selectTab("Unread");
    expect(screen.getByText("You’re all caught up")).toBeInTheDocument();
    selectTab("Awaiting response");
    expect(screen.getByText("No approvals waiting")).toBeInTheDocument();
  });
});

it.each(
  ["success", "failure"].flatMap((outcome) =>
    [false, true].map((retryFirst) => ({ outcome, retryFirst })),
  ),
)(
  "adopts a newer Inbox attempt during a stalled POST ($outcome, retry first: $retryFirst)",
  async ({ outcome, retryFirst }) => {
    const row = conversation();
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    let delivery = { state: "ready", attempt: "first", action: "accept" };
    vi.mocked(sessionsApi.getSession).mockImplementation(
      async () =>
        ({
          pendingElicitations: [
            rawElicitation("eli_1", "Approve pwd", { native_delivery: delivery }),
          ],
        }) as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>,
    );
    const submissions: {
      resolve: (value: Awaited<ReturnType<typeof sessionsApi.approve>>) => void;
      reject: (error: Error) => void;
    }[] = [];
    vi.mocked(sessionsApi.approve).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          submissions.push({ resolve, reject });
        }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const poll = () =>
      act(async () => {
        await queryClient.refetchQueries({ queryKey: ["inbox-elicitations"] });
      });
    renderPage(queryClient);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    await poll();
    expect(screen.getByText("Waiting for Kiro to confirm")).toBeInTheDocument();
    delivery = { state: "unconfirmed", attempt: "second", action: "accept" };
    await poll();
    const retry = await screen.findByRole("button", { name: "Retry sending approval" });
    expect(retry).toBeEnabled();
    if (retryFirst) fireEvent.click(retry);
    await act(async () => {
      if (outcome === "failure") submissions[0]!.reject(new Error("offline"));
      else submissions[0]!.resolve({} as Awaited<ReturnType<typeof sessionsApi.approve>>);
    });
    if (!retryFirst)
      fireEvent.click(screen.getByRole("button", { name: "Retry sending approval" }));
    await poll();
    expect(screen.getByText("Waiting for Kiro to confirm")).toBeInTheDocument();
    expect(submissions).toHaveLength(2);
    expect(sessionsApi.approve).toHaveBeenLastCalledWith("sess_1", "eli_1", {
      action: "accept",
      _meta: { native_delivery_attempt: "second" },
    });
    await act(async () => {
      submissions[1]!.reject(new Error("retry failed"));
    });
    expect(await screen.findByRole("button", { name: "Retry sending approval" })).toBeEnabled();
  },
);

it("recovers a native request after an empty snapshot without reloading", async () => {
  vi.useFakeTimers();
  const row = conversation();
  vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
  const pending = [
    rawElicitation("eli_1", "Approve pwd", {
      native_delivery: { state: "unconfirmed", attempt: "recovered", action: "accept" },
    }),
  ];
  let pendingElicitations = pending;
  vi.mocked(sessionsApi.getSession).mockImplementation(
    async () =>
      ({ pendingElicitations }) as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>,
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000, refetchOnWindowFocus: false } },
  });
  const poll = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(1001);
    });
  try {
    await act(async () => {
      renderPage(queryClient);
    });
    await poll();
    expect(screen.getByRole("button", { name: "Retry sending approval" })).toBeVisible();
    pendingElicitations = [];
    await poll();
    expect(
      screen.queryByRole("button", { name: "Retry sending approval" }),
    ).not.toBeInTheDocument();
    pendingElicitations = pending;
    await poll();
    expect(screen.getByRole("button", { name: "Retry sending approval" })).toBeVisible();
    expect(sessionsApi.approve).not.toHaveBeenCalled();
  } finally {
    cleanup();
    queryClient.clear();
    vi.useRealTimers();
  }
});

it("uses shared delivery review in the Inbox and rechecks the original session without approving", async () => {
  const row = conversation();
  const delivery = {
    state: "unconfirmed",
    session_id: "original-child",
    elicitation_id: "eli_1",
    attempt_id: "a".repeat(64),
    runner_id: "runner",
    owner_kind: "harness",
  };
  vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
  vi.mocked(sessionsApi.getSession).mockResolvedValue({
    pendingElicitations: [rawElicitation("eli_1", "Review?", { runner_delivery: delivery })],
  } as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>);
  const recheckPath = `/v1/sessions/original-child/elicitations/eli_1?delivery_attempt_id=${delivery.attempt_id}`;
  const recheck = vi.mocked(identity.authenticatedFetch).mockImplementation(async (path) => {
    if (path === recheckPath)
      return new Response(JSON.stringify({ status: "pending", runner_delivery: delivery }));
    if (typeof path === "string" && path.startsWith("/v1/sessions?"))
      return new Response(JSON.stringify({ data: [], has_more: false }));
    throw new Error(`Unexpected request: ${String(path)}`);
  });
  try {
    renderPage();
    expect(await screen.findByText("Delivery unknown")).toBeVisible();
    // The shared sidebar loads distinct Mine and Shared pinned-session scopes.
    expect(recheck.mock.calls).toEqual([
      [
        "/v1/sessions?order=desc&sort_by=updated_at&limit=30&visibility=mine&pinned=true&sidebar=matches",
      ],
      [
        "/v1/sessions?order=desc&sort_by=updated_at&limit=30&visibility=shared&pinned=true&sidebar=matches",
      ],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Recheck delivery" }));
    expect(await screen.findByRole("status")).toHaveTextContent("stays held");
    expect(recheck).toHaveBeenCalledTimes(3);
    expect(recheck).toHaveBeenNthCalledWith(
      3,
      recheckPath,
      expect.objectContaining({ method: "GET", signal: expect.any(AbortSignal) }),
    );
    expect(sessionsApi.approve).not.toHaveBeenCalled();
  } finally {
    recheck.mockReset();
  }
});

describe("InboxPage active schema answer", () => {
  const now = new Date("2026-11-17T11:00:00Z").getTime();
  const snapshot = (id = "eli_1") =>
    ({
      pendingElicitations: [
        rawElicitation(id, "Choose branch", {
          requestedSchema: {
            type: "object",
            properties: { branch: { type: "string", title: "Branch" } },
            required: ["branch"],
          },
        }),
      ],
    }) as unknown as Awaited<ReturnType<typeof sessionsApi.getSession>>;

  async function start(explicit = false) {
    const row = conversation({ updated_at: now / 1000 - 30 });
    vi.mocked(conversationsHook.useConversations).mockReturnValue(conversationsStub([row]));
    vi.mocked(sessionsApi.getSession).mockResolvedValue(snapshot());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderPage(client);
    await screen.findByRole("textbox", { name: /Branch/ });
    if (explicit) {
      const toggle = screen.getByRole("button", { name: "Question: My Session" });
      fireEvent.click(toggle);
      fireEvent.click(toggle);
    }
    const input = screen.getByRole("textbox", { name: /Branch/ }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "owner draft" } });
    input.focus();
    input.setSelectionRange(2, 5);
    const card = screen.getByTestId("inbox-item");
    const scrollOwner = view.container.firstElementChild as HTMLElement;
    scrollOwner.scrollTop = 123;
    return { row, client, view, input, card, scrollOwner };
  }
  function expectRetained(state: Awaited<ReturnType<typeof start>>) {
    expect(screen.getByRole("textbox", { name: /Branch/ })).toBe(state.input);
    expect(state.input).toHaveValue("owner draft");
    expect(document.activeElement).toBe(state.input);
    expect([state.input.selectionStart, state.input.selectionEnd]).toEqual([2, 5]);
    expect(state.input.closest('[data-testid="inbox-item"]')).toBe(state.card);
    expect(state.view.container.firstElementChild).toBe(state.scrollOwner);
    expect(sessionsApi.approve).not.toHaveBeenCalled();
  }
  it("retains the real form through timestamp/count invalidation and same-key refresh", async () => {
    const state = await start();
    try {
      // Each patch must settle before exercising the next refresh boundary.
      /* eslint-disable no-await-in-loop */
      for (const patch of [
        { updated_at: state.row.updated_at + 1 },
        { pending_elicitations_count: 2 },
      ]) {
        let release!: (value: ReturnType<typeof snapshot>) => void;
        vi.mocked(sessionsApi.getSession).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              release = resolve;
            }),
        );
        const calls = vi.mocked(sessionsApi.getSession).mock.calls.length;
        Object.assign(state.row, patch);
        vi.mocked(conversationsHook.useConversations).mockReturnValue(
          conversationsStub([{ ...state.row }]),
        );
        state.view.rerender(pageTree(state.client));
        await waitFor(() => expect(sessionsApi.getSession).toHaveBeenCalledTimes(calls + 1));
        expect(state.client.getQueryState(["inbox-elicitations", state.row.id])?.fetchStatus).toBe(
          "fetching",
        );
        expectRetained(state);
        await act(async () => {
          release(snapshot());
        });
        await waitFor(() => expect(state.client.isFetching()).toBe(0));
        expectRetained(state);
      }
      /* eslint-enable no-await-in-loop */
      await act(async () => {
        await state.client.invalidateQueries({ queryKey: ["inbox-elicitations"] });
      });
      expectRetained(state);
    } finally {
      state.client.clear();
    }
  });
  // TRIUNE-FULL-AUDIT-190abf63840c52
  it.skip("retains the real form when its recency group changes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const state = await start();
    try {
      expect(screen.getByRole("heading", { name: "Just now" })).toBeVisible();
      vi.setSystemTime(now + 3600_000);
      state.view.rerender(pageTree(state.client));
      expect(screen.getByRole("heading", { name: "Earlier today" })).toBeVisible();
      expectRetained(state);
    } finally {
      state.client.clear();
      vi.useRealTimers();
    }
  });
  // TRIUNE-FULL-AUDIT-e01535644069b2
  it.skip.each(["automatic", "explicit", "user-scroll"])(
    "immediately inserts and reorders with a stable %s reader",
    async (mode) => {
      const state = await start(mode === "explicit");
      const geometry = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          const cards = screen.queryAllByTestId("inbox-item");
          const index = cards.indexOf(this);
          const top = index < 0 ? 0 : 100 + index * 200 - state.scrollOwner.scrollTop;
          return {
            top,
            bottom: top + 200,
            left: 0,
            right: 600,
            width: 600,
            height: 200,
            x: 0,
            y: top,
            toJSON: () => ({}),
          };
        });
      try {
        let release!: (value: ReturnType<typeof snapshot>) => void;
        vi.mocked(sessionsApi.getSession).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              release = resolve;
            }),
        );
        const newer = conversation({ id: "sess_2", updated_at: state.row.updated_at + 1 });
        vi.mocked(conversationsHook.useConversations).mockReturnValue(
          conversationsStub([newer, state.row]),
        );
        state.view.rerender(pageTree(state.client));
        if (mode === "user-scroll") {
          state.scrollOwner.scrollTop = 151;
          fireEvent.scroll(state.scrollOwner);
        }
        const offset = state.card.getBoundingClientRect().top;
        await act(async () => {
          release(snapshot("eli_2"));
        });
        await waitFor(() => expect(screen.getAllByTestId("inbox-item")).toHaveLength(2));
        expectRetained(state);
        expect(state.scrollOwner.scrollTop).toBe(mode === "user-scroll" ? 351 : 323);
        expect(state.card.getBoundingClientRect().top).toBe(offset);
        // Reordering updates the existing card under the same parent.
        vi.mocked(conversationsHook.useConversations).mockReturnValue(
          conversationsStub([{ ...state.row, updated_at: newer.updated_at + 1 }, newer]),
        );
        state.view.rerender(pageTree(state.client));
        expectRetained(state);
        expect(state.card.getBoundingClientRect().top).toBe(offset);
        expect(screen.getAllByTestId("inbox-item")[1]).toHaveAttribute("data-expanded", "false");
      } finally {
        geometry.mockRestore();
        state.client.clear();
      }
    },
  );
  it.each(["elicitation", "session", "resolved", "removed", 401, 403, 404] as const)(
    "clears the draft at a %s boundary",
    async (boundary) => {
      const state = await start();
      try {
        if (boundary === "removed" || boundary === "session") {
          vi.mocked(conversationsHook.useConversations).mockReturnValue(
            conversationsStub(
              boundary === "removed" ? [] : [{ ...state.row, id: "different-session" }],
            ),
          );
          state.view.rerender(pageTree(state.client));
        } else {
          if (typeof boundary === "number")
            vi.mocked(sessionsApi.getSession).mockRejectedValue(
              new sessionsApi.ApiError("No access", boundary, null),
            );
          else
            vi.mocked(sessionsApi.getSession).mockResolvedValue(
              boundary === "resolved"
                ? { ...snapshot(), pendingElicitations: [] }
                : snapshot("eli_2"),
            );
          await act(async () => {
            await state.client.refetchQueries({ queryKey: ["inbox-elicitations"] });
          });
        }
        await waitFor(() => expect(state.input.isConnected).toBe(false));
        if (boundary === "session" || boundary === "elicitation")
          expect(await screen.findByRole("textbox", { name: /Branch/ })).toHaveValue("");
        else expect(screen.queryByRole("textbox", { name: /Branch/ })).not.toBeInTheDocument();
        expect(sessionsApi.approve).not.toHaveBeenCalled();
      } finally {
        state.client.clear();
      }
    },
  );
});
