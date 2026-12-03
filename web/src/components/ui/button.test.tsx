// Modified for Triune; inherited notices remain applicable.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Button, buttonVariants } from "./button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./collapsible";
import { setOmnigentHostConfig } from "@/lib/host";

afterEach(() => {
  cleanup();
  setOmnigentHostConfig({});
});

// Matches a Tailwind translate utility (`translate-y-px`, `-translate-x-1/2`,
// `translate-3`), bare or behind variant prefixes (`active:translate-y-px`).
const TRANSLATE_UTILITY = /(^|:)-?translate-/;

const VARIANTS = ["default", "outline", "secondary", "ghost", "destructive", "link"] as const;
const SIZES = [
  "default",
  "xs",
  "sm",
  "lg",
  "icon",
  "icon-xxs",
  "icon-xs",
  "icon-sm",
  "icon-lg",
] as const;

// TRIUNE-FULL-AUDIT-1d7d9eab5ee081
it.skip("keeps disclosure triggers neutral when expanded and preserves menu feedback", () => {
  render(
    <>
      <Collapsible>
        <CollapsibleTrigger asChild>
          <Button variant="ghost">Folder</Button>
        </CollapsibleTrigger>
        <CollapsibleContent>Child file</CollapsibleContent>
      </Collapsible>
      <Button variant="ghost" aria-haspopup="menu" aria-expanded="true">
        Menu
      </Button>
    </>,
  );
  const folder = screen.getByRole("button", { name: "Folder" });
  fireEvent.click(folder);
  expect(folder).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Child file")).toBeVisible();
  expect(folder).toHaveClass("hover:bg-[var(--workspace-control-hover)]");
  expect(folder).not.toHaveClass("aria-expanded:bg-[var(--workspace-control-active)]");
  expect(screen.getByRole("button", { name: "Menu" })).toHaveClass(
    "aria-expanded:bg-[var(--workspace-control-active)]",
  );
});

describe("buttonVariants translate/transform composition", () => {
  // TRIUNE-FULL-AUDIT-e6e33928e2df7a
  it.skip.each(VARIANTS.flatMap((variant) => SIZES.map((size) => ({ variant, size }))))(
    "emits no translate-* utility for variant=$variant size=$size",
    ({ variant, size }) => {
      const classes = buttonVariants({ variant, size }).split(/\s+/);
      // A translate utility here (e.g. reintroducing active:translate-y-px)
      // would clobber caller positioning transforms on press: the sidebar
      // quick-pin button jumps mid-click and the click never registers.
      const offenders = classes.filter((c) => TRANSLATE_UTILITY.test(c));
      expect(offenders).toEqual([]);
    },
  );

  // TRIUNE-FULL-AUDIT-8e0d00558aec3d
  it.skip("keeps press feedback without moving the button", () => {
    for (const variant of VARIANTS) {
      expect(buttonVariants({ variant })).not.toMatch(/active:[^\s]*(?:transform|translate)/);
    }
    expect(buttonVariants({})).toContain("active:bg-[var(--primary-active)]");
  });

  // TRIUNE-FULL-AUDIT-02b71323dc6089
  it.skip("preserves a caller's -translate-y-1/2 centering class through the merge", () => {
    // Guards against tailwind-merge treating the press nudge and the caller's
    // centering class as conflicting and dropping the latter — that would
    // leave the pin button permanently mispositioned, not just while pressed.
    const merged = buttonVariants({
      variant: "ghost",
      size: "icon-sm",
      className: "absolute top-1/2 -translate-y-1/2 right-9",
    });
    expect(merged).toContain("-translate-y-1/2");
  });
});

