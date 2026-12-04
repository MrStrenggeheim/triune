// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type * as SessionsApi from "@/lib/sessionsApi";
import type { AnyBlock } from "@/lib/blocks";
import type { ConversationItem } from "@/lib/conversationItems";
import { ApiError, fetchSessionItemsPage, getSessionSlim } from "@/lib/sessionsApi";
import {
  ChatImageGalleryProvider,
  useChatImageGallery,
  type ChatGalleryScope,
} from "./ChatImageGallery";

interface FixtureState {
  conversationId: string;
  blocks: AnyBlock[];
}

const fixture = vi.hoisted(() => ({
  authority: "preview:owner",
  state: { conversationId: "gallery-chat", blocks: [] as AnyBlock[] },
  subscribers: new Set<(next: FixtureState, prev: FixtureState) => void>(),
}));
vi.mock("@/lib/sessionsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionsApi>()),
  sessionMetadataAuthority: () => fixture.authority,
  fetchSessionItemsPage: vi.fn(),
  getSessionSlim: vi.fn(),
}));
vi.mock("@/workbench/ScopedChatStore", () => {
  const store = {
    getState: () => fixture.state,
    subscribe: (listener: (next: FixtureState, prev: FixtureState) => void) => {
      fixture.subscribers.add(listener);
      return () => fixture.subscribers.delete(listener);
    },
  };
  return { useConversationChatStore: () => store };
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const file = (id: string) => ({ type: "input_image", file_id: id, filename: id + ".png" }) as const;
const item = (id: string, position: number): ConversationItem =>
  ({ id, position, type: "message", content: [file(id)] }) as ConversationItem;
const block = (id: string, position: number): AnyBlock =>
  ({ type: "user_message", ctx: { itemId: id, position }, content: [file(id)] }) as AnyBlock;

it("shares an in-flight walk across closes, appends loaded attachments and clears a denied session", async () => {
  fixture.state.blocks = [block("recent", 2)];
  const first = vi.mocked(fetchSessionItemsPage);
  let deliverOlder!: (page: { items: ConversationItem[]; hasMore: boolean }) => void;
  first.mockResolvedValueOnce({ items: [item("recent", 2)], hasMore: true });
  first.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        deliverOlder = resolve;
      }),
  );
  vi.mocked(getSessionSlim).mockResolvedValue({} as Awaited<ReturnType<typeof getSessionSlim>>);
  let scope: ChatGalleryScope | null = null;
  function Probe() {
    scope = useChatImageGallery();
    return null;
  }
  render(
    <ChatImageGalleryProvider conversationId="gallery-chat">
      <Probe />
    </ChatImageGalleryProvider>,
  );
  const gallery = scope! as ChatGalleryScope;
  expect(gallery.seed!().map(({ itemId }) => itemId)).toEqual(["recent"]);
  const report = vi.fn();
  const close = gallery.watch!(report);
  await waitFor(() => expect(first).toHaveBeenCalledTimes(2));
  close();
  const reopen = gallery.watch!(report);
  await act(async () => deliverOlder({ items: [item("old", 1)], hasMore: false }));
  expect(report.mock.lastCall?.[0].map(({ itemId }: { itemId: string }) => itemId)).toEqual([
    "old",
    "recent",
  ]);
  const prev = fixture.state;
  fixture.state = { ...prev, blocks: [...prev.blocks, block("new", 3)] };
  await act(async () => {
    for (const listener of fixture.subscribers) listener(fixture.state, prev);
  });
  expect(report.mock.lastCall?.[0].map(({ itemId }: { itemId: string }) => itemId)).toEqual([
    "old",
    "recent",
    "new",
  ]);
  expect(first).toHaveBeenCalledTimes(2);

  vi.mocked(getSessionSlim).mockRejectedValue(new ApiError("Denied", 403, null));
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(report).toHaveBeenLastCalledWith([], "revoked");
  await expect(gallery.authorizeOpen!()).resolves.toBe(false);
  reopen();
});
