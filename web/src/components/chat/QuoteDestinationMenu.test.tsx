// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContextReferenceNavigationContext } from "@/lib/contextReferenceNavigation";
import * as api from "@/lib/contextReferences";
import * as sessionsApi from "@/lib/sessionsApi";
import { clearSessionDrafts, getSessionDraft, setSessionDraft } from "@/lib/sessionDrafts";
import { setEmbedRoot } from "@/lib/host";
import { QuoteDestinationMenu } from "./QuoteDestinationMenu";
import { StrictMode } from "react";
import { clearReferenceDrafts } from "@/lib/contextReferenceDrafts";
import { useChatStore } from "@/store/chatStore";
import { toast, type Action } from "@/lib/notifications";

vi.mock("@/lib/notifications", () => ({
  toast: { loading: vi.fn(() => "loading"), dismiss: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/contextReferences", async (original) => ({
  ...(await original<typeof api>()),
  captureReference: vi.fn(),
  searchReferenceChats: vi.fn(),
  referenceRequest: vi.fn(),
}));
vi.mock("@/lib/sessionsApi", async (original) => ({
  ...(await original<typeof sessionsApi>()),
  getSessionSlim: vi.fn(),
}));
const source = { conversationId: "source", boundaryId: "item", text: "Exact quote" };
const quoteSource = { conversationId: "source", itemId: "item", title: "Source" };
const reference: api.ContextReference = {
  version: 1,
  snapshot_id: "frozen",
  source_id: "source",
  source_title: "Source",
  destination_id: null,
  scope: "quote",
  boundary_id: "item",
  captured_at: 10,
  items: [{ id: "item", response_id: "turn", created_at: 9 }],
  quote: "Exact quote",
  audience: "Visible to everyone with access",
  representation: "Stored items",
};
const navigation = { openConversation: vi.fn(), createSubchat: vi.fn() };
function menu(props: Partial<React.ComponentProps<typeof QuoteDestinationMenu>> = {}) {
  return (
    <ContextReferenceNavigationContext.Provider value={navigation}>
      <QuoteDestinationMenu source={source} x={20} y={40} onClose={vi.fn()} {...props} />
    </ContextReferenceNavigationContext.Provider>
  );
}
beforeEach(() => {
  vi.mocked(sessionsApi.getSessionSlim).mockResolvedValue({ title: "Source" } as Awaited<
    ReturnType<typeof sessionsApi.getSessionSlim>
  >);
  vi.mocked(api.captureReference).mockResolvedValue(reference);
  vi.mocked(api.searchReferenceChats).mockResolvedValue({
    data: [{ id: "target", title: "Destination", parent_id: null }],
    has_more: false,
    next_cursor: null,
  });
  vi.mocked(api.referenceRequest).mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  setEmbedRoot(null);
  clearSessionDrafts();
  clearReferenceDrafts();
  useChatStore.setState({ sideChatComposers: {}, sideChatDrafts: {} });
  vi.resetAllMocks();
});

// TRIUNE-FULL-AUDIT-c6c135ef0d134b
it.skip.each([false, true])(
  "dismisses outside and restores keyboard focus on Escape (embedded: %s)",
  async (embedded) => {
    const root = document.createElement("div");
    document.body.append(root);
    if (embedded) setEmbedRoot(root);
    const trigger = document.createElement("button");
    trigger.textContent = "Quote source";
    root.append(trigger);
    trigger.focus();
    const close = vi.fn();
    const first = render(menu({ onClose: close }));
    await screen.findByRole("button", { name: "Destination" });
    expect(
      screen.getByRole("dialog", { name: "Send to" }).closest("[data-radix-popper-content-wrapper]")
        ?.parentElement,
    ).toBe(embedded ? root : document.body);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(close).toHaveBeenCalledTimes(1);
    first.unmount();
    render(
      <>
        <button type="button">Outside</button>
        {menu({ onClose: close })}
      </>,
    );
    await screen.findByRole("button", { name: "Destination" });
    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Outside" })).toHaveFocus();
    expect(close).toHaveBeenCalledTimes(2);
    root.remove();
  },
);

// TRIUNE-FULL-AUDIT-a7f67b40cbd6fb
it.skip("ignores a captured snapshot that resolves after dismissal", async () => {
  let finish!: (value: api.ContextReference) => void;
  vi.mocked(api.captureReference).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(menu({ intent: "subchat" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  view.unmount();
  await act(async () => finish(reference));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(navigation.createSubchat).not.toHaveBeenCalled();
  expect(navigation.openConversation).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-84e564c8cc8495
it.skip("retains newer destination drafts when source title resolves after dismissal", async () => {
  let finish!: (value: Awaited<ReturnType<typeof sessionsApi.getSessionSlim>>) => void;
  vi.mocked(sessionsApi.getSessionSlim).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(menu());
  await userEvent.click(await screen.findByRole("button", { name: "Destination" }));
  await waitFor(() => expect(sessionsApi.getSessionSlim).toHaveBeenCalled());
  fireEvent.keyDown(document.body, { key: "Escape" });
  setSessionDraft("target", { text: "Newer draft", files: [] });
  await act(async () =>
    finish({ title: "Source" } as Awaited<ReturnType<typeof sessionsApi.getSessionSlim>>),
  );
  expect(getSessionDraft("target")?.text).toBe("Newer draft");
  expect(navigation.openConversation).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

// TRIUNE-FULL-AUDIT-f5a10ea2795cbe
it.skip("inserts one sourced quote into an existing chat without capturing a snapshot", async () => {
  render(menu());
  await userEvent.click(await screen.findByRole("button", { name: "Destination" }));
  await waitFor(() => expect(navigation.openConversation).toHaveBeenCalledTimes(1));
  expect(api.captureReference).not.toHaveBeenCalled();
  expect(api.referenceRequest).not.toHaveBeenCalled();
  expect(getSessionDraft("target")?.replyDraft?.quotes).toEqual([
    { before: "", text: source.text, source: quoteSource },
  ]);
  expect(getSessionDraft("target")?.text).toContain("[Source](</c/source?message=item&quote=1>)");
});

it.each(["subchat", "pick"] as const)(
  "opens %s once across caller rerenders without confirmation",
  async (intent) => {
    let finish!: (id: string) => void;
    navigation.createSubchat.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const view = render(<StrictMode>{menu({ intent })}</StrictMode>);
    if (intent === "pick")
      await userEvent.click(screen.getByRole("button", { name: "New subchat" }));
    await waitFor(() => expect(navigation.createSubchat).toHaveBeenCalledTimes(1));
    view.rerender(
      <StrictMode>{menu({ intent, source: { ...source }, onClose: vi.fn() })}</StrictMode>,
    );
    expect(screen.queryByText(/visible to everyone|quote will be copied/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Insert quote" })).toBeNull();
    setSessionDraft("child", { text: "Keep destination draft", files: [] });
    await act(async () => finish("child"));
    await waitFor(() =>
      expect(navigation.openConversation).toHaveBeenCalledExactlyOnceWith("child"),
    );
    expect(api.captureReference).toHaveBeenCalledTimes(intent === "subchat" ? 2 : 1);
    expect(navigation.createSubchat).toHaveBeenCalledTimes(1);
    expect(getSessionDraft("child")?.replyDraft?.quotes).toEqual([
      { before: "Keep destination draft", text: source.text, source: quoteSource },
    ]);
    expect(getSessionDraft("child")?.text).not.toMatch(/snapshot|Open source|version/);
  },
);

// TRIUNE-FULL-AUDIT-1121af8f4f2cfa
it.skip("does not reopen or navigate when a dismissed child launch resolves", async () => {
  let finish!: (id: string) => void;
  navigation.createSubchat.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(menu({ intent: "subchat" }));
  await waitFor(() => expect(navigation.createSubchat).toHaveBeenCalled());
  view.unmount();
  await act(async () => finish("child"));
  expect(navigation.openConversation).not.toHaveBeenCalled();
  expect(api.referenceRequest).not.toHaveBeenCalled();
  expect(getSessionDraft("child")).toBeUndefined();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("retries failed quote capture explicitly and creates only one child", async () => {
  vi.mocked(api.captureReference).mockRejectedValueOnce(new Error("Temporary failure"));
  navigation.createSubchat.mockResolvedValue("child");
  render(menu({ intent: "subchat" }));
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("Temporary failure", expect.anything()),
  );
  await act(async () => {
    const action = vi.mocked(toast.error).mock.calls.at(-1)?.[1]?.action as Action | undefined;
    if (!action) throw new Error("Expected a retry action");
    action.onClick({} as React.MouseEvent<HTMLButtonElement>);
  });
  await waitFor(() => expect(navigation.openConversation).toHaveBeenCalledWith("child"));
  expect(navigation.createSubchat).toHaveBeenCalledTimes(1);
  expect(getSessionDraft("child")?.text).toContain("> Exact quote");
});

it("reuses the captured quote when a native Ask launch fails and retries once", async () => {
  navigation.createSubchat
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce("child");
  const onClose = vi.fn();
  render(menu({ intent: "nativeSubchat", onClose }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Offline");
  expect(toast.error).not.toHaveBeenCalled();
  expect(navigation.createSubchat).toHaveBeenCalledOnce();
  expect(navigation.openConversation).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(api.captureReference).toHaveBeenCalledOnce();
  expect(navigation.createSubchat).toHaveBeenCalledTimes(2);
  expect(navigation.openConversation).toHaveBeenCalledExactlyOnceWith("child");
  expect(getSessionDraft("child")?.replyDraft?.quotes).toHaveLength(1);
});

it.each(["resolve", "reject"])(
  "seeds and opens before held initialization can %s without duplicating the quote",
  async (outcome) => {
    let finish!: (id: string) => void;
    let fail!: (error: Error) => void;
    navigation.createSubchat.mockImplementation(async (_source, onCreated) => {
      await onCreated("early-child");
      return new Promise<string>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
    });
    render(menu({ intent: "subchat" }));
    await waitFor(() =>
      expect(navigation.openConversation).toHaveBeenCalledExactlyOnceWith("early-child"),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getSessionDraft("early-child")?.replyDraft?.quotes).toEqual([
      { before: "", text: source.text, source: quoteSource },
    ]);
    expect(api.referenceRequest).not.toHaveBeenCalled();
    await act(async () => {
      if (outcome === "resolve") finish("early-child");
      else fail(new Error("Launch failed"));
    });
    expect(navigation.openConversation).toHaveBeenCalledTimes(1);
    expect(getSessionDraft("early-child")?.replyDraft?.quotes).toHaveLength(1);
    if (outcome === "reject")
      expect(toast.error).toHaveBeenCalledWith("Launch failed", expect.anything());
  },
);
