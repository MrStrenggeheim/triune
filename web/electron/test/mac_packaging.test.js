// Modified for Triune: Check release instructions against the desktop manifest.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const yaml = require("js-yaml");

const packageConfig = require("../package.json");
const afterPack = require("../build/afterPack");
const { DEV_DOMAIN } = require("../src/dev_preferences");

describe("macOS packaging", () => {
  it("compiles both release icons from the shared Apple artwork before signing", async (t) => {
    const appOutDir = mkdtempSync(path.join(os.tmpdir(), "triune-pack-"));
    t.after(() => rmSync(appOutDir, { recursive: true, force: true }));
    const { appId, productName, mac } = packageConfig.build;
    const appInfo = { id: appId, productFilename: productName };
    const context = { appOutDir, electronPlatformName: "darwin", packager: { appInfo } };
    const resources = path.join(appOutDir, `${productName}.app`, "Contents", "Resources");
    const fallback = path.join(resources, path.basename(mac.icon));
    mkdirSync(resources, { recursive: true });
    writeFileSync(fallback, "development icon");
    await afterPack(context, (command, args) => {
      assert.equal(command, "xcrun");
      assert.equal(args[0], "actool");
      assert.equal(args[1], path.resolve(__dirname, "../../platform-assets/AppIcon.icon"));
      assert.equal(args[args.indexOf("--app-icon") + 1], "AppIcon");
      const output = args[args.indexOf("--compile") + 1];
      writeFileSync(path.join(output, "Assets.car"), "catalog");
      writeFileSync(path.join(output, "AppIcon.icns"), "release icon");
    });
    assert.equal(readFileSync(path.join(resources, "Assets.car"), "utf8"), "catalog");
    assert.equal(readFileSync(fallback, "utf8"), "release icon");
    await assert.rejects(
      afterPack(context, () => {}),
      /ENOENT/,
    );
    appInfo.id = DEV_DOMAIN;
    await afterPack(context, () => assert.fail("local packages use the static icon"));
  });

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
    const devFeed = yaml.load(readFileSync(path.join(__dirname, "../dev-app-update.yml"), "utf8"));
    assert.equal(build.mac.identity, undefined);
    assert.equal(build.dmg.background, undefined);
    assert.equal(DEV_DOMAIN, `${build.appId}-dev`);
    for (const platform of [build, build.mac, build.win, build.linux]) {
      const [feed] = platform.publish;
      assert.equal(feed.provider, "github");
      assert.equal(feed.owner, devFeed.owner);
      assert.equal(feed.repo, devFeed.repo);
      assert.equal(packageConfig.homepage, `https://github.com/${feed.owner}/${feed.repo}`);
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
