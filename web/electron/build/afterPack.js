// Modified for Triune. Compile both Apple icons from the shared mark before signing.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { build } = require("../package.json");

module.exports = async function afterPack(context, run = execFileSync) {
  if (context.electronPlatformName !== "darwin") return;
  const { id, productFilename } = context.packager.appInfo;
  if (id !== build.appId) return;

  const resources = path.join(context.appOutDir, `${productFilename}.app`, "Contents", "Resources");
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "triune-icon-"));
  try {
    const iconName = build.mac.extendInfo.CFBundleIconName;
    run(
      "xcrun",
      [
        "actool",
        path.resolve(__dirname, "../../platform-assets/AppIcon.icon"),
        "--compile",
        output,
        "--platform",
        "macosx",
        "--minimum-deployment-target",
        "11.0",
        "--app-icon",
        iconName,
        "--output-partial-info-plist",
        path.join(output, "partial.plist"),
      ],
      { stdio: "inherit" },
    );
    const fallback = path.join(resources, path.basename(build.mac.icon));
    if (!fs.existsSync(fallback)) throw new Error(`Missing packaged icon: ${fallback}`);
    fs.copyFileSync(path.join(output, "Assets.car"), path.join(resources, "Assets.car"));
    fs.copyFileSync(path.join(output, `${iconName}.icns`), fallback);
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
};
