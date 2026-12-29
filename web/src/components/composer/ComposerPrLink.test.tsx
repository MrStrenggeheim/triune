// Modified for Triune.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ComposerPrLink } from "./ComposerPrLink";
import { COMPOSER_WORKSPACE_COLLAPSED_LABEL_CLASS } from "./ChatComposer";

afterEach(cleanup);

describe("ComposerPrLink", () => {
  // TRIUNE-FULL-AUDIT-c442bd43cafb7e
  it.skip.each(["ready", "loading", "unknown"] as const)(
    "renders nothing when there are no PRs and the lookup is %s",
    (state) => {
      const { container } = render(
        <ComposerPrLink state={state} prCount={0} prNumber={null} onOpen={() => {}} />,
      );
      expect(container).toBeEmptyDOMElement();
    },
  );

  // TRIUNE-FULL-AUDIT-eadf3b9e56c387
  it.skip.each(["ready", "loading", "unknown"] as const)(
    "renders nothing when there is no way to open the tab and the lookup is %s",
    (state) => {
      const { container } = render(
        <ComposerPrLink state={state} prCount={1} prNumber={42} onOpen={null} />,
      );
      expect(container).toBeEmptyDOMElement();
    },
  );

  // TRIUNE-FULL-AUDIT-79f6e6b076178b
  it.skip("shows a single PR number and opens the tab on click", async () => {
    const onOpen = vi.fn();
    render(<ComposerPrLink state="ready" prCount={1} prNumber={42} onOpen={onOpen} />);
    const link = screen.getByRole("button", { name: "#42" });
    expect(link).toHaveTextContent("#42");
    expect(link).toHaveClass("text-sm", "gap-1", "min-w-0");
    expect(link).not.toHaveClass("shrink-0");
    expect(link.querySelector("svg")).toHaveClass("lucide-git-pull-request", "shrink-0");
    expect(screen.getByText("#42")).toHaveClass("truncate");
    expect(screen.getByText("#42")).not.toHaveClass("underline");
    expect(screen.getByText("#42")).toHaveClass("group-hover:underline");
    expect(screen.getByText("#42")).not.toHaveAttribute("title");
    fireEvent.focus(link);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "View this PR in the Pull Requests tab",
    );
    fireEvent.blur(link);
    expect(link).toHaveAccessibleName("#42");
    // A trigger for the bar's collapse, but never hidden by it.
    expect(screen.getByText("#42")).toHaveAttribute("data-workspace-collapse-label");
    expect(screen.getByText("#42")).not.toHaveClass(COMPOSER_WORKSPACE_COLLAPSED_LABEL_CLASS);
    fireEvent.click(link);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-72b7e8afcf733e
  it.skip("marks the PR number with its provider's prefix", () => {
    render(
      <ComposerPrLink
        state="ready"
        prCount={1}
        prNumber={7}
        prNumberPrefix="!"
        onOpen={() => {}}
      />,
    );
    const link = screen.getByTestId("composer-pr-link");
    expect(link).toHaveTextContent("!7");
    expect(link).toHaveAccessibleName("!7");
    expect(screen.getByText("!7")).not.toHaveAttribute("title");
    expect(screen.queryByText("#7")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-1ec4e2331416b2
  it.skip("leaves a count and the missing-number label without a prefix", () => {
    const { rerender } = render(
      <ComposerPrLink
        state="ready"
        prCount={2}
        prNumber={7}
        prNumberPrefix="!"
        onOpen={() => {}}
      />,
    );
    expect(screen.getByTestId("composer-pr-link")).toHaveTextContent(/^2 PRs$/);
    rerender(
      <ComposerPrLink
        state="ready"
        prCount={1}
        prNumber={null}
        prNumberPrefix="!"
        onOpen={() => {}}
      />,
    );
    expect(screen.getByTestId("composer-pr-link")).toHaveTextContent(/^1 PR$/);
  });

  // TRIUNE-FULL-AUDIT-58cedc9474d185
  it.skip("summarizes multiple PRs as a count", async () => {
    render(<ComposerPrLink state="ready" prCount={3} prNumber={42} onOpen={() => {}} />);
    const link = screen.getByTestId("composer-pr-link");
    expect(link).toHaveTextContent("3 PRs");
    expect(link).toHaveClass("text-sm", "gap-1");
    fireEvent.focus(link);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "View these PRs in the Pull Requests tab",
    );
    expect(link).toHaveAccessibleName("3 PRs");
    expect(link.querySelector("[title]")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-5f55db817f01bf
  it.skip("keeps loading and unavailable status for a known PR", () => {
    const { rerender } = render(
      <ComposerPrLink state="loading" prCount={1} prNumber={42} onOpen={() => {}} />,
    );
    expect(screen.getByTestId("composer-pr-loading")).toHaveTextContent("Checking PR…");
    rerender(<ComposerPrLink state="unknown" prCount={1} prNumber={42} onOpen={() => {}} />);
    expect(screen.getByTestId("composer-pr-unknown")).toHaveTextContent("PR unavailable");
    expect(screen.queryByTestId("composer-pr-link")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-093456b2b55edf
  it.skip("falls back to a safe singular label when the association number is missing", () => {
    render(<ComposerPrLink state="ready" prCount={1} prNumber={null} onOpen={() => {}} />);
    expect(screen.getByTestId("composer-pr-link")).toHaveTextContent("1 PR");
    expect(screen.queryByText("#null")).toBeNull();
  });
});
