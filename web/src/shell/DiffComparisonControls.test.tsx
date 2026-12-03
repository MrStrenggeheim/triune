import { useState, type ComponentProps } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentTurnChoices } from "@/hooks/useWorkspaceComparisons";
import * as identity from "@/lib/identity";
import {
  DEFAULT_DIFF_COMPARISON,
  DiffComparisonControls,
  REPOSITORY_COMPARISON_HINT,
  type DiffComparison,
} from "./DiffComparisonControls";

const { viewport } = vi.hoisted(() => ({ viewport: { mobile: false } }));
vi.mock("@/hooks/useIsMobileViewport", () => ({
  useIsMobileViewport: () => viewport.mobile,
}));
vi.mock("@/hooks/useWorkspaceComparisons", () => ({
  useAgentTurnChoices: vi.fn(),
}));
vi.mock("@/lib/identity", async (importOriginal) => ({
  ...(await importOriginal<typeof identity>()),
  authenticatedFetch: vi.fn(),
}));

const commits = [
  { id: "0123456789abcdef0123456789abcdef01234567", subject: "Fix parser", timestamp: 1764684000 },
  {
    id: "89abcdef0123456789abcdef0123456789abcdef",
    subject: "Add fixtures",
    timestamp: 1764597600,
  },
  {
    id: "aaaabbbbccccddddeeeeffff0000111122223333",
    subject: "Initial import",
    timestamp: 1764511200,
  },
];

beforeEach(() => {
  viewport.mobile = false;
  vi.mocked(useAgentTurnChoices)
    .mockReset()
    .mockReturnValue({
      data: undefined,
      isLoading: false,
    } as ReturnType<typeof useAgentTurnChoices>);
  vi.mocked(identity.authenticatedFetch)
    .mockReset()
    .mockImplementation(async () => Response.json({ object: "list", data: commits }));
});
afterEach(cleanup);

function setup(
  options: Partial<ComponentProps<typeof DiffComparisonControls>> = {},
  initial: DiffComparison = DEFAULT_DIFF_COMPARISON,
) {
  const changed = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  function Harness(props: typeof options) {
    const [value, setValue] = useState(initial);
    return (
      <QueryClientProvider client={client}>
        <DiffComparisonControls
          repositoryRoot
          sessionId="session-1"
          {...props}
          value={value}
          onChange={(next) => {
            changed(next);
            setValue(next);
          }}
        />
      </QueryClientProvider>
    );
  }
  const view = render(<Harness {...options} />);
  return {
    changed,
    update: (next: typeof options) => view.rerender(<Harness {...options} {...next} />),
  };
}

async function openMenu() {
  await userEvent.click(screen.getByRole("button", { name: "Diff comparison" }));
  return screen.findByRole("menu");
}

function row(label: string) {
  return screen.getByRole("menuitem", { name: new RegExp(`^${label}`) });
}

function openChoices(label: string) {
  const item = row(label);
  act(() => item.focus());
  fireEvent.keyDown(item, { key: "ArrowRight" });
}

async function openCompare() {
  await openMenu();
  openChoices("Since");
  await screen.findByText("Latest: Fix parser");
  const action = row("Compare two commits");
  expect(within(action.closest('[role="menu"]')!).getAllByRole("menuitem").at(-1)).toBe(action);
  fireEvent.click(action);
  return screen.findByRole("dialog", { name: "Compare two commits" });
}

async function chooseCommit(field: string, subject: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: field }), { key: "ArrowDown" });
  const option = await screen.findByRole("option", { name: new RegExp(`^${subject}`) });
  fireEvent.click(option);
  return option;
}

