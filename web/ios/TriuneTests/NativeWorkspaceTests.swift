// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import XCTest

@testable import Triune

@MainActor
final class NativeWorkspaceTests: XCTestCase {
  private func post(
    _ workspace: NativeWorkspace, _ kind: String, epoch: String = "current",
    fields: [String: Any] = [:]
  ) async throws {
    var message: [String: Any] = ["kind": kind, "v": 1, "epoch": epoch]
    message.merge(fields, uniquingKeysWith: { _, rhs in rhs })
    let data = try JSONSerialization.data(withJSONObject: message)
    await workspace.receive(String(decoding: data, as: UTF8.self))?.value
  }

  private func settings(_ token: String) -> [String: Any] {
    [
      "token": token, "scope": "appearance", "surface": "settings",
      "state": ["open": true, "theme": "system", "density": "comfortable"],
    ]
  }

  func testReadyRetrySurvivesEarlierFailureAndDuplicateReplies() async throws {
    let workspace = NativeWorkspace()
    let ready = #"{"v":1,"kind":"ready","epoch":"current"}"#
    workspace.exchange = { _ in
      // The retry reaches the page before WebKit reports failure for the first reply.
      workspace.exchange = { _ in true }
      await workspace.receive(ready)?.value
      return false
    }
    await workspace.receive(ready)?.value
    try await post(workspace, "offer", fields: settings("sheet"))
    let slot = try XCTUnwrap(workspace.settings)
    let send = workspace.sender(.settings, token: slot.token)
    workspace.exchange = { _ in false }
    await workspace.receive(ready)?.value
    XCTAssertEqual(workspace.settings, slot)
    workspace.exchange = { _ in true }
    let delivered = await send(NativeAction("dismiss"))
    XCTAssertTrue(delivered)
  }

  func testFullAttachmentChunkOfBase64SlashesFitsWorkspaceEnvelope() async throws {
    let workspace = NativeWorkspace()
    workspace.exchange = { _ in true }
    try await post(workspace, "ready")
    let state: [String: Any] = [
      "id": "draft", "text": "", "placeholder": "Message", "model": "Codex", "nativeModel": true,
      "canDictate": false, "canSend": false, "canAttach": true, "interrupt": false,
      "requiresWeb": false, "focus": 0, "maxTextLength": 65_536,
      "maxFileSize": NativeAttachment.maximumBytes,
    ]
    try await post(
      workspace, "offer",
      fields: [
        "surface": "composer", "scope": "chat", "token": "editor", "state": state,
        "frame": ["x": 0, "y": 0, "width": 390, "height": 120, "viewportWidth": 390],
      ])
    let slot = try XCTUnwrap(workspace.composer)
    let send = workspace.sender(.composer, token: slot.token)
    var packets: [Data] = []
    workspace.exchange = { json in
      packets.append(Data(json.utf8))
      return true
    }

    let bytes = Data(repeating: 0xff, count: NativeAttachment.chunkBytes)
    let file = NativeAttachment(name: "sample.bin", mime: "application/octet-stream", data: bytes)
    try await file.transfer { offset, value in
      await send(NativeAction("fileChunk", id: slot.state.id, value: value, index: offset))
    }
    let limit = 512 * 1_024
    let packet = try XCTUnwrap(packets.first)
    XCTAssertLessThanOrEqual(packet.count, limit)
    struct Envelope: Decodable { let action: NativeAction }
    let action = try JSONDecoder().decode(Envelope.self, from: packet).action
    XCTAssertEqual(action.type, "fileChunk")
    XCTAssertEqual(action.index, 0)
    XCTAssertEqual(Data(base64Encoded: try XCTUnwrap(action.value)), bytes)

    let oversized = await send(
      NativeAction(
        "fileChunk", id: slot.state.id, value: String(repeating: "A", count: limit), index: 0))
    XCTAssertFalse(oversized)
    XCTAssertEqual(packets.count, 1)
  }

