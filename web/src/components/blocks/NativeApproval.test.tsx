// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { EmbeddedChatContext } from "@/components/chat/conversationScope";
import { nativeTranscriptRows } from "@/components/chat/NativeTranscriptRows";
import { ComposerAttentionShelf } from "@/components/composer/ComposerAttentionShelf";
import type * as ChildSessionsModule from "@/hooks/useChildSessions";
import type { ElicitationBlock } from "@/lib/blocks";
import * as identity from "@/lib/identity";
import { dispatchNativeAction, startNativeWorkspace } from "@/lib/nativeWorkspace";
import { hideNotification, toast } from "@/lib/notifications";
import { buildBubbles } from "@/lib/renderItems";
import { setSessionHost } from "@/lib/sessionHost";
import { bindConversationForTest, handleSessionEvent, useChatStore } from "@/store/chatStore";
import { ElicitationCard, type SubmitApprovalFn } from "./ApprovalCard";
import { nativeApprovalDetails } from "./NativeApprovalDetails";

const readOnlyEmbed = { subchat: true, readOnlyReason: "Read only" };

vi.mock("@/hooks/useChildSessions", async (original) => ({
  ...(await original<typeof ChildSessionsModule>()),
  useChildSessions: () => ({ children: [], isLoading: false, error: null }),
}));

function command(): ElicitationBlock {
  return {
    ctx: { agent: "Codex", depth: 0, turn: 1, timestamp: 1, responseId: "turn", itemId: null },
    type: "elicitation",
    elicitationId: "request",
    phase: "codex_command_approval",
    policyName: "codex_native_command_approval",
    message: "Codex wants to run **git status**",
    contentPreview: JSON.stringify({ threadId: "private", command: "git status", cwd: "/work" }),
    codexCommand: {
      command: "git status",
      cwd: "/work",
      reason: "Check changes",
      execPolicyAmendment: null,
    },
    requestedSchema: {},
    response: null,
    status: "pending",
  };
}

function kiro(): ElicitationBlock {
  return {
    ...command(),
    phase: "pre_tool_use",
    policyName: "kiro_native_permission",
    message: "Kiro wants approval for Write notes.md",
    contentPreview: "Write notes.md",
    codexCommand: null,
    nativeDelivery: { state: "ready", attempt: "attempt-1" },
  };
}

