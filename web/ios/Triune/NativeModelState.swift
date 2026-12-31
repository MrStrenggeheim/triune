// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation

struct NativeModelState: Decodable, Equatable {
  struct Effort: Decodable, Equatable, Identifiable {
    let id: String
    let label: String
  }

  struct Model: Decodable, Equatable, Identifiable {
    let id: String
    let label: String
    let efforts: [Effort]
  }

  struct Selection: Equatable {
    let model: String?
    let effort: String?

    func selecting(_ candidate: Model) -> Selection {
      let supported = candidate.efforts.contains { $0.id == effort }
      return Selection(model: candidate.id, effort: supported ? effort : nil)
    }
  }

  let open: Bool
  let revision: String
  let accountOrAgent: String
  let harness: String
  let loading: Bool
  let models: [Model]
  let model: String?
  let effort: String?

  var current: Selection { Selection(model: model, effort: effort) }

  func canConfirm(_ draft: Selection) -> Bool {
    guard open, !loading, let candidate = models.first(where: { $0.id == draft.model }) else {
      return false
    }
    guard let effort = draft.effort else { return candidate.efforts.isEmpty }
    return candidate.efforts.contains { $0.id == effort }
  }
}
