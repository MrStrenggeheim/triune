// Modified for Triune.
import { afterEach, describe, expect, it } from "vitest";
import {
  clearOptimisticTitles,
  getOptimisticTitle,
  recordOptimisticTitle,
  synthesizeOptimisticTitle,
} from "./optimisticTitles";

afterEach(() => {
  clearOptimisticTitles();
});

describe("synthesizeOptimisticTitle", () => {
  // TRIUNE-FULL-AUDIT-72235968afca82
  it.skip("collapses whitespace and newlines into one line", () => {
    expect(synthesizeOptimisticTitle("  read the README\n\nand   refactor\tit ")).toBe(
      "read the README and refactor it",
    );
  });

  // TRIUNE-FULL-AUDIT-175ca10dae3d5a
  it.skip("drops attachment-marker lines so paths never become the title", () => {
    expect(
      synthesizeOptimisticTitle(
        "[Attached: /tmp/notes.md]\n[Attached file: /tmp/x.png]\nsummarize",
      ),
    ).toBe("summarize");
    expect(synthesizeOptimisticTitle("[Attachment foo.png could not be loaded]\ndescribe it")).toBe(
      "describe it",
    );
  });

  // TRIUNE-FULL-AUDIT-7831f8f2eed9dc
  it.skip("returns null when no usable text remains", () => {
    expect(synthesizeOptimisticTitle("   \n\t ")).toBeNull();
    expect(synthesizeOptimisticTitle("[Attached: /tmp/only.md]")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-5a559d3efd0893
  it.skip("keeps titles at or under the limit untouched", () => {
    const exact = "x".repeat(60);
    expect(synthesizeOptimisticTitle(exact)).toBe(exact);
  });

  // TRIUNE-FULL-AUDIT-1b0890cec893c9
  it.skip("truncates beyond the limit with an ellipsis at 60 chars total", () => {
    const title = synthesizeOptimisticTitle("a".repeat(70));
    expect(title).toBe("a".repeat(59) + "…");
    expect([...(title ?? "")]).toHaveLength(60);
  });

  // TRIUNE-FULL-AUDIT-4b3f378272c167
  it.skip("trims trailing whitespace before the ellipsis", () => {
    // 58 letters + 2 spaces + more text: the raw cut lands mid-gap, and the
    // server rstrips before appending the ellipsis.
    const title = synthesizeOptimisticTitle(`${"a".repeat(58)}  ${"b".repeat(10)}`);
    expect(title).toBe("a".repeat(58) + "…");
  });

  // TRIUNE-FULL-AUDIT-773245df9c244f
  it.skip("counts code points, not UTF-16 units, so emoji don't split", () => {
    const title = synthesizeOptimisticTitle("🚀".repeat(70));
    expect([...(title ?? "")]).toHaveLength(60);
    expect(title?.endsWith("…")).toBe(true);
  });
});

describe("recordOptimisticTitle", () => {
  // TRIUNE-FULL-AUDIT-97ebe796b9fea1
  it.skip("stores the synthesized title under the conversation id", () => {
    recordOptimisticTitle("conv_1", "  fix the flaky test  ");
    expect(getOptimisticTitle("conv_1")).toBe("fix the flaky test");
  });

  // TRIUNE-FULL-AUDIT-2b0d5e996bbdaf
  it.skip("records nothing when the prompt has no usable text", () => {
    recordOptimisticTitle("conv_2", "  \n ");
    recordOptimisticTitle("conv_3", "[Attached: /tmp/only.md]");
    expect(getOptimisticTitle("conv_2")).toBeUndefined();
    expect(getOptimisticTitle("conv_3")).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-4313312f80d8c3
  it.skip("clears all entries at once", () => {
    recordOptimisticTitle("conv_1", "one");
    recordOptimisticTitle("conv_2", "two");
    clearOptimisticTitles();
    expect(getOptimisticTitle("conv_1")).toBeUndefined();
    expect(getOptimisticTitle("conv_2")).toBeUndefined();
  });
});
