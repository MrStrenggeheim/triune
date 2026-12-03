// Modified for Triune: Check release instructions against the desktop manifest.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const packageConfig = require("../package.json");

describe("macOS packaging", () => {
  it("documents the release artifacts and feed configured for each platform", () => {
    const runbook = readFileSync(path.join(__dirname, "../RELEASING.md"), "utf8");
    const { build } = packageConfig;
    const dmgName = build.dmg.artifactName
      .replace("${productName}", build.productName)
      .replace("${version}", "$version")
      .replace("${arch}", "$arch")
      .replace("${ext}", "dmg");
    assert.ok(runbook.includes(`web/electron/dist/${dmgName}`));
    assert.ok(runbook.includes(`$app_dir/${build.productName}.app`));
    for (const platform of [build.mac, build.win, build.linux]) {
      const [feed] = platform.publish;
      assert.equal(feed.provider, "github");
      assert.ok(runbook.includes(`${feed.owner}/${feed.repo}`));
    }
  });

  // TRIUNE-FULL-AUDIT-500659deb58b93
  it.skip("opts out of camera housing compatibility mode", () => {
    assert.equal(
      packageConfig.build.mac.extendInfo.NSPrefersDisplaySafeAreaCompatibilityMode,
      false,
    );
  });
});
