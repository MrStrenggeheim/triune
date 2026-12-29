# Triune desktop release

<!-- Modified for Triune. -->

Build all platforms from the same commit using the desktop version in `web/electron/package.json`.
The GitHub update provider reads desktop assets from `MrStrenggeheim/triune`.
The server's `triune-v<version>` release process packages different assets.

## Build the packages

From the repository root, install the locked workspace dependencies with `pnpm install --frozen-lockfile`.
Run the following commands in `web/electron` on each target platform, using a fresh output directory for each build.

| Platform | Command                                                                        | Release output in `dist/`                                     |
| -------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| macOS    | `pnpm run build:mac:release --publish never`                                   | x64 and arm64 ZIPs, DMGs and blockmaps, plus `latest-mac.yml` |
| Windows  | `pnpm run build:overlay && pnpm exec electron-builder --win --publish never`   | NSIS installer, blockmap and `latest.yml`                     |
| Linux    | `pnpm run build:overlay && pnpm exec electron-builder --linux --publish never` | AppImage, Debian package and `latest-linux.yml`               |

For macOS, select Xcode 26 or newer for `xcrun actool` to compile the [shared icon](icons/README.md) before signing.
Supply an authorized Developer ID identity and Apple notarization credentials.
The manifest selects no publisher certificate.
Choose your own signing identity with `CSC_NAME` or `-c.mac.identity` and verify the resulting signer before distribution.
See the [signing instructions](README.md#macos-code-signing--notarization).

## Verify macOS artifacts

Run from the repository root after signing and stapling.
Mount each DMG and verify that the Triune icon and Applications link appear on a plain background.
Check the three purple strokes on the app in Finder, the Dock and About in light and dark appearances.

```bash
set -eu
version=$(node -p "require('./web/electron/package.json').version")
for arch in x64 arm64; do
  app_dir=mac
  if [ "$arch" = arm64 ]; then app_dir=mac-arm64; fi
  resources="web/electron/dist/$app_dir/Triune.app/Contents/Resources"
  for file in Assets.car icon.icns legal/LICENSE legal/NOTICE legal/LICENSING.md legal/MODIFICATIONS.md legal/LICENSES/Apache-2.0.txt legal/LICENSES/PolyForm-Noncommercial-1.0.0.txt legal/LICENSES/Bundled-notices.txt legal/LICENSES/Triune-changes.txt; do
    test -s "$resources/$file"
  done
  spctl -a -vv "web/electron/dist/$app_dir/Triune.app"
  dmg="web/electron/dist/Triune-$version-$arch.dmg"
  codesign --verify --verbose=2 "$dmg"
  xcrun stapler validate "$dmg"
done
```

Stapling changes the final DMG bytes.
Regenerate their blockmaps and verify every ZIP and DMG size and SHA-512 digest before uploading the manifest.

```bash
node <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const yaml = require('./web/electron/node_modules/js-yaml');
const electronBuilder = require.resolve('electron-builder', { paths: ['./web/electron'] });
const { buildBlockMap } = require(require.resolve(
  'app-builder-lib/out/targets/blockmap/blockmap', { paths: [electronBuilder] },
));
const dir = 'web/electron/dist';
const manifestPath = path.join(dir, 'latest-mac.yml');
const manifest = yaml.load(fs.readFileSync(manifestPath, 'utf8'));
(async () => {
  if (manifest.files.length !== 4) throw new Error('Expected two ZIPs and two DMGs');
  for (const entry of manifest.files) {
    const file = path.join(dir, entry.url);
    if (entry.url.endsWith('.dmg')) {
      const info = await buildBlockMap(file, 'gzip', `${file}.blockmap`);
      entry.sha512 = info.sha512;
      entry.size = info.size;
    }
    const bytes = fs.readFileSync(file);
    const hash = crypto.createHash('sha512').update(bytes).digest('base64');
    if (entry.sha512 !== hash || entry.size !== bytes.length) {
      throw new Error(`Manifest mismatch: ${entry.url}`);
    }
  }
  const primary = manifest.files.find(f => f.url === manifest.path);
  if (!primary) throw new Error('Primary artifact missing');
  manifest.sha512 = primary.sha512;
  fs.writeFileSync(manifestPath, yaml.dump(manifest, { lineWidth: -1 }));
})().catch(error => { console.error(error); process.exitCode = 1; });
JS
```

## Stage and verify the desktop update

Select the Triune draft release at the build commit that will become GitHub's latest release.
The stable updater fetches its platform manifest from that release's tag.
Publishing a later server-only release as latest would strand desktop clients without a manifest.

Upload the final installers, ZIPs, blockmaps and the three platform manifests together.
For each manifest, verify that each `files[].url` matches an uploaded asset and its recorded size and SHA-512 match the uploaded bytes.
On release approval, publish the verified draft and use **Check for Updates** from a previous packaged Triune desktop on each platform.
Confirm the offered desktop version and complete a download and restart.
