// Modified for Triune.
import { describe, expect, it } from "vitest";
import { updateOverlayToastOffset } from "./updateOverlayInset";

describe("updateOverlayToastOffset", () => {
  // TRIUNE-FULL-AUDIT-76a7f07cfcf781
  it.skip("uses only the normal safe-area offset while the overlay is hidden", () => {
    expect(updateOverlayToastOffset(0)).toBe("calc(1rem + var(--triune-inset-bottom) + 0px)");
  });

  // TRIUNE-FULL-AUDIT-fb04df9a6a5824
  it.skip("reserves the measured card height plus the shell gap", () => {
    expect(updateOverlayToastOffset(180.4)).toBe("calc(1rem + var(--triune-inset-bottom) + 192px)");
  });

  // TRIUNE-FULL-AUDIT-b1e94b8d9581a5
  it.skip("clamps invalid and negative heights", () => {
    expect(updateOverlayToastOffset(Number.NaN)).toContain("+ 0px");
    expect(updateOverlayToastOffset(-20)).toContain("+ 0px");
  });
});
