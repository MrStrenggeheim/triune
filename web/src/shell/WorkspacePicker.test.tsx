// Modified for Triune.
// Tests for WorkspacePicker.
//
// Two layers:
//   1. The pure path helpers (parentOf / normalizeTypedPath /
//      basename) that drive navigation and the selection label.
//   2. The path-bar behaviour — navigation must mirror into the bar,
//      but a late-arriving listing (home resolving) must NOT clobber
//      what the user is typing.

import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  basename,
  isHostAbsolutePath,
  isNavigablePath,
  joinPath,
  listingFilter,
  normalizeTypedPath,
  parentOf,
  resolveWorkspacePath,
  useResolvedHostHome,
  WorkspacePicker,
} from "./WorkspacePicker";
import {
  useCreateHostDirectory,
  useHostFilesystem,
  type HostFilesystemEntry,
} from "@/hooks/useHostFilesystem";
import { useHostWorktrees } from "@/hooks/useHostWorktrees";
import type * as HostWorktreesModule from "@/hooks/useHostWorktrees";
import {
  WORKTREE_RADIO_SPACIOUS_INPUT_CLASS,
  WORKTREE_RADIO_SPACIOUS_ROW_CLASS,
} from "./WorktreeRadioRow";

vi.mock("@/hooks/useHostFilesystem", () => ({
  useHostFilesystem: vi.fn(),
  // Default to an idle mutation; tests that exercise creation override
  // mutateAsync. The component only reads this when the new-folder form
  // is open, so the default is harmless for the other suites.
  useCreateHostDirectory: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
}));
vi.mock("@/hooks/useHostWorktrees", async (importOriginal) => ({
  ...(await importOriginal<typeof HostWorktreesModule>()),
  useHostWorktrees: vi.fn(() => ({
    data: [],
    isFetching: false,
    isPlaceholderData: false,
    error: null,
  })),
}));

const useHostFilesystemMock = vi.mocked(useHostFilesystem);
const useCreateHostDirectoryMock = vi.mocked(useCreateHostDirectory);
const useHostWorktreesMock = vi.mocked(useHostWorktrees);

function dir(name: string, path: string): HostFilesystemEntry {
  return { name, path, type: "directory", bytes: null, modified_at: 0 };
}

function file(name: string, path: string): HostFilesystemEntry {
  return { name, path, type: "file", bytes: 1024, modified_at: 0 };
}

interface FakeListing {
  data?: { entries: HostFilesystemEntry[]; truncated: boolean };
  isLoading: boolean;
  isFetching?: boolean;
  isPlaceholderData: boolean;
  error?: Error | null;
}

/** Cast a minimal query result to the hook's return type. */
function result(value: FakeListing): ReturnType<typeof useHostFilesystem> {
  return value as unknown as ReturnType<typeof useHostFilesystem>;
}

beforeEach(() => {
  useHostWorktreesMock.mockReturnValue({
    data: [],
    isFetching: false,
    isPlaceholderData: false,
    error: null,
  } as unknown as ReturnType<typeof useHostWorktrees>);
});

