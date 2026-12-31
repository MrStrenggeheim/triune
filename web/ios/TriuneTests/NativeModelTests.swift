// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import XCTest

@testable import Triune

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
}
