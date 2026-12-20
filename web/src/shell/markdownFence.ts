// Modified for Triune.
// A code fence that safely wraps `body`: one more backtick than the longest
// run inside it, and at least three. Shared by the code-block markdown
// serializer and the mermaid preview so the two can't drift.
export function fenceForBody(body: string): string {
  const ticks = [...body.matchAll(/`+/g)].reduce((n, m) => Math.max(n, m[0].length), 2) + 1;
  return "`".repeat(ticks);
}

interface MarkdownNode {
  type: string;
  tagName?: string;
  value?: string;
  position?: { end: { offset?: number } };
  children?: MarkdownNode[];
}

// Markdown adds a single LF after each code body, even when the closing fence follows CRLF.
export function preserveFenceEnding() {
  return (tree: MarkdownNode, file: { value: unknown }) => {
    const source = String(file.value);
    if (!source.includes("\r\n")) return;
    function visit(node: MarkdownNode) {
      if (node.tagName !== "pre" || node.children?.[0]?.tagName !== "code") {
        node.children?.forEach(visit);
        return;
      }
      const end = node.position?.end.offset;
      const text = node.children[0].children?.[0];
      if (end === undefined || text?.type !== "text" || !text.value?.endsWith("\n")) return;
      const start = source.lastIndexOf("\n", end - 1);
      if (
        source[start - 1] === "\r" &&
        /^ {0,3}(`{3,}|~{3,})[ \t]*$/.test(source.slice(start + 1, end))
      ) {
        text.value = text.value.slice(0, -1) + "\r\n";
      }
    }
    visit(tree);
  };
}
