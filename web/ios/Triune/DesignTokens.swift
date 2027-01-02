// Modified for Triune.
import SwiftUI
import UIKit

enum DesignTokens {
  static let radius: CGFloat = 8

  static let lightBackground = Color.white
  static let lightForeground = Color(red: 0.067, green: 0.090, blue: 0.110)
  static let lightMutedForeground = Color(red: 0.435, green: 0.435, blue: 0.435)
  static let lightBorder = Color(red: 0.910, green: 0.925, blue: 0.941)

  static let darkBackground = Color(red: 19 / 255, green: 18 / 255, blue: 24 / 255)
  static let darkForeground = Color(red: 0.910, green: 0.925, blue: 0.941)
  static let darkMutedForeground = Color(red: 0.572, green: 0.643, blue: 0.702)
  static let darkBorder = Color(red: 0.215, green: 0.219, blue: 0.230)

  // Prominent toolbar items draw a white glyph even when the label requests a darker color.
  static let prominentToolbarTint: Color = {
    var environment = EnvironmentValues()
    environment.colorScheme = .light
    return Color(Color("AccentColor").resolve(in: environment))
  }()

  static let nativeBackground = UIColor { traits in
    UIColor(background(traits.userInterfaceStyle == .dark ? .dark : .light))
  }

  static func background(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? darkBackground : lightBackground
  }

  static func foreground(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? darkForeground : lightForeground
  }

  static func accentForeground(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? lightForeground : .white
  }

  static func mutedForeground(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? darkMutedForeground : lightMutedForeground
  }

  static func border(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? darkBorder : lightBorder
  }
}
