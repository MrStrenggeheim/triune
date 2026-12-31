// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation
import XCTest

@testable import Triune

final class NativeComposerTests: XCTestCase {
  func testDecodeDraftAndCommitOnlyAfterComposition() throws {
    let json = """
      {"id":"a","text":"","placeholder":"Message","model":"Codex","nativeModel":true,
       "canDictate":false,"canSend":false,"canAttach":true,"interrupt":false,
       "requiresWeb":false,"focus":0,"maxTextLength":65536,"maxFileSize":52428800}
      """
    let state = try JSONDecoder().decode(NativeComposerState.self, from: Data(json.utf8))
    XCTAssertNil(state.stopId)
    XCTAssertEqual(state.actionSize, 44)
    let compactJSON = json.replacingOccurrences(of: "{", with: "{\"density\":\"compact\",")
    let compact = try JSONDecoder().decode(NativeComposerState.self, from: Data(compactJSON.utf8))
    XCTAssertEqual(compact.actionSize, 32)
    XCTAssertEqual(state.cardHeight(editor: 37) - compact.cardHeight(editor: 37), 12)
    XCTAssertEqual(compact.cardHeight(editor: 58) - compact.cardHeight(editor: 37), 21)
    let limit = try XCTUnwrap(state.measurement(editor: 460, accepted: nil))
    XCTAssertEqual(limit.height, 512)
    XCTAssertEqual(state.measurement(editor: 500, accepted: nil), limit)
    XCTAssertNil(state.measurement(editor: 461, accepted: limit))
    XCTAssertNotNil(compact.measurement(editor: 500, accepted: limit))
    var draft = NativeComposerDraft()
    draft.change(id: state.id, text: "ni", caret: 2, marked: true)
    XCTAssertNil(draft.next(id: state.id, text: state.text))
    XCTAssertFalse(draft.settled)
    draft.change(id: state.id, text: "你", caret: 1, marked: false)
    let edit = try XCTUnwrap(draft.next(id: "a", text: ""))
    XCTAssertEqual(edit.text, "你")
    XCTAssertFalse(draft.settled)
    XCTAssertNil(draft.next(id: "b", text: "你"))
    XCTAssertTrue(draft.settled)
  }

  func testSlowEchoCannotOverwriteTypingOrUndo() throws {
    var draft = NativeComposerDraft()
    draft.change(id: "a", text: "👋", caret: 2, marked: false)
    let first = try XCTUnwrap(draft.next(id: "a", text: ""))
    draft.change(id: "a", text: "👋!", caret: 3, marked: false)
    XCTAssertNil(draft.next(id: "a", text: ""))
    XCTAssertNil(draft.next(id: "b", text: "👋", suspended: true))
    XCTAssertEqual(draft.local?.text, "👋!")
    XCTAssertEqual(draft.inFlight, first)
    let second = try XCTUnwrap(draft.next(id: "b", text: "👋"))
    XCTAssertEqual(second, .init(id: "b", text: "👋!", caret: 3))
    draft.reject(first)
    XCTAssertFalse(draft.conflict)
    draft.change(id: "b", text: "", caret: 0, marked: false)
    XCTAssertEqual(draft.next(id: "c", text: "👋!")?.text, "")
    XCTAssertNil(draft.next(id: "d", text: ""))
    XCTAssertTrue(draft.settled)
  }

  func testRecoveryOrRejectionRequiresDeliberateChoice() throws {
    var draft = NativeComposerDraft()
    draft.change(id: "a", text: "new", caret: 3, marked: false)
    XCTAssertNotNil(draft.next(id: "a", text: "old"))
    XCTAssertNil(draft.next(id: "b", text: "recovery"))
    XCTAssertTrue(draft.conflict)
    XCTAssertEqual(draft.local?.text, "new")
    draft.keepLocal(id: "b")
    let next = try XCTUnwrap(draft.next(id: "b", text: "recovery"))
    XCTAssertEqual(next.id, "b")
    draft.reject(next)
    XCTAssertTrue(draft.conflict)
    XCTAssertNil(draft.next(id: "b", text: "recovery"))
  }

  @MainActor
  func testChunksAreBoundedAndStopAtFirstRefusal() async throws {
    let bytes = Data(repeating: 42, count: NativeAttachment.chunkBytes * 2 + 1)
    let file = NativeAttachment(name: "sample", mime: "application/octet-stream", data: bytes)
    var offsets: [Int] = []
    do {
      try await file.transfer { offset, value in
        offsets.append(offset)
        XCTAssertLessThan(value.utf8.count, 512 * 1_024)
        return offset == 0
      }
      XCTFail("Expected interruption")
    } catch NativeAttachment.ImportError.interrupted {
      XCTAssertEqual(offsets, [0, NativeAttachment.chunkBytes])
    }
    var received = Data()
    try await file.transfer { offset, value in
      guard offset == received.count, let chunk = Data(base64Encoded: value) else { return false }
      received.append(chunk)
      return true
    }
    XCTAssertEqual(received, bytes)
  }

  func testImporterChecksLimitBeforeReading() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let bytes = Data("literal".utf8)
    try bytes.write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    do {
      _ = try await NativeAttachment.read(url: url, mime: "text/plain", limit: bytes.count - 1)
      XCTFail("Expected size rejection")
    } catch NativeAttachment.ImportError.oversized {
      let file = try await NativeAttachment.read(url: url, mime: "text/plain", limit: bytes.count)
      XCTAssertEqual(file.data, bytes)
      XCTAssertEqual(file.name, url.lastPathComponent)
    }
  }
}
