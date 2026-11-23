# Platform Assets

Shared native-platform assets for wrappers around the Omnigent web UI.

- `AppIcon.icon` is the Apple Icon Composer source of truth for the app icon.
  The iOS project references it directly. Electron consumes generated
  artifacts in `electron/icons/` (`Assets.car`, `icon.icns`, `icon.png`, and
  `icon.ico`) so packaging does not require Xcode 26.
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
`Assets.car` and `icon.icns` must be recompiled from `AppIcon.icon` on a Mac after mark changes.
