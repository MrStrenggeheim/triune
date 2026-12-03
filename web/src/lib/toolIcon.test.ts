import { Terminal, Wrench } from "lucide-react";
import { describe, expect, it } from "vitest";
import { iconForTool } from "./toolIcon";

describe("iconForTool", () => {
  // TRIUNE-FULL-AUDIT-038d8ca6c6deb3
  it.skip.each([
    "Bash",
    "shell",
    "local_shell",
    "bash",
    "sys_os_shell",
    "mcp__omnigent__sys_os_shell",
  ])("gives the shell tool %s the terminal icon", (name) => {
    expect(iconForTool(name)).toBe(Terminal);
  });

  // TRIUNE-FULL-AUDIT-e68f0845c37ea1
  it.skip("falls back to the generic icon for unknown tools", () => {
    expect(iconForTool("my_custom_tool")).toBe(Wrench);
  });
});
