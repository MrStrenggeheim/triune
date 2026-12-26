// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { expect, it } from "vitest";
import { arrangeDockViews, createDockLayout } from "./dockLayout";
import { collapseDock, dockPresetsFor, fitPlacement, splitEdges } from "./dockViewport";

const tabs = createDockLayout(
  ["chat", "file"].map((id) => ({ id, kind: id, title: id, resource: {} })),
);
const stacked = arrangeDockViews(tabs, "rows");
const portrait = { width: 390, height: 808 };
const short = { width: 390, height: 498 };
const desktop = { width: 1280, height: 864 };

it("keeps implicit phone opens in tabs and uses one available direction for deliberate splits", () => {
  const request = { paneId: "main", edge: "right" } as const;
  expect(fitPlacement(tabs, portrait, request)).toEqual({ paneId: "main" });
  expect(fitPlacement(tabs, portrait, request, true)).toEqual({ paneId: "main", edge: "bottom" });
  expect(fitPlacement(tabs, short, request, true)).toEqual({ paneId: "main" });
  expect(splitEdges(tabs, portrait, "main")).toEqual(["bottom"]);
  expect(splitEdges(stacked, portrait, "main")).toEqual([]);
  expect(dockPresetsFor(tabs, portrait)).toEqual(["rows"]);
  expect(dockPresetsFor(stacked, portrait)).toEqual(["single"]);
  expect(dockPresetsFor(tabs, short)).toEqual([]);
});

it("temporarily collapses rows for a keyboard or rotation and preserves desktop splits", () => {
  expect(collapseDock(stacked, short)).toBe(true);
  expect(collapseDock(stacked, { width: 844, height: 354 })).toBe(true);
  expect(collapseDock(stacked, portrait)).toBe(false);
  const columns = arrangeDockViews(tabs, "columns");
  expect(collapseDock(columns, portrait)).toBe(true);
  expect(collapseDock(columns, desktop)).toBe(false);
  expect(dockPresetsFor(columns, desktop)).toEqual(["single", "columns", "thirds", "rows", "grid"]);
  expect(dockPresetsFor(tabs, { width: 850, height: 400 })).toEqual(["columns"]);
  expect(splitEdges(tabs, desktop, "main")).toEqual(["left", "right", "top", "bottom"]);
});
