// Modified for Triune.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { copyTextMock } = vi.hoisted(() => ({ copyTextMock: vi.fn(() => Promise.resolve()) }));
vi.mock("@/lib/clipboard", () => ({ copyText: copyTextMock }));
import { TooltipProvider } from "@/components/ui/tooltip";
import { RunnerOfflineError } from "@/hooks/useWorkspaceChangedFiles";
import { ROW_STATUS_SLOT_CLASS } from "./fileStatusUtils";
import { FlatFileList } from "./FlatFileList";
import { FileViewerContext } from "./FileViewerContext";

afterEach(cleanup);
beforeEach(() => copyTextMock.mockClear());

/** Render FlatFileList with sensible defaults, overriding only what a test needs. */
function renderList(
  props: Partial<Parameters<typeof FlatFileList>[0]> = {},
  activeFilePath?: string,
) {
  const viewerContext =
    activeFilePath === undefined
      ? null
      : {
          activeFilePath,
          workspaceRoot: "/work",
          workspaceHome: null,
          conversationId: "conv_abc",
          openFile: vi.fn(),
          openGithubTab: vi.fn(),
          isChangedPath: () => false,
        };
  return render(
    <TooltipProvider>
      {/* eslint-disable-next-line react/jsx-no-constructed-context-values -- Each fixture mounts once with a fixed context. */}
      <FileViewerContext.Provider value={viewerContext}>
        <FlatFileList
          files={undefined}
          isLoading={false}
          isError={false}
          error={null}
          onFileSelect={vi.fn()}
          showHidden={false}
          onShowHidden={vi.fn()}
          searchQuery=""
          sort="alpha"
          conversationId="conv_abc"
          {...props}
        />
      </FileViewerContext.Provider>
    </TooltipProvider>,
  );
}

