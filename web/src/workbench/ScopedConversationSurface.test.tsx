// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { memo } from "react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { conversationRegistry } from "@/store/conversationRegistry";
import { ConversationNavigationProvider } from "./ConversationNavigation";
import { ScopedChatStoreProvider } from "./ScopedChatStore";
import { ScopedConversationSurface } from "./ScopedConversationSurface";
import { migrateConversationDraft } from "./conversationDraft";

const mountReader = vi.hoisted(() => vi.fn());
vi.mock("@/pages/ChatPage", () => ({
  ChatPage: ({ conversationId }: { conversationId: string }) => {
    mountReader(conversationId);
    return <textarea aria-label={`Draft for ${conversationId}`} />;
  },
}));
vi.mock("@/hooks/useSession", () => ({ useSession: () => ({ isLoading: false }) }));
vi.mock("./conversationDraft", () => ({ migrateConversationDraft: vi.fn() }));

afterEach(() => {
  cleanup();
  conversationRegistry.clear();
  mountReader.mockClear();
});

const Surface = memo(ScopedConversationSurface);

function ElsewhereLink() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate("/c/elsewhere?message=target")}>
      Go elsewhere
    </button>
  );
}

function panes(visible = true) {
  return (
    <MemoryRouter initialEntries={["/c/warm"]}>
      <ConversationNavigationProvider>
        <ElsewhereLink />
        <ScopedChatStoreProvider
          conversationId="warm"
          focused={false}
          visible={visible}
          workspaceManaged
        >
          <Surface conversationId="warm" visible={visible} />
        </ScopedChatStoreProvider>
        <ScopedChatStoreProvider conversationId="cold" focused visible={visible} workspaceManaged>
          <Surface conversationId="cold" visible={visible} />
        </ScopedChatStoreProvider>
      </ConversationNavigationProvider>
    </MemoryRouter>
  );
}

it("renders a destination skeleton for a cold pane and preserves the same warm editor", () => {
  const warm = conversationRegistry.acquire("warm");
  const cold = conversationRegistry.acquire("cold");
  cold.setState({ loadingConversation: true });
  const view = render(panes());
  const draft = screen.getByRole("textbox", { name: "Draft for warm" });
  fireEvent.change(draft, { target: { value: "Keep unsent text" } });
  expect(screen.getByRole("status", { name: "Loading conversation" })).toBeVisible();
  expect(mountReader).not.toHaveBeenCalledWith("cold");
  expect(migrateConversationDraft).not.toHaveBeenCalledWith("cold", false);

  mountReader.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Go elsewhere" }));
  expect(mountReader).not.toHaveBeenCalled();

  act(() => cold.setState({ loadingConversation: false }));
  expect(migrateConversationDraft).toHaveBeenCalledWith("cold", false);
  expect(screen.getByRole("textbox", { name: "Draft for cold" })).toBeVisible();
  expect(screen.queryByRole("status", { name: "Loading conversation" })).toBeNull();
  view.rerender(panes(false));
  act(() => warm.setState({ loadingConversation: true }));
  view.rerender(panes());
  expect(screen.getByRole("textbox", { name: "Draft for warm" })).toBe(draft);
  expect(draft).toHaveValue("Keep unsent text");
});
