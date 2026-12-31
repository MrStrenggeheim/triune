// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation

struct NativeComposerState: Decodable, Equatable {
  let id: String
  let text: String
  let placeholder: String
  let model: String
  let nativeModel: Bool
  let canDictate: Bool
  let canSend: Bool
  let canAttach: Bool
  let interrupt: Bool
  let stopId: String?
  let requiresWeb: Bool
  let focus: Int
  let maxTextLength: Int
  let maxFileSize: Int
  let density: String?

  var actionSize: Int { density == "compact" ? 32 : 44 }
  var verticalInset: Int { 4 }

  func cardHeight(editor: Int) -> Int {
    min(editor + actionSize + 2 * verticalInset, 512)
  }

  struct Measurement: Equatable {
    let height: Int
    let density: String?
  }

  func measurement(editor: Int, accepted: Measurement?) -> Measurement? {
    let next = Measurement(height: cardHeight(editor: editor), density: density)
    return editor > 0 && next != accepted ? next : nil
  }
}

/// Only buffer uncommitted input. React owns the draft and can replace it after recovery or Send.
struct NativeComposerDraft {
  struct Edit: Equatable {
    let id: String
    let text: String
    let caret: Int
  }

  private(set) var local: Edit?
  private(set) var inFlight: Edit?
  private(set) var marked = false
  private(set) var conflict = false

  var settled: Bool { local == nil && inFlight == nil && !marked && !conflict }

  mutating func change(id: String, text: String, caret: Int, marked: Bool) {
    local = Edit(id: local?.id ?? id, text: text, caret: caret)
    self.marked = marked
  }

  /// Send one edit per echo, coalescing any keystrokes that arrived during the round trip.
  mutating func next(id: String, text: String, suspended: Bool = false) -> Edit? {
    guard !suspended else { return nil }
    if let pending = inFlight {
      guard pending.id != id else { return nil }
      inFlight = nil
      guard pending.text.utf16.elementsEqual(text.utf16) else {
        conflict = true
        return nil
      }
      if let edit = local {
        local = Edit(id: id, text: edit.text, caret: edit.caret)
      }
    }
    guard let edit = local, !marked, !conflict else { return nil }
    if edit.text.utf16.elementsEqual(text.utf16) {
      local = nil
      return nil
    }
    guard edit.id == id else {
      conflict = true
      return nil
    }
    inFlight = edit
    return edit
  }

  mutating func reject(_ edit: Edit) {
    guard inFlight == edit else { return }
    inFlight = nil
    conflict = true
  }

  mutating func keepLocal(id: String) {
    guard let edit = local else { return }
    local = Edit(id: id, text: edit.text, caret: edit.caret)
    conflict = false
  }
}
