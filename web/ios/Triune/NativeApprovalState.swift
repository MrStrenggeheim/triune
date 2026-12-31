// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation

struct NativeApprovalState: Decodable, Equatable {
  enum Kind: String, Decodable {
    case command, file, directory, tool
  }

  let id: String
  let title: String
  let requester: String
  let kind: Kind
  let request: String
  let reason: String?
  let target: String
  let details: String?

  var canDecide: Bool {
    let required = [id, title, requester, request, target]
    guard required.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
    else { return false }
    if kind == .file {
      guard let details else { return false }
      return !details.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    return true
  }
}

/// One instance per sheet token. Lost transport acknowledgements must not enable a second tap.
struct NativeApprovalSubmission: Equatable {
  enum Decision: String {
    case accept, decline
  }

  private(set) var decision: Decision?
  private(set) var unconfirmed = false

  mutating func begin(_ choice: Decision, for request: NativeApprovalState) -> Bool {
    guard request.canDecide, decision == nil else { return false }
    decision = choice
    return true
  }

  mutating func markUnconfirmed() {
    unconfirmed = true
  }
}
