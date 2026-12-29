// Modified for Triune.
import { renderSidebar } from "@/test/sidebarTestHelpers";
import { conversation as conv, conversationPage } from "@/test/sidebarMockHelpers";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useScopeCache", () => import("@/test/mockScopeCache"));

// Dropping an unpinned row onto a pinned row pins it into that slot. With no
// gap between the pins every value is renumbered: the new pin goes through the
// pin toggle and, once it's accepted, the existing pins through the batch
// reorder. The toggle is a real mutation so per-call callback behaviour holds.
// Unpinning from a row offers an Undo that re-pins into the same slot.
const mocks = vi.hoisted(() => ({
  pinned: [] as ReturnType<typeof conv>[],
  filterHonored: true,
  pinFn: vi.fn(),
  reorderPins: vi.fn(),
}));

vi.mock("@/hooks/useConversations", async () => {
  const { conversationHooksMock } = await import("@/test/sidebarMockHelpers");
  const { useMutation } = await import("@tanstack/react-query");
  const { PIN_WRITE_MUTATION_KEY } = await import("@/lib/sessionListCache");
  return {
    ...conversationHooksMock(),
    useProjects: vi.fn(() => ({ data: [] })),
    usePinnedConversations: () => ({
      data: { conversations: mocks.pinned, filterHonored: mocks.filterHonored },
      isSuccess: true,
    }),
    useTogglePinnedConversation: () =>
      useMutation({
        mutationKey: PIN_WRITE_MUTATION_KEY,
        mutationFn: (vars: unknown) => mocks.pinFn(vars),
      }),
    useReorderPinnedConversations: () => ({ mutate: mocks.reorderPins }),
  };
});
vi.mock("@/components/PermissionsModal", () => ({ PermissionsModal: () => null }));

import { useConversations } from "@/hooks/useConversations";
import { Toaster } from "@/components/ui/sonner";
import { toast } from "@/lib/notifications";

const ROW_HEIGHT = 30;

// jsdom has no layout, so give each session row a stacked rect for dnd-kit's
// pointer collision; everything else stays zero-sized and never collides.
function stubRowRects() {
  return vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element,
  ) {
    const rows = [...document.querySelectorAll("li[data-sidebar-session-id]")];
    const index = rows.indexOf(this);
    if (index < 0) return new DOMRect(0, 0, 0, 0);
    return new DOMRect(0, index * ROW_HEIGHT, 200, ROW_HEIGHT);
  });
}

function rowCenter(id: string) {
  const rows = [...document.querySelectorAll("li[data-sidebar-session-id]")];
  const index = rows.findIndex((row) => row.getAttribute("data-sidebar-session-id") === id);
  return { clientX: 50, clientY: index * ROW_HEIGHT + ROW_HEIGHT / 2 };
}

async function dropOnto(sourceId: string, targetId: string, { expectTarget = true } = {}) {
  const source = screen.getByRole("link", { name: sourceId }).closest("li")!;
  const start = rowCenter(sourceId);
  const target = rowCenter(targetId);
  fireEvent.mouseDown(source, { button: 0, ...start });
  fireEvent.mouseMove(document, { clientX: start.clientX, clientY: start.clientY - 10 });
  await act(async () => {
    fireEvent.mouseMove(document, target);
  });
  expect(screen.queryByTestId("pin-order-insertion") !== null).toBe(expectTarget);
  await act(async () => {
    fireEvent.mouseUp(document, target);
  });
}

beforeEach(() => {
  mocks.filterHonored = true;
  mocks.pinned = [
    conv("conv_a", { labels: { "triune.pinned": "1000" } }),
    conv("conv_b", { labels: { "triune.pinned": "1000" } }),
  ];
  vi.mocked(useConversations).mockImplementation(() =>
    conversationPage([conv("conv_c"), conv("conv_d")]),
  );
  stubRowRects();
});

