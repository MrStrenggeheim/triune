// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import XCTest

@testable import Triune

#if canImport(UIKit)
  import UIKit
#endif

final class NativeTranscriptTests: XCTestCase {
  private func state(loading: Bool = false) throws -> NativeTranscriptState {
    let payload = """
      {"rows":[{"id":"answer","kind":"assistant","text":"👋 Reply in bold",
        "actions":["reply","ask"],"spans":[{"style":"bold","start":12,"length":4}]}],
        "older":"old","newer":"new","loading":\(loading),"follow":true,"windowed":true,
        "restore":"answer","offset":-58}
      """
    return try JSONDecoder().decode(NativeTranscriptState.self, from: Data(payload.utf8))
  }

  func testSelectionUsesDisplayedUTF16RangeAndOfferedActions() throws {
    let row = try XCTUnwrap(state().rows.first)
    let reply = NSRange(location: 3, length: 5)
    XCTAssertEqual(row.selection("reply", range: reply), "Reply")
    XCTAssertEqual(row.selection("ask", range: NSRange(location: 0, length: 2)), "👋")
    XCTAssertNil(row.selection("sendTo", range: reply))
    XCTAssertNil(row.selection("reply", range: NSRange(location: 0, length: 1)))
    XCTAssertNil(row.selection("ask", range: NSRange(location: 2, length: 1)))
    XCTAssertNil(row.selection("reply", range: NSRange(location: NSNotFound, length: 2)))
    XCTAssertNil(row.selection("reply", range: NSRange(location: 1, length: Int.max)))
  }

  func testPrependHoldsFirstSurvivingPartiallyVisibleRow() throws {
    let frames: [(String, CGRect)] = [
      ("later", CGRect(x: 0, y: 380, width: 300, height: 100)),
      ("removed", CGRect(x: 0, y: 160, width: 300, height: 100)),
      ("answer", CGRect(x: 0, y: 260, width: 300, height: 120)),
    ]
    let capture = try XCTUnwrap(
      NativeTranscriptPosition.capture(frames, top: 318, retaining: ["answer", "later"]))
    XCTAssertEqual(capture.id, "answer")
    XCTAssertEqual(capture.offset, -58)
    XCTAssertEqual(capture.target(rowTop: 760, bottom: 1500), 818)
    XCTAssertEqual(capture.target(rowTop: 778, bottom: 2100), 836)
    XCTAssertEqual(capture.target(rowTop: 778, bottom: 550), 550)
    XCTAssertNil(NativeTranscriptPosition.capture(frames, top: 318, retaining: ["removed"]))
  }

  func testPrefetchBeforeEdgeUsesOnlyRequestedSideAndWaitsForOutstandingLoad() throws {
    let loaded = try state()
    let busy = try state(loading: true)
    func request(_ y: CGFloat, older: Bool, loading: Bool = false) -> String? {
      NativeTranscriptPosition.page(
        top: y, bottom: 4000, height: 500, towardOlder: older,
        state: loading ? busy : loaded)?.cursor
    }
    XCTAssertEqual(request(1250, older: true), "old")
    XCTAssertNil(request(2000, older: true))
    XCTAssertNil(request(100, older: false))
    XCTAssertEqual(request(3000, older: false), "new")
    XCTAssertNil(request(10, older: true, loading: true))
    XCTAssertNil(request(3990, older: false, loading: true))
  }

  #if canImport(UIKit)
    @MainActor
    func testEditMenuPreservesSystemItemsAndSelectionThroughStreaming() throws {
      let text = NativeSelectionTextView()
      let row = try XCTUnwrap(state().rows.first)
      text.configure(row)
      text.selectedRange = NSRange(location: 3, length: 5)
      let copy = UIAction(title: "Copy") { _ in }
      let menu = try XCTUnwrap(
        text.textView(text, editMenuForTextIn: text.selectedRange, suggestedActions: [copy]))
      XCTAssertTrue(menu.children.contains { $0 === copy })
      XCTAssertEqual(menu.children.count, 3)
      let update = NativeTranscriptState.Row(
        id: row.id, kind: row.kind, text: row.text + "!",
        spans: row.spans, detail: nil, header: nil, timestamp: nil, actions: row.actions)
      text.configure(update)
      XCTAssertEqual(text.text, update.text)
      XCTAssertEqual(text.selectedRange, NSRange(location: 3, length: 5))
    }
  #endif
}
