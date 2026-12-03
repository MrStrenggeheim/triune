// Modified for Triune.
import { conversationPage } from "@/test/sidebarMockHelpers";
import { renderSidebar } from "@/test/sidebarTestHelpers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useScopeCache", () => import("@/test/mockScopeCache"));
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";

const PROJECT_NAME = "Sprint 42";
const PROJECT_ID = "p_sprint42";

const mocks = vi.hoisted(() => ({
  archived: false,
  archiveProject: { mutate: vi.fn(), isPending: false },
  renameProject: {
    mutateAsync: vi.fn(() => Promise.resolve(PROJECT_ID)),
    isPending: false,
    isError: false,
    error: null,
  },
  deleteProject: {
    mutate: vi.fn(),
    isPending: false,
    isError: false,
    error: null,
  },
}));

vi.mock("@/hooks/useHosts", () => ({
  useHosts: () => ({ data: [] }),
}));

vi.mock("@/hooks/useConversations", async () => {
  const { conversationHooksMock } = await import("@/test/sidebarMockHelpers");
  return {
    ...conversationHooksMock(),
    useProjects: () => ({
      data: [{ id: PROJECT_ID, name: PROJECT_NAME, archived: mocks.archived }],
    }),
    useProjectSessions: () => ({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetchingNextPage: false,
    }),
    useDeleteProject: () => mocks.deleteProject,
    useArchiveProject: () => mocks.archiveProject,
    useRenameProject: () => mocks.renameProject,
    useProjectConfig: () => ({ data: {}, isLoading: false, isError: false }),
    useUpdateProjectConfig: () => ({
      mutate: vi.fn(),
      mutateAsync: vi.fn(() => Promise.resolve()),
      isPending: false,
      isError: false,
      error: null,
    }),
  };
});

vi.mock("./ProjectSettingsDialog", () => ({
  ProjectSettingsDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog">Project settings</div> : null,
}));
vi.mock("@/components/PermissionsModal", () => ({ PermissionsModal: () => null }));

import { type Conversation, useConversations } from "@/hooks/useConversations";

const useConversationsMock = vi.mocked(useConversations);

const FILED_CONVERSATION: Conversation = {
  id: "conv_1",
  object: "conversation",
  title: "My Session",
  created_at: 1_700_000_000,
  updated_at: 1_700_000_000,
  labels: {},
  project_id: PROJECT_ID,
  permission_level: null,
  status: "idle",
};

function mockConversations(conversations: Conversation[]) {
  const result = conversationPage(conversations);
  useConversationsMock.mockImplementation(() => result);
}

function folderHeader(): HTMLElement {
  const header = Array.from(document.querySelectorAll("h2 button")).find(
    (button) => button.textContent === PROJECT_NAME,
  );
  if (header === undefined) throw new Error(`No folder header for ${PROJECT_NAME}`);
  return header as HTMLElement;
}

function contextTrigger(): HTMLElement {
  const trigger = folderHeader().closest('[data-slot="context-menu-trigger"]');
  if (trigger === null) throw new Error("Folder header has no context-menu trigger");
  return trigger as HTMLElement;
}

function dismissMenu() {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
}

function dispatchTouchPointer(
  target: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
) {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: type === "pointermove" ? 20 : 10,
    clientY: 10,
    pointerType: "touch",
  });
  expect(event.pointerType).toBe("touch");
  fireEvent(target, event);
}

function expectProjectMenuActions() {
  expect(screen.getByTestId("project-new-session-menu")).toBeInTheDocument();
  expect(screen.getByTestId("rename-project")).toBeInTheDocument();
  expect(screen.getByTestId("project-settings")).toBeInTheDocument();
  expect(screen.getByTestId("delete-project")).toBeInTheDocument();
}

beforeEach(() => {
  vi.clearAllMocks();
  useConversationsMock.mockReset();
  localStorage.clear();
  mocks.archived = false;
  mockConversations([FILED_CONVERSATION]);
});

afterEach(cleanup);

