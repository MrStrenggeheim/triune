// Modified for Triune.
import { renderSidebar as renderSidebarAt } from "@/test/sidebarTestHelpers";
import { conversationPage } from "@/test/sidebarMockHelpers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useScopeCache", () => import("@/test/mockScopeCache"));
// Layout regression tests for the project-folder header's icon/chevron.
// Desired behaviour: a project folder shows its folder icon by default and,
// on desktop hover/focus, swaps that folder icon for a chevron *in place*
// (rather than trailing the name). On mobile (no hover) the folder icon
// stays put and the trailing chevron is shown instead. Plain section headers
// with no leading icon keep the old behaviour: a trailing chevron revealed on
// desktop hover/focus. These tests lock that structure in:
//   1. The project header renders the folder icon and an overlaid chevron in
//      the icon slot; the folder fades out and the chevron fades in on
//      desktop hover/focus.
//   2. The project header's trailing chevron is mobile-only (`md:hidden`).
//   3. A header without a leading icon (the "Projects" group header) keeps a
//      hover-revealed trailing chevron and does NOT swap an icon.

import { cleanup, fireEvent, screen, within } from "@testing-library/react";

vi.mock("@/hooks/useConversations", async () => {
  const { conversationHooksMock } = await import("@/test/sidebarMockHelpers");
  return {
    ...conversationHooksMock(),
    useProjects: () => ({ data: [{ id: "p_my", name: "My Project" }] }),
  };
});

vi.mock("@/components/PermissionsModal", () => ({ PermissionsModal: () => null }));

import { type Conversation, useConversations } from "@/hooks/useConversations";

const useConvMock = vi.mocked(useConversations);

function mockConversations(conversations: Conversation[]) {
  const withData = conversationPage(conversations);
  useConvMock.mockImplementation(() => withData);
}

function renderSidebar(initialEntry = "/") {
  return renderSidebarAt({ route: initialEntry });
}

/** The <button> header for a section/folder, found by its accessible name. */
function headerButton(name: string): HTMLElement {
  return screen.getByRole("button", { name });
}

/** SVG elements expose `className` as an SVGAnimatedString, not a string;
 *  read the raw class attribute instead. */
function classOf(el: Element): string {
  return el.getAttribute("class") ?? "";
}

beforeEach(() => {
  mockConversations([]);
});

afterEach(() => {
  cleanup();
});

