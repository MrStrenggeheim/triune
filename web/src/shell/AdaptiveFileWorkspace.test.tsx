// Modified for Triune.
import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AdaptiveFileWorkspace, FileExplorerToggle } from "./AdaptiveFileWorkspace";
import { ResponsiveViewerSlot } from "./ResponsiveViewerSlot";
import { CommentSenderProvider } from "@/hooks/CommentSenderContext";

const { sendComments } = vi.hoisted(() => ({ sendComments: vi.fn() }));
vi.mock("@/hooks/useComments", () => ({
  useSendCommentsToAgent: () => ({ mutate: sendComments, isPending: false }),
}));

const observers = new Map<Element, ResizeObserverCallback>();
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private targets = new Set<Element>();
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        this.targets.add(target);
        observers.set(target, this.callback);
      }
      disconnect() {
        for (const target of this.targets) observers.delete(target);
      }
    },
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  observers.clear();
  vi.unstubAllGlobals();
});

function resize(width: number) {
  const target = screen.getByRole("group", { name: "File workspace" });
  act(() =>
    observers.get(target)?.(
      [
        {
          target,
          contentRect: new DOMRect(0, 0, width, 500),
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        },
      ],
      {} as ResizeObserver,
    ),
  );
}

// TRIUNE-FULL-AUDIT-f3608aa6c225b0
it.skip.each([
  [719, false, null],
  [720, false, 260],
  [1000, false, 300],
  [1400, false, 320],
  [1400, true, null],
] as const)(
  "uses fallback width %i and mobile %s until measured",
  (width, isMobile, expectedWidth) => {
    render(
      <AdaptiveFileWorkspace width={width} isMobile={isMobile} explorer={<div>Finder</div>}>
        Viewer
      </AdaptiveFileWorkspace>,
    );
    const explorer = screen.queryByRole("region", { name: "Finder" });
    if (expectedWidth === null) expect(explorer).toBeNull();
    else expect(explorer).toHaveStyle({ width: `${expectedWidth}px` });
    expect(screen.getByRole("region", { name: "File viewer" })).toHaveTextContent("Viewer");
  },
);

// TRIUNE-FULL-AUDIT-fdf6045ddae3ac
it.skip("preserves the loaded viewer, draft, focus and selection through measured fullscreen and mobile transitions", () => {
  const mounted = vi.fn();
  const unmounted = vi.fn();
  function Draft() {
    const [draft, setDraft] = useState("");
    useEffect(() => {
      mounted();
      return unmounted;
    }, []);
    return (
      <textarea
        aria-label="File draft"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
    );
  }
  const mobileTarget = document.createElement("div");
  document.body.appendChild(mobileTarget);
  const tree = (isMobile = false, agentId: string | null = "bound-agent") => (
    <AdaptiveFileWorkspace width={360} isMobile={isMobile} explorer={<div>Finder</div>}>
      <ResponsiveViewerSlot mobile={isMobile} mobileTarget={mobileTarget}>
        <CommentSenderProvider sessionId="session" agentId={agentId}>
          <Draft />
        </CommentSenderProvider>
      </ResponsiveViewerSlot>
    </AdaptiveFileWorkspace>
  );
  const view = render(tree(false, null));
  // Async binding changes the real provider structure before content is ready.
  view.rerender(tree());
  const mountsBeforeResize = mounted.mock.calls.length;
  const unmountsBeforeResize = unmounted.mock.calls.length;
  const draft = screen.getByLabelText<HTMLTextAreaElement>("File draft");
  fireEvent.change(draft, { target: { value: "Unsaved edit" } });
  draft.focus();
  draft.setSelectionRange(2, 7, "backward");
  expect(screen.queryByRole("region", { name: "Finder" })).toBeNull();
  for (const width of [900, 719, 720, 1200, 360, 900]) {
    resize(width);
    expect(!!screen.queryByRole("region", { name: "Finder" })).toBe(width >= 720);
    expect(screen.getByLabelText("File draft")).toBe(draft);
    expect(draft).toHaveValue("Unsaved edit");
    expect(draft).toHaveFocus();
    expect([draft.selectionStart, draft.selectionEnd, draft.selectionDirection]).toEqual([
      2,
      7,
      "backward",
    ]);
  }
  view.rerender(tree(true));
  expect(screen.queryByRole("region", { name: "Finder" })).toBeNull();
  expect(mobileTarget).toContainElement(draft);
  view.rerender(tree());
  expect(screen.getByRole("region", { name: "Finder" })).toBeInTheDocument();
  expect(screen.getByLabelText("File draft")).toBe(draft);
  expect(draft).toHaveValue("Unsaved edit");
  expect(mounted).toHaveBeenCalledTimes(mountsBeforeResize);
  expect(unmounted).toHaveBeenCalledTimes(unmountsBeforeResize);
  view.unmount();
  expect(observers.size).toBe(0);
  mobileTarget.remove();
});

