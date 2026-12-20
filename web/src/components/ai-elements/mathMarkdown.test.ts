// Modified for Triune.
import { describe, expect, it } from "vitest";
import { normalizeExplicitMathDelimiters } from "./mathMarkdown";

it.each([
  ["```", "```literal", "\n"],
  ["~~~", "  ~~~~ \t literal", "\r\n"],
  ["````", "```", "\n"],
])("preserves math after %s lookalike %s through the real closing line", (marker, literal, eol) => {
  const code = [
    marker + "triune-svg",
    "<svg><text><![CDATA[",
    literal,
    String.raw`\(x\) and \[y\]`,
    "]]></text></svg>",
  ].join(eol);
  expect(normalizeExplicitMathDelimiters(code)).toBe(code);
  const closed = code + eol + "   " + marker + marker[0] + " \t" + eol;
  expect(normalizeExplicitMathDelimiters(closed + "\\(z\\)")).toBe(closed + "$$z$$");
});

describe("normalizeExplicitMathDelimiters — dollar handling", () => {
  // TRIUNE-FULL-AUDIT-d731e590f5c30b
  it.skip("converts TeX delimiters to double dollars outside code", () => {
    expect(normalizeExplicitMathDelimiters("area is \\(a^2\\)")).toBe("area is $$a^2$$");
    expect(normalizeExplicitMathDelimiters("\\[a+b\\]")).toBe("$$a+b$$");
  });

  // TRIUNE-FULL-AUDIT-d4888678413b47
  it.skip("leaves currency verbatim — a lone dollar is prose, not a delimiter", () => {
    expect(normalizeExplicitMathDelimiters("it costs $5 or $10")).toBe("it costs $5 or $10");
    // The reported bug: paired-up rate figures turned the prose between them
    // into math. `$/PR` is the shape no escaping heuristic caught — a `$`
    // before a slash. Nothing here may be escaped or rewritten.
    const rates = "$/PR versus $/session, a 60% saving";
    expect(normalizeExplicitMathDelimiters(rates)).toBe(rates);
  });

  // TRIUNE-FULL-AUDIT-fb71e0bf730ea8
  it.skip("leaves shell-style env-var references verbatim", () => {
    expect(normalizeExplicitMathDelimiters("Set $LLM_API_KEY")).toBe("Set $LLM_API_KEY");
    const unresolved =
      "Unresolved environment variable '$LLM_API_KEY' referenced by 'env:LLM_API_KEY'. " +
      "Set $LLM_API_KEY or $OMNIGENT_LLM_API_KEY in the environment.";
    expect(normalizeExplicitMathDelimiters(unresolved)).toBe(unresolved);
  });

  // TRIUNE-FULL-AUDIT-033834a2f2219e
  it.skip("leaves braced env-var references verbatim", () => {
    expect(normalizeExplicitMathDelimiters("use ${OMNIGENT_LLM_API_KEY} here")).toBe(
      "use ${OMNIGENT_LLM_API_KEY} here",
    );
    expect(normalizeExplicitMathDelimiters("value ${A} here")).toBe("value ${A} here");
  });

  // TRIUNE-FULL-AUDIT-22932fbe118b38
  it.skip("leaves a single-dollar span verbatim, whatever it contains", () => {
    // None of these are math delimiters any more, so the text passes through
    // untouched and renders as the literal characters the agent wrote.
    expect(normalizeExplicitMathDelimiters("the $A + B$ span")).toBe("the $A + B$ span");
    expect(normalizeExplicitMathDelimiters("the $FOOBar$ span")).toBe("the $FOOBar$ span");
    expect(normalizeExplicitMathDelimiters("the value $x + y$ holds")).toBe(
      "the value $x + y$ holds",
    );
  });

  // TRIUNE-FULL-AUDIT-12c1311c19f9c0
  it.skip("still converts delimiters after prose dollars", () => {
    // A lone `$` must not flip the math-span state, or the conversion below it
    // would be suppressed for the rest of the message.
    expect(normalizeExplicitMathDelimiters("costs $5, so \\(x + 1\\)")).toBe(
      "costs $5, so $$x + 1$$",
    );
  });

  // TRIUNE-FULL-AUDIT-a442574390343a
  it.skip("leaves dollars inside inline code verbatim", () => {
    expect(normalizeExplicitMathDelimiters("`$LLM_API_KEY`")).toBe("`$LLM_API_KEY`");
  });
});

// TRIUNE-FULL-AUDIT-8812647c57df84
it.skip("protects absolute-value bars in table formulas while retaining code and ordinary cell separators", () => {
  const markdown = String.raw`| Choice | Meaning |
| --- | --- |
| Absolute: $$|\hat y-y|$$ | Linear |
| Explicit: \( |x| \) | Magnitude |
| Code: \`|x|\` | Literal |`;
  const normalized = normalizeExplicitMathDelimiters(markdown);
  expect(normalized).toContain(String.raw`$$\vert \hat y-y\vert $$`);
  expect(normalized).toContain(String.raw`$$ \vert x\vert  $$`);
  expect(normalized).toContain(String.raw`| Code: \`|x|\` | Literal |`);
});