describe("DiffComparisonControls", () => {
  // TRIUNE-FULL-AUDIT-4c71b2505452de
  it.skip("offers four modes and applies the last turn and previous commit defaults directly", async () => {
    const { changed } = setup();
    expect(screen.getByText("HEAD → current files")).toBeInTheDocument();
    await openMenu();
    expect(screen.getAllByRole("menuitem")).toHaveLength(4);
    expect(row("Git")).toHaveTextContent("Uncommitted repositories changes");
    expect(row("Chat")).toHaveTextContent("Captured edits in this chat");

    fireEvent.click(row("Turn"));
    expect(changed).toHaveBeenLastCalledWith({
      ...DEFAULT_DIFF_COMPARISON,
      source: "last-turn",
      turnId: undefined,
    });
    expect(useAgentTurnChoices).not.toHaveBeenCalled();
    expect(identity.authenticatedFetch).not.toHaveBeenCalled();

    await openMenu();
    const since = row("Since");
    act(() => since.focus());
    fireEvent.keyDown(since, { key: "Enter" });
    await waitFor(() =>
      expect(changed).toHaveBeenLastCalledWith({
        source: "since",
        base: commits[1].id,
        target: "WORKTREE",
      }),
    );
    await openMenu();
    fireEvent.click(row("Chat"));
    expect(changed).toHaveBeenLastCalledWith({
      source: "agent",
      base: commits[1].id,
      target: "WORKTREE",
      turnId: undefined,
    });
    await openMenu();
    fireEvent.click(row("Git"));
    expect(changed).toHaveBeenLastCalledWith(DEFAULT_DIFF_COMPARISON);
  });

  // TRIUNE-FULL-AUDIT-9df0a63f6acda3
  it.skip("explains the repository requirement alongside the disabled Since row", async () => {
    const { changed } = setup({ repositoryRoot: false });
    await openMenu();
    expect(row("Since")).toHaveAttribute("aria-disabled", "true");
    expect(row("Since")).toHaveAccessibleDescription(REPOSITORY_COMPARISON_HINT);
    expect(within(row("Since")).getByText(REPOSITORY_COMPARISON_HINT)).toBeVisible();
    fireEvent.click(row("Since"));
    openChoices("Since");
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(changed).not.toHaveBeenCalled();
    expect(identity.authenticatedFetch).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-129da0e4928de0
  it.skip("shows scoped initiating excerpts and applies the exact captured turn ID", async () => {
    vi.mocked(useAgentTurnChoices).mockReturnValue({
      data: {
        turns: [
          {
            id: "capture-1",
            label: "Captured tool turn capture-1",
            finished: false,
            initiating_message: { item_id: "initial", excerpt: "Update the parser" },
          },
          { id: "legacy", label: "Captured tool turn legacy", finished: true },
        ],
      },
      isLoading: false,
    } as ReturnType<typeof useAgentTurnChoices>);
    const { changed } = setup({ repositoryRoot: false, scopePath: "nested/repo" });
    await openMenu();
    openChoices("Turn");
    expect(useAgentTurnChoices).toHaveBeenLastCalledWith("session-1", "nested/repo", true);
    expect(row("Last completed turn")).toBeVisible();
    const captured = row("Update the parser");
    expect(captured).toHaveTextContent("In progress");
    expect(row("Captured tool turn legacy")).toBeVisible();
    expect(changed).not.toHaveBeenCalled();
    fireEvent.click(captured);
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      ...DEFAULT_DIFF_COMPARISON,
      source: "last-turn",
      turnId: "capture-1",
    });
  });

  // TRIUNE-FULL-AUDIT-ef2496ba4f9229
  it.skip("loads workspace commits on hover and selects using the full SHA", async () => {
    const { changed } = setup({ workspaceId: "workspace-1", scopePath: "nested & repo" });
    await openMenu();
    const pointerMove = new MouseEvent("pointermove", { bubbles: true });
    Object.defineProperty(pointerMove, "pointerType", { value: "mouse" });
    fireEvent(row("Since"), pointerMove);
    const latest = (await screen.findByText("Latest: Fix parser")).closest('[role="menuitem"]')!;
    expect(latest).toHaveTextContent("0123456");
    expect(latest.querySelector("time")).toHaveAttribute(
      "datetime",
      new Date(commits[0].timestamp * 1000).toISOString(),
    );
    expect(screen.getAllByRole("menu")).toHaveLength(2);
    expect(identity.authenticatedFetch).toHaveBeenCalledExactlyOnceWith(
      "/v1/workbench-workspaces/workspace-1/resources/environments/default/git?operation=commits&path=nested+%26+repo",
      { signal: expect.any(AbortSignal) },
    );
    fireEvent.click(row("Add fixtures"));
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      source: "since",
      base: commits[1].id,
      target: "WORKTREE",
    });
    expect(screen.getByText("Add fixtures → current files")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-43b5960d84cfb1
  it.skip("uses a single panel on mobile and distinguishes the row body from its chevron", async () => {
    viewport.mobile = true;
    const { changed } = setup();
    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Choose since options" }));
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(row("Back")).toHaveFocus();
    expect(await screen.findByText("Latest: Fix parser")).toBeVisible();
    expect(changed).not.toHaveBeenCalled();
    fireEvent.click(row("Back"));
    expect(row("Since")).toHaveFocus();
    fireEvent.click(row("Since"));
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      source: "since",
      base: commits[1].id,
      target: "WORKTREE",
    });
  });

  // TRIUNE-FULL-AUDIT-4e96f52d4fa596
  it.skip("compares two selected commits and uses the same row format in both fields", async () => {
    const { changed } = setup({ gitSessionId: "git-session", scopePath: "/repo" });
    const dialog = await openCompare();
    expect(identity.authenticatedFetch).toHaveBeenCalledExactlyOnceWith(
      "/v1/sessions/git-session/resources/environments/default/git?operation=commits&path=%2Frepo",
      { signal: expect.any(AbortSignal) },
    );
    expect(within(dialog).getByRole("combobox", { name: "Base commit" })).toHaveTextContent(
      "Add fixtures",
    );
    expect(within(dialog).getByRole("combobox", { name: "Target commit" })).toHaveTextContent(
      "Latest: Fix parser",
    );
    expect(await chooseCommit("Base commit", "Initial import")).toHaveTextContent("aaaabbb");
    expect(await chooseCommit("Target commit", "Add fixtures")).toHaveTextContent("89abcde");
    expect(changed).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Compare" }));
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      source: "range",
      base: commits[2].id,
      target: commits[1].id,
    });
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent("Since");
  });

  // TRIUNE-FULL-AUDIT-1bfd1b44244f3f
  it.skip("keeps a comparison draft local and discards it when the repository changes", async () => {
    const { changed, update } = setup();
    const dialog = await openCompare();
    await chooseCommit("Base commit", "Latest: Fix parser");
    expect(within(dialog).getByRole("button", { name: "Compare" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(changed).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveFocus(),
    );
    const reopened = await openCompare();
    expect(within(reopened).getByRole("combobox", { name: "Base commit" })).toHaveTextContent(
      "Add fixtures",
    );
    update({ scopePath: "other-repo" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(changed).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-c8491fcb0ed077
  it.skip("accepts a single commit or a range when recent history is empty", async () => {
    vi.mocked(identity.authenticatedFetch).mockImplementation(async () =>
      Response.json({ object: "list", data: [] }),
    );
    const { changed } = setup();
    await openMenu();
    openChoices("Since");
    expect(await screen.findByText("No commits yet.")).toBeVisible();
    fireEvent.click(row("Compare single commit"));
    const single = await screen.findByRole("dialog", { name: "Compare single commit" });
    expect(within(single).getByRole("button", { name: "Compare" })).toBeDisabled();
    fireEvent.change(within(single).getByRole("textbox", { name: "Commit revision" }), {
      target: { value: " release/v1~2 " },
    });
    fireEvent.click(within(single).getByRole("button", { name: "Compare" }));
    expect(changed).toHaveBeenLastCalledWith({
      source: "commit",
      base: "release/v1~2^",
      target: "release/v1~2",
    });

    await openMenu();
    openChoices("Since");
    fireEvent.click(await screen.findByRole("menuitem", { name: /Compare two commits/ }));
    const range = await screen.findByRole("dialog", { name: "Compare two commits" });
    fireEvent.change(within(range).getByRole("textbox", { name: "Base commit" }), {
      target: { value: "release/v1~2" },
    });
    fireEvent.change(within(range).getByRole("textbox", { name: "Target commit" }), {
      target: { value: "refs/tags/v2" },
    });
    fireEvent.click(within(range).getByRole("button", { name: "Compare" }));
    expect(changed).toHaveBeenLastCalledWith({
      source: "range",
      base: "release/v1~2",
      target: "refs/tags/v2",
    });
  });

  // TRIUNE-FULL-AUDIT-3ac27c6ee472ba
  it.skip("represents a saved single-commit comparison under Since", () => {
    setup({}, { source: "commit", base: "a1b2c3^", target: "a1b2c3" });
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent("Since");
    expect(screen.getByText("a1b2c3^ → a1b2c3")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-a6c53e49c1aa68
  it.skip.each([
    {
      source: "range",
      base: "older-base",
      target: "older-target",
      action: "Compare two commits",
      fields: [
        ["Base commit", "older-base"],
        ["Target commit", "older-target"],
      ],
    },
    {
      source: "commit",
      base: "older-target^2",
      target: "older-target",
      action: "Compare single commit",
      fields: [["Commit revision", "older-target"]],
    },
    {
      source: "since",
      base: "older-base",
      target: "WORKTREE",
      action: "Enter revision for Since",
      fields: [["Commit revision", "older-base"]],
    },
  ] as const)(
    "keeps both saved $source endpoints outside recent history",
    async ({ source, base, target, action, fields }) => {
      const { changed } = setup({}, { source, base, target });
      await openMenu();
      openChoices("Since");
      await screen.findByText("Latest: Fix parser");
      fireEvent.click(row(action));
      const dialog = await screen.findByRole("dialog", { name: action });
      for (const [label, expected] of fields)
        expect(within(dialog).getByRole("textbox", { name: label })).toHaveValue(expected);
      fireEvent.click(within(dialog).getByRole("button", { name: "Compare" }));
      expect(changed).toHaveBeenCalledExactlyOnceWith({ source, base, target });
    },
  );

  // TRIUNE-FULL-AUDIT-52711ef99b139f
  it.skip("switches a recent revision field to free-form entry and focuses the input", async () => {
    const { changed } = setup();
    const dialog = await openCompare();
    fireEvent.click(within(dialog).getByRole("button", { name: "Enter a ref for base commit" }));
    const input = within(dialog).getByRole("textbox", { name: "Base commit" });
    expect(input).toHaveFocus();
    expect(input).toHaveValue(commits[1].id);
    fireEvent.change(input, { target: { value: "refs/heads/topic~2" } });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Choose a recent commit for base commit" }),
    );
    const picker = within(dialog).getByRole("combobox", { name: "Base commit" });
    expect(picker).toHaveFocus();
    expect(picker).toHaveTextContent("refs/heads/topic~2");
    fireEvent.click(within(dialog).getByRole("button", { name: "Compare" }));
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      source: "range",
      base: "refs/heads/topic~2",
      target: commits[0].id,
    });
  });
});
