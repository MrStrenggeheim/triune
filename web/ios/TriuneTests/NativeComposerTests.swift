// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation
import XCTest

@testable import Triune

#if os(iOS)
  import SwiftUI
  import UIKit
  import UniformTypeIdentifiers
#endif

final class NativeComposerTests: XCTestCase {
  #if os(iOS)
    @MainActor
    func testEmptyEditorKeepsFocusAcrossKeyboardFramesUntilTokenReplacement() async throws {
      let window = try XCTUnwrap(
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
          .flatMap(\.windows).first { $0.isKeyWindow })
      let workspace = NativeWorkspace()
      workspace.exchange = { _ in true }
      await workspace.receive(#"{"v":1,"kind":"ready","epoch":"one"}"#)?.value
      func offer(_ token: String, y: Int) async {
        let packet = """
          {"v":1,"kind":"offer","epoch":"one","surface":"composer","scope":"chat",
           "token":"\(token)","state":\(emptyComposerJSON()),
           "frame":{"x":12,"y":\(y),"width":366,"height":90,"viewportWidth":390}}
          """
        await workspace.receive(packet)?.value
      }

      await offer("first", y: 620)
      let workspaceHost = WorkspaceHost<NativeWorkspaceLayers>()
      let host = workspaceHost.mounted(NativeWorkspaceLayers(workspace: workspace))
      window.addSubview(host.view)
      defer { host.view.removeFromSuperview() }
      func findEditor(in view: UIView) -> NativeComposerTextView.Editor? {
        if let editor = view as? NativeComposerTextView.Editor { return editor }
        for child in view.subviews {
          if let editor = findEditor(in: child) { return editor }
        }
        return nil
      }

      func render(height: CGFloat) throws -> NativeComposerTextView.Editor {
        host.view.frame = CGRect(
          origin: window.safeAreaLayoutGuide.layoutFrame.origin,
          size: CGSize(width: 390, height: height))
        let updated = workspaceHost.mounted(NativeWorkspaceLayers(workspace: workspace))
        XCTAssertTrue(updated === host)
        host.view.layoutIfNeeded()
        XCTAssertEqual(host.safeAreaRegions, .container)
        return try XCTUnwrap(findEditor(in: host.view))
      }

      let editor = try render(height: 720)
      XCTAssertFalse(editor.hasText)
      XCTAssertFalse(editor.bounds.isEmpty)
      XCTAssertTrue(editor.becomeFirstResponder())
      for height: CGFloat in [665, 420] {
        XCTAssertTrue(try render(height: height) === editor)
        XCTAssertFalse(editor.bounds.isEmpty)
        XCTAssertLessThanOrEqual(editor.convert(editor.bounds, to: host.view).maxY, height)
        XCTAssertTrue(editor.isFirstResponder)
      }
      let temporaryTop = editor.convert(editor.bounds, to: host.view).minY
      await offer("first", y: 305)
      XCTAssertTrue(try render(height: 420) === editor)
      XCTAssertLessThan(editor.convert(editor.bounds, to: host.view).minY, temporaryTop)
      XCTAssertTrue(editor.isFirstResponder)
      editor.insertText("tip")
      XCTAssertEqual(editor.text, "tip")
      XCTAssertEqual(editor.selectedRange, NSRange(location: 3, length: 0))
      await offer("second", y: 305)
      let replacement = try render(height: 420)
      XCTAssertFalse(replacement === editor)
      XCTAssertFalse(replacement.isFirstResponder)
    }

    @MainActor
    func testImagePasteLeavesTextAndSelectionIntactAndDefersTextToUIKit() {
      let editor = NativeComposerTextView.Editor()
      editor.text = "Review this"
      let range = NSRange(location: 7, length: 4)
      editor.selectedRange = range
      let text = NSItemProvider(object: "ordinary paste" as NSString)
      let image = NSItemProvider(item: Data([1]) as NSData, typeIdentifier: UTType.png.identifier)
      var received: [NSItemProvider] = []
      XCTAssertFalse(editor.handleImagePaste([image]))
      editor.onImagePaste = { received = $0 }
      XCTAssertFalse(editor.handleImagePaste([text]))
      XCTAssertFalse(editor.handleImagePaste([text, image]))
      XCTAssertTrue(received.isEmpty)
      XCTAssertTrue(editor.handleImagePaste([image]))
      XCTAssertEqual(received.count, 1)
      XCTAssertTrue(received.first === image)
      XCTAssertEqual(editor.text, "Review this")
      XCTAssertEqual(editor.selectedRange, range)
      editor.setMarkedText("ni", selectedRange: NSRange(location: 2, length: 0))
      XCTAssertNotNil(editor.markedTextRange)
      XCTAssertFalse(editor.handleImagePaste([image]))
    }

    @MainActor
    func testImageProviderPreservesPNGBytesAndRejectsOversizeOrInvalidData() async throws {
      let renderer = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2))
      let bytes = renderer.pngData { context in
        context.fill(CGRect(x: 0, y: 0, width: 2, height: 2))
      }
      let provider = NSItemProvider()
      provider.registerDataRepresentation(
        forTypeIdentifier: UTType.png.identifier, visibility: .all
      ) { completion in
        completion(bytes, nil)
        return nil
      }
      let image = try await NativeAttachment.pastedImage(from: provider, limit: bytes.count)
      XCTAssertEqual(image.data, bytes)
      XCTAssertEqual(image.name, "image.png")
      XCTAssertEqual(image.mime, "image/png")
      do {
        _ = try await image.validatedImage(limit: bytes.count - 1)
        XCTFail("Accepted an image above the current draft limit")
      } catch NativeAttachment.ImportError.oversized {}
      let invalid = NativeAttachment(name: "image.png", mime: "image/png", data: Data([1, 2, 3]))
      do {
        _ = try await invalid.validatedImage(limit: 3)
        XCTFail("Accepted non-image bytes")
      } catch NativeAttachment.ImportError.invalidImage {}
    }
  #endif

  private func emptyComposerJSON(compact: Bool = false) -> String {
    let density = compact ? "\"density\":\"compact\"," : ""
    return """
      {\(density)"id":"a","text":"","placeholder":"Message","model":"Codex","nativeModel":true,
       "canDictate":false,"canSend":false,"canAttach":true,"interrupt":false,
       "requiresWeb":false,"focus":0,"maxTextLength":65536,"maxFileSize":52428800}
      """
  }

  func testDecodeDraftAndCommitOnlyAfterComposition() throws {
    let json = emptyComposerJSON()
    let state = try JSONDecoder().decode(NativeComposerState.self, from: Data(json.utf8))
    XCTAssertNil(state.stopId)
    XCTAssertTrue(state.ownsKeyboard)
    XCTAssertNil(state.echoOf)
    XCTAssertEqual(state.actionSize, 44)
    let compactJSON = emptyComposerJSON(compact: true)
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
  func testRemovalBeforeEchoRestoresOnlyTheOriginalEditor() async throws {
    let owner = "chat-a"
    let workspace = NativeWorkspace()
    workspace.exchange = { _ in true }
    await workspace.receive(#"{"v":1,"kind":"ready","epoch":"one"}"#)?.value
    let pending = workspace.composerRecovery
    var draft = NativeComposerDraft()
    draft.change(id: "a", text: "x", caret: 1, marked: false)
    XCTAssertNotNil(draft.next(id: "a", text: ""))
    draft.change(id: "a", text: "xy", caret: 2, marked: false)
    pending.save(draft, scope: owner)
    XCTAssertNil(pending.take(scope: "chat-b", id: "b", text: "x", echoOf: "a"))
    let other = NativeWorkspace()
    XCTAssertNil(other.composerRecovery.take(scope: owner, id: "b", text: "x", echoOf: "a"))
    var restored = try XCTUnwrap(pending.take(scope: owner, id: "b", text: "x", echoOf: "a"))
    XCTAssertNil(pending.take(scope: owner, id: "b", text: "x", echoOf: "a"))
    XCTAssertEqual(restored.next(id: "b", text: "x"), .init(id: "b", text: "xy", caret: 2))
    XCTAssertNil(restored.next(id: "c", text: "xy"))
    XCTAssertTrue(restored.settled)
    pending.save(draft, scope: owner)
    var unsent = try XCTUnwrap(pending.take(scope: owner, id: "a", text: "", echoOf: nil))
    XCTAssertEqual(unsent.next(id: "a", text: "")?.text, "xy")
    pending.save(draft, scope: owner)
    XCTAssertNil(pending.take(scope: owner, id: "sent", text: "", echoOf: nil))
    pending.save(draft, scope: owner)
    XCTAssertNil(pending.take(scope: owner, id: "later", text: "x", echoOf: "another"))
    pending.save(draft, scope: owner)
    await workspace.receive(#"{"v":1,"kind":"ready","epoch":"two"}"#)?.value
    // A late disappearance cannot write into the next page, even with reused IDs.
    pending.save(draft, scope: owner)
    XCTAssertNil(workspace.composerRecovery.take(scope: owner, id: "a", text: "", echoOf: nil))
    workspace.composerRecovery.save(draft, scope: owner)
    workspace.reset()
    XCTAssertNil(workspace.composerRecovery.take(scope: owner, id: "a", text: "", echoOf: nil))
  }

  func testRemovalDuringCompositionRequiresConfirmation() throws {
    var draft = NativeComposerDraft()
    draft.change(id: "a", text: "ni", caret: 2, marked: true)
    draft.resume(id: "a", text: "")
    XCTAssertTrue(draft.conflict)
    XCTAssertFalse(draft.marked)
    XCTAssertNil(draft.next(id: "a", text: ""))
    draft.keepLocal(id: "a")
    XCTAssertEqual(draft.next(id: "a", text: "")?.text, "ni")
  }

  @MainActor
  func testResetRevokesEditsEvenIfAnotherDocumentReusesEveryPageIdentifier() async {
    let workspace = NativeWorkspace()
    workspace.exchange = { _ in true }
    let ready = #"{"v":1,"kind":"ready","epoch":"reused"}"#
    let offer = """
      {"v":1,"kind":"offer","epoch":"reused","surface":"composer","scope":"chat","token":"t",
       "frame":{"x":0,"y":0,"width":200,"height":120,"viewportWidth":390},
       "state":{"id":"a","text":"","placeholder":"Message","model":"Codex","nativeModel":true,
       "canDictate":false,"canSend":false,"canAttach":true,"interrupt":false,"paneFocused":false,
       "requiresWeb":false,"focus":0,"maxTextLength":65536,"maxFileSize":52428800}}
      """
    await workspace.receive(ready)?.value
    await workspace.receive(offer)?.value
    XCTAssertEqual(workspace.composer?.state.ownsKeyboard, false)
    let oldSender = workspace.sender(.composer, token: "t")
    workspace.reset()
    await workspace.receive(ready)?.value
    await workspace.receive(offer)?.value
    let edit = NativeAction("edit", id: "a", value: "private", index: 7)
    let stale = await oldSender(edit)
    XCTAssertFalse(stale)
    let current = await workspace.sender(.composer, token: "t")(edit)
    XCTAssertTrue(current)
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

  @MainActor
  func testCancellationDuringTransferStopsBeforeTheNextChunk() async throws {
    let file = NativeAttachment(
      name: "image.png", mime: "image/png",
      data: Data(repeating: 42, count: NativeAttachment.chunkBytes + 1))
    var offsets: [Int] = []
    let transfer = Task { @MainActor in
      try await file.transfer { offset, _ in
        offsets.append(offset)
        withUnsafeCurrentTask { $0?.cancel() }
        return true
      }
    }
    do {
      try await transfer.value
      XCTFail("Cancelled paste continued")
    } catch is CancellationError {
      XCTAssertEqual(offsets, [0])
    }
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