describe("project folder header context menu", () => {
  // TRIUNE-FULL-AUDIT-21446c050adbcf
  it.skip("archives a project through the same menu as delete without deleting its sessions", () => {
    renderSidebar();
    fireEvent.contextMenu(folderHeader());
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive project" }));
    expect(mocks.archiveProject.mutate).toHaveBeenCalledWith(
      { id: PROJECT_ID, name: PROJECT_NAME, archived: true },
      expect.any(Object),
    );
    expect(mocks.deleteProject.mutate).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-d1631e2a03a690
  it.skip("filters archived projects independently and restores them from the project menu", async () => {
    mocks.archived = true;
    const view = renderSidebar();
    expect(screen.queryByTestId("project-actions")).toBeNull();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Filter projects" }), { button: 0 });
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: "Show archived projects" }),
    );
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.contextMenu(folderHeader());
    expect(screen.queryByTestId("project-new-session-menu")).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Restore project" }));
    expect(mocks.archiveProject.mutate).toHaveBeenCalledWith(
      { id: PROJECT_ID, name: PROJECT_NAME, archived: false },
      expect.any(Object),
    );
    view.unmount();
    renderSidebar();
    expect(screen.getByTestId("project-actions")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-bab4d2c3a6b2d7
  it.skip("opens the kebab's exact action set on right-click", () => {
    renderSidebar();
    const header = folderHeader();

    expect(screen.queryByTestId("rename-project")).toBeNull();
    fireEvent.contextMenu(header);

    expectProjectMenuActions();
    expect(header).toHaveAttribute("data-slot", "context-menu-trigger");
  });

  // TRIUNE-FULL-AUDIT-edf1220e866a30
  it.skip("carries exactly the same items as the kebab", () => {
    renderSidebar();

    fireEvent.pointerDown(screen.getByTestId("project-actions"), { button: 0 });
    const kebabItems = screen
      .getAllByRole("menuitem")
      .map((item) => item.getAttribute("data-testid"));

    cleanup();
    renderSidebar();
    fireEvent.contextMenu(folderHeader());
    const contextItems = screen
      .getAllByRole("menuitem")
      .map((item) => item.getAttribute("data-testid"));

    expect(contextItems).toEqual(kebabItems);
  });

  // TRIUNE-FULL-AUDIT-aa3827b016c134
  it.skip("keeps the kebab working", () => {
    renderSidebar();

    expect(contextTrigger()).toBe(folderHeader());
    fireEvent.pointerDown(screen.getByTestId("project-actions"), { button: 0 });
    fireEvent.click(screen.getByTestId("rename-project"));

    expect(screen.getByTestId("rename-project-confirm")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-f54bad9e8ba0c5
  it.skip("focuses and selects the project name when the rename dialog opens", async () => {
    renderSidebar();

    fireEvent.contextMenu(folderHeader());
    fireEvent.click(screen.getByTestId("rename-project"));

    const input = screen.getByDisplayValue(PROJECT_NAME) as HTMLInputElement;
    await waitFor(() => expect(input).toHaveFocus());
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(PROJECT_NAME.length);
  });

  // TRIUNE-FULL-AUDIT-4707b5a225d04d
  it.skip("drives Rename into the shared dialog and mutation", async () => {
    renderSidebar();

    fireEvent.contextMenu(folderHeader());
    fireEvent.click(screen.getByTestId("rename-project"));
    fireEvent.change(screen.getByDisplayValue(PROJECT_NAME), {
      target: { value: "Sprint 43" },
    });
    fireEvent.click(screen.getByTestId("rename-project-confirm"));

    await waitFor(() =>
      expect(mocks.renameProject.mutateAsync).toHaveBeenCalledWith({
        id: PROJECT_ID,
        oldName: PROJECT_NAME,
        newName: "Sprint 43",
      }),
    );
  });

  // TRIUNE-FULL-AUDIT-f7a24454f794f4
  it.skip("drives Project settings from the context menu", () => {
    renderSidebar();

    fireEvent.contextMenu(folderHeader());
    fireEvent.click(screen.getByTestId("project-settings"));

    expect(screen.getByRole("dialog")).toHaveTextContent("Project settings");
  });

  // TRIUNE-FULL-AUDIT-77737d290929d5
  it.skip("drives Delete into the shared confirmation and mutation", () => {
    renderSidebar();

    fireEvent.contextMenu(folderHeader());
    fireEvent.click(screen.getByTestId("delete-project"));
    fireEvent.click(screen.getByRole("button", { name: "Delete project" }));

    expect(mocks.deleteProject.mutate).toHaveBeenCalledWith(
      { id: PROJECT_ID, name: PROJECT_NAME },
      expect.anything(),
    );
  });

  // TRIUNE-FULL-AUDIT-84cf2eef11e2eb
  it.skip("keeps New session reachable when a touch opens the menu on hover-capable hardware", () => {
    renderSidebar();

    fireEvent.contextMenu(folderHeader());
    const item = screen.getByTestId("project-new-session-menu");

    expect(item).toHaveAttribute("href", `/?project=${encodeURIComponent(PROJECT_NAME)}`);
    for (const hiddenClass of [
      "hidden",
      "md:hidden",
      "[@media((hover:hover)_and_(pointer:fine))]:md:hidden",
    ]) {
      expect(item).not.toHaveClass(hiddenClass);
    }
  });

  // TRIUNE-FULL-AUDIT-d05edc9e3584c8
  it.skip("still expands and collapses on plain left-click", () => {
    renderSidebar();

    expect(contextTrigger()).toBe(folderHeader());
    expect(folderHeader()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(folderHeader());
    expect(folderHeader()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(folderHeader());
    expect(folderHeader()).toHaveAttribute("aria-expanded", "false");
  });

  // TRIUNE-FULL-AUDIT-b083c871e8a7fc
  it.skip("toggles on the first left-click after a mouse-opened menu is dismissed", () => {
    renderSidebar();

    fireEvent.contextMenu(folderHeader());
    expect(screen.getByTestId("rename-project")).toBeInTheDocument();
    expect(folderHeader()).toHaveAttribute("aria-expanded", "false");
    dismissMenu();
    fireEvent.click(folderHeader());

    expect(folderHeader()).toHaveAttribute("aria-expanded", "true");
  });

  // TRIUNE-FULL-AUDIT-fa97d5ae508ec8
  it.skip("guards touch selection without a viewport breakpoint", () => {
    renderSidebar();
    const header = folderHeader();

    expect(header).toHaveClass("select-none", "[-webkit-touch-callout:none]");
    expect(header).not.toHaveClass("md:select-none", "md:[-webkit-touch-callout:none]");
  });

  // TRIUNE-FULL-AUDIT-77f44a75976c38
  it.skip("keeps the row highlighted while a menu is open", () => {
    // A right-click opens the context menu in a portal, so :hover drops off the
    // header — the row stays highlighted off the open menu's `data-state` instead.
    renderSidebar();

    expect(folderHeader()).toHaveClass(
      "group-has-[[data-state=open]]/header:bg-muted",
      "group-has-[[data-state=open]]/header:text-foreground",
    );
  });

  // TRIUNE-FULL-AUDIT-3333f76ea8bb3a
  it.skip("opens after a stationary touch long-press", () => {
    vi.useFakeTimers();
    try {
      renderSidebar();
      const header = folderHeader();
      fireEvent.click(header);
      const before = header.getAttribute("aria-expanded");
      if (before === null) throw new Error("Folder header is missing aria-expanded");

      dispatchTouchPointer(header, "pointerdown");
      act(() => vi.advanceTimersByTime(499));
      expect(screen.queryByTestId("rename-project")).toBeNull();
      act(() => vi.advanceTimersByTime(1));

      // Long-press exposes the complete action set on touch.
      expectProjectMenuActions();
      expect(document.body).toHaveStyle({ pointerEvents: "none" });
      dispatchTouchPointer(header, "pointerup");
      expect(header).toHaveAttribute("aria-expanded", before);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  // TRIUNE-FULL-AUDIT-405ea803394684
  it.skip("cancels a touch long-press when the pointer moves", () => {
    vi.useFakeTimers();
    try {
      renderSidebar();
      const header = folderHeader();

      // Prove the same touch path can open before exercising cancellation.
      dispatchTouchPointer(header, "pointerdown");
      act(() => vi.advanceTimersByTime(700));
      expect(screen.getByTestId("rename-project")).toBeInTheDocument();
      dismissMenu();

      dispatchTouchPointer(header, "pointerdown");
      dispatchTouchPointer(header, "pointermove");
      act(() => vi.advanceTimersByTime(700));

      expect(screen.queryByTestId("rename-project")).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  // TRIUNE-FULL-AUDIT-cadc84efc45ef3
  it.skip("opens for a keyboard-originated contextmenu event", () => {
    renderSidebar();
    const header = folderHeader();
    header.focus();

    fireEvent.contextMenu(header, { detail: 0 });
    expect(screen.getByTestId("rename-project")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-1ca2f6a4c8ca67
  it.skip("restores keyboard focus on dismissal after a previous menu opened a dialog", async () => {
    renderSidebar();
    const header = folderHeader();
    fireEvent.contextMenu(header);
    fireEvent.click(screen.getByTestId("rename-project"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    header.focus();

    fireEvent.contextMenu(header, { detail: 0 });
    expect(screen.getByTestId("rename-project")).toBeInTheDocument();
    dismissMenu();
    await waitFor(() => expect(header).toHaveFocus());
    fireEvent.click(header, { detail: 0 });

    expect(folderHeader()).toHaveAttribute("aria-expanded", "true");
  });

  // TRIUNE-FULL-AUDIT-02714ab4b5cab2
  it.skip("scopes the trigger to the header button", () => {
    renderSidebar();

    fireEvent.click(folderHeader());
    const row = screen.getByRole("link", { name: /My Session/ });
    const trigger = contextTrigger();

    expect(trigger).toBe(folderHeader());
    expect(trigger.contains(row)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-d011cd3e10a9ec
  it.skip("leaves a nested session row's context menu intact", () => {
    renderSidebar();

    fireEvent.click(folderHeader());
    const row = screen.getByRole("link", { name: /My Session/ });
    expect(contextTrigger().contains(row)).toBe(false);
    fireEvent.contextMenu(row);

    expect(screen.getByTestId("rename-conversation")).toBeInTheDocument();
    expect(screen.getByTestId("archive-conversation")).toBeInTheDocument();
    expect(screen.queryByTestId("rename-project")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-6c4d24eaf31f7d
  it.skip("suppresses the context menu in bulk-selection mode", () => {
    renderSidebar();

    expect(contextTrigger()).toBe(folderHeader());
    fireEvent.click(folderHeader());
    fireEvent.pointerDown(screen.getByTestId("project-list-actions"), { button: 0 });
    fireEvent.click(screen.getByTestId("projects-select-sessions"));

    expect(folderHeader().closest('[data-slot="context-menu-trigger"]')).toBeNull();
    expect(folderHeader()).toHaveClass("select-none", "[-webkit-touch-callout:none]");
    fireEvent.contextMenu(folderHeader());
    expect(screen.queryByTestId("rename-project")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-3d62ed43ac867c
  it.skip("keeps the collapse toggle active when selection mode unmounts an open menu", () => {
    renderSidebar();
    const header = folderHeader();
    const before = header.getAttribute("aria-expanded");
    if (before === null) throw new Error("Folder header is missing aria-expanded");

    fireEvent.pointerDown(screen.getByTestId("project-list-actions"), { button: 0 });
    fireEvent.contextMenu(header);
    expect(screen.getByTestId("rename-project")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("projects-select-sessions"));
    const selectionHeader = folderHeader();
    expect(selectionHeader.closest('[data-slot="context-menu-trigger"]')).toBeNull();
    fireEvent.click(selectionHeader);

    expect(selectionHeader).toHaveAttribute("aria-expanded", before === "true" ? "false" : "true");
  });
});
