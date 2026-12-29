// Modified for Triune.
import { describe, expect, it } from "vitest";
import { formatPreview } from "./previewFormat";

describe("formatPreview — bare JSON", () => {
  // TRIUNE-FULL-AUDIT-ab1247d4a2e22e
  it.skip("pretty-prints valid JSON with two-space indent", () => {
    const out = formatPreview('{"command": "ls -la", "timeout": 5000}');
    expect(out).toBe('{\n  "command": "ls -la",\n  "timeout": 5000\n}');
  });

  // TRIUNE-FULL-AUDIT-56040af2dd6cc6
  it.skip("pretty-prints a top-level array", () => {
    // `json.dumps` of a list produces a bare `[...]` preview, so the
    // `[`-dispatch branch must format too — not just objects.
    const out = formatPreview('[{"role": "user"}, {"role": "assistant"}]');
    expect(out).toBe('[\n  {\n    "role": "user"\n  },\n  {\n    "role": "assistant"\n  }\n]');
  });

  // TRIUNE-FULL-AUDIT-fb56f8beb806b5
  it.skip("returns empty string for whitespace-only input", () => {
    expect(formatPreview("   \n  ")).toBe("");
  });

  // TRIUNE-FULL-AUDIT-d0959c13d58f4c
  it.skip("passes plain text through unchanged", () => {
    // Free-form previews (shell commands, questions) must not be
    // mangled by the JSON paths.
    expect(formatPreview("rm -rf /tmp/cache")).toBe("rm -rf /tmp/cache");
    expect(formatPreview("Proceed (or not)?")).toBe("Proceed (or not)?");
  });

  // TRIUNE-FULL-AUDIT-cbb30024eb66ef
  it.skip("reindents truncated JSON instead of falling back to one line", () => {
    // The server caps content_preview at 1024 chars, so JSON often
    // arrives cut off mid-token and JSON.parse fails. The reindenter
    // must still break it across lines — the old behavior (raw
    // single-line fallback) is exactly the unreadable case this
    // module exists to fix.
    const truncated = '{"file_path": "/tmp/a.txt", "content": "abc';
    const out = formatPreview(truncated);
    expect(out).toBe('{\n  "file_path": "/tmp/a.txt",\n  "content": "abc');
  });

  // TRIUNE-FULL-AUDIT-af4c4d4553a0b5
  it.skip("does not break lines on structural characters inside strings", () => {
    // Braces/commas/brackets inside string values are content, not
    // structure. A scanner that ignores string state would explode
    // this onto bogus lines.
    const out = formatPreview('{"code": "if (a) { b(x, y); }"');
    expect(out).toBe('{\n  "code": "if (a) { b(x, y); }"');
  });

  // TRIUNE-FULL-AUDIT-26abb14b9cd104
  it.skip("tracks escaped quotes when reindenting", () => {
    // `\"` must not terminate the string state — if it did, the `,`
    // after it would be treated as structural and get a line break.
    const out = formatPreview('{"msg": "say \\"hi\\", then stop"');
    expect(out).toBe('{\n  "msg": "say \\"hi\\", then stop"');
  });

  // TRIUNE-FULL-AUDIT-66f206141977b7
  it.skip("keeps empty containers compact when reindenting", () => {
    // `{}` / `[]` should not become a `{`-newline-`}` sandwich.
    const out = formatPreview('{"args": [], "env": {}, "x": 1');
    expect(out).toBe('{\n  "args": [],\n  "env": {},\n  "x": 1');
  });

  // TRIUNE-FULL-AUDIT-3a1156e5b6507e
  it.skip("indents nested structures by depth when reindenting", () => {
    const out = formatPreview('{"a": {"b": [1, 2');
    expect(out).toBe('{\n  "a": {\n    "b": [\n      1,\n      2');
  });
});

describe("formatPreview — ToolName({...}) wrapper", () => {
  // TRIUNE-FULL-AUDIT-01a0a4c893f7e6
  it.skip("pretty-prints the JSON body of an intact tool-call preview", () => {
    // The claude-native / claude-sdk permission hooks emit
    // `f"{tool_name}({json})"` — the name must survive and the body
    // must be indented like bare JSON.
    const out = formatPreview('Bash({"command": "ls", "timeout": 5})');
    expect(out).toBe('Bash({\n  "command": "ls",\n  "timeout": 5\n})');
  });

  // TRIUNE-FULL-AUDIT-d302449f849789
  it.skip("formats a truncated body without inventing a closing paren", () => {
    // The 1024-char cap can eat the trailing `)` (and part of the
    // JSON). The output must stay verbatim-truncated — appending a
    // `)` would misrepresent what the server sent.
    const out = formatPreview('Write({"file_path": "/tmp/a", "content": "abc');
    expect(out).toBe('Write({\n  "file_path": "/tmp/a",\n  "content": "abc');
    expect(out.endsWith(")")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-64c62291a8c241
  it.skip("keeps empty-args tool calls compact", () => {
    // `Edit({})` is a real producer shape (no args yet); a multi-line
    // render of an empty object is pure noise.
    expect(formatPreview("Edit({})")).toBe("Edit({})");
  });

  // TRIUNE-FULL-AUDIT-fa58e039f54ab1
  it.skip("supports MCP-style tool names with dashes and underscores", () => {
    const out = formatPreview('mcp__chrome-devtools__click({"uid": "n1"})');
    expect(out).toBe('mcp__chrome-devtools__click({\n  "uid": "n1"\n})');
  });

  // TRIUNE-FULL-AUDIT-a778e506b52551
  it.skip("pretty-prints a tool call whose body is an array", () => {
    // Rare but reachable: a tool input serialized as a JSON array
    // rather than an object. The body-dispatch must accept `[` too.
    const out = formatPreview('TodoWrite(["buy milk", "walk dog"])');
    expect(out).toBe('TodoWrite([\n  "buy milk",\n  "walk dog"\n])');
  });

  // TRIUNE-FULL-AUDIT-808fc7cd2a7869
  it.skip("leaves call-shaped text with a non-JSON body unchanged", () => {
    // e.g. the AskUserQuestion fallback card can receive garbage
    // inside the parens; rewriting it would only obscure the raw
    // payload the user needs to see.
    const garbage = "AskUserQuestion(<TRUNCATED-GARBAGE>";
    expect(formatPreview(garbage)).toBe(garbage);
  });
});