describe("parentOf", () => {
  // TRIUNE-FULL-AUDIT-ca4848c320f67f
  it.skip("returns null at the home view (empty path)", () => {
    // The "home" view has no parent — clicking "up" makes no
    // sense here. The picker hides the up button when null.
    expect(parentOf("")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-7f1d7bdda70ec9
  it.skip("returns null at the filesystem root", () => {
    // "/" has no parent. If we returned "" here, the up button
    // would silently bounce the user to home (a different state)
    // rather than disabling.
    expect(parentOf("/")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-c31c9855c9d0d5
  it.skip("returns root for top-level dirs", () => {
    // "/Users" → "/" so the user can climb to the root.
    expect(parentOf("/Users")).toBe("/");
  });

  // TRIUNE-FULL-AUDIT-3d4ea8099c255a
  it.skip("strips one segment from a nested path", () => {
    expect(parentOf("/Users/corey/projects")).toBe("/Users/corey");
    expect(parentOf("/Users/corey")).toBe("/Users");
  });

  // TRIUNE-FULL-AUDIT-af853bc1dd3d0e
  it.skip("ignores a trailing slash on the input", () => {
    // A user-typed path with a trailing slash should still
    // climb correctly; without the strip the parent would
    // wrongly include the trailing-empty segment.
    expect(parentOf("/Users/corey/")).toBe("/Users");
  });

  // TRIUNE-FULL-AUDIT-1ab5fb52f864d3
  it.skip("climbs Windows drive paths without falling through to POSIX root", () => {
    // Host listings on Windows return backslash paths. lastIndexOf("/")
    // is -1 on those, which previously made parentOf return "/" and
    // sent the picker to the drive root.
    expect(parentOf("C:\\Users\\alice\\work")).toBe("C:\\Users\\alice");
    expect(parentOf("C:\\Users\\alice")).toBe("C:\\Users");
    expect(parentOf("C:\\Users")).toBe("C:\\");
    expect(parentOf("C:\\")).toBeNull();
    expect(parentOf("C:/Users/alice/work")).toBe("C:/Users/alice");
    expect(parentOf("C:/Users")).toBe("C:/");
  });

  // TRIUNE-FULL-AUDIT-6258a69994cc5f
  it.skip("does not treat a backslash as a separator on POSIX paths", () => {
    expect(parentOf("/tmp/a\\b")).toBe("/tmp");
  });
});

describe("normalizeTypedPath", () => {
  // TRIUNE-FULL-AUDIT-5c5d7e44569c77
  it.skip("returns the path unchanged for a clean absolute path", () => {
    expect(normalizeTypedPath("/Users/corey/projects")).toBe("/Users/corey/projects");
  });

  // TRIUNE-FULL-AUDIT-acdaaa4f61ca97
  it.skip("trims whitespace", () => {
    // Clipboard pastes pick up surrounding spaces; without
    // trimming, "  /Users  " would fail the leading-slash check.
    expect(normalizeTypedPath("  /Users/corey  ")).toBe("/Users/corey");
  });

  // TRIUNE-FULL-AUDIT-249cc4cdd5d4f5
  it.skip("collapses runs of slashes", () => {
    // A typo like "/Users//corey" should still navigate to the
    // intended directory rather than failing the listing.
    expect(normalizeTypedPath("/Users//corey///foo")).toBe("/Users/corey/foo");
  });

  // TRIUNE-FULL-AUDIT-ec15d9bd4501e2
  it.skip("strips a trailing slash", () => {
    // Trailing slash would break breadcrumb / parent calc, which
    // both assume no trailing separator.
    expect(normalizeTypedPath("/Users/corey/")).toBe("/Users/corey");
  });

  // TRIUNE-FULL-AUDIT-98375a7f5a0e07
  it.skip("preserves the root path exactly", () => {
    // "/" is the only place where a trailing slash is valid; it
    // must round-trip so the user can navigate back to root.
    expect(normalizeTypedPath("/")).toBe("/");
  });

  // TRIUNE-FULL-AUDIT-e9af58f9c0ee48
  it.skip("returns null for empty input", () => {
    // Empty input means "I'm clearing the field, don't navigate
    // anywhere" — the caller snaps the input back to the current
    // path rather than nuking the listing.
    expect(normalizeTypedPath("")).toBeNull();
    expect(normalizeTypedPath("   ")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-8a4080dbb6f55b
  it.skip("returns null for relative paths", () => {
    // The host endpoint requires absolute paths. Returning null
    // for relatives keeps the existing listing in place rather
    // than silently 4xx'ing the user.
    expect(normalizeTypedPath("projects/myapp")).toBeNull();
    expect(normalizeTypedPath("./myapp")).toBeNull();
    expect(normalizeTypedPath("../myapp")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-85416a100a9105
  it.skip("returns null for tilde-prefixed paths when home is unresolved", () => {
    // Before the picker resolves the host's home dir from the
    // first listing response, we can't expand "~". Returning
    // null prevents sending a request that the server would 400.
    expect(normalizeTypedPath("~/projects")).toBeNull();
    expect(normalizeTypedPath("~")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-b39c1092ec91f8
  it.skip("expands a tilde-prefixed path against the resolved home", () => {
    // The user from the bug report typed "~/omnigent"
    // and nothing happened. Now the picker expands it
    // client-side using the resolved home dir.
    expect(normalizeTypedPath("~/omnigent", "/Users/corey")).toBe("/Users/corey/omnigent");
  });

  // TRIUNE-FULL-AUDIT-66c72019c77aa0
  it.skip("expands a bare tilde to the resolved home", () => {
    expect(normalizeTypedPath("~", "/Users/corey")).toBe("/Users/corey");
  });

  // TRIUNE-FULL-AUDIT-40574509c89fbd
  it.skip("collapses extra slashes after tilde expansion", () => {
    // ~//foo → home + "/" + "/foo" → run-of-slashes collapse.
    expect(normalizeTypedPath("~//projects", "/Users/corey")).toBe("/Users/corey/projects");
  });

  // TRIUNE-FULL-AUDIT-0445556573de0f
  it.skip("strips a trailing slash after tilde expansion", () => {
    expect(normalizeTypedPath("~/projects/", "/Users/corey")).toBe("/Users/corey/projects");
  });

  // TRIUNE-FULL-AUDIT-db9500e499f545
  it.skip("does not support ~user form", () => {
    // ~root, ~alice, etc. would require a server round-trip to
    // resolve. Out of scope for v1 — fall through to "invalid".
    expect(normalizeTypedPath("~root/foo", "/Users/corey")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-27240399e7877b
  it.skip("accepts a Windows drive path as already absolute", () => {
    expect(normalizeTypedPath("C:\\Users\\alice\\work")).toBe("C:\\Users\\alice\\work");
    expect(normalizeTypedPath("C:/Users/alice/work")).toBe("C:/Users/alice/work");
    expect(normalizeTypedPath("  C:/Users/alice/work/  ")).toBe("C:/Users/alice/work");
  });
});

describe("basename", () => {
  // TRIUNE-FULL-AUDIT-fb42aa825e5446
  it.skip("returns ~ for the empty (pre-resolution home) path", () => {
    // The "Select current" label shows "~" until the listing
    // resolves home to an absolute path.
    expect(basename("")).toBe("~");
  });

  // TRIUNE-FULL-AUDIT-b083fc8058fabc
  it.skip("returns / for the filesystem root", () => {
    // Root has no trailing segment; without the special case the
    // split would yield "" and the label would read "Select
    // current: " with nothing after it.
    expect(basename("/")).toBe("/");
  });

  // TRIUNE-FULL-AUDIT-4d62b776959984
  it.skip("returns the last segment of a nested path", () => {
    expect(basename("/Users/corey/projects")).toBe("projects");
    expect(basename("/Users")).toBe("Users");
  });

  // TRIUNE-FULL-AUDIT-39827d2a77afcf
  it.skip("ignores a trailing slash", () => {
    // Filtering out empty segments means a trailing slash doesn't
    // produce an empty basename.
    expect(basename("/Users/corey/")).toBe("corey");
  });

  // TRIUNE-FULL-AUDIT-6aa285a4de6b4c
  it.skip("returns the last segment of a Windows drive path", () => {
    expect(basename("C:\\Users\\alice\\work")).toBe("work");
    expect(basename("C:/Users/alice/work")).toBe("work");
  });

  // TRIUNE-AUDIT-20261203-176
  it.skip("keeps a POSIX backslash inside the basename", () => {
    expect(basename("/tmp/a\\b")).toBe("a\\b");
  });
});

// listingFilter decides whether (and how) the path-bar text narrows the
// current directory's listing. The table pins both the cases that DO filter
// (a bare fragment, or a trailing segment under the current dir, incl. ~ and
// root) and the cases that must NOT — blank, exactly the current path, or a
// path into a different directory (which is navigation, not a filter). A
// false positive here would hide entries while the user is navigating away.
describe("isNavigablePath", () => {
  // TRIUNE-FULL-AUDIT-cc14488ba97933
  it.skip("accepts POSIX absolute, home, and Windows drive paths", () => {
    expect(isNavigablePath("/Users/me/work")).toBe(true);
    expect(isNavigablePath("~/work")).toBe(true);
    expect(isNavigablePath("~")).toBe(true);
    expect(isNavigablePath("C:\\Users\\alice\\work")).toBe(true);
    expect(isNavigablePath("C:/Users/alice/work")).toBe(true);
    expect(isNavigablePath("work")).toBe(false);
    expect(isNavigablePath("C:relative")).toBe(false);
  });
});

describe("isHostAbsolutePath", () => {
  // TRIUNE-FULL-AUDIT-f7554db2b46e8c
  it.skip("rejects relative and tilde paths", () => {
    expect(isHostAbsolutePath("/tmp")).toBe(true);
    expect(isHostAbsolutePath("C:\\Users\\alice")).toBe(true);
    expect(isHostAbsolutePath("~/work")).toBe(false);
    expect(isHostAbsolutePath("")).toBe(false);
  });
});

describe("resolveWorkspacePath", () => {
  // TRIUNE-FULL-AUDIT-b609b1b21df9a6
  it.skip("resolves a typed tilde path against the host's home", () => {
    // The reported bug: a "~/…" workspace reads like a real directory but the
    // server never expands ~. Resolving it against home makes it directly
    // submittable without opening the tree browser.
    expect(resolveWorkspacePath("~/git/omnigent", "/Users/alice")).toBe(
      "/Users/alice/git/omnigent",
    );
    expect(resolveWorkspacePath("~", "/Users/alice")).toBe("/Users/alice");
  });

  // TRIUNE-FULL-AUDIT-fb18c2b5ce2206
  it.skip("passes an already-absolute path through, no home needed", () => {
    expect(resolveWorkspacePath("/tmp/work", null)).toBe("/tmp/work");
    expect(resolveWorkspacePath("  /tmp/work/  ", null)).toBe("/tmp/work");
    expect(resolveWorkspacePath("/", null)).toBe("/");
  });

  // TRIUNE-FULL-AUDIT-ff44a5631a58f3
  it.skip("preserves an absolute path verbatim — no slash-run collapsing", () => {
    // Absolute values must match the prior normalizeWorkspacePath (trailing
    // slash strip only). Routing them through normalizeTypedPath would rewrite
    // a typed leading "//foo" → "/foo" — a behavior change we avoid.
    expect(resolveWorkspacePath("//foo", null)).toBe("//foo");
    expect(resolveWorkspacePath("/a//b", null)).toBe("/a//b");
  });

  // TRIUNE-FULL-AUDIT-2168687318fffe
  it.skip("stays null for a tilde path until home resolves, and for unusable input", () => {
    // Home not yet known → the submit stays gated rather than launching a
    // literal "~/…" the server can't use.
    expect(resolveWorkspacePath("~/git/omnigent", null)).toBeNull();
    expect(resolveWorkspacePath("relative/dir", "/Users/alice")).toBeNull();
    expect(resolveWorkspacePath("", "/Users/alice")).toBeNull();
  });
});

describe("useResolvedHostHome", () => {
  beforeEach(() => {
    useHostFilesystemMock.mockReset();
  });

  // TRIUNE-FULL-AUDIT-a5f31669a41b64
  it.skip("derives the absolute home from the home listing's first entry", () => {
    // Entries share one parent, so the first entry's parent is home.
    useHostFilesystemMock.mockReturnValue(
      result({
        data: { entries: [dir("git", "/Users/alice/git")], truncated: false },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );
    const { result: hook } = renderHook(() => useResolvedHostHome("host_1"));
    expect(hook.current).toBe("/Users/alice");
  });

  // TRIUNE-FULL-AUDIT-0b048b677f070e
  it.skip("stays null for a null host, an empty home, or placeholder data", () => {
    useHostFilesystemMock.mockReturnValue(
      result({
        data: { entries: [], truncated: false },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );
    expect(renderHook(() => useResolvedHostHome("host_1")).result.current).toBeNull();

    // Placeholder (prior dir kept on screen mid-load) must not resolve home
    // from the wrong directory.
    useHostFilesystemMock.mockReturnValue(
      result({
        data: { entries: [dir("git", "/Users/alice/git")], truncated: false },
        isLoading: false,
        isPlaceholderData: true,
      }),
    );
    expect(renderHook(() => useResolvedHostHome("host_1")).result.current).toBeNull();

    useHostFilesystemMock.mockReturnValue(
      result({ data: undefined, isLoading: false, isPlaceholderData: false }),
    );
    expect(renderHook(() => useResolvedHostHome(null)).result.current).toBeNull();
  });
});

describe("listingFilter", () => {
  it.each<[string, string, string | null, string | null]>([
    // [pathInput, currentAbsolute, home, expected]
    // Bare fragment, no slash → filters the current directory by it.
    ["pro", "/Users/me", null, "pro"],
    // Trailing segment whose parent IS the current directory → filters.
    ["/Users/me/pro", "/Users/me", null, "pro"],
    // Exactly the current path (the mirrored value) → not a filter.
    ["/Users/me", "/Users/me", null, null],
    // Blank input → no filter.
    ["", "/Users/me", null, null],
    ["   ", "/Users/me", null, null],
    // "<dir>/" with nothing past the slash yet → no filter.
    ["/Users/me/", "/Users/me", null, null],
    // A path into a *different* directory → navigation, not a filter.
    ["/etc", "/Users/me", null, null],
    ["/var/lo", "/Users/me", null, null],
    // ~ expands against home, so "~/pro" filters when home is the current dir.
    ["~/pro", "/Users/me", "/Users/me", "pro"],
    // At the root, "/sr" is a fragment of "/" → filters.
    ["/sr", "/", null, "sr"],
    ["C:\\Users\\me\\pro", "C:\\Users\\me", null, "pro"],
    ["C:\\Users\\me", "C:\\Users\\me", null, null],
    ["C:/Users/Alice/pro", "c:\\users\\alice", null, "pro"],
  ])("listingFilter(%j, %j, %j) → %j", (input, current, home, expected) => {
    expect(listingFilter(input, current, home)).toBe(expected);
  });
});

describe("WorkspacePicker path bar", () => {
  beforeEach(() => {
    useHostFilesystemMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  // TRIUNE-FULL-AUDIT-ae3b9b893ff8d1
  it.skip("keeps in-progress typing when the home dir resolves later", () => {
    // The race: the user types before the home listing returns.
    // The late resolve changes currentAbsolute, which used to
    // overwrite the path bar mid-edit.
    let listing: FakeListing = {
      data: undefined,
      isLoading: true,
      isPlaceholderData: false,
    };
    useHostFilesystemMock.mockImplementation(() => result(listing));

    const { rerender } = render(<WorkspacePicker hostId="host_1" />);
    const input = screen.getByTestId("workspace-picker-path-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "/Users/serena.ruan/Doc" } });

    // Home listing arrives — resolvedHome derives, currentAbsolute flips.
    listing = {
      data: {
        entries: [dir("x", "/Users/serena.ruan/x")],
        truncated: false,
      },
      isLoading: false,
      isPlaceholderData: false,
    };
    rerender(<WorkspacePicker hostId="host_1" />);

    expect(input.value).toBe("/Users/serena.ruan/Doc");
  });

  // TRIUNE-FULL-AUDIT-f62deb6c65bd55
  it.skip("mirrors the path into the bar when navigating into a folder", () => {
    // The fix must not break normal mirroring: clicking a row
    // supersedes any typing and refills the bar from the listing.
    useHostFilesystemMock.mockReturnValue(
      result({
        data: {
          entries: [dir("projects", "/Users/serena.ruan/projects")],
          truncated: false,
        },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );

    render(<WorkspacePicker hostId="host_1" />);
    const input = screen.getByTestId("workspace-picker-path-input") as HTMLInputElement;
    fireEvent.click(screen.getByTestId("workspace-picker-entry-projects"));
    expect(input.value).toBe("/Users/serena.ruan/projects");
  });

  // TRIUNE-FULL-AUDIT-9ea913d2b90010
  it.skip("does not treat a Windows home listing as the POSIX root", () => {
    // Home view (path "") lists entries whose paths are C:\Users\...\name.
    // Deriving the current dir via lastIndexOf("/") used to yield "/", so
    // onNavigate fired with the drive root and Select could not pick work/.
    useHostFilesystemMock.mockReturnValue(
      result({
        data: {
          entries: [
            dir("work", "C:\\Users\\alice\\work"),
            dir("Documents", "C:\\Users\\alice\\Documents"),
          ],
          truncated: false,
        },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );
    const onNavigate = vi.fn();
    const onSelect = vi.fn();
    render(<WorkspacePicker hostId="host_1" onNavigate={onNavigate} onSelect={onSelect} />);
    expect(onNavigate).toHaveBeenCalledWith("C:\\Users\\alice");
    fireEvent.click(screen.getByTestId("workspace-picker-select"));
    expect(onSelect).toHaveBeenCalledWith("C:\\Users\\alice");
    fireEvent.click(screen.getByTestId("workspace-picker-entry-work"));
    expect(onNavigate).toHaveBeenCalledWith("C:\\Users\\alice\\work");
  });

  // TRIUNE-FULL-AUDIT-d3ca34dbac3121
  it.skip("resolves a tilde start path to an absolute one for selection", () => {
    // Opening at "~/projects" (the host expands ~): the listing's
    // entries come back absolute, so "Select current" must return the
    // real absolute dir, not the literal "~/projects" we started at.
    useHostFilesystemMock.mockReturnValue(
      result({
        data: {
          entries: [dir("app", "/Users/corey/projects/app")],
          truncated: false,
        },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );
    const onSelect = vi.fn();
    render(<WorkspacePicker hostId="host_1" initialPath="~/projects" onSelect={onSelect} />);
    fireEvent.click(screen.getByTestId("workspace-picker-select"));
    expect(onSelect).toHaveBeenCalledWith("/Users/corey/projects");
  });
});

// The conflict banner warns when other live agents already work in the
// directory currently being browsed. Occupancy is supplied by the caller
// (occupancyForPath), keyed on the picker's current absolute path.
describe("WorkspacePicker conflict banner", () => {
  beforeEach(() => {
    useHostFilesystemMock.mockReset();
    // The banner is independent of the listing; an empty one keeps the
    // picker rendering without dictating the current directory.
    useHostFilesystemMock.mockReturnValue(
      result({ data: undefined, isLoading: false, isPlaceholderData: false }),
    );
  });

  afterEach(() => {
    cleanup();
  });

  // TRIUNE-FULL-AUDIT-6d2cdc03e958b4
  it.skip("shows the banner for the current directory, querying it by absolute path", () => {
    const occupancyForPath = vi.fn((abs: string) => (abs === "/Users/corey/repo" ? 2 : 0));
    render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey/repo"
        occupancyForPath={occupancyForPath}
      />,
    );
    // It's the browsed directory (not, say, home) that's queried — so the
    // warning tracks the folder you'd actually commit to.
    expect(occupancyForPath).toHaveBeenCalledWith("/Users/corey/repo");
    // The count (2) flows into the copy, proving it's the callback's return
    // value driving the banner, not a hardcoded string.
    expect(screen.getByTestId("workspace-picker-conflict").textContent).toContain(
      "2 other agents are",
    );
  });

  // TRIUNE-FULL-AUDIT-973ef63d06990f
  it.skip("hides the banner when the current directory is unoccupied", () => {
    // occupancyForPath returns 0 → no live agent here → no banner.
    render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey/repo"
        occupancyForPath={() => 0}
      />,
    );
    expect(screen.queryByTestId("workspace-picker-conflict")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-65df82d496fa63
  it.skip("renders no banner when occupancyForPath is omitted", () => {
    // The prop is optional; without it the picker never warns (the
    // non-conflict-aware callers, e.g. ResumeWithDirectoryDialog).
    render(<WorkspacePicker hostId="host_1" initialPath="/Users/corey/repo" />);
    expect(screen.queryByTestId("workspace-picker-conflict")).toBeNull();
  });
});

// Live selection: onNavigate reports the current directory continuously
// (mount + every navigation) so a caller can update its value without a
// "Select" button. Passing only onNavigate (no onSelect) also hides the
// button — the new-session landing flow's mode.
describe("WorkspacePicker live selection (onNavigate)", () => {
  beforeEach(() => {
    useHostFilesystemMock.mockReset();
    useHostFilesystemMock.mockReturnValue(
      result({
        data: { entries: [dir("src", "/x/src")], truncated: false },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );
  });

  afterEach(() => {
    cleanup();
  });

  // TRIUNE-FULL-AUDIT-e43fd05ce4ace0
  it.skip("reports the opened directory on mount and the new one after navigating", () => {
    const onNavigate = vi.fn();
    render(<WorkspacePicker hostId="host_1" initialPath="/x" onNavigate={onNavigate} />);
    // Mount seeds the value with the directory the picker opened at, so the
    // common case (open → it's already what you want) needs zero clicks.
    expect(onNavigate).toHaveBeenCalledWith("/x");
    // Clicking a folder navigates into it AND reports it as the new value.
    fireEvent.click(screen.getByTestId("workspace-picker-entry-src"));
    expect(onNavigate).toHaveBeenLastCalledWith("/x/src");
  });

  // TRIUNE-FULL-AUDIT-1ac440803278db
  it.skip("hides the Select button when onSelect is not supplied", () => {
    // The live-update callers drop the explicit commit button entirely.
    render(<WorkspacePicker hostId="host_1" initialPath="/x" onNavigate={vi.fn()} />);
    expect(screen.queryByTestId("workspace-picker-select")).toBeNull();
    expect(screen.getByTestId("workspace-picker-entry-src")).toHaveClass("h-7", "px-2", "py-[3px]");
  });
});

// Filter-as-you-type: typing a fragment in the path bar narrows the current
// directory's listing (the listingFilter unit tests cover the parsing; these
// confirm the wiring through to the rendered rows).
describe("WorkspacePicker listing filter", () => {
  beforeEach(() => {
    useHostFilesystemMock.mockReset();
    useHostFilesystemMock.mockReturnValue(
      result({
        data: {
          entries: [dir("src", "/x/src"), dir("styles", "/x/styles"), dir("docs", "/x/docs")],
          truncated: false,
        },
        isLoading: false,
        isPlaceholderData: false,
        // The real hook reports error: null on success; the no-match empty
        // state is gated on `error === null`, so set it explicitly.
        error: null,
      }),
    );
  });

  afterEach(() => {
    cleanup();
  });

  // TRIUNE-FULL-AUDIT-db8ead8a89e482
  it.skip("narrows the listing to entries matching the typed fragment", () => {
    render(<WorkspacePicker hostId="host_1" initialPath="/x" />);
    // All three show before any filter.
    expect(screen.getByTestId("workspace-picker-entry-src")).toBeTruthy();
    expect(screen.getByTestId("workspace-picker-entry-docs")).toBeTruthy();
    // Typing "s" keeps only the names starting with "s".
    fireEvent.change(screen.getByTestId("workspace-picker-path-input"), {
      target: { value: "s" },
    });
    expect(screen.getByTestId("workspace-picker-entry-src")).toBeTruthy();
    expect(screen.getByTestId("workspace-picker-entry-styles")).toBeTruthy();
    expect(screen.queryByTestId("workspace-picker-entry-docs")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-78deccf79e1c79
  it.skip("shows a no-matches message when nothing matches the fragment", () => {
    render(<WorkspacePicker hostId="host_1" initialPath="/x" />);
    fireEvent.change(screen.getByTestId("workspace-picker-path-input"), {
      target: { value: "zzz" },
    });
    // Distinct from "(empty directory)" so the user knows it's the filter,
    // not an actually-empty folder.
    expect(screen.getByText("No matching entries")).toBeTruthy();
    expect(screen.queryByTestId("workspace-picker-entry-src")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-3a91c701407dd6
  it.skip("filters from the dedicated search field and clears it with Escape", () => {
    render(<WorkspacePicker hostId="host_1" initialPath="/x" />);
    const search = screen.getByTestId("workspace-picker-search-input") as HTMLInputElement;

    fireEvent.change(search, { target: { value: "do" } });
    expect(screen.getByTestId("workspace-picker-entry-docs")).toBeTruthy();
    expect(screen.queryByTestId("workspace-picker-entry-src")).toBeNull();

    fireEvent.keyDown(search, { key: "Escape" });
    expect(search.value).toBe("");
    expect(screen.getByTestId("workspace-picker-entry-src")).toBeTruthy();
  });

  // TRIUNE-FULL-AUDIT-5fd3ccd1f08f28
  it.skip("clears search when navigating into a matching directory", () => {
    render(<WorkspacePicker hostId="host_1" initialPath="/x" />);
    const search = screen.getByTestId("workspace-picker-search-input") as HTMLInputElement;

    fireEvent.change(search, { target: { value: "src" } });
    fireEvent.click(screen.getByTestId("workspace-picker-entry-src"));

    expect(search.value).toBe("");
  });
});

describe("WorkspacePicker breadcrumbs", () => {
  beforeEach(() => {
    useHostFilesystemMock.mockReset();
    useHostFilesystemMock.mockImplementation((_hostId, path) =>
      result({
        data: {
          entries: path === "" ? [dir("projects", "/Users/corey/projects")] : [],
          truncated: false,
        },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );
  });

  afterEach(() => {
    cleanup();
  });

  // TRIUNE-FULL-AUDIT-476096ee45da03
  it.skip.each([
    ["/", "/"],
    ["/Users", "/Users"],
    ["/var/log", "/var/log"],
    ["/Users/corey", "corey"],
    ["/Users/corey/projects/app", "corey/projects/app"],
  ])("renders %s without duplicating the root separator", (path, expected) => {
    render(<WorkspacePicker hostId="host_1" initialPath={path} />);

    expect(screen.getByTestId("workspace-picker-breadcrumbs").textContent).toBe(expected);
    expect(screen.getByTestId("workspace-picker-path-input")).toHaveValue(path);
  });

  // TRIUNE-FULL-AUDIT-b999d83fbb7ea6
  it.skip("navigates through intermediate breadcrumbs and selects their canonical paths", () => {
    const onNavigate = vi.fn();
    const onSelect = vi.fn();
    render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/var/log"
        onNavigate={onNavigate}
        onSelect={onSelect}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "var" }));
    expect(onNavigate).toHaveBeenLastCalledWith("/var");
    expect(screen.getByTestId("workspace-picker-breadcrumbs").textContent).toBe("/var");
    expect(screen.getByTestId("workspace-picker-path-input")).toHaveValue("/var");
    fireEvent.click(screen.getByTestId("workspace-picker-select"));
    expect(onSelect).toHaveBeenLastCalledWith("/var");
  });

  // TRIUNE-FULL-AUDIT-dffaf579b5afe1
  it.skip("keeps the root breadcrumb navigable and selects canonical paths", () => {
    const onNavigate = vi.fn();
    const onSelect = vi.fn();
    render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users"
        onNavigate={onNavigate}
        onSelect={onSelect}
      />,
    );

    expect(onNavigate).toHaveBeenLastCalledWith("/Users");
    fireEvent.click(screen.getByTestId("workspace-picker-select"));
    expect(onSelect).toHaveBeenLastCalledWith("/Users");

    fireEvent.click(screen.getByTestId("workspace-picker-home"));
    expect(onNavigate).toHaveBeenLastCalledWith("/");
    expect(screen.getByTestId("workspace-picker-breadcrumbs").textContent).toBe("/");
    expect(screen.getByTestId("workspace-picker-path-input")).toHaveValue("/");
    fireEvent.click(screen.getByTestId("workspace-picker-select"));
    expect(onSelect).toHaveBeenLastCalledWith("/");
  });
});

describe("WorkspacePicker modal actions", () => {
  beforeEach(() => {
    useHostFilesystemMock.mockReset();
    useHostFilesystemMock.mockReturnValue(
      result({
        data: {
          entries: [
            dir("src", "/Users/corey/repo/src"),
            file("README.md", "/Users/corey/repo/README.md"),
          ],
          truncated: false,
        },
        isLoading: false,
        isPlaceholderData: false,
        error: null,
      }),
    );
  });

  afterEach(() => {
    cleanup();
  });

  // TRIUNE-FULL-AUDIT-c2f877d5b2726b
  it.skip("renders the reference action labels and commits the current folder", () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey/repo"
        onClose={onClose}
        onSelect={onSelect}
      />,
    );

    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
    expect(screen.getByTestId("workspace-picker-entry-src")).toHaveClass("h-7", "px-2", "py-[3px]");
    expect(screen.getByTestId("workspace-picker-listing")).toHaveClass("space-y-px", "px-2");
    expect(screen.getByTestId("workspace-picker-header")).toHaveClass(
      "h-[var(--density-header-height)]",
      "px-3",
      "py-0",
    );
    expect(screen.getByTestId("workspace-picker-breadcrumbs")).not.toHaveClass("px-1");
    expect(screen.getByTestId("workspace-picker-search-row")).toHaveClass("border-b-0");
    expect(screen.getByTestId("workspace-picker-search-field")).toHaveClass(
      "h-8",
      "rounded-lg",
      "border-input",
      "px-2.5",
    );
    expect(screen.getByTestId("workspace-picker-search-icon")).toHaveClass("size-4");
    const newFolder = screen.getByTestId("workspace-picker-new-folder");
    const hiddenToggle = screen.getByTestId("workspace-picker-show-hidden");
    expect(screen.getByTestId("workspace-picker-header")).toContainElement(newFolder);
    expect(newFolder.compareDocumentPosition(hiddenToggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(screen.getByTestId("workspace-picker-search-row")).not.toContainElement(newFolder);
    for (const testId of [
      "workspace-picker-up",
      "workspace-picker-new-folder",
      "workspace-picker-show-hidden",
      "workspace-picker-refresh",
      "workspace-picker-close",
    ]) {
      expect(screen.getByTestId(testId)).toHaveAttribute("data-variant", "ghost");
      expect(screen.getByTestId(testId)).toHaveAttribute("data-header-action-button");
      expect(screen.getByTestId(testId)).toHaveAttribute("data-size", "icon-xs");
    }
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onSelect).toHaveBeenCalledWith("/Users/corey/repo");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-5360b0c86a553d
  it.skip("keeps files disabled while directories remain navigable", () => {
    render(<WorkspacePicker hostId="host_1" initialPath="/Users/corey/repo" />);

    expect(screen.getByTestId("workspace-picker-entry-README.md")).toBeDisabled();
    expect(screen.getByTestId("workspace-picker-entry-src")).not.toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-8e3946d910f3cf
  it.skip.each([undefined, null, "other", "github"] as const)(
    "selects linked worktrees regardless of provider metadata (%s)",
    (remoteProvider) => {
      useHostWorktreesMock.mockReturnValue({
        data: [
          {
            path: "/Users/corey/repo",
            branch: "main",
            is_main: true,
            detached: false,
            ...(remoteProvider === undefined ? {} : { remote_provider: remoteProvider }),
            updated_at: 1_700_000_000,
          },
          {
            path: "/Users/corey/worktrees/feature-layout",
            branch: "feature/layout",
            is_main: false,
            detached: false,
            ...(remoteProvider === undefined ? {} : { remote_provider: remoteProvider }),
            updated_at: 1_700_000_000,
          },
        ],
        isFetching: false,
        isPlaceholderData: false,
        error: null,
      } as unknown as ReturnType<typeof useHostWorktrees>);
      const onNavigate = vi.fn();
      const onSelect = vi.fn();

      render(
        <WorkspacePicker
          hostId="host_1"
          initialPath="/Users/corey/repo"
          onSelect={onSelect}
          onNavigate={onNavigate}
        />,
      );

      expect(screen.getByTestId("workspace-picker-breadcrumbs").textContent).toContain("repo");
      expect(screen.getByRole("complementary", { name: "Worktrees" })).toBeInTheDocument();
      expect(screen.getByTestId("workspace-picker-worktrees-label")).toHaveClass(
        "h-12",
        "text-xs",
        "text-muted-foreground",
      );
      expect(
        screen.getByTestId("workspace-picker-worktrees-label").querySelector("svg"),
      ).toBeNull();
      expect(screen.getByText("Don't use")).toBeInTheDocument();
      expect(screen.getByText("feature-layout")).toBeInTheDocument();
      expect(screen.queryByText("main")).toBeNull();

      expect(screen.getByTestId("workspace-picker")).toHaveClass(
        "h-[min(600px,calc(100dvh-4rem))]",
        "w-[min(800px,calc(100vw-2rem))]",
        "rounded-[20px]",
      );
      expect(screen.getByTestId("workspace-picker-body")).toHaveClass(
        "md:grid-cols-[minmax(0,1.2fr)_minmax(18rem,0.8fr)]",
      );
      const currentFolderRow = screen.getByTestId("workspace-picker-current-folder");
      const linkedWorktreeRow = screen.getByTestId(
        "workspace-picker-worktree-/Users/corey/worktrees/feature-layout",
      );
      const spaciousRowClasses = WORKTREE_RADIO_SPACIOUS_ROW_CLASS.split(" ");
      const spaciousInputClasses = WORKTREE_RADIO_SPACIOUS_INPUT_CLASS.split(" ");
      expect(currentFolderRow).toHaveClass(...spaciousRowClasses);
      expect(linkedWorktreeRow).toHaveClass(...spaciousRowClasses);
      expect(screen.getByRole("radio", { name: "Don't use" })).toHaveClass(...spaciousInputClasses);
      expect(screen.getByRole("radio", { name: "Use worktree feature-layout" })).toHaveClass(
        ...spaciousInputClasses,
      );
      expect(screen.getByRole("radiogroup", { name: "Choose a worktree" })).toHaveClass(
        "space-y-px",
        "px-2",
      );
      expect(screen.getByTestId("workspace-picker-entry-src")).toHaveClass(
        "h-7",
        "px-2",
        "py-[3px]",
      );
      expect(screen.getByTestId("workspace-picker-select")).toHaveClass(
        "h-(--button-medium-height)",
        "p-(--button-medium-padding)",
        "font-normal",
      );

      fireEvent.click(screen.getByRole("radio", { name: "Use worktree feature-layout" }));
      expect(
        screen.getByTestId("workspace-picker-worktree-/Users/corey/worktrees/feature-layout"),
      ).toHaveClass("bg-muted");
      expect(onNavigate).not.toHaveBeenCalledWith("/Users/corey/worktrees/feature-layout");
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
      expect(onNavigate).not.toHaveBeenCalledWith("/Users/corey/worktrees/feature-layout");
      expect(onSelect).toHaveBeenCalledWith("/Users/corey/worktrees/feature-layout");
    },
  );

  // TRIUNE-FULL-AUDIT-e61a43e176632b
  it.skip("uses the browsed folder after switching from a linked worktree to New", () => {
    useHostWorktreesMock.mockReturnValue({
      data: [
        { path: "/Users/corey/repo", branch: "main", is_main: true, detached: false },
        {
          path: "/Users/corey/worktrees/feature-layout",
          branch: "feature/layout",
          is_main: false,
          detached: false,
        },
      ],
      isPlaceholderData: false,
    } as ReturnType<typeof useHostWorktrees>);
    const onSelect = vi.fn();
    render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey/repo"
        initialWorktreeDraft={{ branchName: "", baseBranch: "main" }}
        getDefaultWorktreeBaseBranch={() => "main"}
        onSelect={onSelect}
      />,
    );
    const existing = screen.getByRole("radio", { name: "Use worktree feature-layout" });
    fireEvent.click(existing);
    expect(existing).toBeChecked();
    fireEvent.change(screen.getByRole("textbox", { name: "New" }), {
      target: { value: "feature/fresh" },
    });
    expect(existing).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onSelect).toHaveBeenCalledWith("/Users/corey/repo", {
      branchName: "feature/fresh",
      baseBranch: "main",
    });
  });

  // TRIUNE-FULL-AUDIT-790350265ca835
  it.skip("keeps cached verified worktrees and selection while a nested path query is disabled", () => {
    useHostFilesystemMock.mockImplementation((_host, path) =>
      path === "/Users/corey/repo/src"
        ? result({
            data: {
              entries: [dir("src", "/Users/corey/repo/src")],
              truncated: false,
            },
            isLoading: false,
            isFetching: true,
            isPlaceholderData: true,
            error: null,
          })
        : result({
            data: {
              entries: [dir("src", "/Users/corey/repo/src")],
              truncated: false,
            },
            isLoading: false,
            isPlaceholderData: false,
            error: null,
          }),
    );
    useHostWorktreesMock.mockImplementation(
      (_host, path) =>
        (path === null
          ? {
              data: undefined,
              isFetching: false,
              isPlaceholderData: false,
              error: null,
            }
          : {
              data: [
                {
                  path: "/Users/corey/repo",
                  branch: "main",
                  is_main: true,
                  detached: false,
                },
                {
                  path: "/Users/corey/worktrees/feature-layout",
                  branch: "feature/layout",
                  is_main: false,
                  detached: false,
                },
              ],
              isFetching: false,
              isPlaceholderData: false,
              error: null,
            }) as ReturnType<typeof useHostWorktrees>,
    );
    render(<WorkspacePicker hostId="host_1" initialPath="/Users/corey/repo" onSelect={vi.fn()} />);

    expect(screen.getByTestId("workspace-picker-worktrees")).toBeVisible();
    const worktreeRadio = screen.getByRole("radio", { name: "Use worktree feature-layout" });
    fireEvent.click(worktreeRadio);
    expect(worktreeRadio).toBeChecked();
    fireEvent.click(screen.getByTestId("workspace-picker-entry-src"));
    expect(useHostWorktreesMock).toHaveBeenLastCalledWith("host_1", null);
    expect(screen.getByTestId("workspace-picker-worktrees")).toBeVisible();
    expect(screen.getByRole("radio", { name: "Use worktree feature-layout" })).toBeChecked();
  });

  // TRIUNE-FULL-AUDIT-03dbe42451930c
  it.skip("hides the worktree panel for a non-Git directory", () => {
    useHostWorktreesMock.mockReturnValue({
      data: [],
      isFetching: false,
      isPlaceholderData: false,
      error: null,
    } as unknown as ReturnType<typeof useHostWorktrees>);

    render(<WorkspacePicker hostId="host_1" initialPath="/Users/corey/repo" onSelect={vi.fn()} />);

    expect(screen.queryByTestId("workspace-picker-worktrees")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-d308d10b41d098
  it.skip("queries linked worktrees for a Windows path in the full modal", () => {
    const windowsPath = "C:\\Users\\alice\\repo";
    useHostFilesystemMock.mockReturnValue(
      result({
        data: {
          entries: [dir("src", `${windowsPath}\\src`)],
          truncated: false,
        },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );

    render(<WorkspacePicker hostId="host_1" initialPath={windowsPath} onSelect={vi.fn()} />);

    expect(useHostWorktreesMock).toHaveBeenCalledWith("host_1", windowsPath);
  });

  // TRIUNE-FULL-AUDIT-a8abdd6c7065cc
  it.skip("uses the same fixed frame and compact rows regardless of callback shape", () => {
    const { rerender } = render(
      <WorkspacePicker hostId="host_1" initialPath="/Users/corey/repo" onNavigate={vi.fn()} />,
    );

    expect(screen.queryByTestId("workspace-picker-worktrees")).toBeNull();
    const liveClass = screen.getByTestId("workspace-picker").className;
    expect(liveClass).toContain("h-[min(600px,calc(100dvh-4rem))]");
    expect(liveClass).toContain("w-[min(800px,calc(100vw-2rem))]");

    rerender(
      <WorkspacePicker hostId="host_1" initialPath="/Users/corey/repo" onSelect={vi.fn()} />,
    );
    const modalClass = screen.getByTestId("workspace-picker").className;
    expect(modalClass).toBe(liveClass);
  });

  // TRIUNE-FULL-AUDIT-fc7a0126f20e88
  it.skip("keeps full-dialog geometry invariant as worktree states change", async () => {
    const fullPicker = () => screen.getByTestId("workspace-picker");
    const header = () => screen.getByTestId("workspace-picker-header");
    const footer = () => screen.getByTestId("workspace-picker-footer");
    const frameClasses = ["h-[min(600px,calc(100dvh-4rem))]", "w-[min(800px,calc(100vw-2rem))]"];
    const expectFixedFrame = (expectedClassName: string) => {
      expect(fullPicker().className).toBe(expectedClassName);
      for (const className of frameClasses) expect(fullPicker().className).toContain(className);
      expect(header().className).toContain("h-[var(--density-header-height)]");
      expect(footer().className).toContain("min-h-16");
    };

    useHostWorktreesMock.mockReturnValue({
      data: [],
      isFetching: false,
      isPlaceholderData: false,
      error: null,
    } as unknown as ReturnType<typeof useHostWorktrees>);
    const { rerender } = render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey/repo"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const expectedClassName = fullPicker().className;
    expect(screen.queryByTestId("workspace-picker-worktrees")).toBeNull();
    expectFixedFrame(expectedClassName);

    useHostWorktreesMock.mockReturnValue({
      data: undefined,
      isFetching: true,
      isPlaceholderData: false,
      error: null,
    } as unknown as ReturnType<typeof useHostWorktrees>);
    rerender(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey/repo"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expectFixedFrame(expectedClassName);

    useHostWorktreesMock.mockReturnValue({
      data: [
        { path: "/Users/corey/repo", branch: "main", is_main: true, detached: false },
        {
          path: "/Users/corey/worktrees/feature-layout",
          branch: "feature/layout",
          is_main: false,
          detached: false,
        },
      ],
      isFetching: false,
      isPlaceholderData: false,
      error: null,
    } as unknown as ReturnType<typeof useHostWorktrees>);
    rerender(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey/repo"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("workspace-picker-worktrees")).toBeVisible());
    expectFixedFrame(expectedClassName);

    fireEvent.click(screen.getByRole("radio", { name: "Use worktree feature-layout" }));
    expectFixedFrame(expectedClassName);
  });
});

describe("WorkspacePicker refresh", () => {
  const refetchListing = vi.fn();
  const refetchWorktrees = vi.fn();

  function mockListing(overrides: Partial<FakeListing> = {}) {
    useHostFilesystemMock.mockReturnValue({
      ...result({
        data: { entries: [dir("src", "/Users/corey/repo/src")], truncated: false },
        isLoading: false,
        isFetching: false,
        isPlaceholderData: false,
        error: null,
        ...overrides,
      }),
      refetch: refetchListing,
    } as unknown as ReturnType<typeof useHostFilesystem>);
  }

  beforeEach(() => {
    refetchListing.mockReset();
    refetchWorktrees.mockReset();
    useHostFilesystemMock.mockReset();
    mockListing();
    useHostWorktreesMock.mockReturnValue({
      data: [],
      isFetching: false,
      isPlaceholderData: false,
      error: null,
      refetch: refetchWorktrees,
    } as unknown as ReturnType<typeof useHostWorktrees>);
  });

  afterEach(() => {
    cleanup();
  });

  // TRIUNE-FULL-AUDIT-3d4cc8c1eaa24a
  it.skip("re-reads the folder listing and its worktrees from the host", () => {
    render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey/repo"
        onClose={vi.fn()}
        onSelect={vi.fn()}
      />,
    );

    const refresh = screen.getByRole("button", { name: "Refresh" });
    expect(screen.getByTestId("workspace-picker-header")).toContainElement(refresh);
    expect(
      refresh.compareDocumentPosition(screen.getByTestId("workspace-picker-close")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(refresh);

    expect(refetchListing).toHaveBeenCalledOnce();
    expect(refetchWorktrees).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-f8f6126574d130
  it.skip("skips the worktree read when the picker has no worktree panel", () => {
    render(<WorkspacePicker hostId="host_1" initialPath="/Users/corey/repo" />);

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(refetchListing).toHaveBeenCalledOnce();
    expect(refetchWorktrees).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-88169699e4c377
  it.skip("is disabled while the listing is already loading", () => {
    mockListing({ isFetching: true });
    render(<WorkspacePicker hostId="host_1" initialPath="/Users/corey/repo" onClose={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-c068ed80d64176
  it.skip("is disabled without a host", () => {
    render(<WorkspacePicker hostId={null} onClose={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
  });
});

describe("WorkspacePicker navigation status", () => {
  afterEach(() => {
    cleanup();
  });

  // TRIUNE-FULL-AUDIT-8fe1397813c2c3
  it.skip("replaces stale placeholder rows with a busy loading state", () => {
    useHostFilesystemMock.mockImplementation((_hostId, queryPath) => {
      if (queryPath === "/repo/src") {
        return result({
          data: {
            entries: [dir("src", "/repo/src"), dir("docs", "/repo/docs")],
            truncated: false,
          },
          isLoading: false,
          isFetching: true,
          isPlaceholderData: true,
          error: null,
        });
      }
      return result({
        data: {
          entries: [dir("src", "/repo/src"), dir("docs", "/repo/docs")],
          truncated: false,
        },
        isLoading: false,
        isFetching: false,
        isPlaceholderData: false,
        error: null,
      });
    });

    render(<WorkspacePicker hostId="host_1" initialPath="/repo" />);
    fireEvent.click(screen.getByTestId("workspace-picker-entry-src"));

    expect(screen.getByTestId("workspace-picker-listing")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("Loading folder…")).toBeInTheDocument();
    expect(screen.queryByTestId("workspace-picker-entry-docs")).toBeNull();
    expect(screen.getByTestId("workspace-picker-new-folder")).toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-b63c3215ccacd9
  it.skip("keeps a cached listing on screen while it refetches in the background", () => {
    useHostFilesystemMock.mockReturnValue(
      result({
        data: { entries: [dir("src", "/repo/src")], truncated: false },
        isLoading: false,
        isFetching: true,
        isPlaceholderData: false,
        error: null,
      }),
    );

    render(<WorkspacePicker hostId="host_1" initialPath="/repo" onSelect={vi.fn()} />);

    expect(screen.getByTestId("workspace-picker-listing")).not.toHaveAttribute("aria-busy");
    expect(screen.queryByText("Loading folder…")).toBeNull();
    expect(screen.getByTestId("workspace-picker-entry-src")).toBeInTheDocument();
    expect(screen.getByTestId("workspace-picker-select")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
  });

  // TRIUNE-FULL-AUDIT-b71c5b9f2c7ea0
  it.skip("announces directory listing errors", () => {
    useHostFilesystemMock.mockReturnValue(
      result({
        data: undefined,
        isLoading: false,
        isFetching: false,
        isPlaceholderData: false,
        error: new Error("directory is unavailable"),
      }),
    );

    render(<WorkspacePicker hostId="host_1" initialPath="/missing" />);

    expect(screen.getByRole("alert")).toHaveTextContent("directory is unavailable");
    expect(screen.getByRole("alert")).toHaveAttribute("aria-live", "assertive");
  });
});

describe("joinPath", () => {
  // TRIUNE-FULL-AUDIT-08116d53460426
  it.skip("joins a nested directory and a child name", () => {
    expect(joinPath("/Users/me", "new-app")).toBe("/Users/me/new-app");
  });

  // TRIUNE-FULL-AUDIT-b3762efebe6ef6
  it.skip("does not double the slash at the filesystem root", () => {
    // "/" + "foo" must be "/foo", not "//foo" — the latter would
    // confuse the host's path resolution.
    expect(joinPath("/", "foo")).toBe("/foo");
  });

  // TRIUNE-FULL-AUDIT-fb6374ffae2022
  it.skip("ignores a trailing slash on the parent", () => {
    expect(joinPath("/Users/me/", "foo")).toBe("/Users/me/foo");
  });

  // TRIUNE-FULL-AUDIT-7a392eee4874be
  it.skip("trims surrounding whitespace from the child name", () => {
    expect(joinPath("/Users/me", "  foo  ")).toBe("/Users/me/foo");
  });

  // TRIUNE-FULL-AUDIT-3292ee34976fdb
  it.skip("joins a Windows drive path with a backslash", () => {
    expect(joinPath("C:\\Users\\alice", "work")).toBe("C:\\Users\\alice\\work");
    expect(joinPath("C:\\", "Users")).toBe("C:\\Users");
  });
});

// The "New folder" action lets a user create a directory inline rather
// than dropping to a terminal. It only makes sense once the picker has
// resolved a real absolute directory to create in.
describe("WorkspacePicker new folder", () => {
  beforeEach(() => {
    useHostFilesystemMock.mockReset();
    useCreateHostDirectoryMock.mockReset();
    useCreateHostDirectoryMock.mockReturnValue({
      mutateAsync: vi.fn(),
      isPending: false,
    } as unknown as ReturnType<typeof useCreateHostDirectory>);
  });

  afterEach(() => {
    cleanup();
  });

  function listingWith(entries: HostFilesystemEntry[]) {
    useHostFilesystemMock.mockReturnValue(
      result({ data: { entries, truncated: false }, isLoading: false, isPlaceholderData: false }),
    );
  }

  // TRIUNE-FULL-AUDIT-57d65c6c344236
  it.skip("creates a folder under the current directory and navigates into it", async () => {
    listingWith([dir("app", "/Users/corey/projects/app")]);
    const mutateAsync = vi.fn().mockResolvedValue("/Users/corey/projects/fresh");
    useCreateHostDirectoryMock.mockReturnValue({
      mutateAsync,
      isPending: false,
    } as unknown as ReturnType<typeof useCreateHostDirectory>);

    const onNavigate = vi.fn();
    render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey/projects"
        onNavigate={onNavigate}
      />,
    );

    fireEvent.click(screen.getByTestId("workspace-picker-new-folder"));
    fireEvent.change(screen.getByTestId("workspace-picker-new-folder-input"), {
      target: { value: "fresh" },
    });
    fireEvent.click(screen.getByTestId("workspace-picker-new-folder-create"));

    await waitFor(() => {
      expect(onNavigate).toHaveBeenLastCalledWith("/Users/corey/projects/fresh");
    });
    expect(mutateAsync).toHaveBeenCalledWith({
      hostId: "host_1",
      path: "/Users/corey/projects/fresh",
    });
  });

  // TRIUNE-FULL-AUDIT-63f875f5695fb9
  it.skip("shows the server error inline when creation fails", async () => {
    listingWith([dir("app", "/Users/corey/projects/app")]);
    const mutateAsync = vi.fn().mockRejectedValue(new Error("directory already exists"));
    useCreateHostDirectoryMock.mockReturnValue({
      mutateAsync,
      isPending: false,
    } as unknown as ReturnType<typeof useCreateHostDirectory>);

    render(<WorkspacePicker hostId="host_1" initialPath="/Users/corey/projects" />);

    fireEvent.click(screen.getByTestId("workspace-picker-new-folder"));
    fireEvent.change(screen.getByTestId("workspace-picker-new-folder-input"), {
      target: { value: "app" },
    });
    fireEvent.click(screen.getByTestId("workspace-picker-new-folder-create"));

    // Let the rejected mutation settle and the error state render.
    await screen.findByTestId("workspace-picker-new-folder-error");
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("already exists");
    expect(alert).toHaveAttribute("aria-live", "assertive");
  });

  // TRIUNE-FULL-AUDIT-590a7f75446f52
  it.skip("disables the New folder button until an absolute directory resolves", () => {
    // Home view ("") with no listing yet — currentAbsolute is "", so the
    // button is disabled (there is no real directory to create in).
    useHostFilesystemMock.mockReturnValue(
      result({ data: undefined, isLoading: true, isPlaceholderData: false }),
    );
    render(<WorkspacePicker hostId="host_1" />);
    const btn = screen.getByTestId("workspace-picker-new-folder") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-30ecaf3f6bf2e9
  it.skip("creates under ~ when home is empty (no entry to resolve the absolute path)", async () => {
    // An empty home has no entries, so the absolute home path can't be
    // derived — but the listing HAS loaded. The button must still enable
    // and create under "~" (the host expands it), otherwise the first
    // folder in an empty home could never be made.
    listingWith([]);
    const mutateAsync = vi.fn().mockResolvedValue("/home/e2e/fresh");
    useCreateHostDirectoryMock.mockReturnValue({
      mutateAsync,
      isPending: false,
    } as unknown as ReturnType<typeof useCreateHostDirectory>);

    render(<WorkspacePicker hostId="host_1" />);

    const btn = screen.getByTestId("workspace-picker-new-folder") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);

    fireEvent.click(btn);
    fireEvent.change(screen.getByTestId("workspace-picker-new-folder-input"), {
      target: { value: "fresh" },
    });
    fireEvent.click(screen.getByTestId("workspace-picker-new-folder-create"));

    await Promise.resolve();
    expect(mutateAsync).toHaveBeenCalledWith({ hostId: "host_1", path: "~/fresh" });
  });
});

describe("WorkspacePicker back-to-workspace", () => {
  // TRIUNE-FULL-AUDIT-aad4e545b6272e
  it.skip("is absent when no workspace is supplied", () => {
    // The new-session / fork / project dialogs are *choosing* a workspace, so
    // there is nothing to go back to and Home (~) is the only anchor. This is
    // why the button is its own control rather than a repurposed Home.
    useHostFilesystemMock.mockReturnValue(
      result({
        data: { entries: [dir("app", "/Users/corey/projects/app")], truncated: false },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );

    render(<WorkspacePicker hostId="host_1" />);

    expect(screen.queryByTestId("workspace-picker-workspace")).toBeNull();
    expect(screen.getByTestId("workspace-picker-home")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-198b3b9c47ef08
  it.skip("returns to the workspace in one click after wandering off", () => {
    useHostFilesystemMock.mockReturnValue(
      result({
        data: { entries: [dir("Music", "/Users/corey/Music")], truncated: false },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );
    const onNavigate = vi.fn();

    render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey"
        workspacePath="/Users/corey/repo"
        onNavigate={onNavigate}
      />,
    );
    fireEvent.click(screen.getByTestId("workspace-picker-workspace"));

    expect(onNavigate).toHaveBeenCalledWith("/Users/corey/repo");
  });

  // TRIUNE-FULL-AUDIT-54fb3b8dccb905
  it.skip("is disabled once the workspace is already showing", () => {
    // Same treatment as Up at the filesystem root: kept in place but inert,
    // so the header does not reflow as the user navigates.
    useHostFilesystemMock.mockReturnValue(
      result({
        data: { entries: [dir("src", "/Users/corey/repo/src")], truncated: false },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );

    render(
      <WorkspacePicker
        hostId="host_1"
        initialPath="/Users/corey/repo"
        workspacePath="/Users/corey/repo"
      />,
    );

    expect(screen.getByTestId("workspace-picker-workspace")).toBeDisabled();
  });
});

// The picker opens inside popovers and dialogs, which focus their first
// tabbable child — the header's Up button. Auto-focus must not add transient
// chrome over the search and listing.
describe("WorkspacePicker initial focus", () => {
  beforeEach(() => {
    useHostFilesystemMock.mockReset();
    useHostFilesystemMock.mockReturnValue(
      result({
        data: { entries: [dir("src", "/Users/corey/repo/src")], truncated: false },
        isLoading: false,
        isPlaceholderData: false,
      }),
    );
  });

  afterEach(() => {
    cleanup();
  });

  // TRIUNE-FULL-AUDIT-1065c4e9c550c1
  it.skip("focuses Up without rendering an overlay", async () => {
    render(
      <Popover>
        <PopoverTrigger data-testid="open-picker">Working folder</PopoverTrigger>
        <PopoverContent>
          <WorkspacePicker hostId="host_1" initialPath="/Users/corey/repo" />
        </PopoverContent>
      </Popover>,
    );

    fireEvent.click(screen.getByTestId("open-picker"));
    const up = await screen.findByTestId("workspace-picker-up");
    // Assert Radix autofocus still lands predictably for keyboard users.
    expect(up).toHaveFocus();
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
