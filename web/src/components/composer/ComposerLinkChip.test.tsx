import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { inlineComposerLinks } from "@/lib/composerLinks";
import { ComposerLinkChip } from "./ComposerLinkChip";

afterEach(cleanup);

it("keeps the authored label and removes the link without opening it or submitting", () => {
  const [link] = inlineComposerLinks(
    "[Review changes](https://github.com/org/repo/pull/42?tab=files#diff)",
  );
  const remove = vi.fn();
  const submit = vi.fn((event) => event.preventDefault());
  const { container } = render(
    <form onSubmit={submit}>
      <ComposerLinkChip link={link} onRemove={remove} />
    </form>,
  );

  expect(screen.getByText("Review changes")).toBeInTheDocument();
  expect(container.querySelector(".lucide-git-pull-request")).toBeInTheDocument();
  expect(within(container).queryByRole("link")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Remove link github.com" }));
  expect(remove).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
});

it("shows the complete host beside the remove control for a long raw link", () => {
  const [link] = inlineComposerLinks("https://docs.google.com/document/d/long-document-id/edit");
  render(<ComposerLinkChip link={link} onRemove={vi.fn()} />);

  expect(screen.getByText("docs.google.com")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Remove link docs.google.com" })).toBeInTheDocument();
});