afterEach(() => {
  cleanup();
  toast.dismiss();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount({
  block = command(),
  level = 2,
  embedded = false,
  shelf = false,
  onSubmit,
}: {
  block?: ElicitationBlock;
  level?: number;
  embedded?: boolean;
  shelf?: boolean;
  onSubmit?: SubmitApprovalFn;
} = {}) {
  const account = vi.spyOn(identity, "getCurrentUserId").mockReturnValue("viewer");
  const success = vi.spyOn(toast, "success");
  const info = vi.spyOn(toast, "info");
  const post = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", post);
  let receive!: (message: unknown) => Promise<boolean>;
  let epoch = "";
  let token = "";
  let state: object | null = null;
  vi.stubGlobal("triuneNative", {
    kind: "ios",
    workspaceVersion: 1,
    onWorkspaceCommand(listener: typeof receive) {
      receive = listener;
      return () => {};
    },
    postWorkspace(json: string) {
      const packet = JSON.parse(json);
      if (packet.kind === "ready") epoch = packet.epoch;
      if (packet.surface !== "approval") return;
      if (packet.kind === "offer") {
        token = packet.token;
        state = packet.state;
      }
      if (packet.kind === "remove") state = null;
    },
  });
  const stop = startNativeWorkspace();
  onTestFinished(() => stop?.());
  await receive({ kind: "ready", epoch, v: 1 });
  const client = new QueryClient();
  const key = ["session", "chat"];
  const session = { id: "chat", title: "Checklist", agentId: "agent", permissionLevel: level };
  client.setQueryData(key, session);
  const conversation = bindConversationForTest("chat", { blocks: [block], boundAgentId: "agent" });
  onTestFinished(() => {
    bindConversationForTest(null);
    setSessionHost("chat", null);
    client.clear();
  });
  const closeTray = vi.fn();
  function Tray() {
    const current = useChatStore((s) => s.blocks[0]);
    if (current?.type !== "elicitation" || current.status !== "pending") return null;
    return (
      <ElicitationCard
        item={{ ...current, kind: "elicitation", itemId: current.ctx.itemId }}
        onOpenNativeReview={closeTray}
        onSubmit={onSubmit}
      />
    );
  }
  render(
    <QueryClientProvider client={client}>
      <EmbeddedChatContext.Provider value={embedded ? readOnlyEmbed : null}>
        {shelf ? (
          <MemoryRouter>
            <ComposerAttentionShelf />
          </MemoryRouter>
        ) : (
          <Tray />
        )}
      </EmbeddedChatContext.Provider>
    </QueryClientProvider>,
  );
  async function review() {
    fireEvent.click(screen.getByRole("button", { name: "Review request" }));
    expect(closeTray).toHaveBeenCalled();
    await waitFor(() => expect(state).not.toBeNull());
    expect(screen.getByRole("button", { name: "Approve" })).toBeVisible();
    await act(async () => {
      await receive({ kind: "accept", epoch, v: 1, token, surface: "approval", accepted: true });
    });
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    return state;
  }
  return {
    review,
    post,
    account,
    success,
    info,
    conversation,
    revoke: () => client.setQueryData(key, { ...session, permissionLevel: 1 }),
    snapshot: () => state,
    rows: (conversationId = "chat") =>
      nativeTranscriptRows(buildBubbles(conversation.get().blocks, null), {
        conversationId,
        selection: [],
        canFork: false,
        foldNarration: true,
      }).rows,
  };
}

const accept = () => dispatchNativeAction("approval", { type: "accept", id: "request" });

it("offers only the request explicitly selected from the real Approvals shelf", async () => {
  const { snapshot, post, conversation } = await mount({ shelf: true });
  act(() => {
    conversation.set({ blocks: [command(), { ...kiro(), elicitationId: "other" }] });
  });
  fireEvent.click(screen.getByRole("button", { name: "Approvals: 2" }));
  expect(snapshot()).toBeNull();
  const buttons = screen.getAllByRole("button", { name: "Review request" });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons[1]);
  await waitFor(() => expect(snapshot()).toMatchObject({ id: "other", target: "Write notes.md" }));
  expect(post).not.toHaveBeenCalled();
});

it("binds the displayed evidence only on request, and dismissal leaves it pending", async () => {
  const { review, snapshot, post } = await mount();
  expect(snapshot()).toBeNull();
  const payload = await review();
  expect(payload).toEqual({
    id: "request",
    kind: "command",
    requester: `Codex · ${window.location.host}`,
    title: "Checklist",
    request: "Codex wants to run this command.",
    target: "git status",
    reason: "Check changes",
    details: "/work",
  });
  await act(async () => {
    expect(await dispatchNativeAction("approval", { type: "accept", id: "stale" })).toBe(false);
    expect(await dispatchNativeAction("approval", { type: "dismiss" })).toBe(true);
    expect(await accept()).toBe(false);
  });
  expect(post).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
});

it("posts once and keeps only the matching confirmed receipt at its original transcript row", async () => {
  const { review, post, success, rows, account } = await mount();
  const original = rows()[0];
  let resolve!: (response: Response) => void;
  post.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await review();
  await act(async () => {
    expect(await accept()).toBe(true);
    expect(await accept()).toBe(false);
  });
  expect(post).toHaveBeenCalledTimes(1);
  const [url, options] = post.mock.calls[0];
  expect(String(url)).toMatch(/\/sessions\/chat\/elicitations\/request\/resolve$/);
  expect(JSON.parse(String(options?.body))).toEqual({ action: "accept" });
  expect(success).not.toHaveBeenCalled();
  expect(rows()[0].kind).toBe("activity");
  await act(async () => resolve(Response.json({ queued: false }, { status: 202 })));
  expect(success).toHaveBeenCalledOnce();
  expect(screen.queryByTestId("approval-card")).toBeNull();
  const [receipt] = toast.getToasts();
  expect(receipt.title).toBe("Approval confirmed");
  expect(receipt.description).toBe("Checklist");
  expect(rows()).toMatchObject([
    {
      id: original.id,
      kind: "status",
      text: receipt.title,
      actions: expect.arrayContaining(["web"]),
    },
  ]);
  hideNotification(receipt.id);
  expect(rows()[0].text).toBe(receipt.title);
  expect(toast.getHistory()).toContainEqual(
    expect.objectContaining({ id: receipt.id, visible: false }),
  );
  expect(rows("other")[0].kind).toBe("activity");
  account.mockReturnValue("another-viewer");
  expect(rows()[0].kind).toBe("activity");
  expect(post).toHaveBeenCalledOnce();
});

it("retains web review after a caught transport failure", async () => {
  const { review, post, success } = await mount();
  post.mockRejectedValue(new Error("lost"));
  await review();
  await act(async () => {
    await accept();
  });
  expect(success).not.toHaveBeenCalled();
  expect(screen.getByText(/Delivery unconfirmed/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Reject" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Review request" })).toBeNull();
});

it("keeps the existing submit override and attempt without treating admission as success", async () => {
  const submit = vi.fn<SubmitApprovalFn>().mockResolvedValue(undefined);
  const { review, success, post } = await mount({ block: kiro(), onSubmit: submit });
  expect(JSON.stringify(await review())).not.toContain("attempt-1");
  await act(async () => {
    expect(await dispatchNativeAction("approval", { type: "decline", id: "request" })).toBe(true);
  });
  expect(submit).toHaveBeenCalledExactlyOnceWith("request", "decline", undefined, {
    native_delivery_attempt: "attempt-1",
  });
  expect(post).not.toHaveBeenCalled();
  expect(success).not.toHaveBeenCalled();
  expect(screen.getByText(/Delivery unconfirmed/)).toBeVisible();
});

