// Modified for Triune.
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
  openChoices("Git");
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
  it("exposes the active Finder comparison before choosing a different mode", async () => {
    const { changed } = setup(
      { compact: true },
      { ...DEFAULT_DIFF_COMPARISON, source: "range", base: "release", target: "main" },
    );
    const trigger = screen.getByRole("button", { name: "Diff comparison" });
    expect(trigger).toHaveAccessibleDescription(/release → main/);
    const menu = await openMenu();
    expect(menu).toHaveTextContent("release → main");
    openChoices("Git");
    fireEvent.click(row("Compare two commits"));
    const dialog = await screen.findByRole("dialog", { name: "Compare two commits" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Base commit" }), {
      target: { value: "staging" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Compare" }));
    expect(await openMenu()).toHaveTextContent("staging → main");
    expect(row("Git")).not.toHaveTextContent("staging → main");
    expect(row("Git")).toHaveAccessibleDescription(/Uncommitted/);
    fireEvent.click(row("Git"));
    expect(changed).toHaveBeenLastCalledWith(DEFAULT_DIFF_COMPARISON);
    expect(await openMenu()).not.toHaveTextContent("staging → main");
    fireEvent.click(row("Chat"));
    expect(changed).toHaveBeenLastCalledWith({ ...DEFAULT_DIFF_COMPARISON, source: "agent" });
    expect(trigger).toHaveAccessibleDescription(/last 20 turns/i);
    expect(await openMenu()).not.toHaveTextContent("release → main");
  });

  it("navigates through two groups without applying a selection", async () => {
    const { changed } = setup();
    await openMenu();
    expect(screen.getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"))).toEqual([
      "Git",
      "Chat",
    ]);
    openChoices("Git");
    expect(row("Uncommitted")).not.toHaveTextContent("Default");
    expect(row("Uncommitted")).toHaveTextContent("Selected");
    expect(changed).not.toHaveBeenCalled();
  });

  it("keeps uncommitted changes available outside a repository and gates chat without a session", async () => {
    setup({ repositoryRoot: false, sessionId: undefined });
    await openMenu();
    expect(row("Chat")).toHaveAttribute("aria-disabled", "true");
    openChoices("Git");
    expect(row("Uncommitted")).not.toHaveAttribute("aria-disabled", "true");
    for (const label of ["Since", "Single commit", "Compare two commits"]) {
      expect(row(label)).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(row(label));
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    expect(screen.queryByText(REPOSITORY_COMPARISON_HINT)).toBeNull();
  });

  it("opens Chat on touch and keeps captured IDs in the newest-first server order", async () => {
    viewport.mobile = true;
    const turns = [
      {
        id: "newest",
        label: "codex_newest",
        initiating_message: { item_id: "newest", excerpt: "Latest edit" },
        finished: true,
      },
      {
        id: "older",
        label: "codex_older",
        initiating_message: { item_id: "older", excerpt: "Earlier edit" },
        finished: true,
      },
    ];
    const { changed } = setup({ turnResult: { turns } });
    await openMenu();
    fireEvent.click(row("Choose chat options"));
    expect(screen.getAllByRole("menuitem").map((el) => el.textContent?.trim())).toEqual([
      "Back",
      "Last 20 turns",
      "Last turnLatest edit",
      "Latest edit",
      "Earlier edit",
    ]);
    fireEvent.click(row("Earlier edit"));
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      ...DEFAULT_DIFF_COMPARISON,
      source: "last-turn",
      turnId: "older",
    });
  });

  it.each([false, true])(
    "applies each primary default once from an explicit selection (touch %s)",
    async (mobile) => {
      viewport.mobile = mobile;
      const { changed } = setup(
        {},
        { ...DEFAULT_DIFF_COMPARISON, source: "last-turn", turnId: "response-alias" },
      );
      await openMenu();
      fireEvent.click(row("Chat"));
      expect(changed).toHaveBeenCalledExactlyOnceWith({
        ...DEFAULT_DIFF_COMPARISON,
        source: "agent",
      });
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      await openMenu();
      fireEvent.click(row("Git"));
      expect(changed.mock.calls.map(([value]) => value.source)).toEqual(["agent", "git"]);
    },
  );

  it("uses the verified prompt alias for the check and trigger without presenting capture IDs", async () => {
    const turns = [
      {
        id: "human-second",
        label: "agent_turn_id=internal-second",
        finished: true,
        initiating_message: { item_id: "human-second", excerpt: "Review the final paragraph" },
      },
      {
        id: "human-first",
        label: "agent_turn_id=internal-first",
        finished: true,
        initiating_message: { item_id: "human-first", excerpt: "Revise the opening line" },
      },
    ];
    const { changed } = setup(
      {
        compact: true,
        turnResult: { turns, turn_id: "human-first", requested_turn_id: "response-alias" },
      },
      { ...DEFAULT_DIFF_COMPARISON, source: "last-turn", turnId: "response-alias" },
    );
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent(
      "Revise the opening line",
    );
    expect(await openMenu()).toHaveTextContent("Revise the opening line");
    expect(row("Chat")).not.toHaveTextContent("Revise the opening line");
    expect(row("Chat")).toHaveAccessibleDescription(/last 20 turns/);
    openChoices("Chat");
    expect(row("Revise the opening line")).toHaveTextContent("Selected");
    expect(screen.queryByText(/agent_turn_id|response-alias/)).toBeNull();
    fireEvent.click(row("Review the final paragraph"));
    expect(changed.mock.calls[0][0].turnId).toBe("human-second");
    expect(await openMenu()).toHaveTextContent("Review the final paragraph");
    expect(row("Chat")).not.toHaveTextContent("Review the final paragraph");
  });

  it("uses human-readable fallback labels for missing or attachment-only prompts", async () => {
    const turns = [
      { id: "missing", label: "codex_internal-missing", finished: true },
      {
        id: "attachment",
        label: "codex_internal-attachment",
        finished: true,
        initiating_message: { item_id: "attachment", excerpt: " " },
      },
    ];
    setup(
      { turnResult: { turns } },
      { ...DEFAULT_DIFF_COMPARISON, source: "last-turn", turnId: "missing" },
    );
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent(
      "Prompt unavailable",
    );
    await openMenu();
    openChoices("Chat");
    expect(row("Prompt unavailable")).toHaveTextContent("Selected");
    expect(row("Attachment-only prompt")).toBeVisible();
    expect(screen.queryByTitle(/codex_internal/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-4e96f52d4fa596
  it("compares two selected commits and uses the same row format in both fields", async () => {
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
      "Latest commit · Fix parser",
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
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent(
      "Compare two commits",
    );
  });

  // TRIUNE-FULL-AUDIT-1bfd1b44244f3f
  it("keeps a comparison draft local and discards it when the repository changes", async () => {
    const { changed, update } = setup();
    const dialog = await openCompare();
    await chooseCommit("Target commit", "Add fixtures");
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

  it("keeps a saved range base when switching between Latest and the current commit's SHA", async () => {
    const { changed } = setup({}, { source: "range", base: commits[2].id, target: "HEAD" });
    const latest = await openCompare();
    expect(within(latest).getByRole("combobox", { name: "Base commit" })).toHaveTextContent(
      "Initial import",
    );
    expect(within(latest).getByRole("combobox", { name: "Target commit" })).toHaveTextContent(
      "Latest commit",
    );
    await chooseCommit("Target commit", "Fix parser");
    fireEvent.click(within(latest).getByRole("button", { name: "Compare" }));
    expect(changed).toHaveBeenLastCalledWith({
      source: "range",
      base: commits[2].id,
      target: commits[0].id,
    });
    expect(screen.getByText("Initial import → Fix parser")).toBeVisible();

    const pinned = await openCompare();
    await chooseCommit("Target commit", "Latest commit");
    fireEvent.click(within(pinned).getByRole("button", { name: "Compare" }));
    expect(changed).toHaveBeenLastCalledWith({
      source: "range",
      base: commits[2].id,
      target: "HEAD",
    });
    expect(screen.getByText("Initial import → Latest commit")).toBeVisible();
  });

  it("uses HEAD and its parent for Latest single commit", async () => {
    const { changed } = setup();
    await openMenu();
    openChoices("Git");
    fireEvent.click(row("Single commit"));
    const dialog = await screen.findByRole("dialog", { name: "Single commit" });
    expect(within(dialog).getByRole("combobox", { name: "Commit revision" })).toHaveTextContent(
      "Latest commit",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Compare" }));
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      source: "commit",
      base: "HEAD^",
      target: "HEAD",
    });
    expect(screen.getByText("Parent of latest commit → Latest commit")).toBeVisible();
  });

  it.each([
    ["Single commit", { source: "commit", base: `${commits[0].id}^`, target: commits[0].id }],
    ["Since", { source: "since", base: commits[0].id, target: "WORKTREE" }],
  ] as const)(
    "pins the current commit when its concrete row is chosen in %s",
    async (title, expected) => {
      const { changed } = setup();
      await openMenu();
      openChoices("Git");
      fireEvent.click(row(title));
      const dialog = await screen.findByRole("dialog", { name: title });
      await chooseCommit("Commit revision", "Fix parser");
      fireEvent.click(within(dialog).getByRole("button", { name: "Compare" }));
      expect(changed).toHaveBeenCalledExactlyOnceWith(expected);
    },
  );

  it("labels active Latest from the comparison result even if the picker sees a newer HEAD", async () => {
    const { update } = setup(
      { targetCommit: commits[1] },
      { source: "range", base: commits[2].id, target: "HEAD" },
    );
    const dialog = await openCompare();
    expect(within(dialog).getByRole("combobox", { name: "Target commit" })).toHaveTextContent(
      "Latest commit · Fix parser",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Initial import → Latest commit · Add fixtures")).toBeVisible();
    update({ targetCommit: commits[0] });
    expect(screen.getByText("Initial import → Latest commit · Fix parser")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-c8491fcb0ed077
  it("accepts a single commit or a range when recent history is empty", async () => {
    vi.mocked(identity.authenticatedFetch).mockImplementation(async () =>
      Response.json({ object: "list", data: [] }),
    );
    const { changed } = setup();
    await openMenu();
    openChoices("Git");
    fireEvent.click(row("Single commit"));
    const single = await screen.findByRole("dialog", { name: "Single commit" });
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
    openChoices("Git");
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
  it("represents a saved single-commit comparison on the trigger", () => {
    setup({}, { source: "commit", base: "a1b2c3^", target: "a1b2c3" });
    expect(screen.getByRole("button", { name: "Diff comparison" })).toHaveTextContent(
      "Single commit",
    );
    expect(screen.getByText("a1b2c3^ → a1b2c3")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-a6c53e49c1aa68
  it.each([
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
      action: "Single commit",
      fields: [["Commit revision", "older-target"]],
    },
    {
      source: "since",
      base: "older-base",
      target: "WORKTREE",
      action: "Since",
      fields: [["Commit revision", "older-base"]],
    },
  ] as const)(
    "keeps both saved $source endpoints outside recent history",
    async ({ source, base, target, action, fields }) => {
      const { changed } = setup({}, { source, base, target });
      await openMenu();
      openChoices("Git");
      fireEvent.click(row(action));
      const dialog = await screen.findByRole("dialog", { name: action });
      for (const [label, expected] of fields)
        expect(within(dialog).getByRole("textbox", { name: label })).toHaveValue(expected);
      fireEvent.click(within(dialog).getByRole("button", { name: "Compare" }));
      expect(changed).toHaveBeenCalledExactlyOnceWith({ source, base, target });
    },
  );

  // TRIUNE-FULL-AUDIT-52711ef99b139f
  it("switches a recent revision field to free-form entry and focuses the input", async () => {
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
      target: "HEAD",
    });
  });
});
