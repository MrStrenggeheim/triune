import { describe, expect, it } from "vitest";
import { inlineComposerLinks } from "./composerLinks";
import { inlineMentionToken } from "./composerMentions";

describe("inlineComposerLinks", () => {
  it("keeps exact original spans and readable labels for different link forms", () => {
    const markdown = '[A document](<https://docs.example/a)b?raw=%2F#s.> "Optional title")';
    const angle = "<HTTPS://example.test/guide?q=a%20b#Start>";
    const bare = "https://example.test/a_(b)";
    const text = `😀 (${bare}). See ${markdown} and ${angle}.`;
    expect(inlineComposerLinks(text)).toEqual([
      { start: text.indexOf(bare), token: bare, href: bare, label: "example.test/a_(b)" },
      {
        start: text.indexOf(markdown),
        token: markdown,
        href: "https://docs.example/a)b?raw=%2F#s.",
        label: "A document",
      },
      {
        start: text.indexOf(angle),
        token: angle,
        href: "HTTPS://example.test/guide?q=a%20b#Start",
        label: "example.test",
      },
    ]);
  });

  it("commits explicit syntax immediately and keeps an unfinished bare suffix editable", () => {
    const href = "https://example.test/path?x=1#keep";
    expect(inlineComposerLinks(href, false)).toEqual([]);
    expect(inlineComposerLinks(`${href} `, false)[0]?.href).toBe(href);
    expect(inlineComposerLinks(`(${href})`, false)[0]?.href).toBe(href);
    expect(inlineComposerLinks(`<${href}>`, false)[0]?.href).toBe(href);
    expect(inlineComposerLinks(`[Label](${href})`, false)[0]?.label).toBe("Label");
    expect(inlineComposerLinks(`[Label](${href}`)).toEqual([]);
  });

  it.each([".", ")", "?q=1#end!", "/%2e"])(
    "keeps all of a standalone clipboard URL ending in %s",
    (ending) => {
      const href = `https://example.test/path${ending}`;
      expect(inlineComposerLinks(href)).toMatchObject([{ start: 0, token: href, href }]);
    },
  );

  it("leaves prose punctuation outside a bare link and preserves query and fragment suffixes", () => {
    const plain = "https://example.test/a";
    const query = "https://example.test/a?x=1&z=2#end.";
    expect(
      inlineComposerLinks(`See (${plain}), ${plain}; ${query} `).map((link) => link.href),
    ).toEqual([plain, plain, query]);
  });

  it("skips code, fences, mention tokens, images and unsuitable destinations", () => {
    const skipped = "https://example.test/skip";
    const kept = "https://example.test/keep";
    const mention = inlineMentionToken({ path: skipped, isDir: false });
    const text = [
      `\`\`some \` ${skipped}\`\``,
      `\`\`\`sh\n${skipped}\n\`\`\``,
      `> ~~~~\n> ${skipped}\n> ~~~~`,
      mention,
      `[${mention}](${skipped})`,
      `![image](${skipped})`,
      "[relative](/workspace) [bad](javascript:alert(1))",
      "http://user:password@example.test http:///example.test https://",
      kept,
    ].join("\n");
    expect(inlineComposerLinks(text).map((link) => link.href)).toEqual([kept]);
    expect(inlineComposerLinks(`${mention}${kept}`)[0]?.start).toBe(mention.length);
    expect(inlineComposerLinks(`~~~\n${skipped}`)).toEqual([]);
    expect(inlineComposerLinks(`\`\`\` ${skipped} \`\`\` then ${kept}`)[0]?.href).toBe(kept);
  });

  it("matches the chat pull request caption and keeps authored Markdown labels", () => {
    const href = "https://github.com/org/repo/pull/42?tab=files#diff";
    expect(inlineComposerLinks(href)[0]?.label).toBe("repo#42");
    expect(inlineComposerLinks(`[Review this](${href})`)[0]?.label).toBe("Review this");
  });

  it("keeps short paths and uses the complete host and explicit port for long raw URLs", () => {
    expect(inlineComposerLinks("https://example.test/guide")[0]?.label).toBe("example.test/guide");
    const href = "https://docs.google.com:443/presentation/d/long-slide-id/edit?tab=t.0#slide=id";
    expect(inlineComposerLinks(href)).toEqual([
      { start: 0, token: href, href, label: "docs.google.com:443" },
    ]);
  });

  it("handles long URLs and large drafts with unmatched backtick runs", () => {
    const href = `https://example.test/${"long/".repeat(10_000)}?q=%2B#here`;
    const longDraft = Array.from({ length: 500 }, (_, index) => "`".repeat(index + 1)).join("x");
    const text = `prefix${longDraft} ${href} `;
    expect(inlineComposerLinks(text)[0]).toEqual({
      start: text.indexOf(href),
      token: href,
      href,
      label: "example.test",
    });
  });
});
