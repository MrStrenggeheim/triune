// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Foundation

struct NativeNavigationState: Decodable, Equatable {
  struct Choice: Decodable, Equatable, Identifiable {
    let id: String
    let label: String
  }

  struct Filter: Decodable, Equatable, Identifiable {
    let value: String
    let label: String
    var id: String { value }
  }

  struct Meter: Decodable, Equatable, Identifiable {
    let label: String
    let percent: Double
    let age: String?
    var id: String { label }
  }

  struct Chat: Decodable, Equatable, Identifiable {
    let id: String
    let title: String
    let subtitle: String
    let updated: Double?
    let selected: Bool
    let pinned: Bool
    let archived: Bool
    let canPin: Bool
    let canArchive: Bool
    let canManage: Bool
    let depth: Int
    let expanded: Bool?
    let status: String?
  }

  struct Group: Decodable, Equatable, Identifiable {
    let id: String
    let title: String
    let collapsed: Bool
    let rows: [Chat]

    func matching(_ query: String) -> [Chat] {
      guard !query.isEmpty else { return rows }
      return rows.filter {
        $0.title.localizedStandardContains(query) || $0.subtitle.localizedStandardContains(query)
      }
    }
  }

  struct Tab: Decodable, Equatable, Identifiable {
    let id: String
    let title: String
    let kind: String
    let selected: Bool
    let busy: Bool
    let temporary: Bool
    let pinned: Bool
    let canPin: Bool
  }

  struct Pane: Decodable, Equatable, Identifiable {
    let id: String
    let name: String
    let edges: [String]
    let views: [Tab]

    // List supplies an insertion boundary. The dock uses the final index after removal.
    func move(from offsets: IndexSet, to boundary: Int) -> (id: String, index: Int)? {
      guard offsets.count == 1, let from = offsets.first, views.indices.contains(from),
        !views[from].busy, (0...views.count).contains(boundary)
      else { return nil }
      let index = boundary > from ? boundary - 1 : boundary
      return from == index ? nil : (views[from].id, index)
    }
  }

  struct Views: Decodable, Equatable {
    let panes: [Pane]
    let focused: String
    let collapsed: Bool
    let presets: [Choice]
    let actions: [Choice]

    var focusedViewID: String? {
      panes.first { $0.id == focused }?.views.first { $0.selected }?.id
    }

    func destination(_ id: String?) -> String {
      guard let id, panes.contains(where: { $0.id == id }) else { return focused }
      return id
    }
  }

  let title: String
  let sections: [Group]
  let filter: String
  let filters: [Filter]
  let more: Bool
  let loading: Bool
  let views: Views
  let parent: String?
  let commands: [Choice]
  let usage: [Meter]?
  let unread: Int?
}

/// Keep Back independent of the temporary column used to present web controls.
struct NativeCompactNavigation {
  var showsChats = false
  private var focusedViewID: String?

  mutating func systemChanged(showsChats: Bool, compact: Bool, active: Bool) {
    guard compact, active else { return }
    self.showsChats = showsChats
  }

  mutating func focusChanged(to id: String?) {
    guard let id else { return }
    if let focusedViewID, focusedViewID != id { showsChats = false }
    focusedViewID = id
  }
}

/// Remember the first visible chat and its neighbors before a pin, archive or refresh.
struct NativeChatPosition: Equatable {
  let id: String
  private let next: String?
  private let previous: String?

  init?(id: String, order: [String]) {
    guard let index = order.firstIndex(of: id) else { return nil }
    self.id = id
    next = index + 1 < order.count ? order[index + 1] : nil
    previous = index > 0 ? order[index - 1] : nil
  }

  func restoredID(in order: [String]) -> String? {
    if order.contains(id) { return id }
    if let next, order.contains(next) { return next }
    if let previous, order.contains(previous) { return previous }
    return nil
  }
}
