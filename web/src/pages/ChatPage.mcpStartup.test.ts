// Modified for Triune.
// Vitest cases for the MCP startup band's pure line formatter.
import { describe, expect, it } from "vitest";

import { mcpStartingLine } from "./ChatIndicators";

describe("mcpStartingLine", () => {
  // TRIUNE-FULL-AUDIT-01a88f42d344ef
  it.skip("mirrors the Codex TUI header: caps the name list at three", () => {
    // A 20-server config must stay one scannable line, not a paragraph.
    expect(mcpStartingLine(["a", "b", "c", "d", "e"], 20)).toBe(
      "Starting MCP servers (15/20): a, b, c, …",
    );
  });

  // TRIUNE-FULL-AUDIT-402046713cf71a
  it.skip("spells out short lists in full", () => {
    expect(mcpStartingLine(["glean", "safe"], 3)).toBe("Starting MCP servers (1/3): glean, safe");
  });

  // TRIUNE-FULL-AUDIT-800136f4b9d807
  it.skip("uses the singular header for a single-server round", () => {
    expect(mcpStartingLine(["safe"], 1)).toBe("Starting MCP server: safe…");
  });
});
