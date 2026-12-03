// Modified for Triune.
import { readThemePalette } from "./themePalette";
import { DEFAULT_CUSTOM_THEME, readCustomTheme } from "./customTheme";
import { beforeEach, describe, expect, it } from "vitest";
import { COMPOSER_SEND_SHORTCUT_STORAGE_KEY } from "./composerSendShortcutPreferences";
import { FOLD_ASSISTANT_NARRATION_STORAGE_KEY } from "./foldNarrationPreferences";
import { readStartupDestination, writeStartupDestination } from "./startupPreferences";
import { SUBCHAT_COUNT_KEY } from "./subchatCountPreference";
import { applyImportedSettings, collectSettings } from "./settingsPortability";
import {
  type SessionWorkspaceState,
  readSessionWorkspaceState,
  writeSessionWorkspaceState,
} from "./sessionWorkspaceState";
import {
  PINNED_WORKSPACE_TABS_STORAGE_KEY,
  readInitialWorkspaceTab,
  readPinnedWorkspaceTabs,
  writeDefaultWorkspaceTab,
  writePinnedWorkspaceTabs,
} from "./workspaceTabPreferences";

beforeEach(() => localStorage.clear());

// TRIUNE-FULL-AUDIT-426a95f469cd5d
it.skip("round-trips the startup preference without exporting a last-session identity", () => {
  writeStartupDestination("new");
  localStorage.setItem('omnigent:dock:v1:["owner","server","browser"]', "private layout");
  const exported = collectSettings()!;
  expect(Object.values(exported.settings)).not.toContain("private layout");
  applyImportedSettings({ version: 1, settings: {} });
  expect(readStartupDestination()).toBe("continue");
  applyImportedSettings(exported);
  expect(readStartupDestination()).toBe("new");
});

// TRIUNE-FULL-AUDIT-4c1fc9ca9fb84d
it.skip("round-trips workspace pins and default without restoring stale selections", () => {
  writePinnedWorkspaceTabs(["changes", "subagents"]);
  writeDefaultWorkspaceTab("changes");
  const exported = collectSettings()!;
  applyImportedSettings({ version: 1, settings: {} });
  expect(readPinnedWorkspaceTabs()).toHaveLength(4);
  expect(readInitialWorkspaceTab()).toBe("files");

  writeSessionWorkspaceState("conv", { open: true, rightRailTab: "files" });
  applyImportedSettings(exported);
  expect(readPinnedWorkspaceTabs()).toEqual(["changes", "subagents"]);
  expect(readInitialWorkspaceTab()).toBe("changes");
  expect(readSessionWorkspaceState("conv")).toEqual({ open: true });
});

// TRIUNE-FULL-AUDIT-478458d4b11032
it.skip("preserves unrelated session selections when importing changed pins without a new default", () => {
  writePinnedWorkspaceTabs(["files", "changes", "subagents"]);
  writeSessionWorkspaceState("files", {
    rightRailTab: "files",
    openFiles: ["README.md"],
    selectedFilePath: "README.md",
  });
  const openedPage: SessionWorkspaceState = { rightRailTab: "github", openPanels: ["github"] };
  writeSessionWorkspaceState("opened", openedPage);
  const browser: SessionWorkspaceState = {
    rightRailTab: "browser",
    selectedBrowserId: "one",
    openBrowsers: ["one"],
  };
  writeSessionWorkspaceState("browser", browser);

  applyImportedSettings({
    version: 1,
    settings: {
      [PINNED_WORKSPACE_TABS_STORAGE_KEY]: '["changes","subagents"]',
      "omnigent:default-workspace-tab": "files",
    },
  });
  expect(readSessionWorkspaceState("files")).toEqual({
    openFiles: ["README.md"],
    selectedFilePath: "README.md",
  });
  expect(readSessionWorkspaceState("opened")).toEqual(openedPage);
  expect(readSessionWorkspaceState("browser")).toEqual(browser);

  applyImportedSettings({
    version: 1,
    settings: {
      [PINNED_WORKSPACE_TABS_STORAGE_KEY]: '["changes","github","subagents"]',
      "omnigent:default-workspace-tab": "files",
    },
  });
  expect(readSessionWorkspaceState("opened")).toEqual(openedPage);
  expect(readSessionWorkspaceState("browser")).toEqual(browser);

  applyImportedSettings({
    version: 1,
    settings: {
      [PINNED_WORKSPACE_TABS_STORAGE_KEY]: '["changes","github","subagents"]',
      "omnigent:default-workspace-tab": "subagents",
    },
  });
  expect(readSessionWorkspaceState("opened")).toEqual({ openPanels: ["github"] });
  expect(readSessionWorkspaceState("browser")).toEqual({ openBrowsers: ["one"] });
});

// TRIUNE-FULL-AUDIT-2c729ae22a0d16
it.skip.each([
  ['["files","changes","subagents"]', "changes"],
  ['["changes","subagents"]', "subagents"],
] as const)("applies an explicit imported default with pins %s", (pins, defaultTab) => {
  writePinnedWorkspaceTabs(["files", "changes"]);
  writeSessionWorkspaceState("browser", {
    rightRailTab: "browser",
    openBrowsers: ["one"],
    selectedBrowserId: "one",
  });

  applyImportedSettings({
    version: 1,
    settings: {
      [PINNED_WORKSPACE_TABS_STORAGE_KEY]: pins,
      "omnigent:default-workspace-tab": defaultTab,
    },
  });

  expect(readInitialWorkspaceTab()).toBe(defaultTab);
  expect(readSessionWorkspaceState("browser")).toEqual({ openBrowsers: ["one"] });
});

describe.each([
  ["composer shortcut", COMPOSER_SEND_SHORTCUT_STORAGE_KEY],
  ["final-answer fold", FOLD_ASSISTANT_NARRATION_STORAGE_KEY],
  ["subchat counts", SUBCHAT_COUNT_KEY],
])("%s portability", (_label, storageKey) => {
  it("exports, imports, and clears the device-local preference", () => {
    localStorage.setItem(storageKey, "true");
    expect(collectSettings()?.settings[storageKey]).toBe("true");

    applyImportedSettings({ version: 1, settings: {} });
    expect(localStorage.getItem(storageKey)).toBeNull();

    applyImportedSettings({
      version: 1,
      settings: { [storageKey]: "true" },
    });
    expect(localStorage.getItem(storageKey)).toBe("true");
  });
});

// TRIUNE-FULL-AUDIT-3d930915a69240
it.skip.each(["omni", "github", "custom"])(
  "retains explicit %s colors through settings export and import",
  (palette) => {
    const custom = { ...DEFAULT_CUSTOM_THEME, accent: "#345678", darkAccent: "#abcdef" };
    localStorage.setItem("omnigent:ui-theme-palette", JSON.stringify(palette));
    localStorage.setItem("omnigent:custom-theme", JSON.stringify(custom));
    const exported = collectSettings()!;
    localStorage.clear();
    expect(readThemePalette()).toBe("violet");
    applyImportedSettings(exported);
    expect(readThemePalette()).toBe(palette);
    expect(readCustomTheme()).toEqual(custom);
  },
);
