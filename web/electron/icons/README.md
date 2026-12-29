# App icons

<!-- Modified for Triune. -->

- `../../platform-assets/AppIcon.icon` — source of truth for the Apple
  platform icon: an Apple Icon Composer bundle (layered artwork + gradient
  background), shared by Electron and iOS.
- `icon.icns` provides the static Triune icon for local macOS packages.
  For release builds, [afterPack](../build/afterPack.js) uses Xcode 26+ to compile the shared source before signing.
  The hook installs a fresh `Assets.car` for macOS 26+ and replaces the static icon for older systems.
  `CFBundleIconName=AppIcon` selects the dynamic icon.
- `icon.ico` / `icon.png` — Windows installer icon, and the PNG used at
  runtime for Electron windows/dialogs.
- `icon.svg` — Linux launcher icon (`linux.icon` in `package.json`), the
  square Triune mark from `../../public/favicon.svg` at 1024 px. electron-builder
  installs it as
  `/usr/share/icons/hicolor/scalable/apps/<executableName>.svg` so
  desktop environments that ignore a lone 1024×1024 PNG still resolve
  `Icon=<executableName>` from the `.desktop` file.

## Refreshing the local fallback after editing AppIcon.icon

Requires Xcode 26+ (Icon Composer `.icon` support in actool):

```bash
cd web/electron/icons
TMP=$(mktemp -d)
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcrun actool ../../platform-assets/AppIcon.icon \
  --compile "$TMP" --platform macosx --minimum-deployment-target 11.0 \
  --app-icon AppIcon --output-partial-info-plist "$TMP/partial.plist"
cp "$TMP/AppIcon.icns" icon.icns
rm -rf "$TMP"
```