// TRIUNE-FULL-AUDIT-26030f233792bd
it.skip("does not reserve Explorer space when the session has no file panel", () => {
  render(
    <AdaptiveFileWorkspace width={1000} isMobile={false} explorer={null}>
      Viewer
    </AdaptiveFileWorkspace>,
  );
  expect(screen.queryByRole("region", { name: "Finder" })).toBeNull();
  expect(screen.getByRole("region", { name: "File viewer" })).toHaveTextContent("Viewer");
});

// TRIUNE-FULL-AUDIT-d1d30171fb4f03
it.skip("remembers resized Explorer width, clamps to leave viewer room and restores it after narrowing", () => {
  const tree = () => (
    <AdaptiveFileWorkspace width={1000} isMobile={false} explorer={<div>Finder</div>}>
      <textarea aria-label="Persistent draft" defaultValue="draft" />
    </AdaptiveFileWorkspace>
  );
  const view = render(tree());
  const draft = screen.getByLabelText("Persistent draft");
  let divider = screen.getByRole("separator", { name: "Resize Finder" });
  fireEvent.keyDown(divider, { key: "End" });
  expect(screen.getByRole("region", { name: "Finder" })).toHaveStyle({ width: "640px" });
  expect(
    JSON.parse(localStorage.getItem("triune:panel-size-preferences")!).explorerColumnWidthPx,
  ).toBe(640);
  resize(720);
  expect(screen.getByRole("region", { name: "Finder" })).toHaveStyle({ width: "360px" });
  resize(719);
  expect(screen.queryByRole("separator", { name: "Resize Finder" })).toBeNull();
  resize(1000);
  expect(screen.getByRole("region", { name: "Finder" })).toHaveStyle({ width: "640px" });
  expect(screen.getByLabelText("Persistent draft")).toBe(draft);
  view.unmount();
  render(tree());
  divider = screen.getByRole("separator", { name: "Resize Finder" });
  expect(divider).toHaveAttribute("aria-valuenow", "640");
  fireEvent.keyDown(divider, { key: "Home" });
  expect(divider).toHaveAttribute("aria-valuenow", "180");
});

// TRIUNE-FULL-AUDIT-3c613a53a55560
it.skip("remembers an explicit visibility choice across every width, mobile layout and remount", () => {
  const tree = (isMobile = false) => (
    <AdaptiveFileWorkspace
      width={420}
      isMobile={isMobile}
      explorer={<input aria-label="Explorer filter" defaultValue="kept filter" />}
    >
      <FileExplorerToggle />
      <textarea aria-label="Retained file draft" defaultValue="kept draft" />
    </AdaptiveFileWorkspace>
  );
  const view = render(tree());
  const draft = screen.getByLabelText("Retained file draft");
  fireEvent.click(screen.getByRole("button", { name: "Show Finder" }));
  const filter = screen.getByLabelText("Explorer filter");
  expect(screen.getByRole("region", { name: "Finder" })).toBeVisible();
  for (const width of [320, 420, 719, 720, 1000]) {
    resize(width);
    expect(screen.getByRole("button", { name: "Hide Finder" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByLabelText("Retained file draft")).toBe(draft);
  }
  view.rerender(tree(true));
  expect(screen.getByRole("region", { name: "Finder" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Hide Finder" }));
  for (const width of [320, 720, 1400]) {
    resize(width);
    expect(screen.queryByRole("region", { name: "Finder" })).toBeNull();
    expect(screen.getByRole("button", { name: "Show Finder" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  }
  fireEvent.click(screen.getByRole("button", { name: "Show Finder" }));
  expect(screen.getByLabelText("Explorer filter")).toBe(filter);
  expect(filter).toHaveValue("kept filter");
  view.unmount();
  const reopened = render(tree());
  expect(screen.getByRole("region", { name: "Finder" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Hide Finder" }));
  reopened.unmount();
  render(tree());
  resize(1400);
  expect(screen.queryByRole("region", { name: "Finder" })).toBeNull();
});