  func testSwitchingAccountsRevokesSheetActionsEvenIfTheNewViewerUsesTheSameWorkspace() async throws
  {
    let workspace = NativeWorkspace()
    var sent: [String] = []
    workspace.exchange = { message in
      sent.append(message)
      return true
    }
    try await post(workspace, "ready")
    try await post(workspace, "offer", fields: settings("original"))
    let token = try XCTUnwrap(workspace.settings?.token)
    let original = workspace.sender(.settings, token: token)
    let changed = await original(NativeAction("theme", value: "dark"))
    XCTAssertTrue(changed)
    let delivered = try XCTUnwrap(sent.last)
    let payload = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(delivered.utf8)) as? [String: Any])
    XCTAssertEqual(payload["kind"] as? String, "action")
    XCTAssertEqual((payload["action"] as? [String: String])?["value"], "dark")

    try await post(workspace, "ready", epoch: "next")
    XCTAssertNil(workspace.settings)
    try await post(workspace, "offer", epoch: "next", fields: settings("original"))
    let stale = await original(NativeAction("dismiss"))
    XCTAssertFalse(stale)
    try await post(workspace, "end")
    XCTAssertEqual(workspace.settings?.state.density, .comfortable)
    try await post(workspace, "end", epoch: "next")
    XCTAssertNil(workspace.settings)
  }

  func testRebindDoesNotAllowOldControlsToCloseTheReplacement() async throws {
    let workspace = NativeWorkspace()
    workspace.exchange = { _ in true }
    try await post(workspace, "ready")
    try await post(workspace, "offer", fields: settings("original"))
    let obsolete = workspace.sender(.settings, token: "original")
    try await post(workspace, "offer", fields: settings("replacement"))
    try await post(workspace, "remove", fields: settings("original"))
    XCTAssertEqual(workspace.settings?.token, "replacement")
    let stale = await obsolete(NativeAction("theme", value: "dark"))
    XCTAssertFalse(stale)
    let send = workspace.sender(.settings, token: "replacement")
    try await post(workspace, "suspend", fields: ["suspended": true])
    let blocked = await send(NativeAction("theme", value: "dark"))
    XCTAssertFalse(blocked)
    try await post(workspace, "suspend", fields: ["suspended": false])
    let delivered = await send(NativeAction("dismiss"))
    XCTAssertTrue(delivered)
    workspace.reset()
    let afterReload = await send(NativeAction("open"))
    XCTAssertFalse(afterReload)
  }

  func testTranscriptFollowsItsOwnPaneAndRejectsBadFrames() async throws {
    let workspace = NativeWorkspace()
    workspace.exchange = { _ in true }
    var fields: [String: Any] = [
      "surface": "transcript", "scope": "chat", "token": "first",
      "state": ["loading": false, "follow": true, "windowed": false, "offset": 0, "rows": []]
        as [String: Any],
      "frame": ["x": 10, "y": 20, "width": 190, "height": 140, "viewportWidth": 400],
    ]
    try await post(workspace, "ready")
    try await post(workspace, "offer", fields: fields)
    let slot = try XCTUnwrap(workspace.transcript)
    XCTAssertEqual(
      slot.bounds(in: CGSize(width: 600, height: 400)),
      CGRect(x: 15, y: 30, width: 285, height: 210))
    XCTAssertNil(slot.bounds(in: .zero))
    fields["frame"] = ["x": 10, "y": 20, "width": 0, "height": 120, "viewportWidth": 400]
    try await post(workspace, "offer", fields: fields)
    XCTAssertNil(workspace.transcript)
    fields["frame"] = nil
    try await post(workspace, "offer", fields: fields)
    XCTAssertNil(workspace.transcript)
  }

  func testEditorHandoffCannotPublishAfterThePageRemovesItsOffer() async throws {
    let workspace = NativeWorkspace()
    workspace.exchange = { _ in true }
    try await post(workspace, "ready")
    var fields = settings("discard")
    fields.merge(["v": 1, "kind": "offer", "epoch": "current"], uniquingKeysWith: { _, r in r })
    let data = try JSONSerialization.data(withJSONObject: fields)
    let reply = workspace.receive(String(decoding: data, as: UTF8.self))
    XCTAssertNil(workspace.settings)
    workspace.receive(
      #"{"v":1,"kind":"remove","epoch":"current","surface":"settings","token":"discard"}"#)
    await reply?.value
    XCTAssertNil(workspace.settings)
    workspace.exchange = { _ in false }
    try await post(workspace, "offer", fields: settings("declined"))
    XCTAssertNil(workspace.settings)
  }

  func testRejectsOlderProtocolAndMalformedControls() async throws {
    let workspace = NativeWorkspace()
    workspace.exchange = { _ in true }
    try await post(workspace, "ready", fields: ["v": 0])
    try await post(workspace, "offer", fields: settings("future"))
    XCTAssertNil(workspace.settings)
    try await post(workspace, "ready")
    var invalid = settings("invalid")
    invalid["state"] = ["density": "unknown"]
    try await post(workspace, "offer", fields: invalid)
    XCTAssertNil(workspace.settings)
    try await post(workspace, "offer", fields: settings("working"))
    XCTAssertEqual(workspace.settings?.state.theme, .system)
  }
}
