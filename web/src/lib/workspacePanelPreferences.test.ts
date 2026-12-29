// Modified for Triune.
import { afterEach, describe, expect, it } from "vitest";
import {
  normalizeWorkspacePanelDefault,
  readDefaultWorkspacePanelOpen,
  readWorkspacePanelDefault,
  WORKSPACE_PANEL_DEFAULT,
  writeDefaultWorkspacePanelOpen,
  writeWorkspacePanelDefault,
} from "./workspacePanelPreferences";

const STORAGE_KEY = "triune:default-workspace-panel";

afterEach(() => {
  localStorage.clear();
});

describe("workspacePanelPreferences — read/write", () => {
  // TRIUNE-FULL-AUDIT-cbb0ce2798b7a9
  it.skip("returns collapsed when nothing is stored", () => {
    expect(readWorkspacePanelDefault()).toBe(WORKSPACE_PANEL_DEFAULT);
    expect(readDefaultWorkspacePanelOpen()).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-08298d279353fb
  it.skip("records the rail's visibility from the collapse/expand toggle", () => {
    writeDefaultWorkspacePanelOpen(false);
    expect(readDefaultWorkspacePanelOpen()).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

    writeDefaultWorkspacePanelOpen(true);
    expect(readDefaultWorkspacePanelOpen()).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toBe("open");
  });

  // TRIUNE-FULL-AUDIT-ffff3d5c18ef58
  it.skip("clears the key for collapsed and stores open", () => {
    writeWorkspacePanelDefault("collapsed");
    expect(readWorkspacePanelDefault()).toBe("collapsed");
    expect(readDefaultWorkspacePanelOpen()).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

    writeWorkspacePanelDefault("open");
    expect(readWorkspacePanelDefault()).toBe("open");
    expect(readDefaultWorkspacePanelOpen()).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toBe("open");
  });
});

describe("normalizeWorkspacePanelDefault", () => {
  // TRIUNE-FULL-AUDIT-07e8891e5b7e7d
  it.skip("passes through valid values", () => {
    expect(normalizeWorkspacePanelDefault("open")).toBe("open");
    expect(normalizeWorkspacePanelDefault("collapsed")).toBe("collapsed");
  });

  // TRIUNE-FULL-AUDIT-75749c1d8bab50
  it.skip("maps unknown, null, and garbage to collapsed", () => {
    expect(normalizeWorkspacePanelDefault("closed")).toBe("collapsed");
    expect(normalizeWorkspacePanelDefault("bogus")).toBe("collapsed");
    expect(normalizeWorkspacePanelDefault(null)).toBe("collapsed");
    expect(normalizeWorkspacePanelDefault(undefined)).toBe("collapsed");
  });
});
