// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation

struct NativeSettingsState: Decodable, Equatable {
  enum Mode: String, Decodable {
    case system
    case light
    case dark
  }

  enum Density: String, Decodable {
    case comfortable
    case compact
  }

  let open: Bool
  let theme: Mode?
  let density: Density
}