describe("project folder header icon/chevron", () => {
  // TRIUNE-FULL-AUDIT-c0bbd8d13730ad
  it.skip("shows the folder icon and overlays a chevron that swaps on desktop hover/focus", () => {
    renderSidebar();
    const header = headerButton("My Project");
    header.focus();
    fireEvent.click(header, { detail: 1 });
    expect(header).toHaveFocus();
    fireEvent.click(header, { detail: 1 });

    // Project folders are real rows, not muted section labels: use the shared
    // text-ui compact treatment with 8px insets/gap and foreground text.
    expect(header).toHaveClass(
      "sidebar-row",
      "h-auto",
      "min-h-0",
      "gap-2",
      "rounded-[var(--radius-otto-button)]",
      "px-2",
      "py-1.5",
      "md:py-1",
      "sidebar-compact-text",
      "text-inherit",
    );
    const surface = header.closest(".sidebar-row-surface");
    expect(surface).toHaveClass("group/header", "text-foreground", "transition-colors");
    expect(surface).toContainElement(screen.getByTestId("project-actions"));
    expect(surface).toContainElement(screen.getByTestId("project-new-session"));
    const controls = screen.getByTestId("project-actions").closest("[data-sidebar-row-controls]");
    expect(controls?.parentElement).toBe(surface);
    expect(controls).toContainElement(screen.getByTestId("project-new-session"));

    const folder = header.querySelector(".lucide-folder") as HTMLElement;
    expect(folder).not.toBeNull();
    expect(folder).toHaveClass("text-muted-foreground");

    // The folder and disclosure share one slot controlled by the row surface.
    const folderWrapper = folder.parentElement as HTMLElement;
    expect(folderWrapper).toHaveClass("sidebar-folder-icon");

    // A chevron shares the icon slot (absolute), hidden by default and fading
    // in on desktop hover/focus so it takes the folder's place.
    const chevrons = Array.from(header.querySelectorAll(".lucide-chevron-right"));
    const swap = chevrons.find((c) => classOf(c).includes("absolute")) as HTMLElement;
    expect(swap).toBeTruthy();
    expect(swap).toHaveClass("sidebar-folder-chevron", "hidden");

    // The swap chevron lives in the same icon slot as the folder (not trailing
    // the title), so it overlays the folder position.
    expect(swap.parentElement).toBe(folderWrapper.parentElement);
  });

  // TRIUNE-FULL-AUDIT-d5d0bca981c43b
  it.skip("keeps the trailing chevron available on touch at any viewport width", () => {
    renderSidebar();
    const header = headerButton("My Project");

    const chevrons = Array.from(header.querySelectorAll(".lucide-chevron-right"));
    // Two chevrons: the in-slot swap (absolute) and the trailing one.
    const trailing = chevrons.find((c) => !classOf(c).includes("absolute")) as HTMLElement;
    expect(trailing).toBeTruthy();
    const swap = chevrons.find((c) => classOf(c).includes("absolute")) as HTMLElement;
    expect(trailing).toHaveClass("[@media((hover:hover)_and_(pointer:fine))]:md:hidden");
    expect(swap).toHaveClass("sidebar-folder-chevron", "hidden");
    expect(classOf(trailing)).not.toMatch(/group-hover:opacity-100/);
  });

  // TRIUNE-FULL-AUDIT-06cf58801d3637
  it.skip("highlights the project row instead of global New session for a project-scoped composer", () => {
    renderSidebar("/?project=My%20Project");

    const header = headerButton("My Project");
    expect(header).toHaveAttribute("aria-current", "page");
    expect(header.closest(".sidebar-row-surface")).toHaveClass(
      "bg-[var(--sidebar-active)]",
      "text-[var(--sidebar-active-foreground)]",
    );
    expect(header.querySelector(".lucide-folder")).toHaveClass(
      "text-[var(--sidebar-active-foreground)]",
    );

    const newSession = screen.getByTestId("new-chat-button");
    expect(newSession).not.toHaveClass("bg-[var(--sidebar-active)]");
    expect(newSession.querySelector("svg")).toHaveClass("text-muted-foreground");
  });

  // TRIUNE-FULL-AUDIT-297d46cda8fd24
  it.skip("shows a left-aligned empty-project message and new-session action", () => {
    renderSidebar();
    fireEvent.click(headerButton("My Project"));

    const action = screen
      .getAllByRole("link", { name: "new session" })
      .find((link) => link.getAttribute("href") === "/?project=My%20Project")!;
    const empty = action.closest(".sidebar-row")!;
    const sectionBody = empty.parentElement!.parentElement!;
    expect(sectionBody.style.paddingInlineStart).toBe(
      "calc(var(--list-row-padding-inline) + 8px + var(--list-row-gap) + 0 * var(--sidebar-tree-indent, 10px))",
    );
    expect(sectionBody.querySelector("[data-sidebar-tree-guide]")).toHaveClass(
      "w-px",
      "bg-muted-foreground/50",
    );
    expect(empty).toHaveClass(
      "sidebar-row",
      "sidebar-compact-text",
      "h-auto",
      "min-h-0",
      "w-full",
      "px-2",
      "py-1.5",
      "md:py-1",
      "justify-center",
      "rounded-[var(--radius-otto-button)]",
      "text-left",
      "text-muted-foreground",
    );
    expect(empty).not.toHaveClass(
      "ml-8",
      "mr-2",
      "border",
      "border-dashed",
      "items-center",
      "text-center",
      "px-0",
      "pb-2",
      "md:pb-2",
    );
    const message = empty.querySelector("p")!;
    expect(message).not.toHaveClass("text-ui");
    const body = message.querySelector("span")!;
    expect(body).not.toHaveClass("text-ui");
    expect(body).toHaveTextContent("No sessions. Start a new session.");
    expect(body).toContainElement(action);
    expect(message).toContainElement(action);
    expect(within(empty as HTMLElement).getByRole("link", { name: "new session" })).toBe(action);
    expect(action).toHaveAttribute("href", "/?project=My%20Project");
    expect(action).toHaveClass("text-primary", "hover:underline");
    expect(action).not.toHaveAttribute("data-slot", "button");
    expect(action.querySelector("svg")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-ced013f7ec6a81
  it.skip("leaves iconless section headers with a hover-revealed trailing chevron and no swap", () => {
    renderSidebar();
    // The "Projects" group header carries no leading icon.
    const header = headerButton("Projects");

    // Parent sections share the conversation heading's stronger typography.
    expect(header).toHaveClass("gap-1", "pl-2", "text-base", "font-bold");
    expect(header).not.toHaveClass("font-medium", "uppercase");

    expect(header.querySelector(".lucide-folder")).toBeNull();

    const chevrons = Array.from(header.querySelectorAll(".lucide-chevron-right"));
    // Exactly one chevron (no in-slot swap), and it is the classic
    // desktop-hover-revealed trailing caret — not mobile-only.
    expect(chevrons).toHaveLength(1);
    const [chevron] = chevrons;
    expect(classOf(chevron)).not.toMatch(/\babsolute\b/);
    expect(classOf(chevron)).not.toMatch(/md:hidden/);
    expect(classOf(chevron)).toMatch(/group-hover:opacity-100/);
  });
});
