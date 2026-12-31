// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation
import XCTest

@testable import Triune

final class NativeApprovalTests: XCTestCase {
  private func decode(
    kind: String = "command", target: String = "git status", details: String? = "/work"
  ) throws -> NativeApprovalState {
    var payload = [
      "id": "request-1", "title": "Release checklist", "requester": "Codex", "kind": kind,
      "request": "Review changes", "target": target, "reason": "Verify the release",
    ]
    payload["details"] = details
    return try JSONDecoder().decode(
      NativeApprovalState.self, from: JSONEncoder().encode(payload))
  }

  func testFirstDecisionWinsEvenIfTransportAcknowledgementIsLost() throws {
    let request = try decode()
    XCTAssertEqual(request.target, "git status")
    XCTAssertEqual(request.details, "/work")
    var submission = NativeApprovalSubmission()
    XCTAssertTrue(submission.begin(.decline, for: request))
    XCTAssertFalse(submission.begin(.accept, for: request))
    submission.markUnconfirmed()
    XCTAssertFalse(submission.begin(.decline, for: request))
    XCTAssertTrue(submission.unconfirmed)
    XCTAssertEqual(submission.decision, .decline)
  }

  func testRejectsIncompleteEvidenceAndUnknownKinds() throws {
    var submission = NativeApprovalSubmission()
    XCTAssertThrowsError(try decode(kind: "plan"))
    XCTAssertFalse(submission.begin(.accept, for: try decode(target: " \n")))
    let missing = try decode(kind: "file", target: "notes.md", details: nil)
    XCTAssertFalse(submission.begin(.accept, for: missing))
    XCTAssertNil(submission.decision)
    let file = try decode(kind: "file", target: "notes.md", details: "+ release steps")
    XCTAssertTrue(submission.begin(.accept, for: file))
    XCTAssertEqual(submission.decision, .accept)
  }
}