describe("FlatFileList runner-offline state", () => {
  it("shows the reconnect hint when the runner went offline (session failed)", () => {
    // RunnerOfflineError = the changes fetch's 503. With runnerWentOffline
    // (session status "failed", e.g. host restarted) the panel shows the
    // reconnect hint, NOT the generic "Failed to load" branch.
    renderList({ isError: true, error: new RunnerOfflineError(), runnerWentOffline: true });

    expect(screen.getByText(/agent is asleep/i)).toBeInTheDocument();
    expect(screen.getByText(/send a message in the chat to reconnect/i)).toBeInTheDocument();
    // The raw error text must NOT appear for this recoverable state.
    expect(screen.queryByText(/failed to load/i)).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-a93e4e983e3274
  it.skip("shows the empty state (not the asleep hint) for a new session that hasn't started", () => {
    // A brand-new session also 503s while its runner connects, but it never
    // went "failed" — runnerWentOffline is false, so it must read as the
    // normal empty state, not alarm the user that the agent is asleep.
    renderList({ isError: true, error: new RunnerOfflineError(), runnerWentOffline: false });

    expect(screen.getByText(/no workspace changes yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/agent is asleep/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/failed to load/i)).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-2f45042374ac56
  it.skip("still shows the raw error for a non-runner-offline failure", () => {
    // Generic errors keep the diagnostic "Failed to load: …" text so real
    // failures aren't masked by the reconnect hint.
    renderList({ isError: true, error: new Error("500 Internal Server Error") });

    expect(screen.getByText(/failed to load: 500 internal server error/i)).toBeInTheDocument();
    expect(screen.queryByText(/agent is asleep/i)).not.toBeInTheDocument();
  });
});

// TRIUNE-FULL-AUDIT-1494b59c4583a2
it.skip("groups changes by neutral directory paths while keeping root files, repositories and diff actions", () => {
  const row = (path: string, modified_at: number, status: "modified" | "deleted" = "modified") => ({
    path,
    name: path.split("/").at(-1)!,
    status,
    bytes: 42,
    modified_at,
    lines_added: null,
    lines_removed: null,
  });
  const onFileSelect = vi.fn();
  renderList({
    groupDirectories: true,
    sort: "recent",
    repositories: ["/repo", "/repo/other"],
    workspaceRoot: "/repo",
    onFileSelect,
    files: [
      row("README.md", 3),
      row("src/old.ts", 1, "deleted"),
      row("src/latest.ts", 2),
      row("other/docs/release.md", 4),
    ],
  });
  const root = within(screen.getByRole("group", { name: "/repo" }));
  const other = within(screen.getByRole("group", { name: "/repo/other" }));
  expect(root.getByText("README.md")).toBeVisible();
  expect(other.getByRole("button", { name: "other/docs/" })).toBeVisible();
  const src = root.getByRole("button", { name: "src/" });
  expect(src).toHaveAttribute("aria-expanded", "true");
  expect(root.getByText("latest.ts").compareDocumentPosition(root.getByText("old.ts"))).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  fireEvent.click(root.getByText("old.ts"));
  expect(onFileSelect).toHaveBeenCalledWith("src/old.ts");
  fireEvent.click(src);
  expect(src).toHaveAttribute("aria-expanded", "false");
  expect(root.queryByText("old.ts")).not.toBeInTheDocument();
  expect(root.getByText("README.md")).toBeVisible();
  fireEvent.click(src);
  expect(root.getByText("old.ts")).toBeVisible();
});

describe("FlatFileList status / download alignment", () => {
  // TRIUNE-FULL-AUDIT-593e116e124eb4
  it.skip("shows file size using the same caption treatment as the Files tree", () => {
    renderList({
      files: [
        {
          path: "src/app.ts",
          name: "app.ts",
          status: "modified",
          bytes: 2048,
          modified_at: null,
          lines_added: null,
          lines_removed: null,
        },
      ],
    });

    expect(screen.getByText("2.0 KB")).toHaveClass("text-sm", "text-muted-foreground");
  });

  // TRIUNE-FULL-AUDIT-9bc7cad517bf8d
  it.skip("keeps status and size without a reserved hover-action overlay", () => {
    renderList({
      files: [
        {
          path: "src/app.ts",
          name: "app.ts",
          status: "modified",
          bytes: 2048,
          modified_at: null,
          lines_added: null,
          lines_removed: null,
        },
      ],
    });

    const letter = screen.getByText("M");
    expect(letter.parentElement).toHaveClass(ROW_STATUS_SLOT_CLASS);

    const size = screen.getByText("2.0 KB");
    expect(size).not.toHaveClass("group-hover:invisible");
    expect(size.closest("[data-explorer-action]")).not.toHaveClass("w-[104px]");
    expect(screen.queryByRole("button", { name: /download app/i })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});

describe("FlatFileList line-change counter", () => {
  // TRIUNE-FULL-AUDIT-abb51121f1b505
  it.skip("renders +added and −removed when both counts are present", () => {
    renderList({
      files: [
        {
          path: "src/app.ts",
          name: "app.ts",
          status: "modified",
          bytes: 2048,
          modified_at: null,
          lines_added: 12,
          lines_removed: 3,
        },
      ],
    });

    expect(screen.getByText("+12")).toBeInTheDocument();
    expect(screen.getByText("−3")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-131eff3f9e4735
  it.skip("shows only −removed for a deleted file (added is 0)", () => {
    renderList({
      files: [
        {
          path: "gone.py",
          name: "gone.py",
          status: "deleted",
          bytes: null,
          modified_at: null,
          lines_added: 0,
          lines_removed: 7,
        },
      ],
    });

    expect(screen.getByText("−7")).toBeInTheDocument();
    // +0 still renders (0 is a real, non-null count) but the removed side is
    // the meaningful one for a deletion.
    expect(screen.getByText("+0")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-4755c8f7fd7e2c
  it.skip("omits the counter entirely when both counts are null (binary/untracked/unavailable)", () => {
    renderList({
      files: [
        {
          path: "img.bin",
          name: "img.bin",
          status: "modified",
          bytes: 1024,
          modified_at: null,
          lines_added: null,
          lines_removed: null,
        },
      ],
    });

    expect(screen.queryByText(/^\+/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^−/)).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-731ac872a3f929
  it.skip("omits the counter for a mode-only change (both counts 0)", () => {
    // A chmod-only edit shows in numstat as 0/0; a "+0 −0" badge is noise, so
    // suppress it while still rendering a real deletion's −N.
    renderList({
      files: [
        {
          path: "script.sh",
          name: "script.sh",
          status: "modified",
          bytes: 512,
          modified_at: null,
          lines_added: 0,
          lines_removed: 0,
        },
      ],
    });

    expect(screen.queryByText(/^\+/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^−/)).not.toBeInTheDocument();
  });
});

describe("FlatFileList copy path", () => {
  // TRIUNE-FULL-AUDIT-153c0d80e5455b
  it.skip("keeps the full path without an extra inline copy control", () => {
    // The accessible name carries only the basename (so a screen reader isn't
    // read a whole path per row, and the name can't collide with the folder
    // toggles that legitimately contain directory segments) -- but the
    // CLIPBOARD must get the complete path, which is the whole point.
    renderList({
      files: [
        {
          path: "src/deep/app.ts",
          name: "app.ts",
          status: "modified",
          bytes: 2048,
          modified_at: null,
          lines_added: null,
          lines_removed: null,
        },
      ],
    });

    expect(screen.queryByRole("button", { name: "Copy path: app.ts" })).toBeNull();
    expect(screen.getByText("app.ts")).toBeInTheDocument();
    expect(copyTextMock).not.toHaveBeenCalled();
  });
});

// TRIUNE-FULL-AUDIT-22941d47f8081a
it.skip("marks the active comparison file, including a deletion, without selecting other paths", () => {
  renderList(
    {
      files: [
        {
          path: "src/gone.ts",
          name: "gone.ts",
          status: "deleted",
          bytes: null,
          modified_at: null,
          lines_added: null,
          lines_removed: null,
        },
      ],
    },
    "/work/src/gone.ts",
  );
  expect(
    screen.getByText("gone.ts").closest("li")?.querySelector("[aria-current=true]"),
  ).toHaveClass("bg-accent");
});

describe("FlatFileList repository grouping", () => {
  const changed = (
    path: string,
    status: "created" | "modified" | "deleted" = "modified",
    repository?: string,
  ) => ({
    path,
    name: path.split("/").at(-1)!,
    status,
    repository,
    bytes: 10,
    modified_at: null,
    lines_added: null,
    lines_removed: null,
  });

  // TRIUNE-FULL-AUDIT-970563088e5865
  it.skip("groups by repository, sorts each group, and opens Git deletions by their original path", () => {
    const onFileSelect = vi.fn();
    renderList({
      repositories: ["/work/second", "/work/first"],
      workspaceRoot: "/work",
      onFileSelect,
      files: [
        changed("second/z.ts", "modified", "/work/second"),
        changed("first/deleted.ts", "deleted", "/work/first"),
        changed("second/a.ts", "created", "/work/second"),
      ],
    });
    expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual([
      "/work/first",
      "/work/second",
    ]);
    const first = within(screen.getByRole("group", { name: "/work/first" }));
    expect(first.getByText("deleted.ts")).toHaveClass("line-through");
    expect(first.queryByRole("checkbox")).toBeNull();
    fireEvent.click(first.getByText("deleted.ts"));
    expect(onFileSelect).toHaveBeenCalledWith("first/deleted.ts");
    const second = within(screen.getByRole("group", { name: "/work/second" }));
    expect(
      second.getAllByRole("listitem").map((item) => item.querySelector("button")?.textContent),
    ).toEqual(["a.tssecond", "z.tssecond"]);
  });

  // TRIUNE-FULL-AUDIT-d1bc94ae395df3
  it.skip("applies filename globs to scoped changed paths, including deleted files", () => {
    renderList({
      files: [
        changed("src/main.ts"),
        changed("src/example.test.ts"),
        changed("src/nested/removed.js", "deleted"),
        changed("src/notes.md"),
      ],
      include: "*.{ts,js}, missing/**",
      exclude: "**/*.test.ts",
      filterRoot: "src",
    });
    expect(screen.getByText("main.ts")).toBeVisible();
    expect(screen.getByText("removed.js")).toBeVisible();
    expect(screen.queryByText("example.test.ts")).not.toBeInTheDocument();
    expect(screen.queryByText("notes.md")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-391da4adf908d6
  it.skip("combines case, whole word and regex matching on scoped paths", () => {
    renderList({
      files: ["src/Old.ts", "src/Older.ts", "src/old.ts", "src/réOld.ts", "src/lib/Test.ts"].map(
        (path) => changed(path, "deleted"),
      ),
      filterRoot: "src",
      searchQuery: "^Old|lib/Test",
      caseSensitive: true,
      wholeWord: true,
      regex: true,
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("Old.ts")).toBeVisible();
    expect(screen.getByText("Test.ts")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-d6001353453f6d
  it.skip.each([true, false])("filters annotated ignored paths with useIgnore=%s", (useIgnore) => {
    renderList({
      files: [changed("app.TS"), { ...changed("cache.ts"), git_ignored: true }, changed("dots")],
      searchQuery: ".ts",
      useIgnore,
    });
    expect(screen.getByText("app.TS")).toBeVisible();
    expect(Boolean(screen.queryByText("cache.ts"))).toBe(!useIgnore);
    expect(screen.queryByText("dots")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-840c5a513137d5
  it.skip("reports invalid regex even when the literal query occurs in a filename", () => {
    renderList({ files: [changed("[.ts")], searchQuery: "[", regex: true });
    expect(screen.getByRole("alert")).toHaveTextContent(/invalid regular expression/i);
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-05bbcb9c1b0c77
  it.skip("infers the nearest nested repository for older rows and filters empty groups", () => {
    renderList({
      repositories: ["/work", "/work/nested"],
      workspaceRoot: "/work",
      searchQuery: "nested/",
      files: [changed("root.ts"), changed("nested/live.ts"), changed("nested/.hidden.ts")],
    });
    expect(screen.queryByRole("group", { name: "/work" })).toBeNull();
    expect(
      within(screen.getByRole("group", { name: "/work/nested" })).getByText("live.ts"),
    ).toBeInTheDocument();
    expect(screen.queryByText(".hidden.ts")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-f8b618c0c15c07
  it.skip("keeps the single-repository list flat while retaining cached deletions after a refresh error", () => {
    renderList({
      repositories: ["/work"],
      workspaceRoot: "/work",
      files: [changed("gone.ts", "deleted", "/work")],
      isError: true,
      error: new Error("refresh failed"),
    });
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.getByText("gone.ts")).toBeInTheDocument();
    expect(screen.queryByText(/Failed to load/)).toBeNull();
  });
});
