// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import XCTest

@testable import Triune

final class NativeSettingsTests: XCTestCase {
  private func decode(_ json: String) throws -> NativeSettingsState {
    try JSONDecoder().decode(NativeSettingsState.self, from: Data(json.utf8))
  }

  func testOffersDecodeUsingTheAppModeAndListDensity() throws {
    let closed = try decode(#"{"open":false,"theme":"system","density":"compact"}"#)
    XCTAssertFalse(closed.open)
    XCTAssertEqual(closed.theme, .system)
    XCTAssertEqual(closed.density, .compact)

    let opened = try decode(#"{"open":true,"theme":"dark","density":"comfortable"}"#)
    XCTAssertTrue(opened.open)
    XCTAssertEqual(opened.theme, .dark)
    XCTAssertEqual(opened.density, .comfortable)
  }

  func testUnavailableModeDoesNotSelectADefaultOrBlockFullSettings() throws {
    let state = try decode(#"{"open":true,"theme":null,"density":"compact"}"#)
    XCTAssertNil(state.theme)
    XCTAssertTrue(state.open)
  }

  func testRejectsUnrecognizedPickerValues() {
    XCTAssertThrowsError(try decode(#"{"open":true,"theme":"custom","density":"compact"}"#))
    XCTAssertThrowsError(try decode(#"{"open":true,"theme":"light","density":"small"}"#))
  }
}
