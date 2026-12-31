// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation

struct NativeTranscriptState: Decodable, Equatable {
  struct Span: Decodable, Equatable {
    enum Style: String, Decodable { case bold, italic, code, strike }
    let start, length: Int
    let style: Style
  }

  struct Row: Decodable, Equatable, Identifiable {
    enum Kind: String, Decodable { case user, assistant, activity, error, status }
    let id: String
    let kind: Kind
    let text: String
    let spans: [Span]?
    let detail: String?
    let header: Bool?
    let timestamp: String?
    let actions: [String]?

    func selection(_ type: String, range: NSRange) -> String? {
      guard ["reply", "ask", "sendTo"].contains(type), actions?.contains(type) == true,
        range.location >= 0, range.length > 0, range.location <= text.utf16.count,
        range.length <= text.utf16.count - range.location,
        let indices = Range(range, in: text)
      else { return nil }
      let value = String(text[indices])
      guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
      return value
    }
  }

  let rows: [Row]
  let older, newer: String?
  let loading, follow, windowed: Bool
  let restore: String?
  let offset: CGFloat
}

struct NativeTranscriptPosition: Equatable {
  struct Page: Equatable {
    let direction, cursor: String
  }
  let id: String
  let offset: CGFloat

  static func capture(
    _ visible: [(id: String, frame: CGRect)], top: CGFloat, retaining ids: Set<String>
  ) -> Self? {
    guard
      let first = visible.filter({ ids.contains($0.id) && $0.frame.maxY > top })
        .min(by: { $0.frame.minY < $1.frame.minY })
    else { return nil }
    return Self(id: first.id, offset: first.frame.minY - top)
  }

  func target(rowTop: CGFloat, bottom: CGFloat) -> CGFloat {
    max(0, min(rowTop - offset, bottom))
  }

  static func page(
    top: CGFloat, bottom: CGFloat, height: CGFloat, towardOlder: Bool, state: NativeTranscriptState
  ) -> Page? {
    guard !state.loading, height > 0 else { return nil }
    // Match the web reader's three-viewport runway.
    if towardOlder, top <= 3 * height, let cursor = state.older {
      return Page(direction: "older", cursor: cursor)
    }
    if !towardOlder, bottom - top <= 3 * height, let cursor = state.newer {
      return Page(direction: "newer", cursor: cursor)
    }
    return nil
  }
}
