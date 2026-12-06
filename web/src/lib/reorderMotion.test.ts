import { expect, it } from "vitest";
import { cloneDragFace } from "./dragFace";
import { reorderOffset } from "./reorderMotion";

it.each([
  { source: 0, target: 3, shifts: [0, -1, -1, 0] },
  { source: 2, target: 0, shifts: [1, 1, 1, 0] },
  { source: 1, target: -1, shifts: [0, 0, -1, -1] },
  { source: -1, target: 3, shifts: [0, 0, 0, 1] },
  { source: -1, target: -1, shifts: [0, 0, 0, 0] },
])(
  "projects list positions and the trailing control for $source → $target",
  ({ source, target, shifts }) => {
    expect(shifts.map((_, index) => reorderOffset(index, source, target))).toEqual(shifts);
  },
);

it("preserves the source controls while making a noninteractive visual copy", () => {
  const row = document.createElement("div");
  row.id = "row";
  row.innerHTML = '<button id="pin" aria-pressed="true">Pin</button>';
  const copy = cloneDragFace(row);
  expect(copy.inert).toBe(true);
  expect(copy.id).toBe("");
  expect(copy.querySelector("[id]")).toBeNull();
  expect(copy.querySelector("button")?.getAttribute("aria-pressed")).toBe("true");
  expect(row.querySelector("#pin")).not.toBeNull();
});
