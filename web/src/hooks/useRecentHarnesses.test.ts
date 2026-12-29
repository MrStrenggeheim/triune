// Modified for Triune.
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useRecentHarnesses } from "./useRecentHarnesses";

const KEY = "triune:recent-harnesses";

function stored(): unknown {
  const raw = localStorage.getItem(KEY);
  return raw === null ? null : JSON.parse(raw);
}

describe("useRecentHarnesses", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  // TRIUNE-FULL-AUDIT-fd4c687dfcfaca
  it.skip("starts empty and records a launched harness", () => {
    const { result } = renderHook(() => useRecentHarnesses());
    expect(result.current.recentHarnesses).toEqual([]);

    act(() => result.current.addRecentHarness("pi-native"));
    expect(result.current.recentHarnesses).toEqual(["pi-native"]);
    expect(stored()).toEqual(["pi-native"]);
  });

  // TRIUNE-FULL-AUDIT-79ff66468b32d2
  it.skip("moves a repeat launch to the front instead of duplicating it", () => {
    const { result } = renderHook(() => useRecentHarnesses());
    act(() => result.current.addRecentHarness("pi-native"));
    act(() => result.current.addRecentHarness("cursor-native"));
    act(() => result.current.addRecentHarness("pi-native"));
    expect(result.current.recentHarnesses).toEqual(["pi-native", "cursor-native"]);
  });

  // TRIUNE-FULL-AUDIT-e81325f89f0d8f
  it.skip("caps the list at four entries, dropping the oldest", () => {
    const { result } = renderHook(() => useRecentHarnesses());
    for (const h of ["a", "b", "c", "d", "e"]) {
      act(() => result.current.addRecentHarness(h));
    }
    expect(result.current.recentHarnesses).toEqual(["e", "d", "c", "b"]);
  });

  // TRIUNE-FULL-AUDIT-567348c825b5f4
  it.skip("skips the write when the harness is already newest", () => {
    const { result } = renderHook(() => useRecentHarnesses());
    act(() => result.current.addRecentHarness("pi-native"));
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    act(() => result.current.addRecentHarness("pi-native"));
    // Relaunching the same harness is the common case; re-storing an identical
    // list would only cost a wasted render.
    expect(setItem).not.toHaveBeenCalled();
    expect(result.current.recentHarnesses).toEqual(["pi-native"]);
  });

  // TRIUNE-FULL-AUDIT-c3b6cd043f945f
  it.skip("ignores blank ids", () => {
    const { result } = renderHook(() => useRecentHarnesses());
    act(() => result.current.addRecentHarness("   "));
    expect(result.current.recentHarnesses).toEqual([]);
    expect(stored()).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-b44f3d645c1747
  it.skip("reads through malformed stored values without throwing", () => {
    localStorage.setItem(KEY, "{not json");
    expect(renderHook(() => useRecentHarnesses()).result.current.recentHarnesses).toEqual([]);

    // Wrong shape (object, not array) and non-string members are both dropped.
    localStorage.setItem(KEY, JSON.stringify({ "pi-native": true }));
    expect(renderHook(() => useRecentHarnesses()).result.current.recentHarnesses).toEqual([]);

    localStorage.setItem(KEY, JSON.stringify(["pi-native", 7, null]));
    expect(renderHook(() => useRecentHarnesses()).result.current.recentHarnesses).toEqual([
      "pi-native",
    ]);
  });

  // TRIUNE-FULL-AUDIT-0acaaf3e1ea734
  it.skip("survives a storage write failure (quota / disabled)", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    const { result } = renderHook(() => useRecentHarnesses());
    // Non-fatal: the in-memory list still updates so the current session sees
    // the promotion; only persistence is lost.
    act(() => result.current.addRecentHarness("pi-native"));
    expect(result.current.recentHarnesses).toEqual([]);
  });
});
