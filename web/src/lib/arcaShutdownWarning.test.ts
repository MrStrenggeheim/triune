import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isArcaHost } from "./arcaHost";
import {
  dateKey,
  dismissToday,
  isArcaWarningStorageKey,
  isDismissedToday,
  isWarnedToday,
  isWarningWindow,
  markWarnedToday,
  offersWorkweek,
  resetArcaWarningStorageForTests,
} from "./arcaShutdownWarning";

const MON_459PM = new Date(2026, 9, 5, 16, 59);
const MON_5PM = new Date(2026, 9, 5, 17, 0);
const WED_5PM = new Date(2026, 9, 7, 17, 0);
const THU_5PM = new Date(2026, 9, 8, 17, 0);

beforeEach(() => {
  localStorage.clear();
  resetArcaWarningStorageForTests();
});
afterEach(() => vi.restoreAllMocks());

describe("Arca shutdown rules", () => {
  // TRIUNE-FULL-AUDIT-031a8a5a445730
  it.skip("listens only to Arca warning and host-id storage changes", () => {
    expect(isArcaWarningStorageKey("omnigent:arca-shutdown:warned")).toBe(true);
    expect(isArcaWarningStorageKey("omnigent:arca-host-id")).toBe(true);
    expect(isArcaWarningStorageKey("unrelated-setting")).toBe(false);
    expect(isArcaWarningStorageKey("omnigent:arca-shutdown:opted-out")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-1155cd3b8fc883
  it.skip("warns at 17:00 on weekdays through late evening, but not on weekends", () => {
    expect(isWarningWindow(MON_459PM)).toBe(false);
    expect(isWarningWindow(MON_5PM)).toBe(true);
    expect(isWarningWindow(new Date(2026, 9, 9, 23, 30))).toBe(true);
    expect(isWarningWindow(new Date(2026, 9, 10, 17, 0))).toBe(false);
    expect(isWarningWindow(new Date(2026, 9, 11, 17, 0))).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-ff07361c62d2e6
  it.skip("offers workweek only Monday through Wednesday", () => {
    expect(offersWorkweek(MON_5PM)).toBe(true);
    expect(offersWorkweek(WED_5PM)).toBe(true);
    expect(offersWorkweek(THU_5PM)).toBe(false);
    expect(offersWorkweek(new Date(2026, 9, 9, 17, 0))).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-44911941f4dd71
  it.skip("recognizes seeded names and stored ids but excludes renamed and arclet names", () => {
    expect(isArcaHost({ host_id: "a", name: "jackson's arca" }, null)).toBe(true);
    expect(isArcaHost({ host_id: "a", name: "renamed" }, "a")).toBe(true);
    expect(isArcaHost({ host_id: "a", name: "renamed" }, null)).toBe(false);
    expect(isArcaHost({ host_id: "a", name: "jackson's arclet" }, null)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-8230e24b3c7a9b
  it.skip("uses the local date and resets daily keys at midnight", () => {
    const monday = new Date(2026, 9, 5, 23, 59);
    const tuesday = new Date(2026, 9, 6, 0, 0);
    expect(dateKey(monday)).toBe("2026-10-05");
    expect(dateKey(tuesday)).toBe("2026-10-06");
    dismissToday(monday);
    markWarnedToday(monday);
    expect(isDismissedToday(monday)).toBe(true);
    expect(isWarnedToday(monday)).toBe(true);
    expect(isDismissedToday(tuesday)).toBe(false);
    expect(isWarnedToday(tuesday)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-dfe0a98294024e
  it.skip("keeps choices in this tab when localStorage is unavailable", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    dismissToday(MON_5PM);
    markWarnedToday(MON_5PM);
    expect(isDismissedToday(MON_5PM)).toBe(true);
    expect(isWarnedToday(MON_5PM)).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-d89c287fc4faee
  it.skip("prefers an in-memory write over an older stored day", () => {
    localStorage.setItem("omnigent:arca-shutdown:warned", "2026-10-05");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    const tuesday = new Date(2026, 9, 6, 17, 0);
    markWarnedToday(tuesday);
    expect(isWarnedToday(tuesday)).toBe(true);
  });
});
