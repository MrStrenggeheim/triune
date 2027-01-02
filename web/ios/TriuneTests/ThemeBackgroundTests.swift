// Modified for Triune.
import SwiftUI
import UIKit
import XCTest

@testable import Triune

@MainActor
final class ThemeBackgroundTests: XCTestCase {
  func testTranscriptAndWorkspaceShareTheCanvasInBothAppearances() throws {
    func rgba(_ color: UIColor) -> [Int] {
      var red: CGFloat = 0
      var green: CGFloat = 0
      var blue: CGFloat = 0
      var alpha: CGFloat = 0
      XCTAssertTrue(color.getRed(&red, green: &green, blue: &blue, alpha: &alpha))
      return [red, green, blue, alpha].map { Int(($0 * 255).rounded()) }
    }

    let controller = NativeTranscriptController()
    let transcript = try XCTUnwrap(controller.view.backgroundColor)
    for scheme in [ColorScheme.light, .dark] {
      let traits = UITraitCollection(userInterfaceStyle: scheme == .dark ? .dark : .light)
      let workspace = UIColor(DesignTokens.background(scheme))
      let expected = scheme == .dark ? [19, 18, 24, 255] : [255, 255, 255, 255]
      XCTAssertEqual(rgba(transcript.resolvedColor(with: traits)), expected, "Transcript \(scheme)")
      XCTAssertEqual(rgba(workspace.resolvedColor(with: traits)), expected, "Workspace \(scheme)")
    }
  }

  func testExplicitThemesColorTheWindowAndHostingView() throws {
    try XCTSkipIf(true, "TRIUNE-AUDIT-20261203-187")
    for source in [ThemeSource.light, .dark] {
      let window = try makeWindow()
      ThemeController.apply(source, to: window)

      XCTAssertEqual(window.overrideUserInterfaceStyle, source.userInterfaceStyle)
      try assertBackgrounds(window, scheme: XCTUnwrap(source.colorScheme))
    }
  }

  func testSystemThemeBackgroundsResolveForBothAppearances() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-6d757195dd3e64")
    let window = try makeWindow()
    ThemeController.apply(.system, to: window)

    XCTAssertEqual(window.overrideUserInterfaceStyle, .unspecified)
    try assertBackgrounds(window, scheme: .light)
    try assertBackgrounds(window, scheme: .dark)
  }

  func testSwitchingThemesUpdatesAnExistingWindow() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-eae91470237ca7")
    let window = try makeWindow()
    ThemeController.apply(.dark, to: window)
    try assertBackgrounds(window, scheme: .dark)

    ThemeController.apply(.light, to: window)
    XCTAssertEqual(window.overrideUserInterfaceStyle, .light)
    try assertBackgrounds(window, scheme: .light)

    ThemeController.apply(.system, to: window)
    XCTAssertEqual(window.overrideUserInterfaceStyle, .unspecified)
    try assertBackgrounds(window, scheme: .dark)
  }

  func testOverlayWindowsKeepTheirTransparentBackgrounds() throws {
    try XCTSkipIf(true, "TRIUNE-FULL-AUDIT-283af7acb558c9")
    let window = try makeWindow()
    window.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.normal.rawValue + 1)
    window.backgroundColor = .clear
    window.rootViewController?.view.backgroundColor = .clear

    for source in ThemeSource.allCases {
      ThemeController.apply(source, to: window)

      XCTAssertEqual(window.overrideUserInterfaceStyle, source.userInterfaceStyle)
      XCTAssertEqual(window.backgroundColor, .clear)
      XCTAssertEqual(window.rootViewController?.view.backgroundColor, .clear)
    }
  }

  private func makeWindow() throws -> UIWindow {
    let scene = try XCTUnwrap(
      UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    window.rootViewController = UIHostingController(rootView: Color.clear)
    window.backgroundColor = .white
    window.rootViewController?.view.backgroundColor = .white
    return window
  }

  private func assertBackgrounds(_ window: UIWindow, scheme: ColorScheme) throws {
    let traits = UITraitCollection(userInterfaceStyle: scheme == .dark ? .dark : .light)
    let expected = UIColor(DesignTokens.background(scheme))
    let windowBackground = try XCTUnwrap(window.backgroundColor)
    let rootBackground = try XCTUnwrap(window.rootViewController?.view.backgroundColor)

    XCTAssertEqual(windowBackground.resolvedColor(with: traits), expected)
    XCTAssertEqual(rootBackground.resolvedColor(with: traits), expected)
  }
}
