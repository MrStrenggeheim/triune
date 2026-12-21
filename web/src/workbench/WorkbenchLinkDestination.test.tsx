// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchLinkDestination } from "./WorkbenchLinkDestination";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function desktop(matches = true) {
  const original = window.matchMedia;
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ ...original(query), matches }));
}

function pointer(
  target: HTMLElement,
  name: "pointerover" | "pointerout" | "pointermove",
  options: MouseEventInit = {},
  pointerType = "mouse",
) {
  fireEvent(
    target,
    Object.assign(new MouseEvent(name, { bubbles: true, ...options }), { pointerType }),
  );
}

const preview = () => screen.queryByTestId("link-destination");

describe("WorkbenchLinkDestination", () => {
  it("delegates through link children and confines the preview to the owning pane", () => {
    desktop();
    render(
      <>
        <WorkbenchLinkDestination viewId="chat" visible>
          <a href="https://youtube.com/watch?v=one#chapter">
            <span>Video</span>
            <span>Link</span>
          </a>
        </WorkbenchLinkDestination>
        <WorkbenchLinkDestination viewId="markdown" visible>
          <a href="https://example.test/other">Other pane</a>
        </WorkbenchLinkDestination>
      </>,
    );
    const child = screen.getByText("Video");
    const chat = child.closest<HTMLElement>("[data-workbench-view]")!;
    const other = screen.getByRole("link", { name: "Other pane" });
    const markdown = other.closest<HTMLElement>("[data-workbench-view]")!;
    const bounds = new DOMRect(100, 200, 400, 300);
    vi.spyOn(chat, "getBoundingClientRect").mockReturnValue(bounds);

    pointer(child, "pointerover", { clientX: 180, clientY: 400 });
    const status = within(chat).getByTestId("link-destination");
    expect(status).toHaveTextContent("youtube.com/watch?v=one#chapter");
    expect(within(markdown).queryByTestId("link-destination")).toBeNull();
    expect(status).toHaveClass("left-0", "pointer-events-none");

    const sibling = screen.getByText("Link");
    pointer(child, "pointerout", { relatedTarget: sibling });
    pointer(sibling, "pointerover", { relatedTarget: child });
    expect(preview()).toBe(status);
    pointer(sibling, "pointermove", { clientX: 180, clientY: 490 });
    expect(status).toHaveClass("right-0");
    pointer(sibling, "pointerout", { relatedTarget: other });
    pointer(other, "pointerover", { relatedTarget: sibling });
    expect(within(chat).queryByTestId("link-destination")).toBeNull();
    expect(within(markdown).getByTestId("link-destination")).toHaveTextContent(
      "example.test/other",
    );
  });

  it("previews external quote links while filtering credentials and internal destinations", () => {
    desktop();
    render(
      <WorkbenchLinkDestination viewId="chat" visible>
        <span data-inline-reference-pill="">
          <a href="https://alice:private@example.test/report?tab=files&access_token=secret#results">
            Quote
          </a>
        </span>
        <a href="https://example.test/reset-password/private?token=secret">Sign in</a>
        <a href="https://example.test/report#access_token=secret">Token fragment</a>
        <a href={`${window.location.origin}/triune/c/local`}>Internal</a>
        <a href="https://example.test/file" data-omnigent-file="/private/file">
          File marker
        </a>
        <a href="mailto:test@example.test">Email</a>
      </WorkbenchLinkDestination>,
    );
    const quote = screen.getByRole("link", { name: "Quote" });
    pointer(quote, "pointerover");
    expect(preview()?.textContent).toBe("example.test/report?tab=files#results");
    pointer(screen.getByRole("link", { name: "Sign in" }), "pointerover");
    expect(preview()?.textContent).toBe("example.test");
    pointer(screen.getByRole("link", { name: "Token fragment" }), "pointerover");
    expect(preview()?.textContent).toBe("example.test/report");

    for (const name of ["Internal", "File marker", "Email"]) {
      pointer(screen.getByRole("link", { name }), "pointerover");
      expect(preview()).toBeNull();
    }
  });

  it("clears on keyboard focus loss, link removal, window blur and tab hiding", async () => {
    desktop();
    function view(visible: boolean, includeLink = true) {
      return (
        <WorkbenchLinkDestination viewId="chat" visible={visible}>
          {includeLink && <a href="https://example.test/document">Document</a>}
          <button type="button">Next</button>
        </WorkbenchLinkDestination>
      );
    }
    const { rerender } = render(view(true));
    const link = screen.getByRole("link", { name: "Document" });
    const matches = link.matches.bind(link);
    vi.spyOn(link, "matches").mockImplementation((selector) =>
      selector === ":focus-visible" ? document.activeElement === link : matches(selector),
    );
    act(() => link.focus());
    expect(preview()).toHaveTextContent("example.test/document");
    act(() => screen.getByRole("button", { name: "Next" }).focus());
    expect(preview()).toBeNull();
    pointer(link, "pointerover");
    expect(preview()).toBeVisible();
    fireEvent.blur(window);
    expect(preview()).toBeNull();

    pointer(link, "pointerover");
    rerender(view(true, false));
    await waitFor(() => expect(preview()).toBeNull());

    rerender(view(true));
    pointer(screen.getByRole("link", { name: "Document" }), "pointerover");
    expect(preview()).toBeVisible();
    rerender(view(false));
    expect(preview()).toBeNull();
    rerender(view(true));
    expect(preview()).toBeNull();
  });

  it.each([true, false])("ignores touch events on desktop=%s", (isDesktop) => {
    desktop(isDesktop);
    render(
      <WorkbenchLinkDestination viewId="chat" visible>
        <a href="https://example.test/document">Document</a>
      </WorkbenchLinkDestination>,
    );
    const link = screen.getByRole("link", { name: "Document" });
    pointer(link, "pointerover", {}, "touch");
    expect(preview()).toBeNull();
    if (!isDesktop) {
      pointer(link, "pointerover");
      act(() => link.focus());
      expect(preview()).toBeNull();
    }
  });
});