afterEach(async () => {
  fireEvent.mouseUp(document);
  cleanup();
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("dropping an unpinned session onto a pinned row", () => {
  // TRIUNE-FULL-AUDIT-0f862f1586f305
  it.skip("pins it into that slot and renumbers the existing pins", async () => {
    mocks.pinFn.mockResolvedValue({});
    renderSidebar();

    await dropOnto("conv_c", "conv_b");

    expect(mocks.pinFn).toHaveBeenCalledExactlyOnceWith({
      id: "conv_c",
      pinned: true,
      pinnedAt: 1001,
    });
    await waitFor(() =>
      expect(mocks.reorderPins).toHaveBeenCalledExactlyOnceWith([{ id: "conv_b", pinnedAt: 1002 }]),
    );
  });

  // TRIUNE-FULL-AUDIT-4cdaee92ee2a68
  it.skip("leaves the existing pins alone when the new pin is rejected (e.g. at the pin cap)", async () => {
    mocks.pinFn.mockRejectedValue(new Error("You can pin up to 30 sessions."));
    renderSidebar();

    await dropOnto("conv_c", "conv_b");

    await waitFor(() => expect(mocks.pinFn).toHaveBeenCalledOnce());
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(mocks.reorderPins).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-2f496f8d2723d5
  it.skip("ignores a second drop while the first pin is saving, and still renumbers for the first", async () => {
    let resolveFirst!: () => void;
    mocks.pinFn.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    renderSidebar();

    await dropOnto("conv_c", "conv_b");
    await waitFor(() => expect(mocks.pinFn).toHaveBeenCalledOnce());
    // Pinned rows take no drops while a pin write is saving.
    await dropOnto("conv_d", "conv_a", { expectTarget: false });
    expect(mocks.pinFn).toHaveBeenCalledOnce();

    await act(async () => {
      resolveFirst();
    });
    await waitFor(() =>
      expect(mocks.reorderPins).toHaveBeenCalledExactlyOnceWith([{ id: "conv_b", pinnedAt: 1002 }]),
    );
  });

  // TRIUNE-FULL-AUDIT-eac8d16f600eef
  it.skip("offers no pinned-row reordering when the server can't store pins", async () => {
    mocks.filterHonored = false;
    mocks.pinFn.mockResolvedValue({});
    renderSidebar();

    await dropOnto("conv_b", "conv_a", { expectTarget: false });

    expect(mocks.reorderPins).not.toHaveBeenCalled();
    expect(mocks.pinFn).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-cb386d00bd647d
  it.skip("disables the other rows' pin buttons while a pin is saving", async () => {
    let resolvePin!: () => void;
    mocks.pinFn.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvePin = resolve;
        }),
    );
    renderSidebar();
    const openPinMenu = (id: string) => {
      const row = screen.getByRole("link", { name: id }).closest("li")!;
      fireEvent.pointerDown(row.querySelector('[data-testid="conversation-actions"]')!, {
        button: 0,
      });
      return screen.getByTestId("pin-conversation");
    };
    fireEvent.click(openPinMenu("conv_c"));
    await waitFor(() => expect(mocks.pinFn).toHaveBeenCalledOnce());
    const other = openPinMenu("conv_d");
    expect(other).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(other);
    expect(mocks.pinFn).toHaveBeenCalledOnce();

    await act(async () => {
      resolvePin();
    });
    await waitFor(() => expect(other).not.toHaveAttribute("aria-disabled", "true"));
  });
});

describe("unpinning from a sidebar row", () => {
  const row = (id: string) => screen.getByRole("link", { name: id }).closest("li")!;

  // Sonner keeps toasts in module state across mounts.
  afterEach(() => {
    toast.dismiss();
  });

  // TRIUNE-FULL-AUDIT-242f76cd04ca52
  it.skip.each([
    [
      "context-menu Unpin item",
      () => {
        fireEvent.contextMenu(row("conv_a").querySelector("a")!);
        fireEvent.click(screen.getByRole("menuitem", { name: "Unpin" }));
      },
    ],
    [
      "kebab Unpin item",
      () => {
        // Radix DropdownMenu opens on pointerdown, not click.
        fireEvent.pointerDown(
          row("conv_a").querySelector('[data-testid="conversation-actions"]')!,
          {
            button: 0,
          },
        );
        fireEvent.click(screen.getByTestId("pin-conversation"));
      },
    ],
  ])("offers an Undo from the %s that re-pins into the old slot", async (_name, unpin) => {
    mocks.pinFn.mockResolvedValue({});
    render(<Toaster />);
    renderSidebar();

    unpin();

    await waitFor(() =>
      expect(mocks.pinFn).toHaveBeenCalledExactlyOnceWith({ id: "conv_a", pinned: false }),
    );
    const pill = await screen.findByTestId("unpin-undo-toast-item");
    expect(pill).toHaveTextContent("Unpinned session");
    expect(pill).toHaveTextContent("conv_a");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(mocks.pinFn).toHaveBeenLastCalledWith({ id: "conv_a", pinned: true, pinnedAt: 1000 }),
    );
    await waitFor(() => expect(pill).not.toBeInTheDocument());
  });
});
