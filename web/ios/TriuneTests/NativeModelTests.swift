// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import XCTest

@testable import Triune

#if canImport(UIKit)
  import SwiftUI
#endif

final class NativeModelTests: XCTestCase {
  private func picker(open: Bool = true, loading: Bool = false) throws -> NativeModelState {
    let json = """
      {
        "revision": "sample", "open": \(open), "loading": \(loading),
        "accountOrAgent": "Research", "harness": "Codex",
        "model": "provider/one", "effort": "high",
        "models": [
          {"id":"provider/one","label":"One","efforts":[{"id":"high","label":"High"}]},
          {"id":"two","label":"Two","efforts":[{"id":"persistent","label":"Persistent"}]},
          {"id":"default","label":"Literal default","efforts":[{"id":"high","label":"High"}]},
          {"id":"","label":"Reset","efforts":[]}
        ]
      }
      """
    return try JSONDecoder().decode(NativeModelState.self, from: Data(json.utf8))
  }

  func testModelChoiceRetainsOnlyCompatibleReasoning() throws {
    let state = try picker()
    let changed = state.current.selecting(state.models[1])
    XCTAssertNil(changed.effort)
    XCTAssertFalse(state.canConfirm(changed))
    XCTAssertFalse(state.canConfirm(.init(model: changed.model, effort: "high")))
    XCTAssertTrue(state.canConfirm(.init(model: changed.model, effort: "persistent")))
    let compatible = state.current.selecting(state.models[2])
    XCTAssertEqual(compatible.effort, "high")
    XCTAssertTrue(state.canConfirm(compatible))
    XCTAssertEqual(state.current.model, "provider/one")
  }

  func testExplicitEmptyLevelsNeverAcceptAnEffort() throws {
    let state = try picker()
    let reset = state.current.selecting(state.models[3])
    XCTAssertEqual(reset.model, "")
    XCTAssertTrue(state.canConfirm(reset))
    XCTAssertFalse(state.canConfirm(.init(model: "", effort: "high")))
    XCTAssertFalse(state.canConfirm(.init(model: "missing", effort: nil)))
  }

  func testClosedOrLoadingSheetCannotConfirm() throws {
    let draft = try picker().current
    XCTAssertFalse(try picker(open: false).canConfirm(draft))
    XCTAssertFalse(try picker(loading: true).canConfirm(draft))
  }

  #if canImport(UIKit)
    @MainActor
    func testProminentButtonLabelsAndToolbarGlyphsContrastInBothAppearances() {
      func luminance(_ color: Color.Resolved) -> Float {
        XCTAssertEqual(color.opacity, 1)
        return 0.2126 * color.linearRed + 0.7152 * color.linearGreen + 0.0722 * color.linearBlue
      }

      for scheme in [ColorScheme.light, .dark] {
        var environment = EnvironmentValues()
        environment.colorScheme = scheme
        func contrast(_ foreground: Color, on background: Color) -> Float {
          let fill = luminance(background.resolve(in: environment))
          let label = luminance(foreground.resolve(in: environment))
          return (max(fill, label) + 0.05) / (min(fill, label) + 0.05)
        }

        XCTAssertGreaterThanOrEqual(
          contrast(DesignTokens.accentForeground(scheme), on: Color("AccentColor")),
          4.5, "Prominent button label contrast in \(scheme)")
        XCTAssertGreaterThanOrEqual(
          contrast(.white, on: DesignTokens.prominentToolbarTint),
          4.5, "System Apply checkmark contrast in \(scheme)")
      }
    }

    @MainActor
    func testSheetExpandsForLargeTextAndLongListsBeforeSwitchingModels() throws {
      let models = try picker().models
      XCTAssertEqual(
        NativeModelSheet.detents(for: models, typeSize: .large), [.height(480), .large])
      XCTAssertEqual(NativeModelSheet.detents(for: models, typeSize: .xxLarge), [.large])
      XCTAssertEqual(NativeModelSheet.detents(for: models, typeSize: .accessibility5), [.large])

      let extra = NativeModelState.Model(id: "extra", label: "Extra", efforts: [])
      XCTAssertEqual(NativeModelSheet.detents(for: models + [extra], typeSize: .large), [.large])
      let levels = (1...5).map { NativeModelState.Effort(id: "\($0)", label: "Level \($0)") }
      let other = NativeModelState.Model(id: "other", label: "Other", efforts: levels)
      XCTAssertEqual(NativeModelSheet.detents(for: [models[0], other], typeSize: .large), [.large])
    }
  #endif
}
