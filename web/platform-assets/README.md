# Platform Assets

<!-- Modified for Triune. -->

Shared native-platform assets for wrappers around the Triune web UI.

- `AppIcon.icon` is the Apple Icon Composer source of truth for the app icon.
  The iOS project references it directly.
  Electron compiles it on macOS with Xcode during distribution builds.
  Local builds also use the static Triune icons under `electron/icons/`.
- `play/` contains the English Play listing artwork.
  From the project root, run `heavy-job -- .venv/bin/python scripts/render_play_assets.py` with Playwright Chromium installed.
  The feature graphic illustrates a conversation about a workspace checklist.
  The full-bleed navy icon uses the shared violet mark.
- `logos/` contains the setup-screen logo SVGs. Electron loads them from
  `platform-assets` at runtime; iOS symlinks them into its asset catalog so the
  SwiftUI setup screen uses the same sources.

## Triune mark

The mark is three parallel strokes with round caps.
Every dimension is a multiple of the stroke width `s`, so the proportions hold at any size.

| Rule                   | Value                                                |
| ---------------------- | ---------------------------------------------------- |
| Gap                    | `s / 2`, perpendicular to the strokes                |
| Heights, caps included | `4s`, `6s`, `4s`, centred on one point               |
| Slant                  | 22° from vertical, top leaning right                 |
| Icon canvas            | Tallest stroke fills 28 of 32 units, so `s = 28 / 6` |
| Home-screen icons      | Mark scaled to 70.3%, inside Android's safe circle   |
| Placed artwork         | Setup logos keep their former mark height and centre |
| Color                  | `#7869B9`                                            |

The 70.3% home-screen scale is shared with the other apps of the suite, so their icons match in size.
On Android adaptive icons the same rule means a 66 dp safe circle on the 108 dp layer.
Rebuild and inspect both macOS release architectures after a mark change.
