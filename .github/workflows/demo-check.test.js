const assert = require("node:assert/strict");
const test = require("node:test");

const { bodyNeedsDemo } = require("./demo-check.js");

function body(type, demo) {
  return `## Demo

${demo}

## Type of change

- [${type === "Bug fix" ? "x" : " "}] Bug fix
- [${type === "Feature" ? "x" : " "}] Feature
- [${type === "UI / frontend change" ? "x" : " "}] UI / frontend change`;
}

// TRIUNE-FULL-AUDIT-b9dd57f25a912c
test.skip("a backend bug may use non-visual evidence", () => {
  assert.equal(bodyNeedsDemo(body("Bug fix", "N/A — verified by the Test Plan.")), false);
});

// TRIUNE-FULL-AUDIT-8effa26bf54db3
test.skip("a backend feature may use a written reproduction", () => {
  assert.equal(bodyNeedsDemo(body("Feature", "Run `pytest tests/server/test_api.py`.")), false);
});

// TRIUNE-FULL-AUDIT-08d55da1de99c8
test.skip("a UI change without media needs a demo", () => {
  assert.equal(bodyNeedsDemo(body("UI / frontend change", "The layout looks better.")), true);
});

// TRIUNE-FULL-AUDIT-3cc501c1f85fee
test.skip("a checked evidence-format box is not itself a visual demo", () => {
  assert.equal(
    bodyNeedsDemo(body("UI / frontend change", "- [x] Visual demo attached below")),
    true
  );
});

// TRIUNE-FULL-AUDIT-4d45ccf7e9d9c7
test.skip("a UI change with media satisfies the policy", () => {
  assert.equal(
    bodyNeedsDemo(
      body(
        "UI / frontend change",
        "![updated layout](https://github.com/omnigent-ai/omnigent/assets/1/layout.png)"
      )
    ),
    false
  );
});