it.each(["accept", "decline"] as const)(
  "checks Kiro's %s receipt against the submitted decision",
  async (action) => {
    const { review, post, success, rows } = await mount({ block: kiro() });
    post.mockResolvedValue(Response.json({ queued: false }, { status: 202 }));
    await review();
    await act(async () => {
      expect(await accept()).toBe(true);
    });
    expect(screen.getByText("Waiting for Kiro to confirm")).toBeVisible();
    expect(success).not.toHaveBeenCalled();
    act(() =>
      handleSessionEvent(
        { type: "elicitation_resolved", elicitationId: "request", action },
        "chat",
      ),
    );
    expect(success).toHaveBeenCalledTimes(action === "accept" ? 1 : 0);
    expect(rows()[0].kind).toBe(action === "accept" ? "status" : "activity");
    expect(screen.queryByTestId("approval-card")).toBeNull();
  },
);

it("keeps a failed Kiro attempt visible after the sending row unmounts", async () => {
  const { review, post, info, success } = await mount({ block: kiro() });
  let fail!: (error: Error) => void;
  post.mockImplementation(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  await review();
  await act(async () => {
    expect(await accept()).toBe(true);
  });
  expect(screen.getByText("Waiting for Kiro to confirm")).toBeVisible();
  await act(async () => fail(new Error("lost reply")));
  expect(info).toHaveBeenCalledOnce();
  expect(screen.getByText(/Delivery unconfirmed/)).toBeVisible();
  expect(success).not.toHaveBeenCalled();
});

it.each(["replacement", "expiry", "sign-out", "revocation", "reroute", "agent switch"])(
  "rejects a stale decision after %s",
  async (event) => {
    const { review, post, account, conversation, revoke } = await mount();
    await review();
    await act(async () => {
      if (event === "sign-out") account.mockReturnValue(null);
      if (event === "reroute") setSessionHost("chat", "other-host");
      if (event === "agent switch") conversation.set({ boundAgentId: "new-agent" });
      if (event === "revocation") revoke();
      if (event === "replacement") conversation.set({ blocks: [command()] });
      if (event === "expiry")
        handleSessionEvent(
          { type: "elicitation_resolved", elicitationId: "request", reason: "unanswered" },
          "chat",
        );
      expect(await accept()).toBe(false);
    });
    expect(post).not.toHaveBeenCalled();
  },
);

it.each([{ level: 1 }, { embedded: true }, { block: { ...command(), allowAutoMode: true } }])(
  "leaves unsupported requests in web detail",
  async (props) => {
    const { snapshot } = await mount(props);
    expect(screen.queryByRole("button", { name: "Review request" })).toBeNull();
    expect(screen.getByText("git status")).toBeVisible();
    expect(snapshot()).toBeNull();
  },
);

it("requires complete file scope and excludes policy extensions, unknown choices and partial previews", () => {
  const file = {
    ...command(),
    codexCommand: null,
    phase: "codex_apply_patch_approval",
    policyName: "codex_native_apply_patch_approval",
    message: "Codex wants to apply a patch",
    contentPreview: JSON.stringify({ fileChanges: { "notes.md": { add: "steps" } } }),
  };
  expect(nativeApprovalDetails(file)).toMatchObject({ kind: "file", target: "notes.md" });
  expect(nativeApprovalDetails(file)?.details).toContain("steps");
  expect(
    nativeApprovalDetails({ ...file, contentPreview: file.contentPreview.slice(0, -1) }),
  ).toBeNull();
  expect(nativeApprovalDetails({ ...file, requestedSchema: { properties: {} } })).toBeNull();
  expect(nativeApprovalDetails({ ...file, codexPersistModes: ["session"] })).toBeNull();
  expect(nativeApprovalDetails({ ...kiro(), contentPreview: "a".repeat(1024) })).toBeNull();
  for (const availableDecisions of [["accept"], ["accept", "decline", "acceptForSession"]]) {
    const contentPreview = JSON.stringify({ command: "git status", availableDecisions });
    expect(nativeApprovalDetails({ ...command(), contentPreview })).toBeNull();
  }
});

it("keeps directory write access distinct from a single edit and rejects missing scope", () => {
  const file = {
    ...command(),
    codexCommand: null,
    phase: "codex_file_change_approval",
    policyName: "codex_native_file_change_approval",
    message: "Codex wants write access under **/work/site**",
    contentPreview: JSON.stringify({ grantRoot: "/work/site", reason: "Update site" }),
  };
  expect(nativeApprovalDetails(file)).toMatchObject({
    kind: "directory",
    target: "/work/site",
    reason: "Update site",
  });
  expect(nativeApprovalDetails({ ...file, contentPreview: '{"itemId":"edit"}' })).toBeNull();
  expect(nativeApprovalDetails({ ...file, permissionDirectories: ["/work"] })).toBeNull();
});

it("keeps the normal browser decision path without a negotiated workspace", () => {
  const submit = vi.fn<SubmitApprovalFn>();
  const block = command();
  render(
    <ElicitationCard item={{ ...block, itemId: null, kind: "elicitation" }} onSubmit={submit} />,
  );
  expect(screen.queryByRole("button", { name: "Review request" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Reject" }));
  expect(submit).toHaveBeenCalledExactlyOnceWith("request", "decline");
});