describe("buttonVariants icon geometry", () => {
  // TRIUNE-FULL-AUDIT-092a292f87dbe6
  it.skip("uses regular-weight labels for every button size", () => {
    for (const size of SIZES) {
      const classes = buttonVariants({ size });
      expect(classes).toContain("font-normal");
      expect(classes).not.toContain("font-medium");
    }
  });

  // TRIUNE-FULL-AUDIT-c9e6843ae50830
  it.skip("keeps the shared icon sizing hook on buttons", () => {
    const classes = buttonVariants({});
    // index.css owns the fixed geometry through this semantic hook; callers can
    // opt an exceptional icon out with data-icon-size.
    expect(classes).toContain("button-standard-icons");
  });

  // TRIUNE-FULL-AUDIT-8ec91c859a964a
  it.skip("makes icon-xxs a transparent 14px container with a 14px glyph", () => {
    render(
      <Button variant="ghost" size="icon-xxs" aria-label="Tiny icon">
        <svg aria-hidden />
      </Button>,
    );

    expect(screen.getByRole("button", { name: "Tiny icon" })).toHaveClass(
      "size-3.5",
      "bg-transparent",
      "hover:bg-transparent",
      "dark:hover:bg-transparent",
      "[&_svg]:size-3.5!",
      "[&_svg]:p-0!",
    );
  });

  // TRIUNE-FULL-AUDIT-310eeb8ba66d57
  it.skip("mutes ghost icon buttons by default without changing primary icon contrast", () => {
    render(
      <>
        <Button variant="ghost" size="icon" aria-label="Ghost icon">
          <svg aria-hidden />
        </Button>
        <Button size="icon" aria-label="Primary icon">
          <svg aria-hidden />
        </Button>
      </>,
    );

    expect(screen.getByRole("button", { name: "Ghost icon" })).toHaveClass(
      "text-muted-foreground",
      "hover:text-foreground",
    );
    expect(screen.getByRole("button", { name: "Primary icon" })).toHaveClass(
      "text-primary-foreground",
    );
    expect(screen.getByRole("button", { name: "Primary icon" })).not.toHaveClass(
      "text-muted-foreground",
    );
  });
});

describe("Medium content", () => {
  // TRIUNE-FULL-AUDIT-19ebe2481daca9
  it.skip("keeps icon order, count interpolation and the hidden loading width", () => {
    const children = (
      <>
        <svg aria-hidden />
        Delete <>{2} sessions</>
        <svg aria-hidden />
      </>
    );
    const view = render(<Button>{children}</Button>);
    const button = screen.getByRole("button", { name: "Delete 2 sessions" });
    const ink = screen.getByText("Delete 2 sessions");
    expect(ink).toHaveClass("button-label-ink");
    expect(ink.parentElement?.previousElementSibling?.tagName).toBe("svg");
    expect(ink.parentElement?.nextElementSibling?.tagName).toBe("svg");
    view.rerender(<Button loading>{children}</Button>);
    expect(screen.getByText("Delete 2 sessions").closest(".contents")).toHaveClass("invisible");
    expect(button).toHaveAccessibleName("Delete 2 sessions");
  });

  // TRIUNE-FULL-AUDIT-702ad1dccdb0c8
  it.skip("keeps truncated labels and caller-owned content in their original flex slots", () => {
    function CustomIcon() {
      return <svg data-icon-size="custom" role="presentation" />;
    }
    render(
      <Button>
        <CustomIcon />
        <span title="Repository" className="truncate">
          Repository
        </span>
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Repository" });
    expect(button.firstElementChild).toHaveAttribute("data-icon-size", "custom");
    expect(screen.getByTitle("Repository").parentElement).toBe(button);
    expect(screen.getByText("Repository")).toHaveClass("button-label-ink");
  });

  // TRIUNE-FULL-AUDIT-0729d7af0568a3
  it.skip("forwards the actual anchor ref and modified clicks through Slot", () => {
    const click = vi.fn((event: React.MouseEvent) => event.preventDefault());
    const ref = createRef<HTMLButtonElement>();
    render(
      <Button asChild ref={ref}>
        <a href="/archive" onClick={click}>
          <svg aria-hidden />
          Archive
        </a>
      </Button>,
    );
    const link = screen.getByRole("link", { name: "Archive" });
    expect(ref.current).toBe(link);
    expect(link).toHaveAttribute("href", "/archive");
    expect(link).not.toHaveAttribute("type");
    fireEvent.click(link, { ctrlKey: true });
    expect(click.mock.calls[0][0].ctrlKey).toBe(true);
    expect(screen.getByText("Archive")).toHaveClass("button-label-ink");
  });
});

describe("menu button feedback", () => {
  // TRIUNE-FULL-AUDIT-3865136b153cf9
  it.skip.each(["pointerup", "pointercancel", "lostpointercapture"])(
    "clears the held trigger on %s outside the button without consuming the event",
    (release) => {
      const down = vi.fn();
      render(
        <Button
          aria-haspopup="menu"
          variant="ghost"
          size="sm"
          data-slot="dropdown-menu-trigger"
          onPointerDownCapture={down}
          aria-expanded
        >
          Compare
        </Button>,
      );
      const button = screen.getByRole("button", { name: "Compare" });
      function pointer(target: HTMLElement, type: string, pointerId: number) {
        const event = Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true }), {
          isPrimary: true,
          pointerId,
        });
        fireEvent(target, event);
        expect(event.defaultPrevented).toBe(false);
      }
      pointer(button, "pointerdown", 4);
      expect(down).toHaveBeenCalledOnce();
      expect(button).toHaveAttribute("data-button-held");
      pointer(document.body, release, 5);
      expect(button).toHaveAttribute("data-button-held");
      pointer(document.body, release, 4);
      expect(button).not.toHaveAttribute("data-button-held");
      expect(button).toHaveAttribute("aria-expanded", "true");
      expect(button).toHaveAttribute("data-slot", "dropdown-menu-trigger");
    },
  );
});

