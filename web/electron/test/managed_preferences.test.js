// Modified for Triune.
"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  MAX_SERVER_URLS,
  SERVER_URLS_KEY,
  excludingManagedServers,
  getManagedServerNames,
  getManagedServerUrls,
  parseManagedServerUrls,
} = require("../src/managed_preferences");

describe("managed server preferences", () => {
  it("accepts HTTPS presets and rejects a list containing embedded credentials", () => {
    const url = "https://team.example/tools/";
    assert.deepEqual(parseManagedServerUrls([url]), [url]);
    assert.deepEqual(parseManagedServerUrls([url + "?triuneServerName=Team"]), [url]);
    for (const suffix of [
      "?o=42",
      "?triuneServerName=Team&token=secret",
      "#secret",
      "../root",
      "c/123",
    ]) {
      assert.deepEqual(parseManagedServerUrls([url + suffix]), []);
    }
    assert.deepEqual(parseManagedServerUrls(["http://localhost/team"]), []);
    assert.deepEqual(excludingManagedServers([url, url + "other"], [url]), [url + "other"]);
    assert.deepEqual(parseManagedServerUrls([url, "https://user:pass@team.example/"]), []);
  });

  // TRIUNE-FULL-AUDIT-2608a5e56de53a
  it.skip("reads the macOS serverUrls array and preserves configured paths", () => {
    const calls = [];
    const urls = getManagedServerUrls({
      platform: "darwin",
      getUserDefault: (...args) => {
        calls.push(args);
        return [
          "triune.example.com",
          "https://workspace.example.com/ml/triune?triuneServerName=Team",
        ];
      },
    });

    assert.deepEqual(calls, [[SERVER_URLS_KEY, "array"]]);
    assert.deepEqual(urls, [
      "https://triune.example.com/",
      "https://workspace.example.com/ml/triune",
    ]);
  });

  // TRIUNE-AUDIT-20261203-009
  it.skip("does not read macOS preferences on other platforms", () => {
    let reads = 0;
    const urls = getManagedServerUrls({
      platform: "win32",
      getUserDefault: () => {
        reads += 1;
        return ["https://triune.example.com"];
      },
    });

    assert.deepEqual(urls, []);
    assert.equal(reads, 0);
  });

  // TRIUNE-FULL-AUDIT-fc9388d50315d4
  it.skip("deduplicates by origin while keeping the first configured URL", () => {
    assert.deepEqual(
      parseManagedServerUrls([
        "https://workspace.example.com/ml/triune",
        "https://workspace.example.com/another-mount",
        "https://other.example.com",
      ]),
      ["https://workspace.example.com/ml/triune", "https://other.example.com/"],
    );
  });

  // TRIUNE-FULL-AUDIT-cf28c6409e5b2c
  it.skip("rejects an invalid configuration as a whole", () => {
    assert.deepEqual(parseManagedServerUrls("https://triune.example.com"), []);
    assert.deepEqual(
      parseManagedServerUrls(["https://valid.example.com", "http://insecure.example.com"]),
      [],
    );
    assert.deepEqual(
      parseManagedServerUrls(Array.from({ length: MAX_SERVER_URLS + 1 }, (_, i) => `host${i}.com`)),
      [],
    );
  });

  it("fails closed when NSUserDefaults cannot be read", () => {
    assert.deepEqual(
      getManagedServerUrls({
        platform: "darwin",
        getUserDefault: () => {
          throw new Error("NSUserDefaults unavailable");
        },
      }),
      [],
    );
  });

  // TRIUNE-FULL-AUDIT-4801cdc63c7eb0
  it.skip("reads display names from an triuneServerName query parameter", () => {
    const calls = [];
    const getUserDefault = (...args) => {
      calls.push(args);
      return [
        "https://workspace.example.com/?triuneServerName=%20Team%20A%20",
        "https://other.example.com/ml?triuneServerName=",
        "plain.example.com",
      ];
    };
    // The parameter never reaches the server URL.
    assert.deepEqual(getManagedServerUrls({ platform: "darwin", getUserDefault }), [
      "https://workspace.example.com/",
      "https://other.example.com/ml",
      "https://plain.example.com/",
    ]);
    assert.deepEqual(getManagedServerNames({ platform: "darwin", getUserDefault }), {
      "https://workspace.example.com/": "Team A",
    });
    const unsupported = {
      platform: "darwin",
      getUserDefault: () => [
        "https://plain.example.com/",
        "https://workspace.example.com/?view=team&triuneServerName=Team",
      ],
    };
    assert.deepEqual(getManagedServerUrls(unsupported), []);
    assert.deepEqual(getManagedServerNames(unsupported), {});
    assert.deepEqual(calls, [
      [SERVER_URLS_KEY, "array"],
      [SERVER_URLS_KEY, "array"],
    ]);
  });

  // TRIUNE-FULL-AUDIT-3e65fc2047c43f
  it.skip("names only the servers the list keeps", () => {
    const getUserDefault = () => [
      "https://team.example.com/",
      "https://team.example.com/other?triuneServerName=Dropped",
    ];
    assert.deepEqual(getManagedServerNames({ platform: "darwin", getUserDefault }), {});
    assert.deepEqual(
      getManagedServerNames({
        platform: "darwin",
        getUserDefault: () => ["https://team.example.com/?triuneServerName=Team", "http://bad"],
      }),
      {},
    );
    assert.deepEqual(getManagedServerNames({ platform: "linux", getUserDefault }), {});
  });

  // TRIUNE-FULL-AUDIT-38ade3720d1007
  it.skip("filters recents already represented by a managed origin", () => {
    assert.deepEqual(
      excludingManagedServers(
        [
          "https://workspace.example.com/ml/triune",
          "https://workspace.example.com/old-mount",
          "https://personal.example.com/",
          "hand-edited-invalid-value",
          null,
        ],
        ["https://workspace.example.com/ml/triune"],
      ),
      [
        "https://workspace.example.com/old-mount",
        "https://personal.example.com/",
        "hand-edited-invalid-value",
      ],
    );
  });
});
