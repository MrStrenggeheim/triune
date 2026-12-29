// Modified for Triune.
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_WORKSPACE_TAB,
  defaultWorkspaceTabs,
  normalizeDefaultWorkspaceTab,
  PINNED_WORKSPACE_TABS_STORAGE_KEY,
  readDefaultWorkspaceTab,
  readInitialWorkspaceTab,
  readPinnedWorkspaceTabs,
  writeDefaultWorkspaceTab,
  writePinnedWorkspaceTabs,
} from "./workspaceTabPreferences";

import {
  type SessionWorkspaceState,
  readSessionWorkspaceState,
  writeSessionWorkspaceState,
} from "./sessionWorkspaceState";

const STORAGE_KEY = "triune:default-workspace-tab";

afterEach(() => {
  localStorage.clear();
});

describe("workspaceTabPreferences — read/write", () => {
  // TRIUNE-FULL-AUDIT-18af88cec5844c
  it.skip("persists pins, clears stale selections, and never defaults to an unpinned page", () => {
    expect(readPinnedWorkspaceTabs()).toEqual(defaultWorkspaceTabs);
    writeSessionWorkspaceState("conv", { rightRailTab: "files", open: true });
    writePinnedWorkspaceTabs(["subagents", "github", "github"]);
    expect(readPinnedWorkspaceTabs()).toEqual(["github", "subagents"]);
    expect(readInitialWorkspaceTab()).toBe("github");
    expect(readSessionWorkspaceState("conv")).toEqual({ open: true });

    writeDefaultWorkspaceTab("subagents");
    expect(readInitialWorkspaceTab()).toBe("subagents");
    writePinnedWorkspaceTabs([]);
    expect(readPinnedWorkspaceTabs()).toEqual([]);
    expect(readInitialWorkspaceTab()).toBeNull();

    writePinnedWorkspaceTabs(defaultWorkspaceTabs);
    expect(localStorage.getItem(PINNED_WORKSPACE_TABS_STORAGE_KEY)).toBeNull();
    expect(readPinnedWorkspaceTabs()).toEqual(defaultWorkspaceTabs);
  });

  // TRIUNE-FULL-AUDIT-02d70bee8d677a
  it.skip.each([
    ["invalid-json", defaultWorkspaceTabs],
    ["null", defaultWorkspaceTabs],
    ["{}", defaultWorkspaceTabs],
    ['"files"', defaultWorkspaceTabs],
    ["[]", []],
    ['["unknown"]', []],
    ['["github","unknown","changes","github",null]', ["changes", "github"]],
  ] as const)("reads supported pins from storage: %s", (stored, expected) => {
    localStorage.setItem(PINNED_WORKSPACE_TABS_STORAGE_KEY, stored);
    expect(readPinnedWorkspaceTabs()).toEqual(expected);
  });

  // TRIUNE-FULL-AUDIT-99046d5cbd92c2
  it.skip("preserves an opened page when pinning it and other opened pages when unpinning it again", () => {
    writePinnedWorkspaceTabs(["files", "subagents"]);
    const state: SessionWorkspaceState = {
      rightRailTab: "changes",
      openPanels: ["changes", "github"],
      open: false,
    };
    writeSessionWorkspaceState("conv", state);

    writePinnedWorkspaceTabs(["files", "changes", "subagents"]);
    expect(readSessionWorkspaceState("conv")).toEqual(state);
    writePinnedWorkspaceTabs(["files", "subagents"]);
    expect(readSessionWorkspaceState("conv")).toEqual({ openPanels: ["github"], open: false });
  });

  // TRIUNE-FULL-AUDIT-614a9b1b8a973c
  it.skip("uses a pinned fallback without changing the preferred default or unrelated selections", () => {
    const state: SessionWorkspaceState = {
      rightRailTab: "files",
      selectedFilePath: "README.md",
      openFiles: ["README.md"],
    };
    writeSessionWorkspaceState("conv", state);

    writePinnedWorkspaceTabs(["changes", "github", "subagents"]);

    expect(readDefaultWorkspaceTab()).toBe("files");
    expect(readInitialWorkspaceTab()).toBe("changes");
    expect(readSessionWorkspaceState("conv")).toEqual({
      selectedFilePath: "README.md",
      openFiles: ["README.md"],
    });
    writePinnedWorkspaceTabs(defaultWorkspaceTabs);
    expect(readInitialWorkspaceTab()).toBe("files");
  });

  // TRIUNE-FULL-AUDIT-d6f8b64bdbab78
  it.skip("returns files when nothing is stored", () => {
    expect(readDefaultWorkspaceTab()).toBe(DEFAULT_WORKSPACE_TAB);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-59cb1ee3877d78
  it.skip("stores a non-default tab and clears the key for files", () => {
    writeDefaultWorkspaceTab("subagents");
    expect(readDefaultWorkspaceTab()).toBe("subagents");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("subagents");

    writeDefaultWorkspaceTab("files");
    expect(readDefaultWorkspaceTab()).toBe("files");
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-06f37db28f702c
  it.skip("applies a changed default to existing chats without closing their tabs or changing layout", () => {
    writeSessionWorkspaceState("conv_files", {
      open: true,
      widthPx: 480,
      rightRailTab: "files",
      openFiles: ["README.md"],
      selectedFilePath: "README.md",
    });
    writeSessionWorkspaceState("conv_shell", {
      open: false,
      rightRailTab: "changes",
      openTerminals: ["terminal:main"],
      selectedTerminalKey: "terminal:main",
      openBrowsers: ["browser:one"],
      selectedBrowserId: "browser:one",
    });

    writeDefaultWorkspaceTab("github");

    expect(readDefaultWorkspaceTab()).toBe("github");
    expect(readSessionWorkspaceState("conv_files")).toEqual({
      open: true,
      widthPx: 480,
      openFiles: ["README.md"],
    });
    expect(readSessionWorkspaceState("conv_shell")).toEqual({
      open: false,
      openTerminals: ["terminal:main"],
      openBrowsers: ["browser:one"],
    });

    writeSessionWorkspaceState("conv_files", { rightRailTab: "subagents" });
    writeDefaultWorkspaceTab("github");
    expect(readSessionWorkspaceState("conv_files").rightRailTab).toBe("subagents");

    writeDefaultWorkspaceTab("files");
    expect(readSessionWorkspaceState("conv_files").rightRailTab).toBeUndefined();
  });
});

describe("normalizeDefaultWorkspaceTab", () => {
  // TRIUNE-FULL-AUDIT-8ff5b64abafb00
  it.skip.each(["files", "changes", "github", "subagents"] as const)(
    "passes through %s",
    (value) => {
      expect(normalizeDefaultWorkspaceTab(value)).toBe(value);
    },
  );

  // TRIUNE-FULL-AUDIT-068965d67ead98
  it.skip.each(["browser", "terminals", "todos", "unknown", null, undefined])(
    "maps %s to files",
    (value) => {
      expect(normalizeDefaultWorkspaceTab(value)).toBe("files");
    },
  );
});