describe("Button radius scale", () => {
  // TRIUNE-FULL-AUDIT-f9cd3211fc7369
  it.skip("maps default, small, and extra-small buttons to 8px, 6px, and 4px tokens", () => {
    render(
      <>
        <Button data-testid="button-md">Medium</Button>
        <Button size="sm" data-testid="button-sm">
          Small
        </Button>
        <Button size="xs" data-testid="button-xs">
          Extra small
        </Button>
        <Button size="icon-xs" aria-label="Compact icon" data-testid="button-icon-xs">
          <svg aria-hidden />
        </Button>
      </>,
    );

    expect(screen.getByTestId("button-md")).toHaveClass("rounded-lg");
    expect(screen.getByTestId("button-sm")).toHaveClass("rounded-[var(--radius-md)]");
    expect(screen.getByTestId("button-xs")).toHaveClass("rounded-[var(--radius-sm)]");
    expect(screen.getByTestId("button-icon-xs")).toHaveClass("rounded-[var(--radius-md)]");
  });
});

describe("Button loading state", () => {
  // TRIUNE-FULL-AUDIT-097dcecb8fc4a4
  it.skip("keeps the rendered accessible name of an opaque custom label while busy", () => {
    function ActionLabel() {
      return <strong>Save draft</strong>;
    }
    render(
      <Button loading>
        <ActionLabel />
      </Button>,
    );
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-d4ba9fe045f0e8
  it.skip("keeps the label in the DOM so the button width doesn't collapse or grow", () => {
    // The label must stay rendered (just hidden) — replacing it with the
    // spinner would shrink the button to the spinner's width and shift
    // neighbouring buttons, which is exactly the bug this prop fixes.
    render(<Button loading>Update goal</Button>);
    expect(screen.getByRole("button", { name: "Update goal" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByText("Update goal")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Update goal" }).querySelector("svg"),
    ).toHaveAttribute("aria-hidden", "true");
  });

  // TRIUNE-FULL-AUDIT-6ca714cb1044e6
  it.skip("disables the button and marks it busy while loading", () => {
    render(<Button loading>Save</Button>);
    const button = screen.getByRole("button");
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
  });

  // TRIUNE-FULL-AUDIT-47dcaf6deb694c
  it.skip("does not render a spinner when not loading", () => {
    render(<Button>Save</Button>);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("button")).not.toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-d2ed3d5b1bec8c
  it.skip("respects an explicit disabled prop independent of loading", () => {
    render(
      <Button disabled loading={false}>
        Save
      </Button>,
    );
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-f354f7528e373b
  it.skip("does not inject a spinner overlay when asChild is set", () => {
    // asChild renders the child as the element via Radix Slot, which requires
    // a single child; injecting an overlay would break that contract.
    render(
      <Button asChild loading>
        <a href="/x">Link</a>
      </Button>,
    );
    expect(screen.getByRole("link")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});

describe("Button analytics (componentId)", () => {
  // TRIUNE-FULL-AUDIT-dadfe7a94c296a
  it.skip("reports a click to the host sink and still calls the caller's onClick", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });
    const onClick = vi.fn();
    render(
      <Button componentId="composer.send" onClick={onClick}>
        Send
      </Button>,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(analytics).toHaveBeenCalledExactlyOnceWith({
      type: "click",
      componentId: "composer.send",
      componentKind: "button",
    });
    expect(onClick).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-9c16bba4710fcc
  it.skip("emits nothing when componentId is absent", () => {
    const analytics = vi.fn();
    setOmnigentHostConfig({ analytics });
    render(<Button>Send</Button>);
    fireEvent.click(screen.getByRole("button"));
    expect(analytics).not.toHaveBeenCalled();
  });
});
